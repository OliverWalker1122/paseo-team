import type { PaseoApi } from "./paseo-types.ts";
import type { DeliveryOutboxStore } from "./delivery.ts";
import { refreshAgentSafe } from "./failover-helpers.ts";
import {
  inferTeamRole,
  isQuestionPermission,
  isResumableClosedAgent,
  type LiveAgentRecord,
} from "./handlers.ts";
import {
  buildCoordinatorSubagentPermissionNotice,
  buildCoordinatorSubagentQuestionNotice,
} from "./prompts.ts";
import { redactSensitiveText } from "./quota.ts";
import { extractPermissionNoticeDetails } from "./redaction.ts";

export interface SubagentNoticeForwarderHost {
  readonly outbox: DeliveryOutboxStore;
  isDisposed(): boolean;
  getProviderCooldowns(): ReadonlyMap<string, number>;
  resolveCurrentCoordinatorId(
    paseo: PaseoApi,
    agentId: string,
    existingLiveMap?: Map<string, LiveAgentRecord>,
  ): Promise<string>;
  notifyCoordinator(
    paseo: PaseoApi,
    targetCoordinatorId: string,
    sourceAgentId: string,
    prompt: string,
    messageId: string,
    coordinatorProviderHint?: string | null,
  ): Promise<void>;
}

type InteractiveSubagentSnap = {
  id?: string;
  parentAgentId?: string | null;
  title?: string | null;
  status?: string;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  pendingPermissions?: unknown[];
};

type CoordinatorSnap = {
  id?: string;
  provider?: string;
  title?: string | null;
  status?: string;
  archivedAt?: string | null;
  capabilities?: { supportsSessionPersistence?: boolean };
  persistence?: {
    sessionId?: string | null;
    nativeHandle?: string | null;
  };
};

/**
 * Coordinates subagent-to-coordinator forwarding and post-reload self-healing
 * for formal question cards (`kind === "question"`) and stalled manual
 * permission approval cards (`tool` / `other` / `plan` / `mode`).
 */
export class SubagentNoticeForwarder {
  private readonly host: SubagentNoticeForwarderHost;
  private readonly inFlightQuestionNotices = new Set<string>();
  private readonly inFlightApprovalNotices = new Set<string>();

  constructor(host: SubagentNoticeForwarderHost) {
    this.host = host;
  }

