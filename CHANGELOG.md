# Changelog

All notable changes to Shellboard will be documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.8.1] — 2026-12-27

The agent status no longer shows a green check while Claude Code's background
agents are still working. Nothing to do on upgrade.

### Fixed

- **Agent status no longer says "finished" while Claude Code's background agents still run.** The terminal stays "working", and the notification comes once the agents have reported back and Claude is really done.

## [2.8.0] — 2026-12-23

New: the sidebar and tab bar show what Claude Code and Codex are doing in
each terminal (turn on "Show agent status" in Settings; macOS and Linux), and the
clipboard prompt shows what a program wants to copy. Plus a large batch of
fixes: zsh keeps its history and config with shell integration on, closing
and splitting panels no longer leaves stray shells, Shellboard's `git status`
no longer gets in the way of your own git commands, and huge output can't
swamp the app. Nothing to do on upgrade.

### Added

- **Agent status in the sidebar and tab bar for Claude Code and Codex, with notifications.**
- With shell integration on, a command that ran 5 s or longer and succeeded out of sight shows a green check on its tab.
- The "Allow clipboard access?" prompt shows the text a program wants to copy and which terminal it runs in; "Allow" copies exactly that text.

### Fixed

- **Saved tabs and layouts survive a quick quit.** Quitting (or a scratch
  window quitting the app) while the session was still loading saved an
  empty session over the real one; a damaged or incomplete `session.json`
  also lost every tab instead of only the broken ones.
- **Closing and splitting panels can't leave stray terminals.** Two panels
  exiting at once could leave a dead panel in the tab; holding Cmd+D could
  leave a shell running outside any tab; a double Cmd+W added duplicate
  entries to the reopen list and an extra tab; removing a project could
  start a new shell in it.
- **Switching projects while the session restores** no longer opens an extra
  tab or jumps back to the restoring project, and quitting while a project's
  tabs are being restored no longer drops them from the saved session.
- **A shell that fails right at startup no longer restarts in a loop.** When
  the last tab's shell exits within a second (wrong shell path or
  arguments), the tab closes and an error points to Settings.
- **Shellboard no longer breaks your git commands.** Its periodic
  `git status` took `.git/index.lock`, so a `git commit` or rebase in the
  terminal could fail with "index.lock exists"; it also ran a repository's
  configured fsmonitor hook. It now takes no lock, skips fsmonitor, and
  gives up after 10 s on a slow drive.
- **Confirming a tab rename without changing it** no longer stops the tab
  from following `cd`.
- **Number fields in Settings accept any value while typing** — a font size
  of 16 or a scrollback of 2000 could not be typed before.
- **A shortcut without ⌘/Ctrl/Alt can't be recorded** (F-keys excepted); a
  single letter made that letter impossible to type anywhere in the app.
- **A light app appearance no longer resets the saved terminal theme** at
  startup.
- **zsh history and config with shell integration on.** zsh in Shellboard
  saved its history to a temporary folder instead of `~/.zsh_history` (on
  macOS), skipped `~/.zlogin`, ignored a `ZDOTDIR` set in `~/.zshenv`
  (e.g. `~/.config/zsh`), and passed the wrong `ZDOTDIR` to scripts started
  from it. All of these now behave as in any other terminal.
- **Shell integration files are private to each user.** On Linux they lived
  in a shared folder under `/tmp`, where another user on the same machine
  could plant startup files.
- **A terminal whose shell exits always closes.** A shell that failed at
  startup, or one that left a background job running, could leave a dead
  panel behind.
- **Huge output no longer swamps the app.** Commands like `yes` or `cat` of
  a big file are paced to what the terminal can draw instead of piling up
  memory.
- **Fast typing can't arrive out of order** in the shell.
- **Custom shell arguments work with shell integration** for bash (e.g.
  `-i`), and the nushell integration loads the user's `env.nu`.
- **Agent status shows "waiting" for large edits** — permission requests for
  big file writes were rejected as too large.
- **Status bar shows the real shell and only abbreviates your own home
  folder**, and no longer shows the previous repository's branch after `cd`.
