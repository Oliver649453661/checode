import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@cheche/contracts";

import {
  acpMcpContext,
  acpUnnamedTextEndsInsideCode,
  pruneCompletedAgentTerminals,
  retainSessionPlanState,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/che", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/che",
      env: expect.arrayContaining([
        { name: "Che_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "Che_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("ACP memory retention bounds", () => {
  it("caps completed agent terminals at 256 while preserving all running terminals", () => {
    const terminals = new Map<string, { readonly exitStatus?: { readonly exitCode: number } }>();
    for (let index = 0; index < 300; index += 1) {
      terminals.set(`done-${index}`, { exitStatus: { exitCode: 0 } });
    }
    for (let index = 0; index < 10; index += 1) {
      terminals.set(`running-${index}`, {});
    }
    pruneCompletedAgentTerminals(terminals);
    expect(terminals.size).toBe(266);
    expect(terminals.has("done-0")).toBe(false);
    expect(terminals.has("done-43")).toBe(false);
    expect(terminals.has("done-44")).toBe(true);
    expect(terminals.has("done-299")).toBe(true);
    for (let index = 0; index < 10; index += 1) {
      expect(terminals.has(`running-${index}`)).toBe(true);
    }
  });

  it("evicts oldest session plans via LRU beyond the session cap", () => {
    const plansBySessionId = new Map<string, Map<string, string>>();
    for (let index = 0; index < 80; index += 1) {
      retainSessionPlanState(plansBySessionId, `session-${index}`, new Map([[`p-${index}`, "ok"]]));
    }
    expect(plansBySessionId.size).toBe(64);
    expect(plansBySessionId.has("session-0")).toBe(false);
    expect(plansBySessionId.has("session-15")).toBe(false);
    expect(plansBySessionId.has("session-16")).toBe(true);
    expect(plansBySessionId.has("session-79")).toBe(true);
  });
});
