use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::agent_status;

/// How long the emitter holds a new PTY's output waiting for `attach_pty`.
/// Bounded so a panel that never mounts can't block its shell forever.
const ATTACH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
/// Output batches (each ≤ 64 KB) the frontend may have un-acked before the
/// emitter pauses — and with it, through the bounded read queue, the reader
/// and finally the program writing to the terminal.
const MAX_UNACKED_BATCHES: usize = 16;
/// A paused emitter resumes anyway after this long without an ack, so a
/// frontend that stopped acking (unmounted panel) only slows a PTY down.
const ACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);
/// Raw reads (≤ 8 KB each) queued between the reader and the emitter.
const READ_QUEUE_CHUNKS: usize = 64;
/// After the shell exits, how long to wait for the reader's EOF before
/// ending the panel anyway (a background job can keep the terminal open).
const EOF_AFTER_EXIT_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// Per-session handshake and flow control between the emitter and the
/// frontend (`attach_pty` / `ack_pty`).
#[derive(Default)]
struct Flow {
    is_attached: AtomicBool,
    attached: tokio::sync::Notify,
    unacked: AtomicUsize,
    acked: tokio::sync::Notify,
    /// The session left the manager (panel closed, shell gone). A background
    /// job can still hold the terminal open; its output then has no panel to
    /// go to, so the emitter drops it instead of waiting for acks that never
    /// come (which would throttle and finally block the job).
    closed: AtomicBool,
}

/// Emits `pty://{id}/exit` at most once — the reader's EOF and the child
/// waiter can both decide the session is over.
struct ExitOnce {
    fired: AtomicBool,
    app: AppHandle,
    event: String,
}

impl ExitOnce {
    fn fire(&self) {
        if !self.fired.swap(true, Ordering::SeqCst) {
            let _ = self.app.emit(&self.event, ());
        }
    }
}

pub struct PtySession {
    /// Input for the session's writer thread. One thread per session keeps
    /// keystrokes in order and a stuck write off the shared blocking pool.
    input: std::sync::mpsc::Sender<Vec<u8>>,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// Set by the waiter thread once it has reaped the shell. Checked under
    /// the lock before a SIGKILL, so we never signal a reused pid.
    exited: Arc<Mutex<bool>>,
    flow: Arc<Flow>,
    // OS pid of the spawned shell, captured once at spawn. Immutable for the
    // session's life, so the running-apps poll can read it under the sessions
    // lock without contending with the reader/kill.
    shell_pid: Option<u32>,
}

impl Drop for PtySession {
    fn drop(&mut self) {
        // Can block for up to the SIGHUP grace, so sessions must be dropped
        // off the async worker pool. Reaping is the waiter thread's job, so
        // the shell never lingers as a zombie holding one of the finite PTY
        // slots (macOS caps ptmx at kern.tty.ptmx_max = 511).
        self.flow.closed.store(true, Ordering::SeqCst);
        self.flow.acked.notify_one();
        self.flow.attached.notify_one();
        terminate_child(&self.killer, &self.exited, self.shell_pid);
    }
}

fn has_exited(exited: &Mutex<bool>) -> bool {
    exited.lock().map(|e| *e).unwrap_or(true)
}

/// SIGHUP the shell (what a terminal closing does), give it a moment, then
/// SIGKILL — the same escalation portable-pty's `Child::kill` does, which
/// its split-out killer doesn't. On Windows the killer terminates outright.
fn terminate_child(
    killer: &Mutex<Box<dyn ChildKiller + Send + Sync>>,
    exited: &Mutex<bool>,
    shell_pid: Option<u32>,
) {
    if has_exited(exited) {
        return;
    }
    if let Ok(mut k) = killer.lock() {
        let _ = k.kill();
    }
    #[cfg(unix)]
    {
        for _ in 0..20 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            if has_exited(exited) {
                return;
            }
        }
        if let (Ok(guard), Some(pid)) = (exited.lock(), shell_pid)
            && !*guard
        {
            // SAFETY: plain signal send; the pid is still our unreaped child
            // because `exited` is false under the lock.
            unsafe {
                libc::kill(pid as i32, libc::SIGKILL);
            }
        }
    }
    #[cfg(not(unix))]
    let _ = shell_pid;
}

#[derive(Default)]
pub struct PtyManager {
    sessions: Mutex<HashMap<String, PtySession>>,
}

impl PtyManager {
    pub fn has_session(&self, id: &str) -> bool {
        self.sessions
            .lock()
            .is_ok_and(|sessions| sessions.contains_key(id))
    }
}

#[derive(Clone, Serialize)]
struct PtyDataPayload {
    data: String,
}

fn default_home() -> Option<String> {
    #[cfg(windows)]
    {
        std::env::var("USERPROFILE")
            .ok()
            .or_else(|| std::env::var("HOMEPATH").ok())
    }
    #[cfg(not(windows))]
    {
        std::env::var("HOME").ok()
    }
}

fn shell_basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// Returns the index up to which `bytes` can be safely UTF-8 decoded without
/// truncating a multi-byte char. Trailing bytes that look like the start of
/// an incomplete sequence (lead byte without all its continuations) are
/// excluded so the caller can carry them into the next read.
///
/// Invalid bytes that are *not* the start of an incomplete sequence are left
/// in — `from_utf8_lossy` will substitute them with U+FFFD as before.
fn utf8_safe_split(bytes: &[u8]) -> usize {
    let len = bytes.len();
    // A UTF-8 char is at most 4 bytes, so the lead of an incomplete trailing
    // sequence must be within the last 3 positions.
    let start = len.saturating_sub(3);
    for i in (start..len).rev() {
        let b = bytes[i];
        // Continuation byte: keep walking back to find the lead.
        if b & 0b1100_0000 == 0b1000_0000 {
            continue;
        }
        let expected = if b & 0b1000_0000 == 0 {
            1
        } else if b & 0b1110_0000 == 0b1100_0000 {
            2
        } else if b & 0b1111_0000 == 0b1110_0000 {
            3
        } else if b & 0b1111_1000 == 0b1111_0000 {
            4
        } else {
            // Not a valid lead byte — leave it for lossy to replace.
            return len;
        };
        let have = len - i;
        return if have < expected { i } else { len };
    }
    // No lead byte in the trailing window. Either the buffer is empty or
    // it ends with stray continuation bytes; either way, don't hold back.
    len
}

#[cfg(test)]
mod tests {
    use super::utf8_safe_split;

    #[test]
    fn git_status_of_this_repo_runs_through_timeout_wrapper() {
        let repo = env!("CARGO_MANIFEST_DIR");
        assert!(super::git_branch_blocking(repo).is_some());
        assert!(super::git_status_blocking(repo).is_some());
        assert!(super::git_status_blocking("/").is_none());
    }

