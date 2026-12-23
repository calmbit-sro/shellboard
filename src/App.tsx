import { useEffect, useMemo, useRef, useState } from "react";
import { Sidebar } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import { TabBar } from "./components/TabBar";
import { TerminalHost } from "./components/TerminalHost";
import { SettingsDialog } from "./components/SettingsDialog";
import { CommandPalette } from "./components/CommandPalette";
import { AddProjectFlow } from "./components/AddProjectFlow";
import { ErrorToast } from "./components/ErrorToast";
import { AboutDialog } from "./components/AboutDialog";
import { StatusBar } from "./components/StatusBar";
import { GlobalSearch } from "./components/GlobalSearch";
import { RunningApps } from "./components/RunningApps";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { RecentSwitcher } from "./components/RecentSwitcher";
import { ClipboardPreview } from "./components/ClipboardPreview";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { collectLeaves } from "./utils/mosaic";
import {
  bindingMods,
  IS_LINUX,
  matchBinding,
  shortcutCapture,
} from "./shortcuts/binding";
import { resolveBindings, SHORTCUT_ACTIONS } from "./shortcuts/registry";
import {
  createActionHandlers,
  performQuit,
  pushMenuShortcuts,
  requestQuit,
  type ActionContext,
} from "./shortcuts/actions";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { invoke } from "@tauri-apps/api/core";
import {
  enableSessionAutosave,
  markSessionHydrated,
  isScratchClosing,
  useAppStore,
  type Project,
  type ProjectGroup,
  type Settings,
} from "./store/appStore";
import {
  loadBuffers,
  loadPersisted,
  loadSession,
  PersistenceKeys,
} from "./utils/persistence";
import { findTheme } from "./utils/themes";
import { checkForUpdate } from "./utils/updateCheck";
import type { AgentHookResult } from "./utils/agentStatus";
import {
  IS_SCRATCH,
  SCRATCH_PROJECT_ID,
  WINDOW_CONTEXT,
  scratchProject,
} from "./utils/windowContext";
import { installLifecycleListeners, isAppQuitting } from "./utils/appLifecycle";
import "./App.css";

const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform);


