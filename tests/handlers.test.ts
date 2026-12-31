import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { listWorkspaceAgents } from "../shared/agents.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { offlineClient, type SentMessage } from "./offline-client.ts";
import { z } from "zod";
import { saveConfig } from "../server/config-store.ts";
import {
  buildAgentTree,
  createHistoryTreePager,
  buildConfigBundle,
  buildConversationGraph,
  buildConversationGraphFromMap,
  buildQuestionAnswersPayload,
  computeRosterSnapshot,
  coordinatorCallbackBehavior,
  createRosterTool,
  createTeamAnswerTool,
  createTeamDispatchTool,
  extractPendingInteractiveRequestIds,
  fetchLiveAgentMap,
  fetchLiveAgentMapOrNull,
  hasPendingPostTurnInteraction,
  hasPendingQuestion,
  inferTeamRole,
  isAsyncQuestionPermission,
  isPostTurnInteractivePermission,
  isQuestionPermission,
  isResumableClosedAgent,
  isTurnActivelyExecuting,
  listActiveTrees,
  listActiveTreesFromMap,
  type LiveAgentRecord,
  memberSpec,
  notifyConfigChanges,
  parseInlineTaskDirectives,
  resolveConversationDirectives,
  resolveCurrentRosterSnapshot,
  resolveTeamGuideForCwd,
  type RosterSnapshot,
  sendFromAgent,
  setConversationPreset,
  startTeamTask,
  subscribeConfigChanges,
  toLiveAgentRecord,
  unsetRoles,
} from "../server/handlers.ts";
import {
  LEGACY_TEAM_WAVE_LABEL_KEY,
  TEAM_ACTIVE_GROUP_METADATA_KEY,
  TEAM_ACTIVE_SCOPE_METADATA_KEY,
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_GROUP_LABEL_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_ROLE_LABEL_KEY,
  TEAM_SCOPE_LABEL_KEY,
  TEAM_SLOT_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
} from "../shared/contracts.ts";

