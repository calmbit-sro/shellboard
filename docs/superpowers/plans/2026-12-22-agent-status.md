# Agent Status Indicators Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show per-terminal agent status (working / waiting / done / failed) in the sidebar and tab bar, fed by Claude Code and Codex hooks that Shellboard installs itself, plus OS notifications when an agent needs input or finishes out of sight.

**Architecture:** A localhost HTTP endpoint in the Rust backend receives hook payloads (POSTed by a tiny `sh` + `curl` script, identified by `SHELLBOARD_*` env vars Shellboard puts into every PTY), maps them to a state and emits `agent://{ptyId}/state`. The store keeps the state per terminal, clears it on focus / Esc / silence / shell prompt / exit, aggregates it per tab → project → group, and fires notifications. A Rust installer merges our hook entries into `~/.claude/settings.json` and `~/.codex/hooks.json`.

**Tech Stack:** Tauri 2, Rust (tokio, serde_json, uuid), React 19 + TypeScript, zustand.

**Spec:** `docs/superpowers/specs/2026-12-22-agent-status-design.md`

## Global Constraints

- No JS test runner/linter may be added. Gates: `npm run build` (tsc + vite) and, in `src-tauri/`, `cargo test` + `cargo check`. GUI can't be runtime-verified here.
- Never block the Tauri main thread: listener on tokio, file I/O in async commands via `spawn_blocking`.
- Env vars: `SHELLBOARD_PANE_ID`, `SHELLBOARD_AGENT_PORT`, `SHELLBOARD_AGENT_TOKEN`.
- Endpoint: `POST /agent?pane=<ptyId>&agent=<claude|codex>`, header `X-Shellboard-Token`, body cap 256 KiB, bound to `127.0.0.1:0`.
- Event: `agent://{ptyId}/state`, payload `{ agent: "claude"|"codex", state: "working"|"waiting"|"done"|"failed"|"none", event: string }`.
- Hook marker: every installed command starts with `: shellboard-agent-hook;`.
- Hooks are only appended / updated in place, never reordered; `~/.codex/config.toml` is never touched; no install on Windows.
- Status priority: `waiting` > `failed` > `working` > `done` > `unread` > none.
- `working` / `waiting` show everywhere incl. active tab/project; `done` is not set when the terminal is visible (window focused and its tab active).
- Shell commands never produce `working`.
- UI copy is English. Commits use `--author="Petr Hlozek <petr@petrhlozek.cz>"` and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. User interrupts Claude with Esc (no hook fires) → spinner/`?` must disappear, not stick. (Task 4 Esc rule + 60 s silence rule.)
2. Config file has other tools' hooks (Orca, Superset) or is hand-edited → install/uninstall leaves every foreign entry byte-identical in content and position. (Task 3 tests `keeps_foreign_hooks_and_order`, `remove_only_ours`.)
3. `~/.claude/settings.json` is invalid JSON or missing → never overwritten / created only when `~/.claude` exists. (Task 3 tests `invalid_json_untouched`, `missing_dir_not_found`.)
4. `claude` run in another terminal app → our hook prints nothing and exits 0 instantly. (Task 3 test `command_is_guarded`.)
5. Agent in a split next to the one the user types in → `working`/`waiting` visible on the active tab; `done` there is not set (visible). (Task 4 `isTerminalVisible` + Task 5 TabBar rule.)

---

### Task 1: Agent event endpoint (Rust)

**Files:**
- Create: `src-tauri/src/agent_status.rs`
- Modify: `src-tauri/src/lib.rs` (`mod agent_status;`, start listener in `.setup`)
- Modify: `src-tauri/Cargo.toml` (tokio features add `"net"`, `"io-util"`, `"time"`)

**Interfaces:**
- Produces:
  - `pub struct AgentServerInfo { pub port: u16, pub token: String }`
  - `pub fn server_info() -> Option<&'static AgentServerInfo>` (backed by `OnceLock`)
  - `pub fn start(app: tauri::AppHandle)` — spawns the listener on `tauri::async_runtime`, sets the `OnceLock` once bound. Token = two `uuid::Uuid::new_v4()` simple strings concatenated.
  - `#[derive(Serialize)] #[serde(rename_all = "lowercase")] pub enum AgentState { Working, Waiting, Done, Failed, None }`
  - `pub fn map_event(agent: &str, payload: &serde_json::Value) -> Option<AgentState>`
  - `pub struct AgentRequest { pub pane: String, pub agent: String, pub token: String, pub body: Vec<u8> }`
  - `pub fn parse_request(buf: &[u8]) -> Result<AgentRequest, u16>` (Err = HTTP status to answer: 400/404/405/413)
