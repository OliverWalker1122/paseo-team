import { createHash } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  COORDINATOR_COMPACT_TIMELINE_KIND,
  type CoordinatorCompactTimelineDataDto,
} from "../shared/contracts.ts";
import {
  type CoordinatorAutoCompactScope,
  loadConfig,
  normalizeCoordinatorAutoCompactScope,
  normalizeCoordinatorAutoCompactTokens,
} from "./config-store.ts";
import type { DeliveryOutboxStore } from "./delivery.ts";
import {
  AUTO_COMPACT_INEFFECTIVE_GROWTH_TOKENS,
  AUTO_COMPACT_KNOWN_PROVIDERS,
  AUTO_COMPACT_MESSAGE_ID_PREFIX,
  AUTO_COMPACT_MIN_INTERVAL_MS,
  AUTO_COMPACT_NATIVE_YIELD_RATIO,
  AUTO_COMPACT_PENDING_TTL_MS,
  AUTO_COMPACT_RETRY_BACKOFF_MS,
  COMPACTION_DROP_MAX_RATIO,
  COMPACTION_DROP_MIN_DELTA_TOKENS,
  COMPACTION_DROP_MIN_PREV_TOKENS,
  isCompactionMeterRefreshPending,
  isCompactSlashCommand,
  readSnapshotSessionId,
} from "./failover-helpers.ts";
import {
  fetchLiveAgentMap,
  hasActiveTurn,
  inferTeamRole,
  type LiveAgentRecord,
  resolveConversationDirectives,
  resolveTeamGuideForCwd,
  type RosterSnapshot,
} from "./handlers.ts";
import {
  buildPostCompactTeamRefreshNote,
  type HandoffSubagentBrief,
} from "./prompts.ts";
import type {
  AgentSnapshotLike,
  TimelineEntryLike,
  TimelinePageLike,
} from "./quota.ts";
import { normalizeProviderId } from "./tool-names.ts";

export interface PendingAutoCompactState {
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

export interface PendingDeliveryContextRefreshState {
  treeKey: string;
  fallbackNote: string;
  fallbackRosterSnapshot?: RosterSnapshot;
  systemNoteConsumed: boolean;
  reloadSucceeded: boolean;
  reloadSkippedBusy?: boolean;
}

export interface CoordinatorCompactionHost {
  readonly outbox: DeliveryOutboxStore;
  now(): number;
  isDisposed(): boolean;
  resolveBackgroundPaseo(fallback: PaseoApi): PaseoApi;
  isInFlightHandoff(agentId: string): boolean;
  isFreshRelayPending(agentId: string): boolean;
  isProviderInCooldown(providerId: string | undefined): boolean;
  clearProviderCooldown(providerId: string | undefined): void;
  recordSeenRoster(coordinatorId: string, snapshot: RosterSnapshot): void;
  collectPreservedSubagents(
    liveMap: Map<string, LiveAgentRecord>,
    agentId: string,
    handoffGroupId: string,
  ): LiveAgentRecord[];
  flushPendingDeliveries(paseo: PaseoApi, targetId?: string): Promise<void>;
}

export type CoordinatorSnapshotForCompact = AgentSnapshotLike & {
  workspaceId?: string | null;
  cwd?: string;
  model?: string | null;
  title?: string | null;
  archivedAt?: string | null;
  metadata?: Record<string, unknown>;
  background?: boolean;
  runtimeInfo?: { sessionId?: string | null } | null;
  persistence?: { sessionId?: string | null } | null;
};

/**
 * Governs coordinator auto-compaction (`/compact`), native/manual compaction
 * detection, session reload barriers, and post-compact Team context refresh.
 */
export class CoordinatorCompactionController {
  private readonly host: CoordinatorCompactionHost;
  private readonly pendingAutoCompacts = new Map<
    string,
    PendingAutoCompactState
  >();
  private readonly pendingCompactTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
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

  constructor(host: CoordinatorCompactionHost) {
    this.host = host;
  }

