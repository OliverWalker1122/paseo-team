import type { PaseoAgent, PaseoApi } from "./paseo-types.ts";
import {
  type AgentRoleDto,
  type BaseRoleModelSpecDto,
  hasTeamSlashPrefix,
  type ProviderCatalogItemDto,
  TEAM_ENABLED_METADATA_KEY,
} from "../shared/contracts.ts";
import type { UiLanguage } from "../shared/i18n.ts";
import {
  hasPendingPostTurnInteraction,
  hasSameTreeParent,
  isTurnActivelyExecuting,
  type LiveAgentRecord,
  resolveModelConfig,
} from "./handlers.ts";
import {
  redactSensitiveText,
  type TimelineEntryLike,
  type TimelinePageLike,
} from "./quota.ts";
import { normalizeProviderId } from "./tool-names.ts";

export const DEFAULT_CONTINUE_PROMPT = "Continue the unfinished task.";
export const AUTO_COMPACT_MESSAGE_ID_PREFIX = "paseo-team:auto-compact:";
export const AUTO_COMPACT_KNOWN_PROVIDERS = new Set([
  "antigravity",
  "claude",
  "codex",
]);
export const AUTO_COMPACT_MIN_INTERVAL_MS = 60_000;
export const AUTO_COMPACT_PENDING_TTL_MS = 5 * 60_000;
export const AUTO_COMPACT_RETRY_BACKOFF_MS = 10 * 60_000;
export const AUTO_COMPACT_INEFFECTIVE_GROWTH_TOKENS = 50_000;
export const AUTO_COMPACT_NATIVE_YIELD_RATIO = 0.85;
export const COMPACTION_DROP_MIN_PREV_TOKENS = 80_000;
export const COMPACTION_DROP_MIN_DELTA_TOKENS = 50_000;
export const COMPACTION_DROP_MAX_RATIO = 0.65;
export const METER_REFRESH_STALE_RATIO = 0.7;

export const MAX_TRANSCRIPT_EXCERPTS = 10;
export const MAX_EXCERPT_CHARS = 700;
export const MAX_SUBAGENT_SUMMARY_CHARS = 600;
export const DEFAULT_PARALLEL_WAIT_TIMEOUT_MS = 30 * 60 * 1_000;
export const DEFAULT_DELIVERY_RETRY_BASE_MS = 3_000;
export const MAX_DELIVERY_RETRY_ATTEMPTS = 5;

// Mode ids that skip every permission prompt (claude / codex / antigravity).
export const UNATTENDED_MODE_IDS = new Set([
  "bypassPermissions",
  "full-access",
]);

export type SubagentQuiescenceState =
  "unknown" | "executing" | "awaiting_interaction" | "quiescent";

export function isCompactSlashCommand(text: string): boolean {
  return /^\/compact(?:\s|$)/i.test(text.trim());
}

export function isCompactionMeterRefreshPending(options: {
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

export function extractSnapshotActiveTurnId(
  snap: { activeTurn?: unknown } | null | undefined,
): string | null {
  if (!snap?.activeTurn || typeof snap.activeTurn !== "object") return null;
  const active = snap.activeTurn as Record<string, unknown>;
  const raw = active.turnId ?? active.id;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export function extractLatestTimelineTurnId(
  page: TimelinePageLike | null | undefined,
): string | null {
  if (!page || !Array.isArray(page.entries)) return null;
  for (let i = page.entries.length - 1; i >= 0; i -= 1) {
    const entry = page.entries[i];
    const tid =
      typeof entry?.turnId === "string" && entry.turnId.trim()
        ? entry.turnId.trim()
        : null;
    if (tid) return tid;
  }
  return null;
}

export function classifySubagentQuiescence(
  snap:
    | {
        rawStatus?: string;
        status?: string;
        activeTurn?: unknown;
        hasPendingInteraction?: boolean;
        hasPendingQuestion?: boolean;
        pendingInteractiveIds?: readonly string[];
        pendingPermissions?: unknown[];
      }
    | null
    | undefined,
): SubagentQuiescenceState {
  if (!snap) return "unknown";
  if (isTurnActivelyExecuting(snap)) return "executing";
  if (hasPendingPostTurnInteraction(snap)) return "awaiting_interaction";
  return "quiescent";
}

export async function refreshAgentSafe(
  paseo: PaseoApi,
  agentId: string,
): Promise<{ ok: true; agent: PaseoAgent | null } | { ok: false }> {
  try {
    const res = await paseo.agents.ref(agentId).refresh();
    if (res === undefined) return { ok: false };
    return { ok: true, agent: res?.agent ?? null };
  } catch {
    return { ok: false };
  }
}

export function readSnapshotSessionId(snapshot: {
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

export function truncateClean(text: string, maxChars: number): string {
  const normalized = redactSensitiveText(text).replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

export function extractGoalFromMessage(text: string): string {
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

export function extractTranscriptContext(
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

export function extractLatestAssistantSummary(
  page: TimelinePageLike | null | undefined,
  maxChars: number,
): string {
  const full = extractLatestAssistantFullText(page);
  return full ? truncateClean(full, maxChars) : "";
}

export function extractLatestAssistantFullText(
  page: TimelinePageLike | null | undefined,
  turnId?: string | null,
): string {
  const entries = page?.entries ?? [];
  const blocks: string[] = [];
  let replyTurn: string | undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const { item, turnId: entryTurn } = entries[i];
    // Skip unrelated turns only while locating the reply. Once found, never
    // cross a turn or tool boundary to pick up intermediate narration.
    if (replyTurn) {
      if (entryTurn && entryTurn !== replyTurn) break;
      if (item?.type === "tool_call" || item?.type === "error") break;
      if (item?.type === "assistant_message" && !entryTurn) break;
    } else if (turnId && entryTurn && turnId !== entryTurn) continue;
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
      if (!text.trim()) continue;
      if (!entryTurn) return text;
      replyTurn = entryTurn;
      blocks.push(text);
    }
    if (
      item?.type === "error" &&
      typeof item.message === "string" &&
      item.message.trim()
    ) {
      return `Error: ${item.message}`;
    }
  }
  return blocks.reverse().join("\n\n");
}

// Latest, not first: reused subagents get new assignments via send_agent_prompt.
export function extractLatestUserPrompt(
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

export function resolveCoordinatorLaunchConfig(options: {
  spec: BaseRoleModelSpecDto;
  catalog: ProviderCatalogItemDto[];
  role?: AgentRoleDto;
  inheritUnattended?: boolean;
}) {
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

  return resolveModelConfig(spec, catEntry, modeId);
}

export function asMetadataRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function formatModelLabel(agent: {
  provider?: string | null;
  model?: string | null;
}): string {
  const provider = agent.provider || "agent";
  if (!agent.model) return provider;
  return agent.model.includes("/") ? agent.model : `${provider}/${agent.model}`;
}

export function buildFreshCoordinatorTitle(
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

export function extractFreshChecklistReply(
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

export function extractParentAgentId(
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
export function isSeparateTree(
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

export function isTeamCoordinatorSnapshot(agent: {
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
