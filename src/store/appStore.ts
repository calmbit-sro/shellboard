import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { emit } from "@tauri-apps/api/event";
import { writeText as writeClipboard } from "@tauri-apps/plugin-clipboard-manager";
import type { MosaicDirection, MosaicNode } from "react-mosaic-component";
import {
  collectLeaves,
  findNeighborLeaf,
  findSiblingLeaf,
  firstLeafOf,
  removeLeaf,
  replaceLeaf,
  type FocusDir,
} from "../utils/mosaic";
import { clampZoomOffset } from "../utils/fontSize";
import {
  closeWindowStores,
  saveBuffers,
  saveGroups,
  saveProjects,
  saveSession,
  saveSettings,
  saveSidebarVisible,
  saveSidebarWidth,
} from "../utils/persistence";
import {
  buildMosaicFromLayout,
  collectLeafBufferIds,
  dropTerminalBuffer,
  mosaicToLayout,
  serializeSession,
  restoredFocusLeaf,
  tabToPersisted,
  type PersistedSession,
  type PersistedTab,
} from "../utils/sessionSerialize";
import { flushAllWrites } from "../utils/terminalRegistry";
import { notify } from "../utils/notify";
import {
  agentLabel,
  type AgentKind,
  type AgentState,
} from "../utils/agentStatus";
import { DEFAULT_THEME_ID, findTheme } from "../utils/themes";
import {
  isUsableBinding,
  isValidBinding,
  type Binding,
} from "../shortcuts/binding";
import { isKnownActionId } from "../shortcuts/registry";
import { IS_SCRATCH, WINDOW_CONTEXT } from "../utils/windowContext";
import { runningAppsInThisWindow, type RunningApp } from "../utils/runningApps";

export type TerminalSession = {
  id: string;
  cwd: string;
  /** Exit code of the most recently finished command (OSC 133;D). */
  lastExitCode?: number;
  /** Set while a command is running (OSC 133;C → D). Drives the
   * long-command notification threshold. */
  commandStartedAt?: number;
  /** Session-only (never persisted): what the terminal is doing, as shown in
   * the tab bar and sidebar. */
  activity?: AgentState;
  /** The agent that set `activity`; absent for a shell command's "done". */
  agent?: AgentKind;
  /** The agent ended its turn, but agents it started still run (`activity`
   * stays "working"). */
  agentBackground?: boolean;
};

export type Tab = {
  id: string;
  title: string;
  /** True once the user has renamed this tab manually. Suppresses the
   * automatic retitling that happens when the parent project is renamed. */
  customTitle: boolean;
  mosaic: MosaicNode<string> | null;
  focusedLeafId: string | null;
  projectId: string; // Every tab belongs to a project. Invariant.
  /** Session-only flag (not persisted): PTY output arrived while tab was
   * inactive. Cleared when the tab becomes active. */
  hasUnread: boolean;
  /** Session-only: the most recent command in this tab finished with a
   * nonzero exit code while the tab was inactive (OSC 133;D). Cleared on
   * activation, or by a subsequent successful command. */
  hasFailed: boolean;
  /** When true, keystrokes typed into any panel in this tab are fanned out
   * to all panels. Useful for multi-server admin. */
  broadcastInput: boolean;
};

/** A tab captured at close time for Cmd/Ctrl+Shift+T reopen. Session-only —
 * the stack is never persisted. Buffers hold the serialized scrollback of
 * each leaf (up to MAX_BUFFER_CHARS each), so the cap keeps memory bounded. */
export type ClosedTab = {
  projectId: string;
  tab: PersistedTab;
  buffers: Record<string, string>;
  closedAt: number;
};

export type Snippet = {
  id: string;
  name: string;
  command: string;
  /**
   * When true (or undefined, for back-compat), inserting the snippet also
   * sends Enter so the command runs immediately. When false, the command text
   * is pasted at the prompt without executing, so the user can edit it first.
   */
  runAfterPaste?: boolean;
};

export type Project = {
  id: string;
  name: string;
  path: string;
  color: string;
  createdAt: number;
  /** null = ungrouped (rendered at the top of the sidebar). */
  groupId: string | null;
  /** Optional per-project command palette; not present on older configs. */
  snippets?: Snippet[];
  /** When true, the sidebar caption tracks the active tab's focused-leaf
   * cwd as `../<basename>` instead of using `name`. Set automatically
   * for projects created via the Cmd/Ctrl+N quick-add shortcut, and
   * cleared as soon as the user renames the project manually. */
  autoCwdName?: boolean;
};

export type QuickAddReturn = {
  projectId: string;
  tabId: string | null;
  leafId: string | null;
};

export type ProjectGroup = {
  id: string;
  name: string;
  collapsed: boolean;
  /** Optional user-set icon (emoji or single grapheme) rendered in place
   * of the default folder glyph. Absent on older configs. */
  icon?: string;
};

export type AddTabOptions = {
  projectId?: string;
  cwd?: string;
};

/** Whether programs running in a terminal may write to the system clipboard
 * via OSC 52. `ask` = prompt on first use each launch. Reading the clipboard
 * is never allowed regardless of this value. */
export type ClipboardAccessMode = "ask" | "allow" | "deny";

const CLIPBOARD_ACCESS_MODES: readonly ClipboardAccessMode[] = [
  "ask",
  "allow",
  "deny",
];

export type Settings = {
  terminalFontFamily: string;
  terminalFontSize: number;
  uiFontSize: number;
  terminalTheme: string;
  autoCwdTracking: boolean;
  scrollback: number;
  /** Empty string = use $SHELL env (the system default). */
  shellPath: string;
  /** Empty string = auto (-l for known POSIX shells); otherwise space-separated. */
  shellArgs: string;
  /** Hit GitHub Releases on startup to surface a newer version in the
   * status bar. Off = no network calls. */
  checkForUpdatesOnStartup: boolean;
  /** OS notification when a command that ran ≥ 5 s finishes while its tab
   * is inactive or the window is unfocused. Needs shell integration. */
  notifyLongCommands: boolean;
  /** Show what Claude Code / Codex are doing in each terminal. */
  agentStatus: boolean;
  /** OS notification when an agent needs input or finishes while its terminal
   * isn't visible. Only relevant with agentStatus on. */
  notifyAgents: boolean;
  /** Snapshot xterm scrollback to buffers.json so session restore can
   * replay it. Off = nothing is written and existing buffers are cleared
   * on toggle; restored sessions come back with empty terminals. */
  persistScrollback: boolean;
  /** Show the 22px panel header above each terminal split (shell · cwd ·
   * running indicator). Toggle off for absolute-minimum chrome. */
  showPanelHeader: boolean;
  /** Show the project-count badge next to each group header in the
   * sidebar. Off = the chip is hidden, name takes the freed space. */
  showGroupCount: boolean;
  /** Show projects in the sidebar sorted by name (within each group and the
   * ungrouped list). Display-only: the manual order is kept and comes back
   * when this is turned off. */
  sortProjectsByName: boolean;
  /** Pop a confirmation dialog before closing a tab that contains a split
   * (2+ terminals). Single-terminal tabs always close immediately. Off =
   * never prompt. */
  confirmCloseSplitTab: boolean;
  /** Pop a confirmation dialog before the app quits (Cmd+Q or closing the
   * window). Off = quit immediately. */
  confirmBeforeQuitting: boolean;
  /** Let programs in the terminal (tmux, neovim, lazygit…) copy text to the
   * clipboard with OSC 52. `ask` prompts on first use each launch and flips
   * to `allow` when accepted; `deny` silently drops the writes. */
  terminalClipboardAccess: ClipboardAccessMode;
  /** Linux only: let GTK's menu bar take F10. Off = F10 reaches the terminal
   * (htop, mc). Applied through set_menu_bar_f10 in App.tsx. */
  f10OpensMenu: boolean;
  /** User keyboard-shortcut overrides, keyed by action id (see
   * src/shortcuts/registry.ts). Only overrides are stored; any id absent here
   * falls back to its default binding. Unknown ids are dropped on load. */
  keybindings: Record<string, Binding>;
};

export const DEFAULT_SETTINGS: Settings = {
  terminalFontFamily:
    'Menlo, Monaco, "Cascadia Code", "Fira Code", Consolas, "Liberation Mono", monospace',
  terminalFontSize: 13,
  uiFontSize: 12,
  terminalTheme: DEFAULT_THEME_ID,
  autoCwdTracking: false,
  scrollback: 5000,
  shellPath: "",
  shellArgs: "",
  checkForUpdatesOnStartup: true,
  notifyLongCommands: true,
  agentStatus: false,
  notifyAgents: true,
  persistScrollback: true,
  showPanelHeader: true,
  showGroupCount: true,
  sortProjectsByName: false,
  confirmCloseSplitTab: true,
  confirmBeforeQuitting: true,
  terminalClipboardAccess: "ask",
  f10OpensMenu: false,
  keybindings: {},
};

