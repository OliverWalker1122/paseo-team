/**
 * Server-side Paseo client type aliases derived from `@getpaseo/plugin/server`.
 *
 * Paseo 0.23+ resolves every import reachable from plugin entries during build,
 * including type-only imports. `@getpaseo/client` is a devDependency and is not
 * present in clean directory, Git, or registry installations without
 * `node_modules`, so plugin sources must derive these types from the SDK.
 */
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHandlerContext["paseo"];
export type PaseoAgent = Exclude<
  Parameters<PaseoApi["agents"]["ref"]>[0],
  string
>;
export type PaseoAgentConfig = Parameters<
  PaseoApi["agents"]["create"]
>[0]["config"];
export type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type PaseoProviderUsageResult = Awaited<
  ReturnType<PaseoApi["providers"]["listUsage"]>
>;
