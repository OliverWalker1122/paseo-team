import type { PaseoApi } from "@getpaseo/client";
import {
  listWorkspaceAgents,
  hasTeamSubagentIdentity,
} from "./shared/agents.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  controlCoordinatorRecoveryRpc,
  getConfigBundleRpc,
  handoffCoordinatorRpc,
  hasTeamSlashPrefix,
  listHistoryTreesRpc,
  relayCoordinatorRpc,
  saveConfigRpc,
  setConversationPresetRpc,
  startTeamTaskRpc,
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
  watchActiveTreesSubscription,
  watchConversationGraphSubscription,
} from "./shared/contracts.ts";
import { loadConfig, saveConfig } from "./server/config-store.ts";
import { CoordinatorFailoverManager } from "./server/failover.ts";
import {
  buildConfigBundle,
  buildConversationGraphFromMap,
  createHistoryTreePager,
  createRosterTool,
  createTeamAnswerTool,
  createTeamDispatchTool,
  fetchLiveAgentMapOrNull,
  inferTeamRole,
  isResumableClosedAgent,
  listActiveTreesFromMap,
  type LiveAgentRecord,
  notifyConfigChanges,
  parseAgentEntriesToMap,
  resolveConversationDirectives,
  resolveTeamGuideForCwd,
  savedTaskDirectives,
  setConversationPreset,
  startTeamTask,
  subscribeConfigChanges,
  toLiveAgentRecord,
} from "./server/handlers.ts";
import {
  buildCoordinatorRosterHint,
  buildCoordinatorSubagentPermissionNotice,
  buildCoordinatorSubagentQuestionNotice,
  buildDeveloperPrompt,
  buildDevopsPrompt,
  buildExpertPrompt,
  buildReviewerPrompt,
  buildSupersededCoordinatorNotice,
} from "./server/prompts.ts";
import {
  extractPermissionNoticeDetails,
  extractToolInput,
  redactSensitiveText,
} from "./server/redaction.ts";
import { formatPaseoToolName } from "./server/tool-names.ts";

export { extractPermissionNoticeDetails, extractToolInput };

export function extractToolName(req: unknown): string | null {
  if (!req || typeof req !== "object") return null;
  const r = req as Record<string, unknown>;
  let rawName: string | null = null;
  if (typeof r.toolName === "string" && r.toolName) rawName = r.toolName;
  else if (typeof r.name === "string" && r.name) rawName = r.name;
  else if (r.tool && typeof r.tool === "object") {
    const t = r.tool as Record<string, unknown>;
    if (typeof t.name === "string" && t.name) rawName = t.name;
  } else if (typeof r.title === "string" && r.title) rawName = r.title;

  // Unwrap Antigravity's lazy MCP wrapper `call_mcp_tool({ ServerName: "paseo", ToolName: "..." })`
  // so auto-allow, native-dispatch fencing, subagent blocking, and scoped question answers all work.
  if (rawName && /(?:^|__|_|\/|:|\.)call_mcp_tool$/.test(rawName)) {
    const inp =
      r.input && typeof r.input === "object"
        ? (r.input as Record<string, unknown>)
        : null;
    const serverName =
      typeof inp?.ServerName === "string"
        ? inp.ServerName.trim().toLowerCase()
        : typeof inp?.serverName === "string"
          ? inp.serverName.trim().toLowerCase()
          : "";
    const innerTool =
      typeof inp?.ToolName === "string"
        ? inp.ToolName.trim()
        : typeof inp?.toolName === "string"
          ? inp.toolName.trim()
          : "";
    if (innerTool && (!serverName || serverName === "paseo")) {
      return `mcp_paseo_${innerTool}`;
    }
  }
  return rawName;
}

class NativeTeamCreateBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeTeamCreateBlockedError";
  }
}

export function isTeamDispatchTool(toolName: string | null): boolean {
  if (!toolName) return false;
  return /(?:^|__|_|\/|:|\.)paseo_team_dispatch$/.test(toolName);
}

export function isNativeAgentDispatchTool(toolName: string | null): boolean {
  if (!toolName) return false;
  return /(?:^|__|_|\/|:|\.)(?:create_agent|send_agent_prompt)$/.test(toolName);
}

export function isRespondToPermissionTool(toolName: string | null): boolean {
  if (!toolName) return false;
  return /(?:^|__|_|\/|:|\.)respond_to_permission$/.test(toolName);
}

/**
 * Paseo fleet / orchestration tools that team subagents (Developer, Expert,
 * Reviewers) never need. Auto-denying them immediately prevents subagents in
 * `auto` permission mode from stalling indefinitely on stray approval prompts.
 */
export function isSubagentBlockedPaseoTool(toolName: string | null): boolean {
  if (!toolName) return false;
  return /(?:^|__|_|\/|:|\.)(?:paseo_team_roster|paseo_team_dispatch|paseo_team_answer|create_agent|send_agent_prompt|get_agent_status|list_agents|cancel_agent|archive_agent|kill_agent|update_agent|set_agent_mode|get_agent_activity|list_pending_permissions|respond_to_permission|create_workspace|archive_workspace|rename_workspace|update_workspace|create_schedule|delete_schedule|update_schedule|create_heartbeat|delete_heartbeat)$/.test(
    toolName,
  );
}

const CLAUDE_SUBAGENT_DISALLOWED_TOOLS = [
  "mcp__paseo__paseo_team_roster",
  "mcp__paseo__paseo_team_dispatch",
  "mcp__paseo__paseo_team_answer",
  "mcp__paseo__create_agent",
  "mcp__paseo__send_agent_prompt",
  "mcp__paseo__get_agent_status",
  "mcp__paseo__list_agents",
  "mcp__paseo__cancel_agent",
  "mcp__paseo__archive_agent",
  "mcp__paseo__kill_agent",
  "mcp__paseo__update_agent",
  "mcp__paseo__set_agent_mode",
  "mcp__paseo__get_agent_activity",
  "mcp__paseo__list_pending_permissions",
  "mcp__paseo__respond_to_permission",
] as const;

const SUBAGENT_PERMISSION_NOTIFY_DELAY_MS = 30_000;
const MAX_NOTIFIED_PERMISSIONS = 200;

export interface ContributeOptions {
  permissionNotifyDelayMs?: number;
  questionConfirmDelaysMs?: readonly number[];
}

export function isAutoAllowedTeamPermission(options: {
  toolName: string | null;
  isTeamCoordinator: boolean;
  isTeamSubagent: boolean;
}): boolean {
  if (!options.toolName || options.isTeamSubagent) return false;
  if (
    /(?:^|__|_|\/|:|\.)(?:paseo_team_roster|paseo_team_dispatch)$/.test(
      options.toolName,
    )
  ) {
    return true;
  }
  if (!options.isTeamCoordinator) return false;
  return /(?:^|__|_|\/|:|\.)(?:paseo_team_answer|list_providers|list_models|list_profiles|inspect_provider|get_agent_status|get_agent_activity|list_agents|list_hosts|list_workspaces|list_pending_permissions)$/.test(
    options.toolName,
  );
}

