import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import { windowsPowerShellPath } from "@cheche/shared/windowsSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ServerCommand,
  SecretProviderId,
  SecretProviderKind,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { defineSecretProviderDriver } from "@cheche/secret-provider-core/server/driver";
import * as SecretResolver from "@cheche/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@cheche/secret-provider-core/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "./SecretRequests.ts";

const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
const layer = ServerSecretStore.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "che-secret-requests-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
const card = { threadId, turnItemId };
const fakeVault = () => {
  const state = { unlocked: true, values: new Map([["fake://github/token", "ghp_from_vault"]]) };
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() =>
        references.map((reference) => (state.unlocked ? state.values.get(reference) : undefined)),
      ),
  });
  return {
    state,
    layer: SecretResolver.layer({
      drivers: [driver],
      secretProviders: Effect.succeed({ [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } }),
    }).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  };
};

const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");
const noopAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: codexInstanceId,
  driver: codexDriver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: ({ providerSessionId }) =>
    Effect.fail(
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: codexDriver,
        providerSessionId,
      }),
    ),
};

const setup = Effect.fnUntraced(function* (
  options: {
    readonly delivery?: "file";
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly runStatus?: "running" | "completed";
    readonly failedRecords?: number;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
  } = {},
) {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  let failedRecords = options.failedRecords ?? 0;
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "secret-requests" },
    ProviderAdapterRegistry.layerFromAdapters([noopAdapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerThreadsBase = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerOrchestrator),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );
  const layerThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagementService.ThreadManagementService;
      return {
        ...real,
        dispatch: (command) => {
          if (command.type === "secret_request.record" && failedRecords > 0) {
            failedRecords -= 1;
            return Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: new Error("orchestrator unavailable"),
              }),
            );
          }
          return real.dispatch(command).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                dispatched.push(command);
              }),
            ),
          );
        },
      };
    }),
  ).pipe(Layer.provideMerge(layerThreadsBase));
  const layerResolver = options.resolver ?? fakeVault().layer;
  let activeScope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(activeScope, Exit.void));
  const buildAll = (scope: Scope.Scope) =>
    Layer.buildWithScope(
      SecretRequests.layer.pipe(Layer.provideMerge(layerThreads), Layer.provide(layerResolver)),
      scope,
    );
  const context = yield* buildAll(activeScope);
  const closeSweep = Scope.close(activeScope, Exit.void);
  const sweepOnly = Effect.gen(function* () {
    yield* closeSweep;
    activeScope = yield* Scope.make();
    yield* buildAll(activeScope);
  });
  const orchestrator = yield* Orchestrator.OrchestratorV2.pipe(Effect.provide(context));
  const eventSink = yield* EventSink.EventSinkV2.pipe(Effect.provide(context));
  const now = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
  const runId = RunId.make("run-1");
  const nodeId = NodeId.make("node-root");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("command:secret-request:create-thread"),
    threadId,
    projectId,
    title: "Secret request test",
    modelSelection: { instanceId: codexInstanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* eventSink.write({
    events: [
      {
        id: EventId.make("event:secret-request:run"),
        type: "run.updated",
        threadId,
        runId,
        providerInstanceId: codexInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: codexInstanceId,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.1-codex" },
          providerThreadId: null,
          userMessageId: MessageId.make("message:secret-request:seed"),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: options.runStatus ?? "running",
          requestedAt: now,
          startedAt: now,
          completedAt: options.runStatus === "completed" ? now : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make("event:secret-request:item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId,
        providerInstanceId: codexInstanceId,
        occurredAt: now,
        payload: {
          id: turnItemId,
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "secret_request",
          label: "GitHub token",
          reason: "Used as GH_TOKEN.",
          url: "https://github.com/settings/tokens",
          ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
          ...(options.fields === undefined ? {} : { fields: options.fields }),
          secretStatus: "pending",
        },
      },
    ],
  });
  const service = yield* SecretRequests.SecretRequests.pipe(Effect.provide(context));
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const stored = fs
    .readDirectory(config.secretsDir)
    .pipe(
      Effect.map((files) =>
        files.filter((file) => file.endsWith(".bin") && file !== "secret-request-salt.bin"),
      ),
    );
  return { service, dispatched, stored, fs, closeSweep, resweep: sweepOnly };
});
const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");
const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;