- **Smaller fixes:** dropping a file (not a folder) on the sidebar no longer
  creates a broken project; removing a group from the command palette asks
  first; Escape while renaming a group or tab no longer saves the edit; the
  Ctrl+Tab switcher closes when the window loses focus; Enter in global
  search uses what was typed, not the previous results; a release candidate
  is offered the final release; turning off update checks hides the update
  badge; notifications allowed later in system settings work without a
  restart; jumping to a global search result moves the focus ring to that
  panel; pressing Enter twice no longer adds a project twice; the command
  palette shows the right shortcuts for next/previous tab; the About links
  point to the current repository; "Running Apps…" has a default shortcut
  (Cmd/Ctrl+Shift+R).

## [2.7.2] — 2026-12-10

One fix: Shift+Enter now starts a new line in programs like Claude Code
instead of submitting. Nothing to do on upgrade.

### Fixed

- **Shift+Enter inserts a new line.** Shift+Enter was sent as a plain Enter,
  so programs like Claude Code submitted the message instead of starting a
  new line. It now sends the newline sequence those programs expect (in zsh
  it adds a line to the command instead of running it).

## [2.7.1] — 2026-12-01

Two fixes: links printed by programs like Claude Code now open on
Cmd/Ctrl+click, and the update check notices new releases while the app
stays open. Nothing to do on upgrade.

### Fixed

- **Clickable links from terminal programs.** Hyperlinks that programs emit
  (OSC 8, e.g. from Claude Code) did nothing when clicked. They now open in
  your browser on Cmd+click (Ctrl+click on Linux/Windows), like plain URLs.
  Only http, https and mailto links are opened.
- **Update check while the app stays open.** The check ran only at launch,
  so a release published while Shellboard was running went unnoticed until
  the next restart. It now re-checks every 6 hours (if update checks are on).

## [2.7.0] — 2026-11-07

Linux gets terminal-friendly shortcuts: plain Ctrl+letter goes to the shell
again (Ctrl+D, Ctrl+W, the tmux prefix), and Shellboard's own shortcuts move
to Ctrl+Shift. **If you're on Linux, your default shortcuts change**; see
below for the new combos. Shortcuts you rebound yourself stay as they are,
and nothing changes on macOS or Windows. Also new: sorting projects by name,
and F10 reaching htop and mc on Linux.

### Added

- **F10 setting on Linux.** Settings → Terminal → "F10 opens the menu". It is
  off by default, so F10 now reaches programs like htop and mc.
- **Sort projects by name.** Right-click a group and pick "Sort projects by
  name" to reorder it once. Settings → General → "Sort projects by name" keeps
  every group in the sidebar alphabetical; turning it off brings back your
  manual order.

### Changed

- **New default shortcuts on Linux.** Plain Ctrl+letter is left to the shell
  and terminal programs: Ctrl+D is EOF again, Ctrl+W deletes a word, Ctrl+B
  reaches tmux. New tab and close tab are Ctrl+Shift+T / W, splits are
  Ctrl+Shift+E / O, find is Ctrl+Shift+F, sidebar is Ctrl+Shift+B, settings
  are Ctrl+Shift+, and the command palette is Ctrl+Shift+P. Reopen tab, close
  panel, global search and quick-add project are Ctrl+Alt+Shift+T / W / F / N.
  Shortcuts you rebound yourself stay as they are; macOS and Windows don't
  change.

### Fixed

- **Shortcut hints on Linux and Windows.** The command palette, top bar and
  Settings showed macOS symbols; they now show the real combo, including your
  rebindings. The tab bar's search button named the wrong shortcut, and the
  shortcut list printed combos like `CtrlShiftP` without separators.

## [2.6.0] — 2026-10-18

Scratch windows: Cmd+Shift+N opens an extra window without projects for
quick one-off work, so you don't need another terminal app for it. Settings
and sessions carry over untouched, so there's nothing to do on upgrade.

### Added

- **Scratch windows.** Cmd+Shift+N (Ctrl+Shift+N on Linux/Windows) opens an
  extra window with its own terminals and no projects, for quick one-off
  work. Closing it discards it (asking first if a program is still
  running); if you quit the app with scratch windows open, they come back with their tabs (and
  scrollback, if scrollback persistence is on) on next launch. Settings changes apply to all windows.

### Changed

- **Terminal zoom is per window.** Zooming in or out in one window no longer
  resizes the text in your other windows, and each window remembers its own
  zoom.
- **Focus comes back where you left it.** After a restart the window that
  was focused when you quit gets focus again, and split tabs focus the panel
  you were last in instead of the first one.