  /**
   * Routes a live pending subagent `question` card to the current active
   * coordinator, deduplicating across post-hook watches, deferred-turn
   * self-healing, and plugin reloads via persisted `notifiedCoordinatorId`.
   */
  async notifySubagentQuestion(options: {
    paseo: PaseoApi;
    subagentId: string;
    requestId: string;
    parentAgentIdHint?: string | null;
    titleHint?: string | null;
    requestInput?: unknown;
    subagentSnapshot?: InteractiveSubagentSnap | null;
    existingLiveMap?: Map<string, LiveAgentRecord>;
    requireConfirmedPending?: boolean;
    shouldAbort?: () => boolean;
  }): Promise<"sent" | "already_notified" | "not_pending" | "skipped"> {
    if (this.host.isDisposed() || options.shouldAbort?.()) return "skipped";
    const subagentId = options.subagentId.trim();
    const requestId = options.requestId.trim();
    if (!subagentId || !requestId) return "skipped";

    let childSnap = options.subagentSnapshot ?? null;
    if (!childSnap || !Array.isArray(childSnap.pendingPermissions)) {
      const refreshed = await refreshAgentSafe(options.paseo, subagentId);
      if (this.host.isDisposed() || options.shouldAbort?.()) return "skipped";
      if (!refreshed.ok) return "not_pending";
      childSnap = refreshed.agent as typeof childSnap;
    }
    if (!childSnap || childSnap.archivedAt || childSnap.status === "closed") {
      return "skipped";
    }

    const pendingList = Array.isArray(childSnap.pendingPermissions)
      ? childSnap.pendingPermissions
      : [];
    const matched = pendingList.find(
      (p): p is Record<string, unknown> =>
        Boolean(p && typeof p === "object") &&
        (p as Record<string, unknown>).id === requestId,
    );
    if (options.requireConfirmedPending !== false && !matched) {
      return "not_pending";
    }
    if (
      matched &&
      typeof matched.kind === "string" &&
      matched.kind !== "question"
    ) {
      return "skipped";
    }

    const rawParentId =
      options.parentAgentIdHint?.trim() ||
      childSnap.parentAgentId?.trim() ||
      childSnap.labels?.["paseo.parent-agent-id"]?.trim() ||
      null;
    if (!rawParentId) return "skipped";

    const activeCoordId = await this.host.resolveCurrentCoordinatorId(
      options.paseo,
      rawParentId,
      options.existingLiveMap,
    );
    if (this.host.isDisposed() || options.shouldAbort?.()) return "skipped";
    if (!activeCoordId || activeCoordId === subagentId) return "skipped";

    const dedupKey = `${subagentId}:${requestId}:${activeCoordId}`;
    if (
      this.host.outbox.isInteractiveRequestNotified(
        subagentId,
        requestId,
        activeCoordId,
      ) ||
      this.inFlightQuestionNotices.has(dedupKey)
    ) {
      return "already_notified";
    }

    const wasTrackedOnEntry = Boolean(
      this.host.outbox.getInteractiveRequest(subagentId, requestId),
    );
    this.inFlightQuestionNotices.add(dedupKey);
    try {
      const coordSnap = (
        await options.paseo.agents
          .ref(activeCoordId)
          .refresh()
          .catch(() => null)
      )?.agent as CoordinatorSnap | undefined;
      if (this.host.isDisposed() || options.shouldAbort?.()) return "skipped";
      if (
        wasTrackedOnEntry &&
        !this.host.outbox.getInteractiveRequest(subagentId, requestId)
      ) {
        return "skipped";
      }
      if (
        !coordSnap ||
        coordSnap.archivedAt ||
        (coordSnap.status === "closed" && !isResumableClosedAgent(coordSnap))
      ) {
        return "skipped";
      }
      if (
        coordSnap.provider &&
        this.host.getProviderCooldowns().has(coordSnap.provider)
      ) {
        return "skipped";
      }

      const role =
        inferTeamRole({
          labels: childSnap.labels,
          title: childSnap.title?.trim() || options.titleHint?.trim(),
        }) ?? "subagent";
      const resolvedInput =
        options.requestInput !== undefined
          ? options.requestInput
          : (matched?.input ?? {});
      const rawInputJson = redactSensitiveText(
        JSON.stringify(resolvedInput ?? {}, null, 2),
      );
      const notice = buildCoordinatorSubagentQuestionNotice({
        role,
        agentId: subagentId,
        title: childSnap.title?.trim() || options.titleHint?.trim() || role,
        requestId,
        inputJson: rawInputJson,
        coordinatorProvider: coordSnap.provider,
      });
      await this.host.notifyCoordinator(
        options.paseo,
        activeCoordId,
        subagentId,
        notice,
        `paseo-team:question:${subagentId}:${requestId}`,
        coordSnap.provider,
      );
      this.host.outbox.markInteractiveRequestNotified({
        agentId: subagentId,
        requestId,
        coordinatorId: activeCoordId,
        kind: "question",
      });
      return "sent";
    } finally {
      this.inFlightQuestionNotices.delete(dedupKey);
    }
  }