const readyPreset = {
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

function makeMockPaseo(agentsList: Array<Record<string, unknown>> = []) {
  const sent: Array<{ agentId: string; text: string }> = [];
  const metaPatches: Array<{
    agentId: string;
    patch: Record<string, unknown>;
  }> = [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const a of agentsList) byId.set(String(a.id), a);

  const paseo = {
    providers: {
      async snapshot() {
        return {
          entries: [
            {
              provider: "antigravity",
              label: "Antigravity",
              status: "ready",
              modes: [
                {
                  id: "default",
                  label: "Default",
                  description: "Ask before risky actions",
                },
                {
                  id: "auto",
                  label: "Auto",
                  description: "Auto approve safe tools",
                },
                {
                  id: "full-access",
                  label: "Full access",
                  description: "Unrestricted execution",
                },
              ],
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
              modes: [
                { id: "auto", label: "Auto mode" },
                { id: "acceptEdits", label: "Accept edits" },
                {
                  id: "bypassPermissions",
                  label: "Bypass permissions",
                  description: "Skip permission prompts",
                },
              ],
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
              modes: [{ id: "auto-review" }, { id: "auto" }],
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
      async list() {
        return { entries: [...byId.values()].map((agent) => ({ agent })) };
      },
      ref(agentId: string) {
        return {
          async refresh() {
            const agent = byId.get(agentId);
            return agent ? { agent } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            metaPatches.push({ agentId, patch });
            const existing = byId.get(agentId);
            if (existing) {
              existing.metadata = {
                ...((existing.metadata as Record<string, unknown>) ?? {}),
                ...patch,
              };
            }
          },
          async send(text: string) {
            sent.push({ agentId, text });
          },
        };
      },
    },
  };

  return { paseo: paseo as never, sent, metaPatches, byId };
}

test("parseInlineTaskDirectives parses Chinese & English presets, expert overrides, and review directives", () => {
  const zh = parseInlineTaskDirectives(
    "/paseo-team 修复登录超时，用 标准 预设，用专家，方案审查",
  );
  assert.equal(zh.teamOverride, "标准");
  assert.equal(zh.useExpert, true);
  assert.equal(zh.requireReview, true);
  assert.equal(zh.requirePlanReview, true);
  assert.doesNotMatch(zh.goal, /^\/paseo-team/);

  const waived = parseInlineTaskDirectives("微调文案 免审 不用专家");
  assert.equal(waived.skipReview, true);
  assert.equal(waived.useExpert, false);

  const en = parseInlineTaskDirectives(
    "start Refactor parser, use preset Fast, use expert, with review",
  );
  assert.equal(en.teamOverride, "Fast");
  assert.equal(en.useExpert, true);
  assert.equal(en.requireReview, true);
  assert.doesNotMatch(en.goal, /^start\s/);

  const enNoExpert = parseInlineTaskDirectives(
    "Update button label no expert no review",
  );
  assert.equal(enNoExpert.useExpert, false);
  assert.equal(enNoExpert.skipReview, true);

  // Dynamic reviewer counts & parallel Developer directives (ZH + EN)
  const zhCount = parseInlineTaskDirectives(
    "重构路由，这轮用2个评审，用3个方案审查，拆成2个并行开发",
  );
  assert.equal(zhCount.codeReviewerCount, 2);
  assert.equal(zhCount.planReviewerCount, 3);
  assert.equal(zhCount.parallelDevelopers, 2);
  assert.equal(zhCount.requireReview, true);
  assert.equal(zhCount.requirePlanReview, true);

  const zhAll = parseInlineTaskDirectives("大改动 用全部评审 单开发");
  assert.equal(zhAll.codeReviewerCount, "all");
  assert.equal(zhAll.parallelDevelopers, false);

  const zhShort = parseInlineTaskDirectives("核心重构 4审 并行开发");
  assert.equal(zhShort.codeReviewerCount, 4);
  assert.equal(zhShort.parallelDevelopers, true);

  const enCount = parseInlineTaskDirectives(
    "Build API use 2 reviewers, use 3 plan reviewers, 2 parallel developers",
  );
  assert.equal(enCount.codeReviewerCount, 2);
  assert.equal(enCount.planReviewerCount, 3);
  assert.equal(enCount.parallelDevelopers, 2);

  const enAll = parseInlineTaskDirectives(
    "Refactor auth all reviewers single developer",
  );
  assert.equal(enAll.codeReviewerCount, "all");
  assert.equal(enAll.parallelDevelopers, false);
});

test("unsetRoles detects unset developer, expert, and reviewers", () => {
  assert.deepEqual(unsetRoles(readyPreset), []);
  assert.deepEqual(
    unsetRoles(
      {
        developer: { model: "auto" },
        expert: { model: "auto" },
        codeReviewers: [{ model: "auto" }],
        planReviewers: [{ model: "auto" }],
      },
      "en",
    ),
    ["Developer", "Expert", "Code Reviewer #1", "Plan Reviewer #1"],
  );
  assert.deepEqual(
    unsetRoles(
      {
        developer: { model: "auto" },
        expert: { model: "auto" },
        codeReviewers: [{ model: "auto" }],
        planReviewers: [{ model: "auto" }],
      },
      "zh",
    ),
    ["开发者", "专家", "代码审查 #1", "方案审查 #1"],
  );
});

test("inferTeamRole resolves explicit labels, legacy role labels, and bilingual title prefixes", () => {
  assert.equal(
    inferTeamRole({ labels: { [TEAM_ROLE_LABEL_KEY]: "developer" } }),
    "developer",
  );
  assert.equal(
    inferTeamRole({ labels: { role: "plan-reviewer" } }),
    "plan-reviewer",
  );
  assert.equal(
    inferTeamRole({ title: "[Developer] 实现设置按钮" }),
    "developer",
  );
  assert.equal(inferTeamRole({ title: "专家：根因分析" }), "expert");
  assert.equal(
    inferTeamRole({ title: "方案审查 #1：架构核对" }),
    "plan-reviewer",
  );
  assert.equal(
    inferTeamRole({ title: "Code Reviewer #2: Simplicity" }),
    "code-reviewer",
  );
  assert.equal(inferTeamRole({ title: "Random helper chat" }), null);
  // Independent Paseo skills must never be misclassified as Paseo Team roles
  assert.equal(inferTeamRole({ title: "Advisor: check edge cases" }), null);
  assert.equal(inferTeamRole({ title: "Handoff: continue refactor" }), null);
});

test("resolveTeamGuideForCwd, startTeamTask, and read-only paseo_team_roster work cleanly without task.json", async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-handlers-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmp, "cfg");
  const cwd = path.join(tmp, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmp, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "标准",
    teams: { 标准: readyPreset },
    projects: {},
  });

  const { paseo, sent, metaPatches, byId } = makeMockPaseo([
    {
      id: "coord-1",
      workspaceId: "wks_1",
      cwd,
      status: "idle",
      provider: "claude",
      model: "claude-opus-5-5",
      metadata: {},
    },
  ]);

  let changed = 0;
  const unsub = subscribeConfigChanges(() => {
    changed += 1;
  });
  notifyConfigChanges();
  assert.equal(changed, 1);
  unsub();

  const bundle = await buildConfigBundle(paseo, cwd);
  assert.equal(bundle.effectiveTeamName, "标准");
  assert.equal(bundle.providers.length, 3);
  assert.deepEqual(
    bundle.providers[0].modeOptions?.map((m) => m.id),
    ["default", "auto", "full-access"],
  );
  assert.equal(bundle.providers[0].modeOptions?.[2].label, "Full access");

  // Explicit per-role permission modes override default fallback; invalid modes fall back cleanly.
  saveConfig({
    schemaVersion: 5,
    default: "标准",
    teams: {
      标准: {
        ...readyPreset,
        developer: {
          model: "antigravity/gemini-4-neon",
          thinking: "xhigh",
          mode: "full-access",
        },
        codeReviewers: [
          {
            model: "claude/claude-opus-5-5",
            thinking: "high",
            mode: "bypassPermissions",
          },
          {
            model: "codex/gpt-6.2-astra",
            thinking: "high",
            mode: "nonexistent-mode",
          },
        ],
      },
    },
    projects: {},
  });

  const guideRes = await resolveTeamGuideForCwd(paseo, cwd, {
    requireReview: true,
    requirePlanReview: true,
    lang: "zh",
  });
  assert.equal(guideRes.unset.length, 0);
  assert.match(guideRes.guide, /antigravity\/gemini-4-neon/);
  assert.match(guideRes.guide, /paseo_team_dispatch/);
  assert.doesNotMatch(guideRes.guide, /nonexistent-mode/);
  assert.match(guideRes.guide, /role="developer"/);

  // startTeamTask sends kickoff message & marks paseo-team.enabled=true (no task.json lock!)
  const started = await startTeamTask(paseo, {
    cwd,
    workspaceId: "wks_1",
    agentId: "coord-1",
    rawArgs: "实现用户偏好设置",
    language: "zh",
  });
  assert.equal(started.coordinatorAgentId, "coord-1");
  assert.equal(started.teamName, "标准");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /\[Team Kickoff\]/);
  assert.match(sent[0].text, /Goal: 实现用户偏好设置/);
  assert.equal(metaPatches[0].patch[TEAM_ENABLED_METADATA_KEY], true);

  // Running a second /paseo-team sequentially in the same idle chat succeeds cleanly (zero lock!)
  await startTeamTask(paseo, {
    cwd,
    workspaceId: "wks_1",
    agentId: "coord-1",
    rawArgs: "再加一个快捷重置按钮 免审",
    language: "zh",
  });
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /User explicitly waived review for this task/);

  // Rejects empty args or busy agent
  await assert.rejects(
    () =>
      startTeamTask(paseo, {
        cwd,
        agentId: "coord-1",
        rawArgs: "/paseo-team   ",
        language: "zh",
      }),
    /请提供任务目标/,
  );
  byId.get("coord-1")!.status = "running";
  await assert.rejects(
    () =>
      startTeamTask(paseo, {
        cwd,
        agentId: "coord-1",
        rawArgs: "另一个需求",
        language: "zh",
      }),
    /正在运行中/,
  );

  // Read-only `paseo_team_roster` returns text-only (NO structuredContent!) and marks metadata.
  const tool = createRosterTool();
  const out = await tool.execute(
    { rawArgs: "Add dark mode toggle with review" },
    {
      agent: { id: "coord-1", cwd, title: "Dark mode" },
      paseo,
    } as never,
  );
  assert.notEqual(out.isError, true);
  assert.equal(
    (out as { structuredContent?: unknown }).structuredContent,
    undefined,
  );
  assert.match(out.text ?? "", /antigravity\/gemini-4-neon/);
  assert.match(out.text ?? "", /Code Reviewer #1/);
});

test("buildAgentTree, buildConversationGraph, and listActiveTrees build live Paseo DAG waves with zero stale state", async () => {
  const { paseo } = makeMockPaseo([
    {
      id: "root-1",
      workspaceId: "wks_demo",
      cwd: "/tmp/demo",
      status: "idle",
      provider: "claude",
      model: "claude-opus-5-5",
      thinkingOptionId: "high",
      title: "实现用户偏好设置",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:05:00.000Z",
    },
    {
      id: "dev-1",
      workspaceId: "wks_demo",
      labels: {
        "paseo.parent-agent-id": "root-1",
        [TEAM_ROLE_LABEL_KEY]: "developer",
      },
      cwd: "/tmp/demo",
      status: "idle",
      provider: "antigravity",
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
      title: "Developer: 偏好设置实现",
      createdAt: "2026-11-28T00:01:00.000Z",
      updatedAt: "2026-11-28T00:02:00.000Z",
    },
    {
      id: "rev-1",
      workspaceId: "wks_demo",
      labels: {
        "paseo.parent-agent-id": "root-1",
        [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      },
      cwd: "/tmp/demo",
      status: "running",
      provider: "claude",
      model: "claude-opus-5-5",
      title: "Code Reviewer #1",
      createdAt: "2026-11-28T00:02:30.000Z",
      updatedAt: "2026-11-28T00:03:00.000Z",
    },
    {
      id: "rev-2",
      workspaceId: "wks_demo",
      labels: {
        "paseo.parent-agent-id": "root-1",
        [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      },
      cwd: "/tmp/demo",
      status: "idle",
      pendingPermissions: [{ id: "p1" }],
      provider: "codex",
      model: "gpt-6.2-astra",
      title: "Code Reviewer #2",
      createdAt: "2026-11-28T00:02:35.000Z",
      updatedAt: "2026-11-28T00:03:10.000Z",
    },
    {
      id: "standalone-chat",
      workspaceId: "wks_other",
      cwd: "/tmp/other",
      status: "idle",
      provider: "claude",
      title: "随便聊聊",
      metadata: {},
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
    },
    {
      id: "non-team-child",
      workspaceId: "wks_other",
      cwd: "/tmp/other",
      status: "idle",
      provider: "codex",
      title: "Advisor: second opinion",
      labels: { "paseo.parent-agent-id": "standalone-chat" },
      metadata: {},
      createdAt: "2026-11-28T00:01:00.000Z",
      updatedAt: "2026-11-28T00:01:00.000Z",
    },
  ]);

  // Focusing any child (rev-1) resolves to the root tree with 3 layers:
  // Coordinator -> Developer -> parallel [Code Reviewer #1, Code Reviewer #2]
  const graph = await buildConversationGraph(paseo, {
    agentId: "rev-1",
    workspaceId: "wks_demo",
    language: "zh",
  });
  assert.equal(graph.rootAgentId, "root-1");
  assert.ok(graph.tree);
  assert.equal(graph.tree.totalAgents, 4);
  assert.equal(graph.tree.runningCount, 1);
  assert.equal(graph.tree.attentionCount, 1);
  assert.equal(graph.tree.layers.length, 3);
  assert.equal(graph.tree.layers[0].nodes[0].role, "coordinator");
  assert.equal(graph.tree.layers[0].nodes[0].label, "主控");
  assert.equal(graph.tree.layers[1].nodes[0].role, "developer");
  assert.equal(graph.tree.layers[1].nodes[0].label, "开发者");
  assert.equal(graph.tree.layers[2].nodes.length, 2);
  assert.equal(graph.tree.layers[2].nodes[0].label, "代码审查 #1");
  assert.equal(graph.tree.layers[2].nodes[0].status, "running");
  assert.equal(graph.tree.layers[2].nodes[1].status, "awaiting_permission");

  // Non-team chat (even with an ordinary non-team subagent) stays outside Paseo Team views
  const emptyGraph = await buildConversationGraph(paseo, {
    agentId: "standalone-chat",
    workspaceId: "wks_other",
    language: "en",
  });
  assert.equal(emptyGraph.tree, null);

  // listActiveTrees returns only real Team trees (excludes non-team chats with subagents)
  const activeTrees = await listActiveTrees(paseo, { language: "zh" });
  assert.equal(activeTrees.length, 1);
  assert.equal(activeTrees[0].rootAgentId, "root-1");

  // Direct unit check for nested subagents (e.g. cross-worktree child spawning developer)
  const nestedMap = new Map<string, LiveAgentRecord>([
    [
      "r",
      {
        id: "r",
        workspaceId: "w1",
        parentAgentId: null,
        title: "Root",
        cwd: "/a",
        status: "idle",
        provider: "claude",
        model: "opus",
        thinkingOptionId: null,
        labels: {},
        isTeamEnabled: true,
        isTeamSubagent: false,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T00:00:00Z",
        updatedAt: "2026-11-28T00:01:00Z",
      },
    ],
    [
      "c1",
      {
        id: "c1",
        workspaceId: "w2",
        parentAgentId: "r",
        title: "Worktree Coord",
        cwd: "/b",
        status: "running",
        provider: "claude",
        model: "opus",
        thinkingOptionId: null,
        labels: {},
        isTeamEnabled: true,
        isTeamSubagent: false,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T00:01:00Z",
        updatedAt: "2026-11-28T00:02:00Z",
      },
    ],
    [
      "c2",
      {
        id: "c2",
        workspaceId: "w2",
        parentAgentId: "c1",
        title: "Developer: Nested edit",
        cwd: "/b",
        status: "running",
        provider: "antigravity",
        model: "gemini",
        thinkingOptionId: null,
        labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
        isTeamEnabled: false,
        isTeamSubagent: true,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T00:02:00Z",
        updatedAt: "2026-11-28T00:03:00Z",
      },
    ],
  ]);
  const nestedTree = buildAgentTree("r", nestedMap, "en");
  assert.ok(nestedTree);
  assert.equal(nestedTree.totalAgents, 1);
  const independent = buildConversationGraphFromMap(nestedMap, {
    agentId: "c2",
  });
  assert.equal(independent.rootAgentId, "c1");
  assert.equal(independent.tree?.layers[1].nodes[0].agentId, "c2");
  // The same hierarchy is valid when the middle node really is a team member.
  nestedMap.set("c1", {
    ...nestedMap.get("c1")!,
    isTeamEnabled: false,
    isTeamSubagent: true,
  });
  assert.equal(
    buildAgentTree("r", nestedMap, "en")?.layers[2].nodes[0].agentId,
    "c2",
  );

  // Cross-workspace Team coordinator spawned from a non-team parent chat resolves
  // as its own independent Team tree in both workspace graph and global active trees!
  const crossWsFromNormalMap = new Map<string, LiveAgentRecord>([
    [
      "normal-parent",
      {
        id: "normal-parent",
        workspaceId: "ws-normal",
        parentAgentId: null,
        title: "Normal Chat",
        cwd: "/other",
        status: "running",
        provider: "antigravity",
        model: "gemini-4-carbon",
        thinkingOptionId: "high",
        labels: {},
        isTeamEnabled: false,
        isTeamSubagent: false,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-29T11:50:00Z",
        updatedAt: "2026-11-29T11:55:00Z",
      },
    ],
    [
      "wt-coord",
      {
        id: "wt-coord",
        workspaceId: "ws-worktree",
        parentAgentId: "normal-parent",
        title: "/paseo-team 新增优先级",
        cwd: "/worktree",
        status: "idle",
        provider: "claude",
        model: "claude-opus-5-5",
        thinkingOptionId: "high",
        labels: { "paseo.parent-agent-id": "normal-parent" },
        isTeamEnabled: true,
        isTeamSubagent: false,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-29T11:54:00Z",
        updatedAt: "2026-11-29T11:56:00Z",
      },
    ],
    [
      "wt-expert",
      {
        id: "wt-expert",
        workspaceId: "ws-worktree",
        parentAgentId: "wt-coord",
        title: "Expert: 架构契约",
        cwd: "/worktree",
        status: "running",
        provider: "claude",
        model: "claude-opus-5-5",
        thinkingOptionId: "high",
        labels: {
          "paseo.parent-agent-id": "wt-coord",
          [TEAM_ROLE_LABEL_KEY]: "expert",
        },
        isTeamEnabled: false,
        isTeamSubagent: true,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-29T11:54:30Z",
        updatedAt: "2026-11-29T11:56:10Z",
      },
    ],
  ]);
  const crossWsGraph = buildConversationGraphFromMap(crossWsFromNormalMap, {
    workspaceId: "ws-worktree",
    agentId: "wt-coord",
    language: "zh",
  });
  assert.equal(crossWsGraph.rootAgentId, "wt-coord");
  assert.equal(crossWsGraph.tree?.layers.length, 2);
  assert.equal(crossWsGraph.tree?.layers[1].nodes[0].role, "expert");
  const crossWsTrees = listActiveTreesFromMap(crossWsFromNormalMap, {
    language: "zh",
  });
  assert.equal(crossWsTrees.length, 1);
  assert.equal(crossWsTrees[0].rootAgentId, "wt-coord");

  // Merged handoff lineage: superseded coordinator + backup coordinator share ONE tree,
  // preserving original Developer & Reviewer waves without inflating attentionCount from old error.
  const handoffMap = new Map<string, LiveAgentRecord>([
    [
      "coord-old",
      {
        id: "coord-old",
        workspaceId: "w-ho",
        parentAgentId: null,
        title: "重构登录流程",
        cwd: "/repo",
        status: "error",
        provider: "claude",
        model: "claude-opus-5-5",
        thinkingOptionId: "high",
        labels: {},
        isTeamEnabled: true,
        isTeamSubagent: false,
        handoffGroup: "coord-old",
        handoffFrom: null,
        handoffTo: "coord-new",
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T01:00:00Z",
        updatedAt: "2026-11-28T01:05:00Z",
      },
    ],
    [
      "coord-new",
      {
        id: "coord-new",
        workspaceId: "w-ho",
        parentAgentId: null,
        title: "重构登录流程",
        cwd: "/repo",
        status: "running",
        provider: "codex",
        model: "gpt-6.2-astra",
        thinkingOptionId: "high",
        labels: {},
        isTeamEnabled: true,
        isTeamSubagent: false,
        handoffGroup: "coord-old",
        handoffFrom: "coord-old",
        handoffTo: null,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T01:06:00Z",
        updatedAt: "2026-11-28T01:07:00Z",
      },
    ],
    [
      "dev-orig",
      {
        id: "dev-orig",
        workspaceId: "w-ho",
        parentAgentId: "coord-old",
        title: "Developer: 登录模块",
        cwd: "/repo",
        status: "idle",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "xhigh",
        labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
        isTeamEnabled: false,
        isTeamSubagent: true,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T01:01:00Z",
        updatedAt: "2026-11-28T01:04:00Z",
      },
    ],
    [
      "rev-new",
      {
        id: "rev-new",
        workspaceId: "w-ho",
        parentAgentId: "coord-new",
        title: "Code Reviewer #1",
        cwd: "/repo",
        status: "running",
        provider: "codex",
        model: "gpt-6.2-astra",
        thinkingOptionId: "high",
        labels: { [TEAM_ROLE_LABEL_KEY]: "code-reviewer" },
        isTeamEnabled: false,
        isTeamSubagent: true,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T01:06:30Z",
        updatedAt: "2026-11-28T01:07:00Z",
      },
    ],
  ]);

  const mergedTree = buildAgentTree("coord-old", handoffMap, "zh");
  assert.ok(mergedTree);
  assert.equal(mergedTree.rootAgentId, "coord-new");
  assert.equal(mergedTree.totalAgents, 4);
  assert.equal(mergedTree.attentionCount, 0);
  assert.equal(mergedTree.runningCount, 2);
  assert.equal(mergedTree.layers[0].nodes.length, 2);
  assert.equal(mergedTree.layers[0].nodes[0].handedOffTo, "coord-new");
  assert.equal(mergedTree.layers[0].nodes[1].handedOffFrom, "coord-old");
  assert.equal(mergedTree.layers[1].nodes[0].agentId, "dev-orig");
  assert.equal(mergedTree.layers[2].nodes[0].agentId, "rev-new");

  // Regression: cross-workspace stale agentId must NEVER hijack another workspace's graph,
  // and concurrent running trees stay in stable createdAt order regardless of volatile updatedAt!
  const { paseo: twoWsPaseo } = makeMockPaseo([
    {
      id: "chat-a",
      workspaceId: "wks_a",
      cwd: "/tmp/shared-repo",
      status: "idle",
      provider: "claude",
      model: "claude-opus-5-5",
      title: "对话 A",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      createdAt: "2026-11-28T01:00:00.000Z",
      updatedAt: "2026-11-28T01:05:00.000Z",
    },
    {
      id: "dev-a",
      workspaceId: "wks_a",
      cwd: "/tmp/shared-repo",
      status: "running",
      provider: "antigravity",
      model: "gemini-4-neon",
      title: "Dev A",
      labels: {
        "paseo.parent-agent-id": "chat-a",
        [TEAM_ROLE_LABEL_KEY]: "developer",
      },
      createdAt: "2026-11-28T01:01:00.000Z",
      updatedAt: "2026-11-28T01:10:05.000Z",
    },
    {
      id: "chat-b",
      workspaceId: "wks_b",
      cwd: "/tmp/shared-repo",
      status: "idle",
      provider: "claude",
      model: "claude-opus-5-5",
      title: "对话 B",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      createdAt: "2026-11-28T01:02:00.000Z",
      updatedAt: "2026-11-28T01:06:00.000Z",
    },
    {
      id: "dev-b",
      workspaceId: "wks_b",
      cwd: "/tmp/shared-repo",
      status: "running",
      provider: "antigravity",
      model: "gemini-4-neon",
      title: "Dev B",
      labels: {
        "paseo.parent-agent-id": "chat-b",
        [TEAM_ROLE_LABEL_KEY]: "developer",
      },
      createdAt: "2026-11-28T01:03:00.000Z",
      updatedAt: "2026-11-28T01:10:01.000Z",
    },
  ]);

  const wsBWithStaleA = await buildConversationGraph(twoWsPaseo, {
    workspaceId: "wks_b",
    agentId: "chat-a",
    language: "zh",
  });
  assert.equal(wsBWithStaleA.rootAgentId, "chat-b");
  assert.equal(wsBWithStaleA.tree?.title, "对话 B");

  // When an explicit agentId is requested with a workspaceId that has NO team chat of its own
  // (e.g. mobile/cross-workspace navigation), resolve the explicit agent instead of returning empty!
  const explicitAgentCrossWs = await buildConversationGraph(twoWsPaseo, {
    workspaceId: "wks_empty_other",
    agentId: "chat-a",
    language: "zh",
  });
  assert.equal(explicitAgentCrossWs.rootAgentId, "chat-a");
  assert.equal(explicitAgentCrossWs.tree?.title, "对话 A");

  // Even though dev-a has a newer updatedAt than dev-b, chat-b was created later so order stays stable!
  const stableRunning = await listActiveTrees(twoWsPaseo, { language: "zh" });
  assert.deepEqual(
    stableRunning.map((tr) => tr.rootAgentId),
    ["chat-b", "chat-a"],
  );
});

test("resolveTeamGuideForCwd supports 4 dynamic reviewers, per-task count slicing, and proactive pre-flight fallback", async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-dyn-guide-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmp, "cfg");
  const cwd = path.join(tmp, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmp, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "Quad",
    teams: {
      Quad: {
        developer: {
          model: "antigravity/gemini-4-neon",
          fallbacks: [{ model: "codex/gpt-6.2-astra", thinking: "high" }],
        },
        codeReviewers: [
          {
            model: "claude/claude-opus-5-5",
            thinking: "high",
            fallbacks: [{ model: "antigravity/gemini-4-neon" }],
          },
          { model: "codex/gpt-6.2-astra", thinking: "high" },
          { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
          { model: "claude/claude-opus-5-5", thinking: "high" },
        ],
        separatePlanReviewers: false,
        planReviewers: [
          { model: "claude/claude-opus-5-5", thinking: "high" },
          { model: "codex/gpt-6.2-astra", thinking: "high" },
          { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
          { model: "claude/claude-opus-5-5", thinking: "high" },
        ],
        expert: { model: "codex/gpt-6.2-astra", thinking: "high" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [{ model: "codex/gpt-6.2-astra" }],
      maxHandoffs: 3,
    },
  });

  const baseMock = makeMockPaseo([]);
  // Inject listUsage where claude 5h is exhausted (100%)!
  (
    baseMock.paseo as unknown as {
      providers: { listUsage?: () => Promise<unknown> };
    }
  ).providers.listUsage = async () => ({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "five_hour", label: "5h", usedPct: 100 }],
      },
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "5h", label: "5h", usedPct: 10 }],
      },
      {
        providerId: "codex",
        status: "available",
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "5h", label: "5h", usedPct: 15 }],
      },
    ],
  });

  // Default lists all 4 reviewers so Coordinator can escalate on complex tasks,
  // marks #1/#2 as default and tags #3/#4 as complex/all-review only;
  // Reviewer #1 proactively switches claude -> antigravity backup!
  const allRes = await resolveTeamGuideForCwd(baseMock.paseo, cwd, {
    lang: "zh",
  });
  assert.match(allRes.guide, /Code Reviewer #1/);
  assert.match(allRes.guide, /Code Reviewer #4/);
  assert.match(allRes.guide, /slot=1/);
  assert.doesNotMatch(allRes.guide, /paseo-team\.perspective/);
  assert.match(
    allRes.guide,
    /Code Reviewer #1 \(Independent full-scope code review\): `role="code-reviewer", slot=1` · model=`antigravity\/gemini-4-neon`/,
  );
  assert.match(
    allRes.guide,
    /Code Reviewer #2 \(Independent full-scope code review · high-risk, escalation, or multi-review\):/,
  );
  assert.match(
    allRes.guide,
    /Code Reviewer #3 \(Independent full-scope code review · complex\/high-risk tasks or all-review only\):/,
  );
  assert.match(
    allRes.guide,
    /Code Reviewer #4 \(Independent full-scope code review · complex\/high-risk tasks or all-review only\):/,
  );
  assert.match(
    allRes.guide,
    /auto-switched from claude\/claude-opus-5-5 due to quota/,
  );

  // Explicit "all" override removes the complex-only tier tag on Code Reviewers so all 4 are dispatched unconditionally
  const explicitAllRes = await resolveTeamGuideForCwd(baseMock.paseo, cwd, {
    codeReviewerCount: "all",
    lang: "zh",
  });
  assert.match(
    explicitAllRes.guide,
    /Code Reviewer #3 \(Independent full-scope code review\):/,
  );
  assert.match(
    explicitAllRes.guide,
    /Code Reviewer #4 \(Independent full-scope code review\):/,
  );
  assert.doesNotMatch(
    explicitAllRes.guide,
    /Code Reviewer #[34].*complex\/high-risk tasks or all-review only/,
  );

  // Explicit count=2 takes only first 2 reviewers (and omits #3 and #4)
  const twoRes = await resolveTeamGuideForCwd(baseMock.paseo, cwd, {
    codeReviewerCount: 2,
    lang: "zh",
  });
  assert.match(twoRes.guide, /Code Reviewer #1/);
  assert.match(twoRes.guide, /Code Reviewer #2/);
  assert.doesNotMatch(twoRes.guide, /Code Reviewer #3/);
  assert.doesNotMatch(twoRes.guide, /Code Reviewer #4/);

  // Over-limit count clamps cleanly to available 4
  const clampedRes = await resolveTeamGuideForCwd(baseMock.paseo, cwd, {
    codeReviewerCount: 10,
    providerCooldowns: new Map([["antigravity", Date.now() + 60_000]]),
    lang: "en",
  });
  assert.match(clampedRes.guide, /Code Reviewer #4/);
  // Developer proactively switched from cooled-down antigravity -> codex backup!
  assert.match(
    clampedRes.guide,
    /Developer: `role="developer"` · model=`codex\/gpt-6\.2-astra`/,
  );
});

test("buildAgentTree renders parallel Developers with scopeLabel, keeps subagent handoff chains adjacent, and surfaces subagent recovery", () => {
  const map = new Map<string, LiveAgentRecord>([
    [
      "coord-1",
      {
        id: "coord-1",
        workspaceId: "w-par",
        parentAgentId: null,
        title: "并行拆分前后端模块",
        cwd: "/repo",
        status: "idle",
        provider: "claude",
        model: "claude-opus-5-5",
        thinkingOptionId: "high",
        labels: {},
        isTeamEnabled: true,
        isTeamSubagent: false,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T02:00:00Z",
        updatedAt: "2026-11-28T02:05:00Z",
      },
    ],
    [
      "dev-auth-old",
      {
        id: "dev-auth-old",
        workspaceId: "w-par",
        parentAgentId: "coord-1",
        title: "Developer: Auth API",
        cwd: "/repo",
        status: "error",
        provider: "claude",
        model: "claude-opus-5-5",
        thinkingOptionId: "high",
        labels: {
          [TEAM_ROLE_LABEL_KEY]: "developer",
          [TEAM_SCOPE_LABEL_KEY]: "auth-api",
          [LEGACY_TEAM_WAVE_LABEL_KEY]: "batch-1",
        },
        scopeLabel: "auth-api",
        groupId: "batch-1",
        handoffGroup: "dev-auth-old",
        handoffTo: "dev-auth-bak",
        isTeamEnabled: false,
        isTeamSubagent: true,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T02:01:00Z",
        updatedAt: "2026-11-28T02:02:00Z",
      },
    ],
    [
      "dev-ui",
      {
        id: "dev-ui",
        workspaceId: "w-par",
        parentAgentId: "coord-1",
        title: "Developer: Settings UI",
        cwd: "/repo",
        status: "running",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "xhigh",
        labels: {
          [TEAM_ROLE_LABEL_KEY]: "developer",
          [TEAM_SCOPE_LABEL_KEY]: "settings-ui",
          [TEAM_GROUP_LABEL_KEY]: "batch-1",
        },
        scopeLabel: "settings-ui",
        groupId: "batch-1",
        isTeamEnabled: false,
        isTeamSubagent: true,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T02:01:05Z",
        updatedAt: "2026-11-28T02:04:00Z",
      },
    ],
    [
      "dev-auth-bak",
      {
        id: "dev-auth-bak",
        workspaceId: "w-par",
        parentAgentId: "coord-1",
        title: "Developer: Auth API",
        cwd: "/repo",
        status: "running",
        provider: "codex",
        model: "gpt-6.2-astra",
        thinkingOptionId: "high",
        labels: {
          [TEAM_ROLE_LABEL_KEY]: "developer",
          [TEAM_SCOPE_LABEL_KEY]: "auth-api",
          [TEAM_GROUP_LABEL_KEY]: "batch-1",
        },
        scopeLabel: "auth-api",
        groupId: "batch-1",
        handoffGroup: "dev-auth-old",
        handoffFrom: "dev-auth-old",
        isTeamEnabled: false,
        isTeamSubagent: true,
        background: false,
        archivedAt: null,
        createdAt: "2026-11-28T02:02:30Z",
        updatedAt: "2026-11-28T02:05:00Z",
      },
    ],
  ]);

  const recoveryStates = new Map([
    [
      "dev-ui",
      {
        agentId: "dev-ui",
        role: "developer" as const,
        phase: "waiting_reset" as const,
        strategy: "wait_reset" as const,
        reason: "5h limit",
        updatedAt: "2026-11-28T02:05:00Z",
      },
    ],
  ]);

  const tree = buildAgentTree("coord-1", map, "zh", recoveryStates);
  assert.ok(tree);
  assert.equal(tree.layers.length, 2);
  // Logical parallel count is 2 (superseded dev-auth-old is not double-counted as a 3rd parallel dev!)
  assert.equal(tree.layers[1].title, "开发实现 · 2 路并行");
  // dev-auth-old and dev-auth-bak are placed adjacent in the same wave
  assert.deepEqual(
    tree.layers[1].nodes.map((n) => n.agentId),
    ["dev-auth-old", "dev-auth-bak", "dev-ui"],
  );
  assert.equal(tree.layers[1].nodes[1].scopeLabel, "auth-api");
  assert.equal(tree.layers[1].nodes[2].scopeLabel, "settings-ui");
  // Superseded dev-auth-old error must NOT inflate attentionCount!
  assert.equal(tree.attentionCount, 0);
  // Subagent recovery state surfaces on the tree
  assert.equal(tree.recovery?.agentId, "dev-ui");
  assert.equal(tree.recovery?.role, "developer");
});

test("createTeamDispatchTool creates role subagents with exact config/labels, reuses idle subagents, blocks busy queueing, and fences superseded coordinators", async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-dispatch-tool-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmp, "cfg");
  const cwd = path.join(tmp, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmp, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "标准",
    teams: {
      标准: {
        developer: {
          focus: "模块隔离",
          model: "antigravity/gemini-4-neon",
          thinking: "xhigh",
          mode: "full-access",
        },
        expert: {
          model: "claude/claude-opus-5-5",
          thinking: "high",
          mode: "bypassPermissions",
        },
        separatePlanReviewers: false,
        planReviewers: [
          {
            model: "codex/gpt-6.2-astra",
            thinking: "high",
            mode: "auto_default",
          },
        ],
        codeReviewers: [
          {
            focus: "风险 <A>[0]",
            model: "codex/gpt-6.2-astra",
            thinking: "high",
            speed: "priority",
            mode: "auto_default",
          },
          {
            model: "claude/claude-opus-5-5",
            thinking: "high",
            focus: "第二席",
          },
        ],
      },
    },
    projects: {},
  });

  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-1",
      {
        id: "coord-1",
        workspaceId: "wks_1",
        status: "running",
        title: "修复并发竞态",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
  ]);
  const createdPayloads: Array<Record<string, unknown>> = [];
  const sentPrompts: SentMessage[] = [];
  const sdk = offlineClient(sentPrompts);
  let seq = 0;

  const paseoMock = {
    providers: {
      async snapshot() {
        return {
          entries: [
            {
              provider: "antigravity",
              label: "Antigravity",
              status: "ready",
              modes: [{ id: "auto" }, { id: "full-access" }],
              models: [
                {
                  id: "gemini-4-neon",
                  label: "Gemini 4 Neon",
                  thinkingOptions: [{ id: "xhigh", label: "Extra" }],
                },
              ],
            },
            {
              provider: "claude",
              label: "Claude",
              status: "ready",
              modes: [{ id: "auto" }, { id: "bypassPermissions" }],
              models: [
                {
                  id: "claude-opus-5-5",
                  label: "Opus 5.5",
                  thinkingOptions: [{ id: "high", label: "High" }],
                },
              ],
            },
            {
              provider: "codex",
              label: "Codex",
              status: "ready",
              modes: [{ id: "auto-review" }, { id: "auto" }],
              models: [
                {
                  id: "gpt-6.2-astra",
                  label: "GPT-6.2-Astra",
                  thinkingOptions: [{ id: "high", label: "High" }],
                },
              ],
            },
          ],
        };
      },
    },
    workspaces: {
      ref(wsId: string) {
        return {
          agents: {
            async create(payload: Record<string, unknown>) {
              seq += 1;
              const id = `sub-${seq}`;
              createdPayloads.push({ wsId, id, ...payload });
              agents.set(id, {
                id,
                workspaceId: wsId,
                parentAgentId: (payload.parent as { id: string }).id,
                status: "running",
                labels: payload.labels,
                metadata: { ...(payload.metadata as Record<string, unknown>) },
              });
              return { id };
            },
          },
        };
      },
    },
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            const agent = agents.get(agentId);
            return agent ? { agent } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            const existing = agents.get(agentId);
            if (existing) {
              existing.metadata = {
                ...((existing.metadata as Record<string, unknown>) ?? {}),
                ...patch,
              };
            }
          },
          send: sdk.agents.ref(agentId).send,
        };
      },
    },
  };

  let lockEnters = 0;
  const tool = createTeamDispatchTool({
    runInCoordinatorLock: async (_paseo, _agent, task) => {
      lockEnters += 1;
      return task();
    },
    resolveCurrentSubagentId: async (_paseo, subId) =>
      subId === "sub-1-old" ? "sub-1" : subId,
  });

  // Schema exposes `group` (not `wave`) so normal & team chats never see wave terminology.
  const dispatchSchemaText = JSON.stringify(z.toJSONSchema(tool.input));
  assert.match(dispatchSchemaText, /"group"/);
  assert.doesNotMatch(dispatchSchemaText, /\bwave\b/i);

  // 1. Dispatch Developer + Code Reviewer #1 -> resolves modes & labels deterministically
  const devRes = await tool.execute(
    {
      role: "developer",
      prompt: "实现修复并跑单测",
      scope: "auth",
      group: "dev-1",
    },
    {
      agent: {
        id: "coord-1",
        workspaceId: "wks_1",
        parentAgentId: null,
        cwd,
        title: "修复并发竞态",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      paseo: paseoMock,
    } as never,
  );
  assert.notEqual(devRes.isError, true);
  assert.equal(
    (devRes.structuredContent as { workspaceId: string }).workspaceId,
    "wks_1",
  );
  assert.equal(createdPayloads.length, 1);
  assert.match(
    String(createdPayloads[0].prompt),
    /### User Role Instructions\n[^\n]*without overriding core role[^\n]*\n模块隔离\n\n实现修复/,
  );
  assert.doesNotMatch(
    String(createdPayloads[0].prompt),
    /full independent review/,
  );
  assert.deepEqual(createdPayloads[0].config, {
    provider: "antigravity/gemini-4-neon",
    modeId: "full-access",
    thinkingOptionId: "xhigh",
  });
  assert.deepEqual(createdPayloads[0].labels, {
    [TEAM_ROLE_LABEL_KEY]: "developer",
    [TEAM_SCOPE_LABEL_KEY]: "auth",
    [TEAM_GROUP_LABEL_KEY]: "dev-1",
  });
  assert.equal(
    (createdPayloads[0].labels as Record<string, unknown>)[
      LEGACY_TEAM_WAVE_LABEL_KEY
    ],
    undefined,
  );
  assert.equal(
    (createdPayloads[0].metadata as Record<string, unknown>)[
      TEAM_DISPATCHED_METADATA_KEY
    ],
    true,
  );

  const revRes = await tool.execute(
    {
      role: "code-reviewer",
      slot: 1,
      prompt: "独立全量审查",
      allowConcurrent: true,
    },
    {
      agent: {
        id: "coord-1",
        workspaceId: "wks_1",
        parentAgentId: null,
        cwd,
        title: "修复并发竞态",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      paseo: paseoMock,
    } as never,
  );
  assert.notEqual(revRes.isError, true);
  assert.deepEqual(createdPayloads[1].config, {
    provider: "codex/gpt-6.2-astra",
    modeId: "auto-review",
    thinkingOptionId: "high",
    options: { service_tier: "priority" },
  });
  assert.match(String(createdPayloads[1].prompt), /风险 <A>\[0\]/);
  assert.deepEqual(createdPayloads[1].labels, {
    [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
    [TEAM_SLOT_LABEL_KEY]: "0",
  });

  // 2. Rejects queueing onto a running subagent; succeeds once subagent is idle (including handoff chain resolution!)
  const busyRes = await tool.execute(
    { role: "developer", agentId: "sub-1", prompt: "过早排队" },
    {
      agent: {
        id: "coord-1",
        workspaceId: "wks_1",
        parentAgentId: null,
        cwd,
        title: "修复并发竞态",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      paseo: paseoMock,
    } as never,
  );
  assert.equal(busyRes.isError, true);
  assert.equal(sentPrompts.length, 0);

  agents.get("sub-1")!.status = "idle";
  const reuseRes = await tool.execute(
    { role: "developer", agentId: "sub-1-old", prompt: "根据审查意见返工" },
    {
      agent: {
        id: "coord-1",
        workspaceId: "wks_1",
        parentAgentId: null,
        cwd,
        title: "修复并发竞态",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      paseo: paseoMock,
    } as never,
  );
  assert.notEqual(reuseRes.isError, true);
  assert.equal(sentPrompts.length, 1);
  assert.equal(sentPrompts[0].agentId, "sub-1");
  assert.equal(sentPrompts[0].options.sourceAgentId, "coord-1");
  assert.equal(sentPrompts[0].options.activeTurnBehavior, "queue");

  assert.equal(sentPrompts[0].text, "根据审查意见返工");
  agents.get("sub-2")!.status = "idle";
  const followUp = "R2 只核验 R1 阻塞项和修复引入的回归。";
  for (const preset of [undefined, "deleted-preset"]) {
    const result = await tool.execute(
      {
        role: "code-reviewer",
        slot: 1,
        agentId: "sub-2",
        preset,
        prompt: followUp,
      },
      { agent: { ...agents.get("coord-1"), cwd }, paseo: paseoMock } as never,
    );
    assert.notEqual(result.isError, true);
    assert.equal(sentPrompts.at(-1)!.text, followUp);
    assert.doesNotMatch(
      result.text!,
      /paseo_team_roster|only to this dispatch/,
    );
    if (preset) assert.match(result.text!, /keeps its existing model/);
  }

  // 3. Rejects nested subagent calls AND rejects superseded coordinators after handoff
  const nestedRes = await tool.execute({ role: "expert", prompt: "nested" }, {
    agent: {
      id: "sub-1",
      workspaceId: "wks_1",
      parentAgentId: "coord-1",
      cwd,
      title: "Developer",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    paseo: paseoMock,
  } as never);
  assert.equal(nestedRes.isError, true);

  agents.get("coord-1")!.metadata = {
    [TEAM_ENABLED_METADATA_KEY]: true,
    [TEAM_HANDOFF_TO_METADATA_KEY]: "coord-2",
  };
  const fencedRes = await tool.execute(
    { role: "developer", agentId: "sub-1", prompt: "退位后越权发令" },
    {
      agent: {
        id: "coord-1",
        workspaceId: "wks_1",
        parentAgentId: null,
        cwd,
        title: "修复并发竞态",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      paseo: paseoMock,
    } as never,
  );
  assert.equal(fencedRes.isError, true);
  assert.match(fencedRes.text ?? "", /coord-2/);
  assert.equal(sentPrompts.length, 3);
  assert.ok(lockEnters >= 4);
});

test("toLiveAgentRecord reads paseo-team.group and falls back to legacy paseo-team.wave", () => {
  const fromNew = toLiveAgentRecord({
    id: "a-new",
    title: "Developer",
    labels: { [TEAM_GROUP_LABEL_KEY]: "dev-2" },
  });
  assert.equal(fromNew?.groupId, "dev-2");

  const fromLegacy = toLiveAgentRecord({
    id: "a-legacy",
    title: "Developer",
    labels: { [LEGACY_TEAM_WAVE_LABEL_KEY]: "legacy-1" },
  });
  assert.equal(fromLegacy?.groupId, "legacy-1");

  const prefersNew = toLiveAgentRecord({
    id: "a-both",
    title: "Developer",
    labels: {
      [TEAM_GROUP_LABEL_KEY]: "dev-current",
      [LEGACY_TEAM_WAVE_LABEL_KEY]: "dev-old",
    },
  });
  assert.equal(prefersNew?.groupId, "dev-current");
});

test("buildAgentTree preserves chronological groups across reused groupIds, resets review round per dev stage, and honors explicit reviewer slots", () => {
  const mkNode = (
    id: string,
    role: string,
    createdAt: string,
    updatedAt: string,
    status: LiveAgentRecord["status"],
    extra?: {
      group?: string;
      legacyGroup?: string;
      scope?: string;
      slot?: string;
      title?: string;
    },
  ): [string, LiveAgentRecord] => [
    id,
    {
      id,
      workspaceId: "w-seq",
      parentAgentId: "coord-seq",
      title: extra?.title ?? `${role}-${id}`,
      cwd: "/repo",
      status,
      provider: "codex",
      model: "gpt-6.2-astra",
      thinkingOptionId: "high",
      labels: {
        [TEAM_ROLE_LABEL_KEY]: role,
        ...(extra?.group ? { [TEAM_GROUP_LABEL_KEY]: extra.group } : {}),
        ...(extra?.legacyGroup
          ? { [LEGACY_TEAM_WAVE_LABEL_KEY]: extra.legacyGroup }
          : {}),
        ...(extra?.scope ? { [TEAM_SCOPE_LABEL_KEY]: extra.scope } : {}),
        ...(extra?.slot !== undefined
          ? { [TEAM_SLOT_LABEL_KEY]: extra.slot }
          : {}),
      },
      scopeLabel: extra?.scope ?? null,
      groupId: extra?.group ?? extra?.legacyGroup ?? null,
      isTeamEnabled: false,
      isTeamSubagent: true,
      background: false,
      archivedAt: null,
      createdAt,
      updatedAt,
    },
  ];

  const map = new Map<string, LiveAgentRecord>([
    [
      "coord-seq",
      {
        id: "coord-seq",
        workspaceId: "w-seq",
        parentAgentId: null,
        title: "多阶段因果拓扑核验",
        cwd: "/repo",
        status: "idle",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "xhigh",
        labels: {},
        isTeamEnabled: true,
        isTeamSubagent: false,
        background: false,
        archivedAt: null,
        createdAt: "2026-12-01T19:20:00Z",
        updatedAt: "2026-12-02T10:15:00Z",
      },
    ],
    mkNode(
      "dev-stage1",
      "developer",
      "2026-12-01T19:21:00Z",
      "2026-12-01T19:30:00Z",
      "closed",
      { legacyGroup: "dev-1", scope: "issue-3-stage1" },
    ),
    mkNode(
      "cr-s1-1",
      "code-reviewer",
      "2026-12-01T19:31:00Z",
      "2026-12-01T19:45:00Z",
      "closed",
      { slot: "0", title: "CR #1: 第一阶段" },
    ),
    mkNode(
      "exp-1",
      "expert",
      "2026-12-01T21:14:00Z",
      "2026-12-01T21:39:00Z",
      "closed",
      { title: "Expert: 升维方案" },
    ),
    mkNode(
      "pr-1",
      "plan-reviewer",
      "2026-12-01T21:40:00Z",
      "2026-12-01T21:55:00Z",
      "closed",
      { slot: "1", title: "PR #2: 方案审查" },
    ),
    // Hours later, Coordinator reuses `group: "dev-1"` for a brand-new minimal rewrite:
    // must NOT get pulled back into layer 1 as a fake "2 parallel" group!
    mkNode(
      "dev-minimal",
      "developer",
      "2026-12-02T06:26:00Z",
      "2026-12-02T07:10:00Z",
      "closed",
      { group: "dev-1", scope: "issue-3-minimal" },
    ),
    // Single targeted re-check dispatched to Reviewer #3 (`slot: "2"`):
    // must keep label `#3` instead of mislabeling as `#1`, and reset round title to `代码审查`!
    mkNode(
      "cr-min-slot2",
      "code-reviewer",
      "2026-12-02T07:13:00Z",
      "2026-12-02T07:30:00Z",
      "idle",
      { slot: "2", title: "CR (Final): 定向复核" },
    ),
    // A second distinct review batch on the SAME dev stage (same slot="2" spawned again) increments to Round 2
    mkNode(
      "cr-min-r2-slot2",
      "code-reviewer",
      "2026-12-02T07:40:00Z",
      "2026-12-02T07:50:00Z",
      "running",
      { slot: "2", title: "CR (R2): 二次核验" },
    ),
  ]);

  const zhTree = buildAgentTree("coord-seq", map, "zh");
  assert.ok(zhTree);
  assert.deepEqual(
    zhTree.layers.map((l) => ({
      id: l.layerId,
      title: l.title,
      nodeIds: l.nodes.map((n) => n.agentId),
      labels: l.nodes.map((n) => n.label),
    })),
    [
      {
        id: "coordinator",
        title: "主控协调",
        nodeIds: ["coord-seq"],
        labels: ["主控"],
      },
      {
        id: "developer-1",
        title: "开发实现",
        nodeIds: ["dev-stage1"],
        labels: ["开发者"],
      },
      {
        id: "code-reviewer-1",
        title: "代码审查",
        nodeIds: ["cr-s1-1"],
        labels: ["代码审查 #1"],
      },
      {
        id: "expert-1",
        title: "专家方案",
        nodeIds: ["exp-1"],
        labels: ["专家"],
      },
      {
        id: "plan-reviewer-1",
        title: "方案审查",
        nodeIds: ["pr-1"],
        labels: ["方案审查 #2"],
      },
      {
        id: "developer-2",
        title: "开发实现 · 第 2 阶段",
        nodeIds: ["dev-minimal"],
        labels: ["开发者"],
      },
      {
        id: "code-reviewer-2",
        title: "代码审查",
        nodeIds: ["cr-min-slot2"],
        labels: ["代码审查 #3"],
      },
      {
        id: "code-reviewer-3",
        title: "代码审查 · 第 2 轮",
        nodeIds: ["cr-min-r2-slot2"],
        labels: ["代码审查 #3"],
      },
    ],
  );

  const enTree = buildAgentTree("coord-seq", map, "en");
  assert.ok(enTree);
  assert.equal(enTree.layers[5].title, "Development · Stage 2");
  assert.equal(enTree.layers[6].title, "Code Review");
  assert.equal(enTree.layers[6].nodes[0].label, "Code Reviewer #3");
  assert.equal(enTree.layers[7].title, "Code Review · Round 2");
});

test("createTeamDispatchTool resolves unique 6+ char ID prefixes and returns reusable candidates on typo/miss", async (t) => {
  const tmp = mkdtempSync(
    path.join(os.tmpdir(), "paseo-team-dispatch-prefix-"),
  );
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmp, "cfg");
  const cwd = path.join(tmp, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmp, { recursive: true, force: true });
  });
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
        expert: { model: "antigravity/gemini-4-carbon", thinking: "high" },
        separatePlanReviewers: false,
        planReviewers: [{ model: "codex/gpt-6.2-astra", thinking: "high" }],
        codeReviewers: [{ model: "codex/gpt-6.2-astra", thinking: "high" }],
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "off",
      fallbacks: [],
      maxHandoffs: 2,
      triggerOnOverload: false,
    },
  });

  const expertId = "8387bc98-4f79-4211-a619-faf6f962923f";
  const devId = "293b8adc-c436-4786-81f1-973ddbdb318d";
  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-1",
      {
        id: "coord-1",
        workspaceId: "wks_1",
        status: "running",
        title: "撮合延迟落库",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
    [
      expertId,
      {
        id: expertId,
        workspaceId: "wks_1",
        parentAgentId: "coord-1",
        status: "idle",
        title: "Expert: 延迟落库方案",
        labels: {
          [TEAM_ROLE_LABEL_KEY]: "expert",
          "paseo.parent-agent-id": "coord-1",
        },
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
        updatedAt: "2026-12-03T15:00:00.000Z",
      },
    ],
    [
      devId,
      {
        id: devId,
        workspaceId: "wks_1",
        parentAgentId: "coord-1",
        status: "idle",
        title: "Developer: 异步落盘",
        labels: {
          [TEAM_ROLE_LABEL_KEY]: "developer",
          "paseo.parent-agent-id": "coord-1",
        },
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
        updatedAt: "2026-12-03T14:55:00.000Z",
      },
    ],
  ]);
  const sentPrompts: Array<{ agentId: string; text: string }> = [];

  const paseoMock = {
    agents: {
      async list() {
        return {
          entries: [...agents.values()].map((agent) => ({ agent })),
        };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            const agent = agents.get(agentId);
            return agent ? { agent } : null;
          },
          async setMetadata() {},
          async send(text: string) {
            sentPrompts.push({ agentId, text });
          },
        };
      },
    },
  };

  const tool = createTeamDispatchTool();
  const ctx = {
    agent: {
      id: "coord-1",
      workspaceId: "wks_1",
      parentAgentId: null,
      cwd,
      title: "撮合延迟落库",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    paseo: paseoMock,
  } as never;

  // 1. Unique 8-char prefix resolves cleanly to the real expertId
  const prefixRes = await tool.execute(
    { role: "expert", agentId: "8387bc98", prompt: "合并评审意见定稿" },
    ctx,
  );
  assert.notEqual(prefixRes.isError, true);
  assert.equal(sentPrompts.length, 1);
  assert.equal(sentPrompts[0].agentId, expertId);

  // 2. Typo on full UUID (e.g. last 2 chars transposed) refuses to guess silently
  //    and lists reusable team subagents with matching role ranked first
  const typoRes = await tool.execute(
    {
      role: "expert",
      agentId: "8387bc98-4f79-4211-a619-faf6f96292f0",
      prompt: "合并评审意见定稿",
    },
    ctx,
  );
  assert.equal(typoRes.isError, true);
  assert.match(typoRes.text ?? "", /8387bc98-4f79-4211-a619-faf6f962923f/);
  assert.match(typoRes.text ?? "", /293b8adc-c436-4786-81f1-973ddbdb318d/);
  const expertPos = (typoRes.text ?? "").indexOf(expertId);
  const devPos = (typoRes.text ?? "").indexOf(devId);
  assert.ok(expertPos >= 0 && devPos > expertPos);
  assert.equal(sentPrompts.length, 1);
});

