import type { ScopedThreadRef, SharedReviewNote, ThreadId } from "@cheche/contracts";
import { sameProjectWorktree } from "@cheche/shared/path";
import { squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  MessageSquareShareIcon,
  PencilIcon,
  SendIcon,
  UploadIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { useComposerDraftStore } from "../../composerDraftStore";
import { reviewCommentContextRecord } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useQuietThreadShell, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { reviewEnvironment } from "../../state/review";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogAction,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";

type ReviewNotice = {
  readonly kind: "success" | "error";
  readonly message: string;
};

export function SharedReviewNotes({ source }: { source: ScopedThreadRef }) {
  const supported = useServerConfigs().get(source.environmentId)?.environment.capabilities
    .reviewNoteDelivery;
  const localCount = useComposerDraftStore(
    (state) => state.getComposerDraft(source)?.reviewComments?.length ?? 0,
  );
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const gt = useGT();
  if (!supported) return null;
  return (
    <div className="flex shrink-0 items-center border-b border-border/60 px-3 py-1">
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!busy) setOpen(nextOpen);
        }}
      >
        <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
          <MessageSquareShareIcon aria-hidden className="size-3.5" />
          {gt("Share review notes")}
          {localCount > 0 ? (
            <Badge variant="secondary" size="sm">
              {localCount}
            </Badge>
          ) : null}
        </Button>
        <DialogPopup className="max-w-xl" showCloseButton={!busy}>
          <DialogHeader>
            <div className="flex size-9 items-center justify-center rounded-lg border border-border/70 bg-muted/60">
              <MessageSquareShareIcon aria-hidden className="size-4.5 text-muted-foreground" />
            </div>
            <DialogTitle>{gt("Worktree review notes")}</DialogTitle>
            <DialogDescription>
              {gt(
                "Share draft code review comments and deliver them to another thread in this worktree.",
              )}
            </DialogDescription>
          </DialogHeader>
          {open ? <ReviewNoteEditor source={source} busy={busy} setBusy={setBusy} /> : null}
        </DialogPopup>
      </Dialog>
    </div>
  );
}

