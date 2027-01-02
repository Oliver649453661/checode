import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  retainedTerminalHistory,
  SecretProviderId,
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
  TerminalAttachStreamEvent,
  TerminalCwdNotFoundError,
  type TerminalEvent,
  type TerminalOpenInput,
  TerminalProviderInstanceNotFoundError,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  type TerminalWriteInput,
  ThreadId,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as PtyAdapter from "@cheche/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";
import { expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as WindowsProcessTable from "../process/windowsProcessTable.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  layerThreadWorktreeRestore,
  makePrepareTerminalLaunch,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as TerminalManager from "./Manager.ts";
import { terminalOutputStream } from "./OutputProtocol.ts";

vi.mock("effect/SynchronizedRef", async (importOriginal) => {
  const original = await importOriginal<typeof SynchronizedRef>();
  return { ...original, make: vi.fn(original.make), modify: vi.fn(original.modify) };
});

const POWERSHELL_ARGS = [
  "-NoLogo",
  "-NoExit",
  "-Command",
  "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()",
];
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const layerWithHostPlatform = (platform: NodeJS.Platform) =>
  Layer.succeed(HostProcess.Platform, platform);
const openInput = (overrides: Partial<TerminalOpenInput> = {}): TerminalOpenInput => ({
  threadId: "thread-1",
  terminalId: DEFAULT_TERMINAL_ID,
  cwd: process.cwd(),
  cols: 100,
  rows: 24,
  ...overrides,
});
const historyLogPath = (logsDir: string, threadId = "thread-1") =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => join(logsDir, `terminal_${Base64Url.encode(threadId)}.log`)),
  );
const readFileString = (filePath: string) =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));

class FakePtyProcess implements PtyAdapter.PtyProcess {
  readonly writes: Array<string | Buffer> = [];
  readonly resizeCalls: Array<{ cols: number; rows: number }> = [];
  readonly killSignals: Array<string | undefined> = [];
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  readonly pid: number;
  killed = false;
  onKill: ((signal?: string) => void) | undefined;
  constructor(pid: number) {
    this.pid = pid;
  }
  write(data: string | Buffer): void {
    this.writes.push(data);
  }
  resize(cols: number, rows: number): void {
    this.resizeCalls.push({ cols, rows });
  }
  kill(signal?: string): void {
    this.killed = true;
    this.killSignals.push(signal);
    this.onKill?.(signal);
  }
  onData(cb: (data: string) => void): () => void {
    this.dataListeners.add(cb);
    return () => void this.dataListeners.delete(cb);
  }
  onExit(cb: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    this.exitListeners.add(cb);
    return () => void this.exitListeners.delete(cb);
  }
  emitData(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
  emitExit(event: PtyAdapter.PtyExitEvent): void {
    for (const l of this.exitListeners) l(event);
  }
  get exitListenerCount(): number {
    return this.exitListeners.size;
  }
}

class FakePtyAdapter {
  readonly spawnInputs: PtyAdapter.PtySpawnInput[] = [];
  readonly processes: FakePtyProcess[] = [];
  readonly spawnFailures: Error[] = [];
  private nextPid = 9000;
  spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    this.spawnInputs.push(input);
    const failure = this.spawnFailures.shift();
    if (failure)
      return Effect.fail(
        new PtyAdapter.PtySpawnError({ adapter: "fake", shell: input.shell, cause: failure }),
      );
    const proc = new FakePtyProcess(this.nextPid++);
    this.processes.push(proc);
    return Effect.succeed(proc);
  }
}

class GatedPtyAdapter extends FakePtyAdapter {
  gate: {
    readonly spawning: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  } | null = null;
  override spawn(input: PtyAdapter.PtySpawnInput) {
    const gate = this.gate;
    this.gate = null;
    return gate
      ? Deferred.succeed(gate.spawning, undefined).pipe(
          Effect.andThen(Deferred.await(gate.release)),
          Effect.andThen(super.spawn(input)),
        )
      : super.spawn(input);
  }
}

type CreateManagerOptions = Omit<
  Parameters<typeof TerminalManager.makeWithOptions>[0],
  "logsDir" | "historyLineLimit" | "ptyAdapter"
> & { ptyAdapter?: FakePtyAdapter };
const createManager = (historyLineLimit = 5, options: CreateManagerOptions = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { join } = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "checode-terminal-" });
    const logsDir = join(baseDir, "userdata", "logs", "terminals");
    const ptyAdapter = options.ptyAdapter ?? new FakePtyAdapter();
    const manager = yield* TerminalManager.makeWithOptions({
      ...options,
      logsDir,
      historyLineLimit,
      ptyAdapter,
      foregroundProcessGroup: options.foregroundProcessGroup ?? ((pid) => Effect.succeed(pid)),
      processKillGraceMs: options.processKillGraceMs ?? 1,
    }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));
    const eventsRef = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
    const unsubscribe = yield* manager.subscribe((e) =>
      Ref.update(eventsRef, (all) => [...all, e]),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    return { baseDir, logsDir, ptyAdapter, manager, getEvents: Ref.get(eventsRef) };
  });

const publishOutput = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  proc: FakePtyProcess,
  data: string,
) {
  const seen = yield* Deferred.make<number>();
  const stop = yield* manager.subscribe((e) =>
    e.type === "output" && e.data === data
      ? Deferred.succeed(seen, e.sequence ?? 0).pipe(Effect.asVoid)
      : Effect.void,
  );
  proc.emitData(data);
  return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
});
const publishPastOutputBudget = (
  manager: TerminalManager.TerminalManager["Service"],
  proc: FakePtyProcess,
) =>
  Effect.gen(function* () {
    const published = yield* Deferred.make<void>();
    const stop = yield* manager.subscribe((e) =>
      e.type === "output" && e.data === "last\n"
        ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
        : Effect.void,
    );
    for (let i = 0; i < 9; i++) proc.emitData("x".repeat(1024 * 1024));
    proc.emitData("last\n");
    yield* Deferred.await(published);
    stop();
  });
const snapshotOnce = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  method: "attachStream" | "observeStream" | "resyncStream",
  input: Parameters<TerminalManager.TerminalManager["Service"]["attachStream"]>[0],
) {
  const events: TerminalAttachStreamEvent[] = [];
  (yield* manager[method](input, (e) => Effect.sync(() => void events.push(e))))();
  const first = events[0];
  if (first?.type !== "snapshot") throw new Error("Expected snapshot");
  return first.snapshot;
});

it("preserves mixed text and a split surrogate beside large ASCII chunks", () => {
  const text = "a".repeat(16 * 1024) + "名".repeat(16 * 1024 - 3) + "é\u0000\ud83d";
  const history = new TerminalManager.BoundedTerminalHistory(5000, text);
  expect(history.value()).toBe(text);
  const initial = history.persistenceUpdate();
  history.append("\ude80!");
  const update = history.persistenceUpdate(initial.cursor);
  expect(update.append).toBe(false);
  expect(update.data).toBe(text + "\ude80!");
  expect(update.cursor.fileBytes).toBe(Buffer.byteLength(update.data));
});

function retainedHistory(text: string, maxLines: number, maxBytes = Infinity): string {
  const terminated = text.endsWith("\n");
  const lines = text.split("\n");
  if (terminated) lines.pop();
  const retained = lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
  const capped = terminated ? `${retained}\n` : retained;
  const points = Array.from(capped);
  let start = points.length;
  let bytes = 0;
  while (start > 0 && bytes + Buffer.byteLength(points[start - 1]!) <= maxBytes) {
    bytes += Buffer.byteLength(points[start - 1]!);
    start--;
  }
  const kept = points.slice(start).join("");
  return maxLines <= 0 || maxBytes <= 0
    ? kept
    : kept.slice(
        terminalSequenceEnd(
          terminalSequenceStateAfter(0, text, 0, text.length - kept.length),
          kept,
        ),
      );
}

it("preserves parser context and surrogate replacement at a snapshot chunk boundary", () => {
  const prefix = "x".repeat(16 * 1024);
  const clipped = (text: string) => {
    const history = new TerminalManager.BoundedTerminalHistory(5000, text);
    return retainedTerminalHistory(history.snapshotSource(4), 4);
  };
  expect(clipped(prefix.slice(2) + "\u001b[31mOK")).toBe("OK");
  expect(clipped(prefix + "\ud800Q")).toBe("\ufffdQ");
  expect(clipped("\ud800Q")).toBe("\ud800Q");
});

