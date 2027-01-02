import { scopedProjectKey } from "@cheche/client-runtime/environment";
import { usesChatGptSharing } from "@cheche/shared/usageLimits";
import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import {
  readRelayClientInstallDialogState,
  subscribeRelayClientInstallDialog,
} from "~/cloud/relayClientInstallDialog";
import {
  LAST_USED_PROJECT_STORAGE_KEY,
  lastUsedProjectKeySchema,
  readLastUsedProjectKey,
  useHandleNewThread,
} from "~/hooks/useHandleNewThread";
import { writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { useClientSettings } from "~/hooks/useSettings";
import { getDesktopSnapShotBridge } from "~/lib/desktopSnapShot";
import { environmentPresentations } from "~/state/presentation";
import { threadHandoffDialog } from "~/state/threadHandoff";
import { threadWorkspaceDialogAtom } from "~/state/threadWorkspace";
import { closeAllThreadPopouts, useThreadPopoutStore } from "~/threadPopoutStore";
import {
  readWorktreeLayoutApprovalState,
  subscribeWorktreeLayoutApprovalHost,
} from "~/worktreeLayoutApproval";
import { useAddProjectToMachineRequest } from "./addProjectToMachineDialogStore";
import { guestShareDialog } from "./chat/guestShareDialogState";
import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { readPromptQueue, subscribePromptQueue } from "./desktop/sshPasswordPromptQueue";
import { DialogWindow } from "./DialogWindow";
import { mcpAppDialogRequestAtom } from "./mcp/useInAnotherAppDialogStore";
import { useThemeEditorStore } from "./settings/themeEditorStore";

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);
const LazyUseInAnotherAppDialog = lazy(() =>
  import("./mcp/UseInAnotherAppDialog").then((module) => ({
    default: module.UseInAnotherAppDialog,
  })),
);
const LazyConnectOnboardingDialog = lazy(() =>
  import("./cloud/ConnectOnboardingDialog").then((module) => ({
    default: module.ConnectOnboardingDialog,
  })),
);
const LazyAddProjectToMachineDialog = lazy(() =>
  import("./AddProjectToMachineDialog").then((module) => ({
    default: module.AddProjectToMachineDialog,
  })),
);
const LazyThreadHandoffDialogHost = lazy(() =>
  import("./chat/ThreadHandoffDialog").then((module) => ({
    default: module.ThreadHandoffDialogHost,
  })),
);
const LazyThreadPopoutHost = lazy(() =>
  import("./ThreadPopoutHost").then((module) => ({ default: module.ThreadPopoutHost })),
);
const LazyGuestShareDialogHost = lazy(() =>
  import("./chat/GuestShareControls").then((module) => ({
    default: module.GuestShareDialogHost,
  })),
);
const LazyThreadWorkspaceDialogHost = lazy(() =>
  import("./chat/ThreadWorkspaceDialog").then((module) => ({
    default: module.ThreadWorkspaceDialogHost,
  })),
);
const LazyWorktreeLayoutApprovalDialogHost = lazy(() =>
  import("./WorktreeLayoutApprovalDialogHost").then((module) => ({
    default: module.WorktreeLayoutApprovalDialogHost,
  })),
);
const LazyRelayClientInstallDialog = lazy(() =>
  import("./cloud/RelayClientInstallDialog").then((module) => ({
    default: module.RelayClientInstallDialog,
  })),
);
const LazySshPasswordPromptDialog = lazy(() =>
  import("./desktop/SshPasswordPromptDialog").then((module) => ({
    default: module.SshPasswordPromptDialog,
  })),
);
const LazyThemeEditorHost = lazy(() =>
  import("./settings/ThemeEditorHost").then((module) => ({ default: module.ThemeEditorHost })),
);
const LazyConnectDeviceApprovalCoordinator = lazy(() =>
  import("./ConnectDeviceApprovalCoordinator").then((module) => ({
    default: module.ConnectDeviceApprovalCoordinator,
  })),
);
const LazyChatGptWelcomeCoordinator = lazy(() =>
  import("./settings/ChatGptWelcomeCoordinator").then((module) => ({
    default: module.ChatGptWelcomeCoordinator,
  })),
);
const LazySnapShotCoordinator = lazy(() =>
  import("./desktop/SnapShotCoordinator").then((module) => ({
    default: module.SnapShotCoordinator,
  })),
);

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <DialogWindow onWindowClosed={() => finishCustomSnooze(null)}>
      <Suspense fallback={null}>
        <LazyCustomSnoozeDialog />
      </Suspense>
    </DialogWindow>
  );
}

/** Hosted once at the root, so Cmd-K and Settings can open it from anywhere. */
export function UseInAnotherAppDialogHost() {
  const request = useAtomValue(mcpAppDialogRequestAtom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyUseInAnotherAppDialog requested={request.environmentId} />
    </Suspense>
  );
}

/** Keeps @clerk/react out of the initial boot bundle when cloud config is disabled. */
export function ConnectOnboardingDialogHost() {
  if (!hasCloudPublicConfig()) return null;
  return (
    <Suspense fallback={null}>
      <LazyConnectOnboardingDialog />
    </Suspense>
  );
}

