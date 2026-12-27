# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
nvm use                  # picks up .nvmrc (Node 22)
npm install
npm run tauri dev        # run the app (first launch compiles Rust ~ minutes)
npm run build            # tsc + vite build (frontend only — type-check gate)
npm run tauri build      # production bundle for the current platform
npm run release          # wraps tauri build, prints artifact paths (scripts/release.sh)
npm run release:linux    # cross-build .deb/.rpm from macOS via Docker (scripts/release-linux.sh)
```

There is no test runner and no linter configured — `tsc` (run as part of `npm run build`) is the only static check. Don't add `npm test` or eslint commands without the user asking.

Releases ship via tagged `v*` push triggering `.github/workflows/release.yml` (matrix: macOS Apple Silicon + Linux + Windows). It creates a **draft** release with notes taken from the matching `CHANGELOG.md` section; publish it manually (`gh release edit vX.Y.Z --draft=false`) once the builds are green. The version lives in three files that must stay in sync: `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`.

## Architecture

Tauri 2 desktop app: React 19 + TypeScript frontend talking to a Rust backend that owns PTY processes via `portable-pty`. The frontend lives in `src/`, the Rust side in `src-tauri/src/`.

### State ownership — read this before changing anything

A single zustand store (`src/store/appStore.ts`) is the source of truth for projects, project groups, tabs, mosaic layouts, terminal sessions, settings, and sidebar state. **PTY lifecycle belongs to the store, not to components** — `addTab` / `splitPanel` / `closeTab` / `closeActivePanel` / `handleTerminalExit` are the only places that call `spawn_pty` / `kill_pty`. `<Terminal>` components attach xterm to an existing session, register themselves in `terminalRegistry` (a module-level map used by global search and broadcast input), and wire IPC events — they don't create or destroy sessions.

The store hydrates once at startup from `loadPersisted` + `loadSession` + `loadBuffers`. After hydration, `enableSessionAutosave()` wires a debounced (500 ms) writer that re-serializes session state on every store change. When a session is restored from disk, autosave is **deferred 3 s** so shell-startup output bursts don't immediately overwrite the freshly restored buffers. `flushSessionSave()` is called from `onCloseRequested` so Cmd+Q doesn't lose the in-flight debounced save.

### Persistence layout

Three JSON files in the platform config dir (macOS: `~/Library/Application Support/cz.petrhlozek.shellboard/`), all written via `@tauri-apps/plugin-store`:

- `shellboard.json` — projects, groups, sidebar width/visibility, settings (user-level config)
- `session.json` — `activeProjectId`, `lastActiveTabByProject`, `tabsByProject` with serialized mosaic layouts (volatile, debounced)
- `buffers.json` — xterm scrollback snapshots, isolated so a corrupted/large buffer file can't take the layout down with it

`PersistenceKeys` in `src/utils/persistence.ts` is the registry of config-store keys. Schema migrations happen inside `restoreSession` / `hydrate` in the store — be defensive about missing optional fields (e.g. `groupId`, `snippets`, `autoCwdName` on `Project`).

### Mosaic / split layout

Tabs use `react-mosaic-component`. The store stores a `MosaicNode<string>` whose leaves are PTY session IDs. Tree manipulation utilities live in `src/utils/mosaic.ts` (`replaceLeaf`, `removeLeaf`, `findNeighborLeaf`, `findSiblingLeaf`, `firstLeafOf`, `collectLeaves`). Use these — don't walk the tree inline. `src/utils/sessionSerialize.ts` converts between `MosaicNode<string>` (live) and `PersistedLayout` (cwd-tagged tree on disk); session restore rebuilds the mosaic by re-spawning PTYs with the persisted cwd per leaf.

### TerminalHost visibility model

`<TerminalHost>` mounts **every** tab simultaneously and toggles `visibility: hidden` on inactive ones. This is intentional: it preserves xterm scrollback, focus, the live PTY stream, and avoids reflow flicker when switching tabs. Don't conditionally render terminals.

### Backend (`src-tauri/src/pty.rs`)

`PtyManager` is a `Mutex<HashMap<String, PtySession>>` registered as Tauri managed state. `spawn_pty` opens a PTY via `native_pty_system()` (ConPTY on Windows, openpty on Unix), spawns the user's shell, and returns a UUID. The reader loop runs on `tokio::task::spawn_blocking` and feeds a bounded queue to an emitter task that coalesces `pty://{id}/data` events (`String::from_utf8_lossy`-decoded); on EOF it emits `pty://{id}/exit` so the frontend tears down the panel. Per session there is also a writer thread (`write_to_pty` is a **sync** command that only queues bytes — sync commands run in order, async ones could reorder keystrokes) and a waiter thread that owns the child and reaps it; if the shell exits but EOF doesn't follow within 2 s (a background job holding the terminal), the session is ended anyway. Kill = SIGHUP, 1 s grace, SIGKILL.

