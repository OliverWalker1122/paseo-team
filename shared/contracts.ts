import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const TEAM_ENABLED_METADATA_KEY = "paseo-team.enabled";
export const TEAM_SUBAGENT_METADATA_KEY = "paseo-team.subagent";
export const TEAM_DISPATCHED_METADATA_KEY = "paseo-team.dispatchedByPlugin";
export const TEAM_LAUNCH_MODE_METADATA_KEY = "paseo-team.launchMode";
export const TEAM_ROLE_LABEL_KEY = "paseo-team.role";
export const TEAM_SLOT_LABEL_KEY = "paseo-team.slot";
export const TEAM_SCOPE_LABEL_KEY = "paseo-team.scope";
export const TEAM_GROUP_LABEL_KEY = "paseo-team.group";
/** Persisted metadata override updated when an existing subagent is reused into a new group ("" clears stale label). */
export const TEAM_ACTIVE_GROUP_METADATA_KEY = "paseo-team.activeGroup";
/** Persisted metadata override updated when an existing subagent is reused with a new scope label. */
export const TEAM_ACTIVE_SCOPE_METADATA_KEY = "paseo-team.activeScope";
/** Read-only fallback for historical agents created before `paseo-team.group`. */
export const LEGACY_TEAM_WAVE_LABEL_KEY = "paseo-team.wave";

export function readTeamGroupLabel(
  labels?: Readonly<Record<string, string>> | null,
): string | null {
  if (!labels) return null;
  const current = labels[TEAM_GROUP_LABEL_KEY];
  if (typeof current === "string" && current.trim()) return current.trim();
  const legacy = labels[LEGACY_TEAM_WAVE_LABEL_KEY];
  if (typeof legacy === "string" && legacy.trim()) return legacy.trim();
  return null;
}

export function readTeamGroupId(
  labels?: Readonly<Record<string, string>> | null,
  metadata?: Readonly<Record<string, unknown>> | null,
): string | null {
  if (
    metadata &&
    typeof metadata[TEAM_ACTIVE_GROUP_METADATA_KEY] === "string"
  ) {
    const active = (metadata[TEAM_ACTIVE_GROUP_METADATA_KEY] as string).trim();
    return active || null;
  }
  return readTeamGroupLabel(labels);
}

export function readTeamScopeLabel(
  labels?: Readonly<Record<string, string>> | null,
  metadata?: Readonly<Record<string, unknown>> | null,
): string | null {
  if (
    metadata &&
    typeof metadata[TEAM_ACTIVE_SCOPE_METADATA_KEY] === "string"
  ) {
    const active = (metadata[TEAM_ACTIVE_SCOPE_METADATA_KEY] as string).trim();
    return active || null;
  }
  const raw = labels?.[TEAM_SCOPE_LABEL_KEY];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}
export const TEAM_HANDOFF_GROUP_METADATA_KEY = "paseo-team.handoffGroup";
export const TEAM_HANDOFF_FROM_METADATA_KEY = "paseo-team.handoffFrom";
export const TEAM_HANDOFF_TO_METADATA_KEY = "paseo-team.handoffTo";
export const TEAM_HANDOFF_COUNT_METADATA_KEY = "paseo-team.handoffCount";
export const TEAM_HANDOFF_REASON_METADATA_KEY = "paseo-team.handoffReason";
export const TEAM_DIRECTIVES_METADATA_KEY = "paseo-team.directives";
export const COORDINATOR_HANDOFF_TIMELINE_KIND = "team-coordinator-handoff";
export const COORDINATOR_COMPACT_TIMELINE_KIND = "team-coordinator-compact";

export function hasTeamSlashPrefix(prompt: string): boolean {
  return /^\s*\/paseo-team(?:\s|$)/i.test(prompt);
}

export function addTeamSlashPrefix(prompt: string): string {
  if (hasTeamSlashPrefix(prompt)) return prompt;
  const trimmed = prompt.trimStart();
  return trimmed ? `/paseo-team ${trimmed}` : "/paseo-team ";
}

