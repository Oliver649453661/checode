import { it as effectIt } from "@effect/vitest";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalCloseInput,
  type TerminalObserveInput,
  type TerminalOpenInput,
  type TerminalResizeInput,
  type TerminalSessionSnapshot,
  type TerminalWriteInput,
} from "@cheche/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { runAtomCommand } from "./runtime.ts";
import {
  createTerminalEnvironmentAtoms,
  createTerminalSession,
  INITIAL_TERMINAL_LIFECYCLE,
  transitionTerminalLifecycle,
  type TerminalLifecycleEvent,
  type TerminalSessionMode,
} from "./terminal.ts";
import {
  EMPTY_TERMINAL_BUFFER_STATE,
  terminalOutputText,
  type TerminalBufferState,
} from "./terminalSession.ts";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
type CommandInput =
  | TerminalOpenInput
  | TerminalResizeInput
  | TerminalWriteInput
  | TerminalCloseInput;

function runLifecycle(events: ReadonlyArray<TerminalLifecycleEvent>) {
  let state = INITIAL_TERMINAL_LIFECYCLE;
  const commands: string[] = [];
  for (const event of events) {
    const step = transitionTerminalLifecycle(state, event);
    state = step.state;
    if (step.command !== null) commands.push(step.command);
  }
  return commands;
}
const statusEv = (status: TerminalBufferState["status"], version = 1): TerminalLifecycleEvent => ({
  type: "status",
  status,
  version,
});

function setup(
  options: {
    readonly initialInput?: string;
    readonly beforeCommand?: (name: string, input: CommandInput) => Promise<void>;
    readonly resizeFailure?: () => boolean;
  } = {},
) {
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const attachment = Atom.make<AsyncResult.AsyncResult<TerminalBufferState, unknown>>(
    AsyncResult.initial(true),
  );
  const observation = Atom.make<AsyncResult.AsyncResult<TerminalBufferState, unknown>>(
    AsyncResult.initial(true),
  );
  const access = { canOperate: true };
  const calls: Array<{ readonly command: string; readonly input: CommandInput }> = [];
  const pending: Promise<unknown>[] = [];
  const cmd = (name: string) => ({
    label: name,
    run: (_r: AtomRegistry.AtomRegistry, value: { readonly input: CommandInput }) => {
      const settled = Promise.withResolvers<void>();
      pending.push(settled.promise);
      return Effect.promise(async () => {
        calls.push({ command: name, input: value.input });
        if (options.beforeCommand) await options.beforeCommand(name, value.input);
      }).pipe(
        Effect.flatMap(() =>
          name === "resize" && options.resizeFailure?.()
            ? Effect.fail("resize rejected")
            : Effect.void,
        ),
        Effect.ensuring(Effect.sync(settled.resolve)),
      );
    },
  });
  const write = cmd("write");
  const exits: true[] = [];
  const live: boolean[] = [];
  const session = createTerminalSession(
    {
      attach: () => attachment,
      observe: () => observation,
      open: cmd("open"),
      resize: cmd("resize"),
      write,
      close: cmd("close"),
    },
    {
      target: { environmentId, threadId, terminalId: "term-1" },
      gridSize: { cols: 120, rows: 40 },
      initialInput: options.initialInput,
      canOperate: () => access.canOperate,
      onExit: () => exits.push(true),
      onLiveChange: (v) => live.push(v),
    },
  );
  const attached: TerminalSessionMode = {
    kind: "attached",
    input: { threadId, terminalId: "term-1", cwd: "/repo", cols: 80, rows: 24 },
  };
  const snap = (state: Partial<TerminalBufferState> & { readonly generation?: number }) => {
    const { generation = 1, ...rest } = state;
    return AsyncResult.success({
      ...EMPTY_TERMINAL_BUFFER_STATE,
      output: { ...EMPTY_TERMINAL_BUFFER_STATE.output, generation },
      ...rest,
    });
  };
  return {
    session,
    attached,
    access,
    exits,
    live,
    calls,
    flush: () => {
      for (const t of scheduled.splice(0)) t();
    },
    detach: () => registry.set(attachment, AsyncResult.initial(true)),
    emit: (s: Partial<TerminalBufferState> & { readonly generation?: number }) =>
      registry.set(attachment, snap(s)),
    observe: (s: Partial<TerminalBufferState>) => registry.set(observation, snap(s)),
    mount: (mode: TerminalSessionMode) => registry.mount(session.driver(mode)),
    of: (name: string) => calls.filter((c) => c.command === name).map((c) => c.input),
    complete: async (count = pending.length) => {
      await Promise.all(pending.slice(0, count));
      await runAtomCommand(registry, write, {
        input: { threadId, terminalId: "term-1", data: "typed" },
      });
    },
  };
}

