import { expect, it } from "vite-plus/test";
import { ProjectId, ProviderInstanceId } from "@cheche/contracts";
import { finishFanoutDraft, reserveFanoutDraft } from "./fanoutDraft";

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
  finishFanoutDraft("retry-fixture", original.group.groupId);
  const next = await request("first", selections);
  expect(next.group.groupId).not.toBe(original.group.groupId);
  expect(next.group.members[1]!.threadId).not.toBe(original.group.members[1]!.threadId);
  const edited = await request("changed review content", selections);
  expect(edited.group.groupId).not.toBe(next.group.groupId);
  finishFanoutDraft("retry-fixture", edited.group.groupId);
});