/** Case-insensitive, numeric-aware ("proj2" < "proj10") name order. */
export function compareProjectNames(a: Project, b: Project): number {
  return a.name.localeCompare(b.name, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

export const SETTINGS_LIMITS = {
  terminalFontSize: { min: 8, max: 32 },
  uiFontSize: { min: 10, max: 20 },
  scrollback: { min: 500, max: 100000 },
} as const;

/** Terminals past this count use a lot of RAM (each keeps a live xterm
 * scrollback buffer) and approach the system PTY ceiling. Drives the proactive
 * spawn warning and the orange "high usage" nudge in the Running-apps modal. */
export const HIGH_TERMINAL_COUNT = 40;

export const SIDEBAR_DEFAULT_WIDTH = 240;
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 360;

type AppState = {
  tabs: Tab[];
  activeTabId: string | null;
  activeProjectId: string | null;
  /** Per-project memory of the most recently active tab, keyed by projectId. */
  lastActiveTabByProject: Record<string, string>;
  terminals: Record<string, TerminalSession>;
  projects: Project[];
  groups: ProjectGroup[];
  sidebarWidth: number;
  sidebarVisible: boolean;
  settings: Settings;
  /** True once hydrate() has applied the on-disk config. Before that,
   * `settings` is DEFAULT_SETTINGS — effects that react to settings must not
   * persist anything derived from it. */
  settingsHydrated: boolean;
  /** When non-null, the TabBar should put this tab into inline-rename mode. */
  renamingTabId: string | null;
  /** When non-null, the ProjectList should put this project into inline-rename mode. */
  renamingProjectId: string | null;
  /** When non-null, the GroupHeader should put this group into inline-rename mode. */
  renamingGroupId: string | null;
  /** When non-null, the ProjectList should open the snippets dialog for this project. */
  snippetsDialogProjectId: string | null;
  /** When non-null, App renders the close-tab confirmation dialog for this
   * tab (set only for split tabs when confirmCloseSplitTab is on). */
  pendingCloseTabId: string | null;
  /** When non-null, App renders the "close idle terminals" confirmation for
   * these tabs (computed from the Running-apps snapshot). Session-only. */
  pendingCullTabIds: string[] | null;
  /** When true, App renders the "Quit Shellboard?" confirmation (set only when
   * confirmBeforeQuitting is on). Session-only. */
  pendingQuit: boolean;
  /** Scratch windows only: when non-null, App renders the "Close window?"
   * confirmation listing these still-running programs. An empty list means
   * the running-apps snapshot failed and the generic message is shown.
   * Session-only. */
  pendingWindowClose: RunningApp[] | null;
  /** When non-null, App renders the "Allow clipboard access?" prompt with a
   * preview of this OSC 52 text and the terminal it came from. The first
   * request is kept while the prompt is open, so "Allow" writes exactly what
   * the preview shows. Session-only. */
  pendingClipboardWrite: { text: string; terminalId: string } | null;
  /** Set after "Not now" so a program spamming OSC 52 (tmux copies on every
   * mouse selection) doesn't re-prompt until the next launch. Session-only. */
  clipboardPromptDismissed: boolean;
  /** When non-null, the matching Terminal should show its search overlay. */
  searchingTerminalId: string | null;
  /** Scrollback snapshots keyed by the new terminal id after session
   * restore. A Terminal consumes (and removes) its entry on mount so old
   * buffer content lands in the fresh xterm before PTY data flows in. */
  restoredBuffers: Record<string, string>;
  /** Recently closed tabs for Cmd/Ctrl+Shift+T reopen. Newest last, capped
   * at CLOSED_TABS_CAP, session-only. */
  closedTabs: ClosedTab[];
  /** Lazy-load: persisted tabs of projects that haven't been activated
   * since startup. Spawned only when the user picks the project in the
   * sidebar. Drained per project; what's still in here at session save
   * time gets merged back into session.json so unactivated projects
   * don't lose their layout across launches. */
  pendingProjectRestores: Record<string, PersistedTab[]>;
  /** bufferId → snapshot, for buffers referenced by pendingProjectRestores
   * tabs. Lookup happens during the lazy spawn; entries are dropped as
   * their owning project is drained. */
  pendingBuffers: Record<string, string>;
  /** Filled by the startup update check; null = no update available
   * (or check disabled / not yet run). Status bar reads this. */
  updateInfo: {
    current: string;
    latest: string;
    url: string;
    notes: string;
  } | null;
  /** MRU list of focused leaf (PTY session) IDs across all tabs/projects.
   * Session-only — not persisted. Used by the command palette to surface
   * recently-used terminals as quick jump targets. Most recent first. */
  recentLeafIds: string[];
  /** Where to go back to when a quick-add project disappears, keyed by the
   * quick-add project's id. Captured by `project.quickAdd` (the project /
   * tab / panel that was active when Cmd/Ctrl+N was pressed). Session-only —
   * after a restart the removal falls back to the first project. */
  quickAddReturns: Record<string, QuickAddReturn>;
  /** Transient alt-tab session for the recent-terminal switcher. Non-null only
   * while the user is holding the switcher modifier and cycling. `order` is a
   * frozen snapshot of recentLeafIds (alive leaves) so stepping doesn't reshuffle
   * the list mid-cycle; `mods` records which modifiers must be released to commit. */
  switcher: {
    order: string[];
    index: number;
    mods: Pick<Binding, "meta" | "ctrl" | "alt">;
  } | null;
  /** Transient, user-facing error message (e.g. a terminal couldn't be
   * spawned because the OS ran out of PTYs). Rendered as a dismissable toast;
   * null = nothing shown. Session-only. */
  errorToast: string | null;

  hydrate: (data: {
    projects?: Project[];
    groups?: ProjectGroup[];
    sidebarWidth?: number;
    sidebarVisible?: boolean;
    settings?: Partial<Settings>;
  }) => void;

  toggleSidebar: () => Promise<void>;

  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  /** Adopt settings saved by another window (`settings://changed`). Never
   * saves or re-emits — the originating window already did both. */
  applyExternalSettings: (s: Settings) => void;

  requestTabRename: (tabId: string | null) => void;
  requestProjectRename: (projectId: string | null) => void;
  requestGroupRename: (groupId: string | null) => void;
  requestSnippetsDialog: (projectId: string | null) => void;
  setSearchingTerminal: (terminalId: string | null) => void;
  consumeRestoredBuffer: (terminalId: string) => string | null;
  setUpdateInfo: (info: AppState["updateInfo"]) => void;
  /** Show a transient error toast. */
  showError: (message: string) => void;
  /** Dismiss the current error toast. */
  dismissError: () => void;

  addGroup: (name: string) => Promise<ProjectGroup>;
  renameGroup: (id: string, name: string) => Promise<void>;
  setGroupIcon: (id: string, icon: string | null) => Promise<void>;
  removeGroup: (id: string) => Promise<void>;
  toggleGroup: (id: string) => Promise<void>;
  moveProjectToGroup: (projectId: string, groupId: string | null) => Promise<void>;
  reorderGroups: (fromId: string, toId: string) => Promise<void>;
  /** Sort the projects of one group alphabetically by name. */
  sortGroupProjects: (groupId: string) => Promise<void>;

  toggleBroadcast: (tabId: string) => void;

  addTab: (opts?: AddTabOptions) => Promise<boolean>;
  closeTab: (tabId: string) => Promise<void>;
  /** User-facing tab close. Confirms first when the tab is a split and the
   * confirmCloseSplitTab setting is on; otherwise closes immediately. */
  requestCloseTab: (tabId: string) => void;
  /** Resolve the pending close confirmation: actually close the tab. */
  confirmPendingClose: () => void;
  /** Dismiss the pending close confirmation without closing. */
  cancelPendingClose: () => void;
  /** Stage / dismiss the quit confirmation dialog. */
  setPendingQuit: (v: boolean) => void;
  cancelQuit: () => void;
  /** OSC 52 write from a terminal program. Honors
   * settings.terminalClipboardAccess: writes immediately, drops silently, or
   * stages the "Allow clipboard access?" prompt. */
  requestTerminalClipboardWrite: (text: string, terminalId: string) => void;
  /** Resolve the clipboard prompt: persist "allow" and write the staged text. */
  allowClipboardAccess: () => void;
  /** Dismiss the clipboard prompt: drop the staged text and stay quiet for the
   * rest of this launch. */
  dismissClipboardPrompt: () => void;
  /** Stage a "close idle terminals" confirmation for the given tabs. No-op when
   * the list is empty (after filtering to tabs that still exist). */
  requestCull: (tabIds: string[]) => void;
  /** Resolve the cull confirmation: close every staged tab. */
  confirmCull: () => Promise<void>;
  /** Dismiss the cull confirmation without closing anything. */
  cancelCull: () => void;
  closeOtherTabs: (tabId: string) => Promise<void>;
  closeTabsToRight: (tabId: string) => Promise<void>;
  duplicateTab: (tabId: string) => Promise<void>;
  /** Reopen the most recently closed tab (layout + cwds + scrollback). */
  reopenClosedTab: () => Promise<void>;
  setActiveTab: (tabId: string) => void;
  renameTab: (tabId: string, title: string) => void;
  nextTab: () => void;
  prevTab: () => void;
  activateTabByIndex: (index: number) => void;

  updateMosaic: (tabId: string, mosaic: MosaicNode<string> | null) => void;
  markTabActivity: (terminalId: string) => void;
  reorderTab: (fromId: string, toId: string) => void;
  splitActiveTerminal: (direction: MosaicDirection) => Promise<void>;
  splitPanel: (leafId: string, side: SplitSide) => Promise<void>;
  closeActivePanel: () => Promise<void>;
  focusPanel: (leafId: string) => void;
  moveFocus: (dir: FocusDir) => void;
  handleTerminalExit: (terminalId: string) => Promise<void>;
  /** Jump to a specific terminal regardless of which tab/project it lives
   * in. Used by the command palette's "Recent terminals" list. No-op if
   * the leaf is no longer alive. */
  revealTerminal: (leafId: string) => Promise<void>;

  /** Open the alt-tab switcher: snapshot recent terminals and select the
   * next/previous one. No-op when fewer than 2 alive terminals exist. */
  openSwitcher: (
    direction: "next" | "prev",
    mods: Pick<Binding, "meta" | "ctrl" | "alt">,
  ) => void;
  /** Advance the switcher selection while it's open (wraps). */
  stepSwitcher: (direction: "next" | "prev") => void;
  /** Commit the current switcher selection (jumps to it) and close. */
  commitSwitcher: () => void;
  /** Close the switcher without navigating. */
  cancelSwitcher: () => void;

  addProject: (
    p: Omit<Project, "id" | "createdAt" | "groupId"> & {
      groupId?: string | null;
    },
  ) => Promise<Project | null>;
  updateProject: (id: string, patch: Partial<Omit<Project, "id" | "createdAt">>) => Promise<void>;
  removeProject: (id: string) => Promise<void>;
  setQuickAddReturn: (projectId: string, target: QuickAddReturn) => void;
  openProject: (projectId: string) => Promise<void>;
  setActiveProject: (projectId: string) => Promise<void>;
  reorderProjects: (fromId: string, toId: string) => Promise<void>;
  setProjectSnippets: (projectId: string, snippets: Snippet[]) => Promise<void>;
  runSnippet: (projectId: string, snippetId: string) => Promise<void>;

  setSidebarWidth: (width: number) => void;
  commitSidebarWidth: (width: number) => Promise<void>;

  updateTerminalCwd: (terminalId: string, cwd: string) => void;
  /** OSC 133;C — a command started running in this terminal. */
  handleCommandStart: (terminalId: string) => void;
  /** OSC 133;D — a command finished with this exit code. */
  handleCommandEnd: (terminalId: string, exitCode: number) => void;
  /** An agent hook event for a terminal. Ignored for terminals of other
   * windows and while the agentStatus setting is off. */
  setAgentState: (
    terminalId: string,
    agent: AgentKind,
    state: AgentState | "none",
    /** See `AgentStatePayload`; `null` keeps what is known. */
    background?: boolean | null,
  ) => void;
  clearAgentState: (terminalId: string) => void;
  /** PTY output arrived: a `working` agent is still alive. */
  noteTerminalOutput: (terminalId: string) => void;
  /** Per-window terminal zoom, added to settings.terminalFontSize. */
  zoomOffset: number;
  setZoomOffset: (offset: number) => void;
  restoreSession: (
    session: PersistedSession,
    buffers: Record<string, string>,
  ) => Promise<void>;
  /** Scratch windows only: close this window immediately, discarding its
   * state (no confirm). */
  closeScratchWindowNow: () => Promise<void>;
  /** Scratch windows only: close this window, asking first (via
   * pendingWindowClose) only when a program is still running in it. */
  requestCloseWindow: () => Promise<void>;
  confirmCloseWindow: () => void;
  cancelCloseWindow: () => void;
};

export type SplitSide = "left" | "right" | "up" | "down";

function sideToMosaic(side: SplitSide): {
  direction: MosaicDirection;
  newOn: "first" | "second";
} {
  switch (side) {
    case "left":
      return { direction: "row", newOn: "first" };
    case "right":
      return { direction: "row", newOn: "second" };
    case "up":
      return { direction: "column", newOn: "first" };
    case "down":
      return { direction: "column", newOn: "second" };
  }
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

let cachedHome: string | null = null;
async function resolveDefaultCwd(): Promise<string> {
  if (cachedHome) return cachedHome;
  try {
    cachedHome = await invoke<string>("home_dir");
  } catch {
    cachedHome = "/";
  }
  return cachedHome;
}

function clampNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampSettings(s: Partial<Settings>): Settings {
  const ff =
    typeof s.terminalFontFamily === "string" && s.terminalFontFamily.trim()
      ? s.terminalFontFamily
      : DEFAULT_SETTINGS.terminalFontFamily;
  const themeId =
    typeof s.terminalTheme === "string" && s.terminalTheme.trim()
      ? findTheme(s.terminalTheme).id
      : DEFAULT_SETTINGS.terminalTheme;
  return {
    terminalFontFamily: ff,
    terminalFontSize: clampNumber(
      s.terminalFontSize,
      SETTINGS_LIMITS.terminalFontSize.min,
      SETTINGS_LIMITS.terminalFontSize.max,
      DEFAULT_SETTINGS.terminalFontSize,
    ),
    uiFontSize: clampNumber(
      s.uiFontSize,
      SETTINGS_LIMITS.uiFontSize.min,
      SETTINGS_LIMITS.uiFontSize.max,
      DEFAULT_SETTINGS.uiFontSize,
    ),
    terminalTheme: themeId,
    autoCwdTracking:
      typeof s.autoCwdTracking === "boolean"
        ? s.autoCwdTracking
        : DEFAULT_SETTINGS.autoCwdTracking,
    scrollback: clampNumber(
      s.scrollback,
      SETTINGS_LIMITS.scrollback.min,
      SETTINGS_LIMITS.scrollback.max,
      DEFAULT_SETTINGS.scrollback,
    ),
    shellPath:
      typeof s.shellPath === "string" ? s.shellPath.trim() : "",
    shellArgs:
      typeof s.shellArgs === "string" ? s.shellArgs.trim() : "",
    checkForUpdatesOnStartup:
      typeof s.checkForUpdatesOnStartup === "boolean"
        ? s.checkForUpdatesOnStartup
        : DEFAULT_SETTINGS.checkForUpdatesOnStartup,
    notifyLongCommands:
      typeof s.notifyLongCommands === "boolean"
        ? s.notifyLongCommands
        : DEFAULT_SETTINGS.notifyLongCommands,
    agentStatus:
      typeof s.agentStatus === "boolean"
        ? s.agentStatus
        : DEFAULT_SETTINGS.agentStatus,
    notifyAgents:
      typeof s.notifyAgents === "boolean"
        ? s.notifyAgents
        : DEFAULT_SETTINGS.notifyAgents,
    persistScrollback:
      typeof s.persistScrollback === "boolean"
        ? s.persistScrollback
        : DEFAULT_SETTINGS.persistScrollback,
    showPanelHeader:
      typeof s.showPanelHeader === "boolean"
        ? s.showPanelHeader
        : DEFAULT_SETTINGS.showPanelHeader,
    showGroupCount:
      typeof s.showGroupCount === "boolean"
        ? s.showGroupCount
        : DEFAULT_SETTINGS.showGroupCount,
    sortProjectsByName:
      typeof s.sortProjectsByName === "boolean"
        ? s.sortProjectsByName
        : DEFAULT_SETTINGS.sortProjectsByName,
    confirmCloseSplitTab:
      typeof s.confirmCloseSplitTab === "boolean"
        ? s.confirmCloseSplitTab
        : DEFAULT_SETTINGS.confirmCloseSplitTab,
    confirmBeforeQuitting:
      typeof s.confirmBeforeQuitting === "boolean"
        ? s.confirmBeforeQuitting
        : DEFAULT_SETTINGS.confirmBeforeQuitting,
    terminalClipboardAccess: CLIPBOARD_ACCESS_MODES.includes(
      s.terminalClipboardAccess as ClipboardAccessMode,
    )
      ? (s.terminalClipboardAccess as ClipboardAccessMode)
      : DEFAULT_SETTINGS.terminalClipboardAccess,
    f10OpensMenu:
      typeof s.f10OpensMenu === "boolean"
        ? s.f10OpensMenu
        : DEFAULT_SETTINGS.f10OpensMenu,
    keybindings: clampKeybindings(s.keybindings),
  };
}

// Keep only well-formed overrides for known action ids. A renamed/removed
// action or a malformed value must never break load — it's silently dropped.
function clampKeybindings(v: unknown): Record<string, Binding> {
  if (typeof v !== "object" || v === null) return {};
  const out: Record<string, Binding> = {};
  for (const [id, b] of Object.entries(v as Record<string, unknown>)) {
    if (isKnownActionId(id) && isValidBinding(b) && isUsableBinding(b)) {
      out[id] = b;
    }
  }
  return out;
}

function uuid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

// shellboard.json is hand-editable — like settings (clampSettings), projects
// and groups must survive a corrupt or partial entry. Anything without the
// required shape is dropped instead of flowing into PTY spawns.
function sanitizeSnippets(v: unknown): Snippet[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter(
    (s): s is Snippet =>
      typeof s === "object" &&
      s !== null &&
      typeof (s as Snippet).id === "string" &&
      typeof (s as Snippet).name === "string" &&
      typeof (s as Snippet).command === "string",
  );
  return out.length > 0 ? out : undefined;
}

function sanitizeProjects(v: unknown): Project[] | null {
  if (!Array.isArray(v)) return null;
  const out: Project[] = [];
  for (const raw of v) {
    if (typeof raw !== "object" || raw === null) continue;
    const p = raw as Partial<Project>;
    if (
      typeof p.id !== "string" ||
      typeof p.name !== "string" ||
      typeof p.path !== "string" ||
      !p.path.trim()
    ) {
      continue;
    }
    out.push({
      id: p.id,
      name: p.name,
      path: p.path,
      color: typeof p.color === "string" ? p.color : "#6b7280",
      createdAt: typeof p.createdAt === "number" ? p.createdAt : Date.now(),
      groupId: typeof p.groupId === "string" ? p.groupId : null,
      snippets: sanitizeSnippets(p.snippets),
      autoCwdName: p.autoCwdName === true ? true : undefined,
    });
  }
  return out;
}

function sanitizeGroups(v: unknown): ProjectGroup[] | null {
  if (!Array.isArray(v)) return null;
  const out: ProjectGroup[] = [];
  for (const raw of v) {
    if (typeof raw !== "object" || raw === null) continue;
    const g = raw as Partial<ProjectGroup>;
    if (typeof g.id !== "string" || typeof g.name !== "string") continue;
    out.push({
      id: g.id,
      name: g.name,
      collapsed: !!g.collapsed,
      icon: typeof g.icon === "string" ? g.icon : undefined,
    });
  }
  return out;
}

const RECENT_CAP = 20;

const CLOSED_TABS_CAP = 10;

/** Tabs whose closeTab is in flight — a second close (double Cmd+W, an exit
 * event racing a manual close) must not capture or respawn twice. */
const closingTabIds = new Set<string>();

/** Bumped by every setActiveProject call; see there. */
let projectActivationSeq = 0;
/** Lazy project restores currently spawning, resolving to success. */
const projectRestoresInFlight = new Map<string, Promise<boolean>>();

type DetachResult =
  | { kind: "unknown" }
  | { kind: "last"; tabId: string }
  | { kind: "removed" };

/** Synchronously remove one leaf from whichever tab currently holds it,
 * reading the *current* state (never a snapshot taken before an await), so
 * concurrent exits/splits/closes compose instead of overwriting each other.
 * Does not kill the PTY — callers do that after, so the resulting exit event
 * finds nothing left to react to. Returns `last` without touching state when
 * the leaf is its tab's only panel (the caller closes the whole tab). */
function detachLeaf(
  get: () => AppState,
  set: (partial: Partial<AppState>) => void,
  leafId: string,
  refocus: "always" | "ifFocused",
): DetachResult {
  const state = get();
  const tab = state.tabs.find(
    (t) => t.mosaic && collectLeaves(t.mosaic).includes(leafId),
  );
  if (!tab || !tab.mosaic) return { kind: "unknown" };
  const sibling = findSiblingLeaf(tab.mosaic, leafId);
  const newMosaic = removeLeaf(tab.mosaic, leafId);
  if (newMosaic === null) return { kind: "last", tabId: tab.id };

  const remainingTerminals = { ...state.terminals };
  delete remainingTerminals[leafId];
  const nextFocus =
    refocus === "always" || tab.focusedLeafId === leafId
      ? (sibling ?? firstLeafOf(newMosaic))
      : tab.focusedLeafId;
  set({
    tabs: state.tabs.map((t) =>
      t.id === tab.id ? { ...t, mosaic: newMosaic, focusedLeafId: nextFocus } : t,
    ),
    terminals: remainingTerminals,
    recentLeafIds: state.recentLeafIds.filter((id) => id !== leafId),
  });
  return { kind: "removed" };
}

/** How long a restored scrollback snapshot stays in the store after its
 * first consumer. Long enough for StrictMode's second mount, short enough
 * that multi-MB strings don't accumulate for the session's lifetime. */
const RESTORED_BUFFER_TTL_MS = 10_000;

function bumpRecent(list: string[], id: string): string[] {
  const next = [id, ...list.filter((x) => x !== id)];
  return next.length > RECENT_CAP ? next.slice(0, RECENT_CAP) : next;
}

/** When each PTY was spawned, to tell a shell that died at startup. */
const terminalSpawnedAt = new Map<string, number>();
/** A shell that exits this soon after spawning is treated as broken. */
const SHELL_DIED_AT_STARTUP_MS = 1000;
/** Tabs closed because their shell died at startup: don't respawn a shell
 * for them, it would fail the same way, over and over. */
const noRespawnTabIds = new Set<string>();

async function spawnTerminal(
  cwd: string,
  autoCwdTracking: boolean,
  shellPath: string,
  shellArgs: string,
): Promise<string> {
  const trimmedPath = shellPath.trim();
  const trimmedArgs = shellArgs.trim();
  const args = trimmedArgs
    ? trimmedArgs.split(/\s+/).filter(Boolean)
    : null;
  const id = await invoke<string>("spawn_pty", {
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS,
    cwd,
    autoCwdTracking,
    shellPath: trimmedPath || null,
    shellArgs: args,
  });
  terminalSpawnedAt.set(id, Date.now());
  return id;
}

async function killTerminal(id: string): Promise<void> {
  // Every path that ends a PTY funnels through here — also the right spot
  // to release the terminal's cached serialized snapshot and agent timer.
  dropTerminalBuffer(id);
  cancelAgentSilenceTimer(id);
  terminalSpawnedAt.delete(id);
  try {
    await invoke("kill_pty", { id });
  } catch {
    /* session may already be gone */
  }
}

/** Turn a `spawn_pty` rejection into a user-facing message. The backend
 * surfaces "openpty failed: …" when the OS can't allocate a new PTY — almost
 * always because too many terminals (across all apps) are open at once, which
 * hits the system PTY ceiling. */
function spawnErrorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (
    /openpty failed|out of pty|too many open files|os error 24|emfile|enfile|no space/i.test(
      raw,
    )
  ) {
    return "Couldn't open a new terminal — the system is out of PTYs. Close some terminals (or other apps) and try again.";
  }
  return `Couldn't start terminal: ${raw}`;
}

/** Proactive "cap" warning: fire a one-time advisory toast when the live
 * terminal count first crosses HIGH_TERMINAL_COUNT, re-arming once the user
 * drops back below it. Complements the hard out-of-PTYs failure (fix #1) and the
 * orange nudge in the Running-apps modal — this one reaches the user even with
 * the modal closed. Purely advisory; never blocks a spawn. */
let warnedHighTerminalCount = false;
function maybeWarnTerminalCount(
  count: number,
  showError: (message: string) => void,
): void {
  if (count >= HIGH_TERMINAL_COUNT) {
    if (!warnedHighTerminalCount) {
      warnedHighTerminalCount = true;
      showError(
        `You have ${count} terminals open — each keeps a live scrollback buffer, so this adds up in RAM. Open Running apps to close idle ones.`,
      );
    }
  } else {
    warnedHighTerminalCount = false;
  }
}

/** A working agent TUI animates continuously, so this much silence means it
 * stopped without telling us (killed, crashed, interrupted). */
const AGENT_SILENCE_MS = 60_000;
/** While only background agents run, the TUI may sit still and hooks come just
 * between their tool calls, which can take 10 minutes (Bash's max timeout). */
const AGENT_BACKGROUND_SILENCE_MS = 15 * 60_000;
/** One timer per terminal whose agent is `working`, and for no other. */
const agentSilenceTimers = new Map<string, ReturnType<typeof setTimeout>>();

function cancelAgentSilenceTimer(terminalId: string): void {
  clearTimeout(agentSilenceTimers.get(terminalId));
  agentSilenceTimers.delete(terminalId);
}

function armAgentSilenceTimer(terminalId: string): void {
  cancelAgentSilenceTimer(terminalId);
  const background =
    useAppStore.getState().terminals[terminalId]?.agentBackground;
  agentSilenceTimers.set(
    terminalId,
    setTimeout(() => {
      useAppStore.getState().clearAgentState(terminalId);
    }, background ? AGENT_BACKGROUND_SILENCE_MS : AGENT_SILENCE_MS),
  );
}

function findOwningTab(tabs: Tab[], terminalId: string): Tab | undefined {
  return tabs.find(
    (t) => t.mosaic && collectLeaves(t.mosaic).includes(terminalId),
  );
}

/** The user can see this terminal: its tab is active and the window focused. */
function isTerminalVisible(
  state: { tabs: Tab[]; activeTabId: string | null },
  terminalId: string,
): boolean {
  const tab = findOwningTab(state.tabs, terminalId);
  return !!tab && tab.id === state.activeTabId && document.hasFocus();
}

let scratchCloseInFlight: Promise<void> | null = null;

/** True once this scratch window's discard-and-destroy teardown has started.
 *  bootScratch checks it after each await so startup can't spawn a PTY into a
 *  window that is already going away. */
export function isScratchClosing(): boolean {
  return scratchCloseInFlight !== null;
}

/**
 * Tear down a scratch window for good. Order matters:
 *   1. stop autosave and wait out any in-flight flush — a save after step 4
 *      would reload the store and recreate the file;
 *   2. drop tabs/terminals from state BEFORE killing PTYs, so the exit
 *      events find nothing to re-enter close logic on;
 *   3. kill every PTY;
 *   4. close this window's session/buffers stores — the store plugin saves
 *      every still-loaded store on app exit, which would resurrect the files;
 *   5. delete the files;
 *   6. destroy the window.
 * Failures in 1–5 are logged and never block destroy().
 */
async function discardAndDestroyScratchWindow(
  set: (partial: Partial<AppState>) => void,
  get: () => AppState,
): Promise<void> {
  try {
    await disableSessionAutosave();
  } catch (e) {
    console.error("disableSessionAutosave failed:", e);
  }
  const { tabs, terminals } = get();
  const ids = new Set<string>(Object.keys(terminals));
  for (const t of tabs) {
    if (t.mosaic) for (const id of collectLeaves(t.mosaic)) ids.add(id);
  }
  set({
    tabs: [],
    terminals: {},
    activeTabId: null,
    pendingCloseTabId: null,
    pendingWindowClose: null,
  });
  try {
    await Promise.all([...ids].map((id) => killTerminal(id)));
  } catch (e) {
    console.error("killing scratch terminals failed:", e);
  }
  try {
    await closeWindowStores();
  } catch (e) {
    console.error("closeWindowStores failed:", e);
  }
  if (WINDOW_CONTEXT.kind === "scratch") {
    try {
      await invoke("discard_scratch_window", { id: WINDOW_CONTEXT.id });
    } catch (e) {
      console.error("discard_scratch_window failed:", e);
    }
  }
  try {
    await getCurrentWebviewWindow().destroy();
  } catch (e) {
    // The window is still here: allow another close attempt to retry.
    scratchCloseInFlight = null;
    throw e;
  }
}

export const useAppStore = create<AppState>()((set, get) => ({
  tabs: [],
  activeTabId: null,
  activeProjectId: null,
  lastActiveTabByProject: {},
  terminals: {},
  projects: [],
  groups: [],
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  sidebarVisible: true,
  zoomOffset: 0,
  setZoomOffset: (offset) =>
    set((state) => ({
      zoomOffset: clampZoomOffset(state.settings.terminalFontSize, offset),
    })),
  settings: DEFAULT_SETTINGS,
  settingsHydrated: false,
  renamingTabId: null,
  renamingProjectId: null,
  renamingGroupId: null,
  snippetsDialogProjectId: null,
  pendingCloseTabId: null,
  pendingCullTabIds: null,
  pendingQuit: false,
  pendingWindowClose: null,
  pendingClipboardWrite: null,
  clipboardPromptDismissed: false,
  searchingTerminalId: null,
  restoredBuffers: {},
  closedTabs: [],
  pendingProjectRestores: {},
  pendingBuffers: {},
  updateInfo: null,
  recentLeafIds: [],
  quickAddReturns: {},
  switcher: null,
  errorToast: null,

  showError: (message) => set({ errorToast: message }),
  dismissError: () => set({ errorToast: null }),

  hydrate: (data) =>
    set((state) => {
      // Sanitizing also normalizes older config files that predate groups —
      // every project gets groupId at minimum (null = ungrouped).
      const loadedProjects =
        sanitizeProjects(data.projects) ?? state.projects;
      const loadedGroups = sanitizeGroups(data.groups) ?? state.groups;
      // Dangling groupIds (group was removed by hand in the JSON) become null.
      const groupIds = new Set(loadedGroups.map((g) => g.id));
      const projects = loadedProjects.map((p) =>
        p.groupId && !groupIds.has(p.groupId) ? { ...p, groupId: null } : p,
      );
      return {
        projects,
        groups: loadedGroups,
        sidebarWidth:
          data.sidebarWidth !== undefined
            ? Math.max(
                SIDEBAR_MIN_WIDTH,
                Math.min(SIDEBAR_MAX_WIDTH, data.sidebarWidth),
              )
            : state.sidebarWidth,
        sidebarVisible:
          typeof data.sidebarVisible === "boolean"
            ? data.sidebarVisible
            : state.sidebarVisible,
        settings: data.settings
          ? clampSettings({ ...state.settings, ...data.settings })
          : state.settings,
        settingsHydrated: true,
      };
    }),

  toggleSidebar: async () => {
    const next = !get().sidebarVisible;
    set({ sidebarVisible: next });
    await saveSidebarVisible(next);
  },

  updateSettings: async (patch) => {
    const prev = get().settings;
    const next = clampSettings({ ...prev, ...patch });
    set((state) => ({
      settings: next,
      zoomOffset: clampZoomOffset(next.terminalFontSize, state.zoomOffset),
    }));
    await saveSettings(next);
    // Live-sync every other window (each has its own store).
    try {
      await emit("settings://changed", {
        from: getCurrentWebviewWindow().label,
        settings: next,
      });
    } catch {
      /* off-Tauri — nothing to sync */
    }
    // Toggling scrollback persistence off — wipe the existing buffers
    // file once so disk doesn't keep stale snapshots from before the
    // toggle. Subsequent saves are skipped by flushSessionSave.
    if (prev.persistScrollback && !next.persistScrollback) {
      try {
        await saveBuffers({});
      } catch {
        /* non-fatal */
      }
    }
  },

  applyExternalSettings: (s) => {
    const prev = get().settings;
    const next = clampSettings(s);
    set((state) => ({
      settings: next,
      zoomOffset: clampZoomOffset(next.terminalFontSize, state.zoomOffset),
    }));
    // Same one-shot wipe as updateSettings, for this window's own buffers
    // file — unless the window is being discarded (its stores are closed).
    if (prev.persistScrollback && !next.persistScrollback && !sessionSaveDisabled) {
      void saveBuffers({}).catch(() => {
        /* non-fatal */
      });
    }
  },

  requestTabRename: (tabId) => set({ renamingTabId: tabId }),
  requestProjectRename: (projectId) => set({ renamingProjectId: projectId }),
  requestSnippetsDialog: (projectId) =>
    set({ snippetsDialogProjectId: projectId }),
  requestGroupRename: (groupId) => set({ renamingGroupId: groupId }),
  setSearchingTerminal: (terminalId) =>
    set({ searchingTerminalId: terminalId }),

  setUpdateInfo: (info) => set({ updateInfo: info }),

  consumeRestoredBuffer: (terminalId) => {
    // Non-destructive: React StrictMode double-mounts Terminal components
    // in dev. The first mount would otherwise steal the buffer, leaving
    // the second (actually-visible) mount with an empty xterm. But don't
    // retain the multi-MB snapshot forever either — drop it a beat after
    // the first consumer, once both mounts have had their chance.
    const buffer = get().restoredBuffers[terminalId] ?? null;
    if (buffer !== null) {
      setTimeout(() => {
        set((state) => {
          if (!(terminalId in state.restoredBuffers)) return state;
          const next = { ...state.restoredBuffers };
          delete next[terminalId];
          return { restoredBuffers: next };
        });
      }, RESTORED_BUFFER_TTL_MS);
    }
    return buffer;
  },

  toggleBroadcast: (tabId) =>
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tabId ? { ...t, broadcastInput: !t.broadcastInput } : t,
      ),
    })),

  addTab: async (opts) => {
    const projectId = opts?.projectId ?? get().activeProjectId;
    if (!projectId) return false;
    const project = get().projects.find((p) => p.id === projectId);
    if (!project) return false;

    const cwd = opts?.cwd ?? project.path;
    const s = get().settings;
    let terminalId: string;
    try {
      terminalId = await spawnTerminal(
        cwd,
        s.autoCwdTracking,
        s.shellPath,
        s.shellArgs,
      );
    } catch (e) {
      // Surface the failure instead of swallowing it — a silent reject here
      // used to leave the New-project dialog open with no feedback.
      get().showError(spawnErrorMessage(e));
      return false;
    }
    // The project may have been removed while the shell spawned.
    if (!get().projects.some((p) => p.id === projectId)) {
      await killTerminal(terminalId);
      return false;
    }
    const tabId = uuid();
    const tabsInProject = get().tabs.filter(
      (t) => t.projectId === projectId,
    ).length;
    const title = `${project.name} ${tabsInProject + 1}`;

    set((state) => ({
      // Select the new tab only if its project is still the one shown: the
      // user may have switched projects while the shell spawned.
      ...(state.activeProjectId === projectId ? { activeTabId: tabId } : {}),
      tabs: [
        ...state.tabs,
        {
          id: tabId,
          title,
          customTitle: false,
          mosaic: terminalId,
          focusedLeafId: terminalId,
          projectId,
          hasUnread: false,
          hasFailed: false,
          broadcastInput: false,
        },
      ],
      terminals: {
        ...state.terminals,
        [terminalId]: { id: terminalId, cwd },
      },
      lastActiveTabByProject: {
        ...state.lastActiveTabByProject,
        [projectId]: tabId,
      },
    }));
    maybeWarnTerminalCount(Object.keys(get().terminals).length, get().showError);
    return true;
  },

  requestCloseTab: (tabId) => {
    const { tabs, settings } = get();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    // Scratch window's last tab: closing it closes the window. That flow has
    // its own (running-programs) confirm, which replaces the split-tab one so
    // the user sees a single dialog.
    if (IS_SCRATCH && tabs.length === 1) {
      void get().requestCloseWindow();
      return;
    }
    const isSplit = tab.mosaic ? collectLeaves(tab.mosaic).length > 1 : false;
    if (settings.confirmCloseSplitTab && isSplit) {
      set({ pendingCloseTabId: tabId });
    } else {
      void get().closeTab(tabId);
    }
  },
  confirmPendingClose: () => {
    const id = get().pendingCloseTabId;
    set({ pendingCloseTabId: null });
    if (id) void get().closeTab(id);
  },
  cancelPendingClose: () => set({ pendingCloseTabId: null }),

  setPendingQuit: (v) => set({ pendingQuit: v }),
  cancelQuit: () => set({ pendingQuit: false }),

  requestTerminalClipboardWrite: (text, terminalId) => {
    const mode = get().settings.terminalClipboardAccess;
    if (mode === "allow") {
      writeClipboard(text).catch(() => {
        /* clipboard unavailable — nothing sensible to do */
      });
    } else if (
      mode === "ask" &&
      !get().clipboardPromptDismissed &&
      get().pendingClipboardWrite === null
    ) {
      set({ pendingClipboardWrite: { text, terminalId } });
    }
    // "deny" (and "ask" after "Not now") drops the write silently.
  },
  allowClipboardAccess: () => {
    const pending = get().pendingClipboardWrite;
    set({ pendingClipboardWrite: null });
    void get().updateSettings({ terminalClipboardAccess: "allow" });
    if (pending !== null) {
      writeClipboard(pending.text).catch(() => {
        /* clipboard unavailable */
      });
    }
  },
  dismissClipboardPrompt: () =>
    set({ pendingClipboardWrite: null, clipboardPromptDismissed: true }),

  requestCull: (tabIds) => {
    const ids = tabIds.filter((id) => get().tabs.some((t) => t.id === id));
    if (ids.length === 0) return;
    set({ pendingCullTabIds: ids });
  },
  confirmCull: async () => {
    const ids = get().pendingCullTabIds ?? [];
    set({ pendingCullTabIds: null });
    // Sequential so each closeTab sees consistent state (active-tab handoff).
    for (const id of ids) {
      await get().closeTab(id);
    }
  },
  cancelCull: () => set({ pendingCullTabIds: null }),

  closeTab: async (tabId) => {
    // A second close of the same tab while the first is mid-flight (double
    // Cmd+W, an exit event racing a manual close) would capture it twice on
    // the reopen stack and respawn twice.
    if (closingTabIds.has(tabId)) return;
    if (!get().tabs.some((t) => t.id === tabId)) return;
    closingTabIds.add(tabId);
    try {
      // Capture the tab for reopen-closed-tab before its PTYs die. Serialized
      // through the same dirty-cache-backed path session save uses; flush
      // xterm write queues first so the snapshot has the final output.
      if (get().tabs.find((t) => t.id === tabId)?.mosaic) {
        try {
          await flushAllWrites();
        } catch {
          /* non-fatal — serialize what we have */
        }
      }

      // Read state only now: the flush can take a while under heavy output,
      // and tabs/splits/terminals added meanwhile must not be dropped.
      const { tabs, activeTabId, terminals } = get();
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab) return;

      if (tab.mosaic) {
        const buffers: Record<string, string> = {};
        const persisted = tabToPersisted(tab, terminals, buffers);
        if (persisted) {
          set((state) => ({
            closedTabs: [
              ...state.closedTabs,
              {
                projectId: tab.projectId,
                tab: persisted,
                buffers,
                closedAt: Date.now(),
              },
            ].slice(-CLOSED_TABS_CAP),
          }));
        }
      }

      const leaves = tab.mosaic ? collectLeaves(tab.mosaic) : [];

      const remaining = tabs.filter((t) => t.id !== tabId);
      const remainingTerminals = { ...terminals };
      for (const id of leaves) delete remainingTerminals[id];

      const siblingsInProject = remaining.filter(
        (t) => t.projectId === tab.projectId,
      );

      // If the closed tab was active and within the currently viewed project,
      // pick a neighbouring tab in the same project.
      let nextActive: string | null = activeTabId;
      if (activeTabId === tabId) {
        if (siblingsInProject.length > 0) {
          const closedIndexInProject = tabs
            .filter((t) => t.projectId === tab.projectId)
            .findIndex((t) => t.id === tabId);
          const pickIndex = Math.min(
            closedIndexInProject,
            siblingsInProject.length - 1,
          );
          nextActive = siblingsInProject[pickIndex].id;
        } else {
          nextActive = null;
        }
      }

      // Clean per-project memory if the closed tab was the remembered one.
      const nextLastActive = { ...get().lastActiveTabByProject };
      if (nextLastActive[tab.projectId] === tabId) {
        if (siblingsInProject.length > 0 && nextActive) {
          nextLastActive[tab.projectId] = nextActive;
        } else {
          delete nextLastActive[tab.projectId];
        }
      }

      // Remove the tab from state BEFORE killing its PTYs. The kills emit
      // pty exit events, and handleTerminalExit reacting to a half-closed
      // tab used to shrink its mosaic and re-enter closeTab — the reopen
      // stack then captured the same tab a second time as a single panel.
      // With the tab already gone, those exit events find nothing to do.
      set({
        tabs: remaining,
        activeTabId: nextActive,
        terminals: remainingTerminals,
        lastActiveTabByProject: nextLastActive,
      });

      await Promise.all(leaves.map((id) => killTerminal(id)));

      // Two cases when the project just lost its last tab:
      //   - autoCwdName ("quick-add") projects are ephemeral — when the
      //     user closes the last tab the whole project disappears.
      //   - Regular projects: never leave the active one with zero tabs,
      //     so we respawn a shell. Inactive ones are left empty (the user
      //     opens a new tab themselves on next switch).
      // Re-checked against current state: a tab may have been added to the
      // project while the kills were in flight.
      if (!get().tabs.some((t) => t.projectId === tab.projectId)) {
        // Scratch windows have a single implicit project: losing its last tab
        // (e.g. `exit` in the last panel) closes the window. Nothing can still
        // be running, so no confirm.
        if (IS_SCRATCH) {
          void get()
            .closeScratchWindowNow()
            .catch((e) => console.error("closeScratchWindowNow failed:", e));
          return;
        }
        const project = get().projects.find((p) => p.id === tab.projectId);
        if (project?.autoCwdName) {
          await get().removeProject(tab.projectId);
        } else if (noRespawnTabIds.has(tabId)) {
          get().showError(
            "The shell exited right after it started. Check the shell path and arguments in Settings.",
          );
        } else if (project && tab.projectId === get().activeProjectId) {
          await get().addTab({ projectId: tab.projectId });
        }
      }
    } finally {
      closingTabIds.delete(tabId);
      noRespawnTabIds.delete(tabId);
    }
  },

  closeOtherTabs: async (tabId) => {
    const { tabs } = get();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const siblings = tabs.filter(
      (t) => t.projectId === tab.projectId && t.id !== tabId,
    );
    for (const s of siblings) {
      await get().closeTab(s.id);
    }
  },

  closeTabsToRight: async (tabId) => {
    const { tabs } = get();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const group = tabs.filter((t) => t.projectId === tab.projectId);
    const idx = group.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    const toClose = group.slice(idx + 1);
    for (const t of toClose) {
      await get().closeTab(t.id);
    }
  },

  duplicateTab: async (tabId) => {
    const { tabs, terminals } = get();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab || !tab.mosaic) return;
    const project = get().projects.find((p) => p.id === tab.projectId);
    if (!project) return;

    // Replicate the full split layout with fresh shells in the same cwds.
    // Scrollback is intentionally not copied — the buffer sink is discarded
    // and buildMosaicFromLayout finds no buffer for any leaf.
    const layout = mosaicToLayout(tab.mosaic, terminals, {});
    const newTerminals: Record<string, TerminalSession> = {};
    let mosaic: MosaicNode<string>;
    try {
      mosaic = await buildMosaicFromLayout(layout, {}, async (cwd) => {
        const s = get().settings;
        const effectiveCwd = cwd || project.path;
        const terminalId = await spawnTerminal(
          effectiveCwd,
          s.autoCwdTracking,
          s.shellPath,
          s.shellArgs,
        );
        newTerminals[terminalId] = { id: terminalId, cwd: effectiveCwd };
        return terminalId;
      });
    } catch (e) {
      for (const id of Object.keys(newTerminals)) await killTerminal(id);
      get().showError(spawnErrorMessage(e));
      return;
    }

    const tabsInProject = get().tabs.filter(
      (t) => t.projectId === tab.projectId,
    ).length;
    const newTab: Tab = {
      id: uuid(),
      title: tab.customTitle
        ? tab.title
        : `${project.name} ${tabsInProject + 1}`,
      customTitle: tab.customTitle,
      mosaic,
      focusedLeafId: firstLeafOf(mosaic),
      projectId: tab.projectId,
      hasUnread: false,
      hasFailed: false,
      broadcastInput: false,
    };
    set((state) => ({
      tabs: [...state.tabs, newTab],
      terminals: { ...state.terminals, ...newTerminals },
    }));
    get().setActiveTab(newTab.id);
  },

  reopenClosedTab: async () => {
    // Newest entry whose project still exists; stale entries (project was
    // deleted meanwhile, e.g. an ephemeral quick-add project) drop out.
    const projects = get().projects;
    const rest = [...get().closedTabs];
    let entry: ClosedTab | undefined;
    while (rest.length > 0) {
      const candidate = rest.pop()!;
      if (projects.some((p) => p.id === candidate.projectId)) {
        entry = candidate;
        break;
      }
    }
    set({ closedTabs: rest });
    if (!entry) return;
    const picked = entry;
    const project = projects.find((p) => p.id === picked.projectId)!;

    const newTerminals: Record<string, TerminalSession> = {};
    const restoredBuffers: Record<string, string> = {};
    let mosaic: MosaicNode<string>;
    try {
      mosaic = await buildMosaicFromLayout(
        picked.tab.layout,
        picked.buffers,
        async (cwd, buffer) => {
          const s = get().settings;
          const effectiveCwd = cwd || project.path;
          const terminalId = await spawnTerminal(
            effectiveCwd,
            s.autoCwdTracking,
            s.shellPath,
            s.shellArgs,
          );
          newTerminals[terminalId] = { id: terminalId, cwd: effectiveCwd };
          if (buffer) restoredBuffers[terminalId] = buffer;
          return terminalId;
        },
      );
    } catch (e) {
      // Out of PTYs — kill what did spawn, put the entry back for a retry.
      for (const id of Object.keys(newTerminals)) await killTerminal(id);
      set((state) => ({ closedTabs: [...state.closedTabs, picked] }));
      get().showError(spawnErrorMessage(e));
      return;
    }

    const newTab: Tab = {
      id: uuid(),
      title: picked.tab.title,
      customTitle: picked.tab.customTitle,
      mosaic,
      focusedLeafId: restoredFocusLeaf(mosaic, picked.tab.focusedLeafIndex),
      projectId: picked.projectId,
      hasUnread: false,
      hasFailed: false,
      broadcastInput: false,
    };
    set((state) => ({
      tabs: [...state.tabs, newTab],
      terminals: { ...state.terminals, ...newTerminals },
      restoredBuffers: { ...state.restoredBuffers, ...restoredBuffers },
    }));
    if (get().activeProjectId !== picked.projectId) {
      await get().setActiveProject(picked.projectId);
      if (get().activeProjectId !== picked.projectId) return;
    }
    get().setActiveTab(newTab.id);
  },

  setActiveTab: (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab) return;
    set((state) => ({
      activeTabId: tabId,
      lastActiveTabByProject: {
        ...state.lastActiveTabByProject,
        [tab.projectId]: tabId,
      },
      tabs: state.tabs.map((t) =>
        t.id === tabId && (t.hasUnread || t.hasFailed)
          ? { ...t, hasUnread: false, hasFailed: false }
          : t,
      ),
      recentLeafIds: tab.focusedLeafId
        ? bumpRecent(state.recentLeafIds, tab.focusedLeafId)
        : state.recentLeafIds,
    }));
  },

  renameTab: (tabId, title) =>
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tabId ? { ...t, title, customTitle: true } : t,
      ),
    })),

  nextTab: () => {
    const { tabs, activeTabId, activeProjectId } = get();
    if (!activeProjectId) return;
    const group = tabs.filter((t) => t.projectId === activeProjectId);
    if (group.length === 0) return;
    const idx = group.findIndex((t) => t.id === activeTabId);
    const nextIdx = (idx + 1) % group.length;
    get().setActiveTab(group[nextIdx].id);
  },

  prevTab: () => {
    const { tabs, activeTabId, activeProjectId } = get();
    if (!activeProjectId) return;
    const group = tabs.filter((t) => t.projectId === activeProjectId);
    if (group.length === 0) return;
    const idx = group.findIndex((t) => t.id === activeTabId);
    const prevIdx = (idx - 1 + group.length) % group.length;
    get().setActiveTab(group[prevIdx].id);
  },

  activateTabByIndex: (index) => {
    const { tabs, activeProjectId } = get();
    if (!activeProjectId) return;
    const group = tabs.filter((t) => t.projectId === activeProjectId);
    if (index < 0 || index >= group.length) return;
    get().setActiveTab(group[index].id);
  },

  reorderTab: (fromId, toId) => {
    if (fromId === toId) return;
    const { tabs } = get();
    const from = tabs.findIndex((t) => t.id === fromId);
    const to = tabs.findIndex((t) => t.id === toId);
    if (from === -1 || to === -1) return;
    // Only allow reordering within the same project — tab bar is filtered
    // per-project so cross-project drops don't make sense.
    if (tabs[from].projectId !== tabs[to].projectId) return;
    const next = tabs.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    set({ tabs: next });
  },

  markTabActivity: (terminalId) => {
    const { tabs, activeTabId } = get();
    const tab = tabs.find(
      (t) => t.mosaic && collectLeaves(t.mosaic).includes(terminalId),
    );
    if (!tab) return;
    if (tab.id === activeTabId) return;
    if (tab.hasUnread) return;
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tab.id ? { ...t, hasUnread: true } : t,
      ),
    }));
  },

  updateMosaic: (tabId, mosaic) =>
    set((state) => ({
      tabs: state.tabs.map((t) => {
        if (t.id !== tabId) return t;
        // If focused leaf no longer exists in the new tree, fall back to the
        // first available leaf (drag-and-drop in mosaic can reshape IDs).
        const existing = mosaic ? collectLeaves(mosaic) : [];
        const focused =
          t.focusedLeafId && existing.includes(t.focusedLeafId)
            ? t.focusedLeafId
            : mosaic
              ? firstLeafOf(mosaic)
              : null;
        return { ...t, mosaic, focusedLeafId: focused };
      }),
    })),

  splitActiveTerminal: async (direction) => {
    const { tabs, activeTabId } = get();
    const tab = tabs.find((t) => t.id === activeTabId);
    if (!tab || !tab.mosaic) return;
    const anchor = tab.focusedLeafId ?? firstLeafOf(tab.mosaic);
    const side: SplitSide = direction === "row" ? "right" : "down";
    await get().splitPanel(anchor, side);
  },

  splitPanel: async (leafId, side) => {
    const { tabs, terminals } = get();
    const tab = tabs.find(
      (t) => t.mosaic && collectLeaves(t.mosaic).includes(leafId),
    );
    if (!tab || !tab.mosaic) return;

    const cwd = terminals[leafId]?.cwd ?? (await resolveDefaultCwd());
    const s = get().settings;
    let newLeafId: string;
    try {
      newLeafId = await spawnTerminal(
        cwd,
        s.autoCwdTracking,
        s.shellPath,
        s.shellArgs,
      );
    } catch (e) {
      get().showError(spawnErrorMessage(e));
      return;
    }
    const { direction, newOn } = sideToMosaic(side);

    const replacement =
      newOn === "first"
        ? {
            direction,
            first: newLeafId,
            second: leafId,
            splitPercentage: 50,
          }
        : {
            direction,
            first: leafId,
            second: newLeafId,
            splitPercentage: 50,
          };
    // Re-read the tree after the spawn await: a concurrent split (key
    // repeat) or exit may have changed it, and replacing into the stale
    // copy would orphan that change's PTY or resurrect a dead leaf.
    const current = get().tabs.find(
      (t) => t.mosaic && collectLeaves(t.mosaic).includes(leafId),
    );
    if (!current || !current.mosaic) {
      // The anchor panel (or its whole tab) went away meanwhile.
      await killTerminal(newLeafId);
      return;
    }
    const newMosaic = replaceLeaf(current.mosaic, leafId, replacement);

    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === current.id
          ? { ...t, mosaic: newMosaic, focusedLeafId: newLeafId }
          : t,
      ),
      terminals: {
        ...state.terminals,
        [newLeafId]: { id: newLeafId, cwd },
      },
    }));
    maybeWarnTerminalCount(Object.keys(get().terminals).length, get().showError);
  },

  closeActivePanel: async () => {
    const { tabs, activeTabId } = get();
    const tab = tabs.find((t) => t.id === activeTabId);
    if (!tab || !tab.mosaic || !tab.focusedLeafId) return;
    const leafId = tab.focusedLeafId;

    if (removeLeaf(tab.mosaic, leafId) === null) {
      // Last panel of a scratch window's last tab: closing it closes the
      // window — ask first if something is still running.
      if (IS_SCRATCH && tabs.length === 1) {
        await get().requestCloseWindow();
        return;
      }
      // Only panel in the tab — delegate to closeTab (kills the PTY + handles
      // the "last tab → open new empty" rule from M2).
      await get().closeTab(tab.id);
      return;
    }

    // Remove from state first (prefers the direct sibling as new focus),
    // then kill — the exit event then finds nothing to react to.
    if (detachLeaf(get, set, leafId, "always").kind === "removed") {
      await killTerminal(leafId);
    }
  },

  focusPanel: (leafId) => {
    const { tabs, activeTabId } = get();
    const tab = tabs.find((t) => t.id === activeTabId);
    if (!tab || !tab.mosaic) return;
    if (!collectLeaves(tab.mosaic).includes(leafId)) return;
    if (tab.focusedLeafId === leafId) return;
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tab.id ? { ...t, focusedLeafId: leafId } : t,
      ),
      recentLeafIds: bumpRecent(state.recentLeafIds, leafId),
    }));
  },

  moveFocus: (dir) => {
    const { tabs, activeTabId } = get();
    const tab = tabs.find((t) => t.id === activeTabId);
    if (!tab || !tab.mosaic || !tab.focusedLeafId) return;
    const target = findNeighborLeaf(tab.mosaic, tab.focusedLeafId, dir);
    if (!target) return;
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tab.id ? { ...t, focusedLeafId: target } : t,
      ),
      recentLeafIds: bumpRecent(state.recentLeafIds, target),
    }));
  },

  handleTerminalExit: async (terminalId) => {
    cancelAgentSilenceTimer(terminalId);
    const spawnedAt = terminalSpawnedAt.get(terminalId);
    const diedAtStartup =
      spawnedAt !== undefined &&
      Date.now() - spawnedAt < SHELL_DIED_AT_STARTUP_MS;
    const result = detachLeaf(get, set, terminalId, "ifFocused");
    if (result.kind === "last") {
      // Last panel in tab — delegate to closeTab (handles last-tab auto-respawn).
      if (diedAtStartup) noRespawnTabIds.add(result.tabId);
      await get().closeTab(result.tabId);
      return;
    }
    // Detached (or unknown session): kill on the Rust side to drop it from
    // the HashMap (idempotent).
    await killTerminal(terminalId);
  },

  revealTerminal: async (leafId) => {
    const state = get();
    if (!state.terminals[leafId]) return;
    const tab = state.tabs.find(
      (t) => t.mosaic && collectLeaves(t.mosaic).includes(leafId),
    );
    if (!tab) return;
    if (state.activeProjectId !== tab.projectId) {
      await get().setActiveProject(tab.projectId);
      // A later activation won the race — don't point activeTabId into a
      // project that isn't shown.
      if (get().activeProjectId !== tab.projectId) return;
    }
    set((s) => ({
      activeTabId: tab.id,
      lastActiveTabByProject: {
        ...s.lastActiveTabByProject,
        [tab.projectId]: tab.id,
      },
      tabs: s.tabs.map((t) =>
        t.id === tab.id
          ? { ...t, focusedLeafId: leafId, hasUnread: false, hasFailed: false }
          : t,
      ),
      recentLeafIds: bumpRecent(s.recentLeafIds, leafId),
    }));
  },

  openSwitcher: (direction, mods) => {
    const state = get();
    // Frozen snapshot of alive recent leaves, most-recent first. recentLeafIds[0]
    // is the terminal we're currently on; the first hop should land on the next
    // one, hence index 1 for "next" and the last entry for "prev".
    const order = state.recentLeafIds.filter((id) => !!state.terminals[id]);
    if (order.length < 2) return;
    const index = direction === "next" ? 1 : order.length - 1;
    set({ switcher: { order, index, mods } });
  },

  stepSwitcher: (direction) => {
    const sw = get().switcher;
    if (!sw) return;
    const n = sw.order.length;
    const index =
      direction === "next" ? (sw.index + 1) % n : (sw.index - 1 + n) % n;
    set({ switcher: { ...sw, index } });
  },

  commitSwitcher: () => {
    const sw = get().switcher;
    set({ switcher: null });
    if (!sw) return;
    const target = sw.order[sw.index];
    // revealTerminal is the single place that bumps recentLeafIds — so the MRU
    // only reshuffles on commit, never mid-cycle.
    if (target) void get().revealTerminal(target);
  },

  cancelSwitcher: () => set({ switcher: null }),

  addProject: async (p) => {
    const project: Project = {
      groupId: null,
      ...p,
      id: uuid(),
      createdAt: Date.now(),
    };
    const prevActive = get().activeProjectId;
    // Register + switch to the project so its first tab renders in place, then
    // spawn that tab. If the spawn fails (e.g. the OS is out of PTYs), roll the
    // project back so we never persist an orphan with no tab — addTab has
    // already surfaced the error toast. Persist only on success.
    set((state) => ({
      projects: [...state.projects, project],
      activeProjectId: project.id,
    }));
    const ok = await get().addTab({ projectId: project.id });
    if (!ok) {
      set((state) => ({
        projects: state.projects.filter((x) => x.id !== project.id),
        activeProjectId: prevActive,
      }));
      return null;
    }
    await saveProjects(get().projects);
    return project;
  },

  updateProject: async (id, patch) => {
    // Manual rename pins the name: clear autoCwdName so the sidebar
    // stops tracking the active tab's cwd. Caller can still set
    // autoCwdName explicitly in patch to override.
    const effectivePatch =
      patch.name !== undefined && patch.autoCwdName === undefined
        ? { ...patch, autoCwdName: false }
        : patch;
    const projects = get().projects.map((p) =>
      p.id === id ? { ...p, ...effectivePatch } : p,
    );
    let tabs = get().tabs;
    if (patch.name !== undefined) {
      // Regenerate titles for tabs in this project so the per-project
      // index stays consistent ("newname 1", "newname 2", …).
      // Tabs the user has renamed manually keep their custom title.
      const projectTabs = tabs.filter((t) => t.projectId === id);
      tabs = tabs.map((t) => {
        if (t.projectId !== id || t.customTitle) return t;
        const idx = projectTabs.findIndex((x) => x.id === t.id) + 1;
        return { ...t, title: `${patch.name} ${idx}` };
      });
    }
    set({ projects, tabs });
    await saveProjects(projects);
  },

  removeProject: async (id) => {
    const { tabs, activeProjectId } = get();
    const doomedTabs = tabs.filter((t) => t.projectId === id);
    const doomedLeaves = doomedTabs.flatMap((t) =>
      t.mosaic ? collectLeaves(t.mosaic) : [],
    );

    // State goes first, the kills after (see closeTab): exit events from a
    // still-present tab would run handleTerminalExit → closeTab → addTab and
    // spawn a fresh shell in the project being deleted. Everything below is
    // read and written synchronously, so it can't overwrite concurrent work.
    const remainingTabs = tabs.filter((t) => t.projectId !== id);
    const remainingProjects = get().projects.filter((p) => p.id !== id);
    const remainingTerminals = { ...get().terminals };
    for (const leafId of doomedLeaves) delete remainingTerminals[leafId];

    const nextLastActive = { ...get().lastActiveTabByProject };
    delete nextLastActive[id];

    // Drop any pending lazy-restore entries (and their buffers) for the
    // removed project so they don't haunt the next session save.
    const nextPendingProjects = { ...get().pendingProjectRestores };
    const removedPending = nextPendingProjects[id];
    delete nextPendingProjects[id];
    const nextPendingBuffers = { ...get().pendingBuffers };
    if (removedPending) {
      for (const ptab of removedPending) {
        for (const bufferId of collectLeafBufferIds(ptab.layout)) {
          delete nextPendingBuffers[bufferId];
        }
      }
    }

    set({
      projects: remainingProjects,
      tabs: remainingTabs,
      terminals: remainingTerminals,
      lastActiveTabByProject: nextLastActive,
      pendingProjectRestores: nextPendingProjects,
      pendingBuffers: nextPendingBuffers,
      // Closed tabs of a deleted project can't be reopened — drop them
      // (and their buffers) instead of skipping them lazily forever.
      closedTabs: get().closedTabs.filter((c) => c.projectId !== id),
    });

    await Promise.all(doomedLeaves.map((leafId) => killTerminal(leafId)));

    await saveProjects(remainingProjects);

    // Quick-add return targets: drop this project's own entry, and retarget
    // entries that pointed at it to where it would have returned, so chained
    // quick-adds (A from P, B from A, close A, close B) still land on P.
    const returnTo = get().quickAddReturns[id];
    const nextReturns: Record<string, QuickAddReturn> = {};
    for (const [pid, target] of Object.entries(get().quickAddReturns)) {
      if (pid === id) continue;
      nextReturns[pid] = target.projectId === id && returnTo ? returnTo : target;
    }
    set({ quickAddReturns: nextReturns });

    // If the removed project was active, move focus back to where the
    // quick-add was opened from, else to another project (or to the empty
    // state if there are none left).
    if (activeProjectId === id) {
      if (returnTo && remainingProjects.some((p) => p.id === returnTo.projectId)) {
        // Prefer the exact panel, then the origin tab's focused panel, then
        // the project's own remembered tab (setActiveProject).
        const originTab = get().tabs.find((t) => t.id === returnTo.tabId);
        const leaves = originTab?.mosaic ? collectLeaves(originTab.mosaic) : [];
        const leaf =
          (returnTo.leafId && leaves.includes(returnTo.leafId) && returnTo.leafId) ||
          (originTab?.focusedLeafId && leaves.includes(originTab.focusedLeafId)
            ? originTab.focusedLeafId
            : leaves[0]);
        if (leaf && get().terminals[leaf]) {
          await get().revealTerminal(leaf);
        } else {
          await get().setActiveProject(returnTo.projectId);
        }
      } else if (remainingProjects.length > 0) {
        await get().setActiveProject(remainingProjects[0].id);
      } else {
        set({ activeProjectId: null, activeTabId: null });
      }
      // Don't leave the user on a project hidden inside a collapsed group.
      const landed = get().projects.find((p) => p.id === get().activeProjectId);
      const group = landed?.groupId
        ? get().groups.find((g) => g.id === landed.groupId)
        : undefined;
      if (group?.collapsed) await get().toggleGroup(group.id);
    }
  },

  setQuickAddReturn: (projectId, target) =>
    set((state) => ({
      quickAddReturns: { ...state.quickAddReturns, [projectId]: target },
    })),

  openProject: async (projectId) => {
    await get().setActiveProject(projectId);
  },

  reorderProjects: async (fromId, toId) => {
    if (fromId === toId) return;
    const { projects } = get();
    const from = projects.findIndex((p) => p.id === fromId);
    const to = projects.findIndex((p) => p.id === toId);
    if (from === -1 || to === -1) return;
    const next = projects.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    set({ projects: next });
    await saveProjects(next);
  },

  setProjectSnippets: async (projectId, snippets) => {
    const projects = get().projects.map((p) =>
      p.id === projectId ? { ...p, snippets } : p,
    );
    set({ projects });
    await saveProjects(projects);
  },

  runSnippet: async (projectId, snippetId) => {
    const { projects, tabs, activeTabId } = get();
    const project = projects.find((p) => p.id === projectId);
    const snippet = project?.snippets?.find((s) => s.id === snippetId);
    if (!snippet) return;

    // Prefer the focused leaf of the currently active tab when it belongs
    // to this project. Otherwise fall back to the last-active tab in the
    // project; if there's no open tab, spawn one first.
    let targetLeaf: string | null = null;
    const activeTab = tabs.find((t) => t.id === activeTabId);
    if (activeTab && activeTab.projectId === projectId) {
      targetLeaf = activeTab.focusedLeafId;
    } else {
      const inProject = tabs.find((t) => t.projectId === projectId);
      targetLeaf = inProject?.focusedLeafId ?? null;
    }

    if (!targetLeaf) {
      await get().setActiveProject(projectId);
      // The activation may have been superseded (the user picked another
      // project meanwhile): never send the command to another project's tab.
      const fresh = get();
      if (fresh.activeProjectId !== projectId) return;
      const tab = fresh.tabs.find(
        (t) => t.id === fresh.activeTabId && t.projectId === projectId,
      );
      targetLeaf = tab?.focusedLeafId ?? null;
    }
    if (!targetLeaf) return;
    const runAfter = snippet.runAfterPaste !== false;
    const data = runAfter
      ? snippet.command.endsWith("\n")
        ? snippet.command
        : `${snippet.command}\r`
      : snippet.command;
    await invoke("write_to_pty", { id: targetLeaf, data });
  },

  addGroup: async (name) => {
    const trimmed = name.trim();
    const group: ProjectGroup = {
      id: uuid(),
      name: trimmed || "New group",
      collapsed: false,
    };
    const groups = [...get().groups, group];
    set({ groups });
    await saveGroups(groups);
    return group;
  },

  renameGroup: async (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const groups = get().groups.map((g) =>
      g.id === id ? { ...g, name: trimmed } : g,
    );
    set({ groups });
    await saveGroups(groups);
  },

  setGroupIcon: async (id, icon) => {
    const trimmed = (icon ?? "").trim();
    const groups = get().groups.map((g) => {
      if (g.id !== id) return g;
      if (trimmed) return { ...g, icon: trimmed };
      // Empty / null clears the field — drop the key so the JSON doesn't
      // carry `"icon": ""` indefinitely.
      const { icon: _drop, ...rest } = g;
      return rest;
    });
    set({ groups });
    await saveGroups(groups);
  },

  removeGroup: async (id) => {
    // Projects in the removed group fall back to ungrouped — tabs/PTYs
    // are untouched.
    const groups = get().groups.filter((g) => g.id !== id);
    const projects = get().projects.map((p) =>
      p.groupId === id ? { ...p, groupId: null } : p,
    );
    set({ groups, projects });
    await Promise.all([saveGroups(groups), saveProjects(projects)]);
  },

  toggleGroup: async (id) => {
    const groups = get().groups.map((g) =>
      g.id === id ? { ...g, collapsed: !g.collapsed } : g,
    );
    set({ groups });
    await saveGroups(groups);
  },

  moveProjectToGroup: async (projectId, groupId) => {
    if (groupId !== null && !get().groups.some((g) => g.id === groupId)) {
      return;
    }
    const projects = get().projects.map((p) =>
      p.id === projectId ? { ...p, groupId } : p,
    );
    set({ projects });
    await saveProjects(projects);
  },

  reorderGroups: async (fromId, toId) => {
    if (fromId === toId) return;
    const { groups } = get();
    const from = groups.findIndex((g) => g.id === fromId);
    const to = groups.findIndex((g) => g.id === toId);
    if (from === -1 || to === -1) return;
    const next = groups.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    set({ groups: next });
    await saveGroups(next);
  },

  sortGroupProjects: async (groupId) => {
    const { projects } = get();
    // Group membership is implicit in the flat `projects` order, so sort
    // the group's members and write them back into the slots they already
    // occupy — everything outside the group keeps its position.
    const inGroup = (p: Project) => p.groupId === groupId && !p.autoCwdName;
    const sorted = projects.filter(inGroup).sort(compareProjectNames);
    if (sorted.length < 2) return;
    let i = 0;
    const next = projects.map((p) => (inGroup(p) ? sorted[i++] : p));
    if (next.every((p, idx) => p === projects[idx])) return;
    set({ projects: next });
    await saveProjects(next);
  },

  setActiveProject: async (projectId) => {
    const project = get().projects.find((p) => p.id === projectId);
    if (!project) return;

    // Activations can overlap (startup restore vs. a sidebar click, or two
    // quick clicks). Only the latest one may change the active project, and
    // a second activation of a project whose restore is still spawning waits
    // for it instead of seeing "no tabs" and opening an extra one.
    const mySeq = ++projectActivationSeq;

    // Lazy restore: if this project's tabs were stashed at startup
    // instead of being spawned eagerly, spawn them now. The pending entry
    // stays until the tabs land in state (same update), so a session save
    // meanwhile still has the layout; projectRestoresInFlight keeps a
    // concurrent activation from spawning it twice.

    const pending = get().pendingProjectRestores[projectId];
    if (pending && pending.length > 0 && !projectRestoresInFlight.has(projectId)) {
      const run = (async (): Promise<boolean> => {
        const buffers = get().pendingBuffers;
        const newTabs: Tab[] = [];
        const newTerminals: Record<string, TerminalSession> = {};
        const restoredBuffers: Record<string, string> = {};
        const consumedBufferIds = new Set<string>();

        try {
          for (const ptab of pending) {
            for (const id of collectLeafBufferIds(ptab.layout)) {
              consumedBufferIds.add(id);
            }
            const mosaic = await buildMosaicFromLayout(
              ptab.layout,
              buffers,
              async (cwd, buffer) => {
                const effectiveCwd = cwd || project.path;
                const s = get().settings;
                let terminalId: string;
                try {
                  terminalId = await spawnTerminal(
                    effectiveCwd,
                    s.autoCwdTracking,
                    s.shellPath,
                    s.shellArgs,
                  );
                  newTerminals[terminalId] = {
                    id: terminalId,
                    cwd: effectiveCwd,
                  };
                } catch {
                  terminalId = await spawnTerminal(
                    project.path,
                    s.autoCwdTracking,
                    s.shellPath,
                    s.shellArgs,
                  );
                  newTerminals[terminalId] = {
                    id: terminalId,
                    cwd: project.path,
                  };
                }
                if (buffer) restoredBuffers[terminalId] = buffer;
                return terminalId;
              },
            );

            newTabs.push({
              id: ptab.id,
              title: ptab.title,
              customTitle: ptab.customTitle,
              mosaic,
              focusedLeafId: restoredFocusLeaf(mosaic, ptab.focusedLeafIndex),
              projectId,
              hasUnread: false,
              hasFailed: false,
              broadcastInput: false,
            });
          }

          // The project was removed while its shells were spawning: don't
          // attach tabs to a project that no longer exists.
          if (!get().projects.some((p) => p.id === projectId)) {
            for (const id of Object.keys(newTerminals)) await killTerminal(id);
            set((state) => {
              const nextPendingBuffers = { ...state.pendingBuffers };
              for (const id of consumedBufferIds) delete nextPendingBuffers[id];
              const nextPending = { ...state.pendingProjectRestores };
              delete nextPending[projectId];
              return {
                pendingBuffers: nextPendingBuffers,
                pendingProjectRestores: nextPending,
              };
            });
            return false;
          }
          set((state) => {
            const nextPendingBuffers = { ...state.pendingBuffers };
            for (const id of consumedBufferIds) delete nextPendingBuffers[id];
            const nextPending = { ...state.pendingProjectRestores };
            delete nextPending[projectId];
            return {
              pendingProjectRestores: nextPending,
              tabs: [...state.tabs, ...newTabs],
              terminals: { ...state.terminals, ...newTerminals },
              restoredBuffers: { ...state.restoredBuffers, ...restoredBuffers },
              pendingBuffers: nextPendingBuffers,
            };
          });
          return true;
        } catch (e) {
          // Restoring a stashed layout couldn't spawn its terminals (the OS is
          // out of PTYs). Kill whatever did spawn and surface the error instead
          // of crashing the activation. The pending entry and buffers were
          // never cleared (that only happens on success), so the layout
          // survives for a later retry.
          for (const id of Object.keys(newTerminals)) await killTerminal(id);
          get().showError(spawnErrorMessage(e));
          return false;
        }
      })();
      projectRestoresInFlight.set(projectId, run);
      let ok: boolean;
      try {
        ok = await run;
      } finally {
        projectRestoresInFlight.delete(projectId);
      }
      if (!ok) return;
    } else {
      const inFlight = projectRestoresInFlight.get(projectId);
      if (inFlight && !(await inFlight)) return;
    }

    // Superseded by a later activation, or removed meanwhile.
    if (mySeq !== projectActivationSeq) return;
    if (!get().projects.some((p) => p.id === projectId)) return;

    set({ activeProjectId: projectId });

    const groupTabs = get().tabs.filter((t) => t.projectId === projectId);
    if (groupTabs.length === 0) {
      await get().addTab({ projectId });
      return;
    }
    // Restore the last active tab in this group, or fall back to the first.
    const remembered = get().lastActiveTabByProject[projectId];
    const target =
      groupTabs.find((t) => t.id === remembered) ?? groupTabs[0];
    get().setActiveTab(target.id);
  },

  setSidebarWidth: (width) => {
    const clamped = Math.max(
      SIDEBAR_MIN_WIDTH,
      Math.min(SIDEBAR_MAX_WIDTH, width),
    );
    set({ sidebarWidth: clamped });
  },

  commitSidebarWidth: async (width) => {
    const clamped = Math.max(
      SIDEBAR_MIN_WIDTH,
      Math.min(SIDEBAR_MAX_WIDTH, width),
    );
    set({ sidebarWidth: clamped });
    await saveSidebarWidth(clamped);
  },

  updateTerminalCwd: (terminalId, cwd) => {
    set((state) => {
      const current = state.terminals[terminalId];
      if (!current || current.cwd === cwd) return state;
      return {
        terminals: {
          ...state.terminals,
          [terminalId]: { ...current, cwd },
        },
      };
    });
  },

  setAgentState: (terminalId, agent, next, background = null) => {
    const state = get();
    const current = state.terminals[terminalId];
    if (!state.settings.agentStatus || !current) return;
    const visible = isTerminalVisible(state, terminalId);
    // "done" in front of the user's eyes needs no indicator.
    if (next === "none" || (next === "done" && visible)) {
      get().clearAgentState(terminalId);
      return;
    }
    const agentBackground = background ?? current.agentBackground ?? false;
    const changed =
      current.activity !== next ||
      current.agent !== agent ||
      (current.agentBackground ?? false) !== agentBackground;
    if (changed) {
      set((s) => ({
        terminals: {
          ...s.terminals,
          [terminalId]: {
            ...s.terminals[terminalId],
            activity: next,
            agent,
            agentBackground,
          },
        },
      }));
    }
    // After the update: the timeout depends on `agentBackground`.
    if (next === "working") armAgentSilenceTimer(terminalId);
    else cancelAgentSilenceTimer(terminalId);
    if (!changed) return;
    if (
      (next === "waiting" || next === "done") &&
      current.activity !== next &&
      !visible &&
      state.settings.notifyAgents
    ) {
      const tab = findOwningTab(state.tabs, terminalId);
      const project = tab
        ? state.projects.find((p) => p.id === tab.projectId)
        : undefined;
      const what = next === "waiting" ? "needs your input" : "finished";
      notify(
        IS_SCRATCH ? "Scratch" : (project?.name ?? "Shellboard"),
        [`${agentLabel(agent)} ${what}`, tab?.title]
          .filter(Boolean)
          .join(" · "),
      );
    }
  },

  clearAgentState: (terminalId) => {
    cancelAgentSilenceTimer(terminalId);
    set((state) => {
      const current = state.terminals[terminalId];
      if (!current || (!current.activity && !current.agent)) return state;
      const {
        activity: _activity,
        agent: _agent,
        agentBackground: _background,
        ...rest
      } = current;
      return { terminals: { ...state.terminals, [terminalId]: rest } };
    });
  },

  noteTerminalOutput: (terminalId) => {
    // Runs for every output chunk: no store access unless an agent is working.
    if (agentSilenceTimers.has(terminalId)) armAgentSilenceTimer(terminalId);
  },

  handleCommandStart: (terminalId) => {
    // A new shell command means the agent that was here has exited.
    if (get().terminals[terminalId]?.agent) get().clearAgentState(terminalId);
    set((state) => {
      const current = state.terminals[terminalId];
      if (!current) return state;
      return {
        terminals: {
          ...state.terminals,
          [terminalId]: { ...current, commandStartedAt: Date.now() },
        },
      };
    });
  },

  handleCommandEnd: (terminalId, exitCode) => {
    // The prompt is back, so any agent in this terminal is gone.
    if (get().terminals[terminalId]?.agent) get().clearAgentState(terminalId);
    const current = get().terminals[terminalId];
    if (!current) return;
    const startedAt = current.commandStartedAt;
    set((state) => ({
      terminals: {
        ...state.terminals,
        [terminalId]: {
          ...state.terminals[terminalId],
          lastExitCode: exitCode,
          commandStartedAt: undefined,
        },
      },
    }));
    // Reflect the result on the owning tab's activity dot: red for a
    // failure that happened out of sight, cleared again by a subsequent
    // success. Active-tab failures are visible on screen — no dot.
    const state = get();
    const tab = state.tabs.find(
      (t) => t.mosaic && collectLeaves(t.mosaic).includes(terminalId),
    );
    if (tab && tab.id !== state.activeTabId) {
      const failed = exitCode !== 0;
      if (tab.hasFailed !== failed) {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === tab.id ? { ...t, hasFailed: failed } : t,
          ),
        }));
      }
    }
    // Long-command notification: only when we saw the C mark (so we know
    // the runtime), the command ran long enough to be worth interrupting
    // for, and the user wasn't watching (inactive tab or unfocused window).
    const LONG_COMMAND_MS = 5_000;
    const runtime = startedAt ? Date.now() - startedAt : 0;
    const unwatched =
      !tab || tab.id !== state.activeTabId || !document.hasFocus();
    if (runtime < LONG_COMMAND_MS || !unwatched) return;
    // A failed command never gets the "done" check; hasFailed covers it.
    if (exitCode === 0) {
      set((s) => ({
        terminals: {
          ...s.terminals,
          [terminalId]: { ...s.terminals[terminalId], activity: "done" },
        },
      }));
    }
    if (state.settings.notifyLongCommands) {
      const project = tab
        ? state.projects.find((p) => p.id === tab.projectId)
        : undefined;
      const where = [project?.name, tab?.title].filter(Boolean).join(" · ");
      notify(
        exitCode === 0
          ? "Command finished"
          : `Command failed (exit ${exitCode})`,
        where || "Terminal",
      );
    }
  },

  restoreSession: async (session, buffers) => {
    if (typeof session.zoomOffset === "number" && Number.isFinite(session.zoomOffset)) {
      get().setZoomOffset(session.zoomOffset);
    }
    const { projects } = get();
    const projectIds = new Set(projects.map((p) => p.id));

    // Stash persisted layouts per project for lazy spawn. PTYs aren't
    // spawned here — only when the user activates a project (or when
    // setActiveProject is called below for the initial active project).
    // Big startup wins when the user has many projects but only opens
    // one or two per session.
    const pending: Record<string, PersistedTab[]> = {};
    const allTabIds = new Set<string>();
    for (const [pid, ptabs] of Object.entries(session.tabsByProject)) {
      if (!projectIds.has(pid)) continue;
      pending[pid] = ptabs;
      for (const t of ptabs) allTabIds.add(t.id);
    }

    const lastActive: Record<string, string> = {};
    for (const [pid, tid] of Object.entries(session.lastActiveTabByProject)) {
      if (allTabIds.has(tid)) lastActive[pid] = tid;
    }

    set((state) => ({
      pendingProjectRestores: {
        ...state.pendingProjectRestores,
        ...pending,
      },
      pendingBuffers: { ...state.pendingBuffers, ...buffers },
      lastActiveTabByProject: {
        ...state.lastActiveTabByProject,
        ...lastActive,
      },
    }));

    // Activate the saved active project — drains its pending entry
    // and spawns its PTYs. Other projects stay pending until the user
    // clicks them in the sidebar.
    if (
      session.activeProjectId &&
      projectIds.has(session.activeProjectId)
    ) {
      await get().setActiveProject(session.activeProjectId);
    }
  },

  closeScratchWindowNow: () => {
    // Idempotent: the `exit` path (closeTab) and a confirmed close can race;
    // both get the same teardown.
    if (!scratchCloseInFlight) {
      scratchCloseInFlight = discardAndDestroyScratchWindow(set, get);
    }
    return scratchCloseInFlight;
  },

  requestCloseWindow: async () => {
    if (get().pendingWindowClose !== null) return;
    let running: RunningApp[];
    try {
      running = await runningAppsInThisWindow();
    } catch (e) {
      console.error("running_apps_snapshot failed:", e);
      // Can't tell what's running — ask (generic message) rather than
      // silently killing something.
      set({ pendingWindowClose: [] });
      return;
    }
    if (running.length === 0) {
      try {
        await get().closeScratchWindowNow();
      } catch (e) {
        console.error("closeScratchWindowNow failed:", e);
      }
    } else {
      set({ pendingWindowClose: running });
    }
  },
  confirmCloseWindow: () => {
    set({ pendingWindowClose: null });
    void get()
      .closeScratchWindowNow()
      .catch((e) => console.error("closeScratchWindowNow failed:", e));
  },
  cancelCloseWindow: () => set({ pendingWindowClose: null }),
}));

