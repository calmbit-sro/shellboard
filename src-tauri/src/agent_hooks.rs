//! Merges Shellboard's agent status hooks into Claude Code's and Codex's user
//! config files.
//!
//! Foreign hooks are never edited or reordered. Codex trusts a hook by its
//! position (`hooks.json:<event>:<groupIdx>:<hookIdx>`), so ours are only
//! appended or updated in place.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{Map, Value, json};
use tauri::{AppHandle, Manager};

/// Every command we install starts with this; it is how we recognise our own.
pub const MARKER: &str = ": shellboard-agent-hook;";

pub const CLAUDE_EVENTS: &[&str] = &[
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PermissionRequest",
    "Notification",
    "Elicitation",
    "ElicitationResult",
    "Stop",
    "StopFailure",
    "SessionEnd",
];

pub const CODEX_EVENTS: &[&str] = &[
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PermissionRequest",
    "Stop",
    "SessionStart",
    "Interrupt",
];

/// Events whose group needs a tool matcher.
const TOOL_EVENTS: &[&str] = &["PreToolUse", "PostToolUse", "PermissionRequest"];

const HOOK_SCRIPT: &str = r#"#!/bin/sh
# Managed by Shellboard (agent status). Rewritten on start; do not edit.
# The variables are inherited by apps started from a pane (VS Code, tmux, other
# terminals); those set their own TERM_PROGRAM and must stay quiet.
if [ "${TERM_PROGRAM-}" != Shellboard ] || [ -z "${SHELLBOARD_PANE_ID-}" ] || [ -z "${SHELLBOARD_AGENT_PORT-}" ] || [ -z "${SHELLBOARD_AGENT_TOKEN-}" ]; then
  cat >/dev/null 2>&1; exit 0
fi
# The token header comes from a here-doc on fd 3, not argv, so other local
# users can't read it from the process list.
if ! curl -s -m 2 -o /dev/null -X POST --data-binary @- \
  -H @/dev/fd/3 -H "Content-Type: application/json" \
  "http://127.0.0.1:$SHELLBOARD_AGENT_PORT/agent?pane=$SHELLBOARD_PANE_ID&agent=$1" >/dev/null 2>&1 3<<EOF
X-Shellboard-Token: $SHELLBOARD_AGENT_TOKEN
EOF
then
  cat >/dev/null 2>&1
fi
exit 0
"#;

struct Agent {
    name: &'static str,
    /// Config directory under the home dir; its absence means "not installed".
    dir: &'static str,
    file: &'static str,
    events: &'static [&'static str],
}

const AGENTS: [Agent; 2] = [
    Agent { name: "claude", dir: ".claude", file: "settings.json", events: CLAUDE_EVENTS },
    Agent { name: "codex", dir: ".codex", file: "hooks.json", events: CODEX_EVENTS },
];

#[derive(Serialize)]
pub struct AgentHookResult {
    pub agent: String,
    /// `installed | updated | unchanged | removed | not_found | skipped | error`
    pub status: String,
    pub message: Option<String>,
}

impl AgentHookResult {
    fn new(agent: &str, status: &str) -> Self {
        Self { agent: agent.into(), status: status.into(), message: None }
    }

    fn error(agent: &str, message: String) -> Self {
        Self { message: Some(message), ..Self::new(agent, "error") }
    }
}

/// The command stored in the agent's config. Outside a Shellboard pane, or once
/// the script is gone, it only drains stdin. It always exits 0.
pub fn hook_command(script: &Path, agent: &str) -> String {
    let script = script.to_string_lossy().replace('\'', r"'\''");
    format!(
        r#"{MARKER} if [ -n "${{SHELLBOARD_PANE_ID-}}" ] && [ -f '{script}' ]; then /bin/sh '{script}' {agent}; else cat >/dev/null 2>&1; fi; exit 0"#
    )
}

fn is_ours(hook: &Value) -> bool {
    hook.get("command")
        .and_then(Value::as_str)
        .is_some_and(|command| command.starts_with(MARKER))
}

