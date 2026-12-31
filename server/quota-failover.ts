import type { PaseoAgent, PaseoApi } from "./paseo-types.ts";
import type {
  PluginHookAgent,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import {
  type AgentRoleDto,
  type BaseRoleModelSpecDto,
  COORDINATOR_HANDOFF_TIMELINE_KIND,
  type CoordinatorFailoverConfigDto,
  type CoordinatorHandoffTimelineDataDto,
  type CoordinatorRecoveryStateDto,
  type RoleModelSpecDto,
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
  DEFAULT_MAX_HANDOFFS,
  loadConfig,
  normalizeCoordinatorFailover,
  resolveEffectiveTeam,
} from "./config-store.ts";
import type { DeliveryOutboxStore } from "./delivery.ts";
import {
  asMetadataRecord,
  DEFAULT_CONTINUE_PROMPT,
  extractLatestAssistantSummary,
  extractLatestUserPrompt,
  extractParentAgentId,
  extractSnapshotActiveTurnId,
  extractTranscriptContext,
  formatModelLabel,
  isSeparateTree,
  MAX_SUBAGENT_SUMMARY_CHARS,
  resolveCoordinatorLaunchConfig,
  truncateClean,
  UNATTENDED_MODE_IDS,
} from "./failover-helpers.ts";
import {
  fetchLiveAgentMap,
  inferTeamRole,
  isTurnActivelyExecuting,
  type LiveAgentRecord,
  memberSpec,
  readProviderCatalog,
  savedTaskDirectives,
} from "./handlers.ts";
import {
  buildCoordinatorHandoffPrompt,
  buildCoordinatorSubagentSwappedNotice,
  buildCoordinatorSubagentWaitingNotice,
  buildSubagentHandoffPrompt,
  type HandoffSubagentBrief,
  withMemberFocus,
} from "./prompts.ts";
import {
  type AgentSnapshotLike,
  assessProviderUsage,
  classifyTurnInterruption,
  computeResetDelayMs,
  DEFAULT_PROVIDER_COOLDOWN_MS,
  isFallbackProviderEligible,
  isOverloadFailureMessage,
  isQuotaFailureMessage,
  type TimelinePageLike,
} from "./quota.ts";
import { formatPaseoToolName, normalizeProviderId } from "./tool-names.ts";

type SubagentFailoverResult =
  | { handled: true }
  | {
      handled: false;
      bridgeOutcome: PluginTurnOutcome;
      completionMap?: Map<string, LiveAgentRecord>;
    };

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

export interface QuotaFailoverHost {
  readonly outbox: DeliveryOutboxStore;
  readonly inFlightHandoffs: Set<string>;
  readonly handedOffTo: Map<string, string>;
  readonly pendingBridgeChildren: Map<string, string>;
  readonly resetGraceMs: number;
  readonly fallbackCheckIntervalMs: number;
  now(): number;
  random(): number;
  isDisposed(): boolean;
  emitStateChange(): void;
  resolveBackgroundPaseo(fallback: PaseoApi): PaseoApi;
  isHandedOff(
    agentId: string,
    metadata?: Record<string, unknown> | null,
  ): boolean;
  getHandedOffTarget(
    agentId: string,
    metadata?: Record<string, unknown> | null,
  ): string | null;
  resolveTreeKey(
    agent: {
      id: string;
      parentAgentId?: string | null;
      labels?: Record<string, string> | null;
      metadata?: Record<string, unknown> | null;
    },
    paseo: PaseoApi,
  ): Promise<string>;
  withTreeLock<T>(treeKey: string, task: () => Promise<T>): Promise<T>;
  collectPreservedSubagents(
    liveMap: Map<string, LiveAgentRecord>,
    agentId: string,
    handoffGroupId: string,
  ): LiveAgentRecord[];
  resolveActiveCoordinatorTarget(
    paseo: PaseoApi,
    rawParentId: string,
    existingLiveMap?: Map<string, LiveAgentRecord>,
  ): Promise<string | null>;
  notifyCoordinator(
    paseo: PaseoApi,
    targetCoordinatorId: string,
    sourceAgentId: string,
    prompt: string,
    messageId: string,
    targetProvider?: string | null,
  ): Promise<void>;
  isTurnSuperseded(
    agentId: string,
    epoch: number,
    turnId: string | null,
    endArrivalSeq?: number,
  ): boolean;
  evictSubagentTurnsUpToEpoch(
    agentId: string,
    maxEpoch: number,
    paseo?: PaseoApi,
  ): void;
}

/**
 * Manages quota/overload detection, provider cooldown tracking, cross-provider
 * coordinator & subagent handoffs, manual handoff, and fail-closed wait-for-reset
 * auto-resume.
 */
export class QuotaFailoverController {
  private readonly host: QuotaFailoverHost;
  private readonly waitStates = new Map<string, WaitRuntimeState>();
  private readonly recoverySnapshots = new Map<
    string,
    CoordinatorRecoveryStateDto
  >();
  private readonly providerCooldownUntil = new Map<string, number>();
  private readonly handledNotices = new Map<string, string>();

  constructor(host: QuotaFailoverHost) {
    this.host = host;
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
    this.host.emitStateChange();
  }

  getRecoveryState(agentId: string): CoordinatorRecoveryStateDto | null {
    return this.recoverySnapshots.get(agentId) ?? null;
  }

  getAllRecoveryStates(): ReadonlyMap<string, CoordinatorRecoveryStateDto> {
    return this.recoverySnapshots;
  }

  getProviderCooldowns(): ReadonlyMap<string, number> {
    const nowMs = this.host.now();
    for (const [prov, until] of this.providerCooldownUntil.entries()) {
      if (until <= nowMs) this.providerCooldownUntil.delete(prov);
    }
    return this.providerCooldownUntil;
  }

  isProviderInCooldown(providerId: string | undefined): boolean {
    if (!providerId) return false;
    const nowMs = this.host.now();
    const direct = this.providerCooldownUntil.get(providerId);
    if (direct !== undefined && direct > nowMs) return true;
    const normalized = normalizeProviderId(providerId);
    if (normalized) {
      const normUntil = this.providerCooldownUntil.get(normalized);
      if (normUntil !== undefined && normUntil > nowMs) return true;
    }
    return false;
  }

  recordProviderCooldown(
    providerId: string | undefined,
    resetsAtIso: string | null,
  ): void {
    if (!providerId) return;
    const nowMs = this.host.now();
    const resetMs = resetsAtIso ? Date.parse(resetsAtIso) : Number.NaN;
    const until =
      Number.isFinite(resetMs) && resetMs > nowMs
        ? resetMs + 60_000
        : nowMs + DEFAULT_PROVIDER_COOLDOWN_MS;
    const prev = this.providerCooldownUntil.get(providerId) ?? 0;
    if (until > prev) {
      this.providerCooldownUntil.set(providerId, until);
    }
  }

  clearProviderCooldown(providerId: string | undefined): void {
    if (!providerId) return;
    this.providerCooldownUntil.delete(providerId);
    const normalized = normalizeProviderId(providerId);
    if (normalized) {
      this.providerCooldownUntil.delete(normalized);
    }
  }

  clearWaitTimer(agentId: string, clearSnapshot = false): void {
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

  private readFailoverConfig(): CoordinatorFailoverConfigDto {
    try {
      const { config } = loadConfig();
      return normalizeCoordinatorFailover(config.coordinatorFailover);
    } catch {
      return normalizeCoordinatorFailover(undefined);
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

  async handleCoordinatorTurnLocked(options: {
    agent: PluginHookAgent;
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    snapshot: AgentSnapshotLike & {
      workspaceId?: string | null;
      cwd?: string;
      model?: string | null;
      title?: string | null;
      archivedAt?: string | null;
      metadata?: Record<string, unknown>;
      background?: boolean;
    };
    outcome: PluginTurnOutcome;
    turnId: string | null;
    tailPage: TimelinePageLike | null;
    paseo: PaseoApi;
    treeKey: string;
  }): Promise<void> {
    const { agent, handle, snapshot, outcome, turnId, paseo, treeKey } =
      options;
    let tailPage = options.tailPage;

    const failoverCfg = this.readFailoverConfig();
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
      nowMs: this.host.now(),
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
      nowMs: this.host.now(),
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
      if (this.host.isHandedOff(agent.id)) return;
      if (failoverCfg.strategy === "handoff") {
        this.setRecoveryState(agent.id, {
          agentId: agent.id,
          role: "coordinator",
          phase: "cooldown_exhausted",
          strategy: failoverCfg.strategy,
          reason: handoffResult.reason,
          resetsAt: effectiveResetAt,
          usedPct: currentUsage.usedPct,
          updatedAt: new Date(this.host.now()).toISOString(),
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
   * keeps role backups available for quota failures even with coordinator failover off.
   * Unhandled turns carry the outcome the coordinator should receive.
   */
  async maybeHandleSubagentFailover(
    agent: PluginHookAgent,
    outcome: PluginTurnOutcome,
    turnId: string | null,
    paseo: PaseoApi,
    treeKey: string,
    getSnapshot: () => Promise<PaseoAgent | undefined>,
    capturedEpoch: number,
    endArrivalSeq: number,
    getCompletionMap: () => Promise<Map<string, LiveAgentRecord> | undefined>,
  ): Promise<SubagentFailoverResult> {
    const bridge = { handled: false, bridgeOutcome: outcome } as const;
    const hookParentId = extractParentAgentId(agent);
    if (!hookParentId || agent.background) return bridge;
    if (this.host.isHandedOff(agent.id, agent.metadata))
      return { handled: true };

    const failoverCfg = this.readFailoverConfig();
    if (failoverCfg.strategy === "off" && outcome.kind === "completed") {
      const completionMap = await getCompletionMap();
      const listed = completionMap?.get(agent.id);
      // Only this fast path can reuse the list. Detail and usage queries may
      // outlive the snapshot, so the bridge must refresh after those calls.
      if (listed && listed.lastUsage?.outputTokens !== 0) {
        return { ...bridge, completionMap };
      }
    }

    const handle = paseo.agents.ref(agent.id);
    const snapshot = await getSnapshot();
    if (
      !snapshot ||
      snapshot.status === "closed" ||
      snapshot.archivedAt ||
      snapshot.background
    ) {
      return bridge;
    }
    if (this.host.isHandedOff(agent.id, snapshot.metadata))
      return { handled: true };

    // Invariant A-4: if a newer turn is already actively executing on this
    // subagent, suppress BOTH failover AND bridging for this stale turn.
    if (isTurnActivelyExecuting(snapshot)) {
      const activeTid = extractSnapshotActiveTurnId(snapshot);
      if (activeTid && activeTid !== turnId) {
        this.host.outbox.observeActiveTurn(agent.id, activeTid);
      }
      if (!turnId || !activeTid || activeTid !== turnId) {
        this.host.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
        return { handled: true };
      }
    }
    if (
      this.host.isTurnSuperseded(agent.id, capturedEpoch, turnId, endArrivalSeq)
    ) {
      this.host.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
      return { handled: true };
    }

    const labels = snapshot.labels ?? {};
    const parentId = extractParentAgentId(snapshot) ?? hookParentId;
    const subRole = inferTeamRole({
      labels,
      title: snapshot.title ?? agent.title,
    });
    if (!subRole) return bridge;

    let tailPage: TimelinePageLike | null = null;
    if (outcome.kind === "completed") {
      if (snapshot.lastUsage?.outputTokens !== 0) return bridge;
      tailPage = (await handle.timeline
        ?.refetch?.({ direction: "tail", limit: 12 })
        .catch(() => null)) as TimelinePageLike | null;
    }

    const interruption = classifyTurnInterruption({
      outcome,
      snapshot,
      timelinePage: tailPage,
      turnId,
      triggerOnOverload:
        failoverCfg.strategy !== "off" &&
        failoverCfg.triggerOnOverload === true,
      nowMs: this.host.now(),
    });
    if (!interruption) return bridge;

    if (
      interruption.noticeId &&
      this.handledNotices.get(agent.id) === interruption.noticeId
    ) {
      return { handled: true };
    }

    const liveMap = await fetchLiveAgentMap(paseo);
    if (isSeparateTree(liveMap, agent.id)) return { handled: true };
    const usageResponse = await this.safeListUsage(paseo);

    // Re-check TurnFence after async queries before mutating cooldown/handoff/wait_reset.
    const liveRecAfterUsage = liveMap.get(agent.id);
    if (
      this.host.isTurnSuperseded(
        agent.id,
        capturedEpoch,
        turnId,
        endArrivalSeq,
      ) ||
      (liveRecAfterUsage &&
        isTurnActivelyExecuting(liveRecAfterUsage) &&
        (!turnId ||
          !extractSnapshotActiveTurnId(liveRecAfterUsage) ||
          extractSnapshotActiveTurnId(liveRecAfterUsage) !== turnId))
    ) {
      this.host.evictSubagentTurnsUpToEpoch(agent.id, capturedEpoch, paseo);
      return { handled: true };
    }

    const currentUsage = assessProviderUsage({
      usageResponse,
      providerId: snapshot.provider,
      nowMs: this.host.now(),
    });
    const effectiveResetAt =
      currentUsage.resetsAt ?? interruption.parsedResetsAt;

    if (interruption.reason === "quota") {
      this.recordProviderCooldown(snapshot.provider, effectiveResetAt);
    }

    const activeCoordId =
      (await this.host.resolveActiveCoordinatorTarget(
        paseo,
        parentId,
        liveMap,
      )) ?? parentId;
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
        failoverCfg.strategy === "handoff_then_wait" ||
        (failoverCfg.strategy === "off" && interruption.reason === "quota")) &&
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
        return { handled: true };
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
          updatedAt: new Date(this.host.now()).toISOString(),
        });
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
        await this.host
          .notifyCoordinator(
            paseo,
            activeCoordId,
            agent.id,
            notice,
            `paseo-team:waiting:${agent.id}:${turnId ?? this.host.now()}`,
            activeCoordSnap.provider,
          )
          .catch(() => {});
      }
      return { handled: true };
    }

    // A native zero-output notice can arrive as a successful host turn.
    // Preserve its classification for reviewer hints and urgent batch delivery.
    if (outcome.kind === "completed" && interruption.reason === "quota") {
      return {
        handled: false,
        bridgeOutcome: {
          kind: "failed",
          error: { message: interruption.detail },
        },
      };
    }
    return bridge;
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

  buildQuotaFallbackReviewerHint(options: {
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
    if (this.host.inFlightHandoffs.has(agentId)) {
      return { ok: false, reason: "Subagent handoff already in progress." };
    }
    this.host.inFlightHandoffs.add(agentId);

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
          nowMs: this.host.now(),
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
        config: launch,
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
      this.host.handedOffTo.set(agentId, newSubId);
      // Consume old subagent's bridge entry so its quota error is never forwarded.
      this.host.pendingBridgeChildren.delete(agentId);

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

      const nowIso = new Date(this.host.now()).toISOString();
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
        await this.host
          .notifyCoordinator(
            paseo,
            activeCoordId,
            agentId,
            notice,
            `paseo-team:swapped:${agentId}:${newSubId}`,
            activeCoordSnap.provider,
          )
          .catch(() => {});
      }

      return { ok: true, toAgentId: newSubId, toModel: launch.provider };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[paseo-team] subagent handoff failed:", err);
      return { ok: false, reason: msg };
    } finally {
      this.host.inFlightHandoffs.delete(agentId);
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
    const treeKey = await this.host.resolveTreeKey(
      {
        id: input.agentId,
        parentAgentId: extractParentAgentId(snap),
        labels: snap?.labels ?? null,
        metadata: snap?.metadata ?? null,
      },
      paseo,
    );
    return this.host.withTreeLock(treeKey, async () => {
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
        const treeKey = await this.host.resolveTreeKey(
          {
            id: snap.id,
            parentAgentId: snapParentId,
            labels: snap.labels,
            metadata: snap.metadata,
          },
          paseo,
        );
        return this.host.withTreeLock(treeKey, async () => {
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
            (await this.host.resolveActiveCoordinatorTarget(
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
    const successor = this.host.getHandedOffTarget(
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

    if (this.host.inFlightHandoffs.has(agentId)) {
      return {
        ok: false,
        reason: "Handoff already in progress for this coordinator.",
      };
    }
    this.host.inFlightHandoffs.add(agentId);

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
      if (this.host.isHandedOff(agentId, oldAgent.metadata)) {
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
            nowMs: this.host.now(),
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
        updatedAt: new Date(this.host.now()).toISOString(),
      });

      // Collect existing subagents across the entire handoff lineage (DO NOT recreate them!)
      const liveMap = await fetchLiveAgentMap(paseo);
      const handoffGroupId =
        typeof oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] === "string" &&
        (oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
          ? (oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string).trim()
          : agentId;

      const subagentRecords = this.host.collectPreservedSubagents(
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
        config: launch,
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
      this.host.handedOffTo.set(agentId, newAgentId);
      for (const childId of inFlightSubagentIds) {
        this.host.pendingBridgeChildren.set(childId, handoffGroupId);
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

      const nowIso = new Date(this.host.now()).toISOString();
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
      this.host.inFlightHandoffs.delete(agentId);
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
    const nowMs = this.host.now();
    const delayMs = computeResetDelayMs({
      resetsAt: options.resetsAt,
      nowMs,
      jitterRatio: this.host.random(),
      graceMs: this.host.resetGraceMs,
      fallbackIntervalMs: this.host.fallbackCheckIntervalMs,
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
    if (this.host.isDisposed()) return;
    if (runtime.timer) clearTimeout(runtime.timer);
    const bgPaseo = this.host.resolveBackgroundPaseo(paseo);
    const generation = runtime.generation;
    runtime.publicState = {
      ...runtime.publicState,
      nextCheckAt: new Date(this.host.now() + delayMs).toISOString(),
      updatedAt: new Date(this.host.now()).toISOString(),
    };
    this.setRecoveryState(runtime.agentId, runtime.publicState);

    const timer = setTimeout(() => {
      runtime.timer = null;
      void this.runWaitCheck(bgPaseo, runtime.agentId, generation).catch(() => {
        const cur = this.waitStates.get(runtime.agentId);
        if (!cur || cur.generation !== generation || this.host.isDisposed())
          return;
        this.scheduleWaitCheck(bgPaseo, cur, this.host.fallbackCheckIntervalMs);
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
      !this.host.isDisposed() &&
      this.waitStates.get(agentId) === runtime &&
      runtime?.generation === generation;
    if (!runtime || !isCurrent()) return;

    const activityVersion = runtime.activityVersion;
    runtime.publicState = {
      ...runtime.publicState,
      phase: "checking",
      nextCheckAt: null,
      updatedAt: new Date(this.host.now()).toISOString(),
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
      this.host.isHandedOff(agentId, snap.metadata)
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

    const nowMs = this.host.now();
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
        jitterRatio: this.host.random(),
        graceMs: this.host.resetGraceMs,
        fallbackIntervalMs: this.host.fallbackCheckIntervalMs,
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
          updatedAt: new Date(this.host.now()).toISOString(),
        };
        this.scheduleWaitCheck(
          paseo,
          runtime,
          Math.min(this.host.fallbackCheckIntervalMs, 30_000),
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
      this.host.isHandedOff(agentId, finalSnap.metadata) ||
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
      updatedAt: new Date(this.host.now()).toISOString(),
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
    for (const state of this.waitStates.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.waitStates.clear();
    this.recoverySnapshots.clear();
    this.providerCooldownUntil.clear();
    this.handledNotices.clear();
  }
}
