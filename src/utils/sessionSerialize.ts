import type { MosaicDirection, MosaicNode } from "react-mosaic-component";
import type { Tab, TerminalSession } from "../store/appStore";
import { collectLeaves, firstLeafOf, isLeaf } from "./mosaic";
import { getSerializer } from "./terminalRegistry";

/** Cap serialized buffer per terminal to keep buffers.json manageable.
 * Strings longer than this are truncated from the start (we keep the tail,
 * which is what the user most recently saw). */
const MAX_BUFFER_CHARS = 2_000_000;

export type PersistedLayout =
  | { type: "leaf"; cwd: string; bufferId?: string }
  | {
      type: "split";
      direction: MosaicDirection;
      splitPercentage?: number;
      first: PersistedLayout;
      second: PersistedLayout;
    };

export type PersistedTab = {
  id: string;
  title: string;
  customTitle: boolean;
  layout: PersistedLayout;
  /** Position of the focused panel in leaf order (`collectLeaves`), so a
   * restored split gets focus back on the same panel. Optional: older
   * session files don't have it. */
  focusedLeafIndex?: number;
};

export type PersistedSession = {
  version: 1;
  activeProjectId: string | null;
  lastActiveTabByProject: Record<string, string>;
  tabsByProject: Record<string, PersistedTab[]>;
  /** Per-window terminal zoom offset; absent in older session files. */
  zoomOffset?: number;
};

export type SessionSnapshot = {
  session: PersistedSession;
  /** bufferId → serialized xterm snapshot. Stored in a separate file so
   * a huge scrollback never bloats or corrupts session.json. */
  buffers: Record<string, string>;
};

