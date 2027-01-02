import { suggestMcpServerName, type AgentMcpServer, type McpServerConfig } from "@cheche/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isAgentMcpServerInChe } from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (name: string): AgentMcpServer => ({
  name,
  transport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInChe", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["che-code", new Set(["che-code-2"])],
      ["Che Code 2", new Set(["che-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInChe(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInChe(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });

  it("matches HTTP header names case-insensitively but only once", () => {
    const header = { name: "X-Test", value: "${VALUE}", sensitive: false };
    const server = {
      ...agentServer("test"),
      transport: { ...transport, headers: [header, header] },
    };
    const config = (name: string) => ({
      test: { ...saved, transport: { ...transport, headers: [header, { ...header, name }] } },
    });
    expect(isAgentMcpServerInChe(server, config("x-test"))).toBe(true);
    expect(isAgentMcpServerInChe(server, config("other"))).toBe(false);
  });
});
