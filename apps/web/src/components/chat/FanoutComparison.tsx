import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { TurnItemId, type EnvironmentId, type ThreadId } from "@cheche/contracts";
import { useGT, useMessages } from "gt-react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadEnvironment } from "../../state/threads";
import { scopeThreadRef } from "@cheche/client-runtime/environment";
import { useDiffPanelStore } from "../../diffPanelStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { useTurnItemDetail } from "../../state/queries";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";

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
        {gt("Compare results")}
      </Button>
      {open && (
        <DialogContent>
          <DialogTitle>{gt("Compare model results")}</DialogTitle>
          <FanoutRows
            environmentId={environmentId}
            threadId={threadId}
            onOpen={(id) => {
              setOpen(false);
              onOpen(id);
            }}
          />
        </DialogContent>
      )}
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
  if (res._tag !== "Success")
    return (
      <p role="status">
        {res._tag === "Failure" ? gt("Could not read comparison results.") : gt("Loading…")}
      </p>
    );
  if (!res.value) return <p>{gt("No comparison group found.")}</p>;
  return (
    <div className="max-h-96 space-y-3 overflow-y-auto">
      <p className="text-sm">{gt("Base branch: {branch}", { branch: res.value.baseBranch })}</p>
      {differentBaselines(res.value.members) && (
        <p role="status">{gt("These worktrees started from different commits.")}</p>
      )}
      <Button variant="ghost" size="sm" onClick={() => appAtomRegistry.refresh(query)}>
        {gt("Refresh")}
      </Button>
      {res.value.members.map((member) => (
        <section key={member.threadId} className="space-y-1 border-t py-2">
          <div className="flex justify-between gap-2">
            <strong>{member.model}</strong>
            <span>{threadRelationshipStatusLabel(member.status, messages)}</span>
          </div>
          <p className="text-xs break-all">
            {member.branch}{" "}
            {member.baseCommit?.slice(0, 12) ??
              (member.repositories.length ? "" : gt("Base commit unavailable"))}{" "}
            {member.worktree}
          </p>
          {member.repositories.map((repo) => (
            <p className="break-all text-xs" key={repo.path}>
              {repo.path} · {repo.commit?.slice(0, 12) ?? gt("Base commit unavailable")}
            </p>
          ))}
          {member.pendingBackground > 0 && (
            <p className="text-sm">
              {gt("Background tasks still active: {count} ({children} subagents)", {
                count: member.pendingBackground,
                children: member.pendingSubagents,
              })}
            </p>
          )}
          {member.needsResponse && <p className="text-sm">{gt("Waiting for your response")}</p>}
          {member.detail && <p className="text-sm">{member.detail}</p>}
          {member.changedFiles !== null && (
            <p>{gt("Recorded file changes: {count}", { count: member.changedFiles })}</p>
          )}
          <p className="break-all text-sm">
            {member.verification
              ? gt("{command} · exit {code}", {
                  command: member.verification.command,
                  code: member.verification.exitCode,
                })
              : gt("No verification recorded")}
          </p>
          {member.verification && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                setEvidence({
                  environmentId,
                  threadId: member.threadId,
                  itemId: TurnItemId.make(member.verification!.itemId),
                  revision: member.verification!.revision,
                })
              }
            >
              {gt("View verification output")}
            </Button>
          )}
          {evidence?.threadId === member.threadId && (
            <pre className="max-h-44 overflow-auto whitespace-pre-wrap">
              {detail.error ??
                (detail.data?.item?.type === "command_execution"
                  ? (detail.data.item.output ?? gt("No output recorded."))
                  : gt("Loading…"))}
            </pre>
          )}
          {member.runId && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const ref = scopeThreadRef(environmentId, member.threadId);
                useDiffPanelStore.getState().selectTurn(ref, member.runId!);
                useRightPanelStore.getState().open(ref, "diff");
                onOpen(member.threadId);
              }}
            >
              {gt("Open diff")}
            </Button>
          )}
          {member.pullRequest && /^https?:\/\//i.test(member.pullRequest) && (
            <a
              href={member.pullRequest}
              target="_blank"
              rel="noreferrer"
              className="text-sm underline"
            >
              {gt("Open pull request")}
            </a>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={!member.available}
            onClick={() => onOpen(member.threadId)}
          >
            {gt("Open thread")}
          </Button>
        </section>
      ))}
    </div>
  );
}