// --- session autosave ---
// The subscription fires on every state change. Filter to fields that
// affect the persisted shape and debounce writes to 500 ms. The flag
// stays off during startup hydration/restore so those writes don't echo.

let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
let sessionSaveMaxTimer: ReturnType<typeof setTimeout> | null = null;
let sessionSaveEnabled = false;

const SAVE_DEBOUNCE_MS = 500;
// Under continuous activity (e.g. `tail -f`) the debounce timer would
// perpetually reset. Guarantee a flush at least this often so scrollback
// doesn't stay stale on disk.
const SAVE_MAX_WAIT_MS = 10_000;

// Set once a scratch window is being discarded: no save may run again (it
// would recreate the files being deleted), and a deferred
// enableSessionAutosave() must not switch saving back on.
let sessionSaveDisabled = false;

// False until startup has loaded (or given up on) the on-disk session. A
// flush before that — Cmd+Q or another window's quit-flush arriving while a
// large buffers.json is still loading — would write the empty initial state
// over the saved layouts.
let sessionHydrated = false;

/** Startup has put the on-disk session into the store: explicit flushes
 * (quit, window close) may write from now on, even while the debounced
 * autosave is still deferred. */
export function markSessionHydrated() {
  sessionHydrated = true;
}

export function enableSessionAutosave() {
  if (sessionSaveDisabled) return;
  sessionHydrated = true;
  sessionSaveEnabled = true;
}