it("preserves line/byte limits across chunks, Unicode, ANSI, clear, and overlong control sequences", () => {
  let seed = 0x20260904;
  const fragments = [
    "",
    "a",
    "\n",
    "\n\n",
    "\r",
    "\r\n",
    "café",
    "名",
    "🚀",
    "\u001b[31m",
    "\u001b[0m",
    "\u001b]8;;url\u0007",
    "\u001b]0;",
    "\u001bP",
    "\u0007",
    "\u001b\\",
    "\ud83d",
    "\ude80",
  ];
  const next = () =>
    fragments[(seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0) % fragments.length]!;
  for (const maxBytes of [0, 3, 64, Infinity]) {
    for (const maxLines of [0, 1, 3, 5_000]) {
      let full = "before\ninitial\n";
      const history = new TerminalManager.BoundedTerminalHistory(maxLines, full, maxBytes);
      expect(history.value()).toBe(retainedHistory(full, maxLines, maxBytes));
      for (let step = 0; step < 120; step++) {
        if (step === 60) {
          history.clear();
          full = "";
        }
        const chunk = next() + next();
        history.append(chunk);
        full += chunk;
        expect(history.value()).toBe(retainedHistory(full, maxLines, maxBytes));
      }
    }
  }
  const limit = DEFAULT_MAX_TERMINAL_BUFFER_BYTES;
  const filler = "0123456789 123\r\n".repeat(64);
  const fed = filler.repeat(Math.ceil(limit / filler.length) + 2);
  const breaks = fed.replaceAll(/[^\r\n]/g, "");
  for (const { name, open, end, history } of [
    { name: "OSC BEL", open: ["\u001b]0;"], end: ["\u0007"], history: "\u001b\\" },
    {
      name: "OSC split ST",
      open: ["\u001b]0;"],
      end: ["\u001b", "\\\u001b[31m"],
      history: "\u001b\\\u001b[31m",
    },
    {
      name: "CSI after title",
      open: ["\u001b]0;title", "\u001b["],
      end: ["\n6n"],
      history: `\u001b]0;title\u001b\\${breaks}\n`,
    },
    {
      name: "CSI ESC",
      open: ["\u001b["],
      end: ["\n\u001b[31m"],
      history: `\u001b\\${breaks}\n\u001b[31m`,
    },
  ]) {
    let held: TerminalManager.PendingHistorySequence = "";
    let visible = "";
    const feed = (d: string) => {
      const s = TerminalManager.sanitizeTerminalHistoryChunk(held, d);
      held = s.pendingControlSequence;
      visible += s.visibleText;
    };
    feed("before\n");
    for (const d of open) feed(d);
    for (let o = 0; o < fed.length; o += filler.length) feed(fed.slice(o, o + filler.length));
    expect(held.length, name).toBeLessThanOrEqual(3);
    for (const d of end) feed(d);
    feed("after\n");
    expect([held, visible], name).toEqual(["", `before\n${history}after\n`]);
  }
  for (const atLimit of ["\u001b]".padEnd(limit, "0"), "\u001b[".padEnd(limit, "0")]) {
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", atLimit)).toEqual({
      visibleText: "",
      pendingControlSequence: atLimit,
    });
    const ended = `${atLimit}0${atLimit[1] === "]" ? "\u0007" : "m"}`;
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", ended)).toEqual({
      visibleText: ended,
      pendingControlSequence: "",
    });
  }
  for (const kept of ["OLD\u001bc\u001b[31mNEW", "abc\u001b7\u001b[2;5HB\u001b8Z"])
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", kept)).toEqual({
      visibleText: kept,
      pendingControlSequence: "",
    });
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
  { excludeTestServices: true },
)("TerminalManager", (it) => {
  it.effect.each([
    { method: "open", location: "managed" },
    { method: "attach", location: "managed" },
    { method: "open", location: "subdirectory" },
    { method: "open", location: "unmanaged" },
    { method: "open", location: "no-worktree" },
  ] as const)(
    "recovers $method with a $location cwd without a cleanup gap",
    ({ method, location }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        const worktreePath =
          location === "unmanaged"
            ? path.join(baseDir, "missing")
            : path.join(baseDir, "worktrees", "project", "feature");
        const cwd = location === "subdirectory" ? path.join(worktreePath, "src") : worktreePath;
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;
        const { prepareLaunch, pendingSetup } = yield* Effect.all({
          prepareLaunch: makePrepareTerminalLaunch(() =>
            Effect.succeed({
              id: ThreadId.make("thread-1"),
              projectId: ProjectId.make("project-1"),
              worktreePath: location === "no-worktree" ? null : worktreePath,
              branch: "feature",
            }),
          ),
          pendingSetup: Effect.map(ThreadWorktreeRestore, (r) => r.pendingSetup),
        }).pipe(
          Effect.provide(
            Layer.provide(
              layerThreadWorktreeRestore,
              Layer.mergeAll(
                ServerConfig.layerTest(baseDir, baseDir),
                ServerSettings.layerTest(),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome({ workspaceRoot: baseDir } as never),
                }),
                layerNoTaskFolders,
                Layer.mock(GitWorkflowService.GitWorkflowService)({
                  pruneWorktrees: () => Effect.void,
                  listLocalBranchNames: () => Effect.succeed(["feature"]),
                  createWorktree: () =>
                    Effect.gen(function* () {
                      creations++;
                      yield* fs.makeDirectory(cwd, { recursive: true }).pipe(Effect.orDie);
                      yield* Deferred.succeed(
                        cleanupQueued,
                        yield* withWorkspaceLease(
                          worktreePath,
                          Effect.sync(() => assert.equal(ptyAdapter.spawnInputs.length, 1)),
                        ).pipe(Effect.forkChild({ startImmediately: true })),
                      );
                      return {} as never;
                    }),
                }),
              ),
            ),
          ),
        );
        const launch = prepareLaunch(
          openInput({ cwd, worktreePath: location === "subdirectory" ? null : worktreePath }),
        ).pipe(
          Effect.flatMap(({ input, recover }) =>
            (method === "attach"
              ? manager.attachStream(input, () => Effect.void).pipe(Effect.asVoid)
              : manager.open(input).pipe(Effect.asVoid)
            ).pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, recover)),
          ),
        );
        if (location === "unmanaged" || location === "no-worktree") {
          assert.deepEqual(yield* launch.pipe(Effect.flip), new TerminalCwdNotFoundError({ cwd }));
          expect([creations, ptyAdapter.spawnInputs.length]).toEqual([0, 0]);
          return;
        }
        yield* launch;
        yield* Fiber.join(yield* Deferred.await(cleanupQueued));
        expect([creations, ptyAdapter.spawnInputs.length, yield* fs.exists(cwd)]).toEqual([
          1,
          1,
          true,
        ]);
        expect(
          yield* pendingSetup({ projectId: ProjectId.make("project-1"), worktreePath }),
        ).toMatchObject({ worktreePath });
      }),
  );

  it.effect(
    "shares PTYs, isolates writes, keeps attach streams live, and guards resize/query ownership",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const [first, second] = yield* Effect.all(
          [manager.open(openInput()), manager.open(openInput())],
          { concurrency: "unbounded" },
        );
        expect(second.pid).toBe(first.pid);
        yield* manager.open(openInput({ terminalId: "term-2" }));
        const [primary, secondary] = ptyAdapter.processes;
        yield* manager.write({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          data: "pwd\n",
        });
        yield* manager.write({ threadId: "thread-1", terminalId: "term-2", data: "ls\n" });
        yield* manager.write({
          threadId: "thread-1",
          terminalId: "term-2",
          data: "\x1b[M \x80(",
          binary: true,
        });
        expect([primary!.writes, secondary!.writes]).toEqual([
          ["pwd\n"],
          ["ls\n", Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x28])],
        ]);

        const wideEvents: TerminalAttachStreamEvent[] = [];
        const narrowEvents: TerminalAttachStreamEvent[] = [];
        const restored = yield* Deferred.make<void>();
        const stopWide = yield* manager.attachStream(
          openInput({ cols: 130, rows: 15 }),
          (e) =>
            Effect.sync(() => void wideEvents.push(e)).pipe(
              Effect.andThen(
                e.type === "activity" && e.cols === 130 && e.rows === 15
                  ? Deferred.succeed(restored, undefined)
                  : Effect.void,
              ),
            ),
          undefined,
          "wide",
        );
        const stopNarrow = yield* manager.attachStream(
          openInput({ cols: 54, rows: 15 }),
          (e) => Effect.sync(() => void narrowEvents.push(e)),
          undefined,
          "narrow",
        );
        yield* manager.resize(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 12 },
          "narrow",
        );
        yield* manager.resize({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          cols: 200,
          rows: 50,
        });
        expect(primary!.resizeCalls.at(-1)).toEqual({ cols: 80, rows: 12 });
        const modeReply = "\x1b[?12;2$y";
        yield* manager.write(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data: modeReply, reply: true },
          "wide",
        );
        yield* manager.write(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data: modeReply, reply: true },
          "narrow",
        );
        yield* manager.write(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data: "iHELLO" },
          "narrow",
        );
        expect(primary!.writes).toEqual(["pwd\n", modeReply, "iHELLO"]);
        stopNarrow();
        yield* Deferred.await(restored);
        expect(primary!.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });

        yield* manager.close({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          deleteHistory: true,
        });
        yield* manager.open(openInput());
        expect(wideEvents.map((e) => e.type)).toContain("closed");
        expect(
          wideEvents.filter((e) => e.type === "snapshot").map((e) => e.snapshot.status),
        ).toEqual(["running", "running"]);
        stopWide();
      }),
  );

  it.effect.each(["complete", "abort", "timeout", "close"] as const)(
    "releases pending input after paste %s",
    (interruption) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const proc = ptyAdapter.processes[0]!;
        proc.onKill = () => proc.emitExit({ exitCode: 0, signal: 0 });
        const [endPrefix, endSuffix, begin] = [
          TERMINAL_BRACKETED_PASTE_END.slice(0, -1),
          TERMINAL_BRACKETED_PASTE_END.slice(-1),
          TERMINAL_BRACKETED_PASTE_START + "partial",
        ];
        const writePaste = (data: string, bracketedPaste: TerminalWriteInput["bracketedPaste"]) =>
          manager.write({ ...target, data, ...(bracketedPaste && { bracketedPaste }) }, "paste");
        yield* writePaste(begin, "start");
        const pending = yield* manager
          .write({ ...target, data: "next" }, "typing")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        if (interruption === "complete") {
          expect((yield* writePaste("bad", "end").pipe(Effect.flip))._tag).toBe(
            "TerminalWriteError",
          );
          yield* writePaste(endPrefix, "continue");
          yield* writePaste(endSuffix, "end");
        } else if (interruption === "abort")
          yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "abort");
        else if (interruption === "timeout") yield* TestClock.adjust("15 seconds");
        else {
          yield* manager.close(target);
          yield* manager.open(openInput());
          const reopened = ptyAdapter.processes[1]!;
          reopened.onKill = () => reopened.emitExit({ exitCode: 0, signal: 0 });
        }
        if (interruption === "close") {
          expect((yield* Fiber.join(pending).pipe(Effect.flip))._tag).toBe(
            "TerminalNotRunningError",
          );
          expect(ptyAdapter.processes[1]!.writes).toEqual([]);
        } else {
          yield* Fiber.join(pending);
          expect(proc.writes).toEqual(
            interruption === "complete"
              ? [begin, endPrefix, endSuffix, "next"]
              : [begin, TERMINAL_BRACKETED_PASTE_END, "next"],
          );
        }
        expect(
          Exit.isFailure(yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "end").pipe(Effect.exit)),
        ).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["end", "abort", "timeout"] as const)(
    "releases plain split write by %s and rechecks writeAuthorized",
    (finish) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        yield* manager.open(openInput());
        const proc = ptyAdapter.processes[0]!;
        proc.onKill = () => proc.emitExit({ exitCode: 0, signal: 0 });
        yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
        let permitted = true;
        const pending = yield* manager
          .writeAuthorized(
            { ...target, data: "guarded" },
            Effect.sync(() => permitted),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        if (finish === "timeout") yield* TestClock.adjust("15 seconds");
        else {
          permitted = false;
          yield* manager.write(
            { ...target, data: finish === "end" ? "last" : "", plainWrite: finish },
            "paste",
          );
        }
        expect(yield* Fiber.join(pending)).toBe(finish === "timeout");
        expect(proc.writes).toEqual(
          finish === "end"
            ? ["first", "last"]
            : finish === "abort"
              ? ["first"]
              : ["first", "guarded"],
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["raw", "close", "deadline"] as const)(
    "holds overlong command in canonical mode (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const probes = yield* Queue.unbounded<Deferred.Deferred<boolean>>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          canonicalInput: () =>
            Effect.gen(function* () {
              const p = yield* Deferred.make<boolean>();
              yield* Queue.offer(probes, p);
              return yield* Deferred.await(p);
            }),
        });
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const proc = ptyAdapter.processes[0]!;
        proc.onKill = () => proc.emitExit({ exitCode: 0, signal: 0 });
        const answer = (c: boolean) =>
          Queue.take(probes).pipe(Effect.flatMap((p) => Deferred.succeed(p, c)));
        const [first, second] = [`echo ${"x".repeat(5_000)}\r`, `echo ${"y".repeat(5_000)}\r`];
        const pending = yield* Effect.all(
          [manager.write({ ...target, data: first }), manager.write({ ...target, data: second })],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* answer(true);
        yield* manager.write({ ...target, data: "y\r" });
        expect(proc.writes).toEqual(["y\r"]);
        if (outcome === "close") {
          yield* manager.close(target);
          expect((yield* Fiber.join(pending).pipe(Effect.flip))._tag).toBe(
            "TerminalNotRunningError",
          );
          return;
        }
        if (outcome === "deadline") {
          yield* TestClock.adjust("60 seconds");
          expect((yield* Fiber.join(pending).pipe(Effect.flip))._tag).toBe("TerminalWriteError");
          return;
        }
        proc.emitData("$ ");
        yield* TestClock.adjust("250 millis");
        yield* answer(false);
        yield* Fiber.join(pending);
        expect(proc.writes).toEqual(["y\r", first, second]);
      }).pipe(Effect.provide([TestClock.layer(), layerWithHostPlatform("linux")])),
  );

  it.effect("handles resumed attach semantics and conditional paste PID guards", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { maxRetainedInactiveSessions: 1 });
      const events: TerminalAttachStreamEvent[] = [];
      const rec = (e: TerminalAttachStreamEvent) => Effect.sync(() => void events.push(e));
      (yield* manager.attachStream({ ...openInput({ threadId: "unseen" }), resume: true }, rec))();
      expect(events.at(-1)).toMatchObject({ type: "snapshot", snapshot: { status: "running" } });
      const orig = yield* manager.open(openInput());
      const paste = {
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        data: "\x1b[200~paste",
        expectedPid: orig.pid!,
      };
      yield* manager.write(paste);
      yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
      expect((yield* manager.write(paste).pipe(Effect.flip))._tag).toBe(
        "TerminalProcessChangedError",
      );
      events.length = 0;
      const resume = { ...openInput(), restartIfNotRunning: true, resume: true };
      const stopClosed = yield* manager.attachStream(resume, rec);
      expect(events.map((e) => e.type)).toEqual(["closed"]);
      yield* manager.open(openInput());
      expect((yield* manager.write(paste).pipe(Effect.flip))._tag).toBe(
        "TerminalProcessChangedError",
      );
      stopClosed();

      const exited = yield* Deferred.make<void>();
      const unsub = yield* manager.subscribe((e) =>
        e.type === "exited" ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      ptyAdapter.processes.at(-1)!.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);
      unsub();
      events.length = 0;
      (yield* manager.attachStream(resume, rec))();
      expect(events[0]).toMatchObject({ type: "snapshot", snapshot: { status: "exited" } });
      ptyAdapter.spawnFailures.push(new Error("forkpty failed"));
      // Eviction breaks ties by thread id when both updates land in the same millisecond.
      expect((yield* manager.open(openInput({ threadId: "thread-2" }))).status).toBe("error");
      events.length = 0;
      (yield* manager.attachStream(resume, rec))();
      expect(events.map((e) => e.type)).toEqual(["closed"]);
    }),
  );

  it.effect(
    "manages idle/settle shutdown, active subprocess reporting, hangup signals, and poll backoff",
    () =>
      Effect.gen(function* () {
        const table = [
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "zsh" },
          { pid: 9001, ppid: 1, name: "zsh" },
          { pid: 200, ppid: 9001, name: "node" },
          { pid: 9002, ppid: 1, name: "zsh" },
          { pid: 300, ppid: 9002, name: "zsh" },
          { pid: 301, ppid: 300, name: "sleep" },
          { pid: 9003, ppid: 1, name: "zsh" },
          { pid: 400, ppid: 9003, name: "node" },
        ];
        const { manager, ptyAdapter } = yield* createManager(5, {
          processKillGraceMs: 0,
          processTable: Effect.succeed(table),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ terminalId: "idle" }));
        yield* manager.open(openInput({ terminalId: "dev" }));
        yield* manager.open(openInput({ terminalId: "sub" }));
        yield* manager.open(openInput({ terminalId: "managed", stopOnSettle: true }));
        expect([
          yield* manager.hasActiveSubprocess({ threadId: "none" }),
          yield* manager.hasActiveSubprocess({ threadId: "thread-1" }),
        ]).toEqual([false, true]);
        yield* manager.closeIdle({ threadId: "thread-1" });
        expect(ptyAdapter.processes.map((p) => p.killed)).toEqual([true, false, false, false]);
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[3]!.killed).toBe(true);

        const fg = yield* createManager(5, {
          processKillGraceMs: 0,
          shellResolver: () => "/bin/bash",
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "bash" },
            { pid: 100, ppid: 9000, name: "bash" },
          ]),
          foregroundProcessGroup: () => Effect.succeed(100),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* fg.manager.open(openInput());
        yield* fg.manager.closeOnSettle({ threadId: "thread-1" });
        expect(fg.ptyAdapter.processes[0]!.killed).toBe(false);

        let pollTable = [
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 200, ppid: 9000, name: "node" },
        ];
        let queries = 0;
        const poll = yield* createManager(5, {
          subprocessPollIntervalMs: 1_000,
          processKillGraceMs: 0,
          processTable: Effect.sync(() => (queries++, pollTable)),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* poll.manager.open(openInput());
        yield* TestClock.adjust("10 minutes");
        expect(queries).toBeGreaterThanOrEqual(115);
        pollTable = [{ pid: 9000, ppid: 1, name: "zsh" }];
        yield* TestClock.adjust("1 minute");
        yield* TestClock.adjust("5 seconds");
        expect(
          (yield* poll.getEvents).flatMap((e) =>
            e.type === "activity" ? [e.hasRunningSubprocess ? e.label : null] : [],
          ),
        ).toEqual(["node", null]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    ["linux", ["SIGHUP", "SIGTERM"]],
    ["win32", ["SIGTERM"]],
  ] as const)("closing a %s terminal sends hangup signals", ([platform, signals]) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5).pipe(
        Effect.provide(layerWithHostPlatform(platform)),
      );
      yield* manager.open(openInput());
      const shell = ptyAdapter.processes[0]!;
      const terminated = yield* Deferred.make<void>();
      shell.onKill = (sig) => {
        if (sig === "SIGTERM") Deferred.doneUnsafe(terminated, Effect.void);
      };
      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(terminated);
      expect(shell.killSignals).toEqual(signals);
      shell.emitExit({ exitCode: 0, signal: 0 });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  const nativeWindowsHost =
    HostProcess.Platform.defaultValue() === "win32" &&
    ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());
  it.effect.skipIf(!nativeWindowsHost)(
    "identifies current process in native Windows process table",
    () =>
      Effect.gen(function* () {
        const self = (yield* WindowsProcessTable.readWindowsProcessTableNative())?.find(
          (e) => e.pid === process.pid,
        );
        expect([self?.ppid, self?.name.toLowerCase()]).toEqual([
          process.ppid,
          process.execPath.split(/[\\/]/).pop()!.toLowerCase(),
        ]);
      }),
  );

  it.effect("falls back to PowerShell on native walk error and bounds stalled closeIdle", () =>
    Effect.gen(function* () {
      const binding = {
        DataType: FfiRs.DataType,
        load: (c: { funcName: string; paramsValue: Array<unknown>; errno?: boolean }) => {
          const res = (v: number, e: number) => (c.errno ? { value: v, errnoCode: e } : v);
          if (c.funcName === "CreateToolhelp32Snapshot") return 1n;
          if (c.funcName === "Process32FirstW") {
            const buf = c.paramsValue[1] as Buffer;
            buf.writeUInt32LE(9000, 8);
            buf.writeUInt32LE(1, 32);
            buf.write("pwsh.exe\0", 44, "utf16le");
            return res(1, 0);
          }
          return c.funcName === "Process32NextW" ? res(0, 5) : 1;
        },
      } as unknown as typeof FfiRs;
      const win = yield* createManager(5, {
        processKillGraceMs: 0,
        subprocessPollIntervalMs: 60_000,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.succeed({
              stdout: "100|9000|node.exe\n",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        }),
        Effect.provide(layerWithHostPlatform("win32")),
      );
      yield* win.manager.open(openInput());
      expect(
        yield* win.manager
          .hasActiveSubprocess({ threadId: "thread-1" })
          .pipe(
            Effect.provideService(WindowsProcessTable.NativeBinding, binding),
            Effect.provideService(HostProcess.Architecture, "x64"),
            Effect.provide(layerWithHostPlatform("win32")),
          ),
      ).toBe(true);

      const started = yield* Deferred.make<void>();
      const stalled = yield* createManager(5, {
        subprocessPollIntervalMs: 60_000,
        processKillGraceMs: 0,
      }).pipe(
        Effect.provide(layerWithHostPlatform("linux")),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: ({ timeout }) =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.timeoutOrElse({
                duration: timeout ?? "1 hour",
                orElse: () =>
                  Effect.succeed({
                    stdout: "",
                    stderr: "",
                    code: null,
                    timedOut: true,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  }),
              }),
            ),
        }),
      );
      yield* stalled.manager.open(openInput());
      const closing = yield* stalled.manager
        .closeIdle({ threadId: "thread-1" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      const resizing = yield* stalled.manager
        .resize({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 30 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      yield* Effect.all([Fiber.join(closing), Fiber.join(resizing)]);
      expect([
        stalled.ptyAdapter.processes[0]!.resizeCalls,
        stalled.ptyAdapter.processes[0]!.killed,
      ]).toEqual([[{ cols: 80, rows: 30 }], false]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("closes zsh setup shell after split prompt redraw", () =>
    Effect.gen(function* () {
      const firstWrite = "\r\x1b[0m\x1b[27m\x1b[24m\x1b[J% \x1b[K";
      const lastWrite = "\x1b[?1h\x1b=\x1b[?2004h";
      let duringCheck: Effect.Effect<void> = Effect.void;
      const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
        shellResolver: () => "/bin/zsh",
        subprocessPollIntervalMs: 60_000,
        subprocessInspector: () =>
          Effect.suspend(() => duringCheck).pipe(
            Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
          ),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const [written, redrawSeen] = yield* Effect.all([
        Deferred.make<void>(),
        Deferred.make<void>(),
      ]);
      const unsubRedraw = yield* manager.subscribe((e) =>
        e.type === "output" && e.data === lastWrite
          ? Deferred.succeed(redrawSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubRedraw));
      const services = yield* Layer.build(
        Layer.mergeAll(
          Layer.succeed(
            TerminalManager.TerminalManager,
            TerminalManager.TerminalManager.of({
              ...manager,
              write: (i) =>
                manager.write(i).pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
            }),
          ),
          Layer.mock(ProjectService.ProjectService)({}),
          ProjectionStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
          ServerSettings.layerTest(),
        ),
      );
      const runner = yield* ProjectSetupScriptRunner.make.pipe(Effect.provide(services));
      const res = yield* runner.runForThread({
        threadId: "thread-1",
        worktreePath: baseDir,
        project: {
          id: ProjectId.make("p"),
          workspaceRoot: baseDir,
          scripts: [
            { id: "s", name: "S", command: "echo ok", icon: "play", runOnWorktreeCreate: true },
          ],
        },
        observeCompletion: {},
      });
      if (res.status !== "started" || !res.completion) return yield* Effect.die("not started");
      const shell = ptyAdapter.processes[0]!;
      shell.onKill = () => shell.emitExit({ exitCode: 0, signal: 0 });
      shell.emitData(`${firstWrite}${lastWrite}`);
      yield* Deferred.await(written);
      const sentinel = String(shell.writes[0]).match(/__Che_SETUP_DONE___[a-f0-9]+:/)?.[0];
      let doneRedraw = false;
      duringCheck = Effect.suspend(() =>
        doneRedraw
          ? Effect.void
          : ((doneRedraw = true), shell.emitData(lastWrite), Deferred.await(redrawSeen)),
      );
      shell.emitData(`\x1b[?2004l\r\n\r\n${sentinel}0\r\n${firstWrite}`);
      const done = yield* res.completion.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("500 millis");
      yield* duringCheck;
      yield* TestClock.adjust("250 millis");
      expect([yield* Fiber.join(done), shell.killed]).toMatchObject([{ exitCode: 0 }, true]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "persists bounded incremental history, recovers failed atomic writes, clears while printing, and handles long IDs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const writes = yield* Queue.unbounded<number>();
        const maxBytes = 64 * 1024;
        const inc = yield* createManager(5_000, { historyByteLimit: maxBytes }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (p, d, o) =>
              fs
                .writeFileString(p, d, o)
                .pipe(
                  Effect.tap(() =>
                    d.length > 0 ? Queue.offer(writes, Buffer.byteLength(d)) : Effect.void,
                  ),
                ),
          }),
        );
        yield* inc.manager.open(openInput());
        inc.ptyAdapter.processes[0]!.emitData("a".repeat(maxBytes));
        let written = yield* Queue.take(writes);
        for (let i = 0; i < 16; i++) {
          inc.ptyAdapter.processes[0]!.emitData("b".repeat(1024));
          written += yield* Queue.take(writes);
        }
        expect(written).toBeLessThan(maxBytes * 2);
        const expected = "a".repeat(maxBytes - 16 * 1024) + "b".repeat(16 * 1024);
        const persisted = yield* fs.readFileString(yield* historyLogPath(inc.logsDir));
        for (const failure of [undefined, "write", "rename"] as const) {
          let failed = false;
          const fail = () => (
            (failed = true),
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: failure === "write" ? "writeFileString" : "rename",
                cause: { code: "ENOSPC" },
              }),
            )
          );
          const rec = yield* createManager(5_000, { historyByteLimit: maxBytes }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFileString: (f, d, o) =>
                failure === "write" && !failed && d === expected
                  ? fs.writeFileString(f, "partial", o).pipe(Effect.andThen(fail()))
                  : fs.writeFileString(f, d, o),
              rename: (a, b) => (failure === "rename" && !failed ? fail() : fs.rename(a, b)),
            }),
          );
          const p = yield* historyLogPath(rec.logsDir);
          yield* fs.makeDirectory(rec.logsDir, { recursive: true });
          yield* fs.writeFileString(p, persisted);
          expect((yield* rec.manager.open(openInput())).history).toBe(expected);
          expect([
            yield* fs.readFileString(p),
            (yield* fs.readDirectory(rec.logsDir)).length,
          ]).toEqual([failure === undefined ? expected : persisted, 1]);
        }

        const long = yield* createManager();
        const threadId = "thread:subagent:" + "a".repeat(200);
        const terminalId = "t".repeat(128);
        yield* long.manager.open(openInput({ threadId }));
        yield* long.manager.open(openInput({ threadId, terminalId }));
        long.ptyAdapter.processes[0]!.emitData("default\n");
        long.ptyAdapter.processes[1]!.emitData("long\n");
        yield* long.manager.close({ threadId });
        expect([
          (yield* long.manager.open(openInput({ threadId }))).history,
          (yield* long.manager.open(openInput({ threadId, terminalId }))).history,
        ]).toEqual(["default\n", "long\n"]);
        yield* long.manager.close({ threadId, deleteHistory: true });
        expect(yield* fs.readDirectory(long.logsDir)).toEqual([]);

        let printWhileSaving = Effect.void;
        const printing = yield* createManager().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (p, d, o) =>
              printWhileSaving.pipe(Effect.andThen(fs.writeFileString(p, d, o))),
          }),
        );
        yield* printing.manager.open(openInput());
        printWhileSaving = Effect.gen(function* () {
          const d = yield* Deferred.make<void>();
          const u = yield* printing.manager.subscribe((e) =>
            e.type === "output" ? Deferred.succeed(d, undefined) : Effect.void,
          );
          printing.ptyAdapter.processes[0]!.emitData("tick\n");
          yield* Deferred.await(d);
          u();
        });
        yield* printing.manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
        expect((yield* printing.getEvents).map((e) => e.type)).toContain("cleared");
      }),
  );

  it.effect(
    "strips replayable CSI/DCS/OSC traffic, handles split queries, and preserves large OSC 52/DCS linearly",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager();
        yield* manager.open(openInput());
        const proc = ptyAdapter.processes[0]!;
        proc.emitData(
          'prompt \u001b[?2026$p\u001b[?2026;2$y\u001b[>q\u001b[?u\u001b[?31u\u001b[=c\u001b[=0c\u001bZ\u001bP$q m\u001b\\\u001bP1$r0m\u001b\\\u001bP+q544e\u001b\\\u001bP1+r544e=1b\u001b\\\u001bP$qm\u0007hidden\u001b\\\u001bP+q544e\u0007hidden\u001b\\\u001b[!p\u001b["p\u001b[4 q\u001b[u\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\\u001b]11;rgb:ffff/ffff/ffff\u0007\u001b]10;rgb:1/2/3\n;?\u0007\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b]\n4;1;?;;2;?;3\u0018\u001b]4;3;?\u001b]0;x\u001b\u001b[?2026$p',
        );
        proc.emitData(`\u001b[${"0".repeat(5000)}31mXdone\n`);
        yield* manager.close({ threadId: "thread-1" });
        expect(
          (yield* manager.open(openInput())).history.startsWith(
            `prompt \u001b[!p\u001b["p\u001b[4 q\u001b[u\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b\\\u001b]4;3;?\u001b]0;x\u001b\u001b[${"0".repeat(5000)}31mXdone\n`,
          ),
        ).toBe(true);

        const split = yield* createManager();
        yield* split.manager.open(openInput());
        for (const c of [
          "before ",
          "\u001b[?2026$",
          "pafter ",
          "\u001bP$q ",
          "m\u001b",
          "\\after\n",
        ])
          split.ptyAdapter.processes[0]!.emitData(c);
        yield* split.manager.close({ threadId: "thread-1" });
        assert.equal((yield* split.manager.open(openInput())).history, "before after after\n");

        const large = yield* createManager();
        yield* large.manager.open(openInput());
        const lProc = large.ptyAdapter.processes[0]!;
        const done = yield* Deferred.make<void>();
        const unsubDone = yield* large.manager.subscribe((e) =>
          e.type === "output" && e.data.endsWith("done\n")
            ? Deferred.succeed(done, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubDone));
        const seqs = [
          { prefix: `\u001b]52;c;${"YWJj".repeat(16_384)}\u001b`, term: "\\" },
          { prefix: `\u001bPq${"?".repeat(65_536)}`, term: "\u001b\\" },
        ];
        const preserved = "\u001b[31m\u001b]52;c;YWJj\u0007";
        const expected =
          seqs
            .map((s) => s.prefix + s.term + "\u001b]11;?\u0007\u001bP$q m\u001b\\" + preserved)
            .join("")
            .replaceAll("\u001b]11;?\u0007\u001bP$q m\u001b\\", "") + "done\n";
        const orig = String.prototype.charCodeAt;
        let reads = 0;
        yield* Effect.gen(function* () {
          // eslint-disable-next-line no-extend-native -- Count large pending prefix scans linearly.
          String.prototype.charCodeAt = function (this: string, i: number) {
            if (this.length > 4_096) reads++;
            return orig.call(this, i);
          };
          for (const s of seqs) {
            for (let o = 0; o < s.prefix.length; o += 4_096)
              lProc.emitData(s.prefix.slice(o, o + 4_096));
            lProc.emitData(s.term + "\u001b]11;?\u0007\u001bP$q m\u001b\\" + preserved);
          }
          lProc.emitData("done\n");
          yield* Deferred.await(done);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              // eslint-disable-next-line no-extend-native -- Restore original charCodeAt.
              String.prototype.charCodeAt = orig;
            }),
          ),
        );
        yield* large.manager.close({ threadId: "thread-1" });
        expect(reads).toBeLessThan(2 * expected.length);
        expect(yield* readFileString(yield* historyLogPath(large.logsDir))).toBe(expected);
        void logsDir;
      }),
  );

  it.effect(
    "releases delivered output while process queue stays busy and preserves history on interrupted close",
    () =>
      Effect.gen(function* () {
        let readState: Effect.Effect<unknown> = Effect.void;
        const makeRef = vi.mocked(SynchronizedRef.make).getMockImplementation()!;
        using _capture = vi.spyOn(SynchronizedRef, "make").mockImplementation(<A>(v: A) =>
          makeRef(v).pipe(
            Effect.tap((ref) =>
              Effect.sync(() => {
                if (typeof v === "object" && v !== null && "sessions" in v)
                  readState = SynchronizedRef.get(ref);
              }),
            ),
          ),
        );
        const { manager, ptyAdapter } = yield* createManager(5, { historyByteLimit: 1024 });
        yield* manager.open(openInput());
        const proc = ptyAdapter.processes[0]!;
        const [entered, release, measured, finish, drained] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const chunkBytes = 64 * 1024;
        const chunkCount = 256;
        let delivered = 0;
        const unsub = yield* manager.subscribe((e) =>
          Effect.gen(function* () {
            if (e.type !== "output") return;
            delivered++;
            if (delivered === 1) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            if (delivered === chunkCount) {
              yield* Deferred.succeed(measured, undefined);
              yield* Deferred.await(finish);
            } else if (delivered < chunkCount)
              proc.emitData(`${delivered}`.padEnd(chunkBytes, "x"));
            else if (delivered === chunkCount + 2) yield* Deferred.succeed(drained, undefined);
          }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.andThen(
            Deferred.succeed(finish, undefined),
            Deferred.succeed(release, undefined),
          ).pipe(Effect.andThen(Effect.sync(unsub))),
        );
        proc.emitData("start");
        yield* Deferred.await(entered);
        proc.emitData("a".padEnd(chunkBytes, "x"));
        proc.emitData("b".padEnd(chunkBytes, "x"));
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(measured);
        const state = (yield* readState) as {
          sessions: ReadonlyMap<
            string,
            { pendingProcessEvents: ReadonlyArray<{ data?: string } | undefined> }
          >;
        };
        const retained = [...state.sessions.values()].flatMap((s) => s.pendingProcessEvents);
        expect(retained.reduce((b, e) => b + (e?.data?.length ?? 0), 0)).toBeLessThanOrEqual(
          2 * chunkBytes,
        );
        yield* Deferred.succeed(finish, undefined);
        yield* Deferred.await(drained);

        const closeCase = yield* createManager();
        yield* closeCase.manager.open(openInput());
        yield* publishOutput(closeCase.manager, closeCase.ptyAdapter.processes[0]!, "OLD");
        {
          const origMod = vi.mocked(SynchronizedRef.modify).getMockImplementation()!;
          using _int = vi
            .spyOn(SynchronizedRef, "modify")
            .mockImplementation((r, f) =>
              Effect.flatMap(Effect.option(Effect.currentSpan), (s) =>
                s._tag === "Some" && s.value.name === "terminal.closeSession"
                  ? Effect.interrupt
                  : origMod(r, f),
              ),
            );
          expect(
            Exit.hasInterrupts(
              yield* Effect.exit(
                closeCase.manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }),
              ),
            ),
          ).toBe(true);
        }
        yield* closeCase.manager.open(openInput());
        yield* publishOutput(closeCase.manager, closeCase.ptyAdapter.processes[1]!, "NEW");
        yield* closeCase.manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
        expect((yield* closeCase.manager.open(openInput())).history).toBe("NEW");
      }),
  );

  it.effect(
    "keeps startup errors sticky, falls back shells, preserves Windows Path casing, and strips runtime/AppImage env",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        ptyAdapter.spawnFailures.push(new Error("forkpty failed"));
        const sticky = {
          type: "snapshot",
          snapshot: {
            status: "error",
            error: expect.stringContaining("Failed to spawn PTY process"),
          },
        };
        for (const fn of [
          (r: (e: TerminalAttachStreamEvent) => Effect.Effect<void>) =>
            manager.attachStream(openInput(), r),
          (r: (e: TerminalAttachStreamEvent) => Effect.Effect<void>) =>
            manager.attachStream({ ...openInput(), resume: true }, r),
          (r: (e: TerminalAttachStreamEvent) => Effect.Effect<void>) =>
            manager.observeStream(openInput(), r),
        ]) {
          const ev: TerminalAttachStreamEvent[] = [];
          (yield* fn((e) => Effect.sync(() => void ev.push(e))))();
          expect(ev).toMatchObject([sticky]);
        }
        expect((yield* manager.open(openInput())).status).toBe("running");

        const win = yield* createManager(5, {
          env: {
            CHECODE_TERMINAL_SHELL: "C:\\missing\\custom.exe",
            ComSpec: "C:\\Windows\\System32\\cmd.exe",
            PATH: "C:\\Windows\\System32",
            SystemRoot: "C:\\Windows",
          },
        }).pipe(Effect.provide(layerWithHostPlatform("win32")));
        win.ptyAdapter.spawnFailures.push(new Error("ENOENT"), new Error("ENOENT"));
        yield* win.manager.open(openInput());
        expect(win.ptyAdapter.spawnInputs.map((i) => i.shell)).toEqual([
          "C:\\missing\\custom.exe",
          "pwsh.exe",
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        ]);
        expect(win.ptyAdapter.spawnInputs[1]?.args).toEqual(POWERSHELL_ARGS);

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-terminal-acp-path-" });
        const installBin = path.join(
          cacheDir,
          "tools",
          "example-agent",
          "1.2.3",
          "windows-x86_64",
          "bin",
        );
        yield* fs.makeDirectory(installBin, { recursive: true });
        yield* fs.makeDirectory(path.join(cacheDir, "acp-registry"), { recursive: true });
        yield* fs.writeFileString(
          path.join(cacheDir, "acp-registry", "registry.json"),
          encodeUnknownJson({
            version: "1.0.0",
            agents: [
              {
                id: "example-agent",
                name: "Ex",
                version: "1.2.3",
                description: "d",
                distribution: {
                  binary: {
                    "windows-x86_64": { archive: "https://registry.test/a.zip", cmd: "bin/a.exe" },
                  },
                },
              },
            ],
          }),
        );
        const acp = yield* createManager(5, {
          managedBinaryCacheDir: cacheDir,
          managedBinaryToolsDir: path.join(cacheDir, "tools"),
          env: {
            ComSpec: "C:\\Windows\\System32\\cmd.exe",
            Path: "C:\\Windows\\System32",
            SystemRoot: "C:\\Windows",
          },
        }).pipe(
          Effect.provide(
            Layer.merge(
              layerWithHostPlatform("win32"),
              Layer.succeed(HostProcess.Architecture, "x64"),
            ),
          ),
        );
        yield* acp.manager.open(openInput());
        expect([
          acp.ptyAdapter.spawnInputs[0]?.env.PATH,
          acp.ptyAdapter.spawnInputs[0]?.env.Path,
        ]).toEqual([undefined, `C:\\Windows\\System32;${installBin}`]);

        const appDir = "/tmp/.mount_CheCodeabc123";
        const envMgr = yield* createManager(5, {
          env: {
            PORT: "5173",
            CHECODE_PORT: "3773",
            CHECODE_THREAD_ID: "server",
            VITE_DEV_SERVER_URL: "http://x",
            TMUX: "t",
            TMUX_PANE: "%3",
            ZELLIJ_SESSION_NAME: "w",
            APPIMAGE: "/a",
            APPDIR: appDir,
            PATH: `${appDir}/usr/bin:/usr/bin`,
            LD_LIBRARY_PATH: `${appDir}/lib:/usr/lib`,
            TEST_KEEP: "1",
          },
        });
        yield* envMgr.manager.open(openInput());
        const e = envMgr.ptyAdapter.spawnInputs[0]!.env;
        expect([
          e.PORT,
          e.CHECODE_PORT,
          e.CHECODE_THREAD_ID,
          e.TMUX,
          e.APPIMAGE,
          e.PATH,
          e.LD_LIBRARY_PATH,
          e.TEST_KEEP,
        ]).toEqual([
          undefined,
          undefined,
          "thread-1",
          undefined,
          undefined,
          "/usr/bin",
          "/usr/lib",
          "1",
        ]);
      }),
  );

  it.effect(
    "isolates provider instance env, unresolved secrets, shadow Codex, and missing instances",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const missingId = ProviderInstanceId.make("deleted_instance");
        const missing = yield* createManager(5, {
          resolveProviderInstanceEnvironment: (id) =>
            Effect.fail(
              new TerminalProviderInstanceNotFoundError({
                providerInstanceId: ProviderInstanceId.make(id),
              }),
            ),
        });
        assert.deepStrictEqual(
          yield* missing.manager
            .open(openInput({ providerInstanceId: missingId }))
            .pipe(Effect.flip),
          new TerminalProviderInstanceNotFoundError({ providerInstanceId: missingId }),
        );
        expect(missing.ptyAdapter.spawnInputs).toHaveLength(0);

        let unset = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        const reorder = yield* createManager(5, {
          resolveProviderInstanceEnvironment: () => Effect.succeed({ env: {}, unset }),
        });
        yield* reorder.manager.open(
          openInput({ providerInstanceId: ProviderInstanceId.make("codex_work") }),
        );
        unset = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        yield* reorder.manager.open(
          openInput({ providerInstanceId: ProviderInstanceId.make("codex_work") }),
        );
        expect([
          reorder.ptyAdapter.processes[0]?.killed,
          reorder.ptyAdapter.spawnInputs.length,
        ]).toEqual([false, 1]);

        yield* Effect.gen(function* () {
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const secret = yield* createManager(5, {
            env: { OPENAI_API_KEY: "host-value", KEEP: "1" },
            resolveProviderInstanceEnvironment: (id, env) =>
              TerminalManager.resolveProviderInstanceTerminalEnvironment({
                deriveProviderInstanceConfigMap,
                serverSettings,
                path,
                rawProviderInstanceId: id,
                env,
              }),
          });
          yield* secret.manager.open(
            openInput({ providerInstanceId: ProviderInstanceId.make("codex_work") }),
          );
          expect(secret.ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("OPENAI_API_KEY");
          expect(secret.ptyAdapter.spawnInputs[0]?.env.KEEP).toBe("1");

          const host = { CODEX_HOME: "/shared", CODEX_SQLITE_HOME: "/custom/db" };
          const shadow = yield* createManager(5, {
            env: host,
            resolveProviderInstanceEnvironment: (id, env) =>
              TerminalManager.resolveProviderInstanceTerminalEnvironment({
                deriveProviderInstanceConfigMap,
                serverSettings,
                path,
                rawProviderInstanceId: id,
                env,
              }).pipe(Effect.provideService(HostProcess.Environment, host)),
          });
          yield* shadow.manager.open(
            openInput({ providerInstanceId: ProviderInstanceId.make("codex_shadow") }),
          );
          expect([
            shadow.ptyAdapter.spawnInputs[0]?.env.CODEX_HOME,
            shadow.ptyAdapter.spawnInputs[0]?.env.CODEX_SQLITE_HOME,
          ]).toEqual([path.resolve("/shadow"), "/custom/db"]);
        }).pipe(
          Effect.provide(
            ServerSettings.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("codex_work")]: {
                  driver: ProviderDriverKind.make("codex"),
                  environment: [
                    {
                      name: "OPENAI_API_KEY",
                      value: {
                        provider: SecretProviderId.make("personal"),
                        reference: "op://p/o/k",
                      },
                      sensitive: true,
                    },
                  ],
                },
                [ProviderInstanceId.make("codex_shadow")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { shadowHomePath: "/shadow" },
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect.each([
    {
      label: "configured profile",
      id: "claude_work",
      config: { homePath: "/saved" },
      expected: "/saved",
    },
    {
      label: "isolated secondary",
      id: "claude_work",
      expected: "/state/accounts/claude/claude_work",
    },
    {
      label: "explicit OAuth",
      id: "claude_work",
      config: { homePath: "/saved" },
      environment: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: "instance", sensitive: false }],
      expected: "/saved",
      token: "instance",
    },
    { label: "unbound default", id: "claudeAgent", token: "host" },
  ])("keeps a Claude terminal on its $label", ({ id, config, environment, expected, token }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { Claude_Code_OAuth_Token: "host", ANTHROPIC_API_KEY: "gw" },
        resolveProviderInstanceEnvironment: (raw, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId: raw,
            env,
            stateDir: path.resolve("/state"),
          }),
      });
      yield* manager.open(openInput({ providerInstanceId: ProviderInstanceId.make(id) }));
      const spawned = ptyAdapter.spawnInputs[0]!.env;
      expect(
        Object.entries(spawned)
          .filter(([k]) => k.toUpperCase() === "CLAUDE_CODE_OAUTH_TOKEN")
          .map(([, v]) => v),
      ).toEqual(token ? [token] : []);
      expect(spawned.CLAUDE_CONFIG_DIR && path.resolve(spawned.CLAUDE_CONFIG_DIR)).toBe(
        expected && path.resolve(expected),
      );
    }).pipe(
      Effect.provideService(HostProcess.Environment, { Claude_Code_OAuth_Token: "host" }),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make(id)]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              ...(config ? { config } : {}),
              ...(environment ? { environment } : {}),
            },
          },
        }),
      ),
    ),
  );

  it.effect(
    "force-kills on shutdown, sets login shell args, and completes startup if creator cancels",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const shut = yield* createManager(5, { processKillGraceMs: 1_000 }).pipe(
          Effect.provideService(Scope.Scope, scope),
        );
        yield* shut.manager.open(openInput());
        const proc = shut.ptyAdapter.processes[0]!;
        const sigterm = yield* Deferred.make<void>();
        proc.onKill = (sig) => {
          if (sig === "SIGTERM") Deferred.doneUnsafe(sigterm, Effect.void);
        };
        yield* shut.manager.close({ threadId: "thread-1" });
        yield* Deferred.await(sigterm);
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(closing);
        expect(proc.killSignals).toEqual(
          (yield* HostProcess.Platform) === "win32"
            ? ["SIGTERM", "SIGKILL"]
            : ["SIGHUP", "SIGTERM", "SIGKILL"],
        );
        expect(proc.exitListenerCount).toBe(0);

        for (const [platform, shell, args] of [
          ["darwin", "/bin/bash", ["-l"]],
          ["linux", "/bin/bash", undefined],
          ["win32", "C:\\Program Files\\Git\\bin\\bash.exe", ["--login", "-i"]],
          ["linux", "/bin/zsh", ["-o", "nopromptsp"]],
        ] as const) {
          const s = yield* createManager(5, {
            processKillGraceMs: 0,
            shellResolver: () => shell,
          }).pipe(Effect.provide(layerWithHostPlatform(platform)));
          yield* s.manager.open(openInput());
          expect.soft(s.ptyAdapter.spawnInputs[0]?.args).toEqual(args);
        }

        const gated = new GatedPtyAdapter();
        const cancel = yield* createManager(5, { processKillGraceMs: 0, ptyAdapter: gated });
        const gate = {
          spawning: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        gated.gate = gate;
        const consumer = yield* Stream.runDrain(
          terminalOutputStream(
            (l, r) => cancel.manager.attachStream(openInput(), l, r),
            (l, r) => cancel.manager.resyncStream(openInput(), l, r),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(gate.spawning);
        const interrupted = yield* Fiber.interrupt(consumer).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(interrupted);
        expect(yield* snapshotOnce(cancel.manager, "attachStream", openInput())).toMatchObject({
          status: "running",
          pid: gated.processes[0]?.pid,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "resyncs stalled/bounded/incremental streams, clips observers, handles escape boundaries, and drains evicted saves",
    () =>
      Effect.gen(function* () {
        const ptyAdapter = new GatedPtyAdapter();
        const { manager } = yield* createManager(50, { ptyAdapter, historyByteLimit: 64 });
        const input = openInput();
        const pull = yield* Stream.toPull(
          terminalOutputStream(
            (l, r) => manager.attachStream(input, l, r),
            (l, r) => manager.resyncStream(input, l, r),
          ),
        );
        yield* pull;
        const proc = ptyAdapter.processes[0]!;
        yield* publishPastOutputBudget(manager, proc);
        const [resumed] = yield* pull;
        expect(resumed?.type === "snapshot" && resumed.snapshot.history.endsWith("last\n")).toBe(
          true,
        );

        const inc = yield* createManager(50, { historyByteLimit: 64 });
        yield* inc.manager.open(input);
        const iProc = inc.ptyAdapter.processes[0]!;
        const seq1 = yield* publishOutput(inc.manager, iProc, "init\n");
        const full = yield* snapshotOnce(inc.manager, "attachStream", input);
        const cursor = {
          ...input,
          afterSequence: seq1,
          sessionGeneration: full.sessionGeneration!,
        };
        yield* publishOutput(inc.manager, iProc, "d1\n");
        const seq2 = yield* publishOutput(inc.manager, iProc, "d2\n");
        for (const method of ["attachStream", "observeStream"] as const) {
          expect(yield* snapshotOnce(inc.manager, method, cursor)).toMatchObject({
            incremental: true,
            history: "d1\nd2\n",
            sequence: seq2,
          });
        }
        expect(
          (yield* snapshotOnce(inc.manager, "attachStream", {
            ...cursor,
            sessionGeneration: "stale",
          })).incremental,
        ).toBeUndefined();
        expect(
          (yield* snapshotOnce(inc.manager, "observeStream", { ...input, maxHistoryBytes: 3 }))
            .history,
        ).toBe("d2\n");
        yield* inc.manager.resize({ ...input, cols: 120, rows: 40 });
        expect(
          yield* snapshotOnce(inc.manager, "attachStream", { ...cursor, afterSequence: seq2 }),
        ).toMatchObject({ incremental: true, history: "" });
        const seqPending = yield* publishOutput(inc.manager, iProc, "\u001b[3");
        yield* publishOutput(inc.manager, iProc, "1mred\n");
        expect(
          (yield* snapshotOnce(inc.manager, "attachStream", {
            ...cursor,
            afterSequence: seqPending,
          })).incremental,
        ).toBeUndefined();
        yield* inc.manager.clear(input);
        expect(
          (yield* snapshotOnce(inc.manager, "attachStream", { ...cursor, afterSequence: seq2 }))
            .sessionGeneration,
        ).not.toBe(full.sessionGeneration);
        expect(retainedHistory("aaaa\nx名😀yz\n", 5, 9)).toBe("😀yz\n");
        expect(retainedTerminalHistory("aaaa\nx名😀yz\n", 9)).toBe("😀yz\n");

        const obs = yield* createManager();
        expect(
          (yield* obs.manager.observeStream(input, () => Effect.void).pipe(Effect.flip))._tag,
        ).toBe("TerminalSessionLookupError");
        yield* obs.manager.open(input);
        const exited = yield* Deferred.make<void>();
        const unsub = yield* obs.manager.subscribe((e) =>
          e.type === "exited"
            ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        obs.ptyAdapter.processes[0]!.emitExit({ exitCode: 7, signal: 0 });
        yield* Deferred.await(exited);
        unsub();
        expect(yield* snapshotOnce(obs.manager, "observeStream", input)).toMatchObject({
          status: "exited",
          exitCode: 7,
          pid: null,
        });

        const evict = yield* createManager(5, { maxRetainedInactiveSessions: 0 });
        yield* evict.manager.open(openInput({ terminalId: "term-evicted" }));
        yield* publishOutput(evict.manager, evict.ptyAdapter.processes[0]!, "stale-secret");
        const evExit = yield* Deferred.make<void>();
        const u2 = yield* evict.manager.subscribe((e) =>
          e.type === "exited"
            ? Deferred.succeed(evExit, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        evict.ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: 0 });
        yield* Deferred.await(evExit);
        u2();
        yield* evict.manager.open(openInput({ threadId: "other", terminalId: "other" }));
        yield* evict.manager.close({ threadId: "thread-1", deleteHistory: true });
        expect((yield* evict.manager.open(openInput({ terminalId: "term-evicted" }))).history).toBe(
          "",
        );
      }),
  );

  it.effect.each([
    {
      part: "opener",
      pub: "old\r\n",
      queued: "\u001b]0;Build ",
      pending: "\u001b]0;Build ",
      after: "ok\u0007ready\r\n",
    },
    {
      part: "exit",
      pub: "old\r\n\u001b]0;Build ",
      queued: "ok\u0007",
      after: "ready\r\n",
      exit: { exitCode: 42, signal: null },
    },
  ])("keeps visible history correct when title $part is queued during clear", (row) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 });
      const input = openInput();
      yield* manager.open(input);
      const shell = ptyAdapter.processes[0]!;
      const live = yield* Stream.toPull(manager.attachOutputStream(input, "live"));
      yield* live;
      const [pub, resume, printed] = yield* Effect.all([
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
      ]);
      yield* Effect.acquireRelease(
        manager.subscribe((e) =>
          e.type !== "output"
            ? Effect.void
            : e.data === row.pub
              ? Deferred.succeed(pub, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : e.data === row.after
                ? Deferred.succeed(printed, undefined)
                : Effect.void,
        ),
        (u) => Deferred.succeed(resume, undefined).pipe(Effect.andThen(Effect.sync(u))),
      );
      shell.emitData(row.pub);
      yield* Deferred.await(pub);
      yield* live;
      shell.emitData(row.queued);
      if (row.exit) shell.emitExit(row.exit);
      yield* manager.clear(input);
      const [cleared] = yield* live;
      expect(cleared?.type).toBe("cleared");
      yield* Deferred.succeed(resume, undefined);
      if (row.exit) {
        shell.emitData(row.after);
        expect((yield* live)[0]).toMatchObject({ type: "exited", exitCode: 42 });
        return;
      }
      expect(cleared).toMatchObject({ pendingControlSequence: row.pending });
      shell.emitData(row.after);
      yield* Deferred.await(printed);
      const [ev] = yield* yield* Stream.toPull(manager.attachOutputStream(input, "reopened"));
      expect(
        ev?.type === "snapshot" && ev.snapshot.history.replace(/\u001b\]0;[^\u0007]*\u0007/g, ""),
      ).toBe("ready\r\n");
    }),
  );

  it.effect("recovers a stalled metadata feed with a snapshot and subsequent updates", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        maxRetainedInactiveSessions: 2,
        processKillGraceMs: 0,
      });
      const [stalled, resume, observed, after] = yield* Effect.all([
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
        Deferred.make<void>(),
      ]);
      let snapshots = 0;
      const ids = new Set<string>();
      yield* Effect.acquireRelease(
        manager.subscribeMetadata((e) =>
          Effect.gen(function* () {
            if (e.type === "snapshot") {
              snapshots++;
              ids.clear();
              for (const t of e.terminals) ids.add(t.threadId);
              if (ids.has("marker")) {
                yield* manager.close(openInput({ threadId: "initial" })).pipe(Effect.orDie);
                yield* manager.open(openInput({ threadId: "later" })).pipe(Effect.orDie);
                yield* Deferred.succeed(observed, undefined);
              }
            } else if (e.type === "upsert") {
              ids.add(e.terminal.threadId);
              if (e.terminal.threadId === "initial") {
                yield* Deferred.succeed(stalled, undefined);
                yield* Deferred.await(resume);
              }
              if (e.terminal.threadId === "marker") yield* Deferred.succeed(observed, undefined);
              if (e.terminal.threadId === "later") yield* Deferred.succeed(after, undefined);
            } else ids.delete(e.threadId);
          }),
        ),
        (u) => Effect.sync(u),
      );
      yield* manager.open(openInput({ threadId: "initial" }));
      yield* Deferred.await(stalled);
      for (let i = 0; i < 160; i++) {
        yield* manager.open(openInput({ threadId: "churn" }));
        yield* manager.close(openInput({ threadId: "churn" }));
      }
      yield* manager.open(openInput({ threadId: "marker" }));
      yield* Deferred.succeed(resume, undefined);
      yield* Deferred.await(observed);
      yield* Deferred.await(after);
      expect([snapshots, [...ids]]).toEqual([2, ["marker", "later"]]);
    }),
  );
});
