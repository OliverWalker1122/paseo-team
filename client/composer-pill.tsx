import type {
  PluginButtonBehavior,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import {
  hasTeamSlashPrefix,
  relayCoordinatorRpc,
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_HANDOFF_FROM_METADATA_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_ROLE_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
} from "../shared/contracts.ts";
import { UI_TEXT } from "../shared/i18n.ts";
import {
  createFreshCoordinatorPopover,
  type FreshRelaySelection,
} from "./FreshCoordinatorPopover.tsx";
import { toUiLanguage } from "./locale.ts";
import { createPresetSwitcherPopover } from "./PresetSwitcherPopover.tsx";
import { focusWorkspaceGraphAgent } from "./TeamGraphPanel.tsx";

interface TrackedAgent {
  id: string;
  workspaceId: string;
  cwd?: string;
  provider?: string | null;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  parentAgentId: string | null;
  handoffGroup: string | null;
  handoffFrom: string | null;
  handoffTo: string | null;
  teamOverride: string | null;
  status: string;
  requiresAttention: boolean;
  isTeamEnabled: boolean;
  isTeamSubagent: boolean;
  background: boolean;
}

/**
 * Pure Paseo live-state composer pill: derives status solely from Paseo's
 * real-time agent stream (supporting both `parentAgentId` and
 * `labels["paseo.parent-agent-id"]`), with zero secondary state machine.
 */
export function registerTeamComposerPills(
  client: PluginClientContext,
): () => void {
  const pills = new Map<string, PluginButtonRegistration>();
  const pillSignatures = new Map<string, string>();
  const relayingAgents = new Set<string>();
  const agents = new Map<string, TrackedAgent>();
  const currentLang = () => toUiLanguage(client.i18n.locale);
  const useAgentPanel = typeof client.addAgentPanel === "function";
  const lifetime = new AbortController();
  let unsubStream: (() => void) | null = null;
  let releaseStream: (() => Promise<void>) | null = null;

  const findRootId = (agentId: string): string => {
    let cur = agentId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const a = agents.get(cur);
      if (!a?.parentAgentId || !agents.has(a.parentAgentId)) break;
      cur = a.parentAgentId;
    }
    // Follow handoff chain to canonical active coordinator so old & new tabs share counts
    let canonical = cur;
    const seenHandoff = new Set<string>();
    while (canonical && !seenHandoff.has(canonical)) {
      seenHandoff.add(canonical);
      const a = agents.get(canonical);
      if (!a?.handoffTo || !agents.has(a.handoffTo)) break;
      canonical = a.handoffTo;
    }
    return canonical;
  };

  const computeLabelForAgent = (agentId: string): string | null => {
    const t = UI_TEXT[currentLang()];
    const rootId = findRootId(agentId);
    const root = agents.get(rootId);

    let childCount = 0;
    let runningChildren = 0;
    let attentionChildren = 0;
    let hasTeamChild = false;
    for (const candidate of agents.values()) {
      if (candidate.id === rootId || candidate.background) continue;
      if (findRootId(candidate.id) === rootId) {
        if (candidate.isTeamSubagent) hasTeamChild = true;
        const isSuperseded = Boolean(
          candidate.handoffTo && agents.has(candidate.handoffTo),
        );
        if (isSuperseded) continue;
        childCount += 1;
        if (
          candidate.status === "running" ||
          candidate.status === "initializing"
        ) {
          runningChildren += 1;
        }
        if (candidate.requiresAttention || candidate.status === "error") {
          attentionChildren += 1;
        }
      }
    }

    const isTeamTree = Boolean(
      root?.isTeamEnabled || root?.handoffGroup || hasTeamChild,
    );
    if (!isTeamTree) return null;

    const current = agents.get(agentId);
    if (current && !current.isTeamSubagent) {
      if (current.handoffTo) return t.pillHandedOff;
      if (relayingAgents.has(agentId)) return t.pillRelaying;
    }

    if (attentionChildren > 0) return t.pillAttention(attentionChildren);
    if (runningChildren > 0) return t.pillRunning(runningChildren);
    if (childCount > 0) return t.pillSubagents(childCount);
    return t.pillDefault;
  };

  const openGraphForAgent = (
    targetWsId: string,
    targetAgentId: string,
  ): void => {
    if (typeof client.openScreen === "function") {
      client.openScreen({
        screenId: "team-conversation",
        params: {
          workspaceId: targetWsId,
          agentId: targetAgentId,
        },
      });
      return;
    }
    if (useAgentPanel) {
      client.openPanel("team-agent-graph", {
        workspaceId: targetWsId,
        agentId: targetAgentId,
      });
    } else {
      focusWorkspaceGraphAgent(targetWsId, targetAgentId);
      client.openPanel("team-graph", {
        workspaceId: targetWsId,
      });
    }
  };

  const startRelay = async (
    targetAgentId: string,
    selection: FreshRelaySelection,
  ): Promise<void> => {
    const target = agents.get(targetAgentId);
    if (
      !target ||
      target.handoffTo ||
      target.isTeamSubagent ||
      relayingAgents.has(targetAgentId)
    )
      return;
    // "started" only acknowledges the request. The server owns the checklist
    // guard and may release it without publishing a handoff.
    relayingAgents.add(targetAgentId);
    try {
      syncPills(targetAgentId);
      await client.rpc(relayCoordinatorRpc, {
        agentId: targetAgentId,
        ...(selection.targetModel
          ? { targetModel: selection.targetModel }
          : {}),
        ...(selection.targetModeId
          ? { targetModeId: selection.targetModeId }
          : {}),
        ...(selection.targetThinkingOptionId
          ? { targetThinkingOptionId: selection.targetThinkingOptionId }
          : {}),
        language: currentLang(),
      });
    } finally {
      relayingAgents.delete(targetAgentId);
      syncPills(targetAgentId);
    }
  };

  const FreshCoordinatorPopover = createFreshCoordinatorPopover({
    client,
    getAgentMeta: (id) => {
      const a = agents.get(id);
      if (!a) return undefined;
      return {
        agentId: a.id,
        cwd: a.cwd,
        provider: a.provider,
        model: a.model,
        currentModeId: a.currentModeId,
        thinkingOptionId: a.thinkingOptionId,
      };
    },
    isRelaying: (id) => relayingAgents.has(id),
    onStartRelay: startRelay,
  });

  const SwitchPresetPopover = createPresetSwitcherPopover({
    client,
    getAgentMeta: (id) => {
      const a = agents.get(id);
      if (!a) return undefined;
      return {
        agentId: a.id,
        cwd: a.cwd,
        teamOverride: a.teamOverride,
      };
    },
    onPresetUpdated: (id, overrideTeamName) => {
      const existing = agents.get(id);
      if (!existing) return;
      existing.teamOverride = overrideTeamName;
      syncPills(id);
    },
  });

  const buildBehaviorForAgent = (
    pillAgentId: string,
    fallbackWorkspaceId: string,
    info: TrackedAgent,
    isRelaying: boolean,
  ): { signature: string; behavior: PluginButtonBehavior<string> } => {
    const lang = currentLang();
    const t = UI_TEXT[lang];
    const targetHandedOffTo = info.handoffTo;
    const isActiveCoordinator = !info.isTeamSubagent && !targetHandedOffTo;

    if (!isActiveCoordinator) {
      const mode = targetHandedOffTo ? `handed:${targetHandedOffTo}` : "action";
      return {
        signature: `${mode}:${lang}`,
        behavior: {
          kind: "action",
          onPress() {
            const latest = agents.get(pillAgentId);
            const targetWsId = latest?.workspaceId ?? fallbackWorkspaceId;
            const focusId = latest?.handoffTo ?? pillAgentId;
            openGraphForAgent(targetWsId, focusId);
          },
        },
      };
    }

    const canRpc = typeof client.rpc === "function";
    if (!canRpc) {
      return {
        signature: `action-norpc:${lang}`,
        behavior: {
          kind: "action",
          onPress() {
            const targetWsId =
              agents.get(pillAgentId)?.workspaceId ?? fallbackWorkspaceId;
            openGraphForAgent(targetWsId, pillAgentId);
          },
        },
      };
    }

    return {
      signature: `menu:${isRelaying ? "1" : "0"}:${info.teamOverride ?? ""}:${lang}`,
      behavior: {
        kind: "menu",
        items: [
          {
            kind: "item",
            id: "open-team-graph",
            title: t.pillMenuOpenGraph,
            icon: "Users",
            behavior: {
              kind: "action",
              onPress() {
                const targetWsId =
                  agents.get(pillAgentId)?.workspaceId ?? fallbackWorkspaceId;
                openGraphForAgent(targetWsId, pillAgentId);
              },
            },
          },
          {
            kind: "item",
            id: "fresh-coordinator",
            title: isRelaying
              ? t.freshPopoverStartingBtn
              : t.pillMenuFreshCoordinator,
            icon: "RefreshCw",
            disabled: isRelaying,
            behavior: {
              kind: "popover",
              Content: FreshCoordinatorPopover,
            },
          },
          {
            kind: "item",
            id: "switch-preset",
            title: info.teamOverride
              ? t.pillMenuSwitchPresetActive(info.teamOverride)
              : t.pillMenuSwitchPreset,
            icon: "Layers",
            behavior: {
              kind: "popover",
              Content: SwitchPresetPopover,
            },
          },
        ],
      },
    };
  };

  const syncPills = (onlyAgentId?: string) => {
    // Use Map.prototype.forEach (per-call function scope) instead of `for (const ... of ...)`
    // because Paseo evaluates plugin client bundles directly on Hermes (Android/iOS), where
    // `for..of` const bindings are shared across iterations and corrupt deferred `onPress` closures.
    agents.forEach((info, agentId) => {
      if (onlyAgentId !== undefined && onlyAgentId !== agentId) return;
      if (info.background || !info.workspaceId) return;
      const label = computeLabelForAgent(agentId);
      const existing = pills.get(agentId);
      if (!label) {
        if (existing) {
          existing.remove();
          pills.delete(agentId);
          pillSignatures.delete(agentId);
        }
        return;
      }
      const pillAgentId = agentId;
      const fallbackWorkspaceId = info.workspaceId;
      const isRelaying = relayingAgents.has(pillAgentId);
      const { signature, behavior } = buildBehaviorForAgent(
        pillAgentId,
        fallbackWorkspaceId,
        info,
        isRelaying,
      );
      if (existing) {
        if (pillSignatures.get(pillAgentId) !== signature) {
          pillSignatures.set(pillAgentId, signature);
          existing.update({ label, title: label, behavior });
        } else {
          existing.update({ label, title: label });
        }
      } else {
        pillSignatures.set(pillAgentId, signature);
        pills.set(
          pillAgentId,
          client.addComposerPill({
            id: "paseo-team-flow",
            workspaceId: fallbackWorkspaceId,
            agentId: pillAgentId,
            button: {
              title: label,
              icon: "Users",
              label,
              behavior,
            },
          }),
        );
      }
    });
  };

  const removeAll = () => {
    for (const pill of pills.values()) pill.remove();
    pills.clear();
    pillSignatures.clear();
    agents.clear();
  };

  const recordAgent = (raw: {
    id: string;
    workspaceId?: string | null;
    cwd?: string | null;
    provider?: string | null;
    model?: string | null;
    currentModeId?: string | null;
    thinkingOptionId?: string | null;
    parentAgentId?: string | null;
    title?: string | null;
    labels?: Record<string, string> | null;
    metadata?: Record<string, unknown> | null;
    status?: string;
    pendingPermissions?: unknown[];
    background?: boolean;
  }) => {
    if (!raw.workspaceId) return;
    const labelParent =
      raw.labels && typeof raw.labels === "object"
        ? raw.labels["paseo.parent-agent-id"]
        : undefined;
    const parentAgentId =
      (typeof raw.parentAgentId === "string" && raw.parentAgentId) ||
      (typeof labelParent === "string" && labelParent) ||
      null;
    const meta =
      raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {};
    const isTeamEnabled =
      meta[TEAM_ENABLED_METADATA_KEY] === true ||
      hasTeamSlashPrefix(typeof raw.title === "string" ? raw.title : "");
    const isTeamSubagent =
      meta[TEAM_SUBAGENT_METADATA_KEY] === true ||
      Boolean(
        raw.labels &&
        typeof raw.labels === "object" &&
        typeof raw.labels[TEAM_ROLE_LABEL_KEY] === "string" &&
        raw.labels[TEAM_ROLE_LABEL_KEY].trim(),
      );
    const handoffGroup =
      typeof meta[TEAM_HANDOFF_GROUP_METADATA_KEY] === "string" &&
      meta[TEAM_HANDOFF_GROUP_METADATA_KEY]
        ? (meta[TEAM_HANDOFF_GROUP_METADATA_KEY] as string)
        : null;
    const handoffFrom =
      typeof meta[TEAM_HANDOFF_FROM_METADATA_KEY] === "string" &&
      meta[TEAM_HANDOFF_FROM_METADATA_KEY]
        ? (meta[TEAM_HANDOFF_FROM_METADATA_KEY] as string)
        : null;
    const handoffTo =
      typeof meta[TEAM_HANDOFF_TO_METADATA_KEY] === "string" &&
      meta[TEAM_HANDOFF_TO_METADATA_KEY]
        ? (meta[TEAM_HANDOFF_TO_METADATA_KEY] as string)
        : null;
    const rawDirectives = meta[TEAM_DIRECTIVES_METADATA_KEY];
    const teamOverride =
      rawDirectives &&
      typeof rawDirectives === "object" &&
      !Array.isArray(rawDirectives) &&
      typeof (rawDirectives as Record<string, unknown>).teamOverride ===
        "string" &&
      String((rawDirectives as Record<string, unknown>).teamOverride).trim()
        ? String((rawDirectives as Record<string, unknown>).teamOverride).trim()
        : null;
    agents.set(raw.id, {
      id: raw.id,
      workspaceId: raw.workspaceId,
      ...(typeof raw.cwd === "string" && raw.cwd ? { cwd: raw.cwd } : {}),
      provider: typeof raw.provider === "string" ? raw.provider : null,
      model: typeof raw.model === "string" ? raw.model : null,
      currentModeId:
        typeof raw.currentModeId === "string" ? raw.currentModeId : null,
      thinkingOptionId:
        typeof raw.thinkingOptionId === "string" ? raw.thinkingOptionId : null,
      parentAgentId,
      handoffGroup,
      handoffFrom,
      handoffTo,
      teamOverride,
      status: raw.status ?? "idle",
      requiresAttention:
        Array.isArray(raw.pendingPermissions) &&
        raw.pendingPermissions.length > 0,
      isTeamEnabled,
      isTeamSubagent,
      background: Boolean(raw.background),
    });
  };

  const applySnapshotEntries = (
    entries: ReadonlyArray<{ agent?: unknown }> | undefined,
  ) => {
    removeAll();
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (entry?.agent) {
          recordAgent(
            entry.agent as unknown as Parameters<typeof recordAgent>[0],
          );
        }
      }
    }
    syncPills();
  };

  void client.paseo.agents
    .list({ page: { limit: 200 }, subscribe: {}, signal: lifetime.signal })
    .then((result) => {
      const res = result as unknown as {
        entries?: Array<{ agent?: unknown }>;
        subscription?: {
          subscribe?: (obs: {
            snapshot?: (data: { entries?: Array<{ agent?: unknown }> }) => void;
            update?: (message: {
              type?: string;
              payload?:
                | { kind: "upsert"; agent?: unknown }
                | { kind: "remove"; agentId: string };
            }) => void;
          }) => (() => void) | void;
          release?: () => Promise<void>;
        };
      };
      if (lifetime.signal.aborted) {
        void res.subscription?.release?.().catch(() => {});
        return;
      }
      if (Array.isArray(res.entries) && res.entries.length > 0) {
        applySnapshotEntries(res.entries);
      }
      if (
        res.subscription &&
        typeof res.subscription.subscribe === "function"
      ) {
        releaseStream = res.subscription.release
          ? () => res.subscription!.release!()
          : null;
        const unsub = res.subscription.subscribe({
          snapshot: ({ entries }) => {
            if (lifetime.signal.aborted) return;
            applySnapshotEntries(entries);
          },
          update: (message) => {
            if (lifetime.signal.aborted || message.type !== "agent_update") {
              return;
            }
            const update = message.payload;
            if (!update) return;
            if (update.kind === "upsert" && update.agent) {
              recordAgent(
                update.agent as unknown as Parameters<typeof recordAgent>[0],
              );
              syncPills();
              return;
            }
            if (update.kind === "remove") {
              pills.get(update.agentId)?.remove();
              pills.delete(update.agentId);
              pillSignatures.delete(update.agentId);
              agents.delete(update.agentId);
              syncPills();
            }
          },
        });
        unsubStream = typeof unsub === "function" ? unsub : null;
      }
      return undefined;
    })
    .catch(() => {});

  return () => {
    lifetime.abort();
    unsubStream?.();
    unsubStream = null;
    const rel = releaseStream;
    releaseStream = null;
    if (rel) void rel().catch(() => {});
    relayingAgents.clear();
    removeAll();
  };
}
