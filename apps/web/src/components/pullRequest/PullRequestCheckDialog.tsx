import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, PullRequestCheck, PullRequestRef } from "@cheche/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@cheche/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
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
  DialogTrigger,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { readableFailure } from "./pullRequestDetail.logic";

interface CheckTarget {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly check: PullRequestCheck;
  readonly logs: boolean;
  readonly rerun: boolean;
}

export function PullRequestCheckDialog(props: CheckTarget & { readonly onRefresh: () => void }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const writable = useAtomValue(
    pullRequestEnvironment.rerunChecks.permissionAtom(props.environmentId),
  );
  const canRerun = writable && props.rerun && props.check.status !== "pending";
  if (props.check.placeholder || (!props.logs && !canRerun)) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={<Button size="xs" variant="ghost" />}
        aria-label={
          props.logs
            ? gt`View logs for ${{ name: props.check.name }}`
            : gt`Re-run ${{ name: props.check.name }}`
        }
      >
        {props.logs ? gt`Logs` : gt`Re-run…`}
      </DialogTrigger>
      <DialogPopup className="max-w-3xl" showCloseButton={false}>
        <CheckDetails {...props} rerun={canRerun} onClose={() => setOpen(false)} />
      </DialogPopup>
    </Dialog>
  );
}

function CheckDetails({
  environmentId,
  reference,
  check,
  logs,
  rerun,
  onRefresh,
  onClose,
}: CheckTarget & { readonly onRefresh: () => void; readonly onClose: () => void }) {
  const gt = useGT();
  const target = { environmentId, input: { ...reference, check: check.name } };
  const query = useEnvironmentQuery(
    logs ? pullRequestEnvironment.checkLogs(target) : null,
    useMessages(),
  );
  const run = useAtomCommand(pullRequestEnvironment.rerunChecks, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (pending || !rerun) return;
    setPending(true);
    setError(null);
    const result = await run(target);
    setPending(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        setError(
          readableFailure(squashAtomCommandFailure(result), gt`Could not re-run this check.`),
        );
      }
      return;
    }
    const failures = result.value.filter((entry) => !entry.rerun);
    const failed = failures.map((entry) => entry.detail ?? entry.name).join("\n");
    if (!result.value.some((entry) => entry.rerun)) {
      setError(failed || gt`No checks were re-run.`);
      return;
    }
    toastManager.add(
      failures.length
        ? { type: "warning", title: gt`Some checks could not be re-run`, description: failed }
        : { type: "success", title: gt`Re-run requested for ${{ name: check.name }}` },
    );
    onClose();
    onRefresh();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{check.name}</DialogTitle>
        {rerun ? (
          <DialogDescription>
            <T>Re-running starts all checks with this name on the latest revision.</T>
          </DialogDescription>
        ) : null}
      </DialogHeader>
      {logs || error ? (
        <DialogPanel>
          {query.error ? (
            <p role="alert" className="text-sm text-destructive">
              {query.error}
            </p>
          ) : null}
          {logs && !query.data && !query.error ? (
            <p role="status">
              <T>Loading check logs…</T>
            </p>
          ) : null}
          {query.data?.length === 0 ? (
            <p>
              <T>No logs available.</T>
            </p>
          ) : null}
          {query.data?.map((entry, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- The host can report several steps with the same name and URL.
            <section key={`${index}:${entry.name}`} className="space-y-2">
              {entry.truncated ? (
                <p className="text-xs text-muted-foreground">
                  <T>Only the end of this log is shown.</T>
                </p>
              ) : null}
              {entry.detail ? <p className="text-sm wrap-anywhere">{entry.detail}</p> : null}
              {entry.log ? (
                <pre
                  className="max-h-[55dvh] overflow-auto rounded-md bg-muted/50 p-3 font-mono text-xs leading-relaxed select-text"
                  tabIndex={0}
                >
                  {entry.log}
                </pre>
              ) : !entry.detail ? (
                <p>
                  <T>No logs available.</T>
                </p>
              ) : null}
            </section>
          ))}
          {error ? (
            <p role="alert" className="whitespace-pre-wrap text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </DialogPanel>
      ) : null}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>
          <T>Close</T>
        </DialogClose>
        {logs ? (
          <Button size="sm" variant="outline" disabled={query.isPending} onClick={query.refresh}>
            <T>Refresh logs</T>
          </Button>
        ) : null}
        {rerun ? (
          <Button size="sm" disabled={pending} onClick={() => void submit()}>
            {pending ? gt`Requesting re-run…` : gt`Re-run check`}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}