/// Our hooks within one event's groups.
fn our_hooks(groups: &mut [Value]) -> impl Iterator<Item = &mut Value> {
    groups
        .iter_mut()
        .filter_map(|group| group.get_mut("hooks")?.as_array_mut())
        .flatten()
        .filter(|hook| is_ours(hook))
}

/// Updates our hook for each event, or appends a group for it. Returns whether
/// `doc` changed. Parts of `doc` with an unexpected shape are left alone.
pub fn install_into(doc: &mut Value, events: &[&str], command: &str) -> bool {
    let Some(root) = doc.as_object_mut() else { return false };
    let Some(hooks) = root
        .entry("hooks")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
    else {
        return false;
    };

    let mut changed = false;
    for &event in events {
        let Some(groups) = hooks
            .entry(event)
            .or_insert_with(|| Value::Array(Vec::new()))
            .as_array_mut()
        else {
            continue;
        };

        let mut found = false;
        for hook in our_hooks(groups) {
            found = true;
            if hook["command"] != command {
                hook["command"] = command.into();
                changed = true;
            }
        }
        if !found {
            let mut group = json!({
                "hooks": [{ "type": "command", "command": command, "timeout": 5 }]
            });
            if TOOL_EVENTS.contains(&event) {
                group["matcher"] = "*".into();
            }
            groups.push(group);
            changed = true;
        }
    }
    changed
}

/// Removes our hooks, plus any group, event or `hooks` key that this leaves
/// empty. Returns whether `doc` changed.
pub fn remove_from(doc: &mut Value) -> bool {
    let Some(root) = doc.as_object_mut() else { return false };
    let Some(hooks) = root.get_mut("hooks").and_then(Value::as_object_mut) else {
        return false;
    };

    let mut changed = false;
    // `retain`, not `remove`: with `preserve_order`, `remove` swaps keys around.
    hooks.retain(|_, groups| {
        let Some(groups) = groups.as_array_mut() else { return true };
        let mut removed = false;
        groups.retain_mut(|group| {
            let Some(list) = group.get_mut("hooks").and_then(Value::as_array_mut) else {
                return true;
            };
            let before = list.len();
            list.retain(|hook| !is_ours(hook));
            if list.len() == before {
                return true;
            }
            removed = true;
            !list.is_empty()
        });
        changed |= removed;
        !(removed && groups.is_empty())
    });

    if changed && hooks.is_empty() {
        root.retain(|key, _| key != "hooks");
    }
    changed
}

