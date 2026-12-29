import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPaseoApi } from "@getpaseo/client";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { offlineClient, type SentMessage } from "./offline-client.ts";
import contribute, {
  extractPermissionNoticeDetails,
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
  DAEMON_PERMISSIONS,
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
  TEAM_LAUNCH_MODE_METADATA_KEY,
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
    origin?: { sessionId?: string };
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
  opts?: {
    permissionNotifyDelayMs?: number;
    questionNotifyDelaysMs?: readonly number[];
    startupRecoveryDelayMs?: number;
    exposeServerPaseo?: boolean;
    supportsPermissionDecisionHook?: boolean;
    configRoot?: string;
    reload?: () => Promise<void>;
    onPermissionResponse?: () => void;
  },
) {
  const onPermissionResponse = opts?.onPermissionResponse;
  const ownsBaseDir = !opts?.configRoot;
  const baseDir =
    opts?.configRoot ??
    mkdtempSync(path.join(os.tmpdir(), "paseo-team-v7-int-"));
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
  const permissionMessages: Array<{
    agentId: string;
    requestId: string;
    message: string;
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
            response?: {
              behavior?: string;
              message?: string;
              updatedInput?: unknown;
            };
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
            if (opts.response?.message !== undefined) {
              permissionMessages.push({
                agentId,
                requestId: opts.requestId,
                message: opts.response.message,
              });
            }
            const existing = agentDirectory.get(agentId);
            if (existing && Array.isArray(existing.pendingPermissions)) {
              existing.pendingPermissions = existing.pendingPermissions.filter(
                (p) => (p as { id?: string })?.id !== opts.requestId,
              );
            }
            onPermissionResponse?.();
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
    ...(opts?.exposeServerPaseo ? { paseo: paseoMock } : {}),
    ...(opts?.supportsPermissionDecisionHook
      ? { registerAccessAuthenticator: () => () => {} }
      : {}),
    handle(def: { name: string }, handler: RpcHandler) {
      rpcs.set(def.name, handler);
    },
    addHook(name: string, handler: HookHandler) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  };

  const dispose = contribute(serverMock as never, {
    ...opts,
    questionNotifyDelaysMs: opts?.questionNotifyDelaysMs ?? [0, 5, 10],
  });
  t.after(() => {
    dispose();
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    if (ownsBaseDir) {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  const waitForCondition = async (
    predicate: () => boolean,
    timeoutMs = 500,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  const controller = new AbortController();
  return {
    baseDir,
    workspaceDir,
    hooks,
    rpcs,
    sentMessages,
    timelines,
    createdAgents,
    permissionResponses,
    permissionMessages,
    agentDirectory,
    backgroundWorkspaces,
    sdk,
    paseo: paseoMock,
    listRequests,
    waitForCondition,
    dispose,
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
    "agent.permission.after",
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
  assert.match(
    revOut.appendSystemPrompt[0],
    /Presume APPROVE & independent review/i,
  );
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
  await h.waitForCondition(() => h.sentMessages.length >= 1);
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
  await new Promise((r) => setTimeout(r, 25));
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
  await h.waitForCondition(() => h.sentMessages.length >= 2);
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

test("permission stall alert extracts redacted description and command/path summary from refreshed pendingPermissions", async (t) => {
  const h = createServerHarness(t, { permissionNotifyDelayMs: 15 });

  h.agentDirectory.set("coord-perm", {
    id: "coord-perm",
    provider: "claude",
    title: "Deploy check",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  });
  h.agentDirectory.set("sub-perm", {
    id: "sub-perm",
    parentAgentId: "coord-perm",
    provider: "claude",
    title: "DevOps (staging)",
    status: "awaiting_permission",
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "devops",
      "paseo.parent-agent-id": "coord-perm",
    },
    pendingPermissions: [
      {
        id: "perm-hook-1",
        kind: "tool",
        name: "Bash",
        description:
          "Local security hook blocked destructive flag with Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload123",
        input: {
          command:
            "OPENAI_API_KEY=sk-proj-abc1234567890123456 rm -rf /tmp/staging-cache && curl https://ops:superpass@staging.internal/health?token=tok12345",
        },
      },
    ],
    metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
  });

  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "sub-perm",
      parentAgentId: "coord-perm",
      title: "",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-hook-1",
      kind: "tool",
      toolName: "Bash",
      actions: [{ id: "allow-once", behavior: "allow" }],
    },
  });

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.sentMessages.length, 1);
  const text = h.sentMessages[0].text;
  assert.match(text, /\[Team Subagent Awaiting Approval\]/);
  assert.match(text, /\(devops · DevOps \(staging\)\)/);
  assert.match(text, /blocked on tool `Bash`/);
  assert.match(text, /- Reason: Local security hook blocked destructive flag/);
  assert.match(text, /- Input: command: .*rm -rf \/tmp\/staging-cache/);
  assert.match(text, /\[REDACTED\]/);
  assert.doesNotMatch(text, /secretpayload123/);
  assert.doesNotMatch(text, /sk-proj-abc1234567890123456/);
  assert.doesNotMatch(text, /superpass/);
  assert.doesNotMatch(text, /tok12345/);

  // Direct check for file_path extraction and sensitive key redaction
  const pathDetails = extractPermissionNoticeDetails({
    request: {
      toolName: "Write",
      description: "Write outside workspace",
      input: { file_path: "/etc/nginx/conf.d/app.conf" },
    },
    toolName: "Write",
  });
  assert.equal(pathDetails.description, "Write outside workspace");
  assert.equal(pathDetails.inputSummary, "path: /etc/nginx/conf.d/app.conf");

  const secretKeyDetails = extractPermissionNoticeDetails({
    request: {
      toolName: "CustomTool",
      input: { apiKey: "raw-secret-value", host: "db.internal" },
    },
    toolName: "CustomTool",
  });
  assert.equal(
    secretKeyDetails.inputSummary,
    "apiKey: [REDACTED], host: db.internal",
  );

  // B8: array command redaction pre-join + full redaction before truncation
  const arrayCmdDetails = extractPermissionNoticeDetails({
    request: {
      toolName: "exec",
      input: {
        command: [
          "deployctl",
          "--api-key",
          "array_secret_xyz",
          "-u",
          "ops:array_pass_999",
          "--token=inline_tok_777",
        ],
      },
    },
    toolName: "exec",
  });
  assert.match(
    arrayCmdDetails.inputSummary ?? "",
    /command: deployctl --api-key \[REDACTED\] -u ops:\[REDACTED\] --token=\[REDACTED\]/,
  );
  assert.doesNotMatch(
    arrayCmdDetails.inputSummary ?? "",
    /array_secret_xyz|array_pass_999|inline_tok_777/,
  );

  // B9: delayed timer for resolved perm-A must NOT fire when subagent is now awaiting a different perm-B!
  h.agentDirectory.set("sub-perm-b9", {
    id: "sub-perm-b9",
    parentAgentId: "coord-perm",
    provider: "claude",
    title: "Developer",
    status: "awaiting_permission",
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "developer",
      "paseo.parent-agent-id": "coord-perm",
    },
    pendingPermissions: [
      {
        id: "perm-A",
        kind: "tool",
        name: "Bash",
        description: "Old command A",
        input: { command: "echo old-A" },
      },
    ],
    metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "sub-perm-b9",
      parentAgentId: "coord-perm",
      title: "Developer",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "perm-A",
      kind: "tool",
      toolName: "Bash",
      description: "Old command A",
      input: { command: "echo old-A" },
      actions: [{ id: "allow-once", behavior: "allow" }],
    },
  });
  // Before perm-A's timer fires, perm-A resolves and perm-B becomes pending (status stays awaiting_permission!)
  h.agentDirectory.get("sub-perm-b9")!.pendingPermissions = [
    {
      id: "perm-B",
      kind: "tool",
      name: "Bash",
      description: "New command B",
      input: { command: "echo new-B" },
    },
  ];
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(
    h.sentMessages.length,
    1,
    "resolved perm-A must NOT trigger stale alert while perm-B is pending",
  );

  // A5: question notice falls back cleanly when childSnap.title is empty string ""
  h.agentDirectory.set("sub-q-empty-title", {
    id: "sub-q-empty-title",
    parentAgentId: "coord-perm",
    provider: "codex",
    title: "",
    status: "idle",
    labels: { "paseo.parent-agent-id": "coord-perm" },
    pendingPermissions: [
      {
        id: "q-empty-title",
        kind: "question",
        name: "request_user_input_async",
      },
    ],
    metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
  });
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: "sub-q-empty-title",
      parentAgentId: "coord-perm",
      title: "DevOps (prod)",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    request: {
      id: "q-empty-title",
      kind: "question",
      name: "request_user_input_async",
      input: { questions: [{ id: "0", header: "Q1", question: "Proceed?" }] },
    },
  });
  await h.waitForCondition(() => h.sentMessages.length >= 2);
  assert.equal(h.sentMessages.length, 2);
  assert.match(h.sentMessages[1].text, /\(devops · DevOps \(prod\)\)/);
});

