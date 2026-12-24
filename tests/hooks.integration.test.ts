import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPaseoApi } from "@getpaseo/client";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { offlineClient, type SentMessage } from "./offline-client.ts";
import contribute, {
  extractToolName,
  isAutoAllowedTeamPermission,
  isNativeAgentDispatchTool,
  isRespondToPermissionTool,
  isSubagentBlockedPaseoTool,
} from "../index.server.ts";
import { saveConfig } from "../server/config-store.ts";
import {
  buildCoordinatorRosterHint,
  COORDINATOR_ROSTER_HINT,
} from "../server/prompts.ts";
import {
  type ConversationGraphPayloadDto,
  controlCoordinatorRecoveryRpc,
  getConfigBundleRpc,
  listHistoryTreesRpc,
  HistoryTreesPageSchema,
  handoffCoordinatorRpc,
  relayCoordinatorRpc,
  saveConfigRpc,
  setConversationPresetRpc,
  startTeamTaskRpc,
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_ROLE_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
  watchActiveTreesSubscription,
  watchConversationGraphSubscription,
} from "../shared/contracts.ts";

process.env.SKIP_DOTENV = "true";
process.env.DOTENV_CONFIG_PATH = "/dev/null";

type HookHandler = (
  payload: Record<string, unknown>,
  context: { paseo: unknown; signal: AbortSignal },
) => Promise<unknown> | unknown;

type RpcHandler = (
  input: unknown,
  context: {
    paseo: unknown;
    push?: (ev: unknown) => Promise<void>;
    signal?: AbortSignal;
  },
) => Promise<unknown> | unknown;

const samplePreset = {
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
};