  /**
   * Defense-in-depth invariant: never hold a subagent turn in `deferredTurns`
   * behind an unnotified pending `question` card.
   */
  async ensurePendingQuestionsNotified(
    paseo: PaseoApi,
    subagentId: string,
    snapHint?: InteractiveSubagentSnap | null,
    existingLiveMap?: Map<string, LiveAgentRecord>,
  ): Promise<void> {
    if (this.host.isDisposed()) return;
    let fullSnap: InteractiveSubagentSnap | null =
      snapHint && Array.isArray(snapHint.pendingPermissions) ? snapHint : null;
    if (!fullSnap) {
      const refreshed = await refreshAgentSafe(paseo, subagentId);
      if (!refreshed.ok || !refreshed.agent) return;
      fullSnap = refreshed.agent as InteractiveSubagentSnap;
    }
    if (!fullSnap || !Array.isArray(fullSnap.pendingPermissions)) return;
    for (const perm of fullSnap.pendingPermissions) {
      if (!isQuestionPermission(perm)) continue;
      const rec = perm as Record<string, unknown>;
      const reqId = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!reqId) continue;
      await this.notifySubagentQuestion({
        paseo,
        subagentId,
        requestId: reqId,
        subagentSnapshot: fullSnap,
        requestInput: rec.input,
        existingLiveMap,
        requireConfirmedPending: true,
      }).catch(() => {});
    }
  }

  /**
   * Cross-restart self-healing for persisted `interactiveRequests` (`question`).
   */
  async reconcilePendingQuestions(
    paseo: PaseoApi,
    existingLiveMap?: Map<string, LiveAgentRecord>,
  ): Promise<void> {
    if (this.host.isDisposed()) return;
    const trackedQuestions = this.host.outbox
      .listInteractiveRequests()
      .filter((req) => req.kind === "question");
    if (trackedQuestions.length === 0) return;

    const byAgent = new Map<string, typeof trackedQuestions>();
    for (const req of trackedQuestions) {
      const list = byAgent.get(req.agentId) ?? [];
      list.push(req);
      byAgent.set(req.agentId, list);
    }

    for (const [subagentId, reqs] of byAgent.entries()) {
      if (this.host.isDisposed()) return;
      const refreshed = await refreshAgentSafe(paseo, subagentId);
      if (!refreshed.ok) continue;
      const snap = refreshed.agent as InteractiveSubagentSnap | null;
      if (!snap || snap.archivedAt || snap.status === "closed") {
        for (const req of reqs) {
          this.host.outbox.removeInteractiveRequest(subagentId, req.requestId);
        }
        continue;
      }
      const pendingList = Array.isArray(snap.pendingPermissions)
        ? snap.pendingPermissions
        : [];
      for (const req of reqs) {
        const matched = pendingList.find(
          (p): p is Record<string, unknown> =>
            Boolean(p && typeof p === "object") &&
            (p as Record<string, unknown>).id === req.requestId,
        );
        if (!matched) {
          this.host.outbox.removeInteractiveRequest(subagentId, req.requestId);
          continue;
        }
        await this.notifySubagentQuestion({
          paseo,
          subagentId,
          requestId: req.requestId,
          subagentSnapshot: snap,
          requestInput: matched.input,
          existingLiveMap,
          requireConfirmedPending: true,
        }).catch(() => {});
      }
    }
  }

  trackPendingApproval(options: {
    agentId: string;
    requestId: string;
    kind: "tool" | "other" | "plan" | "mode";
    toolName?: string | null;
    description?: string | null;
    inputSummary?: string | null;
  }): void {
    if (
      this.host.isDisposed() ||
      !options.agentId.trim() ||
      !options.requestId.trim()
    ) {
      return;
    }
    this.host.outbox.trackPendingApproval(options);
  }

  clearPendingApproval(agentId: string, requestId: string): void {
    if (!agentId.trim() || !requestId.trim()) return;
    this.host.outbox.removePendingApproval(agentId, requestId);
  }

  /**
   * Confirms a manual approval card (`tool`/`other`/`plan`/`mode`) is still
   * pending on Paseo and notifies the active coordinator at most once per
   * `(subagentId, requestId, activeCoordinatorId)`.
   */
  async notifySubagentApproval(options: {
    paseo: PaseoApi;
    subagentId: string;
    requestId: string;
    kind?: "tool" | "other" | "plan" | "mode";
    parentAgentIdHint?: string | null;
    titleHint?: string | null;
    toolName?: string | null;
    request?: unknown;
    descriptionHint?: string | null;
    inputSummaryHint?: string | null;
    subagentSnapshot?: InteractiveSubagentSnap | null;
    shouldAbort?: () => boolean;
  }): Promise<"sent" | "already_notified" | "not_pending" | "skipped"> {
    if (this.host.isDisposed() || options.shouldAbort?.()) return "skipped";
    const subagentId = options.subagentId.trim();
    const requestId = options.requestId.trim();
    if (!subagentId || !requestId) return "skipped";

    let childSnap: InteractiveSubagentSnap | null =
      options.subagentSnapshot &&
      Array.isArray(options.subagentSnapshot.pendingPermissions)
        ? options.subagentSnapshot
        : null;
    if (!childSnap) {
      const refreshed = await refreshAgentSafe(options.paseo, subagentId);
      if (!refreshed.ok) return "skipped";
      childSnap = (refreshed.agent as InteractiveSubagentSnap | null) ?? null;
    }
    if (this.host.isDisposed() || options.shouldAbort?.()) return "skipped";
    if (!childSnap || childSnap.archivedAt || childSnap.status === "closed") {
      this.host.outbox.removePendingApproval(subagentId, requestId);
      return "not_pending";
    }

    const pendingList = Array.isArray(childSnap.pendingPermissions)
      ? childSnap.pendingPermissions
      : [];
    const matched = pendingList.find(
      (p): p is Record<string, unknown> =>
        Boolean(p && typeof p === "object") &&
        (p as Record<string, unknown>).id === requestId,
    );
    if (!matched) {
      this.host.outbox.removePendingApproval(subagentId, requestId);
      return "not_pending";
    }

    const rawParentId =
      options.parentAgentIdHint?.trim() ||
      childSnap.parentAgentId ||
      childSnap.labels?.["paseo.parent-agent-id"] ||
      null;
    if (!rawParentId) return "skipped";

    const activeCoordId = await this.host.resolveCurrentCoordinatorId(
      options.paseo,
      rawParentId,
    );
    if (
      this.host.isDisposed() ||
      options.shouldAbort?.() ||
      !activeCoordId ||
      activeCoordId === subagentId
    ) {
      return "skipped";
    }

    if (
      this.host.outbox.isPendingApprovalNotified(
        subagentId,
        requestId,
        activeCoordId,
      )
    ) {
      return "already_notified";
    }
    const dedupKey = `${subagentId}:${requestId}:${activeCoordId}`;
    if (this.inFlightApprovalNotices.has(dedupKey)) {
      return "already_notified";
    }
    this.inFlightApprovalNotices.add(dedupKey);
    try {
      const coordSnap = (
        await options.paseo.agents
          .ref(activeCoordId)
          .refresh()
          .catch(() => null)
      )?.agent as CoordinatorSnap | undefined;
      if (this.host.isDisposed() || options.shouldAbort?.()) return "skipped";
      if (
        !coordSnap ||
        coordSnap.archivedAt ||
        (coordSnap.status === "closed" && !isResumableClosedAgent(coordSnap))
      ) {
        return "skipped";
      }
      if (
        coordSnap.provider &&
        this.host.getProviderCooldowns().has(coordSnap.provider)
      ) {
        return "skipped";
      }

      // Secondary exact-match verification right before sending so a request
      // resolved or swapped during the awaits above never emits a stale alert.
      const finalRefresh = await refreshAgentSafe(options.paseo, subagentId);
      if (this.host.isDisposed() || options.shouldAbort?.()) return "skipped";
      const finalSnap = finalRefresh.ok
        ? ((finalRefresh.agent as InteractiveSubagentSnap | null) ?? null)
        : childSnap;
      if (!finalSnap || finalSnap.archivedAt) {
        this.host.outbox.removePendingApproval(subagentId, requestId);
        return "not_pending";
      }
      const finalPending = Array.isArray(finalSnap.pendingPermissions)
        ? finalSnap.pendingPermissions
        : [];
      const finalMatched = finalPending.find(
        (p): p is Record<string, unknown> =>
          Boolean(p && typeof p === "object") &&
          (p as Record<string, unknown>).id === requestId,
      );
      if (!finalMatched) {
        this.host.outbox.removePendingApproval(subagentId, requestId);
        return "not_pending";
      }
      if (
        this.host.outbox.isPendingApprovalNotified(
          subagentId,
          requestId,
          activeCoordId,
        )
      ) {
        return "already_notified";
      }

      const role =
        inferTeamRole({
          labels: finalSnap.labels,
          title: finalSnap.title?.trim() || options.titleHint?.trim(),
        }) ?? "subagent";
      const matchedName =
        typeof finalMatched.toolName === "string" && finalMatched.toolName
          ? finalMatched.toolName
          : typeof finalMatched.name === "string" && finalMatched.name
            ? finalMatched.name
            : null;
      const resolvedToolName = options.toolName?.trim() || matchedName || null;
      const details = extractPermissionNoticeDetails({
        pendingItem: finalMatched,
        request: options.request,
        toolName: resolvedToolName,
      });
      const description =
        details.description ?? options.descriptionHint ?? null;
      const inputSummary =
        details.inputSummary ?? options.inputSummaryHint ?? null;
      const notice = buildCoordinatorSubagentPermissionNotice({
        role,
        agentId: subagentId,
        title: finalSnap.title?.trim() || options.titleHint?.trim() || role,
        requestId,
        toolName: resolvedToolName,
        description,
        inputSummary,
        coordinatorProvider: coordSnap.provider,
      });
      await this.host.notifyCoordinator(
        options.paseo,
        activeCoordId,
        subagentId,
        notice,
        `paseo-team:permission:${subagentId}:${requestId}`,
        coordSnap.provider,
      );
      this.host.outbox.markPendingApprovalNotified({
        agentId: subagentId,
        requestId,
        coordinatorId: activeCoordId,
        kind: options.kind ?? "tool",
        toolName: resolvedToolName,
        description,
        inputSummary,
      });
      return "sent";
    } finally {
      this.inFlightApprovalNotices.delete(dedupKey);
    }
  }

  /**
   * Cross-restart self-healing for persisted non-question manual approvals.
   */
  async reconcilePendingApprovals(paseo: PaseoApi): Promise<void> {
    if (this.host.isDisposed()) return;
    const trackedApprovals = this.host.outbox.listPendingApprovals();
    if (trackedApprovals.length === 0) return;

    const byAgent = new Map<string, typeof trackedApprovals>();
    for (const req of trackedApprovals) {
      const list = byAgent.get(req.agentId) ?? [];
      list.push(req);
      byAgent.set(req.agentId, list);
    }

    for (const [subagentId, reqs] of byAgent.entries()) {
      if (this.host.isDisposed()) return;
      const refreshed = await refreshAgentSafe(paseo, subagentId);
      if (!refreshed.ok) continue;
      const snap = refreshed.agent as InteractiveSubagentSnap | null;
      if (!snap || snap.archivedAt || snap.status === "closed") {
        for (const req of reqs) {
          this.host.outbox.removePendingApproval(subagentId, req.requestId);
        }
        continue;
      }
      const pendingList = Array.isArray(snap.pendingPermissions)
        ? snap.pendingPermissions
        : [];
      for (const req of reqs) {
        const matched = pendingList.find(
          (p): p is Record<string, unknown> =>
            Boolean(p && typeof p === "object") &&
            (p as Record<string, unknown>).id === req.requestId,
        );
        if (!matched) {
          this.host.outbox.removePendingApproval(subagentId, req.requestId);
          continue;
        }
        await this.notifySubagentApproval({
          paseo,
          subagentId,
          requestId: req.requestId,
          kind: req.kind,
          toolName: req.toolName,
          descriptionHint: req.description,
          inputSummaryHint: req.inputSummary,
          subagentSnapshot: snap,
        }).catch(() => {});
      }
    }
  }

  dispose(): void {
    this.inFlightQuestionNotices.clear();
    this.inFlightApprovalNotices.clear();
  }
}
