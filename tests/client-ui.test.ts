import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyLayoutWidth,
  collectText,
  createUiSandbox,
  findNodes,
  flushAsync,
  type RenderedNode,
} from "./support/virtual-rn.ts";
import type {
  AgentTreeSnapshotDto,
  ConfigBundleDto,
} from "../shared/contracts.ts";
import {
  buildWorkspaceBadgeMap,
  createWorkspaceBadgeStore,
} from "../client/workspace-badges.ts";

const uiSandbox = createUiSandbox({ defaultHovered: true });

const THEME = {
  appearance: "dark" as const,
  colors: {
    surface0: "#111",
    surface1: "#222",
    surface2: "#333",
    surface3: "#444",
    foreground: "#fff",
    foregroundMuted: "#999",
    border: "#444",
    accent: "#3b82f6",
    accentForeground: "#fff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
};

function sampleTree(
  overrides: Partial<AgentTreeSnapshotDto> = {},
): AgentTreeSnapshotDto {
  return {
    rootAgentId: "coord-1",
    workspaceId: "wks_demo",
    title: "实现用户偏好设置",
    cwd: "/workspace/demo-app",
    isTeamChat: true,
    totalAgents: 3,
    runningCount: 1,
    attentionCount: 0,
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:04:00.000Z",
    layers: [
      {
        layerId: "coordinator",
        title: "主控协调",
        status: "idle",
        nodes: [
          {
            agentId: "coord-1",
            parentAgentId: null,
            workspaceId: "wks_demo",
            role: "coordinator",
            label: "主控",
            title: "实现用户偏好设置",
            modelBadge: "claude/claude-opus-5-5 · high",
            status: "idle",
            createdAt: "2026-11-28T00:00:00.000Z",
            updatedAt: "2026-11-28T00:04:00.000Z",
          },
        ],
      },
      {
        layerId: "developer-1",
        title: "开发实现",
        status: "running",
        nodes: [
          {
            agentId: "dev-1",
            parentAgentId: "coord-1",
            workspaceId: "wks_demo",
            role: "developer",
            label: "开发者",
            title: "Developer: 偏好设置实现",
            modelBadge: "antigravity/gemini-4-neon · xhigh",
            status: "running",
            createdAt: "2026-11-28T00:01:00.000Z",
            updatedAt: "2026-11-28T00:04:00.000Z",
          },
        ],
      },
      {
        layerId: "code-reviewer-1",
        title: "代码审查",
        status: "idle",
        nodes: [
          {
            agentId: "rev-1",
            parentAgentId: "coord-1",
            workspaceId: "wks_demo",
            role: "code-reviewer",
            label: "代码审查 #1",
            title: "Code Reviewer #1",
            modelBadge: "codex/gpt-6.2-astra · high",
            status: "idle",
            createdAt: "2026-11-28T00:03:00.000Z",
            updatedAt: "2026-11-28T00:03:30.000Z",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function createClientMock(options?: {
  initialAgents?: Array<Record<string, unknown>>;
  onList?: (opts: { includeBackground?: boolean }) => void;
}) {
  const agentPanels: Array<Record<string, unknown>> = [];
  const workspacePanels: Array<Record<string, unknown>> = [];
  const screens: Array<Record<string, unknown>> = [];
  const sidebarItems: Array<Record<string, unknown>> = [];
  const settingsScreens: Array<Record<string, unknown>> = [];
  const rowBadges: Array<Record<string, unknown>> = [];
  const commandItems: Array<Record<string, unknown>> = [];
  const slashCommands: Array<Record<string, unknown>> = [];
  const composerItems: Array<Record<string, unknown>> = [];
  const timelineTransformers: Array<Record<string, unknown>> = [];
  const timelineRenderers: Array<Record<string, unknown>> = [];
  const openedPanels: Array<{
    panelId: string;
    workspaceId: string;
    agentId?: string;
  }> = [];
  const openedScreens: Array<{
    screenId: string;
    params?: Record<string, string>;
  }> = [];
  const pluginSubscriptions = new Map<string, Set<(event: unknown) => void>>();
  let pluginSubscribeCalls = 0;
  let pluginUnsubscribeCalls = 0;
  const clientRpcCalls: Array<{ name: string; input: unknown }> = [];
  type PillBehaviorLike =
    | { kind: "action"; onPress: () => void | Promise<void> }
    | {
        kind: "popover";
        Content: (props: Record<string, unknown>) => unknown;
      }
    | {
        kind: "menu";
        items: Array<{
          kind: "item";
          id: string;
          title: string;
          disabled?: boolean;
          behavior:
            | { kind: "action"; onPress: () => void | Promise<void> }
            | {
                kind: "popover";
                Content: (props: Record<string, unknown>) => unknown;
              };
        }>;
      };
  const pills = new Map<
    string,
    {
      workspaceId: string;
      agentId: string;
      label: string;
      behavior: PillBehaviorLike;
      onPress: () => void | Promise<void>;
    }
  >();
  let released = false;

  let agentSubCallbacks: {
    snapshot: (data: {
      entries: Array<{ agent: Record<string, unknown> }>;
    }) => void;
    update: (msg: {
      type: string;
      payload:
        | { kind: "upsert"; agent: Record<string, unknown> }
        | { kind: "remove"; agentId: string };
    }) => void;
  } | null = null;

  const client = {
    i18n: { locale: "zh-CN" },
    async rpc(contract: { name: string }, input: unknown) {
      clientRpcCalls.push({ name: contract.name, input });
      const handler = uiSandbox.rpcHandlers.get(contract.name);
      if (handler) return handler(input);
      if (contract.name === "paseo_team.config.get") {
        return {
          providers: [
            {
              provider: "antigravity",
              label: "Antigravity",
              ready: true,
              models: [
                {
                  id: "gemini-4-neon",
                  fullId: "antigravity/gemini-4-neon",
                  label: "Gemini 4 Neon",
                  isDefault: true,
                  thinkingOptions: [
                    { id: "medium", label: "medium" },
                    { id: "high", label: "high" },
                  ],
                },
              ],
              modes: ["auto", "full-access"],
              modeOptions: [
                { id: "auto", label: "Auto" },
                { id: "full-access", label: "Full access" },
              ],
              defaultModeId: "full-access",
            },
            {
              provider: "claude",
              label: "Claude",
              ready: true,
              models: [
                {
                  id: "claude-opus-5-5",
                  fullId: "claude/claude-opus-5-5",
                  label: "Claude Opus 5.5",
                  isDefault: true,
                  thinkingOptions: [
                    { id: "medium", label: "medium" },
                    { id: "high", label: "high" },
                  ],
                },
              ],
              modes: ["auto", "bypassPermissions"],
              modeOptions: [
                { id: "auto", label: "Auto" },
                { id: "bypassPermissions", label: "Bypass permissions" },
              ],
              defaultModeId: "bypassPermissions",
            },
          ],
        };
      }
      return { fromAgentId: "team-root", status: "started", message: "ok" };
    },
    paseo: {
      agents: {
        async list(opts: { includeBackground?: boolean }) {
          options?.onList?.(opts);
          return {
            entries: (options?.initialAgents ?? []).map((agent) => ({ agent })),
            subscription: {
              subscribe(cbs: NonNullable<typeof agentSubCallbacks>) {
                agentSubCallbacks = cbs;
                return () => {
                  agentSubCallbacks = null;
                };
              },
              async release() {
                released = true;
              },
            },
          };
        },
      },
    },
    addScreen: (c: Record<string, unknown>) => {
      screens.push(c);
      return () => screens.splice(screens.indexOf(c), 1);
    },
    addSidebarHeaderItem: (c: Record<string, unknown>) => {
      sidebarItems.push(c);
      return () => sidebarItems.splice(sidebarItems.indexOf(c), 1);
    },
    addSettingsScreen: (c: Record<string, unknown>) => {
      settingsScreens.push(c);
      return () => settingsScreens.splice(settingsScreens.indexOf(c), 1);
    },
    addAgentPanel: (c: Record<string, unknown>) => {
      agentPanels.push(c);
      return () => agentPanels.splice(agentPanels.indexOf(c), 1);
    },
    addWorkspacePanel: (c: Record<string, unknown>) => {
      workspacePanels.push(c);
      return () => workspacePanels.splice(workspacePanels.indexOf(c), 1);
    },
    addWorkspaceRowBadgeItem: (c: Record<string, unknown>) => {
      rowBadges.push(c);
      return () => rowBadges.splice(rowBadges.indexOf(c), 1);
    },
    addComposerPill(c: {
      workspaceId: string;
      agentId: string;
      button: {
        title: string;
        label?: string;
        behavior: PillBehaviorLike;
      };
    }) {
      const resolveDefaultPress = (b: PillBehaviorLike) =>
        b.kind === "action"
          ? b.onPress
          : b.kind === "menu" && b.items[0]?.behavior.kind === "action"
            ? () => {
                if (b.items[0].behavior.kind === "action") {
                  return b.items[0].behavior.onPress();
                }
              }
            : () => {};
      const rec = {
        workspaceId: c.workspaceId,
        agentId: c.agentId,
        label: c.button.label ?? c.button.title,
        behavior: c.button.behavior,
        onPress: resolveDefaultPress(c.button.behavior),
      };
      pills.set(c.agentId, rec);
      return {
        update(patch: {
          label?: string;
          title?: string;
          behavior?: PillBehaviorLike;
        }) {
          if (patch.label) rec.label = patch.label;
          if (patch.behavior) {
            rec.behavior = patch.behavior;
            rec.onPress = resolveDefaultPress(patch.behavior);
          }
        },
        remove() {
          pills.delete(c.agentId);
        },
      };
    },
    addComposerItem: (c: Record<string, unknown>) => {
      composerItems.push(c);
      return () => composerItems.splice(composerItems.indexOf(c), 1);
    },
    addCommandCenterItem: (c: Record<string, unknown>) => {
      commandItems.push(c);
      return () => commandItems.splice(commandItems.indexOf(c), 1);
    },
    addSlashCommand: (c: Record<string, unknown>) => {
      slashCommands.push(c);
      return () => slashCommands.splice(slashCommands.indexOf(c), 1);
    },
    addTimelineTransformer: (c: Record<string, unknown>) => {
      timelineTransformers.push(c);
      return () =>
        timelineTransformers.splice(timelineTransformers.indexOf(c), 1);
    },
    addTimelineRenderer: (c: Record<string, unknown>) => {
      timelineRenderers.push(c);
      return () => timelineRenderers.splice(timelineRenderers.indexOf(c), 1);
    },
    openPanel(
      panelId: string,
      opts: { workspaceId: string; agentId?: string },
    ) {
      openedPanels.push({
        panelId,
        workspaceId: opts.workspaceId,
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
      });
    },
    openScreen(input: { screenId: string; params?: Record<string, string> }) {
      openedScreens.push(input);
    },
    subscribe(
      contract: { name: string },
      _input: unknown,
      onEvent: (event: unknown) => void,
    ) {
      pluginSubscribeCalls += 1;
      let listeners = pluginSubscriptions.get(contract.name);
      if (!listeners) {
        listeners = new Set();
        pluginSubscriptions.set(contract.name, listeners);
      }
      listeners.add(onEvent);
      let closed = false;
      const release = () => {
        if (closed) return;
        closed = true;
        pluginUnsubscribeCalls += 1;
        listeners?.delete(onEvent);
      };
      const handle = Object.assign(release, {
        ready: Promise.resolve(),
        release: async () => release(),
      });
      return handle;
    },
  };

  return {
    client,
    agentPanels,
    workspacePanels,
    screens,
    sidebarItems,
    settingsScreens,
    rowBadges,
    commandItems,
    slashCommands,
    composerItems,
    timelineTransformers,
    timelineRenderers,
    openedPanels,
    openedScreens,
    pills,
    clientRpcCalls,
    isStreamReleased: () => released,
    getPluginSubscribeStats: () => ({
      subscribeCalls: pluginSubscribeCalls,
      unsubscribeCalls: pluginUnsubscribeCalls,
    }),
    emitPluginSubscription(name: string, event: unknown) {
      const listeners = pluginSubscriptions.get(name);
      if (!listeners) return;
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    pushAgentSnapshot(agents: Array<Record<string, unknown>>) {
      agentSubCallbacks!.snapshot({
        entries: agents.map((agent) => ({ agent })),
      });
    },
    pushAgentUpsert(agent: Record<string, unknown>) {
      agentSubCallbacks!.update({
        type: "agent_update",
        payload: { kind: "upsert", agent },
      });
    },
    pushAgentRemove(agentId: string) {
      agentSubCallbacks!.update({
        type: "agent_update",
        payload: { kind: "remove", agentId },
      });
    },
  };
}

test("client registration, pure Paseo composer pills (labels + team toggle), and slash command routes", async () => {
  uiSandbox.reset();
  const clientEntry = await import("../index.client.tsx");
  const { TEAM_ENABLED_METADATA_KEY } = await import("../shared/contracts.ts");
  const mock = createClientMock({
    initialAgents: [
      {
        id: "initial-team",
        workspaceId: "wks_init",
        status: "idle",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
  });
  const cleanup = clientEntry.default(mock.client as never);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(mock.agentPanels[0].id, "team-agent-graph");
  assert.equal(mock.workspacePanels[0].id, "team-graph");
  assert.equal(mock.screens[0].id, "team-center");
  assert.equal(mock.screens[1].id, "team-conversation");
  assert.equal(mock.composerItems[0].id, "team-mode");
  assert.ok(
    mock.timelineRenderers.some((r) => r.kind === "team-coordinator-compact"),
    "Expected CoordinatorCompactCard timeline renderer registration",
  );
  // Initial list().entries seeds composer pills immediately without waiting for reconnect snapshot
  assert.equal(mock.pills.get("initial-team")?.label, "团队");

  // Pills derive purely from live Paseo agent stream:
  // - standalone chats get NO pill
  // - team-enabled root gets "团队" immediately before any child spawns
  // - child linked via labels["paseo.parent-agent-id"] lights up both parent & child pills!
  mock.pushAgentSnapshot([
    {
      id: "standalone-1",
      workspaceId: "wks_test",
      status: "idle",
      metadata: {},
    },
    {
      id: "team-root",
      workspaceId: "wks_demo",
      status: "running",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
  ]);
  assert.equal(mock.pills.has("standalone-1"), false);
  assert.equal(mock.pills.get("team-root")?.label, "团队");

  // Non-team chat with an ordinary subagent must NOT receive a Team composer pill
  mock.pushAgentUpsert({
    id: "standalone-child",
    workspaceId: "wks_test",
    labels: { "paseo.parent-agent-id": "standalone-1" },
    status: "running",
  });
  assert.equal(mock.pills.has("standalone-1"), false);
  assert.equal(mock.pills.has("standalone-child"), false);
  mock.pushAgentRemove("standalone-child");

  mock.pushAgentUpsert({
    id: "team-dev",
    workspaceId: "wks_demo",
    labels: { "paseo.parent-agent-id": "team-root" },
    status: "running",
  });
  assert.equal(mock.pills.get("team-root")?.label, "团队 · 1 运行中");
  assert.equal(mock.pills.get("team-dev")?.label, "团队 · 1 运行中");

  mock.pills.get("team-root")!.onPress();
  assert.equal(mock.openedScreens[0].screenId, "team-conversation");
  assert.deepEqual(mock.openedScreens[0].params, {
    workspaceId: "wks_demo",
    agentId: "team-root",
  });

  // Hermes (Android/iOS) shares `for..of` const bindings across iterations in eval'd
  // plugin bundles; ensure trailing non-team agents in a snapshot never corrupt an
  // earlier team agent's composer pill onPress target, and guard syncPills statically.
  mock.pushAgentSnapshot([
    {
      id: "team-root",
      workspaceId: "wks_demo",
      title: "主任务",
      status: "idle",
      metadata: { "paseo-team.enabled": true },
    },
    {
      id: "team-dev",
      workspaceId: "wks_demo",
      labels: {
        "paseo.parent-agent-id": "team-root",
        "paseo-team.role": "developer",
      },
      status: "running",
      metadata: { "paseo-team.subagent": true },
    },
    {
      id: "tail-non-team",
      workspaceId: "wks_tail",
      title: "普通历史对话",
      status: "idle",
      metadata: {},
    },
  ]);
  mock.pills.get("team-root")!.onPress();
  assert.deepEqual(mock.openedScreens.at(-1)?.params, {
    workspaceId: "wks_demo",
    agentId: "team-root",
  });
  const pillSrc = readFileSync(
    fileURLToPath(new URL("../client/composer-pill.tsx", import.meta.url)),
    "utf8",
  );
  assert.match(pillSrc, /agents\.forEach\(\(info,\s*agentId\)\s*=>/);
  assert.doesNotMatch(pillSrc, /for\s*\(\s*const\s*\[\s*agentId/);

  mock.pushAgentRemove("team-dev");
  assert.equal(mock.pills.get("team-root")?.label, "团队");

  // Superseded failed subagent (handed off to a live running backup) must NOT show stale attention badge
  mock.pushAgentUpsert({
    id: "dev-old",
    workspaceId: "wks_demo",
    labels: { "paseo.parent-agent-id": "team-root" },
    status: "error",
    metadata: { "paseo-team.handoffTo": "dev-new" },
  });
  mock.pushAgentUpsert({
    id: "dev-new",
    workspaceId: "wks_demo",
    labels: { "paseo.parent-agent-id": "team-root" },
    status: "running",
    metadata: { "paseo-team.handoffFrom": "dev-old" },
  });
  assert.equal(mock.pills.get("team-root")?.label, "团队 · 1 运行中");
  mock.pushAgentRemove("dev-old");
  mock.pushAgentRemove("dev-new");

  // Active Team coordinator pill exposes 3-item native menu (Open Team graph + Fresh Coordinator + Switch preset popover);
  // user can switch to a different Provider/Model/Thinking/Mode inside the popover before starting relay.
  mock.pushAgentUpsert({
    id: "team-root",
    workspaceId: "wks_demo",
    cwd: "/workspace/demo-app",
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "full-access",
    thinkingOptionId: "high",
    status: "idle",
    metadata: { "paseo-team.enabled": true },
  });
  const rootPill = mock.pills.get("team-root")!;
  assert.equal(rootPill.behavior.kind, "menu");
  if (rootPill.behavior.kind === "menu") {
    assert.deepEqual(
      rootPill.behavior.items.map((it) => it.id),
      ["open-team-graph", "fresh-coordinator", "switch-preset"],
    );
    const freshItem = rootPill.behavior.items[1];
    assert.equal(freshItem.behavior.kind, "popover");
    if (freshItem.behavior.kind === "popover") {
      let closed = false;
      const PopoverComp = freshItem.behavior.Content;
      uiSandbox.renderer.render({
        __vnode: true,
        type: PopoverComp,
        props: {
          context: "agent",
          workspaceId: "wks_demo",
          agentId: "team-root",
          theme: THEME,
          layout: { compact: false },
          close: () => {
            closed = true;
          },
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      uiSandbox.renderer.rerender();
      assertPopoverBudget(230);
      const textAfterLoad = collectText(uiSandbox.renderer.root);
      assert.match(textAfterLoad, /Antigravity/);
      assert.match(textAfterLoad, /Claude/);

      // Switch Provider -> Claude, Thinking -> Medium, Mode -> Auto, then confirm
      const clickBtn = (label: string) => {
        const btn = findNodes(
          uiSandbox.renderer.root,
          (n) => n.type === "Pressable" && collectText(n).trim() === label,
        )[0];
        assert.ok(btn, `expected button "${label}"`);
        return (btn.props.onPress as () => unknown)();
      };
      clickBtn("Claude");
      uiSandbox.renderer.rerender();
      clickBtn("Medium");
      uiSandbox.renderer.rerender();
      clickBtn("Auto");
      uiSandbox.renderer.rerender();
      await clickBtn("确认换新主控");
      assert.equal(closed, true);
      assert.equal(mock.pills.get("team-root")?.label, "团队");
      const relayCall = mock.clientRpcCalls.find(
        (c) => c.name === "paseo_team.coordinator.relay",
      );
      assert.deepEqual(relayCall?.input, {
        agentId: "team-root",
        targetModel: "claude/claude-opus-5-5",
        targetModeId: "auto",
        targetThinkingOptionId: "medium",
        language: "zh",
      });
      uiSandbox.renderer.unmount();
    }
  }
  // Once handed off, coordinator pill flips to handed-off single-click button focused on new coordinator
  mock.pushAgentUpsert({
    id: "team-root",
    workspaceId: "wks_demo",
    status: "idle",
    metadata: {
      "paseo-team.enabled": true,
      "paseo-team.handoffTo": "team-root-fresh",
    },
  });
  assert.equal(mock.pills.get("team-root")?.label, "团队 · 已换新主控");
  assert.equal(mock.pills.get("team-root")?.behavior.kind, "action");
  // Restore non-handed-off state for slash command checks below
  mock.pushAgentUpsert({
    id: "team-root",
    workspaceId: "wks_demo",
    status: "idle",
    metadata: { "paseo-team.enabled": true },
  });

  // Slash command routes: setup, status, fresh [model], handoff, and task start
  const slash = mock.slashCommands[0] as {
    onSubmit: (ctx: Record<string, unknown>) => Promise<void>;
  };
  const openedScreens: unknown[] = [];
  const rpcCalls: unknown[] = [];
  const baseCtx = {
    workspace: { id: "wks_demo", directory: "/workspace/demo-app" },
    agent: { id: "team-root" },
    openScreen: (x: unknown) => openedScreens.push(x),
    openPanel: (id: string) =>
      mock.openedPanels.push({ panelId: id, workspaceId: "wks_demo" }),
    rpc: async (_c: unknown, input: unknown) => {
      rpcCalls.push(input);
      return {
        fromAgentId: "team-root",
        status: "started",
        toAgentId: "backup-1",
        toModel: "codex/gpt-6.2-astra",
        preservedSubagentCount: 1,
        message: "ok",
      };
    },
  };
  await slash.onSubmit({ ...baseCtx, args: "setup" });
  await slash.onSubmit({ ...baseCtx, args: "status" });
  await slash.onSubmit({ ...baseCtx, args: "fresh claude/claude-opus-5-5" });
  await slash.onSubmit({ ...baseCtx, args: "handoff codex/gpt-6.2-astra" });
  await slash.onSubmit({ ...baseCtx, args: "新增暗色模式" });
  assert.equal(openedScreens.length, 3);
  assert.deepEqual(openedScreens[1], {
    screenId: "team-conversation",
    params: { workspaceId: "wks_demo", agentId: "team-root" },
  });
  assert.deepEqual(openedScreens[2], {
    screenId: "team-conversation",
    params: { workspaceId: "wks_demo", agentId: "backup-1" },
  });
  assert.equal(rpcCalls.length, 3);
  assert.deepEqual(rpcCalls[0], {
    agentId: "team-root",
    targetModel: "claude/claude-opus-5-5",
    language: "zh",
  });
  assert.deepEqual(rpcCalls[1], {
    agentId: "team-root",
    targetModel: "codex/gpt-6.2-astra",
  });

  // Workspace badge renders running & attention states cleanly via the shared
  // active-trees subscription (one subscription for the entire sidebar).
  const BadgeComp = mock.rowBadges[0].Component as (p: unknown) => unknown;
  uiSandbox.renderer.render({
    __vnode: true,
    type: BadgeComp,
    props: {
      workspaceId: "wks_demo",
      theme: THEME,
      layout: { compact: false },
    },
  });
  assert.equal(mock.getPluginSubscribeStats().subscribeCalls, 1);
  mock.emitPluginSubscription("paseo_team.trees.watch", {
    timestamp: "2026-12-29T04:00:00.000Z",
    trees: [
      sampleTree({
        workspaceId: "wks_demo",
        runningCount: 2,
        attentionCount: 0,
      }),
    ],
  });
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /团队 · 2 运行中/);

  mock.emitPluginSubscription("paseo_team.trees.watch", {
    timestamp: "2026-12-29T04:00:05.000Z",
    trees: [
      sampleTree({
        workspaceId: "wks_demo",
        runningCount: 0,
        attentionCount: 1,
      }),
    ],
  });
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /团队 · 1 待处理/);

  cleanup();
  assert.equal(mock.composerItems.length, 0);
  assert.equal(mock.isStreamReleased(), true);
  assert.equal(mock.getPluginSubscribeStats().unsubscribeCalls, 1);
});

test("Fresh locks only the submitting RPC and retries without a handoff event", async () => {
  uiSandbox.reset();
  const { registerTeamComposerPills } =
    await import("../client/composer-pill.tsx");
  const agent = {
    id: "team-root",
    workspaceId: "wks_demo",
    metadata: { "paseo-team.enabled": true },
    status: "idle",
  };
  const mock = createClientMock({ initialAgents: [agent] });
  const cleanup = registerTeamComposerPills(mock.client as never);
  await new Promise((resolve) => setImmediate(resolve));

  const freshMenu = () => {
    const behavior = mock.pills.get(agent.id)!.behavior;
    assert.equal(behavior.kind, "menu");
    return behavior.items[1];
  };
  let closes = 0;
  const confirmButton = () =>
    findNodes(
      uiSandbox.renderer.root,
      (n) => n.type === "Pressable" && collectText(n).includes("确认换新主控"),
    )[0].props;
  const openPopover = () => {
    const item = freshMenu();
    assert.equal(item.disabled, false);
    assert.equal(item.behavior.kind, "popover");
    uiSandbox.renderer.render({
      __vnode: true,
      type: item.behavior.Content,
      props: {
        context: "agent",
        agentId: agent.id,
        theme: THEME,
        close: () => closes++,
      },
    });
    return confirmButton().onPress as () => Promise<void>;
  };
  let resolveRequest!: () => void;
  const pending = new Promise<void>((resolve) => {
    resolveRequest = resolve;
  });
  let requests = 0;
  uiSandbox.rpcHandlers.set("paseo_team.coordinator.relay", async () => {
    requests++;
    if (requests === 1) await pending;
    if (requests === 2) throw new Error("交接清单仍在生成");
    return { fromAgentId: agent.id, status: "started", message: "ok" };
  });

  const confirm = openPopover();
  const first = confirm();
  assert.equal(freshMenu().disabled, true);
  mock.pushAgentSnapshot([agent]);
  assert.equal(freshMenu().disabled, true);
  assert.equal(mock.pills.get(agent.id)?.label, "团队 · 正在提交请求…");
  await confirm();
  assert.equal(requests, 1);
  assert.equal(closes, 0);
  resolveRequest();
  await first;
  assert.equal(closes, 1);
  uiSandbox.renderer.unmount();

  // A server guard can reject a second request, then release it after a
  // failed checklist without ever publishing handoffTo.
  const retry = openPopover();
  await retry();
  uiSandbox.renderer.rerender();
  assertUnclampedMessage(/交接清单仍在生成/);
  assert.equal(freshMenu().disabled, false);
  assert.equal(closes, 1);
  assert.equal(confirmButton().disabled, false);
  const accepted = (confirmButton().onPress as () => Promise<void>)();
  mock.pushAgentUpsert({
    ...agent,
    metadata: { ...agent.metadata, "paseo-team.handoffTo": "new-root" },
  });
  await accepted;
  const pill = mock.pills.get(agent.id)!;
  assert.equal(pill.behavior.kind, "action");
  assert.equal(pill.label, "团队 · 已换新主控");
  await pill.onPress();
  assert.equal(mock.openedScreens.at(-1)?.params?.agentId, "new-root");
  await retry();
  assert.equal(requests, 3);
  cleanup();
});

test("TeamComposerToggle persists selected state across new-workspace, draft, and agent, and hides on subagents", async () => {
  uiSandbox.reset();
  const {
    addTeamSlashPrefix,
    hasTeamSlashPrefix,
    stripTeamSlashPrefix,
    TEAM_ENABLED_METADATA_KEY,
    TEAM_SUBAGENT_METADATA_KEY,
  } = await import("../shared/contracts.ts");
  const { TeamComposerToggle } = await import("../client/composer-item.tsx");

  assert.equal(hasTeamSlashPrefix("/paseo-team fix"), true);
  assert.equal(hasTeamSlashPrefix("/paseo-team-x"), false);
  assert.equal(addTeamSlashPrefix("fix"), "/paseo-team fix");
  assert.equal(addTeamSlashPrefix(""), "/paseo-team ");
  assert.equal(stripTeamSlashPrefix("/paseo-team fix"), "fix");

  const makeComposer = (opts: {
    context: "new-workspace" | "draft" | "agent";
    prompt?: string;
    metadata?: Record<string, unknown>;
  }) => {
    const state = {
      context: opts.context,
      prompt: opts.prompt ?? "",
      metadata: { ...(opts.metadata ?? {}) },
      focusCalls: [] as unknown[],
    };
    return {
      state,
      composer: {
        get context() {
          return state.context;
        },
        get prompt() {
          return state.prompt;
        },
        agent: {
          get metadata() {
            return state.metadata;
          },
        },
        setPrompt(t: string) {
          state.prompt = t;
        },
        async focus(o?: unknown) {
          state.focusCalls.push(o);
        },
        async setMetadata(patch: Record<string, unknown>) {
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete state.metadata[k];
            else state.metadata[k] = v;
          }
        },
      },
    };
  };

  // New workspace: toggles metadata cleanly without touching prompt
  const nw = makeComposer({ context: "new-workspace", prompt: "用户偏好设置" });
  uiSandbox.composer = nw.composer;
  uiSandbox.renderer.render({
    __vnode: true,
    type: TeamComposerToggle,
    props: {},
  });
  let toggle = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Toggle",
  )[0];
  assert.equal(toggle.props.icon, "Users");
  assert.equal(toggle.props.value, false);
  await (
    toggle.props.onValueChange as (e: { value: boolean }) => Promise<void>
  )({
    value: true,
  });
  assert.equal(nw.state.metadata[TEAM_ENABLED_METADATA_KEY], true);
  assert.equal(nw.state.prompt, "用户偏好设置");

  // Transitioning to open agent keeps toggle SELECTED (`value=true`)
  nw.state.context = "agent";
  nw.state.prompt = "";
  uiSandbox.renderer.rerender();
  toggle = findNodes(uiSandbox.renderer.root, (n) => n.type === "Toggle")[0];
  assert.equal(toggle.props.value, true);

  // Turning OFF clears metadata
  await (
    toggle.props.onValueChange as (e: { value: boolean }) => Promise<void>
  )({
    value: false,
  });
  assert.equal(nw.state.metadata[TEAM_ENABLED_METADATA_KEY], undefined);

  // Existing plain agent turning ON prepends `/paseo-team `
  nw.state.prompt = "修复问题";
  uiSandbox.renderer.rerender();
  toggle = findNodes(uiSandbox.renderer.root, (n) => n.type === "Toggle")[0];
  await (
    toggle.props.onValueChange as (e: { value: boolean }) => Promise<void>
  )({
    value: true,
  });
  assert.equal(nw.state.prompt, "/paseo-team 修复问题");

  // Hidden on team subagents
  const sub = makeComposer({
    context: "agent",
    metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
  });
  uiSandbox.composer = sub.composer;
  uiSandbox.renderer.render({
    __vnode: true,
    type: TeamComposerToggle,
    props: {},
  });
  assert.equal(uiSandbox.renderer.root, null);
});

test("WorkspaceConversationGraphPanel, GlobalTeamGraphScreen, TeamConfigView, and TeamKickoffBubble render & interact", async () => {
  uiSandbox.reset();
  const {
    AgentConversationGraphPanel,
    ConversationTeamScreen,
    GlobalTeamGraphScreen,
    WorkspaceConversationGraphPanel,
  } = await import("../client/TeamGraphPanel.tsx");
  const { parseKickoffMessage, TeamKickoffBubble } =
    await import("../client/KickoffTimelineItem.tsx");
  const { buildKickoffPrompt } = await import("../server/prompts.ts");

  const bundle: ConfigBundleDto = {
    effectiveTeamName: "标准",
    config: {
      schemaVersion: 5,
      default: "标准",
      teams: {
        标准: {
          developer: { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
          codeReviewers: [
            { model: "claude/claude-opus-5-5", thinking: "high" },
            { model: "codex/gpt-6.2-astra", thinking: "high" },
          ],
          separatePlanReviewers: false,
          planReviewers: [
            { model: "claude/claude-opus-5-5", thinking: "high" },
            { model: "codex/gpt-6.2-astra", thinking: "high" },
          ],
          expert: { model: "claude/claude-opus-5-5", thinking: "high" },
        },
      },
      projects: {},
    },
    providers: [
      {
        provider: "antigravity",
        label: "Antigravity",
        ready: true,
        modes: ["auto", "full-access"],
        modeOptions: [
          { id: "auto", label: "Auto", description: "Recommended mode" },
          {
            id: "full-access",
            label: "Full access",
            description: "Unrestricted execution",
          },
        ],
        models: [
          {
            id: "gemini-4-neon",
            fullId: "antigravity/gemini-4-neon",
            label: "Gemini 4 Neon",
            thinkingOptions: [{ id: "xhigh", label: "Extra" }],
            defaultThinkingId: "xhigh",
          },
        ],
      },
      {
        provider: "claude",
        label: "Claude",
        ready: true,
        modes: ["auto", "bypassPermissions"],
        modeOptions: [
          { id: "auto", label: "Auto mode" },
          { id: "bypassPermissions", label: "Bypass permissions" },
        ],
        models: [
          {
            id: "claude-opus-5-5",
            fullId: "claude/claude-opus-5-5",
            label: "Opus 5.5",
            thinkingOptions: [{ id: "high", label: "High" }],
            defaultThinkingId: "high",
          },
        ],
      },
    ],
  };
  const savedConfigs: ConfigBundleDto["config"][] = [];
  uiSandbox.rpcHandlers.set("paseo_team.config.get", async () => bundle);
  uiSandbox.rpcHandlers.set("paseo_team.config.save", async (input) => {
    const payload = input as { config: ConfigBundleDto["config"] };
    savedConfigs.push(payload.config);
    return { ...bundle, config: payload.config };
  });
  uiSandbox.workspaces.set("wks_demo", {
    id: "wks_demo",
    directory: "/workspace/demo-app",
    name: "demo-app",
  });

  // 1. Workspace graph panel: renders live tree, node inspector, Back to main chat, and Config toggle
  const openedAgents: Array<{ agentId: string }> = [];
  uiSandbox.renderer.render({
    __vnode: true,
    type: WorkspaceConversationGraphPanel,
    props: {
      workspaceId: "wks_demo",
      theme: THEME,
      layout: { compact: false, platform: "web" },
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
    },
  });
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    viewerAgentId: "coord-1",
    rootAgentId: "coord-1",
    tree: sampleTree(),
  });
  uiSandbox.renderer.rerender();

  const graphText = collectText(uiSandbox.renderer.root);
  assert.match(graphText, /返回主对话/);
  assert.match(graphText, /主控/);
  assert.doesNotMatch(graphText, /主控 Coordinator/);
  assert.match(graphText, /开发者/);
  assert.match(graphText, /运行中/);
  assert.match(graphText, /代码审查 #1\s+空闲/);
  assert.doesNotMatch(
    graphText,
    /已完成|等待回传|交回主控|审查通过|本轮已结束|暂无会话运行/,
  );

  // The idle summary still opens the coordinator chat.
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    viewerAgentId: "coord-1",
    rootAgentId: "coord-1",
    tree: sampleTree({
      runningCount: 0,
      attentionCount: 0,
      layers: sampleTree().layers.map((l) => ({
        ...l,
        status: "idle" as const,
        nodes: l.nodes.map((n) => ({ ...n, status: "idle" as const })),
      })),
    }),
  });
  uiSandbox.renderer.rerender();
  const idleGraphText = collectText(uiSandbox.renderer.root);
  assert.match(idleGraphText, /暂无会话运行/);
  assert.doesNotMatch(
    idleGraphText,
    /已完成|交回主控|审查通过|本轮已结束|全部会话已结束/,
  );
  assert.equal(
    findNodes(uiSandbox.renderer.root, (n) => n.props.name === "CheckCircle2")
      .length,
    0,
  );
  const idleSummary = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("暂无会话运行"),
  )[0];
  assert.ok(idleSummary);
  (idleSummary.props.onPress as () => void)();
  assert.equal(openedAgents.at(-1)?.agentId, "coord-1");
  openedAgents.length = 0;

  // Restore running sampleTree for the node-click checks below
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    viewerAgentId: "coord-1",
    rootAgentId: "coord-1",
    tree: sampleTree(),
  });
  uiSandbox.renderer.rerender();

  // Click Developer node to inspect and open chat
  const devCard = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("开发者"),
  )[0];
  assert.ok(devCard);
  (devCard.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.match(
    collectText(uiSandbox.renderer.root),
    /antigravity\/gemini-4-neon/,
  );

  const openBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("进入对话"),
  )[0];
  (openBtn.props.onPress as () => void)();
  assert.equal(openedAgents[0].agentId, "dev-1");

  const backMainBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("返回主对话"),
  )[0];
  (backMainBtn.props.onPress as () => void)();
  assert.equal(openedAgents[1].agentId, "coord-1");

  // Switch to Config view: verify renamed "返回团队", Complex tasks always expanded, and permission mode picker works
  const cfgBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("配置"),
  )[0];
  (cfgBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  const cfgText = collectText(uiSandbox.renderer.root);
  assert.match(cfgText, /返回团队/);
  assert.match(cfgText, /开发者/);
  assert.doesNotMatch(cfgText, /主控 Coordinator/);
  assert.match(cfgText, /专家与方案审查/);
  assert.doesNotMatch(cfgText, /由谁起草方案/);
  assert.match(cfgText, /单独设置方案审查/);
  assert.doesNotMatch(cfgText, /展开/);
  assert.match(cfgText, /auto/);

  // Open Developer permission mode picker and select "Full access"
  const modePickerBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "auto",
  )[0];
  assert.ok(modePickerBtn);
  (modePickerBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /Full access/);

  const fullAccessOption = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("Full access"),
  )[0];
  assert.ok(fullAccessOption);
  (fullAccessOption.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.equal(savedConfigs.length, 0);
  assert.match(collectText(uiSandbox.renderer.root), /auto\s+→\s+full-access/);
  const confirmMode = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "确认变更",
  )[0];
  (confirmMode.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(
    savedConfigs.at(-1)?.teams["标准"].developer.mode,
    "full-access",
  );

  // 1b. ConversationTeamScreen (opened by composer pill via openScreen) + AgentConversationGraphPanel
  //     isolate strictly by (workspaceId, agentId) and reject mismatched workspace events
  uiSandbox.renderer.unmount();
  uiSandbox.renderer.render({
    __vnode: true,
    type: ConversationTeamScreen,
    props: {
      params: { workspaceId: "wks_demo", agentId: "coord-1" },
      theme: THEME,
      layout: { compact: true, platform: "android" },
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
    },
  });
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    workspaceId: "wks_demo",
    viewerAgentId: "coord-1",
    rootAgentId: "coord-1",
    tree: sampleTree(),
  });
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /实现用户偏好设置/);

  uiSandbox.renderer.unmount();
  uiSandbox.renderer.render({
    __vnode: true,
    type: AgentConversationGraphPanel,
    props: {
      workspaceId: "wks_demo",
      params: { agentId: "coord-1" },
      theme: THEME,
      layout: { compact: false, platform: "web" },
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
    },
  });
  // Event for a different workspace is ignored
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    workspaceId: "wks_other",
    viewerAgentId: "other-1",
    rootAgentId: "other-1",
    tree: sampleTree({
      rootAgentId: "other-1",
      workspaceId: "wks_other",
      title: "不该串入的其他工作区",
    }),
  });
  uiSandbox.renderer.rerender();
  assert.doesNotMatch(
    collectText(uiSandbox.renderer.root),
    /不该串入的其他工作区/,
  );

  // Matching event renders cleanly
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    workspaceId: "wks_demo",
    viewerAgentId: "coord-1",
    rootAgentId: "coord-1",
    tree: sampleTree(),
  });
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /实现用户偏好设置/);

  // Empty workspace panel (no agentId, tree=null) hides "返回主对话"
  uiSandbox.renderer.unmount();
  uiSandbox.renderer.render({
    __vnode: true,
    type: WorkspaceConversationGraphPanel,
    props: {
      workspaceId: "wks_empty",
      theme: THEME,
      layout: { compact: true, platform: "android" },
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
    },
  });
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    workspaceId: "wks_empty",
    viewerAgentId: null,
    rootAgentId: null,
    tree: null,
  });
  uiSandbox.renderer.rerender();
  const emptyWsText = collectText(uiSandbox.renderer.root);
  assert.match(emptyWsText, /当前对话还没有团队会话或子会话/);
  assert.doesNotMatch(emptyWsText, /返回主对话/);

  // ConversationTeamScreen opened with only agentId (empty workspaceId on mobile route)
  // MUST accept the server event whose workspaceId is resolved from the agent!
  uiSandbox.renderer.unmount();
  uiSandbox.renderer.render({
    __vnode: true,
    type: ConversationTeamScreen,
    props: {
      theme: THEME,
      layout: { compact: true, platform: "android" },
      params: { agentId: "coord-1" },
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
    },
  });
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    workspaceId: "wks_demo",
    viewerAgentId: "coord-1",
    rootAgentId: "coord-1",
    tree: sampleTree(),
  });
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /实现用户偏好设置/);
  assert.match(collectText(uiSandbox.renderer.root), /开发实现/);

  // Desktop 3-reviewer row fits 3 cards side-by-side (width=288, gap=12, canvas maxWidth=1080)
  // without wrapping card #3 onto a second row or truncating English/Chinese titles.
  const threeRevTree = sampleTree({
    totalAgents: 5,
    layers: [
      ...sampleTree().layers.slice(0, 2),
      {
        layerId: "code-reviewer-1",
        title: "代码审查",
        status: "idle",
        nodes: [1, 2, 3].map((n) => ({
          agentId: `rev-${n}`,
          parentAgentId: "coord-1",
          workspaceId: "wks_demo",
          role: "code-reviewer" as const,
          label: `代码审查 #${n}`,
          title: `代码审查#${n}：每日名言`,
          modelBadge: "claude/claude-opus-5-5 · high",
          status: "closed" as const,
          createdAt: `2026-11-28T00:03:0${n}.000Z`,
          updatedAt: `2026-11-28T00:03:3${n}.000Z`,
        })),
      },
    ],
  });
  uiSandbox.renderer.unmount();
  uiSandbox.renderer.render({
    __vnode: true,
    type: ConversationTeamScreen,
    props: {
      theme: THEME,
      layout: { compact: false, platform: "web" },
      params: { workspaceId: "wks_demo", agentId: "coord-1" },
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
    },
  });
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    workspaceId: "wks_demo",
    viewerAgentId: "coord-1",
    rootAgentId: "coord-1",
    tree: threeRevTree,
  });
  uiSandbox.renderer.rerender();
  const revButtons = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && /代码审查 #[123]/.test(collectText(n)),
  );
  assert.equal(revButtons.length, 3);
  for (const btn of revButtons) {
    const resolvedStyle =
      typeof btn.props.style === "function"
        ? (
            btn.props.style as (s: {
              hovered: boolean;
            }) => Record<string, unknown>
          )({
            hovered: false,
          })
        : (btn.props.style as Record<string, unknown>);
    assert.equal(resolvedStyle.width, 288);
  }
  const canvasView = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "View" &&
      (n.props.style as Record<string, unknown> | undefined)?.maxWidth === 1080,
  )[0];
  assert.ok(
    canvasView,
    "desktop graph canvas must widen to 1080px for 3-up parallel rows",
  );

  // 2. Global Team Screen: BOTH Running and History tabs use the same vertical click-to-expand list UI
  uiSandbox.renderer.unmount();
  uiSandbox.renderer.render({
    __vnode: true,
    type: GlobalTeamGraphScreen,
    props: {
      theme: THEME,
      layout: { compact: false, platform: "web" },
      params: {},
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
    },
  });
  uiSandbox.emitSubscription("paseo_team.trees.watch", {
    trees: [
      sampleTree({
        rootAgentId: "coord-1",
        title: "实现用户偏好设置",
        runningCount: 1,
      }),
      sampleTree({
        rootAgentId: "coord-run-2",
        title: "第二个运行中任务",
        runningCount: 2,
      }),
      sampleTree({
        rootAgentId: "coord-hist-1",
        title: "已完成历史任务",
        cwd: "",
        runningCount: 0,
        attentionCount: 0,
      }),
    ],
  });
  uiSandbox.renderer.rerender();

  // Running tab starts collapsed just like History tab: shows both rows + live status counts, NOT expanded DAG cards yet
  const statusRails = () =>
    findNodes(
      uiSandbox.renderer.root,
      (n) => styleOf(n).width === 3 && styleOf(n).alignSelf === "stretch",
    );
  assert.equal(statusRails().length, 2);
  const runningViewText = collectText(uiSandbox.renderer.root);
  assert.match(runningViewText, /当前 \(2\)/);
  assert.doesNotMatch(runningViewText, /历史 \(/);
  assert.match(runningViewText, /实现用户偏好设置/);
  assert.match(runningViewText, /1 运行中/);
  assert.match(runningViewText, /第二个运行中任务/);
  assert.match(runningViewText, /2 运行中/);
  assert.doesNotMatch(runningViewText, /已完成历史任务/);
  assert.doesNotMatch(runningViewText, /点击上方任意角色卡片/);

  // Click second running row to expand its inline DAG, then click again to collapse
  const run2Btn = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" && collectText(n).includes("第二个运行中任务"),
  )[0];
  assert.ok(run2Btn);
  (run2Btn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /点击上方任意角色卡片/);
  assert.match(collectText(uiSandbox.renderer.root), /开发者/);

  (run2Btn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.doesNotMatch(
    collectText(uiSandbox.renderer.root),
    /点击上方任意角色卡片/,
  );

  // Switch to History tab: row is collapsed by default (no DAG nodes rendered yet)
  const historyTabBtn = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      n.props.accessibilityRole === "tab" &&
      collectText(n).includes("历史"),
  )[0];
  assert.ok(historyTabBtn);
  uiSandbox.rpcHandlers.set("paseo_team.history.list", async () => ({
    trees: [],
    totalCount: 0,
    nextCursor: null,
    hasMore: false,
    truncated: false,
  }));
  (historyTabBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  await flushAsync();
  uiSandbox.renderer.rerender();

  const collapsedHistoryText = collectText(uiSandbox.renderer.root);
  assert.equal(statusRails().length, 0);
  assert.match(collapsedHistoryText, /已完成历史任务\s+3 个会话/);
  assert.doesNotMatch(collapsedHistoryText, /点击上方任意角色卡片/);

  // Click history row to expand its inline DAG
  const historyRowBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("已完成历史任务"),
  )[0];
  assert.ok(historyRowBtn);
  (historyRowBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /Developer/);
  assert.match(collectText(uiSandbox.renderer.root), /点击上方任意角色卡片/);

  // Click again to collapse
  (historyRowBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.doesNotMatch(
    collectText(uiSandbox.renderer.root),
    /点击上方任意角色卡片/,
  );

  // Empty running tab shows CTA button to jump straight to History
  const runningTabBtn = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      n.props.accessibilityRole === "tab" &&
      collectText(n).includes("当前"),
  )[0];
  (runningTabBtn.props.onPress as () => void)();
  uiSandbox.emitSubscription("paseo_team.trees.watch", {
    trees: [
      sampleTree({
        rootAgentId: "coord-hist-1",
        title: "已完成历史任务",
        runningCount: 0,
        attentionCount: 0,
      }),
    ],
  });
  uiSandbox.renderer.rerender();
  assert.match(
    collectText(uiSandbox.renderer.root),
    /当前没有运行中的团队协作/,
  );
  const viewHistBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("查看历史记录"),
  )[0];
  assert.ok(viewHistBtn);
  (viewHistBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /已完成历史任务/);

  // 3. Kickoff timeline bubble parses current messages and legacy messages with mode/task_id
  const v7Prompt = buildKickoffPrompt({
    goal: "实现透明滑块",
    teamName: "标准",
    rosterLines: ['- Developer: provider="antigravity/gemini-4-neon"'],
  });
  const parsedV7 = parseKickoffMessage(v7Prompt);
  assert.ok(parsedV7);
  assert.equal(parsedV7.goal, "实现透明滑块");
  assert.equal(parsedV7.teamName, "标准");

  // Legacy Chinese kickoff messages remain read-only compatible in KickoffTimelineItem
  const legacyZh = parseKickoffMessage(
    "[Team 任务启动]\n任务目标：历史中文任务\n生效预设：`标准`\n\n正文",
  );
  assert.ok(legacyZh);
  assert.equal(legacyZh.goal, "历史中文任务");
  assert.equal(legacyZh.teamName, "标准");

  const legacyV6 = parseKickoffMessage(
    "[Team Kickoff] task_id=`20261126-old`\nGoal: Old task\nActive Preset: `Standard` (mode: `simple`)\n\nbody",
  );
  assert.ok(legacyV6);
  assert.equal(legacyV6.goal, "Old task");

  uiSandbox.renderer.render({
    __vnode: true,
    type: TeamKickoffBubble,
    props: {
      agentId: "coord-1",
      theme: THEME,
      item: {
        type: "plugin",
        kind: "team-kickoff",
        version: 1,
        data: parsedV7,
      },
    },
  });
  assert.match(collectText(uiSandbox.renderer.root), /实现透明滑块/);
  assert.doesNotMatch(
    collectText(uiSandbox.renderer.root),
    /antigravity\/gemini-4-neon/,
  );

  const command = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Text" && collectText(n) === "/paseo-team",
  )[0];
  assert.equal(styleOf(command).backgroundColor, "rgba(59, 130, 246, 0.12)");
  assert.equal(styleOf(command).borderColor, "rgba(59, 130, 246, 0.4)");
  const details = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable",
  )[0];
  (details.props.onPress as () => void)();
  const raw = findNodes(
    uiSandbox.renderer.rerender(),
    (n) => n.type === "Text" && collectText(n) === parsedV7.rawText,
  )[0];
  assert.equal(styleOf(raw).fontFamily, "monospace");

  // 4. CoordinatorHandoffCard + CoordinatorRecoveryBanner + Failover setup controls
  const { createCoordinatorHandoffCard } =
    await import("../client/HandoffTimelineItem.tsx");
  const openedFromCard: Array<{ ws: string; target: string }> = [];
  const HandoffCard = createCoordinatorHandoffCard({
    onOpenTeamGraph(ws, target) {
      openedFromCard.push({ ws, target });
    },
  });
  uiSandbox.renderer.render({
    __vnode: true,
    type: HandoffCard,
    props: {
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
      agentId: "coord-1",
      theme: THEME,
      item: {
        type: "plugin",
        kind: "team-coordinator-handoff",
        version: 1,
        data: {
          direction: "from",
          fromAgentId: "coord-1",
          toAgentId: "coord-2",
          fromModel: "claude/claude-opus-5-5",
          toModel: "codex/gpt-6.2-astra",
          reason: "quota",
          preservedSubagents: [
            {
              agentId: "dev-1",
              role: "developer",
              status: "idle",
              title: "Developer",
            },
          ],
          handoffCount: 1,
          workspaceId: "wks_demo",
          at: "2026-11-28T04:00:00.000Z",
        },
      },
    },
  });
  const cardText = collectText(uiSandbox.renderer.root);
  assert.match(cardText, /主控已交接至备用模型标签页/);
  assert.match(cardText, /claude\/claude-opus-5-5 → codex\/gpt-6\.2-astra/);
  assert.doesNotMatch(cardText, /->/);
  assert.equal(cardText.match(/→/g)?.length, 1);
  assert.equal(
    findNodes(uiSandbox.renderer.root, (n) => n.props.name === "ArrowRight")
      .length,
    0,
  );
  const openAgentBtn = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      styleOf(n).backgroundColor === THEME.colors.accent,
  )[0];
  assert.equal(
    findNodes(openAgentBtn, (n) => n.type === "Icon")[0].props.color,
    THEME.colors.accentForeground,
  );
  assert.equal(
    styleOf(findNodes(openAgentBtn, (n) => n.type === "Text")[0]).color,
    THEME.colors.accentForeground,
  );
  assert.match(cardText, /已保留 1 个原 Developer/);
  const openGraphBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("在团队图谱查看"),
  )[0];
  assert.ok(openGraphBtn);
  (openGraphBtn.props.onPress as () => void)();
  assert.deepEqual(openedFromCard, [{ ws: "wks_demo", target: "coord-2" }]);
  const freshCard = uiSandbox.renderer.render({
    __vnode: true,
    type: HandoffCard,
    props: {
      theme: THEME,
      item: {
        data: {
          direction: "from",
          reason: "fresh",
          fromModel: "main/same",
          toModel: "main/same",
          preservedSubagents: [],
        },
      },
    },
  });
  assert.equal(collectText(freshCard).match(/main\/same/g)?.length, 1);
  assert.doesNotMatch(collectText(freshCard), /→|->/);

  // Recovery banner & manual handoff button in WorkspaceConversationGraphPanel
  const recoveryCalls: unknown[] = [];
  const handoffCalls: unknown[] = [];
  uiSandbox.rpcHandlers.set(
    "paseo_team.coordinator.recovery.control",
    async (input) => {
      recoveryCalls.push(input);
      return { ok: true, message: "ok" };
    },
  );
  uiSandbox.rpcHandlers.set("paseo_team.coordinator.handoff", async (input) => {
    handoffCalls.push(input);
    return {
      fromAgentId: "coord-1",
      toAgentId: "coord-backup",
      toModel: "codex/gpt-6.2-astra",
      preservedSubagentCount: 2,
      message: "switched",
    };
  });
  uiSandbox.renderer.unmount();
  uiSandbox.renderer.render({
    __vnode: true,
    type: WorkspaceConversationGraphPanel,
    props: {
      workspaceId: "wks_demo",
      theme: THEME,
      layout: { compact: false, platform: "web" },
      navigation: {
        openAgent: (x: { agentId: string }) => openedAgents.push(x),
      },
    },
  });
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    workspaceId: "wks_demo",
    viewerAgentId: "coord-1",
    rootAgentId: "coord-1",
    tree: sampleTree({
      recovery: {
        agentId: "coord-1",
        phase: "waiting_reset",
        strategy: "handoff_then_wait",
        reason: "5h limit reached",
        usedPct: 100,
        resetsAt: "2026-11-28T09:00:00.000Z",
        nextCheckAt: "2026-11-28T09:01:00.000Z",
        updatedAt: "2026-11-28T04:00:00.000Z",
      },
    }),
  });
  uiSandbox.renderer.rerender();
  const recoveryText = collectText(uiSandbox.renderer.root);
  assert.match(recoveryText, /主控 · 等待恢复/);
  assert.match(recoveryText, /5h 已用 100%/);
  assert.match(recoveryText, /切换主控模型/);

  const cancelWaitBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("取消等待"),
  )[0];
  assert.ok(cancelWaitBtn);
  (cancelWaitBtn.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(recoveryCalls[0], {
    agentId: "coord-1",
    action: "cancel",
    language: "zh",
  });

  const switchCoordBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("切换主控模型"),
  )[0];
  assert.ok(switchCoordBtn);
  (switchCoordBtn.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(handoffCalls.length, 1);
  assert.equal(openedAgents.at(-1)?.agentId, "coord-backup");

  // 5. TeamConfigView: separate Coordinator section, dynamic reviewers, per-role backups, and pure Quota policy
  const { TeamConfigView } = await import("../client/TeamConfigScreen.tsx");
  uiSandbox.renderer.unmount();
  uiSandbox.renderer.render({
    __vnode: true,
    type: TeamConfigView,
    props: {
      theme: THEME,
      compact: false,
      cwd: "/workspace/demo-app",
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  const initialCfgText = collectText(uiSandbox.renderer.root);
  assert.match(initialCfgText, /跟随当前对话/);
  assert.match(initialCfgText, /限额应对策略/);

  // Expand standalone Coordinator Backup panel even while strategy is "off", add & remove a backup model
  const coordBackupToggle = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      String(n.props.accessibilityLabel ?? "").startsWith("主控 · 备用"),
  )[0];
  assert.ok(coordBackupToggle);
  (coordBackupToggle.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  const addCoordBackupBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("添加备用模型"),
  )[0];
  assert.ok(addCoordBackupBtn);
  (addCoordBackupBtn.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(savedConfigs.at(-1)?.coordinatorFailover?.fallbacks.length, 1);

  const removeCoordBackupBtn = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      String(n.props.accessibilityLabel ?? "").startsWith("移除 · 备用 #1"),
  )[0];
  assert.ok(removeCoordBackupBtn);
  (removeCoordBackupBtn.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(savedConfigs.at(-1)?.coordinatorFailover?.fallbacks.length, 0);
  // Collapse Coordinator backup panel
  (coordBackupToggle.props.onPress as () => void)();
  uiSandbox.renderer.rerender();

  // Add a 3rd code reviewer via "+ 添加审查员"
  const addCodeRevBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("添加审查员"),
  )[0];
  assert.ok(addCodeRevBtn);
  (addCodeRevBtn.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(savedConfigs.at(-1)?.teams["标准"].codeReviewers.length, 3);
  assert.match(collectText(uiSandbox.renderer.root), /代码审查 #3/);

  // Remove the 3rd code reviewer via inline Trash2 button
  const removeRev3Btn = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      String(n.props.accessibilityLabel ?? "").startsWith("移除 · 代码审查 #3"),
  )[0];
  assert.ok(removeRev3Btn);
  (removeRev3Btn.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(savedConfigs.at(-1)?.teams["标准"].codeReviewers.length, 2);

  // Enable separatePlanReviewers and add a 3rd plan reviewer via inline footer button
  const sepPlanSwitch = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "SettingsSwitch" &&
      String(n.props.label).includes("单独设置方案审查"),
  )[0];
  assert.ok(sepPlanSwitch);
  (sepPlanSwitch.props.onValueChange as (v: boolean) => void)(true);
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  const addPlanRevBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("添加方案审查"),
  )[0];
  assert.ok(addPlanRevBtn);
  (addPlanRevBtn.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(savedConfigs.at(-1)?.teams["标准"].planReviewers.length, 3);

  // Pure Quota protection policy: switching to handoff_then_wait with zero backups shows helpful hint
  const strategySelect = () =>
    findNodes(
      uiSandbox.renderer.root,
      (n) => n.type === "SettingsSelect" && n.props.label === "遇到 5h 限额时",
    )[0];
  assert.ok(strategySelect());
  (strategySelect().props.onValueChange as (v: string) => void)(
    "handoff_then_wait",
  );
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(
    savedConfigs.at(-1)?.coordinatorFailover?.strategy,
    "handoff_then_wait",
  );
  assert.match(collectText(uiSandbox.renderer.root), /尚未配置任何备用模型/);

  // Expand per-role Backup panel on Developer and add a cross-provider backup model (clears zero-backup hint!)
  const devBackupToggle = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      String(n.props.accessibilityLabel ?? "").startsWith("开发者 · 备用"),
  )[0];
  assert.ok(devBackupToggle);
  (devBackupToggle.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /暂无备用模型/);

  const addDevFallbackBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("添加备用模型"),
  )[0];
  assert.ok(addDevFallbackBtn);
  (addDevFallbackBtn.props.onPress as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(
    savedConfigs.at(-1)?.teams["标准"].developer.fallbacks?.length,
    1,
  );
  assert.equal(
    savedConfigs.at(-1)?.teams["标准"].developer.fallbacks?.[0].model,
    "claude/claude-opus-5-5",
  );
  assert.doesNotMatch(
    collectText(uiSandbox.renderer.root),
    /尚未配置任何备用模型/,
  );

  const overloadSwitch = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "SettingsSwitch" && String(n.props.label).includes("服务过载"),
  )[0];
  assert.ok(overloadSwitch);
  (overloadSwitch.props.onValueChange as (v: boolean) => void)(true);
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.equal(
    savedConfigs.at(-1)?.coordinatorFailover?.triggerOnOverload,
    true,
  );

  (strategySelect().props.onValueChange as (v: string) => void)("off");
  await new Promise((r) => setTimeout(r, 10));
  uiSandbox.renderer.rerender();
  assert.ok(
    findNodes(
      uiSandbox.renderer.root,
      (n) => n.props.label === "单任务最大自动切换次数",
    ).length,
  );
  assert.equal(
    findNodes(
      uiSandbox.renderer.root,
      (n) => n.props.label === "服务过载（529）时也触发",
    ).length,
    0,
  );

  // 6. Parallel Developer node card (scopeLabel) + Subagent Handoff Card rendering
  uiSandbox.renderer.render({
    __vnode: true,
    type: HandoffCard,
    props: {
      agentId: "dev-1",
      theme: THEME,
      item: {
        type: "plugin",
        kind: "team-coordinator-handoff",
        version: 1,
        data: {
          direction: "from",
          role: "developer",
          fromAgentId: "dev-1",
          toAgentId: "dev-2",
          fromModel: "claude/claude-opus-5-5",
          toModel: "codex/gpt-6.2-astra",
          reason: "quota",
          preservedSubagents: [],
          handoffCount: 1,
          workspaceId: "wks_demo",
          at: "2026-11-28T04:00:00.000Z",
        },
      },
    },
  });
  const subCardText = collectText(uiSandbox.renderer.root);
  assert.match(subCardText, /子会话已切换至备用模型/);
  assert.doesNotMatch(subCardText, /尚未派发子会话/);
});

