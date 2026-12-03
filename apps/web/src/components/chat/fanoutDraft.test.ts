import { expect, it, vi } from "vite-plus/test";
import { ProjectId, ProviderInstanceId } from "@cheche/contracts";
import { createMemoryStorage } from "../../lib/storage";
import { confirmFanoutStarts, reserveFanoutDraft } from "./fanoutDraft";

it("keeps retries in the current tab when shared browser locks are denied", async () => {
  const shared = createMemoryStorage();
  const session = createMemoryStorage();
  vi.stubGlobal("localStorage", shared);
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal("navigator", {
    locks: { request: () => Promise.reject(new DOMException("Locks disabled", "SecurityError")) },
  });
  try {
    const route = "no-shared-lock";
    const input = [
      route,
      "prompt",
      ProjectId.make("repo"),
      "main",
      [{ instanceId: ProviderInstanceId.make("codex"), model: "a" }],
      "now",
    ] as const;
    const draft = await reserveFanoutDraft(...input);
    const key = `che:fanout-draft:${route}:${draft.signature}`;
    expect(shared.getItem(key)).toBeNull();
    expect(session.getItem(key)).toBeTruthy();
    vi.resetModules();
    const reloaded = await import("./fanoutDraft");
    expect(await reloaded.reserveFanoutDraft(...input)).toEqual(draft);
    await reloaded.confirmFanoutStarts(route, draft, [draft.group.members[0]!.threadId]);
    expect(session.getItem(key)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reuses the original member for a partial retry and allocates a fresh group after completion", async () => {
  const project = ProjectId.make("repo");
  const selections = ["a", "b"].map((model) => ({
    model,
    instanceId: ProviderInstanceId.make("codex"),
  }));
  const request = (content: string, models: typeof selections) =>
    reserveFanoutDraft("retry-fixture", content, project, "main", models, "2026-12-02T00:00:00Z");
  const original = await request("first", selections);
  const retry = await request("first", selections.slice(1));
  expect(retry.group).toEqual(original.group);
  await confirmFanoutStarts(
    "retry-fixture",
    original,
    original.group.members.map((m) => m.threadId),
  );
  const next = await request("first", selections);
  expect(next.group.groupId).not.toBe(original.group.groupId);
  expect(next.group.members[1]!.threadId).not.toBe(original.group.members[1]!.threadId);
  const edited = await request("changed review content", selections);
  expect(edited.group.groupId).not.toBe(next.group.groupId);
  await confirmFanoutStarts(
    "retry-fixture",
    edited,
    edited.group.members.map((m) => m.threadId),
  );
});

it("reopens a partial group in a second window, and ignores a late completion of the old group", async () => {
  const shared = createMemoryStorage();
  const selections = ["first", "retry", "last"].map((model) => ({
    model,
    instanceId: ProviderInstanceId.make("codex"),
  }));
  const route = "machine-a:cross-window";
  const args = [ProjectId.make("repo"), "main"] as const;
  vi.stubGlobal("localStorage", shared);
  vi.stubGlobal("sessionStorage", createMemoryStorage());
  try {
    const original = await reserveFanoutDraft(
      route,
      "private prompt",
      ...args,
      selections,
      "first send",
    );
    vi.resetModules();
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    const second = await import("./fanoutDraft");
    await confirmFanoutStarts(route, original, [original.group.members[0]!.threadId]);
    const retry = await second.reserveFanoutDraft(
      route,
      "private prompt",
      ...args,
      selections.slice(1, 2),
      "retry",
    );
    expect(retry.group).toEqual(original.group);
    const saved = shared.getItem(`che:fanout-draft:${route}:${original.signature}`);
    expect(saved).toBeTypeOf("string");
    expect(saved).not.toContain("private prompt");
    await second.confirmFanoutStarts(route, retry, [retry.group.members[1]!.threadId]);
    const edited = await second.reserveFanoutDraft(
      route,
      "new prompt",
      ...args,
      selections,
      "new send",
    );
    const last = await second.reserveFanoutDraft(
      route,
      "private prompt",
      ...args,
      selections.slice(2),
      "last retry",
    );
    expect(last.group).toEqual(original.group);
    await confirmFanoutStarts(route, last, [last.group.members[2]!.threadId]);
    vi.resetModules();
    const reloaded = await import("./fanoutDraft");
    expect(
      await reloaded.reserveFanoutDraft(route, "new prompt", ...args, selections, "again"),
    ).toEqual(edited);
    await reloaded.confirmFanoutStarts(
      route,
      edited,
      edited.group.members.map((m) => m.threadId),
    );
    expect(
      (await second.reserveFanoutDraft(route, "new prompt", ...args, selections, "fresh")).group
        .groupId,
    ).not.toBe(edited.group.groupId);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("migrates an earlier tab's reservation, preserving its thread IDs and model options", async () => {
  const project = ProjectId.make("legacy-project");
  const selection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "a",
    options: [
      { id: "fastMode", value: false },
      { id: "effort", value: "high" },
    ],
  };
  const shared = createMemoryStorage();
  const session = createMemoryStorage();
  vi.stubGlobal("localStorage", shared);
  vi.stubGlobal("sessionStorage", session);
  try {
    const route = "legacy-route";
    const key = `che:fanout-draft:${route}`;
    const original = await reserveFanoutDraft(
      route,
      "prompt",
      project,
      "main",
      [selection],
      "original",
    );
    shared.removeItem(`${key}:${original.signature}`);
    session.setItem(key, JSON.stringify(original));
    const restored = await reserveFanoutDraft(
      route,
      "prompt",
      project,
      "main",
      [{ ...selection, options: [...selection.options].reverse() }],
      "retry",
    );
    expect(restored).toEqual(original);
    expect(session.getItem(key)).toBeNull();
    expect(shared.getItem(`${key}:${original.signature}`)).toBeTruthy();
    await confirmFanoutStarts(route, restored, [restored.group.members[0]!.threadId]);
  } finally {
    vi.unstubAllGlobals();
  }
});
