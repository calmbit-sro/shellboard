# Agent status indicators (Claude Code, Codex, shell) — design

Date: 2026-12-22
Status: approved 2026-12-22

## Intent

When several AI agents (Claude Code, Codex) run in different projects and tabs,
the user can't tell from the sidebar which one is busy, which one is blocked
waiting for an answer, and which one has finished. Today the sidebar/tab dot
only says "something was printed" (`hasUnread`) or "a command failed"
(`hasFailed`). The goal is to make the sidebar (project rows, group headers)
and the tab bar show **what each terminal is doing**, and to send an OS
notification when an agent needs the user or finishes while the user isn't
looking at it.

It should work generically: the same mechanism for Claude Code and Codex, and
the shell (via the existing OSC 133 integration) feeds the same model.

## Goals

- Per-terminal status: `working`, `waiting` (needs input / permission),
  `done` (finished, not yet seen), `failed`, or none.
- Status aggregates upward: panel → tab → project row → group header, by
  priority: `waiting` > `failed` > `working` > `done` > unread dot > none.
- Visuals: animated spinner (working), question mark in a circle (waiting,
  accent/orange, subtle pulse), check (done), red dot (failed — existing),
  existing grey dot (unread output — existing).
- Shellboard **installs the hooks itself** into Claude Code
  (`~/.claude/settings.json`) and Codex (`~/.codex/hooks.json`).
- OS notification on `waiting` and `done`, only when the panel isn't visible
  to the user.

## Non-goals

- Clicking a notification to jump to the panel (Tauri notification plugin has
  no reliable desktop click callback) — maybe later.
- Agents other than Claude Code and Codex. The protocol is generic, so others
  can be added later by adding an event mapping.
- Showing *what* the agent is doing (tool names, task text).

## Anti-goals (would be a failure even if it "works")