test("Compact team graph reports the known recovery, permission and error states without inferring outcomes", async () => {
  uiSandbox.reset();
  uiSandbox.locale = "en";
  const { GlobalTeamGraphScreen } =
    await import("../client/TeamGraphPanel.tsx");
  uiSandbox.renderer.render({
    __vnode: true,
    type: GlobalTeamGraphScreen,
    props: { theme: THEME, layout: { compact: true }, params: {} },
  });
  const tree = sampleTree({
    runningCount: 0,
    recovery: {
      agentId: "rev-1",
      role: "code-reviewer",
      phase: "waiting_reset",
      strategy: "handoff_then_wait",
      reason: "quota limit",
      updatedAt: "2026-11-28T04:00:00.000Z",
    },
  });
  tree.layers[1].status = "idle";
  tree.layers[1].nodes[0].status = "idle";
  const update = () => {
    uiSandbox.emitSubscription("paseo_team.trees.watch", {
      trees: [{ ...tree }],
    });
    return collectText(uiSandbox.renderer.rerender());
  };
  assert.match(update(), /Waiting to resume/);
  const row = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes(tree.title),
  )[0];
  (row.props.onPress as () => void)();
  const waiting = collectText(uiSandbox.renderer.rerender());
  assert.match(waiting, /代码审查 #1 · Waiting to resume/);
  assert.match(waiting, /quota limit/);
  assert.doesNotMatch(
    waiting,
    /Done|Round complete|All sessions finished|Awaiting team|No sessions running|Cancel wait|coordinator quota/i,
  );

  tree.recovery = { ...tree.recovery!, agentId: "unlisted", phase: "checking" };
  const checking = update();
  assert.match(checking, /Checking quota/);
  assert.doesNotMatch(
    checking,
    /主控 · Checking quota|代码审查 #1 · Checking quota/,
  );

  tree.recovery = null;
  tree.attentionCount = 2;
  tree.layers[1].status = tree.layers[1].nodes[0].status =
    "awaiting_permission";
  tree.layers[2].status = tree.layers[2].nodes[0].status = "error";
  const attention = update();
  assert.match(attention, /开发者\s+Needs approval/);
  assert.match(attention, /代码审查 #1\s+Error/);
  assert.doesNotMatch(attention, /Waiting to resume|Round complete|Done/);
});

test("TeamGraphPanel folds inactive earlier stages and keeps idle and running agents distinct", async () => {
  uiSandbox.reset();
  const { WorkspaceConversationGraphPanel } =
    await import("../client/TeamGraphPanel.tsx");
  uiSandbox.workspaces.set("wks_deep", {
    id: "wks_deep",
    directory: "/workspace/deep-app",
    name: "deep-app",
  });

  const deepTree: AgentTreeSnapshotDto = {
    rootAgentId: "coord-deep",
    workspaceId: "wks_deep",
    title: "多波次收口与并行审查",
    cwd: "/workspace/deep-app",
    isTeamChat: true,
    totalAgents: 9,
    runningCount: 1,
    attentionCount: 0,
    createdAt: "2026-12-01T19:00:00Z",
    updatedAt: "2026-12-02T10:15:00Z",
    layers: [
      {
        layerId: "coordinator",
        title: "主控协调",
        status: "idle",
        nodes: [
          {
            agentId: "coord-deep",
            parentAgentId: null,
            workspaceId: "wks_deep",
            role: "coordinator",
            label: "主控",
            title: "多波次收口与并行审查",
            modelBadge: "antigravity/gemini-4-neon · xhigh",
            status: "idle",
            createdAt: "2026-12-01T19:00:00Z",
            updatedAt: "2026-12-02T10:15:00Z",
          },
        ],
      },
      ...([1, 2, 3, 4, 5] as const).map((i) => ({
        layerId: `hist-${i}`,
        title: `早期阶段 #${i}`,
        status: "idle" as const,
        nodes: [
          {
            agentId: `old-node-${i}`,
            parentAgentId: "coord-deep",
            workspaceId: "wks_deep",
            role: "developer" as const,
            label: `早期节点-${i}`,
            title: `历史开发 #${i}`,
            modelBadge: "antigravity/gemini-4-neon",
            status: "closed" as const,
            createdAt: `2026-12-01T2${i}:00:00Z`,
            updatedAt: `2026-12-01T2${i}:10:00Z`,
          },
        ],
      })),
      {
        layerId: "developer-active-upstream",
        title: "开发实现 · 第 4 阶段 · 2 路并行",
        status: "idle",
        nodes: [
          {
            agentId: "dev-current",
            parentAgentId: "coord-deep",
            workspaceId: "wks_deep",
            role: "developer",
            label: "开发者",
            scopeLabel: "issue-2a-4",
            title: "Dev #2a",
            modelBadge: "antigravity/gemini-4-neon · xhigh",
            status: "idle",
            createdAt: "2026-12-02T09:38:00Z",
            updatedAt: "2026-12-02T10:11:00Z",
          },
        ],
      },
      {
        layerId: "code-reviewer-live",
        title: "代码审查",
        status: "running",
        nodes: [
          {
            agentId: "cr-live-3",
            parentAgentId: "coord-deep",
            workspaceId: "wks_deep",
            role: "code-reviewer",
            label: "代码审查 #3",
            title: "CR #3: 联合代码审查",
            modelBadge: "codex/gpt-6.2-astra · high",
            status: "running",
            createdAt: "2026-12-02T10:14:00Z",
            updatedAt: "2026-12-02T10:15:00Z",
          },
        ],
      },
    ],
  };

  uiSandbox.renderer.render({
    __vnode: true,
    type: WorkspaceConversationGraphPanel,
    props: {
      workspaceId: "wks_deep",
      theme: THEME,
      layout: { compact: false, platform: "web" },
    },
  });
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    viewerAgentId: "coord-deep",
    rootAgentId: "coord-deep",
    tree: deepTree,
  });
  uiSandbox.renderer.rerender();

  const foldedText = collectText(uiSandbox.renderer.root);
  assert.match(foldedText, /主控\s+空闲/);
  assert.match(foldedText, /代码审查 #3\s+运行中/);
  assert.doesNotMatch(foldedText, /等待回传|已完成/);
  // 5 inactive historical stages are folded by default while keeping immediate upstream + live review visible
  assert.match(foldedText, /展开早期 5 个阶段（5 个会话）/);
  assert.doesNotMatch(foldedText, /早期节点-1/);
  assert.match(foldedText, /开发实现 · 第 4 阶段 · 2 路并行/);
  assert.match(foldedText, /代码审查 #3/);

  // Expanding reveals historical nodes and renders the collapse pill
  const expandBtn = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      collectText(n).includes("展开早期 5 个阶段（5 个会话）"),
  )[0];
  assert.ok(expandBtn);
  (expandBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();

  const expandedText = collectText(uiSandbox.renderer.root);
  assert.match(expandedText, /早期节点-1/);
  assert.match(expandedText, /收起早期 5 个阶段/);

  // Selecting a historical node keeps the list open until "收起早期 5 个阶段" is pressed, which cleanly clears selection & folds back
  const oldCard = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("早期节点-1"),
  )[0];
  assert.ok(oldCard);
  (oldCard.props.onPress as () => void)();
  uiSandbox.renderer.rerender();

  const collapseBtn = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" && collectText(n).includes("收起早期 5 个阶段"),
  )[0];
  assert.ok(collapseBtn);
  (collapseBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();
  assert.doesNotMatch(collectText(uiSandbox.renderer.root), /早期节点-1/);
});

