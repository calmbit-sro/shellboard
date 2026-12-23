import { useAppStore } from "../store/appStore";
import { collectLeaves } from "../utils/mosaic";
import { cwdLabel } from "../utils/path";

/** Enough to recognise the text; the full payload can be megabytes. */
const PREVIEW_CHARS = 400;

/** Characters that render as nothing or rearrange what's around them, so the
 * preview could differ from what gets copied: C0/C1 controls (except newline
 * and tab), bidi marks/overrides/isolates, zero-width and invisible format
 * characters, soft hyphen. ZWJ/ZWNJ stay: emoji and some scripts need them. */
const HIDDEN_CHARS =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/g;

/** Shows hidden characters as a visible placeholder. */
function printable(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(HIDDEN_CHARS, "␣");
}

type ClipboardPreviewProps = {
  text: string;
  terminalId: string;
};

/** What a program is asking to put on the clipboard, and which terminal it
 * runs in — shown inside the "Allow clipboard access?" prompt. */
export function ClipboardPreview({ text, terminalId }: ClipboardPreviewProps) {
  const source = useAppStore((s) => {
    const tab = s.tabs.find(
      (t) => t.mosaic && collectLeaves(t.mosaic).includes(terminalId),
    );
    if (!tab) return null;
    const project = s.projects.find((p) => p.id === tab.projectId);
    const cwd = s.terminals[terminalId]?.cwd;
    const where = tab.customTitle || !cwd ? tab.title : cwdLabel(cwd);
    return project ? `${project.name} · ${where}` : where;
  });

  const shown = printable(text.slice(0, PREVIEW_CHARS));
  const rest = text.length - PREVIEW_CHARS;

  return (
    <div className="confirm-dialog__preview">
      {source && (
        <div className="confirm-dialog__preview-source">From {source}:</div>
      )}
      <pre className="confirm-dialog__preview-text">
        {shown || "(empty text)"}
      </pre>
      {rest > 0 && (
        <div className="confirm-dialog__preview-more">
          …and {rest.toLocaleString()} more character{rest === 1 ? "" : "s"}
        </div>
      )}
    </div>
  );
}
