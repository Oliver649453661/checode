import type { ScopedThreadRef, SharedReviewNote, ThreadId } from "@cheche/contracts";
import { sameProjectWorktree } from "@cheche/shared/path";
import { squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useState } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { reviewCommentContextRecord } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useServerConfigs, useThreadShell, useThreadShells } from "../../state/entities";
import { reviewEnvironment } from "../../state/review";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";

export function SharedReviewNotes({ source }: { source: ScopedThreadRef }) {
  const supported = useServerConfigs().get(source.environmentId)?.environment.capabilities
    .reviewNoteDelivery;
  const [open, setOpen] = useState(false);
  const gt = useGT();
  if (!supported) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button size="sm" variant="ghost" className="self-start" onClick={() => setOpen(true)}>
        {gt("Share review notes")}
      </Button>
      {open && (
        <DialogContent>
          <DialogTitle>{gt("Worktree review notes")}</DialogTitle>
          <ReviewNoteEditor source={source} />
        </DialogContent>
      )}
    </Dialog>
  );
}
function ReviewNoteEditor({ source }: { source: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useThreadShell(source);
  const threads = useThreadShells();
  const targets = threads.filter(
    (thread) =>
      shell &&
      thread.environmentId === source.environmentId &&
      !thread.archivedAt &&
      sameProjectWorktree(shell, thread),
  );
  const [target, setTarget] = useState<ThreadId>(source.threadId);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [editing, setEditing] = useState<SharedReviewNote | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const query = reviewEnvironment.reviewNotes({
    environmentId: source.environmentId,
    input: { threadId: source.threadId },
  });
  const notes = useAtomValue(query);
  const save = useAtomCommand(reviewEnvironment.saveReviewNotes);
  const deliver = useAtomCommand(reviewEnvironment.deliverReviewNotes);
  const local = useComposerDraftStore((state) => state.getComposerDraft(source)?.reviewComments);
  const remote = notes._tag === "Success" ? notes.value : [];
  const pendingLocal = (local ?? [])
    .map(reviewCommentContextRecord)
    .filter((r) => !remote.some((n) => n.record.contextId === r.contextId));
  async function act(operation: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    try {
      await operation();
      appAtomRegistry.refresh(query);
    } catch (cause) {
      setNotice(String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function send() {
    const snapshot = remote.filter((n) => selected.includes(n.record.contextId));
    const result = await deliver({
      environmentId: source.environmentId,
      input: { sourceThreadId: source.threadId, targetThreadId: target, notes: snapshot },
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const store = useComposerDraftStore.getState();
    const sent = new Map(snapshot.map((n) => [n.record.contextId, JSON.stringify(n.record)]));
    for (const comment of store.getComposerDraft(source)?.reviewComments ?? []) {
      const r = reviewCommentContextRecord(comment);
      if (sent.get(r.contextId) === JSON.stringify(r))
        store.removeReviewComment(source, comment.id);
    }
    setSelected([]);
    setNotice(gt("Review notes delivered."));
  }
  return (
    <div className="max-h-96 space-y-3 overflow-y-auto">
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => appAtomRegistry.refresh(query)}
      >
        {gt("Refresh")}
      </Button>
      {pendingLocal.length > 0 && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              const result = await save({
                environmentId: source.environmentId,
                input: {
                  threadId: source.threadId,
                  notes: pendingLocal.map((record) => ({ previous: null, record })),
                },
              });
              if (result._tag === "Failure") throw squashAtomCommandFailure(result);
              setSelected(result.value.map((n) => n.record.contextId));
            })
          }
        >
          {gt("Share local draft notes")}
        </Button>
      )}
      {notes._tag === "Failure" && <p role="alert">{gt("Could not load review notes.")}</p>}
      {notes._tag === "Success" && !remote.length && (
        <p>{gt("No shared notes awaiting delivery.")}</p>
      )}
      {remote.map((n) => (
        <div className="border-t py-1" key={n.record.contextId}>
          <label className="flex gap-2">
            <input
              type="checkbox"
              disabled={busy}
              checked={selected.includes(n.record.contextId)}
              onChange={(e) =>
                setSelected(
                  e.target.checked
                    ? [...selected, n.record.contextId]
                    : selected.filter((id) => id !== n.record.contextId),
                )
              }
            />
            <span className="break-all">
              {n.record.filePath} {n.record.rangeLabel} · {n.record.text}
            </span>
          </label>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setEditing(n);
              setText(n.record.text);
            }}
          >
            {gt("Edit")}
          </Button>
        </div>
      ))}
      {editing && (
        <div>
          <textarea
            className="w-full rounded border p-2"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <Button
            size="sm"
            disabled={busy || !text.trim()}
            onClick={() =>
              void act(async () => {
                const result = await save({
                  environmentId: source.environmentId,
                  input: {
                    threadId: source.threadId,
                    notes: [
                      {
                        previous: editing.revision,
                        record: { ...editing.record, text: text.trim() },
                      },
                    ],
                  },
                });
                if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                setEditing(null);
              })
            }
          >
            {gt("Save")}
          </Button>
        </div>
      )}
      {remote.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <select
            aria-label={gt("Receiving thread")}
            value={target}
            onChange={(e) => {
              const item = targets.find((t) => t.id === e.target.value);
              if (item) setTarget(item.id);
            }}
          >
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            disabled={
              busy ||
              !remote.some((n) => selected.includes(n.record.contextId)) ||
              !targets.some((t) => t.id === target)
            }
            onClick={() => void act(send)}
          >
            {gt("Send selected notes")}
          </Button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
