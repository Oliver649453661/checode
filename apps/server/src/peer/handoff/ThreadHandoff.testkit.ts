import {
  OrchestratorMcpFailure,
  ThreadHandoffError,
  type OrchestrationV2ThreadHandoff,
  type ThreadId,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

/** For toolkit tests that never move a thread: stateful in-memory services its tools declare. */
export const layerUnused: Layer.Layer<ThreadHandoff.ThreadHandoff | HandoffImport.HandoffImport> =
  Layer.merge(
    Layer.sync(ThreadHandoff.ThreadHandoff, () => {
      const handoffs = new Map<ThreadId, OrchestrationV2ThreadHandoff>();
      const unsupported = () =>
        Effect.fail(
          new ThreadHandoffError({
            reason: "failed",
            message: "Thread handoff is not enabled in this test.",
          }),
        );
      return ThreadHandoff.ThreadHandoff.of({
        options: () => Effect.succeed([]),
        optionsWithWorkspace: () => Effect.succeed({ options: [], scratch: false }),
        propose: unsupported,
        start: ({ threadId }) => {
          const existing = handoffs.get(threadId);
          return existing ? Effect.succeed(existing) : unsupported();
        },
        cancel: ({ threadId }) =>
          Effect.sync(() => {
            handoffs.delete(threadId);
          }),
        adopt: (threadId) => (handoffs.has(threadId) ? Effect.void : unsupported()),
        start_: () => Effect.void,
        settle: (threadId) =>
          Effect.sync(() => {
            handoffs.delete(threadId);
          }),
      });
    }),
    Layer.sync(HandoffImport.HandoffImport, () => {
      const missingUpload = () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The upload was not found. Upload it again.",
          }),
        );
      return HandoffImport.HandoffImport.of({
        applyScratch: missingUpload,
        applyBundle: missingUpload,
      });
    }),
  );
