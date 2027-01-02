// @effect-diagnostics-next-line nodeBuiltinImport:off -- the rule builders below need a sync hash.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  type ProviderInteractionMode,
  ProviderInstanceId,
  type ProviderReplayEntry,
  type RuntimeMode,
  ThreadId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import { OPENCODE_PROVIDER } from "@cheche/provider-opencode/testing";
import { readProviderReplayTranscript } from "@cheche/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  OPENCODE2_HTTP_PROTOCOL,
  OpenCode2OrchestratorReplayHarness,
} from "./Adapters/OpenCode2AdapterV2.testkit.ts";
import { provideDeterministicTestRuntime } from "./testkit/DeterministicRuntime.ts";
import type { OrchestratorV2ScenarioStep } from "./testkit/OrchestratorScenario.ts";
import { runOrchestratorV2ProviderReplayScenario } from "./testkit/ProviderReplayHarness.ts";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
const BG_PARENT = "ses_f1485cda4ffeXuc6GjAU9vDiRb";
const BG_CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
const BG_PROMPT = "Delegate sleep 20 in background and reply PARENT_OK.";
const instanceId = ProviderInstanceId.make("opencode");
const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const mimo: ModelSelection = { instanceId, model: "opencode/mimo-v2.6-flash-free" };
const layerRuntime = Layer.merge(NodeServices.layer, IdAllocator.layer);

const r = (action: string, resource: string, effect: string) => ({ action, resource, effect });
const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const rep = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const ev = (type: string, data: Record<string, unknown>, label?: string): ProviderReplayEntry => ({
  type: "emit_inbound",
  ...(label === undefined ? {} : { label }),
  frame: {
    type: "sdk.event",
    event: { id: `evt_${type.replaceAll(".", "")}`, created: 1, type, data },
  },
});
const mcpRules = (name: string) => {
  const hash = NodeCrypto.createHash("sha256").update(`thread:${name}`).digest("hex").slice(0, 16);
  return [
    r("che-code-*", "*", "deny"),
    r(`che-code-${hash}_*`, "*", "allow"),
    r("t3u-*", "*", "deny"),
  ];
};
const ALL = [r("*", "*", "allow")];
const BUILD_P = [r("external_directory", "/home/.local/share/opencode/tool-output/*", "allow")];
const PLAN_P = [
  r("edit", "/home/.opencode/plan/*", "allow"),
  r("external_directory", "/home/.opencode/plan/*", "allow"),
];
const cheRules = (n: string) => [...ALL, ...mcpRules(n)];
const autoRules = (n: string) => [
  r("shell", "*", "ask"),
  r("edit", "*", "allow"),
  r("external_directory", "*", "ask"),
  ...BUILD_P,
  ...mcpRules(n),
];
const planRules = (n: string) => [
  ...ALL,
  r("edit", "*", "deny"),
  ...BUILD_P,
  ...PLAN_P,
  ...mcpRules(n),
];
const agentList = (directory: string) => {
  const base = { request: { settings: {}, headers: {}, body: {} }, mode: "primary", hidden: false };
  return {
    location: { directory },
    data: [
      {
        id: "build",
        name: "Build",
        description: "Default.",
        ...base,
        permissions: [...ALL, r("external_directory", "*", "ask"), ...BUILD_P],
      },
      {
        id: "plan",
        name: "Plan",
        description: "Read-only.",
        ...base,
        permissions: [
          ...ALL,
          r("external_directory", "*", "ask"),
          ...BUILD_P,
          r("edit", "*", "deny"),
          ...PLAN_P,
        ],
      },
    ],
  };
};
const sess = (
  directory: string,
  permissions: ReadonlyArray<unknown>,
  title: string,
  id = SESSION,
) => ({
  data: {
    id,
    title,
    projectID: "global",
    model: { id: "big-pickle", providerID: "opencode", variant: "default" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1790656601394, updated: 1790656601394 },
    location: { directory },
    permissions,
  },
});
const getSess = (
  cwd: string,
  perms: ReadonlyArray<unknown>,
  name: string,
  sessionID = SESSION,
): ProviderReplayEntry[] => [
  out("session.get", { sessionID }),
  rep("session.get", sess(cwd, perms, name, sessionID)),
];
const putInstr: ProviderReplayEntry[] = [
  out("session.instructions.entry.put", { sessionID: SESSION, key: "che-code", value: "<any>" }),
  rep("session.instructions.entry.put", null),
];
const promptRep = (id: string, sessionID = SESSION, created = 1790656601410) =>
  rep("session.prompt", {
    data: {
      id,
      sessionID,
      time: { created },
      type: "user",
      payload: { text: "<prompt>" },
      delivery: "steer",
    },
  });