    #[test]
    fn holds_back_split_three_byte_char() {
        // `❯` is E2 9D AF. Split after the lead byte.
        let bytes = b"hi \xe2";
        assert_eq!(utf8_safe_split(bytes), 3);
        let bytes = b"hi \xe2\x9d";
        assert_eq!(utf8_safe_split(bytes), 3);
        let bytes = b"hi \xe2\x9d\xaf";
        assert_eq!(utf8_safe_split(bytes), 6);
    }

    #[test]
    fn holds_back_split_four_byte_char() {
        // U+1F600 is F0 9F 98 80.
        let bytes = b"x\xf0\x9f\x98";
        assert_eq!(utf8_safe_split(bytes), 1);
    }

    #[test]
    fn passes_through_ascii() {
        assert_eq!(utf8_safe_split(b"hello"), 5);
        assert_eq!(utf8_safe_split(b""), 0);
    }

    #[test]
    fn does_not_hold_back_invalid_bytes() {
        // Stray continuation byte at the end is invalid, not incomplete —
        // let lossy replace it instead of carrying forever.
        let bytes = b"x\x80";
        assert_eq!(utf8_safe_split(bytes), 2);
    }

    #[cfg(not(windows))]
    #[test]
    fn shell_integration_bodies_emit_osc133() {
        // The init files are opaque strings — assert the load-bearing marks
        // and guards are present so a refactor can't silently drop them.
        let (_, envs) = super::osc7_wiring("/bin/zsh");
        let zdotdir = envs
            .iter()
            .find(|(k, _)| k == "ZDOTDIR")
            .map(|(_, v)| std::path::PathBuf::from(v))
            .expect("zsh should wire ZDOTDIR");
        for stub in [".zshenv", ".zprofile"] {
            assert!(zdotdir.join(stub).is_file(), "missing {stub}");
        }
        let body = std::fs::read_to_string(zdotdir.join(".zshrc")).unwrap();
        assert!(body.contains("unset SHELLBOARD_USER_ZDOTDIR"));
        assert!(body.contains("133;A"));
        assert!(body.contains("133;C"));
        assert!(body.contains("133;D"));
        assert!(body.contains("_shellboard_cmd_ran"));
        assert!(body.contains("POWERLEVEL9K_INSTANT_PROMPT=off"));

        let (args, _) = super::osc7_wiring("/bin/bash");
        assert_eq!(args[0], "--rcfile");
        let rc = std::fs::read_to_string(&args[1]).unwrap();
        assert!(rc.contains("133;A") && rc.contains("133;C") && rc.contains("133;D"));
        assert!(rc.contains("trap -p DEBUG"));

        let (args, _) = super::osc7_wiring("/usr/bin/fish");
        let joined = args.join(" ");
        assert!(joined.contains("133;A") && joined.contains("133;D"));
    }
}

/// Per-user directory for the shell init files. Never a shared, predictable
/// path: on Linux `temp_dir()` is the world-writable /tmp, where another
/// user could pre-create the dir and plant a `.zshenv` that our ZDOTDIR
/// would then run in this user's shells. Prefers `$XDG_RUNTIME_DIR` (already
/// per-user, 0700); the dir is created 0700, and an existing one must be a
/// real directory owned by us and not group/world-writable.
#[cfg(not(windows))]
fn shell_init_dir() -> Option<std::path::PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};

    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join(format!("shellboard-shell-init-{uid}"));
    match std::fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return None,
    }
    let meta = std::fs::symlink_metadata(&dir).ok()?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o022 != 0 {
        return None;
    }
    Some(dir)
}

