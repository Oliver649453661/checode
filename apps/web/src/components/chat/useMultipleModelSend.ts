import { msg, plural, part } from "gt-react";
import { thrownErrorMessage } from "@cheche/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ModelSelection,
  type RuntimeMode,
  type ThreadId,
} from "@cheche/contracts";
import { scopeThreadRef } from "@cheche/client-runtime/environment";
import { modelSelectionsEqual } from "@cheche/shared/model";
import { settlePromise, squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import type { EnvironmentProject } from "@cheche/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import { useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { confirmFanoutStarts, reserveFanoutDraft } from "./fanoutDraft";
import { newMessageId } from "~/lib/utils";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import {
  type ComposerThreadTarget,
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import { threadEnvironment } from "../../state/threads";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  boundAttachmentIds,
  type ComposerSendSnapshot,
  deriveComposerSendTitle,
  type makeThreadErrorSetter,
  withMessageContext,
} from "../ChatView.logic";
import {
  draftSendState,
  type MultipleModelTarget,
  type prepareTurnAttachments,
  restoreComposerDraft,
  startFanoutThread,
} from "./chatViewSend";
import type { useLocalDispatchState } from "./useLocalDispatchState";

interface MultipleModelSendInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerRef: ComposerHandleRef;
  readonly promptRef: { current: string };
  readonly runtimeMode: RuntimeMode;
  readonly startFromOrigin: boolean;
  readonly worktreeRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly resetLocalDispatch: ReturnType<typeof useLocalDispatchState>["resetLocalDispatch"];
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/**
 * Starts one background thread per selected model, each in its own worktree. Failed models
 * stay selected and the prompt comes back, either straight into this composer or, when the
 * user has moved on, through a "Restore prompt" toast.
 */
export function useMultipleModelSend(input: MultipleModelSendInput) {
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    composerDraftTarget,
    composerRef,
    promptRef,
    runtimeMode,
    startFromOrigin,
    worktreeRepositories,
    resetLocalDispatch,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const groupsSupported =
    useServerConfigs().get(environmentId)?.environment.capabilities.fanoutResults === true;
  const register = useAtomCommand(threadEnvironment.registerFanout);
  const recordFailure = useAtomCommand(threadEnvironment.recordFanoutFailure);
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const { sendInFlight: sendInFlightRef, uncertainSubmissions: uncertainSubmissionsRef } =
    draftSendState(routeThreadKey);

  return async ({
    threadId,
    project,
    branch,
    targets,
    sendSnapshot,
    createdAt,
    attachmentsPromise,
    usesAttachmentUploads,
    readFileBlockReason,
    buildOutgoingMessageContext,
    isCurrentSend,
    draftChangedDuringPreparation,
  }: {
    readonly threadId: ThreadId;
    readonly project: EnvironmentProject;
    readonly branch: string;
    readonly targets: ReadonlyArray<MultipleModelTarget>;
    readonly sendSnapshot: ComposerSendSnapshot;
    readonly createdAt: string;
    readonly attachmentsPromise: ReturnType<typeof prepareTurnAttachments>;
    readonly usesAttachmentUploads: boolean;
    readonly readFileBlockReason: () => string | null;
    readonly buildOutgoingMessageContext: (
      attachmentIds: ReadonlyArray<string>,
    ) => ReturnType<typeof buildMessageContext>;
    /** False once a newer send from this composer started. */
    readonly isCurrentSend: () => boolean;
    readonly draftChangedDuringPreparation: () => boolean;
  }) => {
    const { attachments: attachmentsSnapshot } = sendSnapshot;
    const selections = targets.map((target) => target.requestedSelection);
    const failedSelections: ModelSelection[] = [];
    let clearedDraft = false;
    let releasedComposer = false;
    let canRestoreDraft = () => false;
    let startedCount = 0;
    const startedMembers: ThreadId[] = [];
    // Anything thrown here (an attachment the server can no longer take)
    // fails every selection; the draft restore below still runs.
    const sendResult = await settlePromise(async () => {
      const attachments = await attachmentsPromise;
      if (draftChangedDuringPreparation())
        throw new Error(
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
      const fileBlockReason = readFileBlockReason();
      if (fileBlockReason !== null) throw new Error(fileBlockReason);
      const context = buildOutgoingMessageContext(
        boundAttachmentIds(attachments, attachmentsSnapshot),
      );
      const title = deriveComposerSendTitle(sendSnapshot);
      clearComposerDraftContent(composerDraftTarget);
      if (currentRouteThreadKeyRef.current === routeThreadKey) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }
      clearedDraft = true;
      const clearedDraftSnapshot = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      const readSelections = () =>
        draftId
          ? useComposerDraftStore.getState().getDraftSession(draftId)?.multipleModelSelections
          : undefined;
      const submittedSelections = readSelections();
      canRestoreDraft = () =>
        currentRouteThreadKeyRef.current === routeThreadKey &&
        isCurrentSend() &&
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
          clearedDraftSnapshot &&
        readSelections() === submittedSelections;
      setThreadError(threadId, null);
      // Every thread a group draft starts joins the draft's group.
      const group = draftSendGroup(
        draftId ? useComposerDraftStore.getState().getDraftSession(draftId)?.group : undefined,
        environmentId,
      );
      const reservation = groupsSupported
        ? await reserveFanoutDraft(
            routeThreadKey,
            JSON.stringify([
              project.id,
              branch,
              startFromOrigin,
              runtimeMode,
              worktreeRepositories,
              sendSnapshot.messageText,
              context?.records.map((record) =>
                "attachmentId" in record ? { ...record, attachmentId: record.contextId } : record,
              ),
              sendSnapshot.attachments.map((a) => a.id),
            ]),
            project.id,
            branch,
            selections,
            createdAt,
          )
        : null;
      if (reservation) {
        const saved = await register({ environmentId, input: reservation.group });
        if (saved._tag === "Failure") throw squashAtomCommandFailure(saved);
      }
      const starts = Promise.all(
        targets.map(async (target) => {
          const member = reservation?.group.members.find((m) =>
            modelSelectionsEqual(m.selection, target.requestedSelection),
          );
          let failure: string | undefined;
          const started = await startFanoutThread({
            memberThreadId: member?.threadId,
            onFailure: (detail) => {
              failure = detail;
            },
            retryKey: JSON.stringify([
              routeThreadKey,
              target.selection.instanceId,
              target.selection.model,
              sendSnapshot.messageText,
              // Context IDs survive draft restoration and attachment re-uploads.
              context?.records.map((record) => record.contextId) ?? [],
            ]),
            model: target.selection.model,
            uncertainSubmissions: uncertainSubmissionsRef.current,
            start: (targetThreadId) => {
              return startThreadTurn({
                environmentId,
                input: {
                  ...(member
                    ? { commandId: CommandId.make(`fanout-start:${member.threadId}`) }
                    : {}),
                  threadId: targetThreadId,
                  message: {
                    messageId: member
                      ? MessageId.make(`fanout-prompt:${member.threadId}`)
                      : newMessageId(),
                    role: "user",
                    attachments,
                    ...withMessageContext({
                      text: target.text,
                      context,
                    }),
                  },
                  modelSelection: target.selection,
                  titleSeed: title,
                  runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  bootstrap: {
                    createThread: {
                      projectId: project.id,
                      title,
                      modelSelection: target.selection,
                      runtimeMode,
                      interactionMode: DEFAULT_INTERACTION_MODE,
                      branch,
                      worktreePath: null,
                      createdAt: reservation?.createdAt ?? createdAt,
                      ...(group ? { group } : {}),
                    },
                    prepareWorktree: {
                      projectCwd: project.workspaceRoot,
                      baseBranch: branch,
                      requireWorktree: true,
                      ...(startFromOrigin ? { startFromOrigin: true } : {}),
                      ...(worktreeRepositories ? { repositories: worktreeRepositories } : {}),
                    },
                    runSetupScript: true,
                  },
                  createdAt: reservation?.createdAt ?? createdAt,
                },
              });
            },
            openThread: (threadId) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
              }),
          });
          if (started) {
            startedCount += 1;
            if (member) startedMembers.push(member.threadId);
          } else {
            failedSelections.push(target.requestedSelection);
            if (member && reservation && failure)
              await recordFailure({
                environmentId,
                input: {
                  groupId: reservation.group.groupId,
                  threadId: member.threadId,
                  detail: failure.slice(0, 1024),
                },
              });
          }
        }),
      );
      sendInFlightRef.current = false;
      if (currentRouteThreadKeyRef.current === routeThreadKey) resetLocalDispatch();
      releasedComposer = true;
      await starts;
      if (reservation && startedMembers.length)
        await confirmFanoutStarts(routeThreadKey, reservation, startedMembers);
      const firstComparedThread = startedMembers[0];
      if (startedCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            ...(firstComparedThread
              ? {
                  actionProps: {
                    children: m(msg("Open comparison thread")),
                    onClick: () =>
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          scopeThreadRef(environmentId, firstComparedThread!),
                        ),
                      }),
                  },
                }
              : {}),
            title: m(
              msg`${plural(
                { count: startedCount },
                {
                  one: part`Started ${{ count: startedCount }} thread in background`,
                  other: part`Started ${{ count: startedCount }} threads in background`,
                },
              )}`,
            ),
          }),
        );
      }
      if (failedSelections.length === 0 && usesAttachmentUploads) {
        releaseDraftAttachments(attachmentsSnapshot);
      }
    });
    if (sendResult._tag === "Failure") {
      const error = squashAtomCommandFailure(sendResult);
      failedSelections.push(...selections);
      setThreadError(threadId, thrownErrorMessage(error, m) ?? m(msg("Failed to send messages.")));
    }
    const restoreFailedDraft = () => {
      if (draftId)
        useComposerDraftStore.getState().setDraftThreadContext(draftId, {
          multipleModelSelections: failedSelections,
        });
      if (clearedDraft) {
        restoreComposerDraft(composerDraftTarget, sendSnapshot);
        if (composerRef.current && currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = sendSnapshot.draftText;
          composerRef.current.resetCursorState({
            cursor: collapseExpandedComposerCursor(
              sendSnapshot.draftText,
              sendSnapshot.draftText.length,
            ),
            prompt: sendSnapshot.draftText,
            detectTrigger: true,
          });
        }
      }
    };
    if (failedSelections.length > 0) {
      if (canRestoreDraft() && composerRef.current) {
        restoreFailedDraft();
      } else if (clearedDraft) {
        const recoveryToastId = toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("A background prompt could not be sent")),
            description: m(
              msg(
                "Your newer draft is unchanged. Restore the failed prompt when this composer is empty.",
              ),
            ),
            timeout: 0,
            actionProps: {
              children: m(msg("Restore prompt")),
              onClick: () => {
                if (
                  !draftId ||
                  !useComposerDraftStore.getState().getDraftSession(draftId) ||
                  sendInFlightRef.current ||
                  composerDraftHasUserContent(
                    useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
                  )
                ) {
                  toastManager.update(recoveryToastId, {
                    description: m(
                      msg(
                        "Return to the original draft and send or clear its current prompt before restoring.",
                      ),
                    ),
                  });
                  return;
                }
                restoreFailedDraft();
                void navigate({ to: "/draft/$draftId", params: { draftId } });
                toastManager.close(recoveryToastId);
              },
            },
          }),
        );
      }
    }
    if (!releasedComposer) {
      sendInFlightRef.current = false;
      if (currentRouteThreadKeyRef.current === routeThreadKey) resetLocalDispatch();
    }
  };
}
