import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore, type Snippet } from "../store/appStore";
import { Modal } from "./Modal";
import "./SnippetsDialog.css";

type SnippetsDialogProps = {
  projectId: string | null;
  onClose: () => void;
};

function uuid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `snip-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

export function SnippetsDialog({ projectId, onClose }: SnippetsDialogProps) {
  const project = useAppStore((s) =>
    projectId ? s.projects.find((p) => p.id === projectId) : undefined,
  );
  const setProjectSnippets = useAppStore((s) => s.setProjectSnippets);
  const runSnippet = useAppStore((s) => s.runSnippet);

  const [drafts, setDrafts] = useState<Snippet[]>([]);

  useEffect(() => {
    if (project) {
      setDrafts(project.snippets ?? []);
    }
  }, [project?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Typing used to rewrite shellboard.json on every keystroke. Text edits
  // are now saved shortly after typing pauses; structural changes (add,
  // remove, toggle) and Run/close save at once.
  const pendingSave = useRef<{
    timer: ReturnType<typeof setTimeout>;
    projectId: string;
    snippets: Snippet[];
  } | null>(null);
  const flushSave = useCallback(() => {
    const p = pendingSave.current;
    if (!p) return;
    clearTimeout(p.timer);
    pendingSave.current = null;
    void setProjectSnippets(p.projectId, p.snippets);
  }, [setProjectSnippets]);
  // Save whatever is pending when the dialog closes or unmounts.
  useEffect(() => {
    if (!projectId) flushSave();
  }, [projectId, flushSave]);
  useEffect(() => flushSave, [flushSave]);

  if (!project) return null;

  function commit(next: Snippet[]) {
    setDrafts(next);
    flushSave();
    void setProjectSnippets(project!.id, next);
  }

  function commitTyping(next: Snippet[]) {
    setDrafts(next);
    if (pendingSave.current) clearTimeout(pendingSave.current.timer);
    pendingSave.current = {
      timer: setTimeout(flushSave, 400),
      projectId: project!.id,
      snippets: next,
    };
  }

  function addSnippet() {
    commit([
      ...drafts,
      { id: uuid(), name: "", command: "", runAfterPaste: true },
    ]);
  }
  function updateSnippet(id: string, patch: Partial<Snippet>) {
    commit(drafts.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  }
  function typeSnippet(id: string, patch: Partial<Snippet>) {
    commitTyping(drafts.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  }
  function removeSnippet(id: string) {
    commit(drafts.filter((s) => s.id !== id));
  }

  return (
    <Modal
      open={!!projectId}
      onClose={onClose}
      title={`Snippets · ${project.name}`}
      maxWidth={540}
    >
      <div className="snippets">
        {drafts.length === 0 && (
          <div className="snippets__empty">
            No snippets yet. Quick commands you run often — they paste into
            the active terminal on click.
          </div>
        )}
        <div className="snippets__list">
          {drafts.map((s) => (
            <div key={s.id} className="snippets__row">
              <input
                className="snippets__name"
                placeholder="Name"
                value={s.name}
                onChange={(e) => typeSnippet(s.id, { name: e.target.value })}
              />
              <input
                className="snippets__command"
                placeholder="command --arg"
                value={s.command}
                onChange={(e) =>
                  typeSnippet(s.id, { command: e.target.value })
                }
              />
              <label
                className="snippets__toggle"
                title="Send Enter after inserting, so the command runs immediately"
              >
                <input
                  type="checkbox"
                  checked={s.runAfterPaste !== false}
                  onChange={(e) =>
                    updateSnippet(s.id, { runAfterPaste: e.target.checked })
                  }
                />
                Run
              </label>
              <button
                type="button"
                className="snippets__run"
                title="Run in active terminal"
                disabled={!s.command.trim()}
                onClick={() => {
                  // runSnippet reads the store — land pending typing first.
                  flushSave();
                  void runSnippet(project.id, s.id);
                }}
              >
                Run
              </button>
              <button
                type="button"
                className="snippets__remove"
                title="Remove"
                onClick={() => removeSnippet(s.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        <div className="snippets__actions">
          <button
            type="button"
            className="snippets__add"
            onClick={addSnippet}
          >
            + Add snippet
          </button>
          <button type="button" className="snippets__done" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Modal>
  );
}