function newBufferId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `b-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// --- serialized-buffer cache ---
// Serializing one terminal's scrollback builds a string of up to
// MAX_BUFFER_CHARS, and a session save walks every leaf of every tab — a
// single busy pane would force re-serializing every idle one too. Terminal
// components mark themselves dirty on PTY output; a save re-serializes only
// dirty (or never-seen) terminals and reuses the previous snapshot otherwise.
const dirtyTerminalIds = new Set<string>();
const snapshotCache = new Map<string, string>();

export function markTerminalBufferDirty(terminalId: string): void {
  dirtyTerminalIds.add(terminalId);
}

/** Forget a closed terminal's snapshot so the cache doesn't retain its
 * multi-MB string (and a reused id can't resurrect stale content). */
export function dropTerminalBuffer(terminalId: string): void {
  dirtyTerminalIds.delete(terminalId);
  snapshotCache.delete(terminalId);
}

function serializeLeaf(terminalId: string): string | undefined {
  const cached = snapshotCache.get(terminalId);
  if (cached !== undefined && !dirtyTerminalIds.has(terminalId)) {
    return cached;
  }
  let snapshot: string | undefined;
  try {
    // Default serialize options = all scrollback + viewport. We cap only
    // the resulting string size so weird XL terminals don't blow up
    // buffers.json.
    snapshot = getSerializer(terminalId)?.serialize();
  } catch {
    snapshot = undefined;
  }
  if (snapshot === undefined) {
    // Serializer not mounted (yet) — fall back to the last known snapshot
    // rather than dropping the buffer from disk.
    return cached;
  }
  if (snapshot.length > MAX_BUFFER_CHARS) {
    snapshot = snapshot.slice(snapshot.length - MAX_BUFFER_CHARS);
  }
  snapshotCache.set(terminalId, snapshot);
  dirtyTerminalIds.delete(terminalId);
  return snapshot;
}

export function mosaicToLayout(
  node: MosaicNode<string>,
  terminals: Record<string, TerminalSession>,
  buffers: Record<string, string>,
): PersistedLayout {
  if (isLeaf(node)) {
    const cwd = terminals[node]?.cwd ?? "";
    let bufferId: string | undefined;
    const snapshot = serializeLeaf(node);
    if (snapshot) {
      bufferId = newBufferId();
      buffers[bufferId] = snapshot;
    }
    return bufferId ? { type: "leaf", cwd, bufferId } : { type: "leaf", cwd };
  }
  return {
    type: "split",
    direction: node.direction,
    splitPercentage: node.splitPercentage,
    first: mosaicToLayout(node.first, terminals, buffers),
    second: mosaicToLayout(node.second, terminals, buffers),
  };
}

export function tabToPersisted(
  tab: Tab,
  terminals: Record<string, TerminalSession>,
  buffers: Record<string, string>,
): PersistedTab | null {
  if (!tab.mosaic) return null;
  const focusedIndex = tab.focusedLeafId
    ? collectLeaves(tab.mosaic).indexOf(tab.focusedLeafId)
    : -1;
  return {
    id: tab.id,
    title: tab.title,
    customTitle: tab.customTitle,
    layout: mosaicToLayout(tab.mosaic, terminals, buffers),
    ...(focusedIndex > 0 ? { focusedLeafIndex: focusedIndex } : {}),
  };
}

/** The leaf of a freshly rebuilt mosaic that should get focus. Leaf order of
 * `buildMosaicFromLayout` matches `collectLeaves`, so the saved index maps
 * straight back; anything out of range falls back to the first leaf. */
export function restoredFocusLeaf(
  mosaic: MosaicNode<string>,
  focusedLeafIndex: number | undefined,
): string {
  if (focusedLeafIndex === undefined) return firstLeafOf(mosaic);
  return collectLeaves(mosaic)[focusedLeafIndex] ?? firstLeafOf(mosaic);
}

export function serializeSession(state: {
  tabs: Tab[];
  terminals: Record<string, TerminalSession>;
  activeProjectId: string | null;
  lastActiveTabByProject: Record<string, string>;
  projects: { id: string }[];
  zoomOffset: number;
}): SessionSnapshot {
  const projectIds = new Set(state.projects.map((p) => p.id));
  const tabsByProject: Record<string, PersistedTab[]> = {};
  const buffers: Record<string, string> = {};

  for (const tab of state.tabs) {
    if (!projectIds.has(tab.projectId)) continue;
    const persisted = tabToPersisted(tab, state.terminals, buffers);
    if (!persisted) continue;
    (tabsByProject[tab.projectId] ??= []).push(persisted);
  }

  // Filter lastActive memory to tabs that actually exist in the serialized set.
  const lastActive: Record<string, string> = {};
  for (const [pid, tabId] of Object.entries(state.lastActiveTabByProject)) {
    if (tabsByProject[pid]?.some((t) => t.id === tabId)) {
      lastActive[pid] = tabId;
    }
  }

  return {
    session: {
      version: 1,
      activeProjectId: state.activeProjectId,
      lastActiveTabByProject: lastActive,
      tabsByProject,
      zoomOffset: state.zoomOffset,
    },
    buffers,
  };
}

/**
 * Walk a PersistedLayout, calling `spawnLeaf(cwd, buffer)` for each leaf
 * to obtain a fresh terminal id. The caller receives both the cwd (to
 * spawn the PTY) and any saved scrollback buffer (to seed the new xterm
 * on mount). Returns a MosaicNode referencing the new terminal ids.
 */
export async function buildMosaicFromLayout(
  layout: PersistedLayout,
  buffers: Record<string, string>,
  spawnLeaf: (cwd: string, buffer?: string) => Promise<string>,
): Promise<MosaicNode<string>> {
  if (layout.type === "leaf") {
    const buf = layout.bufferId ? buffers[layout.bufferId] : undefined;
    return await spawnLeaf(layout.cwd, buf);
  }
  const first = await buildMosaicFromLayout(layout.first, buffers, spawnLeaf);
  const second = await buildMosaicFromLayout(layout.second, buffers, spawnLeaf);
  return {
    direction: layout.direction,
    splitPercentage: layout.splitPercentage,
    first,
    second,
  };
}

export function collectLeafCwds(layout: PersistedLayout): string[] {
  if (layout.type === "leaf") return [layout.cwd];
  return [
    ...collectLeafCwds(layout.first),
    ...collectLeafCwds(layout.second),
  ];
}

export function collectLeafBufferIds(layout: PersistedLayout): string[] {
  if (layout.type === "leaf") return layout.bufferId ? [layout.bufferId] : [];
  return [
    ...collectLeafBufferIds(layout.first),
    ...collectLeafBufferIds(layout.second),
  ];
}

// --- loading untrusted session files ---
// session.json comes from disk: older versions, a hand edit or a truncated
// write can leave fields missing or malformed. Restore must never throw on
// it — a throw there used to skip the deferred autosave and let the empty
// startup state overwrite every saved layout.

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeLayout(v: unknown): PersistedLayout | null {
  if (!isRecord(v)) return null;
  if (v.type === "leaf") {
    if (typeof v.cwd !== "string") return null;
    return typeof v.bufferId === "string"
      ? { type: "leaf", cwd: v.cwd, bufferId: v.bufferId }
      : { type: "leaf", cwd: v.cwd };
  }
  if (v.type === "split") {
    if (v.direction !== "row" && v.direction !== "column") return null;
    const first = normalizeLayout(v.first);
    const second = normalizeLayout(v.second);
    if (!first || !second) return null;
    const pct = v.splitPercentage;
    return {
      type: "split",
      direction: v.direction,
      ...(typeof pct === "number" && Number.isFinite(pct)
        ? { splitPercentage: pct }
        : {}),
      first,
      second,
    };
  }
  return null;
}

function normalizeTab(v: unknown): PersistedTab | null {
  if (!isRecord(v) || typeof v.id !== "string") return null;
  const layout = normalizeLayout(v.layout);
  if (!layout) return null;
  const tab: PersistedTab = {
    id: v.id,
    title: typeof v.title === "string" ? v.title : "",
    customTitle: v.customTitle === true,
    layout,
  };
  if (
    typeof v.focusedLeafIndex === "number" &&
    Number.isInteger(v.focusedLeafIndex) &&
    v.focusedLeafIndex >= 0
  ) {
    tab.focusedLeafIndex = v.focusedLeafIndex;
  }
  return tab;
}

/** Coerce whatever was read from session.json into a well-formed session:
 * missing maps become `{}`, tabs with an unusable layout are dropped (the
 * rest of the project still restores). Returns null when there's nothing
 * resembling a session at all. */
export function normalizePersistedSession(raw: unknown): PersistedSession | null {
  if (!isRecord(raw)) return null;
  const tabsByProject: Record<string, PersistedTab[]> = {};
  if (isRecord(raw.tabsByProject)) {
    for (const [pid, tabs] of Object.entries(raw.tabsByProject)) {
      if (!Array.isArray(tabs)) continue;
      const valid = tabs
        .map(normalizeTab)
        .filter((t): t is PersistedTab => t !== null);
      if (valid.length > 0) tabsByProject[pid] = valid;
    }
  }
  const lastActiveTabByProject: Record<string, string> = {};
  if (isRecord(raw.lastActiveTabByProject)) {
    for (const [pid, tid] of Object.entries(raw.lastActiveTabByProject)) {
      if (typeof tid === "string") lastActiveTabByProject[pid] = tid;
    }
  }
  const session: PersistedSession = {
    version: 1,
    activeProjectId:
      typeof raw.activeProjectId === "string" ? raw.activeProjectId : null,
    lastActiveTabByProject,
    tabsByProject,
  };
  if (typeof raw.zoomOffset === "number" && Number.isFinite(raw.zoomOffset)) {
    session.zoomOffset = raw.zoomOffset;
  }
  return session;
}