function createServerHarness(
  t: test.TestContext,
  opts?: { permissionNotifyDelayMs?: number; reload?: () => Promise<void> },
) {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-v7-int-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  const workspaceDir = path.join(baseDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  process.env.XDG_CONFIG_HOME = path.join(baseDir, "config");

  const hooks = new Map<string, HookHandler>();
  const rpcs = new Map<string, RpcHandler>();
  const sentMessages: SentMessage[] = [];
  const timelines = new Map<string, Array<{ item: Record<string, unknown> }>>();
  const createdAgents: Array<{
    id: string;
    workspaceId?: string;
    options: Record<string, unknown>;
  }> = [];
  let createdSeq = 0;
  const agentDirectory = new Map<string, Record<string, unknown>>();
  const backgroundWorkspaces = new Set<string>();
  const sdk = offlineClient(sentMessages, {
    agents: agentDirectory,
    timeline: (id) => ({
      entries: timelines.get(id) ?? [],
    }),
  });
  const permissionResponses: Array<{
    agentId: string;
    requestId: string;
    behavior?: string;
    updatedInput?: unknown;
  }> = [];
  const subCallbacks: Array<() => void> = [];
  let streamReleased = 0;
  let streamListCalls = 0;
  const listRequests: unknown[] = [];
  let streamObserver: {
    snapshot?: (data: {
      entries: Array<{ agent: Record<string, unknown> }>;
    }) => void;
    update?: (msg: {
      type: string;
      payload:
        | { kind: "upsert"; agent: Record<string, unknown> }
        | { kind: "remove"; agentId: string };
    }) => void;
  } | null = null;

  const paseoMock = {
    providers: {
      async snapshot() {
        return {
          entries: [
            {
              provider: "antigravity",
              label: "Antigravity",
              status: "ready",
              modes: [{ id: "auto" }],
              models: [
                {
                  id: "gemini-4-neon",
                  label: "Gemini 4 Neon",
                  thinkingOptions: [{ id: "xhigh", label: "Extra" }],
                  defaultThinkingOptionId: "xhigh",
                },
              ],
            },
            {
              provider: "claude",
              label: "Claude",
              status: "ready",
              modes: [{ id: "auto" }],
              models: [
                {
                  id: "claude-opus-5-5",
                  label: "Opus 5.5",
                  thinkingOptions: [{ id: "high", label: "High" }],
                  defaultThinkingOptionId: "high",
                },
              ],
            },
            {
              provider: "codex",
              label: "Codex",
              status: "ready",
              modes: [{ id: "auto-review" }],
              models: [
                {
                  id: "gpt-6.2-astra",
                  label: "GPT-6.2-Astra",
                  thinkingOptions: [{ id: "high", label: "High" }],
                  defaultThinkingOptionId: "high",
                },
              ],
            },
          ],
        };
      },
    },
    agents: {
      async list(opts?: {
        subscribe?: unknown;
        includeBackground?: boolean;
        filter?: { includeArchived?: boolean };
      }) {
        listRequests.push(opts);
        const entries = [...agentDirectory.values()]
          .filter(
            (agent) =>
              opts?.includeBackground ||
              !backgroundWorkspaces.has(String(agent.workspaceId)),
          )
          .map((agent) => ({
            agent,
          }));
        if (opts?.subscribe) {
          streamListCalls += 1;
          return {
            entries,
            subscription: {
              subscribe(obs: NonNullable<typeof streamObserver>) {
                streamObserver = obs;
                return () => {
                  if (streamObserver === obs) streamObserver = null;
                };
              },
              async release() {
                streamReleased += 1;
              },
            },
          };
        }
        return { entries };
      },
      subscribe(cb: () => void) {
        subCallbacks.push(cb);
        return () => {
          const i = subCallbacks.indexOf(cb);
          if (i >= 0) subCallbacks.splice(i, 1);
        };
      },
      ref(agentId: string) {
        return {
          reload: opts?.reload,
          async refresh() {
            const agent = agentDirectory.get(agentId);
            return agent ? { agent } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            const existing = agentDirectory.get(agentId);
            if (existing) {
              existing.metadata = {
                ...((existing.metadata as Record<string, unknown>) ?? {}),
                ...patch,
              };
            }
          },
          send: sdk.agents.ref(agentId).send,
          timeline: {
            refetch: sdk.agents.ref(agentId).timeline.refetch,
            async append() {
              return { seq: 1, epoch: "e1" };
            },
          },
          async respondToPermission(opts: {
            requestId: string;
            response?: { behavior?: string; updatedInput?: unknown };
          }) {
            permissionResponses.push({
              agentId,
              requestId: opts.requestId,
              ...(opts.response?.behavior
                ? { behavior: opts.response.behavior }
                : {}),
              ...(opts.response?.updatedInput !== undefined
                ? { updatedInput: opts.response.updatedInput }
                : {}),
            });
            const existing = agentDirectory.get(agentId);
            if (existing && Array.isArray(existing.pendingPermissions)) {
              existing.pendingPermissions = existing.pendingPermissions.filter(
                (p) => (p as { id?: string })?.id !== opts.requestId,
              );
            }
          },
        };
      },
    },
    workspaces: {
      ref(workspaceId: string) {
        return {
          agents: {
            async create(options: Record<string, unknown>) {
              createdSeq += 1;
              const id = `created-${createdSeq}`;
              createdAgents.push({ id, workspaceId, options });
              const cfg = (options.config ?? {}) as Record<string, unknown>;
              const fullProvider = String(cfg.provider ?? "claude/opus");
              const [provider, model] = fullProvider.includes("/")
                ? fullProvider.split("/", 2)
                : [fullProvider, null];
              agentDirectory.set(id, {
                id,
                workspaceId,
                cwd: workspaceDir,
                provider,
                model,
                title: String(options.title ?? ""),
                status: "idle",
                labels: (options.labels ?? {}) as Record<string, string>,
                metadata: {
                  ...((options.metadata as Record<string, unknown>) ?? {}),
                },
              });
              return {
                id,
                send: sdk.agents.ref(id).send,
              };
            },
          },
        };
      },
    },
  };

  const serverMock = {
    handle(def: { name: string }, handler: RpcHandler) {
      rpcs.set(def.name, handler);
    },
    addHook(name: string, handler: HookHandler) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  };

  const dispose = contribute(serverMock as never, opts);
  t.after(() => {
    dispose();
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(baseDir, { recursive: true, force: true });
  });

  const controller = new AbortController();
  return {
    workspaceDir,
    hooks,
    rpcs,
    sentMessages,
    timelines,
    createdAgents,
    permissionResponses,
    agentDirectory,
    backgroundWorkspaces,
    sdk,
    paseo: paseoMock,
    listRequests,
    getStreamStats: () => ({ streamListCalls, streamReleased }),
    emitAgentUpsert: (agent: Record<string, unknown>) => {
      agentDirectory.set(String(agent.id), agent);
      streamObserver?.update?.({
        type: "agent_update",
        payload: { kind: "upsert", agent },
      });
    },
    emitAgentRemove: (agentId: string) => {
      agentDirectory.delete(agentId);
      streamObserver?.update?.({
        type: "agent_update",
        payload: { kind: "remove", agentId },
      });
    },
    invokeHook: (name: string, payload: Record<string, unknown>) =>
      hooks.get(name)!(payload, {
        paseo: paseoMock,
        signal: controller.signal,
      }),
    invokeRpc: (name: string, input: unknown) =>
      rpcs.get(name)!(input, { paseo: paseoMock }),
  };
}

test("v7 server registers coordinator & failover lifecycle hooks and RPCs", async (t) => {
  const h = createServerHarness(t);
  assert.deepEqual([...h.hooks.keys()].sort(), [
    "agent.archive.after",
    "agent.close.after",
    "agent.create.before",
    "agent.open.before",
    "agent.permission.before",
    "agent.turn.after",
    "agent.turn.before",
  ]);
  assert.ok(h.rpcs.has(handoffCoordinatorRpc.name));
  assert.ok(h.rpcs.has(controlCoordinatorRecoveryRpc.name));
  assert.equal(
    extractToolName({ toolName: "paseo_team_roster" }),
    "paseo_team_roster",
  );
  assert.equal(
    extractToolName({ tool: { name: "create_agent" } }),
    "create_agent",
  );
  assert.equal(extractToolName(null), null);
  assert.equal(isNativeAgentDispatchTool("mcp__paseo__create_agent"), true);
  assert.equal(isNativeAgentDispatchTool("paseo_team_dispatch"), false);

  // Claude Team coordinators automatically hide native create_agent / send_agent_prompt at creation
  const createdClaude = (await h.invokeHook("agent.create.before", {
    request: {
      workspaceId: "wks_1",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      config: { provider: "claude", title: "Team Coordinator" },
    },
  })) as {
    config: { providerOptions: { disallowedTools: string[] } };
  };
  assert.deepEqual(createdClaude.config.providerOptions.disallowedTools, [
    "mcp__paseo__create_agent",
    "mcp__paseo__send_agent_prompt",
  ]);
});

test("agent.open.before directly injects full team roster on Turn 1 when Team toggle or /paseo-team is active, and handles subagents & cross-worktree spawns", async (t) => {
  const h = createServerHarness(t);
  saveConfig({
    schemaVersion: 5,
    default: "标准",
    teams: { 标准: samplePreset },
    projects: {},
  });

  const baseReq = {
    workspaceId: "wks_main",
    cwd: h.workspaceDir,
    reason: "create",
    purpose: "interactive",
    background: false,
    labels: {},
    metadata: {},
    appendSystemPrompt: [],
    tools: [],
    env: {},
    mcpServers: {},
  };

  // 1. Skips history & background opens
  assert.equal(
    await h.invokeHook("agent.open.before", {
      request: {
        ...baseReq,
        agentId: "h1",
        provider: "claude",
        purpose: "history",
      },
    }),
    undefined,
  );
  assert.equal(
    await h.invokeHook("agent.open.before", {
      request: {
        ...baseReq,
        agentId: "b1",
        provider: "claude",
        background: true,
      },
    }),
    undefined,
  );

  // 2. Normal top-level chat gets tiny 1-line provider-adapted hint + `paseo_team_roster` & `paseo_team_dispatch`
  const normalOut = (await h.invokeHook("agent.open.before", {
    request: {
      ...baseReq,
      agentId: "normal-1",
      provider: "claude",
      title: "普通问题",
    },
  })) as { appendSystemPrompt: string[]; tools: Array<{ name: string }> };
  assert.deepEqual(normalOut.appendSystemPrompt, [
    buildCoordinatorRosterHint("claude"),
  ]);
  assert.ok(COORDINATOR_ROSTER_HINT.includes("paseo_team_roster"));
  assert.equal(
    isRespondToPermissionTool("mcp_paseo_respond_to_permission"),
    true,
  );
  assert.deepEqual(
    normalOut.tools.map((x) => x.name),
    ["paseo_team_roster", "paseo_team_dispatch", "paseo_team_answer"],
  );

  // 3. New Workspace chat with composer Team toggle ON gets FULL protocol + exact role models immediately on Turn 1!
  h.agentDirectory.set("nw-team-1", {
    id: "nw-team-1",
    workspaceId: "wks_main",
    cwd: h.workspaceDir,
    title: "实现用户偏好设置",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  });
  const toggleOut = (await h.invokeHook("agent.open.before", {
    request: {
      ...baseReq,
      agentId: "nw-team-1",
      provider: "claude",
      title: "实现用户偏好设置",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
  })) as { appendSystemPrompt: string[]; tools: Array<{ name: string }> };
  assert.match(toggleOut.appendSystemPrompt[0], /# Paseo Team Mode Protocol/);
  assert.match(
    toggleOut.appendSystemPrompt[0],
    /Always reply to the user in the user's language\./,
  );
  assert.match(toggleOut.appendSystemPrompt[0], /antigravity\/gemini-4-neon/);
  assert.match(toggleOut.appendSystemPrompt[0], /claude\/claude-opus-5-5/);
  assert.match(toggleOut.appendSystemPrompt[0], /codex\/gpt-6\.2-astra/);

  // DevOps subagent gets the pure English DevOps guide and ZERO custom tools
  const devopsOpen = (await h.invokeHook("agent.open.before", {
    request: {
      ...baseReq,
      agentId: "ops-sub-1",
      provider: "codex",
      title: "DevOps (staging)",
      labels: {
        "paseo.parent-agent-id": "nw-team-1",
        [TEAM_ROLE_LABEL_KEY]: "devops",
      },
      metadata: {
        [TEAM_SUBAGENT_METADATA_KEY]: true,
        [TEAM_DISPATCHED_METADATA_KEY]: true,
      },
    },
  })) as { appendSystemPrompt: string[]; tools: Array<{ name: string }> };
  assert.match(devopsOpen.appendSystemPrompt[0], /# Paseo Team DevOps Guide/);
  assert.match(
    devopsOpen.appendSystemPrompt[0],
    /Never modify repository product source code/,
  );
  assert.deepEqual(devopsOpen.tools, []);

  // 4. Same-workspace non-team subagents stay untouched (even if titled "Developer:" or "Advisor:"!),
  //    while cross-workspace root spawns get the roster tool.
  h.agentDirectory.set("normal-1", {
    id: "normal-1",
    workspaceId: "wks_main",
    cwd: h.workspaceDir,
    title: "普通问题",
    metadata: {},
  });
  assert.equal(
    await h.invokeHook("agent.open.before", {
      request: {
        ...baseReq,
        agentId: "same-ws-helper",
        provider: "claude",
        title: "Helper",
        labels: { "paseo.parent-agent-id": "normal-1" },
      },
    }),
    undefined,
  );
  assert.equal(
    await h.invokeHook("agent.open.before", {
      request: {
        ...baseReq,
        agentId: "non-team-dev-title",
        provider: "claude",
        title: "Developer: unrelated helper",
        labels: { "paseo.parent-agent-id": "normal-1" },
      },
    }),
    undefined,
  );
  assert.equal(
    await h.invokeHook("agent.open.before", {
      request: {
        ...baseReq,
        agentId: "non-team-advisor",
        provider: "codex",
        title: "Advisor: second opinion",
        labels: { "paseo.parent-agent-id": "normal-1" },
      },
    }),
    undefined,
  );
  const crossWsOut = (await h.invokeHook("agent.open.before", {
    request: {
      ...baseReq,
      agentId: "worktree-coord",
      workspaceId: "wks_worktree_new",
      provider: "claude",
      title: "团队协调：用户偏好设置",
      labels: { "paseo.parent-agent-id": "normal-1" },
    },
  })) as { tools: Array<{ name: string }> };
  assert.ok(crossWsOut);
  assert.deepEqual(
    crossWsOut.tools.map((x) => x.name),
    ["paseo_team_roster", "paseo_team_dispatch", "paseo_team_answer"],
  );

  // 5a. Native `create_agent` bypass from a Team coordinator (missing `paseo-team.dispatchedByPlugin`)
  //     is synchronously rejected BEFORE Paseo can register a finishSubscription!
  await assert.rejects(
    async () =>
      h.invokeHook("agent.open.before", {
        request: {
          ...baseReq,
          agentId: "sub-native-bypass",
          provider: "antigravity",
          title: "Bypass Developer",
          labels: {
            "paseo.parent-agent-id": "nw-team-1",
            [TEAM_ROLE_LABEL_KEY]: "developer",
          },
          metadata: {},
        },
      }),
    /paseo_team_dispatch/,
  );

  const crossRequest = {
    ...baseReq,
    agentId: "cross-native",
    workspaceId: "elsewhere",
    provider: "claude",
    labels: { "paseo.parent-agent-id": "nw-team-1" },
    title: "Independent conversation",
  };
  for (const request of [
    { ...crossRequest, title: "Developer: native" },
    {
      ...crossRequest,
      labels: { ...crossRequest.labels, [TEAM_ROLE_LABEL_KEY]: "expert" },
    },
  ]) {
    await assert.rejects(
      async () => h.invokeHook("agent.open.before", { request }),
      /paseo_team_dispatch/,
    );
  }
  const independent = (await h.invokeHook("agent.open.before", {
    request: crossRequest,
  })) as { tools: AgentToolDefinition[] };
  assert.ok(
    independent.tools.some((tool) => tool.name === "paseo_team_dispatch"),
  );

  // 5b. Plugin-dispatched Team subagents get concise role guides, ZERO custom tools,
  //     and non-blocking `paseo-team.subagent: true` metadata.
  h.agentDirectory.set("sub-dev", { id: "sub-dev", metadata: {} });
  const devOut = (await h.invokeHook("agent.open.before", {
    request: {
      ...baseReq,
      agentId: "sub-dev",
      provider: "antigravity",
      title: "实现用户偏好设置",
      labels: {
        "paseo.parent-agent-id": "nw-team-1",
        [TEAM_ROLE_LABEL_KEY]: "developer",
      },
      metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
    },
  })) as { appendSystemPrompt: string[]; tools: Array<{ name: string }> };
  assert.match(devOut.appendSystemPrompt[0], /# Paseo Team Developer Guide/);
  assert.deepEqual(devOut.tools, []);
  assert.equal(
    (h.agentDirectory.get("sub-dev")?.metadata as Record<string, unknown>)[
      TEAM_SUBAGENT_METADATA_KEY
    ],
    true,
  );

  // Title-prefix fallback STILL works when the parent session IS an active Team chat,
  // and always injects the pure English role guide.
  h.agentDirectory.set("sub-title-dev", { id: "sub-title-dev", metadata: {} });
  const titleDevOut = (await h.invokeHook("agent.open.before", {
    request: {
      ...baseReq,
      agentId: "sub-title-dev",
      provider: "antigravity",
      title: "Developer: fallback title match",
      labels: { "paseo.parent-agent-id": "nw-team-1" },
      metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
    },
  })) as { appendSystemPrompt: string[]; tools: Array<{ name: string }> };
  assert.match(
    titleDevOut.appendSystemPrompt[0],
    /# Paseo Team Developer Guide/,
  );

  h.agentDirectory.set("en-team-1", {
    id: "en-team-1",
    workspaceId: "wks_main",
    cwd: h.workspaceDir,
    title: "Implement user preferences",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  });
  const revOut = (await h.invokeHook("agent.open.before", {
    request: {
      ...baseReq,
      agentId: "sub-rev",
      provider: "codex",
      title: "Review preference persistence",
      labels: {
        "paseo.parent-agent-id": "en-team-1",
        [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      },
      metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
    },
  })) as { appendSystemPrompt: string[]; tools: Array<{ name: string }> };
  assert.match(revOut.appendSystemPrompt[0], /independent full-scope/i);
  assert.deepEqual(revOut.tools, []);
});

test("agent.permission.before auto-allows plugin dispatch/roster & read-only tools while denying native coordinator dispatch", async (t) => {
  const h = createServerHarness(t);

  assert.equal(
    isAutoAllowedTeamPermission({
      toolName: "mcp__paseo__paseo_team_roster",
      isTeamCoordinator: false,
      isTeamSubagent: false,
    }),
    true,
  );
  assert.equal(
    isAutoAllowedTeamPermission({
      toolName: "mcp__paseo__paseo_team_dispatch",
      isTeamCoordinator: true,
      isTeamSubagent: false,
    }),
    true,
  );
  assert.equal(
    isAutoAllowedTeamPermission({
      toolName: "mcp__paseo__get_agent_status",
      isTeamCoordinator: true,
      isTeamSubagent: false,
    }),
    true,
  );
  assert.equal(
    isAutoAllowedTeamPermission({
      toolName: "mcp__paseo__create_agent",
      isTeamCoordinator: true,
      isTeamSubagent: false,
    }),
    false,
  );
  assert.equal(
    isAutoAllowedTeamPermission({
      toolName: "run_shell_command",
      isTeamCoordinator: true,
      isTeamSubagent: false,
    }),
    false,
  );

  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-1",
      parentAgentId: null,
      title: "用户偏好设置",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "perm-dispatch",
      kind: "tool",
      toolName: "mcp__paseo__paseo_team_dispatch",
      actions: [{ id: "allow-once", behavior: "allow" }],
    },
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-1",
      parentAgentId: null,
      title: "用户偏好设置",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "perm-native-create",
      kind: "tool",
      toolName: "mcp__paseo__create_agent",
      actions: [{ id: "deny-once", behavior: "deny" }],
    },
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-1",
      parentAgentId: null,
      title: "用户偏好设置",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "perm-shell",
      kind: "tool",
      toolName: "bash",
      actions: [{ id: "allow-once", behavior: "allow" }],
    },
  });
  assert.deepEqual(h.permissionResponses, [
    { agentId: "coord-1", requestId: "perm-dispatch", behavior: "allow" },
    { agentId: "coord-1", requestId: "perm-native-create", behavior: "deny" },
  ]);

  // Superseded coordinator (left visible in place after handoff) is actively denied tool permissions
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-old",
      parentAgentId: null,
      title: "用户偏好设置",
      metadata: {
        [TEAM_ENABLED_METADATA_KEY]: true,
        [TEAM_HANDOFF_TO_METADATA_KEY]: "coord-new",
      },
    },
    request: {
      id: "perm-old-create",
      kind: "tool",
      toolName: "mcp__paseo__create_agent",
      actions: [{ id: "deny-once", behavior: "deny" }],
    },
  });
  assert.deepEqual(h.permissionResponses.at(-1), {
    agentId: "coord-old",
    requestId: "perm-old-create",
    behavior: "deny",
  });

  // Superseded coordinator also receives read-only notice on reopen; backup coordinator restores saved directives
  saveConfig({
    schemaVersion: 5,
    default: "标准",
    teams: { 标准: samplePreset },
    projects: {},
  });
  const supersededOpen = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: "coord-old",
      workspaceId: "wks_main",
      cwd: h.workspaceDir,
      provider: "claude",
      reason: "resume",
      purpose: "interactive",
      title: "用户偏好设置",
      background: false,
      labels: {},
      metadata: {
        [TEAM_ENABLED_METADATA_KEY]: true,
        [TEAM_HANDOFF_TO_METADATA_KEY]: "coord-new",
      },
      appendSystemPrompt: [],
      tools: [],
      env: {},
      mcpServers: {},
    },
  })) as { appendSystemPrompt: string[] };
  assert.match(supersededOpen.appendSystemPrompt[0], /coord-new/);

  const backupOpen = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: "coord-new",
      workspaceId: "wks_main",
      cwd: h.workspaceDir,
      provider: "codex",
      reason: "create",
      purpose: "interactive",
      title: "用户偏好设置",
      background: false,
      labels: {},
      metadata: {
        [TEAM_ENABLED_METADATA_KEY]: true,
        [TEAM_DIRECTIVES_METADATA_KEY]: { skipReview: true },
      },
      appendSystemPrompt: [],
      tools: [],
      env: {},
      mcpServers: {},
    },
  })) as { appendSystemPrompt: string[] };
  assert.match(
    backupOpen.appendSystemPrompt[0],
    /User explicitly waived review for this task/,
  );

  const backupDirectivesOpen = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: "coord-new-2",
      workspaceId: "wks_main",
      cwd: h.workspaceDir,
      provider: "codex",
      reason: "create",
      purpose: "interactive",
      title: "用户偏好设置",
      background: false,
      labels: {},
      metadata: {
        [TEAM_ENABLED_METADATA_KEY]: true,
        [TEAM_DIRECTIVES_METADATA_KEY]: {
          codeReviewerCount: 1,
          parallelDevelopers: 2,
        },
      },
      appendSystemPrompt: [],
      tools: [],
      env: {},
      mcpServers: {},
    },
  })) as { appendSystemPrompt: string[] };
  assert.match(backupDirectivesOpen.appendSystemPrompt[0], /Code Reviewer #1/);
  assert.doesNotMatch(
    backupDirectivesOpen.appendSystemPrompt[0],
    /Code Reviewer #2/,
  );
  assert.match(
    backupDirectivesOpen.appendSystemPrompt[0],
    /2 parallel Developers[\s\S]*shared `group`/,
  );
  assert.doesNotMatch(
    backupDirectivesOpen.appendSystemPrompt[0],
    /\bwave\b|波次/i,
  );

  // Superseded subagent left visible in place ALSO receives read-only notice on reopen
  const supersededSubOpen = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: "dev-old",
      workspaceId: "wks_main",
      cwd: h.workspaceDir,
      provider: "claude",
      reason: "resume",
      purpose: "interactive",
      title: "Developer: 用户偏好设置",
      background: false,
      labels: {
        "paseo.parent-agent-id": "coord-new",
        [TEAM_ROLE_LABEL_KEY]: "developer",
      },
      metadata: {
        [TEAM_SUBAGENT_METADATA_KEY]: true,
        [TEAM_HANDOFF_TO_METADATA_KEY]: "dev-backup",
      },
      appendSystemPrompt: [],
      tools: [],
      env: {},
      mcpServers: {},
    },
  })) as { appendSystemPrompt: string[] };
  assert.match(supersededSubOpen.appendSystemPrompt[0], /dev-backup/);
});