function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  // xterm.js renders a hidden <textarea> inside its container for input;
  // typing in the terminal triggers keydown with that textarea as target.
  if (target.closest(".xterm")) return true;
  return false;
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full =
    h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6);
  const n = parseInt(full, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function mixHex(a: string, b: string, tWeight: number): string {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  const t = Math.max(0, Math.min(1, tWeight));
  const r = Math.round(ar * (1 - t) + br * t);
  const g = Math.round(ag * (1 - t) + bg * t);
  const bl = Math.round(ab * (1 - t) + bb * t);
  return `#${[r, g, bl]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("")}`;
}

/** Startup for a scratch window: one implicit project, no sidebar, and a
 * session scoped to this window's own files (see utils/persistence). */
async function bootScratch(): Promise<void> {
  if (WINDOW_CONTEXT.kind !== "scratch") return;
  const { cwd, restored } = WINDOW_CONTEXT;
  try {
    const settings = await loadPersisted<Partial<Settings>>(
      PersistenceKeys.settings,
    ).catch(() => null);
    const path = cwd ?? (await invoke<string>("home_dir"));
    // The window may have started closing while we awaited — stop, or we'd
    // spawn a PTY nobody tears down.
    if (isScratchClosing()) return;
    useAppStore.getState().hydrate({
      projects: [scratchProject(path)],
      groups: [],
      sidebarVisible: false,
      settings: settings ?? undefined,
    });

    const [session, buffers] = await Promise.all([
      loadSession().catch(() => null),
      loadBuffers().catch(() => ({}) as Record<string, string>),
    ]);
    if (isScratchClosing()) return;

    if (session && (session.tabsByProject[SCRATCH_PROJECT_ID]?.length ?? 0) > 0) {
      const effectiveBuffers = useAppStore.getState().settings.persistScrollback
        ? buffers
        : ({} as Record<string, string>);
      await useAppStore.getState().restoreSession(session, effectiveBuffers);
      if (isScratchClosing()) return;
      if (!useAppStore.getState().activeProjectId) {
        await useAppStore.getState().setActiveProject(SCRATCH_PROJECT_ID);
        if (isScratchClosing()) return;
      }
      // Same deferral as the main window — see the comment there.
      markSessionHydrated();
      setTimeout(() => enableSessionAutosave(), 3000);
      return;
    }

    // A restored window whose session file vanished or is unreadable has
    // nothing to show — close it rather than opening an unrelated shell.
    if (restored) {
      await useAppStore.getState().closeScratchWindowNow();
      return;
    }

    if (isScratchClosing()) return;
    // setActiveProject spawns the first tab itself when the project has
    // none, at project.path (already cwd ?? home) — no explicit addTab, or
    // the window would open with two tabs.
    await useAppStore.getState().setActiveProject(SCRATCH_PROJECT_ID);
    if (isScratchClosing()) return;
    enableSessionAutosave();
  } catch (err) {
    console.error("scratch startup failed:", err);
    if (isScratchClosing()) return;
    if (restored) {
      void useAppStore
        .getState()
        .closeScratchWindowNow()
        .catch((e) => console.error("closeScratchWindowNow failed:", e));
      return;
    }
    enableSessionAutosave();
  }
}

function App() {
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const projectCount = useAppStore((s) => s.projects.length);
  const uiFontSize = useAppStore((s) => s.settings.uiFontSize);
  const themeId = useAppStore((s) => s.settings.terminalTheme);
  const sidebarVisible = useAppStore((s) => s.sidebarVisible);
  const keybindings = useAppStore((s) => s.settings.keybindings);
  const f10OpensMenu = useAppStore((s) => s.settings.f10OpensMenu);
  const tabs = useAppStore((s) => s.tabs);
  const pendingCloseTabId = useAppStore((s) => s.pendingCloseTabId);
  const confirmPendingClose = useAppStore((s) => s.confirmPendingClose);
  const cancelPendingClose = useAppStore((s) => s.cancelPendingClose);
  const pendingCullTabIds = useAppStore((s) => s.pendingCullTabIds);
  const confirmCull = useAppStore((s) => s.confirmCull);
  const cancelCull = useAppStore((s) => s.cancelCull);
  const pendingQuit = useAppStore((s) => s.pendingQuit);
  const cancelQuit = useAppStore((s) => s.cancelQuit);
  const pendingClipboardWrite = useAppStore((s) => s.pendingClipboardWrite);
  const allowClipboardAccess = useAppStore((s) => s.allowClipboardAccess);
  const dismissClipboardPrompt = useAppStore((s) => s.dismissClipboardPrompt);
  const pendingWindowClose = useAppStore((s) => s.pendingWindowClose);
  const confirmCloseWindow = useAppStore((s) => s.confirmCloseWindow);
  const cancelCloseWindow = useAppStore((s) => s.cancelCloseWindow);
  const initRan = useRef(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  // When the add-project flow is launched from a group's context menu we
  // pre-select that group in the form. null means "No group" / fall-back.
  const [addProjectGroupId, setAddProjectGroupId] = useState<string | null>(
    null,
  );
  const [aboutOpen, setAboutOpen] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [runningAppsOpen, setRunningAppsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // Mirror modal-open state into a ref so the stable (empty-deps) keydown
  // handler can tell whether a dialog is up without re-subscribing. Used to
  // suppress the recent-terminal switcher overlay while a modal is focused.
  const modalOpenRef = useRef(false);
  modalOpenRef.current =
    settingsOpen ||
    paletteOpen ||
    addProjectOpen ||
    aboutOpen ||
    globalSearchOpen ||
    runningAppsOpen ||
    shortcutsOpen ||
    // Store-driven confirmation dialogs count too — a reflexive Cmd+W
    // while one is up must not close the tab behind it.
    pendingCloseTabId !== null ||
    (!!pendingCullTabIds && pendingCullTabIds.length > 0) ||
    pendingQuit ||
    pendingWindowClose !== null ||
    pendingClipboardWrite !== null;

  // Modal-open callbacks shared by the keyboard dispatcher and the native-menu
  // listener. useState setters are referentially stable, so an empty-deps memo
  // yields one stable object — both effects can list it without re-subscribing.
  const actionCtx = useMemo<ActionContext>(
    () => ({
      openSettings: () => setSettingsOpen(true),
      openPalette: () => setPaletteOpen(true),
      openAddProject: (groupId) => {
        setAddProjectGroupId(groupId ?? null);
        setAddProjectOpen(true);
      },
      openAbout: () => setAboutOpen(true),
      openGlobalSearch: () => setGlobalSearchOpen(true),
      openRunningApps: () => setRunningAppsOpen(true),
      openShortcuts: () => setShortcutsOpen(true),
    }),
    [],
  );

  useEffect(() => {
    document.documentElement.style.setProperty(
      "--ui-font-size",
      `${uiFontSize}px`,
    );
  }, [uiFontSize]);

  // Cross-window lifecycle: flush on another window's app-wide quit, adopt
  // settings saved in another window.
  useEffect(() => installLifecycleListeners(), []);

  // Intercept window close (red button / Cmd+Q) so we control teardown: always
  // preventDefault, then route through requestQuit() which honors the
  // confirmBeforeQuitting setting (show the dialog) or quits immediately,
  // flushing the debounced session save first so it can't get lost.
  useEffect(() => {
    const win = getCurrentWebviewWindow();
    const unlistenPromise = win.onCloseRequested((event) => {
      if (IS_SCRATCH) {
        // App-wide quit in progress: keep the window (and its state, which is
        // restored on next launch) — the process exit takes it down. Letting a
        // red-button click destroy it mid-quit could cut its flush short.
        if (isAppQuitting()) {
          event.preventDefault();
          return;
        }
        // Red button on a scratch window closes just this window (asking
        // first if a program is running) and discards its state.
        event.preventDefault();
        void useAppStore.getState().requestCloseWindow();
        return;
      }
      // Always keep the window; an app-wide quit already flushing and exiting
      // must neither re-prompt nor be cut short by the window closing.
      event.preventDefault();
      if (isAppQuitting()) return;
      requestQuit();
    });
    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  // Align the chrome (sidebar, tab bar, main background) with the terminal
  // theme colors so the whole window looks cohesive when the theme changes.
  // We compute the lifted / darkened variants in JS and push them as plain
  // hex values — mixing inside var() is unreliable across webview versions.
  useEffect(() => {
    const t = findTheme(themeId).theme;
    const bg = t.background ?? "#1e1e1e";
    const fg = t.foreground ?? "#d4d4d4";
    const root = document.documentElement.style;
    root.setProperty("--theme-bg", bg);
    root.setProperty("--theme-fg", fg);
    root.setProperty("--theme-chrome", mixHex(bg, "#ffffff", 0.12));
    root.setProperty("--theme-border", mixHex(bg, "#000000", 0.3));
  }, [themeId]);

  useEffect(() => {
    if (initRan.current) return;
    initRan.current = true;
    if (IS_SCRATCH) {
      void bootScratch();
      return;
    }
    (async () => {
      try {
        const [
          projects,
          groups,
          sidebarWidth,
          sidebarVisibleSaved,
          settings,
          session,
          buffers,
        ] = await Promise.all([
          loadPersisted<Project[]>(PersistenceKeys.projects).catch(() => null),
          loadPersisted<ProjectGroup[]>(PersistenceKeys.groups).catch(
            () => null,
          ),
          loadPersisted<number>(PersistenceKeys.sidebarWidth).catch(() => null),
          loadPersisted<boolean>(PersistenceKeys.sidebarVisible).catch(
            () => null,
          ),
          loadPersisted<Partial<Settings>>(PersistenceKeys.settings).catch(
            () => null,
          ),
          loadSession().catch(() => null),
          loadBuffers().catch(() => ({}) as Record<string, string>),
        ]);
        const store = useAppStore.getState();
        store.hydrate({
          projects: projects ?? [],
          groups: groups ?? [],
          sidebarWidth: sidebarWidth ?? undefined,
          sidebarVisible: sidebarVisibleSaved ?? undefined,
          settings: settings ?? undefined,
        });

        // Repair the agent hooks in case the user or another tool rewrote
        // the config files. Main window only; scratch boot never gets here.
        if (useAppStore.getState().settings.agentStatus) {
          void invoke<AgentHookResult[]>("agent_hooks_install")
            .then((results) => {
              for (const r of results) {
                if (r.status === "error") {
                  console.error(`agent hooks (${r.agent}):`, r.message);
                }
              }
            })
            .catch((err) => console.error("agent hooks repair failed:", err));
        }

        let didRestore = false;
        if (session && Object.keys(session.tabsByProject).length > 0) {
          try {
            // Honor the user's scrollback persistence preference: when off,
            // ignore any buffers that may still exist on disk so restored
            // terminals come back empty.
            const effectiveBuffers = useAppStore.getState().settings
              .persistScrollback
              ? buffers
              : ({} as Record<string, string>);
            await useAppStore
              .getState()
              .restoreSession(session, effectiveBuffers);
            didRestore = true;
          } catch (err) {
            // A malformed session.json shouldn't leave the user with a blank
            // window — log and continue with a fresh state.
            console.error("restoreSession failed:", err);
          }
        }

        const fresh = useAppStore.getState();
        if (fresh.projects.length > 0 && !fresh.activeProjectId) {
          await fresh.setActiveProject(fresh.projects[0].id);
        }

        // Defer autosave when we've restored a session. Shell startup emits
        // a burst of data (and sometimes a scrollback-clear) that, if saved
        // immediately, would overwrite the good session.json with a nearly
        // empty buffer. Cmd+Q still flushes via onCloseRequested; this only
        // blocks the debounced autosave.
        if (didRestore) {
          markSessionHydrated();
          setTimeout(() => enableSessionAutosave(), 3000);
        } else {
          enableSessionAutosave();
        }
      } catch (err) {
        console.error("startup failed:", err);
        enableSessionAutosave();
      }
    })();
  }, []);

  // Turning the update check off removes a badge it already put up.
  const checkUpdates = useAppStore((s) => s.settings.checkForUpdatesOnStartup);
  useEffect(() => {
    if (!checkUpdates && useAppStore.getState().updateInfo) {
      useAppStore.getState().setUpdateInfo(null);
    }
  }, [checkUpdates]);

  // Update check — fires ~5s after boot and then every few hours (the app
  // tends to stay open for days, so a launch-only check misses releases),
  // only when the user opted in. checkForUpdate's 24h cache caps the actual
  // GitHub requests. Result lands in the store; StatusBar reads it.
  useEffect(() => {
    if (IS_SCRATCH) return;
    const run = () => {
      const s = useAppStore.getState();
      if (!s.settings.checkForUpdatesOnStartup) return;
      void checkForUpdate()
        .then((info) => {
          if (info) useAppStore.getState().setUpdateInfo(info);
        })
        .catch(() => {
          /* network or parse failure — silent */
        });
    };
    const handle = setTimeout(run, 5000);
    const interval = setInterval(run, 6 * 60 * 60 * 1000);
    return () => {
      clearTimeout(handle);
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    // Shared dispatch table (keyboard + native menu). Registry ids match
    // shortcuts/registry.ts so the loop below can look them up; the extra
    // menu-only ids are ignored here. The two switcher ids are handled
    // specially in onKey, not via this map.
    const handlers = createActionHandlers(actionCtx);

    function onKey(e: KeyboardEvent) {
      // We consumed this key — stop the browser default AND stop propagation
      // so the event never reaches xterm's hidden <textarea> (a capture-phase
      // window listener fires before it). preventDefault alone leaves the key
      // free to flow down to xterm, which writes it to the PTY — that's why
      // Ctrl-based shortcuts like the switcher leaked into the terminal.
      const consume = () => {
        e.preventDefault();
        e.stopPropagation();
      };

      // A ShortcutInput is recording a combo — stand down entirely so the
      // captured keys don't also trigger their action.
      if (shortcutCapture.isActive()) return;

      // A dialog is up — stand down so shortcuts can't act on the hidden
      // terminal behind it (Cmd+W would close a tab, Cmd+T open one, and
      // overlays would stack over the dialog). Dialogs handle their own
      // keys (Escape, Enter, arrows).
      if (modalOpenRef.current) return;

      // `?` opens the shortcut cheat sheet — non-modifier, skip when typing.
      if (e.key === "?" && !isEditable(e.target)) {
        consume();
        setShortcutsOpen(true);
        return;
      }

      const resolved = resolveBindings(
        useAppStore.getState().settings.keybindings,
      );

      // Recent-terminal switcher (alt-tab). Open on first press, step on
      // repeats while held.
      for (const dir of ["next", "prev"] as const) {
        const b = resolved[`switcher.${dir}`];
        if (b && matchBinding(e, b)) {
          consume();
          const store = useAppStore.getState();
          if (store.switcher) store.stepSwitcher(dir);
          else store.openSwitcher(dir, bindingMods(b));
          return;
        }
      }

      // While cycling, Escape cancels and every other key is swallowed so a
      // stray combo can't fire mid-cycle. The actual commit is on key release.
      if (useAppStore.getState().switcher) {
        if (e.key === "Escape") {
          useAppStore.getState().cancelSwitcher();
        }
        // Swallow everything while cycling so no key (Escape, a stray combo, or
        // plain text) reaches the terminal mid-cycle. Commit happens on keyup.
        consume();
        return;
      }

      // Generic registry dispatch — first action whose binding matches wins.
      for (const action of SHORTCUT_ACTIONS) {
        if (action.id === "switcher.next" || action.id === "switcher.prev") {
          continue;
        }
        const b = resolved[action.id];
        if (b && matchBinding(e, b)) {
          const handler = handlers[action.id];
          if (handler) {
            consume();
            handler();
          }
          return;
        }
      }

      // Fixed (non-rebindable) accelerators. Cmd on macOS / Ctrl elsewhere.
      const mod = IS_MAC
        ? e.metaKey && !e.ctrlKey
        : e.ctrlKey && !e.metaKey;
      if (!mod || e.altKey) return;
      // Cmd/Ctrl+Shift+P — command palette alias (the registry binding is
      // editable; on Linux it defaults to this same combo).
      if (e.shiftKey && e.code === "KeyP") {
        consume();
        setPaletteOpen(true);
        return;
      }
      // Cmd/Ctrl+1..9 — jump to tab N within the active project.
      if (!e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
        consume();
        useAppStore
          .getState()
          .activateTabByIndex(parseInt(e.code.slice(5), 10) - 1);
        return;
      }
    }

    // Commit the switcher when the user releases its modifier(s).
    function onKeyUp(e: KeyboardEvent) {
      const store = useAppStore.getState();
      const sw = store.switcher;
      if (!sw) return;
      const stillHeld =
        (sw.mods.meta && e.metaKey) ||
        (sw.mods.ctrl && e.ctrlKey) ||
        (sw.mods.alt && e.altKey);
      if (!stillHeld) store.commitSwitcher();
    }

    // Losing focus mid-cycle means the modifier's keyup goes to another app:
    // the overlay would stay open, swallow the next key and commit a switch
    // on its release. Cancel instead.
    function onBlur() {
      const store = useAppStore.getState();
      if (store.switcher) store.cancelSwitcher();
    }

    window.addEventListener("keydown", onKey, { capture: true });
    window.addEventListener("keyup", onKeyUp, { capture: true });
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, { capture: true });
      window.removeEventListener("keyup", onKeyUp, { capture: true });
      window.removeEventListener("blur", onBlur);
    };
  }, [actionCtx]);

  // Native application menu (built in Rust) emits `menu://action` with an item
  // id like "menu.tab.new". Strip the prefix and run the matching shared
  // handler — the same behavior the keyboard shortcuts use. (macOS items show a
  // real accelerator; while no dialog is up the webview consumes the key first
  // and the JS dispatcher handles it, so either path dispatches the same action
  // exactly once.)
  useEffect(() => {
    const handlers = createActionHandlers(actionCtx);
    // Rust targets the focused window, so listen on this window only.
    const unlisten = getCurrentWebviewWindow().listen<string>("menu://action", (e) => {
      const id = e.payload;
      const key = id.startsWith("menu.") ? id.slice(5) : id;
      // The keyboard dispatcher stands down while a dialog is open — but
      // then the webview no longer consumes the key, so the native menu
      // accelerator fires instead (Cmd+W in Settings closed a tab). Gate
      // menu actions the same way; only quit stays available, since it
      // routes through its own confirmation + session flush.
      if (modalOpenRef.current && key !== "app.quit") return;
      handlers[key]?.();
    });
    return () => {
      void unlisten.then((un) => un());
    };
  }, [actionCtx]);

  // Keep the native menu's shortcut combos in sync with the user's bindings:
  // push on mount and whenever keybindings change (the selected reference only
  // changes then). The push is deduped so re-renders don't rebuild the menu.
  useEffect(() => {
    pushMenuShortcuts();
  }, [keybindings]);

  // GTK's menu bar grabs F10 before the webview sees it. Rust starts with it
  // off; this restores the user's choice and follows settings changes.
  useEffect(() => {
    if (!IS_LINUX) return;
    void invoke("set_menu_bar_f10", { enabled: f10OpensMenu }).catch(() => {
      /* off-Tauri — ignore */
    });
  }, [f10OpensMenu]);

  const pendingCloseTab = pendingCloseTabId
    ? tabs.find((t) => t.id === pendingCloseTabId) ?? null
    : null;
  const pendingCloseCount = pendingCloseTab?.mosaic
    ? collectLeaves(pendingCloseTab.mosaic).length
    : 0;

  return (
    <div className="app">
      <TopBar
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenRunningApps={() => setRunningAppsOpen(true)}
      />
      <div className="app__body">
        {!IS_SCRATCH && sidebarVisible && (
          <Sidebar
            onOpenSettings={() => setSettingsOpen(true)}
            onAddProject={(groupId) => {
              setAddProjectGroupId(groupId ?? null);
              setAddProjectOpen(true);
            }}
          />
        )}
        <main className="app__main">
          <TabBar onOpenGlobalSearch={() => setGlobalSearchOpen(true)} />
          <TerminalHost />
          {!IS_SCRATCH && !activeProjectId && (
            <div className="app__empty">
              {projectCount === 0
                ? "No projects yet. Click + in the sidebar to add one."
                : "Select a project from the sidebar."}
            </div>
          )}
          <StatusBar onOpenShortcuts={() => setShortcutsOpen(true)} />
        </main>
      </div>
      <SettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onOpenAbout={() => {
          setSettingsOpen(false);
          setAboutOpen(true);
        }}
      />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onOpenSettings={() => {
          setPaletteOpen(false);
          setSettingsOpen(true);
        }}
        onAddProject={() => {
          setPaletteOpen(false);
          setAddProjectGroupId(null);
          setAddProjectOpen(true);
        }}
        onOpenAbout={() => {
          setPaletteOpen(false);
          setAboutOpen(true);
        }}
        onOpenGlobalSearch={() => {
          setPaletteOpen(false);
          setGlobalSearchOpen(true);
        }}
        onOpenShortcuts={() => {
          setPaletteOpen(false);
          setShortcutsOpen(true);
        }}
      />
      {!IS_SCRATCH && (
        <AddProjectFlow
          open={addProjectOpen}
          onClose={() => {
            setAddProjectOpen(false);
            setAddProjectGroupId(null);
          }}
          initialGroupId={addProjectGroupId}
        />
      )}
      <AboutDialog
        open={aboutOpen}
        onClose={() => setAboutOpen(false)}
      />
      <GlobalSearch
        open={globalSearchOpen}
        onClose={() => setGlobalSearchOpen(false)}
      />
      <RunningApps
        open={runningAppsOpen}
        onClose={() => setRunningAppsOpen(false)}
      />
      <ShortcutsDialog
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />
      <ConfirmDialog
        open={!!pendingCloseTab}
        title="Close tab?"
        message={`This tab contains ${pendingCloseCount} terminal${pendingCloseCount === 1 ? "" : "s"}. Closing it will end all of them.`}
        confirmLabel="Close tab"
        cancelLabel="Cancel"
        destructive
        onConfirm={confirmPendingClose}
        onCancel={cancelPendingClose}
      />
      <ConfirmDialog
        open={!!pendingCullTabIds && pendingCullTabIds.length > 0}
        title="Close idle terminals?"
        message={`This closes ${pendingCullTabIds?.length ?? 0} terminal${(pendingCullTabIds?.length ?? 0) === 1 ? "" : "s"} running only an idle shell. Their scrollback will be lost. The active tab is kept.`}
        confirmLabel="Close idle"
        cancelLabel="Cancel"
        destructive
        onConfirm={() => void confirmCull()}
        onCancel={cancelCull}
      />
      <ConfirmDialog
        open={pendingQuit}
        title="Quit Shellboard?"
        message="This will close all open terminals."
        confirmLabel="Quit"
        cancelLabel="Cancel"
        destructive
        onConfirm={() => void performQuit()}
        onCancel={cancelQuit}
      />
      <ConfirmDialog
        open={pendingWindowClose !== null}
        title="Close window?"
        message={
          pendingWindowClose && pendingWindowClose.length > 0
            ? `These programs are still running: ${pendingWindowClose.map((a) => a.name).join(", ")}. Closing the window will end them.`
            : "Close this window and end all its terminals?"
        }
        confirmLabel="Close window"
        cancelLabel="Cancel"
        destructive
        onConfirm={confirmCloseWindow}
        onCancel={cancelCloseWindow}
      />
      <ConfirmDialog
        open={pendingClipboardWrite !== null}
        title="Allow clipboard access?"
        message="A program running in a terminal wants to copy this text to your clipboard. Allow programs in Shellboard terminals to write to the clipboard? You can change this later in Settings → Terminal."
        confirmLabel="Allow"
        cancelLabel="Not now"
        onConfirm={allowClipboardAccess}
        onCancel={dismissClipboardPrompt}
      >
        {pendingClipboardWrite && (
          <ClipboardPreview
            text={pendingClipboardWrite.text}
            terminalId={pendingClipboardWrite.terminalId}
          />
        )}
      </ConfirmDialog>
      <RecentSwitcher />
      <ErrorToast />
    </div>
  );
}

export default App;
