import { collectUint8StreamText } from "@cheche/provider-core/server/collectStreamText";
import * as FiberHandle from "effect/FiberHandle";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import { writeFileStringAtomically } from "@cheche/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const PI_DEFAULT_RESERVE_TOKENS = 16_384;
const object = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const reserve = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function policy(settings: unknown, modelKey: string | undefined) {
  const config = object(settings) && object(settings.compaction) ? settings.compaction : {};
  const model =
    modelKey && object(config.modelOverrides) ? config.modelOverrides[modelKey] : undefined;
  return {
    enabled: typeof config.enabled === "boolean" ? config.enabled : undefined,
    reserve: reserve(config.reserveTokens),
    modelReserve: object(model) ? reserve(model.reserveTokens) : undefined,
  };
}

export function resolvePiCompactionPoint(input: {
  readonly contextWindow: number;
  readonly modelKey?: string | undefined;
  readonly globalSettings?: unknown;
  readonly projectSettings?: unknown;
}): number | null {
  if (!Number.isSafeInteger(input.contextWindow) || input.contextWindow <= 0) return null;
  const project = policy(input.projectSettings, input.modelKey);
  const global = policy(input.globalSettings, input.modelKey);
  if (!(project.enabled ?? global.enabled ?? true)) return null;
  const point =
    input.contextWindow -
    (project.modelReserve ??
      global.modelReserve ??
      project.reserve ??
      global.reserve ??
      PI_DEFAULT_RESERVE_TOKENS);
  return point > 0 ? point : null;
}

export function piBackgroundCompactionTriggerTokens(point: number): number {
  return Math.max(1, Math.floor(point * 0.65));
}

export const readPiCompactionPoint = Effect.fn("Pi.readCompactionPoint")(function* (input: {
  readonly agentDir?: string;
  readonly cwd: string;
  readonly projectTrusted: boolean;
  readonly contextWindow: number;
  readonly modelKey?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((text) => Option.getOrUndefined(decodeJson(text))),
      Effect.orElseSucceed(() => undefined),
    );
  const [globalSettings, projectSettings] = yield* Effect.all(
    [
      input.agentDir ? read(path.join(input.agentDir, "settings.json")) : Effect.undefined,
      input.projectTrusted ? read(path.join(input.cwd, ".pi", "settings.json")) : Effect.undefined,
    ],
    { concurrency: 2 },
  );
  return resolvePiCompactionPoint({ ...input, globalSettings, projectSettings });
});

/** Follow helper-only entries back to the original branch leaf, rejecting ambiguous tails. */
export function resolveAppendedCompactionLeafId(tail: string): string | null {
  const parents = new Map<string, string | null>();
  let cursor: string | null = null;
  for (const line of tail.split("\n")) {
    if (!line.trim()) continue;
    const entry = Option.getOrUndefined(decodeJson(line));
    if (!object(entry) || typeof entry.id !== "string" || !entry.id || parents.has(entry.id))
      return null;
    const parent = typeof entry.parentId === "string" ? entry.parentId : null;
    parents.set(entry.id, parent);
    if (entry.type === "compaction") cursor = parent;
  }
  for (let hops = 0; cursor && hops <= parents.size; hops++) {
    if (!parents.has(cursor)) return cursor;
    cursor = parents.get(cursor) ?? null;
  }
  return null;
}

const NonBlank = Schema.String.check(Schema.isPattern(/\S/u));
const CompactResult = Schema.Struct({
  firstKeptEntryId: NonBlank,
  summary: NonBlank,
  tokensBefore: Schema.Int.check(Schema.isGreaterThan(0)),
  estimatedTokensAfter: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  usage: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  details: Schema.optionalKey(Schema.Unknown),
});
export const decodePiCompactResult = Schema.decodeUnknownEffect(CompactResult);

const Prepared = Schema.Struct({
  ...CompactResult.fields,
  sessionFile: NonBlank,
  modelProvider: NonBlank,
  modelId: NonBlank,
  branchLeafId: NonBlank,
});
export type PiPreparedCompaction = typeof Prepared.Type;
const encodePrepared = Schema.encodeEffect(Schema.fromJsonString(Prepared));

