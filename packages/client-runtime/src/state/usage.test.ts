import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ServerConfig,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { refreshUsage, refreshUsageLimits, usageAccountSwitch } from "./usage.ts";
import type { EnvironmentThreadShell } from "./models.ts";

it("keeps compatible accounts on the same model and releases their usage limit at reset", () => {
  const runId = RunId.make("limited");
  const selection = (id: string) => ({ instanceId: ProviderInstanceId.make(id), model: "test" });
  const thread = {
    modelSelection: selection("current"),
    projectId: ProjectId.make("project"),
    runtimeMode: "full-access",
    latestRun: { runId },
    runtime: { status: "failed" },
  } as EnvironmentThreadShell;
  const ids = ["current", "work", "blocked", "restricted", "unrelated"];
  const config = {
    providers: ids.map((instanceId) => ({
      instanceId,
      driver: instanceId === "unrelated" ? "claudeAgent" : "codex",
      models: [{ slug: "test", name: "Test" }],
      usageLimits: { windows: [{ usedPercent: 100, resetsAt: "2026-12-20T10:00:00Z" }] },
    })),
  } as unknown as ServerConfig;
  const choices = (now: string, editing = false) =>
    usageAccountSwitch({
      thread,
      runId,
      config,
      canSwitch: true,
      editing,
      pending: null,
      now: Date.parse(now),
      options: ids.slice(1).map((id) => ({
        selection: selection(id),
        supportedRuntimeModes: id === "restricted" ? [] : undefined,
      })),
      isModelSelectionUnavailable: (_, model) => model.instanceId === "blocked",
    });
  const before = choices("2026-12-20T09:59:00Z");
  expect(before.allowed).toBe(true);
  expect(before.accounts).toMatchObject([
    { current: true, selection: selection("current") },
    { current: false, selection: selection("work"), limited: true },
  ]);
  expect(choices("2026-12-20T10:00:00Z").accounts[1]?.limited).toBe(false);
  expect(choices("2026-12-20T10:00:00Z", true).allowed).toBe(false);
});

const input = {
  sinceDay: UsageDay.make("2026-09-05"),
  untilDay: UsageDay.make("2026-09-05"),
  timeZone: "UTC",
};
const pricing = { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 };
const summary: UsageSummary = {
  ...input,
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-05T12:00:00Z",
  buckets: [],
  sources: [],
  pricing,
  scanDurationMs: 1,
};
const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function harness(ids = ["a"], modelFilters: Record<string, UsageModelFilter> = {}) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const environments = ids.map((id) => {
    const environmentId = EnvironmentId.make(id);
    const rates = Promise.withResolvers<
      AsyncResult.Success<typeof pricing> | AsyncResult.Failure<never, Error>
    >();
    const scan = Promise.withResolvers<UsageSummary>();
    const ratesStarted = Promise.withResolvers<AbortSignal>();
    const scanStarted = Promise.withResolvers<void>();
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(() => {
        scanStarted.resolve();
        return scan.promise;
      }),
    );
    return { environmentId, rates, ratesStarted, scan, scanStarted, presentation, query };
  });
  function get(environmentId: EnvironmentId) {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) throw new Error(`Unknown environment: ${environmentId}`);
    return environment;
  }
  const requested: { environmentId: EnvironmentId; input: UsageSummaryInput }[] = [];
  const options = {
    registry,
    environmentIds: environments.map((entry) => entry.environmentId),
    input,
    server: {
      usageSummary: (target: { environmentId: EnvironmentId; input: UsageSummaryInput }) => {
        requested.push(target);
        return get(target.environmentId).query;
      },
      usageModelFilterAtom: (environmentId: EnvironmentId) =>
        Atom.make<UsageModelFilter | undefined>(modelFilters[environmentId]),
      refreshUsageRates: {
        label: "test:rates",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        run: (
          _registry: AtomRegistry.AtomRegistry,
          { environmentId }: { environmentId: EnvironmentId },
        ) =>
          Effect.promise((signal) => {
            const entry = get(environmentId);
            entry.ratesStarted.resolve(signal);
            return entry.rates.promise;
          }).pipe(
            Effect.flatMap((result) =>
              AsyncResult.isSuccess(result)
                ? Effect.succeed(result.value)
                : Effect.failCause(result.cause),
            ),
          ),
      },
    },
    presentations: {
      presentationAtom: (environmentId: EnvironmentId) => get(environmentId).presentation,
    },
  } satisfies Parameters<typeof refreshUsage>[0];
  return { registry, environments, requested, refresh: () => refreshUsage(options) };
}

describe("manual usage refresh", () => {
  it.each(["success", "failure"])("waits for the rescan after a pricing %s", async (result) => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    expect(finished).toBe(false);
    entry.rates.resolve(
      result === "success"
        ? AsyncResult.success(pricing)
        : AsyncResult.fail(new Error("Pricing offline")),
    );
    await entry.scanStarted.promise;
    expect(finished).toBe(false);
    entry.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("cancels a pending rate lookup on disconnect without blocking other scans", async () => {
    const { registry, environments, refresh } = harness(["remote", "local"]);
    const remote = environments[0]!;
    const local = environments[1]!;
    const refreshing = refresh();
    const signal = await remote.ratesStarted.promise;
    registry.set(remote.presentation, null);
    local.rates.resolve(AsyncResult.success(pricing));
    await local.scanStarted.promise;
    local.scan.resolve(summary);
    expect(signal.aborted).toBe(true);
    await refreshing;
  });

  it("rescans each environment with its own configured model filter", async () => {
    const modelFilter = { include: [{ provider: "claude" as const, model: "orbit-1" }] };
    const { environments, requested, refresh } = harness(["filtered", "plain"], {
      filtered: modelFilter,
    });
    const refreshing = refresh();
    for (const entry of environments) {
      entry.rates.resolve(AsyncResult.success(pricing));
      entry.scan.resolve(summary);
    }
    await refreshing;
    expect(requested).toEqual([
      { environmentId: "filtered", input: { ...input, modelFilter } },
      { environmentId: "plain", input },
    ]);
  });
});

describe("limits refresh cooldown", () => {
  it("retries a failed read on reconnect and only throttles successful reads", async () => {
    const id = EnvironmentId.make("limits-reconnect");
    const success = async () => AsyncResult.success("ready");
    await refreshUsageLimits(id, success);
    await refreshUsageLimits(id, async () => AsyncResult.fail("offline"));
    const retry = vi.fn(success);
    await refreshUsageLimits(id, retry, true);
    await refreshUsageLimits(id, retry, true);
    expect(retry).toHaveBeenCalledTimes(1);
    await expect(
      refreshUsageLimits(id, async () => {
        throw new Error("disconnected");
      }),
    ).rejects.toThrow("disconnected");
    await refreshUsageLimits(id, retry, true);
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it("runs a manual refresh after an automatic one and shares it with later refreshes", async () => {
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const manual = refreshUsageLimits(id, newCheck);
    const otherManual = vi.fn(async () => "other limits");
    const joined = refreshUsageLimits(id, otherManual);
    expect(await refreshUsageLimits(id, newCheck, true)).toBeUndefined();
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await manual).toBe("new limits");
    expect(await joined).toBe("new limits");
    expect(newCheck).toHaveBeenCalledTimes(1);
    expect(otherManual).not.toHaveBeenCalled();
  });
});
