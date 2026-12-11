import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
  AgentTreeSnapshotDto,
  ConfigBundleDto,
} from "../shared/contracts.ts";

process.env.SKIP_DOTENV = "true";
process.env.DOTENV_CONFIG_PATH = "/dev/null";

interface RenderedNode {
  type: string;
  props: Record<string, unknown>;
  children: Array<RenderedNode | string>;
}

interface HookSlot {
  kind: "state" | "memo" | "effect";
  value?: unknown;
  deps?: readonly unknown[];
  cleanup?: (() => void) | void;
}

class StatefulTreeRenderer {
  private states = new Map<string, HookSlot[]>();
  private pendingEffects: Array<{
    slot: HookSlot;
    effect: () => (() => void) | void;
  }> = [];
  private activeSlots: HookSlot[] | null = null;
  private activeIdx = 0;
  private lastElement: unknown = null;
  public root: RenderedNode | string | null = null;

  useState<T>(
    initial: T | (() => T),
  ): [T, (next: T | ((prev: T) => T)) => void] {
    const slots = this.activeSlots!;
    const idx = this.activeIdx++;
    if (!slots[idx]) {
      const initVal =
        typeof initial === "function" ? (initial as () => T)() : initial;
      slots[idx] = { kind: "state", value: initVal };
    }
    const slot = slots[idx];
    const setter = (next: T | ((prev: T) => T)) => {
      const prev = slot.value as T;
      const resolved =
        typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      if (!Object.is(prev, resolved)) slot.value = resolved;
    };
    return [slot.value as T, setter];
  }

  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
    const slots = this.activeSlots!;
    const idx = this.activeIdx++;
    const prev = slots[idx];
    const unchanged =
      prev?.deps &&
      deps &&
      prev.deps.length === deps.length &&
      prev.deps.every((d, i) => Object.is(d, deps[i]));
    if (unchanged) return prev.value as T;
    const value = factory();
    slots[idx] = { kind: "memo", value, deps };
    return value;
  }

  useEffect(
    effect: () => (() => void) | void,
    deps?: readonly unknown[],
  ): void {
    const slots = this.activeSlots!;
    const idx = this.activeIdx++;
    const prev = slots[idx];
    const unchanged =
      prev?.deps &&
      deps &&
      prev.deps.length === deps.length &&
      prev.deps.every((d, i) => Object.is(d, deps[i]));
    if (unchanged) return;
    const slot: HookSlot = prev ?? { kind: "effect" };
    slot.deps = deps;
    slots[idx] = slot;
    this.pendingEffects.push({ slot, effect });
  }

  render(element: unknown): RenderedNode | string | null {
    this.lastElement = element;
    this.pendingEffects = [];
    this.root = this.evalNode(element, "root");
    const effects = [...this.pendingEffects];
    this.pendingEffects = [];
    for (const item of effects) {
      if (typeof item.slot.cleanup === "function") item.slot.cleanup();
      item.slot.cleanup = item.effect();
    }
    return this.root;
  }

  rerender(): RenderedNode | string | null {
    return this.render(this.lastElement);
  }

  unmount(): void {
    for (const slots of this.states.values()) {
      for (const slot of slots) {
        if (slot.kind === "effect" && typeof slot.cleanup === "function") {
          slot.cleanup();
          slot.cleanup = undefined;
        }
      }
    }
    this.states.clear();
    this.root = null;
  }

  private evalNode(
    node: unknown,
    pathKey: string,
  ): RenderedNode | string | null {
    if (node === null || node === undefined || typeof node === "boolean") {
      return null;
    }
    if (typeof node === "string" || typeof node === "number") {
      return String(node);
    }
    if (Array.isArray(node)) {
      const children = node
        .map((c, idx) => this.evalNode(c, `${pathKey}[${idx}]`))
        .filter((x): x is RenderedNode | string => x !== null);
      return { type: "Fragment", props: {}, children };
    }
    if (typeof node === "object" && node !== null && "__vnode" in node) {
      const vnode = node as unknown as {
        type: unknown;
        props: Record<string, unknown>;
        key?: string | null;
      };
      const instanceKey = `${pathKey}/${
        typeof vnode.type === "function"
          ? vnode.type.name || "Anon"
          : String(vnode.type)
      }${vnode.key != null ? `#${vnode.key}` : ""}`;

      if (typeof vnode.type === "function") {
        const prevSlots = this.activeSlots;
        const prevIdx = this.activeIdx;
        let slots = this.states.get(instanceKey);
        if (!slots) {
          slots = [];
          this.states.set(instanceKey, slots);
        }
        this.activeSlots = slots;
        this.activeIdx = 0;
        try {
          const out = (vnode.type as (p: Record<string, unknown>) => unknown)(
            vnode.props,
          );
          return this.evalNode(out, instanceKey);
        } finally {
          this.activeSlots = prevSlots;
          this.activeIdx = prevIdx;
        }
      }

      const resolvedProps = { ...vnode.props };
      if (typeof resolvedProps.style === "function") {
        resolvedProps.style = (
          resolvedProps.style as (s: Record<string, boolean>) => unknown
        )({ pressed: false, hovered: true });
      }
      const rawChildren = resolvedProps.children;
      const childList = Array.isArray(rawChildren)
        ? [...rawChildren]
        : rawChildren !== undefined
          ? [rawChildren]
          : [];
      if (resolvedProps.trailing !== undefined) {
        childList.push(resolvedProps.trailing);
      }
      const children = childList
        .map((c, idx) => this.evalNode(c, `${instanceKey}.${idx}`))
        .filter((x): x is RenderedNode | string => x !== null);
      return { type: String(vnode.type), props: resolvedProps, children };
    }
    return null;
  }
}