export function stripTeamSlashPrefix(prompt: string): string {
  return prompt.replace(/^\s*\/paseo-team(?:[ \t]+|\r?\n|$)/i, "");
}

export const UiLanguageSchema = z.enum(["en", "zh"]);

export const FOCUS_MAX_LENGTH = 2000;
export const FocusSchema = z
  .string()
  .regex(
    /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]*$/,
  )
  .transform((text) => text.replace(/\r\n?/g, "\n").trim())
  // Count UTF-16 units, including both halves of a surrogate pair.
  .refine((text) => text.length <= FOCUS_MAX_LENGTH)
  .transform((text) => text || undefined)
  .optional();

// Keep only the selected service_tier (string) or fast_mode (boolean).
// An absent speed inherits the host default, including when Fast is on there.
export const SpeedSchema = z.union([z.string().trim().min(1), z.boolean()]);

export const BaseRoleModelSpecSchema = z.object({
  model: z.string().min(1),
  thinking: z.string().min(1).optional(),
  speed: SpeedSchema.optional(),
  mode: z.string().min(1).optional(),
});

export const RoleModelSpecSchema = BaseRoleModelSpecSchema.extend({
  focus: FocusSchema,
  fallbacks: z.array(BaseRoleModelSpecSchema).optional(),
});

export const TeamPresetSchema = z.object({
  coordinatorFocus: FocusSchema,
  developer: RoleModelSpecSchema,
  devops: RoleModelSpecSchema.optional(),
  expert: RoleModelSpecSchema,
  codeReviewers: z.array(RoleModelSpecSchema),
  separatePlanReviewers: z.boolean().optional(),
  planReviewers: z.array(RoleModelSpecSchema),
  description: z.string().optional(),
});

export const CoordinatorFailoverStrategySchema = z.enum([
  "off",
  "handoff",
  "wait_reset",
  "handoff_then_wait",
]);

export const CoordinatorFailoverConfigSchema = z.object({
  strategy: CoordinatorFailoverStrategySchema,
  fallbacks: z.array(BaseRoleModelSpecSchema),
  maxHandoffs: z.number().int().min(1).max(10).optional(),
  triggerOnOverload: z.boolean().optional(),
  continuePrompt: z.string().optional(),
});

export const CoordinatorAutoCompactScopeSchema = z.enum(["antigravity", "all"]);

export const PaseoTeamConfigSchema = z.object({
  schemaVersion: z.literal(5),
  teams: z.record(z.string(), TeamPresetSchema),
  default: z.string().nullable(),
  projects: z.record(z.string(), z.string()),
  coordinatorFailover: CoordinatorFailoverConfigSchema.optional(),
  coordinatorAutoCompactTokens: z
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .optional(),
  coordinatorAutoCompactScope: CoordinatorAutoCompactScopeSchema.optional(),
});

export const ProviderThinkingChoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
});