const turn = (text: string): ProviderReplayEntry[] => [
  out("session.prompt", { sessionID: SESSION, text: "<any>" }),
  promptRep(`msg_user_${text}`),
  ev("session.text.ended", {
    sessionID: SESSION,
    assistantMessageID: `msg_assistant_${text}`,
    ordinal: 0,
    text,
  }),
  ev("session.execution.succeeded", { sessionID: SESSION }),
];
const model = (id: string, name: string) => ({
  id,
  modelID: id,
  providerID: "opencode",
  family: id,
  name,
  compatibility: { reasoningField: "reasoning_content" },
  package: "@opencode/ai/providers/openai-compatible",
  settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1760659200000 },
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 200000, input: 160000, output: 32000 },
});
const openSess = (
  directory: string,
  name: string,
  perms: ReadonlyArray<unknown> = cheRules(name),
  listAgents = false,
): ProviderReplayEntry[] => [
  out("event.subscribe"),
  out("model.list", "<any>"),
  rep("model.list", {
    location: { directory },
    data: [
      model("big-pickle", "Big Pickle"),
      model("mimo-v2.6-flash-free", "MiMo V2.6 Flash Free"),
    ],
  }),
  ...(listAgents ? [out("agent.list", "<any>"), rep("agent.list", agentList(directory))] : []),
  out("session.create", { location: { directory }, model: "<any>", permissions: perms }),
  rep("session.create", sess(directory, perms, name)),
];
const replaceWork = <T>(value: T, directory: string): T => {
  const walk = (x: unknown): unknown =>
    x === "<work>"
      ? directory
      : Array.isArray(x)
        ? x.map(walk)
        : typeof x === "object" && x !== null
          ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v)]))
          : x;
  return walk(value) as T;
};
const threadCmds = (
  name: string,
  worktreePath: string,
  interactionMode: ProviderInteractionMode = "default",
) => {
  const threadId = ThreadId.make(`thread:${name}`);
  const cmd = (k: string) => CommandId.make(`command:${name}:${k}`);
  const create: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: cmd("create"),
    threadId,
    projectId: ProjectId.make(`project:${name}`),
    title: name,
    modelSelection: bigPickle,
    runtimeMode: "full-access",
    interactionMode,
    branch: null,
    worktreePath,
  };
  const msg = (
    k: string,
    modelSelection: ModelSelection = bigPickle,
    text = `Reply: ${k}`,
  ): OrchestrationV2Command => ({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: cmd(k),
    threadId,
    messageId: MessageId.make(`message:${name}:${k}`),
    text,
    attachments: [],
    modelSelection,
    dispatchMode: { type: "start_immediately" },
  });
  return { threadId, cmd, create, msg };
};
const stepsFor = (
  commands: ReadonlyArray<OrchestrationV2Command>,
): Array<OrchestratorV2ScenarioStep> =>
  commands.flatMap((command) => [
    { type: "dispatch" as const, command },
    { type: "advance_clock" as const, duration: "1 millis" as const },
    ...(command.type === "message.dispatch"
      ? [{ type: "await_thread_idle" as const, threadId: command.threadId }]
      : []),
  ]);
const runScenario = (
  name: string,
  threadId: ThreadId,
  entries: ReadonlyArray<ProviderReplayEntry>,
  commands: ReadonlyArray<OrchestrationV2Command>,
  opts?: {
    readonly projectionThreadIds?: ReadonlyArray<ThreadId>;
    readonly steps?: Array<OrchestratorV2ScenarioStep>;
    readonly continuation?: boolean;
  },
) =>
  Effect.gen(function* () {
    const transcript = yield* OpenCode2OrchestratorReplayHarness.decodeTranscript({
      provider: OPENCODE_PROVIDER,
      protocol: OPENCODE2_HTTP_PROTOCOL,
      version: "2.0.18",
      scenario: name,
      entries,
    });
    const result = yield* runOrchestratorV2ProviderReplayScenario(
      {
        name,
        transcript,
        commands,
        steps: opts?.steps ?? stepsFor(commands),
        ...(opts?.projectionThreadIds === undefined
          ? {}
          : { projectionThreadIds: opts.projectionThreadIds }),
      },
      OpenCode2OrchestratorReplayHarness,
      opts?.continuation ? { runContinuationWorker: true } : undefined,
    ).pipe(provideDeterministicTestRuntime);
    assert.isDefined(result.projections.get(threadId));
    return result;
  });