test("config RPCs, startTeamTaskRpc, and live Paseo graph subscriptions work end-to-end", async (t) => {
  const h = createServerHarness(t);
  const saved = (await h.invokeRpc(saveConfigRpc.name, {
    cwd: h.workspaceDir,
    config: {
      schemaVersion: 5,
      default: "标准",
      teams: { 标准: samplePreset },
      projects: {},
    },
  })) as { effectiveTeamName: string };
  assert.equal(saved.effectiveTeamName, "标准");

  const loaded = (await h.invokeRpc(getConfigBundleRpc.name, {
    cwd: h.workspaceDir,
  })) as { effectiveTeamName: string };
  assert.equal(loaded.effectiveTeamName, "标准");

  h.agentDirectory.set("chat-1", {
    id: "chat-1",
    workspaceId: "wks_1",
    cwd: h.workspaceDir,
    status: "idle",
    provider: "claude",
    model: "claude-opus-5-5",
    title: "测试对话",
    metadata: {},
  });

  await h.invokeRpc(startTeamTaskRpc.name, {
    cwd: h.workspaceDir,
    workspaceId: "wks_1",
    agentId: "chat-1",
    rawArgs: "实现用户偏好设置",
    language: "zh",
  });
  assert.equal(h.sentMessages.length, 1);

  // Verify live subscriptions share ONE daemon agents.list({ subscribe: {} }) stream
  // and push real-time upsert/remove transitions (e.g. Developer running -> idle + Reviewers added)!
  const convEvents: Array<{
    rootAgentId: string;
    tree: { totalAgents: number; runningCount: number } | null;
  }> = [];
  const ac = new AbortController();
  h.rpcs.get(watchConversationGraphSubscription.name)!(
    { agentId: "chat-1", workspaceId: "wks_1", language: "zh" },
    {
      paseo: h.paseo,
      push: async (ev: unknown) => {
        convEvents.push(ev as (typeof convEvents)[number]);
      },
      signal: ac.signal,
    },
  );
  const treeEvents: Array<{
    trees: Array<{
      rootAgentId: string;
      totalAgents: number;
      runningCount: number;
    }>;
  }> = [];
  h.rpcs.get(watchActiveTreesSubscription.name)!(
    { language: "zh" },
    {
      paseo: h.paseo,
      push: async (ev: unknown) => {
        treeEvents.push(ev as (typeof treeEvents)[number]);
      },
      signal: ac.signal,
    },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.getStreamStats().streamListCalls, 1);
  assert.equal(convEvents.length, 1);
  assert.equal(convEvents[0].rootAgentId, "chat-1");
  assert.equal(convEvents[0].tree?.totalAgents, 1);
  assert.equal(treeEvents.length, 1);

  // Live upsert: Developer starts running
  h.emitAgentUpsert({
    id: "dev-live",
    workspaceId: "wks_1",
    cwd: h.workspaceDir,
    status: "running",
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Developer: live task",
    labels: {
      "paseo.parent-agent-id": "chat-1",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    createdAt: "2026-11-28T01:27:00.000Z",
    updatedAt: "2026-11-28T01:27:00.000Z",
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(convEvents.at(-1)?.tree?.totalAgents, 2);
  assert.equal(convEvents.at(-1)?.tree?.runningCount, 1);
  assert.equal(treeEvents.at(-1)?.trees[0].runningCount, 1);

  // Live upsert: Developer finishes idle AND Code Reviewer spawns idle -> both views update immediately
  h.emitAgentUpsert({
    id: "dev-live",
    workspaceId: "wks_1",
    cwd: h.workspaceDir,
    status: "idle",
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Developer: live task",
    labels: {
      "paseo.parent-agent-id": "chat-1",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    createdAt: "2026-11-28T01:27:00.000Z",
    updatedAt: "2026-11-28T01:42:00.000Z",
  });
  h.emitAgentUpsert({
    id: "rev-live",
    workspaceId: "wks_1",
    cwd: h.workspaceDir,
    status: "idle",
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Review #1",
    labels: {
      "paseo.parent-agent-id": "chat-1",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
    },
    createdAt: "2026-11-28T01:37:00.000Z",
    updatedAt: "2026-11-28T01:43:00.000Z",
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(convEvents.at(-1)?.tree?.totalAgents, 3);
  assert.equal(convEvents.at(-1)?.tree?.runningCount, 0);
  assert.equal(treeEvents.at(-1)?.trees[0].totalAgents, 3);
  assert.equal(treeEvents.at(-1)?.trees[0].runningCount, 0);

  // Live remove drops subagent cleanly
  h.emitAgentRemove("rev-live");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(convEvents.at(-1)?.tree?.totalAgents, 2);

  // Self-healing refresh: if a newly created Team chat is NOT yet in the cached hub map
  // (e.g. missed event during mobile/relay reconnect), subscribing with its agentId
  // triggers a targeted refresh and delivers the live tree instead of a false empty screen.
  h.agentDirectory.set("late-team-root", {
    id: "late-team-root",
    workspaceId: "wks_late",
    cwd: h.workspaceDir,
    status: "idle",
    provider: "claude",
    model: "claude-opus-5-5",
    title: "新创建的移动端团队会话",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    createdAt: "2026-11-28T09:32:58.000Z",
    updatedAt: "2026-11-28T09:33:00.000Z",
  });
  const lateEvents: Array<{
    rootAgentId: string | null;
    tree: { totalAgents: number; title: string } | null;
  }> = [];
  h.rpcs.get(watchConversationGraphSubscription.name)!(
    { agentId: "late-team-root", workspaceId: "wks_late", language: "zh" },
    {
      paseo: h.paseo,
      signal: ac.signal,
      push: async (ev: unknown) => {
        lateEvents.push(
          ev as {
            rootAgentId: string | null;
            tree: { totalAgents: number; title: string } | null;
          },
        );
      },
    },
  );
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(lateEvents.at(-1)?.rootAgentId, "late-team-root");
  assert.equal(lateEvents.at(-1)?.tree?.title, "新创建的移动端团队会话");

  // Aborting all subscribers releases the shared daemon subscription cleanly
  ac.abort();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.getStreamStats().streamReleased, 1);
});

test("Team subagents are auto-denied stray Paseo management tools and trigger coordinator alerts if stalled on manual approval", async (t) => {
  const h = createServerHarness(t, { permissionNotifyDelayMs: 20 });

  assert.equal(isSubagentBlockedPaseoTool("mcp_paseo_list_agents"), true);
  assert.equal(isSubagentBlockedPaseoTool("mcp__paseo__create_agent"), true);
  assert.equal(isSubagentBlockedPaseoTool("mcp__paseo__archive_agent"), true);
  assert.equal(isSubagentBlockedPaseoTool("bash"), false);

  // 1. Stray Paseo management tool from subagent -> immediate auto-deny, zero stall
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "sub-rev-2",
      parentAgentId: "coord-main",
      title: "Plan Reviewer #2",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-sub-list",
      kind: "tool",
      toolName: "mcp_paseo_list_agents",
      actions: [{ id: "deny-once", behavior: "deny" }],
    },
  });
  assert.deepEqual(h.permissionResponses.at(-1), {
    agentId: "sub-rev-2",
    requestId: "perm-sub-list",
    behavior: "deny",
  });

  // 2. Claude Team subagents also get disallowedTools at creation time
  const claudeSubCreate = (await h.invokeHook("agent.create.before", {
    request: {
      config: { provider: "claude", title: "Plan Reviewer #1" },
      metadata: {
        [TEAM_SUBAGENT_METADATA_KEY]: true,
        [TEAM_DISPATCHED_METADATA_KEY]: true,
      },
    },
  })) as { config: { providerOptions: { disallowedTools: string[] } } };
  assert.ok(
    claudeSubCreate.config.providerOptions.disallowedTools.includes(
      "mcp__paseo__list_agents",
    ),
  );
  assert.ok(
    claudeSubCreate.config.providerOptions.disallowedTools.includes(
      "mcp__paseo__create_agent",
    ),
  );

  // 3. Manual approval stall -> coordinator receives a single alert after delay
  h.agentDirectory.set("coord-main", {
    id: "coord-main",
    provider: "antigravity",
    title: "撮合延迟落库",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  });
  h.agentDirectory.set("sub-stuck", {
    id: "sub-stuck",
    parentAgentId: "coord-main",
    provider: "antigravity",
    title: "Plan Reviewer #2",
    status: "awaiting_permission",
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "plan-reviewer",
      "paseo.parent-agent-id": "coord-main",
    },
    pendingPermissions: [{ id: "perm-bash-1" }],
    metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "sub-stuck",
      parentAgentId: "coord-main",
      title: "Plan Reviewer #2",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-bash-1",
      kind: "tool",
      toolName: "bash",
      actions: [{ id: "allow-once", behavior: "allow" }],
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].agentId, "coord-main");
  assert.match(h.sentMessages[0].text, /\[Team Subagent Awaiting Approval\]/);
  assert.equal(h.sentMessages[0].options.sourceAgentId, "sub-stuck");
  assert.equal(h.sentMessages[0].options.activeTurnBehavior, "steer");
  assert.match(h.sentMessages[0].text, /sub-stuck/);
  assert.match(h.sentMessages[0].text, /bash/);

  // 4. Duplicate hook fire for same requestId does not spam coordinator
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "sub-stuck",
      parentAgentId: "coord-main",
      title: "Plan Reviewer #2",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-bash-1",
      kind: "tool",
      toolName: "bash",
      actions: [{ id: "allow-once", behavior: "allow" }],
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.sentMessages.length, 1);

  // 5. Subagent that clears approval before the grace period sends ZERO alerts
  h.agentDirectory.set("sub-fast", {
    id: "sub-fast",
    parentAgentId: "coord-main",
    provider: "antigravity",
    title: "Developer",
    status: "running",
    pendingPermissions: [],
    labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
    metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "sub-fast",
      parentAgentId: "coord-main",
      title: "Developer",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-bash-2",
      kind: "tool",
      toolName: "bash",
      actions: [{ id: "allow-once", behavior: "allow" }],
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.sentMessages.length, 1);
});

test("subagent question events route to active coordinator and scoped respond_to_permission auto-allows ONLY pending subagent questions", async (t) => {
  const h = createServerHarness(t);

  h.agentDirectory.set("coord-q", {
    id: "coord-q",
    workspaceId: "wks_q",
    parentAgentId: null,
    provider: "antigravity",
    title: "延迟口径对齐",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  h.agentDirectory.set("dev-q", {
    id: "dev-q",
    workspaceId: "wks_q",
    parentAgentId: "coord-q",
    provider: "codex",
    title: "Developer",
    status: "running",
    labels: {
      "paseo.parent-agent-id": "coord-q",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    pendingPermissions: [
      {
        id: "perm-q-1",
        kind: "question",
        name: "request_user_input_async",
      },
      {
        id: "perm-tool-1",
        kind: "tool",
        name: "shell",
      },
    ],
  });

  // 1. Subagent raises question -> active coordinator receives provider-adapted formal answer notice
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "dev-q",
      parentAgentId: "coord-q",
      provider: "codex",
      title: "Developer",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-q-1",
      kind: "question",
      name: "request_user_input_async",
      input: {
        questions: [{ header: "Question 1", title: "Pick delay model" }],
      },
    },
  });
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].agentId, "coord-q");
  assert.match(h.sentMessages[0].text, /\[Team Subagent Question\]/);
  assert.equal(h.sentMessages[0].options.sourceAgentId, "dev-q");
  assert.equal(h.sentMessages[0].options.activeTurnBehavior, "steer");
  assert.match(h.sentMessages[0].text, /perm-q-1/);
  assert.match(h.sentMessages[0].text, /mcp_paseo_paseo_team_answer/);
  assert.match(h.sentMessages[0].text, /answers: \["<answer for question 1>"/);

  // 2. Duplicate question hook firing is deduped
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "dev-q",
      parentAgentId: "coord-q",
      provider: "codex",
      title: "Developer",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-q-1",
      kind: "question",
      name: "request_user_input_async",
      input: {
        questions: [{ header: "Question 1", title: "Pick delay model" }],
      },
    },
  });
  assert.equal(h.sentMessages.length, 1);

  // 3. Active coordinator calling respond_to_permission for its own subagent's pending QUESTION -> auto-allowed!
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-q",
      parentAgentId: null,
      provider: "antigravity",
      title: "延迟口径对齐",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "coord-perm-1",
      kind: "tool",
      toolName: "mcp_paseo_respond_to_permission",
      input: { agentId: "dev-q", requestId: "perm-q-1" },
      actions: [{ id: "allow-1", behavior: "allow" }],
    },
  });
  assert.equal(h.permissionResponses.length, 1);
  assert.equal(h.permissionResponses[0].behavior, "allow");

  // 4. Active coordinator calling respond_to_permission for a TOOL permission -> NOT auto-allowed!
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-q",
      parentAgentId: null,
      provider: "antigravity",
      title: "延迟口径对齐",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "coord-perm-2",
      kind: "tool",
      toolName: "mcp_paseo_respond_to_permission",
      input: { agentId: "dev-q", requestId: "perm-tool-1" },
      actions: [{ id: "allow-2", behavior: "allow" }],
    },
  });
  assert.equal(h.permissionResponses.length, 1);

  // 5. After handoff, new questions route ONLY to the new active coordinator
  h.agentDirectory.set("coord-q-next", {
    id: "coord-q-next",
    workspaceId: "wks_q",
    parentAgentId: null,
    provider: "codex",
    title: "延迟口径对齐",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  (h.agentDirectory.get("coord-q")!.metadata as Record<string, unknown>)[
    TEAM_HANDOFF_TO_METADATA_KEY
  ] = "coord-q-next";
  (
    h.agentDirectory.get("dev-q")!.pendingPermissions as Array<
      Record<string, unknown>
    >
  ).push({
    id: "perm-q-2",
    kind: "question",
    name: "request_user_input_async",
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "dev-q",
      parentAgentId: "coord-q",
      provider: "codex",
      title: "Developer",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-q-2",
      kind: "question",
      name: "request_user_input_async",
      input: { questions: [{ header: "Question 2", title: "Confirm format" }] },
    },
  });
  assert.equal(h.sentMessages.length, 2);
  assert.equal(h.sentMessages[1].agentId, "coord-q-next");
  assert.match(h.sentMessages[1].text, /mcp__paseo__paseo_team_answer/);

  // 5b. Registered `paseo_team_answer` tool closes post-handoff Codex async question
  //     cleanly using ordered `answers` without dynamic keys, while auto-allowing on coordinator
  //     and denying on subagents.
  const openedNext = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: "coord-q-next",
      workspaceId: "wks_q",
      cwd: h.workspaceDir,
      provider: "codex",
      title: "延迟口径对齐",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      tools: [],
      appendSystemPrompt: [],
    },
  })) as {
    tools: Array<{
      name: string;
      execute: (
        args: Record<string, unknown>,
        ctx: Record<string, unknown>,
      ) => Promise<{ text?: string; isError?: boolean }>;
    }>;
  };
  const answerTool = openedNext.tools.find(
    (tool) => tool.name === "paseo_team_answer",
  );
  assert.ok(answerTool);
  (
    h.agentDirectory.get("dev-q")!.pendingPermissions as Array<
      Record<string, unknown>
    >
  ).push({
    id: "perm-q-3",
    provider: "codex",
    name: "request_user_input_async",
    kind: "question",
    input: {
      questions: [
        {
          id: "0",
          header: "Question 1",
          question: "Keep baseline tests untouched?",
        },
      ],
    },
  });
  const beforeToolAnswer = h.permissionResponses.length;
  const answerOut = await answerTool.execute(
    {
      agentId: "dev-q",
      requestId: "perm-q-3",
      answers: ["Keep baseline untouched"],
    },
    {
      paseo: h.paseo,
      agent: h.agentDirectory.get("coord-q-next"),
    },
  );
  assert.equal(answerOut.isError, undefined);
  assert.equal(h.permissionResponses.length, beforeToolAnswer + 1);
  assert.equal(h.permissionResponses[beforeToolAnswer].agentId, "dev-q");
  assert.equal(h.permissionResponses[beforeToolAnswer].requestId, "perm-q-3");
  assert.deepEqual(
    (
      h.permissionResponses[beforeToolAnswer] as {
        updatedInput?: unknown;
      }
    ).updatedInput,
    {
      answers: {
        "0": "Keep baseline untouched",
        "Question 1": "Keep baseline untouched",
      },
    },
  );

  // 6. Antigravity lazy `call_mcp_tool` wrapper unwraps cleanly for auto-allow,
  //    native dispatch deny, `paseo_team_answer`, and legacy scoped `respond_to_permission`.
  assert.equal(
    extractToolName({
      name: "call_mcp_tool",
      input: { ServerName: "paseo", ToolName: "paseo_team_dispatch" },
    }),
    "mcp_paseo_paseo_team_dispatch",
  );
  assert.equal(
    extractToolName({
      name: "call_mcp_tool",
      input: { ServerName: "paseo", ToolName: "paseo_team_answer" },
    }),
    "mcp_paseo_paseo_team_answer",
  );
  const prevPerms = h.permissionResponses.length;
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-q-next",
      parentAgentId: null,
      provider: "antigravity",
      title: "延迟口径对齐",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "coord-lazy-dispatch",
      kind: "tool",
      name: "call_mcp_tool",
      input: {
        ServerName: "paseo",
        ToolName: "paseo_team_dispatch",
        Arguments: { role: "code-reviewer", prompt: "review" },
      },
      actions: [{ id: "allow", behavior: "allow" }],
    },
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-q-next",
      parentAgentId: null,
      provider: "antigravity",
      title: "延迟口径对齐",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "coord-lazy-team-answer",
      kind: "tool",
      name: "call_mcp_tool",
      input: {
        ServerName: "paseo",
        ToolName: "paseo_team_answer",
        Arguments: {
          agentId: "dev-q",
          requestId: "perm-q-2",
          answers: ["Yes"],
        },
      },
      actions: [{ id: "allow", behavior: "allow" }],
    },
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-q-next",
      parentAgentId: null,
      provider: "antigravity",
      title: "延迟口径对齐",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "coord-lazy-answer-q",
      kind: "tool",
      name: "call_mcp_tool",
      input: {
        ServerName: "paseo",
        ToolName: "respond_to_permission",
        Arguments: { agentId: "dev-q", requestId: "perm-q-2" },
      },
      actions: [{ id: "allow", behavior: "allow" }],
    },
  });
  assert.equal(h.permissionResponses.length, prevPerms + 3);
  assert.equal(h.permissionResponses[prevPerms].behavior, "allow");
  assert.equal(h.permissionResponses[prevPerms + 1].behavior, "allow");
  assert.equal(h.permissionResponses[prevPerms + 2].behavior, "allow");

  // 6b. Team subagent calling `paseo_team_answer` via lazy MCP wrapper is auto-denied.
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "dev-q",
      parentAgentId: "coord-q",
      provider: "antigravity",
      title: "Developer",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "sub-lazy-team-answer",
      kind: "tool",
      name: "call_mcp_tool",
      input: {
        ServerName: "paseo",
        ToolName: "paseo_team_answer",
        Arguments: {
          agentId: "dev-q",
          requestId: "perm-q-2",
          answers: ["Yes"],
        },
      },
      actions: [{ id: "deny", behavior: "deny" }],
    },
  });
  assert.equal(h.permissionResponses.at(-1)?.requestId, "sub-lazy-team-answer");
  assert.equal(h.permissionResponses.at(-1)?.behavior, "deny");

  // 7. Fresh coordinator relay RPC sends lossless checklist request and blocks
  //    subagent dispatches while the checklist turn is in progress.
  const relayRes = (await h.invokeRpc(relayCoordinatorRpc.name, {
    agentId: "coord-q-next",
    language: "zh",
  })) as { fromAgentId: string; status: string };
  assert.equal(relayRes.fromAgentId, "coord-q-next");
  assert.equal(relayRes.status, "started");
  assert.match(
    h.sentMessages.at(-1)?.text ?? "",
    /\[Team Fresh Coordinator Handoff Request\]/,
  );

  const beforeDeny = h.permissionResponses.length;
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "coord-q-next",
      parentAgentId: null,
      provider: "antigravity",
      title: "延迟口径对齐",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    request: {
      id: "coord-relay-block-dispatch",
      kind: "tool",
      name: "call_mcp_tool",
      input: {
        ServerName: "paseo",
        ToolName: "paseo_team_dispatch",
        Arguments: { role: "developer", prompt: "should not dispatch" },
      },
      actions: [{ id: "deny", behavior: "deny" }],
    },
  });
  assert.equal(h.permissionResponses.length, beforeDeny + 1);
  assert.equal(h.permissionResponses[beforeDeny].behavior, "deny");
});

