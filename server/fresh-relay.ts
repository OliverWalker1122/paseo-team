import type { PaseoApi } from "./paseo-types.ts";
import type {
  PluginHookAgent,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import {
  COORDINATOR_HANDOFF_TIMELINE_KIND,
  type CoordinatorHandoffTimelineDataDto,
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_HANDOFF_COUNT_METADATA_KEY,
  TEAM_HANDOFF_FROM_METADATA_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_REASON_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_SCOPE_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
} from "../shared/contracts.ts";
import { detectPromptLanguage, type UiLanguage } from "../shared/i18n.ts";
import type { DeliveryOutboxStore, FreshRelayRequest } from "./delivery.ts";
import {
  asMetadataRecord,
  buildFreshCoordinatorTitle,
  extractFreshChecklistReply,
  extractParentAgentId,
  formatModelLabel,
  resolveCoordinatorLaunchConfig,
  UNATTENDED_MODE_IDS,
} from "./failover-helpers.ts";
import {
  fetchLiveAgentMap,
  hasActiveTurn,
  inferTeamRole,
  isResumableClosedAgent,
  type LiveAgentRecord,
  readProviderCatalog,
} from "./handlers.ts";
import {
  buildFreshCoordinatorChecklistRequestPrompt,
  buildFreshCoordinatorTakeoverPrompt,
  FRESH_COORDINATOR_CHECKLIST_MARKER,
  type HandoffSubagentBrief,
} from "./prompts.ts";
import { redactSensitiveText, type TimelinePageLike } from "./quota.ts";

export interface FreshRelayHost {
  readonly outbox: DeliveryOutboxStore;
  readonly inFlightHandoffs: Set<string>;
  readonly handedOffTo: Map<string, string>;
  readonly pendingBridgeChildren: Map<string, string>;
  now(): number;
  emitStateChange(): void;
  isHandedOff(
    agentId: string,
    metadata?: Record<string, unknown> | null,
  ): boolean;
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
}

/**
 * Manages user-triggered "Fresh Coordinator" relays: requests a lossless
 * handoff checklist from the current coordinator, waits for completion, and
 * spawns the fresh coordinator preserving all live subagents.
 */
export class FreshCoordinatorRelayController {
  private readonly host: FreshRelayHost;
  private readonly pendingFreshRelays = new Map<string, FreshRelayRequest>();

  constructor(host: FreshRelayHost) {
    this.host = host;
  }

  hasPending(agentId: string): boolean {
    return this.pendingFreshRelays.has(agentId);
  }

  setPending(agentId: string, request: FreshRelayRequest): void {
    this.pendingFreshRelays.set(agentId, request);
  }

  isPending(agentId: string): boolean {
    return (
      this.pendingFreshRelays.has(agentId) ||
      this.host.outbox
        .listPendingDeliveries()
        .some((rec) => rec.freshRelay && rec.targetCoordinatorId === agentId)
    );
  }

  async start(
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
    if (this.host.isHandedOff(input.agentId, meta)) {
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

    const treeKey = await this.host.resolveTreeKey(
      {
        id: input.agentId,
        parentAgentId: null,
        labels: snap.labels ?? null,
        metadata: meta,
      },
      paseo,
    );

    return this.host.withTreeLock(treeKey, async () => {
      if (
        this.isPending(input.agentId) ||
        this.host.inFlightHandoffs.has(input.agentId)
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

      const freshRelay: FreshRelayRequest = {
        lang,
        marker,
        ...(targetModel ? { targetModel } : {}),
        ...(targetModeId ? { targetModeId } : {}),
        ...(targetThinkingOptionId ? { targetThinkingOptionId } : {}),
      };
      const messageId = `paseo-team:fresh-relay:${input.agentId}:${this.host.now()}`;
      const live = (await handle.refresh())?.agent;
      if (
        !live ||
        live.archivedAt ||
        this.host.isHandedOff(input.agentId, live.metadata)
      )
        throw new Error(
          zh ? "原主控已不可用。" : "Coordinator no longer available.",
        );
      if (hasActiveTurn(live)) {
        this.host.outbox.upsertPendingDelivery({
          deliveryId: messageId,
          messageId,
          targetCoordinatorId: input.agentId,
          treeKey,
          prompt: checklistPrompt,
          freshRelay,
          attempts: 0,
          createdAt: new Date(this.host.now()).toISOString(),
        });
      } else {
        await handle.send(checklistPrompt, { messageId });
        this.pendingFreshRelays.set(input.agentId, freshRelay);
      }
      this.host.emitStateChange();

      return {
        fromAgentId: input.agentId,
        status: "started" as const,
        message: zh
          ? "已请求原主控整理完整交接清单，完成后会自动创建新主控会话接手。"
          : "Requested a full handoff checklist from the current coordinator; a fresh coordinator will start automatically once ready.",
      };
    });
  }

  async maybeCompleteLocked(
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

    if (!matched) {
      return false;
    }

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

    this.pendingFreshRelays.delete(agent.id);
    this.host.emitStateChange();

    if (outcome.kind !== "completed") {
      return outcome.kind === "canceled";
    }

    const checklist = redactSensitiveText(reply.trim());
    if (!checklist) {
      console.warn(
        `[paseo-team] fresh coordinator relay on ${agent.id} produced empty checklist; skipping creation.`,
      );
      return true;
    }

    if (this.host.inFlightHandoffs.has(agent.id)) return true;
    this.host.inFlightHandoffs.add(agent.id);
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
      if (this.host.isHandedOff(agent.id, oldMeta)) return true;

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

      const liveMap = await fetchLiveAgentMap(paseo);
      const subagentRecords = this.host.collectPreservedSubagents(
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

      this.host.handedOffTo.set(agent.id, newAgentId);
      for (const childId of inFlightSubagentIds) {
        this.host.pendingBridgeChildren.set(childId, handoffGroupId);
      }

      const nowIso = new Date(this.host.now()).toISOString();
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
      this.host.emitStateChange();
      return true;
    } catch (err) {
      console.error(
        `[paseo-team] fresh coordinator relay completion failed (${treeKey}):`,
        err,
      );
      return true;
    } finally {
      this.host.inFlightHandoffs.delete(agent.id);
    }
  }

  onAgentClosedOrArchived(agentId: string): void {
    this.pendingFreshRelays.delete(agentId);
  }

  dispose(): void {
    this.pendingFreshRelays.clear();
  }
}