/**
 * Permanently stop session saving for this window: cancel pending timers,
 * make later schedule/flush calls no-ops, and wait for any in-flight flush
 * to finish so nothing writes after the caller proceeds.
 */
export async function disableSessionAutosave(): Promise<void> {
  sessionSaveDisabled = true;
  sessionSaveEnabled = false;
  if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
  if (sessionSaveMaxTimer) clearTimeout(sessionSaveMaxTimer);
  sessionSaveTimer = null;
  sessionSaveMaxTimer = null;
  flushRerunRequested = false;
  if (flushInFlight) {
    try {
      await flushInFlight;
    } catch {
      /* the flush logs its own failures */
    }
  }
}

/**
 * Ask for a session save. Coalesces rapid calls via debounce, but still
 * flushes within SAVE_MAX_WAIT_MS even if triggers never stop coming.
 * Called both by the state-change subscriber and by the Terminal
 * component when new PTY data arrives (so scrollback stays in sync).
 */
export function scheduleSessionSave() {
  if (!sessionSaveEnabled) return;
  if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(
    () => void flushSessionSave(),
    SAVE_DEBOUNCE_MS,
  );
  if (!sessionSaveMaxTimer) {
    sessionSaveMaxTimer = setTimeout(
      () => void flushSessionSave(),
      SAVE_MAX_WAIT_MS,
    );
  }
}