### Fixed

- **Cmd+N quick-add returns you where you were.** Closing a quick-added
  project's last tab now takes you back to the project, tab and panel you
  opened it from, and expands its group if it was collapsed.

## [2.5.0] — 2026-10-09

Programs in the terminal can now work with the clipboard in both
directions: TUIs can copy text out via OSC 52, and pasting a screenshot
hands it to tools like Claude Code. Settings and sessions carry over
untouched, so there's nothing to do on upgrade.

### Added

- **Paste images into terminal programs.** With an image on the clipboard
  (e.g. a screenshot), Cmd+V (Ctrl+Shift+V on Linux) or Paste from the
  context menu now hands it to programs that accept images from the
  clipboard, such as Claude Code. Before, nothing happened. Pasting text
  works as before.
- **Clipboard access for terminal programs (OSC 52).** tmux (`set-clipboard
  on`), neovim, lazygit and other TUIs can now copy text to the system
  clipboard. The first time a program tries, Shellboard asks "Allow clipboard
  access?" — Allow is remembered, Not now keeps quiet until the next launch.
  Change it any time in Settings → Terminal → Clipboard access for programs.
  Reading the clipboard via OSC 52 is deliberately not supported.

### Changed

- **Update check follows the new repository home** (`calmbit-sro/shellboard`).
- **Updated dependencies**, including Tauri 2.12.

## [2.4.1] — 2026-07-21

Two macOS fixes for clicking into split terminals from another window.
Clicking a pane while Shellboard is in the background now lands on the
first click, and the click you use to switch back can no longer trip a
program running in the terminal. Nothing to do on upgrade.

### Fixed

- **Single-click focus from another app (macOS).** Clicking a terminal
  pane while Shellboard was in the background used to focus the
  previously-active pane, so you had to click a second time to land where
  you wanted. The activating click now focuses the pane you actually
  clicked.
- **Switching back no longer picks an option (macOS).** The click you use
  to bring Shellboard forward from another window is no longer forwarded
  to a mouse-aware program running in the terminal (an interactive
  prompt, `fzf`, `vim`…), so it can't accidentally select an option — it
  just focuses the pane. The next click behaves normally.

## [2.4.0] — 2026-07-18

Shellboard now understands your shell prompt. Shell integration tracks
where each command starts and ends, which powers prompt-to-prompt
navigation, a failed-command indicator and finished-command
notifications. Closed tabs can be reopened with their content, and a
code audit brought a batch of stability and security fixes. Settings and
sessions carry over untouched — nothing to do on upgrade.

### Added

- **Shell integration.** The shells Shellboard spawns (zsh, bash, fish)
  now report prompt and command boundaries. The former "cwd tracking"
  switch in Settings has been renamed **Shell integration** and covers
  both features; existing installs keep their choice. Not available on
  Windows.
- **Jump between prompts.** Cmd+↑ / Cmd+↓ (Ctrl on Linux) scroll the
  terminal straight to the previous or next prompt.
- **Failed-command dot.** A tab shows a red activity dot when a command
  running in it fails while you're looking elsewhere.
- **Finished-command notifications.** A command that runs at least 5
  seconds in a background terminal triggers an OS notification when it
  finishes, so you can switch away from long builds without babysitting
  them.
- **Reopen closed tab.** Cmd+Shift+T (Ctrl on Linux/Windows) brings back
  the last closed tab — split layout, working directories and scrollback
  included. The stack keeps the last 10 closed tabs for the current
  session.
- **Snippets in the context menu.** Right-click a tab to run or manage
  the project's snippets, and manage them from the command palette too.

### Changed

- **Duplicate tab** now replicates the full split layout instead of just
  a single pane.

### Fixed

- **Session restore reliability.** Restored scrollback no longer gets
  wiped by shell startup (seen with powerlevel10k), the view stays
  pinned to the bottom while a session restores, and the fresh prompt
  starts on its own line instead of gluing to old output.
- **Exited shells are reaped properly.** Long-lived sessions no longer
  accumulate zombie processes toward the macOS process limit.
- **Faster handling of heavy output.** Terminal output is batched before
  crossing into the UI, cutting overhead for commands that print a lot.
- **Dialogs behave.** Keyboard shortcuts and menu accelerators no longer
  fire behind open dialogs, dialogs trap focus and can be navigated with
  the keyboard, and global search no longer lags while typing.