/// Write an init file so a shell starting concurrently (session restore
/// spawns many at once) never reads it half-written: unchanged content is
/// left alone, anything else goes to a temp file renamed into place.
#[cfg(not(windows))]
fn write_init_file(path: &std::path::Path, body: &str) -> std::io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);

    if std::fs::read_to_string(path).is_ok_and(|c| c == body) {
        return Ok(());
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let tmp = path.with_file_name(format!(
        "{name}.tmp-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// The user's nushell env.nu, where nushell itself would look: under
/// `$XDG_CONFIG_HOME`, else `~/.config` (Linux, and newer macOS setups), else
/// `~/Library/Application Support` (nushell's macOS default).
#[cfg(not(windows))]
fn nu_user_env_file() -> Option<std::path::PathBuf> {
    let home = std::path::PathBuf::from(std::env::var_os("HOME")?);
    let mut candidates = Vec::new();
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        candidates.push(std::path::PathBuf::from(xdg).join("nushell/env.nu"));
    }
    candidates.push(home.join(".config/nushell/env.nu"));
    candidates.push(home.join("Library/Application Support/nushell/env.nu"));
    candidates
        .into_iter()
        // A path containing the raw-string terminator can't be quoted safely.
        .find(|p| p.is_file() && !p.to_string_lossy().contains("'#"))
}

/// When shell integration is on, write a shell-specific init file into a
/// per-user dir (`shell_init_dir`) and wire it into the spawned shell:
///   zsh  → ZDOTDIR  (stub .zshenv/.zprofile/.zshrc that run the user's own
///                    files, hand ZDOTDIR back, then add hooks)
///   bash → --rcfile (sources ~/.bashrc then appends PROMPT_COMMAND + traps)
///   fish → --init-command
///
/// The hooks emit OSC 7 (cwd tracking for session restore) and OSC 133
/// prompt marks (A = prompt, C = command start, D;<code> = command end)
/// that the frontend turns into prompt jumping, the failed-command dot and
/// long-command notifications.
///
/// Returns the list of extra args and any env var overrides the caller must
/// apply on the CommandBuilder.
#[cfg(not(windows))]
fn osc7_wiring(shell_path: &str) -> (Vec<String>, Vec<(String, String)>) {
    let base = shell_basename(shell_path);
    // Best-effort; if we can't get a safe dir or write the init file we just
    // skip injection.
    let Some(tmp) = shell_init_dir() else {
        return (Vec::new(), Vec::new());
    };

    match base {
        "zsh" => {
            // ZDOTDIR points zsh at our stubs; each one runs the user's own
            // file with ZDOTDIR set back to theirs, and .zshrc hands ZDOTDIR
            // back for good — so /etc/zshrc's HISTFILE, the user's .zlogin
            // and child zsh processes all see the user's real setup.
            let zshenv = r#"# Shellboard shell integration — see .zshrc in this directory.
_sb_dir="$ZDOTDIR"
_sb_user="${SHELLBOARD_USER_ZDOTDIR:-$HOME}"
if [[ "$_sb_user" != "$_sb_dir" && -f "$_sb_user/.zshenv" ]]; then
  # As in any terminal: ZDOTDIR is unset here unless the user had one, so
  # `${ZDOTDIR:-~/.config/zsh}` / `: ${ZDOTDIR:=...}` in ~/.zshenv take effect.
  if [[ -n "${SHELLBOARD_USER_ZDOTDIR-}" ]]; then
    ZDOTDIR="$_sb_user"
  else
    unset ZDOTDIR
  fi
  source "$_sb_user/.zshenv"
  # An XDG-style ~/.zshenv moves ZDOTDIR (e.g. ~/.config/zsh): follow it.
  _sb_user="${ZDOTDIR:-$HOME}"
  ZDOTDIR="$_sb_dir"
fi
"#;
            let zprofile = r#"# Shellboard shell integration — see .zshrc in this directory.
if [[ "$_sb_user" != "$_sb_dir" && -f "$_sb_user/.zprofile" ]]; then
  ZDOTDIR="$_sb_user"
  source "$_sb_user/.zprofile"
  ZDOTDIR="$_sb_dir"
fi
"#;
            let zshrc_head = r#"# Shellboard shell integration (OSC 7 cwd + OSC 133 marks)
# powerlevel10k's "instant prompt" paints a provisional prompt at startup
# and repaints the screen ~1 s later when real init finishes — that repaint
# yanks a restored scrollback out of view (session restore / reopen tab).
# Disable the two-phase repaint for shells we spawn; the prompt simply
# appears once init completes.
export POWERLEVEL9K_INSTANT_PROMPT=off
# /etc/zshrc (macOS) ran while ZDOTDIR pointed here and put the history file
# in this temp dir; send it back to where the user's zsh keeps it.
if [[ "${HISTFILE-}" == "$_sb_dir/.zsh_history" ]]; then
  HISTFILE="$_sb_user/.zsh_history"
fi
# Hand ZDOTDIR back before the user's .zshrc: it sees the value it expects,
# zsh reads the user's .zlogin from it, and child shells inherit it.
if [[ -n "${SHELLBOARD_USER_ZDOTDIR-}" || "$_sb_user" != "$HOME" ]]; then
  export ZDOTDIR="$_sb_user"
else
  unset ZDOTDIR
fi
unset SHELLBOARD_USER_ZDOTDIR
if [[ "$_sb_user" != "$_sb_dir" && -f "$_sb_user/.zshrc" ]]; then
  source "$_sb_user/.zshrc"
fi
unset _sb_dir _sb_user
"#;
            let zshrc_hooks = r#"_shellboard_osc7() { printf '\e]7;file://%s%s\e\\' "${HOST:-$HOSTNAME}" "$PWD" }
typeset -ga chpwd_functions
chpwd_functions+=(_shellboard_osc7)
_shellboard_osc7
# OSC 133: D;<exit> after a command (guarded so the first prompt gets no D),
# A before each prompt, C when a command starts.
_shellboard_osc133_precmd() {
  local code=$?
  if [ -n "${_shellboard_cmd_ran:-}" ]; then
    printf '\e]133;D;%s\e\\' "$code"
  fi
  _shellboard_cmd_ran=""
  printf '\e]133;A\e\\'
}
_shellboard_osc133_preexec() {
  _shellboard_cmd_ran=1
  printf '\e]133;C\e\\'
}
typeset -ga precmd_functions preexec_functions
precmd_functions+=(_shellboard_osc133_precmd)
preexec_functions+=(_shellboard_osc133_preexec)
"#;
            let zshrc = format!("{zshrc_head}{zshrc_hooks}");
            if write_init_file(&tmp.join(".zshenv"), zshenv).is_err()
                || write_init_file(&tmp.join(".zprofile"), zprofile).is_err()
                || write_init_file(&tmp.join(".zshrc"), &zshrc).is_err()
            {
                return (Vec::new(), Vec::new());
            }
            let ours = tmp.to_string_lossy().to_string();
            // The user's own ZDOTDIR, if Shellboard was started with one (e.g.
            // from a terminal). Empty means "unset" to the stubs.
            let user_zdotdir = std::env::var("ZDOTDIR")
                .ok()
                .filter(|v| !v.is_empty() && *v != ours)
                .unwrap_or_default();
            (
                Vec::new(),
                vec![
                    ("ZDOTDIR".into(), ours),
                    ("SHELLBOARD_USER_ZDOTDIR".into(), user_zdotdir),
                ],
            )
        }
        "bash" => {
            let rc = tmp.join("shellboard.bashrc");
            let body = r#"# Shellboard shell integration (OSC 7 cwd + OSC 133 marks)
# --rcfile forces bash into non-login mode, so source the profile files
# manually so PATH additions from ~/.bash_profile still apply.
[ -f "/etc/profile" ] && source "/etc/profile"
if [ -f "$HOME/.bash_profile" ]; then source "$HOME/.bash_profile"
elif [ -f "$HOME/.bash_login" ]; then source "$HOME/.bash_login"
elif [ -f "$HOME/.profile" ]; then source "$HOME/.profile"
fi
[ -f "$HOME/.bashrc" ] && source "$HOME/.bashrc"
_shellboard_osc7() { printf '\e]7;file://%s%s\e\\' "${HOSTNAME}" "$PWD"; }
case "$PROMPT_COMMAND" in
    *_shellboard_osc7*) ;;
    *) PROMPT_COMMAND="_shellboard_osc7${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
esac
_shellboard_osc7
# OSC 133 prompt marks. The prompt handler must run FIRST in PROMPT_COMMAND
# so `$?` is still the user command's exit code — prepending it after the
# OSC 7 prepend above puts it at the front.
_shellboard_osc133_prompt() {
  local code=$?
  if [ -n "${_shellboard_cmd_ran:-}" ]; then
    printf '\e]133;D;%s\e\\' "$code"
  fi
  _shellboard_cmd_ran=""
  printf '\e]133;A\e\\'
}
case "$PROMPT_COMMAND" in
    *_shellboard_osc133_prompt*) ;;
    *) PROMPT_COMMAND="_shellboard_osc133_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
esac
# C (command start) via DEBUG trap — best-effort: installed only when the
# user has no DEBUG trap of their own. Skips commands that are part of
# PROMPT_COMMAND itself.
_shellboard_osc133_preexec() {
  [ -n "${_shellboard_cmd_ran:-}" ] && return 0
  case ";$PROMPT_COMMAND;" in
    *";$BASH_COMMAND;"*) return 0 ;;
  esac
  _shellboard_cmd_ran=1
  printf '\e]133;C\e\\'
}
if [ -z "$(trap -p DEBUG)" ]; then
  trap '_shellboard_osc133_preexec' DEBUG
