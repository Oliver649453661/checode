import {
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpServerConfig,
  type McpServerTransport,
} from "@cheche/contracts";

export {
  classifyMcpServerGroup,
  configOf,
  formatAgentSourcesCompact,
  gatewayOffImpact,
  groupMcpServers,
  mcpServerNote,
  type GroupedMcpServers,
  type McpServerGroup,
  type McpServerNote,
  type McpServerNoteKind,
  type McpServerNoteTone,
} from "@cheche/client-runtime/tools-settings";

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

// Arguments compare one by one: `["a b"]` and `["a", "b"]` show the same command line.
function sameAddress(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type === "http" || saved.type === "http") {
    return found.type === "http" && saved.type === "http" && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

// Variables or headers match by name, and `${NAME}` references by value too; a written value
// is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const ours = variablesOf(saved);
  const theirs = variablesOf(found);
  return (
    ours.length === theirs.length &&
    theirs.every((variable) =>
      ours.some(
        (own) => own.name === variable.name && (variable.sensitive || own.value === variable.value),
      ),
    )
  );
}

/**
 * Added when Che has the server at the same address and variables under the agent's name, or the
 * `-<n>` name an import picks when that one is taken; a different server sharing the name is still
 * offered.
 */
export function isAgentMcpServerInChe(
  server: AgentMcpServer,
  configs: Readonly<Record<string, McpServerConfig>>,
): boolean {
  const transport = server.transport;
  if (transport === undefined) return false;
  const base = suggestMcpServerName(server.name, new Set());
  return Object.entries(configs).some(
    ([name, config]) =>
      (name === base ||
        (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)))) &&
      sameAddress(transport, config.transport) &&
      sameVariables(transport, config.transport),
  );
}

export function sortAgentMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<AgentMcpServer> {
  const rank = (server: AgentMcpServer) => {
    if (server.transport === undefined) return 2;
    return isAgentMcpServerInChe(server, configs) ? 1 : 0;
  };
  return servers.toSorted(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}

/** Full origin details for hover/focus tooltips, including full project folders and config files. */
export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const line =
      source.project === undefined
        ? `${source.agent} (${source.file})`
        : `${source.agent} · ${source.project} (${source.file})`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}