- Closing a tab no longer leaves a broken duplicate on the reopen stack.
- Session saves are cheaper and can no longer be torn by a mid-write
  quit.

### Security

- **Content Security Policy** is now enforced in the app window, and the
  scope for opening external links/paths has been narrowed.

## [2.3.0] — 2026-07-04

Shellboard now runs on Windows. The macOS and Linux builds are unchanged
and your settings, projects and sessions carry over untouched — nothing
to do on upgrade.

### Added

- **Windows builds.** Shellboard is now built and released for Windows as
  an `.exe` setup installer (and an `.msi`), with the same tabs, splits,
  and session restore as the other platforms. It defaults to PowerShell,
  falling back to `cmd.exe`. The build is currently unsigned, so Windows
  SmartScreen shows an "unknown publisher" prompt on first run — click
  *More info* → *Run anyway*.

## [2.2.0] — 2026-06-28

Running-apps visibility and memory management, a couple of new
confirmation prompts, and — finally — signed, notarized macOS builds.
Existing settings and sessions are migrated automatically; nothing to do
on upgrade.

### Added

- **Running apps in terminals.** A new overlay lists the processes
  currently running in each terminal, including their live memory usage,
  so you can see at a glance what's holding RAM.
- **Memory management.** Smarter handling of long-lived sessions to keep
  accumulated terminals from piling up resources, with an opt-in prompt
  to close idle terminals.
- **Native menu bar with shortcuts.** A real application menu whose items
  reflect your current keyboard bindings live.
- **Confirm before quitting.** Optional prompt before the app quits
  (Cmd+Q or closing the window); toggle in Settings. On by default.
- **Project page link** in the About dialog.

### Changed

- **Signed & notarized macOS builds.** Release DMGs are now signed with a
  Developer ID certificate and notarized by Apple — no more Gatekeeper
  right-click-to-open workaround.
- **Bundle identifier** changed from `cz.petrhlozek.shellboard` to
  `cz.calmbit.shellboard`. Your existing projects, sessions and scrollback
  are migrated to the new location automatically on first launch; the old
  data is kept as a backup and cleaned up after a few successful runs.

### Fixed

- Clearer error when the system runs out of available ttys instead of a
  silent failed spawn.
- Pluralize the terminal count in the close-tab confirmation.

## [2.1.0] — 2026-06-18

A small follow-up release: a cross-project recent-terminal switcher,
customisable keyboard shortcuts that actually take effect, and a couple
of platform fixes. Settings on disk stay compatible — no migration.

### Added

- **Recent-terminal switcher.** An alt-tab-style overlay that cycles
  through the most-recently focused terminals across all projects and
  tabs. Hold the modifier, tap to move down the list, release to jump
  straight to that project · tab · panel.
- **Customisable keyboard shortcuts.** Settings → Shortcuts now lets you
  rebind actions with a live key recorder; bindings are stored per action
  and applied at runtime. Backed by a new shortcut registry + binding
  layer rather than hard-coded handlers.
- **Smarter colour for new projects.** New projects now pick an unused
  colour from the palette instead of a random (possibly duplicate) one,
  falling back to a generated colour only once the palette is exhausted.

### Fixed

- **Double paste on middle-click (Linux).** On Linux/WebKitGTK the webview
  already performs a native primary-selection paste, so the manual paste
  was running twice. We now skip the synthetic paste on Linux (still
  suppressing autoscroll) and let the native one through.

## [2.0.0] — 2026-05-18

A full visual overhaul plus several quality-of-life features. Settings on
disk stay compatible with 1.x — you can downgrade and re-upgrade without
losing your projects, snippets, or session.

### Added

- **ShellBoard chrome redesign.** New design-tokens stylesheet drives the
  sidebar, tab bar, status bar, top bar, panels, and every overlay
  (command palette, global search, settings, modals). Focus-visible rings
  are unified across surfaces.
- **Top bar with breadcrumb.** Logo · ShellBoard · / · *active project*
  on the left; light/dark chrome toggle and a ⌘K hint pill on the right.
  Slim 26 px strip — still doubles as the window drag region.
- **ShellBoard theme preset** as the new default, plus a paired
  **ShellBoard Light** variant. The topbar light/dark toggle remembers a
  separate terminal theme per chrome mode, and the chrome auto-follows
  the active terminal theme's background lightness.
