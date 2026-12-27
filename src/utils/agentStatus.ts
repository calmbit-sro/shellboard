import type { Tab, TerminalSession } from "../store/appStore";
import { collectLeaves } from "./mosaic";

export type AgentKind = "claude" | "codex";
export type AgentState = "working" | "waiting" | "done" | "failed";
export type PanelStatus = AgentState | "unread";

/** Payload of the `agent://{ptyId}/state` event. */
export type AgentStatePayload = {
  agent: AgentKind;
  state: AgentState | "none";
  event: string;
  /** The main agent ended its turn and waits for agents it started. `null`:
   * the event came from a subagent and doesn't say. */
  background: boolean | null;
};

const PRIORITY: Record<PanelStatus, number> = {
  waiting: 5,
  failed: 4,
  working: 3,
  done: 2,
  unread: 1,
};

/** The more urgent of two statuses. */
export function combineStatus(
  a: PanelStatus | null,
  b: PanelStatus | null,
): PanelStatus | null {
  if (!a) return b;
  if (!b) return a;
  return PRIORITY[b] > PRIORITY[a] ? b : a;
}

export function tabStatus(
  tab: Tab,
  terminals: Record<string, TerminalSession>,
): PanelStatus | null {
  let status = combineStatus(
    tab.hasFailed ? "failed" : null,
    tab.hasUnread ? "unread" : null,
  );
  if (tab.mosaic) {
    for (const id of collectLeaves(tab.mosaic)) {
      status = combineStatus(status, terminals[id]?.activity ?? null);
    }
  }
  return status;
}

export function agentLabel(a: AgentKind): string {
  return a === "claude" ? "Claude Code" : "Codex";
}

/** One row of `agent_hooks_install` / `agent_hooks_uninstall`. */
export type AgentHookResult = {
  agent: AgentKind;
  status:
    | "installed"
    | "updated"
    | "unchanged"
    | "removed"
    | "not_found"
    | "skipped"
    | "error";
  message?: string | null;
};

/** Sequences xterm sends by itself (focus, mouse, replies to queries). */
const TERMINAL_REPORT_RE =
  /^\x1b(?:\[[IO]$|\[[<M?>]|\[\d+;\d+R$|\[0n$|\[[\d;]+t$|P.|\]\d)/;

/** Whether `data` from xterm's `onData` is something the user typed or pasted. */
export function isUserInput(data: string): boolean {
  return !TERMINAL_REPORT_RE.test(data);
}