function setupBundle(): ConfigBundleDto {
  const preset = {
    developer: { model: "auto" },
    expert: { model: "auto" },
    codeReviewers: [{ model: "auto" }, { model: "auto" }],
    planReviewers: [{ model: "auto" }, { model: "auto" }],
    separatePlanReviewers: false,
  };
  const provider = (id: string, ready: boolean, models: string[]) => ({
    provider: id,
    label: id,
    ready,
    modes: ["auto", "read-only", "full-access", "bypassPermissions"],
    models: models.map((model) => ({
      id: model,
      fullId: `${id}/${model}`,
      label: model,
      isDefault: model === "preferred",
      defaultThinkingId: "high",
      thinkingOptions: [{ id: "high", label: "High" }],
    })),
  });
  return {
    effectiveTeamName: "A",
    config: {
      schemaVersion: 5,
      default: "B",
      projects: { demo: "A" },
      teams: { A: preset, B: structuredClone(preset) },
      coordinatorFailover: {
        strategy: "off",
        fallbacks: [{ model: "old/backup" }],
      },
    },
    providers: [
      provider("offline", false, ["preferred"]),
      provider("empty", true, []),
      provider("other", true, ["other-model"]),
      provider("main", true, ["first", "preferred"]),
    ],
  };
}

async function openTeamSetup(
  bundle: ConfigBundleDto,
  cwd: string,
  locale = "zh-CN",
) {
  uiSandbox.reset();
  uiSandbox.locale = locale;
  const { TeamConfigView } = await import("../client/TeamConfigScreen.tsx");
  const { PaseoTeamConfigSchema } = await import("../shared/contracts.ts");
  const saves: ConfigBundleDto["config"][] = [];
  uiSandbox.rpcHandlers.set("paseo_team.config.get", async () => bundle);
  uiSandbox.rpcHandlers.set("paseo_team.config.save", async (input) => {
    const config = PaseoTeamConfigSchema.parse(
      (input as ConfigBundleDto).config,
    );
    saves.push(config);
    return { ...bundle, config };
  });

  const renderer = uiSandbox.renderer;
  const flush = async () => {
    await flushAsync();
    renderer.rerender();
  };
  renderer.render({
    __vnode: true,
    type: TeamConfigView,
    props: { cwd, compact: true, theme: THEME },
  });
  await flush();
  const text = () => collectText(renderer.root);
  const find = (type: string, label?: string) => {
    const node = findNodes(
      renderer.root,
      (n) =>
        n.type === type &&
        (!label ||
          n.props.accessibilityLabel === label ||
          n.props.label === label ||
          collectText(n) === label),
    )[0];
    assert.ok(node, `Missing ${type} ${label ?? ""}`);
    return node.props;
  };
  const press = (label: string) => {
    (find("Pressable", label).onPress as () => void)();
    renderer.rerender();
  };
  const type = (value: string) => {
    (find("TextInput").onChangeText as (text: string) => void)(value);
    renderer.rerender();
  };
  const change = (label: string, value: string | boolean) => {
    (
      find(
        typeof value === "boolean" ? "SettingsSwitch" : "SettingsSelect",
        label,
      ).onValueChange as (v: string | boolean) => void
    )(value);
    renderer.rerender();
  };
  return { find, press, type, change, text, saves, flush };
}

