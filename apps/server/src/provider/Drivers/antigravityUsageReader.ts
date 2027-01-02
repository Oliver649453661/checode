// @effect-diagnostics nodeBuiltinImport:off - Uses node:fs stats (ctime), dirent walks, and direct readonly node:sqlite reads for high-throughput conversation scanning.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import { pipe } from "effect/Function";

import type { UsageRecord } from "@cheche/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const statFile = NodeUtil.promisify(NodeFS.stat);
const lstatFile = NodeUtil.promisify(NodeFS.lstat);
const STAT_CONCURRENCY = 32;

const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21]);
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28]);
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4]);
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2]);
const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2]);

function fields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    const first = bytes[offset++];
    if (first === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (first < 128) return first;
    let value = BigInt(first & 127);
    for (let shift = 7n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      if (wire !== 2 || (wanted !== undefined && !wanted.has(number))) {
        offset += length;
        continue;
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    if (wanted !== undefined && !wanted.has(number)) continue;
    const entries = result.get(number);
    if (entries === undefined) result.set(number, [value]);
    else entries.push(value);
  }
  return result;
}

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number, wanted?: ReadonlySet<number>) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes, wanted);
};
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : utf8Decoder.decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
// Cross-checked against ccusage's Antigravity parser and mrexodia/agent-cost-dashboard.
const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1528: "gemini-4-hydrogen-xhigh",
  1530: "gemini-4-hydrogen-high",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1535: "gemini-4-neon-xhigh",
  1537: "gemini-pro-orchestrator-neon",
  1667: "gemini-pro-orchestrator",
  1668: "gemini-pro-orchestrator-g1-pro",
  1669: "gemini-4-hydrogen-orchestrator",
  1681: "gemini-pro-orchestrator-argon",
};

const ANTIGRAVITY_VARIANT_SUFFIX =
  /(?:-(?:extra-low|extra-high|xhigh|minimal|low|medium|high|max|tiered|control|thinking|agent|orchestrator|trial|n|r))+$/;

const hasVariantSuffix = (model: string) => ANTIGRAVITY_VARIANT_SUFFIX.test(model);

// Effort and routing variants share the base model's price.
export const antigravityRateModel = (model: string) => {
  const base = model.replace(ANTIGRAVITY_VARIANT_SUFFIX, "");
  return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    ? "gemini-3.5-flash"
    : model === "gemini-3.7-flash-safety-le"
      ? "gemini-3.7-flash"
      : model === "gemini-pro-orchestrator-neon"
        ? "gemini-4-neon"
        : model === "gemini-pro-orchestrator-argon" || model === "gemini-pro-orchestrator-g1-pro"
          ? "gemini-4-argon"
          : model === "gemini-pro-orchestrator"
            ? "gemini-4-carbon"
            : base === "gemini-3-flash"
              ? "gemini-3-flash-preview"
              : base;
};

function modelName(name: string): string {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
      .replace(/\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

const MODEL_QUALITY_NONE = 0;
const MODEL_QUALITY_GENERIC = 1;
const MODEL_QUALITY_FALLBACK_ID = 2;
const MODEL_QUALITY_CONCRETE = 3;
const MODEL_QUALITY_LEARNED_EFFORT = 4;
const MODEL_QUALITY_EFFORT = 5;

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
  const previous = models.get(id);
  if (previous === undefined) {
    models.set(id, model);
    return;
  }
  if (previous === model) return;
  if (
    previous === null ||
    model === null ||
    antigravityRateModel(previous) !== antigravityRateModel(model)
  ) {
    models.set(id, null);
    return;
  }
  const nextHasVariant = hasVariantSuffix(model);
  const prevHasVariant = hasVariantSuffix(previous);
  if (
    nextHasVariant !== prevHasVariant
      ? nextHasVariant
      : model.length < previous.length || (model.length === previous.length && model < previous)
  ) {
    models.set(id, model);
  }
}

interface Metadata {
  model: string;
  modelQuality: number;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes, step ? STEP_FIELDS : ROOT_FIELDS);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1, GEN_FIELDS);
  const model = step ? nested(data, 24, STEP_MODEL_FIELDS) : data;
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice(), USAGE_FIELDS);
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry, RETRY_FIELDS), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice(), USAGE_FIELDS));
  }
  const slug = modelName(textAt(model, step ? 12 : 19));
  const display = modelName(textAt(model, step ? 8 : 21));
  const slugConcrete = isConcreteModel(slug);
  const displayConcrete = isConcreteModel(display);
  const generic = [slug, display].find((name) => name && !/^model[_-]/.test(name)) ?? "";
  let chosen = generic;
  let modelQuality = generic ? MODEL_QUALITY_GENERIC : MODEL_QUALITY_NONE;
  if (slugConcrete && displayConcrete) {
    // Prefer the UI display label when it names the same base model with an explicit effort suffix.
    chosen =
      antigravityRateModel(display) === antigravityRateModel(slug) && hasVariantSuffix(display)
        ? display
        : slug;
    modelQuality = hasVariantSuffix(chosen) ? MODEL_QUALITY_EFFORT : MODEL_QUALITY_CONCRETE;
  } else if (slugConcrete) {
    chosen = slug;
    modelQuality = hasVariantSuffix(slug) ? MODEL_QUALITY_EFFORT : MODEL_QUALITY_CONCRETE;
  } else if (displayConcrete) {
    chosen = display;
    modelQuality = hasVariantSuffix(display) ? MODEL_QUALITY_EFFORT : MODEL_QUALITY_CONCRETE;
  }
  return {
    model: chosen,
    modelQuality,
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestamp(nested(data, 8, TIMESTAMP_FIELDS)) ??
        timestamp(nested(data, 1, TIMESTAMP_FIELDS)))
      : timestamp(nested(nested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS)),
    usages,
  };
}

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