- Consumes: `PtyManager` (to check `sessions.contains_key(pane)`; unknown → 404).

- [ ] **Step 1: Write failing tests** in `#[cfg(test)] mod tests` of `agent_status.rs`:
  - `map_claude_events`: `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `ElicitationResult` → `Working`; `PermissionRequest`, `Elicitation` → `Waiting`; `Notification` with `notification_type` `"permission_prompt"` or `"elicitation_dialog"` → `Waiting`, with `"idle_prompt"` / `"auth_success"` → `None` (Rust `Option::None`, i.e. ignored); `Stop` → `Done`; `StopFailure` → `Failed`; `SessionEnd` → `AgentState::None`; unknown event → `Option::None`.
  - `map_codex_events`: `UserPromptSubmit`, `PreToolUse`, `PostToolUse` → `Working`; `PermissionRequest` → `Waiting`; `Stop` → `Done`; `Interrupt`, `SessionStart` → `AgentState::None`.
  - `parse_ok`: `"POST /agent?pane=abc&agent=claude HTTP/1.1\r\nHost: x\r\nx-shellboard-token: T\r\nContent-Length: 2\r\n\r\n{}"` → pane `abc`, agent `claude`, token `T`, body `b"{}"` (header name case-insensitive).
  - `parse_rejects`: `GET` → 405; path other than `/agent` → 404; missing pane or agent not in `claude|codex` → 400; `Content-Length: 300000` → 413.
- [ ] **Step 2:** `cd src-tauri && cargo test agent_status` → FAIL (not defined).
- [ ] **Step 3: Implement** `map_event`, `parse_request`, `start`. Payload event name comes from `payload["hook_event_name"]`. Connection handling: read with a 2 s `tokio::time::timeout` until headers + `Content-Length` bytes (stop at 256 KiB + header size), compare token in constant-ish time (`==` on equal-length strings is acceptable), on success `app.emit(&format!("agent://{pane}/state"), json!({"agent","state","event"}))` only when `map_event` returns `Some`; always reply `HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n` (or the error status) and close. Wrong token → 403. Call `agent_status::start(app.handle().clone())` in `.setup`.
- [ ] **Step 4:** `cargo test agent_status` → PASS; `cargo check` → no errors.
- [ ] **Step 5: Commit** `feat(agent-status): localhost endpoint for agent hook events`.

### Task 2: PTY environment

**Files:** Modify `src-tauri/src/pty.rs` (`spawn_pty` ~575-630, `default_shell` ~380-445)

**Interfaces:**
- Consumes: `agent_status::server_info()`.
- Produces: every PTY spawned after the listener is up has `SHELLBOARD_PANE_ID=<the id spawn_pty returns>`, `SHELLBOARD_AGENT_PORT`, `SHELLBOARD_AGENT_TOKEN`.

- [ ] **Step 1:** Move `let id = uuid::Uuid::new_v4().to_string();` before `default_shell(...)` and pass `&id` into `default_shell` (new last param `pane_id: &str`); next to `TERM_PROGRAM` set the three vars when `server_info()` is `Some`. Update existing `#[cfg(test)]` callers of `default_shell` if any.
- [ ] **Step 2:** `cargo test && cargo check` → PASS.
- [ ] **Step 3: Commit** `feat(agent-status): expose pane id and endpoint to PTYs`.

### Task 3: Hook installer (Rust)

**Files:**
- Create: `src-tauri/src/agent_hooks.rs`
- Modify: `src-tauri/src/lib.rs` (`mod agent_hooks;`, register commands)
- Modify: `src-tauri/Cargo.toml` (`serde_json = { version = "1", features = ["preserve_order"] }`)

