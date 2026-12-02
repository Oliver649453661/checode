import type {
  ApplyWorktreeCleanup,
  StorageCleanupReportEntry,
  WorktreeCleanupCandidate,
  WorktreeCleanupPreview,
  WorktreeCleanupResult,
} from "@cheche/contracts";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export interface InspectedWorktree {
  readonly row: WorktreeCleanupCandidate;
  readonly identity: string;
}

export type WorktreeInspection =
  | {
      readonly mode: "preview";
      readonly rows: InspectedWorktree[];
      readonly branches: Map<string, string | null>;
    }
  | { readonly mode: "apply"; readonly selected: ReadonlyMap<string, InspectedWorktree> };

type Plan = {
  at: number;
  rows: ReadonlyArray<InspectedWorktree>;
  receipt?: { key: string; result: WorktreeCleanupResult };
};
const encodeSelection = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const PLAN_LIFETIME_MS = 15 * 60_000;

/** The caller serializes these operations with automatic sweeps. Paths never come from the client. */
export function makeWorktreeCleanupPlans(
  inspect: (
    mode: WorktreeInspection,
  ) => Effect.Effect<
    readonly StorageCleanupReportEntry[],
    import("@cheche/contracts").ServerSettingsError
  >,
) {
  const plans = new Map<string, Plan>();
  const preview = Effect.gen(function* () {
    const rows: InspectedWorktree[] = [];
    const branches = new Map<string, string | null>();
    const kept = yield* inspect({ mode: "preview", rows, branches });
    const now = yield* Clock.currentTimeMillis;
    for (const [id, plan] of plans) if (now - plan.at >= PLAN_LIFETIME_MS) plans.delete(id);
    while (plans.size >= 32) plans.delete(plans.keys().next().value!);
    const planId = SecureRandom.uuidV4Unsafe();
    plans.set(planId, { at: now, rows });
    return {
      planId,
      candidates: [
        ...rows.map(({ row }) => row),
        ...kept.map((entry) => ({
          id: SecureRandom.uuidV4Unsafe(),
          path: entry.path ?? "",
          projectPath: entry.projectPath,
          threadId: entry.threadId,
          branch: entry.threadId === null ? null : (branches.get(entry.threadId) ?? null),
          eligible: false,
          bytes: entry.bytes,
          reason: entry.reason,
        })),
      ],
    } satisfies WorktreeCleanupPreview;
  });
  const apply = Effect.fn("WorktreeCleanupPlans.apply")(function* (input: ApplyWorktreeCleanup) {
    const plan = plans.get(input.planId);
    if (plan === undefined || (yield* Clock.currentTimeMillis) - plan.at >= PLAN_LIFETIME_MS)
      return { status: "expired", entries: [] } as const;
    const ids = new Set(input.candidateIds);
    const key = encodeSelection([...ids].sort());
    if (plan.receipt?.key === key) return plan.receipt.result;
    const selected = plan.rows.filter(({ row }) => ids.has(row.id));
    if (plan.receipt || selected.length !== ids.size || ids.size === 0)
      return { status: "invalid-selection", entries: [] } as const;
    const entries = [
      ...(yield* inspect({
        mode: "apply",
        selected: new Map(selected.map((item) => [item.row.threadId!, item])),
      })),
    ];
    for (const { row } of selected) {
      if (!entries.some((entry) => entry.threadId === row.threadId))
        entries.push({
          kind: "worktree",
          outcome: "kept",
          reason: "Worktree is gone or its binding changed",
          path: row.path,
          projectPath: row.projectPath,
          threadId: row.threadId,
          threadTitle: null,
          bytes: null,
          files: null,
        });
    }
    const result: WorktreeCleanupResult = { status: "completed", entries };
    plan.receipt = { key, result };
    return result;
  });
  return { preview, apply };
}