test("config RPC revisions reject a stale editor and each open gets the current guide once", async (t) => {
  const h = createServerHarness(t);
  const cwd = h.workspaceDir;
  const load = async () =>
    (await h.invokeRpc(getConfigBundleRpc.name, { cwd })) as {
      revision: string;
    };
  const initial = await load();
  const save = async (expectedRevision: string, focus: string) =>
    (await h.invokeRpc(saveConfigRpc.name, {
      cwd,
      expectedRevision,
      config: {
        schemaVersion: 5,
        default: "A",
        projects: {},
        teams: {
          A: { ...samplePreset, coordinatorFocus: focus },
          B: { ...samplePreset, coordinatorFocus: "alternative" },
        },
      },
    })) as { revision: string };
  const first = await save(initial.revision, "alpha");
  assert.match(first.revision, /^[a-f0-9]{64}$/);
  assert.equal((await load()).revision, first.revision);
  const open = async (appendSystemPrompt: string[], teamOverride = "A") => {
    const result = (await h.invokeHook("agent.open.before", {
      request: {
        agentId: "coord",
        cwd,
        workspaceId: "work",
        provider: "claude",
        purpose: "interactive",
        reason: "resume",
        title: "Review",
        labels: {},
        metadata: {
          [TEAM_ENABLED_METADATA_KEY]: true,
          [TEAM_DIRECTIVES_METADATA_KEY]: { teamOverride },
        },
        appendSystemPrompt,
        tools: [],
      },
    })) as { appendSystemPrompt: string[] };
    return result.appendSystemPrompt;
  };
  const [guide] = await open([]);
  assert.match(guide, /### User Role Instructions[\s\S]*alpha/);
  const external = guide + "\nexternal";
  const updated = await save(first.revision, "second");
  await assert.rejects(save(first.revision, "stale"), /changed/);
  assert.equal((await load()).revision, updated.revision);
  const reopened = await open([external]);
  assert.deepEqual(reopened, [external, guide.replace("alpha", "second")]);
  assert.deepEqual(await open(reopened), reopened);
  const switched = await open([external], "B");
  assert.equal(switched.length, 2);
  assert.equal(switched[0], external);
  assert.match(
    switched[1],
    /Active Preset: `B`[\s\S]*### User Role Instructions[\s\S]*alternative/,
  );
  assert.doesNotMatch(switched[1], /second|alpha/);
});

test("setConversationPresetRpc switches preset with zero turns and Fresh coordinator relay inherits the new teamOverride", async (t) => {
  const h = createServerHarness(t);
  const cwd = h.workspaceDir;

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: {
      Standard: samplePreset,
      Astra63: {
        developer: { model: "codex/gpt-6.2-astra", thinking: "high" },
        expert: { model: "claude/claude-opus-5-5", thinking: "high" },
        codeReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
        coordinatorFocus: "Astra preset focus",
      },
    },
  });

  h.agentDirectory.set("coord-pin", {
    id: "coord-pin",
    workspaceId: "wks_pin",
    cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "auto",
    thinkingOptionId: "xhigh",
    title: "核心重构任务",
    status: "idle",
    labels: {},
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_DIRECTIVES_METADATA_KEY]: {
        requireReview: true,
        codeReviewerCount: 2,
      },
    },
  });

  // 1. Switch conversation preset via RPC: 0 messages sent, other directives preserved
  const setRes = (await h.invokeRpc(setConversationPresetRpc.name, {
    agentId: "coord-pin",
    cwd,
    preset: "Astra63",
    language: "zh",
  })) as {
    agentId: string;
    effectiveTeamName: string;
    overrideTeamName: string | null;
    unsetRoles: string[];
  };
  assert.deepEqual(setRes, {
    agentId: "coord-pin",
    effectiveTeamName: "Astra63",
    overrideTeamName: "Astra63",
    unsetRoles: [],
  });
  assert.equal(h.sentMessages.length, 0);
  assert.deepEqual(
    (h.agentDirectory.get("coord-pin")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    {
      requireReview: true,
      codeReviewerCount: 2,
      teamOverride: "Astra63",
    },
  );

  // 2. Trigger Fresh Coordinator relay; once checklist completes, new coordinator inherits Astra63
  const relayRes = (await h.invokeRpc(relayCoordinatorRpc.name, {
    agentId: "coord-pin",
    language: "zh",
  })) as { fromAgentId: string; status: string };
  assert.equal(relayRes.status, "started");
  assert.equal(h.sentMessages.length, 1);

  h.timelines.set("coord-pin", [
    { item: { type: "user_message", text: h.sentMessages[0].text } },
    {
      item: {
        type: "assistant_message",
        text: "1. 目标：继续核心重构。\n2. 状态：已切换至 Astra63 预设。",
      },
    },
  ]);

  await h.invokeHook("agent.turn.after", {
    agent: h.agentDirectory.get("coord-pin")!,
    turnId: "turn-fresh-checklist",
    outcome: { kind: "completed" },
  });

  assert.equal(h.createdAgents.length, 1);
  const freshAgentId = h.createdAgents[0].id;
  const freshMeta = h.agentDirectory.get(freshAgentId)!.metadata as Record<
    string,
    unknown
  >;
  assert.deepEqual(freshMeta[TEAM_DIRECTIVES_METADATA_KEY], {
    requireReview: true,
    codeReviewerCount: 2,
    teamOverride: "Astra63",
  });

  // 3. New coordinator's agent.open.before resolves Astra63 automatically
  const openRes = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: freshAgentId,
      cwd,
      workspaceId: "wks_pin",
      provider: "antigravity",
      purpose: "interactive",
      reason: "create",
      title: "核心重构任务 (新主控)",
      labels: {},
      metadata: freshMeta,
      appendSystemPrompt: [],
      tools: [],
    },
  })) as { appendSystemPrompt: string[] };
  assert.match(openRes.appendSystemPrompt[0], /Active Preset: `Astra63`/);
  assert.match(openRes.appendSystemPrompt[0], /Astra preset focus/);
  assert.match(openRes.appendSystemPrompt[0], /codex\/gpt-6\.2-astra/);

  // 4. Superseded old coordinator is now blocked from changing preset
  await assert.rejects(
    async () => {
      await h.invokeRpc(setConversationPresetRpc.name, {
        agentId: "coord-pin",
        cwd,
        preset: "Standard",
        language: "zh",
      });
    },
    new RegExp(`已交接给 ${freshAgentId}`),
  );
});