export interface UsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

class AntigravityDatabaseDecodeError extends Schema.TaggedError<AntigravityDatabaseDecodeError>()(
  "AntigravityDatabaseDecodeError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Antigravity usage could not be decoded from ${this.path}.`;
  }
}

/** Batch rows while capping per-page blob bytes so multi-MB rows cannot stall the event loop. */
const GENERATION_PAGE_ROWS = 1;
const STEP_PAGE_ROWS = 256;

const readDatabase = Effect.fn("readDatabase")(function* (
  path: string,
  sessionId: string,
  fallbackTimestamp: number,
) {
  const decode = <A>(evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    });
  return yield* Effect.acquireUseRelease(
    decode(() => {
      const db = new NodeSqlite.DatabaseSync(path, { readOnly: true, allowExtension: false });
      try {
        db.exec("PRAGMA busy_timeout = 100");
        db.exec("BEGIN");
        return db;
      } catch (cause) {
        try {
          db.close();
        } catch {}
        throw cause;
      }
    }),
    (db) =>
      Effect.gen(function* () {
        const tables = yield* decode(
          () =>
            new Set(
              db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all()
                .map((row) => row["name"]),
            ),
        );
        // Not a conversation store, e.g. agy's conversation_summaries.db index.
        if (!tables.has("gen_metadata") && !tables.has("steps")) return null;
        // Seek by rowid regardless of indexes; idx normally aliases rowid, but sort for layouts where it does not.
        const readMetadata = Effect.fnUntraced(function* (
          query: string,
          pageRows: number,
          step: boolean,
        ) {
          const statement = yield* decode(() => db.prepare(query));
          const entries: Array<{ idx: number; entry: Metadata }> = [];
          let after = -Infinity;
          while (true) {
            const page = yield* decode(() => {
              const rows = statement.all(after, pageRows);
              let lastRowId = after;
              for (const row of rows) {
                const rowId = row["row_id"];
                if (typeof rowId === "number") lastRowId = rowId;
                // Filter outside SQL to bound scans to one page, including rows without metadata.
                const data = row["data"];
                if (step && data === null) continue;
                const idx = row["idx"];
                if (typeof idx !== "number") {
                  throw new Error("Invalid Antigravity metadata idx");
                }
                entries.push({ idx, entry: metadata(blob(data), step) });
              }
              return { count: rows.length, lastRowId };
            });
            if (page.count < pageRows) break;
            after = page.lastRowId;
            yield* Effect.yieldNow;
          }
          return entries.sort((a, b) => a.idx - b.idx);
        });
        const generations = tables.has("gen_metadata")
          ? yield* readMetadata(
              "SELECT rowid AS row_id, idx, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid LIMIT ?",
              GENERATION_PAGE_ROWS,
              false,
            )
          : [];
        let trajectoryTimestamp: number | null = null;
        if (tables.has("trajectory_metadata_blob")) {
          const rows = yield* decode(() =>
            db.prepare("SELECT data FROM trajectory_metadata_blob").all(),
          );
          for (const row of rows) {
            trajectoryTimestamp ??= yield* decode(() =>
              pipe(
                blob(row["data"]),
                (bytes) => fields(bytes, TRAJECTORY_FIELDS),
                (message) => nested(message, 2, TIMESTAMP_FIELDS),
                timestamp,
              ),
            );
          }
        }
        const steps = tables.has("steps")
          ? yield* readMetadata(
              "SELECT rowid AS row_id, idx, metadata AS data FROM steps WHERE rowid > ? ORDER BY rowid LIMIT ?",
              STEP_PAGE_ROWS,
              true,
            )
          : [];
        return yield* decode(() => {
          const models = new Map<number, string | null>();
          for (const { entry } of [...generations, ...steps]) {
            if (entry.modelId > 0 && entry.modelQuality >= MODEL_QUALITY_CONCRETE)
              rememberModel(models, entry.modelId, entry.model);
          }
          return {
            candidates: usageCandidates(
              sessionId,
              generations,
              steps,
              trajectoryTimestamp,
              fallbackTimestamp,
            ),
            models,
          };
        });
      }),
    (db) =>
      Effect.sync(() => {
        try {
          db.exec("ROLLBACK");
        } catch {}
        try {
          db.close();
        } catch {}
      }),
  );
});