test("Setup requests speed controls on demand and saves only the chosen role or backup", async () => {
  const bundle = setupBundle();
  const developer = {
    model: "main/preferred",
    thinking: "high",
    mode: "read-only",
    focus: "支付",
    fallbacks: [{ model: "other/other-model" }],
  };
  bundle.config.teams.A.developer = developer;
  bundle.config.coordinatorFailover!.fallbacks = [{ model: "main/first" }];
  const { press, flush, text, saves } = await openTeamSetup(bundle, "/speed");
  const drafts: Record<string, unknown>[] = [];
  uiSandbox.listControls = async (draft) => {
    drafts.push(draft);
    return draft.provider === "other/other-model"
      ? {
          controls: [{ type: "toggle", key: "fast_mode", label: "Fast" }],
          options: { fast_mode: true },
        }
      : {
          controls: [
            { type: "toggle", key: "plan_mode", label: "Plan" },
            {
              type: "select",
              key: "service_tier",
              choices: [
                { value: "default", label: "Normal" },
                { value: "flex", label: "Flex" },
                { value: "priority", label: "Fast" },
              ],
            },
          ],
          options: { service_tier: "default" },
        };
  };
  assert.doesNotMatch(text(), /Fast|Flex/);
  press("开发者 · 速度");
  await flush();
  assert.deepEqual(drafts, [
    {
      provider: "main/preferred",
      cwd: "/speed",
      modeId: "read-only",
      thinkingOptionId: "high",
    },
  ]);
  assert.match(text(), /跟随宿主默认速度 Normal/);
  assert.doesNotMatch(text(), /Plan/);
  press("Fast");
  await flush();
  assert.deepEqual(saves[0].teams.A.developer, {
    ...developer,
    speed: "priority",
  });
  assert.deepEqual(saves[0].teams.B, bundle.config.teams.B);
  press("开发者 · 备用 (1)");
  press("备用 #1 · 速度");
  await flush();
  press("Normal");
  await flush();
  assert.equal(saves[1].teams.A.developer.fallbacks?.[0].speed, false);
  press("开发者 · 备用 (1)");
  press("主控 · 备用 (1)");
  press("备用 #1 · 速度");
  await flush();
  press("Flex");
  await flush();
  assert.equal(saves[2].coordinatorFailover?.fallbacks[0].speed, "flex");
  assert.equal(saves[2].teams.A.developer.speed, "priority");
  press("main / preferred");
  press("first main/first");
  assert.match(text(), /速度\s*·\s*Fast\s*→\s*跟随宿主默认速度/);
  press("确认变更");
  await flush();
  assert.equal(saves[3].teams.A.developer.speed, undefined);
  assert.equal(saves[3].teams.A.developer.fallbacks?.[0].speed, false);
});

test("Setup allows clearing a saved speed after errors and shows no fabricated tiers", async () => {
  const bundle = setupBundle();
  bundle.config.teams.A.expert = { model: "other/other-model", speed: true };
  const { press, flush, text, saves } = await openTeamSetup(bundle, "", "en");
  let attempts = 0;
  uiSandbox.listControls = async ({ cwd }) => {
    assert.equal(cwd, "~");
    return ++attempts === 1 ? { error: "offline" } : { controls: [] };
  };
  press("Expert · Speed");
  await flush();
  assert.match(text(), /Could not load speed options/);
  press("Retry");
  await flush();
  assert.match(text(), /no speed options/);
  assert.doesNotMatch(text(), /Normal|Flex/);
  assert.equal(saves.length, 0);
  press("Use host default");
  await flush();
  assert.deepEqual(saves[0].teams.A.expert, { model: "other/other-model" });
});

