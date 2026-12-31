import { createHash } from "node:crypto";
import type { PaseoAgent, PaseoApi } from "./paseo-types.ts";
import type {
  PluginHookAgent,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import {
  type CoordinatorRecoveryStateDto,
  TEAM_ACTIVE_GROUP_METADATA_KEY,
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_SLOT_LABEL_KEY,
  readTeamGroupId,
} from "../shared/contracts.ts";
import { CoordinatorCompactionController } from "./compaction.ts";
import {
  type BufferedBatchResult,
  type BufferedBatchState,
  DeliveryOutboxStore,
  formatSubagentDeliverySummary,
  resolveDefaultInlineReplyMaxChars,
  type PendingDeliveryContext,
  type PendingDeliveryMemberEntry,
  type PendingDeliveryRecord,
  type StoredRosterSnapshot,
} from "./delivery.ts";
import {
  asMetadataRecord,
  classifySubagentQuiescence,
  DEFAULT_DELIVERY_RETRY_BASE_MS,
  DEFAULT_PARALLEL_WAIT_TIMEOUT_MS,
  extractLatestAssistantFullText,
  extractLatestTimelineTurnId,
  extractParentAgentId,
  extractSnapshotActiveTurnId,
  isSeparateTree,
  isTeamCoordinatorSnapshot,
  MAX_DELIVERY_RETRY_ATTEMPTS,
  refreshAgentSafe,
} from "./failover-helpers.ts";
import { FreshCoordinatorRelayController } from "./fresh-relay.ts";
import {
  collectGroupCoordinatorIds,
  coordinatorCallbackBehavior,
  fetchLiveAgentMap,
  fetchLiveAgentMapOrNull,
  hasActiveTurn,
  hasPendingPostTurnInteraction,
  hasSameTreeParent,
  inferTeamRole,
  isPostTurnInteractivePermission,
  isResumableClosedAgent,
  isTurnActivelyExecuting,
  type LiveAgentRecord,
  resolveCurrentRosterSnapshot,
  type RosterSnapshot,
  sendFromAgent,
  toLiveAgentRecord,
  toStoredRosterSnapshot,
} from "./handlers.ts";
import {
  buildBridgedSubagentResultPrompt,
  buildMergedBatchResultPrompt,
  buildSubagentContextHint,
  buildTeamRosterUpdatedNotice,
} from "./prompts.ts";
import {
  type AgentSnapshotLike,
  FALLBACK_CHECK_INTERVAL_MS,
  isQuotaFailureMessage,
  RESET_GRACE_MS,
  type TimelinePageLike,
} from "./quota.ts";
import { QuotaFailoverController } from "./quota-failover.ts";
import { SubagentNoticeForwarder } from "./subagent-notices.ts";

export interface FailoverManagerOptions {
  backgroundPaseo?: PaseoApi;
  peekLiveAgentMap?: (
    paseo: PaseoApi,
  ) => Map<string, LiveAgentRecord> | null | undefined;
  now?: () => number;
  random?: () => number;
  resetGraceMs?: number;
  fallbackCheckIntervalMs?: number;
  parallelWaitTimeoutMs?: number;
  deliveryRetryBaseMs?: number;
  inlineReplyMaxChars?: number;
  parallelInlineReplyMaxChars?: number;
  configDir?: string;
  onStateChange?: () => void;
}

/**
 * Coordinates cross-provider coordinator handoff, in-flight subagent callback
 * bridging (preserving existing Developer & Reviewer sessions), and fail-closed
 * quota-reset auto-resume.
 */
export class CoordinatorFailoverManager {
  private readonly backgroundPaseo?: PaseoApi;
  private readonly peekLiveAgentMap?: (
    paseo: PaseoApi,
  ) => Map<string, LiveAgentRecord> | null | undefined;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly resetGraceMs: number;
  private readonly fallbackCheckIntervalMs: number;
  private readonly parallelWaitTimeoutMs: number;
  private readonly deliveryRetryBaseMs: number;
  private readonly inlineReplyMaxChars?: number;
  private readonly parallelInlineReplyMaxChars?: number;
  private readonly configDir?: string;
  private readonly onStateChange?: () => void;

  private readonly inFlightHandoffs = new Set<string>();
  private readonly handedOffTo = new Map<string, string>();
  private readonly pendingBridgeChildren = new Map<string, string>();
  private readonly agentLatestTurnEndArrival = new Map<
    string,
    { seq: number; turnId: string | null }
  >();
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
  private readonly notices: SubagentNoticeForwarder;
  private readonly compaction: CoordinatorCompactionController;
  private readonly freshRelay: FreshCoordinatorRelayController;
  private readonly quotaFailover: QuotaFailoverController;
  private recoverOutbox: boolean;
  private disposed = false;

  constructor(options: FailoverManagerOptions = {}) {
    this.backgroundPaseo = options.backgroundPaseo;
    this.peekLiveAgentMap = options.peekLiveAgentMap;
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
    this.parallelInlineReplyMaxChars = options.parallelInlineReplyMaxChars;
    this.configDir = options.configDir;
    this.onStateChange = options.onStateChange;
    this.outbox = new DeliveryOutboxStore({
      configDir: options.configDir,
      now: this.now,
    });
    this.notices = new SubagentNoticeForwarder({
      outbox: this.outbox,
      isDisposed: () => this.disposed,
      getProviderCooldowns: () => this.getProviderCooldowns(),
      resolveCurrentCoordinatorId: (paseo, agentId, existingLiveMap) =>
        this.resolveCurrentCoordinatorId(paseo, agentId, existingLiveMap),
      notifyCoordinator: (
        paseo,
        targetCoordinatorId,
        sourceAgentId,
        prompt,
        messageId,
        coordinatorProviderHint,
      ) =>
        this.notifyCoordinator(
          paseo,
          targetCoordinatorId,
          sourceAgentId,
          prompt,
          messageId,
          coordinatorProviderHint,
        ),
    });
    this.compaction = new CoordinatorCompactionController({
      outbox: this.outbox,
      now: this.now,
      isDisposed: () => this.disposed,
      resolveBackgroundPaseo: (fallback) =>
        this.resolveBackgroundPaseo(fallback),
      isInFlightHandoff: (agentId) => this.inFlightHandoffs.has(agentId),
      isFreshRelayPending: (agentId) => this.freshRelay.isPending(agentId),
      isProviderInCooldown: (providerId) =>
        this.quotaFailover.isProviderInCooldown(providerId),
      clearProviderCooldown: (providerId) =>
        this.quotaFailover.clearProviderCooldown(providerId),
      recordSeenRoster: (coordinatorId, snapshot) =>
        this.recordSeenRoster(coordinatorId, snapshot),
      collectPreservedSubagents: (liveMap, agentId, handoffGroupId) =>
        this.collectPreservedSubagents(liveMap, agentId, handoffGroupId),
      flushPendingDeliveries: (paseo, targetId) =>
        this.flushPendingDeliveries(paseo, targetId),
    });
    this.freshRelay = new FreshCoordinatorRelayController({
      outbox: this.outbox,
      inFlightHandoffs: this.inFlightHandoffs,
      handedOffTo: this.handedOffTo,
      pendingBridgeChildren: this.pendingBridgeChildren,
      now: this.now,
      emitStateChange: () => this.emitStateChange(),
      isHandedOff: (agentId, metadata) => this.isHandedOff(agentId, metadata),
      resolveTreeKey: (agent, paseo) => this.resolveTreeKey(agent, paseo),
      withTreeLock: (treeKey, task) => this.withTreeLock(treeKey, task),
      collectPreservedSubagents: (liveMap, agentId, handoffGroupId) =>
        this.collectPreservedSubagents(liveMap, agentId, handoffGroupId),
    });
    this.quotaFailover = new QuotaFailoverController({
      outbox: this.outbox,
      inFlightHandoffs: this.inFlightHandoffs,
      handedOffTo: this.handedOffTo,
      pendingBridgeChildren: this.pendingBridgeChildren,
      resetGraceMs: this.resetGraceMs,
      fallbackCheckIntervalMs: this.fallbackCheckIntervalMs,
      now: this.now,
      random: this.random,
      isDisposed: () => this.disposed,
      emitStateChange: () => this.emitStateChange(),
      resolveBackgroundPaseo: (fallback) =>
        this.resolveBackgroundPaseo(fallback),
      isHandedOff: (agentId, metadata) => this.isHandedOff(agentId, metadata),
      getHandedOffTarget: (agentId, metadata) =>
        this.getHandedOffTarget(agentId, metadata),
      resolveTreeKey: (agent, paseo) => this.resolveTreeKey(agent, paseo),
      withTreeLock: (treeKey, task) => this.withTreeLock(treeKey, task),
      collectPreservedSubagents: (liveMap, agentId, handoffGroupId) =>
        this.collectPreservedSubagents(liveMap, agentId, handoffGroupId),
      resolveActiveCoordinatorTarget: (paseo, rawParentId, existingLiveMap) =>
        this.resolveActiveCoordinatorTarget(
          paseo,
          rawParentId,
          existingLiveMap,
        ),
      notifyCoordinator: (
        paseo,
        targetCoordinatorId,
        sourceAgentId,
        prompt,
        messageId,
        targetProvider,
      ) =>
        this.notifyCoordinator(
          paseo,
          targetCoordinatorId,
          sourceAgentId,
          prompt,
          messageId,
          targetProvider,
        ),
      isTurnSuperseded: (agentId, epoch, turnId, endArrivalSeq) =>
        this.isTurnSuperseded(agentId, epoch, turnId, endArrivalSeq),
      evictSubagentTurnsUpToEpoch: (agentId, maxEpoch, paseo) =>
        this.evictSubagentTurnsUpToEpoch(agentId, maxEpoch, paseo),
    });
    this.recoverOutbox =
      this.outbox.listPendingDeliveries().length > 0 ||
      this.outbox.listBufferedBatches().length > 0 ||
      this.outbox.listDeferredTurns().length > 0 ||
      this.outbox
        .listInteractiveRequests()
        .some((req) => req.kind === "question" && !req.notifiedCoordinatorId) ||
      this.outbox
        .listPendingApprovals()
        .some((req) => !req.notifiedCoordinatorId);
  }

  private emitStateChange(): void {
    try {
      this.onStateChange?.();
    } catch {
      // Ignore observer failure
    }
  }

  /**
   * Background timers (retries, batch timeouts, quota reset checks) may outlive
   * a caller-scoped RPC `context.paseo` (which Paseo 0.23+ disposes as soon as
   * the RPC returns). Prefer the plugin's long-lived `server.paseo` when bound.
   */
  private resolveBackgroundPaseo(fallback: PaseoApi): PaseoApi {
    return this.backgroundPaseo ?? fallback;
  }

  getRecoveryState(agentId: string): CoordinatorRecoveryStateDto | null {
    return this.quotaFailover.getRecoveryState(agentId);
  }

  // Only a sent checklist may constrain the coordinator's tools.
  isFreshRelayPending(agentId: string): boolean {
    return this.freshRelay.hasPending(agentId);
  }

  /**
   * Consumes any one-shot post-compaction Team context note prepared for
   * `agent.open.before` when `handle.reload()` reopens the coordinator session.
   */
  consumePostCompactSystemNote(agentId: string): string | null {
    return this.compaction.consumePostCompactSystemNote(agentId);
  }

  getAllRecoveryStates(): ReadonlyMap<string, CoordinatorRecoveryStateDto> {
    return this.quotaFailover.getAllRecoveryStates();
  }

  getProviderCooldowns(): ReadonlyMap<string, number> {
    return this.quotaFailover.getProviderCooldowns();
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

  getLastSeenRoster(coordinatorId: string): StoredRosterSnapshot | undefined {
    return this.outbox.getLastSeenRoster(coordinatorId);
  }

  recordSeenRoster(coordinatorId: string, snapshot: RosterSnapshot): void {
    if (!coordinatorId.trim()) return;
    this.outbox.setLastSeenRoster(
      coordinatorId,
      toStoredRosterSnapshot(snapshot, new Date(this.now()).toISOString()),
    );
  }

  private resolveRosterUpdatedPrefixLocked(
    coordinatorId: string,
    liveSnap?: {
      cwd?: string | null;
      title?: string | null;
      metadata?: Record<string, unknown> | null;
    } | null,
  ): { notice: string; snapshot: RosterSnapshot } | null {
    const baseline = this.getLastSeenRoster(coordinatorId);
    if (!baseline) return null;
    const cwd = typeof liveSnap?.cwd === "string" ? liveSnap.cwd.trim() : "";
    if (!cwd) return null;
    const current = resolveCurrentRosterSnapshot(
      cwd,
      liveSnap?.metadata,
      [],
      liveSnap?.title,
    );
    if (!current || current.hash === baseline.hash) return null;
    return {
      notice: buildTeamRosterUpdatedNotice({
        previousTeamName: baseline.teamName,
        teamName: current.teamName,
        rosterLines: current.rosterLines,
      }),
      snapshot: current,
    };
  }

  notifySubagentQuestion(
    options: Parameters<SubagentNoticeForwarder["notifySubagentQuestion"]>[0],
  ): ReturnType<SubagentNoticeForwarder["notifySubagentQuestion"]> {
    return this.notices.notifySubagentQuestion(options);
  }

  trackPendingApproval(
    options: Parameters<SubagentNoticeForwarder["trackPendingApproval"]>[0],
  ): void {
    this.notices.trackPendingApproval(options);
  }

  clearPendingApproval(agentId: string, requestId: string): void {
    this.notices.clearPendingApproval(agentId, requestId);
  }

  notifySubagentApproval(
    options: Parameters<SubagentNoticeForwarder["notifySubagentApproval"]>[0],
  ): ReturnType<SubagentNoticeForwarder["notifySubagentApproval"]> {
    return this.notices.notifySubagentApproval(options);
  }

  /**
   * Registers a post-turn interactive permission card (`question` or `plan`)
   * bound to the subagent's current persisted turn epoch.
   */
  trackInteractivePermission(options: {
    agentId: string;
    requestId: string;
    kind: "question" | "plan";
  }): void {
    if (this.disposed || !options.agentId.trim() || !options.requestId.trim()) {
      return;
    }
    this.outbox.trackInteractiveRequest({
      agentId: options.agentId.trim(),
      requestId: options.requestId.trim(),
      kind: options.kind,
    });
  }

  private collectSnapshotInteractiveRequests(
    agentId: string,
    snap:
      | {
          pendingPermissions?: unknown[];
          pendingInteractiveIds?: readonly string[];
        }
      | null
      | undefined,
    boundEpoch?: number,
  ): string[] {
    if (!snap) return [];
    const ids: string[] = [];
    if (Array.isArray(snap.pendingPermissions)) {
      for (const p of snap.pendingPermissions) {
        if (!isPostTurnInteractivePermission(p)) continue;
        const rec = p as Record<string, unknown>;
        const id = typeof rec.id === "string" ? rec.id.trim() : "";
        const kind = rec.kind === "plan" ? "plan" : "question";
        if (id) {
          ids.push(id);
          this.outbox.trackInteractiveRequest({
            agentId,
            requestId: id,
            kind,
            ...(boundEpoch !== undefined ? { boundEpoch } : {}),
          });
        }
      }
      return ids;
    }
    if (Array.isArray(snap.pendingInteractiveIds)) {
      for (const rawId of snap.pendingInteractiveIds) {
        const id = rawId.trim();
        if (!id) continue;
        ids.push(id);
        this.outbox.trackInteractiveRequest({
          agentId,
          requestId: id,
          kind: "question",
          ...(boundEpoch !== undefined ? { boundEpoch } : {}),
        });
      }
    }
    return ids;
  }

  private isTurnSuperseded(
    agentId: string,
    turnEpoch: number,
    turnId?: string | null,
    endArrivalSeq?: number,
  ): boolean {
    if (this.outbox.isTurnEpochSuperseded(agentId, turnEpoch, turnId)) {
      return true;
    }
    if (endArrivalSeq !== undefined) {
      const trimmedTurnId = typeof turnId === "string" ? turnId.trim() : "";
      const latestEnd = this.agentLatestTurnEndArrival.get(agentId);
      if (
        latestEnd &&
        latestEnd.seq > endArrivalSeq &&
        (!trimmedTurnId || latestEnd.turnId !== trimmedTurnId)
      ) {
        return true;
      }
    }
    return false;
  }

  private evictSubagentTurnsUpToEpoch(
    childAgentId: string,
    maxEpoch: number,
    paseoForTimer?: PaseoApi,
  ): void {
    const res = this.outbox.evictSubagentTurnsUpToEpoch(childAgentId, maxEpoch);
    for (const entry of res.affectedBatches) {
      if (entry.emptied) {
        this.clearBatchFlushTimer(entry.batchKey);
      } else if (paseoForTimer) {
        this.armBatchFlushTimer(entry.batchKey, paseoForTimer);
      }
    }
    for (const deliveryId of res.removedDeliveryIds) {
      this.clearDeliveryRetryTimer(deliveryId);
    }
  }

  private async reconcileBufferedBatchesForTreeLocked(
    paseo: PaseoApi,
    treeKeys: Iterable<string>,
    existingLiveMap?: Map<string, LiveAgentRecord>,
  ): Promise<void> {
    const candidateBatches: BufferedBatchState[] = [];
    const seenBatchKeys = new Set<string>();
    for (const tk of treeKeys) {
      for (const batch of this.outbox.listBufferedBatchesForTree(tk)) {
        if (seenBatchKeys.has(batch.batchKey)) continue;
        seenBatchKeys.add(batch.batchKey);
        candidateBatches.push(batch);
      }
    }
    if (candidateBatches.length === 0) return;

    const liveMap = existingLiveMap
      ? new Map(existingLiveMap)
      : await fetchLiveAgentMapOrNull(paseo);
    if (!liveMap) {
      for (const batch of candidateBatches) {
        this.armBatchFlushTimer(batch.batchKey, paseo);
      }
      return;
    }
    for (const batch of candidateBatches) {
      const current = this.outbox.getBufferedBatch(batch.batchKey);
      if (!current || current.items.length === 0) continue;
      const activeCoordId = await this.resolveCurrentCoordinatorId(
        paseo,
        current.parentId,
        liveMap,
      );
      const groupCoordIds = collectGroupCoordinatorIds(liveMap, activeCoordId, {
        parentId: current.parentId,
      });
      const bufferedIds = new Set(current.items.map((i) => i.childAgentId));
      const healthyPeers = this.findHealthyParallelPeers({
        liveMap,
        groupCoordIds,
        excludeAgentIds: bufferedIds,
        role: current.role,
        groupId: current.groupId,
      });
      if (healthyPeers.length === 0) {
        await this.flushBufferedBatchLocked(
          paseo,
          current.batchKey,
          "complete",
          liveMap,
        );
      } else {
        this.armBatchFlushTimer(current.batchKey, paseo);
      }
    }
  }

  private async handlePermissionResolvedLocked(options: {
    paseo: PaseoApi;
    subagentId: string;
    requestId: string;
    coordinatorId?: string;
    treeKey?: string;
    behavior: "allow" | "deny";
    fromAnswerTool?: boolean;
    endSeqAtResolution?: number;
    subagentSnapshot?: {
      rawStatus?: string;
      status?: string;
      activeTurn?: unknown;
      archivedAt?: string | null;
      pendingPermissions?: unknown[];
    } | null;
  }): Promise<{ hasPendingTurnReport: boolean }> {
    if (this.disposed) return { hasPendingTurnReport: false };

    const { subagentId, requestId } = options;
    const tracked = requestId
      ? this.outbox.getInteractiveRequest(subagentId, requestId)
      : undefined;
    const deferred = this.outbox.getDeferredTurn(subagentId);
    const matchesDeferred = Boolean(
      deferred &&
      ((requestId && deferred.pendingRequestIds.includes(requestId)) ||
        (options.fromAnswerTool && deferred.pendingRequestIds.length === 0)),
    );
    const isInteractiveResolution = Boolean(
      tracked || matchesDeferred || options.fromAnswerTool,
    );

    if (options.behavior === "allow") {
      // Invariant A-3: ignore non-interactive tool approvals (`kind: "tool"`);
      // never evict completed turns for unrelated tool permission resolutions.
      if (!isInteractiveResolution) {
        return {
          hasPendingTurnReport:
            this.outbox.hasSubagentQueuedOrBuffered(subagentId),
        };
      }
      const boundEpoch =
        tracked?.boundEpoch ??
        (matchesDeferred ? deferred!.turnEpoch : undefined) ??
        this.outbox.getTurnEpoch(subagentId);
      if (requestId) {
        this.outbox.removeInteractiveRequest(subagentId, requestId);
      }
      // An async question can be answered while the subagent keeps working
      // in the very same turn. Retire the card without fencing off its result.
      // The answer tool already confirmed closure. Only UI answers need a read.
      if (
        !matchesDeferred &&
        (tracked?.kind === "question" || options.fromAnswerTool)
      ) {
        let snapshot = options.subagentSnapshot;
        if (!snapshot) {
          const refreshed = await refreshAgentSafe(options.paseo, subagentId);
          if (refreshed.ok) snapshot = refreshed.agent;
        }
        // A native answer can beat turn.after but wait behind it on the
        // tree lock. In that case a fresh snapshot may already be idle.
        const end = this.agentLatestTurnEndArrival.get(subagentId);
        const endedAfterAnswer =
          options.endSeqAtResolution !== undefined &&
          end &&
          end.seq > options.endSeqAtResolution;
        const activeId =
          extractSnapshotActiveTurnId(snapshot) ??
          (endedAfterAnswer ? end.turnId : null);
        const fence = this.outbox.getTurnFence(subagentId);
        if (
          activeId &&
          fence?.epoch === boundEpoch &&
          fence.turnEpochs?.[activeId] === boundEpoch
        ) {
          return { hasPendingTurnReport: false };
        }
      }
      this.outbox.markTurnEpochInvalidated(subagentId, boundEpoch);
      this.evictSubagentTurnsUpToEpoch(subagentId, boundEpoch, options.paseo);
      return { hasPendingTurnReport: false };
    }

    // `behavior === "deny"`
    if (requestId) {
      this.outbox.removeInteractiveRequest(subagentId, requestId);
      this.outbox.removeDeferredRequestId(subagentId, requestId);
    }

    if (!isInteractiveResolution) {
      return {
        hasPendingTurnReport:
          this.outbox.hasSubagentQueuedOrBuffered(subagentId),
      };
    }

    let liveSnap: {
      rawStatus?: string;
      status?: string;
      activeTurn?: unknown;
      archivedAt?: string | null;
      pendingPermissions?: unknown[];
    } | null = options.subagentSnapshot ?? null;
    if (!liveSnap) {
      const refreshed = await refreshAgentSafe(options.paseo, subagentId);
      if (!refreshed.ok) {
        // Fail-Closed: leave deferred turn intact for later retry / recovery.
        return {
          hasPendingTurnReport: Boolean(
            this.outbox.getDeferredTurn(subagentId) ||
            this.outbox.hasSubagentQueuedOrBuffered(subagentId),
          ),
        };
      }
      liveSnap = refreshed.agent;
    }

    const quiescence = liveSnap
      ? classifySubagentQuiescence(liveSnap)
      : "quiescent";
    if (quiescence === "executing") {
      const activeTid = extractSnapshotActiveTurnId(liveSnap);
      if (activeTid) {
        this.outbox.observeActiveTurn(subagentId, activeTid);
      }
      const boundEpoch =
        tracked?.boundEpoch ??
        (matchesDeferred ? deferred!.turnEpoch : undefined) ??
        this.outbox.getTurnEpoch(subagentId);
      this.evictSubagentTurnsUpToEpoch(subagentId, boundEpoch, options.paseo);
      return { hasPendingTurnReport: false };
    }

    if (quiescence === "awaiting_interaction") {
      // Another question/plan card is still pending on this subagent; keep waiting.
      return {
        hasPendingTurnReport: Boolean(
          this.outbox.getDeferredTurn(subagentId) ||
          this.outbox.hasSubagentQueuedOrBuffered(subagentId),
        ),
      };
    }

    let promotedThisCall = false;
    const latestDeferred = this.outbox.getDeferredTurn(subagentId);
    if (latestDeferred) {
      this.outbox.takeDeferredTurn(subagentId);
      if (
        !liveSnap?.archivedAt &&
        liveSnap?.status !== "closed" &&
        !this.isTurnSuperseded(
          subagentId,
          latestDeferred.turnEpoch,
          latestDeferred.turnId,
        )
      ) {
        promotedThisCall = true;
        await this.deliverOrBufferSubagentTurnLocked({
          paseo: options.paseo,
          childAgentId: latestDeferred.childAgentId,
          parentId: latestDeferred.parentId,
          treeKey: latestDeferred.treeKey,
          role: latestDeferred.item.role,
          displayTitle: latestDeferred.item.title,
          groupLabel: latestDeferred.groupId,
          batchKey: latestDeferred.batchKey,
          isPluginDispatched: latestDeferred.isPluginDispatched,
          turnId: latestDeferred.turnId,
          turnKey: latestDeferred.item.deliveryItemKey.slice(
            latestDeferred.childAgentId.length + 1,
          ),
          itemDeliveryKey: latestDeferred.item.deliveryItemKey,
          outcomeKind: latestDeferred.item.outcomeKind,
          turnEpoch: latestDeferred.turnEpoch,
          preformattedItem: latestDeferred.item,
        });
        return {
          hasPendingTurnReport:
            promotedThisCall ||
            this.outbox.hasSubagentQueuedOrBuffered(subagentId) ||
            this.outbox.hasDelivered(latestDeferred.item.deliveryItemKey),
        };
      }
    }

    const treeKeys = new Set<string>();
    if (options.treeKey) treeKeys.add(options.treeKey);
    if (options.coordinatorId) {
      const coordSnap = (
        await options.paseo.agents
          .ref(options.coordinatorId)
          .refresh()
          .catch(() => null)
      )?.agent;
      const coordMeta = asMetadataRecord(coordSnap?.metadata);
      const coordGroup = coordMeta[TEAM_HANDOFF_GROUP_METADATA_KEY];
      treeKeys.add(
        typeof coordGroup === "string" && coordGroup.trim()
          ? coordGroup.trim()
          : options.coordinatorId,
      );
    }
    for (const batch of this.outbox.listBufferedBatches()) {
      if (batch.items.some((i) => i.childAgentId === subagentId)) {
        treeKeys.add(batch.treeKey);
      }
    }
    if (treeKeys.size > 0) {
      await this.reconcileBufferedBatchesForTreeLocked(options.paseo, treeKeys);
    }

    return {
      hasPendingTurnReport:
        promotedThisCall || this.outbox.hasSubagentQueuedOrBuffered(subagentId),
    };
  }

  /**
   * Unified handler for `agent.permission.after` (covers UI approvals/denials
   * and native `respond_to_permission` closures idempotently alongside
   * `paseo_team_answer`).
   */
  async onPermissionResolved(
    event: {
      agent: PluginHookAgent;
      requestId: string;
      resolution?: { behavior?: string } | null;
    },
    paseo: PaseoApi,
  ): Promise<void> {
    if (this.disposed) return;
    const { agent, requestId, resolution } = event;
    const trimmedRequestId =
      typeof requestId === "string" ? requestId.trim() : "";
    if (trimmedRequestId) {
      this.outbox.removePendingApproval(agent.id, trimmedRequestId);
    }
    if (agent.background) return;
    if (!extractParentAgentId(agent)) return;

    const endSeqAtResolution =
      this.agentLatestTurnEndArrival.get(agent.id)?.seq ?? 0;
    const treeKey = await this.resolveTreeKey(agent, paseo);
    await this.withTreeLock(treeKey, async () => {
      await this.handlePermissionResolvedLocked({
        paseo,
        subagentId: agent.id,
        requestId: trimmedRequestId,
        endSeqAtResolution,
        treeKey,
        behavior: resolution?.behavior === "allow" ? "allow" : "deny",
      });
    });
  }

  /**
   * Synchronizes deferred turns, buffered batches, and pending deliveries right
   * after `paseo_team_answer` closes a subagent's formal question card (already
   * running inside the coordinator's per-tree lock).
   */
  async onSubagentQuestionResolvedLocked(options: {
    paseo: PaseoApi;
    coordinatorId: string;
    subagentId: string;
    requestId?: string;
    behavior: "allow" | "deny";
    subagentSnapshot?: {
      rawStatus?: string;
      status?: string;
      activeTurn?: unknown;
      archivedAt?: string | null;
      pendingPermissions?: unknown[];
    } | null;
  }): Promise<{ hasPendingTurnReport: boolean }> {
    return this.handlePermissionResolvedLocked({
      paseo: options.paseo,
      coordinatorId: options.coordinatorId,
      subagentId: options.subagentId,
      requestId: options.requestId?.trim() ?? "",
      behavior: options.behavior,
      fromAnswerTool: true,
      subagentSnapshot: options.subagentSnapshot,
    });
  }

  onTurnStarted(
    agentId: string,
    turnId?: string | null,
    scope?: { isTeamSubagent?: boolean; isTeamCoordinator?: boolean },
  ): void {
    const shouldFence =
      scope === undefined ||
      scope.isTeamSubagent === true ||
      this.outbox.getTurnFence(agentId) !== undefined ||
      this.outbox.getDeferredTurn(agentId) !== undefined ||
      this.outbox.hasTrackedInteractiveRequest(agentId) ||
      this.outbox.hasSubagentQueuedOrBuffered(agentId);
    if (shouldFence) {
      const prevEpoch = this.outbox.getTurnEpoch(agentId);
      const fence = this.outbox.recordTurnStarted(agentId, turnId);
      // Starting a strictly newer turn supersedes all older deferred/buffered/pending turns.
      if (fence.epoch > prevEpoch && prevEpoch >= 0) {
        const deferred = this.outbox.getDeferredTurn(agentId);
        if (deferred && deferred.turnEpoch < fence.epoch) {
          this.outbox.deleteDeferredTurn(agentId);
        }
      }
    }
    this.quotaFailover.onTurnStarted(agentId);
  }

  onAgentClosedOrArchived(agentId: string, paseo?: PaseoApi): void {
    this.quotaFailover.clearWaitTimer(agentId, true);
    this.freshRelay.onAgentClosedOrArchived(agentId);
    this.compaction.onAgentClosedOrArchived(agentId);
    this.agentLatestTurnEndArrival.delete(agentId);
    this.outbox.deleteDeferredTurn(agentId);
    this.outbox.clearInteractiveRequestsForAgent(agentId);
    this.outbox.clearPendingApprovalsForAgent(agentId);
    this.outbox.deleteTurnFence(agentId);
    this.outbox.deleteLastSeenRoster(agentId);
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
   * Cross-restart self-healing for persisted `deferredTurns`: if a subagent's
   * interactive card (`question` / `plan`) disappeared while the plugin/daemon
   * was offline and no newer turn executed, promote the deferred Turn report so
   * it is never permanently orphaned.
   */
  async reconcileDeferredTurns(paseo: PaseoApi): Promise<void> {
    if (this.disposed) return;
    const deferredList = this.outbox.listDeferredTurns();
    if (deferredList.length === 0) return;

    const liveMap = await fetchLiveAgentMapOrNull(paseo);
    if (!liveMap) return;

    for (const entry of deferredList) {
      if (this.disposed) return;
      await this.withTreeLock(entry.treeKey, async () => {
        if (this.disposed) return;
        const current = this.outbox.getDeferredTurn(entry.childAgentId);
        if (!current) return;

        if (
          this.isTurnSuperseded(
            current.childAgentId,
            current.turnEpoch,
            current.turnId,
          )
        ) {
          this.outbox.deleteDeferredTurn(current.childAgentId);
          return;
        }

        let snap: LiveAgentRecord | PaseoAgent | null =
          liveMap.get(current.childAgentId) ?? null;
        if (!snap) {
          const refreshed = await refreshAgentSafe(paseo, current.childAgentId);
          if (!refreshed.ok) return; // Fail-Closed
          snap = refreshed.agent;
        }
        if (!snap || snap.archivedAt || snap.status === "closed") {
          this.outbox.deleteDeferredTurn(current.childAgentId);
          return;
        }

        const quiescence = classifySubagentQuiescence(snap);
        if (quiescence === "awaiting_interaction") {
          this.collectSnapshotInteractiveRequests(
            current.childAgentId,
            snap,
            current.turnEpoch,
          );
          await this.notices.ensurePendingQuestionsNotified(
            paseo,
            current.childAgentId,
            snap,
            liveMap,
          );
          return;
        }
        if (quiescence === "executing") {
          const activeTid = extractSnapshotActiveTurnId(snap);
          if (activeTid) {
            this.outbox.observeActiveTurn(current.childAgentId, activeTid);
          }
          this.evictSubagentTurnsUpToEpoch(
            current.childAgentId,
            current.turnEpoch,
            paseo,
          );
          return;
        }

        // Quiescent and card is gone: check tail timeline to ensure no newer turn
        // ran while offline before promoting the deferred Turn report.
        if (current.turnId) {
          const page = (await paseo.agents
            .ref(current.childAgentId)
            .timeline?.refetch?.({
              direction: "tail",
              limit: 4,
              wholeTurns: true,
            })
            .catch(() => null)) as TimelinePageLike | null;
          const tailTurnId = extractLatestTimelineTurnId(page);
          if (tailTurnId && tailTurnId !== current.turnId) {
            this.outbox.observeActiveTurn(current.childAgentId, tailTurnId);
            this.evictSubagentTurnsUpToEpoch(
              current.childAgentId,
              current.turnEpoch,
              paseo,
            );
            return;
          }
        }

        for (const reqId of current.pendingRequestIds) {
          this.outbox.removeInteractiveRequest(current.childAgentId, reqId);
        }
        this.outbox.takeDeferredTurn(current.childAgentId);
        await this.deliverOrBufferSubagentTurnLocked({
          paseo,
          childAgentId: current.childAgentId,
          parentId: current.parentId,
          treeKey: current.treeKey,
          role: current.item.role,
          displayTitle: current.item.title,
          groupLabel: current.groupId,
          batchKey: current.batchKey,
          isPluginDispatched: current.isPluginDispatched,
          turnId: current.turnId,
          turnKey: current.item.deliveryItemKey.slice(
            current.childAgentId.length + 1,
          ),
          itemDeliveryKey: current.item.deliveryItemKey,
          outcomeKind: current.item.outcomeKind,
          turnEpoch: current.turnEpoch,
          preformattedItem: current.item,
          existingLiveMap: liveMap,
        });
      });
    }
  }

  /**
   * Flushes any pending outbox deliveries, orphaned parallel-batch buffers,
   * or deferred interactive turns persisted before a plugin reload. Safe to
   * call repeatedly.
   */
  async flushPendingDeliveries(
    paseo: PaseoApi,
    targetId?: string,
  ): Promise<void> {
    if (this.disposed) return;
    if (!targetId) {
      this.recoverOutbox = false;
      await this.reconcileDeferredTurns(paseo);
      await this.notices.reconcilePendingQuestions(paseo);
      await this.notices.reconcilePendingApprovals(paseo);
    }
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
    const bgPaseo = this.resolveBackgroundPaseo(paseo);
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
        await this.attemptPendingDeliveryLocked(bgPaseo, latest);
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
    targetProvider?: string | null,
  ): Promise<void> {
    if (this.compaction.isCoordinatorCompacting(targetCoordinatorId)) {
      // Never steer/queue notices into an active compaction turn: hold in the
      // outbox until `/compact` completes reload and flushes pending deliveries.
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
      return;
    }
    const handle = paseo.agents.ref(targetCoordinatorId);
    const pending =
      this.compaction.getPendingDeliveryRefresh(targetCoordinatorId);
    let refreshNote: string | null = null;
    let syncedRosterSnapshot: RosterSnapshot | undefined;
    let coordSnap: PaseoAgent | undefined;
    if (pending && !prompt.startsWith("[Team Post-Compact Context Refresh]")) {
      coordSnap = (await handle.refresh().catch(() => null))?.agent;
      const resolvedRefresh =
        await this.compaction.resolvePendingDeliveryRefreshNoteLocked(
          paseo,
          targetCoordinatorId,
          coordSnap,
        );
      refreshNote = resolvedRefresh?.note ?? null;
      syncedRosterSnapshot = resolvedRefresh?.rosterSnapshot;
    }

    let rosterPrefix: string | null = null;
    if (
      !refreshNote &&
      !prompt.startsWith("[Team Post-Compact Context Refresh]") &&
      !prompt.startsWith("[Team Roster Updated]") &&
      this.getLastSeenRoster(targetCoordinatorId)
    ) {
      if (!coordSnap) {
        coordSnap = (await handle.refresh().catch(() => null))?.agent;
      }
      const rosterSync = this.resolveRosterUpdatedPrefixLocked(
        targetCoordinatorId,
        coordSnap,
      );
      if (rosterSync) {
        rosterPrefix = rosterSync.notice;
        syncedRosterSnapshot = rosterSync.snapshot;
      }
    }

    const prefix = refreshNote ?? rosterPrefix;
    const promptToSend = prefix ? `${prefix}\n\n${prompt}` : prompt;
    const behavior = coordinatorCallbackBehavior(targetProvider ?? undefined);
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
      if (refreshNote) {
        this.compaction.deletePendingDeliveryRefreshIfSame(
          targetCoordinatorId,
          pending,
        );
      }
      if (syncedRosterSnapshot) {
        this.recordSeenRoster(targetCoordinatorId, syncedRosterSnapshot);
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

  private buildPromptForMembers(options: {
    members: PendingDeliveryMemberEntry[];
    remainingInFlightIds: string[];
    flushReason?: "complete" | "urgent" | "timeout";
    coordinatorProvider?: string | null;
  }): string {
    if (options.members.length === 1) {
      const m = options.members[0];
      return buildBridgedSubagentResultPrompt({
        childAgentId: m.childAgentId,
        role: m.role,
        title: m.title,
        outcomeKind: m.outcomeKind,
        summary: m.summary,
        remainingInFlightIds: options.remainingInFlightIds,
        ...(options.flushReason ? { flushReason: options.flushReason } : {}),
        verdict: m.verdict,
        hasBlockingItems: m.hasBlockingItems,
        ...(typeof m.blockingCount === "number"
          ? { blockingCount: m.blockingCount }
          : {}),
        ...(m.extraHint ? { extraHint: m.extraHint } : {}),
        coordinatorProvider: options.coordinatorProvider,
      });
    }
    return buildMergedBatchResultPrompt({
      members: options.members.map((m) => ({
        childAgentId: m.childAgentId,
        role: m.role,
        title: m.title,
        outcomeKind: m.outcomeKind,
        summary: m.summary,
        verdict: m.verdict,
        hasBlockingItems: m.hasBlockingItems,
        ...(typeof m.blockingCount === "number"
          ? { blockingCount: m.blockingCount }
          : {}),
        ...(m.extraHint ? { extraHint: m.extraHint } : {}),
      })),
      remainingInFlightIds: options.remainingInFlightIds,
      ...(options.flushReason ? { flushReason: options.flushReason } : {}),
      coordinatorProvider: options.coordinatorProvider,
    });
  }

  private async attemptPendingDeliveryLocked(
    paseo: PaseoApi,
    rec: PendingDeliveryRecord,
    options?: {
      sharedSnapshots?: ReadonlyMap<
        string,
        () => Promise<{ ok: true; agent: PaseoAgent | null } | { ok: false }>
      >;
      reentryDepth?: number;
    },
  ): Promise<void> {
    if (this.disposed) return;
    const reentryDepth = options?.reentryDepth ?? 0;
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

      if (this.compaction.isCoordinatorCompacting(activeCoordId)) {
        // Compaction barrier: never steer or queue callbacks into an in-flight
        // `/compact` turn (which would race with post-compact `handle.reload()`
        // and bypass `[Team Post-Compact Context Refresh]`). `/compact`'s
        // `onTurnEnded` flushes this record immediately after reload completes.
        return;
      }

      // Invariant A-5 (Authoritative Fail-Closed Pre-Send Gate):
      // Always verify live quiescence against a fresh host listing, demote
      // newly-interactive members losslessly to deferredTurns, and rebuild
      // remainingInFlightIds + prompt unconditionally from current live state.
      const ctx = rec.deliveryContext;
      let validMembers: PendingDeliveryMemberEntry[] | null = null;
      if (ctx && ctx.members.length > 0) {
        const freshLiveMap = await fetchLiveAgentMapOrNull(paseo);
        if (!freshLiveMap) {
          throw new Error("transient agents.list failure during pre-send gate");
        }

        const kept: PendingDeliveryMemberEntry[] = [];
        let membersChanged = false;

        for (const member of ctx.members) {
          if (
            this.isTurnSuperseded(
              member.childAgentId,
              member.turnEpoch,
              member.turnId,
            )
          ) {
            membersChanged = true;
            continue;
          }

          let stateToCheck: LiveAgentRecord | PaseoAgent | null =
            freshLiveMap.get(member.childAgentId) ?? null;
          if (!stateToCheck) {
            const sharedGetter = options?.sharedSnapshots?.get(
              member.childAgentId,
            );
            const refreshed =
              sharedGetter && rec.attempts === 0 && reentryDepth === 0
                ? await sharedGetter()
                : await refreshAgentSafe(paseo, member.childAgentId);
            if (!refreshed.ok) {
              throw new Error(
                `transient refresh failure for subagent ${member.childAgentId}`,
              );
            }
            stateToCheck = refreshed.agent;
            if (stateToCheck) {
              const converted = toLiveAgentRecord(stateToCheck);
              if (converted) freshLiveMap.set(converted.id, converted);
            }
          }

          if (stateToCheck) {
            const activeTid = extractSnapshotActiveTurnId(stateToCheck);
            if (isTurnActivelyExecuting(stateToCheck) && activeTid) {
              this.outbox.observeActiveTurn(member.childAgentId, activeTid);
            }
            const quiescence = classifySubagentQuiescence(stateToCheck);
            if (quiescence === "executing") {
              membersChanged = true;
              continue;
            }
            if (quiescence === "awaiting_interaction") {
              const reqIds = this.collectSnapshotInteractiveRequests(
                member.childAgentId,
                stateToCheck,
                member.turnEpoch,
              );
              this.outbox.demotePendingMemberToDeferredTurn({
                ctx,
                treeKey: rec.treeKey,
                member,
                pendingRequestIds: reqIds,
              });
              await this.notices.ensurePendingQuestionsNotified(
                paseo,
                member.childAgentId,
                stateToCheck,
                freshLiveMap,
              );
              membersChanged = true;
              continue;
            }
            // Confirmed quiescent against fresh host snapshot: prune any stale
            // tracked interactive requests bound to this or earlier epochs.
            for (const trackedReq of this.outbox.listInteractiveRequestsForAgent(
              member.childAgentId,
            )) {
              if (trackedReq.boundEpoch <= member.turnEpoch) {
                this.outbox.removeInteractiveRequest(
                  member.childAgentId,
                  trackedReq.requestId,
                );
              }
            }
          }

          kept.push(member);
        }

        if (kept.length === 0) {
          this.outbox.removePendingDelivery(rec.deliveryId);
          this.clearDeliveryRetryTimer(rec.deliveryId);
          return;
        }

        const groupCoordIds = collectGroupCoordinatorIds(
          freshLiveMap,
          activeCoordId,
          { parentId: ctx.parentId },
        );

        // If a member was evicted/demoted on a routine complete batch and
        // peers remain in-flight (including a newly demoted interactive peer),
        // return remaining valid members to bufferedBatches instead of flushing early.
        if (
          membersChanged &&
          ctx.batchKey &&
          ctx.flushReason === "complete" &&
          kept.every(
            (m) => m.outcomeKind === "completed" && m.verdict !== "BLOCKED",
          )
        ) {
          const keptIds = new Set(kept.map((m) => m.childAgentId));
          const healthyPeers = this.findHealthyParallelPeers({
            liveMap: freshLiveMap,
            groupCoordIds,
            excludeAgentIds: keptIds,
            role: ctx.role ?? kept[0].role,
            groupId: ctx.groupId,
          });
          if (healthyPeers.length > 0) {
            for (const m of kept) {
              this.outbox.addBufferedItem(
                {
                  batchKey: ctx.batchKey,
                  treeKey: rec.treeKey,
                  parentId: ctx.parentId,
                  role: ctx.role ?? m.role,
                  ...(ctx.groupId ? { groupId: ctx.groupId } : {}),
                },
                {
                  deliveryItemKey: m.deliveryItemKey,
                  childAgentId: m.childAgentId,
                  role: m.role,
                  title: m.title,
                  outcomeKind: m.outcomeKind,
                  summary: m.summary,
                  ...(m.reportPath ? { reportPath: m.reportPath } : {}),
                  verdict: m.verdict ?? null,
                  hasBlockingItems: Boolean(m.hasBlockingItems),
                  ...(typeof m.blockingCount === "number"
                    ? { blockingCount: m.blockingCount }
                    : {}),
                  ...(m.extraHint ? { extraHint: m.extraHint } : {}),
                  turnEpoch: m.turnEpoch,
                  ...(m.turnId !== undefined ? { turnId: m.turnId } : {}),
                  completedAt: rec.createdAt,
                },
              );
            }
            this.outbox.removePendingDelivery(rec.deliveryId);
            this.clearDeliveryRetryTimer(rec.deliveryId);
            this.armBatchFlushTimer(ctx.batchKey, paseo);
            return;
          }
        }

        const remainingInFlightIds = this.remainingInFlightIds(
          freshLiveMap,
          groupCoordIds,
          new Set(kept.map((m) => m.childAgentId)),
        );
        const freshPrompt = this.buildPromptForMembers({
          members: kept,
          remainingInFlightIds,
          flushReason: ctx.flushReason,
          coordinatorProvider: live.provider,
        });

        validMembers = kept;
        if (
          membersChanged ||
          ctx.needsPromptRebuild ||
          freshPrompt !== rec.prompt
        ) {
          const { needsPromptRebuild: _cleared, ...restCtx } = ctx;
          rec.deliveryContext = { ...restCtx, members: kept };
          rec.itemDeliveryKeys = kept.map((m) => m.deliveryItemKey);
          rec.sourceAgentId =
            kept.length === 1 ? kept[0].childAgentId : undefined;
          rec.prompt = freshPrompt;
          this.outbox.upsertPendingDelivery(rec);
        }
      }

      const shouldPrependRefresh =
        !rec.freshRelay &&
        !rec.prompt.startsWith("[Team Post-Compact Context Refresh]") &&
        this.compaction.hasPendingDeliveryRefresh(activeCoordId);
      const canPrependRosterUpdate =
        !rec.freshRelay &&
        !shouldPrependRefresh &&
        !rec.prompt.startsWith("[Team Post-Compact Context Refresh]") &&
        !rec.prompt.startsWith("[Team Roster Updated]");

      const resolveDeliveryPrefix = async (): Promise<{
        prefix: string | null;
        consumedRefresh: boolean;
        rosterSnapshot?: RosterSnapshot;
      }> => {
        if (shouldPrependRefresh) {
          const resolvedRefresh =
            await this.compaction.resolvePendingDeliveryRefreshNoteLocked(
              paseo,
              activeCoordId,
              live,
            );
          return {
            prefix: resolvedRefresh?.note ?? null,
            consumedRefresh: Boolean(resolvedRefresh?.note),
            rosterSnapshot: resolvedRefresh?.rosterSnapshot,
          };
        }
        if (canPrependRosterUpdate) {
          const rosterSync = this.resolveRosterUpdatedPrefixLocked(
            activeCoordId,
            live,
          );
          if (rosterSync) {
            return {
              prefix: rosterSync.notice,
              consumedRefresh: false,
              rosterSnapshot: rosterSync.snapshot,
            };
          }
        }
        return { prefix: null, consumedRefresh: false };
      };

      const hasSyncInvalidation = (): boolean => {
        if (!validMembers) return false;
        return validMembers.some(
          (m) =>
            this.isTurnSuperseded(m.childAgentId, m.turnEpoch, m.turnId) ||
            this.outbox
              .listInteractiveRequestsForAgent(m.childAgentId)
              .some((r) => r.boundEpoch >= m.turnEpoch),
        );
      };

      const coordBusyDuringDelivery = hasActiveTurn(live);
      if (rec.sourceAgentId) {
        const { prefix, consumedRefresh, rosterSnapshot } =
          await resolveDeliveryPrefix();
        // Zero-await synchronous final check right before sending.
        if (hasSyncInvalidation()) {
          if (reentryDepth < 2) {
            await this.attemptPendingDeliveryLocked(paseo, rec, {
              reentryDepth: reentryDepth + 1,
            });
          }
          return;
        }
        const promptToSend = prefix ? `${prefix}\n\n${rec.prompt}` : rec.prompt;
        const sent = await sendFromAgent(
          target,
          promptToSend,
          rec.sourceAgentId,
          rec.messageId,
          coordinatorCallbackBehavior(live.provider),
        );
        if (!sent) return;
        if (consumedRefresh) {
          this.compaction.deletePendingDeliveryRefreshIfSame(activeCoordId);
        }
        if (rosterSnapshot) {
          this.recordSeenRoster(activeCoordId, rosterSnapshot);
        }
      } else {
        if (coordBusyDuringDelivery) return;
        const { prefix, consumedRefresh, rosterSnapshot } =
          await resolveDeliveryPrefix();
        // Zero-await synchronous final check right before sending.
        if (hasSyncInvalidation()) {
          if (reentryDepth < 2) {
            await this.attemptPendingDeliveryLocked(paseo, rec, {
              reentryDepth: reentryDepth + 1,
            });
          }
          return;
        }
        const promptToSend = prefix ? `${prefix}\n\n${rec.prompt}` : rec.prompt;
        await target.send(promptToSend, { messageId: rec.messageId });
        if (consumedRefresh) {
          this.compaction.deletePendingDeliveryRefreshIfSame(activeCoordId);
        }
        if (rosterSnapshot) {
          this.recordSeenRoster(activeCoordId, rosterSnapshot);
        }
      }
      if (rec.freshRelay)
        this.freshRelay.setPending(activeCoordId, rec.freshRelay);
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
    const bgPaseo = this.resolveBackgroundPaseo(paseo);
    const timer = setTimeout(() => {
      this.batchFlushTimers.delete(batchKey);
      if (this.disposed) return;
      const batch = this.outbox.getBufferedBatch(batchKey);
      if (!batch) return;
      void this.withTreeLock(batch.treeKey, async () => {
        if (this.disposed) return;
        await this.flushBufferedBatchLocked(bgPaseo, batchKey, "timeout");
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
        rec.status === "closed" ||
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
      if (
        !isTurnActivelyExecuting(rec) &&
        !hasPendingPostTurnInteraction(rec)
      ) {
        continue;
      }
      if (hasPendingPostTurnInteraction(rec)) {
        this.collectSnapshotInteractiveRequests(rec.id, rec);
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
    const liveMap = await fetchLiveAgentMapOrNull(paseo);
    if (!liveMap) {
      // Fail-Closed: re-arm flush timers instead of treating empty list as quiescent.
      for (const batch of batches) {
        this.armBatchFlushTimer(batch.batchKey, paseo);
      }
      return;
    }
    for (const batch of batches) {
      if (this.disposed) return;
      await this.withTreeLock(batch.treeKey, async () => {
        if (this.disposed) return;
        let current = this.outbox.getBufferedBatch(batch.batchKey);
        if (!current || current.items.length === 0) return;

        // Partition buffered entries: superseded/executing -> evict;
        // newly awaiting_interaction -> losslessly demote to deferredTurns!
        const keptItems: BufferedBatchResult[] = [];
        let changed = false;
        for (const item of current.items) {
          if (
            this.isTurnSuperseded(
              item.childAgentId,
              item.turnEpoch,
              item.turnId,
            )
          ) {
            changed = true;
            continue;
          }
          const rec = liveMap.get(item.childAgentId);
          if (rec) {
            const activeTid = extractSnapshotActiveTurnId(rec);
            if (isTurnActivelyExecuting(rec) && activeTid) {
              this.outbox.observeActiveTurn(item.childAgentId, activeTid);
            }
            const quiescence = classifySubagentQuiescence(rec);
            if (quiescence === "executing") {
              changed = true;
              continue;
            }
            if (quiescence === "awaiting_interaction") {
              const reqIds = this.collectSnapshotInteractiveRequests(
                item.childAgentId,
                rec,
                item.turnEpoch,
              );
              this.outbox.demoteBufferedItemToDeferredTurn({
                batchKey: current.batchKey,
                item,
                pendingRequestIds: reqIds,
              });
              await this.notices.ensurePendingQuestionsNotified(
                paseo,
                item.childAgentId,
                rec,
                liveMap,
              );
              changed = true;
              continue;
            }
          }
          keptItems.push(item);
        }
        if (changed) {
          current = this.outbox.replaceBufferedBatchItems(
            current.batchKey,
            keptItems,
          );
          if (!current) {
            this.clearBatchFlushTimer(batch.batchKey);
            return;
          }
        }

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
      const liveMap = await fetchLiveAgentMapOrNull(paseo);
      if (!liveMap) return;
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
        rec.status !== "closed" &&
        !rec.handoffTo &&
        rec.parentAgentId &&
        groupCoordIds.has(rec.parentAgentId) &&
        hasSameTreeParent(rec, liveMap) &&
        (isTurnActivelyExecuting(rec) || hasPendingPostTurnInteraction(rec))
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
      this.outbox.getBufferedBatch(batchKey);
    if (!batch || batch.items.length === 0) return;

    const liveMap = existingLiveMap
      ? new Map(existingLiveMap)
      : await fetchLiveAgentMapOrNull(paseo);
    if (!liveMap) {
      this.armBatchFlushTimer(batchKey, paseo);
      return;
    }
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
      this.outbox.takeBufferedBatch(batchKey);
      return;
    }

    // Re-verify live quiescence for every buffered member before flushing:
    // - superseded/executing -> evict
    // - awaiting_interaction -> losslessly demote to deferredTurns
    // - refresh failure (unknown) -> Fail-Closed keep batch and re-arm timer
    const validItems: BufferedBatchResult[] = [];
    let removedOrDemotedAny = false;
    for (const item of batch.items) {
      if (
        this.isTurnSuperseded(item.childAgentId, item.turnEpoch, item.turnId)
      ) {
        removedOrDemotedAny = true;
        continue;
      }
      const refreshed = await refreshAgentSafe(paseo, item.childAgentId);
      if (!refreshed.ok) {
        this.armBatchFlushTimer(batchKey, paseo);
        return;
      }
      if (refreshed.agent) {
        const updatedRec = toLiveAgentRecord(refreshed.agent);
        if (updatedRec) {
          liveMap.set(updatedRec.id, updatedRec);
        }
      }
      const stateToCheck = refreshed.agent ?? liveMap.get(item.childAgentId);
      if (stateToCheck) {
        const activeTid = extractSnapshotActiveTurnId(stateToCheck);
        if (isTurnActivelyExecuting(stateToCheck) && activeTid) {
          this.outbox.observeActiveTurn(item.childAgentId, activeTid);
        }
        const quiescence = classifySubagentQuiescence(stateToCheck);
        if (quiescence === "executing") {
          removedOrDemotedAny = true;
          continue;
        }
        if (quiescence === "awaiting_interaction") {
          const reqIds = this.collectSnapshotInteractiveRequests(
            item.childAgentId,
            stateToCheck,
            item.turnEpoch,
          );
          this.outbox.demoteBufferedItemToDeferredTurn({
            batchKey,
            item,
            pendingRequestIds: reqIds,
          });
          await this.notices.ensurePendingQuestionsNotified(
            paseo,
            item.childAgentId,
            stateToCheck,
            liveMap,
          );
          removedOrDemotedAny = true;
          continue;
        }
      }
      validItems.push(item);
    }

    if (validItems.length === 0) {
      this.outbox.takeBufferedBatch(batchKey);
      return;
    }

    const groupCoordIds = collectGroupCoordinatorIds(liveMap, activeCoordId, {
      parentId: batch.parentId,
    });

    if (removedOrDemotedAny && flushReason === "complete") {
      const validIds = new Set(validItems.map((i) => i.childAgentId));
      const healthyPeers = this.findHealthyParallelPeers({
        liveMap,
        groupCoordIds,
        excludeAgentIds: validIds,
        role: batch.role,
        groupId: batch.groupId,
      });
      if (healthyPeers.length > 0) {
        this.outbox.replaceBufferedBatchItems(batchKey, validItems);
        this.armBatchFlushTimer(batchKey, paseo);
        return;
      }
    }

    this.outbox.takeBufferedBatch(batchKey);

    const completedIds = new Set(validItems.map((i) => i.childAgentId));
    const remainingInFlightIds = this.remainingInFlightIds(
      liveMap,
      groupCoordIds,
      completedIds,
    );

    const deliveryMembers: PendingDeliveryMemberEntry[] = validItems.map(
      (item) => ({
        deliveryItemKey: item.deliveryItemKey,
        childAgentId: item.childAgentId,
        role: item.role,
        title: item.title,
        outcomeKind: item.outcomeKind,
        summary: item.summary,
        ...(item.reportPath ? { reportPath: item.reportPath } : {}),
        verdict: item.verdict,
        hasBlockingItems: item.hasBlockingItems,
        ...(typeof item.blockingCount === "number"
          ? { blockingCount: item.blockingCount }
          : {}),
        ...(item.extraHint ? { extraHint: item.extraHint } : {}),
        turnEpoch: item.turnEpoch,
        ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
      }),
    );

    const prompt = this.buildPromptForMembers({
      members: deliveryMembers,
      remainingInFlightIds,
      flushReason,
      coordinatorProvider: activeSnap.provider,
    });

    const itemKeys = validItems.map((i) => i.deliveryItemKey);
    const deliveryId = this.makeDeliveryId(itemKeys);
    const deliveryContext: PendingDeliveryContext = {
      parentId: batch.parentId,
      role: batch.role,
      ...(batch.groupId ? { groupId: batch.groupId } : {}),
      batchKey,
      flushReason,
      isPluginDispatched: true,
      members: deliveryMembers,
    };
    const pendingRec: PendingDeliveryRecord = {
      deliveryId,
      messageId: `paseo-team:delivery:${deliveryId}`,
      itemDeliveryKeys: itemKeys,
      deliveryContext,
      sourceAgentId:
        validItems.length === 1 ? validItems[0].childAgentId : undefined,
      treeKey: batch.treeKey,
      targetCoordinatorId: activeCoordId,
      prompt,
      attempts: 0,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.outbox.upsertPendingDelivery(pendingRec);
    await this.attemptPendingDeliveryLocked(paseo, pendingRec);
  }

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
  private async deliverOrBufferSubagentTurnLocked(options: {
    paseo: PaseoApi;
    childAgentId: string;
    parentId: string;
    treeKey: string;
    role: string;
    displayTitle: string;
    groupLabel?: string;
    batchKey: string | null;
    isPluginDispatched: boolean;
    turnId: string | null;
    turnKey: string;
    itemDeliveryKey: string;
    outcomeKind: "completed" | "failed" | "canceled";
    rawReply?: string;
    extraHint?: string;
    turnEpoch: number;
    preformattedItem?: BufferedBatchResult;
    existingLiveMap?: Map<string, LiveAgentRecord>;
    existingActiveSnap?: PaseoAgent;
    sharedChildSnapshot?: () => Promise<
      { ok: true; agent: PaseoAgent | null } | { ok: false }
    >;
  }): Promise<void> {
    const {
      paseo,
      childAgentId,
      parentId,
      treeKey,
      role,
      displayTitle,
      groupLabel,
      batchKey,
      isPluginDispatched,
      turnId,
      turnKey,
      itemDeliveryKey,
      outcomeKind,
      rawReply,
      extraHint,
      turnEpoch,
      preformattedItem,
    } = options;

    if (
      this.outbox.hasDelivered(itemDeliveryKey) ||
      this.outbox
        .listPendingDeliveries()
        .some((rec) => rec.itemDeliveryKeys?.includes(itemDeliveryKey))
    ) {
      return;
    }

    const liveMap = options.existingLiveMap ?? (await fetchLiveAgentMap(paseo));
    if (isSeparateTree(liveMap, childAgentId)) return;
    const activeCoordId = isPluginDispatched
      ? await this.resolveCurrentCoordinatorId(paseo, parentId, liveMap)
      : await this.resolveActiveCoordinatorTarget(paseo, parentId, liveMap);
    if (!activeCoordId || activeCoordId === childAgentId) return;

    const activeSnap =
      options.existingActiveSnap ??
      (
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
      this.pendingBridgeChildren.delete(childAgentId);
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
      const isPendingBridge =
        this.pendingBridgeChildren.has(childAgentId) ||
        persistedBridgeIds.includes(childAgentId);
      if (!isPendingBridge) return;
    }

    // Consume one-shot legacy bridge registration before delivery/buffering.
    this.pendingBridgeChildren.delete(childAgentId);
    if (persistedBridgeIds.includes(childAgentId)) {
      const remainingPersisted = persistedBridgeIds.filter(
        (id) => id !== childAgentId,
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

    const groupCoordIds = collectGroupCoordinatorIds(liveMap, activeCoordId, {
      parentId,
    });
    const existingBatch = batchKey
      ? this.outbox.getBufferedBatch(batchKey)
      : undefined;
    const alreadyDoneIds = new Set<string>([
      childAgentId,
      ...(existingBatch?.items.map((i) => i.childAgentId) ?? []),
    ]);
    const healthyPeers = batchKey
      ? this.findHealthyParallelPeers({
          liveMap,
          groupCoordIds,
          excludeAgentIds: alreadyDoneIds,
          role,
          groupId: groupLabel,
        })
      : [];
    const isParallelBatch = Boolean(
      batchKey &&
      ((existingBatch && existingBatch.items.length > 0) ||
        healthyPeers.length > 0),
    );
    const defaultInlineMaxChars = resolveDefaultInlineReplyMaxChars({
      role,
      isParallel: isParallelBatch,
    });
    const effectiveInlineMaxChars = isParallelBatch
      ? (this.parallelInlineReplyMaxChars ??
        (this.inlineReplyMaxChars !== undefined
          ? Math.min(this.inlineReplyMaxChars, defaultInlineMaxChars)
          : defaultInlineMaxChars))
      : (this.inlineReplyMaxChars ?? defaultInlineMaxChars);

    const currentItem: BufferedBatchResult =
      preformattedItem ??
      (() => {
        const formatted = formatSubagentDeliverySummary({
          agentId: childAgentId,
          turnKey,
          rawText: rawReply ?? "",
          role,
          isParallel: isParallelBatch,
          configDir: this.configDir,
          nowMs: this.now(),
          inlineMaxChars: effectiveInlineMaxChars,
        });
        return {
          deliveryItemKey: itemDeliveryKey,
          childAgentId,
          role,
          title: displayTitle,
          outcomeKind,
          summary: formatted.summary,
          ...(formatted.reportPath ? { reportPath: formatted.reportPath } : {}),
          verdict: formatted.verdict,
          hasBlockingItems: formatted.hasBlockingItems,
          blockingCount: formatted.blockingCount,
          ...(extraHint ? { extraHint } : {}),
          turnEpoch,
          ...(turnId !== undefined ? { turnId } : {}),
          completedAt: new Date(this.now()).toISOString(),
        };
      })();

    if (batchKey) {
      const canHoldForPeers =
        currentItem.outcomeKind === "completed" &&
        currentItem.verdict !== "BLOCKED" &&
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
          currentItem.outcomeKind !== "completed" ||
          currentItem.verdict === "BLOCKED"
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
      new Set([childAgentId]),
    );

    const memberEntry: PendingDeliveryMemberEntry = {
      deliveryItemKey: currentItem.deliveryItemKey,
      childAgentId: currentItem.childAgentId,
      role: currentItem.role,
      title: currentItem.title,
      outcomeKind: currentItem.outcomeKind,
      summary: currentItem.summary,
      ...(currentItem.reportPath ? { reportPath: currentItem.reportPath } : {}),
      verdict: currentItem.verdict,
      hasBlockingItems: currentItem.hasBlockingItems,
      ...(typeof currentItem.blockingCount === "number"
        ? { blockingCount: currentItem.blockingCount }
        : {}),
      ...(currentItem.extraHint ? { extraHint: currentItem.extraHint } : {}),
      turnEpoch: currentItem.turnEpoch,
      turnId: currentItem.turnId ?? turnId,
    };

    const prompt = this.buildPromptForMembers({
      members: [memberEntry],
      remainingInFlightIds,
      coordinatorProvider: activeSnap.provider,
    });

    const deliveryId = this.makeDeliveryId([currentItem.deliveryItemKey]);
    const deliveryContext: PendingDeliveryContext = {
      parentId,
      role,
      ...(groupLabel ? { groupId: groupLabel } : {}),
      ...(batchKey ? { batchKey } : {}),
      isPluginDispatched,
      members: [memberEntry],
    };
    const pendingRec: PendingDeliveryRecord = {
      deliveryId,
      messageId: `paseo-team:delivery:${deliveryId}`,
      itemDeliveryKeys: [currentItem.deliveryItemKey],
      deliveryContext,
      sourceAgentId: childAgentId,
      treeKey,
      targetCoordinatorId: activeCoordId,
      prompt,
      attempts: 0,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.outbox.upsertPendingDelivery(pendingRec);
    const sharedSnapshots = options.sharedChildSnapshot
      ? new Map([[childAgentId, options.sharedChildSnapshot]])
      : undefined;
    await this.attemptPendingDeliveryLocked(paseo, pendingRec, {
      sharedSnapshots,
    });
  }

  private async maybeBridgeSubagentCompletion(
    agent: PluginHookAgent,
    outcome: PluginTurnOutcome,
    turnId: string | null,
    paseo: PaseoApi,
    treeKey: string,
    getSnapshot: () => Promise<PaseoAgent | undefined>,
    getSnapshotSafe: () => Promise<
      { ok: true; agent: PaseoAgent | null } | { ok: false }
    >,
    capturedEpoch: number,
    endArrivalSeq: number,
    completionMap?: Map<string, LiveAgentRecord>,
  ): Promise<void> {
    const parentId = extractParentAgentId(agent);
    if (!parentId || agent.background) return;

    if (this.isTurnSuperseded(agent.id, capturedEpoch, turnId, endArrivalSeq)) {
      this.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
      return;
    }

    const childMeta = asMetadataRecord(agent.metadata);
    const isPluginDispatched = childMeta[TEAM_DISPATCHED_METADATA_KEY] === true;
    const warmMap = this.peekLiveAgentMap?.(paseo);
    const warmChild = warmMap?.get(agent.id);
    // Only reuse a warm cache when the child entry is already non-executing;
    // a lagging stream cache showing the just-finished turn as still running
    // must fall back to an authoritative fetch so we never misclassify it as
    // superseded and drop the callback.
    const liveMap =
      completionMap ??
      (warmMap &&
      warmChild &&
      warmMap.has(parentId) &&
      !isTurnActivelyExecuting(warmChild)
        ? new Map(warmMap)
        : await fetchLiveAgentMap(paseo));

    if (isSeparateTree(liveMap, agent.id)) return;
    const activeCoordId = isPluginDispatched
      ? await this.resolveCurrentCoordinatorId(paseo, parentId, liveMap)
      : await this.resolveActiveCoordinatorTarget(paseo, parentId, liveMap);
    if (!activeCoordId || activeCoordId === agent.id) return;

    const childRec = liveMap.get(agent.id);
    let childSnapForCheck = childRec ? undefined : await getSnapshot();
    const liveChildState = childRec ?? childSnapForCheck;

    // 1. If a newer active turn is genuinely executing (distinct from idle
    //    post-turn question/plan cards), this turn is strictly superseded.
    if (liveChildState && isTurnActivelyExecuting(liveChildState)) {
      const activeTid = extractSnapshotActiveTurnId(liveChildState);
      if (activeTid && activeTid !== turnId) {
        this.outbox.observeActiveTurn(agent.id, activeTid);
      }
      this.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
      return;
    }

    // 2. Title fallback: event title -> liveMap title -> detail snapshot title (only when both empty) -> role.
    let resolvedTitle =
      agent.title?.trim() ||
      childRec?.title?.trim() ||
      childSnapForCheck?.title?.trim() ||
      "";
    if (!resolvedTitle && childRec) {
      childSnapForCheck = await getSnapshot();
      resolvedTitle = childSnapForCheck?.title?.trim() || "";
    }
    const role =
      inferTeamRole({
        labels: childRec?.labels ?? childSnapForCheck?.labels,
        title: resolvedTitle || undefined,
      }) ?? "subagent";
    const displayTitle = resolvedTitle || role;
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

    let waitingOnPendingInteraction = Boolean(
      liveChildState && hasPendingPostTurnInteraction(liveChildState),
    );
    let pendingRequestIds = waitingOnPendingInteraction
      ? this.collectSnapshotInteractiveRequests(
          agent.id,
          liveChildState,
          capturedEpoch,
        )
      : [];

    if (isPluginDispatched && outcome.kind === "canceled") {
      if (waitingOnPendingInteraction) return;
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

    const childHandle = paseo.agents.ref(agent.id);
    const page = (await childHandle.timeline
      ?.refetch?.({ direction: "tail", limit: 8, wholeTurns: true })
      .catch(() => null)) as TimelinePageLike | null;

    // Re-check TurnFence AND fresh post-refetch live state so any question/plan
    // card or new turn that arrived during `timeline.refetch` is caught.
    if (this.isTurnSuperseded(agent.id, capturedEpoch, turnId, endArrivalSeq)) {
      this.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
      return;
    }
    const postRefetchWarm = this.peekLiveAgentMap?.(paseo)?.get(agent.id);
    if (postRefetchWarm) {
      const warmActiveTid = extractSnapshotActiveTurnId(postRefetchWarm);
      const isLaggingWarmRunning =
        isTurnActivelyExecuting(postRefetchWarm) &&
        (!warmActiveTid || warmActiveTid === turnId);
      if (!isLaggingWarmRunning) {
        liveMap.set(postRefetchWarm.id, postRefetchWarm);
        if (isTurnActivelyExecuting(postRefetchWarm)) {
          if (warmActiveTid && warmActiveTid !== turnId) {
            this.outbox.observeActiveTurn(agent.id, warmActiveTid);
          }
          this.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
          return;
        }
        waitingOnPendingInteraction =
          hasPendingPostTurnInteraction(postRefetchWarm);
        pendingRequestIds = waitingOnPendingInteraction
          ? this.collectSnapshotInteractiveRequests(
              agent.id,
              postRefetchWarm,
              capturedEpoch,
            )
          : [];
      }
    } else if (!waitingOnPendingInteraction) {
      const trackedPostTurn = this.outbox
        .listInteractiveRequestsForAgent(agent.id)
        .filter((r) => r.boundEpoch >= capturedEpoch);
      if (trackedPostTurn.length > 0) {
        waitingOnPendingInteraction = true;
        pendingRequestIds = trackedPostTurn.map((r) => r.requestId);
      }
    }

    let rawReply = extractLatestAssistantFullText(page, turnId);
    if (!rawReply && outcome.kind === "failed") {
      rawReply = `Error: ${outcome.error.message}`;
    }

    // If this provider had an active quota cooldown and the subagent just
    // completed a real non-quota turn (e.g. after manual recovery), clear it.
    const childProvider = childRec?.provider || agent.provider;
    if (
      outcome.kind === "completed" &&
      this.quotaFailover.isProviderInCooldown(childProvider) &&
      !isQuotaFailureMessage(rawReply)
    ) {
      const childSnap = await getSnapshot();
      if (!childSnap || childSnap.lastUsage?.outputTokens !== 0) {
        this.quotaFailover.clearProviderCooldown(
          childSnap?.provider || childProvider,
        );
      }
    }

    let extraHint: string | undefined;
    if (
      outcome.kind === "failed" &&
      (role === "code-reviewer" || role === "plan-reviewer") &&
      isQuotaFailureMessage(
        `${rawReply} ${outcome.error?.message ?? ""}`.trim(),
      )
    ) {
      extraHint = this.quotaFailover.buildQuotaFallbackReviewerHint({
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

    // Assignment Quiescence (persistent deferredTurns): if this turn ended
    // while a post-turn `question` or `plan` card is still pending, format and
    // persist it into `outbox.deferredTurns` instead of delivering or buffering.
    if (waitingOnPendingInteraction) {
      const groupCoordIds = collectGroupCoordinatorIds(liveMap, activeCoordId, {
        parentId,
      });
      const existingBatch = batchKey
        ? this.outbox.getBufferedBatch(batchKey)
        : undefined;
      const alreadyDoneIds = new Set<string>([
        agent.id,
        ...(existingBatch?.items.map((i) => i.childAgentId) ?? []),
      ]);
      const healthyPeers = batchKey
        ? this.findHealthyParallelPeers({
            liveMap,
            groupCoordIds,
            excludeAgentIds: alreadyDoneIds,
            role,
            groupId: groupLabel,
          })
        : [];
      const isParallelBatch = Boolean(
        batchKey &&
        ((existingBatch && existingBatch.items.length > 0) ||
          healthyPeers.length > 0),
      );
      const defaultInlineMaxChars = resolveDefaultInlineReplyMaxChars({
        role,
        isParallel: isParallelBatch,
      });
      const effectiveInlineMaxChars = isParallelBatch
        ? (this.parallelInlineReplyMaxChars ??
          (this.inlineReplyMaxChars !== undefined
            ? Math.min(this.inlineReplyMaxChars, defaultInlineMaxChars)
            : defaultInlineMaxChars))
        : (this.inlineReplyMaxChars ?? defaultInlineMaxChars);
      const formatted = formatSubagentDeliverySummary({
        agentId: agent.id,
        turnKey,
        rawText: rawReply,
        role,
        isParallel: isParallelBatch,
        configDir: this.configDir,
        nowMs: this.now(),
        inlineMaxChars: effectiveInlineMaxChars,
      });
      const deferredItem: BufferedBatchResult = {
        deliveryItemKey: itemDeliveryKey,
        childAgentId: agent.id,
        role,
        title: displayTitle,
        outcomeKind: outcome.kind,
        summary: formatted.summary,
        ...(formatted.reportPath ? { reportPath: formatted.reportPath } : {}),
        verdict: formatted.verdict,
        hasBlockingItems: formatted.hasBlockingItems,
        blockingCount: formatted.blockingCount,
        ...(extraHint ? { extraHint } : {}),
        turnEpoch: capturedEpoch,
        ...(turnId !== undefined ? { turnId } : {}),
        completedAt: new Date(this.now()).toISOString(),
      };
      this.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
      this.outbox.upsertDeferredTurn({
        childAgentId: agent.id,
        parentId,
        treeKey,
        batchKey,
        ...(groupLabel ? { groupId: groupLabel } : {}),
        isPluginDispatched,
        turnEpoch: capturedEpoch,
        turnId,
        item: deferredItem,
        pendingRequestIds,
        deferredAt: new Date(this.now()).toISOString(),
      });
      await this.notices.ensurePendingQuestionsNotified(
        paseo,
        agent.id,
        liveMap.get(agent.id) ?? childSnapForCheck,
        liveMap,
      );
      return;
    }

    const existingDeferred = this.outbox.getDeferredTurn(agent.id);
    if (existingDeferred && existingDeferred.turnEpoch <= capturedEpoch) {
      this.outbox.deleteDeferredTurn(agent.id);
    }
    await this.deliverOrBufferSubagentTurnLocked({
      paseo,
      childAgentId: agent.id,
      parentId,
      treeKey,
      role,
      displayTitle,
      groupLabel,
      batchKey,
      isPluginDispatched,
      turnId,
      turnKey,
      itemDeliveryKey,
      outcomeKind: outcome.kind,
      rawReply,
      extraHint,
      turnEpoch: capturedEpoch,
      existingLiveMap: liveMap,
      existingActiveSnap: activeSnap,
      sharedChildSnapshot: getSnapshotSafe,
    });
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

    // Fast-path skip for unrelated non-team top-level chats so they never allocate
    // locks or leak entries in `agentLatestTurnEndArrival`.
    if (
      !extractParentAgentId(agent) &&
      !isTeamCoordinatorSnapshot(agent) &&
      !this.recoverOutbox &&
      !this.freshRelay.hasPending(agent.id) &&
      !this.compaction.hasPendingAutoCompact(agent.id) &&
      !this.outbox
        .listPendingDeliveries()
        .some((rec) => rec.targetCoordinatorId === agent.id)
    ) {
      return;
    }

    // Resolve persisted TurnFence epoch and monotonic arrival order synchronously
    // BEFORE any await so a turn superseded while waiting for `withTreeLock` is
    // always fenced cleanly without touching newer epochs.
    const capturedEpoch = this.outbox.resolveTurnEpochForEndedTurn(
      agent.id,
      event.turnId,
    );
    const endArrivalSeq =
      (this.agentLatestTurnEndArrival.get(agent.id)?.seq ?? 0) + 1;
    this.agentLatestTurnEndArrival.set(agent.id, {
      seq: endArrivalSeq,
      turnId: event.turnId,
    });

    const treeKey = await this.resolveTreeKey(agent, paseo);
    await this.withTreeLock(treeKey, async () => {
      if (this.disposed) return;
      await this.handleTurnEndedLocked(
        event,
        paseo,
        treeKey,
        capturedEpoch,
        endArrivalSeq,
      );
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
    capturedEpoch: number,
    endArrivalSeq: number,
  ): Promise<void> {
    const { agent, turnId, outcome } = event;

    // 1. Subagents:
    //    (a) Invariant A-4: enforce TurnFence BEFORE failover so a late failed
    //        old turn never triggers provider cooldown, handoff, or wait_reset.
    //    (b) Evaluate per-role quota failover before callback bridging so a
    //        replaced subagent never leaks a spurious error to the coordinator.
    if (extractParentAgentId(agent)) {
      if (
        this.isTurnSuperseded(agent.id, capturedEpoch, turnId, endArrivalSeq)
      ) {
        this.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
        return;
      }

      // Share one lazy read across failover, cooldown recovery and result hints,
      // preserving RPC failure vs explicit null-not-found for Fail-Closed gating.
      let snapshotSafe:
        | Promise<{ ok: true; agent: PaseoAgent | null } | { ok: false }>
        | undefined;
      const getSnapshotSafe = () =>
        (snapshotSafe ??= refreshAgentSafe(paseo, agent.id));
      const getSnapshot = () =>
        getSnapshotSafe().then((res) =>
          res.ok ? (res.agent ?? undefined) : undefined,
        );
      // Reuse the bridge's cold list read to screen ordinary completions.
      // A warm cache may still describe the previous turn, so use detail there.
      const getCompletionMap = async () =>
        this.peekLiveAgentMap?.(paseo) ? undefined : fetchLiveAgentMap(paseo);
      const result = await this.quotaFailover.maybeHandleSubagentFailover(
        agent,
        outcome,
        turnId,
        paseo,
        treeKey,
        getSnapshot,
        capturedEpoch,
        endArrivalSeq,
        getCompletionMap,
      );
      if (result.handled) return;
      await this.maybeBridgeSubagentCompletion(
        agent,
        result.bridgeOutcome,
        turnId,
        paseo,
        treeKey,
        getSnapshot,
        getSnapshotSafe,
        capturedEpoch,
        endArrivalSeq,
        result.completionMap,
      );
      return;
    }

    if (!isTeamCoordinatorSnapshot(agent)) return;
    if (this.isHandedOff(agent.id, agent.metadata)) return;

    // Complete a user-triggered "Fresh Coordinator" relay as soon as the
    // original coordinator finishes writing its lossless handoff checklist
    // (runs even when quota failover strategy is "off").
    if (this.freshRelay.hasPending(agent.id)) {
      const handledRelay = await this.freshRelay.maybeCompleteLocked(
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

    const compactResult = await this.compaction.handleCoordinatorTurnLocked({
      agentId: agent.id,
      handle,
      snapshot,
      outcome,
      turnId,
      paseo,
      treeKey,
    });
    if (compactResult.handled) return;
    await this.quotaFailover.handleCoordinatorTurnLocked({
      agent,
      handle,
      snapshot,
      outcome,
      turnId,
      tailPage: compactResult.tailPage,
      paseo,
      treeKey,
    });
  }

  manualHandoff(
    paseo: PaseoApi,
    input: Parameters<QuotaFailoverController["manualHandoff"]>[1],
  ): ReturnType<QuotaFailoverController["manualHandoff"]> {
    return this.quotaFailover.manualHandoff(paseo, input);
  }

  startFreshCoordinatorRelay(
    paseo: PaseoApi,
    input: Parameters<FreshCoordinatorRelayController["start"]>[1],
  ): ReturnType<FreshCoordinatorRelayController["start"]> {
    return this.freshRelay.start(paseo, input);
  }

  controlRecovery(
    paseo: PaseoApi,
    input: Parameters<QuotaFailoverController["controlRecovery"]>[1],
  ): ReturnType<QuotaFailoverController["controlRecovery"]> {
    return this.quotaFailover.controlRecovery(paseo, input);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.batchFlushTimers.values()) {
      clearTimeout(timer);
    }
    for (const timer of this.deliveryRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.batchFlushTimers.clear();
    this.deliveryRetryTimers.clear();
    this.inFlightHandoffs.clear();
    this.quotaFailover.dispose();
    this.freshRelay.dispose();
    this.compaction.dispose();
    this.notices.dispose();
    this.handedOffTo.clear();
    this.pendingBridgeChildren.clear();
    this.agentLatestTurnEndArrival.clear();
    this.treeLocks.clear();
  }
}