function ReviewNoteEditor({
  source,
  busy,
  setBusy,
}: {
  source: ScopedThreadRef;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(source);
  const threads = useQuietThreadShells();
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
  const [notice, setNotice] = useState<ReviewNotice | null>(null);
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

  const remoteIds = remote.map((n) => n.record.contextId);
  const selectedInRemote = remoteIds.filter((id) => selected.includes(id));
  const allSelected = remote.length > 0 && selectedInRemote.length === remote.length;
  const someSelected = selectedInRemote.length > 0 && !allSelected;
  const selectedTarget = targets.find((t) => t.id === target);

  function act(operation: () => Promise<void>) {
    setBusy(true);
    setNotice(null);
    return Promise.resolve()
      .then(operation)
      .then(
        () => {
          appAtomRegistry.refresh(query);
        },
        (cause: unknown) => {
          setNotice({
            kind: "error",
            message: cause instanceof Error ? cause.message : String(cause),
          });
        },
      )
      .finally(() => {
        setBusy(false);
      });
  }

  async function shareLocalDrafts() {
    const result = await save({
      environmentId: source.environmentId,
      input: {
        threadId: source.threadId,
        notes: pendingLocal.map((record) => ({ previous: null, record })),
      },
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    setSelected(result.value.map((n) => n.record.contextId));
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
    setNotice({ kind: "success", message: gt("Review notes delivered.") });
  }

  return (
    <>
      <DialogPanel>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {remote.length > 0 ? (
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground select-none">
                  <Checkbox
                    disabled={busy}
                    checked={allSelected}
                    indeterminate={someSelected}
                    onCheckedChange={(checked) => {
                      setSelected(checked ? remoteIds : []);
                    }}
                  />
                  <span>
                    {gt("{selected} of {total} selected", {
                      selected: selectedInRemote.length,
                      total: remote.length,
                    })}
                  </span>
                </label>
              ) : null}
              {pendingLocal.length > 0 && remote.length > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void act(shareLocalDrafts)}
                >
                  <UploadIcon aria-hidden />
                  {gt("Share local draft notes")}
                  <Badge variant="secondary" size="sm">
                    {pendingLocal.length}
                  </Badge>
                </Button>
              ) : null}
            </div>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => appAtomRegistry.refresh(query)}
            >
              <RefreshIcon />
              {gt("Refresh")}
            </Button>
          </div>

          {notes._tag === "Failure" && (
            <Alert variant="error">
              <CircleAlertIcon />
              <AlertDescription>{gt("Could not load review notes.")}</AlertDescription>
            </Alert>
          )}

          {notice && (
            <Alert variant={notice.kind === "success" ? "success" : "error"} role="status">
              {notice.kind === "success" ? <CheckCircle2Icon /> : <CircleAlertIcon />}
              <AlertDescription className="break-words">{notice.message}</AlertDescription>
            </Alert>
          )}

          {notes._tag === "Initial" && (
            <div className="flex items-center justify-center gap-2.5 py-8 text-sm text-muted-foreground">
              <Spinner size="sm" />
              <span>{gt("Loading…")}</span>
            </div>
          )}

          {notes._tag === "Success" && remote.length === 0 && (
            <div className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border/80 bg-muted/20 px-6 py-8 text-center">
              <div className="flex size-9 items-center justify-center rounded-lg border border-border/60 bg-background/80 text-muted-foreground">
                <MessageSquareShareIcon aria-hidden className="size-4" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {gt("No shared notes awaiting delivery.")}
                </p>
                <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                  {gt(
                    "Add review comments on diff lines, then share them here to send across threads in this worktree.",
                  )}
                </p>
              </div>
            </div>
          )}

          {remote.length > 0 && (
            <div className="space-y-2.5">
              {remote.map((n) => {
                const isSelected = selected.includes(n.record.contextId);
                const isEditing = editing?.record.contextId === n.record.contextId;
                return (
                  <div
                    key={n.record.contextId}
                    className={cn(
                      "rounded-xl border border-border/70 bg-muted/20 p-3 transition-colors",
                      isSelected && "border-primary/40 bg-primary/[0.04]",
                    )}
                  >
                    <div className="flex items-start gap-2.5">
                      <Checkbox
                        className="mt-0.5"
                        disabled={busy}
                        checked={isSelected}
                        aria-label={`${n.record.filePath} ${n.record.rangeLabel}`}
                        onCheckedChange={(checked) =>
                          setSelected(
                            checked
                              ? [...selected, n.record.contextId]
                              : selected.filter((id) => id !== n.record.contextId),
                          )
                        }
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="break-all font-mono text-xs font-medium text-foreground">
                              {n.record.filePath}
                            </span>
                            {n.record.rangeLabel ? (
                              <Badge variant="secondary" size="sm">
                                <span className="font-mono">{n.record.rangeLabel}</span>
                              </Badge>
                            ) : null}
                          </div>
                          {!isEditing && (
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => {
                                setEditing(n);
                                setText(n.record.text);
                              }}
                            >
                              <PencilIcon aria-hidden />
                              {gt("Edit")}
                            </Button>
                          )}
                        </div>
                        {isEditing ? (
                          <div className="space-y-2 pt-0.5">
                            <Textarea
                              size="sm"
                              rows={3}
                              disabled={busy}
                              value={text}
                              onChange={(e) => setText(e.target.value)}
                            />
                            <div className="flex justify-end gap-2">
                              <Button
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                onClick={() => setEditing(null)}
                              >
                                {gt("Cancel")}
                              </Button>
                              <Button
                                size="xs"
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
                                    if (result._tag === "Failure")
                                      throw squashAtomCommandFailure(result);
                                    setEditing(null);
                                  })
                                }
                              >
                                {gt("Save")}
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-muted-foreground">
                            {n.record.text}
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogPanel>
      <DialogFooter className={remote.length > 0 ? "sm:items-center" : undefined}>
        {remote.length > 0 && (
          <div className="w-full sm:me-auto sm:w-56">
            <Select
              value={target}
              disabled={busy || targets.length === 0}
              onValueChange={(next) => {
                if (next) setTarget(next);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Receiving thread")}>
                <SelectValue>
                  {selectedTarget
                    ? selectedTarget.title || gt("Untitled thread")
                    : gt("Receiving thread")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="start" alignItemWithTrigger={false}>
                {targets.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.title || gt("Untitled thread")}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        )}
        <DialogClose render={<Button variant="outline" disabled={busy} />}>
          {gt("Close")}
        </DialogClose>
        {remote.length > 0 ? (
          <DialogAction
            disabled={busy || selectedInRemote.length === 0 || !selectedTarget}
            onClick={() => void act(send)}
          >
            {busy ? <Spinner /> : <SendIcon aria-hidden />}
            {gt("Send selected notes")}
          </DialogAction>
        ) : pendingLocal.length > 0 ? (
          <DialogAction disabled={busy} onClick={() => void act(shareLocalDrafts)}>
            {busy ? <Spinner /> : <UploadIcon aria-hidden />}
            {gt("Share local draft notes")}
            <Badge variant="secondary" size="sm">
              {pendingLocal.length}
            </Badge>
          </DialogAction>
        ) : null}
      </DialogFooter>
    </>
  );
}