- **Recent terminals in the command palette.** Top of the list shows up
  to five most-recently focused terminals across projects/tabs;
  selecting one jumps directly to that project + tab + panel.
- **Customisable group icons.** Right-click a group header → *Set icon…*
  to replace the folder glyph with any emoji or character.
- **Copy + Paste in the panel right-click menu.** Useful when a selection
  contains a URL you'd otherwise accidentally open by clicking.
- **Cmd/Ctrl+K opens the command palette**, matching the visible hint in
  the top bar. Cmd/Ctrl+Shift+P remains as an alias.
- **Cmd/Ctrl+Shift+Arrow splits the focused panel** in the arrow's
  direction (all four sides). Mirrors Cmd/Ctrl+Alt+Arrow for focus —
  Alt = go there, Shift = create there. Cmd/Ctrl+D and Cmd/Ctrl+Shift+D
  remain as iTerm2-style aliases for right/down.
- **Show / hide group project count.** Settings → General toggle for the
  small badge next to each group header in the sidebar.
- **Show / hide panel header.** Settings → Terminal toggle for the thin
  shell · cwd · running strip above each split.
- **New settings dialog.** Railed layout with search, larger surface,
  keyboard-friendly. Same settings shape on disk — old configs load as-is.

### Changed

- **URL clicks now require Cmd / Ctrl modifier.** Plain click on a link
  no longer launches the browser, so drag-selecting a URL to copy it
  works as expected. Matches iTerm2 / macOS Terminal behaviour.
- **Stronger sidebar separator** between regular projects and the auto-cwd
  project group (`Cmd/Ctrl+N` quick-adds) — moved from `--line-faint` to
  `--line-strong` with more vertical breathing room.
- **Tab bar pills** restyled with ghost search and split controls on the
  active tab.
- **Status bar** restyled with stroke icons and middle-truncated branch
  names that don't push the cwd off-screen on long branches.

### Fixed

- **Saved font / size / scrollback reset on restart.** The TopBar's
  chrome-mode effect was firing before App.tsx finished hydrating
  settings from disk, then writing `DEFAULT_SETTINGS` + the saved
  terminal theme back to disk and silently wiping the user's font, font
  size, and scrollback. The chrome → terminal-theme restoration now
  runs only inside the explicit toggle handler, never from a mount-time
  effect, so neither React StrictMode nor first-render races can
  clobber the file.
- **Command palette didn't close on Escape.** The cmdk library doesn't
  manage open/close state itself; added a capture-phase Escape handler
  on the palette so it dismisses regardless of which control has focus.
- **macOS traffic-lights gutter (78 px dead space).** Title-bar overlay
  mode isn't enabled, so the spacer was just pushing the brand 78 px
  to the right — removed. Brand padding adjusted accordingly.
- **Terminal padding offset.** Removed inner padding on
  `.terminal-container` that left a thin gap at the top/left of each
  split; `app__main` gained `min-height` so the mosaic always fills
  the available space.

### Compatibility notes

- `shellboard.json`, `session.json`, and `buffers.json` are read by 2.0
  the same way 1.x wrote them. New fields (`showGroupCount`,
  `ProjectGroup.icon`) fall back to sensible defaults when absent.
- `Cmd/Ctrl+K` previously cleared the focused terminal (undocumented).
  The shell's native `Ctrl+L` and the `clear` command continue to work
  for that purpose.

## [1.4.0] — 2026-05-04

### Fixed

- **Multi-byte UTF-8 corruption at PTY chunk boundaries.** Characters whose
  bytes happened to land across two `read()` calls (e.g. Claude's `❯`
  prompt — `E2 9D AF`) rendered as `��` because `String::from_utf8_lossy`
  was substituting each partial fragment with U+FFFD. The Rust reader now
  carries 0–3 trailing bytes between iterations and only decodes at
  codepoint boundaries; whatever's still buffered at EOF still goes through
  lossy so genuinely invalid bytes round-trip the same way as before. Unit
  tests cover 3-byte, 4-byte, and stray-continuation cases.
- **Theme reapply silently no-oping under xterm v6.** xterm v6 added a
  reference-equality guard on object options (`terminal.options.theme = ref`
  is skipped if `ref` is the previously-stored object). Live theme switch
  now spreads the cached preset into a fresh object before assignment, so
  the change always takes effect — including any future flow that
  re-applies the same `themeId`.