it("manages lifecycle transitions, grid replay, exits, viewer upgrades, and reopen options", () => {
  expect(runLifecycle([statusEv("exited"), statusEv("exited", 2)])).toEqual(["reopen"]);
  expect(runLifecycle([statusEv("exited"), statusEv("running", 3), statusEv("exited", 4)])).toEqual(
    ["reopen", "exit"],
  );
  expect(
    runLifecycle([statusEv("exited"), { type: "reopen-failed" }, statusEv("exited", 2)]),
  ).toEqual(["reopen", "reopen"]);

  const grid = setup();
  grid.mount(grid.attached);
  grid.emit({ status: "running", version: 1 });
  grid.session.reportGridSize({ cols: 100, rows: 30 });
  grid.session.reportGridSize({ cols: 100, rows: 30 });
  grid.emit({ status: "running", version: 0, generation: 2 });
  grid.emit({ status: "running", version: 1, generation: 2 });
  grid.emit({ status: "running", version: 2, generation: 2, attachGeneration: 2 });
  expect(grid.of("resize")).toEqual([
    { threadId, terminalId: "term-1", cols: 120, rows: 40 },
    { threadId, terminalId: "term-1", cols: 100, rows: 30 },
    { threadId, terminalId: "term-1", cols: 100, rows: 30 },
    { threadId, terminalId: "term-1", cols: 100, rows: 30 },
  ]);

  const exiting = setup();
  exiting.mount(exiting.attached);
  exiting.emit({ status: "running", version: 1, lifecycleVersion: 0 });
  exiting.emit({ status: "exited", version: 2 });
  expect([
    exiting.of("close").length,
    exiting.of("open").length,
    exiting.exits.length,
    exiting.live,
  ]).toEqual([1, 0, 1, [true, false]]);

  const viewer = setup();
  viewer.access.canOperate = false;
  const unmountV = viewer.mount({ kind: "observing" });
  viewer.observe({ status: "exited", version: 1 });
  viewer.access.canOperate = true;
  unmountV();
  viewer.flush();
  viewer.mount(viewer.attached);
  viewer.emit({ status: "exited", version: 1 });
  expect(viewer.of("open")).toEqual([]);

  const detached = setup();
  const unmountA = detached.mount(detached.attached);
  detached.emit({ status: "running", version: 1 });
  unmountA();
  detached.flush();
  detached.detach();
  detached.mount(detached.attached);
  detached.emit({ status: "exited", version: 2 });
  expect([detached.of("close").length, detached.exits.length, detached.of("open").length]).toEqual([
    0, 0, 1,
  ]);

  const reopen = setup();
  const openInput = {
    threadId,
    terminalId: "term-1",
    cwd: "/repo",
    worktreePath: "/repo/.wt",
    cols: 80,
    rows: 24,
    env: { FOO: "bar" },
    providerInstanceId: ProviderInstanceId.make("claude-default"),
    stopOnSettle: true,
  };
  reopen.mount({ kind: "attached", input: openInput });
  reopen.emit({ status: "exited", version: 1 });
  expect(reopen.of("open")).toEqual([openInput]);
});

it.each(["failed resize", "starting snapshot", "unmeasured grid"] as const)(
  "defers launch initialInput after %s until a running shell is resized",
  async (scenario) => {
    let failResize = scenario === "failed resize";
    const written = Promise.withResolvers<void>();
    const s = setup({
      initialInput: "pnpm dev\r",
      resizeFailure: () => failResize,
      beforeCommand: async (name, input) => {
        if (name === "write" && "data" in input && input.data === "pnpm dev\r") written.resolve();
      },
    });
    if (scenario !== "unmeasured grid") s.session.reportGridSize({ cols: 120, rows: 40 });
    s.mount(s.attached);
    s.emit({ status: scenario === "starting snapshot" ? "starting" : "running", version: 1 });
    await s.complete();
    expect(s.of("write")).toEqual([{ threadId, terminalId: "term-1", data: "typed" }]);
    failResize = false;
    s.session.reportGridSize(
      scenario === "unmeasured grid" ? { cols: 120, rows: 40 } : { cols: 100, rows: 30 },
    );
    s.emit({ status: "running", version: 2 });
    await written.promise;
    expect(s.of("write")).toEqual([
      { threadId, terminalId: "term-1", data: "typed" },
      { threadId, terminalId: "term-1", data: "pnpm dev\r" },
    ]);
  },
);