  hasPendingAutoCompact(agentId: string): boolean {
    return this.pendingAutoCompacts.has(agentId);
  }

  getPendingDeliveryRefresh(
    agentId: string,
  ): PendingDeliveryContextRefreshState | undefined {
    return this.pendingDeliveryContextRefreshes.get(agentId);
  }

  hasPendingDeliveryRefresh(agentId: string): boolean {
    return this.pendingDeliveryContextRefreshes.has(agentId);
  }

  deletePendingDeliveryRefreshIfSame(
    agentId: string,
    expected?: PendingDeliveryContextRefreshState,
  ): void {
    if (!expected) {
      this.pendingDeliveryContextRefreshes.delete(agentId);
      return;
    }
    if (this.pendingDeliveryContextRefreshes.get(agentId) === expected) {
      this.pendingDeliveryContextRefreshes.delete(agentId);
    }
  }

  consumePostCompactSystemNote(agentId: string): string | null {
    const pending = this.pendingDeliveryContextRefreshes.get(agentId);
    if (!pending || pending.systemNoteConsumed) return null;
    pending.systemNoteConsumed = true;
    return pending.fallbackNote;
  }

  clearPendingAutoCompact(agentId: string): void {
    this.pendingAutoCompacts.delete(agentId);
    const timer = this.pendingCompactTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.pendingCompactTimers.delete(agentId);
    }
  }

  isCoordinatorCompacting(coordId: string): boolean {
    const pending = this.pendingAutoCompacts.get(coordId);
    if (!pending) return false;
    if (this.host.now() - pending.startedAt > AUTO_COMPACT_PENDING_TTL_MS) {
      this.clearPendingAutoCompact(coordId);
      return false;
    }
    return true;
  }

  private armPendingAutoCompactTimeout(
    agentId: string,
    pending: PendingAutoCompactState,
    paseo: PaseoApi,
  ): void {
    const existing = this.pendingCompactTimers.get(agentId);
    if (existing) clearTimeout(existing);
    const bgPaseo = this.host.resolveBackgroundPaseo(paseo);
    const timer = setTimeout(() => {
      this.pendingCompactTimers.delete(agentId);
      if (this.host.isDisposed()) return;
      if (this.pendingAutoCompacts.get(agentId) !== pending) return;
      this.pendingAutoCompacts.delete(agentId);
      void this.host.flushPendingDeliveries(bgPaseo, agentId).catch(() => {});
    }, AUTO_COMPACT_PENDING_TTL_MS + 1_000);
    if (typeof timer.unref === "function") timer.unref();
    this.pendingCompactTimers.set(agentId, timer);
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
        if (!entryTurnId || !turnId || entryTurnId === turnId) {
          return true;
        }
        continue;
      }
      if (sawCurrentUserMessage) {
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

  async buildPostCompactRefreshContextLocked(options: {
    agentId: string;
    snapshot: {
      cwd?: string;
      provider?: string;
      title?: string | null;
      metadata?: Record<string, unknown>;
    };
    paseo: PaseoApi;
    treeKey: string;
  }): Promise<{
    teamName?: string;
    rosterSnapshot?: RosterSnapshot;
    preservedSubagents: HandoffSubagentBrief[];
    refreshNote: string;
  }> {
    const { agentId, snapshot, paseo, treeKey } = options;
    let teamName: string | undefined;
    let rosterLines: string[] | undefined;
    let rosterSnapshot: RosterSnapshot | undefined;
    let userConstraints: string[] | undefined;

    if (snapshot.cwd?.trim()) {
      try {
        const directives = resolveConversationDirectives(
          snapshot.metadata,
          snapshot.title,
        );
        const { config } = loadConfig();
        const validOverride =
          directives.teamOverride &&
          Object.hasOwn(config.teams, directives.teamOverride)
            ? directives.teamOverride
            : undefined;
        const resolved = await resolveTeamGuideForCwd(paseo, snapshot.cwd, {
          ...directives,
          teamOverride: validOverride,
          provider: snapshot.provider,
          includeLiveQuotaStatus: false,
        });
        teamName = resolved.teamName;
        rosterLines = resolved.rosterLines;
        rosterSnapshot = resolved.rosterSnapshot;
        userConstraints = resolved.userConstraints;
      } catch {
        // Keep core coordinator boundaries & tool signatures even if preset resolution fails.
      }
    }

    const liveMap = await fetchLiveAgentMap(paseo);
    const preserved = this.host
      .collectPreservedSubagents(liveMap, agentId, treeKey)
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
      ...(rosterSnapshot ? { rosterSnapshot } : {}),
      preservedSubagents,
      refreshNote,
    };
  }