interface UsageGroup {
  record: UsageRecord;
  model: string;
  modelQuality: number;
  timestampQuality: number;
  parent: number;
  size: number;
  owner: number;
}

function createUsageUnionFind<G extends UsageGroup>(
  onMerge: (target: G, source: G, first: G, second: G, bestModel: G) => void,
) {
  const groups: G[] = [];
  const identities = new Map<string, number>();
  let merged = false;

  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };

  const merge = (left: number, right: number): void => {
    let a = find(left);
    let b = find(right);
    if (a === b) return;
    merged = true;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const second = first === target ? source : target;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...first.record,
      model: bestModel.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.model = bestModel.model;
    target.modelQuality = bestModel.modelQuality;
    target.timestampQuality = bestTime.timestampQuality;
    onMerge(target, source, first, second, bestModel);
    target.owner = first.owner;
    target.size += source.size;
    source.parent = a;
  };

  const add = (group: G, keys: readonly string[]) => {
    const index = groups.length;
    groups.push(group);
    for (const key of keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  };

  return { groups, add, hasMerged: () => merged };
}

function dedupeCandidatesWithinDb(candidates: UsageCandidate[]): UsageCandidate[] {
  if (candidates.length <= 1) return candidates;
  interface LocalGroup extends UsageGroup {
    modelId: number;
    keys: readonly string[];
  }
  const uf = createUsageUnionFind<LocalGroup>((target, source, first, second, bestModel) => {
    target.modelId = bestModel.modelId || (bestModel === target ? source : target).modelId;
    // Preserve first's key order so keys[0] stays equal to first.record.dedupeKey; copy lazily on merge.
    const mergedKeys =
      first === target && target.size > 1 ? (target.keys as string[]) : [...first.keys];
    for (const key of second.keys) {
      if (!mergedKeys.includes(key)) mergedKeys.push(key);
    }
    target.keys = mergedKeys;
  });

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    uf.add(
      {
        record: candidate.record,
        model: candidate.record.model,
        modelId: candidate.modelId,
        modelQuality: candidate.modelQuality,
        timestampQuality: candidate.timestampQuality,
        keys: candidate.keys,
        parent: i,
        size: 1,
        owner: i,
      },
      candidate.keys,
    );
  }
  if (!uf.hasMerged()) return candidates;

  return uf.groups
    .filter((group, index) => group.parent === index)
    .sort((a, b) => a.owner - b.owner)
    .map((group) =>
      group.size > 1
        ? {
            record: group.record,
            modelId: group.modelId,
            modelQuality: group.modelQuality,
            keys: group.keys,
            timestampQuality: group.timestampQuality,
          }
        : candidates[group.owner]!,
    );
}

function usageCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: Metadata }>,
  steps: ReadonlyArray<{ idx: number; entry: Metadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageCandidate[] {
  const records: UsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (metadata: Metadata) => modelId === 0 || metadata.modelId === modelId;
        const entryMatch = matches(entry) && entry.model ? entry : undefined;
        const generationMatch =
          generation !== undefined && matches(generation) && generation.model
            ? generation
            : undefined;
        const sourceModel =
          entryMatch !== undefined &&
          (generationMatch === undefined || entryMatch.modelQuality >= generationMatch.modelQuality)
            ? entryMatch
            : generationMatch;
        const model = sourceModel?.model ?? "";
        const modelQuality = sourceModel?.modelQuality ?? MODEL_QUALITY_NONE;
        const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
        const totals = {
          uncachedInputTokens: numberAt(usage, 2),
          cachedInputTokens: numberAt(usage, 5),
          cacheCreationTokens: numberAt(usage, 4),
          outputTokens,
          reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
        };
        if (
          totals.uncachedInputTokens +
            totals.cachedInputTokens +
            totals.cacheCreationTokens +
            outputTokens ===
          0
        )
          continue;
        const keys = ([11, 12, 7] as const).flatMap((key) => {
          const id = textAt(usage, key);
          return id ? [`antigravity:${key}:${id}`] : [];
        });
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
        };
        records.push({
          record,
          modelId,
          modelQuality,
          keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        });
      }
    }
  }
  return dedupeCandidatesWithinDb(records);
}

export type AntigravityDatabaseData = Effect.Success<ReturnType<typeof readDatabase>>;

export interface CachedDatabase {
  readonly fingerprint: string;
  readonly data: AntigravityDatabaseData;
}

export interface AntigravityUsageFile {
  readonly root: string;
  readonly path: string;
  readonly records: readonly UsageRecord[];
}

export interface AntigravityResolvedSnapshot {
  readonly rootsKey: string;
  readonly signature: string;
  readonly files: readonly AntigravityUsageFile[];
  readonly errors: readonly string[];
  readonly existingDirs: ReadonlySet<string>;
}

export interface AntigravityUsageCache {
  readonly databases: Map<string, CachedDatabase>;
  resolved: AntigravityResolvedSnapshot | undefined;
  lastScannedAtMs: number;
  dirty: boolean;
}

/** Fingerprint canonical DB/WAL paths by size, mtime and ctime; WAL holds new rows, and ctime catches restored mtimes. */
export const makeAntigravityUsageCache = (): AntigravityUsageCache => ({
  databases: new Map(),
  resolved: undefined,
  lastScannedAtMs: 0,
  dirty: false,
});

export const ANTIGRAVITY_CACHE_FILE_NAME = "usage-antigravity-cache-v1.json";
const ANTIGRAVITY_CACHE_VERSION = 4 as const;
const ANTIGRAVITY_KEY_PREFIX = "antigravity:";

const stripAntigravityKeyPrefix = (key: string) =>
  key.startsWith(ANTIGRAVITY_KEY_PREFIX) ? key.slice(ANTIGRAVITY_KEY_PREFIX.length) : key;

const restoreAntigravityKeyPrefix = (key: string) =>
  key.startsWith(ANTIGRAVITY_KEY_PREFIX) ? key : `${ANTIGRAVITY_KEY_PREFIX}${key}`;

type SerializedCandidate = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  modelId: number,
  modelQuality: number,
  timestampQuality: number,
  keys: readonly string[],
];

interface SerializedDatabaseEntry {
  readonly f: string;
  readonly n?: true;
  readonly m?: readonly (readonly [number, number | null])[];
  readonly c?: readonly SerializedCandidate[];
}