function collectText(node: RenderedNode | string | null): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  const own = [node.props.label, node.props.title, node.props.hint]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");
  const kids = node.children.map((c) => collectText(c)).join(" ");
  return [own, kids].filter(Boolean).join(" ");
}

function findNodes(
  node: RenderedNode | string | null,
  pred: (n: RenderedNode) => boolean,
  out: RenderedNode[] = [],
): RenderedNode[] {
  if (!node || typeof node === "string") return out;
  if (pred(node)) out.push(node);
  for (const c of node.children) findNodes(c, pred, out);
  return out;
}

const uiSandbox = {
  renderer: new StatefulTreeRenderer(),
  locale: "zh-CN",
  workspaces: new Map<
    string,
    { id: string; directory: string; name: string }
  >(),
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  subListeners: new Map<
    string,
    Set<{ input: unknown; onEvent: (ev: unknown) => void }>
  >(),
  toasts: [] as Array<{ message: string; variant?: string }>,
  composer: null as Record<string, unknown> | null,
  emitSubscription(name: string, event: unknown) {
    for (const sub of this.subListeners.get(name) ?? []) {
      sub.onEvent(event);
    }
  },
  reset() {
    this.renderer.unmount();
    this.renderer = new StatefulTreeRenderer();
    this.locale = "zh-CN";
    this.workspaces.clear();
    this.rpcHandlers.clear();
    this.subListeners.clear();
    this.toasts.length = 0;
    this.composer = null;
  },
};

(globalThis as Record<string, unknown>).__paseoUiSandbox = uiSandbox;

