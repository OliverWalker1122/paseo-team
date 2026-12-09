import type { PaseoApi } from "@getpaseo/client";
import {
  defineAgentTool,
  type AgentToolDefinition,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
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
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_HANDOFF_FROM_METADATA_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_ROLE_LABEL_KEY,
  TEAM_SCOPE_LABEL_KEY,
  TEAM_SLOT_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
  TEAM_WAVE_LABEL_KEY,
} from "../shared/contracts.ts";
import {
  detectPromptLanguage,
  type UiLanguage,
  UI_TEXT,
} from "../shared/i18n.ts";
import {
  AUTO_MODEL,
  type BaseRoleModelSpec,
  loadConfig,
  normalizeCoordinatorFailover,
  resolveEffectiveTeam,
  type RoleModelSpec,
  saveConfig,
  type TeamPreset,
} from "./config-store.ts";
import { buildCoordinatorTeamGuide, buildKickoffPrompt } from "./prompts.ts";
import { isFallbackProviderEligible } from "./quota.ts";
import { appendCodeReviewDiffContext } from "./review-context.ts";
import { formatPaseoToolName } from "./tool-names.ts";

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
): Promise<ConfigBundleDto> {
  const { providers } = await readProviderCatalog(paseo, cwd);
  const loaded = loadAndUpgradeConfig();

  let effectiveTeamName: string | null = loaded.config.default;
  if (cwd?.trim()) {
    try {
      effectiveTeamName = resolveEffectiveTeam(loaded.config, cwd).teamName;
    } catch {
      // Fallback to default
    }
  }

  return {
    config: loaded.config,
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

export interface ParsedTaskDirectives {
  goal: string;
  teamOverride?: string;
  useExpert?: boolean;
  requireReview?: boolean;
  requirePlanReview?: boolean;
  skipReview?: boolean;
  codeReviewerCount?: number | "all";
  planReviewerCount?: number | "all";
  parallelDevelopers?: number | boolean;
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

function resolveRoleLaunchSpec(options: {
  role: "developer" | "expert" | "plan-reviewer" | "code-reviewer";
  spec: RoleModelSpec;
  catalog: ProviderCatalogItemDto[];
  usageResponse?: unknown;
  providerCooldowns?: ReadonlyMap<string, number>;
}): {
  providerArg: string;
  modeId?: string;
  thinkingOptionId?: string;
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
  const fullId = chosen.model;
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

  let thinkingOptionId =
    chosen.thinking && chosen.thinking !== "auto" ? chosen.thinking : undefined;
  if (thinkingOptionId && catEntry && catEntry.models.length > 0) {
    const modelEntry = catEntry.models.find((m) => m.fullId === fullId);
    if (
      modelEntry &&
      modelEntry.thinkingOptions.length > 0 &&
      !modelEntry.thinkingOptions.some((t) => t.id === thinkingOptionId)
    ) {
      thinkingOptionId = modelEntry.defaultThinkingId;
    }
  }

  return {
    providerArg: fullId,
    ...(modeId ? { modeId } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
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
  lang: UiLanguage;
  skipReview?: boolean;
  codeReviewerCount?: number | "all";
  planReviewerCount?: number | "all";
  usageResponse?: unknown;
  providerCooldowns?: ReadonlyMap<string, number>;
}): string[] {
  const {
    preset,
    providers,
    lang,
    skipReview,
    codeReviewerCount,
    planReviewerCount,
    usageResponse,
    providerCooldowns,
  } = options;
  const zh = lang === "zh";

  const formatLine = (
    role: "developer" | "expert" | "plan-reviewer" | "code-reviewer",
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
      ? zh
        ? ` （主模型 ${launch.switchedFrom} 限额中，已自动预切备用）`
        : ` (auto-switched from ${launch.switchedFrom} due to quota)`
      : "";
    return `${callHint} · model=\`${launch.providerArg}\`${switchNote}`;
  };

  const lines: string[] = [
    `- Developer: ${formatLine("developer", preset.developer)}`,
    `- Expert (${zh ? "按需启用：复杂方案设计 / 2 轮审查未收敛时换思路" : "on-demand: complex design contracts / post-R2 rethink"}): ${formatLine("expert", preset.expert)}`,
  ];

  if (skipReview) {
    lines.push(
      zh
        ? "- 方案/代码审查：用户已明确免审（无需派发审查员）"
        : "- Plan / Code Review: waived by user (do not dispatch reviewers)",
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
        ? zh
          ? " · 仅复杂/高风险任务或全员评审时追加"
          : " · complex/high-risk tasks or all-review only"
        : "";
    lines.push(
      `- Plan Reviewer #${idx + 1} (${zh ? "独立全量方案审查" : "Independent full-scope plan review"}${tierNote}): ${formatLine("plan-reviewer", spec, idx)}`,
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
        ? zh
          ? " · 仅复杂/高风险任务或全员评审时追加"
          : " · complex/high-risk tasks or all-review only"
        : "";
    lines.push(
      `- Code Reviewer #${idx + 1} (${zh ? "独立全量代码审查" : "Independent full-scope code review"}${tierNote}): ${formatLine("code-reviewer", spec, idx)}`,
    );
  });

  return lines;
}

export async function resolveTeamGuideForCwd(
  paseo: PaseoApi,
  cwd: string,
  options?: {
    teamOverride?: string;
    useExpert?: boolean;
    requireReview?: boolean;
    requirePlanReview?: boolean;
    skipReview?: boolean;
    codeReviewerCount?: number | "all";
    planReviewerCount?: number | "all";
    parallelDevelopers?: number | boolean;
    providerCooldowns?: ReadonlyMap<string, number>;
    provider?: string | null;
    includeLiveQuotaStatus?: boolean;
    lang?: UiLanguage;
  },
): Promise<{
  teamName: string;
  rosterLines: string[];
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
  const zh = lang === "zh";
  const unset = unsetRoles(eff.preset, lang);
  const userConstraints: string[] = [];
  if (options?.useExpert === true) {
    userConstraints.push(
      zh
        ? "- 用户已明确要求**启用专家（Expert）**：编码前必须先派发 Expert 深读源码并输出架构契约。"
        : "- User explicitly requested **Expert**: dispatch Expert first to read the source and draft the architecture contract before coding.",
    );
  } else if (options?.useExpert === false) {
    userConstraints.push(
      zh
        ? "- 用户已明确要求**跳过专家阶段**：本轮不派发 Expert 做事前方案，划定验收契约后直接派发 Developer。"
        : "- User explicitly skipped the up-front **Expert** stage: define acceptance criteria and dispatch Developer directly.",
    );
  }
  if (options?.requirePlanReview) {
    userConstraints.push(
      zh
        ? "- 用户已明确要求**方案评审**（编码前必须先做方案审查）。"
        : "- User explicitly requested **plan review** before coding.",
    );
  }
  if (options?.requireReview) {
    userConstraints.push(
      zh
        ? "- 用户已明确要求**代码审查**。"
        : "- User explicitly requested **code review**.",
    );
  }
  if (options?.skipReview) {
    userConstraints.push(
      zh
        ? "- 用户已明确免审（跳过方案与代码审查）。"
        : "- User explicitly waived review for this task.",
    );
  }
  if (!options?.skipReview && options?.codeReviewerCount !== undefined) {
    const total = eff.preset.codeReviewers.length;
    const used =
      options.codeReviewerCount === "all"
        ? total
        : Math.max(1, Math.min(total, options.codeReviewerCount));
    userConstraints.push(
      zh
        ? `- 本轮代码审查人数：启用前 **${used}** 位审查员（预设共配置 ${total} 位）。`
        : `- Code reviewers for this round: dispatch the first **${used}** reviewer(s) (of ${total} configured).`,
    );
  }
  if (!options?.skipReview && options?.planReviewerCount !== undefined) {
    const total = eff.preset.planReviewers.length;
    const used =
      options.planReviewerCount === "all"
        ? total
        : Math.max(1, Math.min(total, options.planReviewerCount));
    userConstraints.push(
      zh
        ? `- 本轮方案审查人数：启用前 **${used}** 位方案审查员（预设共配置 ${total} 位）。`
        : `- Plan reviewers for this round: dispatch the first **${used}** plan reviewer(s) (of ${total} configured).`,
    );
  }
  const dispatchTool = formatPaseoToolName(
    "paseo_team_dispatch",
    options?.provider,
  );
  if (options?.parallelDevelopers === false) {
    userConstraints.push(
      zh
        ? "- 用户要求本轮使用**单 Developer**（不拆分并行开发）。"
        : "- User requested a **single Developer** (do not split into parallel developers).",
    );
  } else if (typeof options?.parallelDevelopers === "number") {
    userConstraints.push(
      zh
        ? `- 用户希望拆分为 **${options.parallelDevelopers} 路并行 Developer**（前提是文件写边界完全不重叠，并在调用 \`${dispatchTool}\` 时传入各自 \`scope\` 与共享 \`group\`）。`
        : `- User requested **${options.parallelDevelopers} parallel Developers** (split along disjoint file allowlists and pass each module's \`scope\` + shared \`group\` to \`${dispatchTool}\`).`,
    );
  } else if (options?.parallelDevelopers === true) {
    userConstraints.push(
      zh
        ? `- 用户希望按模块拆分为**多路并行 Developer**（划清不重叠文件白名单，并在调用 \`${dispatchTool}\` 时传入各自 \`scope\` 与共享 \`group\`）。`
        : `- User requested **parallel Developers** along disjoint module file boundaries (pass each module's \`scope\` and shared \`group\` to \`${dispatchTool}\`).`,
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
          lang,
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

  const autoFailoverEnabled =
    normalizeCoordinatorFailover(config.coordinatorFailover).strategy !== "off";

  const guide = buildCoordinatorTeamGuide({
    teamName: eff.teamName,
    rosterLines,
    unsetRoles: unset,
    userConstraints,
    autoFailoverEnabled,
    provider: options?.provider,
    lang,
  });

  return {
    teamName: eff.teamName,
    rosterLines,
    unset,
    userConstraints,
    autoFailoverEnabled,
    guide,
  };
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

  const parsed = parseInlineTaskDirectives(cleanedRawArgs);
  const promptLang = detectPromptLanguage(parsed.goal, input.language ?? "en");
  const zh = promptLang === "zh";

  const coordHandle = paseo.agents.ref(input.agentId);
  const refreshed = await coordHandle.refresh().catch(() => null);
  const coordAgent = refreshed?.agent as
    { status?: string; provider?: string } | undefined;
  const status = coordAgent?.status;
  if (status === "running" || status === "initializing") {
    throw new Error(
      zh
        ? "当前对话正在运行中，请等本轮回复结束后再运行 /paseo-team。"
        : "This chat is currently running a turn. Wait for it to finish before running /paseo-team.",
    );
  }

  const resolved = await resolveTeamGuideForCwd(paseo, input.cwd, {
    teamOverride: parsed.teamOverride,
    useExpert: parsed.useExpert,
    requireReview: parsed.requireReview,
    requirePlanReview: parsed.requirePlanReview,
    skipReview: parsed.skipReview,
    codeReviewerCount: parsed.codeReviewerCount,
    planReviewerCount: parsed.planReviewerCount,
    parallelDevelopers: parsed.parallelDevelopers,
    providerCooldowns: input.providerCooldowns,
    provider: coordAgent?.provider,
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
    goal: parsed.goal,
    teamName: resolved.teamName,
    rosterLines: resolved.rosterLines,
    userConstraints: resolved.userConstraints,
    autoFailoverEnabled: resolved.autoFailoverEnabled,
    provider: coordAgent?.provider,
    lang: promptLang,
  });

  if (typeof coordHandle.setMetadata === "function") {
    const directivesPatch: Record<string, string | number | boolean> = {};
    if (parsed.teamOverride) directivesPatch.teamOverride = parsed.teamOverride;
    if (parsed.useExpert !== undefined) {
      directivesPatch.useExpert = parsed.useExpert;
    }
    if (parsed.requireReview) directivesPatch.requireReview = true;
    if (parsed.requirePlanReview) directivesPatch.requirePlanReview = true;
    if (parsed.skipReview) directivesPatch.skipReview = true;
    if (parsed.codeReviewerCount !== undefined) {
      directivesPatch.codeReviewerCount = parsed.codeReviewerCount;
    }
    if (parsed.planReviewerCount !== undefined) {
      directivesPatch.planReviewerCount = parsed.planReviewerCount;
    }
    if (parsed.parallelDevelopers !== undefined) {
      directivesPatch.parallelDevelopers = parsed.parallelDevelopers;
    }

    await coordHandle
      .setMetadata({
        [TEAM_ENABLED_METADATA_KEY]: true,
        ...(Object.keys(directivesPatch).length > 0
          ? { [TEAM_DIRECTIVES_METADATA_KEY]: directivesPatch }
          : {}),
      })
      .catch(() => {});
  }

  await coordHandle.send(kickoffPrompt);

  return {
    coordinatorAgentId: input.agentId,
    teamName: resolved.teamName,
    message: zh
      ? "已在当前对话启动团队协作。"
      : "Team collaboration started in this chat.",
  };
}

/**
 * Single stateless read-only fallback tool: returns the configured role models
 * and team protocol as plain text (never writes disk state, never locks anything,
 * and omits `structuredContent` so Paseo's MCP bridge preserves the full text).
 */
export function createRosterTool(options?: {
  getProviderCooldowns?: () => ReadonlyMap<string, number>;
}): AgentToolDefinition {
  return defineAgentTool({
    name: "paseo_team_roster",
    title: "Paseo Team Roster",
    description:
      "Read-only lookup for the user's configured Paseo Team role models (Developer, Expert, Plan/Code Reviewers) and workflow protocol. Call when `/paseo-team` is invoked directly, when switching presets, or when the user changes reviewer counts mid-task.",
    input: z.object({
      preset: z
        .string()
        .min(1)
        .optional()
        .describe("Optional preset name override."),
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
      const lang = detectPromptLanguage(
        parsed?.goal || context?.agent?.title || "",
        "en",
      );
      try {
        const resolved = await resolveTeamGuideForCwd(paseo, cwd, {
          teamOverride: args.preset ?? parsed?.teamOverride,
          useExpert: parsed?.useExpert,
          requireReview: parsed?.requireReview,
          requirePlanReview: parsed?.requirePlanReview,
          skipReview: parsed?.skipReview,
          codeReviewerCount: parsed?.codeReviewerCount,
          planReviewerCount: parsed?.planReviewerCount,
          parallelDevelopers: parsed?.parallelDevelopers,
          providerCooldowns: options?.getProviderCooldowns?.(),
          provider: context?.agent?.provider,
          lang,
        });
        const agentId = context?.agent?.id?.trim();
        if (agentId) {
          const handle = paseo.agents.ref(agentId);
          if (typeof handle.setMetadata === "function") {
            await handle
              .setMetadata({ [TEAM_ENABLED_METADATA_KEY]: true })
              .catch(() => {});
          }
        }
        return { text: resolved.guide };
      } catch (err) {
        return {
          text: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  });
}

export interface TeamDispatchToolOptions {
  getProviderCooldowns?: () => ReadonlyMap<string, number>;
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
  return defineAgentTool({
    name: "paseo_team_dispatch",
    title: "Dispatch Paseo Team Member",
    description:
      "Create a Paseo Team role subagent (Developer, Expert, Plan Reviewer, or Code Reviewer) in the current workspace or send rework/follow-up to an existing Team subagent via `agentId`. Model, mode, thinking level, and team labels are filled automatically from the active preset.",
    input: z.object({
      role: z
        .enum(["developer", "expert", "plan-reviewer", "code-reviewer"])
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
        .describe("Optional preset name override."),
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

          const lang = detectPromptLanguage(
            `${args.prompt} ${refreshedCaller?.title ?? caller.title ?? ""}`,
            "en",
          );
          const zh = lang === "zh";
          const treeKeyRaw = liveCallerMeta[TEAM_HANDOFF_GROUP_METADATA_KEY];
          const treeKey =
            typeof treeKeyRaw === "string" && treeKeyRaw.trim()
              ? treeKeyRaw.trim()
              : caller.id;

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

            type TargetSnap = {
              id?: string;
              workspaceId?: string | null;
              status?: string;
              archivedAt?: string | null;
              capabilities?: { supportsSessionPersistence?: boolean } | null;
              persistence?: {
                sessionId?: string | null;
                nativeHandle?: string | null;
              } | null;
              metadata?: Record<string, unknown>;
            };

            const loadTargetSnap = async (
              ref: ReturnType<PaseoApi["agents"]["ref"]>,
            ): Promise<{ snap?: TargetSnap; error?: string }> => {
              try {
                const res = await ref.refresh();
                return { snap: res?.agent as TargetSnap | undefined };
              } catch (err) {
                return {
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            };

            let targetRef = paseo.agents.ref(targetId);
            let { snap: targetSnap, error: refreshError } =
              await loadTargetSnap(targetRef);

            const isUsableSnap = (snap: TargetSnap | undefined): boolean =>
              Boolean(
                snap &&
                !snap.archivedAt &&
                (snap.status !== "closed" || isResumableClosedAgent(snap)),
              );

            // Prefix resolution & self-healing candidate list when exact ID misses
            let reusableCandidates: LiveAgentRecord[] = [];
            if (!isUsableSnap(targetSnap)) {
              const liveMap = await fetchLiveAgentMapOrNull(paseo);
              if (liveMap && liveMap.size > 0) {
                const callerGroupRaw =
                  liveCallerMeta[TEAM_HANDOFF_GROUP_METADATA_KEY];
                const callerGroup =
                  typeof callerGroupRaw === "string" && callerGroupRaw.trim()
                    ? callerGroupRaw.trim()
                    : (liveMap.get(caller.id)?.handoffGroup ?? null);
                const groupCoordIds = new Set<string>([caller.id]);
                if (callerGroup) {
                  for (const rec of liveMap.values()) {
                    if (rec.handoffGroup === callerGroup) {
                      groupCoordIds.add(rec.id);
                    }
                  }
                }
                reusableCandidates = [...liveMap.values()].filter(
                  (rec) =>
                    rec.id !== caller.id &&
                    !rec.background &&
                    !rec.archivedAt &&
                    (rec.status !== "closed" || rec.resumableClosed === true) &&
                    !rec.handoffTo &&
                    Boolean(
                      rec.parentAgentId && groupCoordIds.has(rec.parentAgentId),
                    ),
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
                    const loaded = await loadTargetSnap(targetRef);
                    targetSnap = loaded.snap;
                    refreshError = loaded.error;
                  }
                }
              }
            }

            if (!isUsableSnap(targetSnap)) {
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
                  ? zh
                    ? `\n当前团队中可复用的子会话：\n${candidateLines.join("\n")}\n请改用上方正确 \`agentId\` 重试（或省略 \`agentId\` 新建）。`
                    : `\nReusable subagents in this team:\n${candidateLines.join("\n")}\nRetry with one of the IDs above (or omit \`agentId\` to create a new one).`
                  : "";
              const reasonText = targetSnap?.archivedAt
                ? `Subagent ${targetId} is archived and cannot be reused.`
                : targetSnap?.status === "closed"
                  ? `Subagent ${targetId} is closed and cannot be resumed (session persistence unavailable).`
                  : refreshError
                    ? `Failed to read subagent ${targetId}: ${refreshError}.`
                    : `Subagent ${targetId} was not found or is no longer active.`;
              return {
                text: `${reasonText}${hint}`,
                isError: true,
              };
            }

            const usableSnap = targetSnap!;
            const callerWs = refreshedCaller?.workspaceId ?? caller.workspaceId;
            if (
              callerWs &&
              usableSnap.workspaceId &&
              usableSnap.workspaceId !== callerWs
            ) {
              return {
                text: `Subagent ${targetId} belongs to a different workspace.`,
                isError: true,
              };
            }

            if (
              usableSnap.status === "running" ||
              usableSnap.status === "initializing"
            ) {
              return {
                text: zh
                  ? `子会话 ${targetId} 当前仍在运行中；请先等待本轮回传结果到达后再派发下一项任务，避免吞掉前轮汇报。`
                  : `Subagent ${targetId} is still running its current turn; wait for its completion report before sending the next task.`,
                isError: true,
              };
            }

            if (
              usableSnap.metadata?.[TEAM_DISPATCHED_METADATA_KEY] !== true &&
              typeof targetRef.setMetadata === "function"
            ) {
              await targetRef
                .setMetadata({
                  [TEAM_SUBAGENT_METADATA_KEY]: true,
                  [TEAM_DISPATCHED_METADATA_KEY]: true,
                })
                .catch(() => {});
            }

            const resumedFromClosed = usableSnap.status === "closed";
            let promptToSend = args.prompt;
            if (args.role === "code-reviewer") {
              const enriched = await appendCodeReviewDiffContext({
                cwd,
                treeKey,
                prompt: args.prompt,
                isReuse: true,
                lang,
              });
              promptToSend = enriched.prompt;
            }

            try {
              await targetRef.send(promptToSend, {
                activeTurnBehavior: "queue",
              });
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              return {
                text: resumedFromClosed
                  ? zh
                    ? `恢复已关闭子会话 \`${targetId}\` 失败：${detail}。可省略 \`agentId\` 新建会话继续。`
                    : `Failed to resume closed subagent \`${targetId}\`: ${detail}. Omit \`agentId\` to create a fresh subagent if needed.`
                  : detail,
                isError: true,
              };
            }
            return {
              text: zh
                ? `已${resumedFromClosed ? "恢复并" : ""}向 ${args.role} 子会话 \`${targetId}\` 发送任务。请立即结束本轮，等待 \`[Team 子会话回传]\` 通知，不要轮询。`
                : `${resumedFromClosed ? "Resumed and sent" : "Sent"} follow-up task to ${args.role} subagent \`${targetId}\`. End your turn now and wait for \`[Team Subagent Result]\` without polling.`,
              structuredContent: {
                agentId: targetId,
                role: args.role,
                mode: "reused",
                ...(resumedFromClosed ? { resumedFromClosed: true } : {}),
              },
            };
          }

          // 2. Create new role subagent in the current workspace
          const savedDir =
            liveCallerMeta[TEAM_DIRECTIVES_METADATA_KEY] &&
            typeof liveCallerMeta[TEAM_DIRECTIVES_METADATA_KEY] === "object" &&
            !Array.isArray(liveCallerMeta[TEAM_DIRECTIVES_METADATA_KEY])
              ? (liveCallerMeta[TEAM_DIRECTIVES_METADATA_KEY] as Record<
                  string,
                  unknown
                >)
              : {};
          const savedTeamOverride =
            typeof savedDir.teamOverride === "string"
              ? savedDir.teamOverride
              : undefined;

          const { providers } = await readProviderCatalog(paseo, cwd);
          const { config } = loadAndUpgradeConfig();
          const eff = resolveEffectiveTeam(config, cwd, {
            teamOverride: args.preset ?? savedTeamOverride,
          });
          const unset = unsetRoles(eff.preset, lang);
          if (unset.length > 0) {
            return {
              text: zh
                ? `预设「${eff.teamName}」还有角色未选择模型：${unset.join("、")}。请先让用户在团队配置中选好模型。`
                : `Preset "${eff.teamName}" has unset role models: ${unset.join(", ")}. Ask the user to configure them in Team settings first.`,
              isError: true,
            };
          }

          let spec: RoleModelSpec;
          let slotIndex: number | undefined;
          if (args.role === "developer") {
            spec = eff.preset.developer;
          } else if (args.role === "expert") {
            spec = eff.preset.expert;
          } else if (args.role === "plan-reviewer") {
            const list = eff.preset.planReviewers;
            slotIndex = Math.max(
              0,
              Math.min(list.length - 1, (args.slot ?? 1) - 1),
            );
            spec = list[slotIndex];
          } else {
            const list = eff.preset.codeReviewers;
            slotIndex = Math.max(
              0,
              Math.min(list.length - 1, (args.slot ?? 1) - 1),
            );
            spec = list[slotIndex];
          }

          let usageResponse: unknown = null;
          if (typeof paseo.providers?.listUsage === "function") {
            usageResponse = await paseo.providers.listUsage().catch(() => null);
          }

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
            ...(trimmedGroup ? { [TEAM_WAVE_LABEL_KEY]: trimmedGroup } : {}),
          };

          const defaultTitle =
            args.role === "developer"
              ? trimmedScope
                ? `Developer (${trimmedScope})`
                : "Developer"
              : args.role === "expert"
                ? "Expert"
                : args.role === "plan-reviewer"
                  ? `Plan Reviewer #${(slotIndex ?? 0) + 1}`
                  : `Code Reviewer #${(slotIndex ?? 0) + 1}`;
          const resolvedTitle = args.title?.trim() || defaultTitle;

          let createPrompt = args.prompt;
          if (args.role === "code-reviewer") {
            const enriched = await appendCodeReviewDiffContext({
              cwd,
              treeKey,
              prompt: args.prompt,
              isReuse: false,
              lang,
            });
            createPrompt = enriched.prompt;
          }

          const callerWs = refreshedCaller?.workspaceId ?? caller.workspaceId;
          const createPayload = {
            parent: callerRef,
            config: {
              provider: launch.providerArg,
              ...(launch.modeId ? { modeId: launch.modeId } : {}),
              ...(launch.thinkingOptionId
                ? { thinkingOptionId: launch.thinkingOptionId }
                : {}),
            },
            title: resolvedTitle,
            labels,
            metadata: {
              [TEAM_SUBAGENT_METADATA_KEY]: true,
              [TEAM_DISPATCHED_METADATA_KEY]: true,
            } as unknown as Record<string, never>,
            prompt: createPrompt,
          };

          const createdHandle =
            callerWs && typeof paseo.workspaces?.ref === "function"
              ? await paseo.workspaces
                  .ref(callerWs)
                  .agents.create(createPayload)
              : await paseo.agents.create({
                  ...createPayload,
                  cwd,
                });

          return {
            text: zh
              ? `已派发 ${resolvedTitle}（\`${createdHandle.id}\` · \`${launch.providerArg}\`）。请立即结束本轮，等待 \`[Team 子会话回传]\` 通知，不要轮询。`
              : `Dispatched ${resolvedTitle} (\`${createdHandle.id}\` · \`${launch.providerArg}\`). End your turn now and wait for \`[Team Subagent Result]\` without polling.`,
            structuredContent: {
              agentId: createdHandle.id,
              role: args.role,
              provider: launch.providerArg,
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

// ---------------------------------------------------------------------------
// Live Paseo Agent Tree Graph (Single Source of Truth)
// ---------------------------------------------------------------------------

const ROLE_SLOT_SUFFIX = String.raw`(?:\s*(?:#?\d+|[一二三四]))?`;
const UNBRACKETED_ROLE_DELIM = String.raw`\s*(?:[:：\-–—·/]|$)`;

export function inferTeamRole(options: {
  labels?: Record<string, string>;
  title?: string | null;
}): Exclude<AgentRoleDto, "coordinator" | "subagent"> | null {
  const explicit = (
    options.labels?.[TEAM_ROLE_LABEL_KEY] ||
    options.labels?.["role"] ||
    ""
  )
    .trim()
    .toLowerCase();
  if (
    explicit === "developer" ||
    explicit === "expert" ||
    explicit === "plan-reviewer" ||
    explicit === "code-reviewer"
  ) {
    return explicit;
  }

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
  id: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  title: string;
  cwd: string;
  status: LiveAgentStatusDto;
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  labels: Record<string, string>;
  isTeamEnabled: boolean;
  handoffGroup?: string | null;
  handoffFrom?: string | null;
  handoffTo?: string | null;
  scopeLabel?: string | null;
  waveId?: string | null;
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
  const rawStatus = String(a.status ?? "idle");
  let status: LiveAgentStatusDto = "idle";
  if (blockingPendingCount > 0) {
    status = "awaiting_permission";
  } else if (
    rawStatus === "initializing" ||
    rawStatus === "running" ||
    rawStatus === "error" ||
    rawStatus === "closed"
  ) {
    status = rawStatus;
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
    provider: typeof a.provider === "string" ? a.provider : "agent",
    model: typeof a.model === "string" ? a.model : null,
    thinkingOptionId:
      typeof a.thinkingOptionId === "string" ? a.thinkingOptionId : null,
    labels,
    isTeamEnabled:
      metadata[TEAM_ENABLED_METADATA_KEY] === true || hasTeamSlashPrefix(title),
    handoffGroup,
    handoffFrom,
    handoffTo,
    scopeLabel:
      typeof labels[TEAM_SCOPE_LABEL_KEY] === "string" &&
      labels[TEAM_SCOPE_LABEL_KEY].trim()
        ? labels[TEAM_SCOPE_LABEL_KEY].trim()
        : null,
    waveId:
      typeof labels[TEAM_WAVE_LABEL_KEY] === "string" &&
      labels[TEAM_WAVE_LABEL_KEY].trim()
        ? labels[TEAM_WAVE_LABEL_KEY].trim()
        : null,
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
    const listed = await paseo.agents.list({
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

function hasSameTreeParent(
  info: LiveAgentRecord,
  liveMap: Map<string, LiveAgentRecord>,
): boolean {
  if (!info.parentAgentId) return false;
  const parent = liveMap.get(info.parentAgentId);
  if (!parent) return false;
  // Cross-workspace root spawns (e.g. launching a new worktree coordinator from
  // another workspace chat) form their own independent Team tree, matching index.server.ts.
  if (
    info.workspaceId &&
    parent.workspaceId &&
    info.workspaceId !== parent.workspaceId
  ) {
    return false;
  }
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

function collectCoordinatorLineage(
  rootId: string,
  liveMap: Map<string, LiveAgentRecord>,
): LiveAgentRecord[] {
  const start = liveMap.get(rootId);
  if (!start) return [];
  const ids = new Set<string>([start.id]);
  const queue: LiveAgentRecord[] = [start];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const neighbors: Array<string | null | undefined> = [
      cur.handoffFrom,
      cur.handoffTo,
    ];
    if (cur.handoffGroup) {
      for (const candidate of liveMap.values()) {
        if (
          !candidate.background &&
          !candidate.parentAgentId &&
          candidate.handoffGroup === cur.handoffGroup
        ) {
          neighbors.push(candidate.id);
        }
      }
    }
    for (const candidate of liveMap.values()) {
      if (candidate.background || candidate.parentAgentId) continue;
      if (candidate.handoffTo === cur.id || candidate.handoffFrom === cur.id) {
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

function canJoinParallelWave(
  prev:
    | {
        role: AgentRoleDto;
        waveId?: string;
        members: LiveAgentRecord[];
      }
    | undefined,
  child: LiveAgentRecord,
  role: AgentRoleDto,
  waveId: string | undefined,
): boolean {
  if (!prev || prev.role !== role) return false;

  // Subagent quota/overload handoff chain always stays in the same layer as its predecessor.
  if (
    child.handoffFrom &&
    prev.members.some((m) => m.id === child.handoffFrom)
  ) {
    return true;
  }

  // Wave IDs must match (either both unset or identical explicit wave strings).
  if ((prev.waveId ?? "") !== (waveId ?? "")) return false;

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

  // A wave whose members all closed before this child started is an earlier finished wave.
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
    role === "developer" && parallelCount > 1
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

export function buildAgentTree(
  rootId: string,
  liveMap: Map<string, LiveAgentRecord>,
  lang: UiLanguage,
  recoveryStates?: ReadonlyMap<string, CoordinatorRecoveryStateDto>,
): AgentTreeSnapshotDto | null {
  const rawRoot = liveMap.get(rootId);
  if (!rawRoot || rawRoot.background) return null;

  const lineage = collectCoordinatorLineage(rootId, liveMap);
  const activeRoot =
    lineage.find((c) => !c.handoffTo || !liveMap.has(c.handoffTo)) ??
    lineage[lineage.length - 1] ??
    rawRoot;

  const childrenByParent = new Map<string, LiveAgentRecord[]>();
  for (const agent of liveMap.values()) {
    if (agent.background || !agent.parentAgentId) continue;
    const list = childrenByParent.get(agent.parentAgentId) ?? [];
    list.push(agent);
    childrenByParent.set(agent.parentAgentId, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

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

  // Group direct children into chronological parallel waves:
  // - Merge only into the immediately preceding wave of the same role when `waveId` matches,
  //   slots do not collide, and the previous wave was not already closed before this child started.
  // - Never pull a later sequential wave backward across intermediate review/expert stages.
  const roleLayerCounts = new Map<AgentRoleDto, number>();
  let devWaveIndex = 0;
  let expertStageIndex = 0;
  let codeReviewRoundInWave = 0;
  let planReviewRoundInStage = 0;
  let subagentStageIndex = 0;
  const waves: Array<{
    role: AgentRoleDto;
    waveId?: string;
    members: LiveAgentRecord[];
  }> = [];

  for (const child of orderedDirectKids) {
    const role: AgentRoleDto =
      inferTeamRole({ labels: child.labels, title: child.title }) ?? "subagent";
    const waveId =
      child.waveId || child.labels[TEAM_WAVE_LABEL_KEY]?.trim() || undefined;
    const prev = waves[waves.length - 1];
    if (canJoinParallelWave(prev, child, role, waveId)) {
      prev.members.push(child);
    } else {
      waves.push({ role, ...(waveId ? { waveId } : {}), members: [child] });
    }
  }

  const allTreeAgents: LiveAgentRecord[] = [...lineage];
  for (const wave of waves) {
    const uniqueLayerNum = (roleLayerCounts.get(wave.role) ?? 0) + 1;
    roleLayerCounts.set(wave.role, uniqueLayerNum);

    let displayStageIndex = uniqueLayerNum;
    if (wave.role === "developer") {
      devWaveIndex += 1;
      codeReviewRoundInWave = 0;
      planReviewRoundInStage = 0;
      displayStageIndex = devWaveIndex;
    } else if (wave.role === "expert") {
      expertStageIndex += 1;
      planReviewRoundInStage = 0;
      displayStageIndex = expertStageIndex;
    } else if (wave.role === "code-reviewer") {
      codeReviewRoundInWave += 1;
      displayStageIndex = codeReviewRoundInWave;
    } else if (wave.role === "plan-reviewer") {
      planReviewRoundInStage += 1;
      displayStageIndex = planReviewRoundInStage;
    } else if (wave.role === "subagent") {
      subagentStageIndex += 1;
      displayStageIndex = subagentStageIndex;
    }

    const activeSlotCount = wave.members.filter(
      (m) => !m.handoffTo || !liveMap.has(m.handoffTo),
    ).length;
    const nodes = wave.members.map((agent, idx) => {
      allTreeAgents.push(agent);
      const slotIdx = resolveNodeSlotIndex(agent, wave.role, idx);
      return toGraphNode(agent, wave.role, slotIdx, wave.members.length, lang);
    });
    layers.push({
      layerId: `${wave.role}-${uniqueLayerNum}`,
      title: layerTitleForRole(
        wave.role,
        displayStageIndex,
        lang,
        activeSlotCount,
      ),
      status: summarizeLayerStatus(nodes),
      nodes,
    });

    // If any member spawned nested children (e.g. cross-worktree coordinator), render them below.
    const nested: LiveAgentRecord[] = [];
    for (const member of wave.members) {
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
        layerId: `${wave.role}-${uniqueLayerNum}-nested`,
        title: lang === "zh" ? "二级子会话" : "Nested Sessions",
        status: summarizeLayerStatus(nestedNodes),
        nodes: nestedNodes,
      });
    }
  }

  let runningCount = 0;
  let attentionCount = 0;
  let latestUpdated = activeRoot.updatedAt;
  const earliestCreated = lineage[0]?.createdAt ?? activeRoot.createdAt;
  for (const agent of allTreeAgents) {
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
    if (agent.updatedAt > latestUpdated) {
      latestUpdated = agent.updatedAt;
    }
  }

  let recovery: CoordinatorRecoveryStateDto | null = null;
  if (recoveryStates) {
    const activeCoordState = recoveryStates.get(activeRoot.id) ?? null;
    if (activeCoordState && activeCoordState.phase !== "handed_off") {
      recovery = activeCoordState;
    } else {
      for (const agent of allTreeAgents) {
        if (agent.handoffTo && liveMap.has(agent.handoffTo)) continue;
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