test("toLiveAgentRecord keeps running status for request_user_input_async while flagging blocking permissions", () => {
  const asyncQuestion = {
    id: "permission-case-1",
    kind: "question",
    name: "request_user_input_async",
  };
  const blockingTool = {
    id: "perm-tool-1",
    kind: "tool",
    name: "shell",
  };
  assert.equal(isAsyncQuestionPermission(asyncQuestion), true);
  assert.equal(isAsyncQuestionPermission(blockingTool), false);

  const runningWithAsyncQ = toLiveAgentRecord({
    id: "dev-1",
    status: "running",
    provider: "codex",
    pendingPermissions: [asyncQuestion],
  });
  assert.equal(runningWithAsyncQ?.status, "running");

  const runningWithBlocking = toLiveAgentRecord({
    id: "dev-2",
    status: "running",
    provider: "codex",
    pendingPermissions: [asyncQuestion, blockingTool],
  });
  assert.equal(runningWithBlocking?.status, "awaiting_permission");
});

test("createTeamDispatchTool resumes unarchived persisted closed subagents, rejects archived/non-resumable, and supports static guide mode", async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-closed-reuse-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmp, "cfg");
  const cwd = path.join(tmp, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmp, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: {
          model: "claude/claude-opus-5-5",
          fallbacks: [{ model: "codex/gpt-6.2-astra" }],
        },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "codex/gpt-6.2-astra" }],
        planReviewers: [{ model: "codex/gpt-6.2-astra" }],
      },
    },
    projects: {},
  });

  const resumableId = "0a0edc72-5082-455c-a0f3-bacbcd915a85";
  const archivedId = "11111111-2222-3333-4444-555555555555";
  const nonPersistId = "22222222-3333-4444-5555-666666666666";

  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-1",
      {
        id: "coord-1",
        workspaceId: "wks_1",
        status: "running",
        provider: "antigravity",
        title: "任务测试",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
    [
      resumableId,
      {
        id: resumableId,
        workspaceId: "wks_1",
        parentAgentId: "coord-1",
        status: "closed",
        archivedAt: null,
        capabilities: { supportsSessionPersistence: true },
        persistence: { provider: "antigravity", sessionId: "sess-1" },
        title: "Expert",
        labels: { [TEAM_ROLE_LABEL_KEY]: "expert" },
        metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
      },
    ],
    [
      archivedId,
      {
        id: archivedId,
        workspaceId: "wks_1",
        parentAgentId: "coord-1",
        status: "closed",
        archivedAt: "2026-12-06T12:00:00Z",
        capabilities: { supportsSessionPersistence: true },
        title: "Archived Expert",
        labels: { [TEAM_ROLE_LABEL_KEY]: "expert" },
      },
    ],
    [
      nonPersistId,
      {
        id: nonPersistId,
        workspaceId: "wks_1",
        parentAgentId: "coord-1",
        status: "closed",
        archivedAt: null,
        capabilities: { supportsSessionPersistence: false },
        title: "Ephemeral Expert",
        labels: { [TEAM_ROLE_LABEL_KEY]: "expert" },
      },
    ],
  ]);

  assert.equal(isResumableClosedAgent(agents.get(resumableId)), true);
  assert.equal(isResumableClosedAgent(agents.get(archivedId)), false);
  assert.equal(isResumableClosedAgent(agents.get(nonPersistId)), false);

  const sent: Array<{ agentId: string; text: string }> = [];
  let failResumeOnce = false;
  let usageCalls = 0;

  const paseoMock = {
    providers: {
      async snapshot() {
        return {
          entries: [
            {
              provider: "claude",
              label: "Claude",
              status: "ready",
              modes: ["auto"],
              models: [],
            },
            {
              provider: "codex",
              label: "Codex",
              status: "ready",
              modes: ["auto"],
              models: [],
            },
          ],
        };
      },
      async listUsage() {
        usageCalls += 1;
        return {
          providers: [
            {
              providerId: "claude",
              status: "available",
              windows: [{ id: "5h", usedPct: 100 }],
            },
          ],
        };
      },
    },
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            if (agentId === "err-read") throw new Error("daemon unavailable");
            const a = agents.get(agentId);
            return a ? { agent: a } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            const a = agents.get(agentId);
            if (a)
              a.metadata = {
                ...((a.metadata as Record<string, unknown>) ?? {}),
                ...patch,
              };
          },
          async send(text: string) {
            if (failResumeOnce) {
              failResumeOnce = false;
              throw new Error("provider session corrupt");
            }
            sent.push({ agentId, text });
          },
        };
      },
    },
  };

  // Static guide mode (used in agent.open.before) skips live quota churn and adapts provider tool names
  const staticGuide = await resolveTeamGuideForCwd(paseoMock as never, cwd, {
    provider: "antigravity",
    providerCooldowns: new Map([["claude", Date.now() + 60_000]]),
    includeLiveQuotaStatus: false,
    lang: "zh",
  });
  assert.equal(usageCalls, 0);
  assert.doesNotMatch(staticGuide.guide, /限额中/);
  assert.match(staticGuide.guide, /mcp_paseo_paseo_team_dispatch/);

  const tool = createTeamDispatchTool();
  const ctx = {
    agent: {
      id: "coord-1",
      workspaceId: "wks_1",
      parentAgentId: null,
      provider: "antigravity",
      cwd,
      title: "任务测试",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    paseo: paseoMock,
  } as never;

  // 1. Exact ID resumes persisted closed subagent cleanly
  const resumed = await tool.execute(
    { role: "expert", agentId: resumableId, prompt: "继续修订方案" },
    ctx,
  );
  assert.notEqual(resumed.isError, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].agentId, resumableId);
  assert.equal(
    (resumed.structuredContent as { resumedFromClosed?: boolean })
      ?.resumedFromClosed,
    true,
  );

  // 2. Prefix match also finds resumable closed subagent
  const resumedByPrefix = await tool.execute(
    { role: "expert", agentId: "0a0edc72", prompt: "按前缀续做" },
    ctx,
  );
  assert.notEqual(resumedByPrefix.isError, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].agentId, resumableId);

  // 3. Recovery failure returns actionable error without silent crash
  failResumeOnce = true;
  const resumeErr = await tool.execute(
    { role: "expert", agentId: resumableId, prompt: "触发恢复失败" },
    ctx,
  );
  assert.equal(resumeErr.isError, true);
  assert.match(resumeErr.text ?? "", /provider session corrupt/);

  // 4. Archived, non-resumable closed, and refresh-failed return distinct reasons
  const archErr = await tool.execute(
    { role: "expert", agentId: archivedId, prompt: "续做归档" },
    ctx,
  );
  assert.equal(archErr.isError, true);
  assert.match(archErr.text ?? "", /archived/i);

  const nonPersistErr = await tool.execute(
    { role: "expert", agentId: nonPersistId, prompt: "续做非持久化" },
    ctx,
  );
  assert.equal(nonPersistErr.isError, true);
  assert.match(nonPersistErr.text ?? "", /persistence unavailable/i);

  const readErr = await tool.execute(
    { role: "expert", agentId: "err-read", prompt: "读取失败" },
    ctx,
  );
  assert.equal(readErr.isError, true);
  assert.match(readErr.text ?? "", /daemon unavailable/i);
});