type LiveMapListener = (liveMap: Map<string, LiveAgentRecord>) => void;

const ACTIVE_RECONCILE_INTERVAL_MS = 15_000;

interface SharedAgentHub {
  listeners: Set<LiveMapListener>;
  liveMap: Map<string, LiveAgentRecord> | null;
  debounce: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  reconcileTimer: ReturnType<typeof setInterval> | null;
  unsubStream: (() => void) | null;
  unsubLocal: (() => void) | null;
  unsubConfig: (() => void) | null;
  releaseStream: (() => Promise<void>) | null;
  disposed: boolean;
}

function hasActiveAgents(
  liveMap: Map<string, LiveAgentRecord> | null,
): boolean {
  if (!liveMap) return false;
  for (const agent of liveMap.values()) {
    if (agent.background || agent.archivedAt) continue;
    if (
      agent.status === "running" ||
      agent.status === "initializing" ||
      agent.status === "awaiting_permission"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Maintains ONE ref-counted daemon `agents.list({ subscribe: {} })` stream per
 * `PaseoApi` instance. Note: `paseo.agents.subscribe()` alone only listens to
 * locally-forwarded events and never opens a daemon subscription on its own —
 * opening `agents.list({ subscribe: {} })` is what actually streams live
 * `agent_update` (upsert/remove) and reconnect `snapshot` events from Paseo.
 */
function createLiveAgentHubManager() {
  const hubs = new Map<PaseoApi, SharedAgentHub>();

  const teardownHub = (paseo: PaseoApi, hub: SharedAgentHub) => {
    if (hub.disposed) return;
    hub.disposed = true;
    hubs.delete(paseo);
    if (hub.debounce) {
      clearTimeout(hub.debounce);
      hub.debounce = null;
    }
    if (hub.retryTimer) {
      clearTimeout(hub.retryTimer);
      hub.retryTimer = null;
    }
    if (hub.reconcileTimer) {
      clearInterval(hub.reconcileTimer);
      hub.reconcileTimer = null;
    }
    hub.unsubStream?.();
    hub.unsubStream = null;
    hub.unsubLocal?.();
    hub.unsubLocal = null;
    hub.unsubConfig?.();
    hub.unsubConfig = null;
    const release = hub.releaseStream;
    hub.releaseStream = null;
    if (release) {
      void release().catch(() => {});
    }
    hub.listeners.clear();
  };

  const syncReconcileTimer = (paseo: PaseoApi, hub: SharedAgentHub) => {
    if (hub.disposed) return;
    const needsReconcile =
      hub.listeners.size > 0 && hasActiveAgents(hub.liveMap);
    if (needsReconcile && !hub.reconcileTimer) {
      const timer = setInterval(() => {
        if (hub.disposed || hub.listeners.size === 0) return;
        void fetchLiveAgentMapOrNull(paseo).then((fresh) => {
          if (hub.disposed || !fresh) return;
          hub.liveMap = fresh;
          broadcastNow(paseo, hub);
        });
      }, ACTIVE_RECONCILE_INTERVAL_MS);
      if (typeof timer.unref === "function") timer.unref();
      hub.reconcileTimer = timer;
    } else if (!needsReconcile && hub.reconcileTimer) {
      clearInterval(hub.reconcileTimer);
      hub.reconcileTimer = null;
    }
  };

  const broadcastNow = (paseo: PaseoApi, hub: SharedAgentHub) => {
    if (hub.disposed || !hub.liveMap) return;
    syncReconcileTimer(paseo, hub);
    const snapshot = hub.liveMap;
    for (const listener of hub.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore individual listener failure
      }
    }
  };

  const scheduleBroadcast = (paseo: PaseoApi, hub: SharedAgentHub) => {
    if (hub.disposed || hub.debounce) return;
    hub.debounce = setTimeout(() => {
      hub.debounce = null;
      broadcastNow(paseo, hub);
    }, 80);
  };

  const startHubStream = (paseo: PaseoApi, hub: SharedAgentHub) => {
    const applyUpdate = (payload: {
      kind?: string;
      agent?: unknown;
      agentId?: string;
    }) => {
      if (hub.disposed) return;
      if (!hub.liveMap) hub.liveMap = new Map();
      if (payload.kind === "upsert") {
        const rec = toLiveAgentRecord(payload.agent);
        if (rec) {
          hub.liveMap.set(rec.id, rec);
          scheduleBroadcast(paseo, hub);
        }
        return;
      }
      if (payload.kind === "remove" && typeof payload.agentId === "string") {
        if (hub.liveMap.delete(payload.agentId)) {
          scheduleBroadcast(paseo, hub);
        }
      }
    };

    const refreshViaFetch = () => {
      void fetchLiveAgentMapOrNull(paseo).then((fresh) => {
        if (hub.disposed || !fresh) return;
        hub.liveMap = fresh;
        broadcastNow(paseo, hub);
      });
    };

    const openSubscription = () => {
      if (hub.disposed) return;
      void listWorkspaceAgents(paseo, {
        page: { limit: 200 },
        subscribe: {},
      })
        .then((res) => {
          const maybeSub = (
            res as unknown as {
              entries?: Array<{ agent?: unknown }>;
              subscription?: {
                subscribe?: (obs: {
                  snapshot?: (data: {
                    entries?: Array<{ agent?: unknown }>;
                  }) => void;
                  update?: (msg: {
                    type?: string;
                    payload?: {
                      kind?: string;
                      agent?: unknown;
                      agentId?: string;
                    };
                  }) => void;
                }) => () => void;
                release?: () => Promise<void>;
              };
            }
          ).subscription;

          if (hub.disposed) {
            if (maybeSub?.release) void maybeSub.release().catch(() => {});
            return;
          }

          hub.liveMap = parseAgentEntriesToMap(res.entries);
          broadcastNow(paseo, hub);

          if (maybeSub && typeof maybeSub.subscribe === "function") {
            hub.releaseStream = maybeSub.release
              ? () => maybeSub.release!()
              : null;
            hub.unsubStream = maybeSub.subscribe({
              snapshot: (snap) => {
                if (hub.disposed) return;
                hub.liveMap = parseAgentEntriesToMap(snap?.entries);
                broadcastNow(paseo, hub);
              },
              update: (msg) => {
                if (msg?.type === "agent_update" && msg.payload) {
                  applyUpdate(msg.payload);
                }
              },
            });
          } else if (typeof paseo.agents.subscribe === "function") {
            // Fallback for simple test harnesses that emit via agents.subscribe()
            hub.unsubLocal = paseo.agents.subscribe((payload) => {
              if (payload && typeof payload === "object") {
                applyUpdate(
                  payload as {
                    kind?: string;
                    agent?: unknown;
                    agentId?: string;
                  },
                );
              } else {
                refreshViaFetch();
              }
            });
          }
        })
        .catch((err) => {
          if (hub.disposed) return;
          const msg = err instanceof Error ? err.message : String(err);
          if (!/Daemon client closed/i.test(msg)) {
            console.error("[paseo-team] agents.list subscribe failed:", err);
          }
          refreshViaFetch();
          if (!hub.retryTimer) {
            hub.retryTimer = setTimeout(() => {
              hub.retryTimer = null;
              openSubscription();
            }, 2_000);
          }
        });
    };

    hub.unsubConfig = subscribeConfigChanges(() => {
      if (hub.liveMap) broadcastNow(paseo, hub);
      else refreshViaFetch();
    });

    openSubscription();
  };

  return {
    peek(paseo: PaseoApi) {
      return hubs.get(paseo)?.liveMap;
    },
    subscribe(
      paseo: PaseoApi,
      signal: AbortSignal,
      listener: LiveMapListener,
    ): void {
      if (signal.aborted) return;
      let hub = hubs.get(paseo);
      if (!hub) {
        hub = {
          listeners: new Set(),
          liveMap: null,
          debounce: null,
          retryTimer: null,
          reconcileTimer: null,
          unsubStream: null,
          unsubLocal: null,
          unsubConfig: null,
          releaseStream: null,
          disposed: false,
        };
        hubs.set(paseo, hub);
        hub.listeners.add(listener);
        startHubStream(paseo, hub);
      } else {
        hub.listeners.add(listener);
        if (hub.liveMap) {
          listener(hub.liveMap);
        }
      }

      signal.addEventListener(
        "abort",
        () => {
          const current = hubs.get(paseo);
          if (!current) return;
          current.listeners.delete(listener);
          if (current.listeners.size === 0) {
            teardownHub(paseo, current);
          }
        },
        { once: true },
      );
    },
    async refreshForTarget(
      paseo: PaseoApi,
      agentId?: string,
    ): Promise<Map<string, LiveAgentRecord> | null> {
      const hub = hubs.get(paseo);
      const fresh = await fetchLiveAgentMapOrNull(paseo);
      let nextMap: Map<string, LiveAgentRecord> | null = fresh
        ? new Map(fresh)
        : hub?.liveMap
          ? new Map(hub.liveMap)
          : null;

      const trimmedId = agentId?.trim();
      if (trimmedId && (!nextMap || !nextMap.has(trimmedId))) {
        const refreshed = await paseo.agents
          .ref(trimmedId)
          .refresh()
          .catch(() => null);
        const rec = toLiveAgentRecord(refreshed?.agent);
        if (rec) {
          if (!nextMap) nextMap = new Map();
          nextMap.set(rec.id, rec);
        }
      }

      if (hub && !hub.disposed && nextMap) {
        hub.liveMap = nextMap;
        broadcastNow(paseo, hub);
      }
      return nextMap;
    },
    disposeAll(): void {
      for (const [paseo, hub] of [...hubs.entries()]) {
        teardownHub(paseo, hub);
      }
    },
  };
}

interface PendingPermissionWatch {
  readonly permKey: string;
  readonly agentId: string;
  readonly requestId: string;
  timer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}

interface PendingPermissionSnapshotItem {
  id?: string;
  kind?: string;
  name?: string;
  toolName?: string;
  title?: string;
  description?: string;
  input?: Record<string, unknown>;
  detail?: unknown;
}

interface PendingPermissionSnapshot {
  id?: string;
  parentAgentId?: string | null;
  title?: string | null;
  status?: string;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  pendingPermissions?: PendingPermissionSnapshotItem[];
}

function findExactPendingPermission(
  snap: PendingPermissionSnapshot | null | undefined,
  requestId: string,
): { pending: boolean; matched?: PendingPermissionSnapshotItem } {
  if (!snap || snap.archivedAt || snap.status === "closed") {
    return { pending: false };
  }
  if (Array.isArray(snap.pendingPermissions)) {
    const matched = snap.pendingPermissions.find(
      (p) => typeof p?.id === "string" && p.id === requestId,
    );
    return { pending: Boolean(matched), matched };
  }
  return { pending: snap.status === "awaiting_permission" };
}

export default function contribute(
  server: PluginServerContext,
  options?: ContributeOptions,
) {
  const cleanups: (() => void)[] = [];
  let pluginDisposed = false;
  const permissionNotifyDelayMs =
    options?.permissionNotifyDelayMs ?? SUBAGENT_PERMISSION_NOTIFY_DELAY_MS;
  const permissionWatches = new Map<string, PendingPermissionWatch>();
  const notifiedPermissions = new Set<string>();

  const cancelPermissionWatch = (agentId: string, requestId: string) => {
    const key = `${agentId}:${requestId}`;
    const watch = permissionWatches.get(key);
    if (watch) {
      watch.cancelled = true;
      if (watch.timer) {
        clearTimeout(watch.timer);
        watch.timer = null;
      }
      permissionWatches.delete(key);
    }
  };

  const cancelPermissionWatchesForAgent = (agentId: string) => {
    const prefix = `${agentId}:`;
    for (const [key, watch] of [...permissionWatches.entries()]) {
      if (key.startsWith(prefix)) {
        watch.cancelled = true;
        if (watch.timer) {
          clearTimeout(watch.timer);
          watch.timer = null;
        }
        permissionWatches.delete(key);
      }
    }
  };

  cleanups.push(() => {
    pluginDisposed = true;
    for (const watch of permissionWatches.values()) {
      watch.cancelled = true;
      if (watch.timer) {
        clearTimeout(watch.timer);
        watch.timer = null;
      }
    }
    permissionWatches.clear();
    notifiedPermissions.clear();
  });

  const liveAgentHubs = createLiveAgentHubManager();
  cleanups.push(() => liveAgentHubs.disposeAll());

  const failover = new CoordinatorFailoverManager({
    onStateChange: () => notifyConfigChanges(),
  });
  cleanups.push(() => failover.dispose());

  const historyPager = createHistoryTreePager();
  cleanups.push(() => historyPager.dispose());
  server.handle(listHistoryTreesRpc, (input, { paseo }) =>
    historyPager.listHistoryTrees(paseo, input, () => ({
      liveMap: liveAgentHubs.peek(paseo),
      recoveryStates: failover.getAllRecoveryStates(),
    })),
  );

  server.handle(getConfigBundleRpc, async ({ cwd }, { paseo }) => {
    return buildConfigBundle(paseo, cwd);
  });

  server.handle(
    saveConfigRpc,
    async ({ config, cwd, expectedRevision }, { paseo }) => {
      const saved = saveConfig(config, undefined, expectedRevision);
      notifyConfigChanges();
      return buildConfigBundle(paseo, cwd, saved);
    },
  );

  server.handle(startTeamTaskRpc, async (input, { paseo }) => {
    return failover.runInCoordinatorLock(paseo, { id: input.agentId }, () =>
      startTeamTask(paseo, {
        ...input,
        providerCooldowns: failover.getProviderCooldowns(),
        onRosterSeen: (agentId, snapshot) =>
          failover.recordSeenRoster(agentId, snapshot),
      }),
    );
  });

  server.handle(setConversationPresetRpc, async (input, { paseo }) => {
    return failover.runInCoordinatorLock(paseo, { id: input.agentId }, () =>
      setConversationPreset(paseo, input, {
        resolveSupersededTarget: (client, agentId, metaHint) =>
          failover.resolveSupersededTarget(client, agentId, metaHint),
      }),
    );
  });

  server.handle(handoffCoordinatorRpc, async (input, { paseo }) => {
    return failover.manualHandoff(paseo, input);
  });

  server.handle(relayCoordinatorRpc, async (input, { paseo }) => {
    return failover.startFreshCoordinatorRelay(paseo, input);
  });

  server.handle(controlCoordinatorRecoveryRpc, async (input, { paseo }) => {
    return failover.controlRecovery(paseo, input);
  });

  server.handle(
    watchConversationGraphSubscription,
    (input, { paseo, push, signal }) => {
      let pushing = false;
      let pendingMap: Map<string, LiveAgentRecord> | null = null;
      let lastSerialized: string | null = null;
      let didSelfHealRefresh = false;

      const deliver = async (initialMap: Map<string, LiveAgentRecord>) => {
        if (signal.aborted) return;
        if (pushing) {
          pendingMap = initialMap;
          return;
        }
        pushing = true;
        let currentMap: Map<string, LiveAgentRecord> | null = initialMap;
        try {
          while (currentMap && !signal.aborted) {
            let payload = buildConversationGraphFromMap(
              currentMap,
              input,
              failover.getAllRecoveryStates(),
            );
            // Self-heal once per subscription if an explicitly requested agent
            // is missing or unresolved in the cached hub map (e.g. relay/reconnect).
            if (
              !payload.tree &&
              !didSelfHealRefresh &&
              (input.agentId?.trim() || input.workspaceId?.trim())
            ) {
              didSelfHealRefresh = true;
              const healed = await liveAgentHubs.refreshForTarget(
                paseo,
                input.agentId,
              );
              if (signal.aborted) return;
              if (healed) {
                currentMap = healed;
                payload = buildConversationGraphFromMap(
                  healed,
                  input,
                  failover.getAllRecoveryStates(),
                );
              }
              if (!payload.tree && input.agentId?.trim()) {
                const rec = currentMap.get(input.agentId.trim());
                console.warn(
                  "[paseo-team] conversation graph unresolved:",
                  JSON.stringify({
                    agentId: input.agentId,
                    workspaceId: input.workspaceId ?? null,
                    liveMapSize: currentMap.size,
                    found: Boolean(rec),
                    foundWs: rec?.workspaceId ?? null,
                    isTeamEnabled: rec?.isTeamEnabled ?? null,
                  }),
                );
              }
            }
            const serialized = JSON.stringify(payload);
            if (serialized !== lastSerialized) {
              await push({
                ...payload,
                timestamp: new Date().toISOString(),
              });
              lastSerialized = serialized;
            }
            currentMap = pendingMap;
            pendingMap = null;
          }
        } catch {
          // Ignore push errors after disconnect
        } finally {
          pushing = false;
        }
      };

      liveAgentHubs.subscribe(paseo, signal, (liveMap) => {
        void deliver(liveMap);
      });
    },
  );

  server.handle(
    watchActiveTreesSubscription,
    (input, { paseo, push, signal }) => {
      let pushing = false;
      let pendingMap: Map<string, LiveAgentRecord> | null = null;
      let lastSerialized: string | null = null;

      const deliver = async (initialMap: Map<string, LiveAgentRecord>) => {
        if (signal.aborted) return;
        if (pushing) {
          pendingMap = initialMap;
          return;
        }
        pushing = true;
        let currentMap: Map<string, LiveAgentRecord> | null = initialMap;
        try {
          while (currentMap && !signal.aborted) {
            const trees = listActiveTreesFromMap(currentMap, {
              ...input,
              recoveryStates: failover.getAllRecoveryStates(),
            });
            const serialized = JSON.stringify(trees);
            if (serialized !== lastSerialized) {
              await push({
                trees,
                timestamp: new Date().toISOString(),
              });
              lastSerialized = serialized;
            }
            currentMap = pendingMap;
            pendingMap = null;
          }
        } catch {
          // Ignore push errors after disconnect
        } finally {
          pushing = false;
        }
      };

      liveAgentHubs.subscribe(paseo, signal, (liveMap) => {
        void deliver(liveMap);
      });
    },
  );

  const rosterTool = createRosterTool({
    getProviderCooldowns: () => failover.getProviderCooldowns(),
    onRosterSeen: (agentId, snapshot) =>
      failover.recordSeenRoster(agentId, snapshot),
  });
  const dispatchTool = createTeamDispatchTool({
    getProviderCooldowns: () => failover.getProviderCooldowns(),
    rosterSync: failover.getRosterSyncPort(),
    runInCoordinatorLock: (paseo, agent, task) =>
      failover.runInCoordinatorLock(paseo, agent, task),
    resolveSupersededTarget: (paseo, agentId, metaHint) =>
      failover.resolveSupersededTarget(paseo, agentId, metaHint),
    resolveCurrentSubagentId: (paseo, subagentId) =>
      failover.resolveCurrentCoordinatorId(paseo, subagentId),
  });
  const answerTool = createTeamAnswerTool({
    runInCoordinatorLock: (paseo, agent, task) =>
      failover.runInCoordinatorLock(paseo, agent, task),
    resolveSupersededTarget: (paseo, agentId, metaHint) =>
      failover.resolveSupersededTarget(paseo, agentId, metaHint),
    resolveCurrentSubagentId: (paseo, subagentId) =>
      failover.resolveCurrentCoordinatorId(paseo, subagentId),
    onQuestionResolved: (opts) =>
      failover.onSubagentQuestionResolvedLocked(opts),
    confirmDelaysMs: options?.questionConfirmDelaysMs,
  });

  cleanups.push(
    server.addHook("agent.create.before", async ({ request }) => {
      if (request.config?.provider !== "claude") {
        return undefined;
      }
      const isTeamSub =
        request.metadata?.[TEAM_SUBAGENT_METADATA_KEY] === true ||
        request.metadata?.[TEAM_DISPATCHED_METADATA_KEY] === true;
      const isTeamCoord =
        !isTeamSub &&
        (request.metadata?.[TEAM_ENABLED_METADATA_KEY] === true ||
          hasTeamSlashPrefix(request.config?.title ?? ""));
      if (!isTeamCoord && !isTeamSub) {
        return undefined;
      }
      const prevOpts = (request.config.providerOptions ?? {}) as Record<
        string,
        unknown
      >;
      const prevDisallowed = Array.isArray(prevOpts.disallowedTools)
        ? prevOpts.disallowedTools.filter(
            (t): t is string => typeof t === "string",
          )
        : [];
      const blockedTools = isTeamSub
        ? CLAUDE_SUBAGENT_DISALLOWED_TOOLS
        : ["mcp__paseo__create_agent", "mcp__paseo__send_agent_prompt"];
      const disallowedTools = [
        ...new Set([...prevDisallowed, ...blockedTools]),
      ];
      return {
        ...request,
        config: {
          ...request.config,
          providerOptions: {
            ...prevOpts,
            disallowedTools,
          },
        },
      };
    }),
  );

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      try {
        if (request.purpose === "history" || request.background) {
          return undefined;
        }

        const labels = request.labels ?? {};
        const parentAgentId = labels["paseo.parent-agent-id"];

        // 0. Superseded agents (coordinator OR subagent left visible in place
        //    after handoff) get a strict read-only notice and ZERO plugin tools.
        const handedOffTo = failover.getHandedOffTarget(
          request.agentId,
          request.metadata as Record<string, unknown> | undefined,
        );
        if (handedOffTo) {
          const notice = buildSupersededCoordinatorNotice(handedOffTo);
          const existingPrompts = request.appendSystemPrompt ?? [];
          const hasTools = (request.tools ?? []).length > 0;
          if (existingPrompts.includes(notice) && !hasTools) {
            return undefined;
          }
          return {
            ...request,
            tools: [],
            appendSystemPrompt: existingPrompts.includes(notice)
              ? existingPrompts
              : [...existingPrompts, notice],
          };
        }

        // 1. Team subagents get their concise role guide and ZERO custom plugin tools.
        //    Also block any native `create_agent` call from a Team coordinator (active or
        //    superseded) synchronously BEFORE Paseo registers a host finishSubscription.
        let parentSnapCache:
          | {
              workspaceId?: string;
              provider?: string;
              title?: string;
              metadata?: Record<string, unknown>;
            }
          | null
          | undefined;
        const loadParentSnap = async () => {
          if (parentSnapCache !== undefined) return parentSnapCache;
          if (!parentAgentId) {
            parentSnapCache = null;
            return null;
          }
          const fetched = await paseo.agents
            .ref(parentAgentId)
            .refresh()
            .catch(() => null);
          parentSnapCache =
            (fetched?.agent as
              | {
                  workspaceId?: string;
                  provider?: string;
                  title?: string;
                  metadata?: Record<string, unknown>;
                }
              | undefined) ?? null;
          return parentSnapCache;
        };

        if (
          request.reason === "create" &&
          parentAgentId &&
          request.metadata?.[TEAM_DISPATCHED_METADATA_KEY] !== true
        ) {
          const parentSnap = await loadParentSnap();
          const parentWs = parentSnap?.workspaceId;
          const sameWorkspace = !parentWs || parentWs === request.workspaceId;
          const parentIsTeamOrSuperseded = Boolean(
            parentSnap?.metadata?.[TEAM_ENABLED_METADATA_KEY] === true ||
            parentSnap?.metadata?.[TEAM_HANDOFF_TO_METADATA_KEY] ||
            parentSnap?.metadata?.[TEAM_HANDOFF_GROUP_METADATA_KEY] ||
            failover.isHandedOff(
              parentAgentId,
              parentSnap?.metadata as Record<string, unknown> | undefined,
            ) ||
            hasTeamSlashPrefix(parentSnap?.title ?? ""),
          );
          if (
            parentIsTeamOrSuperseded &&
            (sameWorkspace || inferTeamRole({ labels, title: request.title }))
          ) {
            const parentDispatchTool = formatPaseoToolName(
              "paseo_team_dispatch",
              parentSnap?.provider,
            );
            throw new NativeTeamCreateBlockedError(
              `In Paseo Team mode, dispatch subagents via \`${parentDispatchTool}\` instead of native \`create_agent\`.`,
            );
          }
        }

        let subagentRole = inferTeamRole({ labels });
        if (!subagentRole && parentAgentId) {
          const titleRole = inferTeamRole({ title: request.title });
          if (titleRole) {
            const parentSnap = await loadParentSnap();
            const parentIsTeam = Boolean(
              parentSnap?.metadata?.[TEAM_ENABLED_METADATA_KEY] === true ||
              parentSnap?.metadata?.[TEAM_HANDOFF_GROUP_METADATA_KEY] ||
              hasTeamSlashPrefix(parentSnap?.title ?? ""),
            );
            if (parentIsTeam) {
              subagentRole = titleRole;
            }
          }
        }
        if (subagentRole) {
          // Non-blocking tag (never await setMetadata inside agent.open.before) so the
          // subagent composer hides the Team toggle without delaying session open.
          if (request.metadata?.[TEAM_SUBAGENT_METADATA_KEY] !== true) {
            const subHandle = paseo.agents.ref(request.agentId);
            if (typeof subHandle.setMetadata === "function") {
              void subHandle
                .setMetadata({ [TEAM_SUBAGENT_METADATA_KEY]: true })
                .catch(() => {});
            }
          }
          const prompt =
            subagentRole === "developer"
              ? buildDeveloperPrompt()
              : subagentRole === "devops"
                ? buildDevopsPrompt()
                : subagentRole === "expert"
                  ? buildExpertPrompt()
                  : buildReviewerPrompt({
                      stage: subagentRole === "plan-reviewer" ? "plan" : "code",
                    });
          return {
            ...request,
            tools: [],
            appendSystemPrompt: request.appendSystemPrompt?.includes(prompt)
              ? request.appendSystemPrompt
              : [...(request.appendSystemPrompt ?? []), prompt],
          };
        }

        // 2. Same-workspace non-team subagents stay untouched; cross-workspace root spawns
        //    (e.g. a new worktree coordinator) proceed like top-level chats.
        if (parentAgentId) {
          const parentSnap = await loadParentSnap();
          const parentWs = parentSnap?.workspaceId;
          if (!parentWs || parentWs === request.workspaceId) {
            return undefined;
          }
        }

        // 3. Top-level / cross-workspace interactive chats:
        //    - When Team mode is ON (composer toggle, `/paseo-team`, or backup handoff),
        //      directly inject the complete protocol + resolved role model roster (zero extra turns!).
        //    - Otherwise inject only the 1-line hint; attach both `paseo_team_roster` and
        //      `paseo_team_dispatch` so mid-chat `/paseo-team` works without needing a reload.
        const teamEnabled =
          request.metadata?.[TEAM_ENABLED_METADATA_KEY] === true ||
          hasTeamSlashPrefix(request.title ?? "");
        const existingTools = request.tools ?? [];
        const hasRosterTool = existingTools.some(
          (t) => t.name === "paseo_team_roster",
        );
        const hasDispatchTool = existingTools.some(
          (t) => t.name === "paseo_team_dispatch",
        );
        const hasAnswerTool = existingTools.some(
          (t) => t.name === "paseo_team_answer",
        );
        const existingPrompts = request.appendSystemPrompt ?? [];
        let guide = buildCoordinatorRosterHint(request.provider);

        if (teamEnabled && request.cwd) {
          const persistedDirectives = savedTaskDirectives(request.metadata);
          const directives = resolveConversationDirectives(
            request.metadata,
            request.title,
          );
          let validTeamOverride = directives.teamOverride;
          if (validTeamOverride) {
            try {
              const { config } = loadConfig();
              if (!Object.hasOwn(config.teams, validTeamOverride)) {
                validTeamOverride = undefined;
              }
            } catch {
              // Keep existing override if config read fails; resolveTeamGuideForCwd handles errors.
            }
          }
          const openMetadataPatch: {
            [TEAM_ENABLED_METADATA_KEY]?: true;
            [TEAM_DIRECTIVES_METADATA_KEY]?: ReturnType<
              typeof resolveConversationDirectives
            >;
          } = {};
          if (request.metadata?.[TEAM_ENABLED_METADATA_KEY] !== true) {
            openMetadataPatch[TEAM_ENABLED_METADATA_KEY] = true;
          }
          if (persistedDirectives === undefined && validTeamOverride) {
            openMetadataPatch[TEAM_DIRECTIVES_METADATA_KEY] = {
              ...directives,
              teamOverride: validTeamOverride,
            };
          }
          if (Object.keys(openMetadataPatch).length > 0) {
            const coordHandle = paseo.agents.ref(request.agentId);
            if (typeof coordHandle.setMetadata === "function") {
              void coordHandle.setMetadata(openMetadataPatch).catch(() => {});
            }
          }
          try {
            const resolved = await resolveTeamGuideForCwd(paseo, request.cwd, {
              ...directives,
              teamOverride: validTeamOverride,
              provider: request.provider,
              // Keep appendSystemPrompt prefix 100% static across reopens;
              // live quota failover still runs dynamically inside paseo_team_dispatch.
              includeLiveQuotaStatus: false,
            });
            guide = resolved.guide;
            if (resolved.rosterSnapshot) {
              failover.recordSeenRoster(
                request.agentId,
                resolved.rosterSnapshot,
              );
            }
          } catch {
            // Retain the activation hint when the preset cannot be resolved.
          }
        }

        const prompts = [...existingPrompts];
        let promptChanged = false;
        if (!prompts.includes(guide)) {
          prompts.push(guide);
          promptChanged = true;
        }
        // Consume only when assembling the enabled coordinator's open prompt.
        // Reload success is tracked separately because this hook runs before it resolves.
        const postCompactNote = teamEnabled
          ? failover.consumePostCompactSystemNote(request.agentId)
          : null;
        if (postCompactNote && !prompts.includes(postCompactNote)) {
          prompts.push(postCompactNote);
          promptChanged = true;
        }
        if (
          !promptChanged &&
          hasRosterTool &&
          hasDispatchTool &&
          hasAnswerTool
        ) {
          return undefined;
        }
        const nextTools = [
          ...existingTools,
          ...(hasRosterTool ? [] : [rosterTool]),
          ...(hasDispatchTool ? [] : [dispatchTool]),
          ...(hasAnswerTool ? [] : [answerTool]),
        ];
        return {
          ...request,
          appendSystemPrompt: prompts,
          tools: nextTools,
        };
      } catch (err) {
        if (err instanceof NativeTeamCreateBlockedError) {
          throw err;
        }
        console.error("[paseo-team] agent.open.before error:", err);
        return undefined;
      }
    }),
  );

  cleanups.push(
    server.addHook(
      "agent.permission.before",
      async ({ agent, request }, { paseo }) => {
        try {
          const isTeamSubagent = Boolean(
            agent.metadata?.[TEAM_SUBAGENT_METADATA_KEY] === true ||
            (agent.parentAgentId && inferTeamRole({ title: agent.title })),
          );

          // Anti-split-brain guard: a superseded coordinator left visible in place
          // must never auto-approve or interact with any permission kind after handoff.
          const handedOffTo =
            failover.getHandedOffTarget(
              agent.id,
              agent.metadata as Record<string, unknown> | undefined,
            ) ??
            (typeof agent.metadata?.[TEAM_HANDOFF_TO_METADATA_KEY] === "string"
              ? (agent.metadata[TEAM_HANDOFF_TO_METADATA_KEY] as string)
              : null);
          if (handedOffTo) {
            const denyAction = Array.isArray(request.actions)
              ? request.actions.find((a) => a.behavior === "deny")
              : undefined;
            await paseo.agents
              .ref(agent.id)
              .respondToPermission({
                requestId: request.id,
                response: {
                  behavior: "deny",
                  message: `Coordinator already handed off to ${handedOffTo}.`,
                  ...(denyAction?.id
                    ? { selectedActionId: denyAction.id }
                    : {}),
                },
              })
              .catch(() => {});
            return;
          }

          // Track post-turn interactive cards (`question` / `plan`) against the
          // subagent's current TurnFence epoch before any async hops.
          if (
            isTeamSubagent &&
            (request.kind === "question" || request.kind === "plan")
          ) {
            failover.trackInteractivePermission({
              agentId: agent.id,
              requestId: request.id,
              kind: request.kind,
            });
          }

          // 0. Native subagent questions (`request.kind === "question"`): route the
          //    original question ID & payload to the current active coordinator so
          //    it can formally answer and close the question card via Paseo.
          if (request.kind === "question") {
            if (!isTeamSubagent) return;
            const childSnap = (
              await paseo.agents
                .ref(agent.id)
                .refresh()
                .catch(() => null)
            )?.agent as
              | {
                  id?: string;
                  parentAgentId?: string | null;
                  title?: string | null;
                  archivedAt?: string | null;
                  labels?: Record<string, string>;
                  pendingPermissions?: Array<{ id?: string; kind?: string }>;
                }
              | undefined;
            if (
              !childSnap ||
              childSnap.archivedAt ||
              !Array.isArray(childSnap.pendingPermissions) ||
              !childSnap.pendingPermissions.some((p) => p?.id === request.id)
            ) {
              return;
            }
            const rawParentId =
              agent.parentAgentId ||
              childSnap.parentAgentId ||
              childSnap.labels?.["paseo.parent-agent-id"] ||
              null;
            if (!rawParentId) return;

            const activeCoordId = await failover.resolveCurrentCoordinatorId(
              paseo,
              rawParentId,
            );
            if (!activeCoordId || activeCoordId === agent.id) return;

            const questionKey = `question:${agent.id}:${request.id}`;
            if (notifiedPermissions.has(questionKey)) return;

            const coordSnap = (
              await paseo.agents
                .ref(activeCoordId)
                .refresh()
                .catch(() => null)
            )?.agent as
              | {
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
                }
              | undefined;
            if (
              !coordSnap ||
              coordSnap.archivedAt ||
              (coordSnap.status === "closed" &&
                !isResumableClosedAgent(coordSnap))
            ) {
              return;
            }
            if (
              coordSnap.provider &&
              failover.getProviderCooldowns().has(coordSnap.provider)
            ) {
              return;
            }

            const role =
              inferTeamRole({
                labels: childSnap.labels,
                title: childSnap.title?.trim() || agent.title?.trim(),
              }) ?? "subagent";
            const rawInputJson = redactSensitiveText(
              JSON.stringify(
                (request as { input?: unknown }).input ?? {},
                null,
                2,
              ),
            );
            const notice = buildCoordinatorSubagentQuestionNotice({
              role,
              agentId: agent.id,
              title: childSnap.title?.trim() || agent.title?.trim() || role,
              requestId: request.id,
              inputJson: rawInputJson,
              coordinatorProvider: coordSnap.provider,
            });
            await failover.notifyCoordinator(
              paseo,
              activeCoordId,
              agent.id,
              notice,
              `paseo-team:${questionKey}`,
              coordSnap.provider,
            );
            notifiedPermissions.add(questionKey);
            if (notifiedPermissions.size > MAX_NOTIFIED_PERMISSIONS) {
              const first = notifiedPermissions.values().next().value;
              if (first) notifiedPermissions.delete(first);
            }
            return;
          }

          if (
            request.kind !== "tool" &&
            request.kind !== "other" &&
            request.kind !== "plan" &&
            request.kind !== "mode"
          ) {
            return;
          }
          const isToolLikeRequest =
            request.kind === "tool" || request.kind === "other";
          const toolName = isToolLikeRequest
            ? extractToolName(request)
            : (extractToolName(request) ?? request.kind);

          const isTeamCoordinator =
            agent.metadata?.[TEAM_ENABLED_METADATA_KEY] === true ||
            hasTeamSlashPrefix(agent.title ?? "");

          if (
            isToolLikeRequest &&
            isTeamSubagent &&
            isSubagentBlockedPaseoTool(toolName)
          ) {
            const denyAction = Array.isArray(request.actions)
              ? request.actions.find((a) => a.behavior === "deny")
              : undefined;
            await paseo.agents
              .ref(agent.id)
              .respondToPermission({
                requestId: request.id,
                response: {
                  behavior: "deny",
                  message:
                    "Team subagents should not call Paseo agent or workspace management tools. Continue working directly on repository files for your assignment.",
                  ...(denyAction?.id
                    ? { selectedActionId: denyAction.id }
                    : {}),
                },
              })
              .catch(() => {});
            return;
          }

          if (
            isToolLikeRequest &&
            isTeamCoordinator &&
            !isTeamSubagent &&
            failover.isFreshRelayPending(agent.id) &&
            (isTeamDispatchTool(toolName) ||
              isNativeAgentDispatchTool(toolName))
          ) {
            const denyAction = Array.isArray(request.actions)
              ? request.actions.find((a) => a.behavior === "deny")
              : undefined;
            await paseo.agents
              .ref(agent.id)
              .respondToPermission({
                requestId: request.id,
                response: {
                  behavior: "deny",
                  message:
                    "Fresh coordinator handoff checklist is in progress. Output the handoff checklist directly without dispatching subagents.",
                  ...(denyAction?.id
                    ? { selectedActionId: denyAction.id }
                    : {}),
                },
              })
              .catch(() => {});
            return;
          }

          if (
            isToolLikeRequest &&
            isTeamCoordinator &&
            !isTeamSubagent &&
            isNativeAgentDispatchTool(toolName)
          ) {
            const denyAction = Array.isArray(request.actions)
              ? request.actions.find((a) => a.behavior === "deny")
              : undefined;
            const dispatchToolName = formatPaseoToolName(
              "paseo_team_dispatch",
              agent.provider,
            );
            await paseo.agents
              .ref(agent.id)
              .respondToPermission({
                requestId: request.id,
                response: {
                  behavior: "deny",
                  message: `Use \`${dispatchToolName}\` instead of native \`create_agent\` / \`send_agent_prompt\` in Paseo Team mode.`,
                  ...(denyAction?.id
                    ? { selectedActionId: denyAction.id }
                    : {}),
                },
              })
              .catch(() => {});
            return;
          }

          if (
            isToolLikeRequest &&
            isAutoAllowedTeamPermission({
              toolName,
              isTeamCoordinator,
              isTeamSubagent,
            })
          ) {
            const allowAction = Array.isArray(request.actions)
              ? request.actions.find((a) => a.behavior === "allow")
              : undefined;
            await paseo.agents
              .ref(agent.id)
              .respondToPermission({
                requestId: request.id,
                response: {
                  behavior: "allow",
                  ...(allowAction?.id
                    ? { selectedActionId: allowAction.id }
                    : {}),
                },
              })
              .catch(() => {});
            return;
          }

          // Scoped auto-allow: let an active Team coordinator formally answer
          // a pending `question` raised by one of its own team subagents via
          // `respond_to_permission` — NEVER auto-allow tool/plan permission approvals!
          if (
            isToolLikeRequest &&
            isTeamCoordinator &&
            !isTeamSubagent &&
            isRespondToPermissionTool(toolName)
          ) {
            const inputObj = extractToolInput(request);
            const targetAgentId =
              typeof inputObj?.agentId === "string"
                ? inputObj.agentId.trim()
                : "";
            const targetRequestId =
              typeof inputObj?.requestId === "string"
                ? inputObj.requestId.trim()
                : "";
            if (targetAgentId && targetRequestId) {
              const targetSnap = (
                await paseo.agents
                  .ref(targetAgentId)
                  .refresh()
                  .catch(() => null)
              )?.agent as
                | {
                    parentAgentId?: string | null;
                    archivedAt?: string | null;
                    labels?: Record<string, string>;
                    metadata?: Record<string, unknown>;
                    pendingPermissions?: Array<{ id?: string; kind?: string }>;
                  }
                | undefined;
              const targetParentId =
                targetSnap?.parentAgentId ||
                targetSnap?.labels?.["paseo.parent-agent-id"] ||
                null;
              const targetOwnerId = targetParentId
                ? await failover.resolveCurrentCoordinatorId(
                    paseo,
                    targetParentId,
                  )
                : null;
              const isOwnSubagent = Boolean(
                targetSnap &&
                !targetSnap.archivedAt &&
                targetOwnerId === agent.id &&
                hasTeamSubagentIdentity(targetSnap.metadata, targetSnap.labels),
              );
              const isPendingQuestion = Boolean(
                isOwnSubagent &&
                Array.isArray(targetSnap?.pendingPermissions) &&
                targetSnap.pendingPermissions.some(
                  (p) => p?.id === targetRequestId && p?.kind === "question",
                ),
              );
              if (isPendingQuestion) {
                const allowAction = Array.isArray(request.actions)
                  ? request.actions.find((a) => a.behavior === "allow")
                  : undefined;
                await paseo.agents
                  .ref(agent.id)
                  .respondToPermission({
                    requestId: request.id,
                    response: {
                      behavior: "allow",
                      ...(allowAction?.id
                        ? { selectedActionId: allowAction.id }
                        : {}),
                    },
                  })
                  .catch(() => {});
                return;
              }
            }
          }

          // If a Team subagent hits a manual approval prompt (`tool`, `other`,
          // `plan`, or `mode`), arm a cancellable watch to notify the active
          // coordinator after a short grace period so nobody stalls blindly.
          if (isTeamSubagent && permissionNotifyDelayMs >= 0) {
            const permKey = `${agent.id}:${request.id}`;
            if (
              !permissionWatches.has(permKey) &&
              !notifiedPermissions.has(permKey)
            ) {
              const watch: PendingPermissionWatch = {
                permKey,
                agentId: agent.id,
                requestId: request.id,
                timer: null,
                cancelled: false,
              };
              const timer = setTimeout(() => {
                watch.timer = null;
                if (
                  watch.cancelled ||
                  pluginDisposed ||
                  notifiedPermissions.has(permKey)
                ) {
                  if (permissionWatches.get(permKey) === watch) {
                    permissionWatches.delete(permKey);
                  }
                  return;
                }
                void (async () => {
                  try {
                    const snap = (
                      await paseo.agents
                        .ref(agent.id)
                        .refresh()
                        .catch(() => null)
                    )?.agent as PendingPermissionSnapshot | undefined;
                    if (watch.cancelled || pluginDisposed) return;

                    const initialCheck = findExactPendingPermission(
                      snap,
                      request.id,
                    );
                    if (!initialCheck.pending || !snap) return;

                    const rawParentId =
                      agent.parentAgentId ||
                      snap.parentAgentId ||
                      snap.labels?.["paseo.parent-agent-id"] ||
                      null;
                    if (!rawParentId) return;

                    const activeCoordId =
                      await failover.resolveCurrentCoordinatorId(
                        paseo,
                        rawParentId,
                      );
                    if (
                      watch.cancelled ||
                      pluginDisposed ||
                      !activeCoordId ||
                      activeCoordId === agent.id
                    ) {
                      return;
                    }

                    const coordSnap = (
                      await paseo.agents
                        .ref(activeCoordId)
                        .refresh()
                        .catch(() => null)
                    )?.agent as
                      | {
                          id?: string;
                          provider?: string;
                          title?: string | null;
                          status?: string;
                          archivedAt?: string | null;
                          capabilities?: {
                            supportsSessionPersistence?: boolean;
                          };
                          persistence?: {
                            sessionId?: string | null;
                            nativeHandle?: string | null;
                          };
                        }
                      | undefined;
                    if (
                      watch.cancelled ||
                      pluginDisposed ||
                      !coordSnap ||
                      coordSnap.archivedAt ||
                      (coordSnap.status === "closed" &&
                        !isResumableClosedAgent(coordSnap))
                    ) {
                      return;
                    }
                    if (
                      coordSnap.provider &&
                      failover.getProviderCooldowns().has(coordSnap.provider)
                    ) {
                      return;
                    }

                    // Secondary exact-match verification right before sending so
                    // a request resolved or swapped to request B during the awaits
                    // above can never leak a stale alert for request A.
                    const finalSnap = (
                      await paseo.agents
                        .ref(agent.id)
                        .refresh()
                        .catch(() => null)
                    )?.agent as PendingPermissionSnapshot | undefined;
                    if (
                      watch.cancelled ||
                      pluginDisposed ||
                      notifiedPermissions.has(permKey)
                    ) {
                      return;
                    }
                    const finalCheck = findExactPendingPermission(
                      finalSnap,
                      request.id,
                    );
                    if (!finalCheck.pending || !finalSnap) return;

                    notifiedPermissions.add(permKey);
                    if (notifiedPermissions.size > MAX_NOTIFIED_PERMISSIONS) {
                      const first = notifiedPermissions.values().next().value;
                      if (first) notifiedPermissions.delete(first);
                    }

                    const role =
                      inferTeamRole({
                        labels: finalSnap.labels,
                        title: finalSnap.title?.trim() || agent.title?.trim(),
                      }) ?? "subagent";
                    const resolvedToolName =
                      toolName ?? extractToolName(finalCheck.matched);
                    const details = extractPermissionNoticeDetails({
                      pendingItem: finalCheck.matched,
                      request,
                      toolName: resolvedToolName,
                    });
                    const notice = buildCoordinatorSubagentPermissionNotice({
                      role,
                      agentId: agent.id,
                      title:
                        finalSnap.title?.trim() || agent.title?.trim() || role,
                      toolName: resolvedToolName,
                      description: details.description,
                      inputSummary: details.inputSummary,
                    });
                    await failover
                      .notifyCoordinator(
                        paseo,
                        activeCoordId,
                        agent.id,
                        notice,
                        `paseo-team:permission:${permKey}`,
                        coordSnap.provider,
                      )
                      .catch(() => {});
                  } finally {
                    if (permissionWatches.get(permKey) === watch) {
                      permissionWatches.delete(permKey);
                    }
                  }
                })();
              }, permissionNotifyDelayMs);
              if (typeof timer.unref === "function") timer.unref();
              watch.timer = timer;
              permissionWatches.set(permKey, watch);
            }
          }
        } catch (err) {
          console.error("[paseo-team] agent.permission.before error:", err);
        }
      },
    ),
  );

  cleanups.push(
    server.addHook("agent.permission.after", async (event, { paseo }) => {
      try {
        cancelPermissionWatch(event.agent.id, event.requestId);
        await failover.onPermissionResolved(event, paseo);
      } catch (err) {
        console.error("[paseo-team] agent.permission.after error:", err);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      cancelPermissionWatchesForAgent(agent.id);
      failover.onTurnStarted(agent.id, turnId);
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      try {
        cancelPermissionWatchesForAgent(event.agent.id);
        await failover.onTurnEnded(event, paseo);
      } catch (err) {
        console.error("[paseo-team] agent.turn.after error:", err);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
      cancelPermissionWatchesForAgent(agent.id);
      failover.onAgentClosedOrArchived(agent.id, paseo);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      cancelPermissionWatchesForAgent(agent.id);
      failover.onAgentClosedOrArchived(agent.id, paseo);
    }),
  );

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