**Interfaces:**
- Produces:
  - `pub const MARKER: &str = ": shellboard-agent-hook;"`
  - `pub const CLAUDE_EVENTS: &[&str] = &["UserPromptSubmit","PreToolUse","PostToolUse","PermissionRequest","Notification","Elicitation","ElicitationResult","Stop","StopFailure","SessionEnd"]`
  - `pub const CODEX_EVENTS: &[&str] = &["UserPromptSubmit","PreToolUse","PostToolUse","PermissionRequest","Stop","SessionStart","Interrupt"]`
  - `pub fn hook_command(script: &Path, agent: &str) -> String` — exactly `: shellboard-agent-hook; if [ -n "${SHELLBOARD_PANE_ID-}" ] && [ -f '<script>' ]; then /bin/sh '<script>' <agent>; else cat >/dev/null 2>&1; fi; exit 0` with `<script>` single-quote-escaped (`'` → `'\''`).
  - `pub fn install_into(doc: &mut Value, events: &[&str], command: &str) -> bool` (true = changed)
  - `pub fn remove_from(doc: &mut Value) -> bool`
  - `#[derive(Serialize)] pub struct AgentHookResult { pub agent: String, pub status: String, pub message: Option<String> }` — status ∈ `installed | updated | unchanged | removed | not_found | skipped | error`
  - `#[tauri::command] pub async fn agent_hooks_install(app: AppHandle) -> Vec<AgentHookResult>` and `agent_hooks_uninstall(app: AppHandle) -> Vec<AgentHookResult>` (both via `spawn_blocking`; on Windows return `skipped` for both agents).
- Consumes: nothing from earlier tasks (script talks to Task 1 via env from Task 2).

- [ ] **Step 1: Write failing tests:**
  - `install_into_empty`: `{}` → `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":CMD,"timeout":5}]}], …}}` for every event; tool events (`PreToolUse`,`PostToolUse`,`PermissionRequest`) group has `"matcher":"*"`; returns true.
  - `install_idempotent`: second `install_into` returns false, doc unchanged.
  - `keeps_foreign_hooks_and_order`: doc with two foreign groups under `Stop` and a top-level `"model"` key → after install foreign groups are still index 0 and 1, ours index 2, `"model"` still first key.
  - `updates_in_place`: doc where our group (marker) sits at index 0 with an old command → command replaced, group stays at index 0, returns true.
  - `remove_only_ours`: removes our hooks, drops groups/event keys that become empty, foreign groups unchanged; returns false on a doc without ours.
  - `command_is_guarded`: `hook_command(Path::new("/a b/it's.sh"), "claude")` starts with `MARKER`, contains `'/a b/it'\''s.sh'`, ends with `exit 0`.
  - `invalid_json_untouched` and `missing_dir_not_found`: test the file-level helper `fn apply_to_file(path: &Path, f: impl FnOnce(&mut Value) -> bool) -> Result<bool, String>` on a temp dir — invalid JSON → `Err`, file bytes unchanged; and `agent_dir` missing → status `not_found` (test the small pure function `fn target_status(dir_exists: bool) -> Option<&'static str>` if file system wiring is awkward).
- [ ] **Step 2:** `cargo test agent_hooks` → FAIL.
- [ ] **Step 3: Implement.** Targets: Claude `~/.claude/settings.json` (requires `~/.claude/` to exist), Codex `~/.codex/hooks.json` (requires `~/.codex/`). Missing file → start from `{}`. Before the first write create `<file>.shellboard-bak` if absent; write `<file>.shellboard-tmp` with `to_string_pretty` + trailing newline, then `rename`. Install also writes the script to `app.path().app_data_dir()/agent-hooks/hook.sh` (mode 0755, rewrite only if content differs):

  ```sh
  #!/bin/sh
  # Managed by Shellboard (agent status). Rewritten on start; do not edit.
  if [ -z "${SHELLBOARD_PANE_ID-}" ] || [ -z "${SHELLBOARD_AGENT_PORT-}" ] || [ -z "${SHELLBOARD_AGENT_TOKEN-}" ]; then
    cat >/dev/null 2>&1; exit 0
  fi
  curl -s -m 2 -o /dev/null -X POST --data-binary @- \
    -H "X-Shellboard-Token: $SHELLBOARD_AGENT_TOKEN" -H "Content-Type: application/json" \
    "http://127.0.0.1:$SHELLBOARD_AGENT_PORT/agent?pane=$SHELLBOARD_PANE_ID&agent=$1" >/dev/null 2>&1 \
    || cat >/dev/null 2>&1
  exit 0
  ```
  Status per agent: `installed` (was absent), `updated` (changed), `unchanged`, `removed`, `not_found`, `error` (+message). Register both commands in `generate_handler!`.
- [ ] **Step 4:** `cargo test && cargo check` → PASS. Also `sh -n` the script text (write it to the scratchpad and run `sh -n`).
- [ ] **Step 5: Commit** `feat(agent-status): install/uninstall Claude Code and Codex hooks`.