test("an async question answered during the same turn preserves the final report exactly once", async (t) => {
  let finishBeforeConfirmation: (() => void) | undefined;
  const h = createServerHarness(t, {
    onPermissionResponse: () => finishBeforeConfirmation?.(),
  });
  const coord = {
    id: "coord",
    workspaceId: "wks",
    cwd: h.workspaceDir,
    title: "Coordinator",
    provider: "antigravity",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  h.agentDirectory.set(coord.id, coord);
  const opened = (await h.invokeHook("agent.open.before", {
    request: {
      ...coord,
      agentId: coord.id,
      purpose: "interactive",
      reason: "create",
      labels: {},
      appendSystemPrompt: [],
      tools: [],
    },
  })) as { tools: AgentToolDefinition[] };
  const answer = opened.tools.find(
    (tool) => tool.name === "paseo_team_answer",
  )!;

  for (const route of ["coordinator", "ui", "fast-coordinator", "fast-ui"]) {
    const agent = {
      id: `ops-${route}`,
      parentAgentId: coord.id,
      workspaceId: coord.workspaceId,
      cwd: h.workspaceDir,
      title: "DevOps",
      provider: "codex",
      background: false,
      metadata: {
        [TEAM_SUBAGENT_METADATA_KEY]: true,
        [TEAM_DISPATCHED_METADATA_KEY]: true,
      },
    };
    const turnId = `${route}-turn`;
    const request = {
      id: `${route}-question`,
      kind: "question",
      name: "request_user_input_async",
      input: {
        questions: [{ id: "0", header: "Confirm", question: "Proceed?" }],
      },
    };
    const live = {
      ...agent,
      status: "running",
      activeTurn: { turnId },
      pendingPermissions: [request],
    };
    h.agentDirectory.set(agent.id, live);
    await h.invokeHook("agent.turn.before", { agent, turnId });
    await h.invokeHook("agent.permission.before", { agent, request });
    const before = h.sentMessages.length;
    const finish = () =>
      h.agentDirectory.set(agent.id, {
        ...live,
        status: "idle",
        activeTurn: null,
      });
    if (route.endsWith("coordinator")) {
      finishBeforeConfirmation =
        route === "fast-coordinator" ? finish : undefined;
      const result = await answer.execute(
        { agentId: agent.id, requestId: request.id, answers: ["Yes"] },
        { paseo: h.paseo, agent: coord } as never,
      );
      assert.equal(result.isError, undefined);
    } else {
      live.pendingPermissions = [];
    }
    const resolved = {
      agent,
      requestId: request.id,
      resolution: { behavior: "allow" },
    };
    const resolution = h.invokeHook("agent.permission.after", resolved);
    if (route !== "fast-ui") await resolution;
    assert.equal(h.sentMessages.length, before);
    finish();
    const text = `Final acceptance failed via ${route}`;
    const report = { turnId, item: { type: "assistant_message", text } };
    h.timelines.set(agent.id, [report]);
    const ended = { agent, turnId, outcome: { kind: "completed" } };
    await Promise.all([resolution, h.invokeHook("agent.turn.after", ended)]);
    await h.invokeHook("agent.permission.after", resolved);
    await h.invokeHook("agent.turn.after", ended);
    const replies = h.sentMessages.slice(before);
    assert.equal(replies.length, 1, route);
    assert.equal(replies[0].agentId, coord.id);
    assert.ok(replies[0].text.includes(text));
  }
});

test("integration: Assignment Quiescence + Roster Hash sync work smoothly end-to-end across hooks and tools", async (t) => {
  const h = createServerHarness(t);
  const cwd = h.workspaceDir;

  const preset1 = {
    developer: { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
    expert: { model: "claude/claude-opus-5-5", thinking: "high" },
    codeReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
    ],
    separatePlanReviewers: false,
    planReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
    ],
  };
  const preset2 = {
    developer: { model: "codex/gpt-6.2-astra", thinking: "high" },
    expert: { model: "claude/claude-opus-5-5", thinking: "high" },
    codeReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "codex/gpt-6.2-astra", thinking: "high" },
    ],
    separatePlanReviewers: false,
    planReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "codex/gpt-6.2-astra", thinking: "high" },
    ],
  };

  saveConfig({
    schemaVersion: 5,
    default: "Preset1",
    projects: {},
    teams: { Preset1: preset1, Preset2: preset2 },
  });

  const coord = {
    id: "coord-e2e",
    workspaceId: "wks_e2e",
    cwd,
    provider: "claude",
    title: "End-to-end audit fixes",
    status: "idle",
    labels: {},
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  h.agentDirectory.set(coord.id, coord);

  // 1. agent.open.before injects Preset1 guide and records lastSeenRoster = Preset1
  const openRes = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: coord.id,
      workspaceId: "wks_e2e",
      cwd,
      provider: "claude",
      purpose: "interactive",
      reason: "create",
      title: coord.title,
      labels: {},
      metadata: coord.metadata,
      appendSystemPrompt: [],
      tools: [],
    },
  })) as {
    appendSystemPrompt: string[];
    tools: Array<{
      name: string;
      execute: (
        args: Record<string, unknown>,
        ctx: Record<string, unknown>,
      ) => Promise<{ text?: string; isError?: boolean }>;
    }>;
  };
  assert.match(openRes.appendSystemPrompt[0], /Active Preset: `Preset1`/);
  const dispatchTool = openRes.tools.find(
    (x) => x.name === "paseo_team_dispatch",
  )!;
  const answerTool = openRes.tools.find((x) => x.name === "paseo_team_answer")!;

  // 2. Global default changes to Preset2 while coordinator is unpinned
  saveConfig({
    schemaVersion: 5,
    default: "Preset2",
    projects: {},
    teams: { Preset1: preset1, Preset2: preset2 },
  });

  // Coordinator dispatches reviewer slot=2 -> smoothly uses latest Preset2 model and surfaces [Team Roster Updated]!
  const driftedOk = await dispatchTool.execute(
    {
      role: "code-reviewer",
      slot: 2,
      group: "rev-round-1",
      prompt: "Review PR",
    },
    { paseo: h.paseo, agent: coord },
  );
  assert.notEqual(driftedOk.isError, true);
  assert.match(driftedOk.text ?? "", /\[Team Roster Updated\]/);
  assert.match(driftedOk.text ?? "", /`Preset1` -> `Preset2`/);
  assert.equal(h.createdAgents.length, 1);
  const rev2Id = h.createdAgents[0].id;
  // Set parentAgentId on created mock entry as Paseo daemon does
  h.agentDirectory.get(rev2Id)!.parentAgentId = coord.id;

  // 3. Codex subagent raises async question -> Turn 0 finishes -> suppressed -> coordinator answers via paseo_team_answer -> Turn 1 delivered!
  h.agentDirectory.get(rev2Id)!.status = "idle";
  h.agentDirectory.get(rev2Id)!.pendingPermissions = [
    {
      id: "q-e2e-1",
      kind: "question",
      provider: "codex",
      name: "request_user_input_async",
      input: {
        questions: [
          { id: "0", header: "Question 1", question: "Include perf check?" },
        ],
      },
    },
  ];
  h.timelines.set(rev2Id, [
    { item: { type: "assistant_message", text: "BLOCKED waiting on q-e2e-1" } },
  ]);

  await h.invokeHook("agent.turn.after", {
    agent: {
      id: rev2Id,
      workspaceId: "wks_e2e",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "",
      background: false,
      metadata: h.agentDirectory.get(rev2Id)!.metadata,
    },
    turnId: "rev2-t0",
    outcome: { kind: "completed" },
  });
  const resultMsgs = () =>
    h.sentMessages.filter((m) => !m.text.includes("[Team Subagent Question]"));
  assert.equal(
    resultMsgs().length,
    0,
    "Turn 0 with pending question must be suppressed",
  );
  assert.equal(
    h.sentMessages.length,
    1,
    "unnotified question self-heals on deferred turn",
  );
  assert.match(h.sentMessages[0].text, /q-e2e-1/);

  // Coordinator answers via paseo_team_answer -> closes card
  const ansRes = await answerTool.execute(
    {
      agentId: rev2Id,
      requestId: "q-e2e-1",
      answers: ["Yes, include perf check"],
    },
    { paseo: h.paseo, agent: coord },
  );
  assert.equal(ansRes.isError, undefined);

  // Turn 1 starts and completes cleanly (with empty event.agent.title to also test fallback!)
  await h.invokeHook("agent.turn.before", {
    agent: { id: rev2Id },
  });
  h.agentDirectory.get(rev2Id)!.status = "idle";
  h.timelines.set(rev2Id, [
    {
      item: {
        type: "assistant_message",
        text: "Final review complete.\nVerdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await h.invokeHook("agent.turn.after", {
    agent: {
      id: rev2Id,
      workspaceId: "wks_e2e",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "",
      background: false,
      metadata: h.agentDirectory.get(rev2Id)!.metadata,
    },
    turnId: "rev2-t1",
    outcome: { kind: "completed" },
  });
  assert.equal(resultMsgs().length, 1);
  assert.match(resultMsgs()[0].text, /Code Reviewer #2/);
  assert.match(resultMsgs()[0].text, /Final review complete/);
  assert.doesNotMatch(resultMsgs()[0].text, /BLOCKED waiting on q-e2e-1/);

  // 4. Parallel batch + `paseo_team_answer` allow evicts stale buffered Turn 0 synchronously,
  //    and `paseo_team_answer` deny flushes waiting sibling cleanly without hanging!
  const devA = await dispatchTool.execute(
    {
      role: "developer",
      group: "par-ans-1",
      title: "Developer A",
      prompt: "Build A",
    },
    { paseo: h.paseo, agent: coord },
  );
  const devB = await dispatchTool.execute(
    {
      role: "developer",
      group: "par-ans-1",
      title: "Developer B",
      prompt: "Build B",
    },
    { paseo: h.paseo, agent: coord },
  );
  assert.notEqual(devA.isError, true);
  assert.notEqual(devB.isError, true);
  const devAId = h.createdAgents[1].id;
  const devBId = h.createdAgents[2].id;
  h.agentDirectory.get(devAId)!.parentAgentId = coord.id;
  h.agentDirectory.get(devBId)!.parentAgentId = coord.id;
  h.agentDirectory.get(devAId)!.status = "idle";
  h.agentDirectory.get(devBId)!.status = "running";
  h.timelines.set(devAId, [
    { item: { type: "assistant_message", text: "OBSOLETE_DEV_A_TURN_0" } },
  ]);

  // devA buffers Turn 0 while devB is still running
  await h.invokeHook("agent.turn.after", {
    agent: {
      id: devAId,
      workspaceId: "wks_e2e",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "Developer A",
      background: false,
      metadata: h.agentDirectory.get(devAId)!.metadata,
    },
    turnId: "deva-t0",
    outcome: { kind: "completed" },
  });
  assert.equal(resultMsgs().length, 1, "devA Turn 0 buffered while devB runs");

  // Question card appears on devA -> coordinator answers with allow -> evicts devA's buffered Turn 0!
  h.agentDirectory.get(devAId)!.pendingPermissions = [
    {
      id: "q-deva-allow",
      kind: "question",
      provider: "codex",
      name: "request_user_input_async",
      input: { questions: [{ id: "0", header: "Q1", question: "Continue?" }] },
    },
  ];
  const allowDevA = await answerTool.execute(
    { agentId: devAId, requestId: "q-deva-allow", answers: ["Yes"] },
    { paseo: h.paseo, agent: coord },
  );
  assert.equal(allowDevA.isError, undefined);

  // devA runs Turn 1 while devB finishes -> devB buffers waiting on devA Turn 1
  await h.invokeHook("agent.turn.before", { agent: { id: devAId } });
  h.agentDirectory.get(devAId)!.status = "running";
  h.agentDirectory.get(devBId)!.status = "idle";
  h.timelines.set(devBId, [
    { item: { type: "assistant_message", text: "DEV_B_DONE" } },
  ]);
  await h.invokeHook("agent.turn.after", {
    agent: {
      id: devBId,
      workspaceId: "wks_e2e",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "Developer B",
      background: false,
      metadata: h.agentDirectory.get(devBId)!.metadata,
    },
    turnId: "devb-t0",
    outcome: { kind: "completed" },
  });
  assert.equal(
    resultMsgs().length,
    1,
    "devB waits for devA Turn 1 after stale devA Turn 0 was evicted",
  );

  // devA Turn 1 completes -> flushed together with devB, zero obsolete Turn 0!
  h.agentDirectory.get(devAId)!.status = "idle";
  h.timelines.set(devAId, [
    { item: { type: "assistant_message", text: "DEV_A_TURN_1_DONE" } },
  ]);
  await h.invokeHook("agent.turn.after", {
    agent: {
      id: devAId,
      workspaceId: "wks_e2e",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "Developer A",
      background: false,
      metadata: h.agentDirectory.get(devAId)!.metadata,
    },
    turnId: "deva-t1",
    outcome: { kind: "completed" },
  });
  assert.equal(resultMsgs().length, 2);
  assert.match(resultMsgs()[1].text, /DEV_B_DONE/);
  assert.match(resultMsgs()[1].text, /DEV_A_TURN_1_DONE/);
  assert.doesNotMatch(resultMsgs()[1].text, /OBSOLETE_DEV_A_TURN_0/);

  // 5. Kickoff RPC seeds lastSeenRoster -> preset switch -> next callback prepends [Team Roster Updated]
  const coordKick = {
    id: "coord-kick-sync",
    workspaceId: "wks_e2e",
    cwd,
    provider: "claude",
    title: "Kickoff roster sync",
    status: "idle",
    labels: {},
    metadata: {},
  };
  h.agentDirectory.set(coordKick.id, coordKick);
  await h.invokeRpc(startTeamTaskRpc.name, {
    cwd,
    workspaceId: "wks_e2e",
    agentId: coordKick.id,
    rawArgs: "Ship feature X",
    language: "en",
  });
  const afterKickSent = h.sentMessages.length;
  // Switch global default back to Preset1 while coordKick is unpinned
  saveConfig({
    schemaVersion: 5,
    default: "Preset1",
    projects: {},
    teams: { Preset1: preset1, Preset2: preset2 },
  });
  h.agentDirectory.set("kick-child", {
    id: "kick-child",
    workspaceId: "wks_e2e",
    parentAgentId: coordKick.id,
    provider: "codex",
    cwd,
    title: "Developer",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": coordKick.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });
  h.timelines.set("kick-child", [
    { item: { type: "assistant_message", text: "Feature X implemented." } },
  ]);
  await h.invokeHook("agent.turn.after", {
    agent: {
      id: "kick-child",
      workspaceId: "wks_e2e",
      parentAgentId: coordKick.id,
      provider: "codex",
      cwd,
      title: "Developer",
      background: false,
      metadata: h.agentDirectory.get("kick-child")!.metadata,
    },
    turnId: "kc-1",
    outcome: { kind: "completed" },
  });
  assert.equal(h.sentMessages.length, afterKickSent + 1);
  assert.match(
    h.sentMessages.at(-1)!.text,
    /^\[Team Roster Updated\][\s\S]*`Preset2` -> `Preset1`[\s\S]*\[Team Subagent Result\]/,
  );

  // 6. B6 end-to-end: brand-new chat with title `use preset Preset2` (no persisted directives)
  //    stays locked to Preset2 across agent.open.before AND first paseo_team_dispatch without false drift!
  const coordTitlePreset = {
    id: "coord-title-preset",
    workspaceId: "wks_e2e",
    cwd,
    provider: "claude",
    title: "/paseo-team use preset Preset2, harden webhook",
    status: "idle",
    labels: {},
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  h.agentDirectory.set(coordTitlePreset.id, coordTitlePreset);
  const titleOpen = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: coordTitlePreset.id,
      workspaceId: "wks_e2e",
      cwd,
      provider: "claude",
      purpose: "interactive",
      reason: "create",
      title: coordTitlePreset.title,
      labels: {},
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      appendSystemPrompt: [],
      tools: [],
    },
  })) as { appendSystemPrompt: string[] };
  assert.match(titleOpen.appendSystemPrompt[0], /Active Preset: `Preset2`/);
  // Simulate dispatch BEFORE metadata write arrives (using original metadata without directives)
  const titleDispatch = await dispatchTool.execute(
    { role: "code-reviewer", slot: 2, prompt: "Review webhook" },
    {
      paseo: h.paseo,
      agent: {
        ...coordTitlePreset,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    },
  );
  assert.notEqual(
    titleDispatch.isError,
    true,
    "title preset Preset2 must not spuriously drift to default Preset1",
  );
  assert.doesNotMatch(titleDispatch.text ?? "", /\[Team Roster Updated\]/);
  assert.match(titleDispatch.text ?? "", /codex\/gpt-6\.2-astra/);

  // 7. B1 end-to-end: UI deny via `agent.permission.after` delivers staged Turn 0 cleanly!
  const uiDenySubId = "sub-ui-deny-e2e";
  h.agentDirectory.set(uiDenySubId, {
    id: uiDenySubId,
    workspaceId: "wks_e2e",
    parentAgentId: coord.id,
    provider: "codex",
    cwd,
    title: "DevOps (UI deny)",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
    pendingPermissions: [
      {
        id: "q-ui-deny-e2e",
        kind: "question",
        name: "request_user_input_async",
      },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });
  h.timelines.set(uiDenySubId, [
    { item: { type: "assistant_message", text: "UI_DENY_STAGED_TURN_0" } },
  ]);
  const uiDenyHookAgent = {
    id: uiDenySubId,
    workspaceId: "wks_e2e",
    parentAgentId: coord.id,
    provider: "codex",
    cwd,
    title: "DevOps (UI deny)",
    background: false,
    metadata: h.agentDirectory.get(uiDenySubId)!.metadata,
  };
  const beforeUiDenyResults = resultMsgs().length;
  await h.invokeHook("agent.turn.after", {
    agent: uiDenyHookAgent,
    turnId: "uideny-t0",
    outcome: { kind: "completed" },
  });
  assert.equal(resultMsgs().length, beforeUiDenyResults);
  assert.match(
    h.sentMessages.at(-1)?.text ?? "",
    /\[Team Subagent Question\][\s\S]*q-ui-deny-e2e/,
  );

  h.agentDirectory.get(uiDenySubId)!.pendingPermissions = [];
  await h.invokeHook("agent.permission.after", {
    agent: uiDenyHookAgent,
    requestId: "q-ui-deny-e2e",
    resolution: { behavior: "deny" },
  });
  assert.equal(resultMsgs().length, beforeUiDenyResults + 1);
  assert.match(resultMsgs().at(-1)!.text, /UI_DENY_STAGED_TURN_0/);
});

test("integration Domain A7 & C2 & C3: plan stall alerts & defer/deny lifecycle, cancellable permission watches with exact id + secondary refresh, and answer(deny) text sync", async (t) => {
  const h = createServerHarness(t, { permissionNotifyDelayMs: 25 });
  const cwd = h.workspaceDir;

  const coord = {
    id: "coord-r2-int",
    workspaceId: "wks_r2_int",
    cwd,
    provider: "claude",
    title: "R2 integration",
    status: "idle",
    labels: {},
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  h.agentDirectory.set(coord.id, coord);

  // --- C2a: id-less pendingPermissions entry MUST NOT falsely match req-A ---
  const subC2a = {
    id: "sub-c2a",
    workspaceId: "wks_r2_int",
    parentAgentId: coord.id,
    cwd,
    provider: "codex",
    title: "Developer (C2a)",
    status: "awaiting_permission",
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    pendingPermissions: [{ name: "Bash" }], // no `id` field, req-A absent!
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  h.agentDirectory.set(subC2a.id, subC2a);
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: subC2a.id,
      workspaceId: "wks_r2_int",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "Developer (C2a)",
      metadata: subC2a.metadata,
    },
    request: {
      id: "req-A-missing",
      kind: "tool",
      toolName: "Bash",
      input: { command: "echo hi" },
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    h.sentMessages.length,
    0,
    "id-less pendingPermissions item MUST NOT trigger alert for missing req-A",
  );

  // --- C2b Scenario alpha & beta: timer fires and suspends on coord.refresh() await ---
  let releaseCoordRefresh!: () => void;
  let coordRefreshGate: Promise<void> | null = null;
  let coordRefreshStarted!: () => void;
  // The production watch uses an unref'ed timer. Keep the test alive until
  // the watch reaches refresh, and fail explicitly if it never does.
  function waitForCoordRefresh() {
    return new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(
        () =>
          reject(new Error("Permission watch never refreshed the coordinator")),
        2000,
      );
      coordRefreshStarted = () => {
        clearTimeout(deadline);
        resolve();
      };
    });
  }

  const baseRef = h.paseo.agents.ref.bind(h.paseo.agents);
  h.paseo.agents.ref = ((id: string) => {
    const inner = baseRef(id);
    return {
      ...inner,
      async refresh() {
        if (id === coord.id && coordRefreshGate) {
          coordRefreshStarted();
          await coordRefreshGate;
        }
        return inner.refresh();
      },
    };
  }) as typeof h.paseo.agents.ref;

  // Scenario alpha: permission.after(req-alpha) arrives while watch is suspended in await -> ZERO alert!
  const subAlpha = {
    id: "sub-alpha",
    workspaceId: "wks_r2_int",
    parentAgentId: coord.id,
    cwd,
    provider: "codex",
    title: "Developer (alpha)",
    status: "awaiting_permission",
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    pendingPermissions: [
      {
        id: "req-alpha",
        kind: "tool",
        name: "Bash",
        input: { command: "rm -rf /tmp/x" },
      },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  h.agentDirectory.set(subAlpha.id, subAlpha);
  coordRefreshGate = new Promise<void>((r) => {
    releaseCoordRefresh = r;
  });
  const alphaStarted = waitForCoordRefresh();
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: subAlpha.id,
      workspaceId: "wks_r2_int",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "Developer (alpha)",
      metadata: subAlpha.metadata,
    },
    request: {
      id: "req-alpha",
      kind: "tool",
      toolName: "Bash",
      input: { command: "rm -rf /tmp/x" },
    },
  });
  await alphaStarted;
  // Cancel watch via agent.permission.after while timer async body is mid-await!
  // Release coordRefreshGate right after invoking so permission.after's own
  // resolveTreeKey(coord.refresh) completes cleanly without deadlocking.
  const alphaAfterPromise = h.invokeHook("agent.permission.after", {
    agent: {
      id: subAlpha.id,
      workspaceId: "wks_r2_int",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "Developer (alpha)",
      background: false,
      metadata: subAlpha.metadata,
    },
    requestId: "req-alpha",
    resolution: { behavior: "allow" },
  });
  releaseCoordRefresh();
  coordRefreshGate = null;
  await alphaAfterPromise;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    h.sentMessages.length,
    0,
    "cancelled watch mid-await MUST NOT emit stale alert",
  );

  // Scenario beta: snapshot swaps req-beta-A -> req-beta-B during await (no permission.after yet) ->
  // secondary exact-match refresh blocks stale req-beta-A!
  const subBeta = {
    id: "sub-beta",
    workspaceId: "wks_r2_int",
    parentAgentId: coord.id,
    cwd,
    provider: "codex",
    title: "Developer (beta)",
    status: "awaiting_permission",
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    pendingPermissions: [
      {
        id: "req-beta-A",
        kind: "tool",
        name: "Bash",
        input: { command: "echo A" },
      },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  h.agentDirectory.set(subBeta.id, subBeta);
  coordRefreshGate = new Promise<void>((r) => {
    releaseCoordRefresh = r;
  });
  const betaStarted = waitForCoordRefresh();
  await h.invokeHook("agent.permission.before", {
    agent: {
      id: subBeta.id,
      workspaceId: "wks_r2_int",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "Developer (beta)",
      metadata: subBeta.metadata,
    },
    request: {
      id: "req-beta-A",
      kind: "tool",
      toolName: "Bash",
      input: { command: "echo A" },
    },
  });
  await betaStarted;
  // Swap pending permission to req-beta-B before releasing coord refresh (no permission.after yet!)
  subBeta.pendingPermissions = [
    {
      id: "req-beta-B",
      kind: "tool",
      name: "Bash",
      input: { command: "echo B" },
    },
  ];
  releaseCoordRefresh();
  coordRefreshGate = null;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    h.sentMessages.length,
    0,
    "secondary snapshot verification MUST block stale req-beta-A when switched to req-beta-B",
  );

  // --- A7 end-to-end: Codex `kind: "plan"` triggers permission stall alert AND defers/delivers Turn 0 ---
  const subPlan = {
    id: "sub-plan-e2e",
    workspaceId: "wks_r2_int",
    parentAgentId: coord.id,
    cwd,
    provider: "codex",
    title: "Developer (Plan)",
    status: "idle",
    activeTurn: null,
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    pendingPermissions: [
      {
        id: "plan-e2e-1",
        kind: "plan",
        description: "Approve schema migration plan",
      },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  h.agentDirectory.set(subPlan.id, subPlan);
  h.timelines.set(subPlan.id, [
    { item: { type: "assistant_message", text: "PLAN_E2E_DEFERRED_T0" } },
  ]);
  const planHookAgent = {
    id: subPlan.id,
    workspaceId: "wks_r2_int",
    parentAgentId: coord.id,
    provider: "codex",
    cwd,
    title: "Developer (Plan)",
    background: false,
    metadata: subPlan.metadata,
  };
  await h.invokeHook("agent.permission.before", {
    agent: planHookAgent,
    request: {
      id: "plan-e2e-1",
      kind: "plan",
      description: "Approve schema migration plan",
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.sentMessages.length, 1, "plan card fires stall alert");
  assert.match(h.sentMessages[0].text, /\[Team Subagent Awaiting Approval\]/);
  assert.match(h.sentMessages[0].text, /Approve schema migration plan/);

  // Turn 0 ends while plan card is still pending -> MUST defer (not drop, not send yet!)
  await h.invokeHook("agent.turn.after", {
    agent: planHookAgent,
    turnId: "plan-e2e-t0",
    outcome: { kind: "completed" },
  });
  assert.equal(h.sentMessages.length, 1);

  // User denies plan card -> Turn 0 recovers and delivers!
  subPlan.pendingPermissions = [];
  await h.invokeHook("agent.permission.after", {
    agent: planHookAgent,
    requestId: "plan-e2e-1",
    resolution: { behavior: "deny" },
  });
  assert.equal(h.sentMessages.length, 2);
  assert.match(h.sentMessages[1].text, /PLAN_E2E_DEFERRED_T0/);

  // --- C3 end-to-end: paseo_team_answer(deny) on deferred Turn 0 delivers report AND returns synchronized text ---
  const openRes = (await h.invokeHook("agent.open.before", {
    request: {
      agentId: coord.id,
      workspaceId: "wks_r2_int",
      cwd,
      provider: "claude",
      purpose: "interactive",
      reason: "create",
      title: coord.title,
      labels: {},
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      appendSystemPrompt: [],
      tools: [],
    },
  })) as {
    tools: Array<{
      name: string;
      execute: (
        args: Record<string, unknown>,
        ctx: unknown,
      ) => Promise<{
        text?: string;
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      }>;
    }>;
  };
  const answerTool = openRes.tools.find(
    (tool) => tool.name === "paseo_team_answer",
  )!;
  const subC3 = {
    id: "sub-c3-e2e",
    workspaceId: "wks_r2_int",
    parentAgentId: coord.id,
    cwd,
    provider: "codex",
    title: "DevOps (C3 deny)",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
    pendingPermissions: [
      {
        id: "q-c3-e2e",
        kind: "question",
        provider: "codex",
        name: "request_user_input_async",
        input: {
          questions: [{ id: "0", header: "Confirm", question: "Run?" }],
        },
      },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  h.agentDirectory.set(subC3.id, subC3);
  h.timelines.set(subC3.id, [
    { item: { type: "assistant_message", text: "C3_DEFERRED_TURN_0_BODY" } },
  ]);
  const resultMsgsC3 = () =>
    h.sentMessages.filter((m) => !m.text.includes("[Team Subagent Question]"));
  const beforeC3Results = resultMsgsC3().length;
  await h.invokeHook("agent.turn.after", {
    agent: {
      id: subC3.id,
      workspaceId: "wks_r2_int",
      parentAgentId: coord.id,
      provider: "codex",
      cwd,
      title: "DevOps (C3 deny)",
      background: false,
      metadata: subC3.metadata,
    },
    turnId: "c3-e2e-t0",
    outcome: { kind: "completed" },
  });
  assert.equal(
    resultMsgsC3().length,
    beforeC3Results,
    "deferred while question pending",
  );
  assert.match(
    h.sentMessages.at(-1)?.text ?? "",
    /\[Team Subagent Question\][\s\S]*q-c3-e2e/,
  );

  const c3DenyRes = await answerTool.execute(
    { agentId: subC3.id, requestId: "q-c3-e2e", behavior: "deny" },
    { paseo: h.paseo, agent: coord },
  );
  assert.equal(c3DenyRes.isError, undefined);
  assert.match(
    c3DenyRes.text ?? "",
    /completed turn report is queued for delivery; end your turn now and wait for `\[Team Subagent Result\]`/,
  );
  assert.doesNotMatch(c3DenyRes.text ?? "", /paseo_team_dispatch/);
  assert.equal(c3DenyRes.structuredContent?.pendingTurnReport, true);
  assert.equal(resultMsgsC3().length, beforeC3Results + 1);
  assert.match(resultMsgsC3().at(-1)!.text, /C3_DEFERRED_TURN_0_BODY/);
});

test("Paseo 0.23 blocking agent.permission.before delivers post-registration questions, ignores resolved cards, survives fast turn.after, self-heals on reload, and returns native decisions", async (t) => {
  const sharedRoot = mkdtempSync(
    path.join(os.tmpdir(), "paseo-team-023-timing-"),
  );
  t.after(() => rmSync(sharedRoot, { recursive: true, force: true }));

  const h = createServerHarness(t, {
    configRoot: sharedRoot,
    questionNotifyDelaysMs: [5, 15, 30],
    startupRecoveryDelayMs: 5,
    exposeServerPaseo: true,
    supportsPermissionDecisionHook: true,
  });

  const coord = {
    id: "coord-023",
    workspaceId: "wks_023",
    cwd: h.workspaceDir,
    provider: "antigravity",
    title: "Paseo 0.23 Timing",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  h.agentDirectory.set(coord.id, coord);

  // 1. Exact Paseo 0.23.0 order: agent.permission.before runs BEFORE request enters pendingPermissions!
  const dev1 = {
    id: "dev-023-1",
    workspaceId: "wks_023",
    parentAgentId: coord.id,
    cwd: h.workspaceDir,
    provider: "codex",
    title: "Developer (0.23 timing)",
    status: "running",
    activeTurn: { turnId: "turn-023-1" },
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    pendingPermissions: [] as Array<Record<string, unknown>>,
  };
  h.agentDirectory.set(dev1.id, dev1);

  const q1 = {
    id: "perm-023-q1",
    kind: "question",
    provider: "codex",
    name: "request_user_input_async",
    input: {
      questions: [
        { id: "0", header: "Question 1", question: "Allow temp git repo?" },
      ],
    },
  };
  const q1Decision = await h.invokeHook("agent.permission.before", {
    agent: dev1,
    request: q1,
  });
  assert.equal(q1Decision, undefined, "questions must pass through");
  // Daemon registers the pending permission only AFTER agent.permission.before returns!
  dev1.pendingPermissions.push(q1);

  await h.waitForCondition(() => h.sentMessages.length >= 1);
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].agentId, coord.id);
  assert.match(h.sentMessages[0].text, /\[Team Subagent Question\]/);
  assert.match(h.sentMessages[0].text, /perm-023-q1/);
  assert.match(h.sentMessages[0].text, /Allow temp git repo\?/);

  // 2. Question never registered (e.g., sibling plugin resolved it) -> zero phantom notices
  const qPhantom = {
    id: "perm-023-phantom",
    kind: "question",
    provider: "codex",
    name: "request_user_input_async",
    input: {
      questions: [{ id: "0", header: "Q", question: "Should not send" }],
    },
  };
  await h.invokeHook("agent.permission.before", {
    agent: dev1,
    request: qPhantom,
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    h.sentMessages.length,
    1,
    "resolved-in-before question must never send a phantom notice",
  );

  // 3. Fast async question + immediate turn.after race -> question watch not cancelled,
  //    turn deferred, and coordinator gets [Team Subagent Question] EXACTLY ONCE.
  const dev2 = {
    id: "dev-023-2",
    workspaceId: "wks_023",
    parentAgentId: coord.id,
    cwd: h.workspaceDir,
    provider: "codex",
    title: "Developer (fast end)",
    status: "running",
    activeTurn: { turnId: "turn-023-2" },
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    pendingPermissions: [] as Array<Record<string, unknown>>,
  };
  h.agentDirectory.set(dev2.id, dev2);
  h.timelines.set(dev2.id, [
    {
      item: { type: "assistant_message", text: "DEV2_FINAL_REPORT_BODY" },
    },
  ]);

  const q2 = {
    id: "perm-023-q2",
    kind: "question",
    provider: "codex",
    name: "request_user_input_async",
    input: {
      questions: [{ id: "0", header: "Question 1", question: "Keep archive?" }],
    },
  };
  await h.invokeHook("agent.turn.before", {
    agent: dev2,
    turnId: "turn-023-2",
  });
  await h.invokeHook("agent.permission.before", { agent: dev2, request: q2 });
  dev2.pendingPermissions.push(q2);
  dev2.status = "idle";
  dev2.activeTurn = null as never;
  await h.invokeHook("agent.turn.after", {
    agent: dev2,
    turnId: "turn-023-2",
    outcome: { kind: "completed" },
  });
  await new Promise((r) => setTimeout(r, 60));

  const q2Notices = h.sentMessages.filter((m) =>
    m.text.includes("perm-023-q2"),
  );
  assert.equal(q2Notices.length, 1, "q2 must be delivered exactly once");
  assert.equal(
    h.sentMessages.some((m) => m.text.includes("DEV2_FINAL_REPORT_BODY")),
    false,
    "dev2 turn report stays deferred until q2 is closed",
  );

  // 4. Paseo 0.23.0 native decision return values (no respondToPermission side-call!)
  const beforeResp = h.permissionResponses.length;
  const allowDecision = await h.invokeHook("agent.permission.before", {
    agent: coord,
    request: {
      id: "perm-023-allow",
      kind: "tool",
      toolName: "mcp_paseo_paseo_team_dispatch",
      actions: [{ id: "a1", behavior: "allow" }],
    },
  });
  const denyDecision = await h.invokeHook("agent.permission.before", {
    agent: coord,
    request: {
      id: "perm-023-deny",
      kind: "tool",
      toolName: "mcp_paseo_create_agent",
      actions: [{ id: "d1", behavior: "deny" }],
    },
  });
  assert.deepEqual(allowDecision, { type: "allow" });
  assert.equal(
    (denyDecision as { type?: string; message?: string })?.type,
    "deny",
  );
  assert.match(
    (denyDecision as { message?: string })?.message ?? "",
    /paseo_team_dispatch/,
  );
  assert.equal(
    h.permissionResponses.length,
    beforeResp,
    "decision hook mode must return decision instead of calling respondToPermission",
  );

  // 5. Cross-reload startup self-healing via server.paseo:
  //    simulate an already-stuck deferredTurn + unnotified question persisted from before upgrade.
  h.dispose();
  const outboxPath = path.join(
    sharedRoot,
    "config",
    "paseo-team",
    "delivery-outbox.json",
  );
  const { readFileSync, writeFileSync } = await import("node:fs");
  const outbox = JSON.parse(readFileSync(outboxPath, "utf8")) as Record<
    string,
    unknown
  >;
  (outbox.deferredTurns as Record<string, unknown>)["dev-023-stuck"] = {
    childAgentId: "dev-023-stuck",
    parentId: coord.id,
    treeKey: coord.id,
    batchKey: null,
    isPluginDispatched: true,
    turnEpoch: 1,
    turnId: "turn-stuck-1",
    item: {
      deliveryItemKey: "dev-023-stuck:turn-stuck-1",
      childAgentId: "dev-023-stuck",
      role: "developer",
      title: "Stuck Dev",
      outcomeKind: "completed",
      summary: "STUCK_DEV_FINAL_REPORT",
      verdict: null,
      hasBlockingItems: false,
      blockingCount: 0,
      turnEpoch: 1,
      turnId: "turn-stuck-1",
      completedAt: new Date().toISOString(),
    },
    pendingRequestIds: ["perm-023-stuck-q"],
    deferredAt: new Date().toISOString(),
  };
  (outbox.interactiveRequests as Record<string, unknown>)[
    "dev-023-stuck:perm-023-stuck-q"
  ] = {
    requestId: "perm-023-stuck-q",
    agentId: "dev-023-stuck",
    kind: "question",
    boundEpoch: 1,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(outboxPath, JSON.stringify(outbox, null, 2));

  const h2 = createServerHarness(t, {
    configRoot: sharedRoot,
    questionNotifyDelaysMs: [5, 15],
    startupRecoveryDelayMs: 5,
    exposeServerPaseo: true,
    supportsPermissionDecisionHook: true,
  });
  h2.agentDirectory.set(coord.id, coord);
  h2.agentDirectory.set("dev-023-stuck", {
    id: "dev-023-stuck",
    workspaceId: "wks_023",
    parentAgentId: coord.id,
    cwd: h2.workspaceDir,
    provider: "codex",
    title: "Stuck Dev",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    pendingPermissions: [
      {
        id: "perm-023-stuck-q",
        kind: "question",
        provider: "codex",
        name: "request_user_input_async",
        input: {
          questions: [
            { id: "0", header: "Question 1", question: "Unblock stuck dev?" },
          ],
        },
      },
    ],
  });

  await h2.waitForCondition(() => h2.sentMessages.length >= 1);
  assert.equal(h2.sentMessages.length, 1);
  assert.equal(h2.sentMessages[0].agentId, coord.id);
  assert.match(h2.sentMessages[0].text, /\[Team Subagent Question\]/);
  assert.match(h2.sentMessages[0].text, /perm-023-stuck-q/);
  assert.match(h2.sentMessages[0].text, /Unblock stuck dev\?/);
  h2.dispose();

  // Reloading a second time must NOT re-send the already-notified question!
  const h3 = createServerHarness(t, {
    configRoot: sharedRoot,
    questionNotifyDelaysMs: [5, 15],
    startupRecoveryDelayMs: 5,
    exposeServerPaseo: true,
    supportsPermissionDecisionHook: true,
  });
  h3.agentDirectory.set(coord.id, coord);
  h3.agentDirectory.set("dev-023-stuck", {
    id: "dev-023-stuck",
    workspaceId: "wks_023",
    parentAgentId: coord.id,
    cwd: h3.workspaceDir,
    provider: "codex",
    title: "Stuck Dev",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    pendingPermissions: [
      {
        id: "perm-023-stuck-q",
        kind: "question",
        provider: "codex",
        name: "request_user_input_async",
        input: {
          questions: [
            { id: "0", header: "Question 1", question: "Unblock stuck dev?" },
          ],
        },
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    h3.sentMessages.length,
    0,
    "persisted notifiedCoordinatorId prevents duplicate question notices across reloads",
  );
});

test("Paseo 0.23 contract permissions: every RPC and subscription declares valid least-privilege DaemonPermissions", () => {
  const valid = new Set<string>(DAEMON_PERMISSIONS);
  const expected: Array<
    [{ name: string; permissions?: readonly string[] }, readonly string[]]
  > = [
    [getConfigBundleRpc, ["daemon.read", "workspace.read"]],
    [saveConfigRpc, ["daemon.manage"]],
    [startTeamTaskRpc, ["workspace.write"]],
    [setConversationPresetRpc, ["workspace.write"]],
    [handoffCoordinatorRpc, ["workspace.write"]],
    [relayCoordinatorRpc, ["workspace.write"]],
    [controlCoordinatorRecoveryRpc, ["workspace.write"]],
    [watchConversationGraphSubscription, ["workspace.read"]],
    [watchActiveTreesSubscription, ["workspace.read"]],
    [listHistoryTreesRpc, ["workspace.read"]],
  ];

  for (const [contract, perms] of expected) {
    assert.ok(
      Array.isArray(contract.permissions) && contract.permissions.length > 0,
      `${contract.name} must declare explicit permissions`,
    );
    for (const perm of contract.permissions) {
      assert.ok(
        valid.has(perm),
        `${contract.name} permission ${perm} must be in DAEMON_PERMISSIONS`,
      );
    }
    assert.deepEqual(
      contract.permissions,
      perms,
      `${contract.name} permissions`,
    );
  }
});

test("Paseo 0.23 liveAgentHubs: coalesces per-subscription scoped clients by origin.sessionId, hits history cache, isolates sessions, and migrates stream on abort", async (t) => {
  const h = createServerHarness(t);
  h.agentDirectory.set("coord-s1", {
    id: "coord-s1",
    workspaceId: "wks_1",
    cwd: h.workspaceDir,
    status: "idle",
    provider: "claude",
    model: "claude-opus-5-6",
    title: "Session 1 Team",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    createdAt: "2026-12-29T01:00:00.000Z",
    updatedAt: "2026-12-29T01:00:00.000Z",
  });

  // Helper creating an independent Paseo 0.23 caller-scoped client wrapper
  // with its own stream-list counter and scope-disposal switch.
  const makeScopedClient = (
    entriesMap: Map<string, Record<string, unknown>>,
  ) => {
    let disposed = false;
    let streamListCalls = 0;
    let plainListCalls = 0;
    let releaseCalls = 0;
    const observers: Array<{
      update?: (msg: {
        type: string;
        payload: { kind: string; agent?: unknown; agentId?: string };
      }) => void;
    }> = [];
    const assertOpen = () => {
      if (disposed) throw new Error("Plugin call scope ended");
    };
    const paseo = {
      agents: {
        async list(opts?: { subscribe?: unknown; archived?: boolean }) {
          assertOpen();
          const entries = [...entriesMap.values()].map((agent) => ({ agent }));
          if (opts?.subscribe) {
            streamListCalls += 1;
            return {
              entries,
              subscription: {
                subscribe(obs: (typeof observers)[number]) {
                  observers.push(obs);
                  return () => {
                    const idx = observers.indexOf(obs);
                    if (idx >= 0) observers.splice(idx, 1);
                  };
                },
                async release() {
                  releaseCalls += 1;
                },
              },
            };
          }
          plainListCalls += 1;
          return { entries };
        },
        ref(id: string) {
          return {
            async refresh() {
              assertOpen();
              const agent = entriesMap.get(id);
              return agent ? { agent } : {};
            },
          };
        },
      },
    };
    return {
      paseo,
      dispose() {
        disposed = true;
      },
      emitUpsert(agent: Record<string, unknown>) {
        entriesMap.set(String(agent.id), agent);
        for (const obs of [...observers]) {
          obs.update?.({
            type: "agent_update",
            payload: { kind: "upsert", agent },
          });
        }
      },
      stats: () => ({ streamListCalls, plainListCalls, releaseCalls }),
    };
  };

  // Session 1 opens two subscriptions with DISTINCT scoped paseo clients (Paseo 0.23 behavior)
  const s1Sub1 = makeScopedClient(h.agentDirectory);
  const s1Sub2 = makeScopedClient(h.agentDirectory);
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const convEvents: Array<{
    rootAgentId: string | null;
    tree: { totalAgents: number } | null;
  }> = [];
  const treeEvents: Array<{
    trees: Array<{ rootAgentId: string; totalAgents: number }>;
  }> = [];

  h.rpcs.get(watchConversationGraphSubscription.name)!(
    { agentId: "coord-s1", workspaceId: "wks_1", language: "zh" },
    {
      paseo: s1Sub1.paseo,
      origin: { sessionId: "sess-owner-1" },
      push: async (ev: unknown) => {
        convEvents.push(ev as (typeof convEvents)[number]);
      },
      signal: ac1.signal,
    },
  );
  await new Promise((r) => setTimeout(r, 20));

  h.rpcs.get(watchActiveTreesSubscription.name)!(
    { language: "zh" },
    {
      paseo: s1Sub2.paseo,
      origin: { sessionId: "sess-owner-1" },
      push: async (ev: unknown) => {
        treeEvents.push(ev as (typeof treeEvents)[number]);
      },
      signal: ac2.signal,
    },
  );
  await new Promise((r) => setTimeout(r, 20));

  // Coalesced: ONLY 1 stream opened for sess-owner-1, s1Sub2 reused the warm hub!
  assert.equal(s1Sub1.stats().streamListCalls, 1);
  assert.equal(s1Sub2.stats().streamListCalls, 0);
  assert.equal(convEvents.length, 1);
  assert.equal(treeEvents.length, 1);
  assert.equal(treeEvents[0].trees[0].rootAgentId, "coord-s1");

  // Short-lived RPC on the SAME session hits the warm hub cache without fetching live agents,
  // and subsequent pagination calls with a fresh ephemeral RPC client reuse the 45s history snapshot!
  const s1HistoryRpcPage1 = makeScopedClient(h.agentDirectory);
  const historyRes1 = (await h.rpcs.get(listHistoryTreesRpc.name)!(
    { language: "zh" },
    {
      paseo: s1HistoryRpcPage1.paseo,
      origin: { sessionId: "sess-owner-1" },
    },
  )) as { trees: unknown[] };
  assert.ok(Array.isArray(historyRes1.trees));
  assert.equal(
    s1HistoryRpcPage1.stats().plainListCalls,
    1,
    "listHistoryTreesRpc page 1 should scan history once and reuse warm liveMap from sess-owner-1 hub",
  );
  assert.equal(s1HistoryRpcPage1.stats().streamListCalls, 0);

  const s1HistoryRpcPage2 = makeScopedClient(h.agentDirectory);
  const historyRes2 = (await h.rpcs.get(listHistoryTreesRpc.name)!(
    { language: "zh" },
    {
      paseo: s1HistoryRpcPage2.paseo,
      origin: { sessionId: "sess-owner-1" },
    },
  )) as { trees: unknown[] };
  assert.ok(Array.isArray(historyRes2.trees));
  assert.equal(
    s1HistoryRpcPage2.stats().plainListCalls,
    0,
    "listHistoryTreesRpc page 2 with a fresh ephemeral Paseo 0.23 RPC client must hit sess-owner-1 history cache",
  );

  // Separate collaborator session MUST NOT reuse owner's history snapshot!
  const s2HistoryRpc = makeScopedClient(new Map());
  const collabHistory = (await h.rpcs.get(listHistoryTreesRpc.name)!(
    { language: "zh" },
    {
      paseo: s2HistoryRpc.paseo,
      origin: { sessionId: "sess-collab-2" },
    },
  )) as { trees: unknown[] };
  assert.equal(collabHistory.trees.length, 0);
  assert.equal(
    s2HistoryRpc.stats().plainListCalls,
    1,
    "collaborator session must perform its own scoped history scan",
  );

  // Separate collaborator session MUST remain isolated (separate hub, separate liveMap)
  const collabDirectory = new Map<string, Record<string, unknown>>([
    [
      "coord-collab",
      {
        id: "coord-collab",
        workspaceId: "wks_collab",
        cwd: h.workspaceDir,
        status: "idle",
        provider: "claude",
        model: "claude-opus-5-6",
        title: "Collab Only Team",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
        createdAt: "2026-12-29T01:05:00.000Z",
        updatedAt: "2026-12-29T01:05:00.000Z",
      },
    ],
  ]);
  const s2Collab = makeScopedClient(collabDirectory);
  const acCollab = new AbortController();
  const collabEvents: Array<{ trees: Array<{ rootAgentId: string }> }> = [];
  h.rpcs.get(watchActiveTreesSubscription.name)!(
    { language: "zh" },
    {
      paseo: s2Collab.paseo,
      origin: { sessionId: "sess-collab-2" },
      push: async (ev: unknown) => {
        collabEvents.push(ev as (typeof collabEvents)[number]);
      },
      signal: acCollab.signal,
    },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s2Collab.stats().streamListCalls, 1);
  assert.deepEqual(
    collabEvents[0].trees.map((tree) => tree.rootAgentId),
    ["coord-collab"],
    "collaborator session must never see owner session hub data",
  );

  // When s1Sub1 aborts and Paseo disposes s1Sub1.paseo, hub seamlessly migrates stream to s1Sub2.paseo!
  s1Sub1.dispose();
  ac1.abort();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s1Sub1.stats().releaseCalls, 1);
  assert.equal(
    s1Sub2.stats().streamListCalls,
    1,
    "hub should migrate stream to remaining live subscriber s1Sub2",
  );

  // Live updates through s1Sub2 still flow to treeEvents!
  s1Sub2.emitUpsert({
    id: "dev-s1",
    workspaceId: "wks_1",
    cwd: h.workspaceDir,
    status: "running",
    provider: "codex",
    model: "gpt-6.3-astra",
    title: "Dev S1",
    labels: {
      "paseo.parent-agent-id": "coord-s1",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    createdAt: "2026-12-29T01:10:00.000Z",
    updatedAt: "2026-12-29T01:10:00.000Z",
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(treeEvents.at(-1)?.trees[0].totalAgents, 2);

  ac2.abort();
  acCollab.abort();
});

test("Claude worktree layered permission governance: safe auto-allow, fail-closed ask/redline alerts, reload survival, and coordinator deny-and-steer", async (t) => {
  const { clearWorktreePermissionCaches } =
    await import("../server/worktree-permissions.ts");
  const sharedRoot = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "paseo-wt-integ-")),
  );
  t.after(() => {
    clearWorktreePermissionCaches();
    rmSync(sharedRoot, { recursive: true, force: true });
  });

  const mainRepo = path.join(sharedRoot, "repo");
  const worktree = path.join(mainRepo, ".worktrees", "wt-live");
  mkdirSync(mainRepo, { recursive: true });
  writeFileSync(path.join(mainRepo, "README.md"), "# Demo\n");
  mkdirSync(path.join(mainRepo, ".claude"), { recursive: true });
  writeFileSync(
    path.join(mainRepo, ".claude", "settings.json"),
    JSON.stringify({
      permissions: { ask: ["Bash(echo TRIGGER_ASK *)"] },
    }),
  );

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo, env: gitEnv });
  execFileSync("git", ["add", "."], { cwd: mainRepo, env: gitEnv });
  execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo, env: gitEnv });
  execFileSync("git", ["worktree", "add", "-b", "feat/wt", worktree, "HEAD"], {
    cwd: mainRepo,
    env: gitEnv,
  });

  const h = createServerHarness(t, {
    configRoot: sharedRoot,
    permissionNotifyDelayMs: 25,
    startupRecoveryDelayMs: -1,
    exposeServerPaseo: true,
    supportsPermissionDecisionHook: true,
  });

  const coord = {
    id: "coord-wt",
    workspaceId: "wks_wt",
    cwd: worktree,
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "/paseo-team Worktree Test",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  const claudeDev = {
    id: "claude-dev-wt",
    workspaceId: "wks_wt",
    parentAgentId: coord.id,
    cwd: worktree,
    provider: "claude",
    model: "claude-opus-5-6",
    currentModeId: "bypassPermissions",
    title: "Developer",
    status: "running",
    labels: {
      "paseo.parent-agent-id": coord.id,
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
      [TEAM_LAUNCH_MODE_METADATA_KEY]: "bypassPermissions",
    },
    pendingPermissions: [] as Array<Record<string, unknown>>,
  };
  h.agentDirectory.set(coord.id, coord);
  h.agentDirectory.set(claudeDev.id, claudeDev);

  // 1. Safe compound Bash & cross-worktree main-repo Read auto-allow natively
  const safeBashDecision = await h.invokeHook("agent.permission.before", {
    agent: claudeDev,
    request: {
      id: "perm-safe-bash",
      kind: "tool",
      name: "Bash",
      input: { command: `cd ${worktree} && echo ok | cat` },
    },
  });
  assert.deepEqual(safeBashDecision, { type: "allow" });

  const safeMainReadDecision = await h.invokeHook("agent.permission.before", {
    agent: claudeDev,
    request: {
      id: "perm-safe-read",
      kind: "tool",
      name: "Read",
      input: { file_path: path.join(mainRepo, "README.md") },
    },
  });
  assert.deepEqual(safeMainReadDecision, { type: "allow" });

  // 2. Runtime mode downgrade (`currentModeId: "auto"`) stops auto-allow immediately
  claudeDev.currentModeId = "auto";
  const downgradedDecision = await h.invokeHook("agent.permission.before", {
    agent: claudeDev,
    request: {
      id: "perm-downgraded",
      kind: "tool",
      name: "Bash",
      input: { command: `cd ${worktree} && echo ok | cat` },
    },
  });
  assert.equal(downgradedDecision, undefined);
  // Restore bypassPermissions for remaining checks and clear watch
  claudeDev.currentModeId = "bypassPermissions";
  await h.invokeHook("agent.permission.after", {
    agent: claudeDev,
    request: { id: "perm-downgraded", kind: "tool", name: "Bash" },
    response: { behavior: "deny" },
  });

  // 3. Project `.claude/settings.json` ask rule MUST NOT auto-allow;
  //    notifies Coordinator with requestId & deny-and-steer guidance.
  const askReq = {
    id: "perm-ask-rule-1",
    kind: "tool",
    name: "Bash",
    description: "Claude asked for permission",
    input: { command: `cd ${worktree} && echo TRIGGER_ASK 1` },
  };
  claudeDev.pendingPermissions = [askReq];
  const askDecision = await h.invokeHook("agent.permission.before", {
    agent: claudeDev,
    request: askReq,
  });
  assert.equal(
    askDecision,
    undefined,
    "project ask rule must never be auto-approved",
  );

  await h.waitForCondition(() => h.sentMessages.length >= 1);
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].agentId, coord.id);
  assert.match(h.sentMessages[0].text, /\[Team Subagent Awaiting Approval\]/);
  assert.match(h.sentMessages[0].text, /perm-ask-rule-1/);
  assert.match(h.sentMessages[0].text, /behavior: "deny"/);

  // 4. Coordinator `paseo_team_answer`:
  //    - `allow` on tool card is STILL hard-refused
  //    - `deny` with steering `message` unblocks cleanly & closes card!
  const openRes = (await h.invokeHook("agent.open.before", {
    agent: coord,
    request: {
      purpose: "interactive",
      reason: "create",
      title: coord.title,
      labels: {},
      metadata: coord.metadata,
      appendSystemPrompt: [],
      tools: [],
    },
  })) as { tools?: AgentToolDefinition[] } | undefined;
  const answerTool = openRes?.tools?.find(
    (tool) => tool.name === "paseo_team_answer",
  );
  assert.ok(answerTool, "expected paseo_team_answer tool");

  const allowRefused = await answerTool.execute(
    {
      agentId: claudeDev.id,
      requestId: "perm-ask-rule-1",
      answers: ["yes"],
    },
    { paseo: h.paseo, agent: coord } as never,
  );
  assert.equal(allowRefused.isError, true);
  assert.match(allowRefused.text ?? "", /not `question`/);

  const steerMsg = "Avoid TRIGGER_ASK; run `echo SAFE_OK` instead.";
  const denySuccess = await answerTool.execute(
    {
      agentId: claudeDev.id,
      requestId: "perm-ask-rule-1",
      behavior: "deny",
      message: steerMsg,
    },
    { paseo: h.paseo, agent: coord } as never,
  );
  assert.notEqual(denySuccess.isError, true);
  assert.match(
    denySuccess.text ?? "",
    /Denied tool permission `perm-ask-rule-1`/,
  );
  assert.equal(claudeDev.pendingPermissions.length, 0);
  assert.equal(h.permissionResponses.length, 1);
  assert.deepEqual(h.permissionResponses[0], {
    agentId: claudeDev.id,
    requestId: "perm-ask-rule-1",
    behavior: "deny",
  });
  assert.deepEqual(h.permissionMessages[0], {
    agentId: claudeDev.id,
    requestId: "perm-ask-rule-1",
    message: steerMsg,
  });

  // 5. Cross-reload persistence: track an unnotified approval, dispose plugin,
  //    reload new harness with startupRecoveryDelayMs=5 -> Coordinator gets notified ONCE!
  const reloadReq = {
    id: "perm-reload-survive-1",
    kind: "tool",
    name: "Bash",
    description: "guard-secrets hook requires confirmation",
    input: { command: "echo secret-check" },
  };
  claudeDev.pendingPermissions = [reloadReq];
  // Fire permission.before with long delay? Instead fire and immediately dispose before 25ms timer!
  await h.invokeHook("agent.permission.before", {
    agent: claudeDev,
    request: reloadReq,
  });
  h.dispose();

  const h2 = createServerHarness(t, {
    configRoot: sharedRoot,
    permissionNotifyDelayMs: 25,
    startupRecoveryDelayMs: 5,
    exposeServerPaseo: true,
    supportsPermissionDecisionHook: true,
  });
  h2.agentDirectory.set(coord.id, coord);
  h2.agentDirectory.set(claudeDev.id, claudeDev);

  await h2.waitForCondition(() => h2.sentMessages.length >= 1);
  assert.equal(h2.sentMessages.length, 1);
  assert.match(h2.sentMessages[0].text, /\[Team Subagent Awaiting Approval\]/);
  assert.match(h2.sentMessages[0].text, /perm-reload-survive-1/);
});

test("ordinary non-team chats skip synchronous delivery-outbox persistence on agent.turn.before and fast-path agent.turn.after", async (t) => {
  const h = createServerHarness(t);
  const outboxPath = path.join(
    process.env.XDG_CONFIG_HOME!,
    "paseo-team",
    "delivery-outbox.json",
  );
  assert.equal(existsSync(outboxPath), false);

  const normalChat = {
    id: "normal-chat-no-io",
    workspaceId: "wks_main",
    cwd: h.workspaceDir,
    provider: "claude",
    title: "Just asking a normal question",
    background: false,
    parentAgentId: null,
    metadata: {},
  };

  await h.invokeHook("agent.turn.before", {
    agent: normalChat,
    turnId: "turn-normal-1",
  });
  await h.invokeHook("agent.turn.after", {
    agent: normalChat,
    turnId: "turn-normal-1",
    outcome: { kind: "completed" },
  });
  assert.equal(
    existsSync(outboxPath),
    false,
    "ordinary non-team chats must not trigger delivery-outbox.json disk writes",
  );

  // Team subagents MUST still persist their TurnFence cleanly
  const subagent = {
    id: "team-sub-io",
    workspaceId: "wks_main",
    cwd: h.workspaceDir,
    provider: "codex",
    title: "Developer",
    background: false,
    parentAgentId: "coord-1",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  await h.invokeHook("agent.turn.before", {
    agent: subagent,
    turnId: "turn-sub-1",
  });
  assert.equal(
    existsSync(outboxPath),
    true,
    "team subagents must persist turn fences as expected",
  );
});
