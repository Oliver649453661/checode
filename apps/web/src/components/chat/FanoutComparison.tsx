import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { TurnItemId, type EnvironmentId, type ThreadId } from "@cheche/contracts";
import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  GitBranchIcon,
  GitCompareArrowsIcon,
  TerminalIcon,
  XCircleIcon,
} from "lucide-react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadEnvironment } from "../../state/threads";
import { scopeThreadRef } from "@cheche/client-runtime/environment";
import { useDiffPanelStore } from "../../diffPanelStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { useTurnItemDetail } from "../../state/queries";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";

function memberStatusBadgeVariant(
  status: string | null,
): "success" | "info" | "warning" | "error" | "secondary" {
  switch (status) {
    case "completed":
      return "success";
    case "running":
    case "in_progress":
    case "preparing":
    case "starting":
    case "pending":
    case "queued":
      return "info";
    case "waiting":
    case "blocked":
      return "warning";
    case "failed":
    case "error":
      return "error";
    default:
      return "secondary";
  }
}

export function FanoutComparison({
  environmentId,
  threadId,
  onOpen,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onOpen: (id: ThreadId) => void;
}) {
  const [open, setOpen] = useState(false);
  const gt = useGT();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <GitCompareArrowsIcon aria-hidden className="size-3.5" />
        {gt("Compare results")}
      </Button>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <div className="flex size-9 items-center justify-center rounded-lg border border-border/70 bg-muted/60">
            <GitCompareArrowsIcon aria-hidden className="size-4.5 text-muted-foreground" />
          </div>
          <DialogTitle>{gt("Compare model results")}</DialogTitle>
          <DialogDescription>
            {gt("Inspect each model's branch, file changes, and verification output side by side.")}
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <FanoutRows
            environmentId={environmentId}
            threadId={threadId}
            onOpen={(id) => {
              setOpen(false);
              onOpen(id);
            }}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function differentBaselines(members: import("@cheche/contracts").FanoutResults["members"]) {
  const commits = new Map<string, string>();
  for (const member of members) {
    for (const repository of [{ path: "", commit: member.baseCommit }, ...member.repositories]) {
      if (!repository.commit) continue;
      const previous = commits.get(repository.path);
      if (previous && previous !== repository.commit) return true;
      commits.set(repository.path, repository.commit);
    }
  }
  return false;
}

function FanoutRows({
  environmentId,
  threadId,
  onOpen,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onOpen: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const [evidence, setEvidence] = useState<{
    environmentId: EnvironmentId;
    threadId: ThreadId;
    itemId: TurnItemId;
    revision: string;
  } | null>(null);
  const detail = useTurnItemDetail(evidence);
  const messages = useMessages();
  const query = threadEnvironment.fanoutResults({ environmentId, input: { threadId } });
  const res = useAtomValue(query);
  useLiveRefresh(() => appAtomRegistry.refresh(query), {
    key: environmentId + ":" + threadId,
    enabled:
      res._tag === "Success" &&
      !!res.value?.members.some(
        (member) =>
          member.pendingBackground > 0 ||
          ["pending", "preparing", "starting", "queued", "running", "waiting"].includes(
            member.status,
          ),
      ),
    intervalMs: 5000,
  });

  return (
    <>
      <DialogPanel>
        {res._tag === "Initial" ? (
          <div
            className="flex items-center justify-center gap-2.5 py-8 text-sm text-muted-foreground"
            role="status"
          >
            <Spinner size="sm" />
            <span>{gt("Loading…")}</span>
          </div>
        ) : res._tag === "Failure" ? (
          <Alert variant="error" role="status">
            <CircleAlertIcon />
            <AlertDescription>{gt("Could not read comparison results.")}</AlertDescription>
          </Alert>
        ) : !res.value ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/80 bg-muted/20 px-6 py-8 text-center">
            <div className="flex size-9 items-center justify-center rounded-lg border border-border/60 bg-background/80 text-muted-foreground">
              <GitCompareArrowsIcon aria-hidden className="size-4" />
            </div>
            <p className="text-sm font-medium text-foreground">
              {gt("No comparison group found.")}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">
                <GitBranchIcon aria-hidden />
                {gt("Base branch: {branch}", { branch: res.value.baseBranch })}
              </Badge>
            </div>

            {differentBaselines(res.value.members) && (
              <Alert variant="warning" role="status">
                <AlertTriangleIcon />
                <AlertDescription>
                  {gt("These worktrees started from different commits.")}
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-3">
              {res.value.members.map((member) => {
                const showingEvidence = evidence?.threadId === member.threadId;
                const commitLabel =
                  member.baseCommit?.slice(0, 12) ??
                  (member.repositories.length ? "" : gt("Base commit unavailable"));
                return (
                  <section
                    key={member.threadId}
                    className="space-y-3 rounded-xl border border-border/70 bg-muted/20 p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <h3 className="truncate text-sm font-semibold text-foreground">
                          {member.model}
                        </h3>
                        <p className="break-all font-mono text-xs text-muted-foreground">
                          {[member.branch, commitLabel, member.worktree]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      </div>
                      <Badge variant={memberStatusBadgeVariant(member.status)}>
                        {threadRelationshipStatusLabel(member.status, messages)}
                      </Badge>
                    </div>

                    {member.repositories.length > 0 && (
                      <div className="space-y-1 rounded-lg border border-border/50 bg-background/50 px-2.5 py-2 font-mono text-xs text-muted-foreground">
                        {member.repositories.map((repo) => (
                          <p className="break-all" key={repo.path}>
                            {repo.path} ·{" "}
                            {repo.commit?.slice(0, 12) ?? gt("Base commit unavailable")}
                          </p>
                        ))}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      {member.changedFiles !== null && (
                        <Badge variant="secondary">
                          <FileDiffIcon aria-hidden />
                          {gt("Recorded file changes: {count}", { count: member.changedFiles })}
                        </Badge>
                      )}
                      {member.verification ? (
                        <Badge
                          variant={member.verification.exitCode === 0 ? "success" : "error"}
                          className="max-w-full"
                          title={gt("{command} · exit {code}", {
                            command: member.verification.command,
                            code: member.verification.exitCode,
                          })}
                        >
                          {member.verification.exitCode === 0 ? (
                            <CheckCircle2Icon aria-hidden />
                          ) : (
                            <XCircleIcon aria-hidden />
                          )}
                          <span className="truncate font-mono">
                            {gt("{command} · exit {code}", {
                              command: member.verification.command,
                              code: member.verification.exitCode,
                            })}
                          </span>
                        </Badge>
                      ) : (
                        <Badge variant="outline">{gt("No verification recorded")}</Badge>
                      )}
                      {member.pendingBackground > 0 && (
                        <Badge variant="info">
                          <Spinner size="xs" />
                          {gt("Background tasks still active: {count} ({children} subagents)", {
                            count: member.pendingBackground,
                            children: member.pendingSubagents,
                          })}
                        </Badge>
                      )}
                      {member.needsResponse && (
                        <Badge variant="warning">{gt("Waiting for your response")}</Badge>
                      )}
                    </div>

                    {member.detail && (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {member.detail}
                      </p>
                    )}

                    {showingEvidence && (
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-background/70 p-3 font-mono text-xs leading-relaxed text-foreground select-text">
                        {detail.error ??
                          (detail.data?.item?.type === "command_execution"
                            ? (detail.data.item.output ?? gt("No output recorded."))
                            : gt("Loading…"))}
                      </pre>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/50 pt-2.5">
                      {member.verification && (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() =>
                            setEvidence((current) =>
                              current?.threadId === member.threadId
                                ? null
                                : {
                                    environmentId,
                                    threadId: member.threadId,
                                    itemId: TurnItemId.make(member.verification!.itemId),
                                    revision: member.verification!.revision,
                                  },
                            )
                          }
                        >
                          <TerminalIcon aria-hidden />
                          {gt("View verification output")}
                        </Button>
                      )}
                      {member.pullRequest && /^https?:\/\//i.test(member.pullRequest) && (
                        <Button
                          size="xs"
                          variant="ghost"
                          render={<a href={member.pullRequest} target="_blank" rel="noreferrer" />}
                        >
                          <ExternalLinkIcon aria-hidden />
                          {gt("Open pull request")}
                        </Button>
                      )}
                      {member.runId && (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            const ref = scopeThreadRef(environmentId, member.threadId);
                            useDiffPanelStore.getState().selectTurn(ref, member.runId!);
                            useRightPanelStore.getState().open(ref, "diff");
                            onOpen(member.threadId);
                          }}
                        >
                          <FileDiffIcon aria-hidden />
                          {gt("Open diff")}
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="default"
                        disabled={!member.available}
                        onClick={() => onOpen(member.threadId)}
                      >
                        {gt("Open thread")}
                      </Button>
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={() => appAtomRegistry.refresh(query)}>
          <RefreshIcon />
          {gt("Refresh")}
        </Button>
        <DialogClose render={<Button variant="outline" />}>{gt("Close")}</DialogClose>
      </DialogFooter>
    </>
  );
}