### Task 4: Store — per-terminal agent state, clearing, notifications

**Files:**
- Create: `src/utils/agentStatus.ts`
- Modify: `src/store/appStore.ts` (`TerminalSession` ~47-54, `Settings` ~161, defaults ~209, hydrate ~563, `setActiveTab` ~1377, `handleCommandStart/End` ~2163-2230, `handleTerminalExit` ~1612)
- Modify: `src/utils/notify.ts` (rename `notifyCommandFinished` → `notify(title: string, body: string)`, update the one caller)
- Modify: `src/components/Terminal.tsx` (listener next to `pty://…/exit` ~381; OSC 133 `A` branch ~326; data listener ~358; `xterm.onData` ~393)

**Interfaces:**
- Produces (`src/utils/agentStatus.ts`):
  - `export type AgentKind = "claude" | "codex"`
  - `export type AgentState = "working" | "waiting" | "done" | "failed"`
  - `export type PanelStatus = AgentState | "unread"`
  - `export type AgentStatePayload = { agent: AgentKind; state: AgentState | "none"; event: string }`
  - `export function combineStatus(a: PanelStatus | null, b: PanelStatus | null): PanelStatus | null` (priority from Global Constraints)
  - `export function tabStatus(tab: Tab, terminals: Record<string, TerminalSession>): PanelStatus | null` — combines every leaf's `activity`, `tab.hasFailed ? "failed"`, `tab.hasUnread ? "unread"`
  - `export function agentLabel(a: AgentKind): string` → `"Claude Code"` / `"Codex"`
- Produces (store):
  - `TerminalSession.activity?: AgentState`, `TerminalSession.agent?: AgentKind` (session-only, never serialized)
  - `Settings.agentStatus: boolean` (default `false`), `Settings.notifyAgents: boolean` (default `true`), migrated like `notifyLongCommands`
  - `setAgentState(terminalId: string, agent: AgentKind, state: AgentState | "none"): void`
  - `clearAgentState(terminalId: string): void`
  - `noteTerminalOutput(terminalId: string): void`
  - module-level `isTerminalVisible(state, terminalId): boolean` = owning tab is `activeTabId` && `document.hasFocus()`

