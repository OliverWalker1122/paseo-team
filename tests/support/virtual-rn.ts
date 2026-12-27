import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import ts from "typescript";

export interface RenderedNode {
  type: string;
  trailing?: RenderedNode | string | null;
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
  private readonly defaultHovered: boolean;
  constructor(defaultHovered: boolean) {
    this.defaultHovered = defaultHovered;
  }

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
        )({ pressed: false, hovered: this.defaultHovered });
      }
      const rawChildren = resolvedProps.children;
      const childList = Array.isArray(rawChildren)
        ? rawChildren
        : rawChildren !== undefined
          ? [rawChildren]
          : [];
      const children = childList
        .map((c, idx) => this.evalNode(c, `${instanceKey}.${idx}`))
        .filter((x): x is RenderedNode | string => x !== null);
      const result: RenderedNode = {
        type: String(vnode.type),
        props: resolvedProps,
        children,
      };
      if (resolvedProps.trailing !== undefined) {
        result.trailing = this.evalNode(
          resolvedProps.trailing,
          instanceKey + ".trailing",
        );
      }
      return result;
    }
    return null;
  }
}

export function collectText(node: RenderedNode | string | null): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  const own = [node.props.label, node.props.title, node.props.hint]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");
  const kids = node.children.map((c) => collectText(c)).join(" ");
  return [own, kids, collectText(node.trailing ?? null)]
    .filter(Boolean)
    .join(" ");
}

export function findNodes(
  node: RenderedNode | string | null,
  pred: (n: RenderedNode) => boolean,
  out: RenderedNode[] = [],
): RenderedNode[] {
  if (!node || typeof node === "string") return out;
  if (pred(node)) out.push(node);
  for (const c of node.children) findNodes(c, pred, out);
  if (node.trailing) findNodes(node.trailing, pred, out);
  return out;
}

export function applyLayoutWidth(
  root: RenderedNode | string | null,
  resolveWidth: (node: RenderedNode) => number,
) {
  for (const node of findNodes(
    root,
    (n) => typeof n.props.onLayout === "function",
  )) {
    const width = resolveWidth(node);
    (node.props.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { x: 0, y: 0, width, height: 0 } },
    });
  }
}

export async function flushAsync() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// The virtual modules share one sandbox per process. Reset between scenes.
export function createUiSandbox({
  defaultHovered,
}: {
  defaultHovered: boolean;
}) {
  const uiSandbox = {
    renderer: new StatefulTreeRenderer(defaultHovered),
    queries: new QueryClient(),
    QueryObserver,
    listControls: async (
      _draft: Record<string, unknown>,
    ): Promise<unknown> => ({ controls: [] }),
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
    reset(options?: { defaultHovered: boolean }) {
      this.renderer.unmount();
      this.queries.clear();
      this.listControls = async () => ({ controls: [] });
      this.renderer = new StatefulTreeRenderer(
        options?.defaultHovered ?? defaultHovered,
      );
      this.locale = "zh-CN";
      this.workspaces.clear();
      this.rpcHandlers.clear();
      this.subListeners.clear();
      this.toasts.length = 0;
      this.composer = null;
    },
  };

  (globalThis as Record<string, unknown>).__paseoUiSandbox = uiSandbox;
  return uiSandbox;
}

const VIRTUAL_PREFIX = pathToFileURL("/__paseo_virtual__/").href;
const VIRTUAL_SPECIFIERS: Record<string, string> = {
  react: `${VIRTUAL_PREFIX}react.mjs`,
  "react/jsx-runtime": `${VIRTUAL_PREFIX}jsx-runtime.mjs`,
  "react-native": `${VIRTUAL_PREFIX}react-native.mjs`,
  "@tanstack/react-query": `${VIRTUAL_PREFIX}react-query.mjs`,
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
          export function useRef(initial) { return sb().useState(() => ({current: initial}))[0]; }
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
    if (url === VIRTUAL_SPECIFIERS["@tanstack/react-query"]) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function useQuery(options) {
            const sb = globalThis.__paseoUiSandbox;
            const observer = sb.renderer.useMemo(
              () => new sb.QueryObserver(sb.queries, options),
              [JSON.stringify(options.queryKey)]
            );
            sb.renderer.useEffect(() => observer.subscribe(() => {}), [observer]);
            return observer.getCurrentResult();
          }
        `,
      };
    }
    if (url === VIRTUAL_SPECIFIERS["@getpaseo/plugin/client"]) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const sb = () => globalThis.__paseoUiSandbox;
          export function usePaseo() {
            return { providers: { listControls: sb().listControls } };
          }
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