export function AddProjectToMachineDialogHost() {
  const request = useAddProjectToMachineRequest((state) => state.request);
  const session = useAddProjectToMachineRequest((state) => state.session);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <LazyAddProjectToMachineDialog key={session} request={request} />
    </Suspense>
  );
}

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadHandoffDialogHost />
    </Suspense>
  );
}

export function ThreadPopoutHost() {
  const hasPopouts = useThreadPopoutStore((state) => state.popouts.length > 0);
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- closes the native windows when a route without the app shell, such as /connect, unmounts this host
  useEffect(() => closeAllThreadPopouts, []);
  if (!hasPopouts) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadPopoutHost />
    </Suspense>
  );
}

export function GuestShareDialogHost() {
  const request = useAtomValue(guestShareDialog.atom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyGuestShareDialogHost />
    </Suspense>
  );
}

export function ThreadWorkspaceDialogHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadWorkspaceDialogHost />
    </Suspense>
  );
}

export function WorktreeLayoutApprovalDialogHost() {
  const { request, open } = useSyncExternalStore(
    subscribeWorktreeLayoutApprovalHost,
    readWorktreeLayoutApprovalState,
    readWorktreeLayoutApprovalState,
  );
  if (request === null && !open) return null;
  return (
    <Suspense fallback={null}>
      <LazyWorktreeLayoutApprovalDialogHost />
    </Suspense>
  );
}

export function RelayClientInstallDialog() {
  const state = useSyncExternalStore(
    subscribeRelayClientInstallDialog,
    readRelayClientInstallDialogState,
    readRelayClientInstallDialogState,
  );
  if (state.status === "idle") return null;
  return (
    <Suspense fallback={null}>
      <LazyRelayClientInstallDialog />
    </Suspense>
  );
}

export function SshPasswordPromptDialog() {
  const queue = useSyncExternalStore(subscribePromptQueue, readPromptQueue, readPromptQueue);
  if (queue.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <LazySshPasswordPromptDialog />
    </Suspense>
  );
}

export function ThemeEditorHost() {
  const hasSession = useThemeEditorStore((store) => store.session !== null);
  if (!hasSession) return null;
  return (
    <Suspense fallback={null}>
      <LazyThemeEditorHost />
    </Suspense>
  );
}

export function ConnectDeviceApprovalCoordinator() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  let hasConnectedServer = false;
  for (const presentation of presentations.values()) {
    if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
      hasConnectedServer = true;
      break;
    }
  }
  if (!hasConnectedServer) return null;
  return (
    <Suspense fallback={null}>
      <LazyConnectDeviceApprovalCoordinator />
    </Suspense>
  );
}

const CHATGPT_WELCOME_STORAGE_KEY = "che:chatgpt-sharing-welcome:v1";
let cachedChatGptWelcomeRaw: string | null = null;
let cachedChatGptWelcomeKeys: ReadonlySet<string> = new Set();

function readAcknowledgedChatGptProfiles(): ReadonlySet<string> {
  try {
    const raw = localStorage.getItem(CHATGPT_WELCOME_STORAGE_KEY);
    if (raw === cachedChatGptWelcomeRaw) return cachedChatGptWelcomeKeys;
    const value: unknown = JSON.parse(raw ?? "[]");
    cachedChatGptWelcomeRaw = raw;
    cachedChatGptWelcomeKeys = Array.isArray(value)
      ? new Set(value.filter((entry): entry is string => typeof entry === "string"))
      : new Set();
    return cachedChatGptWelcomeKeys;
  } catch {
    return cachedChatGptWelcomeKeys;
  }
}

export function ChatGptWelcomeCoordinator() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  let acknowledged: ReadonlySet<string> | null = null;
  let needsWelcome = false;
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    const providers = providersByEnvironment.get(environmentId);
    if (!providers) continue;
    for (const provider of providers) {
      if (!usesChatGptSharing(provider)) continue;
      if (acknowledged === null) acknowledged = readAcknowledgedChatGptProfiles();
      const key = JSON.stringify([
        environmentId,
        provider.instanceId,
        provider.auth.profileId ?? provider.auth.email ?? "default",
      ]);
      if (!acknowledged.has(key)) {
        needsWelcome = true;
        break;
      }
    }
    if (needsWelcome) break;
  }
  if (!needsWelcome) return null;
  return (
    <Suspense fallback={null}>
      <LazyChatGptWelcomeCoordinator />
    </Suspense>
  );
}

export function SnapShotCoordinatorHost() {
  const context = useHandleNewThread();
  const currentProject = context.activeThread ?? context.activeDraftThread;
  const currentProjectKey = currentProject
    ? scopedProjectKey({
        environmentId: currentProject.environmentId,
        projectId: currentProject.projectId,
      })
    : null;
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Persist route changes without overwriting project choices from other tabs.
  useEffect(() => {
    if (currentProjectKey && currentProjectKey !== readLastUsedProjectKey()) {
      writeLocalStorageValue(
        LAST_USED_PROJECT_STORAGE_KEY,
        currentProjectKey,
        null,
        lastUsedProjectKeySchema,
      );
    }
  }, [currentProjectKey]);
  const enabled = useClientSettings((settings) => settings.snapShotEnabled);
  if (!enabled || !getDesktopSnapShotBridge()) return null;
  return (
    <Suspense fallback={null}>
      <LazySnapShotCoordinator {...context} />
    </Suspense>
  );
}