test("registered dispatch crosses into a background workspace, reports back, appears in the DAG and reuses the same session", async (t) => {
  const h = createServerHarness(t);
  saveConfig({
    schemaVersion: 5,
    default: "test",
    teams: { test: samplePreset },
    projects: {},
  });
  const coord = {
    id: "coord",
    workspaceId: "main",
    cwd: h.workspaceDir,
    provider: "claude",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  h.agentDirectory.set(coord.id, coord);
  const remoteDir = path.join(h.workspaceDir, "remote");
  mkdirSync(remoteDir);
  h.backgroundWorkspaces.add("remote");
  const opened = (await h.invokeHook("agent.open.before", {
    request: {
      ...coord,
      agentId: coord.id,
      reason: "create",
      purpose: "interactive",
    },
  })) as { tools: AgentToolDefinition[] };
  const tool = opened.tools.find((t) => t.name === "paseo_team_dispatch")!;
  // Use the installed SDK's workspace handle, parent encoding and agent sends.
  const created: Record<string, unknown>[] = [];
  const api = createPaseoApi({
    getLastServerInfoMessage: () => ({ serverId: "offline" }),
    findWorkspace: async (id: string) => ({
      id,
      projectId: "project",
      workspaceDirectory: id === "main" ? h.workspaceDir : remoteDir,
      background: h.backgroundWorkspaces.has(id),
    }),
    createAgent: async (input: {
      workspaceId: string;
      config: { cwd: string; provider: string; title: string };
      labels: Record<string, string>;
      metadata: Record<string, unknown>;
    }) => {
      created.push(input);
      const agent = {
        id: "remote-dev",
        workspaceId: input.workspaceId,
        ...input.config,
        labels: input.labels,
        metadata: input.metadata,
        status: "idle",
        background: false,
        parentAgentId: input.labels["paseo.parent-agent-id"],
      };
      h.agentDirectory.set(agent.id, agent);
      return agent;
    },
  } as never);
  t.after(() => api.dispose());
  const paseo = {
    ...h.paseo,
    workspaces: api.workspaces,
    agents: { ...h.paseo.agents, ref: h.sdk.agents.ref },
  };
  const dispatch = (agentId?: string) =>
    tool.execute(
      tool.input.parse({
        role: "developer",
        workspaceId: "remote",
        agentId,
        prompt: agentId ? "revise" : "implement",
      }),
      { agent: coord, paseo } as never,
    );
  const result = await dispatch();
  assert.notEqual(result.isError, true, result.text);
  assert.equal(created[0].callerAgentId, "coord");
  assert.equal(created[0].workspaceId, "remote");
  const child = h.agentDirectory.get("remote-dev")!;
  assert.equal(child.cwd, remoteDir);
  assert.equal(child.parentAgentId, "coord");
  const roleOpen = (await h.invokeHook("agent.open.before", {
    request: {
      ...child,
      agentId: child.id,
      reason: "create",
      purpose: "interactive",
    },
  })) as { tools: AgentToolDefinition[]; appendSystemPrompt: string[] };
  assert.deepEqual(roleOpen.tools, []);
  assert.match(roleOpen.appendSystemPrompt[0], /Developer Guide/);
  h.agentDirectory.set("daemon", { ...child, id: "daemon", background: true });
  h.agentDirectory.set("unrelated", {
    id: "unrelated",
    workspaceId: "remote",
    parentAgentId: "coord",
    status: "running",
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const events: ConversationGraphPayloadDto[] = [];
  h.rpcs.get(watchConversationGraphSubscription.name)!(
    { agentId: coord.id, workspaceId: "main" },
    {
      paseo: h.paseo,
      signal: controller.signal,
      push: async (event) => {
        events.push(event as ConversationGraphPayloadDto);
      },
    },
  );
  await new Promise((r) => setImmediate(r));
  const tree = events[0]?.tree;
  assert.equal(tree?.totalAgents, 2);
  assert.equal(tree.layers[1].nodes[0].agentId, child.id);
  assert.equal(tree.layers[1].nodes[0].workspaceId, "remote");
  h.timelines.set("remote-dev", [
    { item: { type: "assistant_message", text: "remote work complete" } },
  ]);
  await h.invokeHook("agent.turn.after", {
    agent: child,
    turnId: "dev-turn",
    outcome: { kind: "completed" },
  });
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].agentId, "coord");
  assert.match(h.sentMessages[0].text, /Developer|developer/);
  assert.match(h.sentMessages[0].text, /remote work complete/);
  assert.doesNotMatch(h.sentMessages[0].text, /unrelated/);
  const followUp = await dispatch("remote-dev");
  assert.notEqual(followUp.isError, true, followUp.text);
  assert.equal(created.length, 1);
  assert.equal(h.sentMessages[1].agentId, "remote-dev");
  assert.equal(h.sentMessages[1].text, "revise");
  assert.equal(h.sentMessages[1].options.sourceAgentId, "coord");
});

test("history RPC shares scans and overlays live changes without subscribing to archives", async (t) => {
  const h = createServerHarness(t);
  const agent = {
    id: "team",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  h.agentDirectory.set("team", agent);
  h.agentDirectory.set("old", {
    ...agent,
    id: "old",
    archivedAt: "2026-12-10T12:00:00Z",
  });
  const ac = new AbortController();
  t.after(() => ac.abort());
  const initial = new Promise<void>((resolve) => {
    h.rpcs.get(watchActiveTreesSubscription.name)!(
      {},
      { paseo: h.paseo, signal: ac.signal, push: async () => resolve() },
    );
  });
  await initial;
  assert.equal(h.listRequests.length, 1);
  assert.equal(
    JSON.stringify(h.listRequests).includes("includeArchived"),
    false,
  );
  const fetchPage = async () =>
    HistoryTreesPageSchema.parse(
      await h.invokeRpc(listHistoryTreesRpc.name, {}),
    );
  const [a, b] = await Promise.all([fetchPage(), fetchPage()]);
  assert.deepEqual(a, b);
  assert.equal(a.totalCount, 2);
  assert.ok(a.trees.some((tree) => tree.archived));
  assert.deepEqual(h.listRequests[1], {
    filter: { includeArchived: true },
    includeBackground: true,
    page: { limit: 200 },
    sort: [{ key: "updated_at", direction: "desc" }],
  });
  h.emitAgentUpsert({ ...agent, status: "running" });
  assert.deepEqual(
    (await fetchPage()).trees.map((tree) => tree.rootAgentId),
    ["old"],
  );
  assert.equal(h.listRequests.length, 2);
});

test("post-compaction coordinator reload re-injects Team protocol, tool signatures, and active subagent state via agent.open.before", async (t) => {
  const h = createServerHarness(t);
  const cwd = h.workspaceDir;

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: { Standard: samplePreset },
    coordinatorAutoCompactTokens: 300_000,
  });

  h.agentDirectory.set("coord-compact", {
    id: "coord-compact",
    workspaceId: "wks_compact",
    cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Long team session",
    labels: {},
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 400,
      contextWindowUsedTokens: 320_000,
      contextWindowMaxTokens: 1_048_576,
    },
  });
  h.agentDirectory.set("dev-live-1", {
    id: "dev-live-1",
    parentAgentId: "coord-compact",
    workspaceId: "wks_wt_9",
    cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Developer (engine)",
    labels: {
      "paseo.parent-agent-id": "coord-compact",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });

  for (let i = 0; i < 15; i++) {
    const id = `old-${i}`;
    h.agentDirectory.set(id, {
      ...h.agentDirectory.get("dev-live-1"),
      id,
      updatedAt: new Date(i * 1000).toISOString(),
      status: i === 0 ? "running" : i === 14 ? "closed" : "idle",
    });
  }

  // 1. Coordinator exceeds 300k -> plugin sends `/compact`
  await h.invokeHook("agent.turn.after", {
    agent: {
      id: "coord-compact",
      workspaceId: "wks_compact",
      parentAgentId: null,
      provider: "antigravity",
      cwd,
      title: "Long team session",
      background: false,
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    turnId: "t1",
    outcome: { kind: "completed" },
  });
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].text, "/compact");

  // 2. `/compact` turn completes -> agent.open.before receives the fresh guide + post-compact active subagent note
  h.agentDirectory.get("coord-compact")!.lastUsage = {
    outputTokens: 0,
    contextWindowUsedTokens: 320_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await h.invokeHook("agent.turn.after", {
    agent: {
      id: "coord-compact",
      workspaceId: "wks_compact",
      parentAgentId: null,
      provider: "antigravity",
      cwd,
      title: "Long team session",
      background: false,
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    turnId: "t-compact",
    outcome: { kind: "completed" },
  });

  const reopened = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: "coord-compact",
      cwd,
      workspaceId: "wks_compact",
      provider: "antigravity",
      purpose: "interactive",
      reason: "resume",
      title: "Long team session",
      labels: {},
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      appendSystemPrompt: [],
      tools: [],
    },
  })) as { appendSystemPrompt: string[]; tools: Array<{ name: string }> };

  assert.equal(reopened.tools.length, 3);
  assert.ok(
    reopened.appendSystemPrompt.some((p) =>
      p.includes("# Paseo Team Mode Protocol"),
    ),
  );
  const refresh = reopened.appendSystemPrompt.find((p) =>
    p.includes("[Team Post-Compact Context Refresh]"),
  );
  assert.ok(refresh, "Expected post-compact refresh block on session reopen");
  assert.match(refresh, /`dev-live-1`.*workspaceId=`wks_wt_9`/);
  assert.match(refresh, /mcp_paseo_paseo_team_dispatch/);
  assert.equal(refresh.match(/\| status=/g)?.length, 12);
  assert.match(refresh, /3 additional subagents omitted/);
  assert.match(refresh, /`old-0`.*status=running/);
  assert.match(refresh, /`old-13`/);
  assert.doesNotMatch(refresh, /`old-(1|2|3|14)`|status=closed/);
});