/** Yields JSON chunks per database so large caches stream to disk without a monolithic string allocation. */
export function encodeAntigravityUsageCacheChunks(cache: AntigravityUsageCache): Iterable<string> {
  // Snapshot synchronously so concurrent scans cannot mutate cache.databases mid-write.
  const entries = [...cache.databases];
  return (function* () {
    const strings: string[] = [];
    const indexes = new Map<string, number>();
    const intern = (value: string) => {
      let index = indexes.get(value);
      if (index === undefined) indexes.set(value, (index = strings.push(value) - 1));
      return index;
    };
    yield '{"databases":{';
    for (let i = 0; i < entries.length; i++) {
      const [canonical, entry] = entries[i]!;
      const serialized: SerializedDatabaseEntry =
        entry.data === null
          ? { f: entry.fingerprint, n: true }
          : {
              f: entry.fingerprint,
              m: Array.from(
                entry.data.models,
                ([id, model]) => [id, model === null ? null : intern(model)] as const,
              ),
              c: entry.data.candidates.map((candidate) => [
                candidate.record.timestampMs,
                intern(candidate.record.model),
                intern(candidate.record.sessionId),
                candidate.record.totals.uncachedInputTokens,
                candidate.record.totals.cachedInputTokens,
                candidate.record.totals.cacheCreationTokens,
                candidate.record.totals.outputTokens,
                candidate.record.totals.reasoningTokens,
                candidate.record.dedupeKey === candidate.keys[0]
                  ? null
                  : candidate.record.dedupeKey,
                candidate.modelId,
                candidate.modelQuality,
                candidate.timestampQuality,
                candidate.keys.map(stripAntigravityKeyPrefix),
              ]),
            };
      yield `${i === 0 ? "" : ","}${JSON.stringify(canonical)}:${JSON.stringify(serialized)}`;
    }
    yield `},"version":${ANTIGRAVITY_CACHE_VERSION},"strings":${JSON.stringify(strings)}}`;
  })();
}