test("TeamConfigView previews real default and independent reviewer models, then fills only missing seats once", async () => {
  const bundle = setupBundle();
  const preset = bundle.config.teams.A;
  bundle.providers[3].models[1].thinkingOptions.push({
    id: "low",
    label: "Low",
  });
  preset.developer = {
    model: "auto",
    thinking: "low",
    mode: "read-only",
    focus: "性能",
    fallbacks: [{ model: "old/dev" }],
  };
  preset.expert = { model: "other/chosen", mode: "full-access" };
  preset.coordinatorFocus = "交付";
  preset.codeReviewers[1] = { model: "other/legacy", focus: "维护性" };
  preset.separatePlanReviewers = true;
  const { text, press, saves, find, flush } = await openTeamSetup(
    bundle,
    "/preview",
  );
  assert.match(
    text(),
    /尚未设置模型的角色 开发者 · 代码审查 #1 · 方案审查 #1 · 方案审查 #2/,
  );
  press("预览模型建议");
  const preview = collectText(
    findNodes(uiSandbox.renderer.root, (n) => n.type === "Modal")[0],
  );
  assert.match(preview, /开发者\s+→\s+main\/preferred/);
  assert.match(preview, /代码审查 #1\s+→\s+other\/other-model/);
  assert.match(preview, /方案审查 #1\s+→\s+main\/preferred/);
  assert.doesNotMatch(
    preview,
    /offline|empty|专家|代码审查 #2|bypassPermissions|full-access/,
  );
  press("取消");
  assert.equal(saves.length, 0);
  press("预览模型建议");
  const confirm = find("Pressable", "确认补齐").onPress as () => void;
  confirm();
  confirm();
  await flush();
  const expected = structuredClone(bundle.config);
  const team = expected.teams.A;
  team.developer.model = "main/preferred";
  team.codeReviewers[0].model = "other/other-model";
  for (const rev of team.planReviewers) rev.model = "main/preferred";
  assert.deepEqual(saves, [expected]);
  assert.doesNotMatch(text(), /预览模型建议|尚未设置模型的角色/);
});

test("TeamConfigView explains missing catalogs, a single provider and shared seats without recommending elevated modes", async () => {
  const bundle = setupBundle();
  bundle.providers.length = 2;
  bundle.providers[1].models.push({
    id: "",
    fullId: "empty/",
    label: "",
    thinkingOptions: [],
  });
  const empty = await openTeamSetup(bundle, "/empty", "en-US");
  assert.match(empty.text(), /No models are ready.*Connect a provider/);
  assert.doesNotMatch(empty.text(), /Preview suggestions/);
  assert.equal(empty.saves.length, 0);
  bundle.providers.push(setupBundle().providers[3]);
  const single = await openTeamSetup(bundle, "/single", "en");
  assert.match(single.text(), /Only one provider/);
  single.press("Preview suggestions");
  assert.match(single.text(), /Plan review uses the code reviewers/);
  assert.doesNotMatch(
    single.text(),
    /Plan Reviewer #|full-access|bypassPermissions/,
  );
  single.press("Apply suggestions");
  await single.flush();
  const team = single.saves[0].teams.A;
  assert.deepEqual(team.planReviewers, team.codeReviewers);
  assert.deepEqual(team.developer, { model: "main/preferred" });

  bundle.config.teams.A.developer.mode = "bypassPermissions";
  const partial = await openTeamSetup(bundle, "/partial", "en");
  partial.press("Preview suggestions");
  assert.match(partial.text(), /Developer\s+→\s+Choose manually/);
  partial.press("Apply suggestions");
  await partial.flush();
  assert.deepEqual(
    partial.saves[0].teams.A.developer,
    bundle.config.teams.A.developer,
  );
  assert.deepEqual(partial.saves[0].teams.A.expert, {
    model: "main/preferred",
  });

  bundle.providers[2].modes = ["full-access"];
  bundle.providers[2].defaultModeId = "full-access";
  const unsafe = await openTeamSetup(bundle, "/unsafe", "en");
  assert.match(unsafe.text(), /manual choice/);
  assert.doesNotMatch(unsafe.text(), /Preview suggestions/);
  assert.equal(unsafe.saves.length, 0);
});

test("TeamConfigView validates, saves and clears optional focus per primary seat and retains it across edits and copies", async () => {
  const bundle = setupBundle();
  const active = bundle.config.teams.A;
  active.developer = {
    model: "main/first",
    fallbacks: [{ model: "old/backup" }],
  };
  active.separatePlanReviewers = true;
  const { text, find, press, change, type, saves, flush } = await openTeamSetup(
    bundle,
    "/focus",
  );
  const team = () => saves.at(-1)!.teams.A;
  press("开发者 · 备用 (1)");
  assert.equal(
    findNodes(
      uiSandbox.renderer.root,
      (n) =>
        String(n.props.accessibilityLabel).endsWith(" · 附加提示词") &&
        n.type === "Pressable",
    ).length,
    8,
  );
  press("开发者 · 附加提示词");
  assert.match(text(), /额外要求或工作习惯.*独立全量审查不变/);
  assert.equal(find("TextInput").maxLength, 2000);
  assert.equal(find("TextInput").multiline, true);
  type("第一行\n第二行");
  assert.match(text(), /7 \/ 2000/);
  type("含非法控制符\u0007");
  assert.match(text(), /不含不支持的控制字符/);
  type("🎯".repeat(1001));
  assert.match(text(), /最多 2000 个 UTF-16 单元/);
  assert.equal(saves.length, 0);
  type("🎯".repeat(1000));
  assert.match(text(), /2000 \/ 2000/);
  press("取消");
  assert.equal(saves.length, 0);
  for (const role of [
    "主控",
    "开发者",
    "专家",
    "代码审查 #1",
    "代码审查 #2",
    "方案审查 #1",
  ]) {
    press(`${role} · 附加提示词`);
    type("草稿");
    type(`  ${role}方向\n第二行要求  `);
    const count: number = saves.length;
    press("保存");
    await flush();
    assert.equal(saves.length, count + 1);
  }
  assert.equal(team().coordinatorFocus, "主控方向\n第二行要求");
  assert.equal(team().expert.focus, "专家方向\n第二行要求");
  assert.equal(team().planReviewers[0].focus, "方案审查 #1方向\n第二行要求");
  assert.equal(team().codeReviewers[1].focus, "代码审查 #2方向\n第二行要求");
  assert.equal(saves.length, 6);

  press("main / first");
  press("preferred main/preferred");
  await flush();
  press("auto");
  press("Read-only read-only");
  await flush();
  press("High");
  press("模型默认");
  await flush();
  assert.equal(team().developer.focus, "开发者方向\n第二行要求");
  assert.equal(team().developer.mode, "read-only");
  assert.equal(team().developer.thinking, undefined);
  assert.deepEqual(team().developer.fallbacks, [{ model: "old/backup" }]);
  change("单独设置方案审查", false);
  await flush();
  assert.deepEqual(team().planReviewers, team().codeReviewers);
  press("代码审查 #1 · 附加提示词");
  press("清空");
  assert.equal(find("TextInput").value, "");
  press("保存");
  await flush();
  assert.equal(team().codeReviewers[0].focus, undefined);
  assert.equal(team().planReviewers[0].focus, undefined);
  change("单独设置方案审查", true);
  await flush();
  assert.equal(team().planReviewers[0].focus, "方案审查 #1方向\n第二行要求");
  press("新建预设");
  type("Copy");
  press("创建");
  await flush();
  assert.deepEqual(saves.at(-1)!.teams.Copy, team());
  press("主控 · 附加提示词");
  type("   ");
  press("保存");
  await flush();
  assert.equal(saves.at(-1)!.teams.Copy.coordinatorFocus, undefined);
  assert.equal(team().coordinatorFocus, "主控方向\n第二行要求");
});

test("TeamConfigView rejects stale preview and focus saves across presets, renumbered seats and pending RPCs", async () => {
  const bundle = setupBundle();
  const { press, type, find, change, saves, flush, text } = await openTeamSetup(
    bundle,
    "/stale",
  );
  press("预览模型建议");
  const apply = find("Pressable", "确认补齐").onPress as () => void;
  change("正在编辑", "B");
  apply();
  assert.equal(saves.length, 0);
  press("代码审查 #1 · 附加提示词");
  type("旧席位");
  const save = find("Pressable", "保存").onPress as () => void;
  press("移除 · 代码审查 #1");
  await flush();
  save();
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].teams.B.codeReviewers, [{ model: "auto" }]);

  let rejectSave!: (err: Error) => void;
  const pending = new Promise<ConfigBundleDto>((_, reject) => {
    rejectSave = reject;
  });
  let calls = 0;
  uiSandbox.rpcHandlers.set("paseo_team.config.save", async () => {
    calls++;
    return pending;
  });
  press("专家 · 附加提示词");
  type("未保存");
  const submit = find("Pressable", "保存").onPress as () => void;
  submit();
  submit();
  uiSandbox.renderer.rerender();
  assert.match(text(), /保存中/);
  assert.equal(calls, 1);
  rejectSave(new Error("save failed"));
  await flush();
  assert.match(uiSandbox.toasts.at(-1)!.message, /已加载最新配置.*重新预览/);
  assert.match(text(), /已刷新/);
  press("专家 · 附加提示词");
  assert.equal(find("TextInput").value, "");
});

test("TeamConfigView requires compatible effort and mode before ranking defaults and avoids the existing backup", async () => {
  const bundle = setupBundle();
  const preset = bundle.config.teams.A;
  preset.developer = { model: "auto", mode: "read-only", thinking: "low" };
  preset.expert = { model: "auto", thinking: "medium" };
  preset.codeReviewers[0] = { model: "auto", mode: "plan", thinking: "low" };
  preset.codeReviewers[1] = {
    model: "auto",
    fallbacks: [{ model: "other/other-model" }],
  };
  bundle.providers[3].models[0].thinkingOptions.push({
    id: "low",
    label: "Low",
  });
  bundle.providers[2].models[0].thinkingOptions = [];
  const { press, text, saves, flush } = await openTeamSetup(
    bundle,
    "/constraints",
  );
  press("预览模型建议");
  assert.match(text(), /开发者\s+→\s+main\/first/);
  assert.match(text(), /专家\s+→\s+手动选择/);
  assert.match(text(), /代码审查 #1\s+→\s+手动选择/);
  assert.match(text(), /代码审查 #2\s+→\s+main\/preferred/);
  press("确认补齐");
  await flush();
  const next = saves[0].teams.A;
  assert.deepEqual(next.developer, {
    ...preset.developer,
    model: "main/first",
  });
  assert.deepEqual(next.expert, preset.expert);
  assert.deepEqual(next.codeReviewers[0], preset.codeReviewers[0]);
  assert.deepEqual(next.codeReviewers[1], {
    ...preset.codeReviewers[1],
    model: "main/preferred",
  });
});

test("TeamConfigView shows effective permissions and effort before a manual change and offers no bare providers", async () => {
  const bundle = setupBundle();
  const current = {
    model: "auto",
    mode: "read-only",
    thinking: "low",
    focus: "边界",
    fallbacks: [{ model: "old/backup" }],
  };
  bundle.config.teams.A.developer = current;
  const other = bundle.providers[2];
  other.modes = ["full-access"];
  other.defaultModeId = "full-access";
  bundle.providers[3].models[0].thinkingOptions.push({
    id: "low",
    label: "Low",
  });
  const { press, text, saves, flush } = await openTeamSetup(bundle, "/manual");
  const open = () => press("未设置，请选择模型");
  open();
  assert.doesNotMatch(text(), /提供商默认模型|empty|offline/);
  press("other-model other/other-model");
  assert.match(text(), /read-only\s+→\s+full-access/);
  assert.match(text(), /low\s+→\s+high/);
  press("取消");
  open();
  press("preferred main/preferred");
  assert.match(text(), /low\s+→\s+high/);
  press("取消");
  assert.equal(saves.length, 0);
  open();
  press("first main/first");
  await flush();
  assert.deepEqual(saves[0].teams.A.developer, {
    ...current,
    model: "main/first",
  });
  press("main / first");
  press("other-model other/other-model");
  assert.equal(saves.length, 1);
  press("确认变更");
  await flush();
  assert.deepEqual(saves[1].teams.A.developer, {
    ...current,
    model: "other/other-model",
    mode: undefined,
    thinking: "high",
  });
  assert.match(text(), /full-access/);
});

test("TeamConfigView uses its own revision and requires a new preview after a conflicting save", async () => {
  const bundle = setupBundle();
  bundle.revision = "first";
  const { press, find, text, flush } = await openTeamSetup(bundle, "/conflict");
  press("预览模型建议");
  const stale = find("Pressable", "确认补齐").onPress as () => void;
  const latest = structuredClone(bundle);
  latest.revision = "second";
  latest.config.teams.A.developer = {
    model: "other/other-model",
    focus: "from another window",
  };
  latest.config.teams.B.coordinatorFocus = "also changed";
  let reads = 0;
  const attempts: {
    config: ConfigBundleDto["config"];
    expectedRevision?: string;
  }[] = [];
  uiSandbox.rpcHandlers.set("paseo_team.config.get", async () => {
    reads++;
    return latest;
  });
  uiSandbox.rpcHandlers.set("paseo_team.config.save", async (input) => {
    const req = input as (typeof attempts)[number];
    attempts.push(req);
    if (req.expectedRevision !== latest.revision) throw new Error("conflict");
    return { ...latest, config: req.config, revision: "third" };
  });
  stale();
  await flush();
  stale();
  assert.equal(reads, 1);
  assert.deepEqual(
    attempts.map((a) => a.expectedRevision),
    ["first"],
  );
  assert.match(text(), /other \/ other-model/);
  assert.doesNotMatch(text(), /确认补齐/);
  assert.match(uiSandbox.toasts.at(-1)!.message, /重新预览/);
  press("预览模型建议");
  assert.doesNotMatch(text(), /开发者\s+→/);
  press("确认补齐");
  await flush();
  assert.equal(attempts[1].expectedRevision, "second");
  assert.deepEqual(
    attempts[1].config.teams.A.developer,
    latest.config.teams.A.developer,
  );
  assert.deepEqual(attempts[1].config.teams.B, latest.config.teams.B);
});

test("TeamConfigView reloads a committed write after a lost reply and never overwrites it on the next edit", async () => {
  const bundle = setupBundle();
  bundle.revision = "before";
  const { press, type, flush, find } = await openTeamSetup(bundle, "/lost");
  let latest = bundle;
  const versions: (string | undefined)[] = [];
  uiSandbox.rpcHandlers.set("paseo_team.config.get", async () => latest);
  uiSandbox.rpcHandlers.set("paseo_team.config.save", async (input) => {
    const req = input as {
      config: ConfigBundleDto["config"];
      expectedRevision?: string;
    };
    versions.push(req.expectedRevision);
    latest = {
      ...latest,
      config: req.config,
      revision: "saved-" + versions.length,
    };
    if (versions.length === 1) throw new Error("reply lost");
    return latest;
  });
  press("主控 · 附加提示词");
  type("已写入");
  press("保存");
  await flush();
  assert.deepEqual(versions, ["before"]);
  press("主控 · 附加提示词");
  assert.equal(find("TextInput").value, "已写入");
  press("取消");
  for (const role of ["专家", "开发者"]) {
    press(role + " · 附加提示词");
    type("新编辑");
    press("保存");
    await flush();
  }
  assert.deepEqual(versions, ["before", "saved-1", "saved-2"]);
  assert.equal(latest.config.teams.A.coordinatorFocus, "已写入");
  assert.equal(latest.config.teams.A.expert.focus, "新编辑");
});

test("TeamConfigView omits revision for legacy servers and locks stale handlers if reloading fails", async () => {
  const { press, find, text, flush } = await openTeamSetup(
    setupBundle(),
    "/legacy",
    "en",
  );
  const attempts: unknown[] = [];
  uiSandbox.rpcHandlers.set("paseo_team.config.save", async (input) => {
    attempts.push(input);
    throw new Error("offline");
  });
  uiSandbox.rpcHandlers.set("paseo_team.config.get", async () => {
    throw new Error("offline");
  });
  press("Preview suggestions");
  const stale = find("Pressable", "Apply suggestions").onPress as () => void;
  stale();
  await flush();
  assert.match(text(), /Could not load presets/);
  assert.doesNotMatch(text(), /Apply suggestions|Preview suggestions/);
  stale();
  await flush();
  assert.equal(attempts.length, 1);
  assert.equal(Object.hasOwn(attempts[0] as object, "expectedRevision"), false);
});

test("suggestions prefer a different backup provider before model ID and separate reviewers from both authors", async () => {
  const { suggestModels } = await import("../client/model-suggestions.ts");
  const bundle = setupBundle();
  const preset = bundle.config.teams.A;
  const providers = bundle.providers;
  const suggest = () => suggestModels(preset, providers, "en").patch;
  preset.developer = { model: "", fallbacks: [{ model: "main/first" }] };
  preset.expert = { model: "main/preferred" };
  assert.equal(suggest().developer.model, "other/other-model");
  providers[2].ready = false;
  assert.equal(suggest().developer.model, "main/preferred");
  providers[2].ready = true;
  preset.developer.model = "other/other-model";
  for (const provider of ["review", "backup"]) {
    const entry = structuredClone(providers[3]);
    entry.provider = provider;
    entry.models.forEach((m) => (m.fullId = provider + "/" + m.id));
    providers.push(entry);
  }
  preset.codeReviewers[0].fallbacks = [{ model: "review/first" }];
  assert.deepEqual(
    suggest().codeReviewers.map((r) => r.model),
    ["backup/preferred", "review/preferred"],
  );
  providers[5].defaultModeId = "bypassPermissions";
  providers[4].defaultModeId = "full-access";
  assert.equal(suggest().codeReviewers[0].model, "main/preferred");
});

test("a missing revision after save forces a refresh before further edits", async () => {
  const bundle = setupBundle();
  bundle.revision = "initial";
  const ui = await openTeamSetup(bundle, "/missing-revision");
  let reads = 0;
  uiSandbox.rpcHandlers.set("paseo_team.config.save", async () => ({
    ...bundle,
    revision: undefined,
  }));
  uiSandbox.rpcHandlers.set("paseo_team.config.get", async () => {
    reads++;
    return { ...bundle, revision: "latest" };
  });
  ui.press("预览模型建议");
  ui.press("确认补齐");
  await ui.flush();
  assert.equal(reads, 1);
  assert.match(ui.text(), /已刷新/);
});

test("TeamConfigView renders optional bilingual DevOps card, keeps it out of required suggestions, supports selection/reset, and TeamGraphPanel renders devops node", async () => {
  const { suggestModels } = await import("../client/model-suggestions.ts");
  const { WorkspaceConversationGraphPanel } =
    await import("../client/TeamGraphPanel.tsx");

  // 1. Chinese UI: pure idiomatic Chinese labels, optional DevOps never listed as missing model
  const zhBundle = setupBundle();
  zhBundle.config.teams.A.developer = { model: "main/first" };
  zhBundle.config.teams.A.expert = { model: "main/preferred" };
  zhBundle.config.teams.A.codeReviewers = [{ model: "other/other-model" }];
  zhBundle.config.teams.A.planReviewers = [{ model: "other/other-model" }];
  const zhUi = await openTeamSetup(zhBundle, "/devops-zh", "zh");
  assert.match(zhUi.text(), /运维部署（可选）/);
  assert.match(zhUi.text(), /可选，留空时自动沿用开发者模型/);
  assert.doesNotMatch(zhUi.text(), /尚未设置模型的角色/);
  assert.doesNotMatch(zhUi.text(), /\bDevOps\b/);

  // Pick a model for DevOps, confirm save, then one-click reset back to follow Developer
  zhUi.press("跟随开发者");
  zhUi.press("other-model other/other-model");
  await zhUi.flush();
  assert.equal(zhUi.saves.length, 1);
  assert.equal(zhUi.saves[0].teams.A.devops?.model, "other/other-model");

  zhUi.press("恢复跟随开发者 · 运维部署");
  await zhUi.flush();
  assert.equal(zhUi.saves.length, 2);
  assert.equal(zhUi.saves[1].teams.A.devops, undefined);

  // 2. English UI: clear optional DevOps card & hint, and inherits Developer's dangerous mode visually
  const enBundle = setupBundle();
  enBundle.config.teams.A.developer = {
    model: "main/first",
    mode: "full-access",
  };
  const enUi = await openTeamSetup(enBundle, "/devops-en", "en");
  assert.match(enUi.text(), /DevOps \(optional\)/);
  assert.match(enUi.text(), /Optional; falls back to Developer when unset/);
  // Both Developer and unset DevOps show ShieldOff warning for inherited full-access
  assert.equal(
    findNodes(
      uiSandbox.renderer.root,
      (n) => n.type === "Icon" && n.props.name === "ShieldOff",
    ).length,
    2,
  );
  // Missing models banner must NOT include DevOps
  const suggestions = suggestModels(
    enBundle.config.teams.A,
    enBundle.providers,
    "en",
  );
  assert.equal(
    suggestions.missing.some((m) => m.title === "DevOps"),
    false,
  );

  // 3. TeamGraphPanel renders a devops node with Terminal icon and localized label
  uiSandbox.renderer.unmount();
  uiSandbox.locale = "zh-CN";
  uiSandbox.renderer.render({
    __vnode: true,
    type: WorkspaceConversationGraphPanel,
    props: {
      theme: THEME,
      layout: { compact: false },
      workspaceId: "wks_ops",
    },
  });
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    workspaceId: "wks_ops",
    viewerAgentId: null,
    rootAgentId: "coord-1",
    timestamp: "2026-12-13T12:00:00.000Z",
    tree: {
      rootAgentId: "coord-1",
      workspaceId: "wks_ops",
      title: "部署巡检",
      cwd: "/tmp/repo",
      isTeamChat: true,
      totalAgents: 2,
      runningCount: 1,
      attentionCount: 0,
      createdAt: "2026-12-13T12:00:00.000Z",
      updatedAt: "2026-12-13T12:00:00.000Z",
      layers: [
        {
          layerId: "coordinator",
          title: "主控协调",
          status: "idle",
          nodes: [
            {
              agentId: "coord-1",
              parentAgentId: null,
              workspaceId: "wks_ops",
              role: "coordinator",
              label: "主控",
              title: "部署巡检",
              modelBadge: "claude/opus",
              status: "idle",
              createdAt: "2026-12-13T12:00:00.000Z",
              updatedAt: "2026-12-13T12:00:00.000Z",
            },
          ],
        },
        {
          layerId: "devops-1",
          title: "运维部署",
          status: "running",
          nodes: [
            {
              agentId: "ops-1",
              parentAgentId: "coord-1",
              workspaceId: "wks_ops",
              role: "devops",
              label: "运维部署",
              title: "DevOps (prod)",
              modelBadge: "codex/gpt-6",
              scopeLabel: "prod",
              status: "running",
              createdAt: "2026-12-13T12:00:05.000Z",
              updatedAt: "2026-12-13T12:00:05.000Z",
            },
          ],
        },
      ],
    },
  });
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /运维部署/);
  assert.ok(
    findNodes(
      uiSandbox.renderer.root,
      (n) => n.type === "Icon" && n.props.name === "Terminal",
    ).length >= 1,
  );
});