- **Two React copies bundled under Vite 8.** `react-mosaic-component`'s
  transitive `react-dnd-multi-backend` pins its own `react-dom@18`, and
  Vite 8 / Rolldown stopped deduping it implicitly the way Vite 7 / Rollup
  did. The result was a blank window at boot with
  `ReactSharedInternals.ReactCurrentDispatcher` undefined. `vite.config.ts`
  now pins `resolve.dedupe: ["react", "react-dom"]`. Bundle dropped ~130 KB
  as a side benefit.

### Changed

- **xterm.js 5.5 → 6.0.** Bumped `@xterm/xterm` and addons (`fit` 0.10 →
  0.11, `search` 0.15 → 0.16, `serialize` 0.13 → 0.14, `web-links` 0.11 →
  0.12). v6's viewport rewrite ships the VS Code-derived scrollbar, which
  expects `--vscode-scrollbar-slider-*` CSS variables on the host —
  Shellboard now sets neutral translucent whites so the slider is visible
  on every theme.
- **Frontend toolchain.** TypeScript 5.8 → 6.0, Vite 7 → 8 (now uses
  Rolldown), `@vitejs/plugin-react` 4 → 6, `@dnd-kit/sortable` 8 → 10,
  zustand 4 → 5 (curried `create<T>()(...)` form is required).
- **Backend.** Tauri 2.10 → 2.11 with the npm `@tauri-apps/*` packages and
  the Rust `tauri` crate kept in lockstep (a mismatch is a hard error at
  dev startup). `portable-pty` 0.8 → 0.9; `which` 6 → 8.

## [1.3.0] — 2026-04-27

### Added

- **Lazy project restore.** Startup no longer spawns PTYs for every
  project up front — only the last-active project boots immediately;
  others stash their persisted layout and spawn the moment you click
  them in the sidebar. Big startup win when you have many projects but
  typically work in one or two per session. Pending projects are merged
  back into `session.json` at save time so they survive launches even
  if you never open them.
- **Persist scrollback toggle.** New *Settings → Persist scrollback
  across restarts* lets you turn off `buffers.json` writes — restored
  sessions then come back with empty terminals. Existing snapshots are
  wiped when you flip the toggle off. Default is on (current behavior
  preserved).
- **Close panel from the panel context menu.** Right-click inside a
  panel and pick *Close Panel* — same effect as `Cmd/Ctrl+W` on the
  focused panel.

### Fixed

- **TUI app rendering after window resize.** Ink-based CLIs (Claude
  Code et al.) left frame fragments behind when the window grew, only
  cleaning up after a subsequent shrink. The 100 ms debounce on
  `resize_pty` was leaving xterm and the PTY out of sync inside the
  resize window — xterm rendered at the new size, but the TUI was
  still drawing for the old PTY size. Resize now goes to the PTY per
  frame; the upstream `ResizeObserver → RAF` chain already coalesces
  drag callbacks to ~60 Hz, so a second debounce layer is unnecessary.
- **PTY size drift after font change / tab activation.** Setting
  `xterm.options = { fontFamily, fontSize }` recomputes cell metrics
  but doesn't always fire `onResize` if cols/rows happen to land on
  the same numbers. A new `fitAndSync` helper consolidates "fit + push
  to PTY" into a single call, used after font changes, on tab
  activation, and at mount, so the PTY can't drift out of sync with
  what xterm displays.

## [1.2.1] — 2026-04-26

### Added

- **Middle-click paste.** Clicking the middle mouse button inside a
  terminal pastes the clipboard contents, matching the X11 convention.
  Combined with copy-on-select, this gives the classic "select to copy,
  middle-click to paste" workflow on every platform.

## [1.2.0] — 2026-04-26

### Added

- **Quick-add projects (`Cmd/Ctrl+N`).** Spawn an ephemeral project
  pinned to the focused terminal's cwd — random color, no group,
  caption tracks the active panel's directory live. Closing the last
  tab removes the project. Quick-add projects render in their own
  bottom section of the sidebar, separated from your curated layout
  by a thin divider; you can reorder them but not file them under a
  regular group.
- **"Add project here" in group context menu.** Right-click a group
  header to open the add-project flow with that group preselected.