**Attach and flow control.** The emitter holds all output (and the exit event) until the frontend calls `attach_pty(id)` after its listeners are up (5 s cap), so a shell's first bytes and a fast-failing shell's exit are no longer lost. `Terminal.tsx` acks processed events with `ack_pty(id, count)` from `xterm.write` callbacks; the emitter pauses at 16 un-acked events (1 s timeout per wait), which through the bounded queue pauses the program writing output. Keep the frontend ack batch below that limit. Once a session leaves the manager (panel closed) the emitter drops further output and stops waiting for acks — a background job still holding the terminal must never be throttled by a panel that no longer exists. The reader keeps the session until the emitter has delivered the exit event, so `attach_pty` from a slow-mounting panel still finds it. A shell that exits within 1 s of spawning closes its tab without the last-tab auto-respawn (it would fail again in a loop); the store shows an error instead.

OSC 7 cwd tracking (when `autoCwdTracking` is on) writes a shell-specific init file into a per-user dir (`shell_init_dir`: `$XDG_RUNTIME_DIR` or the temp dir, `shellboard-shell-init-<uid>`, 0700, owner-checked — never a shared `/tmp` path) and wires it via `ZDOTDIR` (zsh) / `--rcfile` (bash) / `--init-command` (fish). For zsh, stub `.zshenv`/`.zprofile`/`.zshrc` run the user's own files with `ZDOTDIR` set to theirs (`SHELLBOARD_USER_ZDOTDIR`, following an XDG `~/.zshenv`), and `.zshrc` hands `ZDOTDIR` back before sourcing the user's — so `/etc/zshrc`'s `HISTFILE`, `~/.zlogin` and child `zsh` see the real setup. Don't go back to a single `.zshrc` with a permanent temp `ZDOTDIR`. It only affects newly-spawned shells; existing sessions are untouched. Other shells fall through without injection. Windows is a no-op.

`git_branch` / `git_status` shell out to the system `git` binary and parse `--porcelain=v2`. They're polled from the frontend every 5 s and on cwd change.

### Tauri command surface

`spawn_pty(cols, rows, cwd?, autoCwdTracking?) → String`, `attach_pty(id)`, `ack_pty(id, count)`, `write_to_pty(id, data)`, `resize_pty(id, cols, rows)`, `kill_pty(id)`, `home_dir() → String`, `default_shell_path() → String`, `is_directory(path) → bool`, `git_branch(path) → Option<String>`, `git_status(path) → Option<GitStatus>`, `open_scratch_window(...)`, `discard_scratch_window(id)`, `window_labels() → Vec<String>`, `exit_app()`, `set_menu_shortcuts`, `running_apps_snapshot`, `agent_hooks_install() → Vec<AgentHookResult>`, `agent_hooks_uninstall() → Vec<AgentHookResult>`. Events: `pty://{id}/data`, `pty://{id}/exit` and `agent://{id}/state`. Capabilities are declared in `src-tauri/capabilities/default.json`.

### Agent status

The sidebar and tab bar show what Claude Code / Codex is doing in each terminal (opt-in `agentStatus` setting, macOS and Linux only). `spawn_pty` sets `SHELLBOARD_PANE_ID`, `SHELLBOARD_AGENT_PORT` and `SHELLBOARD_AGENT_TOKEN`; the installed hooks (`src-tauri/src/agent_hooks.rs`) do nothing without them, and otherwise POST the hook JSON to a localhost endpoint (`src-tauri/src/agent_status.rs`) that maps it to a state and emits `agent://{id}/state`. A Claude `Stop` whose `background_tasks` lists a `subagent` or `workflow` means "working", not "done" (Claude resumes by itself and sends another `Stop`); `shell` and `monitor` tasks don't count, a dev server would never finish. That sets `agentBackground`, which lengthens the silence timeout and makes Esc keep the state. Clearing rules and notifications live in the store (`setAgentState`), aggregation in `src/utils/agentStatus.ts`. Hooks are installed from the settings toggle and repaired on each main-window start.

### Multi-window / scratch windows