export const ProviderModelOptionSchema = z.object({
  id: z.string(),
  fullId: z.string(),
  label: z.string(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.array(ProviderThinkingChoiceSchema),
  defaultThinkingId: z.string().optional(),
});

export const ProviderModeChoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

export const ProviderCatalogItemSchema = z.object({
  provider: z.string(),
  label: z.string(),
  ready: z.boolean(),
  modes: z.array(z.string()),
  modeOptions: z.array(ProviderModeChoiceSchema).optional(),
  defaultModeId: z.string().optional(),
  models: z.array(ProviderModelOptionSchema),
});

export const ConfigBundleSchema = z.object({
  config: PaseoTeamConfigSchema,
  revision: z.string().optional(),
  effectiveTeamName: z.string().nullable(),
  providers: z.array(ProviderCatalogItemSchema),
});

export const AgentRoleSchema = z.enum([
  "coordinator",
  "expert",
  "plan-reviewer",
  "developer",
  "devops",
  "code-reviewer",
  "subagent",
]);

export const LiveAgentStatusSchema = z.enum([
  "initializing",
  "running",
  "awaiting_permission",
  "idle",
  "error",
  "closed",
]);

export const GraphNodeSchema = z.object({
  agentId: z.string(),
  parentAgentId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  role: AgentRoleSchema,
  label: z.string(),
  title: z.string(),
  modelBadge: z.string(),
  scopeLabel: z.string().optional(),
  status: LiveAgentStatusSchema,
  handedOffTo: z.string().optional(),
  handedOffFrom: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const GraphLayerSchema = z.object({
  layerId: z.string(),
  title: z.string(),
  status: z.enum(["running", "awaiting_permission", "error", "idle"]),
  nodes: z.array(GraphNodeSchema),
});

export const CoordinatorRecoveryStateSchema = z.object({
  agentId: z.string(),
  role: AgentRoleSchema.optional(),
  phase: z.enum([
    "waiting_reset",
    "checking",
    "resuming",
    "handing_off",
    "handed_off",
    "cooldown_exhausted",
  ]),
  strategy: CoordinatorFailoverStrategySchema,
  reason: z.string(),
  resetsAt: z.string().nullable().optional(),
  nextCheckAt: z.string().nullable().optional(),
  usedPct: z.number().nullable().optional(),
  targetAgentId: z.string().nullable().optional(),
  targetModel: z.string().nullable().optional(),
  handoffCount: z.number().int().optional(),
  updatedAt: z.string(),
});

export const CoordinatorHandoffTimelineDataSchema = z.object({
  direction: z.enum(["from", "to"]),
  role: AgentRoleSchema.optional(),
  fromAgentId: z.string(),
  toAgentId: z.string(),
  fromModel: z.string(),
  toModel: z.string(),
  reason: z.enum(["quota", "overload", "manual", "fresh"]),
  reasonDetail: z.string().optional(),
  preservedSubagents: z.array(
    z.object({
      agentId: z.string(),
      role: AgentRoleSchema,
      status: LiveAgentStatusSchema,
      title: z.string(),
    }),
  ),
  handoffCount: z.number().int(),
  workspaceId: z.string().optional(),
  at: z.string(),
});

export const CoordinatorCompactTimelineDataSchema = z.object({
  trigger: z.enum(["auto", "manual", "provider"]),
  provider: z.string().optional(),
  model: z.string().optional(),
  teamName: z.string().optional(),
  preservedSubagentCount: z.number().int().min(0),
  preCompactTokens: z.number().int().min(0).optional(),
  thresholdTokens: z.number().int().min(0).optional(),
  meterRefreshPending: z.boolean().optional(),
  at: z.string(),
});

export const AgentTreeSnapshotSchema = z.object({
  archived: z.boolean().optional(),
  archivedAt: z.string().nullable().optional(),
  rootAgentId: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string(),
  cwd: z.string(),
  isTeamChat: z.boolean(),
  totalAgents: z.number(),
  runningCount: z.number(),
  attentionCount: z.number(),
  layers: z.array(GraphLayerSchema),
  recovery: CoordinatorRecoveryStateSchema.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const ConversationGraphPayloadSchema = z.object({
  workspaceId: z.string().nullable().optional(),
  viewerAgentId: z.string().nullable(),
  rootAgentId: z.string().nullable(),
  tree: AgentTreeSnapshotSchema.nullable(),
});

export type BaseRoleModelSpecDto = z.infer<typeof BaseRoleModelSpecSchema>;
export type RoleModelSpecDto = z.infer<typeof RoleModelSpecSchema>;
export type TeamPresetDto = z.infer<typeof TeamPresetSchema>;
export type CoordinatorFailoverStrategyDto = z.infer<
  typeof CoordinatorFailoverStrategySchema
>;
export type CoordinatorFailoverConfigDto = z.infer<
  typeof CoordinatorFailoverConfigSchema
>;
export type PaseoTeamConfigDto = z.infer<typeof PaseoTeamConfigSchema>;
export type ProviderCatalogItemDto = z.infer<typeof ProviderCatalogItemSchema>;
export type ProviderModeChoiceDto = z.infer<typeof ProviderModeChoiceSchema>;
export type ProviderModelOptionDto = z.infer<typeof ProviderModelOptionSchema>;
export type ConfigBundleDto = z.infer<typeof ConfigBundleSchema>;
export type AgentRoleDto = z.infer<typeof AgentRoleSchema>;
export type LiveAgentStatusDto = z.infer<typeof LiveAgentStatusSchema>;
export type GraphNodeDto = z.infer<typeof GraphNodeSchema>;
export type GraphLayerDto = z.infer<typeof GraphLayerSchema>;
export type CoordinatorRecoveryStateDto = z.infer<
  typeof CoordinatorRecoveryStateSchema
>;
export type CoordinatorHandoffTimelineDataDto = z.infer<
  typeof CoordinatorHandoffTimelineDataSchema
>;
export type CoordinatorCompactTimelineDataDto = z.infer<
  typeof CoordinatorCompactTimelineDataSchema
>;
export type AgentTreeSnapshotDto = z.infer<typeof AgentTreeSnapshotSchema>;
export type ConversationGraphPayloadDto = z.infer<
  typeof ConversationGraphPayloadSchema
>;

export const DAEMON_PERMISSIONS = [
  "daemon.read",
  "daemon.manage",
  "tunnel.manage",
  "access.manage",
  "workspace.read",
  "workspace.write",
  "workspace.manage",
  "automation.manage",
  "hub.execute",
] as const;

export type DaemonPermission = (typeof DAEMON_PERMISSIONS)[number];

/**
 * Wraps `defineRpc` / `defineSubscription` to attach Paseo 0.23+ `permissions`
 * while keeping `@getpaseo/plugin@0.17.3` type compatibility (`0.17.3` spreads
 * extra fields at runtime; `0.23.0+` validates and enforces `permissions`).
 */
function defineTeamRpc<
  InputSchema extends z.ZodType,
  OutputSchema extends z.ZodType,
>(definition: {
  name: string;
  permissions: readonly DaemonPermission[];
  input: InputSchema;
  output: OutputSchema;
}) {
  return defineRpc(
    definition as Parameters<typeof defineRpc<InputSchema, OutputSchema>>[0],
  ) as ReturnType<typeof defineRpc<InputSchema, OutputSchema>> & {
    readonly permissions: readonly DaemonPermission[];
  };
}

function defineTeamSubscription<
  InputSchema extends z.ZodType,
  EventSchema extends z.ZodType,
>(definition: {
  name: string;
  permissions: readonly DaemonPermission[];
  input: InputSchema;
  event: EventSchema;
}) {
  return defineSubscription(
    definition as Parameters<
      typeof defineSubscription<InputSchema, EventSchema>
    >[0],
  ) as ReturnType<typeof defineSubscription<InputSchema, EventSchema>> & {
    readonly permissions: readonly DaemonPermission[];
  };
}

export const getConfigBundleRpc = defineTeamRpc({
  name: "paseo_team.config.get",
  permissions: ["daemon.read", "workspace.read"],
  input: z.object({
    cwd: z.string().optional(),
  }),
  output: ConfigBundleSchema,
});

export const saveConfigRpc = defineTeamRpc({
  name: "paseo_team.config.save",
  permissions: ["daemon.manage"],
  input: z.object({
    config: PaseoTeamConfigSchema,
    expectedRevision: z.string().optional(),
    cwd: z.string().optional(),
  }),
  output: ConfigBundleSchema,
});

export const startTeamTaskRpc = defineTeamRpc({
  name: "paseo_team.start",
  permissions: ["workspace.write"],
  input: z.object({
    cwd: z.string().min(1),
    workspaceId: z.string().optional(),
    agentId: z.string().min(1),
    rawArgs: z.string().min(1),
    language: UiLanguageSchema.optional(),
  }),
  output: z.object({
    coordinatorAgentId: z.string(),
    teamName: z.string(),
    message: z.string(),
  }),
});

export const setConversationPresetRpc = defineTeamRpc({
  name: "paseo_team.conversation.set_preset",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: z.string().min(1),
    cwd: z.string().optional(),
    preset: z.string().nullable().optional(),
    language: UiLanguageSchema.optional(),
  }),
  output: z.object({
    agentId: z.string(),
    effectiveTeamName: z.string(),
    overrideTeamName: z.string().nullable(),
    unsetRoles: z.array(z.string()),
  }),
});

export const handoffCoordinatorRpc = defineTeamRpc({
  name: "paseo_team.coordinator.handoff",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: z.string().min(1),
    targetModel: z.string().min(1).optional(),
    language: UiLanguageSchema.optional(),
  }),
  output: z.object({
    fromAgentId: z.string(),
    toAgentId: z.string(),
    toModel: z.string(),
    preservedSubagentCount: z.number().int(),
    message: z.string(),
  }),
});

export const relayCoordinatorRpc = defineTeamRpc({
  name: "paseo_team.coordinator.relay",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: z.string().min(1),
    targetModel: z.string().min(1).optional(),
    targetModeId: z.string().min(1).optional(),
    targetThinkingOptionId: z.string().min(1).optional(),
    language: UiLanguageSchema.optional(),
  }),
  output: z.object({
    fromAgentId: z.string(),
    status: z.enum(["started"]),
    message: z.string(),
  }),
});