const assertPrivateFile = Effect.fn("test.assertPrivateFile")(function* (file: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  if ((yield* HostProcess.Platform) !== "win32") {
    assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
    assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
    return;
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const check = ChildProcess.make(
    windowsPowerShellPath(yield* HostProcess.Environment),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference = "Stop"
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($name in @($env:CHECK_FILE, [IO.Path]::GetDirectoryName($env:CHECK_FILE))) {
      $acl = if ([IO.Directory]::Exists($name)) { [IO.Directory]::GetAccessControl($name) } else { [IO.File]::GetAccessControl($name) }
      $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner($me.GetType()) -ne $me -or
          $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me -or $rules[0].IsInherited -or
          $rules[0].AccessControlType -ne "Allow" -or $rules[0].FileSystemRights -ne "FullControl") { exit 1 }
    }
    "private"`,
    ],
    { windowsHide: true, extendEnv: true, env: { CHECK_FILE: file } },
  );
  assert.equal((yield* spawner.string(check)).trim(), "private");
});
it.effect(
  "binds a one-use reference to its project without exposing the secret in files, events or traces",
  () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const { service, dispatched, stored } = yield* setup();
      yield* Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
        assert.equal(refused.reason, "not_a_file_request");
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        const elsewhere = yield* service
          .consume({ ref, projectId: ProjectId.make("project-other") })
          .pipe(Effect.flip);
        assert.include(elsewhere.message, "does not exist");
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
        const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
        assert.include(again.message, "already used");
      }).pipe(Effect.withTracer(tracer));
      assert.deepEqual(yield* stored, []);
      assert.include(dispatched[0] as object, { secretStatus: "saved" });
      assert.notInclude(JSON.stringify(dispatched), "ghp_secret");
      const recorded = spans.flatMap((span) => [
        span.name,
        ...Array.from(span.attributes.values(), String),
      ]);
      assert.include(recorded, "SecretRequests.answer");
      assert.include(recorded, "SecretRequests.consume");
      assert.isFalse(recorded.some((value) => value.includes("ghp_secret")));
    }).pipe(Effect.provide(layer)),
);
it.effect("keeps a locked reference pending until the vault is available", () =>
  Effect.gen(function* () {
    const provider = fakeVault();
    provider.state.unlocked = false;
    const { service, dispatched, stored } = yield* setup({ resolver: provider.layer });
    const reference = { provider: vault, reference: "fake://github/token" };
    const locked = yield* service
      .answer({ threadId, turnItemId, answer: { type: "reference", reference } })
      .pipe(Effect.flip);
    assert.equal(locked.reason, "reference_unreadable");
    assert.deepEqual(dispatched, []);
    assert.deepEqual(yield* stored, []);
    provider.state.unlocked = true;
    yield* service.answer({ threadId, turnItemId, answer: { type: "reference", reference } });
    assert.notInclude(JSON.stringify(dispatched), "fake://");
    const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
    assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
  }).pipe(Effect.provide(layer)),
);
it.effect("does not store answers after a decline or a stopped run", () =>
  Effect.gen(function* () {
    const { service, stored } = yield* setup();
    yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
    assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
    const late = yield* service
      .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
      .pipe(Effect.flip);
    assert.include(late.message, "already answered");
    const stopped = yield* setup({ runStatus: "completed" });
    const refused = yield* stopped.service
      .answer({ ...card, answer: { type: "save", secret: "unused" } })
      .pipe(Effect.flip);
    assert.include(refused.message, "has stopped");
    assert.deepEqual(yield* stored, []);
  }).pipe(Effect.provide(layer)),
);
it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const { service, fs, stored } = yield* setup({ delivery: "file" });
    const path = yield* Path.Path;
    yield* service.answer({
      threadId,
      turnItemId,
      answer: { type: "save", secret: "cf_token'$(id)" },
    });
    const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
    assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
    assert.deepEqual(yield* stored, []);
    assert.deepEqual(yield* service.saveToFile({ threadId, turnItemId }), { file });
    const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
    const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
    assert.equal(reused.reason, "ref_unavailable");
    yield* assertPrivateFile(file);
  }).pipe(Effect.provide(layer)),
);
it.effect("a fields request keeps each value apart and delivers one file per field", () =>
  Effect.gen(function* () {
    const { service, dispatched, fs, stored } = yield* setup({
      delivery: "file",
      failedRecords: 1,
      fields: [
        { name: "email", label: "Email" },
        { name: "password", label: "Password" },
      ],
    });
    const answer = (values: Record<string, string>) =>
      service.answer({ threadId, turnItemId, answer: { type: "save", values } });
    assert.equal(
      (yield* answer({ email: "qa@acme.dev" }).pipe(Effect.flip)).reason,
      "fields_mismatch",
    );
    // A failed record removes every field's value, not just the first.
    const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(Effect.flip);
    assert.equal(failed.reason, "record_failed");
    assert.deepEqual(yield* stored, []);
    yield* answer({ email: "qa@acme.dev", password: "hunter2" });
    assert.notInclude(JSON.stringify(dispatched), "hunter2");
    const saved = yield* service.saveToFile({ threadId, turnItemId });
    assert.isTrue("files" in saved);
    const files = "files" in saved ? saved.files : {};
    assert.deepEqual(Object.keys(files), ["email", "password"]);
    assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
    assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
    assert.deepEqual(yield* stored, []);
  }).pipe(Effect.provide(layer)),
);
it.effect("a pasted secret goes straight to an owner-only file, with no card", () =>
  Effect.gen(function* () {
    const { service, dispatched, fs, closeSweep, resweep } = yield* setup();
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "4829'$(id) 16";
    const save = (requestNamespace: string, value: string) =>
      service.savePasted({ threadId, requestNamespace, requestKey: "key-1", value });
    const file = yield* save("session-a", pasted).pipe(Effect.withTracer(tracer));
    assert.equal(yield* save("session-a", "other"), file);
    assert.notEqual(yield* save("session-b", "other"), file);
    assert.deepEqual(dispatched, []);
    assert.equal(yield* fs.readFileString(file), pasted);
    yield* assertPrivateFile(file);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));

    const { mtime } = yield* fs.stat(file);
    // Close the active hourly sweep fiber before jumping TestClock across decades to wall-clock mtime.
    yield* closeSweep;
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* resweep;
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(layer)),
);