/**
 * Cancel any pending debounced save and write the current session
 * snapshot to disk immediately. Awaits disk write so callers (e.g. the
 * window-close handler) can block on completion before the process dies.
 *
 * Concurrent calls (the 10 s max-wait timer firing while a quit-flush is
 * mid-write) coalesce onto the running save — two interleaved set/save
 * pairs on the same Tauri stores could otherwise persist a mismatched
 * session.json/buffers.json pair. A request that arrives mid-write queues
 * exactly one follow-up flush so its state still lands on disk.
 */
let flushInFlight: Promise<void> | null = null;
let flushRerunRequested = false;

export function flushSessionSave(): Promise<void> {
  if (sessionSaveDisabled || !sessionHydrated) {
    return flushInFlight ?? Promise.resolve();
  }
  if (flushInFlight) {
    flushRerunRequested = true;
    return flushInFlight;
  }
  flushInFlight = (async () => {
    try {
      do {
        flushRerunRequested = false;
        await flushSessionSaveOnce();
      } while (flushRerunRequested && !sessionSaveDisabled);
    } finally {
      flushInFlight = null;
    }
  })();
  return flushInFlight;
}

async function flushSessionSaveOnce(): Promise<void> {
  if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
  if (sessionSaveMaxTimer) clearTimeout(sessionSaveMaxTimer);
  sessionSaveTimer = null;
  sessionSaveMaxTimer = null;
  // xterm.write queues data and parses it asynchronously. Before we
  // serialize, drain every terminal's queue so the snapshot reflects
  // the latest PTY output rather than a state from 1 frame ago.
  try {
    await flushAllWrites();
  } catch {
    /* non-fatal — fall through and serialize what we have */
  }
  const s = useAppStore.getState();
  const { session, buffers } = serializeSession({
    tabs: s.tabs,
    terminals: s.terminals,
    activeProjectId: s.activeProjectId,
    lastActiveTabByProject: s.lastActiveTabByProject,
    projects: s.projects,
    zoomOffset: s.zoomOffset,
  });
  // Merge pending lazy-restore state so projects the user hasn't
  // activated this session don't lose their layout. Live state always
  // wins over pending; only fill in projects with no live tabs.
  for (const [pid, ptabs] of Object.entries(s.pendingProjectRestores)) {
    if (!session.tabsByProject[pid]) {
      session.tabsByProject[pid] = ptabs;
    }
  }
  // Carry over pending buffers referenced by still-pending tabs so the
  // next launch can replay them. Drop any orphans.
  for (const ptabs of Object.values(s.pendingProjectRestores)) {
    for (const ptab of ptabs) {
      for (const id of collectLeafBufferIds(ptab.layout)) {
        const buf = s.pendingBuffers[id];
        if (buf !== undefined && buffers[id] === undefined) {
          buffers[id] = buf;
        }
      }
    }
  }
  // Skip the buffers write when the user opted out of scrollback
  // persistence — buffers.json was already wiped at the toggle moment, so
  // we just stop overwriting it.
  const writes = s.settings.persistScrollback
    ? [saveBuffers(buffers), saveSession(session)]
    : [saveSession(session)];
  try {
    await Promise.all(writes);
  } catch (err) {
    console.error("session save failed:", err);
  }
}