for (const scenario of [
  "failure",
  "failure after open",
  "no open",
  "injected",
  "zero output",
] as const) {
  test(`post-compact callback after a coordinator follow-up with ${scenario}`, async (t) => {
    let reloads = 0;
    let injected = false;
    const h = createServerHarness(t, {
      async reload() {
        reloads++;
        if (scenario !== "no open" && scenario !== "failure")
          injected = await open();
        if (scenario.startsWith("failure"))
          throw new Error("ACP session does not expose model configuration");
      },
    });
    saveConfig({
      schemaVersion: 5,
      default: "Standard",
      projects: {},
      teams: { Standard: samplePreset },
      coordinatorAutoCompactTokens: 300_000,
    });
    const coord = {
      id: "coord",
      workspaceId: "ws",
      cwd: h.workspaceDir,
      parentAgentId: null,
      provider: "antigravity",
      title: "Coordinator",
      background: false,
      status: "idle",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      lastUsage: {
        outputTokens: 90,
        contextWindowUsedTokens: 320_000,
        contextWindowMaxTokens: 1_048_576,
      },
    };
    const child = {
      ...coord,
      id: "ops",
      title: "DevOps",
      parentAgentId: coord.id,
      labels: { [TEAM_ROLE_LABEL_KEY]: "devops" },
      metadata: {
        [TEAM_SUBAGENT_METADATA_KEY]: true,
        [TEAM_DISPATCHED_METADATA_KEY]: true,
      },
      lastUsage: {
        contextWindowUsedTokens: 65000,
        contextWindowMaxTokens: 100000,
      },
    };
    h.agentDirectory.set(coord.id, coord);
    h.agentDirectory.set(child.id, child);
    const open = async (
      reason: "refresh" | "resume" = "refresh",
    ): Promise<boolean> => {
      const result = (await h.invokeHook("agent.open.before", {
        request: {
          ...coord,
          agentId: coord.id,
          purpose: "interactive",
          reason,
          labels: {},
          appendSystemPrompt: [],
          tools: [],
        },
      })) as { appendSystemPrompt: string[] };
      return result.appendSystemPrompt.some((p) =>
        p.startsWith("[Team Post-Compact Context Refresh]"),
      );
    };
    const finish = (
      { lastUsage: _usage, ...agent }: typeof coord | typeof child,
      turnId: string,
    ) =>
      h.invokeHook("agent.turn.after", {
        agent,
        turnId,
        outcome: { kind: "completed" },
      });
    await finish(coord, "long");
    assert.equal(h.sentMessages[0]?.text, "/compact");
    coord.lastUsage.outputTokens = 0;
    await finish(coord, "compact");
    assert.equal(reloads, 1);
    assert.equal(injected, scenario !== "failure" && scenario !== "no open");
    if (scenario === "failure after open") {
      assert.equal(
        await open("resume"),
        true,
        "the follow-up session needs the note consumed by the failed launch",
      );
      assert.equal(
        await open("resume"),
        false,
        "the restored note is one-shot",
      );
    }
    coord.lastUsage.contextWindowUsedTokens = 10_000;
    coord.lastUsage.outputTokens = scenario === "zero output" ? 0 : 50;
    await finish(coord, "user-follow-up");
    await finish(child, "first");
    const callback = h.sentMessages[1].text;
    assert.match(callback, /\[Team Subagent Result\]/);
    assert.match(
      callback,
      /High context usage: 65% .*fresh session.*periodic check/,
    );
    assert.equal(
      callback.startsWith("[Team Post-Compact Context Refresh]"),
      scenario !== "injected",
    );
    assert.equal(
      await open(),
      false,
      "successful callback retires both channels",
    );
    await finish(child, "second");
    assert.match(h.sentMessages[2].text, /^\[Team Subagent Result\]/);
  });
}