- **cwd-aware captions.** Both the sidebar caption (for quick-add
  projects) and tab captions now show `parent/basename` of the focused
  panel's working directory and update live via OSC 7. Manual rename
  pins the name. Long paths truncate from the *left* (`…ents/prod-iofcz`)
  so the basename — the part you actually need — stays visible.
- **Update check on startup.** Pings GitHub Releases at most once per
  day; when a newer version exists, a clickable badge appears in the
  status bar that opens the release page in your system browser.
  Toggle in *Settings → Check for updates on startup* (default on).

### Changed

- Tab title and project caption rendering switched to a shared
  `cwdLabel()` helper, replacing the earlier mix of `../<basename>`
  and bare `<basename>`. Stored project names from older sessions are
  honored as-is until you rename them.

## [1.1.0] — 2026-04-24

### Added

- **Scrollback persistence.** Each panel's terminal buffer is serialized
  on close and replayed on next launch, so you re-enter your previous
  session with history already in place. Buffers live in their own
  `buffers.json` store (separate from `session.json`) — a corrupted or
  oversized buffer file can't take the layout down with it. Each buffer
  is capped at 2 000 000 characters; older scrollback is trimmed from
  the head.
- `Cmd+Q` (and any other window close) now flushes the pending session
  save before the process exits, via `onCloseRequested` +
  `preventDefault`. Nothing is lost to the debounce timer.

### Fixed

- Shell startup no longer wipes the restored scrollback. zsh +
  powerlevel10k's *instant_prompt* emits `\e[2J\e[3J\e[H` about a second
  into boot; during a 3 s grace window right after restore those clear-
  and-home sequences are swallowed, so the shell's first prompt lands
  below the restored history instead of painting over it.
- Session save now drains the xterm write queue before serializing.
  Previously, Cmd+Q immediately after a burst of output could miss the
  last frame of PTY data because `xterm.write` parses asynchronously.
- Restored-buffer injection is no longer destructive — survives React
  StrictMode's double-mount so the xterm the user actually sees is the
  one that receives the saved scrollback.

## [1.0.0] — 2026-04-24

First public release.

### Highlights

- Cross-platform terminal (macOS, Linux, Windows) built with **Tauri 2**,
  **React 19 + TypeScript**, **xterm.js** and a Rust PTY backend.
- Per-project tabs, recursive splits, session restore, themes, command
  palette, global search, broadcast input, drag-and-drop everywhere.

### Projects & groups

- Add folders as named, colored projects. Each project owns its own tab
  group — switching projects restores the last tab you were on.
- Collapsible groups (e.g. *Personal*, *Work*, *CNC*) with drag-and-drop:
  reorder groups, move projects between groups, drop an empty/collapsed
  group header to nest into it (auto-expands after 500 ms).
- Drop a folder from Finder/Nautilus onto the sidebar to add it instantly.
- Per-project snippets: one-click quick commands into the active terminal,
  also searchable from the command palette.
- Project activity dot: sidebar indicates when a background project has
  new terminal output.

### Tabs & splits

- Tabs per active project, activity badge on background tabs, inline
  rename (double-click the title), drag-to-reorder.
- Tab context menu: Rename / Duplicate / Close / Close others / Close to
  the right.
- Recursive splits inside any tab (horizontal + vertical), via
  `Cmd/Ctrl+D` / `Cmd/Ctrl+Shift+D` or per-panel context menu.
- Broadcast input (per-tab toggle): typing fans out to every panel in
  the tab. Useful for multi-server admin.
- Directional focus between panels with `Cmd/Ctrl+Alt+Arrow`.
- A visible `⚡` icon marks tabs with broadcast mode on.

### Terminal

- Copy-on-select + instant paste (via Tauri clipboard plugin — no
  permission prompt).
- `Cmd/Ctrl+F` in-terminal search over scrollback, `Cmd/Ctrl+Shift+F`
  global search across all mounted terminal buffers with jump-to-match.
- `Cmd/Ctrl+K` clear focused terminal, `Cmd/Ctrl+=` / `Cmd/Ctrl+-` /
  `Cmd/Ctrl+0` zoom in / out / reset.
- Clickable URLs — `Cmd/Ctrl+click` opens in the system browser.
- Visual bell: a shell bell lights the tab activity dot on inactive tabs.
- Scrollback size configurable from Settings (default 5000 lines).