fi
"#;
            if write_init_file(&rc, body).is_err() {
                return (Vec::new(), Vec::new());
            }
            (
                vec!["--rcfile".into(), rc.to_string_lossy().to_string()],
                Vec::new(),
            )
        }
        "fish" => {
            // Fish: OSC 7 + OSC 133 via --init-command (repeatable flag).
            // fish_postexec fires only after a real command, so D needs no
            // first-prompt guard.
            let osc7 = "function _shellboard_osc7 --on-variable PWD; printf '\\e]7;file://%s%s\\e\\\\' $hostname $PWD; end; _shellboard_osc7";
            let osc133 = "function _shellboard_osc133_prompt --on-event fish_prompt; printf '\\e]133;A\\e\\\\'; end; function _shellboard_osc133_preexec --on-event fish_preexec; printf '\\e]133;C\\e\\\\'; end; function _shellboard_osc133_postexec --on-event fish_postexec; printf '\\e]133;D;%s\\e\\\\' $status; end";
            (
                vec![
                    "--init-command".into(),
                    osc7.into(),
                    "--init-command".into(),
                    osc133.into(),
                ],
                Vec::new(),
            )
        }
        "nu" | "nushell" => {
            // Nushell: write a custom env script that (a) sources the
            // user's env.nu if present, (b) installs a PWD env_change hook
            // emitting OSC 7. Loaded via --env-config which REPLACES the
            // default env config — so sourcing the user's env.nu is how we
            // preserve their customizations.
            //
            // Syntax targets nushell 0.90+; older versions may reject the
            // string interpolation or upsert pattern. Best-effort.
            let env_file = tmp.join("shellboard-env.nu");
            // `source` needs a path known at parse time (a `let` variable is
            // rejected, which made the whole file fail), and the file must
            // exist — so resolve the user's env.nu here and write it in as a
            // literal, or leave the line out.
            let source_line = nu_user_env_file()
                .map(|p| format!("source r#'{}'#\n", p.display()))
                .unwrap_or_default();
            let body_tail = r#"
# Install OSC 7 hook on PWD change. Replaces any existing PWD hooks.
$env.config = ($env.config? | default {})
$env.config.hooks = ($env.config.hooks? | default {})
$env.config.hooks.env_change = ($env.config.hooks.env_change? | default {})
$env.config.hooks.env_change.PWD = [
    {|before, after|
        let host = (try { hostname | str trim } catch { "" })
        print -n $"(char esc)]7;file://($host)($after)(char esc)\\"
    }
]

# OSC 133 marks — same best-effort caveat as above (syntax targets 0.90+).
$env.config.hooks.pre_prompt = ($env.config.hooks.pre_prompt? | default []) ++ [{||
    if ($env.SHELLBOARD_CMD_RAN? | default "") == "1" {
        print -n $"(char esc)]133;D;($env.LAST_EXIT_CODE)(char esc)\\"
    }
    $env.SHELLBOARD_CMD_RAN = "0"
    print -n $"(char esc)]133;A(char esc)\\"
}]
$env.config.hooks.pre_execution = ($env.config.hooks.pre_execution? | default []) ++ [{||
    $env.SHELLBOARD_CMD_RAN = "1"
    print -n $"(char esc)]133;C(char esc)\\"
}]
"#;
            let body = format!(
                "# Shellboard OSC 7 tracking for nushell.\n\
                 # Loaded via --env-config, so the user's env.nu is sourced here.\n\
                 {source_line}{body_tail}"
            );
            if write_init_file(&env_file, &body).is_err() {
                return (Vec::new(), Vec::new());
            }
            (
                vec![
                    "--env-config".into(),
                    env_file.to_string_lossy().to_string(),
                ],
                Vec::new(),
            )
        }
        _ => (Vec::new(), Vec::new()),
    }
}

/// The shell spawned when settings don't name one.
fn resolve_default_shell() -> String {
    #[cfg(windows)]
    {
        ["pwsh.exe", "powershell.exe", "cmd.exe"]
            .into_iter()
            .find(|c| which::which(c).is_ok())
            .unwrap_or("cmd.exe")
            .to_string()
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/bin/sh".to_string())
    }
}

/// Path of the default shell, for the status bar (it used to guess from the
/// user agent: "bash" for every Linux user, "zsh" for every Mac). Async: the
/// Windows lookup walks PATH.
#[tauri::command]
pub async fn default_shell_path() -> String {
    resolve_default_shell()
}

/// Whether `path` is a directory — dropped paths must be folders to become
/// projects. Async: a stat on a network mount can stall.
#[tauri::command]
pub async fn is_directory(path: String) -> bool {
    tokio::task::spawn_blocking(move || std::path::Path::new(&path).is_dir())
        .await
        .unwrap_or(false)
}

fn default_shell(
    cwd: Option<String>,
    auto_cwd_tracking: bool,
    shell_override: Option<String>,
    shell_args: Option<Vec<String>>,
    pane_id: &str,
) -> CommandBuilder {
    #[cfg(windows)]
    let mut cmd = {
        let _ = auto_cwd_tracking; // not supported on Windows for now
        let _ = &shell_args;
        let exe = if let Some(p) = shell_override.as_ref().filter(|s| !s.trim().is_empty()) {
            p.clone()
        } else {
            resolve_default_shell()
        };
        let mut c = CommandBuilder::new(exe);
        if let Some(args) = &shell_args {
            for a in args {
                c.arg(a);
            }
        }
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let shell = shell_override
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(resolve_default_shell);
        let mut c = CommandBuilder::new(&shell);

        // Integration args go first: bash only accepts long options such as
        // `--rcfile` before single-letter ones, so after a user's `-i` they
        // were rejected or ignored.
        if auto_cwd_tracking {
            let (args, envs) = osc7_wiring(&shell);
            for a in args {
                c.arg(a);
            }
            for (k, v) in envs {
                c.env(k, v);
            }
        }

        // If the user provided explicit shell args, they own argv entirely
        // (we don't auto-add `-l`). Otherwise default to login mode for
        // known POSIX shells so ~/.zprofile / .bash_profile / fish config
        // get sourced and PATH reflects the user's real environment.
        if let Some(args) = &shell_args {
            for a in args {
                c.arg(a);
            }
        } else {
            let base = shell_basename(&shell);
            // Login shell unless it would conflict with OSC 7 injection:
            // bash in login mode ignores `--rcfile`, so the OSC 7 hook
            // wouldn't load. The bash rc file sources the profile itself.
            let use_login = match base {
                "bash" => !auto_cwd_tracking,
                "zsh" | "sh" | "fish" | "dash" | "ksh" => true,
                _ => false,
            };
            if use_login {
                c.arg("-l");
            }
        }
        c
    };

    // TERM / COLORTERM are not set when the app is launched from Finder or
    // a Linux app menu — unlike when launched from an existing terminal.
    // Without TERM, the shell can't load proper terminfo and readline
    // breaks in subtle ways (backspace echo, arrow keys, colors).
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Shellboard");
    if let Some(v) = option_env!("CARGO_PKG_VERSION") {
        cmd.env("TERM_PROGRAM_VERSION", v);
    }
    // Lets agent hooks running in this terminal report back to this panel.
    if let Some(server) = agent_status::server_info() {
        cmd.env("SHELLBOARD_PANE_ID", pane_id);
        cmd.env("SHELLBOARD_AGENT_PORT", server.port.to_string());
        cmd.env("SHELLBOARD_AGENT_TOKEN", &server.token);
    } else {
        // Never pass on stale values inherited from another Shellboard.
        cmd.env_remove("SHELLBOARD_PANE_ID");
        cmd.env_remove("SHELLBOARD_AGENT_PORT");
        cmd.env_remove("SHELLBOARD_AGENT_TOKEN");
    }

    let resolved_cwd = cwd.or_else(default_home);
    if let Some(dir) = resolved_cwd {
        cmd.cwd(dir);
    }
    cmd
}