test("createTeamDispatchTool forwards code-reviewer prompt verbatim without auto-attaching diff index", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-verbatim-rev-"));
  const cwd = path.join(dir, "repo");
  mkdirSync(cwd, { recursive: true });
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-5.4" },
        expert: { model: "claude/claude-opus-4-6" },
        codeReviewers: [{ model: "claude/claude-opus-4-6" }],
        planReviewers: [{ model: "claude/claude-opus-4-6" }],
      },
    },
    projects: {},
  });

  const sentPrompts: string[] = [];
  const fakePaseo = {
    providers: { list: async () => ({ providers: [] }) },
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({
        id,
        refresh: async () => ({
          agent: {
            id,
            cwd,
            workspaceId: "ws-1",
            provider: "claude",
            status: "idle",
            parentAgentId: id === "rev-new-1" ? "coord-1" : null,
            metadata: { [TEAM_SUBAGENT_METADATA_KEY]: id === "rev-new-1" },
            labels: {},
            capabilities: { supportsSessionPersistence: true },
          },
        }),
        send: async (prompt: string) => {
          sentPrompts.push(prompt);
        },
      }),
      create: async (payload: { prompt?: string }) => {
        if (payload.prompt) sentPrompts.push(payload.prompt);
        return { id: "rev-new-1" };
      },
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (payload: { prompt?: string }) => {
            if (payload.prompt) sentPrompts.push(payload.prompt);
            return { id: "rev-new-1" };
          },
        },
      }),
    },
  };

  const tool = createTeamDispatchTool();
  const originalPrompt = "请独立全量审查本次改动，不要遗漏边界。";
  await tool.execute({ role: "code-reviewer", prompt: originalPrompt }, {
    paseo: fakePaseo as never,
    agent: {
      id: "coord-1",
      cwd,
      workspaceId: "ws-1",
      provider: "claude",
    } as never,
  } as never);
  await tool.execute(
    { role: "code-reviewer", agentId: "rev-new-1", prompt: "请复审 R2。" },
    {
      paseo: fakePaseo as never,
      agent: {
        id: "coord-1",
        cwd,
        workspaceId: "ws-1",
        provider: "claude",
      } as never,
    } as never,
  );

  assert.deepEqual(sentPrompts, [originalPrompt, "请复审 R2。"]);
});

test("SDK kickoff restores rejected directives, preserves a running task on lost ACK and resolves live roster sections", async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-kickoff-"));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmp;
  t.after(() => {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    rmSync(tmp, { recursive: true, force: true });
  });
  saveConfig({
    schemaVersion: 5,
    default: "Old",
    projects: {},
    teams: {
      Old: readyPreset,
      New: {
        ...readyPreset,
        coordinatorFocus: "release risks",
        developer: { model: "codex/gpt-6.2-astra" },
      },
    },
  });
  const previous = {
    [TEAM_ENABLED_METADATA_KEY]: false,
    [TEAM_DIRECTIVES_METADATA_KEY]: { teamOverride: "Old", skipReview: true },
    unrelated: "keep",
  };
  const agent = {
    id: "coord",
    cwd: tmp,
    status: "idle",
    provider: "claude",
    metadata: previous,
  };
  const sent: SentMessage[] = [];
  let response = "reject";
  const empty = { ...agent, id: "empty", metadata: {} };
  const sdk = offlineClient(sent, {
    agents: new Map<string, Record<string, unknown>>([
      [agent.id, agent],
      [empty.id, empty],
    ]),
    accept() {
      if (response === "timeout") {
        agent.status = "running";
        throw new Error("request timeout");
      }
      return response === "ok";
    },
  });
  const paseo = Object.assign({}, makeMockPaseo().paseo, {
    agents: sdk.agents,
  });
  const input = {
    cwd: tmp,
    agentId: "coord",
    rawArgs: "use preset New, fix tests with review",
  };
  await assert.rejects(
    startTeamTask(paseo, input),
    /sendAgentMessage rejected/,
  );
  assert.deepEqual(agent.metadata, previous);
  await assert.rejects(
    startTeamTask(paseo, { ...input, agentId: empty.id }),
    /sendAgentMessage rejected/,
  );
  assert.deepEqual(empty.metadata, {});
  response = "timeout";
  await assert.rejects(startTeamTask(paseo, input), /request timeout/);
  assert.deepEqual(agent.metadata, {
    ...previous,
    [TEAM_ENABLED_METADATA_KEY]: true,
    [TEAM_DIRECTIVES_METADATA_KEY]: {
      teamOverride: "New",
      requireReview: true,
    },
  });
  const kickoff = sent.at(-1)!.text;
  assert.match(kickoff, /^\[Team Kickoff\]\nGoal: .*\nActive Preset: `New`/);
  assert.match(kickoff, /Explicit User Constraints/);
  assert.match(kickoff, /### User Role Instructions[\s\S]*release risks/);
  assert.match(kickoff, /mcp__paseo__paseo_team_roster/);
  assert.doesNotMatch(kickoff, /Mode Protocol|git diff/);
  const tool = createRosterTool();
  const context = { agent: { ...agent, metadata: previous }, paseo } as never;
  const protocol = (await tool.execute({ section: "protocol" }, context)).text!;
  assert.match(protocol, /Mode Protocol/);
  assert.doesNotMatch(
    protocol,
    /Active Preset|Team Roster|gemini-4-neon|Explicit User Constraints/,
  );
  const all = (await tool.execute({}, context)).text!;
  assert.ok(all.startsWith(protocol));
  assert.match(all, /Active Preset: `New`/);
  const staleHost = {
    agent,
    paseo: Object.assign({}, paseo, {
      agents: {
        ref: () => ({
          async refresh() {
            throw new Error("host unavailable");
          },
        }),
      },
    }),
  } as never;
  const cached = await tool.execute({}, staleHost);
  assert.notEqual(cached.isError, true);
  assert.match(cached.text!, /Active Preset: `New`/);
  assert.equal((await tool.execute({ section: "all" }, context)).text, all);
  const roster = (
    await tool.execute(
      { section: "roster", rawArgs: "use preset Old" },
      context,
    )
  ).text!;
  assert.match(roster, /Developer: .*gemini-4-neon/);
  for (const args of [
    { rawArgs: "review tests" },
    { preset: "New", rawArgs: "use preset Old" },
  ]) {
    assert.match(
      (await tool.execute({ section: "roster", ...args }, context)).text!,
      /Developer: .*codex\/gpt-6.2-astra/,
    );
  }
  assert.doesNotMatch(
    roster,
    /Mode Protocol|Explicit User Constraints|automatic failover/,
  );
  assert.match(
    (await tool.execute({ section: "roster", preset: "Old" }, context)).text!,
    /gemini-4-neon/,
  );
  agent.status = "idle";
  response = "ok";
  await startTeamTask(paseo, { ...input, rawArgs: "Add tests" });
  // Task-scoped flags (e.g. requireReview) are cleared, while conversation-scoped teamOverride stays pinned.
  assert.deepEqual(agent.metadata[TEAM_DIRECTIVES_METADATA_KEY], {
    teamOverride: "Old",
  });
  assert.match(
    (await tool.execute({ section: "roster" }, context)).text!,
    /gemini-4-neon/,
  );
});

test("real SDK rejects anonymous queue and adapts agent queue to legacy host capabilities", async () => {
  const sent: SentMessage[] = [];
  await assert.rejects(
    offlineClient(sent)
      .agents.ref("coord")
      .send("x", { activeTurnBehavior: "queue" }),
    /needs an agent sender/,
  );
  await assert.rejects(
    offlineClient(sent, { provenance: false })
      .agents.ref("coord")
      .send("x", { sourceAgentId: "dev", activeTurnBehavior: "queue" }),
    /agent provenance/,
  );
  assert.equal(sent.length, 0);
  await offlineClient(sent, { behaviors: false })
    .agents.ref("coord")
    .send("x", { sourceAgentId: "dev", activeTurnBehavior: "queue" });
  assert.equal(sent[0].options.sourceAgentId, "dev");
  assert.equal(sent[0].options.activeTurnBehavior, undefined);
  const rejecting = offlineClient(sent, { accept: () => false });
  await assert.rejects(
    sendFromAgent(rejecting.agents.ref("coord"), "x", "dev"),
    /sendAgentMessage rejected/,
  );
  assert.equal(sent.length, 2);
  assert.equal(sent[1].options.sourceAgentId, "dev");

  // Antigravity coordinator callbacks steer deferred wait turns; non-Antigravity stay queued.
  assert.equal(coordinatorCallbackBehavior("antigravity"), "steer");
  assert.equal(
    coordinatorCallbackBehavior("antigravity/gemini-4-neon"),
    "steer",
  );
  assert.equal(coordinatorCallbackBehavior("claude"), "queue");
  assert.equal(coordinatorCallbackBehavior("codex/gpt-6"), "queue");
  assert.equal(coordinatorCallbackBehavior(undefined), "queue");

  const steerModern: SentMessage[] = [];
  assert.equal(
    await sendFromAgent(
      offlineClient(steerModern).agents.ref("coord"),
      "question",
      "dev",
      "msg-steer-1",
      "steer",
    ),
    true,
  );
  assert.equal(steerModern[0].options.sourceAgentId, "dev");
  assert.equal(steerModern[0].options.activeTurnBehavior, "steer");

  // Legacy hosts without agentActiveTurnBehaviors fall back cleanly from steer to queue.
  const steerLegacyBehaviors: SentMessage[] = [];
  assert.equal(
    await sendFromAgent(
      offlineClient(steerLegacyBehaviors, { behaviors: false }).agents.ref(
        "coord",
      ),
      "question",
      "dev",
      "msg-steer-2",
      "steer",
    ),
    true,
  );
  assert.equal(steerLegacyBehaviors[0].options.sourceAgentId, "dev");
  assert.equal(steerLegacyBehaviors[0].options.activeTurnBehavior, undefined);

  // Legacy hosts without provenance fall back cleanly from steer to idle check + plain send.
  const steerLegacyProv: SentMessage[] = [];
  const legacyAgents = new Map<string, Record<string, unknown>>([
    ["coord-busy", { id: "coord-busy", status: "running" }],
    ["coord-idle", { id: "coord-idle", status: "idle" }],
  ]);
  const legacyClient = offlineClient(steerLegacyProv, {
    provenance: false,
    behaviors: false,
    agents: legacyAgents,
  });
  assert.equal(
    await sendFromAgent(
      legacyClient.agents.ref("coord-busy"),
      "q",
      "dev",
      "msg-steer-3",
      "steer",
    ),
    false,
  );
  assert.equal(steerLegacyProv.length, 0);
  assert.equal(
    await sendFromAgent(
      legacyClient.agents.ref("coord-idle"),
      "q",
      "dev",
      "msg-steer-4",
      "steer",
    ),
    true,
  );
  assert.equal(steerLegacyProv.length, 1);
  assert.equal(steerLegacyProv[0].options.sourceAgentId, undefined);
  assert.equal(steerLegacyProv[0].options.activeTurnBehavior, undefined);
});

test("devops role is optional for startup, falls back cleanly to developer when unset, uses dedicated spec when set, and renders bilingual graph labels", async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-devops-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmp, "cfg");
  const cwd = path.join(tmp, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmp, { recursive: true, force: true });
  });

  // Unset or auto devops never blocks startup
  assert.deepEqual(
    unsetRoles({
      developer: { model: "codex/gpt-6" },
      expert: { model: "claude/opus" },
      codeReviewers: [{ model: "claude/opus" }],
      planReviewers: [{ model: "claude/opus" }],
    }),
    [],
  );
  assert.deepEqual(
    unsetRoles({
      developer: { model: "codex/gpt-6" },
      devops: { model: "auto" },
      expert: { model: "claude/opus" },
      codeReviewers: [{ model: "claude/opus" }],
      planReviewers: [{ model: "claude/opus" }],
    }),
    [],
  );

  // memberSpec preserves devops-specific fallbacks even when devops model follows developer
  assert.deepEqual(
    memberSpec(
      {
        developer: {
          model: "codex/gpt-6",
          mode: "full-access",
          fallbacks: [{ model: "claude/opus" }],
        },
        devops: {
          model: "auto",
          focus: "read-only SSH",
          fallbacks: [{ model: "antigravity/gemini-4-neon" }],
        },
        expert: { model: "claude/opus" },
        codeReviewers: [{ model: "claude/opus" }],
        planReviewers: [{ model: "claude/opus" }],
      },
      "devops",
      0,
    ),
    {
      model: "codex/gpt-6",
      mode: "full-access",
      focus: "read-only SSH",
      fallbacks: [{ model: "antigravity/gemini-4-neon" }],
    },
  );

  // inferTeamRole recognizes devops labels and EN/ZH title prefixes
  assert.equal(
    inferTeamRole({ labels: { [TEAM_ROLE_LABEL_KEY]: "devops" } }),
    "devops",
  );
  assert.equal(inferTeamRole({ title: "DevOps (prod)" }), "devops");
  assert.equal(inferTeamRole({ title: "[运维部署] 检查服务状态" }), "devops");
  assert.equal(inferTeamRole({ title: "运维：查看日志" }), "devops");

  // 1. Preset WITHOUT devops: roster annotates fallback, dispatch inherits developer config + labels role="devops"
  saveConfig({
    schemaVersion: 5,
    default: "NoOps",
    teams: {
      NoOps: {
        developer: {
          model: "codex/gpt-6",
          thinking: "high",
          mode: "auto",
          speed: "flex",
          focus: "TypeScript strictness",
        },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
      WithOps: {
        developer: { model: "codex/gpt-6", thinking: "high", mode: "auto" },
        devops: {
          model: "claude/claude-sonnet-5-5",
          thinking: "medium",
          mode: "auto-review",
          speed: false,
          focus: "systemd & docker health",
        },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
  });

  const createdPayloads: Array<Record<string, unknown>> = [];
  const paseoMock = {
    providers: {
      snapshot: async () => ({
        entries: [
          {
            provider: "codex",
            label: "Codex",
            status: "ready",
            modes: ["auto", "full-access"],
            models: [
              {
                id: "gpt-6",
                label: "GPT-6",
                thinkingOptions: [{ id: "high", label: "High" }],
              },
            ],
          },
          {
            provider: "claude",
            label: "Claude",
            status: "ready",
            modes: ["auto-review", "auto"],
            models: [
              {
                id: "claude-sonnet-5-5",
                label: "Sonnet",
                thinkingOptions: [{ id: "medium", label: "Medium" }],
              },
              {
                id: "claude-opus-5-5",
                label: "Opus",
                thinkingOptions: [{ id: "high", label: "High" }],
              },
            ],
          },
        ],
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (payload: Record<string, unknown>) => {
            createdPayloads.push(payload);
            return { id: `ops-${createdPayloads.length}` };
          },
        },
      }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({
          agent: {
            id,
            workspaceId: "wks_ops",
            title: "部署巡检",
            metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
          },
        }),
        setMetadata: async () => {},
      }),
    },
  } as never;

  const fallbackGuide = await resolveTeamGuideForCwd(paseoMock, cwd);
  assert.match(
    fallbackGuide.guide,
    /- DevOps \(.*falls back to Developer model\): `role="devops"` · model=`codex\/gpt-6`/,
  );

  const dedicatedGuide = await resolveTeamGuideForCwd(paseoMock, cwd, {
    teamOverride: "WithOps",
  });
  assert.match(
    dedicatedGuide.guide,
    /- DevOps \(ops\/SSH inspection, logs\/processes\/containers, deployments & verification\): `role="devops"` · model=`claude\/claude-sonnet-5-5`/,
  );
  assert.doesNotMatch(dedicatedGuide.guide, /falls back to Developer model/);

  const dispatch = createTeamDispatchTool();
  const ctx = {
    agent: {
      id: "coord-ops",
      workspaceId: "wks_ops",
      parentAgentId: null,
      cwd,
      title: "检查线上服务",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    paseo: paseoMock,
  } as never;

  // Dispatching role="devops" when unset falls back to Developer model/thinking/mode without leaking Developer coding focus
  const resFallback = await dispatch.execute(
    { role: "devops", scope: "staging", prompt: "Check systemd status" },
    ctx,
  );
  assert.notEqual(resFallback.isError, true);
  assert.match(resFallback.text ?? "", /Dispatched DevOps \(staging\)/);
  assert.deepEqual(createdPayloads[0].config, {
    provider: "codex/gpt-6",
    modeId: "auto",
    thinkingOptionId: "high",
    options: { service_tier: "flex" },
  });
  assert.equal(
    (createdPayloads[0].labels as Record<string, string>)[TEAM_ROLE_LABEL_KEY],
    "devops",
  );
  assert.doesNotMatch(
    String(createdPayloads[0].prompt),
    /TypeScript strictness/,
  );

  // Dispatching role="devops" with dedicated preset.devops uses its own model/mode/thinking/focus
  const resDedicated = await dispatch.execute(
    {
      role: "devops",
      preset: "WithOps",
      prompt: "Check container health",
    },
    ctx,
  );
  assert.notEqual(resDedicated.isError, true);
  assert.deepEqual(createdPayloads[1].config, {
    provider: "claude/claude-sonnet-5-5",
    modeId: "auto-review",
    thinkingOptionId: "medium",
    options: { fast_mode: false },
  });
  assert.match(
    String(createdPayloads[1].prompt),
    /### User Role Instructions\n[^\n]*without overriding core role[^\n]*\nsystemd & docker health\n\nCheck container health/,
  );

  // Live DAG renders localized DevOps node and layer titles in EN and ZH
  const liveMap = new Map<string, LiveAgentRecord>([
    [
      "coord-ops",
      {
        id: "coord-ops",
        workspaceId: "wks_ops",
        parentAgentId: null,
        title: "Deploy check",
        cwd,
        status: "idle",
        provider: "claude",
        model: "claude-opus-5-5",
        thinkingOptionId: null,
        labels: {},
        isTeamEnabled: true,
        isTeamSubagent: false,
        background: false,
        archivedAt: null,
        createdAt: "2026-12-13T10:00:00.000Z",
        updatedAt: "2026-12-13T10:01:00.000Z",
      },
    ],
    [
      "ops-1",
      {
        id: "ops-1",
        workspaceId: "wks_ops",
        parentAgentId: "coord-ops",
        title: "DevOps (staging)",
        cwd,
        status: "running",
        provider: "codex",
        model: "gpt-6",
        thinkingOptionId: null,
        labels: {
          "paseo.parent-agent-id": "coord-ops",
          [TEAM_ROLE_LABEL_KEY]: "devops",
          [TEAM_SCOPE_LABEL_KEY]: "staging",
        },
        isTeamEnabled: false,
        isTeamSubagent: true,
        scopeLabel: "staging",
        background: false,
        archivedAt: null,
        createdAt: "2026-12-13T10:00:10.000Z",
        updatedAt: "2026-12-13T10:01:00.000Z",
      },
    ],
  ]);
  const zhTree = buildAgentTree("coord-ops", liveMap, "zh")!;
  assert.equal(zhTree.layers[1].title, "运维部署");
  assert.equal(zhTree.layers[1].nodes[0].role, "devops");
  assert.equal(zhTree.layers[1].nodes[0].label, "运维部署");

  const enTree = buildAgentTree("coord-ops", liveMap, "en")!;
  assert.equal(enTree.layers[1].title, "DevOps");
  assert.equal(enTree.layers[1].nodes[0].label, "DevOps");
});