/// Rejects documents that editing could damage.
fn check_shape(doc: &Value) -> Result<(), String> {
    let root = doc.as_object().ok_or("top level is not a JSON object")?;
    let Some(hooks) = root.get("hooks") else { return Ok(()) };
    let hooks = hooks.as_object().ok_or("\"hooks\" is not an object")?;
    match hooks.iter().find(|(_, groups)| !groups.is_array()) {
        Some((event, _)) => Err(format!("\"hooks.{event}\" is not an array")),
        None => Ok(()),
    }
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

/// Replaces `path` through a temp file and a rename, so readers never see a
/// partial file. `permissions` are applied before the content is written.
fn write_atomic(path: &Path, contents: &str, permissions: Option<fs::Permissions>) -> io::Result<()> {
    let tmp = sibling(path, ".shellboard-tmp");
    let result = (|| {
        let mut file = fs::File::create(&tmp)?;
        if let Some(permissions) = permissions {
            file.set_permissions(permissions)?;
        }
        file.write_all(contents.as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Applies `f` to the JSON file at `path` (`{}` if missing or blank) and writes it back
/// only if `f` reports a change. A file we cannot parse is never touched.
fn apply_to_file(path: &Path, f: impl FnOnce(&mut Value) -> bool) -> Result<bool, String> {
    let fail = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());

    // Write through a symlink (dotfile managers) instead of replacing it.
    let target = match fs::symlink_metadata(path) {
        Ok(_) => Some(fs::canonicalize(path).map_err(|e| fail(&e))?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(fail(&e)),
    };
    let mut doc = match &target {
        Some(target) => {
            let bytes = fs::read(target).map_err(|e| fail(&e))?;
            if bytes.iter().all(u8::is_ascii_whitespace) {
                Value::Object(Map::new())
            } else {
                serde_json::from_slice(&bytes).map_err(|e| fail(&e))?
            }
        }
        None => Value::Object(Map::new()),
    };
    check_shape(&doc).map_err(|e| fail(&e))?;

    if !f(&mut doc) {
        return Ok(false);
    }

    let mut contents = serde_json::to_string_pretty(&doc).map_err(|e| fail(&e))?;
    contents.push('\n');
    let permissions = match &target {
        Some(target) => {
            let backup = sibling(path, ".shellboard-bak");
            if !backup.exists() {
                fs::copy(target, &backup).map_err(|e| fail(&e))?;
            }
            Some(fs::metadata(target).map_err(|e| fail(&e))?.permissions())
        }
        None => None,
    };
    write_atomic(target.as_deref().unwrap_or(path), &contents, permissions).map_err(|e| fail(&e))?;
    Ok(true)
}

/// Writes the hook script if its content differs and makes it executable.
fn write_script(path: &Path) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    if fs::read(path).ok().as_deref() != Some(HOOK_SCRIPT.as_bytes()) {
        write_atomic(path, HOOK_SCRIPT, None)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// Runs `edit` for every agent whose config directory exists under `home`.
fn for_each_agent(
    home: &Path,
    edit: impl Fn(&Agent, &Path) -> Result<&'static str, String>,
) -> Vec<AgentHookResult> {
    AGENTS
        .iter()
        .map(|agent| {
            let dir = home.join(agent.dir);
            if !dir.is_dir() {
                return AgentHookResult::new(agent.name, "not_found");
            }
            match edit(agent, &dir.join(agent.file)) {
                Ok(status) => AgentHookResult::new(agent.name, status),
                Err(message) => AgentHookResult::error(agent.name, message),
            }
        })
        .collect()
}

fn all_errors(message: &str) -> Vec<AgentHookResult> {
    AGENTS
        .iter()
        .map(|agent| AgentHookResult::error(agent.name, message.to_string()))
        .collect()
}

fn install_all(home: &Path, script: &Path) -> Vec<AgentHookResult> {
    if let Err(e) = write_script(script) {
        return all_errors(&format!("{}: {e}", script.display()));
    }
    for_each_agent(home, |agent, path| {
        let command = hook_command(script, agent.name);
        let mut had_ours = false;
        let changed = apply_to_file(path, |doc| {
            had_ours = doc
                .get_mut("hooks")
                .and_then(Value::as_object_mut)
                .is_some_and(|hooks| {
                    hooks
                        .values_mut()
                        .filter_map(Value::as_array_mut)
                        .any(|groups| our_hooks(groups).next().is_some())
                });
            install_into(doc, agent.events, &command)
        })?;
        Ok(match (changed, had_ours) {
            (false, _) => "unchanged",
            (true, false) => "installed",
            (true, true) => "updated",
        })
    })
}

fn uninstall_all(home: &Path) -> Vec<AgentHookResult> {
    for_each_agent(home, |_, path| {
        let changed = apply_to_file(path, remove_from)?;
        Ok(if changed { "removed" } else { "unchanged" })
    })
}

/// Runs `work` off the main thread, one config edit at a time.
async fn run_blocking(
    work: impl FnOnce() -> Vec<AgentHookResult> + Send + 'static,
) -> Vec<AgentHookResult> {
    static LOCK: Mutex<()> = Mutex::new(());

    // The hook is a POSIX shell script; nothing is installed on Windows.
    if cfg!(windows) {
        return AGENTS
            .iter()
            .map(|agent| AgentHookResult::new(agent.name, "skipped"))
            .collect();
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        work()
    })
    .await
    .unwrap_or_else(|e| all_errors(&e.to_string()))
}

#[tauri::command]
pub async fn agent_hooks_install(app: AppHandle) -> Vec<AgentHookResult> {
    run_blocking(move || {
        let paths = app.path().home_dir().and_then(|home| {
            let data = app.path().app_data_dir()?;
            Ok((home, data.join("agent-hooks").join("hook.sh")))
        });
        match paths {
            Ok((home, script)) => install_all(&home, &script),
            Err(e) => all_errors(&e.to_string()),
        }
    })
    .await
}

#[tauri::command]
pub async fn agent_hooks_uninstall(app: AppHandle) -> Vec<AgentHookResult> {
    run_blocking(move || match app.path().home_dir() {
        Ok(home) => uninstall_all(&home),
        Err(e) => all_errors(&e.to_string()),
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    const CMD: &str = ": shellboard-agent-hook; new";

    /// Unique throwaway directory; tests must never resolve the real home.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("shellboard-hooks-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            TempDir(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn group(command: &str) -> Value {
        json!({ "hooks": [{ "type": "command", "command": command, "timeout": 5 }] })
    }

    fn keys(value: &Value) -> Vec<&str> {
        value.as_object().unwrap().keys().map(String::as_str).collect()
    }

    fn statuses(results: &[AgentHookResult]) -> Vec<(&str, &str)> {
        results.iter().map(|r| (r.agent.as_str(), r.status.as_str())).collect()
    }

    fn read_json(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn install_into_empty() {
        for events in [CLAUDE_EVENTS, CODEX_EVENTS] {
            let mut doc = json!({});
            assert!(install_into(&mut doc, events, CMD));
            assert_eq!(keys(&doc["hooks"]), events);
            for event in events {
                let mut expected = group(CMD);
                if ["PreToolUse", "PostToolUse", "PermissionRequest"].contains(event) {
                    expected["matcher"] = json!("*");
                }
                assert_eq!(doc["hooks"][event], json!([expected]), "{event}");
            }
        }
    }

    #[test]
    fn install_idempotent() {
        let mut doc = json!({});
        install_into(&mut doc, CLAUDE_EVENTS, CMD);
        let before = doc.clone();
        assert!(!install_into(&mut doc, CLAUDE_EVENTS, CMD));
        assert_eq!(doc, before);
    }

    #[test]
    fn keeps_foreign_hooks_and_order() {
        let first = group("first");
        let second = json!({ "matcher": "x", "hooks": [{ "type": "command", "command": "second" }] });
        let mut doc = json!({ "model": "opus", "hooks": { "Stop": [first, second] } });
        assert!(install_into(&mut doc, CLAUDE_EVENTS, CMD));
        assert_eq!(doc["hooks"]["Stop"], json!([first, second, group(CMD)]));
        assert_eq!(keys(&doc), ["model", "hooks"]);
        assert_eq!(keys(&doc["hooks"])[0], "Stop");
    }

    #[test]
    fn updates_in_place() {
        let old = ": shellboard-agent-hook; old";
        let mut doc = json!({ "hooks": { "Stop": [group(old), group("foreign")] } });
        assert!(install_into(&mut doc, &["Stop"], CMD));
        assert_eq!(doc["hooks"]["Stop"], json!([group(CMD), group("foreign")]));
    }

    #[test]
    fn remove_only_ours() {
        let mut doc = json!({
            "model": "opus",
            "hooks": {
                "UserPromptSubmit": [group(CMD)],
                "Stop": [group("foreign"), group(CMD)],
                "PreToolUse": [{ "hooks": [
                    { "type": "command", "command": "foreign" },
                    { "type": "command", "command": CMD },
                ] }],
                "Custom": [],
                "SessionEnd": [group("last")],
            },
            "theme": "dark",
        });
        assert!(remove_from(&mut doc));
        assert_eq!(keys(&doc), ["model", "hooks", "theme"]);
        assert_eq!(keys(&doc["hooks"]), ["Stop", "PreToolUse", "Custom", "SessionEnd"]);
        assert_eq!(doc["hooks"]["Stop"], json!([group("foreign")]));
        assert_eq!(
            doc["hooks"]["PreToolUse"],
            json!([{ "hooks": [{ "type": "command", "command": "foreign" }] }])
        );
        let before = doc.clone();
        assert!(!remove_from(&mut doc));
        assert_eq!(doc, before);
    }

    #[test]
    fn remove_drops_emptied_hooks_key_without_reordering() {
        let mut doc = json!({ "a": 1, "hooks": { "Stop": [group(CMD)] }, "b": 2, "c": 3 });
        assert!(remove_from(&mut doc));
        assert_eq!(keys(&doc), ["a", "b", "c"]);
    }

    #[test]
    fn command_is_guarded() {
        let command = hook_command(Path::new("/a b/it's.sh"), "claude");
        assert_eq!(
            command,
            r#": shellboard-agent-hook; if [ -n "${SHELLBOARD_PANE_ID-}" ] && [ -f '/a b/it'\''s.sh' ]; then /bin/sh '/a b/it'\''s.sh' claude; else cat >/dev/null 2>&1; fi; exit 0"#
        );
        assert!(command.starts_with(MARKER));
    }

    #[test]
    fn invalid_json_untouched() {
        let dir = TempDir::new();
        let path = dir.0.join("settings.json");
        for bytes in ["{ // nope", "[]", r#"{"hooks":[]}"#, r#"{"hooks":{"Stop":{}}}"#] {
            fs::write(&path, bytes).unwrap();
            assert!(apply_to_file(&path, |doc| install_into(doc, &["Stop"], CMD)).is_err(), "{bytes}");
            assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
            assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
        }
    }

    #[test]
    fn blank_file_is_an_empty_object() {
        let dir = TempDir::new();
        let path = dir.0.join("settings.json");
        for bytes in ["", " \n\t\r\n"] {
            fs::write(&path, bytes).unwrap();
            assert!(apply_to_file(&path, |doc| install_into(doc, &["Stop"], CMD)).unwrap());
            assert_eq!(read_json(&path), json!({ "hooks": { "Stop": [group(CMD)] } }));
        }
    }

    #[test]
    fn writes_atomically_and_backs_up_once() {
        let dir = TempDir::new();
        let path = dir.0.join("settings.json");
        fs::write(&path, r#"{"model":"opus"}"#).unwrap();
        assert!(apply_to_file(&path, |doc| install_into(doc, &["Stop"], CMD)).unwrap());
        assert!(fs::read_to_string(&path).unwrap().ends_with("}\n"));
        assert!(apply_to_file(&path, remove_from).unwrap());
        let backup = dir.0.join("settings.json.shellboard-bak");
        assert_eq!(fs::read_to_string(backup).unwrap(), r#"{"model":"opus"}"#);
        assert!(!dir.0.join("settings.json.shellboard-tmp").exists());
    }

    #[test]
    fn unchanged_or_absent_file_is_not_written() {
        let dir = TempDir::new();
        let path = dir.0.join("hooks.json");
        assert!(!apply_to_file(&path, remove_from).unwrap());
        assert!(!path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn keeps_symlink_and_permissions() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = TempDir::new();
        let real = dir.0.join("dotfiles.json");
        let link = dir.0.join("settings.json");
        fs::write(&real, "{}").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&real, &link).unwrap();
        assert!(apply_to_file(&link, |doc| install_into(doc, &["Stop"], CMD)).unwrap());
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(read_json(&real)["hooks"]["Stop"], json!([group(CMD)]));
        assert_eq!(fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn dangling_symlink_is_left_alone() {
        let dir = TempDir::new();
        let link = dir.0.join("settings.json");
        std::os::unix::fs::symlink(dir.0.join("gone.json"), &link).unwrap();
        assert!(apply_to_file(&link, |doc| install_into(doc, &["Stop"], CMD)).is_err());
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    }

    #[test]
    fn missing_dir_not_found() {
        let dir = TempDir::new();
        let script = dir.0.join("data/agent-hooks/hook.sh");
        let not_found = [("claude", "not_found"), ("codex", "not_found")];
        assert_eq!(statuses(&install_all(&dir.0, &script)), not_found);
        assert_eq!(statuses(&uninstall_all(&dir.0)), not_found);
        assert!(!dir.0.join(".claude").exists() && !dir.0.join(".codex").exists());
    }

    #[test]
    fn install_and_uninstall_report_statuses() {
        let dir = TempDir::new();
        let script = dir.0.join("data/agent-hooks/hook.sh");
        fs::create_dir(dir.0.join(".claude")).unwrap();
        fs::create_dir(dir.0.join(".codex")).unwrap();
        let both = |status| [("claude", status), ("codex", status)];

        assert_eq!(statuses(&install_all(&dir.0, &script)), both("installed"));
        assert_eq!(fs::read_to_string(&script).unwrap(), HOOK_SCRIPT);
        let claude = read_json(&dir.0.join(".claude/settings.json"));
        assert_eq!(keys(&claude["hooks"]), CLAUDE_EVENTS);
        assert_eq!(claude["hooks"]["Stop"][0]["hooks"][0]["command"], hook_command(&script, "claude"));
        let codex = read_json(&dir.0.join(".codex/hooks.json"));
        assert_eq!(keys(&codex["hooks"]), CODEX_EVENTS);
        assert_eq!(codex["hooks"]["Stop"][0]["hooks"][0]["command"], hook_command(&script, "codex"));
        assert!(!dir.0.join(".codex/config.toml").exists());

        assert_eq!(statuses(&install_all(&dir.0, &script)), both("unchanged"));
        let moved = dir.0.join("moved/hook.sh");
        assert_eq!(statuses(&install_all(&dir.0, &moved)), both("updated"));
        assert_eq!(statuses(&uninstall_all(&dir.0)), both("removed"));
        assert_eq!(statuses(&uninstall_all(&dir.0)), both("unchanged"));
    }

    #[test]
    fn bad_config_reports_error_and_other_agent_proceeds() {
        let dir = TempDir::new();
        fs::create_dir(dir.0.join(".claude")).unwrap();
        fs::create_dir(dir.0.join(".codex")).unwrap();
        fs::write(dir.0.join(".claude/settings.json"), "nope").unwrap();
        let results = install_all(&dir.0, &dir.0.join("hook.sh"));
        assert_eq!(statuses(&results), [("claude", "error"), ("codex", "installed")]);
        assert!(results[0].message.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn script_posts_only_from_a_shellboard_terminal() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};
        let dir = TempDir::new();
        let script = dir.0.join("hook.sh");
        write_script(&script).unwrap();
        // A stand-in curl that only records that it was called.
        let curl = dir.0.join("curl");
        let called = dir.0.join("called");
        fs::write(&curl, "#!/bin/sh\ncat >/dev/null\n: > \"${0%/*}/called\"\n").unwrap();
        fs::set_permissions(&curl, fs::Permissions::from_mode(0o755)).unwrap();

        for (term_program, posts) in [(None, false), (Some("vscode"), false), (Some("Shellboard"), true)] {
            let mut command = Command::new("/bin/sh");
            command
                .arg(&script)
                .arg("claude")
                .env_clear()
                .env("PATH", format!("{}:/usr/bin:/bin", dir.0.display()))
                .env("SHELLBOARD_PANE_ID", "pane")
                .env("SHELLBOARD_AGENT_PORT", "1")
                .env("SHELLBOARD_AGENT_TOKEN", "token")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped());
            if let Some(value) = term_program {
                command.env("TERM_PROGRAM", value);
            }
            let mut child = command.spawn().unwrap();
            child.stdin.take().unwrap().write_all(b"{}").unwrap();
            let output = child.wait_with_output().unwrap();
            assert!(output.status.success(), "{term_program:?}");
            assert!(output.stdout.is_empty(), "{term_program:?}");
            assert_eq!(called.exists(), posts, "{term_program:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn script_is_executable_and_mode_is_repaired() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new();
        let script = dir.0.join("agent-hooks/hook.sh");
        let mode = || fs::metadata(&script).unwrap().permissions().mode() & 0o777;
        write_script(&script).unwrap();
        assert_eq!(mode(), 0o755);
        fs::set_permissions(&script, fs::Permissions::from_mode(0o600)).unwrap();
        write_script(&script).unwrap();
        assert_eq!(mode(), 0o755);
    }
}