#[tauri::command]
pub fn home_dir() -> String {
    default_home().unwrap_or_else(|| "/".to_string())
}

/// Build a `git -C <path>` command with stdin closed so git can never block
/// waiting for input, and — on Windows — the `CREATE_NO_WINDOW` flag so a
/// console window doesn't flash each time git runs under our GUI-subsystem
/// process. Always run the resulting command on a blocking thread, never the
/// Tauri main thread (a slow/hung git would otherwise freeze the whole UI).
fn git_command(path: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new("git");
    // These run every few seconds in the background, so they must stay out
    // of the user's way: `--no-optional-locks` keeps `git status` from
    // taking .git/index.lock to refresh the index (which made the user's own
    // commit/rebase fail with "index.lock exists"), and disabling
    // core.fsmonitor stops a repo's .git/config from running an arbitrary
    // hook command just because a terminal cd'd into it.
    cmd.arg("-C")
        .arg(path)
        .arg("--no-optional-locks")
        .args(["-c", "core.fsmonitor=false"])
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // winbase.h CREATE_NO_WINDOW — suppress the console window Windows
        // would otherwise allocate for git.exe (a console subsystem binary)
        // when spawned from our windowed process.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Upper bound for one polled git call. A hung git (network FS, a stuck
/// credential/fsmonitor helper) would otherwise pin a blocking thread and a
/// git process per poll, every few seconds, forever.
const GIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Like `Command::output()`, but kills git and returns None after
/// `GIT_TIMEOUT`. stdout is drained on a helper thread so a large
/// `git status` can't deadlock on a full pipe while we wait.
fn git_output_with_timeout(
    mut cmd: std::process::Command,
) -> Option<std::process::Output> {
    use std::io::Read;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + GIT_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                // Timed out (or try_wait failed): kill and reap, so no zombie
                // and the reader sees EOF and finishes.
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return None;
            }
        }
    };
    let stdout = reader.join().ok()?;
    Some(std::process::Output {
        status,
        stdout,
        stderr: Vec::new(),
    })
}

fn git_branch_blocking(path: &str) -> Option<String> {
    let mut cmd = git_command(path);
    cmd.args(["rev-parse", "--abbrev-ref", "HEAD"]);
    let out = git_output_with_timeout(cmd)?;
    if !out.status.success() {
        return None;
    }
    let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if name.is_empty() { None } else { Some(name) }
}

/// Return the current git branch name for a directory, or None if the
/// directory isn't a git repo / git isn't installed. The `git` invocation runs
/// on a blocking thread (via `spawn_blocking`) so it never stalls the main
/// thread's event loop, even if git is slow to start or hangs.
#[tauri::command]
pub async fn git_branch(path: String) -> Option<String> {
    tokio::task::spawn_blocking(move || git_branch_blocking(&path))
        .await
        .ok()
        .flatten()
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub branch: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: u32,
    pub modified: u32,
    pub untracked: u32,
    pub conflicts: u32,
}

/// Parse `git status --porcelain=v2 --branch` output into a GitStatus.
/// Porcelain v2 is designed for machine consumption — the format is stable
/// across git versions. See `git help status` "--porcelain=v2" section.
fn parse_status_v2(text: &str) -> GitStatus {
    let mut s = GitStatus::default();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            let rest = rest.trim();
            if rest != "(detached)" {
                s.branch = Some(rest.to_string());
            } else {
                s.branch = Some("(detached)".to_string());
            }
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            // e.g. "+2 -1"
            let mut parts = rest.split_whitespace();
            if let Some(a) = parts.next() {
                s.ahead = a.trim_start_matches('+').parse().unwrap_or(0);
            }
            if let Some(b) = parts.next() {
                s.behind = b.trim_start_matches('-').parse().unwrap_or(0);
            }
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            // Tracked changes. Char layout: "1 XY ...". X = staged status,
            // Y = unstaged status. '.' means unchanged in that column.
            let xy: Vec<char> = line.chars().skip(2).take(2).collect();
            if xy.len() == 2 {
                if xy[0] != '.' {
                    s.staged += 1;
                }
                if xy[1] != '.' {
                    s.modified += 1;
                }
            }
        } else if line.starts_with("u ") {
            s.conflicts += 1;
        } else if line.starts_with("? ") {
            s.untracked += 1;
        }
    }
    s
}

fn git_status_blocking(path: &str) -> Option<GitStatus> {
    let mut cmd = git_command(path);
    cmd.args(["status", "--porcelain=v2", "--branch"]);
    let out = git_output_with_timeout(cmd)?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Some(parse_status_v2(&text))
}