test("setConversationPreset persists zero-turn overrides, preserves other directives, resets to default, and blocks subagents/superseded coordinators", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-preset-rpc-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, "config");
  const cwd = path.join(tmpDir, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: {
      Standard: readyPreset,
      Fast: {
        developer: { model: "codex/gpt-6.2-astra", thinking: "high" },
        expert: { model: "claude/claude-opus-5-5", thinking: "high" },
        codeReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
      },
      Incomplete: {
        developer: { model: "auto" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "auto" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "auto" }],
      },
    },
  });

  const sent: SentMessage[] = [];
  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-1",
      {
        id: "coord-1",
        workspaceId: "wks_1",
        cwd,
        status: "idle",
        provider: "claude",
        model: "claude-opus-5-5",
        title: "Main task",
        labels: {},
        metadata: {
          [TEAM_ENABLED_METADATA_KEY]: true,
          [TEAM_DIRECTIVES_METADATA_KEY]: {
            requireReview: true,
            useExpert: true,
            codeReviewerCount: 2,
          },
        },
      },
    ],
    [
      "sub-1",
      {
        id: "sub-1",
        workspaceId: "wks_1",
        parentAgentId: "coord-1",
        cwd,
        status: "idle",
        title: "Developer",
        labels: {
          "paseo.parent-agent-id": "coord-1",
          [TEAM_ROLE_LABEL_KEY]: "developer",
        },
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
    ],
    [
      "coord-old",
      {
        id: "coord-old",
        workspaceId: "wks_1",
        cwd,
        status: "idle",
        title: "Old coordinator",
        labels: {},
        metadata: {
          [TEAM_ENABLED_METADATA_KEY]: true,
          [TEAM_HANDOFF_TO_METADATA_KEY]: "coord-new",
        },
      },
    ],
  ]);
  const paseo = offlineClient(sent, { agents });

  // 1. Switch to Fast: preserves other directives, sends ZERO messages
  const switched = await setConversationPreset(paseo, {
    agentId: "coord-1",
    cwd,
    preset: "Fast",
    language: "zh",
  });
  assert.deepEqual(switched, {
    agentId: "coord-1",
    effectiveTeamName: "Fast",
    overrideTeamName: "Fast",
    unsetRoles: [],
  });
  assert.equal(sent.length, 0);
  const coordMeta = agents.get("coord-1")!.metadata as Record<string, unknown>;
  assert.equal(coordMeta[TEAM_ENABLED_METADATA_KEY], true);
  assert.deepEqual(coordMeta[TEAM_DIRECTIVES_METADATA_KEY], {
    requireReview: true,
    useExpert: true,
    codeReviewerCount: 2,
    teamOverride: "Fast",
  });

  // 2. Non-existent preset throws localized error listing available presets
  await assert.rejects(
    () =>
      setConversationPreset(paseo, {
        agentId: "coord-1",
        cwd,
        preset: "MissingPreset",
        language: "zh",
      }),
    /预设「MissingPreset」不存在。可用预设：Standard、Fast、Incomplete。/,
  );
  await assert.rejects(
    () =>
      setConversationPreset(paseo, {
        agentId: "coord-1",
        cwd,
        preset: "MissingPreset",
        language: "en",
      }),
    /Preset "MissingPreset" does not exist\. Available presets: Standard, Fast, Incomplete\./,
  );
  // Failed switch does not mutate existing override
  assert.equal(
    (
      (agents.get("coord-1")!.metadata as Record<string, unknown>)[
        TEAM_DIRECTIVES_METADATA_KEY
      ] as Record<string, unknown>
    ).teamOverride,
    "Fast",
  );

  // 3. Preset with unset required roles reports unsetRoles cleanly without silent swallowing
  const incompleteRes = await setConversationPreset(paseo, {
    agentId: "coord-1",
    cwd,
    preset: "Incomplete",
    language: "zh",
  });
  assert.equal(incompleteRes.effectiveTeamName, "Incomplete");
  assert.equal(incompleteRes.overrideTeamName, "Incomplete");
  assert.deepEqual(incompleteRes.unsetRoles, [
    "开发者",
    "代码审查 #1",
    "方案审查 #1",
  ]);
  assert.equal(sent.length, 0);

  // 4. Reset to default removes only teamOverride and keeps all other directives
  const resetRes = await setConversationPreset(paseo, {
    agentId: "coord-1",
    cwd,
    preset: null,
    language: "en",
  });
  assert.deepEqual(resetRes, {
    agentId: "coord-1",
    effectiveTeamName: "Standard",
    overrideTeamName: null,
    unsetRoles: [],
  });
  assert.deepEqual(
    (agents.get("coord-1")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    {
      requireReview: true,
      useExpert: true,
      codeReviewerCount: 2,
    },
  );
  assert.equal(sent.length, 0);

  // 5. Subagent and superseded coordinator are rejected in both languages
  await assert.rejects(
    () =>
      setConversationPreset(paseo, {
        agentId: "sub-1",
        cwd,
        preset: "Fast",
        language: "zh",
      }),
    /子会话不能切换预设/,
  );
  await assert.rejects(
    () =>
      setConversationPreset(paseo, {
        agentId: "sub-1",
        cwd,
        preset: "Fast",
        language: "en",
      }),
    /Team subagents cannot switch presets/,
  );
  await assert.rejects(
    () =>
      setConversationPreset(paseo, {
        agentId: "coord-old",
        cwd,
        preset: "Fast",
        language: "zh",
      }),
    /已交接给 coord-new/,
  );
  await assert.rejects(
    () =>
      setConversationPreset(paseo, {
        agentId: "coord-old",
        cwd,
        preset: "Fast",
        language: "en",
      }),
    /already handed off to coord-new/,
  );
});

test("paseo_team_roster persists explicit valid preset into conversation directives while preserving existing flags", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-roster-pin-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, "config");
  const cwd = path.join(tmpDir, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: {
      Standard: readyPreset,
      Astra: {
        developer: { model: "codex/gpt-6.2-astra", thinking: "high" },
        expert: { model: "claude/claude-opus-5-5", thinking: "high" },
        codeReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
      },
    },
  });

  const sent: SentMessage[] = [];
  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-roster",
      {
        id: "coord-roster",
        workspaceId: "wks_r",
        cwd,
        status: "running",
        provider: "claude",
        metadata: {
          [TEAM_ENABLED_METADATA_KEY]: true,
          [TEAM_DIRECTIVES_METADATA_KEY]: {
            requireReview: true,
            codeReviewerCount: 2,
          },
        },
      },
    ],
  ]);
  const sdk = offlineClient(sent, { agents });
  const paseo = Object.assign({}, makeMockPaseo().paseo, {
    agents: sdk.agents,
  });
  const rosterTool = createRosterTool();

  // Explicit valid preset persists teamOverride while preserving requireReview + codeReviewerCount
  const okOut = await rosterTool.execute(
    { section: "roster", preset: "Astra" },
    {
      agent: {
        id: "coord-roster",
        cwd,
        provider: "claude",
        metadata: agents.get("coord-roster")!.metadata,
      },
      paseo,
    } as never,
  );
  assert.notEqual(okOut.isError, true);
  assert.match(okOut.text ?? "", /codex\/gpt-6\.2-astra/);
  assert.deepEqual(
    (agents.get("coord-roster")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    {
      requireReview: true,
      codeReviewerCount: 2,
      teamOverride: "Astra",
    },
  );

  // Invalid preset fails cleanly and leaves persisted directives untouched
  const errOut = await rosterTool.execute(
    { section: "roster", preset: "DoesNotExist" },
    {
      agent: {
        id: "coord-roster",
        cwd,
        provider: "claude",
        metadata: agents.get("coord-roster")!.metadata,
      },
      paseo,
    } as never,
  );
  assert.equal(errOut.isError, true);
  assert.deepEqual(
    (agents.get("coord-roster")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    {
      requireReview: true,
      codeReviewerCount: 2,
      teamOverride: "Astra",
    },
  );
  assert.equal(sent.length, 0);

  // Team subagent identified via TEAM_DISPATCHED or role label must NOT persist teamOverride
  agents.set("sub-roster", {
    id: "sub-roster",
    workspaceId: "wks_r",
    parentAgentId: "coord-roster",
    cwd,
    status: "running",
    provider: "claude",
    labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
    metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
  });
  const subOut = await rosterTool.execute(
    { section: "roster", preset: "Astra" },
    {
      agent: {
        id: "sub-roster",
        parentAgentId: "coord-roster",
        cwd,
        provider: "claude",
        metadata: agents.get("sub-roster")!.metadata,
      },
      paseo,
    } as never,
  );
  assert.notEqual(subOut.isError, true);
  assert.equal(
    (agents.get("sub-roster")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    undefined,
  );
});

test("startTeamTask preserves conversation teamOverride, resets task-scoped flags, falls back if deleted, and dispatch errors hint roster refresh", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-r1-rework-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, "config");
  const cwd = path.join(tmpDir, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const fastPreset = {
    developer: { model: "codex/gpt-6.2-astra", thinking: "high" },
    expert: { model: "claude/claude-opus-5-5", thinking: "high" },
    codeReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
    separatePlanReviewers: false,
    planReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
  };
  const incompletePreset = {
    developer: { model: "auto" },
    expert: { model: "claude/claude-opus-5-5" },
    codeReviewers: [{ model: "auto" }],
    separatePlanReviewers: false,
    planReviewers: [{ model: "auto" }],
  };

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: {
      Standard: readyPreset,
      Fast: fastPreset,
      Incomplete: incompletePreset,
    },
  });

  const sent: SentMessage[] = [];
  let acceptSend = true;
  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-r1",
      {
        id: "coord-r1",
        workspaceId: "wks_r1",
        cwd,
        status: "idle",
        provider: "claude",
        model: "claude-opus-5-5",
        title: "Pinned chat",
        labels: {},
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
  ]);
  const sdk = offlineClient(sent, {
    agents,
    accept: () => acceptSend,
  });
  const paseo = Object.assign({}, makeMockPaseo().paseo, {
    agents: {
      ...sdk.agents,
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
    },
  });

  // 1. Pin conversation to Fast, then start a plain `/paseo-team fix login bug`
  await setConversationPreset(paseo, {
    agentId: "coord-r1",
    cwd,
    preset: "Fast",
    language: "en",
  });
  const firstRun = await startTeamTask(paseo, {
    cwd,
    agentId: "coord-r1",
    rawArgs: "fix login bug",
    language: "en",
  });
  assert.equal(firstRun.teamName, "Fast");
  assert.match(sent.at(-1)!.text, /Active Preset: `Fast`/);
  assert.deepEqual(
    (agents.get("coord-r1")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    { teamOverride: "Fast" },
  );

  // 2. Task-scoped `skipReview` does NOT leak to the next task, while `teamOverride: Fast` persists
  await startTeamTask(paseo, {
    cwd,
    agentId: "coord-r1",
    rawArgs: "no review, tweak readme copy",
    language: "en",
  });
  assert.deepEqual(
    (agents.get("coord-r1")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    { teamOverride: "Fast", skipReview: true },
  );

  await startTeamTask(paseo, {
    cwd,
    agentId: "coord-r1",
    rawArgs: "refactor token parser",
    language: "en",
  });
  assert.match(sent.at(-1)!.text, /Active Preset: `Fast`/);
  assert.doesNotMatch(sent.at(-1)!.text, /waived review/);
  assert.deepEqual(
    (agents.get("coord-r1")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    { teamOverride: "Fast" },
  );

  // 3. Explicit preset in `/paseo-team` overrides the pinned preset, and failed send rolls back to Fast
  acceptSend = false;
  await assert.rejects(
    startTeamTask(paseo, {
      cwd,
      agentId: "coord-r1",
      rawArgs: "use preset Standard, add audit log",
      language: "en",
    }),
    /sendAgentMessage rejected/,
  );
  assert.deepEqual(
    (agents.get("coord-r1")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    { teamOverride: "Fast" },
  );

  acceptSend = true;
  const overrideRun = await startTeamTask(paseo, {
    cwd,
    agentId: "coord-r1",
    rawArgs: "use preset Standard, add audit log",
    language: "en",
  });
  assert.equal(overrideRun.teamName, "Standard");
  assert.deepEqual(
    (agents.get("coord-r1")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    { teamOverride: "Standard" },
  );

  // 4. If pinned preset was deleted from config, next plain startTeamTask falls back smoothly to default
  await setConversationPreset(paseo, {
    agentId: "coord-r1",
    cwd,
    preset: "Fast",
    language: "en",
  });
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: {
      Standard: readyPreset,
      Incomplete: incompletePreset,
    },
  });
  const fallbackRun = await startTeamTask(paseo, {
    cwd,
    agentId: "coord-r1",
    rawArgs: "run post-deletion task",
    language: "en",
  });
  assert.equal(fallbackRun.teamName, "Standard");
  assert.match(sent.at(-1)!.text, /Active Preset: `Standard`/);
  assert.deepEqual(
    (agents.get("coord-r1")!.metadata as Record<string, unknown>)[
      TEAM_DIRECTIVES_METADATA_KEY
    ],
    {},
  );

  // 5. paseo_team_dispatch hints calling paseo_team_roster(section="roster") on out-of-range slot or unset models
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: {
      Standard: readyPreset,
      Fast: fastPreset,
      Incomplete: incompletePreset,
    },
  });
  await setConversationPreset(paseo, {
    agentId: "coord-r1",
    cwd,
    preset: "Fast",
    language: "en",
  });
  const dispatch = createTeamDispatchTool();
  const outOfRange = await dispatch.execute(
    { role: "code-reviewer", slot: 2, prompt: "Review changes" },
    {
      agent: {
        id: "coord-r1",
        cwd,
        provider: "claude",
        metadata: agents.get("coord-r1")!.metadata,
      },
      paseo,
    } as never,
  );
  assert.equal(outOfRange.isError, true);
  assert.match(
    outOfRange.text ?? "",
    /slot=2.*out of range.*mcp__paseo__paseo_team_roster.*section="roster"/,
  );

  const unsetErr = await dispatch.execute(
    { role: "developer", preset: "Incomplete", prompt: "Implement feature" },
    {
      agent: {
        id: "coord-r1",
        cwd,
        provider: "claude",
        metadata: agents.get("coord-r1")!.metadata,
      },
      paseo,
    } as never,
  );
  assert.equal(unsetErr.isError, true);
  assert.match(
    unsetErr.text ?? "",
    /unset role models.*mcp__paseo__paseo_team_roster.*section="roster"/,
  );
});

test("explicit placement validates the workspace and compares Git roots only for distinct projects", async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "team-placement-"));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmp;
  t.after(() => {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    rmSync(tmp, { recursive: true, force: true });
  });
  saveConfig({
    schemaVersion: 5,
    default: "test",
    teams: { test: readyPreset },
    projects: {},
  });
  const repo = path.join(tmp, "repo");
  const other = path.join(tmp, "other");
  for (const dir of [repo, other]) execFileSync("git", ["init", "-q", dir]);
  const cwd = path.join(repo, "app");
  const lib = path.join(repo, "lib");
  mkdirSync(cwd);
  mkdirSync(lib);
  const workspaces: Record<
    string,
    { projectId: string; workspaceDirectory: string; archivingAt?: string }
  > = {
    source: { projectId: "app", workspaceDirectory: cwd },
    sibling: { projectId: "lib", workspaceDirectory: lib },
    foreign: { projectId: "other", workspaceDirectory: other },
    archived: {
      projectId: "app",
      workspaceDirectory: cwd,
      archivingAt: "2026-12-01",
    },
    invalid: { projectId: "app", workspaceDirectory: "  " },
  };
  const created: string[] = [];
  const caller = {
    id: "coord",
    cwd,
    workspaceId: "source",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  const ref = { id: caller.id, refresh: async () => ({ agent: caller }) };
  const paseo = {
    agents: { ref: () => ref },
    providers: { snapshot: async () => ({ entries: [] }) },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => workspaces[id] ?? null,
        agents: {
          create: async (payload: { parent: unknown }) => {
            assert.equal(payload.parent, ref);
            created.push(id);
            return { id: "dev" };
          },
        },
      }),
    },
  };
  const tool = createTeamDispatchTool();
  const dispatch = (workspaceId: string) =>
    tool.execute(
      tool.input.parse({ role: "developer", prompt: "task", workspaceId }),
      { agent: caller, paseo } as never,
    );
  for (const id of ["missing", "archived", "invalid", "  ", "foreign"]) {
    const res = await dispatch(id);
    assert.equal(res.isError, true);
    assert.match(
      res.text ?? "",
      id === "foreign"
        ? /different project/
        : /not found or is archived|cannot be blank/,
    );
  }
  assert.deepEqual(created, []);
  const res = await dispatch(" sibling ");
  assert.notEqual(res.isError, true, res.text);
  assert.equal(
    (res.structuredContent as { workspaceId: string }).workspaceId,
    "sibling",
  );
  assert.deepEqual(created, ["sibling"]);
});

test("reuse checks owner and identity for exact IDs, handed-off parents, and prefix candidates", async () => {
  const caller = {
    id: "new",
    cwd: "/offline",
    workspaceId: "main",
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_HANDOFF_GROUP_METADATA_KEY]: "old",
    },
  };
  const member = {
    workspaceId: "remote",
    status: "idle",
    labels: { "paseo.parent-agent-id": "old", role: "developer" },
  };
  const agents = new Map<string, Record<string, unknown>>();
  for (const a of [
    caller,
    {
      id: "old",
      workspaceId: "main",
      metadata: { [TEAM_HANDOFF_GROUP_METADATA_KEY]: "old" },
    },
    { ...member, id: "remote-member" },
    {
      ...member,
      id: "remote-chat",
      labels: {},
      parentAgentId: "old",
      title: "Developer",
    },
    {
      ...member,
      id: "remote-coord",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    { ...member, id: "remote-other", parentAgentId: "outsider" },
    { ...member, id: "remote-daemon", background: true },
    {
      ...member,
      id: "local-other",
      workspaceId: "main",
      parentAgentId: "outsider",
    },
    { id: "local-chat", workspaceId: "main", parentAgentId: "new" },
  ])
    agents.set(a.id, a);
  const sent: SentMessage[] = [];
  const sdk = offlineClient(sent, { agents });
  const paseo = {
    agents: {
      ref: sdk.agents.ref,
      list: async ({ includeBackground }: { includeBackground?: boolean }) => ({
        entries: includeBackground
          ? [...agents.values()].map((agent) => ({ agent }))
          : [],
      }),
    },
  };
  const tool = createTeamDispatchTool();
  const reuse = (agentId: string, workspaceId?: string) =>
    tool.execute(
      { agentId, workspaceId, role: "developer", prompt: "follow up" },
      { agent: caller, paseo } as never,
    );
  for (const id of [
    "remote-chat",
    "remote-coord",
    "remote-other",
    "remote-daemon",
    "local-other",
    "local-chat",
  ]) {
    const res = await reuse(id);
    assert.equal(res.isError, true);
    assert.match(res.text ?? "", /does not belong to this team/);
  }
  const mismatch = await reuse("remote-member", "main");
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.text ?? "", /Omit .*workspaceId.*omit .*agentId/);
  assert.equal(sent.length, 0);
  assert.notEqual((await reuse("remote-member")).isError, true);
  assert.notEqual((await reuse("remote-", " remote ")).isError, true);
  assert.deepEqual(
    sent.map((m) => [m.agentId, m.options.sourceAgentId]),
    [
      ["remote-member", "new"],
      ["remote-member", "new"],
    ],
  );
});

test("workspace lists retry only the legacy host error and preserve subscription options", async () => {
  const calls: unknown[] = [];
  const opts = {
    page: { limit: 200 },
    subscribe: {},
    signal: new AbortController().signal,
  };
  const paseo = {
    agents: {
      list: async (input: unknown) => {
        calls.push(input);
        if (calls.length === 1)
          throw new Error("Update the host to use background workspaces");
        return { entries: [] };
      },
    },
  };
  await listWorkspaceAgents(paseo as never, opts);
  assert.deepEqual(calls, [{ ...opts, includeBackground: true }, opts]);
  let attempts = 0;
  await assert.rejects(
    listWorkspaceAgents(
      {
        agents: {
          list: async () => {
            attempts++;
            throw new Error("offline");
          },
        },
      } as never,
      opts,
    ),
    /offline/,
  );
  assert.equal(attempts, 1);
});

