import type { EnvironmentProject } from "@cheche/client-runtime/state/shell";
import { managedRuntimeModeDenial } from "@cheche/client-runtime/contract-labels";
import { scopedThreadKey } from "@cheche/client-runtime/environment";
import { deriveThreadTitleSeed } from "@cheche/client-runtime/operations";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  ProjectId,
  type RuntimeMode,
  type ServerConfig,
  ThreadId,
} from "@cheche/contracts";
import { resolveProjectSettings } from "@cheche/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@cheche/shared/usageLimits";
import { msg } from "gt-i18n";

import { buildModelOptions, findModelOption } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import { type DraftAttachment, moveDraftAttachments } from "./composerAttachments.ts";
import { migrateComposerDraft } from "./composerDrafts.ts";
import { isScratchProject } from "@cheche/client-runtime/state/projects";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import {
  clearReviewComments,
  rememberReviewCheckout,
  takeReviewComments,
  waitForReviewCommentsLoaded,
} from "./reviewComments.ts";
import { enqueueNewChat } from "./threadOutbox.ts";
import { composerSettingsAtom, environmentProjects } from "./threads.ts";

import { newChatDraftAtom, type NewChatDraft } from "./newChatDraft.ts";
export { newChatDraftAtom, type NewChatDraft };

const freshDraft = (previous?: NewChatDraft): NewChatDraft => ({
  threadId: ThreadId.make(randomUUID()),
  environmentId: previous?.environmentId ?? null,
  projectId: previous?.projectId ?? null,
  workspaceMode: null,
  baseBranch: null,
  startFromOrigin: null,
  repositories: null,
});

/** Points the draft at another project; its branch and repository picks belonged to the old one. */
export function selectNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  if (appAtomRegistry.get(newChatDraftAtom) === null) beginNewChat();
  updateNewChat({ environmentId, projectId, baseBranch: null, repositories: null });
}

/** Clears a removed project from the draft, unless the draft has since moved to another one. */
export function leaveNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId !== environmentId || draft.projectId !== projectId) return;
  updateNewChat({ projectId: null, baseBranch: null, repositories: null });
}

const sending = new Map<ThreadId, Promise<unknown>>();

/** Marks the draft as sending until `run` (handoff, navigation and reset) settles. */
export function sendNewChat<T>(threadId: ThreadId, run: () => Promise<T>): Promise<T> {
  const pending: Promise<T> = run().finally(() => {
    if (sending.get(threadId) === pending) sending.delete(threadId);
  });
  sending.set(threadId, pending);
  return pending;
}

/** Settles once the draft's send has handed off and reset, or failed. */
export function newChatSent(threadId: ThreadId): Promise<void> {
  return (sending.get(threadId) ?? Promise.resolve()).then(
    () => undefined,
    () => undefined,
  );
}

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  const preferences = readPreferences();
  if (!preferences.useLastProjectForNewThreads) {
    appAtomRegistry.set(newChatDraftAtom, freshDraft());
    return;
  }
  const previous = appAtomRegistry.get(newChatDraftAtom);
  const remembered = preferences.lastThreadProject;
  const seed =
    remembered !== null
      ? {
          environmentId: EnvironmentId.make(remembered.environmentId),
          projectId: ProjectId.make(remembered.projectId),
        }
      : previous !== null
        ? { environmentId: previous.environmentId, projectId: previous.projectId }
        : undefined;
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    ...(seed === undefined ? {} : seed),
  });
}

/** Opens a draft on the pull request's project, to run in the PR's worktree. */
export function beginNewChatFromPullRequest(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly pullRequestReference: string;
}): NewChatDraft {
  const draft: NewChatDraft = {
    ...freshDraft(),
    environmentId: input.environmentId,
    projectId: input.projectId,
    workspaceMode: "worktree",
    pullRequestReference: input.pullRequestReference,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  return draft;
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId">>): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return;
  const { pullRequestReference, ...rest } = current;
  // A pull request belongs to the project it was opened on.
  const sameProject =
    (patch.environmentId === undefined || patch.environmentId === current.environmentId) &&
    (patch.projectId === undefined || patch.projectId === current.projectId);
  const nextEnvironmentId =
    patch.environmentId === undefined ? current.environmentId : patch.environmentId;
  if (
    current.environmentId !== null &&
    nextEnvironmentId !== null &&
    nextEnvironmentId !== current.environmentId
  ) {
    const fromKey = scopedThreadKey({
      environmentId: current.environmentId,
      threadId: current.threadId,
    });
    const toKey = scopedThreadKey({
      environmentId: nextEnvironmentId,
      threadId: current.threadId,
    });
    migrateComposerDraft(fromKey, toKey);
    moveDraftAttachments(fromKey, toKey, nextEnvironmentId, current.environmentId);
  }
  if (current.environmentId !== null && !sameProject) {
    clearReviewComments({ environmentId: current.environmentId, threadId: current.threadId });
  }
  const updated = {
    ...rest,
    ...(sameProject && pullRequestReference !== undefined ? { pullRequestReference } : {}),
    ...patch,
  };
  appAtomRegistry.set(newChatDraftAtom, updated);
  rememberReviewCheckout(updated);
}

export function projectSettingsOf(config: ServerConfig | null, project: EnvironmentProject | null) {
  return resolveProjectSettings(
    config?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
  ).settings;
}

/**
 * The model a new thread starts on when the composer has no pick, as apps/mobile resolves it:
 * the project's default, else the provider default, swapped for the fallback while its limit is
 * spent. The che.json project file's overrides are not read.
 */
export function defaultNewThreadModel(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): ModelSelection | null {
  const settings = projectSettingsOf(config, project);
  const options = buildModelOptions(config, null, project?.id ?? null);
  const projectDefault = settings.defaultModelSelection ?? null;
  const usableDefault =
    projectDefault !== null && findModelOption(config, options, projectDefault) !== null
      ? projectDefault
      : null;
  const defaultSelection =
    usableDefault ??
    options.find((option) => option.isDefault)?.selection ??
    options[0]?.selection ??
    null;
  return resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: config?.settings.fallbackModelSelection ?? null,
    providers: config?.providers ?? [],
    now: Date.now(),
    ...(config ? { settings: config.settings } : {}),
    projectId: project?.id ?? null,
  }).selection;
}

export function defaultNewThreadRuntimeMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): RuntimeMode {
  return projectSettingsOf(config, project).defaultRuntimeMode;
}

export function defaultWorkspaceMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): "local" | "worktree" {
  return projectSettingsOf(config, project).defaultThreadEnvMode === "worktree"
    ? "worktree"
    : "local";
}

/**
 * Saves the thread with its first message to the outbox, which creates it as apps/mobile's outbox
 * delivers a new task. Resolves once it is saved: why it could not be, else whether it waits for
 * its environment (`queued`) rather than starting now.
 */
export async function startNewChat(input: {
  readonly draft: NewChatDraft;
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  /** The records the text's mention chips name. */
  readonly mentions?: OrchestrationMessageContext | undefined;
  readonly currentBranch: string | null;
  /** null while the project's refs are unread, as when its environment is offline. */
  readonly isGitRepo: boolean | null;
  /** A non-Git project folder whose tracked Git repositories can still get a worktree. */
  readonly tracksGitRepositories: boolean;
}): Promise<{ readonly failure: string } | { readonly failure: null; readonly queued: boolean }> {
  const { draft, text } = input;
  if (draft.environmentId === null || draft.projectId === null) {
    return { failure: mNow(msg("Choose a project first.")) };
  }
  const environmentId = draft.environmentId;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId: draft.projectId }),
  );
  if (project === null) return { failure: mNow(msg("This project is not loaded yet.")) };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const settings = appAtomRegistry.get(
    composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
  const modelSelection = settings.modelSelection ?? defaultNewThreadModel(config, project);
  if (modelSelection === null) {
    return { failure: mNow(msg("No model is available on this environment.")) };
  }
  const runtimeMode =
    settings.runtimeMode !== undefined &&
    managedRuntimeModeDenial(config?.managedPolicy, settings.runtimeMode) === undefined
      ? settings.runtimeMode
      : defaultNewThreadRuntimeMode(config, project);
  const canWorktree = input.isGitRepo !== false || input.tracksGitRepositories;
  const workspaceMode = canWorktree
    ? (draft.workspaceMode ?? defaultWorkspaceMode(config, project))
    : "local";
  const branch =
    workspaceMode === "worktree" ? (draft.baseBranch ?? input.currentBranch) : input.currentBranch;
  const startFromOrigin =
    input.isGitRepo !== false &&
    (draft.startFromOrigin ?? projectSettingsOf(config, project).newWorktreesStartFromOrigin);
  // Context chips added to the draft, such as the pull request it starts from.
  await waitForReviewCommentsLoaded();
  const chips = takeReviewComments({ environmentId, threadId: draft.threadId }, text);
  const records = [...(input.mentions?.records ?? []), ...(chips.context?.records ?? [])];
  const title = deriveThreadTitleSeed(
    {
      text,
      attachments: input.attachments.map((attachment) => ({
        type: attachment.kind === "image" ? "image" : "file",
        name: attachment.name,
      })),
    },
    mNow,
  );
  let outcome: Awaited<ReturnType<typeof enqueueNewChat>>;
  try {
    outcome = await enqueueNewChat({
      environmentId,
      threadId: draft.threadId,
      messageId: MessageId.make(randomUUID()),
      commandId: CommandId.make(randomUUID()),
      text: chips.text,
      ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
      ...(workspaceMode === "worktree" && draft.pullRequestReference
        ? { pullRequestReference: draft.pullRequestReference }
        : {}),
      attachments: input.attachments,
      title,
      modelSelection,
      runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      projectId: project.id,
      projectTitle: project.title,
      projectCwd: project.workspaceRoot,
      workspaceMode,
      branch,
      startFromOrigin,
      ...(workspaceMode === "worktree" && draft.repositories !== null
        ? { repositories: draft.repositories }
        : {}),
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    chips.restore();
    throw error;
  }
  if (outcome === null) {
    chips.restore();
    return { failure: mNow(msg("The task could not be saved to the outbox.")) };
  }
  armLiveActivityForLocalWork({
    environmentId,
    threadTitle: title,
    projectTitle: project.title,
  });
  if (!isScratchProject(project, config?.scratchWorkspaceRoot)) {
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId !== environmentId || last?.projectId !== project.id) {
      void savePreferences({ lastThreadProject: { environmentId, projectId: project.id } });
    }
  }
  // A draft opened since is the user's next thread; only the one sent is replaced.
  if (appAtomRegistry.get(newChatDraftAtom)?.threadId === draft.threadId) {
    appAtomRegistry.set(
      newChatDraftAtom,
      readPreferences().useLastProjectForNewThreads ? freshDraft(draft) : freshDraft(),
    );
  }
  return { failure: null, queued: outcome.queued };
}