/// Full status for a directory: branch, dirty counts, ahead/behind vs upstream.
/// Returns None if the path isn't a git repo. Runs the `git` invocation on a
/// blocking thread so a slow/hung git never freezes the main thread — this is
/// polled every 5 s from the frontend and fires immediately when a project's
/// terminal cwd is first set.
#[tauri::command]
pub async fn git_status(path: String) -> Option<GitStatus> {
    tokio::task::spawn_blocking(move || git_status_blocking(&path))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub async fn spawn_pty(
    app: AppHandle,
    state: State<'_, PtyManager>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    auto_cwd_tracking: Option<bool>,
    shell_path: Option<String>,
    shell_args: Option<Vec<String>>,
) -> Result<String, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty failed: {e}"))?;

    let id = uuid::Uuid::new_v4().to_string();
    let cmd = default_shell(
        cwd,
        auto_cwd_tracking.unwrap_or(false),
        shell_path,
        shell_args,
        &id,
    );
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("spawn_command failed: {e}"))?;
    // Snapshot the shell pid now — the running-apps detector walks
    // descendants of this pid.
    let shell_pid = child.process_id();
    let killer = Mutex::new(child.clone_killer());
    let exited = Arc::new(Mutex::new(false));

    // Drop the slave so the child is the only holder of the slave fd;
    // otherwise the reader won't see EOF when the child exits.
    drop(pair.slave);

    // A dedicated thread owns the child and reaps it the moment it exits —
    // even if the reader never sees EOF (see below), and on every error path
    // from here on, so nothing is left as a zombie.
    let (exit_tx, exit_rx) = std::sync::mpsc::channel::<()>();
    {
        let exited = exited.clone();
        std::thread::Builder::new()
            .name("pty-wait".into())
            .spawn(move || {
                let _ = child.wait();
                if let Ok(mut e) = exited.lock() {
                    *e = true;
                }
                let _ = exit_tx.send(());
            })
            .map_err(|e| format!("spawn waiter failed: {e}"))?;
    }
    let fail = |msg: String| {
        terminate_child(&killer, &exited, shell_pid);
        msg
    };

    let writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(e) => return Err(fail(format!("take_writer failed: {e}"))),
    };
    let reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => return Err(fail(format!("try_clone_reader failed: {e}"))),
    };

    let (input, input_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let writer_thread = std::thread::Builder::new()
        .name("pty-write".into())
        .spawn(move || {
            let mut writer = writer;
            // Ends when the session (the only Sender) is dropped, or the PTY
            // stops accepting input.
            while let Ok(data) = input_rx.recv() {
                if writer.write_all(&data).and_then(|()| writer.flush()).is_err() {
                    break;
                }
            }
        });
    if let Err(e) = writer_thread {
        return Err(fail(format!("spawn writer failed: {e}")));
    }

    let data_event = format!("pty://{id}/data");
    let exit = Arc::new(ExitOnce {
        fired: AtomicBool::new(false),
        app: app.clone(),
        event: format!("pty://{id}/exit"),
    });
    let flow = Arc::new(Flow::default());

    let session = PtySession {
        input,
        master: Arc::new(Mutex::new(pair.master)),
        killer,
        exited,
        flow: flow.clone(),
        shell_pid,
    };

    // Insert, or hand the session back if the map is poisoned. The guard
    // must be gone before any await (it isn't Send).
    let rejected = match state.sessions.lock() {
        Ok(mut sessions) => {
            sessions.insert(id.clone(), session);
            None
        }
        Err(e) => Some((format!("lock poisoned: {e}"), session)),
    };
    if let Some((msg, session)) = rejected {
        // Dropping the session terminates the shell (blocking — keep it off
        // the async workers).
        let _ = tokio::task::spawn_blocking(move || drop(session)).await;
        return Err(msg);
    }

    // Reader is blocking I/O — run on a dedicated blocking task. It forwards
    // raw bytes to an async emitter task that coalesces bursts into fewer,
    // larger `data` events: under heavy output (builds, `cat` of a big file)
    // one event per 8 KB read floods the IPC bridge with per-event JSON
    // serialization the frontend can't keep up with. The queue is bounded:
    // when the emitter waits for the frontend (attach, acks), the reader
    // blocks, the kernel buffer fills, and the program writing output is
    // paused instead of memory growing without limit.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(READ_QUEUE_CHUNKS);

    let app_for_emitter = app.clone();
    let exit_for_emitter = exit.clone();
    let flow_for_emitter = flow.clone();
    tauri::async_runtime::spawn(async move {
        let flow = flow_for_emitter;
        // Hold everything until the frontend has its listeners up
        // (attach_pty): output and the exit event emitted before that went
        // to nobody — a shell failing at startup left a dead panel, and the
        // shell's first escape sequences were lost.
        if !flow.is_attached.load(Ordering::SeqCst) {
            let _ = tokio::time::timeout(ATTACH_TIMEOUT, flow.attached.notified()).await;
        }
        // Cap a coalesced batch so a single event payload stays bounded.
        const MAX_BATCH: usize = 64 * 1024;
        // Carries 0–3 trailing bytes that look like the start of an
        // incomplete multi-byte UTF-8 sequence, so we don't decode a
        // chunk-boundary split as replacement chars. e.g. `❯` is E2 9D AF
        // and a read that ends mid-glyph would otherwise emit `��`.
        let mut pending: Vec<u8> = Vec::new();
        while let Some(chunk) = rx.recv().await {
            if flow.closed.load(Ordering::SeqCst) {
                // Keep draining so a job holding the terminal never blocks.
                pending.clear();
                continue;
            }
            pending.extend_from_slice(&chunk);
            // Drain whatever the reader already queued. Batching kicks in
            // exactly when output outpaces emission; an interactive keystroke
            // echo (empty queue) is emitted with zero added latency.
            while pending.len() < MAX_BATCH {
                match rx.try_recv() {
                    Ok(next) => pending.extend_from_slice(&next),
                    Err(_) => break,
                }
            }
            let split = utf8_safe_split(&pending);
            if split == 0 {
                continue; // only an incomplete sequence so far — wait for more
            }
            let tail = pending.split_off(split);
            let data = String::from_utf8_lossy(&pending).to_string();
            pending = tail;
            if app_for_emitter
                .emit(&data_event, PtyDataPayload { data })
                .is_err()
            {
                // Webview is gone. Dropping rx makes the reader's send fail,
                // which stops the read loop and reaps the session.
                return;
            }
            // Flow control: wait while the frontend is too far behind
            // (xterm parsing slower than the program writes).
            flow.unacked.fetch_add(1, Ordering::SeqCst);
            while flow.unacked.load(Ordering::SeqCst) >= MAX_UNACKED_BATCHES
                && !flow.closed.load(Ordering::SeqCst)
            {
                if tokio::time::timeout(ACK_TIMEOUT, flow.acked.notified())
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
        // Channel closed — the reader hit EOF. Flush whatever's still
        // buffered (an incomplete sequence will never complete now, so let
        // lossy substitute replacement chars), then notify the frontend that
        // this PTY has ended so it can remove the panel.
        if !pending.is_empty() && !flow.closed.load(Ordering::SeqCst) {
            let data = String::from_utf8_lossy(&pending).to_string();
            let _ = app_for_emitter.emit(&data_event, PtyDataPayload { data });
        }
        exit_for_emitter.fire();
    });

    let app_for_reader = app.clone();
    let id_for_reader = id.clone();
    let exit_for_reader = exit.clone();
    tokio::task::spawn_blocking(move || {
        let mut reader = reader;
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break, // EOF, child exited
                Ok(n) => {
                    if tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break; // emitter gone (webview closed)
                    }
                }
                Err(_) => break,
            }
        }
        // Close the channel so the emitter flushes and emits the exit event.
        drop(tx);
        // Keep the session until the emitter has delivered that exit (it
        // waits for attach_pty): removed earlier, a shell that died before
        // its panel attached made attach_pty fail, and the panel sat out the
        // whole ATTACH_TIMEOUT before closing. Bounded in case the emitter
        // is gone.
        let deadline = std::time::Instant::now() + ATTACH_TIMEOUT + EOF_AFTER_EXIT_GRACE;
        while !exit_for_reader.fired.load(Ordering::SeqCst)
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        // Reap the session ourselves instead of relying on the frontend's
        // kill_pty round-trip — if the exit event is missed (webview gone,
        // listener already torn down) the session would otherwise leak its
        // PTY slot forever. kill_pty on the removed id stays a no-op Ok.
        remove_session(&app_for_reader, &id_for_reader);
    });

    // The reader only sees EOF once *every* holder of the terminal closes it.
    // A background job that outlives the shell (`cmd &` + `disown`, a nohup'd
    // server) keeps it open, and the panel used to stay up with a dead
    // shell. When the shell has exited and EOF doesn't follow shortly, end
    // the session anyway; the job keeps running, detached from the panel.
    let app_for_watch = app.clone();
    let id_for_watch = id.clone();
    let exit_for_watch = exit.clone();
    let _ = std::thread::Builder::new()
        .name("pty-exit-watch".into())
        .spawn(move || {
            if exit_rx.recv().is_err() {
                return;
            }
            let deadline = std::time::Instant::now() + EOF_AFTER_EXIT_GRACE;
            while std::time::Instant::now() < deadline {
                if exit_for_watch.fired.load(Ordering::SeqCst) {
                    return; // normal path: EOF arrived, emitter ended it
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            if exit_for_watch.fired.load(Ordering::SeqCst) {
                return;
            }
            // Don't announce the exit to a panel that isn't listening yet.
            let attach_deadline = std::time::Instant::now() + ATTACH_TIMEOUT;
            while !flow.is_attached.load(Ordering::SeqCst)
                && std::time::Instant::now() < attach_deadline
            {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            exit_for_watch.fire();
            remove_session(&app_for_watch, &id_for_watch);
        });

    Ok(id)
}

/// Drop a session from the manager (terminating its shell if still alive).
/// Call from a blocking-capable thread. try_state: during process teardown
/// managed state may already be gone, and state() would panic.
fn remove_session(app: &AppHandle, id: &str) {
    let session = app.try_state::<PtyManager>().and_then(|state| {
        state
            .sessions
            .lock()
            .ok()
            .and_then(|mut sessions| sessions.remove(id))
    });
    drop(session);
}

fn session_flow(state: &PtyManager, id: &str) -> Result<Arc<Flow>, String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|e| format!("lock poisoned: {e}"))?;
    let session = sessions.get(id).ok_or_else(|| format!("no session {id}"))?;
    Ok(session.flow.clone())
}