const wireInput = <T extends object>(input: T) => ({
  ...input,
  maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  supportsSnapshotSequenceState: true,
});
const makeSnapshot = (over: Partial<TerminalSessionSnapshot> = {}): TerminalSessionSnapshot => ({
  threadId,
  terminalId: "term-1",
  cwd: "/repo",
  worktreePath: null,
  status: "running",
  pid: 123,
  supportsConditionalWrites: true,
  history: "",
  exitCode: null,
  exitSignal: null,
  label: "Terminal 1",
  updatedAt: "2026-11-15T00:00:00.000Z",
  ...over,
});
const mountBuffer = Effect.fnUntraced(function* (
  atom: Atom.Atom<AsyncResult.AsyncResult<TerminalBufferState, unknown>>,
) {
  const registry = AtomRegistry.make();
  const listeners = new Set<(v: TerminalBufferState) => void>();
  const unmount = registry.subscribe(
    atom,
    (r) => {
      if (AsyncResult.isSuccess(r)) for (const fn of listeners) fn(r.value);
    },
    { immediate: true },
  );
  let disposed = false;
  const dispose = () => {
    if (!disposed) {
      disposed = true;
      unmount();
      registry.dispose();
    }
  };
  yield* Effect.addFinalizer(() => Effect.sync(dispose));
  const waitFor = (pred: (v: TerminalBufferState) => boolean) =>
    Effect.suspend(() => {
      const cur = registry.get(atom);
      if (AsyncResult.isSuccess(cur) && pred(cur.value)) return Effect.succeed(cur.value);
      return Effect.acquireUseRelease(
        Deferred.make<TerminalBufferState>(),
        (ready) => {
          const l = (v: TerminalBufferState) => {
            if (pred(v)) Deferred.doneUnsafe(ready, Exit.succeed(v));
          };
          listeners.add(l);
          return Deferred.await(ready).pipe(
            Effect.ensuring(Effect.sync(() => listeners.delete(l))),
          );
        },
        () => Effect.void,
      );
    });
  return {
    registry,
    dispose,
    waitFor,
    waitForVersion: (v: number) => waitFor((s) => s.version >= v),
  };
});

const makeHarness = Effect.fnUntraced(function* (opts?: {
  readonly attachStream?: (
    input: TerminalAttachInput,
    attempt: number,
  ) => Stream.Stream<TerminalAttachStreamEvent>;
  readonly onEmit?: (value: unknown) => Effect.Effect<void>;
}) {
  const attachInputs = yield* Queue.unbounded<TerminalAttachInput>();
  const observeInputs = yield* Queue.unbounded<TerminalObserveInput>();
  const events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
  let attempt = 0;
  const makeClient = () =>
    ({
      [WS_METHODS.terminalAttach]: (input: TerminalAttachInput) => {
        const n = ++attempt;
        return Stream.fromEffect(Queue.offer(attachInputs, input)).pipe(
          Stream.drain,
          Stream.concat(
            opts?.attachStream ? opts.attachStream(input, n) : Stream.fromQueue(events),
          ),
        );
      },
      [WS_METHODS.terminalObserve]: (input: TerminalObserveInput) =>
        Stream.fromEffect(Queue.offer(observeInputs, input)).pipe(
          Stream.drain,
          Stream.concat(Stream.fromQueue(events)),
        ),
    }) as unknown as RpcSession.RpcSession["client"];
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  });
  const supervisorSession = yield* SubscriptionRef.make(
    Option.some({ client: makeClient() } as RpcSession.RpcSession),
  );
  const streamGeneration = yield* SubscriptionRef.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Test",
      httpBaseUrl: "https://t.example.test",
      wsBaseUrl: "wss://t.example.test",
    }),
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  type Environments = EnvironmentRegistry.EnvironmentRegistry["Service"];
  const run: Environments["run"] = (_id, eff) =>
    Effect.provideService(eff, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: Environments["followStream"] = (_id, s) =>
    SubscriptionRef.changes(streamGeneration).pipe(
      Stream.switchMap(() =>
        Stream.provideService(
          opts?.onEmit ? Stream.tap(s, opts.onEmit) : s,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisor,
        ),
      ),
    );
  const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as Environments);
  return {
    atoms: createTerminalEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, envRegistry)),
    ),
    attachInputs,
    observeInputs,
    events,
    streamGeneration,
    reconnectSession: () =>
      SubscriptionRef.set(
        supervisorSession,
        Option.some({ client: makeClient() } as RpcSession.RpcSession),
      ),
  };
});

