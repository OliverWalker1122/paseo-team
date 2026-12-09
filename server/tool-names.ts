import type { UiLanguage } from "../shared/i18n.ts";

export type PaseoTeamToolLeaf =
  | "paseo_team_dispatch"
  | "paseo_team_roster"
  | "respond_to_permission"
  | "get_agent_activity"
  | "create_agent"
  | "send_agent_prompt";

export function normalizeProviderId(provider?: string | null): string {
  if (!provider) return "";
  const trimmed = provider.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed.split("/")[0] ?? trimmed;
}

/**
 * Formats a Paseo MCP / plugin tool name the way the target provider actually
 * exposes it to the model:
 * - `antigravity`: `mcp_paseo_<tool>` (eager) or `call_mcp_tool(ServerName="paseo", ToolName="<tool>")` (lazy)
 * - `claude` / `codex`: `mcp__paseo__<tool>`
 * - unspecified / other providers: bare `<tool>`
 */
export function formatPaseoToolName(
  tool: PaseoTeamToolLeaf,
  provider?: string | null,
): string {
  const prov = normalizeProviderId(provider);
  if (prov === "antigravity") {
    return `mcp_paseo_${tool}`;
  }
  if (prov === "claude" || prov === "codex") {
    return `mcp__paseo__${tool}`;
  }
  return tool;
}

/**
 * Concise provider-specific invocation note for Antigravity, where Paseo MCP
 * tools may be exposed either eagerly (`mcp_paseo_<tool>`) or lazily via
 * `call_mcp_tool`. Returns empty string for other providers.
 */
export function formatProviderToolAliasNote(
  tool: PaseoTeamToolLeaf,
  provider?: string | null,
  lang: UiLanguage = "en",
): string {
  if (normalizeProviderId(provider) !== "antigravity") return "";
  return lang === "zh"
    ? `（若当前为懒加载 MCP，请通过 \`call_mcp_tool\` 传 \`ServerName="paseo", ToolName="${tool}"\` 调用）`
    : ` (if Paseo MCP tools are lazy-loaded, invoke via \`call_mcp_tool\` with \`ServerName="paseo", ToolName="${tool}"\`)`;
}