export function encodeAntigravityUsageCache(cache: AntigravityUsageCache): string {
  return [...encodeAntigravityUsageCacheChunks(cache)].join("");
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function decodeAntigravityUsageCache(document: unknown): Map<string, CachedDatabase> {
  const databases = new Map<string, CachedDatabase>();
  if (typeof document !== "object" || document === null) return databases;
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly databases?: unknown;
  };
  const strings = root.strings;
  if (
    root.version !== ANTIGRAVITY_CACHE_VERSION ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return databases;
  }
  const stringAt = (index: unknown): string | undefined =>
    typeof index === "number" ? strings[index] : undefined;

  for (const [canonical, raw] of Object.entries(root.databases as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedDatabaseEntry>;
    if (typeof entry.f !== "string") continue;
    if (entry.n === true) {
      databases.set(canonical, { fingerprint: entry.f, data: null });
      continue;
    }
    if (!Array.isArray(entry.m) || !Array.isArray(entry.c)) continue;
    const models = new Map<number, string | null>();
    let valid = true;
    for (const row of entry.m) {
      if (!Array.isArray(row) || row.length !== 2 || !isFiniteNumber(row[0])) {
        valid = false;
        break;
      }
      const value = row[1] === null ? null : stringAt(row[1]);
      if (row[1] !== null && value === undefined) {
        valid = false;
        break;
      }
      models.set(row[0], value ?? null);
    }
    if (!valid) continue;
    const candidates: UsageCandidate[] = [];
    for (const row of entry.c) {
      if (!Array.isArray(row) || row.length !== 13) {
        valid = false;
        break;
      }
      const [
        timestampMs,
        modelIndex,
        sessionIndex,
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        dedupeKey,
        modelId,
        modelQuality,
        timestampQuality,
        keys,
      ] = row as readonly unknown[];
      const model = stringAt(modelIndex);
      const sessionId = stringAt(sessionIndex);
      if (
        !isFiniteNumber(timestampMs) ||
        model === undefined ||
        sessionId === undefined ||
        !isNonNegativeInt(uncachedInputTokens) ||
        !isNonNegativeInt(cachedInputTokens) ||
        !isNonNegativeInt(cacheCreationTokens) ||
        !isNonNegativeInt(outputTokens) ||
        !isNonNegativeInt(reasoningTokens) ||
        (dedupeKey !== null && typeof dedupeKey !== "string") ||
        !isNonNegativeInt(modelId) ||
        !isNonNegativeInt(modelQuality) ||
        !isNonNegativeInt(timestampQuality) ||
        !Array.isArray(keys) ||
        !keys.every((key): key is string => typeof key === "string")
      ) {
        valid = false;
        break;
      }
      const restoredKeys = keys.map(restoreAntigravityKeyPrefix);
      candidates.push({
        record: {
          provider: "antigravity",
          sessionId,
          timestampMs,
          model,
          totals: {
            uncachedInputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: dedupeKey ?? restoredKeys[0] ?? null,
        },
        modelId,
        modelQuality,
        keys: restoredKeys,
        timestampQuality,
      });
    }
    if (!valid) continue;
    databases.set(canonical, { fingerprint: entry.f, data: { candidates, models } });
  }
  return databases;
}

const resolveCandidates = Effect.fn("readAntigravityUsage.resolveCandidates")(function* (
  pending: ReadonlyArray<{
    readonly root: string;
    readonly path: string;
    readonly data: NonNullable<AntigravityDatabaseData>;
  }>,
) {
  const models = new Map<number, string | null>();
  for (const { data } of pending) {
    for (const [id, model] of data.models) rememberModel(models, id, model);
  }
  const files: Array<{ root: string; path: string; records: UsageRecord[] }> = pending.map(
    ({ root, path }) => ({ root, path, records: [] }),
  );
  interface CandidateGroup extends UsageGroup {
    fileIndex: number;
  }
  const uf = createUsageUnionFind<CandidateGroup>((target, _source, first) => {
    target.fileIndex = first.fileIndex;
  });
  for (const [fileIndex, { data }] of pending.entries()) {
    for (const [index, candidate] of data.candidates.entries()) {
      const learned = models.get(candidate.modelId);
      const learnedQuality =
        typeof learned === "string"
          ? hasVariantSuffix(learned)
            ? MODEL_QUALITY_LEARNED_EFFORT
            : MODEL_QUALITY_CONCRETE
          : MODEL_QUALITY_NONE;
      const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
      let model = candidate.record.model;
      let modelQuality = candidate.modelQuality;
      if (modelQuality < MODEL_QUALITY_EFFORT) {
        if (typeof learned === "string" && learnedQuality > modelQuality) {
          model = learned;
          modelQuality = learnedQuality;
        } else if (modelQuality < MODEL_QUALITY_CONCRETE) {
          if (fallback !== undefined) {
            model = fallback;
            modelQuality = MODEL_QUALITY_FALLBACK_ID;
          } else if (!model) {
            model =
              candidate.modelId > 0
                ? `antigravity-model-${candidate.modelId}`
                : "antigravity-unknown";
          }
        }
      }
      const groupIndex = uf.groups.length;
      uf.add(
        {
          record: candidate.record,
          model,
          modelQuality,
          timestampQuality: candidate.timestampQuality,
          parent: groupIndex,
          size: 1,
          owner: groupIndex,
          fileIndex,
        },
        candidate.keys,
      );
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }
  for (let index = 0; index < uf.groups.length; index++) {
    const group = uf.groups[index]!;
    if (group.parent !== index) continue;
    const rateModel = antigravityRateModel(group.model);
    const record =
      rateModel !== group.model
        ? { ...group.record, model: group.model, rateModel }
        : group.model === group.record.model
          ? group.record
          : { ...group.record, model: group.model };
    files[group.fileIndex]!.records.push(record);
  }
  return files as readonly AntigravityUsageFile[];
});

function filterFilesBySinceMs(
  files: readonly AntigravityUsageFile[],
  sinceMs: number,
): readonly AntigravityUsageFile[] {
  if (sinceMs <= 0) return files;
  return files.map((file) => ({
    root: file.root,
    path: file.path,
    records: file.records.filter((record) => record.timestampMs >= sinceMs),
  }));
}

interface DiscoveredDb {
  readonly root: string;
  readonly path: string;
  readonly canonical: string;
}

interface StattedDb extends DiscoveredDb {
  readonly fingerprint: string | null;
  readonly mtimeMs: number;
}

async function statDatabases(discovered: readonly DiscoveredDb[]): Promise<readonly StattedDb[]> {
  const results: Array<StattedDb | undefined> = Array.from({ length: discovered.length });
  const queue = discovered.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      try {
        const stat = await statFile(item.path);
        const mainPart = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        let walPart = "-";
        try {
          const wal = await statFile(`${item.path}-wal`);
          walPart = `${wal.size}:${wal.mtimeMs}:${wal.ctimeMs}`;
        } catch {}
        results[index] = {
          ...item,
          fingerprint: `${mainPart}/${walPart}`,
          mtimeMs: stat.mtimeMs,
        };
      } catch {
        results[index] = { ...item, fingerprint: null, mtimeMs: 0 };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, discovered.length) }, worker));
  return results as readonly StattedDb[];
}

function relativeWithinDir(
  pathService: Path.Path,
  filePath: string,
  root: string,
): string | undefined {
  const relative = pathService.relative(root, filePath);
  return relative !== ".." &&
    !relative.startsWith(`..${pathService.sep}`) &&
    !pathService.isAbsolute(relative)
    ? relative
    : undefined;
}

