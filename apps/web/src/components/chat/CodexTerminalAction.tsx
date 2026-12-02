import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import type { ScopedThreadRef } from "@cheche/contracts";
import { squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import { useEnvironmentProviders } from "../../state/environments";
import { useServerConfigs, useThreadShell } from "../../state/entities";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";

export function CodexTerminalAction({ source }: { source: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useThreadShell(source);
  const config = useServerConfigs().get(source.environmentId);
  const allowed = useAtomValue(
    terminalEnvironment.forkCodexTerminal.permissionAtom(source.environmentId),
  );

  const [open, setOpen] = useState(false);

  const provider = useEnvironmentProviders()
    .get(source.environmentId)
    ?.find((p) => p.instanceId === shell?.providerInstanceId);
  if (
    !allowed ||
    !config?.environment.capabilities.codexTerminalFork ||
    provider?.driver !== "codex" ||
    !shell?.latestRun?.runId
  )
    return null;
  const runId = shell.latestRun.runId;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        {gt("Continue in terminal")}
      </Button>
      {open && (
        <DialogContent>
          <DialogTitle>{gt("Open an independent Codex copy")}</DialogTitle>
          <ForkDetails source={source} runId={runId} close={() => setOpen(false)} />
        </DialogContent>
      )}
    </Dialog>
  );
}

function ForkDetails({
  source,
  runId,
  close,
}: {
  source: ScopedThreadRef;
  runId: string;
  close: () => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fork = useAtomCommand(terminalEnvironment.forkCodexTerminal);
  const info = useAtomValue(
    terminalEnvironment.inspectCodexFork({
      environmentId: source.environmentId,
      input: { threadId: source.threadId, runId },
    }),
  );
  if (info._tag !== "Success")
    return (
      <p>{info._tag === "Failure" ? gt("Could not read the fork boundary.") : gt("Loading…")}</p>
    );
  return (
    <>
      {info.value.reason && <p>{info.value.reason}</p>}
      <p className="break-all text-sm">
        {info.value.account} · {info.value.cwd}
      </p>
      <Button
        disabled={busy || !info.value.available}
        onClick={() =>
          void (async () => {
            setBusy(true);
            try {
              const r = await fork({
                environmentId: source.environmentId,
                input: { threadId: source.threadId, runId },
              });
              if (r._tag === "Failure") {
                setError(String(squashAtomCommandFailure(r)));
                return;
              }
              useTerminalUiStateStore
                .getState()
                .ensureTerminal(source, r.value.terminalId, { open: true, active: true });
              close();
            } finally {
              setBusy(false);
            }
          })()
        }
      >
        {gt("Open terminal copy")}
      </Button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