const VIRTUAL_PREFIX = pathToFileURL("/__paseo_virtual__/").href;
const VIRTUAL_SPECIFIERS: Record<string, string> = {
  react: `${VIRTUAL_PREFIX}react.mjs`,
  "react/jsx-runtime": `${VIRTUAL_PREFIX}jsx-runtime.mjs`,
  "react-native": `${VIRTUAL_PREFIX}react-native.mjs`,
  "@getpaseo/plugin/client": `${VIRTUAL_PREFIX}paseo-client.mjs`,
  "@getpaseo/plugin/client/ui": `${VIRTUAL_PREFIX}paseo-client-ui.mjs`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (VIRTUAL_SPECIFIERS[specifier]) {
      return { url: VIRTUAL_SPECIFIERS[specifier], shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_SPECIFIERS.react) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const sb = () => globalThis.__paseoUiSandbox.renderer;
          export const Fragment = "Fragment";
          export function useState(init) { return sb().useState(init); }
          export function useMemo(fn, deps) { return sb().useMemo(fn, deps); }
          export function useEffect(fn, deps) { return sb().useEffect(fn, deps); }
          export function createElement(type, props, ...children) {
            return { __vnode: true, type, props: { ...(props || {}), children } };
          }
          export default { Fragment, useState, useMemo, useEffect, createElement };
        `,
      };
    }
    if (url === VIRTUAL_SPECIFIERS["react/jsx-runtime"]) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const Fragment = "Fragment";
          export function jsx(type, props, key) {
            return { __vnode: true, type, props: props || {}, key };
          }
          export const jsxs = jsx;
        `,
      };
    }
    if (url === VIRTUAL_SPECIFIERS["react-native"]) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const View = "View";
          export const Text = "Text";
          export const Pressable = "Pressable";
          export const ScrollView = "ScrollView";
          export const TextInput = "TextInput";
          export const Platform = { OS: "web" };
        `,
      };
    }
    if (url === VIRTUAL_SPECIFIERS["@getpaseo/plugin/client"]) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const sb = () => globalThis.__paseoUiSandbox;
          export function defineTranslations(config) {
            return {
              resources: config.resources,
              message(key) { return { __i18nKey: key, resources: config.resources }; },
            };
          }
          export function useTranslation() {
            return { locale: sb().locale };
          }
          export function useComposer() {
            if (!sb().composer) throw new Error("Missing mock composer");
            return sb().composer;
          }
          export function useWorkspace(workspaceId, selector) {
            const ws = sb().workspaces.get(workspaceId) || { id: workspaceId, directory: "", name: workspaceId };
            return selector(ws);
          }
          export function useRpc(contract) {
            return sb().renderer.useMemo(() => async (input) => {
              const fn = sb().rpcHandlers.get(contract.name);
              if (!fn) throw new Error("Unhandled RPC: " + contract.name);
              return await fn(input);
            }, [contract.name]);
          }
          export function useSubscription(contract, input, onEvent) {
            sb().renderer.useEffect(() => {
              let set = sb().subListeners.get(contract.name);
              if (!set) {
                set = new Set();
                sb().subListeners.set(contract.name, set);
              }
              const entry = { input, onEvent };
              set.add(entry);
              return () => { set.delete(entry); };
            }, [contract.name, input]);
          }
        `,
      };
    }
    if (url === VIRTUAL_SPECIFIERS["@getpaseo/plugin/client/ui"]) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const sb = () => globalThis.__paseoUiSandbox;
          export const Icon = "Icon";
          export const Loading = "Loading";
          export const ScrollView = "ScrollView";
          export const SidebarRow = "SidebarRow";
          export const WorkspaceRowBadge = "WorkspaceRowBadge";
          export const SettingsCard = "SettingsCard";
          export const SettingsRow = "SettingsRow";
          export const SettingsSection = "SettingsSection";
          export const SettingsSelect = "SettingsSelect";
          export const SettingsSwitch = "SettingsSwitch";
          export const TextInput = "TextInput";
          export const Toggle = "Toggle";
          export const Modal = Object.assign(
            function Modal(props) {
              if (!props.open) return null;
              return { __vnode: true, type: "Modal", props };
            },
            { Content: "ModalContent" }
          );
          export function useToast() {
            return sb().renderer.useMemo(() => ({
              show(message, opts) { sb().toasts.push({ message, variant: opts?.variant }); },
              error(message) { sb().toasts.push({ message, variant: "error" }); },
            }), []);
          }
        `,
      };
    }
    if (url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const raw = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(raw, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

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
        async list() {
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
  // earlier team agent's composer pill onPress target, and guard syncAllPills statically.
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

  // Active Team coordinator pill exposes 2-item native menu (Open Team graph + Fresh Coordinator popover);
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
      ["open-team-graph", "fresh-coordinator"],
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
      assert.equal(mock.pills.get("team-root")?.label, "团队 · 生成交接清单…");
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

  // Workspace badge renders running & attention states cleanly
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
  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    viewerAgentId: null,
    rootAgentId: "coord-1",
    tree: sampleTree({ runningCount: 2, attentionCount: 0 }),
  });
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /团队 · 2 运行中/);

  uiSandbox.emitSubscription("paseo_team.conversation.watch", {
    viewerAgentId: null,
    rootAgentId: "coord-1",
    tree: sampleTree({ runningCount: 0, attentionCount: 1 }),
  });
  uiSandbox.renderer.rerender();
  assert.match(collectText(uiSandbox.renderer.root), /团队 · 1 待处理/);

  cleanup();
  assert.equal(mock.composerItems.length, 0);
  assert.equal(mock.isStreamReleased(), true);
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
  // Running tree must NOT render the terminal completion node yet
  assert.doesNotMatch(graphText, /本轮已结束/);

  // Finished subagent cards show "已完成", and once all nodes finish the terminal "本轮已收口" node renders and jumps to Coordinator
  assert.match(graphText, /已完成/);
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
  const doneGraphText = collectText(uiSandbox.renderer.root);
  assert.match(doneGraphText, /交回主控/);
  assert.match(doneGraphText, /本轮已结束/);
  const doneTerminalCard = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("本轮已结束"),
  )[0];
  assert.ok(doneTerminalCard);
  (doneTerminalCard.props.onPress as () => void)();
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
  assert.match(cfgText, /默认权限/);

  // Open Developer permission mode picker and select "Full access"
  const modePickerBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "默认权限",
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
        runningCount: 0,
        attentionCount: 0,
      }),
    ],
  });
  uiSandbox.renderer.rerender();

  // Running tab starts collapsed just like History tab: shows both rows + live status counts, NOT expanded DAG cards yet
  const runningViewText = collectText(uiSandbox.renderer.root);
  assert.match(runningViewText, /运行中 \(2\)/);
  assert.match(runningViewText, /历史 \(1\)/);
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
  (historyTabBtn.props.onPress as () => void)();
  uiSandbox.renderer.rerender();

  const collapsedHistoryText = collectText(uiSandbox.renderer.root);
  assert.match(collapsedHistoryText, /已完成历史任务/);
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
      collectText(n).includes("运行中"),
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
    lang: "zh",
  });
  const parsedV7 = parseKickoffMessage(v7Prompt);
  assert.ok(parsedV7);
  assert.equal(parsedV7.goal, "实现透明滑块");
  assert.equal(parsedV7.teamName, "标准");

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
  assert.match(cardText, /claude\/claude-opus-5-5 -> codex\/gpt-6\.2-astra/);
  assert.match(cardText, /已保留 1 个原 Developer/);
  const openGraphBtn = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "Pressable" && collectText(n).includes("在团队图谱查看"),
  )[0];
  assert.ok(openGraphBtn);
  (openGraphBtn.props.onPress as () => void)();
  assert.deepEqual(openedFromCard, [{ ws: "wks_demo", target: "coord-2" }]);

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
  assert.match(recoveryText, /主控等待 5h 额度重置/);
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
  const strategySelect = findNodes(
    uiSandbox.renderer.root,
    (n) => n.type === "SettingsSelect" && n.props.label === "遇到 5h 限额时",
  )[0];
  assert.ok(strategySelect);
  (strategySelect.props.onValueChange as (v: string) => void)(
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

test("TeamGraphPanel folds finished historical stages on deep trees and shows Awaiting team on idle coordinator while subagents run", async () => {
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
  // Idle coordinator shows "等待回传" while subagents are running
  assert.match(foldedText, /等待回传/);
  assert.doesNotMatch(foldedText, /已空闲/);
  // 5 finished historical stages are folded by default while keeping immediate upstream + live review visible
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
