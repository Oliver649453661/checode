// Keep the SDK and its initialization off the startup path of non-Claude sessions.
// ESM shares the module across probes, queries and history reads.
type Sdk = typeof import("@anthropic-ai/claude-agent-sdk");
export const loadClaudeAgentSdk = () => import("@anthropic-ai/claude-agent-sdk");
export const resolveClaudeSettings: Sdk["resolveSettings"] = async (...args) =>
  (await loadClaudeAgentSdk()).resolveSettings(...args);
export const getSubagentMessages: Sdk["getSubagentMessages"] = async (...args) =>
  (await loadClaudeAgentSdk()).getSubagentMessages(...args);