const readFixture = (path: string) => readProviderReplayTranscript(new URL(path, import.meta.url));
const runBgFixture = (
  name: string,
  buildEntries: (entries: ReadonlyArray<ProviderReplayEntry>) => ReadonlyArray<ProviderReplayEntry>,
  extraMsg: boolean,
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const recorded = yield* readFixture(
      "./testkit/fixtures/opencode2_background/opencode_transcript.ndjson",
    );
    const t = threadCmds(name, cwd);
    const ids = yield* IdAllocator.IdAllocatorV2;
    const commands = [
      t.create,
      t.msg("start", bigPickle, BG_PROMPT),
      ...(extraMsg ? [t.msg("next")] : []),
    ];
    const result = yield* runScenario(name, t.threadId, buildEntries(recorded.entries), commands, {
      continuation: true,
      steps: [
        ...stepsFor(commands.slice(0, extraMsg ? 2 : 1)),
        { type: "dispatch", command: commands.at(-1)! },
        { type: "advance_clock", duration: "1 millis" },
        {
          type: "await_run_status",
          threadId: t.threadId,
          runId: ids.derive.run({ threadId: t.threadId, ordinal: extraMsg ? 2 : 1 }),
          status: "completed",
        },
        { type: "await_thread_idle", threadId: t.threadId },
      ],
    });
    return {
      projection: result.projections.get(t.threadId)!,
      threads: result.shellSnapshot.threads,
    };
  }).pipe(Effect.scoped, Effect.provide(layerRuntime));
const assertSettledSub = (
  p: OrchestrationV2ThreadProjection,
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | undefined;
  }>,
  status: string,
  snippet: string,
) => {
  assert.lengthOf(p.subagents, 1);
  assert.deepInclude(p.subagents[0] as Record<string, unknown>, { status });
  assert.include(p.subagents[0]?.result ?? "", snippet);
  assert.isFalse(p.turnItems.some((i) => i.status === "running" || i.status === "waiting"));
  assert.deepEqual(threads.find((row) => row.id === p.thread.id)?.pendingBackgroundTasks ?? [], []);
};