test("SwitchPresetPopover renders bilingual preset cards, switches preset zero-turn, handles unset warnings, and resets to default", async () => {
  uiSandbox.reset();
  const { registerTeamComposerPills } =
    await import("../client/composer-pill.tsx");
  const { TEAM_DIRECTIVES_METADATA_KEY, TEAM_ENABLED_METADATA_KEY } =
    await import("../shared/contracts.ts");

  const mock = createClientMock({
    initialAgents: [
      {
        id: "coord-preset",
        workspaceId: "wks_preset",
        cwd: "/workspace/demo-app",
        status: "idle",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
  });

  uiSandbox.rpcHandlers.set("paseo_team.config.get", async () => ({
    config: {
      schemaVersion: 5,
      default: "Standard",
      projects: {},
      teams: {
        Standard: {
          developer: { model: "antigravity/gemini-4-neon" },
          expert: { model: "claude/claude-opus-5-5" },
          codeReviewers: [
            { model: "claude/claude-opus-5-5" },
            { model: "codex/gpt-6.2-astra" },
          ],
          separatePlanReviewers: false,
          planReviewers: [
            { model: "claude/claude-opus-5-5" },
            { model: "codex/gpt-6.2-astra" },
          ],
        },
        Astra63: {
          developer: { model: "codex/gpt-6.2-astra" },
          devops: { model: "claude/claude-sonnet-5-5" },
          expert: { model: "claude/claude-opus-5-5" },
          codeReviewers: [{ model: "claude/claude-opus-5-5" }],
          separatePlanReviewers: false,
          // Stale unset planReviewers must NOT flag incomplete when separatePlanReviewers is false
          planReviewers: [{ model: "auto" }],
        },
        DraftPreset: {
          developer: { model: "auto" },
          expert: { model: "claude/claude-opus-5-5" },
          codeReviewers: [{ model: "auto" }],
          separatePlanReviewers: false,
          planReviewers: [{ model: "auto" }],
        },
        SeparateUnsetPlan: {
          developer: { model: "codex/gpt-6.2-astra" },
          expert: { model: "claude/claude-opus-5-5" },
          codeReviewers: [{ model: "claude/claude-opus-5-5" }],
          separatePlanReviewers: true,
          planReviewers: [{ model: "auto" }],
        },
      },
    },
    effectiveTeamName: "Standard",
    providers: [],
  }));

  uiSandbox.rpcHandlers.set(
    "paseo_team.conversation.set_preset",
    async (raw: unknown) => {
      const inp = raw as {
        agentId: string;
        preset?: string | null;
        language?: "en" | "zh";
      };
      if (inp.preset === "DraftPreset") {
        return {
          agentId: inp.agentId,
          effectiveTeamName: "DraftPreset",
          overrideTeamName: "DraftPreset",
          unsetRoles:
            inp.language === "zh"
              ? ["开发者", "代码审查 #1"]
              : ["Developer", "Code Reviewer #1"],
        };
      }
      if (!inp.preset) {
        return {
          agentId: inp.agentId,
          effectiveTeamName: "Standard",
          overrideTeamName: null,
          unsetRoles: [],
        };
      }
      return {
        agentId: inp.agentId,
        effectiveTeamName: inp.preset,
        overrideTeamName: inp.preset,
        unsetRoles: [],
      };
    },
  );

  const cleanup = registerTeamComposerPills(mock.client as never);
  await new Promise((r) => setTimeout(r, 10));

  const getSwitchMenuItem = () => {
    const pill = mock.pills.get("coord-preset")!;
    assert.equal(pill.behavior.kind, "menu");
    if (pill.behavior.kind !== "menu") throw new Error("expected menu");
    const item = pill.behavior.items[2];
    assert.equal(item.id, "switch-preset");
    return item;
  };

  assert.equal(getSwitchMenuItem().title, "切换预设");

  let closeCount = 0;
  const openSwitchPopover = async (compact = false) => {
    const item = getSwitchMenuItem();
    assert.equal(item.behavior.kind, "popover");
    if (item.behavior.kind !== "popover") throw new Error("expected popover");
    uiSandbox.renderer.render({
      __vnode: true,
      type: item.behavior.Content,
      props: {
        context: "agent",
        workspaceId: "wks_preset",
        agentId: "coord-preset",
        theme: THEME,
        layout: { compact },
        close: () => {
          closeCount += 1;
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    uiSandbox.renderer.rerender();
    assertPopoverBudget(compact ? 190 : 210);
  };

  // 1. Open in Chinese compact mode: lists all presets with summaries and default badge
  await openSwitchPopover(true);
  const zhText = collectText(uiSandbox.renderer.root);
  assert.match(zhText, /切换预设/);
  assert.match(zhText, /当前预设/);
  assert.match(zhText, /跟随默认/);
  assert.match(zhText, /Standard/);
  assert.match(zhText, /Astra63/);
  assert.match(zhText, /2 位审查员/);
  assert.match(zhText, /独立运维/);
  assert.match(zhText, /未配齐模型/);
  assert.doesNotMatch(zhText, /恢复跟随默认/);

  // Shared plan reviewers (separatePlanReviewers=false) ignore stale planReviewers=["auto"],
  // whereas separatePlanReviewers=true checks planReviewers cleanly.
  const astraCard = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("Astra63"),
  )[0];
  assert.ok(astraCard);
  assert.doesNotMatch(collectText(astraCard), /未配齐模型/);
  const sepUnsetCard = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "Pressable" && collectText(n).includes("SeparateUnsetPlan"),
  )[0];
  assert.ok(sepUnsetCard);
  assert.match(collectText(sepUnsetCard), /未配齐模型/);

  // 2. Click Astra63: calls setConversationPresetRpc, updates menu item title immediately, closes popover
  const astraBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("Astra63"),
  )[0];
  assert.ok(astraBtn);
  await (astraBtn.props.onPress as () => Promise<void>)();
  assert.equal(closeCount, 1);
  assert.equal(getSwitchMenuItem().title, "切换预设（Astra63）");
  const lastCall = mock.clientRpcCalls.at(-1);
  assert.equal(lastCall?.name, "paseo_team.conversation.set_preset");
  assert.deepEqual(lastCall?.input, {
    agentId: "coord-preset",
    cwd: "/workspace/demo-app",
    preset: "Astra63",
    language: "zh",
  });
  uiSandbox.renderer.unmount();

  // 3. Reopen popover: shows "本对话已指定" and "恢复跟随默认", and clicking DraftPreset keeps popover open with warning
  await openSwitchPopover(false);
  const pinnedText = collectText(uiSandbox.renderer.root);
  assert.match(pinnedText, /本对话已指定/);
  assert.match(pinnedText, /恢复跟随默认/);

  const draftBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("DraftPreset"),
  )[0];
  assert.ok(draftBtn);
  await (draftBtn.props.onPress as () => Promise<void>)();
  uiSandbox.renderer.rerender();
  assert.equal(closeCount, 1); // Did not silently close with unset roles
  assertUnclampedMessage(/已切换为「DraftPreset」，但以下角色尚未选模型/);

  // 4. Click "恢复跟随默认": sends preset: null, resets menu item title and closes
  const resetBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("恢复跟随默认"),
  )[0];
  assert.ok(resetBtn);
  await (resetBtn.props.onPress as () => Promise<void>)();
  assert.equal(closeCount, 2);
  assert.equal(getSwitchMenuItem().title, "切换预设");
  assert.deepEqual(mock.clientRpcCalls.at(-1)?.input, {
    agentId: "coord-preset",
    cwd: "/workspace/demo-app",
    preset: null,
    language: "zh",
  });
  uiSandbox.renderer.unmount();

  // 5. English UI renders pure English labels and honors metadata-driven teamOverride
  mock.client.i18n.locale = "en-US";
  mock.pushAgentUpsert({
    id: "coord-preset",
    workspaceId: "wks_preset",
    cwd: "/workspace/demo-app",
    status: "idle",
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_DIRECTIVES_METADATA_KEY]: { teamOverride: "Astra63" },
    },
  });
  assert.equal(getSwitchMenuItem().title, "Switch preset (Astra63)");
  await openSwitchPopover(false);
  const enText = collectText(uiSandbox.renderer.root);
  assert.match(enText, /Switch preset/);
  assert.match(enText, /Active preset/);
  assert.match(enText, /Pinned for this chat/);
  assert.match(enText, /Follow default/);
  assert.match(enText, /DevOps/);
  assert.match(enText, /Models incomplete/);

  // 6. RPC error displays inline error without closing popover
  uiSandbox.rpcHandlers.set("paseo_team.conversation.set_preset", async () => {
    throw new Error("This coordinator already handed off to coord-2.");
  });
  const enResetBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("Follow default"),
  )[0];
  assert.ok(enResetBtn);
  await (enResetBtn.props.onPress as () => Promise<void>)();
  uiSandbox.renderer.rerender();
  assert.equal(closeCount, 2);
  assertUnclampedMessage(/already handed off to coord-2/);

  // Static Hermes safety check on PresetSwitcherPopover
  const switcherSrc = readFileSync(
    fileURLToPath(
      new URL("../client/PresetSwitcherPopover.tsx", import.meta.url),
    ),
    "utf8",
  );
  assert.doesNotMatch(switcherSrc, /\bfor\s*\(\s*const\b/);

  uiSandbox.renderer.unmount();
  cleanup();
});

test("slash command /paseo-team use & preset switch or reset presets cleanly without hijacking natural-language tasks", async () => {
  uiSandbox.reset();
  const clientEntry = await import("../index.client.tsx");
  const { parsePresetSlashCommand } = clientEntry;

  assert.deepEqual(parsePresetSlashCommand("use"), { kind: "open-setup" });
  assert.deepEqual(parsePresetSlashCommand("preset"), { kind: "open-setup" });
  assert.deepEqual(parsePresetSlashCommand("use preset"), {
    kind: "open-setup",
  });
  assert.deepEqual(parsePresetSlashCommand("use Fast"), {
    kind: "set",
    preset: "Fast",
  });
  assert.deepEqual(parsePresetSlashCommand("preset Astra6.3"), {
    kind: "set",
    preset: "Astra6.3",
  });
  assert.deepEqual(parsePresetSlashCommand('use "My Preset"'), {
    kind: "set",
    preset: "My Preset",
  });
  assert.deepEqual(parsePresetSlashCommand("use default"), { kind: "reset" });
  assert.deepEqual(parsePresetSlashCommand("use reset"), { kind: "reset" });
  assert.deepEqual(parsePresetSlashCommand("use 默认"), { kind: "reset" });
  assert.equal(parsePresetSlashCommand("use 2 reviewers and fix login"), null);
  assert.equal(parsePresetSlashCommand("use expert to refactor auth"), null);
  assert.equal(parsePresetSlashCommand("use preset Fast fix login bug"), null);

  const mock = createClientMock();
  const cleanup = clientEntry.default(mock.client as never);
  const slash = mock.slashCommands[0] as {
    argumentHint: string;
    onSubmit: (ctx: Record<string, unknown>) => Promise<void>;
  };
  assert.match(slash.argumentHint, /use <preset\|default>/);

  const openedScreens: unknown[] = [];
  const rpcCalls: Array<{ name: string; input: unknown }> = [];
  const makeCtx = (
    overrideResp?: Record<string, unknown>,
  ): Record<string, unknown> => ({
    workspace: { id: "wks_demo", directory: "/workspace/demo-app" },
    agent: { id: "coord-slash" },
    openScreen: (x: unknown) => openedScreens.push(x),
    rpc: async (contract: { name: string }, input: unknown) => {
      rpcCalls.push({ name: contract.name, input });
      if (contract.name === "paseo_team.conversation.set_preset") {
        const inp = input as { preset?: string | null };
        return {
          agentId: "coord-slash",
          effectiveTeamName: inp.preset || "Standard",
          overrideTeamName: inp.preset ?? null,
          unsetRoles: [],
          ...(overrideResp ?? {}),
        };
      }
      return {
        coordinatorAgentId: "coord-slash",
        teamName: "Standard",
        message: "ok",
      };
    },
  });

  // 1. Bare `/paseo-team use` opens setup screen and never calls startTeamTaskRpc
  await slash.onSubmit({ ...makeCtx(), args: "use" });
  assert.equal(openedScreens.length, 1);
  assert.deepEqual(openedScreens[0], {
    screenId: "team-center",
    params: { tab: "config", cwd: "/workspace/demo-app" },
  });
  assert.equal(rpcCalls.length, 0);

  // 2. `/paseo-team use Astra6.3` and alias `/paseo-team preset Fast`
  await slash.onSubmit({ ...makeCtx(), args: "use Astra6.3" });
  await slash.onSubmit({ ...makeCtx(), args: "preset Fast" });
  assert.deepEqual(rpcCalls[0], {
    name: "paseo_team.conversation.set_preset",
    input: {
      agentId: "coord-slash",
      cwd: "/workspace/demo-app",
      preset: "Astra6.3",
      language: "zh",
    },
  });
  assert.deepEqual(rpcCalls[1], {
    name: "paseo_team.conversation.set_preset",
    input: {
      agentId: "coord-slash",
      cwd: "/workspace/demo-app",
      preset: "Fast",
      language: "zh",
    },
  });

  // 3. `/paseo-team use default` / `reset` / `默认` clear teamOverride
  await slash.onSubmit({ ...makeCtx(), args: "use default" });
  await slash.onSubmit({ ...makeCtx(), args: "use reset" });
  await slash.onSubmit({ ...makeCtx(), args: "use 默认" });
  for (const call of rpcCalls.slice(2, 5)) {
    assert.equal(call.name, "paseo_team.conversation.set_preset");
    assert.equal((call.input as { preset: unknown }).preset, null);
  }

  // 4. Unset roles in target preset surface an explicit localized notice
  await assert.rejects(
    () =>
      slash.onSubmit({
        ...makeCtx({ unsetRoles: ["开发者", "代码审查 #1"] }),
        args: "use Draft",
      }),
    /当前对话已切换至预设「Draft」，但以下角色尚未设置模型：开发者、代码审查 #1/,
  );

  // 5. Natural-language goal starting with `use` still routes to startTeamTaskRpc
  await slash.onSubmit({
    ...makeCtx(),
    args: "use 2 reviewers and fix login timeout",
  });
  assert.equal(rpcCalls.at(-1)?.name, "paseo_team.start");

  cleanup();
});

test("composer pills include background workspace members and isolate unrelated cross-workspace children", async (t) => {
  uiSandbox.reset();
  const { registerTeamComposerPills } =
    await import("../client/composer-pill.tsx");
  const calls: Array<boolean | undefined> = [];
  const remote = {
    parentAgentId: "coord",
    workspaceId: "remote",
    status: "running",
  };
  const mock = createClientMock({
    onList: (opts) => calls.push(opts.includeBackground),
    initialAgents: [
      {
        id: "coord",
        workspaceId: "main",
        metadata: { "paseo-team.enabled": true },
      },
      {
        ...remote,
        id: "dev",
        metadata: { "paseo-team.dispatchedByPlugin": true },
      },
      { ...remote, id: "expert", labels: { role: "expert" } },
      { ...remote, id: "standalone", title: "Developer" },
      { ...remote, id: "invalid", labels: { "paseo-team.role": "unknown" } },
      {
        ...remote,
        id: "other",
        metadata: { "paseo-team.enabled": true, "paseo-team.subagent": true },
      },
      {
        ...remote,
        id: "daemon",
        background: true,
        metadata: { "paseo-team.subagent": true },
      },
    ],
  });
  t.after(registerTeamComposerPills(mock.client as never));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [true]);
  assert.deepEqual([...mock.pills.keys()].sort(), [
    "coord",
    "dev",
    "expert",
    "other",
  ]);
  assert.equal(mock.pills.get("coord")?.label, "团队 · 2 运行中");
  assert.equal(mock.pills.get("other")?.label, "团队");
  mock.pills.get("dev")!.onPress();
  assert.deepEqual(mock.openedScreens.at(-1)?.params, {
    workspaceId: "remote",
    agentId: "dev",
  });
  mock.pushAgentUpsert({ ...remote, id: "dev" });
  assert.equal(mock.pills.has("dev"), false);
  assert.equal(mock.pills.get("coord")?.label, "团队 · 1 运行中");
});

test("virtual RN keeps trailing controls separate and visits them after the body", () => {
  const button = (label: string) => ({
    __vnode: true,
    type: "Pressable",
    props: {
      label,
      style: ({ hovered }: { hovered: boolean }) => ({
        opacity: hovered ? 0.9 : 1,
      }),
    },
  });
  for (const defaultHovered of [false, true]) {
    uiSandbox.reset({ defaultHovered });
    const root = uiSandbox.renderer.render({
      __vnode: true,
      type: "SettingsSection",
      props: { children: button("body"), trailing: button("action") },
    });
    assert.ok(root && typeof root !== "string");
    assert.equal(root.children.length, 1);
    assert.equal(collectText(root.trailing ?? null), "action");
    assert.equal(collectText(root), "body action");
    const controls = findNodes(root, (n) => n.type === "Pressable");
    assert.deepEqual(controls.map(collectText), ["body", "action"]);
    assert.deepEqual(controls[1].props.style, {
      opacity: defaultHovered ? 0.9 : 1,
    });
  }
});

