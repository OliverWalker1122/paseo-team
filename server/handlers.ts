import { createHash } from "node:crypto";
import type {
  PaseoAgentConfig,
  PaseoAgentHandle,
  PaseoApi,
  PaseoProviderUsageResult,
} from "@getpaseo/client";
import {
  defineAgentTool,
  type AgentToolDefinition,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  canLinkTeamWorkspaces,
  hasTeamSubagentIdentity,
  listWorkspaceAgents,
  readTeamRoleLabel,
} from "../shared/agents.ts";
import {
  compareHistoryTrees,
  HISTORY_PAGE_DEFAULT_LIMIT,
  HISTORY_PAGE_MAX_LIMIT,
  type HistoryTreesPageDto,
  type AgentRoleDto,
  type AgentTreeSnapshotDto,
  type ConfigBundleDto,
  type ConversationGraphPayloadDto,
  type CoordinatorRecoveryStateDto,
  type GraphLayerDto,
  type GraphNodeDto,
  hasTeamSlashPrefix,
  type LiveAgentStatusDto,
  type ProviderCatalogItemDto,
  type ProviderModelOptionDto,
  readTeamGroupId,
  readTeamGroupLabel,
  readTeamScopeLabel,
  TEAM_ACTIVE_GROUP_METADATA_KEY,
  TEAM_ACTIVE_SCOPE_METADATA_KEY,
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_GROUP_LABEL_KEY,
  TEAM_HANDOFF_FROM_METADATA_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_LAUNCH_MODE_METADATA_KEY,
  TEAM_ROLE_LABEL_KEY,
  TEAM_SCOPE_LABEL_KEY,
  TEAM_SLOT_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
} from "../shared/contracts.ts";
import {
  detectPromptLanguage,
  type UiLanguage,
  UI_TEXT,
} from "../shared/i18n.ts";
import {
  AUTO_MODEL,
  type BaseRoleModelSpec,
  configRevision,
  type EffectiveTeamResolution,
  type PaseoTeamConfig,
  loadConfig,
  normalizeCoordinatorFailover,
  resolveEffectiveTeam,
  resolveProjectKey,
  type RoleModelSpec,
  saveConfig,
  type TeamPreset,
} from "./config-store.ts";
import type { StoredRosterSnapshot } from "./delivery.ts";
import {
  buildCoordinatorProtocol,
  buildCoordinatorTeamGuide,
  buildKickoffPrompt,
  buildTeamRosterUpdatedNotice,
  withMemberFocus,
} from "./prompts.ts";
import { type AgentSnapshotLike, isFallbackProviderEligible } from "./quota.ts";
import { formatPaseoToolName, normalizeProviderId } from "./tool-names.ts";

/**
 * Identifies any formal question permission card (`kind === "question"`),
 * whether blocking (sync) or non-blocking (Codex async).
 */
export function isQuestionPermission(permission: unknown): boolean {
  if (!permission || typeof permission !== "object") return false;
  return (permission as Record<string, unknown>).kind === "question";
}

/**
 * Identifies cross-turn interactive permission cards (`question` or `plan`):
 * when still pending after a turn stops, the turn outcome is not final yet
 * (`allow` may advance a new turn; `deny` may leave the subagent quiescent).
 */
export function isPostTurnInteractivePermission(permission: unknown): boolean {
  if (!permission || typeof permission !== "object") return false;
  const kind = (permission as Record<string, unknown>).kind;
  return kind === "question" || kind === "plan";
}

export function extractPendingInteractiveRequestIds(
  pendingPermissions: unknown,
): string[] {
  if (!Array.isArray(pendingPermissions)) return [];
  const ids: string[] = [];
  for (const p of pendingPermissions) {
    if (!isPostTurnInteractivePermission(p)) continue;
    const id = (p as Record<string, unknown>).id;
    if (typeof id === "string" && id.trim()) ids.push(id.trim());
  }
  return ids;
}

/**
 * Returns true when an agent snapshot or live record has an unresolved formal
 * question card (`kind === "question"`).
 */
export function hasPendingQuestion(
  agent:
    | {
        hasPendingQuestion?: boolean;
        pendingPermissions?: unknown[];
      }
    | null
    | undefined,
): boolean {
  if (!agent) return false;
  if (agent.hasPendingQuestion === true) return true;
  return (
    Array.isArray(agent.pendingPermissions) &&
    agent.pendingPermissions.some((p) => isQuestionPermission(p))
  );
}

/**
 * Returns true when an agent snapshot or live record has any unresolved
 * post-turn interactive permission card (`kind === "question"` or `"plan"`).
 */
export function hasPendingPostTurnInteraction(
  agent:
    | {
        hasPendingInteraction?: boolean;
        hasPendingQuestion?: boolean;
        pendingInteractiveIds?: readonly string[];
        pendingPermissions?: unknown[];
      }
    | null
    | undefined,
): boolean {
  if (!agent) return false;
  if (
    agent.hasPendingInteraction === true ||
    agent.hasPendingQuestion === true
  ) {
    return true;
  }
  if (
    Array.isArray(agent.pendingInteractiveIds) &&
    agent.pendingInteractiveIds.length > 0
  ) {
    return true;
  }
  return (
    Array.isArray(agent.pendingPermissions) &&
    agent.pendingPermissions.some((p) => isPostTurnInteractivePermission(p))
  );
}

/**
 * Strictly checks whether an agent is actively executing a turn, unaffected by
 * UI status folding (`status === "awaiting_permission"`) caused by lingering
 * post-turn `question` / `plan` cards on an `idle` subagent.
 */
export function isTurnActivelyExecuting(
  agent:
    | {
        rawStatus?: string;
        status?: string;
        activeTurn?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!agent) return false;
  const st = agent.rawStatus ?? agent.status;
  return Boolean(agent.activeTurn) || st === "running" || st === "initializing";
}

/**
 * Identifies non-blocking asynchronous Codex/Paseo question cards so they do not
 * falsely mask a running subagent as blocked on tool approval.
 */
export function isAsyncQuestionPermission(permission: unknown): boolean {
  if (!permission || typeof permission !== "object") return false;
  const rec = permission as Record<string, unknown>;
  return rec.kind === "question" && rec.name === "request_user_input_async";
}

/**
 * Returns true when an unarchived `closed` agent has persisted session state
 * that Paseo can natively resume via `send()` while keeping its original ID
 * and conversation history. Archived agents are NEVER resumable.
 */
export function isResumableClosedAgent(snap: unknown): boolean {
  if (!snap || typeof snap !== "object") return false;
  const a = snap as Record<string, unknown>;
  if (a.archivedAt || a.status !== "closed") return false;
  const caps = a.capabilities as Record<string, unknown> | undefined;
  if (caps?.supportsSessionPersistence === true) return true;
  const persistence = a.persistence as Record<string, unknown> | undefined;
  if (persistence && typeof persistence === "object") {
    if (
      typeof persistence.sessionId === "string" &&
      persistence.sessionId.trim()
    ) {
      return true;
    }
    if (
      typeof persistence.nativeHandle === "string" &&
      persistence.nativeHandle.trim()
    ) {
      return true;
    }
  }
  return false;
}

type Listener = () => void;
const listeners = new Set<Listener>();

export function subscribeConfigChanges(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyConfigChanges(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber error
    }
  }
}

export async function readProviderCatalog(
  paseo: PaseoApi,
  cwd?: string,
): Promise<{
  providers: ProviderCatalogItemDto[];
  readyProviders: string[];
}> {
  const providers: ProviderCatalogItemDto[] = [];
  const readyProviders: string[] = [];

  try {
    const snap = await paseo.providers.snapshot(cwd ? { cwd } : undefined);
    const list = Array.isArray(snap?.entries) ? snap.entries : [];

    for (const entry of list) {
      if (!entry || typeof entry.provider !== "string") continue;
      if (entry.enabled === false) continue;

      const isReady = entry.status === "ready";
      if (isReady) readyProviders.push(entry.provider);

      let rawModels: {
        id: string;
        label?: string;
        isSelectable?: boolean;
        isDefault?: boolean;
        thinkingOptions?: { id: string; label?: string }[];
        defaultThinkingOptionId?: string;
      }[] = Array.isArray(entry.models) ? entry.models : [];
      let rawModes: { id: string; label?: string; description?: string }[] =
        Array.isArray(entry.modes) ? entry.modes : [];

      if (isReady && rawModels.length === 0) {
        try {
          const fetched = await paseo.providers.listModels(
            entry.provider,
            cwd ? { cwd } : undefined,
          );
          if (Array.isArray(fetched?.models)) rawModels = fetched.models;
        } catch {
          // Ignore
        }
      }

      if (isReady && rawModes.length === 0) {
        try {
          const fetchedModes = await paseo.providers.listModes(
            entry.provider,
            cwd ? { cwd } : undefined,
          );
          if (Array.isArray(fetchedModes?.modes)) rawModes = fetchedModes.modes;
        } catch {
          // Ignore
        }
      }

      const models: ProviderModelOptionDto[] = [];
      for (const m of rawModels) {
        if (!m || typeof m.id !== "string" || m.isSelectable === false)
          continue;
        const fullId = `${entry.provider}/${m.id}`;
        const rawThinking = Array.isArray(m.thinkingOptions)
          ? m.thinkingOptions
          : [];
        const thinkingOptions = rawThinking
          .filter((item) => Boolean(item && typeof item.id === "string"))
          .map((item) => ({ id: item.id, label: item.label || item.id }));
        models.push({
          id: m.id,
          fullId,
          label: m.label || m.id,
          ...(m.isDefault ? { isDefault: true } : {}),
          thinkingOptions,
          ...(m.defaultThinkingOptionId
            ? { defaultThinkingId: m.defaultThinkingOptionId }
            : {}),
        });
      }

      if (isReady || models.length > 0) {
        const modeOptions = rawModes
          .filter((item) => Boolean(item && typeof item.id === "string"))
          .map((item) => ({
            id: item.id,
            label: item.label || item.id,
            ...(item.description ? { description: item.description } : {}),
          }));
        providers.push({
          provider: entry.provider,
          label: entry.label || entry.provider,
          ready: isReady,
          modes: modeOptions.map((item) => item.id),
          modeOptions,
          ...(entry.defaultModeId
            ? { defaultModeId: entry.defaultModeId }
            : {}),
          models,
        });
      }
    }
  } catch {
    try {
      const avail = await paseo.providers.listAvailable();
      const list = Array.isArray(avail?.providers) ? avail.providers : [];
      for (const item of list) {
        const rec = item as Record<string, unknown>;
        if (rec.available === true && typeof rec.provider === "string") {
          readyProviders.push(rec.provider);
          providers.push({
            provider: rec.provider,
            label: rec.provider,
            ready: true,
            modes: [],
            models: [],
          });
        }
      }
    } catch {
      // Ignore
    }
  }

  return { providers, readyProviders };
}

function loadAndUpgradeConfig() {
  const loaded = loadConfig();
  if (!loaded.exists || loaded.rawVersion >= 5) return loaded;
  try {
    const saved = saveConfig(loaded.config, loaded.path);
    return { ...loaded, config: saved, rawVersion: 5 };
  } catch {
    return loaded;
  }
}

export async function buildConfigBundle(
  paseo: PaseoApi,
  cwd?: string,
  saved?: PaseoTeamConfig,
): Promise<ConfigBundleDto> {
  const { providers } = await readProviderCatalog(paseo, cwd);
  const config = saved ?? loadAndUpgradeConfig().config;

  let effectiveTeamName: string | null = config.default;
  if (cwd?.trim()) {
    try {
      effectiveTeamName = resolveEffectiveTeam(config, cwd).teamName;
    } catch {
      // Fallback to default
    }
  }

  return {
    config,
    revision: configRevision(config),
    effectiveTeamName,
    providers,
  };
}

const ZH_SMALL_NUM: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseCountToken(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (ZH_SMALL_NUM[trimmed] !== undefined) return ZH_SMALL_NUM[trimmed];
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(20, n) : undefined;
}

const reviewerCount = z.union([z.number(), z.literal("all")]);
const taskDirectives = z
  .object({
    teamOverride: z.string(),
    useExpert: z.boolean(),
    requireReview: z.boolean(),
    requirePlanReview: z.boolean(),
    skipReview: z.boolean(),
    codeReviewerCount: reviewerCount,
    planReviewerCount: reviewerCount,
    parallelDevelopers: z.union([z.number(), z.boolean()]),
  })
  .partial();

type TaskDirectives = z.infer<typeof taskDirectives>;
export type ParsedTaskDirectives = { goal: string } & TaskDirectives;

export function savedTaskDirectives(metadata?: Record<string, unknown> | null) {
  return taskDirectives.safeParse(metadata?.[TEAM_DIRECTIVES_METADATA_KEY])
    .data;
}

/**
 * Unified conversation directive resolution across `agent.open.before`,
 * `paseo_team_roster`, `paseo_team_dispatch`, and callback sync paths.
 *
 * When `paseo-team.directives` has already been persisted on agent metadata
 * (including `{}` after an explicit reset to global default), that persisted
 * record is authoritative. Only when `paseo-team.directives` has never been
 * persisted yet do we fall back to parsing inline directives from the chat title
 * (e.g. a brand-new chat opened with `/paseo-team use preset X ...`).
 */
export function resolveConversationDirectives(
  metadata?: Record<string, unknown> | null,
  title?: string | null,
): TaskDirectives {
  const saved = savedTaskDirectives(metadata);
  if (saved !== undefined) {
    return saved;
  }
  const trimmedTitle = title?.trim() ?? "";
  if (!trimmedTitle) return {};
  const { goal: _goal, ...parsed } = parseInlineTaskDirectives(trimmedTitle);
  return parsed;
}

function mergeTeamOverrideInDirectives(
  metadata: Record<string, unknown> | null | undefined,
  teamOverride: string | null,
): TaskDirectives {
  const existing = savedTaskDirectives(metadata) ?? {};
  const next: TaskDirectives = { ...existing };
  if (teamOverride) {
    next.teamOverride = teamOverride;
  } else {
    delete next.teamOverride;
  }
  return next;
}

function isTeamSubagentAgent(agent: {
  parentAgentId?: string | null;
  title?: string | null;
  labels?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
}): boolean {
  const meta = (agent.metadata ?? {}) as Record<string, unknown>;
  const labels = (agent.labels ?? {}) as Record<string, string>;
  const hasParent = Boolean(
    agent.parentAgentId || labels["paseo.parent-agent-id"],
  );
  return Boolean(
    hasTeamSubagentIdentity(meta, labels) ||
    (hasParent && inferTeamRole({ title: agent.title }) !== null),
  );
}

export function parseInlineTaskDirectives(
  rawArgs: string,
): ParsedTaskDirectives {
  let text = rawArgs
    .trim()
    .replace(/^\/paseo-team(?:\s+|$)/i, "")
    .trim();
  let teamOverride: string | undefined;
  let useExpert: boolean | undefined;
  let requireReview: boolean | undefined;
  let requirePlanReview: boolean | undefined;
  let skipReview: boolean | undefined;
  let codeReviewerCount: number | "all" | undefined;
  let planReviewerCount: number | "all" | undefined;
  let parallelDevelopers: number | boolean | undefined;

  const zhTeamMatch =
    /(?:^|[，,；;。\s])用\s*([^\s，,；;。]+?)\s*(?:组合|预设)(?:[，,；;。\s]|$)/.exec(
      text,
    );
  const enTeamMatch =
    /(?:^|[\s,;])(?:use\s+preset|preset:|team:)\s*([a-zA-Z0-9_-]+)/i.exec(text);
  if (zhTeamMatch) {
    teamOverride = zhTeamMatch[1].trim();
  } else if (enTeamMatch) {
    teamOverride = enTeamMatch[1].trim();
  }

  if (
    /(?:不用|不需要|跳过|免除|免)专家(?:模式)?|直接开发|\b(?:no|skip|without)\s+expert(?:\s+mode)?\b|\bdirect(?:ly)?\s+(?:to\s+)?develop(?:er|ment)?\b/i.test(
      text,
    )
  ) {
    useExpert = false;
  } else if (
    /(?:用|启用|需要|派)专家(?:模式)?|先出方案|\b(?:use\s+|with\s+|require\s+)?expert(?:\s+mode)?\b|\bdraft\s+(?:a\s+)?plan\s+first\b/i.test(
      text,
    )
  ) {
    useExpert = true;
  }

  // Parse plan reviewer count first so "方案评审" never bleeds into code reviewer count
  const zhPlanAll = /(?:用)?(?:全部|所有|全员)\s*方案(?:审查|评审)(?:员)?/.test(
    text,
  );
  const enPlanAll = /\ball\s+plan\s+reviewers?\b/i.test(text);
  const zhPlanNum =
    /(?:只?用|派|启用|要)?\s*(\d+|一|二|两|三|四|五|六|七|八|九|十)\s*(?:个|位|名)?\s*方案(?:审查|评审)(?:员)?/.exec(
      text,
    );
  const enPlanNum = /\b(?:use\s+|with\s+)?(\d+)\s+plan\s+reviewers?\b/i.exec(
    text,
  );
  if (zhPlanAll || enPlanAll) {
    planReviewerCount = "all";
    requirePlanReview = true;
    requireReview = true;
  } else {
    const n = parseCountToken(zhPlanNum?.[1] ?? enPlanNum?.[1]);
    if (n !== undefined) {
      planReviewerCount = n;
      requirePlanReview = true;
      requireReview = true;
    }
  }

  // Parse code reviewer count (excluding "方案审查/评审")
  const textWithoutPlanRev = text
    .replace(
      /(?:(?:只?用|派|启用|要)?\s*(?:\d+|一|二|两|三|四|五|六|七|八|九|十|全部|所有|全员)\s*(?:个|位|名)?)?\s*方案(?:审查|评审)(?:员)?/g,
      " ",
    )
    .replace(/\b(?:(?:use|with)\s+)?(?:\d+|all)\s+plan\s+reviewers?\b/gi, " ");

  const zhCodeAll =
    /(?:用)?(?:全部|所有|全员)\s*(?:代码)?(?:审查|评审)(?:员)?|全员评审|全审/.test(
      textWithoutPlanRev,
    );
  const enCodeAll = /\ball\s+(?:code\s+)?reviewers?\b/i.test(
    textWithoutPlanRev,
  );
  const zhCodeNum =
    /(?:只?用|只要|只有|派|启用|用|要)?\s*(\d+|一|二|两|三|四|五|六|七|八|九|十)\s*(?:个|位|名)?\s*(?:代码)?(?:审查|评审)(?:员)?|(?:^|[，,；;。\s])(\d+|一|二|两|三|四|五|六|七|八)审(?:[，,；;。\s]|$)/.exec(
      textWithoutPlanRev,
    );
  const enCodeNum =
    /\b(?:use\s+|with\s+|only\s+)?(\d+)\s+(?:code\s+)?reviewers?\b/i.exec(
      textWithoutPlanRev,
    );
  if (zhCodeAll || enCodeAll) {
    codeReviewerCount = "all";
    requireReview = true;
  } else {
    const n = parseCountToken(
      zhCodeNum?.[1] ?? zhCodeNum?.[2] ?? enCodeNum?.[1],
    );
    if (n !== undefined) {
      codeReviewerCount = n;
      requireReview = true;
    }
  }

  // Parse parallel developer directive
  if (
    /(?:不要|禁止|关闭|不)并行开发|单开发|\b(?:no\s+parallel|single)\s+developer\b/i.test(
      text,
    )
  ) {
    parallelDevelopers = false;
  } else {
    const zhParNum =
      /(?:拆成|分成|用|开)?\s*(\d+|二|两|三|四|五|六)\s*(?:个|路|名)?\s*并行开发/.exec(
        text,
      );
    const enParNum = /\b(\d+)\s+parallel\s+developers?\b/i.exec(text);
    const parN = parseCountToken(zhParNum?.[1] ?? enParNum?.[1]);
    if (parN !== undefined && parN >= 2) {
      parallelDevelopers = parN;
    } else if (/并行开发|\bparallel\s+developers?\b/i.test(text)) {
      parallelDevelopers = true;
    }
  }

  if (
    /(?:不要|不需要|免除|跳过)(?:代码|方案)?(?:审查|评审)|免审|\b(?:no|skip|without)\s+(?:(?:code|plan)\s+)?review\b/i.test(
      text,
    )
  ) {
    skipReview = true;
  } else if (
    /(?:需要|开启|必须)(?:代码|方案)?(?:审查|评审)|方案(?:审查|评审)|\b(?:with|require|enable)\s+(?:(?:code|plan)\s+)?review\b|\bplan\s+review\b/i.test(
      text,
    )
  ) {
    requireReview = true;
    if (/方案(?:审查|评审)|\bplan\s+review\b/i.test(text)) {
      requirePlanReview = true;
    }
  }

  text = text.replace(/^start\s+/i, "").trim();
  return {
    goal: text || rawArgs.trim(),
    ...(teamOverride ? { teamOverride } : {}),
    ...(useExpert !== undefined ? { useExpert } : {}),
    ...(requireReview ? { requireReview } : {}),
    ...(requirePlanReview ? { requirePlanReview } : {}),
    ...(skipReview ? { skipReview } : {}),
    ...(codeReviewerCount !== undefined ? { codeReviewerCount } : {}),
    ...(planReviewerCount !== undefined ? { planReviewerCount } : {}),
    ...(parallelDevelopers !== undefined ? { parallelDevelopers } : {}),
  };
}