/// The frontend's listeners for this PTY are up: start delivering output.
#[tauri::command]
pub async fn attach_pty(state: State<'_, PtyManager>, id: String) -> Result<(), String> {
    let flow = session_flow(&state, &id)?;
    // A (re)mounted panel starts with nothing outstanding; acks the previous
    // instance never sent must not count against it.
    flow.unacked.store(0, Ordering::SeqCst);
    flow.acked.notify_one();
    flow.is_attached.store(true, Ordering::SeqCst);
    flow.attached.notify_one();
    Ok(())
}

/// The frontend finished processing `count` data events (xterm write
/// callbacks fired), letting a paused emitter continue.
#[tauri::command]
pub async fn ack_pty(
    state: State<'_, PtyManager>,
    id: String,
    count: usize,
) -> Result<(), String> {
    let flow = session_flow(&state, &id)?;
    let _ = flow
        .unacked
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |v| {
            Some(v.saturating_sub(count))
        });
    flow.acked.notify_one();
    Ok(())
}

/// Synchronous on purpose: sync commands run in arrival order on the main
/// thread, which keeps keystrokes in order (separate async tasks could
/// reorder them). It only hands the bytes to the session's writer thread,
/// so it never blocks on the PTY.
#[tauri::command]
pub fn write_to_pty(state: State<'_, PtyManager>, id: String, data: String) -> Result<(), String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|e| format!("lock poisoned: {e}"))?;
    let session = sessions.get(&id).ok_or_else(|| format!("no session {id}"))?;
    session
        .input
        .send(data.into_bytes())
        .map_err(|_| format!("session {id} no longer accepts input"))
}

#[tauri::command]
pub async fn resize_pty(
    state: State<'_, PtyManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let master = {
        let sessions = state
            .sessions
            .lock()
            .map_err(|e| format!("lock poisoned: {e}"))?;
        let session = sessions.get(&id).ok_or_else(|| format!("no session {id}"))?;
        session.master.clone()
    };
    let master = master.lock().map_err(|e| format!("lock poisoned: {e}"))?;
    master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("resize failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn kill_pty(state: State<'_, PtyManager>, id: String) -> Result<(), String> {
    let session = state
        .sessions
        .lock()
        .map_err(|e| format!("lock poisoned: {e}"))?
        .remove(&id);
    if let Some(session) = session {
        // Drop kills + waits (reaps) the child — blocking process teardown,
        // so keep it off the async worker pool.
        tokio::task::spawn_blocking(move || drop(session))
            .await
            .map_err(|e| format!("join failed: {e}"))?;
    }
    Ok(())
}

/// A non-shell process running inside a terminal, surfaced by `running_apps_snapshot`.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningApp {
    /// pid of the chosen descendant process.
    pub pid: u32,
    /// Short executable name, e.g. "node", "vim", "python3".
    pub name: String,
    /// Best-effort full command line (argv joined), trimmed. Falls back to the
    /// name when the kernel doesn't expose argv.
    pub command: String,
    /// Resident set size (RSS) in bytes of the chosen process plus all of its
    /// descendants. Approximate — summing RSS double-counts shared pages.
    pub memory_bytes: u64,
}

/// Whether `name` is one of the shells we spawn / nest. Used to skip the shell
/// itself (and intermediate wrapper shells) when deciding what's "running".
fn is_shell_name(name: &str) -> bool {
    // Login shells may report argv[0] as "-zsh".
    let n = name.strip_prefix('-').unwrap_or(name);
    matches!(
        shell_basename(n),
        "zsh" | "bash" | "sh" | "dash" | "fish" | "ksh" | "nu" | "nushell" | "tcsh" | "csh"
            | "cmd" | "cmd.exe" | "powershell" | "powershell.exe" | "pwsh" | "pwsh.exe"
    )
}