test("withAlpha normalizes short and long hex, RGB and HSL and replaces existing alpha", async () => {
  const { withAlpha } = await import("../client/ui-theme.ts");
  for (const color of [
    "#f80",
    "#F803",
    "#ff8800",
    "#FF880080",
    "rgb(255, 136, 0)",
    "rgba(255,136,0,.7)",
    "rgb(255 136 0)",
    "rgba(255 136 0 / 80%)",
    "hsl(32, 100%, 50%)",
    "hsla(32, 100%, 50%, .5)",
    "hsl(392deg 100% 50% / 20%)",
    "hsla(-328 100% 50%/.6)",
  ]) {
    assert.equal(
      withAlpha(color, 0.12, "fallback"),
      "rgba(255, 136, 0, 0.12)",
      color,
    );
  }
  for (const color of [
    "hsl(.5turn 100% 50%)",
    "hsl(3.141592653589793rad 100% 50%)",
    "RGB(0%, 100%, 100%)",
    "rgba(0% 100% 100% / .75)",
  ]) {
    assert.equal(
      withAlpha(color, 0.4, "fallback"),
      "rgba(0, 255, 255, 0.4)",
      color,
    );
  }
  assert.equal(withAlpha("rgb(50% 50% 50%)", 2, "x"), "rgba(128, 128, 128, 1)");
  assert.equal(withAlpha(" #000 ", -1, "x"), "rgba(0, 0, 0, 0)");
  for (const color of [
    "",
    "#abcdz",
    "#12345",
    "#1234567",
    "var(--accent)",
    "red",
    "rgb(a b c)",
    "rgb(1,,3)",
    "rgba(0 0 0 / bad)",
    "rgb(1 2 3 / 1 / 2)",
    "rgb(0,0,0,0,0)",
    "rgb(0 0 0 0)",
    "hsl(10 20 30)",
    "hsla(2foo 30% 40%)",
    "hsl(0 10% a%)",
  ]) {
    assert.equal(withAlpha(color, 0.4, "fallback"), "fallback", color);
  }
  for (const alpha of [NaN, Infinity, -Infinity])
    assert.equal(withAlpha("#fff", alpha, "fallback"), "fallback");
});

test("UI tokens derive semantic pairs, font metrics and every role icon", async () => {
  const { resolveUiTokens, roleIconName, MONO_FONT } =
    await import("../client/ui-theme.ts");
  const desktop = resolveUiTokens(THEME, false);
  assert.equal(MONO_FONT, "monospace");
  assert.deepEqual(desktop.telemetry, {
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  });
  for (const [tone, rgb] of [
    ["accent", "59, 130, 246"],
    ["success", "34, 197, 94"],
    ["warning", "245, 158, 11"],
    ["danger", "239, 68, 68"],
  ] as const) {
    assert.equal(desktop[`${tone}Soft`], "rgba(" + rgb + ", 0.12)");
    assert.equal(desktop[`${tone}Border`], "rgba(" + rgb + ", 0.4)");
  }
  const compact = resolveUiTokens(
    { colors: { ...THEME.colors, accent: "named" } },
    true,
  );
  assert.equal(compact.accentSoft, THEME.colors.surface2);
  assert.equal(compact.accentBorder, "named");
  assert.ok(compact.title < desktop.title && compact.body < desktop.body);
  const custom = {
    ...THEME,
    fontSize: { sm: 10, base: 15, lg: 17, xl: 21, code: 13 },
  };
  const sizes = resolveUiTokens(custom, true);
  assert.deepEqual(
    [
      sizes.small,
      sizes.body,
      sizes.title,
      sizes.code,
      resolveUiTokens(custom, false).title,
    ],
    [10, 15, 17, 13, 21],
  );
  const roles = [
    "coordinator",
    "expert",
    "plan-reviewer",
    "developer",
    "devops",
    "code-reviewer",
    "subagent",
  ] as const;
  assert.deepEqual(roles.map(roleIconName), [
    "Compass",
    "Brain",
    "FileSearch",
    "Code2",
    "Terminal",
    "ScanSearch",
    "Bot",
  ]);
});

function assertUnclampedMessage(pattern: RegExp) {
  const message = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Text" && pattern.test(collectText(n)),
  )[0];
  assert.ok(message);
  assert.equal(message.props.numberOfLines, undefined);
}

function assertPopoverBudget(scrollHeight: number) {
  const root = uiSandbox.renderer.root;
  assert.ok(root && typeof root !== "string");
  assert.equal(styleOf(root).maxHeight, 440);
  const scroll = findNodes(root, (n) => n.type === "ScrollView")[0];
  assert.equal(styleOf(scroll).maxHeight, scrollHeight);
  assert.equal(styleOf(scroll).flexShrink, 1);
}

function styleOf(node: RenderedNode) {
  return (node.props.style ?? {}) as Record<string, unknown>;
}

test("AgentTreeCanvas connects only single-row branches and leaves wrapped peers unconnected", async () => {
  uiSandbox.reset();
  const { ConversationTeamScreen } =
    await import("../client/TeamGraphPanel.tsx");
  const { renderer } = uiSandbox;
  const render = (compact: boolean) =>
    renderer.render({
      __vnode: true,
      type: ConversationTeamScreen,
      props: {
        theme: THEME,
        layout: { compact },
        params: { workspaceId: "wks_demo", agentId: "coord-1" },
      },
    });
  function publish(
    count: number,
    { summary = false, following = false, coordinators = false } = {},
  ) {
    const tree = sampleTree({
      totalAgents: coordinators ? count : count + 2,
      runningCount: summary ? 0 : 1,
    });
    const layer = tree.layers[coordinators ? 0 : 2];
    layer.nodes = Array.from({ length: count }, (_, i) => ({
      ...layer.nodes[0],
      agentId: coordinators ? "coord-" + (i + 1) : "reviewer-" + i,
      label: (coordinators ? "Coordinator " : "Reviewer ") + i,
    }));
    if (coordinators) tree.layers = [layer];
    else if (following) tree.layers = [tree.layers[0], layer, tree.layers[1]];
    uiSandbox.emitSubscription("paseo_team.conversation.watch", {
      workspaceId: "wks_demo",
      viewerAgentId: "coord-1",
      rootAgentId: "coord-1",
      tree,
    });
    renderer.rerender();
  }
  function resize(width: number) {
    applyLayoutWidth(renderer.root, (n) => {
      assert.equal(styleOf(n).paddingHorizontal ?? 0, 0);
      return width;
    });
    renderer.rerender();
  }
  const buses = () =>
    findNodes(renderer.root, (n) => styleOf(n).height === 2).map(
      (n) => styleOf(n).width,
    );
  const rows = () =>
    findNodes(
      renderer.root,
      (n) =>
        n.type === "View" &&
        styleOf(n).justifyContent === "center" &&
        styleOf(n).width === "100%" &&
        /Reviewer \d/.test(collectText(n)) &&
        !!styleOf(n).flexWrap,
    );
  function assertPeers(counts: number[]) {
    const peers = rows();
    assert.deepEqual(
      peers.map((row) => findNodes(row, (n) => n.type === "Pressable").length),
      counts,
    );
    assert.ok(peers.every((n) => styleOf(n).flexWrap === "nowrap"));
    assert.deepEqual(buses(), []);
    const group = findNodes(renderer.root, (n) =>
      n.children.includes(peers[0]),
    )[0];
    assert.equal(styleOf(group).gap, 12);
    assert.deepEqual(group.children, peers);
    assert.equal(findNodes(group, (n) => styleOf(n).width === 2).length, 0);
  }

  render(false);
  publish(3);
  assert.deepEqual(buses(), []);
  assert.equal(styleOf(rows()[0]).flexWrap, "wrap");
  resize(760);
  assertPeers([2, 1]);
  resize(587.4);
  assertPeers([1, 1, 1]);
  resize(587.6);
  assertPeers([2, 1]);
  publish(4, { following: true });
  resize(1280);
  assertPeers([3, 1]);
  resize(760);
  assertPeers([2, 2]);
  resize(1280);
  publish(3);
  assert.deepEqual(buses(), [600]);
  assert.deepEqual(
    findNodes(renderer.root, (n) => styleOf(n).position === "absolute").map(
      (n) => styleOf(n).left,
    ),
    [-2.5, 297.5, 597.5],
  );
  publish(2);
  assert.deepEqual(buses(), [302]);
  publish(2, { summary: true });
  assert.deepEqual(buses(), [302, 302]);
  publish(2, { coordinators: true });
  assert.deepEqual(buses(), []);
  assert.equal(
    findNodes(renderer.root, (n) => styleOf(n).width === 2).length,
    0,
  );
  publish(2, { coordinators: true, summary: true });
  assert.deepEqual(buses(), [302]);
  publish(3, { following: true });
  assert.deepEqual(buses(), [600, 600]);
  render(true);
  resize(1280);
  assert.deepEqual(buses(), []);
  assert.equal(styleOf(rows()[0]).flexDirection, "column");
  assert.equal(
    findNodes(
      rows()[0],
      (n) => n.type === "Pressable" && styleOf(n).width === "100%",
    ).length,
    3,
  );
  renderer.unmount();
});

test("native settings hints show single-line focus snippets without moving suggestions inside the card", async () => {
  const bundle = setupBundle();
  bundle.config.teams.A.coordinatorFocus = "范围";
  bundle.config.teams.A.developer.focus = "界".repeat(35) + "🔎继续";
  const { find } = await openTeamSetup(bundle, "/focus-hints");
  assert.match(
    String(find("SettingsRow", "主控").hint),
    / · 附加提示词: 范围$/,
  );
  assert.ok(
    String(find("SettingsRow", "开发者").hint).endsWith(
      " · 附加提示词: " + "界".repeat(35) + "🔎…",
    ),
  );
  const trigger = find("Pressable", "开发者 · 附加提示词");
  assert.equal(
    (trigger.style as Record<string, unknown>).borderColor,
    "rgba(59, 130, 246, 0.4)",
  );
  assert.ok(
    collectText(uiSandbox.renderer.root).includes("尚未设置模型的角色"),
  );
  assert.equal(
    findNodes(
      uiSandbox.renderer.root,
      (n) =>
        n.type === "SettingsCard" &&
        collectText(n).includes("尚未设置模型的角色"),
    ).length,
    0,
  );
});

async function openHistory(list: (input: unknown) => Promise<unknown>) {
  uiSandbox.reset();
  uiSandbox.locale = "en";
  const { GlobalTeamGraphScreen } =
    await import("../client/TeamGraphPanel.tsx");
  uiSandbox.rpcHandlers.set("paseo_team.history.list", list);
  const { renderer } = uiSandbox;
  renderer.render({
    __vnode: true,
    type: GlobalTeamGraphScreen,
    props: {
      theme: THEME,
      layout: { compact: true },
      params: { tab: "history" },
    },
  });
  const text = () => collectText(renderer.root);
  const flush = async () => {
    await flushAsync();
    renderer.rerender();
  };
  const press = (label: string) => {
    const node = findNodes(
      renderer.root,
      (n) => n.type === "Pressable" && collectText(n).includes(label),
    )[0];
    assert.ok(node, label);
    (node.props.onPress as () => void)();
    renderer.rerender();
  };
  const live = (trees: AgentTreeSnapshotDto[]) => {
    uiSandbox.emitSubscription("paseo_team.trees.watch", { trees });
    renderer.rerender();
  };
  return { text, press, flush, live };
}

test("history loads before live subscription, retries each failed page explicitly and keeps expanded rows", async () => {
  const calls: unknown[] = [];
  const items = Array.from({ length: 11 }, (_, i) =>
    sampleTree({
      rootAgentId: "tree-" + i,
      title: "Session-" + i,
      runningCount: 0,
      archived: i === 0,
    }),
  );
  const { text, press, flush, live } = await openHistory(async (input) => {
    calls.push(input);
    if (calls.length % 2) throw new Error("offline");
    const first = calls.length === 2;
    return {
      trees: first ? items.slice(0, 10) : items.slice(10),
      totalCount: 11,
      hasMore: first,
      nextCursor: first ? "next" : null,
      truncated: false,
    };
  });
  assert.doesNotMatch(text(), /No historical|Retry/);
  await flush();
  assert.match(text(), /Couldn’t load history.*Retry/);
  await flush();
  assert.equal(calls.length, 1);
  press("Retry");
  await flush();
  assert.match(text(), /History \(11\).*Session-0.*Archived.*Load more/);
  assert.equal(text().match(/Session-/g)?.length, 10);
  press("Session-0");
  assert.doesNotMatch(text(), /No sessions running/);
  assert.match(text(), /Select an agent card/);
  press("Load more");
  assert.match(text(), /Loading…/);
  await flush();
  assert.match(text(), /Session-9.*Retry/);
  press("Retry");
  await flush();
  assert.match(
    text(),
    /Select an agent card.*Session-10.*All 11 sessions shown/,
  );
  assert.deepEqual(calls, [
    { language: "en" },
    { language: "en" },
    { language: "en", cursor: "next" },
    { language: "en", cursor: "next" },
  ]);
  live([
    sampleTree({
      title: "Newly done",
      runningCount: 0,
      updatedAt: "2026-12-01T00:00:00Z",
    }),
    { ...items[1], runningCount: 1 },
    { ...items[2], title: "Updated title" },
    sampleTree({
      title: "Too old",
      rootAgentId: "stale",
      runningCount: 0,
      updatedAt: "2020-01-01T00:00:00Z",
    }),
  ]);
  assert.match(text(), /Newly done.*Session-0.*Updated title/);
  assert.doesNotMatch(text(), /Session-1\s|Too old/);
});

test("history shows live fallback on error, empty after retry and prepends newly idle sessions", async () => {
  let fail = true;
  const { text, press, flush, live } = await openHistory(async () => {
    if (fail) throw new Error("offline");
    return {
      trees: [],
      totalCount: 0,
      hasMore: false,
      nextCursor: null,
      truncated: false,
    };
  });
  const idle = sampleTree({ runningCount: 0, title: "Just finished" });
  live([idle]);
  await flush();
  assert.match(text(), /Just finished.*Retry/);
  fail = false;
  live([]);
  press("Retry");
  await flush();
  assert.match(text(), /No historical team sessions/);
  live([idle]);
  assert.match(text(), /History \(1\).*Just finished/);
});

test("history drops stale language responses, marks partial counts and deduplicates appended roots", async () => {
  let resolveOld!: (result: unknown) => void;
  const old = new Promise((resolve) => {
    resolveOld = resolve;
  });
  const item = sampleTree({ runningCount: 0, title: "Current session" });
  const { text, press, flush } = await openHistory(async (input) => {
    const { language, cursor } = input as { language: string; cursor?: string };
    if (language === "en") return old;
    return {
      trees: [item],
      totalCount: 2,
      hasMore: !cursor,
      nextCursor: cursor ? null : "next",
      truncated: true,
    };
  });
  uiSandbox.locale = "zh-CN";
  uiSandbox.renderer.rerender();
  await flush();
  resolveOld({
    trees: [],
    totalCount: 0,
    hasMore: false,
    nextCursor: null,
    truncated: false,
  });
  await flush();
  assert.match(text(), /历史 \(2\+\)/);
  press("加载更多");
  await flush();
  assert.equal(text().match(/Current session/g)?.length, 1);
});

test("PickerButton measures outside scroll, flips, clamps and ignores stale callbacks after dismiss", async () => {
  const bundle = setupBundle();
  bundle.config.teams.A.developer = {
    model: "main/preferred",
    thinking: "high",
    mode: "read-only",
  };
  const { find, press } = await openTeamSetup(bundle, "/hover", "en");
  const { renderer } = uiSandbox;
  const label = "main / preferred";
  const button = find("Pressable", label);
  const hover = () => {
    (button.onHoverIn as () => void)();
    renderer.rerender();
  };
  const leave = () => {
    (button.onHoverOut as () => void)();
    renderer.rerender();
  };
  const tooltip = () =>
    findNodes(renderer.root, (n) => styleOf(n).zIndex === 50)[0];
  hover();
  assert.equal(tooltip(), undefined);
  type Measure = (x: number, y: number, w: number, h: number) => void;
  function measure(node: RenderedNode, fn: (callback: Measure) => void) {
    (node.props.ref as { current: unknown }).current = { measureInWindow: fn };
  }
  const root = renderer.root as RenderedNode;
  measure(root, (cb) => cb(10, 20, 500, 600));
  const anchor = findNodes(
    root,
    (n) =>
      n.type === "View" &&
      n.children.some(
        (child) =>
          typeof child !== "string" && child.props.accessibilityLabel === label,
      ),
  )[0];
  measure(anchor, (cb) => cb(450, 30, 180, 32));
  hover();
  assert.match(collectText(tooltip()), /main \/ preferred.*main\/preferred/);
  assert.equal(styleOf(tooltip()).left, 152);
  assert.equal(styleOf(tooltip()).top, 48);
  assert.equal(styleOf(tooltip()).pointerEvents, "none");
  assert.equal(styleOf(tooltip()).position, "absolute");
  assert.equal(
    findNodes(
      renderer.root,
      (n) => n.type === "ScrollView",
    )[0].children.includes(tooltip()),
    false,
  );
  leave();
  assert.equal(tooltip(), undefined);
  measure(anchor, (cb) => cb(10, 120, 180, 32));
  hover();
  assert.equal(styleOf(tooltip()).bottom, 506);
  assert.equal(styleOf(tooltip()).left, 8);
  const scroll = () => {
    (find("ScrollView").onScroll as () => void)();
    renderer.rerender();
  };
  scroll();
  assert.equal(tooltip(), undefined);
  let late!: Measure;
  measure(anchor, (cb) => {
    late = cb;
  });
  hover();
  leave();
  late(10, 120, 180, 32);
  renderer.rerender();
  assert.equal(tooltip(), undefined);
  hover();
  scroll();
  late(10, 120, 180, 32);
  renderer.rerender();
  assert.equal(tooltip(), undefined);
  measure(anchor, (cb) => cb(10, 120, 180, 32));
  hover();
  press(label);
  assert.equal(tooltip(), undefined);
});

test("history keeps pagination when every visible session resumes", async () => {
  const idle = sampleTree({ runningCount: 0, title: "Resumed" });
  const { text, press, flush, live } = await openHistory(async (input) => {
    const more = !(input as { cursor?: string }).cursor;
    return {
      trees: more
        ? [idle]
        : [{ ...idle, rootAgentId: "older", title: "Older" }],
      totalCount: 2,
      hasMore: more,
      nextCursor: more ? "next" : null,
      truncated: false,
    };
  });
  await flush();
  live([{ ...idle, runningCount: 1 }]);
  assert.doesNotMatch(text(), /Resumed|No historical/);
  press("Load more");
  await flush();
  assert.match(text(), /Older/);
});

test("PickerButton passes hover measurements through both backup drawers", async () => {
  const bundle = setupBundle();
  bundle.config.teams.A.developer = {
    model: "main/preferred",
    fallbacks: [{ model: "other/other-model" }],
  };
  bundle.config.coordinatorFailover!.fallbacks = [{ model: "main/first" }];
  const { press, find } = await openTeamSetup(bundle, "/hover-backups", "en");
  const { renderer } = uiSandbox;
  press("Developer · Backup (1)");
  press("Coordinator · Backup (1)");
  for (const node of findNodes(
    renderer.root,
    (n) => n.type === "View" && !!n.props.ref,
  )) {
    (node.props.ref as { current: unknown }).current = {
      measureInWindow: (cb: (...coords: number[]) => void) => cb(0, 0, 480, 50),
    };
  }
  for (const label of ["other / other-model", "main / first"]) {
    const button = find("Pressable", label);
    (button.onHoverIn as () => void)();
    renderer.rerender();
    const tooltip = findNodes(
      renderer.root,
      (n) => styleOf(n).zIndex === 50,
    )[0];
    assert.ok(collectText(tooltip).includes(label.replace(" / ", "/")));
    (button.onHoverOut as () => void)();
    renderer.rerender();
  }
});

