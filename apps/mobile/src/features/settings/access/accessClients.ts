import { useAtomValue } from "@effect/atom-react";
import {
  type AccessClientRow,
  type AccessEnvironment,
  buildAccessClientRows,
  createAccessEnvironmentsAtom,
  type DeviceRevocation,
  deviceRevocationFailure,
  hasOpenAccessLinks,
  otherClientsRevocationCopy,
  otherClientsRevocationFailure,
  refreshAccessEnvironment,
  revokeDevice,
  revokeOnEnvironments,
  waitingDevicesNote,
} from "@cheche/client-runtime/access-matrix";
import { toServerClock } from "@cheche/client-runtime/clock";
import { forgetEndedPairingLinks } from "@cheche/client-runtime/created-pairing-links";
import { ManagedRelay } from "@cheche/client-runtime/relay";
import { runAtomCommand } from "@cheche/client-runtime/state/runtime";
import { AuthAccessWriteScope, type EnvironmentId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { getMessages, msg, useMessages } from "gt-react-native";
import { useEffect } from "react";

import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { useNowMinuteMs } from "../../../lib/clock";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { environmentPresentations } from "../../../state/presentation";
import { environmentSession, readEnvironmentScope } from "../../../state/session";
import { connectDeviceApprovalPrompts } from "../../connection/connectDeviceApproval";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

export const CLIENT_ICONS: Record<AccessClientRow["deviceType"], AppSymbolName> = {
  desktop: "desktopcomputer",
  mobile: "iphone",
  tablet: "iphone",
  bot: "terminal",
  unknown: "globe",
};

/** This client's device key thumbprint, which an environment knows it by; null while unknown. */
export const deviceKeyAtom = connectionAtomRuntime
  .atom(
    Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(null),
          onSome: (signer): Effect.Effect<string | null, unknown> => signer.thumbprint,
        }),
      ),
      Effect.orElseSucceed(() => null),
    ),
  )
  .pipe(Atom.map((result) => AsyncResult.getOrElse(result, () => null)));

const accessReads = {
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
};

export const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  ...accessReads,
});

/** The clients of the environments the Settings filter shows, or of `everywhere`, as one list. */
export function useAccessClients(everywhere = false) {
  const messages = useMessages();
  const { selectedIds } = useSettingsEnvironmentFilter();
  const all = useAtomValue(accessEnvironmentsAtom);
  const environments =
    everywhere || selectedIds === null
      ? all
      : all.filter(({ environmentId }) => selectedIds.has(environmentId));
  const deviceKey = useAtomValue(deviceKeyAtom);
  const minuteMs = useNowMinuteMs();
  const linksOpen = hasOpenAccessLinks(environments);
  const secondMs = useVisibleSecondClock(linksOpen);
  const nowMs = linksOpen ? secondMs : minuteMs;
  useForgetEndedPairingLinks(nowMs);
  return {
    environments,
    deviceKey,
    nowMs,
    rows: buildAccessClientRows(environments, deviceKey, nowMs, messages),
  };
}

/** Drops the codes of links made here that were used, revoked or have expired. */
export function useForgetEndedPairingLinks(nowMs: number) {
  const environments = useAtomValue(accessEnvironmentsAtom);
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- the server ends a link, and its code must then leave memory
  useEffect(() => {
    forgetEndedPairingLinks(appAtomRegistry, (environmentId) => {
      const readable = environments.some(
        (environment) =>
          environment.environmentId === environmentId && environment.read === "ready",
      );
      const event = readable
        ? AsyncResult.getOrElse(
            appAtomRegistry.get(authEnvironment.accessChanges({ environmentId, input: null })),
            () => null,
          )
        : null;
      return {
        snapshot: event?.type === "snapshot" ? event.payload : null,
        serverNowMs: toServerClock(environmentId, nowMs),
      };
    });
  }, [environments, nowMs]);
}

export const refreshAccess = (environmentId: EnvironmentId) =>
  refreshAccessEnvironment(appAtomRegistry, accessReads, environmentId);

const revokeChecks = {
  isConnected: (environmentId: EnvironmentId) =>
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.connection
      .phase === "connected",
  canWrite: (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthAccessWriteScope),
};

