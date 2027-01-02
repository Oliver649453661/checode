// @effect-diagnostics globalTimers:off - Initial share check defers past cold launch.
import type { EnvironmentId, ScopedThreadRef } from "@cheche/contracts";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import {
  activeNavigationRouteAtom,
  openNewChatWithDraft,
} from "../../navigation/rootNavigation.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { chePlatform } from "../../platform/native.ts";
import { addSharedAttachmentFiles } from "../../state/composerAttachments.ts";
import { readComposerDraft, waitForComposerDraftsLoaded } from "../../state/composerDrafts.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { beginNewChat, newChatDraftAtom, newChatSent, updateNewChat } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { newChatTargetsAtom } from "../newChat/newChatContext.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import {
  mergeSharedText,
  parseIncomingSharePayloads,
  type ParsedIncomingShare,
} from "./incomingShareModel.ts";

const INITIAL_SHARE_CHECK_DELAY_MS = 350;

let installed = false;
let running = false;
let pendingRerun = false;
let lastIngestedFingerprint: string | null = null;
let waitingForTarget: ParsedIncomingShare | null = null;

function resolveNewChatEnvironmentId(): EnvironmentId | null {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const targets = appAtomRegistry.get(newChatTargetsAtom);
  if (targets.length > 0) {
    const targetById = new Map(targets.map((entry) => [entry.environmentId, entry]));
    const defaultTargets = [...catalog.entries.keys()].flatMap((id) => {
      const entry = targetById.get(id);
      return entry !== undefined ? [entry] : [];
    });
    const orderedTargets = defaultTargets.length > 0 ? defaultTargets : targets;
    const target =
      (draft?.environmentId ? targetById.get(draft.environmentId) : undefined) ??
      orderedTargets.find((entry) => entry.connected) ??
      orderedTargets[0];
    if (target !== undefined) return target.environmentId;
  }
  if (draft?.environmentId) return draft.environmentId;
  const firstProject = appAtomRegistry.get(environmentProjects.projectsAtom)[0];
  if (firstProject) return firstProject.environmentId;
  const firstEntry = catalog.entries.values().next().value;
  return firstEntry?.target.environmentId ?? null;
}

async function applyShareToTarget(
  share: ParsedIncomingShare,
  target: ScopedThreadRef,
): Promise<void> {
  await waitForComposerDraftsLoaded().catch(() => undefined);
  const key = `${target.environmentId}:${target.threadId}`;
  if (share.text) {
    const merged = mergeSharedText(readComposerDraft(key).text, share.text);
    queueComposerDraft(target, merged);
  }
  const { warnings } = await addSharedAttachmentFiles({
    key,
    environmentId: target.environmentId,
    fileURLs: share.fileURLs,
  });
  if (warnings.length > 0) {
    void showAlert(m(msg("Some shared content was skipped")), warnings.join("\n"));
  }
}

async function cleanupShareFiles(uris: ReadonlyArray<string>): Promise<void> {
  const platform = chePlatform();
  await Promise.all(uris.map((uri) => platform.removeFileAtUri(uri).catch(() => undefined)));
}

