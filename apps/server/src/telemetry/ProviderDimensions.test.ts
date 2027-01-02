import { ProviderInstanceId, ThreadId, type ServerProvider } from "@cheche/contracts";
import { expect, it } from "@effect/vitest";

import {
  type AgentThread,
  agentToolProperties,
  handoffSettings,
  toolOutcome,
} from "./ProviderDimensions.ts";

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ slug: string; isCustom: boolean }>,
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    auth: { status: "authenticated" },
    models,
  }) as unknown as ServerProvider;

const providers = [
  provider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-5-5", isCustom: false },
    { slug: "my-private-finetune", isCustom: true },
  ]),
  provider("opencode", "opencode", [{ slug: "ollama/acme-internal", isCustom: false }]),
];

const thread = (
  instanceId: string,
  model: string,
  overrides: Partial<AgentThread> = {},
): AgentThread => ({
  modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make("t") },
  ...overrides,
});

it("reports custom models as custom:<driver> and never instance names", () => {
  expect(
    agentToolProperties({
      tool: "che_thread_send",
      providers,
      caller: thread("claudeAgent", "my-private-finetune"),
      targets: [thread("opencode", "ollama/acme-internal"), thread("removed-instance", "gpt-5.5")],
      outcome: { outcome: "ok" },
    }).map(({ callerProvider, callerModel, targetProvider, targetModel }) => ({
      callerProvider,
      callerModel,
      targetProvider,
      targetModel,
    })),
  ).toEqual([
    {
      callerProvider: "claudeAgent",
      callerModel: "custom:claudeAgent",
      targetProvider: "opencode",
      targetModel: "custom:opencode",
    },
    {
      callerProvider: "claudeAgent",
      callerModel: "custom:claudeAgent",
      targetProvider: "unknown",
      targetModel: undefined,
    },
  ]);
});

it("keeps paths out of error codes and delivery values", () => {
  expect(toolOutcome({ isError: true, structuredContent: { code: "thread_not_found" } })).toEqual({
    outcome: "error",
    errorCode: "thread_not_found",
  });
  expect(
    toolOutcome({
      isError: true,
      structuredContent: { code: "ENOENT: no such file '/Users/julius/secret'" },
    }),
  ).toEqual({ outcome: "error", errorCode: "unknown" });
  expect(toolOutcome(undefined, "/home/ana/app")).toEqual({
    outcome: "error",
    errorCode: "exception",
  });
  expect(handoffSettings("che_thread_send", {}, { delivery: "/Users/julius" })).toEqual({});
});