/// Walk the descendants of `shell_pid` and pick the process that best represents
/// "what's running" in that terminal: the shallowest non-shell descendant (the
/// command the user typed; deeper processes are its workers), breaking ties by
/// lowest pid for determinism. Returns None when the shell is idle (only shells
/// below it). Keeps descending through intermediate shells so that, e.g.,
/// `npm` spawning `sh -c "node ..."` still surfaces `node`.
fn pick_running_app(
    shell_pid: Pid,
    sys: &System,
    children: &HashMap<Pid, Vec<Pid>>,
) -> Option<RunningApp> {
    let mut best: Option<(u32, Pid)> = None; // (depth, pid)
    let mut queue: std::collections::VecDeque<(Pid, u32)> = std::collections::VecDeque::new();
    if let Some(kids) = children.get(&shell_pid) {
        for &k in kids {
            queue.push_back((k, 1));
        }
    }
    while let Some((pid, depth)) = queue.pop_front() {
        if let Some(proc_) = sys.process(pid) {
            let name = proc_.name().to_string_lossy();
            if !is_shell_name(&name) {
                let replace = match best {
                    None => true,
                    // Prefer shallower; at equal depth prefer the lower pid.
                    Some((bd, bp)) => depth < bd || (depth == bd && pid < bp),
                };
                if replace {
                    best = Some((depth, pid));
                }
            }
            if let Some(kids) = children.get(&pid) {
                for &k in kids {
                    queue.push_back((k, depth + 1));
                }
            }
        }
    }

    let (_, chosen) = best?;
    let proc_ = sys.process(chosen)?;
    let name = shell_basename(&proc_.name().to_string_lossy()).to_string();
    let command = proc_
        .cmd()
        .iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect::<Vec<String>>()
        .join(" ")
        .trim()
        .to_string();
    // Sum RSS of the chosen process plus all of its descendants, so a command
    // that spawns workers (a dev server, npm -> node, etc.) reports its full
    // footprint rather than just the parent.
    let memory_bytes = subtree_memory(chosen, sys, children);
    Some(RunningApp {
        pid: chosen.as_u32(),
        command: if command.is_empty() {
            name.clone()
        } else {
            command
        },
        name,
        memory_bytes,
    })
}

/// Sum the resident memory (bytes) of `root` and every descendant, using the
/// pre-built pid -> children map. RSS double-counts shared pages, so this is an
/// upper-bound approximation — fine for spotting heavy terminals.
fn subtree_memory(root: Pid, sys: &System, children: &HashMap<Pid, Vec<Pid>>) -> u64 {
    let mut total: u64 = 0;
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        if let Some(p) = sys.process(pid) {
            total += p.memory();
        }
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids.iter().copied());
        }
    }
    total
}

/// Shellboard's own memory footprint, distinct from the apps running inside
/// terminals (which `apps` reports).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfMemory {
    /// Best-effort RSS in bytes of the Shellboard process tree (the main process
    /// plus WebKit/helper descendants) with the terminal subtrees subtracted, so
    /// it reflects the app itself and not the programs the user runs in terminals.
    pub app_rss_bytes: u64,
    /// Number of live PTY sessions (terminals) currently open.
    pub terminal_count: usize,
}

/// Everything the Running-apps modal polls: the per-terminal app (with RSS) plus
/// Shellboard's own footprint — both derived from one process-table snapshot.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningAppsSnapshot {
    /// Non-shell app per session id (== mosaic leaf id). Idle shells are omitted.
    pub apps: HashMap<String, RunningApp>,
    pub self_memory: SelfMemory,
}

/// Single snapshot serving the Running-apps modal: the app running in each
/// terminal (with its subtree RSS) and Shellboard's own memory + terminal count.
/// Takes ONE process-table refresh regardless of terminal count. Polled from the
/// frontend (~2s) only while the modal is open.
///
/// `self_memory.app_rss_bytes` = RSS of the main process subtree minus every
/// tracked terminal-shell subtree. On macOS the WebView (where the xterm
/// scrollback buffers live) runs out-of-process; this captures it only if that
/// helper is a descendant of the main process, so treat the number as approximate.
#[tauri::command]
pub async fn running_apps_snapshot(
    state: State<'_, PtyManager>,
) -> Result<RunningAppsSnapshot, String> {
    // Copy out (sessionId, shell_pid) and the count, then release the lock.
    let (shell_pids, terminal_count): (Vec<(String, u32)>, usize) = {
        let sessions = state
            .sessions
            .lock()
            .map_err(|e| format!("lock poisoned: {e}"))?;
        (
            sessions
                .iter()
                .filter_map(|(id, s)| s.shell_pid.map(|p| (id.clone(), p)))
                .collect(),
            sessions.len(),
        )
    };

    // The full process-table refresh takes tens of ms on a busy machine —
    // run it on a blocking thread so the ~2 s poll never stalls the async
    // workers (or, as before this was async, the main thread / UI).
    tokio::task::spawn_blocking(move || {
        let main_pid = sysinfo::get_current_pid().map_err(|e| format!("current pid: {e}"))?;

        // One snapshot: process name + parent pid (always populated) + cmdline + RSS.
        let mut sys = System::new();
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing()
                .with_cmd(UpdateKind::Always)
                .with_memory(),
        );

        // Build pid -> children once from the snapshot.
        let mut children: HashMap<Pid, Vec<Pid>> = HashMap::new();
        for (pid, proc_) in sys.processes() {
            if let Some(parent) = proc_.parent() {
                children.entry(parent).or_default().push(*pid);
            }
        }

        // Per-terminal apps.
        let mut apps = HashMap::new();
        for (session_id, shell_pid) in &shell_pids {
            if let Some(app) = pick_running_app(Pid::from_u32(*shell_pid), &sys, &children) {
                apps.insert(session_id.clone(), app);
            }
        }

        // Shellboard's own footprint: main subtree minus the terminal subtrees.
        let main_total = subtree_memory(main_pid, &sys, &children);
        let terminals_total: u64 = shell_pids
            .iter()
            .map(|(_, p)| subtree_memory(Pid::from_u32(*p), &sys, &children))
            .sum();

        Ok(RunningAppsSnapshot {
            apps,
            self_memory: SelfMemory {
                app_rss_bytes: main_total.saturating_sub(terminals_total),
                terminal_count,
            },
        })
    })
    .await
    .map_err(|e| format!("join failed: {e}"))?
}
