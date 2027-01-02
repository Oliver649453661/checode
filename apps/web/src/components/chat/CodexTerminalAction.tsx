import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT } from "gt-react";
import { environmentThreadDetails } from "../../state/threads";
import type { ScopedThreadRef, ServerProvider } from "@cheche/contracts";
import { squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import { CircleAlertIcon, FolderIcon, TerminalIcon } from "lucide-react";
import { useEnvironmentProviders } from "../../state/environments";
import { useServerConfigs, useThreadShell } from "../../state/entities";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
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
import { Spinner } from "../ui/spinner";

function formatForkReason(reason: string, gt: ReturnType<typeof useGT>): string {
  switch (reason) {
    case "This thread cannot launch a native terminal.":
      return gt`This thread cannot launch a native terminal.`;
    case "This Codex run has no forkable completed boundary.":
      return gt`This Codex run has no forkable completed boundary.`;
    case "Select the original existing Codex CLI instance to continue in a terminal.":
      return gt`Select the original existing Codex CLI instance to continue in a terminal.`;
    case "The original working directory is unavailable.":
      return gt`The original working directory is unavailable.`;
    case "Finish the pending turn or approval before continuing in a terminal.":
      return gt`Finish the pending turn or approval before continuing in a terminal.`;
    case "Codex did not record a native turn boundary for this run.":
      return gt`Codex did not record a native turn boundary for this run.`;
    case "The previous fork has no confirmed result.":
      return gt`The previous fork has no confirmed result.`;
    case "Recheck the native session before creating a copy.":
      return gt`Recheck the native session before creating a copy.`;
    case "The copy is saved. Retry to reopen its terminal.":
      return gt`The copy is saved. Retry to reopen its terminal.`;
    default:
      return reason;
  }
}

export function CodexTerminalAction({ source }: { source: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useThreadShell(source);
  const config = useServerConfigs().get(source.environmentId);
  const allowed = useAtomValue(
    terminalEnvironment.forkCodexTerminal.permissionAtom(source.environmentId),
  );

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const providers = useEnvironmentProviders().get(source.environmentId);
  const provider = providers?.find((p) => p.instanceId === shell?.providerInstanceId);
  if (
    !allowed ||
    !config?.environment.capabilities.codexTerminalFork ||
    provider?.driver !== "codex" ||
    !shell?.latestRun?.runId
  )
    return null;
  const runId = shell.latestRun.runId;
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!busy) setOpen(nextOpen);
      }}
    >
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <TerminalIcon aria-hidden className="size-3.5" />
        {gt`Continue in terminal`}
      </Button>
      <DialogPopup className="max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <div className="flex size-9 items-center justify-center rounded-lg border border-border/70 bg-muted/60">
            <TerminalIcon aria-hidden className="size-4.5 text-muted-foreground" />
          </div>
          <DialogTitle>{gt`Open an independent Codex copy`}</DialogTitle>
          <DialogDescription>
            {gt`Forks this conversation at the latest completed turn and resumes it in a new terminal session.`}
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <ForkDetails
            source={source}
            runId={runId}
            providers={providers}
            busy={busy}
            setBusy={setBusy}
            close={() => setOpen(false)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function ForkDetails({
  source,
  runId,
  providers,
  busy,
  setBusy,
  close,
}: {
  source: ScopedThreadRef;
  runId: string;
  providers: ReadonlyArray<ServerProvider> | undefined;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  close: () => void;
}) {
  const gt = useGT();
  const [error, setError] = useState("");
  const fork = useAtomCommand(terminalEnvironment.forkCodexTerminal);
  const queued = useAtomValue(
    environmentThreadDetails.queueWorkflowAtom(source),
    (workflow) => workflow?.queuedRuns.length ?? null,
  );
  const info = useAtomValue(
    terminalEnvironment.inspectCodexFork({
      environmentId: source.environmentId,
      input: { threadId: source.threadId, runId },
    }),
  );

  const available = info._tag === "Success" && info.value.available;
  const accountLabel =
    info._tag === "Success" && info.value.account
      ? (providers?.find((p) => p.instanceId === info.value.account)?.displayName ??
        info.value.account)
      : null;
  const cwd = info._tag === "Success" ? info.value.cwd : null;
  const hasMetadata = Boolean(accountLabel || cwd);

  function handleOpenTerminal() {
    setBusy(true);
    setError("");
    return fork({
      environmentId: source.environmentId,
      input: { threadId: source.threadId, runId },
    })
      .then((r) => {
        if (r._tag === "Failure") {
          const failure = squashAtomCommandFailure(r);
          setError(
            formatForkReason(failure instanceof Error ? failure.message : String(failure), gt),
          );
          return;
        }
        useTerminalUiStateStore
          .getState()
          .ensureTerminal(source, r.value.terminalId, { open: true, active: true });
        close();
      })
      .finally(() => {
        setBusy(false);
      });
  }

  return (
    <>
      <DialogPanel scrollFade={false}>
        {info._tag === "Initial" ? (
          <div className="flex items-center gap-2.5 py-1 text-sm text-muted-foreground">
            <Spinner size="sm" />
            <span>{gt`Loading…`}</span>
          </div>
        ) : info._tag === "Failure" ? (
          <Alert variant="error">
            <CircleAlertIcon />
            <AlertTitle>{gt`Could not read the fork boundary.`}</AlertTitle>
          </Alert>
        ) : (
          <div className="space-y-3">
            {info.value.reason && (
              <Alert variant="warning">
                <CircleAlertIcon />
                <AlertDescription>{formatForkReason(info.value.reason, gt)}</AlertDescription>
              </Alert>
            )}
            {queued !== 0 ? (
              <Alert variant="warning">
                <CircleAlertIcon />
                <AlertTitle>
                  <T>Queued messages stay in this chat</T>
                </AlertTitle>
                <AlertDescription>
                  {queued === null
                    ? gt`The queue could not be checked. Any queued messages may still run here and will not appear in the terminal copy.`
                    : gt`${plural(
                        { count: queued },
                        {
                          one: part`${{ count: queued }} queued message may still run here. It will not appear in the terminal copy.`,
                          other: part`${{ count: queued }} queued messages may still run here. They will not appear in the terminal copy.`,
                        },
                      )}`}
                </AlertDescription>
              </Alert>
            ) : null}
            {hasMetadata && (
              <dl className="space-y-2.5 rounded-xl border border-border/70 bg-muted/35 p-3.5 text-sm">
                {accountLabel && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="shrink-0 text-xs font-medium text-muted-foreground">
                      {gt`Codex instance`}
                    </dt>
                    <dd className="min-w-0 truncate font-medium text-foreground">{accountLabel}</dd>
                  </div>
                )}
                {cwd && (
                  <div className="space-y-1">
                    <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                      <FolderIcon aria-hidden className="size-3.5 shrink-0" />
                      {gt`Working directory`}
                    </dt>
                    <dd className="break-all font-mono text-xs leading-relaxed text-foreground select-text">
                      {cwd}
                    </dd>
                  </div>
                )}
              </dl>
            )}
            {error && (
              <Alert variant="error">
                <CircleAlertIcon />
                <AlertDescription className="break-words">{error}</AlertDescription>
              </Alert>
            )}
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" disabled={busy} />}>
          {available ? gt`Cancel` : gt`Close`}
        </DialogClose>
        <DialogAction disabled={busy || !available} onClick={() => void handleOpenTerminal()}>
          {busy ? <Spinner /> : <TerminalIcon aria-hidden />}
          {queued === 0 ? gt`Open terminal copy` : gt`Open without queued messages`}
        </DialogAction>
      </DialogFooter>
    </>
  );
}