- [ ] **Step 1: Implement `agentStatus.ts`** (pure functions above).
- [ ] **Step 2: Implement store actions:**
  - `setAgentState`: ignore if `!settings.agentStatus` or terminal unknown. `"none"` → clear. `"done"` while `isTerminalVisible` → clear instead of setting. Otherwise set `{activity: state, agent}`. On a *transition into* `waiting` or `done` (previous `activity` different) and `!isTerminalVisible` and `settings.notifyAgents` → `notify(projectName ?? "Shellboard", `${agentLabel(agent)} needs your input · ${tab.title}` / `${agentLabel(agent)} finished · ${tab.title}`)`.
  - Silence safety net: module-level `Map<string, ReturnType<typeof setTimeout>>`; entering `working` (and every `noteTerminalOutput` while `working`) re-arms a 60 000 ms timer that calls `clearAgentState`; any other state / clear cancels it.
  - `setActiveTab`: also clear `done`/`failed` `activity` of all leaves of that tab. Add the same for the active tab on window `focus` (one `window.addEventListener("focus", …)` registered where the store module initialises, or in `App.tsx` — implementer's choice).
  - `handleCommandStart` / OSC 133 `A`: if `agent` is set → `clearAgentState`.
  - `handleCommandEnd`: first clear agent state (if `agent` set); then, in the existing long-command branch (runtime ≥ 5 s and unwatched), also set `activity: "done"` with no `agent` (shell done). Rename its notify call.
  - `handleTerminalExit`: cancel the silence timer (state goes away with the terminal).
- [ ] **Step 3: Wire `Terminal.tsx`:** `listen<AgentStatePayload>(\`agent://${terminalId}/state\`, e => setAgentState(terminalId, e.payload.agent, e.payload.state))`, pushed to `unlisteners` with the same `disposed` guard; call `noteTerminalOutput(terminalId)` in the data listener; in `xterm.onData` before writing, if `data === "\x1b"` and this terminal's `activity` is `working` or `waiting` → `clearAgentState(terminalId)`. Nothing here may throw inside an `xterm.write` callback.
- [ ] **Step 4:** `npm run build` → PASS.
- [ ] **Step 5: Commit** `feat(agent-status): per-terminal agent state with clearing rules and notifications`.

### Task 5: Status icons in sidebar and tab bar

**Files:**
- Create: `src/components/StatusIcon.tsx`, `src/components/StatusIcon.css`
- Modify: `src/components/ProjectRow.tsx` (prop `hasActivity` → `status: PanelStatus | null`, ~13, ~139), `src/components/GroupHeader.tsx` (same, ~12, ~113), `src/components/ProjectList.tsx` (~420, ~478), `src/components/TabBar.tsx` (~345), `src/components/Sidebar.css` / `TabBar.css` (drop the now-unused `__activity` rules)

**Interfaces:**
- Consumes: `PanelStatus`, `combineStatus`, `tabStatus` from Task 4.
- Produces: `export function StatusIcon(props: { status: PanelStatus; className?: string }): JSX.Element`

- [ ] **Step 1: Implement `StatusIcon`:** one `<span className={"status-icon status-icon--" + status}>` with `aria-label` `Agent working` / `Agent waiting for input` / `Finished` / `Command failed` / `Activity`. `working` = CSS ring spinner (border + `animation: spin 0.9s linear infinite`); `waiting` = inline SVG circle with `?`, warning/orange colour, slow opacity pulse; `done` = inline SVG check, success/green; `failed` = red dot (current `.tab__activity--failed` colour); `unread` = current grey dot. Colours from `src/styles/tokens.css` variables (add a token only if none fits). `@media (prefers-reduced-motion: reduce)` → no animations. Size matches today's dot box so rows don't shift.
- [ ] **Step 2: Wire it:** `ProjectList` computes project status as `combineStatus` over `tabStatus` of all tabs with `projectId === p.id` (subscribe to `terminals` as well as `tabs`); group status = `combineStatus` over its projects. `TabBar`: `status = tabStatus(tab, terminals)`; on the active tab show only `working`/`waiting` (unread/failed/done keep today's suppression).
- [ ] **Step 3:** `npm run build` → PASS.
- [ ] **Step 4: Commit** `feat(agent-status): status icons in sidebar and tab bar`.

### Task 6: Settings, install toggle, repair on start, docs

**Files:**
- Modify: `src/components/SettingsDialog.tsx` (new "Agent status" section near the `notifyLongCommands` toggle ~892, plus search-index entry like ~1242)
- Modify: `src/App.tsx` (main-window startup, next to the update-check scheduling ~384)
- Modify: `CLAUDE.md` (Tauri command surface + a short "Agent status" architecture note), `CHANGELOG.md` (Unreleased entry)

**Interfaces:**
- Consumes: `agent_hooks_install`, `agent_hooks_uninstall` → `AgentHookResult[]` (Task 3); `Settings.agentStatus`, `Settings.notifyAgents` (Task 4).

- [ ] **Step 1: Settings UI** (hidden entirely when not `IS_MAC || IS_LINUX`): toggle "Show agent status (Claude Code, Codex)", hint: "Installs hooks into Claude Code and Codex so the sidebar shows when an agent is working, waiting for you, or done. Codex asks once to trust the new hook." On → `invoke("agent_hooks_install")`, on → off → `invoke("agent_hooks_uninstall")`; render each result as one line (`Claude Code: installed`, `Codex: not installed on this computer`, `… : error — <message>`); after uninstall add "Codex may ask to re-trust hooks other tools added after Shellboard's." Setting is saved only if install didn't return `error` for every found agent. Second toggle "Notify when an agent needs input or finishes" (`notifyAgents`), disabled while `agentStatus` is off.
- [ ] **Step 2: Repair on start:** in the main window only (`!IS_SCRATCH`), after hydration, if `settings.agentStatus` → `invoke("agent_hooks_install")`, errors only `console.error`.
- [ ] **Step 3: Docs:** CLAUDE.md — add `agent_hooks_install() → Vec<AgentHookResult>`, `agent_hooks_uninstall()`, event `agent://{id}/state`, env vars, and a "watch out" bullet: hooks are append-only because Codex trust is positional. CHANGELOG Unreleased: "Agent status in the sidebar and tab bar for Claude Code and Codex, with notifications."
- [ ] **Step 4:** `npm run build` and `cd src-tauri && cargo check` → PASS.
- [ ] **Step 5: Commit** `feat(agent-status): settings toggle, hook install and repair on start`.