// Pi loads this in its own runtime, outside the server's module graph.
const extensionSource = (preparedPath: string) => `
import * as fs from "node:fs/promises";
import * as path from "node:path";
const file = ${JSON.stringify(preparedPath)};
const canonical = (p) => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
export default function chePreparedCompaction(pi) {
  pi.on("session_before_compact", async (event, ctx) => {
    let prep;
    try {
      const info = await fs.lstat(file);
      if (!info.isFile() || info.size > 4 * 1024 * 1024) return;
      prep = JSON.parse(await fs.readFile(file, "utf8"));
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile || !prep?.sessionFile || canonical(sessionFile) !== canonical(prep.sessionFile)) return;
      await fs.unlink(file);
    } catch { return; }
    if (event.customInstructions?.trim() || !ctx.model ||
        prep.modelProvider !== ctx.model.provider || prep.modelId !== ctx.model.id ||
        typeof prep.summary !== "string" || !prep.summary.trim() ||
        !prep.branchLeafId || !prep.firstKeptEntryId) return;
    const entries = event.branchEntries ?? [];
    const first = entries.findIndex((e) => e.id === prep.firstKeptEntryId);
    const leaf = entries.findIndex((e) => e.id === prep.branchLeafId);
    if (first < 0 || leaf < first || entries.slice(leaf + 1).some((e) =>
      e.type === "compaction" || e.type === "context_edit")) return;
    const settings = event.preparation?.settings;
    const point = ctx.model.contextWindow - (settings?.reserveTokens ?? ${PI_DEFAULT_RESERVE_TOKENS});
    const tokensBefore = event.preparation?.tokensBefore;
    const after = prep.estimatedTokensAfter ?? (settings?.keepRecentTokens ?? 20000) + Math.ceil(prep.summary.length / 4);
    if (!Number.isSafeInteger(tokensBefore) || tokensBefore <= 0 || !Number.isSafeInteger(prep.tokensBefore) ||
        !(point > 0) || !(after > 0) || after + Math.max(0, tokensBefore - prep.tokensBefore) >= Math.floor(point * 0.75)) return;
    return { compaction: { summary: prep.summary, firstKeptEntryId: prep.firstKeptEntryId, tokensBefore,
      ...(prep.usage ? { usage: prep.usage } : {}), ...(prep.details !== undefined ? { details: prep.details } : {}) } };
  });
  pi.on("session_shutdown", () => fs.rm(file, { force: true }).catch(() => {}));
}
`;

/** Allocate only for an opted-in session. The caller owns when and how a summary is produced. */
export const makePiBackgroundCompactionHook = Effect.fn("Pi.makeBackgroundCompactionHook")(
  function* (parentDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(parentDirectory, { recursive: true });
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: parentDirectory,
      prefix: "pi-compact-",
    });
    const file = path.join(directory, "prepared-compaction.json");
    const extensionPath = path.join(directory, "che-background-compaction.ts");
    yield* fs.writeFileString(extensionPath, extensionSource(file), { mode: 0o600 });
    const publish = Effect.fn("Pi.publishPreparedCompaction")(function* (
      input: PiPreparedCompaction,
    ) {
      const contents = yield* encodePrepared(input);
      yield* writeFileStringAtomically({ filePath: file, contents }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    });
    return { extensionPath, publish, clear: fs.remove(file, { force: true }) };
  },
);

const piHelpers = Semaphore.makeUnsafe(2);

interface PiCompactionUsage {
  readonly sessionFile: string;
  readonly modelProvider: string;
  readonly modelId: string;
  readonly contextWindow: number;
  readonly usedTokens: number;
  readonly autoCompactionEnabled: boolean;
}