const takeThenSignal = (
  q: Queue.Queue<TerminalAttachStreamEvent>,
  count: number,
  ready: Deferred.Deferred<void>,
) =>
  Stream.fromQueue(q).pipe(
    Stream.take(count),
    Stream.concat(
      Stream.fromEffect(Deferred.succeed(ready, undefined)).pipe(
        Stream.drain,
        Stream.concat(Stream.never),
      ),
    ),
  );

effectIt.effect(
  "resumes attach/observe incrementally, guards activity sequence gaps, restarts exited buffers, and handles script launches",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const input = { threadId, terminalId: "term-1", cwd: "/repo", restartIfNotRunning: true };
      const sent = wireInput(input);
      const atom = h.atoms.attach({ environmentId, input });
      const m1 = yield* mountBuffer(atom);
      expect(yield* Queue.take(h.attachInputs)).toEqual(sent);
      yield* Queue.offer(h.events, {
        type: "snapshot",
        snapshot: makeSnapshot({ history: "hello\r\n", sessionGeneration: "g1", sequence: 2 }),
      });
      const s1 = yield* m1.waitForVersion(1);
      yield* Queue.offer(h.events, {
        type: "output",
        threadId,
        terminalId: "term-1",
        data: "world\r\n",
        sequence: 3,
      });
      expect((yield* m1.waitForVersion(2)).lastSequence).toBe(3);
      yield* SubscriptionRef.update(h.streamGeneration, (g) => g + 1);
      expect(yield* Queue.take(h.attachInputs)).toEqual({
        ...sent,
        resume: true,
        sessionGeneration: "g1",
        afterSequence: 3,
      });
      m1.dispose();

      const m2 = yield* mountBuffer(atom);
      expect(yield* Queue.take(h.attachInputs)).toEqual({
        ...sent,
        resume: true,
        sessionGeneration: "g1",
        afterSequence: 3,
      });
      expect(AsyncResult.isInitial(m2.registry.get(atom))).toBe(true);
      yield* Queue.offer(h.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          history: "missed\r\n",
          incremental: true,
          sessionGeneration: "g1",
          sequence: 4,
        }),
      });
      const s3 = yield* m2.waitForVersion(3);
      expect([terminalOutputText(s3.output), s3.output.generation, s3.attachGeneration]).toEqual([
        "hello\r\nworld\r\nmissed\r\n",
        s1.output.generation,
        s1.attachGeneration + 1,
      ]);
      yield* Queue.offer(h.events, { type: "closed", threadId, terminalId: "term-1" });
      yield* m2.waitForVersion(4);
      m2.dispose();
      const m3 = yield* mountBuffer(atom);
      expect(yield* Queue.take(h.attachInputs)).toEqual(sent);
      m3.dispose();

      const obsH = yield* makeHarness();
      const obsIn = { threadId, terminalId: "term-obs" };
      const obsAtom = obsH.atoms.observe({ environmentId, input: obsIn });
      const o1 = yield* mountBuffer(obsAtom);
      expect(yield* Queue.take(obsH.observeInputs)).toEqual(wireInput(obsIn));
      yield* Queue.offer(obsH.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-obs",
          history: "one\r\n",
          sessionGeneration: "go",
          sequence: 5,
        }),
      });
      yield* o1.waitForVersion(1);
      o1.dispose();
      const o2 = yield* mountBuffer(obsAtom);
      expect(yield* Queue.take(obsH.observeInputs)).toEqual({
        ...wireInput(obsIn),
        sessionGeneration: "go",
        afterSequence: 5,
      });
      yield* Queue.offer(obsH.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-obs",
          history: "two\r\n",
          incremental: true,
          sessionGeneration: "go",
          sequence: 6,
        }),
      });
      expect(terminalOutputText((yield* o2.waitForVersion(2)).output)).toBe("one\r\ntwo\r\n");
      o2.dispose();

      const raceH = yield* makeHarness();
      const raceIn = { threadId, terminalId: "term-race", cwd: "/repo", restartIfNotRunning: true };
      const raceAtom = raceH.atoms.attach({ environmentId, input: raceIn });
      const r1 = yield* mountBuffer(raceAtom);
      yield* Queue.take(raceH.attachInputs);
      yield* Queue.offer(raceH.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-race",
          history: "a\r\n",
          sessionGeneration: "gr",
          sequence: 2,
          cols: 80,
          rows: 24,
        }),
      });
      yield* r1.waitForVersion(1);
      yield* Queue.offer(raceH.events, {
        type: "activity",
        threadId,
        terminalId: "term-race",
        hasRunningSubprocess: true,
        label: "node",
        cols: 100,
        rows: 40,
        sequence: 4,
      });
      expect((yield* r1.waitFor((v) => v.grid?.cols === 100)).lastSequence).toBe(2);
      r1.dispose();
      const r2 = yield* mountBuffer(raceAtom);
      expect(yield* Queue.take(raceH.attachInputs)).toEqual({
        ...wireInput(raceIn),
        resume: true,
        sessionGeneration: "gr",
        afterSequence: 2,
      });
      r2.dispose();

      const scriptH = yield* makeHarness();
      const baseIn = {
        threadId,
        terminalId: "term-s",
        cwd: "/repo",
        worktreePath: null,
        cols: 80,
        rows: 24,
      };
      const sm1 = yield* mountBuffer(scriptH.atoms.attach({ environmentId, input: baseIn }));
      yield* Queue.take(scriptH.attachInputs);
      yield* Queue.offer(scriptH.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-s",
          history: "$ ",
          sessionGeneration: "gs",
          sequence: 2,
        }),
      });
      yield* sm1.waitForVersion(1);
      sm1.dispose();
      const scriptIn = {
        ...baseIn,
        cols: 100,
        rows: 30,
        env: { B: "2", A: "1" },
        stopOnSettle: true,
        restartIfNotRunning: true,
      };
      const sm2 = yield* mountBuffer(scriptH.atoms.attach({ environmentId, input: scriptIn }));
      expect(yield* Queue.take(scriptH.attachInputs)).toEqual({
        ...wireInput(scriptIn),
        sessionGeneration: "gs",
        afterSequence: 2,
      });
      yield* Queue.offer(scriptH.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-s",
          history: "ok\r\n",
          incremental: true,
          sessionGeneration: "gs",
          sequence: 3,
        }),
      });
      yield* sm2.waitForVersion(2);
      sm2.dispose();
      const sm3 = yield* mountBuffer(
        scriptH.atoms.attach({
          environmentId,
          input: { ...scriptIn, cols: 120, rows: 40, env: { A: "1", B: "2" } },
        }),
      );
      expect(yield* Queue.take(scriptH.attachInputs)).toEqual({
        ...wireInput({ ...scriptIn, cols: 120, rows: 40, env: { A: "1", B: "2" } }),
        resume: true,
        sessionGeneration: "gs",
        afterSequence: 3,
      });
      sm3.dispose();

      const exH = yield* makeHarness();
      const exIn = {
        threadId,
        terminalId: "term-ex",
        cwd: "/repo",
        restartIfNotRunning: true,
        stopOnSettle: true,
      };
      const exAtom = exH.atoms.attach({ environmentId, input: exIn });
      const e1 = yield* mountBuffer(exAtom);
      yield* Queue.take(exH.attachInputs);
      yield* Queue.offer(exH.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-ex",
          history: "old\r\n",
          sessionGeneration: "g1",
          sequence: 2,
        }),
      });
      yield* e1.waitForVersion(1);
      yield* Queue.offer(exH.events, {
        type: "exited",
        threadId,
        terminalId: "term-ex",
        exitCode: 0,
        exitSignal: null,
        sequence: 3,
      });
      yield* e1.waitFor((v) => v.status === "exited");
      e1.dispose();
      const e2 = yield* mountBuffer(exAtom);
      expect(yield* Queue.take(exH.attachInputs)).toEqual({
        ...wireInput(exIn),
        sessionGeneration: "g1",
        afterSequence: 2,
      });
      yield* Queue.offer(exH.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-ex",
          history: "new\r\n",
          sessionGeneration: "g2",
          sequence: 1,
        }),
      });
      expect((yield* e2.waitForVersion(3)).sessionGeneration).toBe("g2");
    }),
);