- Breaking or overwriting hooks other tools installed (Orca, Superset, the
  user's own). Both config files already contain third-party hooks.
- Any visible effect of our hooks outside Shellboard (output, delay, errors)
  when `claude` / `codex` run in another terminal.
- A hook that slows the agent down noticeably or can hang it.
- A spinner that never stops (agent crashed / killed mid-turn).
- Notification spam while the user is looking at the agent.

## Prior art found on this machine

Orca and Superset already do exactly this: their hook command is a no-op unless
an env variable set by their terminal is present (`ORCA_PANE_KEY`,
`SUPERSET_HOME_DIR`), and otherwise forwards the hook's stdin JSON to the app
over a localhost port with a token. Codex (0.178) uses the same `hooks.json`
shape as Claude Code (`{"hooks": {"Event": [{"matcher"?, "hooks": [{"type":
"command", "command", "timeout"?}]}]}}`) and stores a per-hook `trusted_hash`
in `~/.codex/config.toml` — i.e. Codex will ask the user once to trust a newly
added hook. That's expected and acceptable; we never write `trusted_hash`
ourselves.

## Approaches considered

- **A — hook → local HTTP endpoint in the Rust backend (chosen).** Each PTY
  gets env vars with its pane id, a port and a token; the hook script POSTs the
  hook's stdin JSON there. Works without a tty, on all platforms, keeps all
  event→state logic inside Shellboard (the installed script never needs
  updating). Same pattern Orca uses.
- **B — hook writes a custom OSC sequence to the terminal.** No server, but
  hooks run with piped stdio (no reliable `/dev/tty`), and doesn't work on
  Windows. Rejected.
- **C — only parse what agents already emit (OSC 9 / OSC 777 / BEL / title
  spinner).** Zero config, but `working` would be a heuristic and `waiting`
  unreliable. Rejected as the main mechanism.

The user chose A with full hook integration and notifications, Shellboard
writing the hooks itself.

## Design

### 1. Agent event endpoint (Rust, new module `src-tauri/src/agent_status.rs`)

- On app start (main process; scratch windows share the same process) bind an
  HTTP listener on `127.0.0.1:0` (random free port) and generate a random
  token (≥128 bit). Runs on the tokio runtime — never on the main thread
  (see the sync-command freeze lesson).
- Accepts `POST /agent?pane=<ptyId>&agent=<claude|codex>` with header
  `X-Shellboard-Token: <token>`, body = the raw hook JSON (cap ~256 KB,
  read and discard the rest). Wrong token / unknown pane → 4xx, ignored.
  Responds immediately; never blocks on the frontend.
- Maps the payload's `hook_event_name` to a state (table below) and emits
  `agent://{ptyId}/state` with `{agent, state, event}`. All windows receive
  it; only the window that owns that terminal reacts (it has the session in
  its store).
- The minimal HTTP parsing can be hand-written on `tokio::net::TcpListener`
  or use a small crate — builder's call; prefer no heavy dependency.

### 2. PTY environment (`pty.rs`)

`spawn_pty` adds, next to `TERM_PROGRAM=Shellboard`:

- `SHELLBOARD_PANE_ID` = the PTY session id (generate the UUID before building
  the command),
- `SHELLBOARD_AGENT_PORT`, `SHELLBOARD_AGENT_TOKEN`.

Only set when the listener is up. Old sessions keep stale values after an app
restart, but PTYs don't survive a restart, so that can't happen.

### 3. Hook script and installed hook entries

- Shellboard writes its script to its own app data dir
  (`…/cz.petrhlozek.shellboard/agent-hooks/hook.sh`), rewriting it on every
  start if the content differs. Script: if any `SHELLBOARD_*` var is missing →
  drain stdin, exit 0. Otherwise `curl -s -m 2 --data-binary @- -H
  "X-Shellboard-Token: …" "http://127.0.0.1:$PORT/agent?pane=…&agent=$1"`
  with all output to `/dev/null`, always `exit 0`, prints nothing to stdout
  (Claude/Codex interpret hook stdout).
- Installed hook command (same idea as Orca's guard), e.g.
  `: shellboard-agent-hook; [ -n "${SHELLBOARD_PANE_ID-}" ] && [ -f "<script>" ] && /bin/sh "<script>" claude || cat >/dev/null; exit 0`
  The leading `: shellboard-agent-hook;` marker identifies our entries for
  idempotent install/repair/uninstall. Outside Shellboard the cost is one
  `[ -n ]` test.
- Events we subscribe to:
  - Claude Code: `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
    `PermissionRequest`, `Notification`, `Elicitation`, `ElicitationResult`,
    `Stop`, `StopFailure`, `SessionEnd`.
  - Codex: `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
    `PermissionRequest`, `Stop`, `SessionStart`, `Interrupt` (all present in
    the user's 0.178 `hooks.json`; no `[features]` flag is needed there).
- Codex trust is keyed by position (`hooks.json:<event>:<groupIdx>:<hookIdx>`).
  *(Builder's call, made in review.)* We always **append** our group at the
  end of each event list and never reorder. Repair on start only appends when
  our entry is missing, never moves an existing one. Uninstall removes our
  groups; the settings UI warns that Codex may ask to re-trust hooks other
  tools added after ours. We never touch `~/.codex/config.toml`.
- Install/uninstall logic in Rust (async command): read JSON, add our entry
  per event (one matcher group with `"matcher": "*"` where the format uses
  matchers), leave every other entry untouched, keep key order
  (`serde_json` `preserve_order`), write a one-time backup
  (`settings.json.shellboard-bak`) before the first modification, write
  atomically (temp file + rename). If the file isn't valid JSON → don't touch
  it, report the error in settings UI. Missing file / dir → create (only if
  the agent's dir exists, i.e. the agent is installed).

### 4. Event → state mapping (in Rust)

| Event | State |
|---|---|
| `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `ElicitationResult`, `SessionStart`(Codex: none) | `working` (SessionStart → none) |
| `PermissionRequest`, `Elicitation`, `Notification` with `notification_type` permission/idle prompt | `waiting` |
| `Stop` | `done` |
| `StopFailure` | `failed` |
| `SessionEnd`, Codex `Interrupt` | none (clear) |

Exact `Notification` subtypes to treat as `waiting` are the builder's call
after checking current Claude Code docs.

### 5. Frontend state (store)

- `TerminalSession` gets `agentState?: "working" | "waiting" | "done" |
  "failed"` and `agent?: "claude" | "codex"`. Session-only, never persisted.
- `<Terminal>` listens to `agent://{id}/state` alongside the `pty://` events
  and calls a store action `setAgentState(terminalId, agent, state)`. The
  store owns the logic (same rule as clipboard: component decodes, store
  decides).
- Clearing:
  - `done` / `failed` clear when the user focuses that panel (same moment
    `hasUnread` clears today) or on the next agent event.
  - `waiting` clears on the next agent event (user answered → `PostToolUse` /
    `UserPromptSubmit` → `working`).
  - Interrupts: Claude Code fires no hook when the user presses Esc to
    interrupt (incl. rejecting a permission prompt). *(Call made in review.)*
    Esc typed into a panel whose state is `working` or `waiting` clears the
    state; and as a safety net `working` clears after 60 s with no PTY output
    from that terminal (a working Claude/Codex TUI animates continuously).
  - Any state clears on PTY exit and on an OSC 133 `A`/`D` mark in that
    terminal (shell prompt is back ⇒ agent process ended; covers a killed or
    crashed agent so the spinner can't stick, when shell integration is on).
- Selector `terminalStatus(terminalId)` combines agent state with shell
  state; `tabStatus` / `projectStatus` / `groupStatus` aggregate by the
  priority above. Existing `hasUnread` / `hasFailed` become the two lowest
  inputs of the same aggregation rather than separate code paths.

### 6. Shell (OSC 133) participation

- `failed`: existing `hasFailed` behaviour, unchanged.
- `done`: a command that ran ≥ 5 s and finished out of sight (the existing
  long-command notification condition) also sets `done` on the tab.
- `working` for plain shell commands: **not shown** (user decision). Every
  long-running foreground program (`npm run dev`, `tail -f`, `vim`, `ssh`)
  would spin forever and drown out the agents. OSC 133 C does not feed the
  aggregation.

### 6b. Active tab / project (user decision)

- Agent `working` and `waiting` show **everywhere**, including the active tab
  and the active project row (e.g. an agent in a neighbouring split).
- `done` is **not set** when the panel is visible at the moment it finishes
  (window focused and its tab active) — the user saw it. Out of sight it is
  set and clears when the panel is focused.
- Existing unread/failed dots keep their current active-tab suppression.

### 7. Visuals

- New small `StatusIcon` component used by `ProjectRow`, `GroupHeader` and
  `TabBar` in place of the current `__activity` dot spans.
- Spinner and pulse are pure CSS animations; `prefers-reduced-motion: reduce`
  → static icons. Colours from existing theme variables (waiting = warning /
  orange, failed = existing red, done = success / green).
- `aria-label` per state ("Agent working", "Agent waiting for input", …).

### 8. Notifications

- Reuse `src/utils/notify.ts` (generalise `notifyCommandFinished` into a
  generic `notify(title, body)`).
- Fire on transition into `waiting` or `done`, only if the panel is not
  visible: `!document.hasFocus()` **or** its tab isn't the active tab (which
  also covers "different project"). Same check as the long-command
  notification.
- Text: title = project name (scratch window: "Scratch"), body e.g. "Claude
  Code needs your input" / "Codex finished". UI is English.
- Debounce: at most one notification per terminal per state transition; no
  repeat while the state stays `waiting`.

### 9. Settings

New section "Agent status" in `SettingsDialog`:

- Toggle **"Show agent status (Claude Code, Codex)"**, default **off**.
  Turning it on installs the hooks into both configs (for each agent whose
  config dir exists), shows result per agent ("Installed", "Codex will ask you
  to trust the hook on next start", or the error). Turning it off removes our
  entries only.
- When enabled, on every app start verify our entries are present and repair
  them silently if not (user or another tool may have rewritten the file).
- Toggle **"Notify when an agent needs input or finishes"**, default on.
- Persisted in `settings` (`shellboard.json`), migrated defensively in
  `hydrate`.

## Constraints

- Sync Tauri commands block the main thread — listener, install/uninstall and
  file I/O must be async / `spawn_blocking`.
- Multi-window: every window gets the event; only the owning window acts.
  Scratch windows write only `settings` — the install toggle is a setting, so
  the actual install should run in whichever window toggled it, via a Rust
  command (not duplicated per window).
- Windows: *(call made in review)* hooks are **not installed on Windows** in
  this version — if an agent runs hooks via cmd/PowerShell, the `sh` guard
  would error on every hook outside Shellboard. The settings toggle is hidden
  on Windows. macOS and Linux only.
- No test runner — `npm run build` (tsc) and `cargo check` are the gates; the
  GUI can't be runtime-verified in this environment.

## Left to the builder

- HTTP parsing approach, exact module boundaries.
- Exact Claude `Notification` subtypes and Codex event names (verify docs).
- Icon drawing details within the visual rules above.