test("TeamConfigView renders and persists coordinator auto-compact threshold", async () => {
  const bundle = setupBundle();
  const { saves, find, change, flush } = await openTeamSetup(
    bundle,
    "/auto-compact",
    "en",
  );
  const select = find("SettingsSelect", "Auto-compact context");
  assert.equal(select.value, "300000");

  const scopeSelect = find("SettingsSelect", "Auto-compact applies to");
  assert.equal(scopeSelect.value, "antigravity");

  change("Auto-compact applies to", "all");
  await flush();
  assert.equal(saves.at(-1)?.coordinatorAutoCompactScope, "all");

  change("Auto-compact context", "150000");
  await flush();
  assert.equal(saves.at(-1)?.coordinatorAutoCompactTokens, 150_000);

  change("Auto-compact context", "250000");
  await flush();
  assert.equal(saves.at(-1)?.coordinatorAutoCompactTokens, 250_000);

  change("Auto-compact context", "0");
  await flush();
  assert.equal(saves.at(-1)?.coordinatorAutoCompactTokens, 0);
  assert.throws(
    () => find("SettingsSelect", "Auto-compact applies to"),
    /Missing SettingsSelect/,
  );
});

test("CoordinatorCompactCard renders bilingual compaction details and conditional meter-lag hint", async () => {
  uiSandbox.reset();
  const { CoordinatorCompactCard, COORDINATOR_COMPACT_TIMELINE_KIND } =
    await import("../client/CompactTimelineItem.tsx");

  // 1. Chinese auto-compact with stale context meter hint
  uiSandbox.locale = "zh-CN";
  uiSandbox.renderer.render({
    __vnode: true,
    type: CoordinatorCompactCard,
    props: {
      agentId: "coord-1",
      theme: THEME,
      item: {
        type: "plugin",
        kind: COORDINATOR_COMPACT_TIMELINE_KIND,
        version: 1,
        data: {
          trigger: "auto",
          provider: "antigravity",
          model: "gemini-4-neon",
          teamName: "Default",
          preservedSubagentCount: 2,
          preCompactTokens: 313_020,
          thresholdTokens: 300_000,
          meterRefreshPending: true,
          at: "2026-12-18T14:04:28.000Z",
        },
      },
    },
  });
  const zhAutoText = collectText(uiSandbox.renderer.root);
  assert.match(zhAutoText, /上下文已压缩/);
  assert.match(zhAutoText, /自动压缩/);
  assert.match(zhAutoText, /压缩前约 313k tokens/);
  assert.match(zhAutoText, /保留 2 个子会话/);
  assert.match(zhAutoText, /右下角上下文占用环当前仍显示压缩步用量/);
  assert.equal(
    findNodes(uiSandbox.renderer.root, (n) => n.props.name === "Minimize2")
      .length,
    1,
  );
  assert.equal(
    findNodes(uiSandbox.renderer.root, (n) => n.props.name === "Info").length,
    1,
  );

  // 2. English manual compact without meter lag (already refreshed)
  uiSandbox.locale = "en";
  uiSandbox.renderer.render({
    __vnode: true,
    type: CoordinatorCompactCard,
    props: {
      agentId: "coord-1",
      theme: THEME,
      item: {
        type: "plugin",
        kind: COORDINATOR_COMPACT_TIMELINE_KIND,
        version: 1,
        data: {
          trigger: "manual",
          preservedSubagentCount: 0,
          meterRefreshPending: false,
          at: "2026-12-18T14:05:00.000Z",
        },
      },
    },
  });
  const enManualText = collectText(uiSandbox.renderer.root);
  assert.match(enManualText, /Context compacted/);
  assert.match(enManualText, /Manual \/compact/);
  assert.match(enManualText, /Team context refreshed/);
  assert.doesNotMatch(enManualText, /context meter still reflects/i);
  assert.equal(
    findNodes(uiSandbox.renderer.root, (n) => n.props.name === "Info").length,
    0,
  );

  // 3. Provider native compact badge
  uiSandbox.renderer.render({
    __vnode: true,
    type: CoordinatorCompactCard,
    props: {
      agentId: "coord-1",
      theme: THEME,
      item: {
        type: "plugin",
        kind: COORDINATOR_COMPACT_TIMELINE_KIND,
        version: 1,
        data: {
          trigger: "provider",
          preservedSubagentCount: 1,
          preCompactTokens: 350_000,
          at: "2026-12-18T14:06:00.000Z",
        },
      },
    },
  });
  const enNativeText = collectText(uiSandbox.renderer.root);
  assert.match(enNativeText, /Native compact/);
  assert.match(enNativeText, /Pre-compact ~350k tokens/);
  assert.match(enNativeText, /1 subagent preserved/);
});

test("ReorderableList geometry helpers handle equal heights, variable heights, clamping, and array moves", async () => {
  const {
    moveArrayItem,
    clampDragOffset,
    computeDropIndex,
    computeItemDragLayout,
  } = await import("../client/ReorderableList.tsx");

  assert.deepEqual(moveArrayItem(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
  assert.deepEqual(moveArrayItem(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
  assert.deepEqual(moveArrayItem(["a", "b", "c"], 1, 1), ["a", "b", "c"]);
  assert.deepEqual(moveArrayItem(["a", "b", "c"], -1, 2), ["a", "b", "c"]);
  assert.deepEqual(moveArrayItem(["a", "b", "c"], 0, 5), ["a", "b", "c"]);

  // Equal heights: [80, 80, 80]
  assert.equal(clampDragOffset([80, 80, 80], 0, -50), 0);
  assert.equal(clampDragOffset([80, 80, 80], 0, 500), 160);
  assert.equal(clampDragOffset([80, 80, 80], 2, -500), -160);
  assert.equal(clampDragOffset([80, 80, 80], 2, 50), 0);
  assert.equal(clampDragOffset([80, 80, 80], 1, Number.NaN), 0);

  assert.equal(computeDropIndex([80, 80, 80], 0, 39), 0);
  assert.equal(computeDropIndex([80, 80, 80], 0, 41), 1);
  assert.equal(computeDropIndex([80, 80, 80], 0, 121), 2);
  assert.equal(computeDropIndex([80, 80, 80], 2, -39), 2);
  assert.equal(computeDropIndex([80, 80, 80], 2, -41), 1);
  assert.equal(computeDropIndex([80, 80, 80], 2, -121), 0);

  // Variable heights: row 0 = 120px, row 1 = 60px -> swap once dragged past half of sibling
  assert.equal(computeDropIndex([120, 60], 0, 29), 0);
  assert.equal(computeDropIndex([120, 60], 0, 31), 1);
  assert.equal(computeDropIndex([120, 60], 1, -59), 1);
  assert.equal(computeDropIndex([120, 60], 1, -61), 0);

  // Visual displacement and live display index
  assert.deepEqual(computeItemDragLayout(2, 2, 0, 80, -140), {
    translateY: -140,
    displayIndex: 0,
  });
  assert.deepEqual(computeItemDragLayout(0, 2, 0, 80, -140), {
    translateY: 80,
    displayIndex: 1,
  });
  assert.deepEqual(computeItemDragLayout(1, 2, 0, 80, -140), {
    translateY: 80,
    displayIndex: 2,
  });
  assert.deepEqual(computeItemDragLayout(1, 0, 2, 80, 140), {
    translateY: -80,
    displayIndex: 0,
  });
  assert.deepEqual(computeItemDragLayout(0, 1, 2, 80, 60), {
    translateY: 0,
    displayIndex: 0,
  });
});

test("TeamConfigView drags code and plan reviewers to reorder, mirrors shared seats, and handles cancel and in-flight saves", async () => {
  const bundle = setupBundle();
  bundle.config.teams.A.codeReviewers = [
    {
      model: "main/first",
      thinking: "high",
      mode: "read-only",
      focus: "检查并发",
      fallbacks: [{ model: "other/other-model" }],
    },
  ];
  bundle.config.teams.A.planReviewers = [
    ...bundle.config.teams.A.codeReviewers,
  ];

  // 1. Single reviewer hides the drag handle cleanly.
  await openTeamSetup(bundle, "/reorder-single");
  assert.equal(
    findNodes(uiSandbox.renderer.root, (n) => n.props.name === "GripVertical")
      .length,
    0,
  );

  // 2. Three code reviewers: drag #3 up to #1 with variable measured heights.
  const multiBundle = setupBundle();
  multiBundle.config.teams.A.codeReviewers = [
    {
      model: "main/first",
      thinking: "high",
      mode: "read-only",
      focus: "架构边界",
      fallbacks: [{ model: "other/other-model" }],
    },
    {
      model: "other/other-model",
      thinking: "high",
      mode: "auto",
    },
    {
      model: "main/preferred",
      thinking: "high",
      mode: "full-access",
      focus: "性能与安全",
    },
  ];
  multiBundle.config.teams.A.planReviewers = [
    ...multiBundle.config.teams.A.codeReviewers,
  ];

  const { saves, flush, change } = await openTeamSetup(
    multiBundle,
    "/reorder-multi",
  );

  // Report variable heights [100, 70, 70] to the three row wrappers.
  const rowLayoutNodes = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "View" && typeof n.props.onLayout === "function",
  );
  assert.equal(rowLayoutNodes.length, 3);
  [100, 70, 70].forEach((height, idx) => {
    (rowLayoutNodes[idx].props.onLayout as (e: unknown) => void)({
      nativeEvent: { layout: { x: 0, y: idx * 80, width: 600, height } },
    });
  });

  const findHandle = (label: string) => {
    const node = findNodes(
      uiSandbox.renderer.root,
      (n) =>
        n.type === "View" &&
        n.props.accessibilityRole === "adjustable" &&
        n.props.accessibilityLabel === label,
    )[0];
    assert.ok(node, `Missing drag handle ${label}`);
    return node.props;
  };

  // Hover & small no-op drag (does not cross midpoint -> zero saves).
  const handle3Noop = findHandle("拖动调整「代码审查 #3」顺序");
  assert.equal(
    (handle3Noop.onStartShouldSetResponder as () => boolean)(),
    true,
  );
  (handle3Noop.onPointerEnter as () => void)();
  uiSandbox.renderer.rerender();
  (handle3Noop.onResponderGrant as (e: unknown) => void)({
    nativeEvent: { pageY: 300 },
  });
  uiSandbox.renderer.rerender();
  (handle3Noop.onResponderMove as (e: unknown) => void)({
    nativeEvent: { pageY: 285 },
  });
  uiSandbox.renderer.rerender();
  (handle3Noop.onResponderRelease as (e: unknown) => void)({
    nativeEvent: { pageY: 285 },
  });
  await flush();
  assert.equal(saves.length, 0);

  // Terminated drag cancels cleanly without saving.
  const handle3Cancel = findHandle("拖动调整「代码审查 #3」顺序");
  (handle3Cancel.onResponderGrant as (e: unknown) => void)({
    nativeEvent: { pageY: 300 },
  });
  uiSandbox.renderer.rerender();
  (handle3Cancel.onResponderMove as (e: unknown) => void)({
    nativeEvent: { pageY: 140 },
  });
  uiSandbox.renderer.rerender();
  (handle3Cancel.onResponderTerminate as () => void)();
  await flush();
  assert.equal(saves.length, 0);

  // Full drag of #3 up to slot #1 with deferred save RPC to verify zero-flicker pending order.
  let resolveDeferredSave!: () => void;
  const deferredSaveGate = new Promise<void>((resolve) => {
    resolveDeferredSave = resolve;
  });
  const baseSaveHandler = uiSandbox.rpcHandlers.get("paseo_team.config.save")!;
  uiSandbox.rpcHandlers.set("paseo_team.config.save", async (input) => {
    await deferredSaveGate;
    return baseSaveHandler(input);
  });

  const handle3 = findHandle("拖动调整「代码审查 #3」顺序");
  (handle3.onResponderGrant as (e: unknown) => void)({
    nativeEvent: { pageY: 300 },
  });
  uiSandbox.renderer.rerender();
  // Move up by -160px: row 2 (startTop=170, h=70) moves to top slot (0).
  (handle3.onResponderMove as (e: unknown) => void)({
    nativeEvent: { pageY: 140 },
  });
  uiSandbox.renderer.rerender();

  // While dragging, the dragged row (#3 -> slot #1) has live label "代码审查 #1"
  // and elevated zIndex while rows #1 and #2 shift down by +70px.
  const rowsDuringDrag = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "SettingsRow" &&
      String(n.props.label).startsWith("代码审查 #"),
  );
  assert.deepEqual(
    rowsDuringDrag.map((r) => r.props.label),
    ["代码审查 #2", "代码审查 #3", "代码审查 #1"],
  );

  // Release at top -> save starts in-flight; visual order stays reordered and blocks new drags.
  (handle3.onResponderRelease as (e: unknown) => void)({
    nativeEvent: { pageY: 140 },
  });
  uiSandbox.renderer.rerender();
  const rowsWhileSaving = findNodes(
    uiSandbox.renderer.root,
    (n) =>
      n.type === "SettingsRow" &&
      String(n.props.label).startsWith("代码审查 #"),
  );
  assert.match(collectText(rowsWhileSaving[0]), /main \/ preferred/);
  assert.equal(
    (
      findHandle("拖动调整「代码审查 #1」顺序")
        .onStartShouldSetResponder as () => boolean
    )(),
    false,
  );

  // Resolve save RPC -> saved order preserves focus/fallbacks and mirrors planReviewers.
  resolveDeferredSave();
  await flush();
  uiSandbox.rpcHandlers.set("paseo_team.config.save", baseSaveHandler);
  assert.equal(saves.length, 1);
  assert.deepEqual(
    saves[0].teams.A.codeReviewers.map((r) => r.model),
    ["main/preferred", "main/first", "other/other-model"],
  );
  assert.equal(saves[0].teams.A.codeReviewers[0].focus, "性能与安全");
  assert.equal(saves[0].teams.A.codeReviewers[1].focus, "架构边界");
  assert.deepEqual(saves[0].teams.A.codeReviewers[1].fallbacks, [
    { model: "other/other-model" },
  ]);
  assert.deepEqual(
    saves[0].teams.A.planReviewers,
    saves[0].teams.A.codeReviewers,
  );

  // 3. Enable separatePlanReviewers and reorder plan reviewers via accessibility action
  // without changing codeReviewers order.
  change("单独设置方案审查", true);
  await flush();
  const planHandle2 = findHandle("拖动调整「方案审查 #2」顺序");
  (planHandle2.onAccessibilityAction as (e: unknown) => void)({
    nativeEvent: { actionName: "increment" },
  });
  await flush();

  const latest = saves.at(-1)!;
  assert.deepEqual(
    latest.teams.A.planReviewers.map((r) => r.model),
    ["main/first", "main/preferred", "other/other-model"],
  );
  assert.deepEqual(
    latest.teams.A.codeReviewers.map((r) => r.model),
    ["main/preferred", "main/first", "other/other-model"],
  );
});

test("createWorkspaceBadgeStore shares one active-trees subscription across workspaces and notifies only changed rows", () => {
  let openCalls = 0;
  let releaseCalls = 0;
  let pushEvent:
    | ((ev: { trees: AgentTreeSnapshotDto[]; timestamp: string }) => void)
    | null = null;

  const fakeClient = {
    subscribe(
      _contract: unknown,
      _input: unknown,
      onEvent: (ev: {
        trees: AgentTreeSnapshotDto[];
        timestamp: string;
      }) => void,
    ) {
      openCalls += 1;
      pushEvent = onEvent;
      const handle = (() => {
        releaseCalls += 1;
        pushEvent = null;
      }) as (() => void) & {
        readonly ready: Promise<void>;
        release: () => Promise<void>;
      };
      Object.defineProperty(handle, "ready", { value: Promise.resolve() });
      handle.release = async () => {
        handle();
      };
      return handle;
    },
  };

  const store = createWorkspaceBadgeStore(
    fakeClient as unknown as Parameters<typeof createWorkspaceBadgeStore>[0],
    { retryDelayMs: -1 },
  );

  let aChanges = 0;
  let bChanges = 0;
  let cChanges = 0;
  const unsubA = store.subscribe("wks_a", () => {
    aChanges += 1;
  });
  const unsubB = store.subscribe("wks_b", () => {
    bChanges += 1;
  });
  const unsubC = store.subscribe("wks_c", () => {
    cChanges += 1;
  });

  // Three mounted sidebar workspace rows must open only ONE daemon subscription.
  assert.equal(openCalls, 1);
  assert.equal(store.getSnapshot("wks_a"), null);

  // Two live trees in wks_a aggregate cleanly; wks_b and wks_c receive zero notifications.
  pushEvent!({
    timestamp: "2026-12-29T04:00:00.000Z",
    trees: [
      sampleTree({
        rootAgentId: "r1",
        workspaceId: "wks_a",
        runningCount: 2,
        attentionCount: 0,
      }),
      sampleTree({
        rootAgentId: "r2",
        workspaceId: "wks_a",
        runningCount: 1,
        attentionCount: 1,
      }),
      sampleTree({
        rootAgentId: "r3",
        workspaceId: "wks_b",
        runningCount: 0,
        attentionCount: 0,
      }),
    ],
  });

  assert.equal(aChanges, 1);
  assert.equal(bChanges, 0);
  assert.equal(cChanges, 0);
  assert.deepEqual(store.getSnapshot("wks_a"), {
    waitingReset: false,
    attentionCount: 1,
    runningCount: 3,
  });
  assert.equal(store.getSnapshot("wks_b"), null);

  // Identical state emits zero spurious re-renders.
  const prevSnapA = store.getSnapshot("wks_a");
  pushEvent!({
    timestamp: "2026-12-29T04:00:05.000Z",
    trees: [
      sampleTree({
        rootAgentId: "r1",
        workspaceId: "wks_a",
        runningCount: 2,
        attentionCount: 0,
      }),
      sampleTree({
        rootAgentId: "r2",
        workspaceId: "wks_a",
        runningCount: 1,
        attentionCount: 1,
      }),
    ],
  });
  assert.equal(aChanges, 1);
  assert.equal(store.getSnapshot("wks_a"), prevSnapA);

  // Pure helper also preserves waiting_reset priority flag.
  const waitingMap = buildWorkspaceBadgeMap([
    sampleTree({
      rootAgentId: "rw",
      workspaceId: "wks_w",
      runningCount: 0,
      attentionCount: 0,
      recovery: {
        agentId: "rw",
        role: "coordinator",
        phase: "waiting_reset",
        strategy: "wait_reset",
        reason: "quota",
        updatedAt: "2026-12-29T04:00:00.000Z",
      },
    }),
  ]);
  assert.deepEqual(waitingMap.get("wks_w"), {
    waitingReset: true,
    attentionCount: 0,
    runningCount: 0,
  });

  // Unsubscribing all workspace rows releases the shared subscription cleanly.
  unsubA();
  unsubB();
  assert.equal(releaseCalls, 0);
  unsubC();
  assert.equal(releaseCalls, 1);
  assert.equal(store.getSnapshot("wks_a"), null);

  store.dispose();
});