test("DAG resolves cross-workspace team edges in both directions without absorbing independent chats", async () => {
  const base = {
    workspaceId: "remote",
    parentAgentId: "root",
    status: "running",
  };
  const entries = [
    {
      id: "root",
      workspaceId: "main",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    { ...base, id: "marked", metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true } },
    {
      ...base,
      id: "dispatched",
      metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
    },
    { ...base, id: "role", labels: { [TEAM_ROLE_LABEL_KEY]: "developer" } },
    { ...base, id: "standalone", title: "Developer" },
    {
      ...base,
      id: "new-coord",
      title: "/paseo-team independent",
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
    {
      ...base,
      id: "daemon",
      background: true,
      metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    },
  ].map((agent) => ({ agent }));
  const map = await fetchLiveAgentMap({
    agents: {
      list: async (opts: { includeBackground?: boolean }) => ({
        entries: opts.includeBackground ? entries : [],
      }),
    },
  } as never);
  const tree = buildAgentTree("root", map, "en")!;
  assert.equal(tree.runningCount, 3);
  assert.deepEqual(
    tree.layers.flatMap((l) => l.nodes.map((n) => n.agentId)).sort(),
    ["dispatched", "marked", "role", "root"],
  );
  for (const agentId of [
    "marked",
    "dispatched",
    "role",
    "standalone",
    "new-coord",
  ]) {
    assert.equal(
      buildConversationGraphFromMap(map, { agentId, workspaceId: "remote" })
        .rootAgentId,
      ["standalone", "new-coord"].includes(agentId) ? agentId : "root",
    );
  }
  assert.deepEqual(
    listActiveTreesFromMap(map)
      .map((t) => t.rootAgentId)
      .sort(),
    ["new-coord", "root"],
  );
});

test("history scans once across raw pages, merges handoffs and pages by time and root id", async () => {
  const stamp = "2026-12-01T00:00:00Z";
  const root = (id: string, to?: string) => ({
    id,
    createdAt: stamp,
    updatedAt: stamp,
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_HANDOFF_TO_METADATA_KEY]: to,
    },
  });
  const child = (id: string, parentAgentId: string, status: string) => ({
    id,
    parentAgentId,
    status,
    createdAt: stamp,
    updatedAt: stamp,
    archivedAt: stamp,
    labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
  });
  const first = [
    root("first", "middle"),
    { ...root("active"), status: "running" },
    { ...root("blocked"), status: "error" },
    { ...root("archived"), status: "running", archivedAt: stamp },
    root("partial"),
    child("orphan", "missing", "idle"),
    child("running", "partial", "running"),
    child("error", "partial", "error"),
    ...Array.from({ length: 24 }, (_, i) => root("a|" + i)),
  ];
  const pages = [
    [
      ...first,
      ...Array.from({ length: 200 - first.length }, (_, i) => ({
        id: "plain-" + i,
      })),
    ],
    [
      root("middle", "latest"),
      child("dev", "first", "idle"),
      root("latest"),
      child("review", "middle", "idle"),
      child("sub", "dev", "idle"),
      child("proof", "orphan", "idle"),
    ],
  ];
  let calls = 0;
  const paseo = {
    agents: {
      async list(opts: {
        page: { cursor?: string; limit: number };
        filter: { includeArchived: boolean };
      }) {
        calls++;
        assert.equal(opts.filter.includeArchived, true);
        assert.equal(opts.page.limit, 200);
        const index = opts.page.cursor ? 1 : 0;
        return {
          entries: pages[index].map((agent) => ({ agent })),
          pageInfo: { hasMore: !index, nextCursor: "second" },
        };
      },
    },
  } as never;
  const pager = createHistoryTreePager();
  const [a, duplicate] = await Promise.all([
    pager.listHistoryTrees(paseo, {}),
    pager.listHistoryTrees(paseo, {}),
  ]);
  assert.deepEqual(a, duplicate);
  assert.equal(a.totalCount, 27);
  assert.match(a.nextCursor!, /\|a\|/);
  const b = await pager.listHistoryTrees(paseo, { cursor: a.nextCursor! });
  const c = await pager.listHistoryTrees(paseo, { cursor: b.nextCursor! });
  assert.deepEqual(
    [a.trees.length, b.trees.length, c.trees.length],
    [10, 10, 7],
  );
  assert.equal(c.nextCursor, null);
  assert.equal(c.truncated, false);
  const ids = [...a.trees, ...b.trees, ...c.trees].map((t) => t.rootAgentId);
  assert.deepEqual(ids, [...new Set(ids)].sort());
  const latest = c.trees.find((t) => t.rootAgentId === "latest")!;
  assert.equal(latest.totalAgents, 6);
  assert.equal(latest.layers[0].nodes.length, 3);
  const archived = a.trees.find((t) => t.rootAgentId === "archived")!;
  assert.equal(archived.archivedAt, stamp);
  assert.equal(archived.archived, true);
  assert.equal(archived.recovery, null);
  assert.equal(archived.layers[0].nodes[0].status, "running");
  assert.equal(archived.runningCount + archived.attentionCount, 0);
  const partial = c.trees.find((t) => t.rootAgentId === "partial")!;
  assert.equal(partial.archived, undefined);
  assert.equal(partial.totalAgents, 3);
  assert.equal(partial.runningCount + partial.attentionCount, 0);
  for (const cursor of ["", stamp, stamp + "|", "bad|root"]) {
    assert.deepEqual(await pager.listHistoryTrees(paseo, { cursor }), {
      trees: [],
      totalCount: 27,
      nextCursor: null,
      hasMore: false,
      truncated: false,
    });
  }
  const overlay = ["archived", "partial"].map((id) =>
    toLiveAgentRecord({ ...root(id), status: "running" })!,
  );
  const merged = await pager.listHistoryTrees(paseo, {}, () => ({
    liveMap: new Map(overlay.map((a) => [a.id, a])),
  }));
  assert.equal(merged.totalCount, 26);
  assert.equal((await pager.listHistoryTrees(paseo, {})).totalCount, 27);
  assert.equal(calls, 2);
  pager.dispose();
  await pager.listHistoryTrees(paseo, {});
  assert.equal(calls, 4);
});

test("history retries failed scans, stops repeated cursors and flags only the raw page cap", async () => {
  let calls = 0;
  let repeat = false;
  const paseo = {
    agents: {
      async list() {
        if (++calls === 1) throw new Error("offline");
        return {
          entries: [
            {
              agent: {
                id: String(calls),
                metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
              },
            },
          ],
          pageInfo: {
            hasMore: true,
            nextCursor: repeat ? "same" : String(calls),
          },
        };
      },
    },
  } as never;
  const pager = createHistoryTreePager();
  await assert.rejects(pager.listHistoryTrees(paseo, {}), /offline/);
  const capped = await pager.listHistoryTrees(paseo, {});
  assert.equal(capped.totalCount, 25);
  assert.equal(capped.truncated, true);
  pager.dispose();
  repeat = true;
  const repeated = await pager.listHistoryTrees(paseo, {});
  assert.equal(repeated.totalCount, 2);
  assert.equal(repeated.truncated, false);
});

test("buildQuestionAnswersPayload maps ordered answers cleanly across Codex, Claude, OpenCode, OMP, Pi, and fallback cards", () => {
  // 1. Codex async (`request_user_input_async`) — spaced headers like "Question 1"
  const codexAsync = buildQuestionAnswersPayload(
    {
      provider: "codex",
      name: "request_user_input_async",
      kind: "question",
      input: {
        questions: [
          {
            id: "0",
            header: "Question 1",
            question: "Keep baseline untouched?",
          },
          {
            id: "1",
            header: "Question 2",
            question: "Run remaining suites?",
          },
        ],
      },
    },
    ["  Keep untouched  ", "Yes"],
  );
  assert.deepEqual(codexAsync, {
    ok: true,
    answersMap: {
      "0": "Keep untouched",
      "Question 1": "Keep untouched",
      "1": "Yes",
      "Question 2": "Yes",
    },
  });

  // 2. Codex sync (`request_user_input`) — looks up strictly by `question.header`
  const codexSync = buildQuestionAnswersPayload(
    {
      provider: "codex",
      name: "request_user_input",
      kind: "question",
      input: {
        questions: [
          { id: "auth", header: "Auth Method", question: "Pick auth method" },
        ],
      },
    },
    ["OAuth"],
  );
  assert.deepEqual(codexSync, {
    ok: true,
    answersMap: { "Auth Method": "OAuth" },
  });

  // 3. Claude (`AskUserQuestion`) — keys by full question text + unique header, safe on duplicate headers
  const claudeDup = buildQuestionAnswersPayload(
    {
      provider: "claude/claude-opus-5-5",
      name: "AskUserQuestion",
      kind: "question",
      input: {
        questions: [
          { header: "Scope", question: "Modify tests?" },
          { header: "Scope", question: "Run integration?" },
          { header: "Timeout", question: "Timeout seconds?" },
        ],
      },
    },
    ["No", "Yes", "30"],
  );
  assert.deepEqual(claudeDup, {
    ok: true,
    answersMap: {
      "Modify tests?": "No",
      "Run integration?": "Yes",
      "Timeout seconds?": "30",
      Timeout: "30",
    },
  });

  // 4. OpenCode / OMP / Pi — header key + optional allowEmpty field
  const ompForm = buildQuestionAnswersPayload(
    {
      provider: "omp",
      name: "OMP ask",
      kind: "question",
      input: {
        questions: [
          { header: "Target Env", question: "Deploy target?" },
          { header: "Optional Comment", question: "Comment", allowEmpty: true },
        ],
      },
    },
    ["staging", "   "],
  );
  assert.deepEqual(ompForm, {
    ok: true,
    answersMap: {
      "Target Env": "staging",
      "Optional Comment": "",
    },
  });

  // 5. Fallback card without `input.questions`
  const fallback = buildQuestionAnswersPayload(
    {
      provider: "omp",
      kind: "question",
      metadata: { answerHeader: "Response" },
    },
    ["Yes"],
  );
  assert.deepEqual(fallback, {
    ok: true,
    answersMap: { Response: "Yes" },
  });

  // 6. Validation errors: wrong count & blank required answer
  const wrongCount = buildQuestionAnswersPayload(
    {
      provider: "codex",
      name: "request_user_input_async",
      input: {
        questions: [
          { id: "0", header: "Question 1", question: "Q1" },
          { id: "1", header: "Question 2", question: "Q2" },
        ],
      },
    },
    ["Only one"],
  );
  assert.equal(wrongCount.ok, false);
  assert.match(wrongCount.error, /Expected 2 answers.*got 1/);

  const blankRequired = buildQuestionAnswersPayload(
    {
      provider: "codex",
      name: "request_user_input_async",
      input: {
        questions: [{ id: "0", header: "Question 1", question: "Q1" }],
      },
    },
    ["   "],
  );
  assert.equal(blankRequired.ok, false);
  assert.match(blankRequired.error, /Answer #1 \(Question 1\) cannot be blank/);

  const fallbackWrongCount = buildQuestionAnswersPayload({ kind: "question" }, [
    "A",
    "B",
  ]);
  assert.equal(fallbackWrongCount.ok, false);
});

test("createTeamAnswerTool answers & dismisses team questions across handoffs and blocks tool approvals or unauthorized callers", async () => {
  const agents = new Map<string, Record<string, unknown>>();
  const submitted: Array<{
    agentId: string;
    requestId: string;
    response: unknown;
  }> = [];
  let keepPending = false;
  let throwOnRespond = false;

  agents.set("coord-old", {
    id: "coord-old",
    workspaceId: "wks-1",
    parentAgentId: null,
    provider: "antigravity",
    status: "idle",
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_HANDOFF_TO_METADATA_KEY]: "coord-new",
      [TEAM_HANDOFF_GROUP_METADATA_KEY]: "grp-q",
    },
  });
  agents.set("coord-new", {
    id: "coord-new",
    workspaceId: "wks-1",
    parentAgentId: null,
    provider: "antigravity",
    status: "running",
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_HANDOFF_GROUP_METADATA_KEY]: "grp-q",
    },
  });
  agents.set("dev-abcdef12", {
    id: "dev-abcdef12",
    workspaceId: "wks-1",
    parentAgentId: "coord-old",
    provider: "codex",
    status: "running",
    labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    pendingPermissions: [
      {
        id: "permission-call_q1",
        provider: "codex",
        name: "request_user_input_async",
        kind: "question",
        input: {
          questions: [
            {
              id: "0",
              header: "Question 1",
              question: "Fix unrelated baseline test?",
              options: [
                { label: "Fix baseline" },
                { label: "Report only and continue" },
              ],
            },
          ],
        },
      },
      {
        id: "permission-tool_1",
        provider: "codex",
        name: "shell",
        kind: "tool",
      },
    ],
  });
  agents.set("stranger-1", {
    id: "stranger-1",
    workspaceId: "wks-1",
    parentAgentId: null,
    provider: "codex",
    status: "awaiting_permission",
    pendingPermissions: [
      {
        id: "stranger-q",
        kind: "question",
        input: { questions: [{ header: "Question 1", question: "Hi?" }] },
      },
    ],
  });

  const paseo = {
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      ref(id: string) {
        return {
          async refresh() {
            const agent = agents.get(id);
            return agent ? { agent } : null;
          },
          async respondToPermission(opts: {
            requestId: string;
            response: unknown;
          }) {
            if (throwOnRespond) throw new Error("socket closed");
            submitted.push({
              agentId: id,
              requestId: opts.requestId,
              response: opts.response,
            });
            if (!keepPending) {
              const target = agents.get(id);
              if (target && Array.isArray(target.pendingPermissions)) {
                target.pendingPermissions = target.pendingPermissions.filter(
                  (p) => (p as { id?: string })?.id !== opts.requestId,
                );
              }
            }
          },
        };
      },
    },
  } as never;

  const tool = createTeamAnswerTool({ confirmDelaysMs: [0] });

  // 1. Subagent caller is rejected
  const subReject = await tool.execute(
    {
      agentId: "dev-abcdef12",
      requestId: "permission-call_q1",
      answers: ["Report only and continue"],
    },
    {
      paseo,
      agent: {
        id: "dev-abcdef12",
        parentAgentId: "coord-old",
        metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
      },
    } as never,
  );
  assert.equal(subReject.isError, true);
  assert.match(subReject.text ?? "", /Team subagents cannot answer/);

  // 2. Superseded coordinator is rejected
  const supersededReject = await tool.execute(
    {
      agentId: "dev-abcdef12",
      requestId: "permission-call_q1",
      answers: ["Report only and continue"],
    },
    {
      paseo,
      agent: {
        id: "coord-old",
        workspaceId: "wks-1",
        metadata: agents.get("coord-old")!.metadata,
      },
    } as never,
  );
  assert.equal(supersededReject.isError, true);
  assert.match(supersededReject.text ?? "", /already handed off duties/);

  // 3. Tool permission (`kind: "tool"`) is strictly REFUSED
  const toolPermReject = await tool.execute(
    {
      agentId: "dev-abcdef12",
      requestId: "permission-tool_1",
      answers: ["allow"],
    },
    {
      paseo,
      agent: {
        id: "coord-new",
        workspaceId: "wks-1",
        metadata: agents.get("coord-new")!.metadata,
      },
    } as never,
  );
  assert.equal(toolPermReject.isError, true);
  assert.match(toolPermReject.text ?? "", /not `question`/);
  assert.equal(submitted.length, 0);

  // 4. Non-team / foreign agent is rejected
  const strangerReject = await tool.execute(
    {
      agentId: "stranger-1",
      requestId: "stranger-q",
      answers: ["Yes"],
    },
    {
      paseo,
      agent: {
        id: "coord-new",
        workspaceId: "wks-1",
        metadata: agents.get("coord-new")!.metadata,
      },
    } as never,
  );
  assert.equal(strangerReject.isError, true);
  assert.match(strangerReject.text ?? "", /not an active team subagent/);

  // 5. Typo requestId while another question is pending returns actionable error
  const typoRes = await tool.execute(
    {
      agentId: "dev-ab",
      requestId: "wrong-id",
      answers: ["Report only and continue"],
    },
    {
      paseo,
      agent: {
        id: "coord-new",
        workspaceId: "wks-1",
        metadata: agents.get("coord-new")!.metadata,
      },
    } as never,
  );
  assert.equal(typoRes.isError, true);
  assert.match(typoRes.text ?? "", /permission-call_q1/);

  // 6. Active post-handoff coordinator answers via unique 6-char prefix -> succeeds!
  const okRes = await tool.execute(
    {
      agentId: "dev-ab",
      requestId: "permission-call_q1",
      answers: ["Report only and continue"],
    },
    {
      paseo,
      agent: {
        id: "coord-new",
        workspaceId: "wks-1",
        metadata: agents.get("coord-new")!.metadata,
      },
    } as never,
  );
  assert.equal(okRes.isError, undefined);
  assert.match(okRes.text ?? "", /closed the question card/);
  assert.deepEqual(submitted[0], {
    agentId: "dev-abcdef12",
    requestId: "permission-call_q1",
    response: {
      behavior: "allow",
      updatedInput: {
        answers: {
          "0": "Report only and continue",
          "Question 1": "Report only and continue",
        },
      },
    },
  });

  // 7. Re-answering an already-resolved question is non-destructive and idempotent
  const alreadyRes = await tool.execute(
    {
      agentId: "dev-abcdef12",
      requestId: "permission-call_q1",
      answers: ["Report only and continue"],
    },
    {
      paseo,
      agent: {
        id: "coord-new",
        workspaceId: "wks-1",
        metadata: agents.get("coord-new")!.metadata,
      },
    } as never,
  );
  assert.equal(alreadyRes.isError, undefined);
  assert.match(alreadyRes.text ?? "", /no longer pending/);
  assert.equal(submitted.length, 1);

  // 8. Dismissing with `behavior: "deny"` works cleanly
  (agents.get("dev-abcdef12")!.pendingPermissions as unknown[]).push({
    id: "permission-call_q2",
    provider: "claude",
    name: "AskUserQuestion",
    kind: "question",
    input: { questions: [{ header: "Deploy", question: "Deploy now?" }] },
  });
  const denyRes = await tool.execute(
    {
      agentId: "dev-abcdef12",
      requestId: "permission-call_q2",
      behavior: "deny",
      message: "Escalate to user",
    },
    {
      paseo,
      agent: {
        id: "coord-new",
        workspaceId: "wks-1",
        metadata: agents.get("coord-new")!.metadata,
      },
    } as never,
  );
  assert.equal(denyRes.isError, undefined);
  assert.match(denyRes.text ?? "", /Dismissed question/);
  assert.deepEqual(submitted[1], {
    agentId: "dev-abcdef12",
    requestId: "permission-call_q2",
    response: { behavior: "deny", message: "Escalate to user" },
  });

  // 9. Provider rejection (card stays pending) surfaces clear error instead of false success
  (agents.get("dev-abcdef12")!.pendingPermissions as unknown[]).push({
    id: "permission-call_q3",
    provider: "codex",
    name: "request_user_input_async",
    kind: "question",
    input: { questions: [{ id: "0", header: "Question 1", question: "Q3?" }] },
  });
  keepPending = true;
  const stuckRes = await tool.execute(
    {
      agentId: "dev-abcdef12",
      requestId: "permission-call_q3",
      answers: ["Choice A"],
    },
    {
      paseo,
      agent: {
        id: "coord-new",
        workspaceId: "wks-1",
        metadata: agents.get("coord-new")!.metadata,
      },
    } as never,
  );
  assert.equal(stuckRes.isError, true);
  assert.match(stuckRes.text ?? "", /still pending on Paseo/);

  // 10. Transport failure during respondToPermission surfaces clear error
  keepPending = false;
  throwOnRespond = true;
  const errRes = await tool.execute(
    {
      agentId: "dev-abcdef12",
      requestId: "permission-call_q3",
      answers: ["Choice A"],
    },
    {
      paseo,
      agent: {
        id: "coord-new",
        workspaceId: "wks-1",
        metadata: agents.get("coord-new")!.metadata,
      },
    } as never,
  );
  assert.equal(errRes.isError, true);
  assert.match(errRes.text ?? "", /socket closed/);
});