export const readAntigravityUsageFromCache = Effect.fn("readAntigravityUsageFromCache")(function* (
  roots: readonly string[],
  sinceMs: number,
  cache: AntigravityUsageCache,
) {
  const pathService = yield* Path.Path;
  const rootsKey = roots.join("\0");
  if (cache.resolved?.rootsKey === rootsKey) {
    return {
      files: filterFilesBySinceMs(cache.resolved.files, sinceMs),
      errors: cache.resolved.errors,
      existingDirs: cache.resolved.existingDirs,
    };
  }
  // Build a provisional view from disk-loaded databases without touching the filesystem.
  const pending: Array<{
    root: string;
    path: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];
  const signatureParts: string[] = [];
  const existingDirs = new Set<string>();
  const visited = new Set<string>();
  const compareSegments = (a: readonly string[], b: readonly string[]) => {
    const min = Math.min(a.length, b.length);
    for (let index = 0; index < min; index += 1) {
      const cmp = a[index]!.localeCompare(b[index]!);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  };
  for (const root of roots) {
    // Match readAntigravityUsage's depth-first entry-name walk order so equal-quality dedupe
    // tie-breaks assign the exact same owner model and session as a fresh disk scan.
    const withinRoot: Array<{ readonly canonical: string; readonly segments: readonly string[] }> =
      [];
    for (const canonical of cache.databases.keys()) {
      if (visited.has(canonical)) continue;
      const relative = relativeWithinDir(pathService, canonical, root);
      if (relative === undefined) continue;
      withinRoot.push({ canonical, segments: relative.split(pathService.sep) });
    }
    withinRoot.sort((a, b) => compareSegments(a.segments, b.segments));
    for (const { canonical } of withinRoot) {
      visited.add(canonical);
      existingDirs.add(root);
      const entry = cache.databases.get(canonical);
      if (entry === undefined) continue;
      signatureParts.push(`${root}\0${canonical}\0${entry.fingerprint}`);
      if (entry.data !== null) {
        pending.push({ root, path: canonical, data: entry.data });
      }
    }
  }
  const files = yield* resolveCandidates(pending);
  // Clear freshness because roots changed, preventing maxStaleMs from reusing another root set.
  cache.lastScannedAtMs = 0;
  cache.resolved = {
    rootsKey,
    signature: `\u0001${signatureParts.join("\u0002")}`,
    files,
    errors: [],
    existingDirs,
  };
  return {
    files: filterFilesBySinceMs(files, sinceMs),
    errors: cache.resolved.errors,
    existingDirs,
  };
});

export const readAntigravityUsage = Effect.fn("readAntigravityUsage")(function* (
  conversationsDirectories: string | readonly string[],
  sinceMs: number,
  cache?: AntigravityUsageCache,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const roots =
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories;
  const rootsKey = roots.join("\0");
  const errors: string[] = [];
  const existingDirs = new Set<string>();
  const visited = new Set<string>();
  const discovered: DiscoveredDb[] = [];

  const walk = Effect.fn("antigravityUsageReader.walk")(function* (
    directory: string,
    root: string,
    canonicalDirectory: string,
  ): Effect.fn.Return<void> {
    interface ListedEntry {
      readonly name: string;
      readonly isSymlink: boolean;
      readonly isDir: boolean;
      readonly isFile: boolean;
      readonly typeKnown: boolean;
    }
    const entries = yield* Effect.promise(async (): Promise<ListedEntry[] | null> => {
      try {
        const dirents = await NodeFSP.readdir(directory, { withFileTypes: true });
        return dirents.map((entry) => {
          const isDir = entry.isDirectory();
          const isFile = entry.isFile();
          const typeKnown =
            isDir ||
            isFile ||
            entry.isFIFO() ||
            entry.isSocket() ||
            entry.isBlockDevice() ||
            entry.isCharacterDevice();
          return {
            name: entry.name,
            isSymlink: entry.isSymbolicLink(),
            isDir,
            isFile,
            typeKnown,
          };
        });
      } catch (cause: unknown) {
        const code =
          typeof cause === "object" && cause !== null && "code" in cause
            ? (cause as { readonly code?: unknown }).code
            : undefined;
        // If readdir({ withFileTypes: true }) raced with a vanishing child, fall back to a
        // names-only listing so per-entry lstat handles the race without dropping siblings.
        if (code === "ENOENT") {
          try {
            const names = await NodeFSP.readdir(directory);
            return names.map((name) => ({
              name,
              isSymlink: false,
              isDir: false,
              isFile: false,
              typeKnown: false,
            }));
          } catch (retryCause: unknown) {
            const retryCode =
              typeof retryCause === "object" && retryCause !== null && "code" in retryCause
                ? (retryCause as { readonly code?: unknown }).code
                : undefined;
            if (retryCode !== "ENOENT") errors.push(directory);
            return null;
          }
        }
        errors.push(directory);
        return null;
      }
    });
    if (entries === null) return;
    if (directory === root) existingDirs.add(root);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      // Like a directory listing's entry types: symlinks are neither files nor directories.
      if (entry.isSymlink) continue;
      const entryPath = pathService.join(directory, entry.name);
      let { isDir, isFile, typeKnown } = entry;
      if (!typeKnown) {
        const stat = yield* Effect.tryPromise({
          try: () => lstatFile(entryPath),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (stat !== null) {
          if (stat.isSymbolicLink()) continue;
          isDir = stat.isDirectory();
          isFile = stat.isFile();
          typeKnown = true;
        }
      }
      if (isDir) {
        const nextCanonical = pathService.join(canonicalDirectory, entry.name);
        yield* walk(entryPath, root, nextCanonical);
      } else if ((isFile || !typeKnown) && entry.name.endsWith(".db")) {
        const canonical = pathService.join(canonicalDirectory, entry.name);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        discovered.push({ root, path: entryPath, canonical });
      }
    }
  });

  const erroredCanonicalRoots: string[] = [];
  for (const root of roots) {
    const canonicalRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    const errorsBefore = errors.length;
    yield* walk(root, root, canonicalRoot);
    if (errors.length > errorsBefore) erroredCanonicalRoots.push(canonicalRoot);
  }

  const statted = yield* Effect.promise(() => statDatabases(discovered));

  if (cache !== undefined) {
    for (const key of cache.databases.keys()) {
      if (
        !visited.has(key) &&
        !erroredCanonicalRoots.some(
          (erroredRoot) => relativeWithinDir(pathService, key, erroredRoot) !== undefined,
        )
      ) {
        cache.databases.delete(key);
        cache.dirty = true;
      }
    }
  }

  const signatureParts = cache !== undefined ? ([] as string[]) : undefined;
  let allCacheHit = cache?.resolved?.rootsKey === rootsKey;
  const pending: Array<{
    root: string;
    path: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];

  for (const item of statted) {
    if (item.fingerprint === null) {
      errors.push(item.path);
      allCacheHit = false;
      if (cache?.databases.delete(item.canonical)) cache.dirty = true;
      continue;
    }
    const cached = cache?.databases.get(item.canonical);
    let data: AntigravityDatabaseData;
    if (cached?.fingerprint === item.fingerprint) {
      data = cached.data;
    } else {
      allCacheHit = false;
      const read = yield* readDatabase(
        item.path,
        pathService.basename(item.path, ".db"),
        item.mtimeMs,
      ).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch(() => {
          errors.push(item.path);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!read.ok) {
        if (cache?.databases.delete(item.canonical)) cache.dirty = true;
        continue;
      }
      data = read.value;
      if (cache !== undefined) {
        cache.databases.set(item.canonical, { fingerprint: item.fingerprint, data });
        cache.dirty = true;
      }
    }
    signatureParts?.push(`${item.root}\0${item.canonical}\0${item.fingerprint}`);
    if (data !== null) {
      pending.push({ root: item.root, path: item.path, data });
    }
  }

  const signature =
    signatureParts !== undefined
      ? `${errors.join("\0")}\u0001${signatureParts.join("\u0002")}`
      : "";

  if (allCacheHit && cache?.resolved !== undefined && cache.resolved.signature === signature) {
    cache.resolved = { ...cache.resolved, existingDirs };
    return {
      files: filterFilesBySinceMs(cache.resolved.files, sinceMs),
      errors: cache.resolved.errors,
      existingDirs,
    };
  }

  const allFiles = yield* resolveCandidates(pending);
  if (cache !== undefined) {
    cache.resolved = {
      rootsKey,
      signature,
      files: allFiles,
      errors: [...errors],
      existingDirs,
    };
  }
  return { files: filterFilesBySinceMs(allFiles, sinceMs), errors, existingDirs };
});
