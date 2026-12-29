import type {
  PluginClientContext,
  PluginSubscriptionHandle,
} from "@getpaseo/plugin/client";
import {
  type AgentTreeSnapshotDto,
  watchActiveTreesSubscription,
} from "../shared/contracts.ts";

export interface WorkspaceBadgeSnapshot {
  readonly waitingReset: boolean;
  readonly attentionCount: number;
  readonly runningCount: number;
}

export interface WorkspaceBadgeStore {
  subscribe(workspaceId: string, listener: () => void): () => void;
  getSnapshot(workspaceId: string): WorkspaceBadgeSnapshot | null;
  dispose(): void;
}

export function buildWorkspaceBadgeMap(
  trees: readonly AgentTreeSnapshotDto[],
): Map<string, WorkspaceBadgeSnapshot> {
  const map = new Map<string, WorkspaceBadgeSnapshot>();
  for (const tree of trees) {
    const workspaceId = tree.workspaceId?.trim();
    if (!workspaceId) continue;
    const waitingReset = tree.recovery?.phase === "waiting_reset";
    const attentionCount = Math.max(0, tree.attentionCount);
    const runningCount = Math.max(0, tree.runningCount);
    if (!waitingReset && attentionCount === 0 && runningCount === 0) continue;

    const prev = map.get(workspaceId);
    if (!prev) {
      map.set(workspaceId, { waitingReset, attentionCount, runningCount });
    } else {
      map.set(workspaceId, {
        waitingReset: prev.waitingReset || waitingReset,
        attentionCount: prev.attentionCount + attentionCount,
        runningCount: prev.runningCount + runningCount,
      });
    }
  }
  return map;
}

function sameBadgeSnapshot(
  a: WorkspaceBadgeSnapshot | undefined,
  b: WorkspaceBadgeSnapshot | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.waitingReset === b.waitingReset &&
    a.attentionCount === b.attentionCount &&
    a.runningCount === b.runningCount
  );
}

/**
 * Shares ONE host-scoped `watchActiveTreesSubscription` across all sidebar
 * workspace row badges so N workspaces do not open N daemon subscriptions (and
 * N scoped IPC sessions in Paseo 0.23+). Listeners are indexed per workspace so
 * updates only re-render rows whose badge state actually changed.
 */
export function createWorkspaceBadgeStore(
  client: Pick<PluginClientContext, "subscribe">,
  options?: { retryDelayMs?: number },
): WorkspaceBadgeStore {
  const retryDelayMs = options?.retryDelayMs ?? 2_000;
  const listenersByWorkspace = new Map<string, Set<() => void>>();
  const badges = new Map<string, WorkspaceBadgeSnapshot>();
  let totalSubscribers = 0;
  let handle: PluginSubscriptionHandle | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const notifyWorkspaces = (workspaceIds: Iterable<string>) => {
    for (const workspaceId of workspaceIds) {
      const set = listenersByWorkspace.get(workspaceId);
      if (!set) continue;
      for (const listener of [...set]) {
        try {
          listener();
        } catch {
          // Ignore individual listener error
        }
      }
    }
  };

  const applyNextBadges = (next: Map<string, WorkspaceBadgeSnapshot>) => {
    const changed = new Set<string>();
    for (const [workspaceId, prev] of badges) {
      const incoming = next.get(workspaceId);
      if (!incoming) {
        badges.delete(workspaceId);
        changed.add(workspaceId);
      } else if (!sameBadgeSnapshot(prev, incoming)) {
        badges.set(workspaceId, incoming);
        changed.add(workspaceId);
      }
    }
    for (const [workspaceId, incoming] of next) {
      if (!badges.has(workspaceId)) {
        badges.set(workspaceId, incoming);
        changed.add(workspaceId);
      }
    }
    if (changed.size > 0) {
      notifyWorkspaces(changed);
    }
  };

  const clearRetry = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const closeSubscription = () => {
    clearRetry();
    const current = handle;
    handle = null;
    if (current) {
      try {
        current();
      } catch {
        // Ignore release error
      }
    }
  };

  const ensureOpen = () => {
    if (
      disposed ||
      handle ||
      totalSubscribers === 0 ||
      typeof client.subscribe !== "function"
    ) {
      return;
    }
    clearRetry();
    const opened = client.subscribe(
      watchActiveTreesSubscription,
      { language: "en" },
      (event) => {
        if (disposed || handle !== opened) return;
        applyNextBadges(buildWorkspaceBadgeMap(event.trees));
      },
      {
        onClosed: () => {
          if (handle !== opened) return;
          handle = null;
          if (disposed || totalSubscribers === 0) return;
          applyNextBadges(new Map());
          if (!retryTimer && retryDelayMs >= 0) {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              ensureOpen();
            }, retryDelayMs);
          }
        },
      },
    );
    handle = opened;
  };

  return {
    subscribe(workspaceId: string, listener: () => void): () => void {
      const key = workspaceId.trim();
      if (disposed || !key) return () => {};
      let set = listenersByWorkspace.get(key);
      if (!set) {
        set = new Set();
        listenersByWorkspace.set(key, set);
      }
      if (!set.has(listener)) {
        set.add(listener);
        totalSubscribers += 1;
        ensureOpen();
      }
      let unsubscribed = false;
      return () => {
        if (unsubscribed) return;
        unsubscribed = true;
        const currentSet = listenersByWorkspace.get(key);
        if (!currentSet || !currentSet.delete(listener)) return;
        if (currentSet.size === 0) {
          listenersByWorkspace.delete(key);
        }
        totalSubscribers = Math.max(0, totalSubscribers - 1);
        if (totalSubscribers === 0) {
          closeSubscription();
          badges.clear();
        }
      };
    },
    getSnapshot(workspaceId: string): WorkspaceBadgeSnapshot | null {
      const key = workspaceId.trim();
      if (!key) return null;
      return badges.get(key) ?? null;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      closeSubscription();
      listenersByWorkspace.clear();
      badges.clear();
      totalSubscribers = 0;
    },
  };
}