const isUnsetSpec = (spec: RoleModelSpec | undefined) =>
  !spec?.model || spec.model === AUTO_MODEL;

export function unsetRoles(
  preset: TeamPreset,
  lang: UiLanguage = "en",
): string[] {
  const zh = lang === "zh";
  return [
    isUnsetSpec(preset.developer) ? (zh ? "开发者" : "Developer") : "",
    isUnsetSpec(preset.expert) ? (zh ? "专家" : "Expert") : "",
    ...preset.codeReviewers.map((spec, i) =>
      isUnsetSpec(spec) ? `${zh ? "代码审查" : "Code Reviewer"} #${i + 1}` : "",
    ),
    ...preset.planReviewers.map((spec, i) =>
      isUnsetSpec(spec) ? `${zh ? "方案审查" : "Plan Reviewer"} #${i + 1}` : "",
    ),
  ].filter(Boolean);
}

function pickActiveRoleSpec(options: {
  spec: RoleModelSpec;
  catalog: ProviderCatalogItemDto[];
  usageResponse?: unknown;
  providerCooldowns?: ReadonlyMap<string, number>;
  nowMs?: number;
}): { chosen: BaseRoleModelSpec; switchedFrom?: string } {
  const {
    spec,
    catalog,
    usageResponse,
    providerCooldowns,
    nowMs = Date.now(),
  } = options;
  const primaryProvider = spec.model.split("/")[0] ?? spec.model;
  const primaryReady =
    catalog.length === 0 ||
    catalog.some((c) => c.provider === primaryProvider && c.ready);
  const primaryEligibility = isFallbackProviderEligible({
    providerId: primaryProvider,
    usageResponse,
    cooldownUntilMs: providerCooldowns?.get(primaryProvider),
    nowMs,
  });

  if (primaryReady && primaryEligibility.eligible) {
    return { chosen: spec };
  }

  for (const fb of spec.fallbacks ?? []) {
    const fbProv = fb.model.split("/")[0] ?? "";
    if (!fbProv || fbProv === primaryProvider) continue;
    const fbReady =
      catalog.length === 0 ||
      catalog.some((c) => c.provider === fbProv && c.ready);
    if (!fbReady) continue;
    const fbEligibility = isFallbackProviderEligible({
      providerId: fbProv,
      usageResponse,
      cooldownUntilMs: providerCooldowns?.get(fbProv),
      nowMs,
    });
    if (fbEligibility.eligible) {
      return { chosen: fb, switchedFrom: spec.model };
    }
  }

  return { chosen: spec };
}

export function hasConfiguredDevops(preset: TeamPreset): boolean {
  return Boolean(preset.devops?.model && preset.devops.model !== AUTO_MODEL);
}

export function memberSpec(
  preset: TeamPreset,
  role: "developer" | "devops" | "expert" | "code-reviewer" | "plan-reviewer",
  slot: number,
) {
  if (role === "devops") {
    if (hasConfiguredDevops(preset)) return preset.devops!;
    const dev = preset.developer;
    const devopsFocus = preset.devops?.focus;
    const devopsFallbacks = preset.devops?.fallbacks?.length
      ? preset.devops.fallbacks
      : dev.fallbacks;
    return {
      model: dev.model,
      ...(dev.speed !== undefined ? { speed: dev.speed } : {}),
      ...(dev.thinking ? { thinking: dev.thinking } : {}),
      ...(dev.mode ? { mode: dev.mode } : {}),
      ...(devopsFallbacks?.length ? { fallbacks: devopsFallbacks } : {}),
      ...(devopsFocus ? { focus: devopsFocus } : {}),
    };
  }
  if (role === "developer" || role === "expert") return preset[role];
  return (
    role === "plan-reviewer" ? preset.planReviewers : preset.codeReviewers
  )[slot];
}