  async resolvePendingDeliveryRefreshNoteLocked(
    paseo: PaseoApi,
    coordId: string,
    liveSnap?: {
      cwd?: string;
      provider?: string;
      title?: string | null;
      metadata?: Record<string, unknown>;
    } | null,
  ): Promise<{ note: string; rosterSnapshot?: RosterSnapshot } | null> {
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
      if (!snap) {
        return {
          note: pending.fallbackNote,
          ...(pending.fallbackRosterSnapshot
            ? { rosterSnapshot: pending.fallbackRosterSnapshot }
            : {}),
        };
      }
      const fresh = await this.buildPostCompactRefreshContextLocked({
        agentId: coordId,
        snapshot: snap,
        paseo,
        treeKey: pending.treeKey,
      });
      return {
        note: fresh.refreshNote,
        ...(fresh.rosterSnapshot
          ? { rosterSnapshot: fresh.rosterSnapshot }
          : {}),
      };
    } catch {
      return {
        note: pending.fallbackNote,
        ...(pending.fallbackRosterSnapshot
          ? { rosterSnapshot: pending.fallbackRosterSnapshot }
          : {}),
      };
    }
  }

  private async reinforceTeamContextAfterCompactionLocked(options: {
    agentId: string;
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    snapshot: CoordinatorSnapshotForCompact;
    paseo: PaseoApi;
    treeKey: string;
    trigger: "auto" | "manual" | "provider";
    preCompactTokens?: number;
    thresholdTokens?: number;
    meterRefreshPending?: boolean;
    compactionId?: string;
  }): Promise<void> {
    const { agentId, handle, snapshot, paseo, treeKey } = options;
    const { teamName, rosterSnapshot, preservedSubagents, refreshNote } =
      await this.buildPostCompactRefreshContextLocked({
        agentId,
        snapshot,
        paseo,
        treeKey,
      });

    const pending: PendingDeliveryContextRefreshState = {
      treeKey,
      fallbackNote: refreshNote,
      ...(rosterSnapshot ? { fallbackRosterSnapshot: rosterSnapshot } : {}),
      systemNoteConsumed: false,
      reloadSucceeded: false,
    };
    this.pendingDeliveryContextRefreshes.set(agentId, pending);

    const reloadFn = (handle as { reload?: () => Promise<unknown> }).reload;
    if (typeof reloadFn === "function") {
      if (hasActiveTurn(snapshot)) {
        pending.reloadSkippedBusy = true;
      } else {
        try {
          await reloadFn.call(handle);
          pending.reloadSucceeded = true;
          if (rosterSnapshot) {
            this.host.recordSeenRoster(agentId, rosterSnapshot);
          }
        } catch (err) {
          pending.systemNoteConsumed = false;
          console.warn(
            `[paseo-team] post-compact reload failed on coordinator ${agentId}:`,
            err,
          );
        }
      }
    }

    if (typeof handle.timeline?.append === "function") {
      const compactKey =
        options.compactionId?.trim() || `${agentId}:${this.host.now()}`;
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
        at: new Date(this.host.now()).toISOString(),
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
    snapshot: CoordinatorSnapshotForCompact;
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

    const nowMs = this.host.now();
    const usedTokens = snapshot.lastUsage?.contextWindowUsedTokens;
    const maxTokens = snapshot.lastUsage?.contextWindowMaxTokens;
    const tracker = this.autoCompactTrackers.get(agentId);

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
      this.host.isInFlightHandoff(agentId) ||
      this.host.isFreshRelayPending(agentId) ||
      this.host.isProviderInCooldown(snapshot.provider) ||
      this.host.outbox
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
      this.armPendingAutoCompactTimeout(agentId, pending, paseo);
      return true;
    } catch (err) {
      this.clearPendingAutoCompact(agentId);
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

  /**
   * Handles pending `/compact` completion, native/manual compaction detection,
   * deferred reload completion, and auto-compact triggering for a coordinator
   * turn. Returns `{ handled: true }` if the turn was fully consumed by
   * compaction (caller should skip quota failover), otherwise returns any
   * fetched `tailPage` for reuse.
   */
  async handleCoordinatorTurnLocked(options: {
    agentId: string;
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    snapshot: CoordinatorSnapshotForCompact;
    outcome: PluginTurnOutcome;
    turnId: string | null;
    paseo: PaseoApi;
    treeKey: string;
  }): Promise<{ handled: boolean; tailPage: TimelinePageLike | null }> {
    const { agentId, handle, snapshot, outcome, turnId, paseo, treeKey } =
      options;

    const pendingCompact = this.pendingAutoCompacts.get(agentId);
    if (pendingCompact) {
      const nowMs = this.host.now();
      try {
        if (nowMs - pendingCompact.startedAt <= AUTO_COMPACT_PENDING_TTL_MS) {
          if (outcome.kind === "completed") {
            this.lastObservedContextUsage.delete(agentId);
            this.autoCompactTrackers.set(agentId, {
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
              agentId,
              handle,
              snapshot,
              paseo,
              treeKey,
              trigger: "auto",
              preCompactTokens: pendingCompact.preCompactTokens,
              thresholdTokens: pendingCompact.thresholdTokens,
              meterRefreshPending,
              compactionId:
                turnId ?? `auto:${agentId}:${pendingCompact.startedAt}`,
            });
            return { handled: true, tailPage: null };
          }
          this.autoCompactTrackers.set(agentId, {
            awaitingPostCompactTurn: false,
            lastCompactAt: nowMs,
            backoffUntil: nowMs + AUTO_COMPACT_RETRY_BACKOFF_MS,
            minRetryTokens:
              pendingCompact.preCompactTokens +
              AUTO_COMPACT_INEFFECTIVE_GROWTH_TOKENS,
          });
        }
      } finally {
        this.clearPendingAutoCompact(agentId);
      }
    }

    const { thresholdTokens: autoCompactThreshold, scope: autoCompactScope } =
      this.readAutoCompactConfig();

    let tailPage: TimelinePageLike | null = null;
    if (outcome.kind !== "completed") {
      return { handled: false, tailPage: null };
    }

    const nowMs = this.host.now();
    const usedTokens = snapshot.lastUsage?.contextWindowUsedTokens;
    const currentProvider = normalizeProviderId(snapshot.provider);
    const currentSessionId = readSnapshotSessionId(snapshot);
    const prevObserved = this.lastObservedContextUsage.get(agentId);
    const switchedSessionOrProvider = Boolean(
      prevObserved &&
      (prevObserved.provider !== currentProvider ||
        (prevObserved.sessionId &&
          currentSessionId &&
          prevObserved.sessionId !== currentSessionId)),
    );
    if (switchedSessionOrProvider) {
      this.autoCompactTrackers.delete(agentId);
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
        this.lastHandledCompactionKey.get(agentId) !== found.key &&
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
        this.lastHandledCompactionKey.set(agentId, timelineCompaction.key);
        this.autoCompactTrackers.set(agentId, {
          awaitingPostCompactTurn: true,
          lastCompactAt: nowMs,
        });
      }
      if (!sharpTokenDrop && (meterRefreshPending || standaloneCompactTurn)) {
        this.lastObservedContextUsage.delete(agentId);
      } else if (
        typeof usedTokens === "number" &&
        Number.isFinite(usedTokens)
      ) {
        this.lastObservedContextUsage.set(agentId, {
          tokens: usedTokens,
          provider: currentProvider,
          sessionId: currentSessionId,
        });
      } else {
        this.lastObservedContextUsage.delete(agentId);
      }
      await this.reinforceTeamContextAfterCompactionLocked({
        agentId,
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
          timelineCompaction?.key ?? turnId ?? `drop:${agentId}:${nowMs}`,
      });
      if (timelineCompaction) {
        return { handled: true, tailPage };
      }
    } else {
      if (
        typeof usedTokens === "number" &&
        Number.isFinite(usedTokens) &&
        usedTokens > 0
      ) {
        this.lastObservedContextUsage.set(agentId, {
          tokens: usedTokens,
          provider: currentProvider,
          sessionId: currentSessionId,
        });
      }
      const pending = this.pendingDeliveryContextRefreshes.get(agentId);
      if (
        pending?.reloadSkippedBusy &&
        !pending.reloadSucceeded &&
        !hasActiveTurn(snapshot)
      ) {
        pending.reloadSkippedBusy = false;
        const reloadFn = (handle as { reload?: () => Promise<unknown> }).reload;
        if (typeof reloadFn === "function") {
          try {
            const refreshedCtx =
              await this.buildPostCompactRefreshContextLocked({
                agentId,
                snapshot,
                paseo,
                treeKey,
              });
            pending.fallbackNote = refreshedCtx.refreshNote;
            if (refreshedCtx.rosterSnapshot) {
              pending.fallbackRosterSnapshot = refreshedCtx.rosterSnapshot;
            }
            await reloadFn.call(handle);
            pending.reloadSucceeded = true;
            if (refreshedCtx.rosterSnapshot) {
              this.host.recordSeenRoster(agentId, refreshedCtx.rosterSnapshot);
            }
          } catch (err) {
            pending.systemNoteConsumed = false;
            console.warn(
              `[paseo-team] deferred post-compact reload failed on coordinator ${agentId}:`,
              err,
            );
          }
        }
      } else if (
        snapshot.lastUsage?.outputTokens !== 0 &&
        pending?.reloadSucceeded &&
        pending.systemNoteConsumed
      ) {
        this.pendingDeliveryContextRefreshes.delete(agentId);
      }
      if (
        snapshot.lastUsage?.outputTokens !== 0 &&
        this.host.isProviderInCooldown(snapshot.provider)
      ) {
        this.host.clearProviderCooldown(snapshot.provider);
      }
    }

    if (autoCompactThreshold > 0) {
      const triggeredCompact =
        await this.maybeTriggerCoordinatorAutoCompactLocked({
          agentId,
          handle,
          snapshot,
          paseo,
          treeKey,
          turnId,
          tailPage,
          thresholdTokens: autoCompactThreshold,
          scope: autoCompactScope,
        });
      if (triggeredCompact) {
        return { handled: true, tailPage };
      }
    }

    return { handled: false, tailPage };
  }

  onAgentClosedOrArchived(agentId: string): void {
    this.clearPendingAutoCompact(agentId);
    this.autoCompactTrackers.delete(agentId);
    this.lastObservedContextUsage.delete(agentId);
    this.lastHandledCompactionKey.delete(agentId);
    this.pendingDeliveryContextRefreshes.delete(agentId);
  }

  dispose(): void {
    for (const timer of this.pendingCompactTimers.values()) clearTimeout(timer);
    this.pendingCompactTimers.clear();
    this.pendingAutoCompacts.clear();
    this.autoCompactTrackers.clear();
    this.lastObservedContextUsage.clear();
    this.lastHandledCompactionKey.clear();
    this.pendingDeliveryContextRefreshes.clear();
  }
}
