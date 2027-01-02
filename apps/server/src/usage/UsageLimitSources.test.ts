import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  SecretProviderId,
  UsageLimitSourceId,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const layerSources = (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
  client: HttpClient.HttpClient,
) =>
  UsageLimitSources.layer.pipe(
    Layer.provide(BackgroundPolicy.layer),
    Layer.provide([
      Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make()),
      ServerSettings.layerTest(settings),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
      NodeServices.layer,
    ]),
  );

it.effect(
  "keeps token-scoped quotas private and rejects oversized responses and unresolved tokens",
  () => {
    const quota = {
      kind: "http",
      url: "https://quota.test/v1",
      managementKey: "test-token",
      enabled: true,
    } as const;
    const accounts = [
      {
        id: "account",
        label: "External plan",
        windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 }],
      },
    ];
    const body = JSON.stringify({ version: 1, accounts });
    let oversized = false;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const authorized = request.headers.authorization === "Bearer test-token";
        return HttpClientResponse.fromWeb(
          request,
          new Response(oversized ? body + " ".repeat(1024 * 1024) : body, {
            status: authorized ? 200 : 401,
          }),
        );
      }),
    );
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.UsageLimitSources;
      const [snapshot, unresolved] = yield* sources.streamChanges.pipe(
        Stream.filter((s) => s.length > 0),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
      expect(unresolved?.error).toBeDefined();
      expect(unresolved?.quotaAccounts).toBeUndefined();
      expect(snapshot).toMatchObject({ accounts: [], quotaAccounts: accounts });
      expect(snapshot?.origin).toBeUndefined();
      expect(snapshot?.endpoint).toBeUndefined();
      oversized = true;
      yield* sources.refresh;
      const [failed] = yield* sources.current;
      expect(failed?.error).toBeDefined();
      expect(failed?.quotaAccounts).toBeUndefined();
    }).pipe(
      Effect.provide(
        layerSources(
          {
            usageLimitSources: {
              [UsageLimitSourceId.make("quota")]: quota,
              [UsageLimitSourceId.make("unresolved")]: {
                ...quota,
                managementKey: { provider: SecretProviderId.make("missing"), reference: "quota" },
              },
            },
          },
          client,
        ),
      ),
    );
  },
);

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));

it.effect(
  "refreshes the matching hub before inferring a reset and bounds a stalled refresh",
  () => {
    let stalled = false;
    let usedPercent = 99;
    const client = HttpClient.make((request, url) => {
      if (stalled) return Effect.never;
      const response = url.pathname.endsWith("/auth-files")
        ? {
            files: [
              { id: "first.json", auth_index: "a", provider: "codex", email: "first@example.com" },
            ],
          }
        : {
            status_code: 200,
            body: JSON.stringify({
              rate_limit: {
                secondary_window: {
                  used_percent: usedPercent,
                  reset_at: NOW / 1000 + 7200,
                  limit_window_seconds: 604800,
                },
              },
            }),
          };
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(response)));
    });
    const url = "https://hub.test";
    const sourcesLayer = layerSources(
      {
        usageLimitSources: {
          [UsageLimitSourceId.make("hub")]: {
            kind: "cliproxy",
            url,
            managementKey: "test-key",
            enabled: true,
          },
        },
      },
      client,
    );
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.UsageLimitSources;
      const fallback = yield* UsageLimitSources.UsageLimitResetFallback;
      const lookup = fallback.resetAt(ProviderDriverKind.make("codex"), url, null);
      yield* sources.streamChanges.pipe(
        Stream.filter((s) => s.length > 0),
        Stream.runHead,
      );
      usedPercent = 100;
      expect(yield* lookup).toBe(at(2));
      usedPercent = 99;
      yield* sources.refresh;
      stalled = true;
      const pending = yield* Effect.forkChild(lookup);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(pending)).toBeNull();
    }).pipe(
      Effect.provide(UsageLimitSources.layerResetFallback.pipe(Layer.provideMerge(sourcesLayer))),
      (effect) => Effect.andThen(TestClock.setTime(NOW), effect),
    );
  },
);
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset or already reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks only its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});