effectIt.effect(
  "drops stale queued output from a replaced attach attempt before applying incremental replay",
  () =>
    Effect.gen(function* () {
      const tid = "term-dedup";
      const [q1, q2, q3] = yield* Effect.all([
        Queue.unbounded<TerminalAttachStreamEvent>(),
        Queue.unbounded<TerminalAttachStreamEvent>(),
        Queue.unbounded<TerminalAttachStreamEvent>(),
      ]);
      const [snap1, rel1, snap2, rel2, a1Done, a2Done, a2Stale, a3Done] = yield* Effect.all([
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
      ]);
      const h = yield* makeHarness({
        attachStream: (_i, n) =>
          n === 1
            ? takeThenSignal(q1, 2, a1Done)
            : n === 2
              ? Stream.fromQueue(q2).pipe(
                  Stream.take(1),
                  Stream.concat(
                    Stream.fromEffect(Deferred.succeed(a2Done, undefined)).pipe(
                      Stream.drain,
                      Stream.concat(takeThenSignal(q2, 1, a2Stale)),
                    ),
                  ),
                )
              : takeThenSignal(q3, 1, a3Done),
        onEmit: (v) => {
          const b = v as TerminalBufferState;
          if (b.attachGeneration === 1 && b.lastSequence === 2)
            return Deferred.succeed(snap1, undefined).pipe(Effect.andThen(Deferred.await(rel1)));
          if (b.attachGeneration === 2 && b.lastSequence === 3)
            return Deferred.succeed(snap2, undefined).pipe(Effect.andThen(Deferred.await(rel2)));
          return Effect.void;
        },
      });
      const m = yield* mountBuffer(
        h.atoms.attach({
          environmentId,
          input: { threadId, terminalId: tid, cwd: "/repo", restartIfNotRunning: true },
        }),
      );
      yield* Queue.take(h.attachInputs);
      yield* Queue.offer(q1, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: tid,
          history: "hello\r\n",
          sessionGeneration: "g1",
          sequence: 2,
        }),
      });
      yield* Deferred.await(snap1);
      yield* Queue.offer(q1, {
        type: "output",
        threadId,
        terminalId: tid,
        data: "dup\r\n",
        sequence: 3,
      });
      yield* Deferred.await(a1Done);

      yield* h.reconnectSession();
      expect(yield* Queue.take(h.attachInputs)).toMatchObject({
        sessionGeneration: "g1",
        afterSequence: 2,
        resume: true,
      });
      yield* Queue.offer(q2, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: tid,
          history: "dup\r\n",
          incremental: true,
          sessionGeneration: "g1",
          sequence: 3,
        }),
      });
      yield* Deferred.await(a2Done);
      yield* Deferred.succeed(rel1, undefined);
      yield* Deferred.await(snap2);
      yield* Queue.offer(q2, {
        type: "output",
        threadId,
        terminalId: tid,
        data: "partial\r\n",
        sequence: 4,
      });
      yield* Deferred.await(a2Stale);

      yield* h.reconnectSession();
      expect(yield* Queue.take(h.attachInputs)).toMatchObject({
        sessionGeneration: "g1",
        afterSequence: 3,
        resume: true,
      });
      yield* Queue.offer(q3, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: tid,
          history: "partial\r\ntail\r\n",
          incremental: true,
          sessionGeneration: "g1",
          sequence: 5,
        }),
      });
      yield* Deferred.await(a3Done);
      yield* Deferred.succeed(rel2, undefined);

      const exact = yield* m.waitFor((v) => v.attachGeneration >= 2);
      expect([terminalOutputText(exact.output), exact.lastSequence, exact.version]).toEqual([
        "hello\r\ndup\r\n",
        3,
        2,
      ]);
      const final = yield* m.waitFor((v) => v.attachGeneration >= 3);
      expect([terminalOutputText(final.output), final.lastSequence, final.version]).toEqual([
        "hello\r\ndup\r\npartial\r\ntail\r\n",
        5,
        3,
      ]);
    }),
);