/** The Pi driver supplies its scoped, tool-free RPC launcher and loads the returned extension. */
export const makePiBackgroundCompactionSession = Effect.fn("Pi.backgroundCompactionSession")(
  function* <E>(input: {
    readonly parentDirectory: string;
    readonly agentDir?: string;
    readonly cwd: string;
    readonly projectTrusted: boolean;
    readonly enabled: Effect.Effect<boolean>;
    readonly compactSnapshot: (request: {
      readonly sessionFile: string;
      readonly modelProvider: string;
      readonly modelId: string;
      readonly args: ReadonlyArray<string>;
    }) => Effect.Effect<
      Omit<PiPreparedCompaction, "sessionFile" | "modelProvider" | "modelId" | "branchLeafId">,
      E,
      Scope.Scope
    >;
  }) {
    if (!(yield* input.enabled)) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hook = yield* makePiBackgroundCompactionHook(input.parentDirectory);
    const worker = yield* FiberHandle.make<void, never>();
    const lock = yield* Semaphore.make(1);
    let target: PiCompactionUsage | undefined;
    let point: number | null | undefined;
    let lastAttemptTokens: number | undefined;
    const discard = Effect.gen(function* () {
      target = undefined;
      point = undefined;
      lastAttemptTokens = undefined;
      yield* FiberHandle.clear(worker);
      yield* hook.clear.pipe(Effect.ignore);
    });
    const prepare = Effect.fn("Pi.prepareCompaction")(
      function* (usage: PiCompactionUsage) {
        point ??= yield* readPiCompactionPoint({
          ...(input.agentDir ? { agentDir: input.agentDir } : {}),
          cwd: input.cwd,
          projectTrusted: input.projectTrusted,
          contextWindow: usage.contextWindow,
          modelKey: usage.modelProvider + "/" + usage.modelId,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        if (!point || usage.usedTokens < piBackgroundCompactionTriggerTokens(point)) return;
        if (!(yield* input.enabled) || target !== usage) return;
        lastAttemptTokens = usage.usedTokens;
        const folder = yield* fs.makeTempDirectoryScoped({
          directory: path.dirname(hook.extensionPath),
          prefix: "snapshot-",
        });
        const sessionFile = path.join(folder, "session.jsonl");
        if ((yield* fs.lstat(usage.sessionFile)).type !== "File") return;
        yield* fs.copyFile(usage.sessionFile, sessionFile);
        const offset = Number((yield* fs.stat(sessionFile)).size);
        const result = yield* input
          .compactSnapshot({
            sessionFile,
            modelProvider: usage.modelProvider,
            modelId: usage.modelId,
            args: [
              "--mode",
              "rpc",
              "--session",
              sessionFile,
              "--no-extensions",
              "--no-skills",
              "--no-tools",
              "--no-mcp",
            ],
          })
          .pipe(Effect.timeout("120 seconds"));
        const tail = yield* collectUint8StreamText({
          stream: fs.stream(sessionFile, { offset }),
          maxBytes: 4 * 1024 * 1024,
        });
        if (tail.truncated || tail.invalidUtf8) return;
        const branchLeafId = resolveAppendedCompactionLeafId(tail.text);
        if (!branchLeafId || target !== usage || !(yield* input.enabled)) return;
        yield* hook.publish({
          ...result,
          branchLeafId,
          sessionFile: usage.sessionFile,
          modelProvider: usage.modelProvider,
          modelId: usage.modelId,
        });
      },
      Effect.scoped,
      piHelpers.withPermitsIfAvailable(1),
      Effect.asVoid,
      Effect.catch(() => Effect.logWarning("Pi could not prepare a background compaction.")),
    );
    const observeUsage = Effect.fn("Pi.observeUsage")(function* (usage: PiCompactionUsage) {
      if (!usage.autoCompactionEnabled || !(yield* input.enabled)) return yield* discard;
      if (
        target &&
        (target.sessionFile !== usage.sessionFile ||
          target.modelId !== usage.modelId ||
          target.modelProvider !== usage.modelProvider ||
          target.contextWindow !== usage.contextWindow)
      )
        yield* discard;
      if (Option.isSome(FiberHandle.getUnsafe(worker))) return;
      if (
        !Number.isSafeInteger(usage.usedTokens) ||
        usage.usedTokens <= 0 ||
        point === null ||
        (point !== undefined && usage.usedTokens < piBackgroundCompactionTriggerTokens(point)) ||
        (point !== undefined &&
          lastAttemptTokens !== undefined &&
          usage.usedTokens - lastAttemptTokens < Math.max(1, Math.floor(point * 0.15)))
      )
        return;
      target = usage;
      yield* FiberHandle.run(worker, prepare(usage));
    }, lock.withPermits(1));
    return {
      extensionPath: hook.extensionPath,
      observeUsage,
      settled: FiberHandle.awaitEmpty(worker),
      beforeCompaction: lock.withPermit(
        FiberHandle.clear(worker).pipe(
          Effect.andThen(
            Effect.sync(() => {
              lastAttemptTokens = undefined;
            }),
          ),
        ),
      ),
      discard: lock.withPermit(discard),
    };
  },
);