describe("OpenCode 2 through the orchestrator", () => {
  it.effect("switches the session's model before the next prompt when changed by a message", () =>
    Effect.gen(function* () {
      const name = "opencode2-model-switch";
      const t = threadCmds(name, yield* checkpointWorkspace(name));
      const { projections } = yield* runScenario(
        name,
        t.threadId,
        [
          ...openSess(t.create.worktreePath!, name),
          ...putInstr,
          ...turn("FIRST"),
          ...getSess(t.create.worktreePath!, cheRules(name), name),
          out("session.switchModel", {
            sessionID: SESSION,
            model: { providerID: "opencode", id: "mimo-v2.6-flash-free" },
          }),
          rep("session.switchModel", null),
          ...putInstr,
          ...turn("SECOND"),
        ],
        [t.create, t.msg("first"), t.msg("second", mimo)],
      );
      const p = projections.get(t.threadId)!;
      assert.deepEqual(
        p.runs.map((x) => [x.status, x.modelSelection.model]),
        [
          ["completed", bigPickle.model],
          ["completed", mimo.model],
        ],
      );
      assert.lengthOf(p.providerThreads, 1);
    }),
  );

  it.effect("rewrites the session's rules when the thread's mode changes between turns", () =>
    Effect.gen(function* () {
      const name = "opencode2-mode-change";
      const cwd = yield* checkpointWorkspace(name);
      const t = threadCmds(name, cwd);
      const mode = (k: string, runtimeMode: RuntimeMode): OrchestrationV2Command => ({
        type: "thread.runtime-mode.set",
        commandId: t.cmd(k),
        threadId: t.threadId,
        runtimeMode,
      });
      const { projections } = yield* runScenario(
        name,
        t.threadId,
        [
          ...openSess(cwd, name),
          ...putInstr,
          ...turn("FIRST"),
          ...getSess(cwd, cheRules(name), name),
          out("agent.list", "<any>"),
          rep("agent.list", agentList(cwd)),
          out("session.update", { sessionID: SESSION, permissions: autoRules(name) }),
          rep("session.update", null),
          ...turn("SECOND"),
          ...getSess(cwd, autoRules(name), name),
          out("session.update", { sessionID: SESSION, permissions: cheRules(name) }),
          rep("session.update", null),
          ...turn("THIRD"),
        ],
        [
          t.create,
          t.msg("first"),
          mode("auto-edit", "auto-accept-edits"),
          t.msg("second"),
          mode("full", "full-access"),
          t.msg("third"),
        ],
      );
      const p = projections.get(t.threadId)!;
      assert.deepEqual(
        p.runs.map((x) => x.status),
        ["completed", "completed", "completed"],
      );
      assert.lengthOf(p.providerThreads, 1);
    }),
  );

  it.effect("denies edits outside the plan directory in plan mode and lifts it after", () =>
    Effect.gen(function* () {
      const name = "opencode2-plan-rules";
      const cwd = yield* checkpointWorkspace(name);
      const t = threadCmds(name, cwd, "plan");
      const { projections } = yield* runScenario(
        name,
        t.threadId,
        [
          ...openSess(cwd, name, planRules(name), true),
          out("session.switchAgent", { sessionID: SESSION, agent: "plan" }),
          rep("session.switchAgent", null),
          ...putInstr,
          ...turn("PLANNED"),
          ...getSess(cwd, planRules(name), name),
          out("session.update", { sessionID: SESSION, permissions: cheRules(name) }),
          rep("session.update", null),
          out("session.switchAgent", { sessionID: SESSION, agent: "build" }),
          rep("session.switchAgent", null),
          ...turn("BUILT"),
        ],
        [
          t.create,
          t.msg("plan"),
          {
            type: "thread.interaction-mode.set",
            commandId: t.cmd("default"),
            threadId: t.threadId,
            interactionMode: "default",
          },
          t.msg("build"),
        ],
      );
      assert.deepEqual(
        projections.get(t.threadId)!.runs.map((x) => x.status),
        ["completed", "completed"],
      );
    }),
  );

  it.effect("forks before the next prompt", () =>
    Effect.gen(function* () {
      const name = "opencode2-fork";
      const cwd = yield* checkpointWorkspace(name);
      const recorded = yield* readFixture(
        "./testkit/fixtures/opencode2_fork/opencode_transcript.ndjson",
      );
      const src = threadCmds(name, cwd);
      const target = ThreadId.make(`thread:${name}:target`);
      const commands: ReadonlyArray<OrchestrationV2Command> = [
        src.create,
        src.msg("one"),
        src.msg("two"),
        {
          type: "thread.fork",
          createdBy: "user",
          creationSource: "web",
          commandId: src.cmd("fork"),
          sourceThreadId: src.threadId,
          targetThreadId: target,
          sourcePoint: {
            type: "run",
            runId: (yield* IdAllocator.IdAllocatorV2).derive.run({
              threadId: src.threadId,
              ordinal: 1,
            }),
          },
        },
        {
          ...src.msg("repeat"),
          threadId: target,
          messageId: MessageId.make(`message:${name}:repeat`),
        } as OrchestrationV2Command,
      ];
      const { projections } = yield* runScenario(
        name,
        target,
        replaceWork(recorded, cwd).entries,
        commands,
        { projectionThreadIds: [src.threadId, target] },
      );
      const forked = projections.get(target)!;
      assert.equal(forked.contextTransfers[0]?.resolution?.strategy, "native_fork");
      assert.equal(
        forked.providerThreads[0]?.nativeThreadRef?.nativeId,
        recorded.metadata?.["forkedNativeSessionId"],
      );
      assert.deepEqual(
        forked.runs.map((x) => x.status),
        ["completed"],
      );
      assert.deepEqual(
        forked.visibleTurnItems.flatMap((row) =>
          row.item.type === "assistant_message" ? [row.item.text] : [],
        ),
        ["ONE", "ONE"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerRuntime)),
  );

  it.effect("never sends OpenCode a queued message that was cancelled", () =>
    Effect.gen(function* () {
      const name = "opencode2-queued-cancel";
      const cwd = yield* checkpointWorkspace(name);
      const t = threadCmds(name, cwd);
      const queued = (k: string): OrchestrationV2Command =>
        ({
          ...t.msg(k),
          dispatchMode: { type: "queue_after_active" },
        }) as OrchestrationV2Command;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const run = (ord: number) => ids.derive.run({ threadId: t.threadId, ordinal: ord });
      const [first, second, third] = [t.msg("first"), queued("second"), queued("third")];
      const cancel: OrchestrationV2Command = {
        type: "queued-run.cancel",
        commandId: t.cmd("cancel"),
        threadId: t.threadId,
        runId: run(2),
      };
      const { projections } = yield* runScenario(
        name,
        t.threadId,
        [
          ...openSess(cwd, name),
          ...putInstr,
          out("session.prompt", { sessionID: SESSION, id: "<any>", text: "<any>" }),
          promptRep("msg_user_FIRST", SESSION, 1),
          ev("session.execution.succeeded", { sessionID: SESSION }, "first-turn-end"),
          ...turn("THIRD"),
        ],
        [t.create, first, second, third, cancel],
        {
          steps: [
            { type: "dispatch", command: t.create },
            { type: "advance_clock", duration: "1 millis" },
            { type: "dispatch", command: first, await: false, key: "first" },
            { type: "await_run_steerable", threadId: t.threadId, runId: run(1) },
            { type: "dispatch", command: second },
            { type: "dispatch", command: third },
            { type: "dispatch", command: cancel },
            { type: "await_run_status", threadId: t.threadId, runId: run(2), status: "cancelled" },
            { type: "release_replay_gate", label: "first-turn-end" },
            { type: "await", key: "first" },
            { type: "await_thread_idle", threadId: t.threadId },
          ],
        },
      );
      assert.deepEqual(
        projections.get(t.threadId)!.runs.map((c) => c.status),
        ["completed", "cancelled", "completed"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerRuntime)),
  );

  it.effect(
    "settles a background subagent whose end was lost with the stream, and takes the next turn",
    () =>
      Effect.gen(function* () {
        const { projection, threads } = yield* runBgFixture(
          "opencode2-background-lost",
          (entries) => [
            ...entries.slice(
              0,
              entries.findIndex(
                (e) => e.type !== "runtime_exit" && e.label === "session.step.started.3",
              ),
            ),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            out("session.active"),
            rep("session.active", { data: {} }),
            out("message.list", { sessionID: BG_CHILD, order: "desc", limit: "50" }),
            rep("message.list", {
              data: [
                {
                  id: "msg_0eb7a99b0001idleChildTurn0",
                  time: { created: 4 },
                  type: "idle",
                  outcome: "succeeded",
                },
                {
                  id: "msg_0eb7a916c001NRJQJ5gwIT0QnU",
                  time: { created: 3 },
                  type: "assistant",
                  agent: "general",
                  model: { id: "big-pickle", providerID: "opencode", variant: "default" },
                  content: [{ type: "text", text: "CHILD_OK" }],
                  finish: "stop",
                },
                {
                  id: "msg_0eb7a3aea001Lw1Pav5d4akfEg",
                  time: { created: 2 },
                  type: "user",
                  text: "Reply CHILD_OK.",
                },
              ],
              cursor: {},
            }),
            ...getSess("<work>", [], "spike background", BG_PARENT),
            out("session.prompt", { sessionID: BG_PARENT, id: "<any>", text: "<any>" }),
            promptRep("msg_next", BG_PARENT, 9),
            ev("session.execution.started", { sessionID: BG_PARENT }),
            ev("session.text.ended", {
              sessionID: BG_PARENT,
              assistantMessageID: "msg_next_reply",
              ordinal: 0,
              text: "NEXT",
            }),
            ev("session.execution.succeeded", { sessionID: BG_PARENT }),
          ],
          true,
        );
        assert.deepEqual(
          projection.runs.map((c) => c.status),
          ["completed", "completed"],
        );
        assertSettledSub(projection, threads, "interrupted", "lost its connection to OpenCode");
      }),
  );

  it.effect(
    "settles a background subagent whose report OpenCode delivers into the launching turn",
    () =>
      Effect.gen(function* () {
        const { projection, threads } = yield* runBgFixture(
          "opencode2-background-in-turn",
          (entries) => {
            const at = (label: string) =>
              entries.findIndex((e) => e.type !== "runtime_exit" && e.label === label);
            const labels = [
              "session.inbox.enqueued.3",
              "session.inbox.delivered.3",
              "session.text.ended.3",
              "session.execution.succeeded.3",
            ];
            return [
              ...entries.slice(0, at("session.execution.succeeded")),
              ...entries.slice(at("session.step.started.3"), at(labels[0]!)),
              ...labels.map((l) => entries[at(l)]!),
            ];
          },
          false,
        );
        assert.deepEqual(
          projection.runs.map((c) => c.status),
          ["completed"],
        );
        assertSettledSub(projection, threads, "completed", "CHILD_OK");
        assert.isTrue(
          projection.turnItems.some(
            (i) => i.type === "assistant_message" && i.text.includes("finished and returned"),
          ),
        );
      }),
  );
});