test("createTeamDispatchTool fences premature expert/reviewer dispatch while a same-workspace Developer is running", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-fence-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, "config");
  const cwd = path.join(tmpDir, "repo");
  const wtCwd = path.join(tmpDir, "wt-1");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(wtCwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "Fence",
    teams: {
      Fence: {
        developer: { model: "codex/gpt-6.3-astra" },
        devops: { model: "claude/claude-sonnet-5-5" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
  });

  const sent: SentMessage[] = [];
  const created: Array<{ title?: string; labels?: Record<string, string> }> =
    [];
  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-f",
      {
        id: "coord-f",
        workspaceId: "wks-main",
        cwd,
        status: "running",
        provider: "antigravity",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
    [
      "dev-active",
      {
        id: "dev-active",
        parentAgentId: "coord-f",
        workspaceId: "wks-wt1",
        cwd: wtCwd,
        status: "running",
        provider: "codex",
        title: "Developer (hot-path)",
        labels: {
          "paseo.parent-agent-id": "coord-f",
          [TEAM_ROLE_LABEL_KEY]: "developer",
        },
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
    ],
  ]);

  const sdk = offlineClient(sent, { agents });
  const baseMock = makeMockPaseo();
  const makeWsRef = (wsId: string, dir: string) => ({
    async refresh() {
      return {
        id: wsId,
        workspaceDirectory: dir,
        projectId: "proj-1",
      };
    },
    agents: {
      async create(payload: {
        title?: string;
        labels?: Record<string, string>;
      }) {
        created.push(payload);
        return { id: `sub-created-${created.length}` };
      },
    },
  });
  const paseo = Object.assign({}, baseMock.paseo, {
    agents: {
      ...sdk.agents,
      async list() {
        return {
          entries: [...agents.values()].map((agent) => ({ agent })),
        };
      },
      async create(payload: {
        title?: string;
        labels?: Record<string, string>;
      }) {
        created.push(payload);
        return { id: `sub-created-${created.length}` };
      },
    },
    workspaces: {
      ref(wsId: string) {
        return makeWsRef(wsId, wsId === "wks-wt1" ? wtCwd : cwd);
      },
    },
  });

  const tool = createTeamDispatchTool();
  const ctx = {
    agent: {
      id: "coord-f",
      workspaceId: "wks-main",
      cwd,
      provider: "antigravity",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    paseo,
  } as never;

  // 1. Dispatching expert into wks-wt1 while dev-active is running -> blocked!
  const blockedExpert = await tool.execute(
    {
      role: "expert",
      workspaceId: "wks-wt1",
      prompt: "Investigate hallucinated latency regression",
    },
    ctx,
  );
  assert.equal(blockedExpert.isError, true);
  assert.match(blockedExpert.text ?? "", /dev-active/);
  assert.match(blockedExpert.text ?? "", /still actively running/);
  assert.equal(created.length, 0);

  // Older records sometimes have only a directory, with Git-style separators.
  const active = agents.get("dev-active")!;
  delete active.workspaceId;
  active.cwd = wtCwd.replaceAll("\\", "/") + "/";
  const byDirectory = await tool.execute(
    { role: "expert", workspaceId: "wks-wt1", prompt: "Inspect" },
    ctx,
  );
  assert.match(byDirectory.text ?? "", /still actively running/);
  assert.equal(created.length, 0);
  active.workspaceId = "wks-wt1";
  active.cwd = wtCwd;

  // 2. Dispatching code-reviewer into wks-wt1 while dev-active is running -> blocked!
  const blockedReview = await tool.execute(
    {
      role: "code-reviewer",
      workspaceId: "wks-wt1",
      prompt: "Review changes",
    },
    ctx,
  );
  assert.equal(blockedReview.isError, true);
  assert.equal(created.length, 0);

  // 3. Explicit allowConcurrent: true -> allowed!
  const allowedConcurrent = await tool.execute(
    {
      role: "expert",
      workspaceId: "wks-wt1",
      allowConcurrent: true,
      prompt: "Parallel read-only design review",
    },
    ctx,
  );
  assert.notEqual(allowedConcurrent.isError, true);
  assert.equal(created.length, 1);

  // 4. Parallel developer and devops are NOT blocked by running developer
  const parallelDev = await tool.execute(
    {
      role: "developer",
      workspaceId: "wks-wt1",
      scope: "module-b",
      group: "dev-wave",
      prompt: "Implement module B",
    },
    ctx,
  );
  assert.notEqual(parallelDev.isError, true);
  const parallelOps = await tool.execute(
    {
      role: "devops",
      workspaceId: "wks-wt1",
      prompt: "Check prod metrics read-only",
    },
    ctx,
  );
  assert.notEqual(parallelOps.isError, true);
  assert.equal(created.length, 3);

  // 5. Different workspace (wks-main) is NOT blocked by developer running in wks-wt1
  const otherWsExpert = await tool.execute(
    {
      role: "expert",
      prompt: "Analyze main workspace architecture",
    },
    ctx,
  );
  assert.notEqual(otherWsExpert.isError, true);
  assert.equal(created.length, 4);

  // 6. Once dev-active finishes (idle), dispatching code-reviewer in wks-wt1 succeeds
  agents.get("dev-active")!.status = "idle";
  const afterDoneReview = await tool.execute(
    {
      role: "code-reviewer",
      workspaceId: "wks-wt1",
      prompt: "Review completed changes",
    },
    ctx,
  );
  assert.notEqual(afterDoneReview.isError, true);
  assert.equal(created.length, 5);
});

test("createTeamDispatchTool reuse updates activeGroup/activeScope metadata and clears stale creation group when omitted", async (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "paseo-team-reuse-grp-"));
  const cfgDir = mkdtempSync(
    path.join(os.tmpdir(), "paseo-team-reuse-grp-cfg-"),
  );
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = cfgDir;
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cfgDir, { recursive: true, force: true });
  });

  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: { Default: readyPreset },
    projects: {},
  });

  const agents = new Map<string, Record<string, unknown>>();
  agents.set("coord-1", {
    id: "coord-1",
    workspaceId: "wks-1",
    parentAgentId: null,
    cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "running",
    title: "Coord",
    labels: {},
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  });
  agents.set("dev-reused", {
    id: "dev-reused",
    workspaceId: "wks-1",
    parentAgentId: "coord-1",
    cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Dev Pkg 1",
    labels: {
      "paseo.parent-agent-id": "coord-1",
      [TEAM_ROLE_LABEL_KEY]: "developer",
      [TEAM_GROUP_LABEL_KEY]: "wave-1",
      [TEAM_SCOPE_LABEL_KEY]: "pkg-1",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });

  const metadataPatches: Array<Record<string, unknown>> = [];
  const sent: Array<{ agentId: string; text: string }> = [];
  const paseo = {
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      ref(id: string) {
        return {
          async refresh() {
            const agent = agents.get(id);
            return agent ? { agent } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            metadataPatches.push(patch);
            const agent = agents.get(id);
            if (agent) {
              const cur = (agent.metadata ?? {}) as Record<string, unknown>;
              agent.metadata = { ...cur, ...patch };
            }
          },
          async send(text: string) {
            sent.push({ agentId: id, text });
          },
        };
      },
    },
  } as never;

  const tool = createTeamDispatchTool();
  const ctx = {
    paseo,
    agent: {
      id: "coord-1",
      workspaceId: "wks-1",
      cwd,
      provider: "antigravity",
    },
  } as never;

  // 1. Reuse into a new group + scope -> updates metadata overrides
  const res1 = await tool.execute(
    {
      role: "developer",
      agentId: "dev-reused",
      group: "wave-2",
      scope: "pkg-2",
      prompt: "Run wave 2",
    },
    ctx,
  );
  assert.notEqual(res1.isError, true);
  assert.deepEqual(metadataPatches.at(-1), {
    [TEAM_ACTIVE_GROUP_METADATA_KEY]: "wave-2",
    [TEAM_ACTIVE_SCOPE_METADATA_KEY]: "pkg-2",
  });
  const recAfterWave2 = toLiveAgentRecord(agents.get("dev-reused"));
  assert.equal(recAfterWave2?.groupId, "wave-2");
  assert.equal(recAfterWave2?.scopeLabel, "pkg-2");

  // 2. Reuse standalone WITHOUT group -> clears activeGroup to "" (does not leak stale wave-1) while keeping scope
  const res2 = await tool.execute(
    {
      role: "developer",
      agentId: "dev-reused",
      prompt: "Standalone follow-up",
    },
    ctx,
  );
  assert.notEqual(res2.isError, true);
  assert.deepEqual(metadataPatches.at(-1), {
    [TEAM_ACTIVE_GROUP_METADATA_KEY]: "",
  });
  const recAfterClear = toLiveAgentRecord(agents.get("dev-reused"));
  assert.equal(recAfterClear?.groupId, null);
  assert.equal(recAfterClear?.scopeLabel, "pkg-2");

  // 3. Reusing standalone again when already cleared avoids redundant setMetadata calls
  const patchCountBefore = metadataPatches.length;
  const res3 = await tool.execute(
    {
      role: "developer",
      agentId: "dev-reused",
      prompt: "Second standalone follow-up",
    },
    ctx,
  );
  assert.notEqual(res3.isError, true);
  assert.equal(metadataPatches.length, patchCountBefore);
});

function dispatchHarness(
  t: test.TestContext,
  listUsage: () => Promise<unknown>,
) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "paseo-dispatch-"));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = cwd;
  t.after(() => {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    rmSync(cwd, { recursive: true, force: true });
  });
  saveConfig({
    schemaVersion: 5,
    default: "Default",
    projects: {},
    teams: {
      Default: readyPreset,
      Switch: {
        ...readyPreset,
        developer: {
          model: "claude/claude-opus-5-5",
          fallbacks: [{ model: "codex/gpt-6.2-astra" }],
        },
        codeReviewers: [
          {
            model: "claude/claude-opus-5-5",
            fallbacks: [{ model: "codex/gpt-6.2-astra" }],
          },
        ],
      },
    },
  });
  const agent = {
    id: "coord",
    parentAgentId: null,
    title: "Coordinator",
    background: false,
    workspaceId: "main",
    cwd,
    provider: "codex",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  };
  const mock = makeMockPaseo([agent]);
  const sent: SentMessage[] = [];
  const sdk = offlineClient(sent, { agents: mock.byId });
  const created: string[] = [];
  let lists = 0;
  const agents = {
    ...sdk.agents,
    async list() {
      lists++;
      return { entries: [...mock.byId.values()].map((agent) => ({ agent })) };
    },
    async create({ config }: { config: { provider: string } }) {
      created.push(config.provider);
      return { id: `created-${created.length}` };
    },
  };
  const contextFor = (readUsage: typeof listUsage): AgentToolContext => ({
    agent,
    signal: new AbortController().signal,
    paseo: {
      agents,
      providers: {
        snapshot: async () => ({ entries: [] }),
        listUsage: readUsage,
      },
    } as unknown as AgentToolContext["paseo"],
  });
  return {
    ctx: contextFor(listUsage),
    contextFor,
    agents: mock.byId,
    sent,
    created,
    lists: () => lists,
  };
}

const exhaustedClaude = {
  providers: [
    {
      providerId: "claude",
      status: "available",
      windows: [{ id: "5h", usedPct: 100 }],
    },
    {
      providerId: "codex",
      status: "available",
      windows: [{ id: "5h", usedPct: 10 }],
    },
  ],
};

test("dispatch notes compare persisted presets and actual reviewer models across teams, workspaces and reuse", async (t) => {
  const h = dispatchHarness(t, async () => exhaustedClaude);
  const tool = createTeamDispatchTool();
  const author = {
    id: "dev",
    workspaceId: "main",
    parentAgentId: "coord",
    status: "idle",
    provider: "codex",
    model: "gpt-6.2-astra",
    labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
    updatedAt: "2026-01-01T00:00:00Z",
  };
  h.agents.set("dev", author);
  const newer = {
    ...author,
    provider: "claude",
    model: "claude-opus-5-5",
    updatedAt: "2026-02-01T00:00:00Z",
  };
  h.agents.set("remote", { ...newer, id: "remote", workspaceId: "other" });
  h.agents.set("foreign", {
    ...newer,
    id: "foreign",
    parentAgentId: "other-coord",
  });
  h.agents.set("archived", {
    ...newer,
    id: "archived",
    archivedAt: newer.updatedAt,
  });
  const review = (preset?: string) =>
    tool.execute({ role: "code-reviewer", prompt: "Review", preset }, h.ctx);
  const first = await review("Switch");
  assert.equal(h.lists(), 1);
  assert.deepEqual(h.created, ["codex/gpt-6.2-astra"]);
  assert.match(
    first.text!,
    /only to this dispatch.*mcp__paseo__paseo_team_roster\(\{ preset: "Switch" \}\)/,
  );
  assert.match(
    first.text!,
    /Same-model review:.*developer `dev`.*codex\/gpt-6.2-astra.*cross-model reviewer slot/,
  );
  assert.deepEqual(h.agents.get("coord")!.metadata, {
    [TEAM_ENABLED_METADATA_KEY]: true,
  });

  const saved = {
    [TEAM_ENABLED_METADATA_KEY]: true,
    [TEAM_DIRECTIVES_METADATA_KEY]: { teamOverride: "Switch" },
  };
  h.agents.get("coord")!.metadata = saved;
  h.agents.set("recent", { ...newer, id: "recent" });
  const same = await review("Switch");
  assert.ok(!same.isError);
  assert.doesNotMatch(same.text!, /only to this dispatch|Same-model/);
  const reset = await review("Default");
  assert.match(reset.text!, /only to this dispatch/);
  assert.match(reset.text!, /Same-model review:.*developer `recent`/);
  h.agents.set("expert", {
    ...author,
    id: "expert",
    workspaceId: "other",
    labels: { [TEAM_ROLE_LABEL_KEY]: "expert" },
  });
  h.agents.set("plan", {
    ...author,
    id: "plan",
    labels: { [TEAM_ROLE_LABEL_KEY]: "plan-reviewer" },
  });
  const reuse = await tool.execute(
    { role: "plan-reviewer", agentId: "plan", preset: "Default", prompt: "R2" },
    h.ctx,
  );
  assert.match(reuse.text!, /Same-model review:.*expert `expert`/);
  assert.match(reuse.text!, /keeps its existing model/);
  assert.match(
    reuse.text!,
    /only to this dispatch.*paseo_team_roster.*"Default"/,
  );
  assert.equal(h.sent[0].text, "R2");
  assert.deepEqual(h.agents.get("coord")!.metadata, saved);
  h.agents.get("expert")!.provider = "different";
  const otherProvider = await tool.execute(
    { role: "plan-reviewer", agentId: "plan", prompt: "Again" },
    h.ctx,
  );
  assert.ok(!otherProvider.isError);
  assert.doesNotMatch(
    otherProvider.text!,
    /Same-model|only to this dispatch|keeps its existing model/,
  );
  const samePreset = await tool.execute(
    {
      role: "plan-reviewer",
      agentId: "plan",
      preset: "Switch",
      prompt: "Follow up",
    },
    h.ctx,
  );
  assert.match(samePreset.text!, /keeps its existing model/);
  assert.doesNotMatch(
    samePreset.text!,
    /paseo_team_roster|only to this dispatch/,
  );
});

test("dispatch skips usage without backups and shares in-flight and successful reads for 30s per tool", async (t) => {
  let calls = 0;
  let time = 0;
  const h = dispatchHarness(t, async () => {
    calls++;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (calls === 2) throw new Error("usage unavailable");
    return exhaustedClaude;
  });
  const newTool = () => createTeamDispatchTool({ now: () => time });
  const tool = newTool();
  const run = async (role: string, preset: string, dispatch = tool) => {
    const result = await dispatch.execute(
      { role, preset, prompt: "Check" },
      h.ctx,
    );
    assert.ok(!result.isError, result.text);
  };
  await run("developer", "Default");
  await run("expert", "Switch");
  assert.equal(calls, 0);
  await Promise.all([run("developer", "Switch"), run("devops", "Switch")]);
  assert.equal(calls, 1);
  assert.deepEqual(h.created.slice(-2), [
    "codex/gpt-6.2-astra",
    "codex/gpt-6.2-astra",
  ]);
  time = 29_999;
  await run("developer", "Switch");
  assert.equal(calls, 1);
  time++;
  await run("developer", "Switch");
  assert.equal(calls, 2);
  assert.equal(h.created.at(-1), "claude/claude-opus-5-5");
  await run("developer", "Switch");
  assert.equal(calls, 3, "failed lookups are not cached");
  assert.equal(h.created.at(-1), "codex/gpt-6.2-astra");
  await run("developer", "Switch", newTool());
  assert.equal(calls, 4);
});

test("one dispatch tool isolates in-flight and cached usage by Paseo client", async (t) => {
  let firstCalls = 0;
  let secondCalls = 0;
  const h = dispatchHarness(t, async () => {
    firstCalls++;
    await new Promise<void>((resolve) => setImmediate(resolve));
    return exhaustedClaude;
  });
  const other = h.contextFor(async () => {
    secondCalls++;
    return { providers: [] };
  });
  const tool = createTeamDispatchTool({ now: () => 0 });
  const run = async (ctx: AgentToolContext) => {
    const result = await tool.execute(
      { role: "developer", preset: "Switch", prompt: "Check" },
      ctx,
    );
    assert.ok(!result.isError, result.text);
    return (result.structuredContent as { provider: string }).provider;
  };
  const expected = ["codex/gpt-6.2-astra", "claude/claude-opus-5-5"];
  assert.deepEqual(await Promise.all([run(h.ctx), run(other)]), expected);
  assert.deepEqual([await run(h.ctx), await run(other)], expected);
  assert.deepEqual([firstCalls, secondCalls], [1, 1]);
});

test("paseo_team_dispatch dispatches smoothly with latest slot model on roster drift, appends [Team Roster Updated], and updates lastSeenRoster", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-roster-sync-"));
  const prevCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, "config");
  const cwd = path.join(tmpDir, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const presetA = {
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
  const presetB = {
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
    default: "PresetA",
    projects: {},
    teams: { PresetA: presetA, PresetB: presetB },
  });

  const seenByCoord = new Map<string, RosterSnapshot>();
  const created: Array<{ title: string; provider: string }> = [];
  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-drift",
      {
        id: "coord-drift",
        workspaceId: "wks_d",
        cwd,
        status: "idle",
        provider: "claude",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
        labels: {},
      },
    ],
  ]);

  const base = makeMockPaseo().paseo as Record<string, unknown>;
  const paseo = {
    ...base,
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      ref(id: string) {
        return {
          async refresh() {
            const a = agents.get(id);
            return a ? { agent: a } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            const a = agents.get(id);
            if (a) a.metadata = { ...(a.metadata as object), ...patch };
          },
          async send() {},
        };
      },
    },
    workspaces: {
      ref() {
        return {
          agents: {
            async create(opts: {
              title: string;
              config: { provider: string };
            }) {
              created.push({
                title: opts.title,
                provider: opts.config.provider,
              });
              return { id: `sub-${created.length}` };
            },
          },
        };
      },
    },
  } as never;

  const rosterTool = createRosterTool({
    onRosterSeen: (id, snap) => seenByCoord.set(id, snap),
  });
  const dispatchTool = createTeamDispatchTool({
    getLastSeenRoster: (id) => seenByCoord.get(id),
    recordSeenRoster: (id, snap) => seenByCoord.set(id, snap),
  });
  const ctx = {
    agent: agents.get("coord-drift"),
    paseo,
  } as never;

  // 1. protocol-only call does NOT seed lastSeenRoster; roster call DOES
  await rosterTool.execute({ section: "protocol" }, ctx);
  assert.equal(seenByCoord.has("coord-drift"), false);
  await rosterTool.execute({ section: "roster" }, ctx);
  assert.equal(seenByCoord.get("coord-drift")?.teamName, "PresetA");

  // 2. Global default changes to PresetB (slot 2 changed from Gemini -> Codex)
  saveConfig({
    schemaVersion: 5,
    default: "PresetB",
    projects: {},
    teams: { PresetA: presetA, PresetB: presetB },
  });

  // Explicit slot=2 dispatch succeeds smoothly using latest PresetB model and surfaces [Team Roster Updated]!
  const drifted = await dispatchTool.execute(
    {
      role: "code-reviewer",
      slot: 2,
      title: "Code Reviewer #2 (Gemini)",
      prompt: "Review diff",
    },
    ctx,
  );
  assert.notEqual(drifted.isError, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].provider, "codex/gpt-6.2-astra");
  assert.match(drifted.text ?? "", /\[Team Roster Updated\]/);
  assert.match(drifted.text ?? "", /`PresetA` -> `PresetB`/);
  assert.match(drifted.text ?? "", /codex\/gpt-6\.2-astra/);
  assert.equal(seenByCoord.get("coord-drift")?.teamName, "PresetB");

  // Subsequent dispatch with no further drift does NOT repeat [Team Roster Updated]
  const followUp = await dispatchTool.execute(
    { role: "code-reviewer", slot: 2, prompt: "Review diff" },
    ctx,
  );
  assert.notEqual(followUp.isError, true);
  assert.equal(created.length, 2);
  assert.equal(created[1].provider, "codex/gpt-6.2-astra");
  assert.doesNotMatch(followUp.text ?? "", /\[Team Roster Updated\]/);

  // 3. Reorder/edit developer model in PresetB while keeping reviewer slot=1 unchanged:
  //    dispatching slot=1 succeeds and appends [Team Roster Updated]!
  const presetBEdited = {
    ...presetB,
    developer: { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
  };
  saveConfig({
    schemaVersion: 5,
    default: "PresetB",
    projects: {},
    teams: { PresetA: presetA, PresetB: presetBEdited },
  });
  const okWithNotice = await dispatchTool.execute(
    { role: "code-reviewer", slot: 1, prompt: "Review diff" },
    ctx,
  );
  assert.notEqual(okWithNotice.isError, true);
  assert.equal(created.length, 3);
  assert.match(okWithNotice.text ?? "", /\[Team Roster Updated\]/);
  assert.match(okWithNotice.text ?? "", /antigravity\/gemini-4-neon/);

  // 4. Parallel same-turn [slot=1, slot=2] after in-place seat edit both dispatch smoothly with latest config!
  const presetC = {
    ...presetA,
    codeReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "codex/gpt-6.2-astra", thinking: "high" },
    ],
    planReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "codex/gpt-6.2-astra", thinking: "high" },
    ],
  };
  saveConfig({
    schemaVersion: 5,
    default: "PresetA",
    projects: {},
    teams: { PresetA: presetA, PresetB: presetB, PresetC: presetC },
  });
  await rosterTool.execute({ section: "roster" }, ctx);
  assert.equal(seenByCoord.get("coord-drift")?.teamName, "PresetA");

  saveConfig({
    schemaVersion: 5,
    default: "PresetA",
    projects: {},
    teams: { PresetA: presetC, PresetB: presetB },
  });
  const [par1, par2] = await Promise.all([
    dispatchTool.execute(
      { role: "code-reviewer", slot: 1, prompt: "Parallel slot 1" },
      ctx,
    ),
    dispatchTool.execute(
      {
        role: "code-reviewer",
        slot: 2,
        preset: "PresetA",
        prompt: "Parallel slot 2 with same-name preset",
      },
      ctx,
    ),
  ]);
  assert.notEqual(par1.isError, true, "slot=1 should succeed");
  assert.notEqual(
    par2.isError,
    true,
    "parallel slot=2 should smoothly dispatch with latest model instead of rejecting",
  );
  assert.equal(created.at(-1)?.provider, "codex/gpt-6.2-astra");

  // 5. A4: Temporary rawArgs preset in paseo_team_roster does NOT pollute lastSeenRoster
  const beforeRawArgs = seenByCoord.get("coord-drift")?.hash;
  await rosterTool.execute(
    { section: "roster", rawArgs: "use preset PresetB check auth" },
    ctx,
  );
  assert.equal(seenByCoord.get("coord-drift")?.hash, beforeRawArgs);

  // 6. B6: Unified resolveConversationDirectives uses title preset only before directives persist
  assert.equal(
    resolveConversationDirectives(
      { [TEAM_ENABLED_METADATA_KEY]: true },
      "/paseo-team use preset PresetB, build auth",
    ).teamOverride,
    "PresetB",
  );
  assert.equal(
    resolveCurrentRosterSnapshot(
      cwd,
      { [TEAM_ENABLED_METADATA_KEY]: true },
      [],
      "/paseo-team use preset PresetB, build auth",
    )?.teamName,
    "PresetB",
  );
  // Explicit reset ({} persisted) must NOT resurrect the title preset!
  assert.equal(
    resolveConversationDirectives(
      {
        [TEAM_ENABLED_METADATA_KEY]: true,
        [TEAM_DIRECTIVES_METADATA_KEY]: {},
      },
      "/paseo-team use preset PresetB, build auth",
    ).teamOverride,
    undefined,
  );
  assert.equal(
    computeRosterSnapshot({ teamName: "PresetA", preset: presetC }).hash,
    resolveCurrentRosterSnapshot(
      cwd,
      {
        [TEAM_ENABLED_METADATA_KEY]: true,
        [TEAM_DIRECTIVES_METADATA_KEY]: {},
      },
      [],
      "/paseo-team use preset PresetB, build auth",
    )?.hash,
  );
});

