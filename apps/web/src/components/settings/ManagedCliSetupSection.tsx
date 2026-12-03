import type {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
} from "@cheche/contracts";
import { settlePromise } from "@cheche/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";

interface ManagedCliSetupSectionProps {
  readonly cliLabel: string;
  readonly driver: ProviderDriverKind;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly readOnly: boolean;
  readonly onEnable?: () => void;
}

export function ManagedCliSetupSection(props: ManagedCliSetupSectionProps) {
  const gt = useGT();
  return (
    <section
      aria-label={props.cliLabel}
      className="@container/setup divide-y divide-border/50 text-xs [&_[data-slot=settings-row]]:rounded-none"
    >
      {props.readOnly ? (
        <SettingsRow title={props.cliLabel} description={gt("Provider setup is read-only.")} />
      ) : (
        <ManagedCliInstallActions {...props} />
      )}
      {!props.readOnly && props.provider?.setup?.canAuthenticate ? (
        <ProviderAuthenticationSection
          key={`${props.environmentId}:${props.instanceId}`}
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          instanceId={props.instanceId}
          provider={props.provider}
          readOnly={props.readOnly}
        />
      ) : null}
    </section>
  );
}

function ManagedCliInstallActions({
  cliLabel,
  driver,
  environmentId,
  environmentLabel,
  instanceId,
  provider,
}: ManagedCliSetupSectionProps) {
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerInstallState(target), useMessages());
  const state = query.data;
  const start = useAtomCommand(serverEnvironment.startProviderInstall);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderInstall);
  const remove = useAtomCommand(serverEnvironment.removeProviderInstallation);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<unknown>) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    await settlePromise(action);
    submitting.current = false;
    setBusy(false);
  }

  const active =
    state?.phase === "downloading" || state?.phase === "extracting" || state?.phase === "verifying";
  const usingExistingCli =
    !state?.installedVersion &&
    Boolean(state?.source === "local" || (provider?.installed && provider.version !== null));
  const hasManagedUpdate =
    Boolean(state?.installedVersion) &&
    Boolean(state?.version) &&
    state?.version !== state?.installedVersion;
  const mirrorHint =
    driver === "kiro" || driver === "pi" || driver === "muse" || driver === "fx"
      ? gt("Set {variable} on the environment to use a release mirror.", {
          variable:
            driver === "kiro"
              ? "CHECODE_KIRO_RELEASE_BASE"
              : driver === "pi"
                ? "CHECODE_PI_RELEASE_BASE"
                : driver === "muse"
                  ? "CHECODE_MUSE_RELEASE_BASE"
                  : "CHECODE_FX_RELEASE_BASE",
        })
      : gt(
          "Supports custom mirrors via CHECODE_NPM_REGISTRY or NPM_CONFIG_REGISTRY for restricted networks.",
        );

  const status =
    query.error ??
    (state?.phase === "failed"
      ? (state.message ?? gt("CLI download failed. Check network or mirror settings and retry."))
      : state?.phase === "downloading"
        ? state.totalBytes
          ? gt("Downloading {downloaded} of {total} MB…", {
              downloaded: (state.downloadedBytes / 1_000_000).toFixed(1),
              total: (state.totalBytes / 1_000_000).toFixed(1),
            })
          : gt("Downloading ({downloaded} MB)…", {
              downloaded: (state.downloadedBytes / 1_000_000).toFixed(1),
            })
        : state?.phase === "extracting"
          ? gt("Extracting CLI runtime…")
          : state?.phase === "verifying"
            ? gt("Verifying archive checksum…")
            : state?.installedVersion
              ? hasManagedUpdate && state.version
                ? gt("Managed CLI v{version} ready · v{latest} available", {
                    version: state.installedVersion,
                    latest: state.version,
                  })
                : gt("Managed CLI v{version} ready", { version: state.installedVersion })
              : usingExistingCli
                ? gt("Detected local CLI{version}", {
                    version: provider?.version ? ` (v${provider.version})` : "",
                  })
                : gt("CLI not installed yet."));

  async function removeRuntime() {
    if (
      await ensureLocalApi().dialogs.confirm(
        gt(
          "Remove managed {cli} runtime from {environment}? Account profiles and sign-ins are kept.",
          {
            cli: cliLabel,
            environment: environmentLabel,
          },
        ),
      )
    ) {
      await run(() => remove(target));
    }
  }

  return (
    <SettingsRow
      title={cliLabel}
      description={
        state?.installDirectory ? (
          <div className="space-y-1">
            <code className="select-text break-all">{state.installDirectory}</code>
            {state.phase === "failed" || (!state.installedVersion && !usingExistingCli) ? (
              <p className="text-muted-foreground">{mirrorHint}</p>
            ) : null}
          </div>
        ) : (
          mirrorHint
        )
      }
      status={
        <span role="status" className="text-muted-foreground">
          {status}
        </span>
      }
      control={
        <div className="flex flex-wrap items-center gap-2">
          {active && state.operationId ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                const opId = state.operationId;
                if (opId)
                  void run(() =>
                    cancel({ environmentId, input: { instanceId, operationId: opId } }),
                  );
              }}
            >
              <T>Cancel download</T>
            </Button>
          ) : state?.canRemove ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !!query.error}
                onClick={() => void run(() => start(target))}
              >
                {hasManagedUpdate && state.version ? (
                  gt("Update to v{version}", { version: state.version })
                ) : (
                  <T>Check & update CLI</T>
                )}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !!query.error}
                onClick={() => void removeRuntime()}
              >
                <T>Remove runtime</T>
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !state || !!query.error}
              onClick={() => void run(() => start(target))}
            >
              {usingExistingCli ? <T>Download managed CLI</T> : <T>Download & install CLI</T>}
            </Button>
          )}
        </div>
      }
    />
  );
}
