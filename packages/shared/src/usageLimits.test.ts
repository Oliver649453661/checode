import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshots,
} from "@cheche/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type LimitAccount,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  exhaustedUsageWindow,
  resolveNewThreadModelSelection,
  sameUsageLimitCommandCoverage,
  unshownFailedHubAccounts,
  withUsageLimitsCommands,
} from "./usageLimits.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");
const checkedAt = "2026-09-03T11:00:00.000Z";
const freshAt = "2026-09-03T11:30:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  windowDurationMins: 7 * 24 * 60,
  resetsAt: "2026-09-06T12:00:00.000Z",
} as const;
const source = {
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy" as const,
  label: "hub",
  checkedAt,
};
const envEntry = (
  label: string,
  providers: ServerProvider[],
  usageLimitSources?: UsageLimitSourceSnapshots,
) => ({
  entry: { target: { label } },
  serverConfig: { providers, ...(usageLimitSources ? { usageLimitSources } : {}) },
});
const envMap = (...rows: ReadonlyArray<readonly [string, ReturnType<typeof envEntry>]>) =>
  new Map(rows.map(([id, entry]) => [EnvironmentId.make(id), entry]));

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: codex,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const makeAccount = (
  key: string,
  windows: LimitAccount["limits"]["windows"],
  driver = claude,
): LimitAccount => ({
  key,
  driver,
  displayName: key,
  email: undefined,
  plan: undefined,
  accentColor: undefined,
  environments: [],
  sourceLabel: "Hub",
  redeem: null,
  limits: { checkedAt, windows },
});

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const limited = provider({
    usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 100 }] },
  });
  const available = provider({ instanceId: fallback.instanceId, driver: claude });
  const defaults = {
    defaultSelection: selection,
    fallbackSelection: fallback,
    providers: [limited, available],
    now,
  };

  it.each([
    ["exhausted default", {}, fallback],
    ["explicit selection", { explicitSelection: selection }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });

  it("rejects unusable fallbacks and treats unknown reset as exhausted", () => {
    for (const overrides of [
      { enabled: false },
      { auth: { status: "unauthenticated" as const } },
      { usageLimits: limited.usageLimits },
    ]) {
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          providers: [limited, { ...available, ...overrides }],
        }).selection,
      ).toEqual(selection);
    }
    expect(
      exhaustedUsageWindow(
        provider({
          usageLimits: {
            checkedAt,
            windows: [{ ...window, usedPercent: 100, resetsAt: undefined }],
          },
        }),
        now,
      ),
    ).toBeDefined();
  });

  it.each([
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "gemini-4-carbon", false, undefined, undefined],
    ["antigravity", ["3p-5h"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "antigravity-default", false, undefined, undefined],
    ["antigravity", ["gemini-5h"], "antigravity-default", true, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              models: [
                {
                  slug: "gemini-4-carbon",
                  name: "Gemini 4 Carbon",
                  isCustom: false,
                  aliases: ["antigravity-default"],
                  capabilities: null,
                },
              ],
              usageLimits: {
                checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(modelIds ? { modelIds } : {}),
                  ...(providerIds ? { providerIds } : {}),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );
});

describe("pools", () => {
  it("merges duplicate native/hub/API-key accounts, prefers fresher windows, and tracks native credits/redeem", () => {
    const nativeNoCredits = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "Same@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const native = {
      ...nativeNoCredits,
      usageLimits: { ...nativeNoCredits.usageLimits!, resetCredits: { availableCount: 2 } },
    };
    const hubFresh = {
      ...source,
      accounts: [
        {
          id: "claude-same@example.com.json",
          driver: claude,
          email: "same@example.com",
          usageLimits: { checkedAt: freshAt, windows: [{ ...window, usedPercent: 55 }] },
        },
      ],
    };
    const merged = collectLimitAccounts(
      envMap(
        ["env-a", envEntry("Laptop", [nativeNoCredits])],
        [
          "env-b",
          envEntry(
            "Desktop",
            [
              {
                ...nativeNoCredits,
                usageLimits: { checkedAt: freshAt, windows: [{ ...window, usedPercent: 60 }] },
              },
            ],
            [hubFresh],
          ),
        ],
      ),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      key: "env-a:claude",
      sourceLabel: null,
      redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
    });
    expect(merged[0]?.limits.windows[0]?.usedPercent).toBe(60);

    const [single] = collectLimitAccounts(
      envMap(["env-a", envEntry("Laptop", [native], [hubFresh])]),
    );
    expect([
      single?.limits.windows[0]?.usedPercent,
      single?.limits.resetCredits?.availableCount,
    ]).toEqual([55, 2]);
    expect(single?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });

    const stale = provider({
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: { checkedAt, windows: [window], resetCredits: { availableCount: 0 } },
    });
    const [creditWinner] = collectLimitAccounts(
      envMap(
        ["env-a", envEntry("Laptop", [stale])],
        [
          "env-b",
          envEntry("Desktop", [
            {
              ...stale,
              usageLimits: {
                checkedAt: freshAt,
                windows: [window],
                resetCredits: { availableCount: 2 },
              },
            },
          ]),
        ],
      ),
    );
    expect(creditWinner?.redeem).toEqual({
      environmentId: "env-b",
      input: { instanceId: "codex" },
    });

    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      usageLimits: {
        checkedAt,
        credentialFingerprint: "k1",
        windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
      },
    });
    const goOther = { ...go, usageLimits: { ...go.usageLimits!, credentialFingerprint: "k2" } };
    expect(
      collectLimitAccounts(
        envMap(
          ["env-a", envEntry("Laptop", [go])],
          [
            "env-b",
            envEntry("Desktop", [
              {
                ...go,
                usageLimits: {
                  ...go.usageLimits!,
                  checkedAt: freshAt,
                  windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                },
              },
            ]),
          ],
        ),
      ),
    ).toHaveLength(1);
    expect(
      collectLimitAccounts(
        envMap(["env-a", envEntry("Laptop", [go])], ["env-b", envEntry("Desktop", [goOther])]),
      ),
    ).toHaveLength(2);
    expect(
      collectLimitAccounts(
        envMap(
          [
            "env-a",
            envEntry("Laptop", [{ ...go, auth: { status: "authenticated", email: "a@b.c" } }]),
          ],
          [
            "env-b",
            envEntry("Desktop", [
              { ...goOther, auth: { status: "authenticated", email: "A@b.c" } },
            ]),
          ],
        ),
      ),
    ).toHaveLength(1);
  });

  it("separates distinct workspaces, disambiguates single-workspace emails, and scopes email-less hubs & HTTP sources", () => {
    const login = (id: string, workspaceId: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(id),
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
      });
    const hubAcct = (id: string, workspaceId?: string, email?: string) => ({
      id,
      driver: codex,
      ...(email ? { email } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });
    expect(
      collectLimitAccounts(
        envMap(
          [
            "env-a",
            envEntry(
              "Laptop",
              [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
              [
                {
                  ...source,
                  accounts: [
                    hubAcct("plus.json", "ws-plus", "same@example.com"),
                    hubAcct("x.json", undefined, "same@example.com"),
                  ],
                },
              ],
            ),
          ],
          ["env-b", envEntry("Desktop", [login("personal", "ws-plus", 26)])],
        ),
      ).map((a) => a.key),
    ).toEqual(["env-a:business", "env-a:personal", "env-a:hub:x.json"]);
    expect(
      collectLimitAccounts(
        envMap(
          ["env-a", envEntry("Laptop", [], [{ ...source, accounts: [hubAcct("a.json", "ws-1")] }])],
          ["env-b", envEntry("Laptop", [], [{ ...source, accounts: [hubAcct("a.json", "ws-2")] }])],
        ),
      ).map((a) => a.key),
    ).toEqual(["env-a:hub:a.json:ws-1", "env-b:hub:a.json:ws-2"]);

    const nativeWs = provider({
      driver: claude,
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubNoWs = {
      ...source,
      accounts: [
        {
          id: "claude.json",
          driver: claude,
          email: "same@example.com",
          usageLimits: { checkedAt, windows: [window] },
        },
      ],
    };
    expect(
      collectLimitAccounts(
        envMap([
          "env-a",
          envEntry(
            "Laptop",
            [nativeWs, provider({ instanceId: ProviderInstanceId.make("codex-2") })],
            [hubNoWs],
          ),
        ]),
      ).map((a) => a.key),
    ).toEqual(["env-a:codex"]);
    expect(
      collectLimitAccounts(
        envMap([
          "env-a",
          envEntry(
            "Laptop",
            [
              nativeWs,
              {
                ...nativeWs,
                instanceId: ProviderInstanceId.make("team"),
                auth: { ...nativeWs.auth, workspaceId: "org-b" },
                usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
              },
            ],
            [hubNoWs],
          ),
        ]),
      ).map((a) => a.key),
    ).toEqual(["env-a:codex", "env-a:hub:claude.json"]);

    for (const [ep1, id2, ep2, count] of [
      ["http://hub:8317", "laptop-hub", "http://hub:8317", 1],
      ["http://hub:8317", "hub", "http://hub-8317", 2],
      ["http://localhost:8317", "hub", "http://localhost:8317", 2],
    ] as const) {
      const hubAt = (id: string, endpoint: string) => ({
        ...source,
        id: UsageLimitSourceId.make(id),
        origin: new URL(endpoint).origin,
        endpoint,
        accounts: [
          {
            id: "claude-team-seat.json",
            driver: claude,
            usageLimits: { checkedAt, windows: [window] },
          },
        ],
      });
      expect(
        collectLimitAccounts(
          envMap(
            ["env-a", envEntry("Laptop", [], [hubAt("hub", ep1)])],
            ["env-b", envEntry("Desktop", [], [hubAt(id2, ep2)])],
          ),
        ),
      ).toHaveLength(count);
    }

    for (const [endpoint, labels] of [
      ["http://100.64.0.1:8320/quota", ["Gateway"]],
      ["http://localhost:8320/quota", ["Laptop · Gateway", "Desktop · Gateway"]],
    ] as const) {
      const quota = (at: string) => ({
        ...source,
        kind: "http" as const,
        label: "Gateway",
        endpoint,
        checkedAt: at,
        accounts: [],
        quotaAccounts: [{ id: "a", label: at, windows: [window] }],
      });
      expect(
        collectHttpQuotaSources(
          envMap(
            ["env-a", envEntry("Laptop", [], [quota(checkedAt)])],
            ["env-b", envEntry("Desktop", [], [quota(freshAt)])],
          ),
        ).map((s) => s.label),
      ).toEqual(labels);
    }

    const failedHub = {
      ...source,
      endpoint: "http://100.64.0.1:8317",
      accounts: [
        {
          id: "acct",
          driver: claude,
          email: "failed@example.com",
          usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
        },
      ],
    };
    expect([
      ...unshownFailedHubAccounts(
        envMap(
          ["env-a", envEntry("Laptop", [], [failedHub])],
          ["env-b", envEntry("Desktop", [], [structuredClone(failedHub)])],
        ),
      ).values(),
    ]).toEqual(["failed@example.com"]);
  });

  it("pools Codex windows by kind, weights by plan capacity, orders resets, and preserves order-invariant rounding", () => {
    const codexAcct = (id: string, slots: readonly string[]) => ({
      id,
      driver: codex,
      usageLimits: { checkedAt, windows: slots.map((id) => ({ ...weekly, id, usedPercent: 50 })) },
    });
    const pooled = (accts: ReturnType<typeof codexAcct>[]) =>
      collectLimitPools(
        collectLimitAccounts(
          envMap(["env-a", envEntry("Laptop", [], [{ ...source, accounts: accts }])]),
        ),
        now,
      )[0]?.windows ?? [];
    expect(
      pooled([codexAcct("b", ["primary"]), codexAcct("p", ["secondary"])]).map((w) => [
        w.id,
        w.members.length,
      ]),
    ).toEqual([["weekly", 2]]);
    expect(
      pooled([codexAcct("a", ["secondary"]), codexAcct("b", ["primary", "secondary"])]).map(
        (w) => w.id,
      ),
    ).toEqual(["weekly", "weekly:secondary"]);

    const [capPool] = collectLimitPools(
      collectLimitAccounts(
        envMap([
          "env-a",
          envEntry(
            "Laptop",
            [],
            [
              {
                ...source,
                accounts: [
                  ["pro", "ChatGPT Pro 200 Subscription", 100],
                  ["plus", "ChatGPT Plus Subscription", 0],
                ].map(([id, plan, usedPercent]) => ({
                  id: String(id),
                  email: `${id}@example.com`,
                  driver: codex,
                  plan: String(plan),
                  usageLimits: {
                    checkedAt,
                    windows: [{ ...weekly, id: "secondary", usedPercent: Number(usedPercent) }],
                  },
                })),
              },
            ],
          ),
        ]),
      ),
      now,
    );
    expect(capPool?.windows[0]?.remainingPercent).toBe(5);
    expect(
      capPool?.windows[0]?.resets.map((r) => [r.member.account.email, r.restoresPercent]),
    ).toContainEqual(["pro@example.com", 95]);

    const pools = collectLimitPools(
      [
        makeAccount("a", [
          { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
          { ...weekly, usedPercent: 20 },
        ]),
        makeAccount("b", [{ ...window, usedPercent: 40 }]),
        makeAccount("c", [{ ...weekly, usedPercent: 50 }], codex),
      ],
      now,
    );
    expect(pools[0]?.windows[0]).toMatchObject({
      id: "five_hour",
      remainingPercent: 40,
      usedPercent: 60,
      pace: "under",
      paceRemainingPercent: 30,
    });
    expect(
      pools[0]?.windows[0]?.resets.map((r) => [r.member.account.key, r.restoresPercent]),
    ).toEqual([
      ["a", 40],
      ["b", 20],
    ]);
    for (const { readings, used, left } of [
      { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
      { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
    ]) {
      const times = readings.map((_, i) => `2026-09-03T1${3 + i}:00:00.000Z`);
      for (const order of [times, [...times].reverse()]) {
        expect(
          collectLimitPools(
            readings.map((usedPercent, i) =>
              makeAccount(`p-${i}`, [{ ...window, usedPercent, resetsAt: order[i] }]),
            ),
            now,
          )[0]?.windows[0],
        ).toMatchObject({ usedPercent: used, remainingPercent: left });
      }
    }
  });
});

describe("pooled account columns and /usage-limits", () => {
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
  ] as const)(
    "%s session at %s (%i%% used) restores %i%% at %s when weekly is exhausted",
    (driver, sr, used, ua, restore) => {
      const at = (t: string) => `2026-09-03T${t}:00.000Z`;
      const [session] = collectLimitPools(
        [
          makeAccount(
            "a",
            [
              {
                ...window,
                id: driver === "codex" ? "primary" : window.id,
                usedPercent: used,
                resetsAt: at(sr),
              },
              {
                ...weekly,
                id: driver === "codex" ? "secondary" : weekly.id,
                usedPercent: 100,
                resetsAt: at("14:00"),
              },
            ],
            ProviderDriverKind.make(driver),
          ),
        ],
        now,
      )[0]!.windows;
      expect(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(ua)),
        restoresPercent: restore,
      });
    },
  );

  it("excludes weekly-blocked sessions without mutating inputs, merges /usage-limits sources, and gates command coverage", () => {
    const blocked = makeAccount("blocked", [
      window,
      { ...weekly, usedPercent: 100 },
      { ...weekly, id: "seven_day_fable", usedPercent: 20 },
    ]);
    const accounts = [
      blocked,
      makeAccount("avail", [
        { ...window, usedPercent: 20 },
        { ...weekly, usedPercent: 99 },
        { ...weekly, id: "seven_day_fable", usedPercent: 40 },
      ]),
      { ...blocked, key: "cursor", driver: ProviderDriverKind.make("cursor") },
    ];
    const snapshot = structuredClone(accounts);
    expect(
      collectLimitPools(accounts, now).map((p) => p.windows.map((r) => r.remainingPercent)),
    ).toEqual([
      [40, 1, 70],
      [60, 0, 80],
    ]);
    expect(accounts).toEqual(snapshot);

    const limits = { checkedAt, windows: [window] };
    const selected = provider({
      usageLimits: limits,
      auth: { status: "authenticated", email: "same@example.com" },
    });
    const sources = [
      {
        ...source,
        label: "Accounts",
        origin: "http://hub:8317",
        accounts: [
          {
            id: "duplicate",
            driver: codex,
            email: "SAME@example.com",
            usageLimits: {
              ...limits,
              resetCredits: { availableCount: 2, nextCreditId: "dup-credit" },
            },
          },
          {
            id: "oss",
            driver: codex,
            plan: "Codex OSS",
            usageLimits: {
              ...limits,
              resetCredits: { availableCount: 2, nextCreditId: "oss-credit" },
            },
          },
          { id: "other", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
        ],
      },
    ];
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [
        selected,
        provider({
          instanceId: ProviderInstanceId.make("codex-work"),
          displayName: "Work",
          usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
        }),
      ],
      sources,
      now,
    );
    expect(report?.accounts.map((a) => a.id)).toEqual(["codex", "codex-work", "hub:oss"]);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "dup-credit",
    });
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
        (a) => a.id,
      ),
    ).toEqual(["hub:duplicate", "hub:oss"]);
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ usageLimits: { ...limits, unavailable: { reason: "probeFailed" } } })],
        sources,
        now,
      )?.accounts.map((a) => a.id),
    ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ enabled: false, usageLimits: limits })],
        [],
        now,
      ),
    ).toBeNull();

    const withWs = provider({
      workspaceSnapshots: [{ cwd: "/tmp/project", checkedAt, slashCommands: [], skills: [] }],
    });
    const [supported] = withUsageLimitsCommands([withWs], sources);
    expect([
      supported?.slashCommands.map((c) => c.name),
      supported?.workspaceSnapshots?.[0]?.slashCommands.map((c) => c.name),
    ]).toEqual([["usage-limits"], ["usage-limits"]]);
    expect(withUsageLimitsCommands([withWs], [])[0]?.slashCommands).toEqual([]);
    expect(
      withUsageLimitsCommands(
        [provider({ slashCommands: [{ name: "usage-limits", description: "Own" }] })],
        [],
      )[0]?.slashCommands,
    ).toEqual([{ name: "usage-limits", description: "Own" }]);

    const a = [
      {
        ...source,
        accounts: [{ id: "a", driver: codex, usageLimits: { checkedAt, windows: [] } }],
      },
    ];
    const b = [
      {
        ...source,
        accounts: [{ id: "a", driver: codex, usageLimits: { checkedAt: freshAt, windows: [] } }],
      },
    ];
    expect(sameUsageLimitCommandCoverage(a, b)).toBe(true);
    expect(sameUsageLimitCommandCoverage(a, [{ ...source, accounts: [] }])).toBe(false);
  });
});
