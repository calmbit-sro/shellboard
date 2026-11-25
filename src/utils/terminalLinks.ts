import { openUrl } from "@tauri-apps/plugin-opener";
import { IS_MAC } from "../shortcuts/binding";

/**
 * Schemes a terminal link may open. Plain-text URLs only ever match
 * http(s), but an OSC 8 hyperlink's target is arbitrary program output —
 * it could be `file://`, a custom app scheme, etc. Those stay blocked.
 */
const ALLOWED_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/**
 * Open a link clicked in the terminal in the system browser. Requires
 * Cmd (macOS) / Ctrl (others) so a plain click can still drag-select the
 * link text without it being yanked into the browser.
 *
 * Shared by `WebLinksAddon` (plain-text URLs) and xterm's `linkHandler`
 * (OSC 8 hyperlinks, e.g. from Claude Code). Without our own `linkHandler`
 * xterm falls back to `confirm()` + `window.open()`, and `window.open` does
 * nothing in the Tauri webview — the link never opened.
 */
export function activateTerminalLink(event: MouseEvent, uri: string): void {
  const modifier = IS_MAC ? event.metaKey : event.ctrlKey;
  if (!modifier) return;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return;
  }
  if (!ALLOWED_SCHEMES.has(url.protocol)) return;
  void openUrl(url.href).catch(() => {});
}