export const controlCoordinatorRecoveryRpc = defineTeamRpc({
  name: "paseo_team.coordinator.recovery.control",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: z.string().min(1),
    action: z.enum(["cancel", "resume_now", "handoff_now"]),
    language: UiLanguageSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    newAgentId: z.string().optional(),
    message: z.string(),
  }),
});

export const watchConversationGraphSubscription = defineTeamSubscription({
  name: "paseo_team.conversation.watch",
  permissions: ["workspace.read"],
  input: z.object({
    agentId: z.string().optional(),
    workspaceId: z.string().optional(),
    language: UiLanguageSchema.optional(),
  }),
  event: ConversationGraphPayloadSchema.extend({
    timestamp: z.string(),
  }),
});

export const watchActiveTreesSubscription = defineTeamSubscription({
  name: "paseo_team.trees.watch",
  permissions: ["workspace.read"],
  input: z.object({
    language: UiLanguageSchema.optional(),
  }),
  event: z.object({
    trees: z.array(AgentTreeSnapshotSchema),
    timestamp: z.string(),
  }),
});

export const HISTORY_PAGE_DEFAULT_LIMIT = 10;
export const HISTORY_PAGE_MAX_LIMIT = 50;
export const HistoryTreesPageSchema = z.object({
  trees: z.array(AgentTreeSnapshotSchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
  truncated: z.boolean(),
});
export type HistoryTreesPageDto = z.infer<typeof HistoryTreesPageSchema>;
export const listHistoryTreesRpc = defineTeamRpc({
  name: "paseo_team.history.list",
  permissions: ["workspace.read"],
  input: z.object({
    language: UiLanguageSchema.optional(),
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(HISTORY_PAGE_MAX_LIMIT).optional(),
  }),
  output: HistoryTreesPageSchema,
});

type HistoryKey = Pick<AgentTreeSnapshotDto, "updatedAt" | "rootAgentId">;
export function compareHistoryTrees(a: HistoryKey, b: HistoryKey) {
  return (
    Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
    (a.rootAgentId < b.rootAgentId ? -1 : a.rootAgentId > b.rootAgentId ? 1 : 0)
  );
}