// Use the selected model's own settings for both new assignments and handoffs.
export function resolveModelConfig(
  spec: BaseRoleModelSpec,
  catEntry: ProviderCatalogItemDto | undefined,
  modeId?: string,
): PaseoAgentConfig {
  let thinkingOptionId =
    spec.thinking && spec.thinking !== "auto" ? spec.thinking : undefined;
  if (thinkingOptionId && catEntry && catEntry.models.length > 0) {
    const modelEntry = catEntry.models.find((m) => m.fullId === spec.model);
    if (
      modelEntry &&
      modelEntry.thinkingOptions.length > 0 &&
      !modelEntry.thinkingOptions.some((t) => t.id === thinkingOptionId)
    ) {
      thinkingOptionId = modelEntry.defaultThinkingId;
    }
  }

  return {
    provider: spec.model,
    ...(typeof spec.speed === "string"
      ? { options: { service_tier: spec.speed } }
      : typeof spec.speed === "boolean"
        ? { options: { fast_mode: spec.speed } }
        : {}),
    ...(modeId ? { modeId } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
  };
}

function resolveRoleLaunchSpec(options: {
  role: "developer" | "devops" | "expert" | "plan-reviewer" | "code-reviewer";
  spec: RoleModelSpec;
  catalog: ProviderCatalogItemDto[];
  usageResponse?: unknown;
  providerCooldowns?: ReadonlyMap<string, number>;
}): {
  config: PaseoAgentConfig;
  switchedFrom?: string;
} {
  const { spec, catalog, usageResponse, providerCooldowns } = options;
  if (!spec.model || spec.model === AUTO_MODEL) {
    throw new Error(`No model is set for the ${options.role} role.`);
  }
  const { chosen, switchedFrom } = pickActiveRoleSpec({
    spec,
    catalog,
    usageResponse,
    providerCooldowns,
  });
  const providerId = chosen.model.split("/")[0] ?? chosen.model;

  const catEntry = catalog.find((c) => c.provider === providerId);
  const availableModes = catEntry?.modes ?? [];

  let modeId: string | undefined;
  const configuredMode = chosen.mode?.trim();
  if (
    configuredMode &&
    configuredMode !== "auto_default" &&
    (availableModes.length === 0 || availableModes.includes(configuredMode))
  ) {
    modeId = configuredMode;
  } else if (availableModes.includes("auto-review")) {
    modeId = "auto-review";
  } else if (availableModes.includes("auto")) {
    modeId = "auto";
  } else if (
    options.role === "developer" &&
    availableModes.includes("acceptEdits")
  ) {
    modeId = "acceptEdits";
  } else if (catEntry?.defaultModeId) {
    modeId = catEntry.defaultModeId;
  }

  return {
    config: resolveModelConfig(chosen, catEntry, modeId),
    ...(switchedFrom ? { switchedFrom } : {}),
  };
}

function selectActiveReviewers(
  configured: RoleModelSpec[],
  requested: number | "all" | undefined,
): RoleModelSpec[] {
  if (requested === undefined || requested === "all") {
    return configured;
  }
  const count = Math.max(1, Math.min(configured.length, Math.round(requested)));
  return configured.slice(0, count);
}

function formatRosterLines(options: {
  preset: TeamPreset;
  providers: ProviderCatalogItemDto[];
  skipReview?: boolean;
  codeReviewerCount?: number | "all";
  planReviewerCount?: number | "all";
  usageResponse?: unknown;
  providerCooldowns?: ReadonlyMap<string, number>;
}): string[] {
  const {
    preset,
    providers,
    skipReview,
    codeReviewerCount,
    planReviewerCount,
    usageResponse,
    providerCooldowns,
  } = options;

  const formatLine = (
    role: "developer" | "devops" | "expert" | "plan-reviewer" | "code-reviewer",
    spec: RoleModelSpec,
    slotIndex?: number,
  ) => {
    const launch = resolveRoleLaunchSpec({
      role,
      spec,
      catalog: providers,
      usageResponse,
      providerCooldowns,
    });
    const callHint =
      slotIndex !== undefined
        ? `\`role="${role}", slot=${slotIndex + 1}\``
        : `\`role="${role}"\``;
    const switchNote = launch.switchedFrom
      ? ` (auto-switched from ${launch.switchedFrom} due to quota)`
      : "";
    return `${callHint} · model=\`${launch.config.provider}\`${switchNote}`;
  };

  const devopsConfigured = hasConfiguredDevops(preset);
  const devopsSpec = memberSpec(preset, "devops", 0);
  const lines: string[] = [
    `- Developer: ${formatLine("developer", preset.developer)}`,
    `- DevOps (ops/SSH inspection, logs/processes/containers, deployments & verification${devopsConfigured ? "" : "; falls back to Developer model"}): ${formatLine("devops", devopsSpec)}`,
    `- Expert (on-demand: complex design contracts / post-R2 rethink): ${formatLine("expert", preset.expert)}`,
  ];

  if (skipReview) {
    lines.push(
      "- Plan / Code Review: waived by user (do not dispatch reviewers)",
    );
    return lines;
  }

  const activePlanReviewers = selectActiveReviewers(
    preset.planReviewers,
    planReviewerCount,
  );
  activePlanReviewers.forEach((spec, idx) => {
    const tierNote =
      planReviewerCount === undefined &&
      activePlanReviewers.length > 2 &&
      idx >= 2
        ? " · complex/high-risk tasks or all-review only"
        : "";
    lines.push(
      `- Plan Reviewer #${idx + 1} (Independent full-scope plan review${tierNote}): ${formatLine("plan-reviewer", spec, idx)}`,
    );
  });

  const activeCodeReviewers = selectActiveReviewers(
    preset.codeReviewers,
    codeReviewerCount,
  );
  activeCodeReviewers.forEach((spec, idx) => {
    const tierNote =
      codeReviewerCount === undefined &&
      activeCodeReviewers.length > 2 &&
      idx >= 2
        ? " · complex/high-risk tasks or all-review only"
        : "";
    lines.push(
      `- Code Reviewer #${idx + 1} (Independent full-scope code review${tierNote}): ${formatLine("code-reviewer", spec, idx)}`,
    );
  });

  return lines;
}

export interface RosterSnapshot {
  hash: string;
  teamName: string;
  roles: StoredRosterSnapshot["roles"];
  rosterLines: string[];
}

export function computeRosterSnapshot(
  eff: Pick<EffectiveTeamResolution, "teamName" | "preset">,
  providers: ProviderCatalogItemDto[] = [],
): RosterSnapshot {
  const roles: StoredRosterSnapshot["roles"] = {
    developer: eff.preset.developer.model,
    devops: memberSpec(eff.preset, "devops", 0).model,
    expert: eff.preset.expert.model,
    planReviewers: eff.preset.planReviewers.map((s) => s.model),
    codeReviewers: eff.preset.codeReviewers.map((s) => s.model),
  };
  const hash = createHash("sha256")
    .update(JSON.stringify({ teamName: eff.teamName, roles }))
    .digest("hex")
    .slice(0, 16);
  const rosterLines =
    unsetRoles(eff.preset, "en").length === 0
      ? formatRosterLines({
          preset: eff.preset,
          providers,
        })
      : [];
  return {
    hash,
    teamName: eff.teamName,
    roles,
    rosterLines,
  };
}

export function toStoredRosterSnapshot(
  snapshot: RosterSnapshot,
  nowIso = new Date().toISOString(),
): StoredRosterSnapshot {
  return {
    hash: snapshot.hash,
    teamName: snapshot.teamName,
    roles: {
      developer: snapshot.roles.developer,
      devops: snapshot.roles.devops,
      expert: snapshot.roles.expert,
      planReviewers: [...snapshot.roles.planReviewers],
      codeReviewers: [...snapshot.roles.codeReviewers],
    },
    updatedAt: nowIso,
  };
}

export function resolveCurrentRosterSnapshot(
  cwd: string,
  metadata?: Record<string, unknown> | null,
  providers: ProviderCatalogItemDto[] = [],
  title?: string | null,
): RosterSnapshot | null {
  if (!cwd.trim()) return null;
  try {
    const { config } = loadConfig();
    const directives = resolveConversationDirectives(metadata, title);
    const savedOverride = directives.teamOverride;
    const teamOverride =
      savedOverride && config.teams[savedOverride] ? savedOverride : undefined;
    const eff = resolveEffectiveTeam(
      config,
      cwd,
      teamOverride ? { teamOverride } : undefined,
    );
    if (unsetRoles(eff.preset, "en").length > 0) {
      return null;
    }
    return computeRosterSnapshot(eff, providers);
  } catch {
    return null;
  }
}

export async function resolveTeamGuideForCwd(
  paseo: PaseoApi,
  cwd: string,
  options?: TaskDirectives & {
    providerCooldowns?: ReadonlyMap<string, number>;
    provider?: string | null;
    includeLiveQuotaStatus?: boolean;
    lang?: UiLanguage;
  },
): Promise<{
  teamName: string;
  coordinatorFocus?: string;
  rosterLines: string[];
  rosterSnapshot?: RosterSnapshot;
  unset: string[];
  userConstraints: string[];
  autoFailoverEnabled: boolean;
  guide: string;
}> {
  const { providers } = await readProviderCatalog(paseo, cwd);
  const { config } = loadAndUpgradeConfig();
  const eff = resolveEffectiveTeam(config, cwd, {
    teamOverride: options?.teamOverride,
  });

  const lang = options?.lang ?? "en";
  const unset = unsetRoles(eff.preset, lang);
  const unsetEn = lang === "en" ? unset : unsetRoles(eff.preset, "en");
  const userConstraints: string[] = [];
  if (options?.useExpert === true) {
    userConstraints.push(
      "- User explicitly requested **Expert**: dispatch Expert first to read the source and draft the architecture contract before coding.",
    );
  } else if (options?.useExpert === false) {
    userConstraints.push(
      "- User explicitly skipped the up-front **Expert** stage: define acceptance criteria and dispatch Developer directly.",
    );
  }
  if (options?.requirePlanReview) {
    userConstraints.push(
      "- User explicitly requested **plan review** before coding.",
    );
  }
  if (options?.requireReview) {
    userConstraints.push("- User explicitly requested **code review**.");
  }
  if (options?.skipReview) {
    userConstraints.push("- User explicitly waived review for this task.");
  }
  if (!options?.skipReview && options?.codeReviewerCount !== undefined) {
    const total = eff.preset.codeReviewers.length;
    const used =
      options.codeReviewerCount === "all"
        ? total
        : Math.max(1, Math.min(total, options.codeReviewerCount));
    userConstraints.push(
      `- Code reviewers for this round: dispatch the first **${used}** reviewer(s) (of ${total} configured).`,
    );
  }
  if (!options?.skipReview && options?.planReviewerCount !== undefined) {
    const total = eff.preset.planReviewers.length;
    const used =
      options.planReviewerCount === "all"
        ? total
        : Math.max(1, Math.min(total, options.planReviewerCount));
    userConstraints.push(
      `- Plan reviewers for this round: dispatch the first **${used}** plan reviewer(s) (of ${total} configured).`,
    );
  }
  const dispatchTool = formatPaseoToolName(
    "paseo_team_dispatch",
    options?.provider,
  );
  if (options?.parallelDevelopers === false) {
    userConstraints.push(
      "- User requested a **single Developer** (do not split into parallel developers).",
    );
  } else if (typeof options?.parallelDevelopers === "number") {
    userConstraints.push(
      `- User requested **${options.parallelDevelopers} parallel Developers** (split along disjoint file allowlists and pass each module's \`scope\` + shared \`group\` to \`${dispatchTool}\`).`,
    );
  } else if (options?.parallelDevelopers === true) {
    userConstraints.push(
      `- User requested **parallel Developers** along disjoint module file boundaries (pass each module's \`scope\` and shared \`group\` to \`${dispatchTool}\`).`,
    );
  }

  const includeLiveQuotaStatus = options?.includeLiveQuotaStatus !== false;
  let usageResponse: unknown = null;
  if (
    includeLiveQuotaStatus &&
    unset.length === 0 &&
    typeof paseo.providers?.listUsage === "function"
  ) {
    usageResponse = await paseo.providers.listUsage().catch(() => null);
  }

  const rosterLines =
    unset.length === 0
      ? formatRosterLines({
          preset: eff.preset,
          providers,
          skipReview: options?.skipReview,
          codeReviewerCount: options?.codeReviewerCount,
          planReviewerCount: options?.planReviewerCount,
          ...(includeLiveQuotaStatus
            ? {
                usageResponse,
                providerCooldowns: options?.providerCooldowns,
              }
            : {}),
        })
      : [];

  const rosterSnapshot =
    unset.length === 0 ? computeRosterSnapshot(eff, providers) : undefined;

  const autoFailoverEnabled =
    normalizeCoordinatorFailover(config.coordinatorFailover).strategy !== "off";

  const resolved = {
    teamName: eff.teamName,
    coordinatorFocus: eff.preset.coordinatorFocus,
    rosterLines,
    ...(rosterSnapshot ? { rosterSnapshot } : {}),
    unset,
    userConstraints,
    autoFailoverEnabled,
  };
  return {
    ...resolved,
    get guide() {
      return buildCoordinatorTeamGuide({
        ...resolved,
        unsetRoles: unsetEn,
        provider: options?.provider,
      });
    },
  };
}

export function hasActiveTurn(agent: {
  status?: string;
  activeTurn?: unknown;
}) {
  return (
    !!agent.activeTurn ||
    agent.status === "running" ||
    agent.status === "initializing" ||
    agent.status === "awaiting_permission"
  );
}

const LEGACY_PROVENANCE_ERROR =
  "Update the Paseo host to send messages with agent provenance.";
const LEGACY_STEER_ERROR =
  "Update the Paseo host to steer a running turn from an agent. Leave the behavior out to queue the message, or use interrupt.";

/**
 * Selects Paseo's active-turn behavior for subagent-to-coordinator callbacks.
 * Antigravity ACP keeps a turn open (`deferTurnOnRunningTools`) while waiting on
 * one-shot timers or background tools, and exposes `prompt.steer` strictly for
 * waking that deferred idle-wait state (refusing mid-inference steers cleanly
 * back to the queue without interrupting foreground work).
 */
export function coordinatorCallbackBehavior(
  coordinatorProvider?: string | null,
): "queue" | "steer" {
  return normalizeProviderId(coordinatorProvider) === "antigravity"
    ? "steer"
    : "queue";
}

// Only these SDK preflight failures guarantee that no request reached the host.
// Without provenance a plain send can steer a running turn, so defer when busy.
export async function sendFromAgent(
  target: PaseoAgentHandle,
  text: string,
  sourceAgentId: string,
  messageId?: string,
  activeTurnBehavior: "queue" | "steer" = "queue",
): Promise<boolean> {
  try {
    await target.send(text, {
      sourceAgentId,
      activeTurnBehavior,
      messageId,
    });
  } catch (err) {
    if (
      activeTurnBehavior === "steer" &&
      err instanceof Error &&
      err.message === LEGACY_STEER_ERROR
    ) {
      return sendFromAgent(target, text, sourceAgentId, messageId, "queue");
    }
    if (!(err instanceof Error) || err.message !== LEGACY_PROVENANCE_ERROR)
      throw err;
    const live = (await target.refresh())?.agent;
    if (
      !live ||
      live.archivedAt ||
      (live.status === "closed" && !isResumableClosedAgent(live))
    )
      throw err;
    if (hasActiveTurn(live)) return false;
    await target.send(text, { messageId });
  }
  return true;
}

export async function startTeamTask(
  paseo: PaseoApi,
  input: {
    cwd: string;
    workspaceId?: string;
    agentId: string;
    rawArgs: string;
    language?: UiLanguage;
    providerCooldowns?: ReadonlyMap<string, number>;
    onRosterSeen?: (agentId: string, snapshot: RosterSnapshot) => void;
  },
): Promise<{
  coordinatorAgentId: string;
  teamName: string;
  message: string;
}> {
  const cleanedRawArgs = input.rawArgs
    .trim()
    .replace(/^\/paseo-team(?:\s+|$)/i, "")
    .trim();
  const langHint = detectPromptLanguage(cleanedRawArgs, input.language ?? "en");
  if (!cleanedRawArgs) {
    throw new Error(
      langHint === "zh"
        ? "请提供任务目标，例如：/paseo-team 修复登录页超时问题。"
        : 'Please provide a task goal after /paseo-team (for example: "/paseo-team fix login timeout").',
    );
  }

  const { goal, ...parsedDirectives } =
    parseInlineTaskDirectives(cleanedRawArgs);
  const promptLang = detectPromptLanguage(goal, input.language ?? "en");
  const zh = promptLang === "zh";

  const coordHandle = paseo.agents.ref(input.agentId);
  const coordAgent = (await coordHandle.refresh())?.agent;
  if (!coordAgent)
    throw new Error(
      zh ? "无法读取主控会话。" : "Coordinator session unavailable.",
    );
  if (hasActiveTurn(coordAgent)) {
    throw new Error(
      zh
        ? "当前对话正在运行中，请等本轮回复结束后再运行 /paseo-team。"
        : "This chat is currently running a turn. Wait for it to finish before running /paseo-team.",
    );
  }

  // Keep conversation-scoped `teamOverride` when this task omits an explicit
  // preset (falling back cleanly to default if that preset was removed), while
  // replacing task-scoped flags (skipReview, useExpert, reviewer counts, etc.).
  const savedOverride = savedTaskDirectives(coordAgent.metadata)?.teamOverride;
  let inheritedOverride: string | undefined;
  if (!parsedDirectives.teamOverride && savedOverride) {
    const { config } = loadAndUpgradeConfig();
    if (config.teams[savedOverride]) {
      inheritedOverride = savedOverride;
    }
  }
  const directives: TaskDirectives = {
    ...parsedDirectives,
    ...(inheritedOverride ? { teamOverride: inheritedOverride } : {}),
  };

  const resolved = await resolveTeamGuideForCwd(paseo, input.cwd, {
    ...directives,
    providerCooldowns: input.providerCooldowns,
    provider: coordAgent.provider,
    lang: promptLang,
  });

  if (resolved.unset.length > 0) {
    throw new Error(
      zh
        ? `预设「${resolved.teamName}」还有角色没选模型：${resolved.unset.join("、")}。请在团队配置里为它们选择模型。`
        : `Preset "${resolved.teamName}" has roles without a model: ${resolved.unset.join(", ")}. Pick a model for each in Team settings.`,
    );
  }

  const kickoffPrompt = buildKickoffPrompt({
    goal,
    teamName: resolved.teamName,
    coordinatorFocus: resolved.coordinatorFocus,
    rosterLines: resolved.rosterLines,
    userConstraints: resolved.userConstraints,
    autoFailoverEnabled: resolved.autoFailoverEnabled,
    provider: coordAgent.provider,
  });

  const previous = {
    [TEAM_ENABLED_METADATA_KEY]:
      coordAgent.metadata?.[TEAM_ENABLED_METADATA_KEY] ?? null,
    [TEAM_DIRECTIVES_METADATA_KEY]:
      coordAgent.metadata?.[TEAM_DIRECTIVES_METADATA_KEY] ?? null,
  };
  // Replace the whole directive set, including an empty set for a new default task.
  await coordHandle.setMetadata({
    [TEAM_ENABLED_METADATA_KEY]: true,
    [TEAM_DIRECTIVES_METADATA_KEY]: directives,
  });
  try {
    await coordHandle.send(kickoffPrompt);
  } catch (err) {
    // A lost acknowledgement can follow a successful start. Never restore a
    // previous (possibly more privileged) preset over a live or unknown turn.
    const live = (await coordHandle.refresh().catch(() => null))?.agent;
    if (
      live &&
      !hasActiveTurn(live) &&
      live.lastUserMessageAt === coordAgent.lastUserMessageAt
    ) {
      await coordHandle.setMetadata(previous);
    }
    throw err;
  }

  if (resolved.rosterSnapshot) {
    input.onRosterSeen?.(input.agentId, resolved.rosterSnapshot);
  }

  return {
    coordinatorAgentId: input.agentId,
    teamName: resolved.teamName,
    message: zh
      ? "已在当前对话启动团队协作。"
      : "Team collaboration started in this chat.",
  };
}

/**
 * Persists or clears the conversation-scoped `teamOverride` without sending a
 * message to the model (zero extra turns, zero prompt prefix mutation).
 */
export async function setConversationPreset(
  paseo: PaseoApi,
  input: {
    agentId: string;
    cwd?: string;
    preset?: string | null;
    language?: UiLanguage;
  },
  options?: {
    resolveSupersededTarget?: (
      paseo: PaseoApi,
      agentId: string,
      metadataHint?: Record<string, unknown> | null,
    ) => Promise<string | null>;
  },
): Promise<{
  agentId: string;
  effectiveTeamName: string;
  overrideTeamName: string | null;
  unsetRoles: string[];
}> {
  const lang = input.language ?? "en";
  const zh = lang === "zh";
  const agentId = input.agentId.trim();
  const handle = paseo.agents.ref(agentId);
  const agent = (await handle.refresh())?.agent as
    | {
        id?: string;
        cwd?: string | null;
        title?: string | null;
        parentAgentId?: string | null;
        labels?: Record<string, string>;
        metadata?: Record<string, unknown>;
        archivedAt?: string | null;
      }
    | undefined;

  if (!agent) {
    throw new Error(
      zh ? "无法读取当前对话。" : "Conversation session unavailable.",
    );
  }
  if (agent.archivedAt) {
    throw new Error(
      zh
        ? "当前对话已归档，无法切换预设。"
        : "This conversation is archived and cannot switch presets.",
    );
  }

  const meta = (agent.metadata ?? {}) as Record<string, unknown>;
  if (isTeamSubagentAgent(agent)) {
    throw new Error(
      zh
        ? "团队子会话不能切换预设，请在主控对话中切换。"
        : "Team subagents cannot switch presets. Switch presets from the coordinator chat.",
    );
  }

  const supersededBy = options?.resolveSupersededTarget
    ? await options.resolveSupersededTarget(paseo, agentId, meta)
    : typeof meta[TEAM_HANDOFF_TO_METADATA_KEY] === "string" &&
        String(meta[TEAM_HANDOFF_TO_METADATA_KEY]).trim()
      ? String(meta[TEAM_HANDOFF_TO_METADATA_KEY]).trim()
      : null;
  if (supersededBy) {
    throw new Error(
      zh
        ? `当前主控已交接给 ${supersededBy}，请在新主控对话中切换预设。`
        : `This coordinator already handed off to ${supersededBy}. Switch presets in the new coordinator chat.`,
    );
  }

  const { config } = loadAndUpgradeConfig();
  const requested = typeof input.preset === "string" ? input.preset.trim() : "";
  if (requested && !config.teams[requested]) {
    const available = Object.keys(config.teams);
    const availableText = available.length
      ? available.join(zh ? "、" : ", ")
      : zh
        ? "无"
        : "none";
    throw new Error(
      zh
        ? `预设「${requested}」不存在。可用预设：${availableText}。`
        : `Preset "${requested}" does not exist. Available presets: ${availableText}.`,
    );
  }

  const effectiveCwd =
    input.cwd?.trim() ||
    (typeof agent.cwd === "string" ? agent.cwd.trim() : "") ||
    process.cwd();
  const eff = resolveEffectiveTeam(
    config,
    effectiveCwd,
    requested ? { teamOverride: requested } : undefined,
  );
  const unset = unsetRoles(eff.preset, lang);
  const overrideTeamName = requested ? eff.teamName : null;
  const nextDirectives = mergeTeamOverrideInDirectives(meta, overrideTeamName);

  await handle.setMetadata({
    [TEAM_ENABLED_METADATA_KEY]: true,
    [TEAM_DIRECTIVES_METADATA_KEY]: nextDirectives,
  });

  return {
    agentId,
    effectiveTeamName: eff.teamName,
    overrideTeamName,
    unsetRoles: unset,
  };
}

/**
 * Single stateless fallback tool: returns the configured role models and team
 * protocol as plain text (never writes disk state, never locks anything, and
 * omits `structuredContent` so Paseo's MCP bridge preserves the full text).
 * When an explicit valid `preset` is requested, persists `teamOverride` into
 * the conversation metadata while keeping other saved directives intact.
 */
export function createRosterTool(options?: {
  getProviderCooldowns?: () => ReadonlyMap<string, number>;
  onRosterSeen?: (agentId: string, snapshot: RosterSnapshot) => void;
}): AgentToolDefinition {
  return defineAgentTool({
    name: "paseo_team_roster",
    title: "Paseo Team Roster",
    description:
      "Read the Paseo Team protocol and active role models (default: all). Request only the missing section: protocol for workflow rules, roster for current members after preset or reviewer changes.",
    input: z.object({
      section: z.enum(["all", "protocol", "roster"]).optional(),
      preset: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Switch the conversation preset and persist it across compactions.",
        ),
      rawArgs: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional raw task goal/directives to parse language, reviewer counts, and flags.",
        ),
    }),
    async execute(args, context) {
      const cwd = context?.agent?.cwd?.trim();
      const paseo = context?.paseo;
      if (!cwd || !paseo) {
        return {
          text: "Missing active agent working directory or Paseo context.",
          isError: true,
        };
      }
      const parsed = args.rawArgs
        ? parseInlineTaskDirectives(args.rawArgs)
        : undefined;
      try {
        const provider = context.agent.provider;
        if (args.section === "protocol") {
          return { text: buildCoordinatorProtocol({ provider }) };
        }
        const agentId = context.agent.id?.trim();
        const handle = agentId ? paseo.agents.ref(agentId) : undefined;
        const live = (await handle?.refresh().catch(() => null))?.agent as
          | {
              parentAgentId?: string | null;
              title?: string | null;
              labels?: Record<string, string>;
              metadata?: Record<string, unknown>;
            }
          | undefined;
        const currentMeta = (live?.metadata ??
          context.agent.metadata ??
          {}) as Record<string, unknown>;
        const currentTitle = live?.title ?? context.agent.title;
        const saved = savedTaskDirectives(currentMeta);
        const conversationDirectives = resolveConversationDirectives(
          currentMeta,
          currentTitle,
        );
        const explicitPreset = args.preset?.trim() || undefined;
        const { config: currentConfig } = loadAndUpgradeConfig();
        const validConversationOverride =
          conversationDirectives.teamOverride &&
          Object.hasOwn(
            currentConfig.teams,
            conversationDirectives.teamOverride,
          )
            ? conversationDirectives.teamOverride
            : undefined;
        const resolved = await resolveTeamGuideForCwd(paseo, cwd, {
          ...(parsed ?? conversationDirectives),
          teamOverride:
            explicitPreset ?? parsed?.teamOverride ?? validConversationOverride,
          providerCooldowns: options?.getProviderCooldowns?.(),
          provider,
        });
        const isSubagent = isTeamSubagentAgent({
          parentAgentId: live?.parentAgentId ?? context.agent.parentAgentId,
          title: currentTitle,
          labels: live?.labels,
          metadata: currentMeta,
        });
        const metadataPatch: {
          [TEAM_ENABLED_METADATA_KEY]?: true;
          [TEAM_DIRECTIVES_METADATA_KEY]?: TaskDirectives;
        } = {};
        if (currentMeta[TEAM_ENABLED_METADATA_KEY] !== true) {
          metadataPatch[TEAM_ENABLED_METADATA_KEY] = true;
        }
        if (
          explicitPreset &&
          !isSubagent &&
          !currentMeta[TEAM_HANDOFF_TO_METADATA_KEY]
        ) {
          const nextDirectives = mergeTeamOverrideInDirectives(
            currentMeta,
            resolved.teamName,
          );
          if (saved?.teamOverride !== resolved.teamName) {
            metadataPatch[TEAM_DIRECTIVES_METADATA_KEY] = nextDirectives;
          }
        } else if (
          saved === undefined &&
          validConversationOverride &&
          !isSubagent &&
          !currentMeta[TEAM_HANDOFF_TO_METADATA_KEY]
        ) {
          metadataPatch[TEAM_DIRECTIVES_METADATA_KEY] = {
            ...conversationDirectives,
            teamOverride: validConversationOverride,
          };
        }
        if (Object.keys(metadataPatch).length > 0) {
          await handle?.setMetadata?.(metadataPatch).catch(() => {});
        }
        const isTemporaryRawArgsOverride = Boolean(
          !explicitPreset &&
          parsed?.teamOverride &&
          parsed.teamOverride !== validConversationOverride,
        );
        if (
          !isSubagent &&
          agentId &&
          resolved.rosterSnapshot &&
          !isTemporaryRawArgsOverride
        ) {
          options?.onRosterSeen?.(agentId, resolved.rosterSnapshot);
        }
        return {
          text:
            args.section === "roster" && !resolved.unset.length
              ? resolved.rosterLines.join("\n")
              : resolved.guide,
        };
      } catch (err) {
        return {
          text: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  });
}

function reviewerOverlapNote(
  authors: LiveAgentRecord[],
  reviewerModel: string | null,
  workspaceId: string | null | undefined,
  cwd: string,
): string {
  if (!reviewerModel) return "";
  const sameWorkspace = (rec: LiveAgentRecord) =>
    workspaceId && rec.workspaceId
      ? workspaceId === rec.workspaceId
      : Boolean(cwd && cwd === rec.cwd);
  const author = authors.sort(
    (a, b) =>
      Number(sameWorkspace(b)) - Number(sameWorkspace(a)) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      b.createdAt.localeCompare(a.createdAt),
  )[0];
  if (!author?.model || reviewerModel !== `${author.provider}/${author.model}`)
    return "";
  return `\nSame-model review: this reviewer and ${inferTeamRole(author)} \`${author.id}\` both use \`${reviewerModel}\`. Check whether a cross-model reviewer slot is preferred.`;
}

const DISPATCH_USAGE_TTL_MS = 30_000;

export interface TurnRosterObservationSnapshot {
  /** Persisted turn-start baseline (`outbox.lastSeenRosters`), immutable within a turn. */
  baseline?: Pick<RosterSnapshot, "hash" | "teamName" | "roles">;
  /** Latest drifted roster actually surfaced via tool responses in this turn. */
  surfaced?: {
    generation: number;
    snapshot: RosterSnapshot;
    comparedAgainst?: Pick<RosterSnapshot, "hash" | "teamName" | "roles">;
    acknowledgedSlots: ReadonlySet<string>;
  };
  /** Most recent hash already notified in this turn (including queued callbacks). */
  lastNotifiedHash?: string;
}

export interface RosterSyncPort {
  captureEntryObservation(agentId: string): TurnRosterObservationSnapshot;
  recordTurnRosterSurfaced(
    agentId: string,
    snapshot: RosterSnapshot,
    rejectedSlotKey?: string,
  ): void;
  commitSeenRoster(agentId: string, snapshot: RosterSnapshot): void;
}

export interface TeamDispatchToolOptions {
  now?: () => number;
  getProviderCooldowns?: () => ReadonlyMap<string, number>;
  rosterSync?: RosterSyncPort;
  getLastSeenRoster?: (
    agentId: string,
  ) => Pick<RosterSnapshot, "hash" | "teamName" | "roles"> | undefined;
  recordSeenRoster?: (agentId: string, snapshot: RosterSnapshot) => void;
  runInCoordinatorLock?: <T>(
    paseo: PaseoApi,
    agent: {
      id: string;
      parentAgentId?: string | null;
      labels?: Record<string, string> | null;
      metadata?: Record<string, unknown> | null;
    },
    task: () => Promise<T>,
  ) => Promise<T>;
  resolveSupersededTarget?: (
    paseo: PaseoApi,
    agentId: string,
    metadataHint?: Record<string, unknown> | null,
  ) => Promise<string | null>;
  resolveCurrentSubagentId?: (
    paseo: PaseoApi,
    subagentId: string,
  ) => Promise<string>;
}

/**
 * Plugin-owned team dispatch tool (`paseo_team_dispatch`):
 * - Creates or reuses role subagents via Paseo's public SDK (`workspace.agents.create` / `ref.send`)
 *   so ZERO static host `finish-subscriptions` are bound to an old coordinator ID.
 * - Enforces hard coordinator fencing inside the per-team lock so a superseded coordinator
 *   can never dispatch new work or message team members after handoff.
 */
export function createTeamDispatchTool(
  options?: TeamDispatchToolOptions,
): AgentToolDefinition {
  const now = options?.now ?? Date.now;
  const fallbackTurnStates = new Map<
    string,
    {
      baselineRef?: Pick<RosterSnapshot, "hash" | "teamName" | "roles">;
      baselineHash?: string;
      generation: number;
      snapshot: RosterSnapshot;
      comparedAgainst?: Pick<RosterSnapshot, "hash" | "teamName" | "roles">;
      acknowledgedSlots: Set<string>;
    }
  >();
  const captureEntryObservation = (
    agentId: string,
  ): TurnRosterObservationSnapshot => {
    if (options?.rosterSync) {
      return options.rosterSync.captureEntryObservation(agentId);
    }
    const baseline = options?.getLastSeenRoster?.(agentId);
    let surfaced = fallbackTurnStates.get(agentId);
    if (
      surfaced &&
      (surfaced.baselineHash !== baseline?.hash ||
        surfaced.baselineRef !== baseline)
    ) {
      fallbackTurnStates.delete(agentId);
      surfaced = undefined;
    }
    return {
      ...(baseline ? { baseline } : {}),
      ...(surfaced
        ? {
            surfaced: {
              generation: surfaced.generation,
              snapshot: surfaced.snapshot,
              ...(surfaced.comparedAgainst
                ? { comparedAgainst: surfaced.comparedAgainst }
                : {}),
              acknowledgedSlots: new Set(surfaced.acknowledgedSlots),
            },
            lastNotifiedHash: surfaced.snapshot.hash,
          }
        : {}),
    };
  };
  const recordTurnRosterSurfaced = (
    agentId: string,
    snapshot: RosterSnapshot,
    rejectedSlotKey?: string,
  ): void => {
    if (options?.rosterSync) {
      options.rosterSync.recordTurnRosterSurfaced(
        agentId,
        snapshot,
        rejectedSlotKey,
      );
      return;
    }
    const baseline = options?.getLastSeenRoster?.(agentId);
    let prev = fallbackTurnStates.get(agentId);
    if (
      prev &&
      (prev.baselineHash !== baseline?.hash || prev.baselineRef !== baseline)
    ) {
      fallbackTurnStates.delete(agentId);
      prev = undefined;
    }
    if (!prev || prev.snapshot.hash !== snapshot.hash) {
      fallbackTurnStates.set(agentId, {
        baselineRef: baseline,
        baselineHash: baseline?.hash,
        generation: (prev?.generation ?? 0) + 1,
        snapshot,
        comparedAgainst: prev?.snapshot ?? baseline,
        acknowledgedSlots: new Set(rejectedSlotKey ? [rejectedSlotKey] : []),
      });
    } else if (rejectedSlotKey) {
      prev.acknowledgedSlots.add(rejectedSlotKey);
    }
  };
  const commitBaselineRoster = (agentId: string, snapshot: RosterSnapshot) => {
    if (options?.rosterSync) {
      options.rosterSync.commitSeenRoster(agentId, snapshot);
    } else {
      options?.recordSeenRoster?.(agentId, snapshot);
    }
    fallbackTurnStates.delete(agentId);
  };
  const usageByClient = new WeakMap<
    PaseoApi,
    {
      cached?: { value: PaseoProviderUsageResult; expiresAt: number };
      inFlight?: Promise<PaseoProviderUsageResult | null>;
    }
  >();
  function readUsage(paseo: PaseoApi) {
    if (typeof paseo.providers?.listUsage !== "function") return null;
    let slot = usageByClient.get(paseo);
    if (!slot) {
      slot = {};
      usageByClient.set(paseo, slot);
    }
    if (slot.cached && now() < slot.cached.expiresAt) return slot.cached.value;
    return (slot.inFlight ??= Promise.resolve()
      .then(() => paseo.providers.listUsage())
      .then((value) => {
        if (value)
          slot.cached = { value, expiresAt: now() + DISPATCH_USAGE_TTL_MS };
        return value;
      })
      .catch(() => null)
      .finally(() => {
        slot.inFlight = undefined;
      }));
  }

  return defineAgentTool({
    name: "paseo_team_dispatch",
    title: "Dispatch Paseo Team Member",
    description:
      "Create a Paseo Team role subagent (Developer, DevOps, Expert, Plan Reviewer, or Code Reviewer) in the current workspace by default or in the target `workspaceId`. Send rework/follow-up to an existing Team subagent via `agentId`. Model, mode, thinking level, and team labels are filled automatically from the active preset.",
    input: z.object({
      role: z
        .enum([
          "developer",
          "devops",
          "expert",
          "plan-reviewer",
          "code-reviewer",
        ])
        .describe("Target team role to dispatch."),
      prompt: z
        .string()
        .min(1)
        .describe(
          "Task contract, review scope, or verified rework brief for this member.",
        ),
      agentId: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Existing subagent ID (full ID or unique 6+ char prefix) to reuse for rework or follow-up. Omit to create a new subagent.",
        ),
      workspaceId: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional target Paseo workspace ID for a new subagent in another active workspace of the same project. When reusing an agent, it must match the existing workspace.",
        ),
      slot: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe(
          "1-based reviewer slot number (1 for Reviewer #1, 2 for Reviewer #2). Defaults to 1.",
        ),
      title: z
        .string()
        .min(1)
        .optional()
        .describe("Optional tab title override for a newly created subagent."),
      scope: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional disjoint module/file scope label when dispatching parallel Developers.",
        ),
      group: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional internal grouping ID for related parallel or sequential dispatches (e.g. `dev-1`). Keep it internal; name concrete features or steps when talking to the user.",
        ),
      preset: z
        .string()
        .min(1)
        .optional()
        .describe("One-off preset for this dispatch only."),
      allowConcurrent: z
        .boolean()
        .optional()
        .describe(
          "Allow creating a read-only Expert or Reviewer while a Developer is actively running in the same workspace. Defaults to false to prevent premature dispatch before Developer completion.",
        ),
    }),
    async execute(args, context) {
      const caller = context?.agent;
      const cwd = caller?.cwd?.trim();
      const paseo = context?.paseo;
      if (!caller?.id || !cwd || !paseo) {
        return {
          text: "Missing active coordinator context or working directory.",
          isError: true,
        };
      }

      const initialMeta = (caller.metadata ?? {}) as Record<string, unknown>;
      if (
        caller.parentAgentId &&
        initialMeta[TEAM_SUBAGENT_METADATA_KEY] === true
      ) {
        return {
          text: "Team subagents cannot dispatch nested subagents.",
          isError: true,
        };
      }

      // Capture an immutable snapshot of the coordinator's observed roster and
      // acknowledged slots synchronously BEFORE waiting on `runLocked` so
      // concurrent `Promise.all` dispatches in the same LLM step never observe
      // each other's in-lock rejections or bypass slot-drift protection.
      const entryObs = captureEntryObservation(caller.id);

      const runLocked = <T>(task: () => Promise<T>): Promise<T> =>
        options?.runInCoordinatorLock
          ? options.runInCoordinatorLock(
              paseo,
              {
                id: caller.id,
                parentAgentId: caller.parentAgentId,
                metadata: initialMeta,
              },
              task,
            )
          : task();

      try {
        return await runLocked(async () => {
          const callerRef = paseo.agents.ref(caller.id);
          const refreshedCaller = (await callerRef.refresh().catch(() => null))
            ?.agent as
            | {
                workspaceId?: string | null;
                title?: string | null;
                metadata?: Record<string, unknown>;
              }
            | undefined;
          const liveCallerMeta: Record<string, unknown> = {
            ...initialMeta,
            ...(refreshedCaller?.metadata ?? {}),
          };

          const supersededBy = options?.resolveSupersededTarget
            ? await options.resolveSupersededTarget(
                paseo,
                caller.id,
                liveCallerMeta,
              )
            : typeof liveCallerMeta[TEAM_HANDOFF_TO_METADATA_KEY] ===
                  "string" &&
                String(liveCallerMeta[TEAM_HANDOFF_TO_METADATA_KEY]).trim()
              ? String(liveCallerMeta[TEAM_HANDOFF_TO_METADATA_KEY]).trim()
              : null;
          if (supersededBy) {
            return {
              text: `Coordinator ${caller.id} already handed off duties to ${supersededBy}; dispatch rejected.`,
              isError: true,
            };
          }

          if (
            liveCallerMeta[TEAM_ENABLED_METADATA_KEY] !== true &&
            typeof callerRef.setMetadata === "function"
          ) {
            await callerRef
              .setMetadata({ [TEAM_ENABLED_METADATA_KEY]: true })
              .catch(() => {});
          }

          const callerWs = refreshedCaller?.workspaceId ?? caller.workspaceId;
          const requestedWs = args.workspaceId?.trim();
          if (requestedWs === "") {
            return {
              text: "Target workspace ID cannot be blank.",
              isError: true,
            };
          }

          const callerTitle = refreshedCaller?.title ?? caller.title;
          const persistedDirectives = savedTaskDirectives(liveCallerMeta);
          const conversationDirectives = resolveConversationDirectives(
            liveCallerMeta,
            callerTitle,
          );
          const savedPreset = conversationDirectives.teamOverride;
          const explicitPreset = args.preset?.trim();
          const rosterTool = formatPaseoToolName(
            "paseo_team_roster",
            caller.provider,
          );
          const presetNote = (config: PaseoTeamConfig) => {
            if (!explicitPreset || !Object.hasOwn(config.teams, explicitPreset))
              return "";
            const current =
              savedPreset && Object.hasOwn(config.teams, savedPreset)
                ? savedPreset
                : resolveEffectiveTeam(config, cwd).teamName;
            return current === explicitPreset
              ? ""
              : `\nThis preset override applies only to this dispatch. Call \`${rosterTool}({ preset: ${JSON.stringify(explicitPreset)} })\` to switch the conversation preset.`;
          };

          // Use one list request for lineage, reviewer independence and the developer guard.
          const authorRole =
            args.role === "code-reviewer"
              ? "developer"
              : args.role === "plan-reviewer"
                ? "expert"
                : null;
          const loadTeam = async () => {
            const liveMap = await fetchLiveAgentMap(paseo);
            const rawGroup = liveCallerMeta[TEAM_HANDOFF_GROUP_METADATA_KEY];
            const ids = collectGroupCoordinatorIds(liveMap, caller.id, {
              groupId:
                typeof rawGroup === "string" ? rawGroup.trim() : undefined,
            });
            const members = [...liveMap.values()].filter(
              (rec) =>
                rec.id !== caller.id &&
                !rec.background &&
                !rec.archivedAt &&
                !rec.handoffTo &&
                rec.isTeamSubagent &&
                rec.parentAgentId &&
                ids.has(rec.parentAgentId),
            );
            const authors = authorRole
              ? members.filter(
                  (rec) =>
                    canLinkTeamWorkspaces(rec, callerWs) &&
                    inferTeamRole(rec) === authorRole,
                )
              : [];
            return { ids, members, authors };
          };

          // 1. Reuse existing subagent session (rework / follow-up / next step)
          if (args.agentId?.trim()) {
            const rawTargetId = args.agentId.trim();
            let targetId = options?.resolveCurrentSubagentId
              ? await options.resolveCurrentSubagentId(paseo, rawTargetId)
              : rawTargetId;
            if (targetId === caller.id) {
              return {
                text: "Cannot dispatch a team subagent prompt to the coordinator itself.",
                isError: true,
              };
            }

            const loadTarget = async (ref: PaseoAgentHandle) => {
              try {
                const snap = (await ref.refresh())?.agent;
                return {
                  snap,
                  record: toLiveAgentRecord(snap),
                  usable:
                    snap &&
                    !snap.archivedAt &&
                    (snap.status !== "closed" || isResumableClosedAgent(snap)),
                };
              } catch (err) {
                return {
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            };

            let targetRef = paseo.agents.ref(targetId);
            let target = await loadTarget(targetRef);

            const team =
              authorRole ||
              !target.usable ||
              target.record?.parentAgentId !== caller.id
                ? await loadTeam()
                : null;
            const groupCoordIds = team?.ids ?? new Set([caller.id]);
            const belongsToTeam = (rec: LiveAgentRecord) =>
              rec.id !== caller.id &&
              !rec.background &&
              rec.isTeamSubagent &&
              rec.parentAgentId !== null &&
              groupCoordIds.has(rec.parentAgentId) &&
              canLinkTeamWorkspaces(rec, callerWs);

            let reusableCandidates: LiveAgentRecord[] = [];
            if (!target.usable && team) {
              reusableCandidates = team.members.filter(
                (rec) =>
                  canLinkTeamWorkspaces(rec, callerWs) &&
                  (rec.status !== "closed" || rec.resumableClosed === true),
              );

              // Resolve a unique 6+ char prefix inside the same team tree safely.
              if (rawTargetId.length >= 6) {
                const prefixMatches = reusableCandidates.filter((rec) =>
                  rec.id.startsWith(rawTargetId),
                );
                if (prefixMatches.length === 1) {
                  const matchedId = prefixMatches[0].id;
                  targetId = options?.resolveCurrentSubagentId
                    ? await options.resolveCurrentSubagentId(paseo, matchedId)
                    : matchedId;
                  targetRef = paseo.agents.ref(targetId);
                  target = await loadTarget(targetRef);
                }
              }
            }

            const { snap: usableSnap, record, error: refreshError } = target;
            if (!target.usable || !usableSnap) {
              const sorted = [...reusableCandidates].sort((a, b) => {
                const aRole = inferTeamRole({
                  labels: a.labels,
                  title: a.title,
                });
                const bRole = inferTeamRole({
                  labels: b.labels,
                  title: b.title,
                });
                const aMatch = aRole === args.role ? 0 : 1;
                const bMatch = bRole === args.role ? 0 : 1;
                if (aMatch !== bMatch) return aMatch - bMatch;
                return b.updatedAt.localeCompare(a.updatedAt);
              });
              const candidateLines = sorted.slice(0, 6).map((rec) => {
                const roleLabel =
                  inferTeamRole({ labels: rec.labels, title: rec.title }) ??
                  "subagent";
                const statusTag =
                  rec.status === "closed" && rec.resumableClosed
                    ? "closed (resumable)"
                    : rec.status;
                return `- \`${rec.id}\` | ${roleLabel} | ${statusTag} | ${rec.title || roleLabel}`;
              });
              const hint =
                candidateLines.length > 0
                  ? `\nReusable subagents in this team:\n${candidateLines.join("\n")}\nRetry with one of the IDs above (or omit \`agentId\` to create a new one).`
                  : "";
              const reasonText = usableSnap?.archivedAt
                ? `Subagent ${targetId} is archived and cannot be reused.`
                : usableSnap?.status === "closed"
                  ? `Subagent ${targetId} is closed and cannot be resumed (session persistence unavailable).`
                  : refreshError
                    ? `Failed to read subagent ${targetId}: ${refreshError}.`
                    : `Subagent ${targetId} was not found or is no longer active.`;
              return {
                text: `${reasonText}${hint}`,
                isError: true,
              };
            }

            if (!record || !belongsToTeam(record)) {
              return {
                text: `Subagent ${targetId} does not belong to this team.`,
                isError: true,
              };
            }
            if (requestedWs && requestedWs !== usableSnap.workspaceId) {
              return {
                text: `Subagent ${targetId} cannot move to a different workspace. Omit \`workspaceId\` to reuse its session or omit \`agentId\` to create a new session in the target workspace.`,
                isError: true,
              };
            }

            if (hasActiveTurn(usableSnap)) {
              return {
                text: `Subagent ${targetId} is still running its current turn; wait for its completion report before sending the next task.`,
                isError: true,
              };
            }

            const trimmedReuseGroup = args.group?.trim() || "";
            const trimmedReuseScope = args.scope?.trim() || "";
            const currentEffectiveGroup = readTeamGroupId(
              usableSnap.labels,
              usableSnap.metadata,
            );
            const currentEffectiveScope = readTeamScopeLabel(
              usableSnap.labels,
              usableSnap.metadata,
            );
            const reuseMetaPatch: Record<string, string | boolean> = {};
            if (usableSnap.metadata?.[TEAM_DISPATCHED_METADATA_KEY] !== true) {
              reuseMetaPatch[TEAM_SUBAGENT_METADATA_KEY] = true;
              reuseMetaPatch[TEAM_DISPATCHED_METADATA_KEY] = true;
            }
            if (trimmedReuseGroup) {
              if (trimmedReuseGroup !== currentEffectiveGroup) {
                reuseMetaPatch[TEAM_ACTIVE_GROUP_METADATA_KEY] =
                  trimmedReuseGroup;
              }
            } else if (currentEffectiveGroup !== null) {
              reuseMetaPatch[TEAM_ACTIVE_GROUP_METADATA_KEY] = "";
            }
            if (
              trimmedReuseScope &&
              trimmedReuseScope !== currentEffectiveScope
            ) {
              reuseMetaPatch[TEAM_ACTIVE_SCOPE_METADATA_KEY] =
                trimmedReuseScope;
            }
            if (
              Object.keys(reuseMetaPatch).length > 0 &&
              typeof targetRef.setMetadata === "function"
            ) {
              await targetRef.setMetadata(reuseMetaPatch).catch(() => {});
            }

            let notes = reviewerOverlapNote(
              team?.authors ?? [],
              record.model ? `${record.provider}/${record.model}` : null,
              record.workspaceId,
              record.cwd,
            );
            if (explicitPreset) {
              notes += "\nA reused subagent keeps its existing model.";
              try {
                notes += presetNote(loadConfig().config);
              } catch {
                // An unavailable preset must not prevent follow-up on an existing session.
              }
            }
            const resumedFromClosed = usableSnap.status === "closed";
            // Preserve the follow-up scope verbatim, especially for R2.
            try {
              if (!(await sendFromAgent(targetRef, args.prompt, caller.id))) {
                return {
                  text: "Subagent unavailable. Wait for its current turn to finish.",
                  isError: true,
                };
              }
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              return {
                text: resumedFromClosed
                  ? `Failed to resume closed subagent \`${targetId}\`: ${detail}. Omit \`agentId\` to create a fresh subagent if needed.`
                  : detail,
                isError: true,
              };
            }
            return {
              text: `${resumedFromClosed ? "Resumed and sent" : "Sent"} follow-up task to ${args.role} subagent \`${targetId}\`. Once all intended dispatches for this step are sent, end your turn and wait for \`[Team Subagent Result]\` without polling or setting timers.${notes}`,
              structuredContent: {
                agentId: targetId,
                role: args.role,
                mode: "reused",
                ...(resumedFromClosed ? { resumedFromClosed: true } : {}),
              },
            };
          }

          // 2. Validate explicit placement before querying the provider roster.
          const targetWorkspaceId = requestedWs ?? callerWs;
          const workspace =
            targetWorkspaceId && typeof paseo.workspaces?.ref === "function"
              ? paseo.workspaces.ref(targetWorkspaceId)
              : null;
          let targetWorkspaceDir = cwd;
          if (requestedWs) {
            const target = await workspace?.refresh().catch(() => null);
            if (!target?.workspaceDirectory?.trim() || target.archivingAt) {
              return {
                text: `Target workspace \`${requestedWs}\` was not found or is archived.`,
                isError: true,
              };
            }
            targetWorkspaceDir = target.workspaceDirectory.trim();
            if (callerWs && requestedWs !== callerWs && target.projectId) {
              const origin = await paseo.workspaces
                .ref(callerWs)
                .refresh()
                .catch(() => null);
              if (
                origin?.projectId &&
                origin.projectId !== target.projectId &&
                resolveProjectKey(cwd) !==
                  resolveProjectKey(target.workspaceDirectory)
              ) {
                return {
                  text: `Target workspace \`${requestedWs}\` belongs to a different project.`,
                  isError: true,
                };
              }
            }
          }

          // Guard against premature review or expert dispatch while a Developer
          // in the same team and workspace is still running its active turn.
          const guardDeveloper =
            (authorRole !== null || args.role === "expert") &&
            !args.allowConcurrent;
          const { members, authors } =
            authorRole || guardDeveloper
              ? await loadTeam()
              : { members: [], authors: [] };
          if (guardDeveloper) {
            const requestedGroup = args.group?.trim();
            const runningDevelopers = members.filter((rec) => {
              if (inferTeamRole(rec) !== "developer") return false;
              if (!hasActiveTurn(rec)) return false;
              if (requestedGroup && rec.groupId?.trim() === requestedGroup) {
                return false;
              }
              if (targetWorkspaceId && rec.workspaceId) {
                return rec.workspaceId === targetWorkspaceId;
              }
              return Boolean(rec.cwd && rec.cwd === targetWorkspaceDir);
            });
            if (runningDevelopers.length > 0) {
              const devList = runningDevelopers
                .map(
                  (d) =>
                    `\`${d.id}\` (${d.title || "Developer"}, status: ${d.status})`,
                )
                .join(", ");
              return {
                text: `Developer subagent ${devList} is still actively running in this workspace. Wait for its \`[Team Subagent Result]\` before dispatching ${args.role}, and do not infer results before completion. Pass \`allowConcurrent: true\` only if you intentionally want read-only ${args.role} work in parallel with the active Developer.`,
                isError: true,
              };
            }
          }

          const { providers } = await readProviderCatalog(paseo, cwd);
          const { config } = loadAndUpgradeConfig();
          const validConversationPreset =
            savedPreset && Object.hasOwn(config.teams, savedPreset)
              ? savedPreset
              : undefined;
          if (
            persistedDirectives === undefined &&
            validConversationPreset &&
            typeof callerRef.setMetadata === "function"
          ) {
            await callerRef
              .setMetadata({
                [TEAM_DIRECTIVES_METADATA_KEY]: {
                  ...conversationDirectives,
                  teamOverride: validConversationPreset,
                },
              })
              .catch(() => {});
          }
          const conversationEff = resolveEffectiveTeam(
            config,
            cwd,
            validConversationPreset
              ? { teamOverride: validConversationPreset }
              : undefined,
          );
          const isOneOffDifferentPreset = Boolean(
            explicitPreset && explicitPreset !== conversationEff.teamName,
          );
          const eff = isOneOffDifferentPreset
            ? resolveEffectiveTeam(config, cwd, {
                teamOverride: explicitPreset,
              })
            : conversationEff;
          const unset = unsetRoles(eff.preset, "en");
          if (unset.length > 0) {
            return {
              text: `Preset "${eff.teamName}" has unset role models: ${unset.join(", ")}. Ask the user to configure them in Team settings first, or call \`${rosterTool}\` with \`section="roster"\` to refresh the active preset roster.`,
              isError: true,
            };
          }

          const currentRosterSnapshot = !isOneOffDifferentPreset
            ? computeRosterSnapshot(eff, providers)
            : null;
          let rosterUpdatedNote = "";
          let surfaceRosterOnSuccess = false;
          let seedRosterOnSuccess = false;

          if (currentRosterSnapshot) {
            const isExplicitReviewerSlot =
              args.slot !== undefined &&
              (args.role === "code-reviewer" || args.role === "plan-reviewer");
            const slotKey = isExplicitReviewerSlot
              ? `${args.role}:${args.slot}`
              : undefined;
            const slotModelOf = (
              snap: Pick<RosterSnapshot, "roles">,
            ): string | undefined => {
              const idx = (args.slot ?? 1) - 1;
              return args.role === "plan-reviewer"
                ? snap.roles.planReviewers[idx]
                : snap.roles.codeReviewers[idx];
            };
            const rejectSlotDrift = (
              fromSnap: Pick<RosterSnapshot, "teamName" | "roles">,
            ) => {
              recordTurnRosterSurfaced(
                caller.id,
                currentRosterSnapshot,
                slotKey,
              );
              const rosterNotice = buildTeamRosterUpdatedNotice({
                previousTeamName: fromSnap.teamName,
                teamName: currentRosterSnapshot.teamName,
                rosterLines: currentRosterSnapshot.rosterLines,
              });
              const dispatchToolName = formatPaseoToolName(
                "paseo_team_dispatch",
                caller.provider,
              );
              const prevModel = slotModelOf(fromSnap);
              const currModel = slotModelOf(currentRosterSnapshot);
              const prevLabel = prevModel ? `\`${prevModel}\`` : "none";
              const currLabel = currModel ? `\`${currModel}\`` : "out of range";
              return {
                text: [
                  `Dispatch rejected to prevent silent misrouting: \`role="${args.role}", slot=${args.slot}\` changed from ${prevLabel} to ${currLabel} since your last seen roster.`,
                  "",
                  rosterNotice,
                  "",
                  `Retry \`${dispatchToolName}\` immediately using the updated \`slot\` from the roster above.`,
                ].join("\n"),
                isError: true,
              };
            };

            if (!entryObs.baseline) {
              seedRosterOnSuccess = true;
            } else if (!entryObs.surfaced) {
              // Rule 2.2: no drift surfaced yet in this turn; compare against baseline.
              if (currentRosterSnapshot.hash !== entryObs.baseline.hash) {
                if (
                  isExplicitReviewerSlot &&
                  slotModelOf(entryObs.baseline) !==
                    slotModelOf(currentRosterSnapshot)
                ) {
                  return rejectSlotDrift(entryObs.baseline);
                }
                surfaceRosterOnSuccess = true;
                if (entryObs.lastNotifiedHash !== currentRosterSnapshot.hash) {
                  rosterUpdatedNote = `\n\n${buildTeamRosterUpdatedNotice({
                    previousTeamName: entryObs.baseline.teamName,
                    teamName: currentRosterSnapshot.teamName,
                    rosterLines: currentRosterSnapshot.rosterLines,
                  })}`;
                }
              }
            } else {
              // Rule 2.3: coordinator already observed `S = entryObs.surfaced.snapshot`
              // in an earlier completed step of this turn.
              const S = entryObs.surfaced.snapshot;
              if (currentRosterSnapshot.hash !== S.hash) {
                // Sub-branch 3a: second drift or A -> B -> A flip-back!
                if (
                  isExplicitReviewerSlot &&
                  slotModelOf(S) !== slotModelOf(currentRosterSnapshot)
                ) {
                  return rejectSlotDrift(S);
                }
                surfaceRosterOnSuccess = true;
                if (entryObs.lastNotifiedHash !== currentRosterSnapshot.hash) {
                  rosterUpdatedNote = `\n\n${buildTeamRosterUpdatedNotice({
                    previousTeamName: S.teamName,
                    teamName: currentRosterSnapshot.teamName,
                    rosterLines: currentRosterSnapshot.rosterLines,
                  })}`;
                }
              } else if (
                isExplicitReviewerSlot &&
                slotKey &&
                !entryObs.surfaced.acknowledgedSlots.has(slotKey)
              ) {
                // Sub-branch 3b: config remained at S, check unacknowledged slot
                // against the roster version superseded when S was surfaced.
                const referenceSnap =
                  entryObs.surfaced.comparedAgainst ?? entryObs.baseline;
                if (
                  slotModelOf(referenceSnap) !==
                  slotModelOf(currentRosterSnapshot)
                ) {
                  return rejectSlotDrift(referenceSnap);
                }
              }
            }
          }

          const seats =
            args.role === "plan-reviewer"
              ? eff.preset.planReviewers
              : args.role === "code-reviewer"
                ? eff.preset.codeReviewers
                : undefined;
          if (seats && args.slot !== undefined && args.slot > seats.length) {
            return {
              text: `Preset "${eff.teamName}" only configures ${seats.length} ${args.role} seat(s), so \`slot=${args.slot}\` is out of range. Call \`${rosterTool}\` with \`section="roster"\` to refresh the active preset roster.`,
              isError: true,
            };
          }
          const slotIndex = seats
            ? Math.min(seats.length - 1, (args.slot ?? 1) - 1)
            : undefined;
          const spec = memberSpec(eff.preset, args.role, slotIndex ?? 0);

          const usageResponse = spec.fallbacks?.length
            ? await readUsage(paseo)
            : null;
          const launch = resolveRoleLaunchSpec({
            role: args.role,
            spec,
            catalog: providers,
            usageResponse,
            providerCooldowns: options?.getProviderCooldowns?.(),
          });

          const trimmedScope = args.scope?.trim();
          const trimmedGroup = args.group?.trim();
          const labels: Record<string, string> = {
            [TEAM_ROLE_LABEL_KEY]: args.role,
            ...(slotIndex !== undefined
              ? { [TEAM_SLOT_LABEL_KEY]: String(slotIndex) }
              : {}),
            ...(trimmedScope ? { [TEAM_SCOPE_LABEL_KEY]: trimmedScope } : {}),
            ...(trimmedGroup ? { [TEAM_GROUP_LABEL_KEY]: trimmedGroup } : {}),
          };

          const defaultTitle =
            args.role === "developer"
              ? trimmedScope
                ? `Developer (${trimmedScope})`
                : "Developer"
              : args.role === "devops"
                ? trimmedScope
                  ? `DevOps (${trimmedScope})`
                  : "DevOps"
                : args.role === "expert"
                  ? "Expert"
                  : args.role === "plan-reviewer"
                    ? `Plan Reviewer #${(slotIndex ?? 0) + 1}`
                    : `Code Reviewer #${(slotIndex ?? 0) + 1}`;
          const resolvedTitle = args.title?.trim() || defaultTitle;

          const createPayload = {
            parent: callerRef,
            config: launch.config,
            title: resolvedTitle,
            labels,
            metadata: {
              [TEAM_SUBAGENT_METADATA_KEY]: true,
              [TEAM_DISPATCHED_METADATA_KEY]: true,
              ...(launch.config.modeId
                ? { [TEAM_LAUNCH_MODE_METADATA_KEY]: launch.config.modeId }
                : {}),
              ...(explicitPreset
                ? {
                    [TEAM_DIRECTIVES_METADATA_KEY]: {
                      teamOverride: eff.teamName,
                    },
                  }
                : {}),
            } as unknown as Record<string, never>,
            prompt: withMemberFocus(args.prompt, spec.focus, args.role),
          };

          const notes =
            presetNote(config) +
            reviewerOverlapNote(
              authors,
              launch.config.provider,
              targetWorkspaceId,
              targetWorkspaceDir,
            );
          const createdHandle = workspace
            ? await workspace.agents.create(createPayload)
            : await paseo.agents.create({
                ...createPayload,
                cwd,
              });

          if (currentRosterSnapshot) {
            if (seedRosterOnSuccess) {
              commitBaselineRoster(caller.id, currentRosterSnapshot);
            } else if (surfaceRosterOnSuccess) {
              recordTurnRosterSurfaced(caller.id, currentRosterSnapshot);
            }
          }

          return {
            text: `Dispatched ${resolvedTitle} (\`${createdHandle.id}\` · \`${launch.config.provider}\`). Once all intended dispatches for this step are sent, end your turn and wait for \`[Team Subagent Result]\` without polling or setting timers.${notes}${rosterUpdatedNote}`,
            structuredContent: {
              agentId: createdHandle.id,
              workspaceId: targetWorkspaceId,
              role: args.role,
              provider: launch.config.provider,
              mode: "created",
            },
          };
        });
      } catch (err) {
        return {
          text: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  });
}

export interface PendingQuestionItem {
  id?: unknown;
  header?: unknown;
  question?: unknown;
  title?: unknown;
  allowEmpty?: unknown;
}

export interface PendingQuestionPermission {
  id?: unknown;
  kind?: unknown;
  provider?: unknown;
  name?: unknown;
  input?: unknown;
  metadata?: unknown;
}

function readNonEmptyStringField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Translates an ordered `answers` string array into the exact provider-compatible
 * `updatedInput.answers` dictionary expected by Paseo's `respondToPermission`.
 *
 * Keeping dynamic question headers / full question texts out of LLM tool argument
 * keys avoids tool-call serializers (such as Antigravity/Gemini `call_mcp_tool`)
 * corrupting spaced or quoted keys with literal quote characters, and hides
 * provider-specific lookup conventions (Codex async `id`/`Question N`, Codex sync
 * `header`, Claude `question`/`header`, OpenCode/OMP/Pi `header`).
 */
export function buildQuestionAnswersPayload(
  pending: PendingQuestionPermission,
  rawAnswers: readonly string[],
):
  | { ok: true; answersMap: Record<string, string> }
  | { ok: false; error: string } {
  const inputObj =
    pending.input &&
    typeof pending.input === "object" &&
    !Array.isArray(pending.input)
      ? (pending.input as Record<string, unknown>)
      : null;
  const metaObj =
    pending.metadata &&
    typeof pending.metadata === "object" &&
    !Array.isArray(pending.metadata)
      ? (pending.metadata as Record<string, unknown>)
      : null;
  const questions = Array.isArray(inputObj?.questions)
    ? (inputObj.questions as PendingQuestionItem[])
    : [];

  if (questions.length === 0) {
    if (rawAnswers.length !== 1) {
      return {
        ok: false,
        error: `Expected 1 answer for this question card, got ${rawAnswers.length}.`,
      };
    }
    const value = (rawAnswers[0] ?? "").trim();
    if (!value) {
      return {
        ok: false,
        error: "Answer cannot be blank.",
      };
    }
    const fallbackKey =
      readNonEmptyStringField(metaObj?.answerHeader) ?? "Answer";
    return {
      ok: true,
      answersMap: { [fallbackKey]: value },
    };
  }

  if (rawAnswers.length !== questions.length) {
    const labels = questions.map((q, index) => {
      const label =
        readNonEmptyStringField(q?.header) ??
        readNonEmptyStringField(q?.question) ??
        readNonEmptyStringField(q?.title) ??
        `Question ${index + 1}`;
      return `${index + 1}: ${label}`;
    });
    return {
      ok: false,
      error: `Expected ${questions.length} answer${questions.length === 1 ? "" : "s"} for this question card (${labels.join("; ")}), got ${rawAnswers.length}.`,
    };
  }

  const headerCounts = new Map<string, number>();
  for (const q of questions) {
    const header = readNonEmptyStringField(q?.header);
    if (header) {
      headerCounts.set(header, (headerCounts.get(header) ?? 0) + 1);
    }
  }

  const provider = normalizeProviderId(
    readNonEmptyStringField(pending.provider),
  );
  const name = readNonEmptyStringField(pending.name);
  const isCodexAsync =
    provider === "codex" && name === "request_user_input_async";
  const answersMap: Record<string, string> = {};

  for (let index = 0; index < questions.length; index += 1) {
    const q = questions[index];
    const header = readNonEmptyStringField(q?.header);
    const qText =
      readNonEmptyStringField(q?.question) ?? readNonEmptyStringField(q?.title);
    const qId = readNonEmptyStringField(q?.id);
    const label = header ?? qText ?? `Question ${index + 1}`;
    const value = (rawAnswers[index] ?? "").trim();
    const allowEmpty = q?.allowEmpty === true;

    if (!value && !allowEmpty) {
      return {
        ok: false,
        error: `Answer #${index + 1} (${label}) cannot be blank.`,
      };
    }

    if (isCodexAsync) {
      answersMap[String(index)] = value;
      if (header && !Object.hasOwn(answersMap, header)) {
        answersMap[header] = value;
      }
      continue;
    }

    if (provider === "claude") {
      if (qText) {
        answersMap[qText] = value;
      }
      if (
        header &&
        headerCounts.get(header) === 1 &&
        !Object.hasOwn(answersMap, header)
      ) {
        answersMap[header] = value;
      }
      if (!qText && !header) {
        answersMap[qId ?? String(index)] = value;
      }
      continue;
    }

    // Codex sync (`request_user_input`), OpenCode v1/v2, OMP, Pi, and generic
    // question cards all look up answers by `question.header` when present.
    if (header && !Object.hasOwn(answersMap, header)) {
      answersMap[header] = value;
    } else if (qText && !Object.hasOwn(answersMap, qText)) {
      answersMap[qText] = value;
    } else if (qId && !Object.hasOwn(answersMap, qId)) {
      answersMap[qId] = value;
    } else {
      answersMap[String(index)] = value;
    }
  }

  return { ok: true, answersMap };
}

export interface TeamAnswerToolOptions {
  runInCoordinatorLock?: <T>(
    paseo: PaseoApi,
    agent: {
      id: string;
      parentAgentId?: string | null;
      metadata?: Record<string, unknown>;
    },
    task: () => Promise<T>,
  ) => Promise<T>;
  resolveSupersededTarget?: (
    paseo: PaseoApi,
    agentId: string,
    metadataHint?: Record<string, unknown> | null,
  ) => Promise<string | null>;
  resolveCurrentSubagentId?: (
    paseo: PaseoApi,
    subagentId: string,
  ) => Promise<string>;
  onQuestionResolved?: (options: {
    paseo: PaseoApi;
    coordinatorId: string;
    subagentId: string;
    requestId: string;
    behavior: "allow" | "deny";
    subagentSnapshot?: {
      status?: string;
      activeTurn?: unknown;
      archivedAt?: string | null;
      pendingPermissions?: unknown[];
    } | null;
  }) =>
    | Promise<{ hasPendingTurnReport: boolean } | void>
    | { hasPendingTurnReport: boolean }
    | void;
  onApprovalResolved?: (options: {
    subagentId: string;
    requestId: string;
  }) => void;
  confirmDelaysMs?: readonly number[];
}

const DEFAULT_QUESTION_CONFIRM_DELAYS_MS: readonly number[] = [
  50, 100, 200, 400, 750,
];

interface ConfirmedQuestionResult {
  resolved: boolean;
  snapshot?: {
    status?: string;
    activeTurn?: unknown;
    archivedAt?: string | null;
    pendingPermissions?: Array<{ id?: string; kind?: string }>;
  } | null;
}

async function confirmQuestionResolved(
  targetRef: PaseoAgentHandle,
  requestId: string,
  delaysMs: readonly number[],
): Promise<ConfirmedQuestionResult> {
  const checkGone = async (): Promise<ConfirmedQuestionResult | null> => {
    const refreshed = (await targetRef.refresh().catch(() => null))?.agent as
      ConfirmedQuestionResult["snapshot"] | undefined;
    if (!refreshed) return null;
    if (refreshed.archivedAt) return { resolved: true, snapshot: refreshed };
    const pending = Array.isArray(refreshed.pendingPermissions)
      ? refreshed.pendingPermissions
      : [];
    return {
      resolved: !pending.some((p) => p?.id === requestId),
      snapshot: refreshed,
    };
  };

  let latest = await checkGone();
  if (latest?.resolved) return latest;
  for (const ms of delaysMs) {
    if (ms > 0) {
      await new Promise((resolve) => setTimeout(resolve, ms));
    }
    latest = await checkGone();
    if (latest?.resolved) return latest;
  }
  return { resolved: false, snapshot: latest?.snapshot ?? null };
}

/**
 * Plugin-owned question & safe deny-and-steer responder (`paseo_team_answer`):
 * - Uses fixed ASCII parameter keys + an ordered `answers` string array so models
 *   never construct dynamic object keys (`"Question 1"`, full question text, etc.).
 * - Validates coordinator fencing and team subagent lineage (including post-handoff
 *   subagents).
 * - NEVER allows `behavior: "allow"` on non-question permissions (`tool`/`other`/
 *   `plan`/`mode`); DOES allow `behavior: "deny"` with an optional steering
 *   `message` on non-question cards so the coordinator can unblock a stuck
 *   subagent safely without granting extra permissions.
 * - Maps question answers to the exact provider payload shape and verifies closure.
 */
export function createTeamAnswerTool(
  options?: TeamAnswerToolOptions,
): AgentToolDefinition {
  const confirmDelaysMs =
    options?.confirmDelaysMs ?? DEFAULT_QUESTION_CONFIRM_DELAYS_MS;

  return defineAgentTool({
    name: "paseo_team_answer",
    title: "Answer Paseo Team Subagent Question",
    description:
      "Formally answer (or dismiss) a pending question card raised by one of your Paseo Team subagents, or deny-and-steer a blocked tool/plan/mode approval card with `behavior: 'deny'` and a steering `message`. Never approves non-question permissions.",
    input: z.object({
      agentId: z
        .string()
        .min(1)
        .describe(
          "Subagent ID (full ID or unique 6+ char prefix) that raised the pending question or approval request.",
        ),
      requestId: z
        .string()
        .min(1)
        .describe(
          "Pending requestId from the [Team Subagent Question] or [Team Subagent Awaiting Approval] notice.",
        ),
      answers: z
        .array(z.string())
        .min(1)
        .optional()
        .describe(
          "Ordered answer strings matching each entry in `questions` (for multi-select questions, join selected labels with ', '). Required when answering a question card (`behavior` omitted or 'allow').",
        ),
      behavior: z
        .enum(["allow", "deny"])
        .optional()
        .describe(
          "Defaults to 'allow' to submit `answers` to a question card; pass 'deny' to dismiss a question or safely deny-and-steer a blocked tool/plan/mode permission card.",
        ),
      message: z
        .string()
        .optional()
        .describe(
          "Optional dismissal reason or steering instruction when `behavior` is 'deny' (e.g. tell the subagent which safer alternative command or path to use).",
        ),
    }),
    async execute(args, context) {
      const caller = context?.agent;
      const paseo = context?.paseo;
      if (!caller?.id || !paseo) {
        return {
          text: "Missing active coordinator context.",
          isError: true,
        };
      }

      const initialMeta = (caller.metadata ?? {}) as Record<string, unknown>;
      if (
        caller.parentAgentId &&
        initialMeta[TEAM_SUBAGENT_METADATA_KEY] === true
      ) {
        return {
          text: "Team subagents cannot answer other subagents' question cards.",
          isError: true,
        };
      }

      const rawTargetId = args.agentId.trim();
      const requestId = args.requestId.trim();
      if (!rawTargetId || !requestId) {
        return {
          text: "Both `agentId` and `requestId` must be non-empty.",
          isError: true,
        };
      }

      const runLocked = <T>(task: () => Promise<T>): Promise<T> =>
        options?.runInCoordinatorLock
          ? options.runInCoordinatorLock(
              paseo,
              {
                id: caller.id,
                parentAgentId: caller.parentAgentId,
                metadata: initialMeta,
              },
              task,
            )
          : task();

      try {
        return await runLocked(async () => {
          const callerRef = paseo.agents.ref(caller.id);
          const refreshedCaller = (await callerRef.refresh().catch(() => null))
            ?.agent as
            | {
                workspaceId?: string | null;
                metadata?: Record<string, unknown>;
              }
            | undefined;
          const liveCallerMeta: Record<string, unknown> = {
            ...initialMeta,
            ...(refreshedCaller?.metadata ?? {}),
          };

          const supersededBy = options?.resolveSupersededTarget
            ? await options.resolveSupersededTarget(
                paseo,
                caller.id,
                liveCallerMeta,
              )
            : typeof liveCallerMeta[TEAM_HANDOFF_TO_METADATA_KEY] ===
                  "string" &&
                String(liveCallerMeta[TEAM_HANDOFF_TO_METADATA_KEY]).trim()
              ? String(liveCallerMeta[TEAM_HANDOFF_TO_METADATA_KEY]).trim()
              : null;
          if (supersededBy) {
            return {
              text: `Coordinator ${caller.id} already handed off duties to ${supersededBy}; question answer rejected.`,
              isError: true,
            };
          }

          const callerWs = refreshedCaller?.workspaceId ?? caller.workspaceId;

          let targetId = options?.resolveCurrentSubagentId
            ? await options.resolveCurrentSubagentId(paseo, rawTargetId)
            : rawTargetId;
          if (targetId === caller.id) {
            return {
              text: "Cannot answer a question card on the coordinator itself.",
              isError: true,
            };
          }

          type TargetSnap = {
            id?: string;
            provider?: string | null;
            archivedAt?: string | null;
            pendingPermissions?: PendingQuestionPermission[];
          };

          const loadTarget = async (ref: PaseoAgentHandle) => {
            try {
              const snap = (await ref.refresh())?.agent as
                TargetSnap | undefined;
              return {
                snap,
                record: toLiveAgentRecord(snap),
                usable: Boolean(snap && !snap.archivedAt),
              };
            } catch (err) {
              return {
                error: err instanceof Error ? err.message : String(err),
              };
            }
          };

          let targetRef = paseo.agents.ref(targetId);
          let target = await loadTarget(targetRef);

          const liveMap =
            !target.usable || target.record?.parentAgentId !== caller.id
              ? await fetchLiveAgentMap(paseo)
              : null;
          const rawGroup = liveCallerMeta[TEAM_HANDOFF_GROUP_METADATA_KEY];
          const groupCoordIds = liveMap
            ? collectGroupCoordinatorIds(liveMap, caller.id, {
                groupId:
                  typeof rawGroup === "string" ? rawGroup.trim() : undefined,
              })
            : new Set([caller.id]);
          const belongsToTeam = (rec: LiveAgentRecord) =>
            rec.id !== caller.id &&
            !rec.background &&
            rec.isTeamSubagent &&
            rec.parentAgentId !== null &&
            groupCoordIds.has(rec.parentAgentId) &&
            canLinkTeamWorkspaces(rec, callerWs);

          if (!target.usable && liveMap && rawTargetId.length >= 6) {
            const prefixMatches = [...liveMap.values()].filter(
              (rec) =>
                belongsToTeam(rec) &&
                !rec.archivedAt &&
                !rec.handoffTo &&
                rec.id.startsWith(rawTargetId),
            );
            if (prefixMatches.length === 1) {
              const matchedId = prefixMatches[0].id;
              targetId = options?.resolveCurrentSubagentId
                ? await options.resolveCurrentSubagentId(paseo, matchedId)
                : matchedId;
              targetRef = paseo.agents.ref(targetId);
              target = await loadTarget(targetRef);
            }
          }

          const { snap: targetSnap, record, error: refreshError } = target;
          if (!target.usable || !targetSnap) {
            return {
              text: `Subagent \`${rawTargetId}\` is not active or could not be loaded${refreshError ? ` (${refreshError})` : ""}.`,
              isError: true,
            };
          }
          let isOwnedSubagent = Boolean(record && belongsToTeam(record));
          if (
            !isOwnedSubagent &&
            record &&
            record.id !== caller.id &&
            !record.background &&
            record.isTeamSubagent &&
            record.parentAgentId &&
            canLinkTeamWorkspaces(record, callerWs) &&
            options?.resolveCurrentSubagentId
          ) {
            const ownerId = await options.resolveCurrentSubagentId(
              paseo,
              record.parentAgentId,
            );
            isOwnedSubagent = ownerId === caller.id;
          }
          if (!isOwnedSubagent) {
            return {
              text: `Agent \`${targetId}\` is not an active team subagent owned by coordinator \`${caller.id}\`.`,
              isError: true,
            };
          }

          const pendingList = Array.isArray(targetSnap.pendingPermissions)
            ? targetSnap.pendingPermissions
            : [];
          const pending = pendingList.find((p) => p?.id === requestId);
          const behavior = args.behavior ?? "allow";
          if (!pending) {
            if (behavior === "deny") {
              const otherPending = pendingList
                .filter((p) => typeof p?.id === "string")
                .map(
                  (p) => `\`${String(p.id)}\` (${String(p.kind ?? "unknown")})`,
                );
              if (otherPending.length > 0) {
                return {
                  text: `Request \`${requestId}\` was not found on \`${targetId}\`. Pending requestId(s): ${otherPending.join(", ")}.`,
                  isError: true,
                };
              }
            } else {
              const otherQuestions = pendingList
                .filter(
                  (p) => p?.kind === "question" && typeof p?.id === "string",
                )
                .map((p) => `\`${String(p.id)}\``);
              if (otherQuestions.length > 0) {
                return {
                  text: `Question \`${requestId}\` was not found on \`${targetId}\`. Pending question requestId(s): ${otherQuestions.join(", ")}.`,
                  isError: true,
                };
              }
            }
            return {
              text: `Request \`${requestId}\` on \`${targetId}\` is no longer pending (it may already have been answered, approved, or dismissed). Stop without re-sending.`,
              structuredContent: {
                agentId: targetId,
                requestId,
                behavior,
                status: "already_resolved",
              },
            };
          }

          const isQuestionCard = pending.kind === "question";
          if (!isQuestionCard && behavior !== "deny") {
            return {
              text: `Refused: request \`${requestId}\` on \`${targetId}\` has kind \`${String(pending.kind ?? "unknown")}\`, not \`question\`. \`paseo_team_answer\` NEVER approves tool/plan/mode permissions. Pass \`behavior: "deny"\` with a steering \`message\` to unblock the subagent onto a safe alternative, or ask the user to approve it in Paseo.`,
              isError: true,
            };
          }

          let response:
            | {
                behavior: "allow";
                updatedInput: { answers: Record<string, string> };
              }
            | {
                behavior: "deny";
                message?: string;
              };

          if (behavior === "deny") {
            const msg = args.message?.trim();
            response = {
              behavior: "deny",
              ...(msg ? { message: msg } : {}),
            };
          } else {
            if (!Array.isArray(args.answers) || args.answers.length === 0) {
              return {
                text: 'Provide a non-empty `answers` array matching the card\'s `questions` in order, or pass `behavior: "deny"` to dismiss.',
                isError: true,
              };
            }
            const built = buildQuestionAnswersPayload(
              {
                ...pending,
                provider: pending.provider ?? targetSnap.provider,
              },
              args.answers,
            );
            if (!built.ok) {
              return {
                text: built.error,
                isError: true,
              };
            }
            response = {
              behavior: "allow",
              updatedInput: { answers: built.answersMap },
            };
          }

          const requestLabel = isQuestionCard
            ? "question"
            : `${String(pending.kind ?? "permission")} permission`;

          try {
            await targetRef.respondToPermission({ requestId, response });
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            return {
              text: `Failed to submit response for ${requestLabel} \`${requestId}\` on \`${targetId}\`: ${detail}`,
              isError: true,
            };
          }

          const confirmation = await confirmQuestionResolved(
            targetRef,
            requestId,
            confirmDelaysMs,
          );
          if (!confirmation.resolved) {
            return {
              text: `Submitted response for ${requestLabel} \`${requestId}\` on \`${targetId}\`, but the card is still pending on Paseo. Check the request format or ask the user to resolve it directly in Paseo.`,
              isError: true,
            };
          }

          if (!isQuestionCard) {
            options?.onApprovalResolved?.({
              subagentId: targetId,
              requestId,
            });
          }

          const resolvedInfo =
            isQuestionCard || pending.kind === "plan"
              ? await options?.onQuestionResolved?.({
                  paseo,
                  coordinatorId: caller.id,
                  subagentId: targetId,
                  requestId,
                  behavior,
                  // A fast reply may finish before the closure check. For an answer
                  // keep the identity of the turn that actually held the question.
                  subagentSnapshot:
                    behavior === "allow" && record?.activeTurn
                      ? record
                      : (confirmation.snapshot ?? null),
                })
              : undefined;
          const hasPendingTurnReport = Boolean(
            resolvedInfo &&
            typeof resolvedInfo === "object" &&
            resolvedInfo.hasPendingTurnReport === true,
          );

          const deniedAndIdle =
            behavior === "deny" &&
            confirmation.snapshot &&
            !isTurnActivelyExecuting(confirmation.snapshot) &&
            !hasPendingPostTurnInteraction(confirmation.snapshot);
          const dispatchToolName = formatPaseoToolName(
            "paseo_team_dispatch",
            caller.provider,
          );

          if (!isQuestionCard) {
            return {
              text: hasPendingTurnReport
                ? `Denied ${requestLabel} \`${requestId}\` on \`${targetId}\`. Its completed turn report is queued for delivery; end your turn now and wait for \`[Team Subagent Result]\` before deciding whether to send a follow-up.`
                : deniedAndIdle
                  ? `Denied ${requestLabel} \`${requestId}\` on \`${targetId}\`. The subagent is now idle (no new turn started); send a follow-up via \`${dispatchToolName}\` with \`agentId\` if it should continue, or ask the user if approval is required.`
                  : `Denied ${requestLabel} \`${requestId}\` on \`${targetId}\` with steering feedback. End your turn now and wait for the subagent's report without polling or setting timers.`,
              structuredContent: {
                agentId: targetId,
                requestId,
                kind: pending.kind ?? "unknown",
                behavior,
                status: "denied",
                ...(hasPendingTurnReport ? { pendingTurnReport: true } : {}),
              },
            };
          }

          return {
            text:
              behavior === "deny"
                ? hasPendingTurnReport
                  ? `Dismissed question \`${requestId}\` on \`${targetId}\`. Its completed turn report is queued for delivery; end your turn now and wait for \`[Team Subagent Result]\` before deciding whether to send a follow-up.`
                  : deniedAndIdle
                    ? `Dismissed question \`${requestId}\` on \`${targetId}\`. The subagent is now idle (no new turn started); send a follow-up via \`${dispatchToolName}\` with \`agentId\` if it should continue, or ask the user if a decision is still required.`
                    : `Dismissed question \`${requestId}\` on \`${targetId}\`. End your turn or ask the user if a decision is still required.`
                : `Answered question \`${requestId}\` on \`${targetId}\` and closed the question card. End your turn now and wait for the subagent's report without polling or setting timers.`,
            structuredContent: {
              agentId: targetId,
              requestId,
              behavior,
              status: behavior === "deny" ? "dismissed" : "answered",
              ...(behavior === "deny" && hasPendingTurnReport
                ? { pendingTurnReport: true }
                : {}),
            },
          };
        });
      } catch (err) {
        return {
          text: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Live Paseo Agent Tree Graph (Single Source of Truth)
// ---------------------------------------------------------------------------

const ROLE_SLOT_SUFFIX = String.raw`(?:\s*(?:#?\d+|[一二三四]))?`;
const UNBRACKETED_ROLE_DELIM = String.raw`\s*(?:[:：\-–—·/]|$)`;

export function inferTeamRole(options: {
  labels?: Record<string, string>;
  title?: string | null;
}): Exclude<AgentRoleDto, "coordinator" | "subagent"> | null {
  const explicit = readTeamRoleLabel(options.labels);
  if (explicit) return explicit;

  const title = (options.title ?? "").trim();
  if (!title) return null;
  if (
    new RegExp(
      `^(?:\\[(?:Developer|开发(?:者|成员)?)${ROLE_SLOT_SUFFIX}\\]|(?:Developer|开发(?:者|成员)?)${ROLE_SLOT_SUFFIX}${UNBRACKETED_ROLE_DELIM})`,
      "i",
    ).test(title)
  ) {
    return "developer";
  }
  if (
    new RegExp(
      `^(?:\\[(?:DevOps|运维(?:部署)?)${ROLE_SLOT_SUFFIX}\\]|(?:DevOps|运维(?:部署)?)${ROLE_SLOT_SUFFIX}(?:\\s*[:：\\-–—·/(]|$))`,
      "i",
    ).test(title)
  ) {
    return "devops";
  }
  if (
    new RegExp(
      `^(?:\\[(?:Expert|Architect|专家)${ROLE_SLOT_SUFFIX}\\]|(?:Expert|Architect|专家)${ROLE_SLOT_SUFFIX}${UNBRACKETED_ROLE_DELIM})`,
      "i",
    ).test(title)
  ) {
    return "expert";
  }
  if (
    new RegExp(
      `^(?:\\[(?:Plan\\s*Review(?:er)?|方案(?:审查|评审)(?:员)?)${ROLE_SLOT_SUFFIX}\\]|(?:Plan\\s*Review(?:er)?|方案(?:审查|评审)(?:员)?)${ROLE_SLOT_SUFFIX}${UNBRACKETED_ROLE_DELIM})`,
      "i",
    ).test(title)
  ) {
    return "plan-reviewer";
  }
  if (
    new RegExp(
      `^(?:\\[(?:Code\\s*Review(?:er)?|Reviewer|(?:代码)?(?:审查|评审)(?:员)?)${ROLE_SLOT_SUFFIX}\\]|(?:Code\\s*Review(?:er)?|Reviewer|(?:代码)?(?:审查|评审)(?:员)?)${ROLE_SLOT_SUFFIX}${UNBRACKETED_ROLE_DELIM})`,
      "i",
    ).test(title)
  ) {
    return "code-reviewer";
  }
  return null;
}

export interface LiveAgentRecord {
  lastUsage?: AgentSnapshotLike["lastUsage"];
  id: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  title: string;
  cwd: string;
  status: LiveAgentStatusDto;
  /** Unfolded Paseo host status (`idle | running | initializing | error | closed`). */
  rawStatus?: "idle" | "running" | "initializing" | "error" | "closed";
  activeTurn?: unknown;
  hasPendingQuestion?: boolean;
  /** True when any post-turn interactive card (`question` or `plan`) is pending. */
  hasPendingInteraction?: boolean;
  /** Unresolved post-turn interactive card IDs (`kind === "question" | "plan"`). */
  pendingInteractiveIds?: string[];
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  labels: Record<string, string>;
  isTeamEnabled: boolean;
  isTeamSubagent: boolean;
  handoffGroup?: string | null;
  handoffFrom?: string | null;
  handoffTo?: string | null;
  scopeLabel?: string | null;
  groupId?: string | null;
  resumableClosed?: boolean;
  background: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toLiveAgentRecord(
  rawAgent: unknown,
  nowIso = new Date().toISOString(),
): LiveAgentRecord | null {
  if (!rawAgent || typeof rawAgent !== "object") return null;
  const a = rawAgent as Record<string, unknown>;
  const id = String(a.id ?? "");
  if (!id) return null;
  const labels =
    a.labels && typeof a.labels === "object"
      ? (a.labels as Record<string, string>)
      : {};
  const metadata =
    a.metadata && typeof a.metadata === "object"
      ? (a.metadata as Record<string, unknown>)
      : {};
  const blockingPendingCount = Array.isArray(a.pendingPermissions)
    ? a.pendingPermissions.filter((p) => !isAsyncQuestionPermission(p)).length
    : 0;
  const hasQuestionPending = Array.isArray(a.pendingPermissions)
    ? a.pendingPermissions.some((p) => isQuestionPermission(p))
    : false;
  const hasInteractionPending = Array.isArray(a.pendingPermissions)
    ? a.pendingPermissions.some((p) => isPostTurnInteractivePermission(p))
    : false;
  const pendingInteractiveIds = extractPendingInteractiveRequestIds(
    a.pendingPermissions,
  );
  const rawStatusStr = String(a.status ?? "idle");
  const normalizedRawStatus:
    "idle" | "running" | "initializing" | "error" | "closed" =
    rawStatusStr === "initializing" ||
    rawStatusStr === "running" ||
    rawStatusStr === "error" ||
    rawStatusStr === "closed"
      ? rawStatusStr
      : "idle";
  let status: LiveAgentStatusDto = normalizedRawStatus;
  if (blockingPendingCount > 0) {
    status = "awaiting_permission";
  }
  const parentAgentId =
    (typeof a.parentAgentId === "string" && a.parentAgentId) ||
    (typeof labels["paseo.parent-agent-id"] === "string" &&
      labels["paseo.parent-agent-id"]) ||
    null;
  const handoffGroup =
    typeof metadata[TEAM_HANDOFF_GROUP_METADATA_KEY] === "string" &&
    (metadata[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
      ? (metadata[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
      : null;
  const handoffFrom =
    typeof metadata[TEAM_HANDOFF_FROM_METADATA_KEY] === "string" &&
    (metadata[TEAM_HANDOFF_FROM_METADATA_KEY] as string).trim()
      ? (metadata[TEAM_HANDOFF_FROM_METADATA_KEY] as string).trim()
      : null;
  const handoffTo =
    typeof metadata[TEAM_HANDOFF_TO_METADATA_KEY] === "string" &&
    (metadata[TEAM_HANDOFF_TO_METADATA_KEY] as string).trim()
      ? (metadata[TEAM_HANDOFF_TO_METADATA_KEY] as string).trim()
      : null;
  const createdAt =
    typeof a.createdAt === "string" && a.createdAt ? a.createdAt : nowIso;
  const updatedAt =
    typeof a.updatedAt === "string" && a.updatedAt ? a.updatedAt : createdAt;

  const title = typeof a.title === "string" ? a.title.trim() : "";

  return {
    id,
    workspaceId: typeof a.workspaceId === "string" ? a.workspaceId : null,
    parentAgentId,
    title,
    cwd: typeof a.cwd === "string" ? a.cwd : "",
    status,
    rawStatus: normalizedRawStatus,
    ...(a.activeTurn ? { activeTurn: a.activeTurn } : {}),
    ...(hasQuestionPending ? { hasPendingQuestion: true } : {}),
    ...(hasInteractionPending ? { hasPendingInteraction: true } : {}),
    ...(pendingInteractiveIds.length > 0 ? { pendingInteractiveIds } : {}),
    ...(a.lastUsage && typeof a.lastUsage === "object"
      ? { lastUsage: a.lastUsage as AgentSnapshotLike["lastUsage"] }
      : {}),
    provider: typeof a.provider === "string" ? a.provider : "agent",
    model: typeof a.model === "string" ? a.model : null,
    thinkingOptionId:
      typeof a.thinkingOptionId === "string" ? a.thinkingOptionId : null,
    labels,
    isTeamSubagent: hasTeamSubagentIdentity(metadata, labels),
    isTeamEnabled:
      metadata[TEAM_ENABLED_METADATA_KEY] === true || hasTeamSlashPrefix(title),
    handoffGroup,
    handoffFrom,
    handoffTo,
    scopeLabel: readTeamScopeLabel(labels, metadata),
    groupId: readTeamGroupId(labels, metadata),
    resumableClosed: isResumableClosedAgent(rawAgent),
    background: Boolean(a.background),
    archivedAt: typeof a.archivedAt === "string" ? a.archivedAt : null,
    createdAt,
    updatedAt,
  };
}

export function parseAgentEntriesToMap(
  entries: ReadonlyArray<{ agent?: unknown }> | undefined,
): Map<string, LiveAgentRecord> {
  const map = new Map<string, LiveAgentRecord>();
  if (!Array.isArray(entries)) return map;
  const now = new Date().toISOString();
  for (const entry of entries) {
    const rec = toLiveAgentRecord(entry?.agent, now);
    if (rec) map.set(rec.id, rec);
  }
  return map;
}

export async function fetchLiveAgentMapOrNull(
  paseo: PaseoApi,
): Promise<Map<string, LiveAgentRecord> | null> {
  try {
    const listed = await listWorkspaceAgents(paseo, {
      page: { limit: 200 },
    });
    return parseAgentEntriesToMap(listed.entries);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/Daemon client closed/i.test(msg)) {
      console.error("[paseo-team] agents.list failed:", err);
    }
    return null;
  }
}

export async function fetchLiveAgentMap(
  paseo: PaseoApi,
): Promise<Map<string, LiveAgentRecord>> {
  return (await fetchLiveAgentMapOrNull(paseo)) ?? new Map();
}

export function collectGroupCoordinatorIds(
  liveMap: ReadonlyMap<string, LiveAgentRecord>,
  coordinatorId: string,
  options: { groupId?: string; parentId?: string },
): Set<string> {
  const ids = new Set([coordinatorId]);
  const { parentId } = options;
  if (parentId) ids.add(parentId);
  const group =
    options.groupId ||
    liveMap.get(coordinatorId)?.handoffGroup ||
    (parentId && (liveMap.get(parentId)?.handoffGroup || parentId));
  if (group) {
    for (const rec of liveMap.values()) {
      if (rec.handoffGroup === group) ids.add(rec.id);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const rec of liveMap.values()) {
      if (rec.handoffTo && ids.has(rec.handoffTo) && !ids.has(rec.id)) {
        ids.add(rec.id);
        changed = true;
      }
      if (rec.handoffFrom && ids.has(rec.handoffFrom) && !ids.has(rec.id)) {
        ids.add(rec.id);
        changed = true;
      }
      if (ids.has(rec.id)) {
        if (rec.handoffTo && !ids.has(rec.handoffTo)) {
          ids.add(rec.handoffTo);
          changed = true;
        }
        if (rec.handoffFrom && !ids.has(rec.handoffFrom)) {
          ids.add(rec.handoffFrom);
          changed = true;
        }
      }
    }
  }
  return ids;
}

export function hasSameTreeParent(
  info: LiveAgentRecord,
  liveMap: Map<string, LiveAgentRecord>,
): boolean {
  if (!info.parentAgentId) return false;
  const parent = liveMap.get(info.parentAgentId);
  if (!parent) return false;
  if (!canLinkTeamWorkspaces(info, parent.workspaceId)) return false;
  if (
    info.isTeamEnabled &&
    !inferTeamRole({ labels: info.labels }) &&
    !parent.isTeamEnabled
  ) {
    return false;
  }
  return true;
}

function resolveRootAgentId(
  agentId: string,
  liveMap: Map<string, LiveAgentRecord>,
): string {
  let current = agentId;
  const visited = new Set<string>();
  while (current && !visited.has(current)) {
    visited.add(current);
    const info = liveMap.get(current);
    if (!info || !hasSameTreeParent(info, liveMap)) break;
    current = info.parentAgentId!;
  }
  return current;
}

// History visits every root. Index reverse links and groups once per snapshot.
function indexHandoffs(liveMap: Map<string, LiveAgentRecord>) {
  const groups = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  function add(
    index: Map<string, string[]>,
    key: string | null | undefined,
    id: string,
  ) {
    if (!key) return;
    const bucket = index.get(key) ?? [];
    bucket.push(id);
    index.set(key, bucket);
  }
  for (const a of liveMap.values()) {
    if (a.background || a.parentAgentId) continue;
    add(groups, a.handoffGroup, a.id);
    add(reverse, a.handoffTo, a.id);
    add(reverse, a.handoffFrom, a.id);
  }
  return { groups, reverse };
}

function collectCoordinatorLineage(
  rootId: string,
  liveMap: Map<string, LiveAgentRecord>,
  index?: ReturnType<typeof indexHandoffs>,
): LiveAgentRecord[] {
  const start = liveMap.get(rootId);
  if (!start) return [];
  const ids = new Set<string>([start.id]);
  const queue: LiveAgentRecord[] = [start];
  const visitedGroups = new Set<string>();

  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i];
    const neighbors: Array<string | null | undefined> = [
      cur.handoffFrom,
      cur.handoffTo,
    ];
    const group =
      cur.handoffGroup && !visitedGroups.has(cur.handoffGroup)
        ? cur.handoffGroup
        : null;
    if (group) visitedGroups.add(group);
    if (index) {
      if (group) neighbors.push(...(index.groups.get(group) ?? []));
      neighbors.push(...(index.reverse.get(cur.id) ?? []));
    } else {
      for (const candidate of liveMap.values()) {
        if (candidate.background || candidate.parentAgentId) continue;
        if (
          (group && candidate.handoffGroup === group) ||
          candidate.handoffTo === cur.id ||
          candidate.handoffFrom === cur.id
        )
          neighbors.push(candidate.id);
      }
    }
    for (const nextId of neighbors) {
      if (!nextId || ids.has(nextId)) continue;
      const next = liveMap.get(nextId);
      if (next && !next.background) {
        ids.add(next.id);
        queue.push(next);
      }
    }
  }

  return [...ids]
    .map((id) => liveMap.get(id)!)
    .sort((a, b) => {
      const byTime = a.createdAt.localeCompare(b.createdAt);
      if (byTime !== 0) return byTime;
      if (a.handoffTo === b.id || b.handoffFrom === a.id) return -1;
      if (b.handoffTo === a.id || a.handoffFrom === b.id) return 1;
      return a.id.localeCompare(b.id);
    });
}

function resolveCanonicalRootId(
  agentId: string,
  liveMap: Map<string, LiveAgentRecord>,
): string {
  const baseRoot = resolveRootAgentId(agentId, liveMap);
  const lineage = collectCoordinatorLineage(baseRoot, liveMap);
  if (lineage.length === 0) return baseRoot;
  const terminal =
    lineage.find((c) => !c.handoffTo || !liveMap.has(c.handoffTo)) ??
    lineage[lineage.length - 1];
  return terminal.id;
}

function roleDisplayLabel(
  role: AgentRoleDto,
  slotIndex: number,
  groupSize: number,
  lang: UiLanguage,
): string {
  const zh = lang === "zh";
  const suffix = groupSize > 1 ? ` #${slotIndex + 1}` : "";
  switch (role) {
    case "coordinator":
      return (zh ? "主控" : "Coordinator") + suffix;
    case "expert":
      return (zh ? "专家" : "Expert") + suffix;
    case "plan-reviewer":
      return `${zh ? "方案审查" : "Plan Reviewer"} #${slotIndex + 1}`;
    case "developer":
      return (zh ? "开发者" : "Developer") + suffix;
    case "devops":
      return (zh ? "运维部署" : "DevOps") + suffix;
    case "code-reviewer":
      return `${zh ? "代码审查" : "Code Reviewer"} #${slotIndex + 1}`;
    case "subagent":
      return `${zh ? "子会话" : "Subagent"}${suffix}`;
  }
}

function resolveNodeSlotIndex(
  agent: LiveAgentRecord,
  role: AgentRoleDto,
  fallbackIndex: number,
): number {
  if (role === "code-reviewer" || role === "plan-reviewer") {
    const rawSlot = agent.labels[TEAM_SLOT_LABEL_KEY]?.trim();
    if (rawSlot !== undefined && /^\d+$/.test(rawSlot)) {
      return Number.parseInt(rawSlot, 10);
    }
    const titleMatch =
      /(?:Reviewer|审查|评审)(?:员)?\s*#(\d+)|(?:CR|PR)\s*#(\d+)/i.exec(
        agent.title,
      );
    const parsed = Number.parseInt(
      titleMatch?.[1] ?? titleMatch?.[2] ?? "",
      10,
    );
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed - 1;
    }
  }
  return fallbackIndex;
}

function canJoinParallelGroup(
  prev:
    | {
        role: AgentRoleDto;
        groupId?: string;
        members: LiveAgentRecord[];
      }
    | undefined,
  child: LiveAgentRecord,
  role: AgentRoleDto,
  groupId: string | undefined,
): boolean {
  if (!prev || prev.role !== role) return false;

  // Subagent quota/overload handoff chain always stays in the same layer as its predecessor.
  if (
    child.handoffFrom &&
    prev.members.some((m) => m.id === child.handoffFrom)
  ) {
    return true;
  }

  // Group IDs must match (either both unset or identical explicit group strings).
  if ((prev.groupId ?? "") !== (groupId ?? "")) return false;

  // Two active reviewers occupying the same explicit slot belong to sequential rounds.
  const childSlot = child.labels[TEAM_SLOT_LABEL_KEY]?.trim();
  if (
    childSlot !== undefined &&
    childSlot !== "" &&
    prev.members.some(
      (m) =>
        !m.handoffTo && m.labels[TEAM_SLOT_LABEL_KEY]?.trim() === childSlot,
    )
  ) {
    return false;
  }

  // A group whose members all closed before this child started is an earlier finished stage.
  const allClosed = prev.members.every((m) => m.status === "closed");
  if (allClosed && prev.members.every((m) => m.updatedAt < child.createdAt)) {
    return false;
  }

  return true;
}

function layerTitleForRole(
  role: AgentRoleDto,
  stageIndex: number,
  lang: UiLanguage,
  parallelCount = 1,
): string {
  const zh = lang === "zh";
  const roundSuffix =
    stageIndex > 1
      ? zh
        ? ` · 第 ${stageIndex} 轮`
        : ` · Round ${stageIndex}`
      : "";
  const devStageSuffix =
    stageIndex > 1
      ? zh
        ? ` · 第 ${stageIndex} 阶段`
        : ` · Stage ${stageIndex}`
      : "";
  const seqSuffix = stageIndex > 1 ? ` · #${stageIndex}` : "";
  const parallelSuffix =
    (role === "developer" || role === "devops") && parallelCount > 1
      ? UI_TEXT[lang].parallelLayerSuffix(parallelCount)
      : "";
  switch (role) {
    case "coordinator":
      return zh ? "主控协调" : "Coordinator";
    case "expert":
      return (zh ? "专家方案" : "Expert Plan") + seqSuffix;
    case "plan-reviewer":
      return (zh ? "方案审查" : "Plan Review") + roundSuffix;
    case "developer":
      return (
        (zh ? "开发实现" : "Development") + devStageSuffix + parallelSuffix
      );
    case "devops":
      return (zh ? "运维部署" : "DevOps") + seqSuffix + parallelSuffix;
    case "code-reviewer":
      return (zh ? "代码审查" : "Code Review") + roundSuffix;
    case "subagent":
      return (zh ? "子会话" : "Subagents") + seqSuffix;
  }
}

function formatModelBadge(agent: LiveAgentRecord): string {
  const base = agent.model
    ? `${agent.provider}/${agent.model}`
    : agent.provider;
  return agent.thinkingOptionId ? `${base} · ${agent.thinkingOptionId}` : base;
}

function summarizeLayerStatus(nodes: GraphNodeDto[]): GraphLayerDto["status"] {
  const active = nodes.filter((n) => !n.handedOffTo);
  const target = active.length > 0 ? active : nodes;
  if (target.some((n) => n.status === "awaiting_permission")) {
    return "awaiting_permission";
  }
  if (
    target.some((n) => n.status === "running" || n.status === "initializing")
  ) {
    return "running";
  }
  if (target.some((n) => n.status === "error")) {
    return "error";
  }
  return "idle";
}

function toGraphNode(
  agent: LiveAgentRecord,
  role: AgentRoleDto,
  slotIndex: number,
  groupSize: number,
  lang: UiLanguage,
): GraphNodeDto {
  const scopeLabel =
    agent.scopeLabel || agent.labels[TEAM_SCOPE_LABEL_KEY]?.trim() || undefined;

  return {
    agentId: agent.id,
    parentAgentId: agent.parentAgentId,
    workspaceId: agent.workspaceId,
    role,
    label: roleDisplayLabel(role, slotIndex, groupSize, lang),
    title: agent.title || roleDisplayLabel(role, slotIndex, groupSize, lang),
    modelBadge: formatModelBadge(agent),
    ...(scopeLabel ? { scopeLabel } : {}),
    status: agent.status,
    ...(agent.handoffTo ? { handedOffTo: agent.handoffTo } : {}),
    ...(agent.handoffFrom ? { handedOffFrom: agent.handoffFrom } : {}),
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
  };
}

function buildChildrenByParentMap(liveMap: Map<string, LiveAgentRecord>) {
  const childrenByParent = new Map<string, LiveAgentRecord[]>();
  for (const agent of liveMap.values()) {
    if (
      agent.background ||
      !agent.parentAgentId ||
      !hasSameTreeParent(agent, liveMap)
    )
      continue;
    const list = childrenByParent.get(agent.parentAgentId) ?? [];
    list.push(agent);
    childrenByParent.set(agent.parentAgentId, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  return childrenByParent;
}

export function buildAgentTree(
  rootId: string,
  liveMap: Map<string, LiveAgentRecord>,
  lang: UiLanguage,
  recoveryStates?: ReadonlyMap<string, CoordinatorRecoveryStateDto>,
  precomputedChildren?: ReadonlyMap<string, LiveAgentRecord[]>,
  precomputedLineage?: LiveAgentRecord[],
): AgentTreeSnapshotDto | null {
  const rawRoot = liveMap.get(rootId);
  if (!rawRoot || rawRoot.background) return null;

  const lineage =
    precomputedLineage ?? collectCoordinatorLineage(rootId, liveMap);
  const activeRoot =
    lineage.find((c) => !c.handoffTo || !liveMap.has(c.handoffTo)) ??
    lineage[lineage.length - 1] ??
    rawRoot;

  const childrenByParent =
    precomputedChildren ?? buildChildrenByParentMap(liveMap);

  // Merge all subagents dispatched by any coordinator generation in the handoff chain.
  const rawDirectKids: LiveAgentRecord[] = [];
  for (const coord of lineage) {
    rawDirectKids.push(...(childrenByParent.get(coord.id) ?? []));
  }
  rawDirectKids.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  // Keep subagent handoff chains (oldSub -> backupSub) adjacent at the original slot's position.
  const directKidIds = new Set(rawDirectKids.map((k) => k.id));
  const orderedDirectKids: LiveAgentRecord[] = [];
  const placedKidIds = new Set<string>();
  for (const kid of rawDirectKids) {
    if (placedKidIds.has(kid.id)) continue;
    if (kid.handoffFrom && directKidIds.has(kid.handoffFrom)) continue;
    let cur: LiveAgentRecord | undefined = kid;
    while (cur && !placedKidIds.has(cur.id)) {
      placedKidIds.add(cur.id);
      orderedDirectKids.push(cur);
      const nextId: string | null | undefined = cur.handoffTo;
      cur =
        nextId && directKidIds.has(nextId) ? liveMap.get(nextId) : undefined;
    }
  }
  for (const kid of rawDirectKids) {
    if (!placedKidIds.has(kid.id)) {
      placedKidIds.add(kid.id);
      orderedDirectKids.push(kid);
    }
  }

  const isTeamChat =
    lineage.some((c) => c.isTeamEnabled || Boolean(c.handoffGroup)) ||
    orderedDirectKids.some((k) => inferTeamRole({ labels: k.labels }) !== null);

  const coordNodes = lineage.map((coord, idx) =>
    toGraphNode(coord, "coordinator", idx, lineage.length, lang),
  );
  const activeCoordNodes = coordNodes.filter(
    (n) => !n.handedOffTo || !liveMap.has(n.handedOffTo),
  );
  const layers: GraphLayerDto[] = [
    {
      layerId: "coordinator",
      title: layerTitleForRole("coordinator", 1, lang),
      status: summarizeLayerStatus(
        activeCoordNodes.length > 0 ? activeCoordNodes : coordNodes,
      ),
      nodes: coordNodes,
    },
  ];

  // Group direct children into chronological parallel groups:
  // - Merge only into the immediately preceding group of the same role when `groupId` matches,
  //   slots do not collide, and the previous group was not already closed before this child started.
  // - Never pull a later sequential group backward across intermediate review/expert stages.
  const roleLayerCounts = new Map<AgentRoleDto, number>();
  let devStageIndex = 0;
  let devopsStageIndex = 0;
  let expertStageIndex = 0;
  let codeReviewRoundInStage = 0;
  let planReviewRoundInStage = 0;
  let subagentStageIndex = 0;
  const groups: Array<{
    role: AgentRoleDto;
    groupId?: string;
    members: LiveAgentRecord[];
  }> = [];

  for (const child of orderedDirectKids) {
    const role: AgentRoleDto =
      inferTeamRole({ labels: child.labels, title: child.title }) ?? "subagent";
    const groupId =
      child.groupId !== undefined
        ? child.groupId || undefined
        : readTeamGroupLabel(child.labels) || undefined;
    const prev = groups[groups.length - 1];
    if (canJoinParallelGroup(prev, child, role, groupId)) {
      prev.members.push(child);
    } else {
      groups.push({ role, ...(groupId ? { groupId } : {}), members: [child] });
    }
  }

  const allTreeAgents: LiveAgentRecord[] = [...lineage];
  for (const group of groups) {
    const uniqueLayerNum = (roleLayerCounts.get(group.role) ?? 0) + 1;
    roleLayerCounts.set(group.role, uniqueLayerNum);

    let displayStageIndex = uniqueLayerNum;
    if (group.role === "developer") {
      devStageIndex += 1;
      codeReviewRoundInStage = 0;
      planReviewRoundInStage = 0;
      displayStageIndex = devStageIndex;
    } else if (group.role === "devops") {
      devopsStageIndex += 1;
      displayStageIndex = devopsStageIndex;
    } else if (group.role === "expert") {
      expertStageIndex += 1;
      planReviewRoundInStage = 0;
      displayStageIndex = expertStageIndex;
    } else if (group.role === "code-reviewer") {
      codeReviewRoundInStage += 1;
      displayStageIndex = codeReviewRoundInStage;
    } else if (group.role === "plan-reviewer") {
      planReviewRoundInStage += 1;
      displayStageIndex = planReviewRoundInStage;
    } else if (group.role === "subagent") {
      subagentStageIndex += 1;
      displayStageIndex = subagentStageIndex;
    }

    const activeSlotCount = group.members.filter(
      (m) => !m.handoffTo || !liveMap.has(m.handoffTo),
    ).length;
    const nodes = group.members.map((agent, idx) => {
      allTreeAgents.push(agent);
      const slotIdx = resolveNodeSlotIndex(agent, group.role, idx);
      return toGraphNode(
        agent,
        group.role,
        slotIdx,
        group.members.length,
        lang,
      );
    });
    layers.push({
      layerId: `${group.role}-${uniqueLayerNum}`,
      title: layerTitleForRole(
        group.role,
        displayStageIndex,
        lang,
        activeSlotCount,
      ),
      status: summarizeLayerStatus(nodes),
      nodes,
    });

    // Render nested children only within the same team tree.
    const nested: LiveAgentRecord[] = [];
    for (const member of group.members) {
      nested.push(...(childrenByParent.get(member.id) ?? []));
    }
    if (nested.length > 0) {
      nested.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const nestedNodes = nested.map((agent, idx) => {
        allTreeAgents.push(agent);
        const role: AgentRoleDto =
          inferTeamRole({ labels: agent.labels, title: agent.title }) ??
          "subagent";
        const slotIdx = resolveNodeSlotIndex(agent, role, idx);
        return toGraphNode(agent, role, slotIdx, nested.length, lang);
      });
      layers.push({
        layerId: `${group.role}-${uniqueLayerNum}-nested`,
        title: lang === "zh" ? "二级子会话" : "Nested Sessions",
        status: summarizeLayerStatus(nestedNodes),
        nodes: nestedNodes,
      });
    }
  }

  const archived = activeRoot.archivedAt !== null;
  let runningCount = 0;
  let attentionCount = 0;
  let latestUpdated = activeRoot.updatedAt;
  const earliestCreated = lineage[0]?.createdAt ?? activeRoot.createdAt;
  for (const agent of allTreeAgents) {
    if (agent.updatedAt > latestUpdated) latestUpdated = agent.updatedAt;
    if (archived || agent.archivedAt !== null) continue;
    const isSuperseded = Boolean(
      agent.handoffTo && liveMap.has(agent.handoffTo),
    );
    if (agent.status === "running" || agent.status === "initializing") {
      runningCount += 1;
    } else if (
      !isSuperseded &&
      (agent.status === "awaiting_permission" || agent.status === "error")
    ) {
      attentionCount += 1;
    }
  }

  let recovery: CoordinatorRecoveryStateDto | null = null;
  if (!archived && recoveryStates) {
    const activeCoordState = recoveryStates.get(activeRoot.id) ?? null;
    if (activeCoordState && activeCoordState.phase !== "handed_off") {
      recovery = activeCoordState;
    } else {
      for (const agent of allTreeAgents) {
        if (
          agent.archivedAt ||
          (agent.handoffTo && liveMap.has(agent.handoffTo))
        )
          continue;
        const st = recoveryStates.get(agent.id);
        if (st && st.phase !== "handed_off") {
          recovery = st;
          break;
        }
      }
    }
  }
  if (recovery?.phase === "cooldown_exhausted" && attentionCount === 0) {
    attentionCount += 1;
  }

  return {
    ...(archived
      ? { archived: true, archivedAt: activeRoot.archivedAt, recovery: null }
      : {}),
    rootAgentId: activeRoot.id,
    workspaceId: activeRoot.workspaceId,
    title:
      activeRoot.title ||
      lineage[0]?.title ||
      (lang === "zh" ? "团队协作对话" : "Team Collaboration Session"),
    cwd: activeRoot.cwd,
    isTeamChat,
    totalAgents: allTreeAgents.length,
    runningCount,
    attentionCount,
    layers,
    ...(recovery ? { recovery } : {}),
    createdAt: earliestCreated,
    updatedAt: latestUpdated,
  };
}

export function buildConversationGraphFromMap(
  liveMap: Map<string, LiveAgentRecord>,
  input: {
    agentId?: string;
    workspaceId?: string;
    language?: UiLanguage;
  },
  recoveryStates?: ReadonlyMap<string, CoordinatorRecoveryStateDto>,
): ConversationGraphPayloadDto {
  const lang = input.language ?? "en";

  const reqAgentId = input.agentId?.trim() || undefined;
  const reqWorkspaceId = input.workspaceId?.trim() || undefined;

  let rootId: string | null = null;
  let explicitAgentRootId: string | null = null;
  if (reqAgentId && liveMap.has(reqAgentId)) {
    const candidateRootId = resolveCanonicalRootId(reqAgentId, liveMap);
    explicitAgentRootId = candidateRootId;
    const focusedAgent = liveMap.get(reqAgentId);
    const candidateRoot = liveMap.get(candidateRootId);
    if (
      !reqWorkspaceId ||
      focusedAgent?.workspaceId === reqWorkspaceId ||
      candidateRoot?.workspaceId === reqWorkspaceId
    ) {
      rootId = candidateRootId;
    }
  }
  if (!rootId && reqWorkspaceId) {
    const seenRoots = new Set<string>();
    const candidates = [...liveMap.values()]
      .filter(
        (a) =>
          !a.background &&
          !a.archivedAt &&
          a.workspaceId === reqWorkspaceId &&
          !hasSameTreeParent(a, liveMap),
      )
      .map((a) => resolveCanonicalRootId(a.id, liveMap))
      .filter((id) => {
        if (seenRoots.has(id)) return false;
        seenRoots.add(id);
        return true;
      })
      .map((id) => buildAgentTree(id, liveMap, lang, recoveryStates))
      .filter((t): t is AgentTreeSnapshotDto => Boolean(t && t.isTeamChat))
      .sort((a, b) => {
        const aLive =
          a.runningCount + a.attentionCount > 0 || Boolean(a.recovery) ? 1 : 0;
        const bLive =
          b.runningCount + b.attentionCount > 0 || Boolean(b.recovery) ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    rootId = candidates[0]?.rootAgentId ?? null;
  }
  // If an explicit agentId was requested and the requested workspaceId had no
  // team chat of its own (e.g. mobile/cross-workspace navigation), resolve the
  // explicit agent's tree rather than showing a false empty screen.
  if (!rootId && explicitAgentRootId) {
    rootId = explicitAgentRootId;
  }

  if (!rootId) {
    return {
      workspaceId: reqWorkspaceId ?? null,
      viewerAgentId: reqAgentId ?? null,
      rootAgentId: null,
      tree: null,
    };
  }

  const tree = buildAgentTree(rootId, liveMap, lang, recoveryStates);
  if (!tree || !tree.isTeamChat) {
    return {
      workspaceId: tree?.workspaceId ?? reqWorkspaceId ?? null,
      viewerAgentId: reqAgentId ?? null,
      rootAgentId: rootId,
      tree: null,
    };
  }

  return {
    workspaceId: tree.workspaceId ?? reqWorkspaceId ?? null,
    viewerAgentId: reqAgentId ?? null,
    rootAgentId: tree.rootAgentId,
    tree,
  };
}

export async function buildConversationGraph(
  paseo: PaseoApi,
  input: {
    agentId?: string;
    workspaceId?: string;
    language?: UiLanguage;
  },
  recoveryStates?: ReadonlyMap<string, CoordinatorRecoveryStateDto>,
): Promise<ConversationGraphPayloadDto> {
  const liveMap = await fetchLiveAgentMap(paseo);
  return buildConversationGraphFromMap(liveMap, input, recoveryStates);
}

export function listActiveTreesFromMap(
  liveMap: Map<string, LiveAgentRecord>,
  options?: {
    language?: UiLanguage;
    recoveryStates?: ReadonlyMap<string, CoordinatorRecoveryStateDto>;
  },
): AgentTreeSnapshotDto[] {
  const lang = options?.language ?? "en";
  const trees: AgentTreeSnapshotDto[] = [];
  const seenCanonicalRoots = new Set<string>();

  for (const agent of liveMap.values()) {
    if (agent.background || agent.archivedAt) continue;
    if (hasSameTreeParent(agent, liveMap)) continue;
    const canonicalRootId = resolveCanonicalRootId(agent.id, liveMap);
    if (seenCanonicalRoots.has(canonicalRootId)) continue;
    seenCanonicalRoots.add(canonicalRootId);
    const tree = buildAgentTree(
      canonicalRootId,
      liveMap,
      lang,
      options?.recoveryStates,
    );
    if (!tree) continue;
    if (tree.isTeamChat) {
      trees.push(tree);
    }
  }

  trees.sort((a, b) => {
    const aLive =
      a.runningCount + a.attentionCount > 0 || Boolean(a.recovery) ? 1 : 0;
    const bLive =
      b.runningCount + b.attentionCount > 0 || Boolean(b.recovery) ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    if (aLive === 1) {
      // Keep running sessions in a stable order so frequent stream updates
      // never shuffle top switcher cards or flip the active DAG.
      const byCreated = b.createdAt.localeCompare(a.createdAt);
      if (byCreated !== 0) return byCreated;
      return a.rootAgentId.localeCompare(b.rootAgentId);
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return trees.slice(0, 30);
}

export async function listActiveTrees(
  paseo: PaseoApi,
  options?: {
    language?: UiLanguage;
    recoveryStates?: ReadonlyMap<string, CoordinatorRecoveryStateDto>;
  },
): Promise<AgentTreeSnapshotDto[]> {
  const liveMap = await fetchLiveAgentMap(paseo);
  return listActiveTreesFromMap(liveMap, options);
}

// Bound local IPC latency and memory to 25 x 200 agents per client.
const MAX_HISTORY_RAW_PAGES = 25;
const MAX_CACHED_CLIENTS = 8;
const HISTORY_CACHE_TTL_MS = 45_000;

type HistorySnapshot = {
  rawMap: ReadonlyMap<string, LiveAgentRecord>;
  truncated: boolean;
};
type HistorySlot = {
  snapshot: (HistorySnapshot & { expiresAt: number }) | null;
  inFlight: Promise<HistorySnapshot> | null;
};
type HistoryInput = { language?: UiLanguage; cursor?: string; limit?: number };
type HistoryOverlay = {
  liveMap?: ReadonlyMap<string, LiveAgentRecord> | null;
  recoveryStates?: ReadonlyMap<string, CoordinatorRecoveryStateDto>;
};

async function scanHistory(paseo: PaseoApi): Promise<HistorySnapshot> {
  const rawMap = new Map<string, LiveAgentRecord>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 1; page <= MAX_HISTORY_RAW_PAGES; page++) {
    const result = await listWorkspaceAgents(paseo, {
      filter: { includeArchived: true },
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const [id, agent] of parseAgentEntriesToMap(result.entries))
      rawMap.set(id, agent);
    if (!result.entries.length || !result.pageInfo?.hasMore) break;
    if (page === MAX_HISTORY_RAW_PAGES) return { rawMap, truncated: true };
    cursor = result.pageInfo.nextCursor ?? undefined;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  }
  return { rawMap, truncated: false };
}

export function listHistoryTreesFromMap(
  { rawMap, truncated }: HistorySnapshot,
  { language = "en", cursor, limit = HISTORY_PAGE_DEFAULT_LIMIT }: HistoryInput,
  { liveMap, recoveryStates }: HistoryOverlay = {},
): HistoryTreesPageDto {
  const working = new Map(rawMap);
  for (const agent of liveMap?.values() ?? []) {
    if (agent.archivedAt) continue;
    const cached = rawMap.get(agent.id);
    if (
      cached?.archivedAt &&
      Math.max(Date.parse(cached.archivedAt), Date.parse(cached.updatedAt)) >=
        Date.parse(agent.updatedAt)
    )
      continue;
    working.set(agent.id, agent);
  }
  const children = buildChildrenByParentMap(working);
  const handoffs = indexHandoffs(working);
  const seen = new Set<string>();
  const history: AgentTreeSnapshotDto[] = [];
  for (const agent of working.values()) {
    if (
      agent.background ||
      seen.has(agent.id) ||
      hasSameTreeParent(agent, working)
    )
      continue;
    if (agent.isTeamSubagent && !agent.isTeamEnabled) continue;
    const lineage = collectCoordinatorLineage(agent.id, working, handoffs);
    for (const coord of lineage) seen.add(coord.id);
    const tree = buildAgentTree(
      agent.id,
      working,
      language,
      recoveryStates,
      children,
      lineage,
    );
    if (!tree?.isTeamChat) continue;
    if (
      !tree.archived &&
      (tree.runningCount + tree.attentionCount > 0 || tree.recovery)
    )
      continue;
    history.push(tree);
  }
  history.sort(compareHistoryTrees);
  const totalCount = history.length;
  let start = 0;
  if (cursor !== undefined) {
    const separator = cursor.indexOf("|");
    const updatedAt = cursor.slice(0, separator);
    const rootAgentId = cursor.slice(separator + 1);
    const key = { updatedAt, rootAgentId };
    start =
      separator > 0 &&
      rootAgentId.trim() &&
      Number.isFinite(Date.parse(updatedAt))
        ? history.findIndex((tree) => compareHistoryTrees(tree, key) > 0)
        : -1;
    if (start < 0)
      return {
        trees: [],
        totalCount,
        nextCursor: null,
        hasMore: false,
        truncated,
      };
  }
  const trees = history.slice(
    start,
    start + Math.max(1, Math.min(limit, HISTORY_PAGE_MAX_LIMIT)),
  );
  const last = trees.at(-1);
  const hasMore = start + trees.length < totalCount;
  return {
    trees,
    totalCount,
    truncated,
    hasMore,
    nextCursor:
      hasMore && last ? `${last.updatedAt}|${last.rootAgentId}` : null,
  };
}

export function createHistoryTreePager() {
  const slots = new Map<string, HistorySlot>();
  const apiKeyIds = new WeakMap<PaseoApi, number>();
  let nextApiKeyId = 1;

  function resolveSlotKey(paseo: PaseoApi, sessionId?: string | null): string {
    const trimmed = sessionId?.trim();
    if (trimmed) return `session:${trimmed}`;
    let id = apiKeyIds.get(paseo);
    if (!id) {
      id = nextApiKeyId++;
      apiKeyIds.set(paseo, id);
    }
    return `api:${id}`;
  }

  async function snapshotFor(paseo: PaseoApi, sessionId?: string | null) {
    const key = resolveSlotKey(paseo, sessionId);
    let slot = slots.get(key);
    if (!slot) {
      if (slots.size >= MAX_CACHED_CLIENTS)
        slots.delete(slots.keys().next().value!);
      slot = { snapshot: null, inFlight: null };
      slots.set(key, slot);
    } else {
      // Refresh insertion order for LRU eviction.
      slots.delete(key);
      slots.set(key, slot);
    }
    if (slot.snapshot && Date.now() < slot.snapshot.expiresAt)
      return slot.snapshot;
    if (slot.inFlight) return slot.inFlight;
    slot.inFlight = scanHistory(paseo);
    try {
      const result = await slot.inFlight;
      slot.snapshot = {
        ...result,
        expiresAt: Date.now() + HISTORY_CACHE_TTL_MS,
      };
      return result;
    } finally {
      slot.inFlight = null;
    }
  }
  return {
    async listHistoryTrees(
      paseo: PaseoApi,
      input: HistoryInput,
      peek?: () => HistoryOverlay,
      sessionId?: string | null,
    ) {
      const snapshot = await snapshotFor(paseo, sessionId);
      return listHistoryTreesFromMap(snapshot, input, peek?.());
    },
    dispose() {
      slots.clear();
    },
  };
}