Cmd/Ctrl+Shift+N opens a scratch window: a project-less extra window, discarded on close, restored after an app quit. Code is in `src-tauri/src/windows.rs`, `src/utils/windowContext.ts`, `src/utils/appLifecycle.ts`.

- **Window context.** Rust injects `window.__SHELLBOARD_WINDOW__` (`{kind, id, cwd, restored}`) via an initialization script; label is `scratch-<id>` (id restricted to `[A-Za-z0-9-]{1,64}` — it lands in file names). `windowContext.ts` exports `IS_SCRATCH` and `SCRATCH_PROJECT_ID` (`"scratch"`, a synthetic project that holds the window's tabs). The main window has no injection (`kind: "main"`).
- **Scoped persistence.** Scratch windows use `scratch-<id>.session.json` / `scratch-<id>.buffers.json` and write only the `settings` key of `shellboard.json` — never projects/groups/sidebar, never the main `session.json`/`buffers.json`. Stale scratch session files are how restore-after-quit finds windows.
- **Close order.** Closing a scratch window (`closeScratchWindowNow`): `disableSessionAutosave()` → clear tabs/terminals state → kill PTYs → `closeWindowStores()` → `discard_scratch_window` (deletes the files) → `destroy()`. Order matters, see the plugin-store gotcha below.
- **Quit.** `quitApp()` in `appLifecycle.ts`. From a scratch window (after its own confirm dialog) it hands off: `emitTo("main", "app://quit-request")`, and main runs the quit (falls back to quitting locally if the emit throws). Main's quit: set `isAppQuitting`, broadcast `app://quit-flush`, then run its own `flushSessionSave` (unbounded) concurrently with waiting for the other windows' acks (bounded to 2000 ms), then `exit_app` (on failure the flag resets). Windows that only received the flush clear the flag after 5000 ms if still alive. While `isAppQuitting()` both close handlers `preventDefault` and scratch windows keep their state instead of discarding.
- **Menu routing.** Native menu events are `emit_to` the *focused* window (`focused_window_label`); the frontend must subscribe with `getCurrentWebviewWindow().listen` — a global `listen` would receive every window's menu events.
- **Settings sync.** Saving settings emits `settings://changed`; other windows adopt it via `applyExternalSettings`, which **never saves or re-emits** (no ping-pong).
- **Focus restore.** `exit_app` writes the focused window's label to `last-focused-window` (AppData, next to the stores); `restore_scratch_windows` focuses that window after reopening (fallback `main`). Within a tab, `PersistedTab.focusedLeafIndex` (leaf order of `collectLeaves`) restores the focused panel via `restoredFocusLeaf`.
- **Per-window zoom.** `zoomOffset` (store, clamped) is applied on top of the shared `terminalFontSize` via `effectiveFontSize`, and is persisted in that window's session.

### Keyboard shortcut convention

`App.tsx` uses Cmd on macOS and Ctrl on Linux/Windows — **not both**. Plain Ctrl+letter is left to the shell (Ctrl+W = delete word, Ctrl+D = EOF, Ctrl+B = tmux prefix, etc.) on macOS and Linux: Linux defaults in `src/shortcuts/registry.ts` go through `ctrlOnLinux` and use Ctrl+Shift, with Ctrl+Alt+Shift for the less frequent actions. Windows still uses plain Ctrl and accepts the conflict. Don't bind plain Ctrl+letter on macOS or Linux, keep `linux_combo` in `src-tauri/src/lib.rs` matching the registry, and show combos through `useBindingLabel` / `formatBinding` rather than hardcoding `⌘`.

## Cross-platform notes

- `npm run release:linux` runs Docker with `linux/amd64` (under Rosetta on Apple Silicon). It intentionally builds **only** `.deb` / `.rpm` because `linuxdeploy` (used for AppImage) crashes under Rosetta. CI builds AppImage on native Linux.
- Docker Linux build defaults to `CARGO_BUILD_JOBS=2` to fit ~4 GB of container RAM. If `rustc` gets SIGKILL'd, raise Docker memory or accept the retry.
- macOS unsigned builds are gatekept; users either right-click → Open or run `xattr -cr /Applications/Shellboard.app`. CI uses the `APPLE_*` secrets to sign + notarize when present.
- Replacing `logo.png` requires running `npm run tauri icon logo.png` (or the `scripts/make-macos-icon.mjs` squircle wrapper for macOS). `src-tauri/build.rs` has a `cargo:rerun-if-changed=icons` directive so a fresh icon set is picked up on the next `tauri dev`.

## Things to watch out for

- **Agent hooks are append-only because Codex trust is positional** (`hooks.json:<event>:<groupIdx>:<hookIdx>`). Install only appends our group or updates its command in place; never reorder or edit foreign hooks, and never touch `~/.codex/config.toml`.
- **GTK's menu bar takes F10 before the webview sees it**, so htop/mc never got it. `apply_menu_bar_f10` clears the global `gtk-menu-bar-accel` at startup; the Linux-only `f10OpensMenu` setting turns it back on. Nothing is needed on macOS.
- `customTitle` on `Tab` and `autoCwdName` on `Project` exist to suppress automatic retitling — preserve their semantics if you touch tab/project rename code.
- Shell output is decoded with `String::from_utf8_lossy`, so non-UTF-8 byte sequences become replacement chars. Don't assume bytes round-trip.
- Update checks (`src/utils/updateCheck.ts`) fire 5 s after launch, only when the user opted in via settings. Result lands in the store; don't surface it elsewhere.
- **Buffer replay (session restore / reopen tab) is escape-sequence-sensitive.** The replay in `Terminal.tsx` appends `\r\n` (so the fresh shell doesn't print zsh's `%` partial-line marker) and DECSC `\e7` (the shell's own save-cursor used to be emitted before the data listener attached and got lost — `attach_pty` now holds output until the listener is up, but keep the `\e7` as a safety net; an unpaired DECRC `\e8` would otherwise home to (0,0) and the following `\e[J` wipes the restored screen — seen with powerlevel10k). Don't remove either without re-testing reopen with p10k.
- **Never let an exception escape an `xterm.write` callback** — it corrupts xterm's write-queue processing. `scrollToBottom()` throws while a fresh mount's renderer has no dimensions; use the local `safeScrollToBottom` pattern.
- **In `closeTab`-style flows, remove state before killing PTYs.** Kills emit `pty://…/exit` events; `handleTerminalExit` reacting to a half-closed tab re-enters close logic (this once produced duplicate, degraded entries on the reopen stack).
- **The macOS "click into a background window's panel needs two clicks" symptom is `acceptFirstMouse`, not a JS focus race.** By default macOS swallows the window-activating click instead of delivering it to the webview, so `focusPanel` never fires and focus stays on the old panel. Fixed by `"acceptFirstMouse": true` in the window config (`src-tauri/tauri.conf.json`). Don't try to fix this in the focus/rAF code — the click never reaches the DOM. (Diagnostic: does the `.panel--focused` ring move on the first click? If not, it's the click being dropped, not focus timing.)
- **`acceptFirstMouse` has a flip side: the activating click now reaches xterm and is forwarded to a mouse-tracking TUI** (interactive prompt, `fzf`, `vim -c 'set mouse=a'`), so switching back from another window can accidentally pick an option. `Terminal.tsx` suppresses the mouse report for that one click via a capture-phase `mousedown` listener + `stopImmediatePropagation` (still calls `xterm.focus()` so typing lands), gated on `isActivatingClick()` from `src/utils/windowActivation.ts` (tracks window `focus`/`blur` + a 250 ms grace). Only the left button, only the activating click — every later click passes through. These two bullets are a pair: don't remove the suppression while keeping `acceptFirstMouse`.
- **Paste with an image-only clipboard sends Ctrl+V (`\x16`) instead of text** (`src/utils/clipboardPaste.ts`, used by Cmd+V / Ctrl+Shift+V and the context-menu Paste). TUIs like Claude Code read the image themselves via `osascript` but only on the Ctrl+V keypress; an empty text paste reaches them as nothing. Needs the `clipboard-manager:allow-read-image` capability.
- **OSC 52 (programs writing to the clipboard) is write-only on purpose and goes through the Tauri clipboard plugin.** The `?` read query is ignored so a program can't exfiltrate the clipboard. `navigator.clipboard` can't be used here: WKWebView only allows it during a user gesture, and an escape sequence arriving from the PTY has none. The ask/allow/deny decision (`terminalClipboardAccess`) lives in the store's `requestTerminalClipboardWrite`, not in `Terminal.tsx` — the OSC handler only decodes (`src/utils/osc52.ts`) and delegates.
- **`tauri-plugin-store` re-saves every loaded store on app exit.** Deleting a scratch window's files while its stores are still loaded (or its autosave still armed) resurrects them. On discard: disable autosave, close the stores, *then* `discard_scratch_window`. Don't reorder.
