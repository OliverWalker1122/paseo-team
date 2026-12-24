import { createHash } from "node:crypto";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type {
  PluginHookAgent,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import {
  type AgentRoleDto,
  type BaseRoleModelSpecDto,
  COORDINATOR_COMPACT_TIMELINE_KIND,
  COORDINATOR_HANDOFF_TIMELINE_KIND,
  type CoordinatorCompactTimelineDataDto,
  type CoordinatorFailoverConfigDto,
  type CoordinatorHandoffTimelineDataDto,
  type CoordinatorRecoveryStateDto,
  hasTeamSlashPrefix,
  type ProviderCatalogItemDto,
  type RoleModelSpecDto,
  TEAM_ACTIVE_GROUP_METADATA_KEY,
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_GROUP_LABEL_KEY,
  TEAM_HANDOFF_COUNT_METADATA_KEY,
  TEAM_HANDOFF_FROM_METADATA_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_REASON_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_ROLE_LABEL_KEY,
  TEAM_SCOPE_LABEL_KEY,
  TEAM_SLOT_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
  readTeamGroupId,
  readTeamScopeLabel,
} from "../shared/contracts.ts";
import { detectPromptLanguage, type UiLanguage } from "../shared/i18n.ts";
import {
  type CoordinatorAutoCompactScope,
  DEFAULT_MAX_HANDOFFS,
  loadConfig,
  normalizeCoordinatorAutoCompactScope,
  normalizeCoordinatorAutoCompactTokens,
  normalizeCoordinatorFailover,
  resolveEffectiveTeam,
} from "./config-store.ts";
import {
  type BufferedBatchResult,
  type BufferedBatchState,
  DeliveryOutboxStore,
  formatSubagentDeliverySummary,
  type FreshRelayRequest,
  type PendingDeliveryRecord,
} from "./delivery.ts";
import {
  collectGroupCoordinatorIds,
  coordinatorCallbackBehavior,
  fetchLiveAgentMap,
  hasActiveTurn,
  hasSameTreeParent,
  inferTeamRole,
  isResumableClosedAgent,
  type LiveAgentRecord,
  memberSpec,
  resolveTeamGuideForCwd,
  savedTaskDirectives,
  readProviderCatalog,
  sendFromAgent,
} from "./handlers.ts";
import {
  buildBridgedSubagentResultPrompt,
  buildCoordinatorHandoffPrompt,
  buildCoordinatorSubagentSwappedNotice,
  buildCoordinatorSubagentWaitingNotice,
  buildFreshCoordinatorChecklistRequestPrompt,
  buildFreshCoordinatorTakeoverPrompt,
  buildMergedBatchResultPrompt,
  buildPostCompactTeamRefreshNote,
  buildSubagentHandoffPrompt,
  buildSubagentContextHint,
  withMemberFocus,
  FRESH_COORDINATOR_CHECKLIST_MARKER,
  type HandoffSubagentBrief,
} from "./prompts.ts";
import {
  type AgentSnapshotLike,
  assessProviderUsage,
  classifyTurnInterruption,
  computeResetDelayMs,
  DEFAULT_PROVIDER_COOLDOWN_MS,
  FALLBACK_CHECK_INTERVAL_MS,
  isFallbackProviderEligible,
  isOverloadFailureMessage,
  isQuotaFailureMessage,
  redactSensitiveText,
  RESET_GRACE_MS,
  type TimelineEntryLike,
  type TimelinePageLike,
} from "./quota.ts";
import { formatPaseoToolName, normalizeProviderId } from "./tool-names.ts";

const DEFAULT_CONTINUE_PROMPT = "Continue the unfinished task.";
const AUTO_COMPACT_MESSAGE_ID_PREFIX = "paseo-team:auto-compact:";
const AUTO_COMPACT_KNOWN_PROVIDERS = new Set([
  "antigravity",
  "claude",
  "codex",
]);
const AUTO_COMPACT_MIN_INTERVAL_MS = 60_000;
const AUTO_COMPACT_PENDING_TTL_MS = 5 * 60_000;
const AUTO_COMPACT_RETRY_BACKOFF_MS = 10 * 60_000;
const AUTO_COMPACT_INEFFECTIVE_GROWTH_TOKENS = 50_000;
const AUTO_COMPACT_NATIVE_YIELD_RATIO = 0.85;
const COMPACTION_DROP_MIN_PREV_TOKENS = 80_000;
const COMPACTION_DROP_MIN_DELTA_TOKENS = 50_000;
const COMPACTION_DROP_MAX_RATIO = 0.65;
const METER_REFRESH_STALE_RATIO = 0.7;

function isCompactSlashCommand(text: string): boolean {
  return /^\/compact(?:\s|$)/i.test(text.trim());
}

function isCompactionMeterRefreshPending(options: {
  provider?: string;
  usedTokens?: number;
  preCompactTokens?: number;
  sharpDrop: boolean;
}): boolean {
  if (options.sharpDrop) return false;
  const used = options.usedTokens;
  const pre = options.preCompactTokens;
  if (
    typeof used === "number" &&
    Number.isFinite(used) &&
    used > 0 &&
    typeof pre === "number" &&
    Number.isFinite(pre) &&
    pre > 0
  ) {
    return used >= pre * METER_REFRESH_STALE_RATIO;
  }
  return normalizeProviderId(options.provider) === "antigravity";
}

interface PendingAutoCompactState {
  preCompactTokens: number;
  thresholdTokens: number;
  startedAt: number;
}

interface AutoCompactTrackerState {
  awaitingPostCompactTurn: boolean;
  lastCompactAt: number;
  backoffUntil?: number;
  minRetryTokens?: number;
}

interface ObservedContextUsage {
  tokens: number;
  provider: string;
  sessionId: string | null;
}

interface PendingDeliveryContextRefreshState {
  treeKey: string;
  fallbackNote: string;
  systemNoteConsumed: boolean;
  reloadSucceeded: boolean;
}

function readSnapshotSessionId(snapshot: {
  runtimeInfo?: { sessionId?: string | null } | null;
  persistence?: { sessionId?: string | null } | null;
}): string | null {
  const runtimeSid = snapshot.runtimeInfo?.sessionId;
  if (typeof runtimeSid === "string" && runtimeSid.trim()) {
    return runtimeSid.trim();
  }
  const persistedSid = snapshot.persistence?.sessionId;
  if (typeof persistedSid === "string" && persistedSid.trim()) {
    return persistedSid.trim();
  }
  return null;
}

const MAX_TRANSCRIPT_EXCERPTS = 10;
const MAX_EXCERPT_CHARS = 700;
const MAX_SUBAGENT_SUMMARY_CHARS = 600;
const DEFAULT_PARALLEL_WAIT_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_DELIVERY_RETRY_BASE_MS = 3_000;
const MAX_DELIVERY_RETRY_ATTEMPTS = 5;

interface WaitRuntimeState {
  agentId: string;
  role: AgentRoleDto;
  treeKey: string;
  provider: string;
  generation: number;
  activityVersion: number;
  lastUserMessageAt: string | null;
  handledNoticeId: string | null;
  exhaustedWindowIds: string[];
  hasNoUsageSource: boolean;
  knownResetMs: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  continuePrompt: string;
  publicState: CoordinatorRecoveryStateDto;
}

export interface FailoverManagerOptions {
  now?: () => number;
  random?: () => number;
  resetGraceMs?: number;
  fallbackCheckIntervalMs?: number;
  parallelWaitTimeoutMs?: number;
  deliveryRetryBaseMs?: number;
  inlineReplyMaxChars?: number;
  configDir?: string;
  onStateChange?: () => void;
}

function truncateClean(text: string, maxChars: number): string {
  const normalized = redactSensitiveText(text).replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractGoalFromMessage(text: string): string {
  const trimmed = text.trim();
  const zh = /^\[Team 任务启动\][^\n]*\n任务目标：([^\n]+)/.exec(trimmed);
  if (zh) return zh[1].trim();
  const en = /^\[Team Kickoff\][^\n]*\nGoal:\s*([^\n]+)/.exec(trimmed);
  if (en) return en[1].trim();
  const zhHandoff = /^\[Team 主控交接\][\s\S]*?\n核心任务目标：([^\n]+)/.exec(
    trimmed,
  );
  if (zhHandoff) return zhHandoff[1].trim();
  const enHandoff =
    /^\[Team Coordinator Handoff\][\s\S]*?\nTask goal:\s*([^\n]+)/.exec(
      trimmed,
    );
  if (enHandoff) return enHandoff[1].trim();
  return trimmed.replace(/^\/paseo-team\s+/i, "").trim();
}

function extractTranscriptContext(
  page: TimelinePageLike | null | undefined,
  fallbackTitle: string,
): { goal: string; excerpts: string[] } {
  const entries: TimelineEntryLike[] = Array.isArray(page?.entries)
    ? page.entries
    : [];
  let goal = "";
  const excerpts: string[] = [];

  for (const entry of entries) {
    const item = entry?.item;
    if (!item) continue;
    if (item.type === "user_message" && typeof item.text === "string") {
      const cleaned = extractGoalFromMessage(item.text);
      if (!goal && cleaned) {
        goal = truncateClean(cleaned, 300);
      }
      if (cleaned) {
        excerpts.push(`- User: ${truncateClean(cleaned, MAX_EXCERPT_CHARS)}`);
      }
    } else if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.trim()
    ) {
      excerpts.push(
        `- Coordinator: ${truncateClean(item.text, MAX_EXCERPT_CHARS)}`,
      );
    }
  }

  return {
    goal: goal || truncateClean(fallbackTitle || "Continue team task", 300),
    excerpts: excerpts.slice(-MAX_TRANSCRIPT_EXCERPTS),
  };
}

function extractLatestAssistantSummary(
  page: TimelinePageLike | null | undefined,
  maxChars: number,
): string {
  const full = extractLatestAssistantFullText(page);
  return full ? truncateClean(full, maxChars) : "";
}

function extractLatestAssistantFullText(
  page: TimelinePageLike | null | undefined,
  turnId?: string | null,
): string {
  const entries = page?.entries ?? [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const { item, turnId: entryTurn } = entries[i];
    if (turnId && entryTurn && turnId !== entryTurn) continue;
    if (item?.type === "user_message") break;
    if (item?.type === "assistant_message" && typeof item.text === "string") {
      const chunks = [item.text];
      while (i > 0 && item.messageId?.trim()) {
        const prev = entries[i - 1];
        if (
          prev.turnId !== entryTurn ||
          prev.item?.type !== "assistant_message" ||
          prev.item.messageId !== item.messageId ||
          typeof prev.item.text !== "string"
        )
          break;
        chunks.push(prev.item.text);
        i -= 1;
      }
      const text = chunks.reverse().join("");
      if (text.trim()) return text;
    }
    if (
      item?.type === "error" &&
      typeof item.message === "string" &&
      item.message.trim()
    ) {
      return `Error: ${item.message}`;
    }
  }
  return "";
}

// Latest, not first: reused subagents get new assignments via send_agent_prompt.
function extractLatestUserPrompt(
  page: TimelinePageLike | null | undefined,
  fallbackTitle: string,
  maxChars = 3200,
): string {
  const entries = Array.isArray(page?.entries) ? page.entries : [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item;
    if (
      item?.type === "user_message" &&
      typeof item.text === "string" &&
      item.text.trim()
    ) {
      return truncateClean(item.text, maxChars);
    }
  }
  return truncateClean(fallbackTitle || "Continue assigned task", maxChars);
}

// Mode ids that skip every permission prompt (claude / codex / antigravity).
const UNATTENDED_MODE_IDS = new Set(["bypassPermissions", "full-access"]);

function resolveCoordinatorLaunchConfig(options: {
  spec: BaseRoleModelSpecDto;
  catalog: ProviderCatalogItemDto[];
  role?: AgentRoleDto;
  inheritUnattended?: boolean;
}): {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
} {
  const { spec, catalog, role } = options;
  const providerId = spec.model.split("/")[0] ?? spec.model;
  const catEntry = catalog.find((c) => c.provider === providerId);
  const availableModes = catEntry?.modes ?? [];

  let modeId: string | undefined;
  const configuredMode = spec.mode?.trim();
  const unattendedMode = options.inheritUnattended
    ? availableModes.find((m) => UNATTENDED_MODE_IDS.has(m))
    : undefined;
  if (unattendedMode) {
    modeId = unattendedMode;
  } else if (
    configuredMode &&
    configuredMode !== "auto_default" &&
    (availableModes.length === 0 || availableModes.includes(configuredMode))
  ) {
    modeId = configuredMode;
  } else if (
    role &&
    role !== "coordinator" &&
    availableModes.includes("auto-review")
  ) {
    modeId = "auto-review";
  } else if (availableModes.includes("auto")) {
    modeId = "auto";
  } else if (role === "developer" && availableModes.includes("acceptEdits")) {
    modeId = "acceptEdits";
  } else if (availableModes.includes("auto-review")) {
    modeId = "auto-review";
  } else if (catEntry?.defaultModeId) {
    modeId = catEntry.defaultModeId;
  }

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
    ...(modeId ? { modeId } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
  };
}

function asMetadataRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function formatModelLabel(agent: {
  provider?: string | null;
  model?: string | null;
}): string {
  const provider = agent.provider || "agent";
  if (!agent.model) return provider;
  return agent.model.includes("/") ? agent.model : `${provider}/${agent.model}`;
}

function buildFreshCoordinatorTitle(
  rawTitle: string | null | undefined,
  nextCount: number,
  lang: UiLanguage,
): string {
  const base = (rawTitle ?? "")
    .trim()
    .replace(/\s*\((?:新主控|Fresh)(?:\s*#\d+)?\)\s*$/i, "")
    .trim();
  const stem = base || (lang === "zh" ? "团队任务" : "Team task");
  const suffix =
    lang === "zh"
      ? nextCount > 1
        ? ` (新主控 #${nextCount})`
        : " (新主控)"
      : nextCount > 1
        ? ` (Fresh #${nextCount})`
        : " (Fresh)";
  return `${stem}${suffix}`;
}

function extractFreshChecklistReply(
  page: TimelinePageLike | null | undefined,
  marker: string,
): { matched: boolean; reply: string; hasItemsAfterMarker: boolean } {
  const entries = Array.isArray(page?.entries) ? page.entries : [];
  let markerIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item;
    if (
      item?.type === "user_message" &&
      typeof item.text === "string" &&
      item.text.includes(marker)
    ) {
      markerIdx = i;
      break;
    }
  }
  if (markerIdx < 0) {
    return { matched: false, reply: "", hasItemsAfterMarker: false };
  }
  const parts: string[] = [];
  for (let i = markerIdx + 1; i < entries.length; i += 1) {
    const item = entries[i]?.item;
    if (
      item?.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.trim()
    ) {
      parts.push(item.text.trim());
    }
  }
  return {
    matched: true,
    reply: parts.join("\n\n").trim(),
    hasItemsAfterMarker: markerIdx < entries.length - 1,
  };
}

function extractParentAgentId(
  agent?: {
    parentAgentId?: string | null;
    labels?: Record<string, string> | null;
  } | null,
): string | null {
  if (!agent) return null;
  if (typeof agent.parentAgentId === "string" && agent.parentAgentId.trim()) {
    return agent.parentAgentId.trim();
  }
  const fromLabel = agent.labels?.["paseo.parent-agent-id"];
  if (typeof fromLabel === "string" && fromLabel.trim()) {
    return fromLabel.trim();
  }
  return null;
}

// Live lists can be incomplete. Only reject a callback or recovery when
// both ends of the parent link are known and the child is a separate tree.
function isSeparateTree(
  liveMap: Map<string, LiveAgentRecord>,
  agentId: string,
): boolean {
  const child = liveMap.get(agentId);
  return Boolean(
    child?.parentAgentId &&
    liveMap.has(child.parentAgentId) &&
    !hasSameTreeParent(child, liveMap),
  );
}

function isTeamCoordinatorSnapshot(agent: {
  parentAgentId?: string | null;
  labels?: Record<string, string> | null;
  title?: string | null;
  background?: boolean;
  metadata?: Record<string, unknown> | null;
}): boolean {
  if (agent.background) return false;
  if (extractParentAgentId(agent)) return false;
  const meta = asMetadataRecord(agent.metadata);
  return (
    meta[TEAM_ENABLED_METADATA_KEY] === true ||
    hasTeamSlashPrefix(agent.title ?? "")
  );
}

/**
 * Coordinates cross-provider coordinator handoff, in-flight subagent callback
 * bridging (preserving existing Developer & Reviewer sessions), and fail-closed
 * quota-reset auto-resume.
 */
export class CoordinatorFailoverManager {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly resetGraceMs: number;
  private readonly fallbackCheckIntervalMs: number;
  private readonly parallelWaitTimeoutMs: number;
  private readonly deliveryRetryBaseMs: number;
  private readonly inlineReplyMaxChars?: number;
  private readonly configDir?: string;
  private readonly onStateChange?: () => void;

  private readonly waitStates = new Map<string, WaitRuntimeState>();
  private readonly recoverySnapshots = new Map<
    string,
    CoordinatorRecoveryStateDto
  >();
  private readonly inFlightHandoffs = new Set<string>();
  private readonly pendingFreshRelays = new Map<string, FreshRelayRequest>();
  private readonly pendingAutoCompacts = new Map<
    string,
    PendingAutoCompactState
  >();
  private readonly autoCompactTrackers = new Map<
    string,
    AutoCompactTrackerState
  >();
  private readonly providerCompactSupport = new Map<string, boolean>();
  private readonly lastObservedContextUsage = new Map<
    string,
    ObservedContextUsage
  >();
  private readonly lastHandledCompactionKey = new Map<string, string>();
  private readonly pendingDeliveryContextRefreshes = new Map<
    string,
    PendingDeliveryContextRefreshState
  >();
  private readonly handedOffTo = new Map<string, string>();
  private readonly pendingBridgeChildren = new Map<string, string>();
  private readonly providerCooldownUntil = new Map<string, number>();
  private readonly handledNotices = new Map<string, string>();
  private readonly treeLocks = new Map<string, Promise<void>>();
  private readonly batchFlushTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly deliveryRetryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly outbox: DeliveryOutboxStore;
  private recoverOutbox: boolean;
  private disposed = false;

  constructor(options: FailoverManagerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.resetGraceMs = options.resetGraceMs ?? RESET_GRACE_MS;
    this.fallbackCheckIntervalMs =
      options.fallbackCheckIntervalMs ?? FALLBACK_CHECK_INTERVAL_MS;
    this.parallelWaitTimeoutMs =
      options.parallelWaitTimeoutMs ?? DEFAULT_PARALLEL_WAIT_TIMEOUT_MS;
    this.deliveryRetryBaseMs =
      options.deliveryRetryBaseMs ?? DEFAULT_DELIVERY_RETRY_BASE_MS;
    this.inlineReplyMaxChars = options.inlineReplyMaxChars;
    this.configDir = options.configDir;
    this.onStateChange = options.onStateChange;
    this.outbox = new DeliveryOutboxStore({
      configDir: options.configDir,
      now: this.now,
    });
    this.recoverOutbox =
      this.outbox.listPendingDeliveries().length > 0 ||
      this.outbox.listBufferedBatches().length > 0;
  }

  private emitStateChange(): void {
    try {
      this.onStateChange?.();
    } catch {
      // Ignore observer failure
    }
  }

  private setRecoveryState(
    agentId: string,
    state: CoordinatorRecoveryStateDto | null,
  ): void {
    if (state) {
      this.recoverySnapshots.set(agentId, state);
    } else {
      this.recoverySnapshots.delete(agentId);
    }
    this.emitStateChange();
  }

  getRecoveryState(agentId: string): CoordinatorRecoveryStateDto | null {
    return this.recoverySnapshots.get(agentId) ?? null;
  }

  // Only a sent checklist may constrain the coordinator's tools.
  isFreshRelayPending(agentId: string): boolean {
    return this.pendingFreshRelays.has(agentId);
  }

  /**
   * Consumes any one-shot post-compaction Team context note prepared for
   * `agent.open.before` when `handle.reload()` reopens the coordinator session.
   */
  consumePostCompactSystemNote(agentId: string): string | null {
    const pending = this.pendingDeliveryContextRefreshes.get(agentId);
    if (!pending || pending.systemNoteConsumed) return null;
    pending.systemNoteConsumed = true;
    return pending.fallbackNote;
  }

  getAllRecoveryStates(): ReadonlyMap<string, CoordinatorRecoveryStateDto> {
    return this.recoverySnapshots;
  }

  getProviderCooldowns(): ReadonlyMap<string, number> {
    const nowMs = this.now();
    for (const [prov, until] of this.providerCooldownUntil.entries()) {
      if (until <= nowMs) this.providerCooldownUntil.delete(prov);
    }
    return this.providerCooldownUntil;
  }

  /**
   * Serializes all failover & callback-bridging decisions within a logical team
   * tree so simultaneous coordinator + subagent 5h quota limits never race.
   */
  private async withTreeLock<T>(
    treeKey: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const prev = this.treeLocks.get(treeKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.treeLocks.set(treeKey, tail);
    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.treeLocks.get(treeKey) === tail) {
        this.treeLocks.delete(treeKey);
      }
    }
  }

  private async resolveTreeKey(
    agent: {
      id: string;
      parentAgentId?: string | null;
      labels?: Record<string, string> | null;
      metadata?: Record<string, unknown> | null;
    },
    paseo: PaseoApi,
  ): Promise<string> {
    const parentId = extractParentAgentId(agent);
    if (!parentId) {
      const meta = asMetadataRecord(agent.metadata);
      const grp = meta[TEAM_HANDOFF_GROUP_METADATA_KEY];
      return typeof grp === "string" && grp.trim() ? grp.trim() : agent.id;
    }
    const parentSnap = (
      await paseo.agents
        .ref(parentId)
        .refresh()
        .catch(() => null)
    )?.agent;
    const parentMeta = asMetadataRecord(parentSnap?.metadata);
    const grp = parentMeta[TEAM_HANDOFF_GROUP_METADATA_KEY];
    return typeof grp === "string" && grp.trim() ? grp.trim() : parentId;
  }

  isHandedOff(
    agentId: string,
    metadata?: Record<string, unknown> | null,
  ): boolean {
    if (this.handedOffTo.has(agentId)) return true;
    const meta = asMetadataRecord(metadata);
    return (
      typeof meta[TEAM_HANDOFF_TO_METADATA_KEY] === "string" &&
      Boolean((meta[TEAM_HANDOFF_TO_METADATA_KEY] as string).trim())
    );
  }

  getHandedOffTarget(
    agentId: string,
    metadata?: Record<string, unknown> | null,
  ): string | null {
    const inMem = this.handedOffTo.get(agentId);
    if (inMem) return inMem;
    const meta = asMetadataRecord(metadata);
    const val = meta[TEAM_HANDOFF_TO_METADATA_KEY];
    return typeof val === "string" && val.trim() ? val.trim() : null;
  }

  /**
   * Serializes coordinator tool dispatches (`paseo_team_dispatch`) and handoffs on the
   * exact same per-team lock so ownership checks and dispatch admissions are atomic.
   */
  async runInCoordinatorLock<T>(
    paseo: PaseoApi,
    agent: {
      id: string;
      parentAgentId?: string | null;
      labels?: Record<string, string> | null;
      metadata?: Record<string, unknown> | null;
    },
    task: () => Promise<T>,
  ): Promise<T> {
    const treeKey = await this.resolveTreeKey(agent, paseo);
    return this.withTreeLock(treeKey, task);
  }

  /**
   * Checks both in-memory cache and persisted agent metadata to verify whether an agent
   * has already handed off duties (survives plugin reloads without host patches).
   */
  async resolveSupersededTarget(
    paseo: PaseoApi,
    agentId: string,
    metadataHint?: Record<string, unknown> | null,
  ): Promise<string | null> {
    const fast = this.getHandedOffTarget(agentId, metadataHint);
    if (fast) {
      this.handedOffTo.set(agentId, fast);
      return fast;
    }
    const refreshed = await paseo.agents
      .ref(agentId)
      .refresh()
      .catch(() => null);
    const storedMeta = asMetadataRecord(refreshed?.agent?.metadata);
    const storedTarget = this.getHandedOffTarget(agentId, storedMeta);
    if (storedTarget) {
      this.handedOffTo.set(agentId, storedTarget);
      return storedTarget;
    }
    return null;
  }

  /**
   * Follows any handoff chain (`startId -> B -> C`) and returns the current live owner
   * (`startId` itself when no handoff has occurred).
   */
  async resolveCurrentCoordinatorId(
    paseo: PaseoApi,
    startId: string,
    liveMap?: Map<string, LiveAgentRecord>,
  ): Promise<string> {
    const movedTarget = await this.resolveActiveCoordinatorTarget(
      paseo,
      startId,
      liveMap,
    );
    return movedTarget ?? startId;
  }

  private clearWaitTimer(agentId: string, clearSnapshot = false): void {
    const existing = this.waitStates.get(agentId);
    if (existing) {
      existing.generation += 1;
      if (existing.timer) {
        clearTimeout(existing.timer);
        existing.timer = null;
      }
      this.waitStates.delete(agentId);
    }
    if (clearSnapshot) {
      this.setRecoveryState(agentId, null);
    }
  }

  onTurnStarted(agentId: string): void {
    const state = this.waitStates.get(agentId);
    if (state) {
      state.activityVersion += 1;
      this.clearWaitTimer(agentId, true);
    } else if (
      this.recoverySnapshots.get(agentId)?.phase === "cooldown_exhausted"
    ) {
      this.setRecoveryState(agentId, null);
    }
  }

  onAgentClosedOrArchived(agentId: string, paseo?: PaseoApi): void {
    this.clearWaitTimer(agentId, true);
    this.pendingFreshRelays.delete(agentId);
    this.pendingAutoCompacts.delete(agentId);
    this.autoCompactTrackers.delete(agentId);
    this.lastObservedContextUsage.delete(agentId);
    this.lastHandledCompactionKey.delete(agentId);
    this.pendingDeliveryContextRefreshes.delete(agentId);
    for (const rec of this.outbox.listPendingDeliveries()) {
      if (rec.freshRelay && rec.targetCoordinatorId === agentId)
        this.outbox.removePendingDelivery(rec.deliveryId);
    }
    if (!paseo || this.disposed) return;
    const batches = this.outbox.listBufferedBatches();
    if (batches.length === 0) return;
    void this.reconcileBufferedBatches(paseo, "complete").catch(() => {});
  }

  /**
   * Flushes any pending outbox deliveries or orphaned parallel-batch buffers
   * persisted before a plugin reload. Safe to call repeatedly.
   */
  async flushPendingDeliveries(
    paseo: PaseoApi,
    targetId?: string,
  ): Promise<void> {
    if (this.disposed) return;
    for (const rec of this.outbox.listPendingDeliveries()) {
      if (
        targetId &&
        (rec.targetCoordinatorId !== targetId ||
          this.deliveryRetryTimers.has(rec.deliveryId) ||
          rec.attempts >= MAX_DELIVERY_RETRY_ATTEMPTS)
      )
        continue;
      await this.withTreeLock(rec.treeKey, () =>
        this.attemptPendingDeliveryLocked(paseo, rec),
      );
    }
    if (!targetId) await this.reconcileBufferedBatches(paseo, "complete");
  }

  private clearBatchFlushTimer(batchKey: string): void {
    const timer = this.batchFlushTimers.get(batchKey);
    if (timer) {
      clearTimeout(timer);
      this.batchFlushTimers.delete(batchKey);
    }
  }

  private clearDeliveryRetryTimer(deliveryId: string): void {
    const timer = this.deliveryRetryTimers.get(deliveryId);
    if (timer) {
      clearTimeout(timer);
      this.deliveryRetryTimers.delete(deliveryId);
    }
  }

  private makeDeliveryId(keys: string[]): string {
    const sorted = [...new Set(keys)].sort().join("|");
    if (sorted.length <= 80 && !/[^a-zA-Z0-9:_-]/.test(sorted)) {
      return sorted;
    }
    return createHash("sha256").update(sorted).digest("hex").slice(0, 24);
  }

  private scheduleDeliveryRetry(paseo: PaseoApi, deliveryId: string): void {
    if (this.disposed || this.deliveryRetryTimers.has(deliveryId)) return;
    const rec = this.outbox
      .listPendingDeliveries()
      .find((item) => item.deliveryId === deliveryId);
    if (!rec || rec.attempts >= MAX_DELIVERY_RETRY_ATTEMPTS) return;
    const delayMs = Math.min(
      60_000,
      this.deliveryRetryBaseMs * 2 ** Math.max(0, rec.attempts - 1),
    );
    const timer = setTimeout(() => {
      this.deliveryRetryTimers.delete(deliveryId);
      if (this.disposed) return;
      const latest = this.outbox
        .listPendingDeliveries()
        .find((item) => item.deliveryId === deliveryId);
      if (!latest || this.outbox.hasDelivered(deliveryId)) return;
      void this.withTreeLock(latest.treeKey, async () => {
        if (this.disposed || this.outbox.hasDelivered(deliveryId)) return;
        await this.attemptPendingDeliveryLocked(paseo, latest);
      }).catch(() => {});
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    this.deliveryRetryTimers.set(deliveryId, timer);
  }

  async notifyCoordinator(
    paseo: PaseoApi,
    targetCoordinatorId: string,
    sourceAgentId: string,
    prompt: string,
    messageId: string,
    targetProvider?: string,
  ): Promise<void> {
    const handle = paseo.agents.ref(targetCoordinatorId);
    const pending =
      this.pendingDeliveryContextRefreshes.get(targetCoordinatorId);
    let refreshNote: string | null = null;
    if (pending && !prompt.startsWith("[Team Post-Compact Context Refresh]")) {
      refreshNote = await this.resolvePendingDeliveryRefreshNoteLocked(
        paseo,
        targetCoordinatorId,
      );
    }
    const promptToSend = refreshNote ? `${refreshNote}\n\n${prompt}` : prompt;
    const behavior = coordinatorCallbackBehavior(targetProvider);
    if (
      await sendFromAgent(
        handle,
        promptToSend,
        sourceAgentId,
        messageId,
        behavior,
      )
    ) {
      // A notification may finish after a newer compaction has armed its refresh.
      if (
        refreshNote &&
        this.pendingDeliveryContextRefreshes.get(targetCoordinatorId) ===
          pending
      ) {
        this.pendingDeliveryContextRefreshes.delete(targetCoordinatorId);
      }
      return;
    }
    // Legacy host with a busy coordinator. Preserve the notice until turn.after.
    this.outbox.upsertPendingDelivery({
      deliveryId: messageId,
      messageId,
      targetCoordinatorId,
      sourceAgentId,
      prompt,
      treeKey: targetCoordinatorId,
      attempts: 0,
      createdAt: new Date(this.now()).toISOString(),
    });
  }

  private async attemptPendingDeliveryLocked(
    paseo: PaseoApi,
    rec: PendingDeliveryRecord,
  ): Promise<void> {
    if (this.disposed) return;
    if (this.outbox.hasDelivered(rec.deliveryId)) {
      this.outbox.removePendingDelivery(rec.deliveryId);
      this.clearDeliveryRetryTimer(rec.deliveryId);
      return;
    }

    const activeCoordId = await this.resolveCurrentCoordinatorId(
      paseo,
      rec.targetCoordinatorId,
    );
    const target = paseo.agents.ref(activeCoordId);
    try {
      const live = (await target.refresh())?.agent;
      if (
        !live ||
        live.archivedAt ||
        (live.status === "closed" && !isResumableClosedAgent(live)) ||
        (rec.freshRelay && activeCoordId !== rec.targetCoordinatorId)
      ) {
        this.outbox.removePendingDelivery(rec.deliveryId);
        this.clearDeliveryRetryTimer(rec.deliveryId);
        return;
      }
      if (activeCoordId !== rec.targetCoordinatorId) {
        rec.targetCoordinatorId = activeCoordId;
        this.outbox.upsertPendingDelivery(rec);
      }
      const shouldPrependRefresh =
        !rec.freshRelay &&
        !rec.prompt.startsWith("[Team Post-Compact Context Refresh]") &&
        this.pendingDeliveryContextRefreshes.has(activeCoordId);
      if (rec.sourceAgentId) {
        const refreshNote = shouldPrependRefresh
          ? await this.resolvePendingDeliveryRefreshNoteLocked(
              paseo,
              activeCoordId,
              live,
            )
          : null;
        const promptToSend = refreshNote
          ? `${refreshNote}\n\n${rec.prompt}`
          : rec.prompt;
        const sent = await sendFromAgent(
          target,
          promptToSend,
          rec.sourceAgentId,
          rec.messageId,
          coordinatorCallbackBehavior(live.provider),
        );
        if (!sent) return;
        if (refreshNote) {
          this.pendingDeliveryContextRefreshes.delete(activeCoordId);
        }
      } else {
        if (hasActiveTurn(live)) return;
        const refreshNote = shouldPrependRefresh
          ? await this.resolvePendingDeliveryRefreshNoteLocked(
              paseo,
              activeCoordId,
              live,
            )
          : null;
        const promptToSend = refreshNote
          ? `${refreshNote}\n\n${rec.prompt}`
          : rec.prompt;
        await target.send(promptToSend, { messageId: rec.messageId });
        if (refreshNote) {
          this.pendingDeliveryContextRefreshes.delete(activeCoordId);
        }
      }
      if (rec.freshRelay)
        this.pendingFreshRelays.set(activeCoordId, rec.freshRelay);
      this.clearDeliveryRetryTimer(rec.deliveryId);
      this.outbox.markDelivered([
        rec.deliveryId,
        ...(rec.itemDeliveryKeys ?? []),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[paseo-team] failed to deliver coordinator message:", err);
      this.outbox.recordDeliveryFailure(rec.deliveryId, msg);
      if (rec.freshRelay && rec.attempts >= MAX_DELIVERY_RETRY_ATTEMPTS) {
        this.outbox.removePendingDelivery(rec.deliveryId);
        this.emitStateChange();
        return;
      }
      this.scheduleDeliveryRetry(paseo, rec.deliveryId);
    }
  }

  private armBatchFlushTimer(batchKey: string, paseo: PaseoApi): void {
    if (this.disposed || this.batchFlushTimers.has(batchKey)) return;
    if (this.parallelWaitTimeoutMs <= 0) return;
    const timer = setTimeout(() => {
      this.batchFlushTimers.delete(batchKey);
      if (this.disposed) return;
      const batch = this.outbox.getBufferedBatch(batchKey);
      if (!batch) return;
      void this.withTreeLock(batch.treeKey, async () => {
        if (this.disposed) return;
        await this.flushBufferedBatchLocked(paseo, batchKey, "timeout");
      }).catch(() => {});
    }, this.parallelWaitTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    this.batchFlushTimers.set(batchKey, timer);
  }

  private collectPreservedSubagents(
    liveMap: Map<string, LiveAgentRecord>,
    agentId: string,
    handoffGroupId: string,
  ): LiveAgentRecord[] {
    const lineageCoordIds = collectGroupCoordinatorIds(liveMap, agentId, {
      groupId: handoffGroupId,
    });
    return [...liveMap.values()]
      .filter(
        (rec) =>
          !rec.background &&
          !rec.archivedAt &&
          rec.parentAgentId !== null &&
          lineageCoordIds.has(rec.parentAgentId) &&
          hasSameTreeParent(rec, liveMap) &&
          !(
            (rec.handoffTo && liveMap.has(rec.handoffTo)) ||
            (this.handedOffTo.has(rec.id) &&
              liveMap.has(this.handedOffTo.get(rec.id)!))
          ),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private findHealthyParallelPeers(options: {
    liveMap: Map<string, LiveAgentRecord>;
    groupCoordIds: Set<string>;
    excludeAgentIds: Set<string>;
    role: string;
    groupId?: string;
  }): LiveAgentRecord[] {
    const peers: LiveAgentRecord[] = [];
    for (const rec of options.liveMap.values()) {
      if (
        options.excludeAgentIds.has(rec.id) ||
        rec.background ||
        rec.archivedAt ||
        rec.handoffTo
      ) {
        continue;
      }
      if (
        !rec.parentAgentId ||
        !options.groupCoordIds.has(rec.parentAgentId) ||
        !hasSameTreeParent(rec, options.liveMap)
      ) {
        continue;
      }
      if (rec.status !== "running" && rec.status !== "initializing") {
        continue;
      }
      if (options.groupId) {
        if (rec.groupId === options.groupId) {
          peers.push(rec);
        }
      } else {
        if (rec.groupId) continue;
        const peerRole =
          inferTeamRole({ labels: rec.labels, title: rec.title }) ?? "subagent";
        if (peerRole === options.role) {
          peers.push(rec);
        }
      }
    }
    return peers;
  }

  private async reconcileBufferedBatches(
    paseo: PaseoApi,
    reason: "complete" | "urgent" | "timeout",
  ): Promise<void> {
    const batches = this.outbox.listBufferedBatches();
    if (batches.length === 0) return;
    const liveMap = await fetchLiveAgentMap(paseo);
    for (const batch of batches) {
      if (this.disposed) return;
      await this.withTreeLock(batch.treeKey, async () => {
        if (this.disposed) return;
        const current = this.outbox.getBufferedBatch(batch.batchKey);
        if (!current || current.items.length === 0) return;
        const activeCoordId = await this.resolveCurrentCoordinatorId(
          paseo,
          current.parentId,
          liveMap,
        );
        const groupCoordIds = collectGroupCoordinatorIds(
          liveMap,
          activeCoordId,
          { parentId: current.parentId },
        );
        const bufferedIds = new Set(current.items.map((i) => i.childAgentId));
        const healthyPeers = this.findHealthyParallelPeers({
          liveMap,
          groupCoordIds,
          excludeAgentIds: bufferedIds,
          role: current.role,
          groupId: current.groupId,
        });
        const createdMs = Date.parse(current.createdAt);
        const timedOut =
          Number.isFinite(createdMs) &&
          this.parallelWaitTimeoutMs > 0 &&
          this.now() - createdMs >= this.parallelWaitTimeoutMs;
        if (healthyPeers.length === 0 || timedOut || reason === "urgent") {
          await this.flushBufferedBatchLocked(
            paseo,
            current.batchKey,
            timedOut ? "timeout" : reason,
            liveMap,
          );
        } else {
          this.armBatchFlushTimer(current.batchKey, paseo);
        }
      });
    }
  }

  async flushBufferedBatchesForTree(
    paseo: PaseoApi,
    treeKey: string,
    reason: "complete" | "urgent" | "timeout" = "urgent",
  ): Promise<void> {
    if (this.disposed) return;
    const batches = this.outbox.listBufferedBatchesForTree(treeKey);
    if (batches.length === 0) return;
    await this.withTreeLock(treeKey, async () => {
      if (this.disposed) return;
      const liveMap = await fetchLiveAgentMap(paseo);
      for (const batch of this.outbox.listBufferedBatchesForTree(treeKey)) {
        await this.flushBufferedBatchLocked(
          paseo,
          batch.batchKey,
          reason,
          liveMap,
        );
      }
    });
  }

  private remainingInFlightIds(
    liveMap: Map<string, LiveAgentRecord>,
    groupCoordIds: Set<string>,
    completedIds: Set<string>,
  ): string[] {
    const ids: string[] = [];
    for (const rec of liveMap.values()) {
      if (
        !completedIds.has(rec.id) &&
        !rec.background &&
        !rec.archivedAt &&
        rec.parentAgentId &&
        groupCoordIds.has(rec.parentAgentId) &&
        hasSameTreeParent(rec, liveMap) &&
        hasActiveTurn(rec)
      ) {
        ids.push(rec.id);
      }
    }
    return ids;
  }

  private async flushBufferedBatchLocked(
    paseo: PaseoApi,
    batchKey: string,
    flushReason: "complete" | "urgent" | "timeout",
    existingLiveMap?: Map<string, LiveAgentRecord>,
  ): Promise<void> {
    this.clearBatchFlushTimer(batchKey);
    const batch: BufferedBatchState | undefined =
      this.outbox.takeBufferedBatch(batchKey);
    if (!batch || batch.items.length === 0) return;

    const liveMap = existingLiveMap ?? (await fetchLiveAgentMap(paseo));
    const activeCoordId = await this.resolveCurrentCoordinatorId(
      paseo,
      batch.parentId,
      liveMap,
    );
    const activeSnap = (
      await paseo.agents
        .ref(activeCoordId)
        .refresh()
        .catch(() => null)
    )?.agent;
    if (
      !activeSnap ||
      activeSnap.archivedAt ||
      (activeSnap.status === "closed" && !isResumableClosedAgent(activeSnap))
    ) {
      return;
    }

    const groupCoordIds = collectGroupCoordinatorIds(liveMap, activeCoordId, {
      parentId: batch.parentId,
    });
    const completedIds = new Set(batch.items.map((i) => i.childAgentId));
    const remainingInFlightIds = this.remainingInFlightIds(
      liveMap,
      groupCoordIds,
      completedIds,
    );

    const prompt =
      batch.items.length === 1
        ? buildBridgedSubagentResultPrompt({
            childAgentId: batch.items[0].childAgentId,
            role: batch.items[0].role,
            title: batch.items[0].title,
            outcomeKind: batch.items[0].outcomeKind,
            summary: batch.items[0].summary,
            remainingInFlightIds,
            flushReason,
            ...(batch.items[0].extraHint
              ? { extraHint: batch.items[0].extraHint }
              : {}),
            coordinatorProvider: activeSnap.provider,
          })
        : buildMergedBatchResultPrompt({
            members: batch.items.map((item) => ({
              childAgentId: item.childAgentId,
              role: item.role,
              title: item.title,
              outcomeKind: item.outcomeKind,
              summary: item.summary,
              verdict: item.verdict,
              hasBlockingItems: item.hasBlockingItems,
              ...(item.extraHint ? { extraHint: item.extraHint } : {}),
            })),
            remainingInFlightIds,
            flushReason,
            coordinatorProvider: activeSnap.provider,
          });

    const itemKeys = batch.items.map((i) => i.deliveryItemKey);
    const deliveryId = this.makeDeliveryId(itemKeys);
    const pendingRec: PendingDeliveryRecord = {
      deliveryId,
      messageId: `paseo-team:delivery:${deliveryId}`,
      itemDeliveryKeys: itemKeys,
      sourceAgentId:
        batch.items.length === 1 ? batch.items[0].childAgentId : undefined,
      treeKey: batch.treeKey,
      targetCoordinatorId: activeCoordId,
      prompt,
      attempts: 0,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.outbox.upsertPendingDelivery(pendingRec);
    await this.attemptPendingDeliveryLocked(paseo, pendingRec);
  }

  private readFailoverConfig(): CoordinatorFailoverConfigDto {
    try {
      const { config } = loadConfig();
      return normalizeCoordinatorFailover(config.coordinatorFailover);
    } catch {
      return normalizeCoordinatorFailover(undefined);
    }
  }

  private readAutoCompactConfig(): {
    thresholdTokens: number;
    scope: CoordinatorAutoCompactScope;
  } {
    try {
      const { config } = loadConfig();
      return {
        thresholdTokens: normalizeCoordinatorAutoCompactTokens(
          config.coordinatorAutoCompactTokens,
        ),
        scope: normalizeCoordinatorAutoCompactScope(
          config.coordinatorAutoCompactScope,
        ),
      };
    } catch {
      return {
        thresholdTokens: normalizeCoordinatorAutoCompactTokens(undefined),
        scope: normalizeCoordinatorAutoCompactScope(undefined),
      };
    }
  }

  private async supportsCompactCommand(
    handle: ReturnType<PaseoApi["agents"]["ref"]>,
    providerId: string | undefined,
  ): Promise<boolean> {
    const normalized = normalizeProviderId(providerId);
    if (AUTO_COMPACT_KNOWN_PROVIDERS.has(normalized)) return true;
    if (!normalized) return false;
    const cached = this.providerCompactSupport.get(normalized);
    if (cached !== undefined) return cached;
    const commandsFn = (
      handle as {
        commands?: () => Promise<{
          commands?: Array<{ name?: string }>;
          error?: string | null;
        }>;
      }
    ).commands;
    if (typeof commandsFn !== "function") return false;
    try {
      const res = await commandsFn.call(handle);
      if (res?.error) return false;
      const list = Array.isArray(res?.commands) ? res.commands : [];
      const supported = list.some((c) => {
        const name =
          typeof c?.name === "string"
            ? c.name.trim().replace(/^\//, "").toLowerCase()
            : "";
        return name === "compact";
      });
      this.providerCompactSupport.set(normalized, supported);
      return supported;
    } catch {
      return false;
    }
  }

  private extractCurrentTurnCompaction(
    page: TimelinePageLike | null | undefined,
    turnId: string | null,
  ): {
    status: "loading" | "completed";
    key: string;
    kind: "native_compaction" | "compact_command";
    trigger: "auto" | "manual" | "provider";
    sawAssistantOrTool: boolean;
  } | null {
    if (!page || !Array.isArray(page.entries)) return null;
    let sawAssistantOrTool = false;
    for (let i = page.entries.length - 1; i >= 0; i -= 1) {
      const entry = page.entries[i] as TimelineEntryLike & {
        id?: unknown;
        seq?: unknown;
      };
      const entryTurnId =
        typeof entry?.turnId === "string" && entry.turnId.trim()
          ? entry.turnId.trim()
          : "";
      if (turnId && entryTurnId && entryTurnId !== turnId) {
        break;
      }
      const item = entry?.item as
        | {
            type?: unknown;
            status?: unknown;
            trigger?: unknown;
            text?: unknown;
            clientMessageId?: unknown;
            messageId?: unknown;
          }
        | undefined;
      if (item?.type === "plugin") {
        continue;
      }
      if (item?.type === "assistant_message" || item?.type === "tool_call") {
        sawAssistantOrTool = true;
        continue;
      }
      if (
        item?.type === "compaction" &&
        (item?.status === "loading" || item?.status === "completed")
      ) {
        let key: string;
        if (typeof entry.id === "string" && entry.id.trim()) {
          key = `id:${entry.id.trim()}`;
        } else if (
          typeof entry.seq === "number" &&
          Number.isFinite(entry.seq)
        ) {
          key = `seq:${entry.seq}`;
        } else if (entryTurnId) {
          key = `turn:${entryTurnId}`;
        } else {
          key = `turn:${turnId ?? i}`;
        }
        return {
          status: item.status,
          key,
          kind: "native_compaction",
          trigger: item.trigger === "manual" ? "manual" : "provider",
          sawAssistantOrTool,
        };
      }
      // `user_message` marks the start of the current turn (do NOT stop on
      // `assistant_message` because mid-turn provider auto-compaction appears
      // before the turn's final assistant reply).
      if (item?.type === "user_message") {
        const clientMsgId =
          typeof item.clientMessageId === "string"
            ? item.clientMessageId.trim()
            : "";
        const msgId =
          typeof item.messageId === "string" ? item.messageId.trim() : "";
        const isPluginAutoCompact =
          clientMsgId.startsWith(AUTO_COMPACT_MESSAGE_ID_PREFIX) ||
          msgId.startsWith(AUTO_COMPACT_MESSAGE_ID_PREFIX);
        // Antigravity (`agy acp`) executes `/compact` as a silent CHECKPOINT turn
        // with no `compaction` timeline item, no assistant/tool output, and
        // non-zero summarizer `outputTokens`. Match completed `/compact` command
        // turns so manual `/compact` and mid-compact plugin reloads are handled
        // cleanly without double-compacting or missing Team context refresh.
        const isManualCompactCmd =
          !sawAssistantOrTool &&
          typeof item.text === "string" &&
          isCompactSlashCommand(item.text);
        if (isPluginAutoCompact || isManualCompactCmd) {
          const stableMsgId = clientMsgId || msgId;
          const key =
            typeof entry.id === "string" && entry.id.trim()
              ? `cmd:id:${entry.id.trim()}`
              : typeof entry.seq === "number" && Number.isFinite(entry.seq)
                ? `cmd:seq:${entry.seq}`
                : stableMsgId
                  ? `cmd:msg:${stableMsgId}`
                  : entryTurnId
                    ? `cmd:turn:${entryTurnId}`
                    : `cmd:turn:${turnId ?? i}`;
          return {
            status: "completed",
            key,
            kind: "compact_command",
            trigger: isPluginAutoCompact ? "auto" : "manual",
            sawAssistantOrTool,
          };
        }
        break;
      }
    }
    return null;
  }

  private hasCurrentTurnProviderSwitch(
    page: TimelinePageLike | null | undefined,
    turnId: string | null,
  ): boolean {
    if (!page || !Array.isArray(page.entries)) return false;
    let sawCurrentUserMessage = false;
    for (let i = page.entries.length - 1; i >= 0; i -= 1) {
      const entry = page.entries[i];
      const entryTurnId =
        typeof entry?.turnId === "string" && entry.turnId.trim()
          ? entry.turnId.trim()
          : "";
      const item = entry?.item as { type?: unknown } | undefined;
      if (item?.type === "provider_switch") {
        // `provider_switch` is appended immediately before the new turn's
        // `user_message` with `turnId = null`.
        if (!entryTurnId || !turnId || entryTurnId === turnId) {
          return true;
        }
        continue;
      }
      if (sawCurrentUserMessage) {
        // Stop once we pass the item immediately preceding the current turn's user_message.
        break;
      }
      if (turnId && entryTurnId && entryTurnId !== turnId) {
        break;
      }
      if (item?.type === "user_message") {
        sawCurrentUserMessage = true;
      }
    }
    return false;
  }

  private async buildPostCompactRefreshContextLocked(options: {
    agentId: string;
    snapshot: {
      cwd?: string;
      provider?: string;
      metadata?: Record<string, unknown>;
    };
    paseo: PaseoApi;
    treeKey: string;
  }): Promise<{
    teamName?: string;
    preservedSubagents: HandoffSubagentBrief[];
    refreshNote: string;
  }> {
    const { agentId, snapshot, paseo, treeKey } = options;
    let teamName: string | undefined;
    let rosterLines: string[] | undefined;
    let userConstraints: string[] | undefined;

    if (snapshot.cwd?.trim()) {
      try {
        const directives = savedTaskDirectives(snapshot.metadata) ?? {};
        const resolved = await resolveTeamGuideForCwd(paseo, snapshot.cwd, {
          ...directives,
          provider: snapshot.provider,
          includeLiveQuotaStatus: false,
        });
        teamName = resolved.teamName;
        rosterLines = resolved.rosterLines;
        userConstraints = resolved.userConstraints;
      } catch {
        // Keep core coordinator boundaries & tool signatures even if preset resolution fails.
      }
    }

    const liveMap = await fetchLiveAgentMap(paseo);
    // Only the refresh is bounded. Handoffs still include resumable closed sessions.
    const preserved = this.collectPreservedSubagents(liveMap, agentId, treeKey)
      .filter((rec) => rec.status !== "closed")
      .sort(
        (a, b) =>
          Number(hasActiveTurn(a)) - Number(hasActiveTurn(b)) ||
          a.updatedAt.localeCompare(b.updatedAt),
      );
    const preservedSubagents: HandoffSubagentBrief[] = preserved.map((rec) => {
      const role =
        inferTeamRole({ labels: rec.labels, title: rec.title }) ?? "subagent";
      const modelBadge = rec.model
        ? `${rec.provider}/${rec.model}`
        : rec.provider;
      return {
        agentId: rec.id,
        ...(rec.workspaceId ? { workspaceId: rec.workspaceId } : {}),
        role,
        modelBadge,
        status: rec.status,
        title: rec.title || role,
        ...(rec.scopeLabel ? { scopeLabel: rec.scopeLabel } : {}),
      };
    });

    const refreshNote = buildPostCompactTeamRefreshNote({
      teamName,
      rosterLines,
      userConstraints,
      preservedSubagents,
      provider: snapshot.provider,
    });

    return {
      teamName,
      preservedSubagents,
      refreshNote,
    };
  }

  private async resolvePendingDeliveryRefreshNoteLocked(
    paseo: PaseoApi,
    coordId: string,
    liveSnap?: {
      cwd?: string;
      provider?: string;
      metadata?: Record<string, unknown>;
    } | null,
  ): Promise<string | null> {
    const pending = this.pendingDeliveryContextRefreshes.get(coordId);
    if (!pending) return null;
    try {
      const snap =
        liveSnap ??
        ((
          await paseo.agents
            .ref(coordId)
            .refresh()
            .catch(() => null)
        )?.agent as
          | {
              cwd?: string;
              provider?: string;
              metadata?: Record<string, unknown>;
            }
          | undefined);
      if (!snap) return pending.fallbackNote;
      const fresh = await this.buildPostCompactRefreshContextLocked({
        agentId: coordId,
        snapshot: snap,
        paseo,
        treeKey: pending.treeKey,
      });
      return fresh.refreshNote;
    } catch {
      return pending.fallbackNote;
    }
  }

  /**
   * Re-injects essential Paseo Team plugin context right after any compaction
   * (plugin auto-compact, manual `/compact`, or provider built-in compaction):
   * 1. Prepares a concise `[Team Post-Compact Context Refresh]` containing the
   *    active preset, roster, task directives, tool signatures, and live
   *    reusable subagent IDs/workspaces.
   * 2. Reopens the idle coordinator session via `handle.reload()` so
   *    `agent.open.before` refreshes `appendSystemPrompt` and re-registers Team
   *    MCP tools (zero extra LLM turns).
   * 3. Appends a lightweight compaction notice card to the coordinator timeline
   *    (explicitly noting meter refresh lag when provider usage still reflects
   *    the compaction summarizer step).
   * 4. Keeps a one-shot pending refresh for the next bridged coordinator delivery
   *    (single result, parallel batch, or subagent notice) rebuilt dynamically at
   *    delivery time so resumed threads see up-to-date subagent states.
   */
  private async reinforceTeamContextAfterCompactionLocked(options: {
    agentId: string;
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    snapshot: AgentSnapshotLike & {
      cwd?: string;
      model?: string | null;
      metadata?: Record<string, unknown>;
      archivedAt?: string | null;
      background?: boolean;
    };
    paseo: PaseoApi;
    treeKey: string;
    trigger: "auto" | "manual" | "provider";
    preCompactTokens?: number;
    thresholdTokens?: number;
    meterRefreshPending?: boolean;
    compactionId?: string;
  }): Promise<void> {
    const { agentId, handle, snapshot, paseo, treeKey } = options;
    const { teamName, preservedSubagents, refreshNote } =
      await this.buildPostCompactRefreshContextLocked({
        agentId,
        snapshot,
        paseo,
        treeKey,
      });

    const pending: PendingDeliveryContextRefreshState = {
      treeKey,
      fallbackNote: refreshNote,
      systemNoteConsumed: false,
      reloadSucceeded: false,
    };
    this.pendingDeliveryContextRefreshes.set(agentId, pending);

    const reloadFn = (handle as { reload?: () => Promise<unknown> }).reload;
    if (!hasActiveTurn(snapshot) && typeof reloadFn === "function") {
      try {
        await reloadFn.call(handle);
        pending.reloadSucceeded = true;
      } catch (err) {
        // open.before may have consumed the note before the provider failed to resume.
        pending.systemNoteConsumed = false;
        console.warn(
          `[paseo-team] post-compact reload failed on coordinator ${agentId}:`,
          err,
        );
      }
    }

    if (typeof handle.timeline?.append === "function") {
      const compactKey =
        options.compactionId?.trim() || `${agentId}:${this.now()}`;
      const compactItemId = `paseo-team-compact-${agentId}-${createHash(
        "sha256",
      )
        .update(compactKey)
        .digest("hex")
        .slice(0, 12)}`;
      const preTokens =
        typeof options.preCompactTokens === "number" &&
        Number.isFinite(options.preCompactTokens) &&
        options.preCompactTokens >= 0
          ? Math.round(options.preCompactTokens)
          : undefined;
      const threshold =
        typeof options.thresholdTokens === "number" &&
        Number.isFinite(options.thresholdTokens) &&
        options.thresholdTokens > 0
          ? Math.round(options.thresholdTokens)
          : undefined;
      const cardData: CoordinatorCompactTimelineDataDto = {
        trigger: options.trigger,
        ...(snapshot.provider ? { provider: snapshot.provider } : {}),
        ...(snapshot.model ? { model: snapshot.model } : {}),
        ...(teamName ? { teamName } : {}),
        preservedSubagentCount: preservedSubagents.length,
        ...(preTokens !== undefined ? { preCompactTokens: preTokens } : {}),
        ...(threshold !== undefined ? { thresholdTokens: threshold } : {}),
        ...(options.meterRefreshPending ? { meterRefreshPending: true } : {}),
        at: new Date(this.now()).toISOString(),
      };
      await handle.timeline
        .append({
          type: "plugin",
          id: compactItemId,
          kind: COORDINATOR_COMPACT_TIMELINE_KIND,
          version: 1,
          data: cardData,
        })
        .catch(() => {});
    }
  }

  private async maybeTriggerCoordinatorAutoCompactLocked(options: {
    agentId: string;
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    snapshot: AgentSnapshotLike & {
      cwd?: string;
      metadata?: Record<string, unknown>;
      archivedAt?: string | null;
      background?: boolean;
    };
    paseo: PaseoApi;
    treeKey: string;
    turnId: string | null;
    tailPage: TimelinePageLike | null;
    thresholdTokens: number;
    scope: CoordinatorAutoCompactScope;
  }): Promise<boolean> {
    const {
      agentId,
      handle,
      snapshot,
      paseo,
      treeKey,
      turnId,
      thresholdTokens,
      scope,
    } = options;
    let { tailPage } = options;
    if (thresholdTokens <= 0) return false;

    const nowMs = this.now();
    const usedTokens = snapshot.lastUsage?.contextWindowUsedTokens;
    const maxTokens = snapshot.lastUsage?.contextWindowMaxTokens;
    const tracker = this.autoCompactTrackers.get(agentId);

    // Closed-loop post-compaction check on the first normal turn after `/compact`.
    if (tracker?.awaitingPostCompactTurn) {
      tracker.awaitingPostCompactTurn = false;
      if (
        typeof usedTokens === "number" &&
        Number.isFinite(usedTokens) &&
        usedTokens >= thresholdTokens
      ) {
        tracker.backoffUntil = nowMs + AUTO_COMPACT_RETRY_BACKOFF_MS;
        tracker.minRetryTokens =
          usedTokens + AUTO_COMPACT_INEFFECTIVE_GROWTH_TOKENS;
        console.warn(
          `[paseo-team] auto-compact on coordinator ${agentId} left context at ${usedTokens} tokens (>= ${thresholdTokens}); backing off.`,
        );
        return false;
      }
      tracker.backoffUntil = undefined;
      tracker.minRetryTokens = undefined;
    }

    if (
      typeof usedTokens !== "number" ||
      !Number.isFinite(usedTokens) ||
      usedTokens < thresholdTokens
    ) {
      return false;
    }

    // Yield to the provider's own built-in auto-compaction whenever the
    // configured watermark sits inside the model's upper 15% safety headroom.
    if (
      typeof maxTokens === "number" &&
      Number.isFinite(maxTokens) &&
      maxTokens > 0 &&
      thresholdTokens >= maxTokens * AUTO_COMPACT_NATIVE_YIELD_RATIO
    ) {
      return false;
    }

    const normalizedProvider = normalizeProviderId(snapshot.provider);
    if (scope === "antigravity" && normalizedProvider !== "antigravity") {
      return false;
    }

    if (
      snapshot.lastUsage?.outputTokens === 0 ||
      hasActiveTurn(snapshot) ||
      (typeof snapshot.waitingOn === "number" && snapshot.waitingOn > 0) ||
      this.inFlightHandoffs.has(agentId) ||
      this.pendingFreshRelays.has(agentId) ||
      this.isProviderInCooldown(snapshot.provider) ||
      this.outbox
        .listPendingDeliveries()
        .some((rec) => rec.targetCoordinatorId === agentId)
    ) {
      return false;
    }

    if (!(await this.supportsCompactCommand(handle, snapshot.provider))) {
      return false;
    }

    if (tracker) {
      if (nowMs - tracker.lastCompactAt < AUTO_COMPACT_MIN_INTERVAL_MS) {
        return false;
      }
      if (tracker.backoffUntil !== undefined && nowMs < tracker.backoffUntil) {
        return false;
      }
      if (
        tracker.minRetryTokens !== undefined &&
        usedTokens < tracker.minRetryTokens
      ) {
        return false;
      }
    }

    // Pre-flight idempotency check: inspect the current turn's tail timeline
    // right before sending `/compact`. If the provider is already compacting or
    // just ran built-in mid-turn auto-compaction during this turn, never double-
    // compact—just reinforce Team context if it completed.
    if (!tailPage) {
      tailPage = (await handle.timeline
        ?.refetch?.({ direction: "tail", limit: 12 })
        .catch(() => null)) as TimelinePageLike | null;
    }
    const currentTurnCompaction = this.extractCurrentTurnCompaction(
      tailPage,
      turnId,
    );
    if (currentTurnCompaction) {
      if (currentTurnCompaction.status === "loading") {
        return false;
      }
      const alreadyHandled =
        this.lastHandledCompactionKey.get(agentId) ===
        currentTurnCompaction.key;
      this.lastHandledCompactionKey.set(agentId, currentTurnCompaction.key);
      this.lastObservedContextUsage.delete(agentId);
      this.autoCompactTrackers.set(agentId, {
        awaitingPostCompactTurn: true,
        lastCompactAt: nowMs,
      });
      if (!alreadyHandled) {
        const meterRefreshPending = isCompactionMeterRefreshPending({
          provider: snapshot.provider,
          usedTokens,
          preCompactTokens: usedTokens,
          sharpDrop: false,
        });
        await this.reinforceTeamContextAfterCompactionLocked({
          agentId,
          handle,
          snapshot,
          paseo,
          treeKey,
          trigger: currentTurnCompaction.trigger,
          preCompactTokens: usedTokens,
          meterRefreshPending,
          compactionId: currentTurnCompaction.key,
        });
      }
      return true;
    }

    const pending: PendingAutoCompactState = {
      preCompactTokens: usedTokens,
      thresholdTokens,
      startedAt: nowMs,
    };
    this.pendingAutoCompacts.set(agentId, pending);
    try {
      await handle.send("/compact", {
        messageId: `${AUTO_COMPACT_MESSAGE_ID_PREFIX}${agentId}:${nowMs}`,
      });
      return true;
    } catch (err) {
      this.pendingAutoCompacts.delete(agentId);
      this.autoCompactTrackers.set(agentId, {
        awaitingPostCompactTurn: false,
        lastCompactAt: nowMs,
        backoffUntil: nowMs + AUTO_COMPACT_RETRY_BACKOFF_MS,
        minRetryTokens: usedTokens + AUTO_COMPACT_INEFFECTIVE_GROWTH_TOKENS,
      });
      console.warn(
        `[paseo-team] auto-compact send failed on coordinator ${agentId}:`,
        err,
      );
      return false;
    }
  }

  private async safeListUsage(paseo: PaseoApi): Promise<unknown> {
    try {
      if (typeof paseo.providers?.listUsage === "function") {
        return await paseo.providers.listUsage();
      }
    } catch {
      // Usage API optional across daemons/providers
    }
    return null;
  }

  private recordProviderCooldown(
    providerId: string,
    resetsAt: string | null,
  ): void {
    const nowMs = this.now();
    const resetMs = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    const until =
      Number.isFinite(resetMs) && resetMs > nowMs
        ? resetMs + 60_000
        : nowMs + DEFAULT_PROVIDER_COOLDOWN_MS;
    const prev = this.providerCooldownUntil.get(providerId) ?? 0;
    if (until > prev) {
      this.providerCooldownUntil.set(providerId, until);
    }
  }

  private clearProviderCooldown(providerId: string | undefined): void {
    if (!providerId) return;
    this.providerCooldownUntil.delete(providerId);
    const normalized = normalizeProviderId(providerId);
    if (normalized) {
      this.providerCooldownUntil.delete(normalized);
    }
  }

  /**
   * Resolves the terminal active coordinator along a handoff chain (A -> B -> C),
   * working seamlessly both in-memory and after plugin reload via persisted metadata.
   */
  private async resolveActiveCoordinatorTarget(
    paseo: PaseoApi,
    startCoordinatorId: string,
    liveMap?: Map<string, LiveAgentRecord>,
  ): Promise<string | null> {
    let current = startCoordinatorId;
    const visited = new Set<string>();
    let moved = false;

    while (current && !visited.has(current)) {
      visited.add(current);
      let next: string | null = this.handedOffTo.get(current) ?? null;
      if (!next && liveMap?.has(current)) {
        next = liveMap.get(current)?.handoffTo ?? null;
      }
      if (!next) {
        const snap = await paseo.agents
          .ref(current)
          .refresh()
          .catch(() => null);
        const meta = asMetadataRecord(snap?.agent?.metadata);
        const val = meta[TEAM_HANDOFF_TO_METADATA_KEY];
        next = typeof val === "string" && val.trim() ? val.trim() : null;
      }
      if (!next) break;
      this.handedOffTo.set(current, next);
      current = next;
      moved = true;
    }

    return moved ? current : null;
  }

  /**
   * Delivers finished results of Team subagents (Developer / Reviewer / Expert) to the
   * current active coordinator:
   * - Subagents created/reused via `paseo_team_dispatch` (or subagent failover) carry
   *   `paseo-team.dispatchedByPlugin: true` with ZERO host finish-subscriptions, so every
   *   completed/failed turn routes along the handoff chain to the sole active coordinator.
   * - Legacy subagents without that marker fall back to one-shot `pendingBridgeIds` bridging.
   */
  private async maybeBridgeSubagentCompletion(
    agent: PluginHookAgent,
    outcome: PluginTurnOutcome,
    turnId: string | null,
    paseo: PaseoApi,
    treeKey: string,
    getSnapshot: () => Promise<PaseoAgent | undefined>,
  ): Promise<void> {
    const parentId = extractParentAgentId(agent);
    if (!parentId || agent.background) return;

    const childMeta = asMetadataRecord(agent.metadata);
    const isPluginDispatched = childMeta[TEAM_DISPATCHED_METADATA_KEY] === true;
    const liveMap = await fetchLiveAgentMap(paseo);

    if (isSeparateTree(liveMap, agent.id)) return;
    const activeCoordId = isPluginDispatched
      ? await this.resolveCurrentCoordinatorId(paseo, parentId, liveMap)
      : await this.resolveActiveCoordinatorTarget(paseo, parentId, liveMap);
    if (!activeCoordId || activeCoordId === agent.id) return;

    const childRec = liveMap.get(agent.id);
    const role =
      inferTeamRole({
        labels: childRec?.labels,
        title: agent.title,
      }) ?? "subagent";
    const groupLabel =
      (typeof childMeta[TEAM_ACTIVE_GROUP_METADATA_KEY] === "string"
        ? readTeamGroupId(childRec?.labels, childMeta)
        : childRec?.groupId !== undefined
          ? childRec.groupId
          : readTeamGroupId(childRec?.labels, childMeta)
      )?.trim() || undefined;
    const batchKey =
      isPluginDispatched &&
      (groupLabel ||
        role === "code-reviewer" ||
        role === "plan-reviewer" ||
        role === "developer" ||
        role === "devops")
        ? groupLabel
          ? `${treeKey}:group:${groupLabel}`
          : `${treeKey}:role:${role}`
        : null;

    if (isPluginDispatched && outcome.kind === "canceled") {
      // If canceled member had buffered parallel siblings waiting on it, flush them now.
      if (batchKey && this.outbox.getBufferedBatch(batchKey)) {
        await this.flushBufferedBatchLocked(paseo, batchKey, "urgent", liveMap);
      }
      return;
    }

    const activeSnap = (
      await paseo.agents
        .ref(activeCoordId)
        .refresh()
        .catch(() => null)
    )?.agent;
    if (
      !activeSnap ||
      activeSnap.archivedAt ||
      (activeSnap.status === "closed" && !isResumableClosedAgent(activeSnap))
    ) {
      this.pendingBridgeChildren.delete(agent.id);
      return;
    }

    const activeMeta = asMetadataRecord(activeSnap.metadata);
    const persistedBridgeIds = Array.isArray(
      activeMeta["paseo-team.pendingBridgeIds"],
    )
      ? (activeMeta["paseo-team.pendingBridgeIds"] as unknown[]).filter(
          (x): x is string => typeof x === "string" && Boolean(x),
        )
      : [];

    if (!isPluginDispatched) {
      // Legacy fallback: only bridge subagents that were in-flight at handoff time.
      const isPendingBridge =
        this.pendingBridgeChildren.has(agent.id) ||
        persistedBridgeIds.includes(agent.id);
      if (!isPendingBridge) return;
    }

    const turnKey = turnId ?? `${outcome.kind}:${this.now() >> 12}`;
    const itemDeliveryKey = `${agent.id}:${turnKey}`;
    if (
      this.outbox.hasDelivered(itemDeliveryKey) ||
      this.outbox
        .listPendingDeliveries()
        .some((rec) => rec.itemDeliveryKeys?.includes(itemDeliveryKey))
    )
      return;

    // Consume one-shot legacy bridge registration before preparing message.
    this.pendingBridgeChildren.delete(agent.id);
    if (persistedBridgeIds.includes(agent.id)) {
      const remainingPersisted = persistedBridgeIds.filter(
        (id) => id !== agent.id,
      );
      const activeHandle = paseo.agents.ref(activeCoordId);
      if (typeof activeHandle.setMetadata === "function") {
        void activeHandle
          .setMetadata({
            "paseo-team.pendingBridgeIds":
              remainingPersisted.length > 0 ? remainingPersisted : null,
          })
          .catch(() => {});
      }
    }

    const childHandle = paseo.agents.ref(agent.id);
    const page = (await childHandle.timeline
      ?.refetch?.({ direction: "tail", limit: 8, wholeTurns: true })
      .catch(() => null)) as TimelinePageLike | null;
    let rawReply = extractLatestAssistantFullText(page, turnId);
    if (!rawReply && outcome.kind === "failed") {
      rawReply = `Error: ${outcome.error.message}`;
    }

    // If this provider had an active quota cooldown and the subagent just
    // completed a real non-quota turn (e.g. after manual recovery), clear it.
    const childProvider = childRec?.provider || agent.provider;
    if (
      outcome.kind === "completed" &&
      this.isProviderInCooldown(childProvider) &&
      !isQuotaFailureMessage(rawReply)
    ) {
      const childSnap = await getSnapshot();
      if (!childSnap || childSnap.lastUsage?.outputTokens !== 0) {
        this.clearProviderCooldown(childSnap?.provider || childProvider);
      }
    }

    const formatted = formatSubagentDeliverySummary({
      agentId: agent.id,
      turnKey,
      rawText: rawReply,
      configDir: this.configDir,
      nowMs: this.now(),
      inlineMaxChars: this.inlineReplyMaxChars,
    });

    let extraHint: string | undefined;
    if (
      outcome.kind === "failed" &&
      (role === "code-reviewer" || role === "plan-reviewer") &&
      isQuotaFailureMessage(
        `${formatted.summary} ${outcome.error?.message ?? ""}`.trim(),
      )
    ) {
      extraHint = this.buildQuotaFallbackReviewerHint({
        cwd: childRec?.cwd || agent.cwd || activeSnap.cwd || "",
        role,
        failedSlotRaw: childRec?.labels?.[TEAM_SLOT_LABEL_KEY],
        failedProvider: childRec?.provider || agent.provider,
        coordinatorMetadata: activeMeta,
        coordinatorProvider: activeSnap.provider,
      });
    }

    const usage = childRec
      ? childRec.lastUsage
      : (await getSnapshot())?.lastUsage;
    const contextHint = buildSubagentContextHint(usage);
    if (contextHint)
      extraHint = extraHint ? `${extraHint}\n${contextHint}` : contextHint;

    const groupCoordIds = collectGroupCoordinatorIds(liveMap, activeCoordId, {
      parentId,
    });

    const currentItem: BufferedBatchResult = {
      deliveryItemKey: itemDeliveryKey,
      childAgentId: agent.id,
      role,
      title: agent.title || role,
      outcomeKind: outcome.kind,
      summary: formatted.summary,
      ...(formatted.reportPath ? { reportPath: formatted.reportPath } : {}),
      verdict: formatted.verdict,
      hasBlockingItems: formatted.hasBlockingItems,
      ...(extraHint ? { extraHint } : {}),
      completedAt: new Date(this.now()).toISOString(),
    };

    // Parallel fan-in: if healthy peer subagents in the same parallel batch are still
    // running and this member finished cleanly without BLOCKED, persist & wait until all arrive.
    if (batchKey) {
      const existingBatch = this.outbox.getBufferedBatch(batchKey);
      const alreadyDoneIds = new Set<string>([
        agent.id,
        ...(existingBatch?.items.map((i) => i.childAgentId) ?? []),
      ]);
      const healthyPeers = this.findHealthyParallelPeers({
        liveMap,
        groupCoordIds,
        excludeAgentIds: alreadyDoneIds,
        role,
        groupId: groupLabel,
      });

      const canHoldForPeers =
        outcome.kind === "completed" &&
        formatted.verdict !== "BLOCKED" &&
        healthyPeers.length > 0;

      if (canHoldForPeers) {
        this.outbox.addBufferedItem(
          {
            batchKey,
            treeKey,
            parentId,
            role,
            ...(groupLabel ? { groupId: groupLabel } : {}),
          },
          currentItem,
        );
        this.armBatchFlushTimer(batchKey, paseo);
        return;
      }

      // Ready to flush: combine any previously buffered siblings with this finishing member.
      if (existingBatch && existingBatch.items.length > 0) {
        this.outbox.addBufferedItem(
          {
            batchKey,
            treeKey,
            parentId,
            role,
            ...(groupLabel ? { groupId: groupLabel } : {}),
          },
          currentItem,
        );
        const flushReason =
          outcome.kind !== "completed" || formatted.verdict === "BLOCKED"
            ? "urgent"
            : "complete";
        await this.flushBufferedBatchLocked(
          paseo,
          batchKey,
          flushReason,
          liveMap,
        );
        return;
      }
    }

    const remainingInFlightIds = this.remainingInFlightIds(
      liveMap,
      groupCoordIds,
      new Set([agent.id]),
    );

    const prompt = buildBridgedSubagentResultPrompt({
      childAgentId: agent.id,
      role,
      title: agent.title || role,
      outcomeKind: outcome.kind,
      summary: formatted.summary,
      remainingInFlightIds,
      ...(extraHint ? { extraHint } : {}),
      coordinatorProvider: activeSnap.provider,
    });

    const deliveryId = this.makeDeliveryId([itemDeliveryKey]);
    const pendingRec: PendingDeliveryRecord = {
      deliveryId,
      messageId: `paseo-team:delivery:${deliveryId}`,
      itemDeliveryKeys: [itemDeliveryKey],
      sourceAgentId: agent.id,
      treeKey,
      targetCoordinatorId: activeCoordId,
      prompt,
      attempts: 0,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.outbox.upsertPendingDelivery(pendingRec);
    await this.attemptPendingDeliveryLocked(paseo, pendingRec);
  }

  /**
   * Main hook entry called on every `agent.turn.after`.
   * Serialized per logical team tree via `withTreeLock` so simultaneous
   * coordinator + same-provider subagent 5h limits execute deterministically.
   */
  async onTurnEnded(
    event: {
      agent: PluginHookAgent;
      turnId: string | null;
      outcome: PluginTurnOutcome;
    },
    paseo: PaseoApi,
  ): Promise<void> {
    if (this.disposed) return;
    const { agent } = event;
    if (agent.background) return;

    const treeKey = await this.resolveTreeKey(agent, paseo);
    await this.withTreeLock(treeKey, async () => {
      if (this.disposed) return;
      await this.handleTurnEndedLocked(event, paseo, treeKey);
    });

    // Process the old turn before starting a deferred checklist or merged report.
    const recover = this.recoverOutbox;
    this.recoverOutbox = false;
    await this.flushPendingDeliveries(paseo, recover ? undefined : agent.id);
  }

  private async handleTurnEndedLocked(
    event: {
      agent: PluginHookAgent;
      turnId: string | null;
      outcome: PluginTurnOutcome;
    },
    paseo: PaseoApi,
    treeKey: string,
  ): Promise<void> {
    const { agent, turnId, outcome } = event;

    // 1. Subagents: MUST evaluate per-role quota failover FIRST before any
    //    callback bridge so a failed subagent being replaced never leaks a
    //    spurious error to the coordinator.
    if (extractParentAgentId(agent)) {
      // Share one lazy read across failover, cooldown recovery and result hints.
      let snapshot: Promise<PaseoAgent | undefined> | undefined;
      const getSnapshot = () =>
        (snapshot ??= Promise.resolve()
          .then(() => paseo.agents.ref(agent.id).refresh())
          .then((result) => result?.agent)
          .catch(() => undefined));
      const handledByFailover = await this.maybeHandleSubagentFailover(
        agent,
        outcome,
        turnId,
        paseo,
        treeKey,
        getSnapshot,
      );
      if (handledByFailover) return;
      await this.maybeBridgeSubagentCompletion(
        agent,
        outcome,
        turnId,
        paseo,
        treeKey,
        getSnapshot,
      );
      return;
    }

    if (!isTeamCoordinatorSnapshot(agent)) return;
    if (this.isHandedOff(agent.id, agent.metadata)) return;

    // Complete a user-triggered "Fresh Coordinator" relay as soon as the
    // original coordinator finishes writing its lossless handoff checklist
    // (runs even when quota failover strategy is "off").
    if (this.pendingFreshRelays.has(agent.id)) {
      const handledRelay = await this.maybeCompleteFreshCoordinatorRelayLocked(
        agent,
        outcome,
        paseo,
        treeKey,
      );
      if (handledRelay) return;
    }

    const handle = paseo.agents.ref(agent.id);
    const snapshot = (await handle.refresh().catch(() => null))?.agent as
      | (AgentSnapshotLike & {
          workspaceId?: string | null;
          cwd?: string;
          model?: string | null;
          title?: string | null;
          archivedAt?: string | null;
          metadata?: Record<string, unknown>;
          background?: boolean;
          runtimeInfo?: { sessionId?: string | null } | null;
          persistence?: { sessionId?: string | null } | null;
        })
      | undefined;
    if (
      !snapshot ||
      snapshot.status === "closed" ||
      snapshot.archivedAt ||
      snapshot.background
    ) {
      return;
    }
    if (this.isHandedOff(agent.id, snapshot.metadata)) return;

    const pendingCompact = this.pendingAutoCompacts.get(agent.id);
    if (pendingCompact) {
      this.pendingAutoCompacts.delete(agent.id);
      const nowMs = this.now();
      if (nowMs - pendingCompact.startedAt <= AUTO_COMPACT_PENDING_TTL_MS) {
        if (outcome.kind === "completed") {
          this.lastObservedContextUsage.delete(agent.id);
          this.autoCompactTrackers.set(agent.id, {
            awaitingPostCompactTurn: true,
            lastCompactAt: nowMs,
          });
          const meterRefreshPending = isCompactionMeterRefreshPending({
            provider: snapshot.provider,
            usedTokens: snapshot.lastUsage?.contextWindowUsedTokens,
            preCompactTokens: pendingCompact.preCompactTokens,
            sharpDrop: false,
          });
          await this.reinforceTeamContextAfterCompactionLocked({
            agentId: agent.id,
            handle,
            snapshot,
            paseo,
            treeKey,
            trigger: "auto",
            preCompactTokens: pendingCompact.preCompactTokens,
            thresholdTokens: pendingCompact.thresholdTokens,
            meterRefreshPending,
            compactionId:
              turnId ?? `auto:${agent.id}:${pendingCompact.startedAt}`,
          });
          return;
        }
        this.autoCompactTrackers.set(agent.id, {
          awaitingPostCompactTurn: false,
          lastCompactAt: nowMs,
          backoffUntil: nowMs + AUTO_COMPACT_RETRY_BACKOFF_MS,
          minRetryTokens:
            pendingCompact.preCompactTokens +
            AUTO_COMPACT_INEFFECTIVE_GROWTH_TOKENS,
        });
      }
    }

    const failoverCfg = this.readFailoverConfig();
    const { thresholdTokens: autoCompactThreshold, scope: autoCompactScope } =
      this.readAutoCompactConfig();

    let tailPage: TimelinePageLike | null = null;
    if (outcome.kind === "completed") {
      const nowMs = this.now();
      const usedTokens = snapshot.lastUsage?.contextWindowUsedTokens;
      const currentProvider = normalizeProviderId(snapshot.provider);
      const currentSessionId = readSnapshotSessionId(snapshot);
      const prevObserved = this.lastObservedContextUsage.get(agent.id);
      const switchedSessionOrProvider = Boolean(
        prevObserved &&
        (prevObserved.provider !== currentProvider ||
          (prevObserved.sessionId &&
            currentSessionId &&
            prevObserved.sessionId !== currentSessionId)),
      );
      if (switchedSessionOrProvider) {
        this.autoCompactTrackers.delete(agent.id);
      }
      const prevTokens =
        prevObserved && !switchedSessionOrProvider
          ? prevObserved.tokens
          : undefined;
      let sharpTokenDrop =
        typeof prevTokens === "number" &&
        typeof usedTokens === "number" &&
        Number.isFinite(usedTokens) &&
        prevTokens >= COMPACTION_DROP_MIN_PREV_TOKENS &&
        usedTokens > 0 &&
        usedTokens <= prevTokens * COMPACTION_DROP_MAX_RATIO &&
        prevTokens - usedTokens >= COMPACTION_DROP_MIN_DELTA_TOKENS;

      if (sharpTokenDrop) {
        tailPage = (await handle.timeline
          ?.refetch?.({ direction: "tail", limit: 12 })
          .catch(() => null)) as TimelinePageLike | null;
        if (this.hasCurrentTurnProviderSwitch(tailPage, turnId)) {
          sharpTokenDrop = false;
        }
      }

      let timelineCompaction: {
        status: "completed";
        key: string;
        kind: "native_compaction" | "compact_command";
        trigger: "auto" | "manual" | "provider";
        sawAssistantOrTool: boolean;
      } | null = null;
      if (!sharpTokenDrop) {
        if (!tailPage) {
          tailPage = (await handle.timeline
            ?.refetch?.({ direction: "tail", limit: 12 })
            .catch(() => null)) as TimelinePageLike | null;
        }
        const found = this.extractCurrentTurnCompaction(tailPage, turnId);
        if (
          found?.status === "completed" &&
          this.lastHandledCompactionKey.get(agent.id) !== found.key &&
          (found.kind !== "compact_command" ||
            found.trigger === "auto" ||
            (await this.supportsCompactCommand(handle, snapshot.provider)))
        ) {
          timelineCompaction = { ...found, status: "completed" };
        }
      }

      if (sharpTokenDrop || timelineCompaction) {
        const meterRefreshPending = isCompactionMeterRefreshPending({
          provider: snapshot.provider,
          usedTokens,
          preCompactTokens: prevTokens,
          sharpDrop: sharpTokenDrop,
        });
        const standaloneCompactTurn = Boolean(
          timelineCompaction &&
          (timelineCompaction.kind === "compact_command" ||
            (!timelineCompaction.sawAssistantOrTool &&
              snapshot.lastUsage?.outputTokens === 0)),
        );
        if (timelineCompaction) {
          this.lastHandledCompactionKey.set(agent.id, timelineCompaction.key);
          this.autoCompactTrackers.set(agent.id, {
            awaitingPostCompactTurn: true,
            lastCompactAt: nowMs,
          });
        }
        if (!sharpTokenDrop && (meterRefreshPending || standaloneCompactTurn)) {
          // Clear stale pre-compact/CHECKPOINT token baseline so the first
          // post-compact turn dropping to ~30k does not re-trigger sharpTokenDrop.
          this.lastObservedContextUsage.delete(agent.id);
        } else if (
          typeof usedTokens === "number" &&
          Number.isFinite(usedTokens)
        ) {
          this.lastObservedContextUsage.set(agent.id, {
            tokens: usedTokens,
            provider: currentProvider,
            sessionId: currentSessionId,
          });
        } else {
          this.lastObservedContextUsage.delete(agent.id);
        }
        await this.reinforceTeamContextAfterCompactionLocked({
          agentId: agent.id,
          handle,
          snapshot,
          paseo,
          treeKey,
          trigger: timelineCompaction ? timelineCompaction.trigger : "provider",
          preCompactTokens:
            prevTokens ??
            (meterRefreshPending &&
            typeof usedTokens === "number" &&
            Number.isFinite(usedTokens)
              ? usedTokens
              : undefined),
          meterRefreshPending,
          compactionId:
            timelineCompaction?.key ?? turnId ?? `drop:${agent.id}:${nowMs}`,
        });
        if (timelineCompaction) {
          return;
        }
      } else {
        if (
          typeof usedTokens === "number" &&
          Number.isFinite(usedTokens) &&
          usedTokens > 0
        ) {
          this.lastObservedContextUsage.set(agent.id, {
            tokens: usedTokens,
            provider: currentProvider,
            sessionId: currentSessionId,
          });
        }
        if (snapshot.lastUsage?.outputTokens !== 0) {
          // A follow-up can complete even when reload failed after open.before.
          const pending = this.pendingDeliveryContextRefreshes.get(agent.id);
          if (pending?.reloadSucceeded && pending.systemNoteConsumed) {
            this.pendingDeliveryContextRefreshes.delete(agent.id);
          }
          if (this.isProviderInCooldown(snapshot.provider)) {
            this.clearProviderCooldown(snapshot.provider);
          }
        }
      }

      if (autoCompactThreshold > 0) {
        const triggeredCompact =
          await this.maybeTriggerCoordinatorAutoCompactLocked({
            agentId: agent.id,
            handle,
            snapshot,
            paseo,
            treeKey,
            turnId,
            tailPage,
            thresholdTokens: autoCompactThreshold,
            scope: autoCompactScope,
          });
        if (triggeredCompact) return;
      }
    }

    if (failoverCfg.strategy === "off") return;

    if (outcome.kind === "completed") {
      // Only fetch tail timeline on zero-output turns to avoid unnecessary daemon traffic.
      if (snapshot.lastUsage?.outputTokens !== 0) return;
      if (!tailPage) {
        tailPage = (await handle.timeline
          ?.refetch?.({ direction: "tail", limit: 12 })
          .catch(() => null)) as TimelinePageLike | null;
      }
    }

    const interruption = classifyTurnInterruption({
      outcome,
      snapshot,
      timelinePage: tailPage,
      turnId,
      triggerOnOverload: failoverCfg.triggerOnOverload === true,
      nowMs: this.now(),
    });
    if (!interruption) return;

    if (
      interruption.noticeId &&
      this.handledNotices.get(agent.id) === interruption.noticeId
    ) {
      return;
    }

    const usageResponse = await this.safeListUsage(paseo);
    const currentUsage = assessProviderUsage({
      usageResponse,
      providerId: snapshot.provider,
      nowMs: this.now(),
    });
    const effectiveResetAt =
      currentUsage.resetsAt ?? interruption.parsedResetsAt;

    if (interruption.reason === "quota") {
      this.recordProviderCooldown(snapshot.provider, effectiveResetAt);
    }

    const lang = detectPromptLanguage(snapshot.title ?? "", "en");

    if (
      failoverCfg.strategy === "handoff" ||
      failoverCfg.strategy === "handoff_then_wait"
    ) {
      const handoffResult = await this.tryHandoffCoordinator({
        paseo,
        agentId: agent.id,
        reason: interruption.reason,
        reasonDetail: interruption.detail,
        failoverCfg,
        usageResponse,
        lang,
      });
      if (handoffResult.ok) {
        if (interruption.noticeId) {
          this.handledNotices.set(agent.id, interruption.noticeId);
        }
        return;
      }
      if (this.isHandedOff(agent.id)) return;
      if (failoverCfg.strategy === "handoff") {
        this.setRecoveryState(agent.id, {
          agentId: agent.id,
          role: "coordinator",
          phase: "cooldown_exhausted",
          strategy: failoverCfg.strategy,
          reason: handoffResult.reason,
          resetsAt: effectiveResetAt,
          usedPct: currentUsage.usedPct,
          updatedAt: new Date(this.now()).toISOString(),
        });
        return;
      }
      // strategy === "handoff_then_wait": gracefully fall through to wait_reset
    }

    // Schedule fail-closed wait_reset auto-resume on the SAME coordinator session
    this.armWaitForReset({
      paseo,
      agentId: agent.id,
      role: "coordinator",
      treeKey,
      provider: snapshot.provider,
      strategy: failoverCfg.strategy,
      reason: interruption.detail,
      resetsAt: effectiveResetAt,
      usedPct: currentUsage.usedPct,
      exhaustedWindowIds: currentUsage.exhaustedWindowIds,
      hasNoUsageSource: currentUsage.state === "no_source",
      lastUserMessageAt: snapshot.lastUserMessageAt ?? null,
      noticeId: interruption.noticeId ?? null,
      continuePrompt: failoverCfg.continuePrompt || DEFAULT_CONTINUE_PROMPT,
    });
  }

  /**
   * Resolves the configured backup chain for a team subagent role/slot and
   * executes cross-provider handoff or wait-for-reset under the shared strategy.
   * Returns true if failover took ownership (caller must skip error bridging).
   */
  private async maybeHandleSubagentFailover(
    agent: PluginHookAgent,
    outcome: PluginTurnOutcome,
    turnId: string | null,
    paseo: PaseoApi,
    treeKey: string,
    getSnapshot: () => Promise<PaseoAgent | undefined>,
  ): Promise<boolean> {
    const hookParentId = extractParentAgentId(agent);
    if (!hookParentId || agent.background) return false;
    if (this.isHandedOff(agent.id, agent.metadata)) return true;

    const failoverCfg = this.readFailoverConfig();
    if (failoverCfg.strategy === "off") return false;

    const handle = paseo.agents.ref(agent.id);
    const snapshot = await getSnapshot();
    if (
      !snapshot ||
      snapshot.status === "closed" ||
      snapshot.archivedAt ||
      snapshot.background
    ) {
      return false;
    }
    if (this.isHandedOff(agent.id, snapshot.metadata)) return true;

    const labels = snapshot.labels ?? {};
    const parentId = extractParentAgentId(snapshot) ?? hookParentId;
    const subRole = inferTeamRole({
      labels,
      title: snapshot.title ?? agent.title,
    });
    if (!subRole) return false;

    let tailPage: TimelinePageLike | null = null;
    if (outcome.kind === "completed") {
      if (snapshot.lastUsage?.outputTokens !== 0) return false;
      tailPage = (await handle.timeline
        ?.refetch?.({ direction: "tail", limit: 12 })
        .catch(() => null)) as TimelinePageLike | null;
    }

    const interruption = classifyTurnInterruption({
      outcome,
      snapshot,
      timelinePage: tailPage,
      turnId,
      triggerOnOverload: failoverCfg.triggerOnOverload === true,
      nowMs: this.now(),
    });
    if (!interruption) return false;

    if (
      interruption.noticeId &&
      this.handledNotices.get(agent.id) === interruption.noticeId
    ) {
      return true;
    }

    const liveMap = await fetchLiveAgentMap(paseo);
    if (isSeparateTree(liveMap, agent.id)) return true;
    const usageResponse = await this.safeListUsage(paseo);
    const currentUsage = assessProviderUsage({
      usageResponse,
      providerId: snapshot.provider,
      nowMs: this.now(),
    });
    const effectiveResetAt =
      currentUsage.resetsAt ?? interruption.parsedResetsAt;

    if (interruption.reason === "quota") {
      this.recordProviderCooldown(snapshot.provider, effectiveResetAt);
    }

    const activeCoordId =
      (await this.resolveActiveCoordinatorTarget(paseo, parentId, liveMap)) ??
      parentId;
    const activeCoordSnap = (
      await paseo.agents
        .ref(activeCoordId)
        .refresh()
        .catch(() => null)
    )?.agent as
      | {
          id: string;
          provider?: string;
          title?: string | null;
          status?: string;
          archivedAt?: string | null;
          metadata?: Record<string, unknown>;
        }
      | undefined;

    const lang = detectPromptLanguage(
      `${activeCoordSnap?.title ?? ""} ${snapshot.title ?? ""}`,
      "en",
    );

    const primary = this.resolveSubagentSpec({
      cwd: snapshot.cwd || agent.cwd,
      memberMetadata: snapshot.metadata,
      role: subRole,
      slotRaw: labels[TEAM_SLOT_LABEL_KEY],
      coordinatorMetadata: activeCoordSnap?.metadata,
    });

    if (
      (failoverCfg.strategy === "handoff" ||
        failoverCfg.strategy === "handoff_then_wait") &&
      primary?.fallbacks?.length
    ) {
      const swapped = await this.tryHandoffSubagent({
        paseo,
        oldAgent: snapshot,
        subRole,
        labels,
        activeCoordId,
        activeCoordSnap,
        primary,
        reason: interruption.reason,
        reasonDetail: interruption.detail,
        failoverCfg,
        usageResponse,
        lang,
      });
      if (swapped.ok) {
        if (interruption.noticeId) {
          this.handledNotices.set(agent.id, interruption.noticeId);
        }
        return true;
      }
      if (failoverCfg.strategy === "handoff") {
        this.setRecoveryState(agent.id, {
          agentId: agent.id,
          role: subRole,
          phase: "cooldown_exhausted",
          strategy: failoverCfg.strategy,
          reason: swapped.reason,
          resetsAt: effectiveResetAt,
          usedPct: currentUsage.usedPct,
          updatedAt: new Date(this.now()).toISOString(),
        });
        // Exhausted with no fallback -> let normal bridge report failure to coordinator
        return false;
      }
    }

    if (
      failoverCfg.strategy === "wait_reset" ||
      failoverCfg.strategy === "handoff_then_wait"
    ) {
      this.armWaitForReset({
        paseo,
        agentId: agent.id,
        role: subRole,
        treeKey,
        provider: snapshot.provider,
        strategy: failoverCfg.strategy,
        reason: interruption.detail,
        resetsAt: effectiveResetAt,
        usedPct: currentUsage.usedPct,
        exhaustedWindowIds: currentUsage.exhaustedWindowIds,
        hasNoUsageSource: currentUsage.state === "no_source",
        lastUserMessageAt: snapshot.lastUserMessageAt ?? null,
        noticeId: interruption.noticeId ?? null,
        continuePrompt: failoverCfg.continuePrompt || DEFAULT_CONTINUE_PROMPT,
      });

      // Notify active coordinator ONLY if its provider is not currently cooled down
      if (
        activeCoordSnap &&
        !activeCoordSnap.archivedAt &&
        activeCoordSnap.status !== "closed" &&
        !this.isProviderInCooldown(activeCoordSnap.provider)
      ) {
        const notice = buildCoordinatorSubagentWaitingNotice({
          role: subRole,
          agentId: agent.id,
          resetsAt: effectiveResetAt,
        });
        await this.notifyCoordinator(
          paseo,
          activeCoordId,
          agent.id,
          notice,
          `paseo-team:waiting:${agent.id}:${turnId ?? this.now()}`,
          activeCoordSnap.provider,
        ).catch(() => {});
      }
      return true;
    }

    return false;
  }

  private isProviderInCooldown(providerId: string | undefined): boolean {
    if (!providerId) return false;
    const nowMs = this.now();
    const direct = this.providerCooldownUntil.get(providerId);
    if (direct !== undefined && direct > nowMs) return true;
    const normalized = normalizeProviderId(providerId);
    if (normalized && normalized !== providerId) {
      const normUntil = this.providerCooldownUntil.get(normalized);
      if (normUntil !== undefined && normUntil > nowMs) return true;
    }
    return false;
  }

  private resolveSubagentSpec(options: {
    cwd: string;
    role: "developer" | "devops" | "expert" | "plan-reviewer" | "code-reviewer";
    slotRaw?: string;
    coordinatorMetadata?: Record<string, unknown>;
    memberMetadata?: Record<string, unknown>;
  }): RoleModelSpecDto | undefined {
    try {
      const { config } = loadConfig();
      const teamOverride =
        savedTaskDirectives(options.memberMetadata)?.teamOverride ??
        savedTaskDirectives(options.coordinatorMetadata)?.teamOverride;
      const { preset } = resolveEffectiveTeam(config, options.cwd, {
        teamOverride,
      });
      const { role } = options;
      const slot = Number(options.slotRaw ?? 0);
      const isReviewer = role === "code-reviewer" || role === "plan-reviewer";
      return (
        memberSpec(preset, role, slot) ??
        (isReviewer ? memberSpec(preset, role, 0) : undefined)
      );
    } catch {
      return undefined;
    }
  }

  private buildQuotaFallbackReviewerHint(options: {
    cwd: string;
    role: "plan-reviewer" | "code-reviewer";
    failedSlotRaw?: string;
    failedProvider?: string;
    coordinatorMetadata?: Record<string, unknown>;
    coordinatorProvider?: string | null;
  }): string | undefined {
    try {
      const { config } = loadConfig();
      const coordMeta = asMetadataRecord(options.coordinatorMetadata);
      const savedDir = asMetadataRecord(
        coordMeta[TEAM_DIRECTIVES_METADATA_KEY],
      );
      const teamOverride =
        typeof savedDir.teamOverride === "string"
          ? savedDir.teamOverride
          : undefined;
      const eff = resolveEffectiveTeam(config, options.cwd, { teamOverride });
      const list =
        options.role === "plan-reviewer"
          ? eff.preset.planReviewers
          : eff.preset.codeReviewers;
      const failedSlotIdx = Number.parseInt(options.failedSlotRaw ?? "-1", 10);
      const alternatives: Array<{ slot: number; model: string }> = [];
      list.forEach((spec, idx) => {
        if (idx === failedSlotIdx) return;
        const model = spec.model?.trim();
        if (!model || model === "auto") return;
        const prov = model.split("/")[0] ?? "";
        if (options.failedProvider && prov === options.failedProvider) return;
        if (this.isProviderInCooldown(prov)) return;
        alternatives.push({ slot: idx + 1, model });
      });
      if (alternatives.length === 0) return undefined;
      const dispatchTool = formatPaseoToolName(
        "paseo_team_dispatch",
        options.coordinatorProvider,
      );
      const formatted = alternatives
        .map((a) => `slot=${a.slot} · \`${a.model}\``)
        .join(", ");
      return `Tip: automatic failover did not take over; you can directly re-dispatch another roster reviewer via \`${dispatchTool}\` (${formatted}) without querying the roster again.`;
    } catch {
      return undefined;
    }
  }

  private async tryHandoffSubagent(options: {
    paseo: PaseoApi;
    oldAgent: {
      id: string;
      workspaceId?: string | null;
      cwd?: string;
      provider: string;
      model?: string | null;
      title?: string | null;
      metadata?: Record<string, unknown>;
    };
    subRole:
      "developer" | "devops" | "expert" | "plan-reviewer" | "code-reviewer";
    labels: Record<string, string>;
    activeCoordId: string;
    activeCoordSnap?: {
      id: string;
      provider?: string;
      status?: string;
      archivedAt?: string | null;
      metadata?: Record<string, unknown>;
    };
    primary?: RoleModelSpecDto;
    reason: "quota" | "overload" | "manual";
    reasonDetail?: string;
    failoverCfg: CoordinatorFailoverConfigDto;
    usageResponse: unknown;
    lang: UiLanguage;
    allowOverMax?: boolean;
  }): Promise<
    | { ok: true; toAgentId: string; toModel: string }
    | { ok: false; reason: string }
  > {
    const {
      paseo,
      oldAgent,
      subRole,
      labels,
      activeCoordId,
      activeCoordSnap,
      primary,
      reason,
      reasonDetail,
      failoverCfg,
      usageResponse,
      lang,
      allowOverMax = false,
    } = options;
    const agentId = oldAgent.id;
    if (this.inFlightHandoffs.has(agentId)) {
      return { ok: false, reason: "Subagent handoff already in progress." };
    }
    this.inFlightHandoffs.add(agentId);

    try {
      const oldMeta = asMetadataRecord(oldAgent.metadata);
      const currentCount =
        typeof oldMeta[TEAM_HANDOFF_COUNT_METADATA_KEY] === "number"
          ? (oldMeta[TEAM_HANDOFF_COUNT_METADATA_KEY] as number)
          : 0;
      const maxHandoffs = failoverCfg.maxHandoffs ?? DEFAULT_MAX_HANDOFFS;
      if (!allowOverMax && currentCount >= maxHandoffs) {
        return {
          ok: false,
          reason: `Reached max automatic switches (${maxHandoffs}) for ${subRole}.`,
        };
      }

      const cwd = oldAgent.cwd;
      if (!cwd) {
        return { ok: false, reason: "Subagent cwd is unavailable." };
      }
      const { providers } = await readProviderCatalog(paseo, cwd);

      let selectedSpec: BaseRoleModelSpecDto | null = null;
      for (const candidate of primary?.fallbacks ?? []) {
        const candProvider = candidate.model.split("/")[0] ?? "";
        if (!candProvider || candProvider === oldAgent.provider) continue;
        const cat = providers.find(
          (p) => p.provider === candProvider && p.ready,
        );
        if (!cat) continue;
        const check = isFallbackProviderEligible({
          providerId: candProvider,
          usageResponse,
          cooldownUntilMs: this.providerCooldownUntil.get(candProvider),
          nowMs: this.now(),
        });
        if (!check.eligible) continue;
        selectedSpec = candidate;
        break;
      }

      if (!selectedSpec) {
        return {
          ok: false,
          reason:
            lang === "zh"
              ? `角色 ${subRole} 暂无可用的跨 Provider 备用模型。`
              : `No eligible cross-provider backup model for ${subRole}.`,
        };
      }

      this.clearWaitTimer(agentId, false);
      const handle = paseo.agents.ref(agentId);
      // wholeTurns pulls the latest turn back to its user prompt even after 30+ tool calls.
      const page = (await handle.timeline
        ?.refetch?.({ direction: "tail", limit: 30, wholeTurns: true })
        .catch(() => null)) as TimelinePageLike | null;
      const originalPrompt = extractLatestUserPrompt(
        page,
        oldAgent.title ?? subRole,
      );
      const lastSummary = extractLatestAssistantSummary(
        page,
        MAX_SUBAGENT_SUMMARY_CHARS,
      );
      // A one-line quota/overload notice is the error that triggered this handoff, not progress.
      const partialProgress =
        !lastSummary.includes("\n") &&
        (isQuotaFailureMessage(lastSummary) ||
          isOverloadFailureMessage(lastSummary))
          ? ""
          : lastSummary;
      const scopeLabel = readTeamScopeLabel(labels, oldMeta) ?? undefined;
      const fromModel = formatModelLabel(oldAgent);
      const launch = resolveCoordinatorLaunchConfig({
        spec: selectedSpec,
        catalog: providers,
        role: subRole,
      });

      const subPrompt = buildSubagentHandoffPrompt({
        role: subRole,
        fromAgentId: agentId,
        fromModel,
        reason,
        reasonDetail: reasonDetail
          ? truncateClean(reasonDetail, 180)
          : undefined,
        originalPrompt: withMemberFocus(
          originalPrompt,
          primary?.focus,
          subRole,
        ),
        ...(partialProgress ? { partialProgress } : {}),
        ...(scopeLabel ? { scopeLabel } : {}),
      });

      const handoffGroupId =
        typeof oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] === "string" &&
        (oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
          ? (oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
          : agentId;

      const preservedLabels: Record<string, string> = {
        "paseo.parent-agent-id": activeCoordId,
        [TEAM_ROLE_LABEL_KEY]: subRole,
      };
      if (labels["paseo.parent-server-id"]) {
        preservedLabels["paseo.parent-server-id"] =
          labels["paseo.parent-server-id"];
      }
      if (labels[TEAM_SLOT_LABEL_KEY]) {
        preservedLabels[TEAM_SLOT_LABEL_KEY] = labels[TEAM_SLOT_LABEL_KEY];
      }
      if (scopeLabel) preservedLabels[TEAM_SCOPE_LABEL_KEY] = scopeLabel;
      const groupLabel = readTeamGroupId(labels, oldMeta);
      if (groupLabel) {
        preservedLabels[TEAM_GROUP_LABEL_KEY] = groupLabel;
      }

      const createPayload = {
        config: {
          provider: launch.provider,
          ...(launch.modeId ? { modeId: launch.modeId } : {}),
          ...(launch.thinkingOptionId
            ? { thinkingOptionId: launch.thinkingOptionId }
            : {}),
        },
        parent: activeCoordId,
        title: oldAgent.title?.trim() || subRole,
        prompt: subPrompt,
        labels: preservedLabels,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
          ...(oldMeta[TEAM_DIRECTIVES_METADATA_KEY]
            ? {
                [TEAM_DIRECTIVES_METADATA_KEY]:
                  oldMeta[TEAM_DIRECTIVES_METADATA_KEY],
              }
            : {}),
          [TEAM_HANDOFF_GROUP_METADATA_KEY]: handoffGroupId,
          [TEAM_HANDOFF_FROM_METADATA_KEY]: agentId,
          [TEAM_HANDOFF_COUNT_METADATA_KEY]: currentCount + 1,
          [TEAM_HANDOFF_REASON_METADATA_KEY]: reason,
        } as unknown as Record<string, never>,
      };

      const createdHandle =
        oldAgent.workspaceId && typeof paseo.workspaces?.ref === "function"
          ? await paseo.workspaces
              .ref(oldAgent.workspaceId)
              .agents.create(createPayload)
          : await paseo.agents.create({
              ...createPayload,
              cwd,
            });

      const newSubId = createdHandle.id;
      this.handedOffTo.set(agentId, newSubId);
      // Consume old subagent's bridge entry so its quota error is never forwarded.
      this.pendingBridgeChildren.delete(agentId);

      // Keep old subagent visible in place (NEVER archive!), stamp metadata + card.
      if (typeof handle.setMetadata === "function") {
        await handle
          .setMetadata({
            [TEAM_HANDOFF_GROUP_METADATA_KEY]: handoffGroupId,
            [TEAM_HANDOFF_TO_METADATA_KEY]: newSubId,
            [TEAM_HANDOFF_REASON_METADATA_KEY]: reason,
          })
          .catch(() => {});
      }

      const nowIso = new Date(this.now()).toISOString();
      const cardData: CoordinatorHandoffTimelineDataDto = {
        direction: "from",
        role: subRole,
        fromAgentId: agentId,
        toAgentId: newSubId,
        fromModel,
        toModel: launch.provider,
        reason,
        ...(reasonDetail
          ? { reasonDetail: truncateClean(reasonDetail, 160) }
          : {}),
        preservedSubagents: [],
        handoffCount: currentCount + 1,
        ...(oldAgent.workspaceId ? { workspaceId: oldAgent.workspaceId } : {}),
        at: nowIso,
      };
      if (typeof handle.timeline?.append === "function") {
        await handle.timeline
          .append({
            type: "plugin",
            id: `paseo-team-sub-handoff-${agentId}-${newSubId}`,
            kind: COORDINATOR_HANDOFF_TIMELINE_KIND,
            version: 1,
            data: cardData,
          })
          .catch(() => {});
      }

      this.setRecoveryState(agentId, {
        agentId,
        role: subRole,
        phase: "handed_off",
        strategy: failoverCfg.strategy,
        reason: reasonDetail ?? reason,
        targetAgentId: newSubId,
        targetModel: launch.provider,
        handoffCount: currentCount + 1,
        updatedAt: nowIso,
      });

      // Notify active coordinator ONLY when its provider is healthy (not in same-provider cooldown)
      // so we don't pointlessly wake an already-exhausted same-provider coordinator.
      if (
        activeCoordSnap &&
        !activeCoordSnap.archivedAt &&
        activeCoordSnap.status !== "closed" &&
        !this.isProviderInCooldown(activeCoordSnap.provider)
      ) {
        const notice = buildCoordinatorSubagentSwappedNotice({
          role: subRole,
          oldAgentId: agentId,
          newAgentId: newSubId,
          oldModel: fromModel,
          newModel: launch.provider,
          ...(scopeLabel ? { scopeLabel } : {}),
          coordinatorProvider: activeCoordSnap.provider,
        });
        await this.notifyCoordinator(
          paseo,
          activeCoordId,
          agentId,
          notice,
          `paseo-team:swapped:${agentId}:${newSubId}`,
          activeCoordSnap.provider,
        ).catch(() => {});
      }

      return { ok: true, toAgentId: newSubId, toModel: launch.provider };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[paseo-team] subagent handoff failed:", err);
      return { ok: false, reason: msg };
    } finally {
      this.inFlightHandoffs.delete(agentId);
    }
  }

  /**
   * Public RPC entrypoint for manual coordinator handoff (`/paseo-team handoff` or UI button).
   */
  async manualHandoff(
    paseo: PaseoApi,
    input: {
      agentId: string;
      targetModel?: string;
      language?: UiLanguage;
    },
  ): Promise<{
    fromAgentId: string;
    toAgentId: string;
    toModel: string;
    preservedSubagentCount: number;
    message: string;
  }> {
    const snap = (
      await paseo.agents
        .ref(input.agentId)
        .refresh()
        .catch(() => null)
    )?.agent as
      | {
          parentAgentId?: string | null;
          labels?: Record<string, string> | null;
          metadata?: Record<string, unknown> | null;
        }
      | undefined;
    const treeKey = await this.resolveTreeKey(
      {
        id: input.agentId,
        parentAgentId: extractParentAgentId(snap),
        labels: snap?.labels ?? null,
        metadata: snap?.metadata ?? null,
      },
      paseo,
    );
    return this.withTreeLock(treeKey, async () => {
      const failoverCfg = this.readFailoverConfig();
      const usageResponse = await this.safeListUsage(paseo);
      const result = await this.tryHandoffCoordinator({
        paseo,
        agentId: input.agentId,
        reason: "manual",
        targetModelOverride: input.targetModel,
        failoverCfg,
        usageResponse,
        lang: input.language,
        allowOverMax: true,
      });
      if (!result.ok) {
        throw new Error(result.reason);
      }
      const zh = (input.language ?? result.lang) === "zh";
      return {
        fromAgentId: input.agentId,
        toAgentId: result.toAgentId,
        toModel: result.toModel,
        preservedSubagentCount: result.preservedSubagentCount,
        message: zh
          ? `主控已切换至 ${result.toModel}，保留 ${result.preservedSubagentCount} 个原有子会话。`
          : `Coordinator switched to ${result.toModel} (${result.preservedSubagentCount} subagent(s) preserved).`,
      };
    });
  }

  /**
   * Public RPC entrypoint for "Start Fresh Coordinator" (换新主控):
   * Step 1 asks the current coordinator (still in hot cache) to write a
   * lossless handoff checklist without editing files or dispatching subagents.
   * Step 2 completes automatically on `agent.turn.after` once that checklist
   * finishes, creating a clean sibling coordinator with the same model/mode
   * and handing over the verbatim checklist & live subagents.
   */
  async startFreshCoordinatorRelay(
    paseo: PaseoApi,
    input: {
      agentId: string;
      targetModel?: string;
      targetModeId?: string;
      targetThinkingOptionId?: string;
      language?: UiLanguage;
    },
  ): Promise<{
    fromAgentId: string;
    status: "started";
    message: string;
  }> {
    const handle = paseo.agents.ref(input.agentId);
    const snap = (await handle.refresh().catch(() => null))?.agent as
      | {
          id?: string;
          workspaceId?: string | null;
          parentAgentId?: string | null;
          title?: string | null;
          status?: string;
          archivedAt?: string | null;
          background?: boolean;
          labels?: Record<string, string> | null;
          metadata?: Record<string, unknown> | null;
          capabilities?: { supportsSessionPersistence?: boolean };
          persistence?: {
            sessionId?: string | null;
            nativeHandle?: string | null;
          };
        }
      | undefined;

    const lang =
      input.language ?? detectPromptLanguage(snap?.title ?? "", "en");
    const zh = lang === "zh";

    if (!snap || snap.archivedAt || snap.background) {
      throw new Error(
        zh
          ? "当前主控会话不存在或已归档，无法换新主控。"
          : "Coordinator session is unavailable or archived.",
      );
    }
    const meta = asMetadataRecord(snap.metadata);
    if (
      extractParentAgentId(snap) ||
      meta[TEAM_SUBAGENT_METADATA_KEY] === true
    ) {
      throw new Error(
        zh
          ? "仅支持在团队主控会话中触发「换新主控」。"
          : "Fresh coordinator relay can only be started from a team coordinator chat.",
      );
    }
    if (this.isHandedOff(input.agentId, meta)) {
      throw new Error(
        zh
          ? "当前主控已完成交接，请直接前往新主控会话继续。"
          : "This coordinator has already handed off; continue in the new coordinator chat.",
      );
    }
    if (snap.status === "closed" && !isResumableClosedAgent(snap)) {
      throw new Error(
        zh
          ? "当前主控会话已关闭且不可恢复，无法生成交接清单。"
          : "Coordinator session is closed and cannot be resumed to generate a handoff checklist.",
      );
    }

    const treeKey = await this.resolveTreeKey(
      {
        id: input.agentId,
        parentAgentId: null,
        labels: snap.labels ?? null,
        metadata: meta,
      },
      paseo,
    );

    return this.withTreeLock(treeKey, async () => {
      if (
        this.isFreshRelayPending(input.agentId) ||
        this.outbox
          .listPendingDeliveries()
          .some(
            (rec) =>
              rec.freshRelay && rec.targetCoordinatorId === input.agentId,
          ) ||
        this.inFlightHandoffs.has(input.agentId)
      ) {
        throw new Error(
          zh
            ? "正在为当前主控生成交接清单，请稍候片刻。"
            : "A fresh coordinator handoff is already in progress for this chat.",
        );
      }

      const marker = FRESH_COORDINATOR_CHECKLIST_MARKER;
      const checklistPrompt = buildFreshCoordinatorChecklistRequestPrompt();

      const targetModel = input.targetModel?.trim() || undefined;
      const targetModeId = input.targetModeId?.trim() || undefined;
      const targetThinkingOptionId =
        input.targetThinkingOptionId?.trim() || undefined;

      const freshRelay = {
        lang,
        marker,
        ...(targetModel ? { targetModel } : {}),
        ...(targetModeId ? { targetModeId } : {}),
        ...(targetThinkingOptionId ? { targetThinkingOptionId } : {}),
      };
      const messageId = `paseo-team:fresh-relay:${input.agentId}:${this.now()}`;
      const live = (await handle.refresh())?.agent;
      if (
        !live ||
        live.archivedAt ||
        this.isHandedOff(input.agentId, live.metadata)
      )
        throw new Error(
          zh ? "原主控已不可用。" : "Coordinator no longer available.",
        );
      if (hasActiveTurn(live)) {
        this.outbox.upsertPendingDelivery({
          deliveryId: messageId,
          messageId,
          targetCoordinatorId: input.agentId,
          treeKey,
          prompt: checklistPrompt,
          freshRelay,
          attempts: 0,
          createdAt: new Date(this.now()).toISOString(),
        });
      } else {
        await handle.send(checklistPrompt, { messageId });
        this.pendingFreshRelays.set(input.agentId, freshRelay);
      }
      this.emitStateChange();

      return {
        fromAgentId: input.agentId,
        status: "started" as const,
        message: zh
          ? "已请求原主控整理完整交接清单，完成后会自动创建新主控会话接手。"
          : "Requested a full handoff checklist from the current coordinator; a fresh coordinator will start automatically once ready.",
      };
    });
  }

  private async maybeCompleteFreshCoordinatorRelayLocked(
    agent: PluginHookAgent,
    outcome: PluginTurnOutcome,
    paseo: PaseoApi,
    treeKey: string,
  ): Promise<boolean> {
    const pending = this.pendingFreshRelays.get(agent.id);
    if (!pending) return false;

    const handle = paseo.agents.ref(agent.id);
    const tailPage = (await handle.timeline
      ?.refetch?.({ direction: "tail", limit: 16 })
      .catch(() => null)) as TimelinePageLike | null;
    const { matched, reply, hasItemsAfterMarker } = extractFreshChecklistReply(
      tailPage,
      pending.marker,
    );

    // If our queued checklist prompt has not executed yet (this turn belonged
    // to an earlier in-flight turn), keep waiting for the checklist turn.
    if (!matched) {
      return false;
    }

    // In Paseo, as soon as an earlier turn ends, the queued checklist
    // `user_message` can already be appended at the tail of the timeline while
    // the checklist turn itself has only just started (zero items after the
    // marker and agent status is still running/initializing). Keep waiting!
    if (!reply && !hasItemsAfterMarker) {
      const liveSnap = (await handle.refresh().catch(() => null))?.agent as
        { status?: string } | undefined;
      if (
        liveSnap?.status === "running" ||
        liveSnap?.status === "initializing" ||
        outcome.kind === "completed"
      ) {
        return false;
      }
    }

    // Consume pending marker now that the checklist turn has ended.
    this.pendingFreshRelays.delete(agent.id);
    this.emitStateChange();

    if (outcome.kind !== "completed") {
      // If failed (e.g. quota limit), allow normal failover handling to run.
      return outcome.kind === "canceled";
    }

    const checklist = redactSensitiveText(reply.trim());
    if (!checklist) {
      console.warn(
        `[paseo-team] fresh coordinator relay on ${agent.id} produced empty checklist; skipping creation.`,
      );
      return true;
    }

    if (this.inFlightHandoffs.has(agent.id)) return true;
    this.inFlightHandoffs.add(agent.id);
    try {
      const oldAgent = (await handle.refresh().catch(() => null))?.agent as
        | {
            id: string;
            workspaceId?: string | null;
            cwd: string;
            provider: string;
            model?: string | null;
            currentModeId?: string | null;
            thinkingOptionId?: string | null;
            title?: string | null;
            status?: string;
            archivedAt?: string | null;
            metadata?: Record<string, unknown>;
          }
        | undefined;
      if (!oldAgent || oldAgent.archivedAt) return true;
      const oldMeta = asMetadataRecord(oldAgent.metadata);
      if (this.isHandedOff(agent.id, oldMeta)) return true;

      const lang = pending.lang;
      const currentCount =
        typeof oldMeta[TEAM_HANDOFF_COUNT_METADATA_KEY] === "number" &&
        Number.isFinite(oldMeta[TEAM_HANDOFF_COUNT_METADATA_KEY] as number)
          ? (oldMeta[TEAM_HANDOFF_COUNT_METADATA_KEY] as number)
          : 0;
      const handoffGroupId =
        typeof oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] === "string" &&
        (oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
          ? (oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
          : agent.id;

      // Preserve existing/running subagents across the handoff lineage.
      const liveMap = await fetchLiveAgentMap(paseo);
      const subagentRecords = this.collectPreservedSubagents(
        liveMap,
        agent.id,
        handoffGroupId,
      );

      const preservedSubagents: HandoffSubagentBrief[] = [];
      const preservedSummaryCards: CoordinatorHandoffTimelineDataDto["preservedSubagents"] =
        [];
      const inFlightSubagentIds: string[] = [];

      for (const sub of subagentRecords) {
        const role =
          inferTeamRole({ labels: sub.labels, title: sub.title }) ?? "subagent";
        const isInFlight =
          sub.status === "running" ||
          sub.status === "initializing" ||
          sub.status === "awaiting_permission";
        if (isInFlight) inFlightSubagentIds.push(sub.id);
        const badge = sub.model ? `${sub.provider}/${sub.model}` : sub.provider;
        const scopeLabel =
          sub.scopeLabel ||
          sub.labels[TEAM_SCOPE_LABEL_KEY]?.trim() ||
          undefined;
        preservedSubagents.push({
          agentId: sub.id,
          ...(sub.workspaceId && sub.workspaceId !== oldAgent.workspaceId
            ? { workspaceId: sub.workspaceId }
            : {}),
          role,
          modelBadge: badge,
          status: sub.status,
          title: sub.title || role,
          ...(scopeLabel ? { scopeLabel } : {}),
        });
        preservedSummaryCards.push({
          agentId: sub.id,
          role,
          status: sub.status,
          title: sub.title || role,
        });
      }

      const fromModel = formatModelLabel(oldAgent);
      const requestedModel = pending.targetModel?.trim() || fromModel;
      const isSameModel = requestedModel === fromModel;
      const targetProviderId =
        requestedModel.split("/")[0]?.trim() || oldAgent.provider;
      const isSameProvider = targetProviderId === oldAgent.provider;

      let launchProvider = fromModel;
      let launchModeId: string | undefined =
        oldAgent.currentModeId ?? undefined;
      let launchThinkingId: string | undefined =
        oldAgent.thinkingOptionId ?? undefined;

      if (
        !isSameModel ||
        pending.targetModeId ||
        pending.targetThinkingOptionId
      ) {
        const { providers } = await readProviderCatalog(paseo).catch(() => ({
          providers: [],
        }));
        const resolved = resolveCoordinatorLaunchConfig({
          spec: {
            model: requestedModel,
            ...(pending.targetModeId
              ? { mode: pending.targetModeId }
              : isSameProvider && oldAgent.currentModeId
                ? { mode: oldAgent.currentModeId }
                : {}),
            ...(pending.targetThinkingOptionId
              ? { thinking: pending.targetThinkingOptionId }
              : isSameModel && oldAgent.thinkingOptionId
                ? { thinking: oldAgent.thinkingOptionId }
                : {}),
          },
          catalog: providers,
          inheritUnattended:
            !pending.targetModeId &&
            UNATTENDED_MODE_IDS.has(oldAgent.currentModeId ?? ""),
        });
        launchProvider = resolved.provider;
        launchModeId = resolved.modeId;
        launchThinkingId = resolved.thinkingOptionId;
      }

      const newTitle = buildFreshCoordinatorTitle(
        oldAgent.title,
        currentCount + 1,
        lang,
      );
      const newMetadata: Record<string, unknown> = {
        [TEAM_ENABLED_METADATA_KEY]: true,
        [TEAM_HANDOFF_GROUP_METADATA_KEY]: handoffGroupId,
        [TEAM_HANDOFF_FROM_METADATA_KEY]: agent.id,
        [TEAM_HANDOFF_COUNT_METADATA_KEY]: currentCount + 1,
        [TEAM_HANDOFF_REASON_METADATA_KEY]: "fresh",
        ...(inFlightSubagentIds.length > 0
          ? { "paseo-team.pendingBridgeIds": inFlightSubagentIds }
          : {}),
      };
      if (oldMeta[TEAM_DIRECTIVES_METADATA_KEY] !== undefined) {
        newMetadata[TEAM_DIRECTIVES_METADATA_KEY] =
          oldMeta[TEAM_DIRECTIVES_METADATA_KEY];
      }

      const createPayload = {
        config: {
          provider: launchProvider,
          ...(launchModeId ? { modeId: launchModeId } : {}),
          ...(launchThinkingId ? { thinkingOptionId: launchThinkingId } : {}),
        },
        title: newTitle,
        metadata: newMetadata as Record<string, never>,
      };

      const createdHandle =
        oldAgent.workspaceId && typeof paseo.workspaces?.ref === "function"
          ? await paseo.workspaces
              .ref(oldAgent.workspaceId)
              .agents.create(createPayload)
          : await paseo.agents.create({
              ...createPayload,
              cwd: oldAgent.cwd,
            });

      const newAgentId = createdHandle.id;
      const retirement = {
        [TEAM_HANDOFF_GROUP_METADATA_KEY]: handoffGroupId,
        [TEAM_HANDOFF_TO_METADATA_KEY]: newAgentId,
        [TEAM_HANDOFF_REASON_METADATA_KEY]: "fresh",
      };
      try {
        await handle.setMetadata(retirement);
      } catch (error) {
        const previous = (await handle.refresh().catch(() => null))?.agent;
        if (previous?.metadata?.[TEAM_HANDOFF_TO_METADATA_KEY] !== newAgentId) {
          if (previous) await createdHandle.archive();
          throw error;
        }
      }

      this.handedOffTo.set(agent.id, newAgentId);
      for (const childId of inFlightSubagentIds) {
        this.pendingBridgeChildren.set(childId, handoffGroupId);
      }

      const nowIso = new Date(this.now()).toISOString();
      const baseCard = {
        fromAgentId: agent.id,
        toAgentId: newAgentId,
        fromModel,
        toModel: launchProvider,
        reason: "fresh" as const,
        preservedSubagents: preservedSummaryCards,
        handoffCount: currentCount + 1,
        ...(oldAgent.workspaceId ? { workspaceId: oldAgent.workspaceId } : {}),
        at: nowIso,
      };

      if (typeof handle.timeline?.append === "function") {
        await handle.timeline
          .append({
            type: "plugin",
            id: `paseo-team-fresh-relay-from-${agent.id}-${newAgentId}`,
            kind: COORDINATOR_HANDOFF_TIMELINE_KIND,
            version: 1,
            data: { ...baseCard, direction: "from" },
          })
          .catch(() => {});
      }
      if (typeof createdHandle.timeline?.append === "function") {
        await createdHandle.timeline
          .append({
            type: "plugin",
            id: `paseo-team-fresh-relay-to-${agent.id}-${newAgentId}`,
            kind: COORDINATOR_HANDOFF_TIMELINE_KIND,
            version: 1,
            data: { ...baseCard, direction: "to" },
          })
          .catch(() => {});
      }

      const takeoverPrompt = buildFreshCoordinatorTakeoverPrompt({
        fromAgentId: agent.id,
        modelLabel: fromModel,
        checklist,
        preservedSubagents,
        inFlightSubagentIds,
        targetProvider: targetProviderId,
      });
      await createdHandle.send(takeoverPrompt);
      this.emitStateChange();
      return true;
    } catch (err) {
      console.error(
        `[paseo-team] fresh coordinator relay completion failed (${treeKey}):`,
        err,
      );
      return true;
    } finally {
      this.inFlightHandoffs.delete(agent.id);
    }
  }

  /**
   * Public RPC entrypoint for user intervention on a waiting/exhausted coordinator.
   */
  async controlRecovery(
    paseo: PaseoApi,
    input: {
      agentId: string;
      action: "cancel" | "resume_now" | "handoff_now";
      language?: UiLanguage;
    },
  ): Promise<{ ok: boolean; newAgentId?: string; message: string }> {
    const zh = input.language === "zh";
    if (input.action === "cancel") {
      this.clearWaitTimer(input.agentId, true);
      return {
        ok: true,
        message: zh
          ? "已取消等待重置，不会自动发送继续消息。"
          : "Cancelled quota reset wait.",
      };
    }

    if (input.action === "handoff_now") {
      this.clearWaitTimer(input.agentId, true);
      const snap = (
        await paseo.agents
          .ref(input.agentId)
          .refresh()
          .catch(() => null)
      )?.agent as
        | {
            id: string;
            workspaceId?: string | null;
            parentAgentId?: string | null;
            cwd?: string;
            provider: string;
            model?: string | null;
            title?: string | null;
            labels?: Record<string, string>;
            metadata?: Record<string, unknown>;
          }
        | undefined;
      const snapParentId = extractParentAgentId(snap);
      if (snap && snapParentId) {
        const treeKey = await this.resolveTreeKey(
          {
            id: snap.id,
            parentAgentId: snapParentId,
            labels: snap.labels,
            metadata: snap.metadata,
          },
          paseo,
        );
        return this.withTreeLock(treeKey, async () => {
          const labels = snap.labels ?? {};
          const subRole = inferTeamRole({ labels, title: snap.title });
          if (!subRole) {
            throw new Error(
              zh
                ? "无法识别该子会话的角色。"
                : "Could not determine subagent role for handoff.",
            );
          }
          const failoverCfg = this.readFailoverConfig();
          const usageResponse = await this.safeListUsage(paseo);
          const liveMap = await fetchLiveAgentMap(paseo);
          if (isSeparateTree(liveMap, snap.id)) {
            throw new Error(
              zh
                ? "该会话不是此团队的子代理。"
                : "This session is not a subagent of this team.",
            );
          }
          const activeCoordId =
            (await this.resolveActiveCoordinatorTarget(
              paseo,
              snapParentId,
              liveMap,
            )) ?? snapParentId;
          const activeCoordSnap = (
            await paseo.agents
              .ref(activeCoordId)
              .refresh()
              .catch(() => null)
          )?.agent as
            | {
                id: string;
                provider?: string;
                status?: string;
                archivedAt?: string | null;
                metadata?: Record<string, unknown>;
              }
            | undefined;
          const primary = this.resolveSubagentSpec({
            cwd: snap.cwd ?? "",
            memberMetadata: snap.metadata,
            role: subRole,
            slotRaw: labels[TEAM_SLOT_LABEL_KEY],
            coordinatorMetadata: activeCoordSnap?.metadata,
          });
          const swapped = await this.tryHandoffSubagent({
            paseo,
            oldAgent: snap,
            subRole,
            labels,
            activeCoordId,
            activeCoordSnap,
            primary,
            reason: "manual",
            failoverCfg,
            usageResponse,
            lang: input.language ?? (zh ? "zh" : "en"),
            allowOverMax: true,
          });
          if (!swapped.ok) {
            throw new Error(swapped.reason);
          }
          return {
            ok: true,
            newAgentId: swapped.toAgentId,
            message: zh
              ? `子会话已切换至备用模型 ${swapped.toModel}。`
              : `Subagent switched to backup model ${swapped.toModel}.`,
          };
        });
      }
      const res = await this.manualHandoff(paseo, {
        agentId: input.agentId,
        language: input.language,
      });
      return {
        ok: true,
        newAgentId: res.toAgentId,
        message: res.message,
      };
    }

    // resume_now
    const handle = paseo.agents.ref(input.agentId);
    const snapshot = (await handle.refresh())?.agent;
    const successor = this.getHandedOffTarget(
      input.agentId,
      snapshot?.metadata,
    );
    if (successor) {
      return {
        ok: false,
        message: zh
          ? `此会话已交接给 ${successor}。`
          : `This session has handed off to ${successor}.`,
      };
    }
    const wait = this.waitStates.get(input.agentId);
    const prompt = wait?.continuePrompt || DEFAULT_CONTINUE_PROMPT;
    this.clearWaitTimer(input.agentId, true);
    await handle.send(prompt);
    return {
      ok: true,
      message: zh
        ? "已立即向原主控发送继续指令。"
        : "Sent continuation prompt to coordinator.",
    };
  }

  private async tryHandoffCoordinator(options: {
    paseo: PaseoApi;
    agentId: string;
    reason: "quota" | "overload" | "manual";
    reasonDetail?: string;
    targetModelOverride?: string;
    failoverCfg: CoordinatorFailoverConfigDto;
    usageResponse: unknown;
    lang?: UiLanguage;
    allowOverMax?: boolean;
  }): Promise<
    | {
        ok: true;
        toAgentId: string;
        toModel: string;
        preservedSubagentCount: number;
        lang: UiLanguage;
      }
    | { ok: false; reason: string }
  > {
    const {
      paseo,
      agentId,
      reason,
      reasonDetail,
      targetModelOverride,
      failoverCfg,
      usageResponse,
      allowOverMax = false,
    } = options;

    if (this.inFlightHandoffs.has(agentId)) {
      return {
        ok: false,
        reason: "Handoff already in progress for this coordinator.",
      };
    }
    this.inFlightHandoffs.add(agentId);

    try {
      const handle = paseo.agents.ref(agentId);
      const refreshed = await handle.refresh().catch(() => null);
      const oldAgent = refreshed?.agent as
        | {
            id: string;
            workspaceId?: string | null;
            parentAgentId?: string | null;
            cwd?: string;
            provider: string;
            model?: string | null;
            title?: string | null;
            status?: string;
            archivedAt?: string | null;
            labels?: Record<string, string> | null;
            metadata?: Record<string, unknown>;
            currentModeId?: string | null;
          }
        | undefined;
      if (!oldAgent || !oldAgent.cwd) {
        return {
          ok: false,
          reason: "Coordinator session could not be loaded.",
        };
      }
      if (extractParentAgentId(oldAgent)) {
        return {
          ok: false,
          reason:
            "Only the top-level coordinator can be handed off; subagents stay intact.",
        };
      }
      if (this.isHandedOff(agentId, oldAgent.metadata)) {
        return {
          ok: false,
          reason:
            "This coordinator has already handed off to a backup session.",
        };
      }

      const oldMeta = asMetadataRecord(oldAgent.metadata);
      const currentCount =
        typeof oldMeta[TEAM_HANDOFF_COUNT_METADATA_KEY] === "number"
          ? (oldMeta[TEAM_HANDOFF_COUNT_METADATA_KEY] as number)
          : 0;
      const maxHandoffs = failoverCfg.maxHandoffs ?? DEFAULT_MAX_HANDOFFS;
      if (!allowOverMax && currentCount >= maxHandoffs) {
        return {
          ok: false,
          reason: `Reached max automatic handoffs (${maxHandoffs}) for this task.`,
        };
      }

      const lang =
        options.lang ?? detectPromptLanguage(oldAgent.title ?? "", "en");
      const { providers } = await readProviderCatalog(paseo, oldAgent.cwd);

      // Select eligible cross-provider fallback candidate
      let selectedSpec: RoleModelSpecDto | null = null;
      if (targetModelOverride?.trim()) {
        const trimmed = targetModelOverride.trim();
        const prov = trimmed.split("/")[0] ?? trimmed;
        const cat = providers.find((p) => p.provider === prov && p.ready);
        if (!cat) {
          return {
            ok: false,
            reason:
              lang === "zh"
                ? `目标模型提供商「${prov}」当前不可用。`
                : `Target provider "${prov}" is not ready.`,
          };
        }
        selectedSpec = { model: trimmed };
      } else {
        for (const candidate of failoverCfg.fallbacks) {
          const candProvider = candidate.model.split("/")[0] ?? "";
          if (!candProvider || candProvider === oldAgent.provider) continue;
          const cat = providers.find(
            (p) => p.provider === candProvider && p.ready,
          );
          if (!cat) continue;
          const check = isFallbackProviderEligible({
            providerId: candProvider,
            usageResponse,
            cooldownUntilMs: this.providerCooldownUntil.get(candProvider),
            nowMs: this.now(),
          });
          if (!check.eligible) continue;
          selectedSpec = candidate;
          break;
        }
      }

      if (!selectedSpec) {
        return {
          ok: false,
          reason:
            lang === "zh"
              ? "没有可用的跨 Provider 备用主控模型（请在「团队 → 配置」添加，或备用模型均在冷却/限额中）。"
              : "No eligible cross-provider backup coordinator model available.",
        };
      }

      this.clearWaitTimer(agentId, false);
      this.setRecoveryState(agentId, {
        agentId,
        role: "coordinator",
        phase: "handing_off",
        strategy: failoverCfg.strategy,
        reason: reasonDetail ?? reason,
        targetModel: selectedSpec.model,
        handoffCount: currentCount + 1,
        updatedAt: new Date(this.now()).toISOString(),
      });

      // Collect existing subagents across the entire handoff lineage (DO NOT recreate them!)
      const liveMap = await fetchLiveAgentMap(paseo);
      const handoffGroupId =
        typeof oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] === "string" &&
        (oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
          ? (oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
          : agentId;

      const subagentRecords = this.collectPreservedSubagents(
        liveMap,
        agentId,
        handoffGroupId,
      );

      const preservedSubagents: HandoffSubagentBrief[] = [];
      const preservedSummaryCards: CoordinatorHandoffTimelineDataDto["preservedSubagents"] =
        [];
      const inFlightSubagentIds: string[] = [];

      for (const sub of subagentRecords) {
        const role =
          inferTeamRole({ labels: sub.labels, title: sub.title }) ?? "subagent";
        const isInFlight =
          sub.status === "running" ||
          sub.status === "initializing" ||
          sub.status === "awaiting_permission";
        if (isInFlight) {
          inFlightSubagentIds.push(sub.id);
        }
        let lastSummary: string | undefined;
        if (!isInFlight) {
          const subPage = (await paseo.agents
            .ref(sub.id)
            .timeline?.refetch?.({
              direction: "tail",
              limit: 6,
              wholeTurns: true,
            })
            .catch(() => null)) as TimelinePageLike | null;
          const extracted = extractLatestAssistantSummary(
            subPage,
            MAX_SUBAGENT_SUMMARY_CHARS,
          );
          if (extracted) lastSummary = extracted;
        }
        const badge = sub.model ? `${sub.provider}/${sub.model}` : sub.provider;
        const scopeLabel =
          sub.scopeLabel ||
          sub.labels[TEAM_SCOPE_LABEL_KEY]?.trim() ||
          undefined;
        preservedSubagents.push({
          agentId: sub.id,
          ...(sub.workspaceId && sub.workspaceId !== oldAgent.workspaceId
            ? { workspaceId: sub.workspaceId }
            : {}),
          role,
          modelBadge: badge,
          status: sub.status,
          title: sub.title || role,
          ...(scopeLabel ? { scopeLabel } : {}),
          ...(lastSummary ? { lastSummary } : {}),
        });
        preservedSummaryCards.push({
          agentId: sub.id,
          role,
          status: sub.status,
          title: sub.title || role,
        });
      }

      // Extract bounded, redacted transcript from previous coordinator
      const coordPage = (await handle.timeline
        ?.refetch?.({ direction: "tail", limit: 30 })
        .catch(() => null)) as TimelinePageLike | null;
      const { goal, excerpts } = extractTranscriptContext(
        coordPage,
        oldAgent.title ?? "",
      );

      const fromModel = formatModelLabel(oldAgent);
      const launch = resolveCoordinatorLaunchConfig({
        spec: selectedSpec,
        catalog: providers,
        // Keep the permission level the user granted the old coordinator.
        inheritUnattended: UNATTENDED_MODE_IDS.has(
          oldAgent.currentModeId ?? "",
        ),
      });

      const handoffPrompt = buildCoordinatorHandoffPrompt({
        fromAgentId: agentId,
        fromModel,
        reason,
        reasonDetail: reasonDetail
          ? truncateClean(reasonDetail, 180)
          : undefined,
        goal,
        recentTranscript: excerpts,
        preservedSubagents,
        inFlightSubagentIds,
        targetProvider: launch.provider,
      });

      const newMetadata: Record<string, unknown> = {
        [TEAM_ENABLED_METADATA_KEY]: true,
        [TEAM_HANDOFF_GROUP_METADATA_KEY]: handoffGroupId,
        [TEAM_HANDOFF_FROM_METADATA_KEY]: agentId,
        [TEAM_HANDOFF_COUNT_METADATA_KEY]: currentCount + 1,
        [TEAM_HANDOFF_REASON_METADATA_KEY]: reason,
        ...(inFlightSubagentIds.length > 0
          ? { "paseo-team.pendingBridgeIds": inFlightSubagentIds }
          : {}),
      };
      if (oldMeta[TEAM_DIRECTIVES_METADATA_KEY] !== undefined) {
        newMetadata[TEAM_DIRECTIVES_METADATA_KEY] =
          oldMeta[TEAM_DIRECTIVES_METADATA_KEY];
      }

      const newTitle = oldAgent.title?.trim() || goal;

      // Create sibling Agent tab in the SAME workspace (NO `parent`, NEVER archive old coordinator!)
      const createPayload = {
        config: {
          provider: launch.provider,
          ...(launch.modeId ? { modeId: launch.modeId } : {}),
          ...(launch.thinkingOptionId
            ? { thinkingOptionId: launch.thinkingOptionId }
            : {}),
        },
        title: newTitle,
        metadata: newMetadata as Record<string, never>,
      };

      const createdHandle =
        oldAgent.workspaceId && typeof paseo.workspaces?.ref === "function"
          ? await paseo.workspaces
              .ref(oldAgent.workspaceId)
              .agents.create(createPayload)
          : await paseo.agents.create({
              ...createPayload,
              cwd: oldAgent.cwd,
            });

      const newAgentId = createdHandle.id;
      // Plugin-managed recovery consults this marker before resuming a coordinator.
      const retirement = {
        [TEAM_HANDOFF_GROUP_METADATA_KEY]: handoffGroupId,
        [TEAM_HANDOFF_TO_METADATA_KEY]: newAgentId,
        [TEAM_HANDOFF_REASON_METADATA_KEY]: reason,
      };
      try {
        await handle.setMetadata(retirement);
      } catch (error) {
        // An RPC can lose its reply after applying the write. Only discard a
        // standby when the old session confirms it still owns the team.
        const previous = (await handle.refresh().catch(() => null))?.agent;
        if (previous?.metadata?.[TEAM_HANDOFF_TO_METADATA_KEY] !== newAgentId) {
          if (previous) await createdHandle.archive();
          throw error;
        }
      }
      this.handedOffTo.set(agentId, newAgentId);
      for (const childId of inFlightSubagentIds) {
        this.pendingBridgeChildren.set(childId, handoffGroupId);
      }

      // If the old coordinator was actively mid-turn (e.g. manual handoff button),
      // reload its session via the public SDK so the running turn stops immediately
      // and `paseo_team_dispatch` is stripped on reopen; skip when already idle/error.
      if (
        (oldAgent.status === "running" ||
          oldAgent.status === "initializing" ||
          oldAgent.status === "awaiting_permission") &&
        typeof (handle as { reload?: () => Promise<unknown> }).reload ===
          "function"
      ) {
        await (handle as { reload: () => Promise<unknown> })
          .reload()
          .catch(() => {});
      }

      const nowIso = new Date(this.now()).toISOString();
      const cardData: CoordinatorHandoffTimelineDataDto = {
        direction: "from",
        fromAgentId: agentId,
        toAgentId: newAgentId,
        fromModel,
        toModel: launch.provider,
        reason,
        ...(reasonDetail
          ? { reasonDetail: truncateClean(reasonDetail, 160) }
          : {}),
        preservedSubagents: preservedSummaryCards,
        handoffCount: currentCount + 1,
        ...(oldAgent.workspaceId ? { workspaceId: oldAgent.workspaceId } : {}),
        at: nowIso,
      };

      if (typeof handle.timeline?.append === "function") {
        await handle.timeline
          .append({
            type: "plugin",
            id: `paseo-team-handoff-${agentId}-${newAgentId}`,
            kind: COORDINATOR_HANDOFF_TIMELINE_KIND,
            version: 1,
            data: cardData,
          })
          .catch(() => {});
      }

      this.setRecoveryState(agentId, {
        agentId,
        role: "coordinator",
        phase: "handed_off",
        strategy: failoverCfg.strategy,
        reason: reasonDetail ?? reason,
        targetAgentId: newAgentId,
        targetModel: launch.provider,
        handoffCount: currentCount + 1,
        updatedAt: nowIso,
      });

      try {
        await createdHandle.send(handoffPrompt);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const reason = `Handoff to ${newAgentId} committed, but startup was not confirmed: ${detail}`;
        console.error("[paseo-team]", reason);
        return { ok: false, reason };
      }

      return {
        ok: true,
        toAgentId: newAgentId,
        toModel: launch.provider,
        preservedSubagentCount: preservedSubagents.length,
        lang,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[paseo-team] coordinator handoff failed:", err);
      this.setRecoveryState(agentId, null);
      return { ok: false, reason: msg };
    } finally {
      this.inFlightHandoffs.delete(agentId);
    }
  }

  private armWaitForReset(options: {
    paseo: PaseoApi;
    agentId: string;
    role: AgentRoleDto;
    treeKey: string;
    provider: string;
    strategy: CoordinatorFailoverConfigDto["strategy"];
    reason: string;
    resetsAt: string | null;
    usedPct: number | null;
    exhaustedWindowIds: string[];
    hasNoUsageSource: boolean;
    lastUserMessageAt: string | null;
    noticeId: string | null;
    continuePrompt: string;
  }): void {
    this.clearWaitTimer(options.agentId, false);
    const nowMs = this.now();
    const delayMs = computeResetDelayMs({
      resetsAt: options.resetsAt,
      nowMs,
      jitterRatio: this.random(),
      graceMs: this.resetGraceMs,
      fallbackIntervalMs: this.fallbackCheckIntervalMs,
    });
    const nextCheckAt = new Date(nowMs + delayMs).toISOString();
    const resetMs = options.resetsAt
      ? Date.parse(options.resetsAt)
      : Number.NaN;

    const publicState: CoordinatorRecoveryStateDto = {
      agentId: options.agentId,
      role: options.role,
      phase: "waiting_reset",
      strategy: options.strategy,
      reason: truncateClean(options.reason, 180),
      resetsAt: options.resetsAt,
      nextCheckAt,
      usedPct: options.usedPct,
      updatedAt: new Date(nowMs).toISOString(),
    };

    const runtime: WaitRuntimeState = {
      agentId: options.agentId,
      role: options.role,
      treeKey: options.treeKey,
      provider: options.provider,
      generation: 1,
      activityVersion: 0,
      lastUserMessageAt: options.lastUserMessageAt,
      handledNoticeId: options.noticeId,
      exhaustedWindowIds: [...options.exhaustedWindowIds],
      hasNoUsageSource: options.hasNoUsageSource,
      knownResetMs: Number.isFinite(resetMs) ? resetMs : null,
      timer: null,
      continuePrompt: options.continuePrompt,
      publicState,
    };
    this.waitStates.set(options.agentId, runtime);
    this.setRecoveryState(options.agentId, publicState);
    this.scheduleWaitCheck(options.paseo, runtime, delayMs);
  }

  private scheduleWaitCheck(
    paseo: PaseoApi,
    runtime: WaitRuntimeState,
    delayMs: number,
  ): void {
    if (this.disposed) return;
    if (runtime.timer) clearTimeout(runtime.timer);
    const generation = runtime.generation;
    runtime.publicState = {
      ...runtime.publicState,
      nextCheckAt: new Date(this.now() + delayMs).toISOString(),
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.setRecoveryState(runtime.agentId, runtime.publicState);

    const timer = setTimeout(() => {
      runtime.timer = null;
      void this.runWaitCheck(paseo, runtime.agentId, generation).catch(() => {
        const cur = this.waitStates.get(runtime.agentId);
        if (!cur || cur.generation !== generation || this.disposed) return;
        this.scheduleWaitCheck(paseo, cur, this.fallbackCheckIntervalMs);
      });
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    runtime.timer = timer;
  }

  private async runWaitCheck(
    paseo: PaseoApi,
    agentId: string,
    generation: number,
  ): Promise<void> {
    const runtime = this.waitStates.get(agentId);
    const isCurrent = () =>
      !this.disposed &&
      this.waitStates.get(agentId) === runtime &&
      runtime?.generation === generation;
    if (!runtime || !isCurrent()) return;

    const activityVersion = runtime.activityVersion;
    runtime.publicState = {
      ...runtime.publicState,
      phase: "checking",
      nextCheckAt: null,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.setRecoveryState(agentId, runtime.publicState);

    const handle = paseo.agents.ref(agentId);
    const snap = (await handle.refresh().catch(() => null))?.agent as
      | (AgentSnapshotLike & {
          archivedAt?: string | null;
          metadata?: Record<string, unknown>;
        })
      | undefined;
    if (!isCurrent()) return;

    if (
      !snap ||
      snap.status === "closed" ||
      snap.archivedAt ||
      this.isHandedOff(agentId, snap.metadata)
    ) {
      this.clearWaitTimer(agentId, true);
      return;
    }

    if (
      snap.activeTurn ||
      snap.status === "running" ||
      snap.status === "initializing" ||
      (Array.isArray(snap.pendingPermissions) &&
        snap.pendingPermissions.length > 0) ||
      (snap.lastUserMessageAt ?? null) !== runtime.lastUserMessageAt
    ) {
      // User already interacted or a new turn started — cancel auto-resume safely.
      this.clearWaitTimer(agentId, true);
      return;
    }

    const usageResponse = await this.safeListUsage(paseo);
    if (!isCurrent()) return;

    const nowMs = this.now();
    const assessment = assessProviderUsage({
      usageResponse,
      providerId: runtime.provider,
      nowMs,
      requiredWindowIds: runtime.exhaustedWindowIds,
    });

    if (assessment.exhaustedWindowIds.length > 0) {
      runtime.exhaustedWindowIds = [
        ...new Set([
          ...runtime.exhaustedWindowIds,
          ...assessment.exhaustedWindowIds,
        ]),
      ];
    }

    const canResume =
      assessment.state === "ready" ||
      (assessment.state === "no_source" &&
        runtime.knownResetMs !== null &&
        nowMs >= runtime.knownResetMs);

    if (!canResume) {
      const nextResetAt =
        assessment.resetsAt ?? runtime.publicState.resetsAt ?? null;
      const nextDelay = computeResetDelayMs({
        resetsAt: nextResetAt,
        nowMs,
        jitterRatio: this.random(),
        graceMs: this.resetGraceMs,
        fallbackIntervalMs: this.fallbackCheckIntervalMs,
      });
      runtime.publicState = {
        ...runtime.publicState,
        phase: "waiting_reset",
        reason: assessment.reason,
        resetsAt: nextResetAt,
        usedPct: assessment.usedPct ?? runtime.publicState.usedPct ?? null,
        updatedAt: new Date(nowMs).toISOString(),
      };
      this.scheduleWaitCheck(paseo, runtime, nextDelay);
      return;
    }

    // Child-first guard: if the coordinator is ready to resume under wait_reset,
    // defer if any subagent in the same tree is still waiting_reset or running
    // so subagents recover first and naturally wake the coordinator when done.
    if (runtime.role === "coordinator") {
      const hasWaitingSubagent = [...this.waitStates.values()].some(
        (other) =>
          other.agentId !== agentId &&
          other.treeKey === runtime.treeKey &&
          other.role !== "coordinator",
      );
      if (hasWaitingSubagent) {
        runtime.publicState = {
          ...runtime.publicState,
          phase: "waiting_reset",
          reason: "Waiting for paused subagent(s) in this team to resume first",
          updatedAt: new Date(this.now()).toISOString(),
        };
        this.scheduleWaitCheck(
          paseo,
          runtime,
          Math.min(this.fallbackCheckIntervalMs, 30_000),
        );
        return;
      }
    }

    // Final anti-race snapshot refresh immediately before sending continuation.
    const finalSnap = (await handle.refresh().catch(() => null))?.agent as
      | (AgentSnapshotLike & {
          archivedAt?: string | null;
          metadata?: Record<string, unknown>;
        })
      | undefined;
    if (
      !isCurrent() ||
      runtime.activityVersion !== activityVersion ||
      !finalSnap ||
      finalSnap.status === "closed" ||
      finalSnap.archivedAt ||
      this.isHandedOff(agentId, finalSnap.metadata) ||
      finalSnap.activeTurn ||
      finalSnap.status === "running" ||
      finalSnap.status === "initializing" ||
      (Array.isArray(finalSnap.pendingPermissions) &&
        finalSnap.pendingPermissions.length > 0) ||
      (finalSnap.lastUserMessageAt ?? null) !== runtime.lastUserMessageAt
    ) {
      this.clearWaitTimer(agentId, true);
      return;
    }

    // Consume wait state BEFORE awaiting send so a single interruption never fires twice.
    const continuePrompt = runtime.continuePrompt;
    if (runtime.handledNoticeId) {
      this.handledNotices.set(agentId, runtime.handledNoticeId);
    }
    this.clearWaitTimer(agentId, false);
    this.setRecoveryState(agentId, {
      ...runtime.publicState,
      phase: "resuming",
      nextCheckAt: null,
      updatedAt: new Date(this.now()).toISOString(),
    });

    try {
      await handle.send(continuePrompt);
    } catch (err) {
      console.error("[paseo-team] auto-resume send failed:", err);
    } finally {
      if (this.recoverySnapshots.get(agentId)?.phase === "resuming") {
        this.setRecoveryState(agentId, null);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const state of this.waitStates.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    for (const timer of this.batchFlushTimers.values()) {
      clearTimeout(timer);
    }
    for (const timer of this.deliveryRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.waitStates.clear();
    this.batchFlushTimers.clear();
    this.deliveryRetryTimers.clear();
    this.recoverySnapshots.clear();
    this.inFlightHandoffs.clear();
    this.pendingFreshRelays.clear();
    this.pendingAutoCompacts.clear();
    this.autoCompactTrackers.clear();
    this.providerCompactSupport.clear();
    this.lastObservedContextUsage.clear();
    this.lastHandledCompactionKey.clear();
    this.pendingDeliveryContextRefreshes.clear();
    this.handedOffTo.clear();
    this.pendingBridgeChildren.clear();
    this.providerCooldownUntil.clear();
    this.handledNotices.clear();
    this.treeLocks.clear();
  }
}