### Appearance & theming

- 8 built-in terminal themes: Default, Dracula, Nord, Solarized Dark,
  Tokyo Night, GitHub Dark, iTerm2 Dark Background, Gruvbox Dark.
- App chrome (sidebar, tab bar, status bar) re-tints automatically with
  the active theme's background.
- Configurable terminal font family + size and UI font size.
- Status bar: shell · cwd (with `~` abbreviation) · live git status
  (branch, separate `+` staged / `●` modified / `?` untracked / `⚠`
  conflicts / `↑` ahead / `↓` behind) · `?` for shortcuts · version.

### Session restore

- Tabs, splits (with exact split percentages), per-panel `cwd` and
  custom tab titles are persisted to `session.json` and restored on
  next launch.
- Settings, projects, groups, sidebar width and visibility persist in
  `shellboard.json`.
- Window size / position / maximized state persists via
  `tauri-plugin-window-state` (multi-monitor safe).

### OSC 7 (directory tracking)

- Opt-in toggle in Settings. When on, Shellboard injects a shell-specific
  hook so the app always knows the real working directory:
  - **zsh** — `ZDOTDIR` override with a fake `.zshrc` that sources the
    user's `.zshenv`, `.zprofile` and `.zshrc`, then adds the hook.
  - **bash** — `--rcfile` override that sources `/etc/profile` and the
    user's `.bash_profile` / `.bashrc`, then adds a `PROMPT_COMMAND`.
  - **fish** — `--init-command` with an `--on-variable PWD` function.
  - **nushell** — `--env-config` script installing a PWD `env_change`
    hook (best effort; targets nushell 0.90+).

### Keyboard, command palette, help

- **Command palette** (`Cmd/Ctrl+Shift+P`) — fuzzy-searchable: switch
  project, tab actions, splits, theme switch, toggle sidebar, toggle
  cwd tracking, run snippets, open about / settings / keyboard shortcuts.
- **Shortcut cheat sheet** accessible via the `?` key, the `?` button
  in the status bar, or the command palette.
- `Cmd/Ctrl+B` toggles the sidebar visibility.
- OS-aware modifiers: app shortcuts use `Cmd` on macOS and `Ctrl` on
  Linux/Windows — **never both** — so standard shell bindings
  (`Ctrl+W`, `Ctrl+T`, etc.) still reach the shell on macOS.
- Copy/paste convention matches platform: macOS `Cmd+C/V`, Linux/Windows
  `Ctrl+Shift+C/V`.

### Shell support

- `$SHELL` autodetected; falls back to `/bin/sh` if unset.
- Automatic login-shell mode (`-l`) for known POSIX shells so
  `.bash_profile` / `.zprofile` / `fish` config load with full user PATH
  — even when the app is launched from Finder or a desktop menu.
- `TERM=xterm-256color`, `COLORTERM=truecolor`, `TERM_PROGRAM=Shellboard`
  are set explicitly so GUI-launched shells get proper terminfo
  (backspace, arrow keys, colors all behave correctly).
- **Settings → Shell** lets you override the shell binary and its
  arguments for advanced setups (nushell, xonsh, custom flags, …).

### Platform & release

- macOS-style squircle app icon generated from a single source PNG via
  `scripts/make-macos-icon.mjs`.
- `npm run release` one-shot local build script (macOS → `.dmg` + `.app`,
  Linux → `.AppImage` + `.deb` + optional `.rpm`).
- GitHub Actions release workflow (`.github/workflows/release.yml`) that
  on tag push builds for macOS (Apple Silicon + Intel) and Linux and
  creates a draft GitHub Release with the bundles attached.
- Optional Apple code-signing via repository secrets.
- A per-tag CI build workflow (`.github/workflows/build.yml`) verifies
  every platform compiles.

### Developer

- Node version pinned via `.nvmrc` (currently `22`).
- TypeScript strict, React 19 + Vite 7, zustand store, cmdk command
  palette, `@dnd-kit` for drag-and-drop, `react-mosaic-component` for
  splits, xterm.js addons: `fit`, `web-links`, `search`.
- Rust backend uses `portable-pty`, `tokio`, `tauri-plugin-store`,
  `-dialog`, `-opener`, `-clipboard-manager`, `-window-state`.
- Error boundary around the React tree so a crash shows a reload screen
  instead of a blank window.
