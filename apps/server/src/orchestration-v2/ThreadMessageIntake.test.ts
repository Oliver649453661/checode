// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  GuestMessageId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ServerCommand,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const layerHarness = Layer.fresh(
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-message-intake" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  ),
);
const layerBaseThreads = ThreadManagementService.layer.pipe(
  Layer.provide(layerHarness),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
);
const wrapThreads = (overrides: Partial<ThreadManagementService.ThreadManagementServiceShape>) =>
  Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
      ThreadManagementService.ThreadManagementService.of({ ...threads, ...overrides }),
    ),
  ).pipe(Layer.provide(layerBaseThreads));

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "che-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const captureDispatch =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop",
      }),
    );
  };

const writePng = (dir: string, id: string) =>
  NodeFS.writeFileSync(NodePath.join(dir, `${id}.png`), new Uint8Array([1, 2, 3]));

it.effect(
  "claims question uploads, retains copies on ambiguous failure, and enforces readable paths",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const id = ChatAttachmentId.make(createPendingAttachmentId()!);
      writePng(config.attachmentsDir, id);
      const captured: OrchestrationV2ServerCommand[] = [];
      const result = yield* ThreadMessageIntake.dispatchCommand(
        {
          type: "runtime-request.respond",
          commandId: CommandId.make("answer-1"),
          threadId: ThreadId.make("thread-answer"),
          requestId: RuntimeRequestId.make("request-1"),
          answers: { q: ["Selected"] },
          attachmentsByQuestionId: {
            q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
          },
        },
        { managesProviders: true },
      ).pipe(
        Effect.provide(
          wrapThreads({
            dispatch: captureDispatch(captured),
            getThreadRecords: () => Effect.succeed({ runtimeRequests: [] } as never),
          }),
        ),
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
      const cmd = captured[0]!;
      if (cmd.type !== "runtime-request.respond") throw new Error("Expected response");
      const attachment = cmd.attachmentsByQuestionId!.q![0]!;
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
      expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${id}.png`))).toBe(true);
      expect(cmd.answers?.q).toEqual([
        "Selected",
        `Attached image "screen.png": ${JSON.stringify(path)}`,
      ]);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("uses only guest attachments on guest send, never client-supplied ids", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    writePng(config.attachmentsDir, guestFile.id);
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* ThreadMessageIntake.dispatchCommand(
      {
        type: "message.dispatch",
        commandId: CommandId.make("send-guest"),
        threadId: ThreadId.make("thread-guest"),
        messageId: MessageId.make("msg-guest"),
        guestMessageId,
        text: "",
        attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      },
      { managesProviders: true },
    ).pipe(
      Effect.provide(
        wrapThreads({
          dispatch: captureDispatch(captured),
          getThreadSnapshotWindow: () =>
            Effect.succeed({
              projection: {
                thread: {
                  guestShare: {
                    messages: [{ id: guestMessageId, status: "pending", attachments: [guestFile] }],
                  },
                },
              },
            } as never),
        }),
      ),
      Effect.result,
    );
    const cmd = captured[0];
    if (cmd?.type !== "message.dispatch") throw new Error("Expected dispatch");
    expect(cmd.attachments).toEqual([guestFile]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "requires provider management for queued /logout edits unless preserving attachments or replaying",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-sign-out-edit");
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make(createAttachmentId(threadId)!),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      writePng((yield* ServerConfig.ServerConfig).attachmentsDir, image.id);
      const captured: OrchestrationV2ServerCommand[] = [];
      const edit = (run: string, managesProviders: boolean) =>
        ThreadMessageIntake.dispatchCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make(`edit-${run}-${managesProviders}`),
            threadId,
            runId: RunId.make(run),
            text: " /LOGOUT ",
          },
          { managesProviders },
        ).pipe(
          Effect.provide(
            wrapThreads({
              dispatch: captureDispatch(captured),
              hasReceipt: (id) => Effect.succeed(id === "edit-replayed-false"),
              getThreadRecords: () =>
                Effect.succeed({
                  runs: ["attached", "bare"].map((id) => ({
                    id: RunId.make(id),
                    status: "queued",
                    userMessageId: MessageId.make(id),
                  })),
                } as never),
              getMessagesById: (_t, [id]) =>
                Effect.succeed(
                  new Map([[id, { attachments: id === "attached" ? [image] : [] }]]) as never,
                ),
            }),
          ),
          Effect.flip,
        );

      expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
      expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
      yield* edit("attached", false);
      yield* edit("bare", true);
      yield* edit("replayed", false);
      expect(captured).toMatchObject([
        { runId: "attached", attachments: [image] },
        { runId: "bare" },
        { runId: "replayed" },
      ]);
      expect(captured[1]).not.toHaveProperty("attachments");
    }).pipe(Effect.provide(layerIntakeTest)),
);
