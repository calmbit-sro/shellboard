import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import {
  readText as readClipboard,
  writeText as writeClipboard,
} from "@tauri-apps/plugin-clipboard-manager";
import "@xterm/xterm/css/xterm.css";
import { scheduleSessionSave, useAppStore } from "../store/appStore";
import { isUserInput, type AgentStatePayload } from "../utils/agentStatus";
import { findTheme } from "../utils/themes";
import { collectLeaves } from "../utils/mosaic";
import { pasteClipboardInto } from "../utils/clipboardPaste";
import {
  registerTerminal,
  unregisterTerminal,
} from "../utils/terminalRegistry";
import { markTerminalBufferDirty } from "../utils/sessionSerialize";
import { addPromptMark, clearPromptMarks } from "../utils/promptMarks";
import { isActivatingClick } from "../utils/windowActivation";
import { decodeOsc52 } from "../utils/osc52";
import { effectiveFontSize } from "../utils/fontSize";
import { activateTerminalLink } from "../utils/terminalLinks";

const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform);

const IS_LINUX =
  typeof navigator !== "undefined" && /Linux/.test(navigator.platform);

type PtyDataPayload = { data: string };

type TerminalProps = {
  terminalId: string;
  isActive: boolean;
};

export function Terminal({ terminalId, isActive }: TerminalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const fitAndSyncRef = useRef<(() => void) | null>(null);

  const fontFamily = useAppStore((s) => s.settings.terminalFontFamily);
  const fontSize = useAppStore((s) =>
    effectiveFontSize(s.settings.terminalFontSize, s.zoomOffset),
  );
  const themeId = useAppStore((s) => s.settings.terminalTheme);
  const scrollback = useAppStore((s) => s.settings.scrollback);
  const searchingTerminalId = useAppStore((s) => s.searchingTerminalId);
  const setSearchingTerminal = useAppStore((s) => s.setSearchingTerminal);
  const isSearching = searchingTerminalId === terminalId;

  const [searchTerm, setSearchTerm] = useState("");

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const initialSettings = useAppStore.getState().settings;
    const xterm = new XTerm({
      cursorBlink: true,
      fontFamily: initialSettings.terminalFontFamily,
      fontSize: effectiveFontSize(
        initialSettings.terminalFontSize,
        useAppStore.getState().zoomOffset,
      ),
      theme: findTheme(initialSettings.terminalTheme).theme,
      scrollback: initialSettings.scrollback,
      // OSC 8 hyperlinks (Claude Code, gh, ls --hyperlink…). Without this
      // xterm's default shows a confirm() and then window.open(), which
      // the Tauri webview ignores — the link never opened.
      linkHandler: { activate: activateTerminalLink },
    });
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    const search = new SearchAddon();
    xterm.loadAddon(search);
    const serialize = new SerializeAddon();
    xterm.loadAddon(serialize);
    // Clickable plain-text URLs — Cmd (macOS) / Ctrl (others) + click opens
    // them in the system browser (see activateTerminalLink).
    xterm.loadAddon(new WebLinksAddon(activateTerminalLink));
    xterm.open(container);
    xtermRef.current = xterm;
    fitRef.current = fit;
    searchRef.current = search;
    registerTerminal(terminalId, xterm, serialize);

    // If we're restoring a session, replay the saved scrollback into this
    // new terminal BEFORE any live PTY data arrives. Writing into xterm
    // before we subscribe to the data event guarantees the saved history
    // lands above the fresh prompt.
    const saved = useAppStore.getState().consumeRestoredBuffer(terminalId);
    if (saved) {
      try {
        // Trailing \r\n: the restored content ends mid-line (the old
        // prompt), and a fresh shell drawing its first prompt there would
        // emit zsh's partial-line marker (a standout `%`) — or, in bash,
        // glue the new prompt onto the old one. Starting the shell on a
        // fresh column-1 line avoids both.
        //
        // Trailing DECSC (\e7): the shell's own save-cursor often lands in
        // the PTY stream before our data listener attaches and is lost, so
        // the first prompt paint's unpaired DECRC (\e8) would restore the
        // fresh terminal's default (0,0) — and the \e[J that follows it
        // would wipe the whole restored screen (observed with p10k). Saving
        // the end-of-restored-content position here makes that DECRC land
        // exactly where the shell will draw its prompt.
        //
        // The scroll callback runs after xterm's async parse — by then the
        // mount fit() has resized the buffer, and that reflow can leave the
        // viewport anchored above the end. Pin it back to the bottom so the
        // prompt lands where the user left it (and subsequent PTY writes
        // keep auto-scrolling).
        xterm.write(saved + "\r\n\x1b7", () => safeScrollToBottom());
      } catch {
        /* ignore malformed saved data */
      }
    }

    // Shell startup on zsh + powerlevel10k (and a few others) emits
    // `\e[2J\e[3J\e[H` on the first real prompt: clear scrollback, clear
    // viewport, cursor home. That wipes everything we just restored and
    // repaints the prompt at the top of the window. During a short grace
    // window right after restore, strip those three sequences so the
    // restored content stays visible and the shell's prompt lands on the
    // line below it (the cursor is already parked at the end of the
    // restored content by `xterm.write(saved)`).
    // scrollToBottom touches renderer dimensions and throws while the
    // renderer of a freshly-mounted (or hidden) terminal isn't ready yet.
    // It must never throw inside an xterm.write callback — an exception
    // there breaks xterm's write-queue processing and corrupts everything
    // that was still queued (this is exactly what broke reopened tabs).
    const safeScrollToBottom = () => {
      try {
        xterm.scrollToBottom();
      } catch {
        /* renderer not ready — the grace pin retries shortly */
      }
    };

    let filterStartupClears = !!saved;
    // A clear sequence split across two data events (`\e[2` + `J`) slips
    // past a per-chunk regex; a trailing prefix of one is held back here and
    // prepended to the next event while the filter is on.
    let clearCarry = "";
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let gracePin: ReturnType<typeof setInterval> | null = null;
    if (filterStartupClears) {
      // Belt and braces for the restore window: late startup output (prompt
      // frameworks finishing async init, SIGWINCH-triggered redraws) can
      // still yank the viewport off the restored tail through paths the
      // clear filter and the write callbacks don't cover. Until the grace
      // window closes, keep pulling it back to the bottom.
      gracePin = setInterval(() => {
        const buf = xterm.buffer.active;
        if (buf.viewportY < buf.baseY) safeScrollToBottom();
      }, 250);
      graceTimer = setTimeout(() => {
        filterStartupClears = false;
        if (clearCarry) {
          xterm.write(clearCarry);
          clearCarry = "";
        }
        if (gracePin) clearInterval(gracePin);
        gracePin = null;
      }, 3000);
    }
    // \e[2J, \e[3J (any single digit), \e[H, \e[;H, \e[1;1H
    const STARTUP_CLEAR_RE = /\x1b\[(?:[23]J|H|;H|1;1H)/g;
    // A chunk ending in a proper prefix of one of those sequences.
    const STARTUP_CLEAR_PREFIX_RE = /\x1b(?:\[(?:[23]|;|1(?:;1?)?)?)?$/;

    // Flow control: the backend pauses output while too many data events are
    // un-acked, so a flood (`yes`, `cat` of a huge file) can't outrun xterm.
    // Acked from write callbacks in small batches (well under the backend's
    // limit, so a quiet stream never stalls on a partial batch).
    const ACK_BATCH = 4;
    let unackedEvents = 0;
    // Runs inside xterm.write callbacks — must never throw.
    const ackWritten = () => {
      unackedEvents += 1;
      if (unackedEvents < ACK_BATCH) return;
      const count = unackedEvents;
      unackedEvents = 0;
      try {
        void invoke("ack_pty", { id: terminalId, count }).catch(() => {});
      } catch {
        /* off-Tauri / IPC gone */
      }
    };

    // Copy-on-select: when the user releases the mouse after dragging a
    // selection, push it to the system clipboard. Matches iTerm2 /
    // X11 convention. Manual Cmd+C still works as an override.
    const onMouseUp = () => {
      if (xterm.hasSelection()) {
        const text = xterm.getSelection();
        if (text) void writeClipboard(text).catch(() => {});
      }
    };
    container.addEventListener("mouseup", onMouseUp);

    // Middle-click paste. On macOS/Windows there's no native middle-click
    // primary-selection paste, so we synthesize one: copy-on-select keeps the
    // latest selection in the regular clipboard, and reading from there gives
    // the same effect. preventDefault on mousedown blocks the browser's
    // autoscroll/middle-button gesture.
    // On Linux/WebKitGTK the webview already performs a native middle-click
    // primary-selection paste into xterm's textarea, so doing it ourselves
    // would paste twice. We still preventDefault (to suppress autoscroll) but
    // skip the manual paste and let the native one through.
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 1) return;
      e.preventDefault();
      if (IS_LINUX) return;
      void readClipboard()
        .then((text) => {
          if (text) xterm.paste(text);
        })
        .catch(() => {});
    };
    container.addEventListener("mousedown", onMouseDown);

    // Swallow the mouse report for the click that brings the window to the
    // foreground. With acceptFirstMouse on, that activating click reaches
    // xterm and gets forwarded to a mouse-tracking TUI (e.g. an interactive
    // prompt), so switching back from another window would accidentally pick
    // an option. Capture-phase + stopImmediatePropagation stops it before
    // xterm's own listeners see it; we still focus the pane so typing lands
    // here. Only the left button, and only the activating click — every later
    // click passes through to xterm normally.
    const onMouseDownCapture = (e: MouseEvent) => {
      if (e.button !== 0) return;
      if (!isActivatingClick()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      xterm.focus();
    };
    container.addEventListener("mousedown", onMouseDownCapture, {
      capture: true,
    });

    // Copy/paste convention:
    //   macOS:    Cmd+C (smart — copy if selection, else no-op), Cmd+V paste
    //   Linux/Win: Ctrl+Shift+C copy, Ctrl+Shift+V paste
    // Plain Ctrl+C always sends SIGINT (we don't intercept it).
    xterm.attachCustomKeyEventHandler((e) => {
      // Shift+Enter: xterm sends a plain \r, indistinguishable from Enter,
      // so TUIs like Claude Code submit instead of inserting a newline. Send
      // ESC CR (the same Meta+Enter sequence Claude Code's /terminal-setup
      // configures in VS Code / Ghostty); zsh inserts a literal newline for
      // it too. Swallow the keypress as well, so no extra \r slips through.
      if (
        e.key === "Enter" &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey
      ) {
        if (e.type === "keydown") xterm.input("\x1b\r", true);
        e.preventDefault();
        return false;
      }
      if (e.type !== "keydown") return true;
      const key = e.key.toLowerCase();
      const isCopy = IS_MAC
        ? e.metaKey && !e.shiftKey && !e.altKey && key === "c"
        : e.ctrlKey && e.shiftKey && !e.altKey && key === "c";
      if (isCopy) {
        if (xterm.hasSelection()) {
          const text = xterm.getSelection();
          if (text) void writeClipboard(text).catch(() => {});
        }
        e.preventDefault();
        return false;
      }
      const isPaste = IS_MAC
        ? e.metaKey && !e.shiftKey && !e.altKey && key === "v"
        : e.ctrlKey && e.shiftKey && !e.altKey && key === "v";
      if (isPaste) {
        void pasteClipboardInto(xterm);
        e.preventDefault();
        return false;
      }
      return true;
    });

    // Single source of truth for "make xterm match the container, then push
    // those dimensions to the PTY". Used at mount, on tab activation, and
    // after font changes — anywhere the container may have been measured
    // wrong or the cell metrics changed without a corresponding container
    // resize. ResizeObserver-driven resizes during a drag still go through
    // the debounced xterm.onResize path below to avoid SIGWINCH spam.
    // fit() reflows the buffer, and after a reflow xterm can leave the
    // viewport anchored above the end. A terminal that was scrolled to the
    // bottom must stay at the bottom across resizes — without this, a
    // restored tab (large replayed scrollback + several late fits while the
    // layout settles) ends up parked at the top of its history.
    const fitKeepingBottom = () => {
      const buf = xterm.buffer.active;
      const wasAtBottom = buf.viewportY >= buf.baseY;
      try {
        fit.fit();
      } catch {
        /* container may be hidden or not laid out yet */
      }
      if (wasAtBottom) safeScrollToBottom();
    };

    const fitAndSync = () => {
      fitKeepingBottom();
      // Rejects only once the PTY is gone (panel closing) — nothing to do.
      void invoke("resize_pty", {
        id: terminalId,
        cols: xterm.cols,
        rows: xterm.rows,
      }).catch(() => {});
    };
    fitAndSyncRef.current = fitAndSync;
    fitAndSync();

    const disposables: { dispose: () => void }[] = [];
    const unlisteners: UnlistenFn[] = [];
    let disposed = false;

    // OSC 7 tracks cwd: ESC ] 7 ; file://host/path ESC \
    // Requires shell cooperation (zsh's chpwd hook, bash's PROMPT_COMMAND, etc.)
    disposables.push(
      xterm.parser.registerOscHandler(7, (data) => {
        // Whole body guarded: a throw from decodeURIComponent (malformed
        // percent-encoding) or from a synchronous store subscriber would land
        // in xterm's write queue — see "Things to watch out for".
        try {
          const m = /^file:\/\/[^/]*(\/.+)$/.exec(data);
          if (m) {
            const decoded = decodeURIComponent(m[1]);
            useAppStore.getState().updateTerminalCwd(terminalId, decoded);
          }
        } catch (e) {
          console.error("OSC 7 handler failed:", e);
        }
        return true;
      }),
    );

    // OSC 133 shell-integration marks: A = prompt start (jump anchor),
    // C = command started, D;<code> = command finished. Emitted by the
    // hooks pty.rs injects when shell integration is on.
    disposables.push(
      xterm.parser.registerOscHandler(133, (data) => {
        try {
          handleOsc133(data);
        } catch (e) {
          // Store subscribers run synchronously inside set(); nothing may
          // escape into xterm's write queue.
          console.error("OSC 133 handler failed:", e);
        }
        return true;
      }),
    );
    function handleOsc133(data: string) {
      const kind = data[0];
      if (kind === "A") {
        const marker = xterm.registerMarker(0);
        if (marker) addPromptMark(terminalId, marker);
        // A shell prompt: whatever agent ran here has exited.
        const store = useAppStore.getState();
        if (store.terminals[terminalId]?.agent) {
          store.clearAgentState(terminalId);
        }
      } else if (kind === "C") {
        useAppStore.getState().handleCommandStart(terminalId);
      } else if (kind === "D") {
        const code = parseInt(data.slice(2), 10);
        useAppStore
          .getState()
          .handleCommandEnd(terminalId, Number.isFinite(code) ? code : 0);
      }
    }

    // OSC 52 lets TUIs (tmux set-clipboard, neovim, lazygit, …) put text on
    // the system clipboard: ESC ] 52 ; c ; <base64> BEL. Gated by the
    // terminalClipboardAccess setting (ask on first use) in the store.
    // Write-only — the "?" read query is deliberately ignored so a program
    // can't read the clipboard. Nothing may throw here (xterm write queue).
    disposables.push(
      xterm.parser.registerOscHandler(52, (data) => {
        const text = decodeOsc52(data);
        if (text !== null) {
          useAppStore
            .getState()
            .requestTerminalClipboardWrite(text, terminalId);
        }
        return true;
      }),
    );

    (async () => {
      const offData = await listen<PtyDataPayload>(
        `pty://${terminalId}/data`,
        (event) => {
          // Unmounted while the other listeners were still being attached:
          // this xterm is disposed (offData runs once they all resolve).
          if (disposed) return;
          let data = event.payload.data;
          if (filterStartupClears) {
            data = (clearCarry + data).replace(STARTUP_CLEAR_RE, "");
            const partial = STARTUP_CLEAR_PREFIX_RE.exec(data);
            clearCarry = partial ? partial[0] : "";
            if (partial) data = data.slice(0, partial.index);
            // Startup sequences the filter doesn't cover can still yank the
            // view off the restored content — keep the tail pinned for the
            // duration of the grace window.
            xterm.write(data, () => {
              safeScrollToBottom();
              ackWritten();
            });
          } else {
            xterm.write(data, ackWritten);
          }
          // Flag the owning tab as having background activity if the user
          // isn't currently looking at it.
          useAppStore.getState().markTabActivity(terminalId);
          useAppStore.getState().noteTerminalOutput(terminalId);
          // Ask for a session save so scrollback gets snapshotted after
          // new output. Heavily debounced inside the store; marking dirty
          // means only this terminal gets re-serialized by the save.
          markTerminalBufferDirty(terminalId);
          scheduleSessionSave();
        },
      );
      const offExit = await listen(`pty://${terminalId}/exit`, () => {
        if (disposed) return;
        void useAppStore.getState().handleTerminalExit(terminalId);
      });
      const offAgent = await listen<AgentStatePayload>(
        `agent://${terminalId}/state`,
        (event) => {
          if (disposed) return;
          const { agent, state, background } = event.payload;
          useAppStore
            .getState()
            .setAgentState(terminalId, agent, state, background);
        },
      );
      if (disposed) {
        offData();
        offExit();
        offAgent();
        return;
      }
      unlisteners.push(offData, offExit, offAgent);
      // Listeners are up — only now may the backend deliver output and the
      // exit event (it holds them until this call, or a few seconds).
      void invoke("attach_pty", { id: terminalId }).catch(() => {});
    })();

    disposables.push(
      xterm.onData((data) => {
        // If the owning tab has broadcast mode on, fan out input to every
        // panel in the tab; otherwise just write to this terminal.
        const state = useAppStore.getState();
        const tab = state.tabs.find(
          (t) => t.mosaic && collectLeaves(t.mosaic).includes(terminalId),
        );
        const targets =
          tab && tab.broadcastInput && tab.mosaic
            ? collectLeaves(tab.mosaic)
            : [terminalId];
        const typed = isUserInput(data);
        for (const id of targets) {
          const { activity, agent, agentBackground } =
            state.terminals[id] ?? {};
          // Agents fire no hook when Esc interrupts them, so drop the state
          // here. A lone "\x1b" is the Esc key, not the start of a sequence.
          // It doesn't stop agents running in the background.
          if (data === "\x1b") {
            if (
              (activity === "working" && !agentBackground) ||
              activity === "waiting"
            ) {
              state.clearAgentState(id);
            }
          } else if (typed && activity === "waiting" && agent) {
            // Nor when a question is declined, or the agent is killed while
            // asking. Assume it was answered: the next hook corrects this,
            // else the silence timer clears it.
            state.setAgentState(id, agent, "working");
          }
          void invoke("write_to_pty", { id, data }).catch(() => {});
        }
      }),
    );

    // Push every xterm size change to the PTY immediately. Earlier this was
    // debounced 100 ms to avoid SIGWINCH spam during a window drag, but the
    // ResizeObserver→RAF→fit chain already coalesces to ~60 Hz, so a second
    // debounce layer just left a window where xterm.cols/rows had updated
    // but the PTY hadn't — TUI apps (Claude Code/Ink) rendered with stale
    // dimensions and left dirty cells in the freshly-grown area. Sending
    // eagerly keeps xterm and PTY in lockstep frame-by-frame.
    disposables.push(
      xterm.onResize(({ cols, rows }) => {
        void invoke("resize_pty", { id: terminalId, cols, rows }).catch(() => {});
        // A resize reflows soft-wrap boundaries in the buffer, so the cached
        // serialized snapshot no longer matches what's on screen.
        markTerminalBufferDirty(terminalId);
      }),
    );

    // Visual bell: reuse the activity mechanism so the tab's activity dot
    // lights up. For the currently-active tab no visual is shown (the user
    // is already looking), which matches iTerm2 behaviour.
    disposables.push(
      xterm.onBell(() => {
        useAppStore.getState().markTabActivity(terminalId);
      }),
    );

    // Coalesce ResizeObserver callbacks into one fit per animation frame.
    // Without this, a smooth drag fires the callback many times per frame
    // and fit() thrashes the xterm renderer.
    let fitRaf: number | null = null;
    const resizeObserver = new ResizeObserver(() => {
      if (fitRaf !== null) return;
      fitRaf = requestAnimationFrame(() => {
        fitRaf = null;
        fitKeepingBottom();
      });
    });
    resizeObserver.observe(container);

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      if (fitRaf !== null) cancelAnimationFrame(fitRaf);
      if (graceTimer) clearTimeout(graceTimer);
      if (gracePin) clearInterval(gracePin);
      container.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("mousedown", onMouseDown);
      container.removeEventListener("mousedown", onMouseDownCapture, {
        capture: true,
      });
      for (const d of disposables) d.dispose();
      for (const off of unlisteners) off();
      unregisterTerminal(terminalId, xterm);
      clearPromptMarks(terminalId);
      xterm.dispose();
      xtermRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
      fitAndSyncRef.current = null;
    };
  }, [terminalId]);

  // When this terminal becomes active, give it focus and re-fit. Hidden
  // slots are laid out (visibility: hidden, inset: 0) and ResizeObserver
  // tracks them, but if the container wasn't yet at its final size at mount
  // — or the PTY missed an earlier resize — the saved cols/rows can be
  // stale. Re-fitting on activation is cheap and prevents the symptom where
  // typed input appears below the prompt because PTY cols ≠ xterm cols.
  useEffect(() => {
    if (!isActive) return;
    const raf = requestAnimationFrame(() => {
      fitAndSyncRef.current?.();
      xtermRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [isActive]);

  // Apply font settings live to an already-mounted xterm.
  useEffect(() => {
    const xterm = xtermRef.current;
    if (!xterm) return;
    if (
      xterm.options.fontFamily === fontFamily &&
      xterm.options.fontSize === fontSize
    ) {
      return;
    }
    xterm.options = { fontFamily, fontSize };
    try {
      xterm.clearTextureAtlas();
    } catch {
      /* renderer may not support it */
    }
    const raf = requestAnimationFrame(() => {
      fitAndSyncRef.current?.();
      try {
        xterm.refresh(0, Math.max(0, xterm.rows - 1));
      } catch {
        /* ignore */
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [fontFamily, fontSize]);

  // Apply theme changes live.
  useEffect(() => {
    const xterm = xtermRef.current;
    if (!xterm) return;
    // Spread to a fresh object — v6 compares option objects by reference and
    // skips no-op assignments, so reapplying the same cached preset wouldn't
    // take effect.
    const theme = { ...findTheme(themeId).theme };
    xterm.options = { theme };
    try {
      xterm.clearTextureAtlas();
    } catch {
      /* ignore */
    }
    try {
      xterm.refresh(0, Math.max(0, xterm.rows - 1));
    } catch {
      /* ignore */
    }
  }, [themeId]);

  // Apply scrollback size changes live.
  useEffect(() => {
    const xterm = xtermRef.current;
    if (!xterm) return;
    if (xterm.options.scrollback === scrollback) return;
    xterm.options = { scrollback };
  }, [scrollback]);

  function runSearch(dir: "next" | "prev", term: string) {
    const s = searchRef.current;
    if (!s || !term) return;
    if (dir === "next") s.findNext(term);
    else s.findPrevious(term);
  }

  function closeSearch() {
    const s = searchRef.current;
    try {
      s?.clearDecorations();
    } catch {
      /* older API */
    }
    setSearchTerm("");
    setSearchingTerminal(null);
    xtermRef.current?.focus();
  }

  return (
    <div className="terminal-wrapper">
      <div ref={containerRef} className="terminal-container" />
      {isSearching && (
        <div className="terminal-search" onMouseDown={(e) => e.stopPropagation()}>
          <input
            autoFocus
            type="text"
            value={searchTerm}
            placeholder="Find…"
            onChange={(e) => {
              setSearchTerm(e.target.value);
              if (e.target.value) runSearch("next", e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (e.shiftKey) runSearch("prev", searchTerm);
                else runSearch("next", searchTerm);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              }
            }}
          />
          <button
            type="button"
            onClick={() => runSearch("prev", searchTerm)}
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
          >
            ↑
          </button>
          <button
            type="button"
            onClick={() => runSearch("next", searchTerm)}
            aria-label="Next match"
            title="Next match (Enter)"
          >
            ↓
          </button>
          <button
            type="button"
            onClick={closeSearch}
            aria-label="Close search"
            title="Close (Esc)"
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}