/** Revokes a device on `environments`, then offers to try again only where that failed. */
export async function runDeviceRevoke(
  revocation: DeviceRevocation,
  environments: ReadonlyArray<AccessEnvironment>,
  done: () => void,
): Promise<void> {
  const outcome = await revokeDevice(revocation, environments, {
    ...revokeChecks,
    revoke: (environmentId, proofKeyThumbprint) =>
      runAtomCommand(
        appAtomRegistry,
        authEnvironment.revokeConnectDevice,
        { environmentId, input: { proofKeyThumbprint } },
        { reportFailure: false },
      ),
  });
  const m = await getMessages();
  const failure = deviceRevocationFailure(outcome, revocation.name, m);
  if (failure === null) {
    done();
    return;
  }
  Dialog.alert(failure.title, failure.message, [
    { text: m(msg("Close")), style: "cancel" },
    {
      text: m(msg("Try again")),
      onPress: () =>
        void runDeviceRevoke(
          revocation,
          outcome.failed.map(({ environment }) => environment),
          done,
        ),
    },
  ]);
}

/** Asks, then signs every other client out of `environments`; what fails can be tried again. */
export async function confirmRevokeOthers(
  environments: ReadonlyArray<AccessEnvironment>,
  onBusy: (busy: boolean) => void,
): Promise<void> {
  const m = await getMessages();
  const run = async (targets: ReadonlyArray<AccessEnvironment>): Promise<void> => {
    onBusy(true);
    const outcome = await revokeOnEnvironments(targets, {
      ...revokeChecks,
      revoke: (environmentId) =>
        runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokeOtherClients,
          { environmentId, input: null },
          { reportFailure: false },
        ),
    });
    onBusy(false);
    const failure = otherClientsRevocationFailure(outcome, m);
    if (failure === null) return;
    Dialog.alert(failure.title, failure.message, [
      { text: m(msg("Close")), style: "cancel" },
      {
        text: m(msg("Try again")),
        onPress: () => void run(outcome.failed.map(({ environment }) => environment)),
      },
    ]);
  };
  await Dialog.confirm({
    ...otherClientsRevocationCopy(environments, m),
    confirmText: m(msg("Sign out")),
    destructive: true,
    onConfirm: () => void run(environments),
  });
}

/** Asks about a device that waits for approval, or says why it can't be answered here. */
export async function reviewAccessRequest({ name, link, places }: AccessClientRow): Promise<void> {
  const environment = places[0]?.environment;
  if (link === null || environment === undefined) return;
  const { environmentId, label } = environment;
  const m = await getMessages();
  const note = waitingDevicesNote(environment);
  if (note !== null) {
    const code = link.connectDeviceRequest?.verificationCode ?? "";
    Dialog.alert(name, [m(msg`Code ${{ code }}`), m(note)].join("\n\n"));
    return;
  }
  const event = AsyncResult.getOrElse(
    appAtomRegistry.get(authEnvironment.accessChanges({ environmentId, input: null })),
    () => null,
  );
  const prompt = connectDeviceApprovalPrompts({
    environmentLabel: label,
    pairingLinks: event?.type === "snapshot" ? event.payload.pairingLinks : [],
    shownIds: new Set(),
  }).find(({ pairingLinkId }) => pairingLinkId === link.id);
  if (prompt === undefined) return;
  const respond = (action: () => Promise<"done" | "failed" | "gone">, failureTitle: string) => () =>
    void action().then((outcome) => {
      if (outcome === "done") return;
      if (outcome === "gone") {
        Dialog.alert(
          m(msg("Request no longer waiting")),
          m(msg("It expired or was answered elsewhere.")),
        );
        return;
      }
      Dialog.alert(failureTitle, m(msg("The request is still waiting. Try again.")));
    });
  // Direct alert fallback while ConnectDeviceApprovalCoordinator does not export its shared queue.
  Dialog.alert(prompt.title, prompt.message, [
    { text: m(msg("Close")), style: "cancel" },
    {
      text: m(msg("Deny")),
      onPress: respond(
        () =>
          runAtomCommand(
            appAtomRegistry,
            authEnvironment.revokePairingLink,
            { environmentId, input: { id: prompt.pairingLinkId } },
            { reportFailure: false },
          ).then((result) =>
            result._tag !== "Success" ? "failed" : result.value.revoked ? "done" : "gone",
          ),
        m(msg("Could not deny the device")),
      ),
    },
    {
      text: m(msg("Approve")),
      onPress: respond(
        () =>
          runAtomCommand(
            appAtomRegistry,
            authEnvironment.approveConnectDevice,
            { environmentId, input: { pairingLinkId: prompt.pairingLinkId } },
            { reportFailure: false },
          ).then((result) =>
            result._tag !== "Success" ? "failed" : result.value.approved ? "done" : "gone",
          ),
        m(msg("Could not approve the device")),
      ),
    },
  ]);
}