async function presentShare(share: ParsedIncomingShare): Promise<boolean> {
  const activeRoute = appAtomRegistry.get(activeNavigationRouteAtom);
  // If an existing thread is currently open on screen, let the user pick current thread vs new chat.
  if (activeRoute.name === "Thread" && activeRoute.threadRef !== null) {
    const choice = await chooseOption(m(msg("Add shared content")), [
      { title: m(msg("Current thread")), selected: false },
      { title: m(msg("New chat")), selected: false },
    ]);
    if (choice === 0) {
      await applyShareToTarget(share, activeRoute.threadRef);
      return true;
    }
    if (choice < 0) return false;
  }

  const sending = activeRoute.name === "NewChat" ? appAtomRegistry.get(newChatDraftAtom) : null;
  // A share that arrives mid-send goes to the next draft, not the thread being sent.
  if (sending !== null) await newChatSent(sending.threadId);
  let draft = appAtomRegistry.get(newChatDraftAtom);
  const sentDraftReplaced =
    sending !== null && draft !== null && draft.threadId !== sending.threadId;
  const needsFreshDraft =
    appAtomRegistry.get(activeNavigationRouteAtom).name !== "NewChat" || draft === null;
  if (needsFreshDraft) {
    beginNewChat();
    draft = appAtomRegistry.get(newChatDraftAtom);
  }
  // Keep the environment the sent draft was on when the replacement draft left it unset.
  if (
    (needsFreshDraft || sentDraftReplaced) &&
    sending?.environmentId &&
    draft?.environmentId === null
  ) {
    updateNewChat({ environmentId: sending.environmentId });
    draft = appAtomRegistry.get(newChatDraftAtom);
  }
  const environmentId = resolveNewChatEnvironmentId();
  if (draft === null || environmentId === null) {
    openNewChatWithDraft();
    return false;
  }
  if (draft.environmentId === null) {
    updateNewChat({ environmentId });
  } else if (draft.environmentId !== environmentId) {
    updateNewChat({
      environmentId,
      projectId: null,
      baseBranch: null,
      repositories: null,
    });
  }

  openNewChatWithDraft();
  await applyShareToTarget(share, { environmentId, threadId: draft.threadId });
  return true;
}

async function ingestOnce(): Promise<void> {
  const platform = chePlatform();
  let payloads;
  try {
    payloads = platform.getIncomingSharePayloads();
  } catch {
    return;
  }
  if (payloads.length === 0) return;

  const parsed = parseIncomingSharePayloads(payloads);
  if (parsed === null) {
    try {
      platform.clearIncomingSharePayloads();
    } catch {}
    return;
  }
  if (parsed.fingerprint === lastIngestedFingerprint) {
    await cleanupShareFiles(parsed.allFileURIs);
    try {
      platform.clearIncomingSharePayloads();
    } catch {}
    return;
  }

  // Acknowledge native handoff after copying/applying so a crash leaves the share recoverable.
  const applied = await presentShare(parsed);
  if (applied) {
    lastIngestedFingerprint = parsed.fingerprint;
    waitingForTarget = null;
    await cleanupShareFiles(parsed.allFileURIs);
    try {
      platform.clearIncomingSharePayloads();
    } catch {}
  } else if (resolveNewChatEnvironmentId() === null) {
    waitingForTarget = parsed;
  } else {
    // User explicitly dismissed the destination prompt.
    lastIngestedFingerprint = parsed.fingerprint;
    await cleanupShareFiles(parsed.allFileURIs);
    try {
      platform.clearIncomingSharePayloads();
    } catch {}
  }
}

function triggerIngest(): void {
  if (running) {
    pendingRerun = true;
    return;
  }
  running = true;
  void (async () => {
    do {
      pendingRerun = false;
      await ingestOnce().catch(() => undefined);
    } while (pendingRerun);
    running = false;
  })();
}

/**
 * Installs app-lifetime incoming share ingestion for iOS Share Extension and Android Share Intent.
 * Defers initial check past cold launch so startup stays under 500ms.
 */
export function installIncomingShareRuntime(): () => void {
  if (installed) return () => {};
  installed = true;

  const platform = chePlatform();
  try {
    platform.setIncomingShareListener(() => triggerIngest());
  } catch {}

  const stopAppState = onAppStateChange((state) => {
    if (state === "active") triggerIngest();
  });

  // If a share arrived before any environment loaded, deliver it once the catalog settles.
  const stopCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, (catalog) => {
    if (catalog.isReady && waitingForTarget !== null && catalog.entries.size > 0) {
      triggerIngest();
    }
  });

  const initialTimer = setTimeout(() => triggerIngest(), INITIAL_SHARE_CHECK_DELAY_MS);

  return () => {
    clearTimeout(initialTimer);
    stopAppState();
    stopCatalog();
    try {
      platform.setIncomingShareListener(undefined);
    } catch {}
    installed = false;
  };
}