/** The user is now looking at the active tab: its finished / failed marks
 * have been seen. `working` and `waiting` stay — they're still true. */
function clearSeenAgentStates(): void {
  const { tabs, activeTabId, terminals } = useAppStore.getState();
  const mosaic = tabs.find((t) => t.id === activeTabId)?.mosaic;
  if (!mosaic) return;
  for (const id of collectLeaves(mosaic)) {
    const activity = terminals[id]?.activity;
    if (activity === "done" || activity === "failed") {
      useAppStore.getState().clearAgentState(id);
    }
  }
}

window.addEventListener("focus", clearSeenAgentStates);

useAppStore.subscribe((state, prev) => {
  // Every way of switching tabs ends in a new activeTabId (setActiveTab,
  // revealTerminal, closing the active tab).
  if (state.activeTabId !== prev.activeTabId) clearSeenAgentStates();
  // Turning the feature off must not leave indicators stuck. Settings can
  // also arrive from another window, hence here and not in updateSettings.
  if (prev.settings.agentStatus && !state.settings.agentStatus) {
    for (const t of Object.values(state.terminals)) {
      if (t.agent) state.clearAgentState(t.id);
    }
  }
});

useAppStore.subscribe((state, prev) => {
  if (
    state.tabs !== prev.tabs ||
    state.terminals !== prev.terminals ||
    state.activeProjectId !== prev.activeProjectId ||
    state.lastActiveTabByProject !== prev.lastActiveTabByProject ||
    state.projects !== prev.projects ||
    state.zoomOffset !== prev.zoomOffset
  ) {
    scheduleSessionSave();
  }
});