test("toLiveAgentRecord exposes hasPendingQuestion and activeTurn, and createTeamAnswerTool triggers onQuestionResolved", async () => {
  const rec = toLiveAgentRecord({
    id: "sub-q",
    status: "idle",
    activeTurn: { turnId: "t-1" },
    pendingPermissions: [
      { id: "q1", kind: "question", name: "request_user_input_async" },
    ],
  });
  assert.equal(rec?.hasPendingQuestion, true);
  assert.deepEqual(rec?.activeTurn, { turnId: "t-1" });
  assert.equal(hasPendingQuestion(rec), true);
  assert.equal(isQuestionPermission({ kind: "question" }), true);
  assert.equal(isQuestionPermission({ kind: "tool" }), false);

  const resolvedCalls: Array<{
    subagentId: string;
    behavior: "allow" | "deny";
  }> = [];
  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-1",
      {
        id: "coord-1",
        workspaceId: "wks_1",
        provider: "claude",
        status: "running",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
        labels: {},
      },
    ],
    [
      "sub-q",
      {
        id: "sub-q",
        workspaceId: "wks_1",
        parentAgentId: "coord-1",
        provider: "codex",
        status: "idle",
        metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
        labels: { [TEAM_ROLE_LABEL_KEY]: "devops" },
        pendingPermissions: [
          {
            id: "q-deny",
            kind: "question",
            provider: "codex",
            name: "request_user_input_async",
            input: {
              questions: [{ id: "0", header: "Q1", question: "Proceed?" }],
            },
          },
        ],
      },
    ],
  ]);

  const paseo = {
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      ref(id: string) {
        return {
          async refresh() {
            const a = agents.get(id);
            return a ? { agent: a } : null;
          },
          async respondToPermission(opts: { requestId: string }) {
            const a = agents.get(id);
            if (a && Array.isArray(a.pendingPermissions)) {
              a.pendingPermissions = a.pendingPermissions.filter(
                (p) => (p as { id?: string }).id !== opts.requestId,
              );
            }
          },
        };
      },
    },
  } as never;

  const tool = createTeamAnswerTool({
    confirmDelaysMs: [0],
    onQuestionResolved: (evt) => {
      resolvedCalls.push({
        subagentId: evt.subagentId,
        behavior: evt.behavior,
      });
    },
  });

  const denyOut = await tool.execute(
    { agentId: "sub-q", requestId: "q-deny", behavior: "deny" },
    { agent: agents.get("coord-1"), paseo } as never,
  );
  assert.equal(denyOut.isError, undefined);
  assert.match(
    denyOut.text ?? "",
    /subagent is now idle \(no new turn started\)/,
  );
  assert.deepEqual(resolvedCalls, [{ subagentId: "sub-q", behavior: "deny" }]);
});

test("Domain C1/C3 & A7 predicates: parallel duplicate slot drift, A->B->A flip-back, deny text sync, and orthogonal plan/question predicates", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-c1-c3-"));
  const cwd = path.join(dir, "repo");
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // --- A7 orthogonal predicates: idle + kind:"plan" preserves UI status while staying non-executing ---
  const planRec = toLiveAgentRecord({
    id: "sub-plan",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [
      { id: "plan-1", kind: "plan", description: "Approve deployment plan" },
    ],
  });
  assert.equal(planRec?.status, "awaiting_permission");
  assert.equal(planRec?.rawStatus, "idle");
  assert.equal(planRec?.hasPendingInteraction, true);
  assert.deepEqual(planRec?.pendingInteractiveIds, ["plan-1"]);
  assert.equal(isTurnActivelyExecuting(planRec), false);
  assert.equal(hasPendingPostTurnInteraction(planRec), true);
  assert.equal(isPostTurnInteractivePermission({ kind: "plan" }), true);
  assert.equal(isPostTurnInteractivePermission({ kind: "tool" }), false);
  assert.deepEqual(
    extractPendingInteractiveRequestIds([
      { id: "q1", kind: "question" },
      { id: "p1", kind: "plan" },
      { id: "t1", kind: "tool" },
    ]),
    ["q1", "p1"],
  );

  // --- C1: Promise.all([slot=1, slot=2, slot=2(preset=Same)]) rejects BOTH parallel slot=2 calls,
  //         and same-turn A -> B -> A flip-back rejects stale retry ---
  const presetA = {
    developer: { model: "codex/gpt-6.2-astra", thinking: "high" },
    expert: { model: "claude/claude-opus-5-5", thinking: "high" },
    planReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "antigravity/gemini-4-neon", thinking: "high" },
    ],
    codeReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "antigravity/gemini-4-neon", thinking: "high" },
    ],
  };
  const presetB = {
    ...presetA,
    codeReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "codex/gpt-6.2-astra", thinking: "high" },
    ],
    planReviewers: [
      { model: "claude/claude-opus-5-5", thinking: "high" },
      { model: "codex/gpt-6.2-astra", thinking: "high" },
    ],
  };
  saveConfig({
    schemaVersion: 5,
    default: "PresetA",
    projects: {},
    teams: { PresetA: presetA },
  });

  const baselineMap = new Map<
    string,
    {
      hash: string;
      teamName: string;
      roles: RosterSnapshot["roles"];
    }
  >();
  baselineMap.set(
    "coord-c1",
    computeRosterSnapshot({ teamName: "PresetA", preset: presetA }),
  );
  let lockChain = Promise.resolve();
  const createdPayloads: Array<Record<string, unknown>> = [];
  const c1Paseo = {
    providers: {
      async snapshot() {
        return { providers: [] };
      },
    },
    agents: {
      async list() {
        return { entries: [] };
      },
      async create(opts: Record<string, unknown>) {
        createdPayloads.push(opts);
        return { id: `sub-${createdPayloads.length}` };
      },
      ref() {
        return {
          async refresh() {
            return {
              agent: {
                id: "coord-c1",
                workspaceId: "wks_c1",
                cwd,
                provider: "claude",
                title: "C1 test",
                metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
              },
            };
          },
          async setMetadata() {},
        };
      },
    },
  } as never;

  const dispatchTool = createTeamDispatchTool({
    getLastSeenRoster: (id) => baselineMap.get(id),
    recordSeenRoster: (id, snap) => {
      baselineMap.set(id, snap);
    },
    runInCoordinatorLock: async (_paseo, _agent, task) => {
      const prev = lockChain;
      let release!: () => void;
      lockChain = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await task();
      } finally {
        release();
      }
    },
  });
  const ctx = {
    paseo: c1Paseo,
    agent: {
      id: "coord-c1",
      workspaceId: "wks_c1",
      cwd,
      provider: "claude",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
  } as unknown as AgentToolContext;

  // Drift PresetA in-place: slot 2 changes Gemini -> Codex
  saveConfig({
    schemaVersion: 5,
    default: "PresetA",
    projects: {},
    teams: { PresetA: presetB },
  });

  const [r1, r2a, r2b] = await Promise.all([
    dispatchTool.execute(
      { role: "code-reviewer", slot: 1, prompt: "Review 1" },
      ctx,
    ),
    dispatchTool.execute(
      { role: "code-reviewer", slot: 2, prompt: "Review 2A" },
      ctx,
    ),
    dispatchTool.execute(
      {
        role: "code-reviewer",
        slot: 2,
        preset: "PresetA",
        prompt: "Review 2B with same active preset",
      },
      ctx,
    ),
  ]);
  assert.notEqual(r1.isError, true, "unchanged slot 1 succeeds");
  assert.notEqual(
    r2a.isError,
    true,
    "parallel slot=2 dispatches smoothly with latest config",
  );
  assert.notEqual(
    r2b.isError,
    true,
    "second parallel slot=2 also dispatches smoothly with latest config",
  );
  assert.match(
    `${r1.text ?? ""}\n${r2a.text ?? ""}\n${r2b.text ?? ""}`,
    /\[Team Roster Updated\]/,
    "at least one dispatch surfaces the updated roster",
  );

  // Same-turn A -> B -> A flip-back: switch config BACK to presetA!
  saveConfig({
    schemaVersion: 5,
    default: "PresetA",
    projects: {},
    teams: { PresetA: presetA },
  });
  const flipBackOk = await dispatchTool.execute(
    {
      role: "code-reviewer",
      slot: 2,
      prompt: "Dispatch after flip-back to A",
    },
    ctx,
  );
  assert.notEqual(
    flipBackOk.isError,
    true,
    "A -> B -> A flip-back dispatches smoothly with updated slot=2 model",
  );
  assert.match(flipBackOk.text ?? "", /\[Team Roster Updated\]/);
  assert.match(flipBackOk.text ?? "", /antigravity\/gemini-4-neon/);

  // --- C3: createTeamAnswerTool(deny) synchronizes text with hasPendingTurnReport ---
  let pendingReportFlag = true;
  const seenReqIds: string[] = [];
  const agents = new Map<string, Record<string, unknown>>([
    [
      "coord-c3",
      {
        id: "coord-c3",
        workspaceId: "wks_c3",
        provider: "claude",
        status: "running",
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
        labels: {},
      },
    ],
    [
      "sub-c3",
      {
        id: "sub-c3",
        workspaceId: "wks_c3",
        parentAgentId: "coord-c3",
        provider: "codex",
        status: "idle",
        metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
        labels: { [TEAM_ROLE_LABEL_KEY]: "devops" },
        pendingPermissions: [
          {
            id: "q-c3-1",
            kind: "question",
            provider: "codex",
            name: "request_user_input_async",
            input: {
              questions: [{ id: "0", header: "Q", question: "Proceed?" }],
            },
          },
        ],
      },
    ],
  ]);
  const c3Paseo = {
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      ref(id: string) {
        return {
          async refresh() {
            const a = agents.get(id);
            return a ? { agent: a } : null;
          },
          async respondToPermission(opts: { requestId: string }) {
            const a = agents.get(id);
            if (a && Array.isArray(a.pendingPermissions)) {
              a.pendingPermissions = a.pendingPermissions.filter(
                (p) => (p as { id?: string }).id !== opts.requestId,
              );
            }
          },
        };
      },
    },
  } as never;
  const answerTool = createTeamAnswerTool({
    confirmDelaysMs: [0],
    onQuestionResolved: (evt) => {
      seenReqIds.push(evt.requestId);
      return { hasPendingTurnReport: pendingReportFlag };
    },
  });

  const denyWithQueued = await answerTool.execute(
    { agentId: "sub-c3", requestId: "q-c3-1", behavior: "deny" },
    { agent: agents.get("coord-c3"), paseo: c3Paseo } as never,
  );
  assert.equal(denyWithQueued.isError, undefined);
  assert.deepEqual(seenReqIds, ["q-c3-1"]);
  assert.match(
    denyWithQueued.text ?? "",
    /completed turn report is queued for delivery; end your turn now and wait for `\[Team Subagent Result\]`/,
  );
  assert.doesNotMatch(denyWithQueued.text ?? "", /paseo_team_dispatch/);
  assert.equal(
    (denyWithQueued.structuredContent as { pendingTurnReport?: boolean })
      ?.pendingTurnReport,
    true,
  );

  // Without a pending report, idle deny keeps follow-up guidance
  pendingReportFlag = false;
  (agents.get("sub-c3")!.pendingPermissions as unknown[]) = [
    {
      id: "q-c3-2",
      kind: "question",
      provider: "codex",
      name: "request_user_input_async",
      input: { questions: [{ id: "0", header: "Q", question: "Proceed?" }] },
    },
  ];
  const denyIdleNoReport = await answerTool.execute(
    { agentId: "sub-c3", requestId: "q-c3-2", behavior: "deny" },
    { agent: agents.get("coord-c3"), paseo: c3Paseo } as never,
  );
  assert.match(denyIdleNoReport.text ?? "", /paseo_team_dispatch/);
  assert.equal(
    (denyIdleNoReport.structuredContent as { pendingTurnReport?: boolean })
      ?.pendingTurnReport,
    undefined,
  );
});

test("fetchLiveAgentMapOrNull coalesces concurrent in-flight requests per Paseo client and isolates returned Maps", async () => {
  let listCalls = 0;
  let releaseFetch!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  const sharedClient = {
    agents: {
      list: async () => {
        listCalls += 1;
        await gate;
        return {
          entries: [
            {
              agent: {
                id: "coord-1",
                provider: "claude",
                status: "idle",
                cwd: "/repo",
                title: "Team task",
                metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
              },
            },
          ],
        };
      },
    },
  } as never;

  const p1 = fetchLiveAgentMapOrNull(sharedClient);
  const p2 = fetchLiveAgentMapOrNull(sharedClient);
  const p3 = fetchLiveAgentMapOrNull(sharedClient);
  releaseFetch();

  const [m1, m2, m3] = await Promise.all([p1, p2, p3]);
  assert.equal(listCalls, 1);
  assert.ok(m1 && m2 && m3);
  assert.equal(m1.size, 1);
  // Mutating one returned Map must never affect sibling callers
  m1.delete("coord-1");
  assert.equal(m2.has("coord-1"), true);
  assert.equal(m3.has("coord-1"), true);

  // Subsequent call after settlement performs a fresh fetch
  const m4 = await fetchLiveAgentMapOrNull(sharedClient);
  assert.equal(listCalls, 2);
  assert.equal(m4?.has("coord-1"), true);
});

test("dispatch and answer canonicalize short-prefix agentId to full UUID after refresh before setMetadata/send/respond", async () => {
  const fullSubId = "eabb875e-eef6-4303-b6f0-201a4298fd1f";
  const handoffSubId = "99998888-1111-4222-8333-444455556666";
  const coordId = "f572935f-d2e4-4288-a3f0-ebe7cfec44ea";
  const metadataCalls: Array<{
    agentId: string;
    patch: Record<string, unknown>;
  }> = [];
  const sendCalls: string[] = [];
  const respondCalls: Array<{ agentId: string; requestId: string }> = [];
  const answeredCallbacks: Array<{ agentId: string; requestId: string }> = [];

  const snaps = new Map<string, Record<string, unknown>>([
    [
      coordId,
      {
        id: coordId,
        workspaceId: "wks_win",
        parentAgentId: null,
        cwd: "D:\\js\\multichrome",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "running",
        title: "Coordinator",
        labels: {},
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
    [
      fullSubId,
      {
        id: fullSubId,
        workspaceId: "wks_win",
        parentAgentId: coordId,
        cwd: "D:\\js\\multichrome",
        provider: "codex",
        model: "gpt-6.3-astra",
        status: "idle",
        title: "Developer",
        labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
          [TEAM_ACTIVE_GROUP_METADATA_KEY]: "step4-frontend-p0",
        },
        pendingPermissions: [
          {
            id: "perm-q-1",
            kind: "question",
            input: {
              questions: [
                {
                  header: "Confirm",
                  question: "Keep old route?",
                  options: [{ label: "Yes" }, { label: "No" }],
                },
              ],
            },
          },
        ],
      },
    ],
    [
      handoffSubId,
      {
        id: handoffSubId,
        workspaceId: "wks_win",
        parentAgentId: coordId,
        cwd: "D:\\js\\multichrome",
        provider: "codex",
        model: "gpt-6.3-astra",
        status: "idle",
        title: "Developer backup",
        labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
    ],
  ]);

  const resolveSnap = (id: string) => {
    if (snaps.has(id)) return snaps.get(id);
    const matches = [...snaps.values()].filter((s) =>
      String(s.id).startsWith(id),
    );
    return matches.length === 1 ? matches[0] : undefined;
  };

  const paseoMock = {
    agents: {
      list: async () => ({
        entries: [...snaps.values()].map((agent) => ({ agent })),
      }),
      ref: (id: string) => ({
        id,
        refresh: async () => {
          const agent = resolveSnap(id);
          if (!agent) throw new Error(`Agent not found: ${id}`);
          return { agent };
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          // Simulate Paseo AgentManager.writeStoredMetadata requiring exact full UUID
          if (!snaps.has(id)) throw new Error(`Agent not found: ${id}`);
          metadataCalls.push({ agentId: id, patch });
        },
        send: async () => {
          sendCalls.push(id);
        },
        respondToPermission: async ({ requestId }: { requestId: string }) => {
          if (!snaps.has(id)) throw new Error(`Agent not found: ${id}`);
          respondCalls.push({ agentId: id, requestId });
          const current = snaps.get(id);
          if (current) {
            current.pendingPermissions = [];
          }
        },
      }),
    },
  };

  const ctx = {
    agent: snaps.get(coordId),
    paseo: paseoMock,
  } as never;

  // 1. Dispatch with 8-char prefix canonicalizes to full UUID before setMetadata & send
  const dispatchTool = createTeamDispatchTool();
  const res = await dispatchTool.execute(
    { role: "developer", agentId: "eabb875e", prompt: "Fix remaining 3 files" },
    ctx,
  );
  assert.notEqual(res.isError, true);
  assert.deepEqual(sendCalls, [fullSubId]);
  assert.equal(metadataCalls.length, 1);
  assert.equal(metadataCalls[0].agentId, fullSubId);
  assert.equal(metadataCalls[0].patch[TEAM_ACTIVE_GROUP_METADATA_KEY], "");
  assert.equal(
    (res.structuredContent as { agentId?: string })?.agentId,
    fullSubId,
  );
  assert.match(res.text ?? "", new RegExp(fullSubId));

  // 2. Dispatch with coordinator's own 8-char prefix is rejected as self-dispatch
  const selfRes = await dispatchTool.execute(
    { role: "developer", agentId: "f572935f", prompt: "self" },
    ctx,
  );
  assert.equal(selfRes.isError, true);
  assert.match(selfRes.text ?? "", /coordinator itself/i);

  // 3. Dispatch with 8-char prefix follows handoff chain after canonicalizing full UUID
  sendCalls.length = 0;
  const handoffDispatchTool = createTeamDispatchTool({
    resolveCurrentSubagentId: async (_paseo, id) =>
      id === fullSubId ? handoffSubId : id,
  });
  const handoffRes = await handoffDispatchTool.execute(
    {
      role: "developer",
      agentId: "eabb875e",
      prompt: "Follow up after handoff",
    },
    ctx,
  );
  assert.notEqual(handoffRes.isError, true);
  assert.deepEqual(sendCalls, [handoffSubId]);
  assert.equal(
    (handoffRes.structuredContent as { agentId?: string })?.agentId,
    handoffSubId,
  );

  // 4. Answer tool with 8-char prefix canonicalizes to full UUID before respondToPermission & callback
  const answerTool = createTeamAnswerTool({
    confirmDelaysMs: [0],
    onQuestionResolved: ({ subagentId, requestId }) => {
      answeredCallbacks.push({ agentId: subagentId, requestId });
    },
  });
  const ansRes = await answerTool.execute(
    { agentId: "eabb875e", requestId: "perm-q-1", answers: ["Yes"] },
    ctx,
  );
  assert.notEqual(ansRes.isError, true);
  assert.deepEqual(respondCalls, [
    { agentId: fullSubId, requestId: "perm-q-1" },
  ]);
  assert.deepEqual(answeredCallbacks, [
    { agentId: fullSubId, requestId: "perm-q-1" },
  ]);
  assert.equal(
    (ansRes.structuredContent as { agentId?: string })?.agentId,
    fullSubId,
  );
});
