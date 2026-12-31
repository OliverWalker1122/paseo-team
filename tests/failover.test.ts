import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { offlineClient, type SentMessage } from "./offline-client.ts";
import { saveConfig } from "../server/config-store.ts";
import {
  DeliveryOutboxStore,
  detectReplyVerdict,
  detectReplyVerdictMetadata,
  EXPERT_INLINE_FULL_REPLY_MAX_CHARS,
  EXPERT_PARALLEL_MEMBER_INLINE_REPLY_MAX_CHARS,
  extractBlockingBlocks,
  extractBlockingLines,
  extractMarkdownToc,
  formatSubagentDeliverySummary,
  INLINE_FULL_REPLY_MAX_CHARS,
  PARALLEL_MEMBER_INLINE_REPLY_MAX_CHARS,
  resolveDefaultInlineReplyMaxChars,
} from "../server/delivery.ts";
import { computeRosterSnapshot } from "../server/handlers.ts";
import { extractLatestAssistantFullText } from "../server/failover-helpers.ts";
import { CoordinatorFailoverManager } from "../server/failover.ts";
import { redactPermissionCommand } from "../server/redaction.ts";
import {
  assessProviderUsage,
  classifyTurnInterruption,
  computeResetDelayMs,
  findNativeQuotaNotice,
  isExcludedNonQuotaError,
  isFallbackProviderEligible,
  isOverloadFailureMessage,
  isQuotaFailureMessage,
  parseResetTimeFromText,
  redactSensitiveText,
} from "../server/quota.ts";
import {
  COORDINATOR_COMPACT_TIMELINE_KIND,
  COORDINATOR_HANDOFF_TIMELINE_KIND,
  LEGACY_TEAM_WAVE_LABEL_KEY,
  TEAM_ACTIVE_GROUP_METADATA_KEY,
  TEAM_DIRECTIVES_METADATA_KEY,
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_ENABLED_METADATA_KEY,
  TEAM_GROUP_LABEL_KEY,
  TEAM_HANDOFF_COUNT_METADATA_KEY,
  TEAM_HANDOFF_FROM_METADATA_KEY,
  TEAM_HANDOFF_GROUP_METADATA_KEY,
  TEAM_HANDOFF_TO_METADATA_KEY,
  TEAM_ROLE_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
  TEAM_SCOPE_LABEL_KEY,
  TEAM_SLOT_LABEL_KEY,
} from "../shared/contracts.ts";

test("outbox preserves delivered IDs after a UTF-8 BOM and CRLF round trip", (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), "team 队列 "));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const store = new DeliveryOutboxStore({ configDir });
  store.markDelivered("sent");
  const file = path.join(configDir, "delivery-outbox.json");
  writeFileSync(
    file,
    "\uFEFF" + readFileSync(file, "utf8").replaceAll("\n", "\r\n"),
  );
  assert.ok(new DeliveryOutboxStore({ configDir }).hasDelivered("sent"));
});

test("quota classification matches real 5h/rate limits while excluding context, billing, and prose", () => {
  assert.equal(isQuotaFailureMessage("You've hit your 5-hour limit"), true);
  assert.equal(isQuotaFailureMessage("HTTP 429 Too Many Requests"), true);
  assert.equal(isQuotaFailureMessage("usage_limit_reached"), true);
  assert.equal(isQuotaFailureMessage("Quota exceeded for model"), true);

  // Exclusions (context, billing, and auth errors must never trigger quota failover)
  assert.equal(isExcludedNonQuotaError("context_length_exceeded"), true);
  assert.equal(isQuotaFailureMessage("maximum context length exceeded"), false);
  assert.equal(isQuotaFailureMessage("credit balance is too low"), false);
  assert.equal(isQuotaFailureMessage("invalid_api_key HTTP 401"), false);
  assert.equal(isQuotaFailureMessage("Normal syntax error in TS"), false);

  assert.equal(isOverloadFailureMessage("HTTP 529 overloaded_error"), true);
  assert.equal(
    isOverloadFailureMessage("Service is temporarily overloaded"),
    true,
  );
  assert.equal(isOverloadFailureMessage("context window exceeded"), false);
});

test("parseResetTimeFromText handles ISO, relative durations, date+clock, and clock formats", () => {
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  assert.equal(
    parseResetTimeFromText("Limit resets at 2026-11-28T14:30:00Z", now),
    "2026-11-28T14:30:00.000Z",
  );
  assert.equal(
    parseResetTimeFromText("Please try again in 2 hours 15 minutes", now),
    "2026-11-28T12:15:00.000Z",
  );
  assert.equal(
    parseResetTimeFromText("Usage limit reached · resets in 45m", now),
    "2026-11-28T10:45:00.000Z",
  );
  assert.equal(
    parseResetTimeFromText(
      "You've hit your limit · resets Nov 29, 3pm UTC",
      now,
    ),
    "2026-11-29T15:00:00.000Z",
  );
  assert.equal(
    parseResetTimeFromText("You've hit your limit · resets 5:30 PM UTC", now),
    "2026-11-28T17:30:00.000Z",
  );
  // Real Claude IANA time zone format (Asia/Taipei = UTC+8):
  // 2026-12-03T15:04:28Z is 23:04:28 Asia/Taipei -> next 1:50am Asia/Taipei is 2026-12-03T17:50:00Z
  assert.equal(
    parseResetTimeFromText(
      "You've hit your 5-hour limit · resets 1:50am (Asia/Taipei)",
      Date.parse("2026-12-03T15:04:28.000Z"),
    ),
    "2026-12-03T17:50:00.000Z",
  );
  // Date + clock with IANA time zone (America/New_York EST = UTC-5 in Nov):
  assert.equal(
    parseResetTimeFromText(
      "You've hit your limit · resets Nov 29, 3pm (America/New_York)",
      now,
    ),
    "2026-11-29T20:00:00.000Z",
  );
  assert.equal(parseResetTimeFromText("No time mentioned here", now), null);
});

test("findNativeQuotaNotice and classifyTurnInterruption prevent false positives on non-zero output or canceled turns", () => {
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  const baseSnap = {
    id: "coord-1",
    provider: "claude",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    lastUserMessageAt: "2026-11-28T09:59:00.000Z",
    lastUsage: { outputTokens: 0 },
  };

  // Claude zero-output boilerplate matches
  const claudeNotice = findNativeQuotaNotice({
    snapshot: baseSnap,
    turnId: "t1",
    nowMs: now,
    page: {
      entries: [
        {
          provider: "claude",
          turnId: "t1",
          timestamp: "2026-11-28T09:59:30.000Z",
          item: {
            type: "assistant_message",
            messageId: "m-quota",
            text: "You've hit your session limit · resets 3pm UTC",
          },
        },
      ],
    },
  });
  assert.ok(claudeNotice);
  assert.equal(claudeNotice.id, "m-quota");
  assert.equal(claudeNotice.parsedResetsAt, "2026-11-28T15:00:00.000Z");

  // Non-zero output prose mentioning rate limit MUST NOT match
  assert.equal(
    findNativeQuotaNotice({
      snapshot: { ...baseSnap, lastUsage: { outputTokens: 42 } },
      page: {
        entries: [
          {
            turnId: "t2",
            timestamp: "2026-11-28T09:59:30.000Z",
            item: {
              type: "assistant_message",
              messageId: "m-prose",
              text: "You've hit your session limit · resets 3pm UTC",
            },
          },
        ],
      },
    }),
    null,
  );

  // Error timeline item matches even without assistant message
  const errNotice = findNativeQuotaNotice({
    snapshot: { ...baseSnap, provider: "codex" },
    page: {
      entries: [
        {
          turnId: "t3",
          timestamp: "2026-11-28T09:59:40.000Z",
          item: {
            type: "error",
            message: "Usage limit reached. Try again in 30 minutes.",
          },
        },
      ],
    },
    nowMs: now,
  });
  assert.ok(errNotice);
  assert.equal(errNotice.parsedResetsAt, "2026-11-28T10:30:00.000Z");

  // Canceled turns never trigger
  assert.equal(
    classifyTurnInterruption({
      outcome: { kind: "canceled", reason: "user" },
      snapshot: baseSnap,
      nowMs: now,
    }),
    null,
  );

  // Overload requires triggerOnOverload=true
  assert.equal(
    classifyTurnInterruption({
      outcome: {
        kind: "failed",
        error: { code: "overloaded_error", message: "HTTP 529 overloaded" },
      },
      snapshot: baseSnap,
      triggerOnOverload: false,
      nowMs: now,
    }),
    null,
  );
  const overloadHit = classifyTurnInterruption({
    outcome: {
      kind: "failed",
      error: { code: "overloaded_error", message: "HTTP 529 overloaded" },
    },
    snapshot: baseSnap,
    triggerOnOverload: true,
    nowMs: now,
  });
  assert.equal(overloadHit?.reason, "overload");
});

test("assessProviderUsage is fail-closed across multi-window reports and redacts secrets", () => {
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  const blockedUsage = {
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: "2026-11-28T09:59:00.000Z",
        windows: [
          {
            id: "five_hour",
            label: "5-hour",
            usedPct: 100,
            resetsAt: "2026-11-28T13:00:00.000Z",
          },
          { id: "weekly", label: "Weekly", usedPct: 40 },
        ],
      },
      {
        providerId: "codex",
        status: "available",
        fetchedAt: "2026-11-28T09:59:00.000Z",
        windows: [{ id: "5h", label: "5h", remainingPct: 75 }],
      },
    ],
  };

  const claudeBlocked = assessProviderUsage({
    usageResponse: blockedUsage,
    providerId: "claude",
    nowMs: now,
  });
  assert.equal(claudeBlocked.state, "blocked");
  assert.deepEqual(claudeBlocked.exhaustedWindowIds, ["five_hour"]);
  assert.equal(claudeBlocked.resetsAt, "2026-11-28T13:00:00.000Z");

  const codexReady = assessProviderUsage({
    usageResponse: blockedUsage,
    providerId: "codex",
    nowMs: now,
  });
  assert.equal(codexReady.state, "ready");
  assert.equal(codexReady.usedPct, 25);

  // Missing previously exhausted window fails closed as unknown
  const missingReq = assessProviderUsage({
    usageResponse: {
      providers: [
        {
          providerId: "claude",
          status: "available",
          fetchedAt: "2026-11-28T09:59:00.000Z",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 30 }],
        },
      ],
    },
    providerId: "claude",
    nowMs: now,
    requiredWindowIds: ["five_hour"],
  });
  assert.equal(missingReq.state, "unknown");

  // Unknown provider returns no_source and remains eligible as fallback if ready
  assert.equal(
    assessProviderUsage({
      usageResponse: blockedUsage,
      providerId: "antigravity",
      nowMs: now,
    }).state,
    "no_source",
  );
  assert.equal(
    isFallbackProviderEligible({
      providerId: "claude",
      usageResponse: blockedUsage,
      nowMs: now,
    }).eligible,
    false,
  );
  assert.equal(
    isFallbackProviderEligible({
      providerId: "codex",
      usageResponse: blockedUsage,
      cooldownUntilMs: now + 60_000,
      nowMs: now,
    }).eligible,
    false,
  );
  assert.equal(
    isFallbackProviderEligible({
      providerId: "codex",
      usageResponse: blockedUsage,
      nowMs: now,
    }).eligible,
    true,
  );

  // Reset delay adds grace + bounded jitter
  assert.equal(
    computeResetDelayMs({
      resetsAt: "2026-11-28T10:05:00.000Z",
      nowMs: now,
      jitterRatio: 0.5,
    }),
    5 * 60_000 + 60_000 + 7_500,
  );

  // Secret redaction
  const dirty =
    "Use Bearer eyJhbGciOiJIUzI1NiJ9.abcdef and sk-ant-api03-1234567890abcdef123456 and OPENAI_API_KEY=sk-proj-abcdefghijklmnop";
  const clean = redactSensitiveText(dirty);
  assert.doesNotMatch(clean, /eyJhbGci/);
  assert.doesNotMatch(clean, /sk-ant-api03/);
  assert.doesNotMatch(clean, /sk-proj-/);
  assert.match(clean, /\[REDACTED\]/);
});

function createFailoverEnv(
  t: test.TestContext,
  fault?: "legacy" | "write-refused" | "reply-lost" | "start-failed",
) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-failover-"));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const cwd = path.join(tmp, "repo");
  mkdirSync(cwd, { recursive: true });
  process.env.XDG_CONFIG_HOME = path.join(tmp, "cfg");
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(tmp, { recursive: true, force: true });
  });

  const agents = new Map<string, Record<string, unknown>>();
  const timelines = new Map<string, Array<Record<string, unknown>>>();
  const refreshRequests: string[] = [];
  const snapshotOnly = new Map<string, Record<string, unknown>>();
  const timelineRequests: Array<{
    agentId: string;
    options?: Record<string, unknown>;
  }> = [];
  const appendedItems: Array<{
    agentId: string;
    item: Record<string, unknown>;
  }> = [];
  const createdAgents: Array<{
    workspaceId?: string;
    options: Record<string, unknown>;
  }> = [];
  const sentMessages: SentMessage[] = [];
  const sdk = offlineClient(sentMessages, {
    provenance: fault !== "legacy",
    timeline(agentId, options) {
      timelineRequests.push({ agentId, options });
      return { entries: timelines.get(agentId) ?? [] };
    },
  });
  const coordinatorStarts = new Map<string, string>();
  function createdHandle(id: string) {
    return {
      id,
      async send(prompt: string) {
        const from = agents.get(id)?.metadata as Record<string, string>;
        const previous = agents.get(from[TEAM_HANDOFF_FROM_METADATA_KEY]);
        const previousMeta = previous?.metadata as Record<string, unknown>;
        assert.equal(previousMeta[TEAM_HANDOFF_TO_METADATA_KEY], id);
        if (fault === "start-failed") throw new Error("start failed");
        coordinatorStarts.set(id, prompt);
      },
      async archive() {
        archivedCount += 1;
      },
    };
  }
  let archivedCount = 0;
  let createSeq = 0;
  let usageResponse: unknown = { providers: [] };

  const paseo = {
    providers: {
      async snapshot() {
        return {
          entries: [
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
                  defaultThinkingOptionId: "xhigh",
                },
              ],
            },
          ],
        };
      },
      async listUsage() {
        return usageResponse;
      },
    },
    workspaces: {
      ref(workspaceId: string) {
        return {
          agents: {
            async create(options: Record<string, unknown>) {
              const id = `backup-coord-${++createSeq}`;
              createdAgents.push({ workspaceId, options });
              const cfg = options.config as {
                provider: string;
                thinkingOptionId?: string;
              };
              const [prov, ...rest] = cfg.provider.split("/");
              agents.set(id, {
                id,
                workspaceId,
                parentAgentId:
                  typeof options.parent === "string" ? options.parent : null,
                cwd,
                provider: prov,
                model: rest.join("/") || null,
                thinkingOptionId: cfg.thinkingOptionId ?? null,
                title: options.title ?? "",
                status: "running",
                metadata: {
                  ...((options.metadata as Record<string, unknown>) ?? {}),
                },
                labels: {
                  ...((options.labels as Record<string, string>) ?? {}),
                },
                createdAt: new Date(
                  Date.now() + createSeq * 1000,
                ).toISOString(),
                updatedAt: new Date(
                  Date.now() + createSeq * 1000,
                ).toISOString(),
              });
              return createdHandle(id);
            },
          },
        };
      },
    },
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      async create(options: Record<string, unknown>) {
        const id = `backup-coord-${++createSeq}`;
        createdAgents.push({ options });
        agents.set(id, {
          id,
          workspaceId: null,
          parentAgentId: null,
          cwd,
          provider: "codex",
          status: "running",
          metadata: {
            ...((options.metadata as Record<string, unknown>) ?? {}),
          },
          labels: {},
        });
        return createdHandle(id);
      },
      ref(agentId: string) {
        return {
          async refresh() {
            refreshRequests.push(agentId);
            const agent = agents.get(agentId) ?? snapshotOnly.get(agentId);
            return agent ? { agent } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            if (fault === "write-refused")
              throw new Error("metadata write refused");
            const existing = agents.get(agentId);
            if (existing) {
              const next = {
                ...((existing.metadata as Record<string, unknown>) ?? {}),
              };
              for (const [k, v] of Object.entries(patch)) {
                if (v === null) delete next[k];
                else next[k] = v;
              }
              existing.metadata = next;
              if (fault === "reply-lost") {
                fault = undefined;
                throw new Error("reply lost");
              }
            }
          },
          send: sdk.agents.ref(agentId).send,
          async archive() {
            archivedCount += 1;
          },
          timeline: {
            refetch: sdk.agents.ref(agentId).timeline.refetch,
            async append(item: Record<string, unknown>) {
              appendedItems.push({ agentId, item });
              return { seq: 1, epoch: "e1" };
            },
          },
        };
      },
    },
  };

  return {
    cwd,
    agents,
    timelines,
    snapshotOnly,
    refreshRequests,
    timelineRequests,
    appendedItems,
    coordinatorStarts,
    createdAgents,
    sentMessages,
    paseo: paseo as never,
    setUsage: (u: unknown) => {
      usageResponse = u;
    },
    getArchivedCount: () => archivedCount,
  };
}

test("CoordinatorFailoverManager hands off ONLY coordinator cross-provider, preserves Developer/Reviewer, keeps old tab unarchived, and bridges in-flight subagent once", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-11-28T10:00:00.000Z");
  let stateChanges = 0;
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
    onStateChange: () => {
      stateChanges += 1;
    },
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        codeReviewers: [{ model: "codex/gpt-6.2-astra" }],
        planReviewers: [{ model: "codex/gpt-6.2-astra" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [
        // Same provider as coordinator -> MUST be skipped automatically
        { model: "claude/claude-opus-5-5", thinking: "high" },
        // Cross-provider backup -> selected!
        {
          model: "codex/gpt-6.2-astra",
          thinking: "high",
          mode: "auto",
          speed: "priority",
        },
      ],
      maxHandoffs: 3,
      triggerOnOverload: false,
    },
  });

  // Seed coordinator A + finished Developer D1 + in-flight Reviewer R1
  env.agents.set("coord-a", {
    id: "coord-a",
    workspaceId: "wks_1",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "实现暗色主题切换",
    status: "error",
    lastError: "You've hit your 5-hour limit",
    lastUserMessageAt: "2026-11-28T09:50:00.000Z",
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_DIRECTIVES_METADATA_KEY]: { requireReview: true },
    },
    labels: {},
    createdAt: "2026-11-28T09:40:00.000Z",
    updatedAt: "2026-11-28T09:59:00.000Z",
  });
  env.agents.set("dev-1", {
    id: "dev-1",
    workspaceId: "wks_1",
    parentAgentId: "coord-a",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Developer: 暗色主题",
    status: "idle",
    metadata: {},
    labels: { [TEAM_ROLE_LABEL_KEY]: "developer" },
    createdAt: "2026-11-28T09:42:00.000Z",
    updatedAt: "2026-11-28T09:55:00.000Z",
  });
  env.agents.set("closed-dev", {
    ...env.agents.get("dev-1"),
    id: "closed-dev",
    status: "closed",
    persistence: { sessionId: "resume-dev" },
  });
  env.agents.set("rev-1", {
    id: "rev-1",
    workspaceId: "wks_1",
    parentAgentId: "coord-a",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.2-astra",
    title: "Code Reviewer #1",
    status: "running",
    metadata: {},
    labels: { [TEAM_ROLE_LABEL_KEY]: "code-reviewer" },
    createdAt: "2026-11-28T09:56:00.000Z",
    updatedAt: "2026-11-28T09:58:00.000Z",
  });

  env.timelines.set("coord-a", [
    {
      item: {
        type: "user_message",
        text: "[Team 任务启动]\n任务目标：实现暗色主题切换 (token sk-ant-api03-supersecretvalue123456)\n生效预设：`Standard`（模式：`simple`）",
      },
    },
    {
      item: {
        type: "assistant_message",
        text: "已派发 Developer 完成改动，现已派发 Reviewer #1 审查。",
      },
    },
  ]);
  env.timelines.set(
    "dev-1",
    Array.from(
      [
        "已完成",
        " src",
        "/theme.ts",
        " 修改",
        "并通过",
        "全部 12 项",
        "测试。",
      ],
      (text) => ({
        turnId: "dev-turn",
        item: { type: "assistant_message", messageId: "dev-result", text },
      }),
    ),
  );
  env.timelines.set("rev-1", [
    {
      item: {
        type: "assistant_message",
        text: "REQUEST_CHANGES\nblocking: src/theme.ts:12 缺少高对比度回退。",
      },
    },
  ]);

  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: "2026-11-28T09:59:30.000Z",
        windows: [
          {
            id: "five_hour",
            label: "5h",
            usedPct: 100,
            resetsAt: "2026-11-28T13:00:00.000Z",
          },
        ],
      },
      {
        providerId: "codex",
        status: "available",
        fetchedAt: "2026-11-28T09:59:30.000Z",
        windows: [{ id: "5h", label: "5h", usedPct: 20 }],
      },
    ],
  });

  // Trigger coordinator 5h limit failure
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-a",
        workspaceId: "wks_1",
        parentAgentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "实现暗色主题切换",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "turn-limit",
      outcome: {
        kind: "failed",
        error: {
          code: "rate_limit_error",
          message: "You've hit your 5-hour limit",
        },
      },
    },
    env.paseo,
  );

  // 1. Created ONE sibling agent in SAME workspace (no parent!), did NOT archive old coordinator
  assert.equal(env.createdAgents.length, 1);
  assert.equal(env.createdAgents[0].workspaceId, "wks_1");
  assert.equal(env.createdAgents[0].options.parent, undefined);
  assert.equal(env.getArchivedCount(), 0);
  assert.ok(stateChanges > 0);

  const createdConfig = env.createdAgents[0].options.config as {
    provider: string;
    thinkingOptionId?: string;
    modeId?: string;
    options?: unknown;
  };
  assert.deepEqual(createdConfig.options, { service_tier: "priority" });
  assert.equal(createdConfig.provider, "codex/gpt-6.2-astra");
  assert.equal(createdConfig.thinkingOptionId, "high");
  assert.equal(createdConfig.modeId, "auto");

  // 2. Handoff prompt preserves Developer/Reviewer IDs, redacts secrets, and notes in-flight rev-1
  assert.equal(env.createdAgents[0].options.prompt, undefined);
  const handoffPrompt = String(env.coordinatorStarts.get("backup-coord-1"));
  assert.match(handoffPrompt, /dev-1/);
  assert.match(handoffPrompt, /closed-dev/);
  assert.doesNotMatch(handoffPrompt, /workspaceId=/);
  assert.match(
    handoffPrompt,
    /已完成 src\/theme.ts 修改并通过全部 12 项测试。/,
  );
  assert.equal(
    env.timelineRequests.find((r) => r.agentId === "dev-1")?.options
      ?.wholeTurns,
    true,
  );
  assert.match(handoffPrompt, /rev-1/);
  assert.match(handoffPrompt, /paseo_team_dispatch/);
  assert.match(handoffPrompt, /\[REDACTED\]/);
  assert.doesNotMatch(handoffPrompt, /supersecretvalue/);

  // 3. Metadata links old <-> new coordinator and carries saved directives
  const oldMeta = env.agents.get("coord-a")?.metadata as Record<
    string,
    unknown
  >;
  const newMeta = env.agents.get("backup-coord-1")?.metadata as Record<
    string,
    unknown
  >;
  assert.equal(oldMeta[TEAM_HANDOFF_TO_METADATA_KEY], "backup-coord-1");
  assert.equal(oldMeta[TEAM_HANDOFF_GROUP_METADATA_KEY], "coord-a");
  assert.equal(newMeta[TEAM_ENABLED_METADATA_KEY], true);
  assert.equal(newMeta[TEAM_HANDOFF_FROM_METADATA_KEY], "coord-a");
  assert.equal(newMeta[TEAM_HANDOFF_COUNT_METADATA_KEY], 1);
  assert.deepEqual(newMeta[TEAM_DIRECTIVES_METADATA_KEY], {
    requireReview: true,
  });

  const resume = await manager.controlRecovery(env.paseo, {
    agentId: "coord-a",
    action: "resume_now",
  });
  assert.equal(resume.ok, false);
  assert.match(resume.message, /backup-coord-1/);
  assert.equal(env.sentMessages.length, 0);

  // 4. Inline transition card appended to old coordinator timeline
  assert.equal(env.appendedItems.length, 1);
  assert.equal(env.appendedItems[0].agentId, "coord-a");
  assert.equal(
    env.appendedItems[0].item.kind,
    COORDINATOR_HANDOFF_TIMELINE_KIND,
  );

  // 5. In-flight rev-1 finishes -> bridged ONCE to backup-coord-1!
  env.agents.get("rev-1")!.status = "idle";
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-1",
        workspaceId: "wks_1",
        parentAgentId: "coord-a",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {},
      },
      turnId: "rev-turn-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, "backup-coord-1");
  assert.match(env.sentMessages[0].text, /REQUEST_CHANGES/);
  assert.deepEqual(env.sentMessages[0].options, {
    sourceAgentId: "rev-1",
    activeTurnBehavior: "queue",
    messageId: "paseo-team:delivery:rev-1:rev-turn-1",
  });

  // 6. Later, backup-coord-1 reuses dev-1 via send_agent_prompt -> when dev-1 finishes THAT new turn,
  //    plugin MUST NOT duplicate Paseo's native callback!
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-1",
        workspaceId: "wks_1",
        parentAgentId: "coord-a",
        provider: "antigravity",
        cwd: env.cwd,
        title: "Developer: 暗色主题",
        background: false,
        metadata: {},
      },
      turnId: "dev-rework-2",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);

  // 7. Old coordinator receiving another error NEVER spawns a duplicate backup
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-a",
        workspaceId: "wks_1",
        parentAgentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "实现暗色主题切换",
        background: false,
        metadata: oldMeta as Record<string, never>,
      },
      turnId: "turn-limit-2",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );
  assert.equal(env.createdAgents.length, 1);
});

for (const fault of ["write-refused", "reply-lost", "start-failed"] as const) {
  test(`Coordinator handoff handles ${fault} before sending the successor prompt`, async (t) => {
    const env = createFailoverEnv(t, fault);
    env.agents.set("old", {
      id: "old",
      cwd: env.cwd,
      provider: "claude",
      status: "idle",
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    });
    const manager = new CoordinatorFailoverManager();
    t.after(() => manager.dispose());
    const handoff = manager.manualHandoff(env.paseo, {
      agentId: "old",
      targetModel: "codex/gpt-6.2-astra",
    });
    if (fault === "reply-lost") {
      assert.equal((await handoff).toAgentId, "backup-coord-1");
    } else {
      await assert.rejects(
        handoff,
        fault === "write-refused"
          ? /metadata write refused/
          : /startup was not confirmed/,
      );
    }
    assert.equal(env.coordinatorStarts.size, fault === "reply-lost" ? 1 : 0);
    assert.equal(env.getArchivedCount(), fault === "write-refused" ? 1 : 0);
    assert.equal(manager.isHandedOff("old"), fault !== "write-refused");
  });
}

test("CoordinatorFailoverManager supports wait_reset fail-closed scheduling, handoff_then_wait fallback, and manual recovery controls", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-11-28T10:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => manager.dispose());

  // Configure handoff_then_wait with NO eligible backup (claude exhausted, no other backup listed)
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        codeReviewers: [{ model: "codex/gpt-6.2-astra" }],
        planReviewers: [{ model: "codex/gpt-6.2-astra" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff_then_wait",
      fallbacks: [{ model: "codex/gpt-6.2-astra" }],
      maxHandoffs: 3,
      continuePrompt: "继续收口当前团队任务。",
    },
  });

  env.agents.set("coord-wait", {
    id: "coord-wait",
    workspaceId: "wks_w",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "重构缓存层",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    lastUserMessageAt: "2026-11-28T09:58:00.000Z",
    lastUsage: { outputTokens: 0 },
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.timelines.set("coord-wait", [
    {
      provider: "claude",
      turnId: "t-zero",
      timestamp: "2026-11-28T09:59:00.000Z",
      item: {
        type: "assistant_message",
        messageId: "notice-1",
        text: "You've hit your session limit · resets 2026-11-28T10:02:00Z",
      },
    },
  ]);

  // Both claude AND codex exhausted -> handoff_then_wait gracefully falls back to wait_reset!
  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: "2026-11-28T09:59:50.000Z",
        windows: [
          {
            id: "five_hour",
            label: "5h",
            usedPct: 100,
            resetsAt: "2026-11-28T10:02:00.000Z",
          },
        ],
      },
      {
        providerId: "codex",
        status: "available",
        fetchedAt: "2026-11-28T09:59:50.000Z",
        windows: [{ id: "5h", label: "5h", usedPct: 100 }],
      },
    ],
  });

  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-wait",
        workspaceId: "wks_w",
        parentAgentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "重构缓存层",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-zero",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );

  const waitState = manager.getRecoveryState("coord-wait");
  assert.ok(waitState);
  assert.equal(waitState.phase, "waiting_reset");
  assert.equal(waitState.resetsAt, "2026-11-28T10:02:00.000Z");
  assert.equal(env.createdAgents.length, 0);

  // Manual resume_now immediately sends configured continuePrompt and clears wait state
  const resumed = await manager.controlRecovery(env.paseo, {
    agentId: "coord-wait",
    action: "resume_now",
    language: "zh",
  });
  assert.equal(resumed.ok, true);
  assert.equal(manager.getRecoveryState("coord-wait"), null);
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].text, "继续收口当前团队任务。");

  // Manual handoff with explicit targetModel succeeds even when strategy is wait_reset
  env.setUsage({
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: "2026-11-28T10:00:00.000Z",
        windows: [{ id: "5h", label: "5h", usedPct: 10 }],
      },
    ],
  });
  const manual = await manager.manualHandoff(env.paseo, {
    agentId: "coord-wait",
    targetModel: "antigravity/gemini-4-neon",
    language: "zh",
  });
  assert.equal(manual.toModel, "antigravity/gemini-4-neon");
  assert.equal(manual.fromAgentId, "coord-wait");
  assert.ok(manual.toAgentId);

  // Cancel action clears state cleanly
  const cancelled = await manager.controlRecovery(env.paseo, {
    agentId: "coord-wait",
    action: "cancel",
    language: "en",
  });
  assert.equal(cancelled.ok, true);
});

test("wait_reset timer reschedules while blocked, auto-resumes once quota clears, and aborts on new user activity", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-11-28T10:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
    resetGraceMs: 0,
    fallbackCheckIntervalMs: 25,
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        codeReviewers: [{ model: "codex/gpt-6.2-astra" }],
        planReviewers: [{ model: "codex/gpt-6.2-astra" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "wait_reset",
      fallbacks: [],
      maxHandoffs: 3,
    },
  });

  env.agents.set("coord-timer", {
    id: "coord-timer",
    workspaceId: "wks_t",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Migrate schema",
    status: "error",
    activeTurn: null,
    pendingPermissions: [],
    lastUserMessageAt: "2026-11-28T09:59:00.000Z",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });

  // Start blocked (100% used, reset 20ms in the future)
  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: "2026-11-28T10:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            label: "5h",
            usedPct: 100,
            resetsAt: new Date(nowMs + 20).toISOString(),
          },
        ],
      },
    ],
  });

  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-timer",
        workspaceId: "wks_t",
        parentAgentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "Migrate schema",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-blocked",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );
  assert.equal(manager.getRecoveryState("coord-timer")?.phase, "waiting_reset");

  // First check still blocked -> must NOT send yet
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(env.sentMessages.length, 0);
  assert.equal(manager.getRecoveryState("coord-timer")?.phase, "waiting_reset");

  // Now quota resets to 0% -> next check sends continuation prompt ONCE and clears state
  nowMs += 60_000;
  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(nowMs).toISOString(),
        windows: [{ id: "five_hour", label: "5h", usedPct: 0 }],
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, "coord-timer");
  assert.match(env.sentMessages[0].text, /Continue the unfinished task/);
  assert.equal(manager.getRecoveryState("coord-timer"), null);

  // Anti-race: if user sends a new message while waiting, auto-resume aborts cleanly
  env.agents.set("coord-race", {
    id: "coord-race",
    workspaceId: "wks_t",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Race guard test",
    status: "error",
    activeTurn: null,
    pendingPermissions: [],
    lastUserMessageAt: "2026-11-28T10:00:00.000Z",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(nowMs).toISOString(),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            usedPct: 100,
            resetsAt: new Date(nowMs + 20).toISOString(),
          },
        ],
      },
    ],
  });
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-race",
        workspaceId: "wks_t",
        parentAgentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "Race guard test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-race",
      outcome: {
        kind: "failed",
        error: { message: "rate_limit_error" },
      },
    },
    env.paseo,
  );
  // User sends a new message before timer fires
  env.agents.get("coord-race")!.lastUserMessageAt = "2026-11-28T10:05:00.000Z";
  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(nowMs).toISOString(),
        windows: [{ id: "five_hour", label: "5h", usedPct: 0 }],
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(env.sentMessages.length, 1);
  assert.equal(manager.getRecoveryState("coord-race"), null);
});

test("Boundary 1 (R1 first, then C1 on same provider): R1 swaps cleanly without waking exhausted C1, then C1 hands off preserving R1_backup", async (t) => {
  const env = createFailoverEnv(t);
  const nowMs = Date.parse("2026-11-28T11:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        codeReviewers: [
          {
            model: "claude/claude-opus-5-5",
            focus: "支付边界",
            fallbacks: [{ model: "codex/gpt-6.2-astra", thinking: "high" }],
          },
        ],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [{ model: "antigravity/gemini-4-neon", thinking: "xhigh" }],
      maxHandoffs: 3,
    },
  });

  env.agents.set("c1", {
    id: "c1",
    workspaceId: "wks_b1",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "审查支付模块",
    status: "running",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    createdAt: "2026-11-28T10:50:00Z",
    updatedAt: "2026-11-28T10:55:00Z",
  });
  env.agents.set("r1", {
    id: "r1",
    workspaceId: "remote-review",
    parentAgentId: "c1",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Code Reviewer #2",
    status: "error",
    metadata: {},
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      // Seat #2 was removed from the preset. Recover with seat #1.
      [TEAM_SLOT_LABEL_KEY]: "1",
    },
    createdAt: "2026-11-28T10:52:00Z",
    updatedAt: "2026-11-28T10:59:00Z",
  });
  env.timelines.set("r1", [
    { item: { type: "user_message", text: "Review src/pay.ts thoroughly." } },
    { item: { type: "assistant_message", text: "APPROVE" } },
    // Reused via send_agent_prompt for a second round.
    { item: { type: "user_message", text: "Round 2: review src/refund.ts." } },
    {
      item: {
        type: "assistant_message",
        text: "[System Error] You've hit your 5-hour limit · resets 6:50pm",
      },
    },
  ]);
  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: "2026-11-28T10:59:30Z",
        windows: [{ id: "five_hour", label: "5h", usedPct: 100 }],
      },
      {
        providerId: "codex",
        status: "available",
        fetchedAt: "2026-11-28T10:59:30Z",
        windows: [{ id: "5h", label: "5h", usedPct: 10 }],
      },
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: "2026-11-28T10:59:30Z",
        windows: [{ id: "5h", label: "5h", usedPct: 10 }],
      },
    ],
  });

  // Step 1: R1 hits 5h limit FIRST
  await manager.onTurnEnded(
    {
      agent: {
        id: "r1",
        workspaceId: "remote-review",
        parentAgentId: "c1",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {},
      },
      turnId: "r1-limit",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );

  // R1_backup created under c1; old r1 NOT archived; c1 NOT woken because claude is in cooldown!
  assert.equal(env.createdAgents.length, 1);
  assert.equal(env.createdAgents[0].workspaceId, "remote-review");
  assert.equal(env.createdAgents[0].options.parent, "c1");
  assert.equal(
    (env.createdAgents[0].options.config as { provider: string }).provider,
    "codex/gpt-6.2-astra",
  );
  assert.equal(env.sentMessages.length, 0);
  assert.equal(env.getArchivedCount(), 0);
  assert.ok(manager.getProviderCooldowns().has("claude"));
  // Backup gets the latest assignment, and the quota notice is not passed off as progress.
  const r1Prompt = String(env.createdAgents[0].options.prompt);
  assert.match(
    r1Prompt,
    /### User Role Instructions\n[^\n]*full independent review scope[^\n]*\n支付边界/,
  );
  assert.match(r1Prompt, /Round 2: review src\/refund\.ts\./);
  assert.doesNotMatch(r1Prompt, /Review src\/pay\.ts/);
  assert.doesNotMatch(r1Prompt, /5-hour limit · resets/);
  assert.equal(
    env.timelineRequests.find((r) => r.agentId === "r1")?.options?.wholeTurns,
    true,
  );

  env.agents.set("independent", {
    id: "independent",
    workspaceId: "remote-review",
    parentAgentId: "c1",
    status: "running",
  });
  // Step 2: Now C1 hits 5h limit -> hands off to C2 (antigravity), preserving R1_backup (NOT dead r1!)
  env.agents.get("c1")!.status = "error";
  env.agents.get("c1")!.currentModeId = "bypassPermissions";
  await manager.onTurnEnded(
    {
      agent: {
        id: "c1",
        workspaceId: "wks_b1",
        parentAgentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "审查支付模块",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "c1-limit",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );

  assert.equal(env.createdAgents.length, 2);
  const c2Create = env.createdAgents[1];
  assert.equal(c2Create.options.parent, undefined);
  // C1 ran unattended, so C2 inherits the provider's unattended mode.
  assert.equal(
    (c2Create.options.config as { modeId?: string }).modeId,
    "full-access",
  );
  const c2Prompt = String(env.coordinatorStarts.get("backup-coord-2"));
  assert.match(c2Prompt, /backup-coord-1.*workspaceId=`remote-review`/);
  assert.doesNotMatch(c2Prompt, /`independent`/);
  assert.equal(c2Create.workspaceId, "wks_b1");
  assert.doesNotMatch(c2Prompt, /agent_id=`r1`/);

  // Step 3: R1_backup finishes -> bridged ONCE to C2!
  const r1BackupId = "backup-coord-1";
  const c2Id = "backup-coord-2";
  env.agents.get(r1BackupId)!.status = "idle";
  env.timelines.set(r1BackupId, [
    {
      item: { type: "assistant_message", text: "APPROVE\nAll checks passed." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: r1BackupId,
        workspaceId: "remote-review",
        parentAgentId: "c1",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {},
      },
      turnId: "r1b-done",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, c2Id);
  assert.match(env.sentMessages[0].text, /APPROVE/);
});

test("Boundary 2 (C1 first, then in-flight R1 on same provider): R1_backup attaches directly to C2 and R1 error never leaks to C2", async (t) => {
  const env = createFailoverEnv(t);
  const nowMs = Date.parse("2026-11-28T11:10:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        codeReviewers: [
          {
            model: "claude/claude-opus-5-5",
            fallbacks: [{ model: "codex/gpt-6.2-astra" }],
          },
        ],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [{ model: "antigravity/gemini-4-neon" }],
      maxHandoffs: 3,
    },
  });

  env.agents.set("c1", {
    id: "c1",
    workspaceId: "wks_b2",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "优化缓存",
    status: "error",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    createdAt: "2026-11-28T11:00:00Z",
    updatedAt: "2026-11-28T11:05:00Z",
  });
  env.agents.set("r1", {
    id: "r1",
    workspaceId: "wks_b2",
    parentAgentId: "c1",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Code Reviewer #1",
    status: "running",
    metadata: {},
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_SLOT_LABEL_KEY]: "0",
    },
    createdAt: "2026-11-28T11:02:00Z",
    updatedAt: "2026-11-28T11:04:00Z",
  });
  env.timelines.set("r1", [
    { item: { type: "user_message", text: "Review cache invalidation." } },
  ]);

  // Step 1: C1 hits 5h limit FIRST -> C2 (antigravity) created; R1 registered in pendingBridgeChildren
  await manager.onTurnEnded(
    {
      agent: {
        id: "c1",
        workspaceId: "wks_b2",
        parentAgentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "优化缓存",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "c1-lim",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );
  assert.equal(env.createdAgents.length, 1);
  const c2Id = "backup-coord-1";

  // Step 2: In-flight R1 hits 5h limit -> R1 swaps to R1_backup attached DIRECTLY to C2!
  //         R1's 5h error MUST NOT be bridged; C2 gets clean swapped notice!
  env.agents.get("r1")!.status = "error";
  await manager.onTurnEnded(
    {
      agent: {
        id: "r1",
        workspaceId: "wks_b2",
        parentAgentId: "c1",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {},
      },
      turnId: "r1-lim",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );

  assert.equal(env.createdAgents.length, 2);
  assert.equal(env.createdAgents[1].options.parent, c2Id);
  assert.equal(
    (env.createdAgents[1].options.config as { provider: string }).provider,
    "codex/gpt-6.2-astra",
  );
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, c2Id);
  assert.match(env.sentMessages[0].text, /\[Team Auto Backup Switch\]/);
  assert.equal(env.sentMessages[0].options.sourceAgentId, "r1");
  assert.equal(env.sentMessages[0].options.activeTurnBehavior, "steer");
  assert.doesNotMatch(env.sentMessages[0].text, /5-hour limit/);
});

test("Boundary 3 (Simultaneous Promise.all 5h limit on C1 + R1): per-tree lock serializes with zero duplicates or leaked errors", async (t) => {
  const env = createFailoverEnv(t);
  const nowMs = Date.parse("2026-11-28T11:20:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        codeReviewers: [
          {
            model: "claude/claude-opus-5-5",
            fallbacks: [{ model: "codex/gpt-6.2-astra" }],
          },
        ],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [{ model: "antigravity/gemini-4-neon" }],
      maxHandoffs: 3,
    },
  });

  env.agents.set("c1", {
    id: "c1",
    workspaceId: "wks_b3",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "并发测试",
    status: "error",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    createdAt: "2026-11-28T11:15:00Z",
    updatedAt: "2026-11-28T11:19:00Z",
  });
  env.agents.set("r1", {
    id: "r1",
    workspaceId: "wks_b3",
    parentAgentId: "c1",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Code Reviewer #1",
    status: "error",
    metadata: {},
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_SLOT_LABEL_KEY]: "0",
    },
    createdAt: "2026-11-28T11:16:00Z",
    updatedAt: "2026-11-28T11:19:00Z",
  });

  // Fire BOTH simultaneously via Promise.all!
  await Promise.all([
    manager.onTurnEnded(
      {
        agent: {
          id: "c1",
          workspaceId: "wks_b3",
          parentAgentId: null,
          provider: "claude",
          cwd: env.cwd,
          title: "并发测试",
          background: false,
          metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
        },
        turnId: "sim-c1",
        outcome: {
          kind: "failed",
          error: { message: "You've hit your 5-hour limit" },
        },
      },
      env.paseo,
    ),
    manager.onTurnEnded(
      {
        agent: {
          id: "r1",
          workspaceId: "wks_b3",
          parentAgentId: "c1",
          provider: "claude",
          cwd: env.cwd,
          title: "Code Reviewer #1",
          background: false,
          metadata: {},
        },
        turnId: "sim-r1",
        outcome: {
          kind: "failed",
          error: { message: "You've hit your 5-hour limit" },
        },
      },
      env.paseo,
    ),
  ]);

  // Exactly 2 agents created: 1 backup coordinator (no parent) + 1 backup reviewer (with parent), zero archives!
  assert.equal(env.createdAgents.length, 2);
  const newCoords = env.createdAgents.filter((c) => !c.options.parent);
  const newSubs = env.createdAgents.filter((c) => Boolean(c.options.parent));
  assert.equal(newCoords.length, 1);
  assert.equal(newSubs.length, 1);
  assert.equal(env.getArchivedCount(), 0);
  // Zero raw 5h error bridges leaked
  for (const msg of env.sentMessages) {
    assert.doesNotMatch(msg.text, /5-hour limit/);
  }
});

test("Boundary 4 (Parallel Developer #1 hits 5h limit while Developer #2 continues) & controlRecovery handoff_now on subagent", async (t) => {
  const env = createFailoverEnv(t);
  const nowMs = Date.parse("2026-11-28T11:30:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: {
          model: "claude/claude-opus-5-5",
          speed: true,
          fallbacks: [
            { model: "codex/gpt-6.2-astra", thinking: "high", speed: "flex" },
          ],
        },
        codeReviewers: [{ model: "antigravity/gemini-4-neon" }],
        planReviewers: [{ model: "antigravity/gemini-4-neon" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [],
      maxHandoffs: 1,
    },
  });

  env.agents.set("coord-p", {
    id: "coord-p",
    workspaceId: "wks_p",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "并行开发测试",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    createdAt: "2026-11-28T11:20:00Z",
    updatedAt: "2026-11-28T11:25:00Z",
  });
  env.agents.set("dev-auth", {
    id: "dev-auth",
    workspaceId: "wks_p",
    parentAgentId: "coord-p",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Developer: Auth API",
    status: "error",
    metadata: {},
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "developer",
      [TEAM_SCOPE_LABEL_KEY]: "auth-api",
      // Legacy label on pre-migration subagent should migrate cleanly to `paseo-team.group` on handoff.
      [LEGACY_TEAM_WAVE_LABEL_KEY]: "batch-1",
    },
    createdAt: "2026-11-28T11:21:00Z",
    updatedAt: "2026-11-28T11:29:00Z",
  });
  env.agents.set("dev-ui", {
    id: "dev-ui",
    workspaceId: "wks_p",
    parentAgentId: "coord-p",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Developer: Settings UI",
    status: "running",
    metadata: {},
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "developer",
      [TEAM_SCOPE_LABEL_KEY]: "settings-ui",
      [TEAM_GROUP_LABEL_KEY]: "batch-1",
    },
    createdAt: "2026-11-28T11:21:05Z",
    updatedAt: "2026-11-28T11:28:00Z",
  });
  env.timelines.set("dev-auth", [
    {
      item: { type: "user_message", text: "Implement src/auth.ts allowlist." },
    },
    {
      item: { type: "assistant_message", text: "Started editing src/auth.ts." },
    },
  ]);

  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-auth",
        workspaceId: "wks_p",
        parentAgentId: "coord-p",
        provider: "claude",
        cwd: env.cwd,
        title: "Developer: Auth API",
        background: false,
        metadata: {},
      },
      turnId: "dev-auth-lim",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );

  assert.equal(env.createdAgents.length, 1);
  const newDev = env.createdAgents[0];
  assert.equal(newDev.options.parent, "coord-p");
  assert.deepEqual((newDev.options.config as { options: unknown }).options, {
    service_tier: "flex",
  });
  assert.deepEqual(newDev.options.labels, {
    "paseo.parent-agent-id": "coord-p",
    [TEAM_ROLE_LABEL_KEY]: "developer",
    [TEAM_SCOPE_LABEL_KEY]: "auth-api",
    [TEAM_GROUP_LABEL_KEY]: "batch-1",
  });
  assert.match(String(newDev.options.prompt), /git status/);
  assert.match(String(newDev.options.prompt), /auth-api/);
  // dev-ui stays completely untouched; old dev-auth stays unarchived with subagent handoff card
  assert.equal(env.agents.get("dev-ui")?.status, "running");
  assert.equal(env.getArchivedCount(), 0);
  assert.equal(env.appendedItems.length, 1);
  assert.equal(
    (env.appendedItems[0].item.data as { role?: string }).role,
    "developer",
  );
  // Healthy coordinator receives swap notice
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, "coord-p");

  // maxHandoffs=1 prevents infinite automatic loop if the new backup also hits a limit
  const newDevId = "backup-coord-1";
  env.agents.get(newDevId)!.status = "error";
  await manager.onTurnEnded(
    {
      agent: {
        id: newDevId,
        workspaceId: "wks_p",
        parentAgentId: "coord-p",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer: Auth API",
        background: false,
        metadata: env.agents.get(newDevId)!.metadata as Record<string, never>,
      },
      turnId: "dev-bak-lim",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );
  assert.equal(env.createdAgents.length, 1);
  assert.equal(manager.getRecoveryState(newDevId)?.phase, "cooldown_exhausted");

  // Manual controlRecovery("handoff_now") on a subagent overrides maxHandoffs cleanly when another fallback exists
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: {
          model: "claude/claude-opus-5-5",
          fallbacks: [{ model: "antigravity/gemini-4-neon" }],
        },
        codeReviewers: [{ model: "antigravity/gemini-4-neon" }],
        planReviewers: [{ model: "antigravity/gemini-4-neon" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [],
      maxHandoffs: 1,
    },
  });
  // Simulate real Paseo daemon snapshot shape (parentAgentId omitted, parent ONLY in labels["paseo.parent-agent-id"])
  env.agents.get(newDevId)!.parentAgentId = undefined;
  const manualSub = await manager.controlRecovery(env.paseo, {
    agentId: newDevId,
    action: "handoff_now",
    language: "zh",
  });
  assert.equal(manualSub.ok, true);
  assert.ok(manualSub.newAgentId);
  assert.equal(env.createdAgents.length, 2);
  assert.equal(
    (env.createdAgents[1].options.labels as Record<string, string>)[
      "paseo.parent-agent-id"
    ],
    "coord-p",
  );
});

test("Boundary 5 (wait_reset child-first wake-up): coordinator defers while same-tree subagent is still waiting", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-11-28T12:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
    resetGraceMs: 0,
    fallbackCheckIntervalMs: 30,
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "wait_reset",
      fallbacks: [],
      maxHandoffs: 3,
    },
  });

  env.agents.set("cw", {
    id: "cw",
    workspaceId: "wks_w2",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "等待子会话先醒",
    status: "error",
    activeTurn: null,
    pendingPermissions: [],
    lastUserMessageAt: "2026-11-28T11:59:00Z",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.agents.set("rw", {
    id: "rw",
    workspaceId: "wks_w2",
    parentAgentId: "cw",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Code Reviewer #1",
    status: "error",
    activeTurn: null,
    pendingPermissions: [],
    lastUserMessageAt: "2026-11-28T11:59:00Z",
    metadata: {},
    labels: { [TEAM_ROLE_LABEL_KEY]: "code-reviewer" },
  });

  // Arm C1 with earlier reset (15ms) and R1 with slightly later reset (55ms)
  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(nowMs).toISOString(),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            usedPct: 100,
            resetsAt: new Date(nowMs + 15).toISOString(),
          },
        ],
      },
    ],
  });
  await manager.onTurnEnded(
    {
      agent: {
        id: "cw",
        workspaceId: "wks_w2",
        parentAgentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "等待子会话先醒",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "cw-lim",
      outcome: { kind: "failed", error: { message: "5-hour limit" } },
    },
    env.paseo,
  );

  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(nowMs).toISOString(),
        windows: [
          {
            id: "five_hour",
            label: "5h",
            usedPct: 100,
            resetsAt: new Date(nowMs + 55).toISOString(),
          },
        ],
      },
    ],
  });
  await manager.onTurnEnded(
    {
      agent: {
        id: "rw",
        workspaceId: "wks_w2",
        parentAgentId: "cw",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {},
      },
      turnId: "rw-lim",
      outcome: { kind: "failed", error: { message: "5-hour limit" } },
    },
    env.paseo,
  );

  // Immediately clear claude quota: C1 wakes at 15ms -> MUST defer because rw is still in waitStates!
  // Then rw wakes at 55ms -> rw resumes FIRST, then C1 resumes after rw!
  nowMs += 100_000;
  env.setUsage({
    providers: [
      {
        providerId: "claude",
        status: "available",
        fetchedAt: new Date(nowMs).toISOString(),
        windows: [{ id: "five_hour", label: "5h", usedPct: 0 }],
      },
    ],
  });

  await new Promise((r) => setTimeout(r, 140));
  assert.ok(env.sentMessages.length >= 1);
  assert.equal(env.sentMessages[0].agentId, "rw");
});

test("plugin-dispatched subagents route every completed turn to the sole active coordinator (before & after handoff) without waking superseded coordinators", async (t) => {
  const env = createFailoverEnv(t);
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        codeReviewers: [{ model: "codex/gpt-6.2-astra" }],
        planReviewers: [{ model: "codex/gpt-6.2-astra" }],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [{ model: "codex/gpt-6.2-astra", thinking: "high" }],
    },
  });

  env.agents.set("coord-a", {
    id: "coord-a",
    workspaceId: "wks_1",
    parentAgentId: null,
    cwd: env.cwd,
    status: "idle",
    provider: "claude",
    model: "claude-opus-5-5",
    title: "修复主控脑裂",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    createdAt: "2026-11-28T09:40:00.000Z",
    updatedAt: "2026-11-28T09:50:00.000Z",
  });
  env.agents.set("dev-p", {
    id: "dev-p",
    workspaceId: "wks_1",
    parentAgentId: "coord-a",
    cwd: env.cwd,
    status: "idle",
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Developer",
    labels: {
      "paseo.parent-agent-id": "coord-a",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
    createdAt: "2026-11-28T09:41:00.000Z",
    updatedAt: "2026-11-28T09:51:00.000Z",
  });
  env.timelines.set("dev-p", [
    {
      turnId: "t1",
      item: { type: "assistant_message", text: "Wave 1 checks passed." },
    },
  ]);

  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  // 1. Before handoff: plugin-dispatched subagent delivers directly to coord-a
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-p",
        workspaceId: "wks_1",
        parentAgentId: "coord-a",
        provider: "antigravity",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "t1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, "coord-a");
  assert.match(env.sentMessages[0].text, /Wave 1 checks passed/);

  // 2. Manual handoff while coord-a is running -> commits handoffTo and routes future turns ONLY to backup
  env.agents.get("coord-a")!.status = "running";
  const handoffRes = await manager.manualHandoff(env.paseo, {
    agentId: "coord-a",
  });
  const backupId = handoffRes.toAgentId;
  assert.ok(backupId);

  const supersededCheck = await manager.runInCoordinatorLock(
    env.paseo,
    { id: "coord-a" },
    () => manager.resolveSupersededTarget(env.paseo, "coord-a"),
  );
  assert.equal(supersededCheck, backupId);

  // 3. Rework turn on dev-p finishes AFTER handoff -> delivered ONLY to backupId (coord-a receives 0 new messages!)
  env.timelines.set("dev-p", [
    {
      turnId: "t2",
      item: { type: "assistant_message", text: "Wave 2 rework verified." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-p",
        workspaceId: "wks_1",
        parentAgentId: "coord-a",
        provider: "antigravity",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "t2",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);
  assert.equal(env.sentMessages[1].agentId, backupId);
  assert.match(env.sentMessages[1].text, /Wave 2 rework verified/);
});

test("bridged reviewer quota failure appends alternative roster slot hint when auto failover is off", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        expert: { model: "antigravity/gemini-4-carbon" },
        separatePlanReviewers: false,
        planReviewers: [
          { model: "claude/claude-opus-5-5" },
          { model: "antigravity/gemini-4-carbon" },
          { model: "codex/gpt-6.2-astra" },
        ],
        codeReviewers: [
          { model: "claude/claude-opus-5-5" },
          { model: "antigravity/gemini-4-carbon" },
          { model: "codex/gpt-6.2-astra" },
        ],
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

  env.agents.set("coord-off", {
    id: "coord-off",
    workspaceId: "wks_1",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "撮合延迟落库",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    createdAt: "2026-12-03T14:50:00.000Z",
    updatedAt: "2026-12-03T15:00:00.000Z",
  });
  env.agents.set("rev-claude", {
    id: "rev-claude",
    workspaceId: "wks_1",
    parentAgentId: "coord-off",
    cwd: env.cwd,
    lastUsage: {
      contextWindowUsedTokens: 75_000,
      contextWindowMaxTokens: 100_000,
    },
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Plan Reviewer #1",
    status: "error",
    metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "plan-reviewer",
      [TEAM_SLOT_LABEL_KEY]: "0",
      "paseo.parent-agent-id": "coord-off",
    },
    createdAt: "2026-12-03T15:01:00.000Z",
    updatedAt: "2026-12-03T15:04:00.000Z",
  });

  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-claude",
        workspaceId: "wks_1",
        parentAgentId: "coord-off",
        provider: "claude",
        cwd: env.cwd,
        title: "Plan Reviewer #1",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "t-quota",
      outcome: {
        kind: "failed",
        error: {
          code: "rate_limit",
          message: "You've hit your 5-hour limit · resets 1:50am (Asia/Taipei)",
        },
      },
    },
    env.paseo,
  );

  assert.ok(manager.getProviderCooldowns().has("claude"));
  assert.equal(manager.getRecoveryState("rev-claude"), null);
  assert.equal(env.createdAgents.length, 0);
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, "coord-off");
  assert.match(
    env.sentMessages[0].text,
    /slot=2 · `antigravity\/gemini-4-carbon`/,
  );
  assert.match(env.sentMessages[0].text, /slot=3 · `codex\/gpt-6\.2-astra`/);
  assert.doesNotMatch(env.sentMessages[0].text, /slot=1/);
  assert.match(env.sentMessages[0].text, /High context usage: 75%/);
});

test("formatSubagentDeliverySummary uses role-aware thresholds (10k/9k decision payloads, 6k/4k expert specs) and emits compact Thin Manifest on spill", (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-delivery-fmt-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  assert.equal(INLINE_FULL_REPLY_MAX_CHARS, 10_000);
  assert.equal(PARALLEL_MEMBER_INLINE_REPLY_MAX_CHARS, 9_000);
  assert.equal(EXPERT_INLINE_FULL_REPLY_MAX_CHARS, 6_000);
  assert.equal(EXPERT_PARALLEL_MEMBER_INLINE_REPLY_MAX_CHARS, 4_000);
  assert.equal(
    resolveDefaultInlineReplyMaxChars({
      role: "plan-reviewer",
      isParallel: true,
    }),
    9_000,
  );
  assert.equal(
    resolveDefaultInlineReplyMaxChars({ role: "expert", isParallel: false }),
    6_000,
  );
  assert.equal(
    resolveDefaultInlineReplyMaxChars({ role: "expert", isParallel: true }),
    4_000,
  );

  // 1. Mid-sized decision report (~8.5k chars, <= 10,000 standalone & <= 9,000 parallel) stays verbatim inline
  const midReply = [
    "REQUEST_CHANGES",
    "总体摘要：发现 1 处真实缺陷。",
    "背景分析段落。".repeat(1_200),
    "- blocking: server/store.ts:88 并发写入丢数据",
  ].join("\n");
  assert.ok(midReply.length > 6_000 && midReply.length <= 9_000);
  const inlineRes = formatSubagentDeliverySummary({
    agentId: "rev-mid-1",
    turnKey: "turn-98",
    rawText: midReply,
    role: "plan-reviewer",
    isParallel: true,
    lang: "zh",
    configDir: tmp,
  });
  assert.equal(inlineRes.reportPath, undefined);
  assert.equal(inlineRes.summary, midReply);
  assert.equal(inlineRes.verdict, "REQUEST_CHANGES");
  assert.equal(inlineRes.hasBlockingItems, true);

  // 1b. Same ~8.5k reply from `expert` spills to disk (> 6,000 expert threshold) for pass-by-reference handoff
  const expertSpill = formatSubagentDeliverySummary({
    agentId: "exp-mid-1",
    turnKey: "turn-98e",
    rawText: midReply,
    role: "expert",
    lang: "zh",
    configDir: tmp,
  });
  assert.ok(expertSpill.reportPath && existsSync(expertSpill.reportPath));
  assert.match(expertSpill.summary, /\[Report Manifest\]/);

  // 2. Oversized decision report (> 10,000 chars) writes full file and returns Thin Manifest
  const longNoise = "背景分析段落。".repeat(1_500); // > 10,000 chars
  const fullReply = [
    "REQUEST_CHANGES",
    "总体摘要：发现 2 处真实缺陷。",
    longNoise,
    "- blocking: server/store.ts:88 并发写入丢数据",
    "- blocking: server/api.ts:142 未校验空数组导致崩溃",
    "- advice: 可微调命名",
    "测试：npm test 通过 44/44",
  ].join("\n");

  const res = formatSubagentDeliverySummary({
    agentId: "rev-long-1",
    turnKey: "turn-99",
    rawText: fullReply,
    lang: "zh",
    configDir: tmp,
  });
  assert.equal(res.verdict, "REQUEST_CHANGES");
  assert.equal(res.hasBlockingItems, true);
  assert.ok(res.reportPath && existsSync(res.reportPath));
  assert.match(res.summary, /\[Report Manifest\]/);
  assert.match(res.summary, /Verdict: REQUEST_CHANGES \| Blocking: 2/);
  assert.match(res.summary, /\[Blocking Index \(2\)\]/);
  assert.match(res.summary, /server\/store\.ts:88 并发写入丢数据/);
  assert.match(res.summary, /server\/api\.ts:142 未校验空数组导致崩溃/);
  assert.match(res.summary, /npm test 通过 44\/44/);
  assert.ok(res.summary.includes(res.reportPath));
  assert.ok(
    res.summary.length < 2_000,
    `Thin manifest should stay compact, got ${res.summary.length} chars`,
  );
  assert.equal(readFileSync(res.reportPath, "utf8").trim(), fullReply);
});

test("detectReplyVerdict supports reasoning-first final Verdict lines, standalone tail verdicts, legacy first lines, and preserves tail verdicts in truncated summaries", (t) => {
  assert.equal(
    detectReplyVerdict(
      "Findings look good.\n- advice: minor naming\n\nVerdict: APPROVE",
    ),
    "APPROVE",
  );
  assert.equal(
    detectReplyVerdict(
      "- blocking: src/a.ts:12 race condition\n\n**Verdict:** `REQUEST_CHANGES`",
    ),
    "REQUEST_CHANGES",
  );
  assert.equal(
    detectReplyVerdict("Missing specification details.\n\nBLOCKED"),
    "BLOCKED",
  );
  assert.equal(
    detectReplyVerdict(
      "REQUEST_CHANGES\n- blocking: a.ts:1\nAPPROVE once fixed.",
    ),
    "REQUEST_CHANGES",
  );
  assert.equal(
    detectReplyVerdict("Do not APPROVE until the race condition is resolved."),
    null,
  );

  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-tail-verdict-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const longBody = "Detailed review analysis paragraph. ".repeat(420); // > 14,000 chars
  const tailReply = [
    longBody,
    "- blocking: server/store.ts:44 lost write on retry",
    "",
    "Verdict: REQUEST_CHANGES",
  ].join("\n");
  const formatted = formatSubagentDeliverySummary({
    agentId: "rev-tail-1",
    turnKey: "turn-1",
    rawText: tailReply,
    configDir: tmp,
  });
  assert.equal(formatted.verdict, "REQUEST_CHANGES");
  assert.equal(formatted.hasBlockingItems, true);
  assert.match(
    formatted.summary,
    /\[Verdict\]\nVerdict: REQUEST_CHANGES \| Blocking: 1/,
  );
  assert.match(formatted.summary, /server\/store\.ts:44 lost write on retry/);
  assert.ok(formatted.summary.length < 2_000);
});

test("extractBlockingLines captures sectioned and heading-prefixed blockers cleanly without false positives on APPROVE or code fences", () => {
  const sectioned = [
    "## blocking:",
    "### B1. First real blocker",
    "- detail bullet inside B1",
    "### B2. Second real blocker",
    "## important:",
    "### I1. Non-blocking advice",
    "Verdict: REQUEST_CHANGES",
  ].join("\n");
  assert.deepEqual(extractBlockingLines(sectioned), [
    "### B1. First real blocker",
    "### B2. Second real blocker",
  ]);

  const zhSectionWithPrefix = [
    "## 一、阻断项",
    "### blocking: 1. 故障通知丢失",
    "- 源码细节 1",
    "### blocking: 2. 路由表损坏",
    "- 源码细节 2",
    "## 二、非阻断建议",
    "### non-blocking: 命名建议",
  ].join("\n");
  assert.deepEqual(extractBlockingLines(zhSectionWithPrefix), [
    "### blocking: 1. 故障通知丢失",
    "### blocking: 2. 路由表损坏",
  ]);

  const boldNumbered = [
    "## 必须修改（blocking）",
    "**1. 根因未实测**",
    "- 细节说明",
    "**2. 兼容回归**",
    "## 建议改进（non-blocking）",
    "- 次要建议",
  ].join("\n");
  assert.deepEqual(extractBlockingLines(boldNumbered), [
    "**1. 根因未实测**",
    "**2. 兼容回归**",
  ]);

  const tablePlusHeadingItems = [
    "## R1 阻断项复核结果",
    "| 1 | 已闭合 |",
    "### blocking: 1. 新引入盲区",
    "- 失败路径",
  ].join("\n");
  assert.deepEqual(extractBlockingLines(tablePlusHeadingItems), [
    "### blocking: 1. 新引入盲区",
  ]);

  const plainList = [
    "## Blocking",
    "- src/a.ts:10 crash on empty input",
    "- src/b.ts:22 resource leak",
    "Verdict: REQUEST_CHANGES",
  ].join("\n");
  assert.deepEqual(extractBlockingLines(plainList), [
    "- src/a.ts:10 crash on empty input",
    "- src/b.ts:22 resource leak",
  ]);

  const cleanApprove = [
    "## blocking",
    "None.",
    "## 必须修改（blocking）",
    "无",
    "- blocking: none",
    "```md",
    "### blocking: 1. fake inside code block",
    "```",
    "## advice",
    "- minor rename",
    "Verdict: APPROVE",
  ].join("\n");
  assert.deepEqual(extractBlockingLines(cleanApprove), []);
});

test("parallel subagent fan-in holds until all group peers finish, flushes immediately on failure/timeout, and retries failed deliveries across reload", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-09T10:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    parallelWaitTimeoutMs: 60,
    deliveryRetryBaseMs: 25,
  });
  t.after(() => manager.dispose());

  env.agents.set("coord-fan", {
    id: "coord-fan",
    workspaceId: "wks_fan",
    parentAgentId: null,
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "并行审查汇聚测试",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    createdAt: "2026-12-09T09:50:00.000Z",
    updatedAt: "2026-12-09T09:59:00.000Z",
  });
  env.agents.set("rev-a", {
    id: "rev-a",
    workspaceId: "wks_fan",
    parentAgentId: "coord-fan",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Code Reviewer #1",
    status: "idle",
    labels: {
      "paseo.parent-agent-id": "coord-fan",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "rev-r1",
    },
    metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
    createdAt: "2026-12-09T09:51:00.000Z",
    updatedAt: "2026-12-09T09:59:10.000Z",
  });
  env.agents.set("rev-b", {
    id: "rev-b",
    workspaceId: "wks_fan",
    parentAgentId: "coord-fan",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6-astra",
    title: "Code Reviewer #2",
    status: "running",
    labels: {
      "paseo.parent-agent-id": "coord-fan",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "rev-r1",
    },
    metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
    createdAt: "2026-12-09T09:51:05.000Z",
    updatedAt: "2026-12-09T09:59:10.000Z",
  });
  env.agents.set("separate-chat", {
    id: "separate-chat",
    parentAgentId: "coord-fan",
    workspaceId: "elsewhere",
    status: "running",
    labels: { [TEAM_GROUP_LABEL_KEY]: "rev-r1" },
  });
  env.timelines.set("rev-a", [
    {
      turnId: "ta1",
      item: { type: "assistant_message", text: "APPROVE\n评审1通过。" },
    },
  ]);
  env.timelines.set("rev-b", [
    {
      turnId: "tb1",
      item: { type: "assistant_message", text: "APPROVE\n评审2通过。" },
    },
  ]);

  // 1. Reviewer A completes while Reviewer B is still running -> buffered, 0 wakeups to coordinator!
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-a",
        workspaceId: "wks_fan",
        parentAgentId: "coord-fan",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "ta1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 0);

  // 2. Reviewer B completes -> BOTH flushed in ONE merged message with ALL APPROVED!
  env.agents.get("rev-b")!.status = "idle";
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-b",
        workspaceId: "wks_fan",
        parentAgentId: "coord-fan",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "tb1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, "coord-fan");
  assert.match(env.sentMessages[0].text, /\[Team Parallel Results\]/);
  assert.match(env.sentMessages[0].text, /ALL APPROVED/);
  assert.match(env.sentMessages[0].text, /评审1通过/);
  assert.match(env.sentMessages[0].text, /评审2通过/);
  assert.doesNotMatch(env.sentMessages[0].text, /separate-chat/);

  // 3. Reloaded manager with persisted outbox deduplicates already-delivered turns & recovers failed sends!
  let failSend = true;
  const basePaseo = env.paseo as unknown as {
    agents: {
      ref: (id: string) => {
        send: (text: string, opts?: Record<string, unknown>) => Promise<void>;
      };
    };
  };
  const origRef = basePaseo.agents.ref.bind(basePaseo.agents);
  const flakyPaseo = {
    ...basePaseo,
    agents: {
      ...basePaseo.agents,
      ref(id: string) {
        const base = origRef(id);
        return {
          ...base,
          async send(text: string, opts?: Record<string, unknown>) {
            if (failSend && id === "coord-fan") {
              throw new Error("transient ws drop");
            }
            return base.send(text, opts);
          },
        };
      },
    },
  };

  // Closed persistent coordinator should STILL be woken cleanly
  env.agents.get("coord-fan")!.status = "closed";
  env.agents.get("coord-fan")!.capabilities = {
    supportsSessionPersistence: true,
  };
  env.timelines.set("rev-a", [
    {
      turnId: "ta2",
      item: {
        type: "assistant_message",
        text: "REQUEST_CHANGES\nblocking: line 42",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-a",
        workspaceId: "wks_fan",
        parentAgentId: "coord-fan",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "ta2",
      outcome: { kind: "completed" },
    },
    flakyPaseo as never,
  );
  // First attempt failed -> NOT delivered yet, persisted in outbox!
  assert.equal(env.sentMessages.length, 1);

  // Simulate plugin reload with a fresh manager reading the same persisted outbox
  manager.dispose();
  failSend = false;
  const reloadedManager = new CoordinatorFailoverManager({ now: () => nowMs });
  t.after(() => reloadedManager.dispose());
  await reloadedManager.flushPendingDeliveries(flakyPaseo as never);
  assert.equal(env.sentMessages.length, 2);
  assert.equal(env.sentMessages[1].agentId, "coord-fan");
  assert.match(env.sentMessages[1].text, /blocking: line 42/);

  // Re-flushing after delivery is a strict no-op (zero duplicate wakeups)
  await reloadedManager.flushPendingDeliveries(flakyPaseo as never);
  assert.equal(env.sentMessages.length, 2);
});

test("startFreshCoordinatorRelay asks original coordinator for lossless checklist and spawns same-model fresh coordinator on completion even when quota failover is off", async (t) => {
  const env = createFailoverEnv(t);

  // Quota failover explicitly OFF: manual fresh coordinator relay must STILL work!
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
    coordinatorFailover: {
      strategy: "off",
      fallbacks: [],
    },
  });

  env.agents.set("coord-long", {
    id: "coord-long",
    workspaceId: "wks_fresh",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "full-access",
    thinkingOptionId: "high",
    status: "idle",
    title: "Phase 2 性能优化",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.agents.set("dev-alive", {
    id: "dev-alive",
    workspaceId: "remote-dev",
    cwd: env.cwd,
    parentAgentId: "coord-long",
    provider: "codex",
    model: "gpt-5.4",
    status: "running",
    title: "Developer",
    metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
    labels: {
      "paseo.parent-agent-id": "coord-long",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });

  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  env.agents.set("other-coord", {
    id: "other-coord",
    workspaceId: "remote-dev",
    parentAgentId: "coord-long",
    status: "running",
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_SUBAGENT_METADATA_KEY]: true,
    },
  });
  // Subagents cannot start fresh coordinator relay
  await assert.rejects(
    manager.startFreshCoordinatorRelay(env.paseo as never, {
      agentId: "dev-alive",
      language: "zh",
    }),
    /主控/,
  );

  const started = await manager.startFreshCoordinatorRelay(env.paseo as never, {
    agentId: "coord-long",
    language: "zh",
  });
  assert.equal(started.status, "started");
  assert.equal(manager.isFreshRelayPending("coord-long"), true);
  assert.equal(env.sentMessages.length, 1);
  assert.match(
    env.sentMessages[0].text,
    /\[Team Fresh Coordinator Handoff Request\]/,
  );

  // Duplicate trigger while checklist is still generating is rejected cleanly
  await assert.rejects(
    manager.startFreshCoordinatorRelay(env.paseo as never, {
      agentId: "coord-long",
      language: "zh",
    }),
    /正在为当前主控生成交接清单/,
  );

  // Earlier in-flight turn finishing BEFORE our queued checklist prompt must NOT trigger creation
  env.timelines.set("coord-long", [
    { item: { type: "user_message", text: "之前的问题" } },
    { item: { type: "assistant_message", text: "之前的回复" } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-long",
        workspaceId: "wks_fresh",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Phase 2 性能优化",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "turn-old",
      outcome: { kind: "completed" },
    },
    env.paseo as never,
  );
  assert.equal(manager.isFreshRelayPending("coord-long"), true);
  assert.equal(env.createdAgents.length, 0);

  // Earlier in-flight turn finishing AFTER Paseo already appended our queued
  // checklist user_message at the tail (zero items after marker yet) must ALSO
  // keep waiting instead of consuming the pending relay prematurely!
  env.timelines.set("coord-long", [
    { item: { type: "user_message", text: "之前的问题" } },
    { item: { type: "assistant_message", text: "之前的回复" } },
    { item: { type: "user_message", text: env.sentMessages[0].text } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-long",
        workspaceId: "wks_fresh",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Phase 2 性能优化",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "turn-old-race",
      outcome: { kind: "completed" },
    },
    env.paseo as never,
  );
  assert.equal(manager.isFreshRelayPending("coord-long"), true);
  assert.equal(env.createdAgents.length, 0);

  // Now the checklist turn completes with the original coordinator's verbatim checklist
  const verbatimChecklist = [
    "1. 目标：完成 Phase 2 性能优化并进入 Phase 3。",
    "2. 约束：不改 UI，不删用户原有 6 个改动文件。",
    "3. 锚点：src/engine.ts:42-110 已验证通过。",
  ].join("\n");
  env.timelines.set("coord-long", [
    { item: { type: "user_message", text: env.sentMessages[0].text } },
    { item: { type: "assistant_message", text: verbatimChecklist } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-long",
        workspaceId: "wks_fresh",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Phase 2 性能优化",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "turn-checklist",
      outcome: { kind: "completed" },
    },
    env.paseo as never,
  );

  assert.equal(manager.isFreshRelayPending("coord-long"), false);
  assert.equal(env.createdAgents.length, 1);
  const freshOpts = env.createdAgents[0].options as {
    config: {
      provider?: string;
      modeId?: string;
      thinkingOptionId?: string;
    };
    title?: string;
  };
  assert.equal(freshOpts.config.provider, "antigravity/gemini-4-neon");
  assert.equal(freshOpts.config.modeId, "full-access");
  assert.equal(freshOpts.config.thinkingOptionId, "high");
  assert.equal(freshOpts.title, "Phase 2 性能优化 (新主控)");

  const newCoordId = (
    env.agents.get("coord-long")?.metadata as Record<string, unknown>
  )?.[TEAM_HANDOFF_TO_METADATA_KEY] as string;
  assert.ok(newCoordId);

  // Verbatim checklist + preserved running subagent delivered to the fresh coordinator
  const sentToFresh = env.coordinatorStarts.get(newCoordId);
  assert.ok(sentToFresh);
  assert.ok(sentToFresh.includes(verbatimChecklist));
  assert.match(sentToFresh, /dev-alive.*workspaceId=`remote-dev`/);
  assert.doesNotMatch(sentToFresh, /other-coord/);
  assert.match(sentToFresh, /wait for the user's next instruction/i);

  // Original coordinator received a "fresh" handoff timeline card
  const oldCard = env.appendedItems.find(
    (entry) =>
      entry.agentId === "coord-long" &&
      entry.item.type === "plugin" &&
      entry.item.kind === COORDINATOR_HANDOFF_TIMELINE_KIND,
  );
  assert.ok(oldCard);
  const cardData = oldCard.item.data as {
    reason?: string;
    toAgentId?: string;
  };
  assert.equal(cardData.reason, "fresh");
  assert.equal(cardData.toAgentId, newCoordId);
});

test("startFreshCoordinatorRelay supports switching to a different provider/model/thinking/mode with provider-adapted takeover tool names", async (t) => {
  const env = createFailoverEnv(t);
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
    coordinatorFailover: { strategy: "off", fallbacks: [] },
  });

  env.agents.set("coord-ag", {
    id: "coord-ag",
    workspaceId: "wks_cross",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "full-access",
    thinkingOptionId: "high",
    status: "idle",
    title: "跨厂商换主控",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });

  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  // Override provider catalog so Claude explicitly advertises bypassPermissions + medium thinking
  const basePaseo = env.paseo as unknown as {
    providers: Record<string, unknown>;
    [key: string]: unknown;
  };
  const customPaseo = {
    ...basePaseo,
    providers: {
      ...basePaseo.providers,
      async snapshot() {
        return {
          entries: [
            {
              provider: "claude",
              label: "Claude",
              status: "ready",
              modes: [{ id: "auto" }, { id: "bypassPermissions" }],
              models: [
                {
                  id: "claude-opus-5-5",
                  label: "Opus 5.5",
                  thinkingOptions: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                  defaultThinkingOptionId: "high",
                },
              ],
            },
          ],
        };
      },
    },
  };

  const started = await manager.startFreshCoordinatorRelay(
    customPaseo as never,
    {
      agentId: "coord-ag",
      targetModel: "claude/claude-opus-5-5",
      targetThinkingOptionId: "medium",
      language: "zh",
    },
  );
  assert.equal(started.status, "started");

  env.timelines.set("coord-ag", [
    { item: { type: "user_message", text: env.sentMessages[0].text } },
    {
      item: {
        type: "assistant_message",
        text: "1. 目标：切到 Claude Opus 5.5 继续 Phase 3。",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-ag",
        workspaceId: "wks_cross",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "跨厂商换主控",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-cross",
      outcome: { kind: "completed" },
    },
    customPaseo as never,
  );

  assert.equal(env.createdAgents.length, 1);
  const freshOpts = env.createdAgents[0].options as {
    config: {
      provider?: string;
      modeId?: string;
      thinkingOptionId?: string;
    };
  };
  assert.equal(freshOpts.config.provider, "claude/claude-opus-5-5");
  // Inherited unattended permission level mapped to target provider's unattended mode
  assert.equal(freshOpts.config.modeId, "bypassPermissions");
  assert.equal(freshOpts.config.thinkingOptionId, "medium");

  const newCoordId = (
    env.agents.get("coord-ag")?.metadata as Record<string, unknown>
  )?.[TEAM_HANDOFF_TO_METADATA_KEY] as string;
  const sentToFresh = env.coordinatorStarts.get(newCoordId) ?? "";
  assert.match(sentToFresh, /切到 Claude Opus 5\.5 继续 Phase 3/);
  // Takeover prompt adapts dispatch tool name to the NEW provider (Claude)
  assert.match(sentToFresh, /mcp__paseo__paseo_team_dispatch/);

  const oldCard = env.appendedItems.find(
    (entry) =>
      entry.agentId === "coord-ag" &&
      entry.item.type === "plugin" &&
      entry.item.kind === COORDINATOR_HANDOFF_TIMELINE_KIND,
  );
  assert.ok(oldCard);
  const cardData = oldCard.item.data as {
    fromModel?: string;
    toModel?: string;
    reason?: string;
  };
  assert.equal(cardData.reason, "fresh");
  assert.equal(cardData.fromModel, "antigravity/gemini-4-neon");
  assert.equal(cardData.toModel, "claude/claude-opus-5-5");
});

function reviewTurn(id: string, turnId: string) {
  const coordinator = id === "coord";
  return {
    agent: {
      id,
      workspaceId: "ws",
      parentAgentId: coordinator ? null : "coord",
      title: coordinator ? "Coordinator" : "Code Reviewer",
      metadata: {
        [coordinator
          ? TEAM_ENABLED_METADATA_KEY
          : TEAM_DISPATCHED_METADATA_KEY]: true,
      },
      provider: "codex",
      cwd: "/offline",
      background: false,
    },
    turnId,
    outcome: { kind: "completed" as const },
  };
}

function reviewerQuotaEnv(
  t: test.TestContext,
  strategy: "off" | "wait_reset" = "off",
) {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());
  const backup = { model: "claude/claude-opus-5-5" };
  saveConfig({
    schemaVersion: 5,
    default: "Test",
    projects: {},
    teams: {
      Test: {
        developer: { model: "codex/dev" },
        expert: { model: "claude/expert" },
        codeReviewers: [
          { model: "codex/gpt-6.2-astra", fallbacks: [backup] },
          { model: "antigravity/gemini-4-neon" },
        ],
        planReviewers: [backup],
      },
    },
    coordinatorFailover: {
      strategy,
      fallbacks: [{ model: "antigravity/gemini-4-neon" }],
      maxHandoffs: 1,
      triggerOnOverload: true,
    },
  });
  const coord = reviewTurn("coord", "work");
  const reviewer = reviewTurn("reviewer", "review");
  for (const { agent } of [coord, reviewer]) {
    agent.cwd = env.cwd;
    env.agents.set(agent.id, { ...agent, status: "idle" });
  }
  const child = env.agents.get("reviewer")!;
  child.labels = {
    [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
    [TEAM_SLOT_LABEL_KEY]: "0",
  };
  const quota = {
    kind: "failed" as const,
    error: { code: "rate_limit", message: "You've hit your 5-hour limit" },
  };
  return { ...env, manager, coord, reviewer, child, quota };
}

test("off leaves the coordinator alone but hands a quota-limited reviewer to its slot backup once", async (t) => {
  const env = reviewerQuotaEnv(t);
  const { manager, coord, reviewer, quota, paseo } = env;
  await manager.onTurnEnded({ ...coord, outcome: quota }, paseo);
  assert.equal(manager.getRecoveryState("coord"), null);
  assert.equal(env.createdAgents.length, 0);
  assert.equal(manager.getProviderCooldowns().size, 0);

  const failed = { ...reviewer, outcome: quota };
  await manager.onTurnEnded(failed, paseo);
  await manager.onTurnEnded(failed, paseo);
  assert.ok(manager.getProviderCooldowns().has("codex"));
  assert.equal(env.createdAgents.length, 1);
  const { options } = env.createdAgents[0];
  assert.equal(options.parent, "coord");
  assert.equal(
    (options.config as { provider: string }).provider,
    "claude/claude-opus-5-5",
  );
  assert.equal(
    (options.labels as Record<string, string>)[TEAM_SLOT_LABEL_KEY],
    "0",
  );
  assert.equal(manager.getRecoveryState("reviewer")?.phase, "handed_off");
  assert.equal(env.sentMessages.length, 0);
});

for (const reason of ["maxHandoffs reached", "backup exhausted"]) {
  test(`off bridges quota failures with a reviewer hint and no wait when ${reason}`, async (t) => {
    const env = reviewerQuotaEnv(t);
    const { manager, reviewer, child, quota, paseo } = env;
    if (reason === "maxHandoffs reached") {
      child.metadata = {
        ...reviewer.agent.metadata,
        [TEAM_HANDOFF_COUNT_METADATA_KEY]: 1,
      };
    } else {
      env.setUsage({
        providers: [
          {
            providerId: "claude",
            status: "available",
            fetchedAt: new Date().toISOString(),
            windows: [
              {
                id: "5h",
                usedPct: 100,
                resetsAt: new Date(Date.now() + 3600000).toISOString(),
              },
            ],
          },
        ],
      });
    }
    await manager.onTurnEnded({ ...reviewer, outcome: quota }, paseo);
    assert.ok(manager.getProviderCooldowns().has("codex"));
    assert.equal(manager.getRecoveryState("reviewer"), null);
    assert.equal(env.createdAgents.length, 0);
    assert.equal(env.sentMessages.length, 1);
    assert.match(
      env.sentMessages[0].text,
      /slot=2 · `antigravity\/gemini-4-neon`/,
    );
  });
}

test("off suppresses stale quota effects when a newer turn starts during listUsage", async (t) => {
  const { manager, reviewer, quota, paseo, createdAgents, sentMessages } =
    reviewerQuotaEnv(t);
  manager.onTurnStarted("reviewer", reviewer.turnId);
  const api = paseo as { providers: { listUsage(): Promise<unknown> } };
  const usage = t.mock.method(api.providers, "listUsage", async () => {
    manager.onTurnStarted("reviewer", "next");
    return { providers: [] };
  });
  await manager.onTurnEnded({ ...reviewer, outcome: quota }, paseo);
  assert.equal(usage.mock.callCount(), 1);
  assert.equal(manager.getProviderCooldowns().size, 0);
  assert.equal(createdAgents.length, 0);
  assert.equal(sentMessages.length, 0);
});

test("off ignores 529 and normal output but handles a zero-output native quota notice", async (t) => {
  const env = reviewerQuotaEnv(t);
  const { manager, reviewer, child, timelines, paseo } = env;
  const api = paseo as {
    providers: { listUsage(): Promise<unknown> };
    agents: { list(): Promise<unknown> };
  };
  const usage = t.mock.method(api.providers, "listUsage");
  const list = t.mock.method(api.agents, "list");
  await manager.onTurnEnded(
    {
      ...reviewer,
      turnId: "overload",
      outcome: {
        kind: "failed",
        error: { code: "overloaded_error", message: "HTTP 529 overloaded" },
      },
    },
    paseo,
  );
  assert.match(env.sentMessages[0].text, /529/);
  const item = {
    type: "assistant_message",
    messageId: "native",
    text: "You've hit your session limit · resets 3pm UTC",
  };
  child.lastUsage = { outputTokens: 42 };
  timelines.set("reviewer", [{ turnId: "prose", item }]);
  await manager.onTurnEnded({ ...reviewer, turnId: "prose" }, paseo);
  assert.equal(
    list.mock.callCount(),
    4,
    "only bridge entry and pre-send reads per turn",
  );
  assert.equal(usage.mock.callCount(), 0);
  assert.equal(manager.getProviderCooldowns().size, 0);
  assert.equal(env.createdAgents.length, 0);

  child.lastUsage = { outputTokens: 0 };
  timelines.set("reviewer", [{ turnId: reviewer.turnId, item }]);
  await manager.onTurnEnded(reviewer, paseo);
  assert.ok(manager.getProviderCooldowns().has("codex"));
  assert.equal(env.createdAgents.length, 1);
  assert.equal(usage.mock.callCount(), 1);
});

test("off immediately bridges a zero-output quota notice as failed with slot=2 while a peer runs", async (t) => {
  const env = reviewerQuotaEnv(t);
  const { manager, reviewer, child, paseo } = env;
  child.metadata = {
    ...reviewer.agent.metadata,
    [TEAM_HANDOFF_COUNT_METADATA_KEY]: 1,
  };
  child.lastUsage = { outputTokens: 0 };
  env.agents.set("peer", {
    ...reviewTurn("peer", "parallel").agent,
    status: "running",
  });
  const text = "You've hit your session limit · resets 3pm UTC";
  env.timelines.set("reviewer", [
    {
      turnId: reviewer.turnId,
      item: { type: "assistant_message", messageId: "native", text },
    },
  ]);

  await manager.onTurnEnded(reviewer, paseo);
  assert.equal(env.createdAgents.length, 0);
  assert.equal(manager.getRecoveryState("reviewer"), null);
  assert.ok(manager.getProviderCooldowns().has("codex"));
  assert.equal(env.sentMessages.length, 1);
  const message = env.sentMessages[0];
  assert.equal(message.agentId, "coord");
  assert.match(message.text, /\[Team Subagent Result\].*\) failed/);
  assert.ok(message.text.includes(text));
  assert.match(message.text, /slot=2 · `antigravity\/gemini-4-neon`/);
  assert.match(message.text, /still running: `peer`/);
});

for (const initialList of ["empty", "stale"]) {
  test(`bridge refreshes the ${initialList} completion list before buffering for a running peer`, async (t) => {
    const { manager, reviewer, child, agents, timelines, paseo, sentMessages } =
      reviewerQuotaEnv(t);
    child.lastUsage = { outputTokens: 0 };
    const entries =
      initialList === "empty"
        ? []
        : [...agents.values()].map((agent) => ({ agent }));
    const api = paseo as { agents: { list(): Promise<unknown> } };
    t.mock.method(api.agents, "list", async () => ({ entries }), { times: 1 });
    const peer = reviewTurn("peer", "parallel");
    agents.set("peer", { ...peer.agent, status: "running" });
    for (const { agent, turnId } of [reviewer, peer]) {
      timelines.set(agent.id, [
        {
          turnId,
          item: {
            type: "assistant_message",
            text: `APPROVE\nReport from ${agent.id}`,
          },
        },
      ]);
    }

    await manager.onTurnEnded(reviewer, paseo);
    assert.equal(sentMessages.length, 0);
    agents.get("peer")!.status = "idle";
    await manager.onTurnEnded(peer, paseo);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /Report from reviewer/);
    assert.match(sentMessages[0].text, /Report from peer/);
  });
}

test("wait_reset keeps a quota-limited reviewer waiting even with a slot backup", async (t) => {
  const { manager, reviewer, quota, paseo, createdAgents } = reviewerQuotaEnv(
    t,
    "wait_reset",
  );
  await manager.onTurnEnded({ ...reviewer, outcome: quota }, paseo);
  assert.equal(manager.getRecoveryState("reviewer")?.phase, "waiting_reset");
  assert.equal(createdAgents.length, 0);
});

test("Antigravity reviewer bridges the full report and trailing confirmation in the same turn", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());
  const reviewer = reviewTurn("reviewer", "R1");
  reviewer.agent.provider = "antigravity";
  for (const { agent } of [reviewTurn("coord", "work"), reviewer]) {
    env.agents.set(agent.id, { ...agent, status: "idle" });
  }
  const chunk = (messageId: string, text: string) => ({
    turnId: reviewer.turnId,
    item: { type: "assistant_message", messageId, text },
  });
  env.timelines.set("reviewer", [
    chunk("step-88", "intermediate narration"),
    { turnId: reviewer.turnId, item: { type: "tool_call" } },
    chunk("step-90", "REQUEST_"),
    chunk("step-90", "CHANGES\nblocking: a.ts:1 broken"),
    chunk("step-92", "Background grep "),
    chunk("step-92", "confirmed the finding."),
  ]);
  await manager.onTurnEnded(reviewer, env.paseo);
  assert.equal(env.sentMessages.length, 1);
  const { text } = env.sentMessages[0];
  assert.match(
    text,
    /REQUEST_CHANGES\nblocking: a\.ts:1 broken\n\nBackground grep confirmed the finding\./,
  );
  assert.doesNotMatch(text, /intermediate narration/);
});

test("trailing reply skips reasoning and blank blocks but stops at tool, user, error or turn boundaries", () => {
  const chunk = (text: string, messageId?: string) => ({
    turnId: "T",
    item: { type: "assistant_message", messageId, text },
  });
  const error = { turnId: "T", item: { type: "error", message: "failure" } };
  for (const boundary of [
    { turnId: "T", item: { type: "tool_call" } },
    { item: { type: "user_message" } },
    error,
    { turnId: "old", item: { type: "reasoning" } },
    { turnId: "old", item: { type: "assistant_message", text: "prior" } },
  ]) {
    const entries = [
      chunk("excluded"),
      boundary,
      chunk("first", "one"),
      { turnId: "T", item: { type: "reasoning" } },
      { item: { type: "thought" } },
      chunk("second", "one"),
      chunk("  "),
      chunk("third"),
      chunk("fourth"),
    ];
    assert.equal(
      extractLatestAssistantFullText({ entries }, "T"),
      "first\n\nsecond\n\nthird\n\nfourth",
    );
  }
  assert.equal(
    extractLatestAssistantFullText({ entries: [error] }, "T"),
    "Error: failure",
  );
  assert.equal(
    extractLatestAssistantFullText({
      entries: [{ item: chunk("stale").item }, { item: chunk("APPROVE").item }],
    }),
    "APPROVE",
  );
});

test("SDK stream restores adjacent verdict chunks, then defers one merged report until the coordinator finishes", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());
  const coord = reviewTurn("coord", "work");
  const a = reviewTurn("a", "review-a");
  const b = reviewTurn("b", "review-b");
  b.agent.workspaceId = "remote-review";
  for (const { agent } of [coord, a, b]) {
    env.agents.set(agent.id, {
      ...agent,
      status: agent.id === "a" ? "idle" : "running",
      labels: {
        [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
        [TEAM_GROUP_LABEL_KEY]: "R1",
      },
    });
  }
  env.agents.get("a")!.lastUsage = {
    contextWindowUsedTokens: 186000,
    contextWindowMaxTokens: 258000,
  };
  env.agents.get("b")!.lastUsage = {
    contextWindowUsedTokens: 64999,
    contextWindowMaxTokens: 100000,
  };
  const chunk = (text: string, turnId = a.turnId, messageId = "same") => ({
    turnId,
    item: { type: "assistant_message", messageId, text },
  });
  env.timelines.set("a", [
    chunk("transition"),
    { turnId: a.turnId, item: { type: "tool_call" } },
    chunk("different", a.turnId, "other"),
    chunk("prior", "old"),
    chunk("REQUEST_"),
    chunk("CHANGES"),
    chunk("\n"),
    chunk("blocking: a.ts:1 broken"),
    chunk("future", "next"),
  ]);
  env.timelines.set("b", [
    chunk("before tool", b.turnId),
    { turnId: b.turnId, item: { type: "tool_call" } },
    chunk("APPROVE\n", b.turnId),
    chunk("verified", b.turnId),
  ]);
  await manager.onTurnEnded(a, env.paseo);
  assert.equal(env.sentMessages.length, 0);
  env.agents.get("b")!.status = "idle";
  await manager.onTurnEnded(b, env.paseo);
  await manager.onTurnEnded(a, env.paseo);
  assert.equal(env.sentMessages.length, 0);
  env.agents.get("coord")!.status = "idle";
  // The new worktree coordinator still has its originating agent label.
  Object.assign(coord.agent, { labels: { "paseo.parent-agent-id": "origin" } });
  await manager.onTurnEnded(coord, env.paseo);
  await manager.onTurnEnded(coord, env.paseo);
  assert.equal(env.sentMessages.length, 1);
  const { text, options } = env.sentMessages[0];
  assert.match(text, /Parallel Results/);
  assert.match(
    text,
    /REQUEST_CHANGES\nblocking: a.ts:1 broken\nHigh context usage: 72% \(186k\/258k tokens\)/,
  );
  assert.equal(text.match(/High context usage/g)?.length, 1);
  assert.doesNotMatch(text.split("### 2.")[1], /High context usage/);
  assert.match(text, /APPROVE\nverified/);
  assert.doesNotMatch(
    text,
    /transition|different|prior|future|before tool|ALL APPROVED/,
  );
  assert.equal(options.sourceAgentId, undefined);
  assert.equal(options.activeTurnBehavior, undefined);
});

test("legacy host keeps busy single replies and notifications, then delivers without anonymous queue", async (t) => {
  const env = createFailoverEnv(t, "legacy");
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());
  const coord = reviewTurn("coord", "work");
  const child = reviewTurn("a", "review-a");
  env.agents.set("coord", { ...coord.agent, status: "idle" });
  env.timelines.set("coord", [
    { turnId: "compact", item: { type: "user_message", text: "/compact" } },
  ]);
  await manager.onTurnEnded(reviewTurn("coord", "compact"), env.paseo);
  env.agents.get("coord")!.status = "running";
  env.timelines.set("coord", [
    {
      turnId: "work",
      item: { type: "assistant_message", text: "Continuing." },
    },
  ]);
  env.agents.set("a", { ...child.agent, status: "idle" });
  env.timelines.set("a", [
    { item: { type: "assistant_message", text: "stale" } },
    { item: { type: "assistant_message", text: "APPROVE" } },
  ]);
  await manager.onTurnEnded(child, env.paseo);
  await manager.notifyCoordinator(env.paseo, "coord", "a", "waiting", "notice");
  assert.equal(env.sentMessages.length, 0);
  env.agents.get("coord")!.status = "idle";
  await manager.onTurnEnded(coord, env.paseo);
  assert.equal(env.sentMessages.length, 2);
  assert.match(
    env.sentMessages[0].text,
    /^\[Team Post-Compact Context Refresh\][\s\S]*APPROVE/,
  );
  assert.equal(manager.consumePostCompactSystemNote("coord"), null);
  assert.doesNotMatch(env.sentMessages[0].text, /stale/);
  assert.equal(env.sentMessages[1].text, "waiting");
  for (const { options } of env.sentMessages) {
    assert.equal(options.sourceAgentId, undefined);
    assert.equal(options.activeTurnBehavior, undefined);
  }
});

test("busy Fresh Coordinator checklist survives outbox reload and starts only after the prior turn", async (t) => {
  const env = createFailoverEnv(t);
  const coord = reviewTurn("coord", "old");
  env.agents.set("coord", { ...coord.agent, status: "running" });
  const manager = new CoordinatorFailoverManager();
  await manager.startFreshCoordinatorRelay(env.paseo, {
    agentId: "coord",
    language: "zh",
  });
  assert.equal(manager.isFreshRelayPending("coord"), false);
  assert.equal(env.sentMessages.length, 0);
  manager.dispose();
  const next = new CoordinatorFailoverManager();
  t.after(() => next.dispose());
  assert.equal(next.isFreshRelayPending("coord"), false);
  await assert.rejects(
    next.startFreshCoordinatorRelay(env.paseo, {
      agentId: "coord",
      language: "zh",
    }),
    /正在为当前主控/,
  );
  env.agents.get("coord")!.status = "idle";
  await next.onTurnEnded(coord, env.paseo);
  assert.equal(env.createdAgents.length, 0);
  assert.equal(next.isFreshRelayPending("coord"), true);
  assert.equal(env.sentMessages.length, 1);
  assert.match(
    env.sentMessages[0].text,
    /\[Team Fresh Coordinator Handoff Request\]/,
  );
  assert.equal(env.sentMessages[0].options.activeTurnBehavior, undefined);
  assert.equal(env.sentMessages[0].options.sourceAgentId, undefined);
});

test("devops subagent quota failover uses dedicated devops fallbacks or inherits developer fallbacks when unset", async (t) => {
  const env = createFailoverEnv(t);
  const nowMs = Date.parse("2026-12-13T12:00:00.000Z");

  // Case A: devops is unset -> inherits developer's backup chain on quota limit
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: {
          model: "claude/claude-opus-5-5",
          fallbacks: [{ model: "codex/gpt-6.2-astra", thinking: "medium" }],
        },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "codex/gpt-6.2-astra" }],
        planReviewers: [{ model: "codex/gpt-6.2-astra" }],
      },
      DedicatedOps: {
        developer: { model: "codex/gpt-6.2-astra" },
        devops: {
          model: "claude/claude-opus-5-5",
          focus: "zero-downtime deploy",
          fallbacks: [{ model: "antigravity/gemini-4-neon" }],
        },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "codex/gpt-6.2-astra" }],
        planReviewers: [{ model: "codex/gpt-6.2-astra" }],
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [],
      maxHandoffs: 3,
      triggerOnOverload: false,
    },
  });

  env.agents.set("coord-ops", {
    id: "coord-ops",
    workspaceId: "wks_ops",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Inspect staging",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.agents.set("ops-1", {
    id: "ops-1",
    workspaceId: "wks_ops",
    cwd: env.cwd,
    parentAgentId: "coord-ops",
    provider: "claude",
    model: "claude-opus-5-5",
    status: "error",
    title: "DevOps (staging)",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ops",
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
  });
  env.timelines.set("ops-1", [
    { item: { type: "user_message", text: "Check container memory usage" } },
  ]);

  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => manager.dispose());

  await manager.onTurnEnded(
    {
      agent: {
        id: "ops-1",
        workspaceId: "wks_ops",
        parentAgentId: "coord-ops",
        provider: "claude",
        cwd: env.cwd,
        title: "DevOps (staging)",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "t-ops-1",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );

  assert.equal(env.createdAgents.length, 1);
  assert.equal(
    (env.createdAgents[0].options.config as { provider: string }).provider,
    "codex/gpt-6.2-astra",
  );
  assert.equal(
    (env.createdAgents[0].options.labels as Record<string, string>)[
      TEAM_ROLE_LABEL_KEY
    ],
    "devops",
  );
  assert.match(
    env.sentMessages[0].text,
    /\[Team Auto Backup Switch\] Previous devops/,
  );

  // Case B: dedicated preset.devops uses its own backup chain & focus
  env.agents.set("ops-2", {
    id: "ops-2",
    workspaceId: "wks_ops",
    cwd: env.cwd,
    parentAgentId: "coord-ops",
    provider: "claude",
    model: "claude-opus-5-5",
    status: "error",
    title: "DevOps (prod)",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
      [TEAM_DIRECTIVES_METADATA_KEY]: { teamOverride: "DedicatedOps" },
    },
    labels: {
      "paseo.parent-agent-id": "coord-ops",
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
  });
  env.timelines.set("ops-2", [
    { item: { type: "user_message", text: "Verify blue-green rollout" } },
  ]);

  await manager.onTurnEnded(
    {
      agent: {
        id: "ops-2",
        workspaceId: "wks_ops",
        parentAgentId: "coord-ops",
        provider: "claude",
        cwd: env.cwd,
        title: "DevOps (prod)",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
          [TEAM_DIRECTIVES_METADATA_KEY]: { teamOverride: "DedicatedOps" },
        },
      },
      turnId: "t-ops-2",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );

  assert.equal(env.createdAgents.length, 2);
  assert.equal(
    (env.createdAgents[1].options.config as { provider: string }).provider,
    "antigravity/gemini-4-neon",
  );
  assert.match(
    String(env.createdAgents[1].options.prompt),
    /### User Role Instructions\n[^\n]*without overriding core role[^\n]*\nzero-downtime deploy/,
  );
});

test("a cross-workspace coordinator with stale subagent markers cannot report to or be replaced by its origin", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());
  const coord = reviewTurn("coord", "original");
  const independent = reviewTurn("independent", "separate");
  independent.agent.workspaceId = "remote";
  independent.agent.metadata[TEAM_ENABLED_METADATA_KEY] = true;
  for (const { agent } of [coord, independent])
    env.agents.set(agent.id, { ...agent, status: "idle" });
  env.timelines.set("independent", [
    { item: { type: "assistant_message", text: "independent reply" } },
  ]);
  await manager.onTurnEnded(independent, env.paseo);
  await assert.rejects(
    manager.controlRecovery(env.paseo, {
      agentId: "independent",
      action: "handoff_now",
      language: "en",
    }),
    /not a subagent/,
  );
  assert.equal(env.sentMessages.length, 0);
  assert.equal(env.createdAgents.length, 0);
});

test("structured verdict trailer takes deterministic precedence and legacy empty-blocking prose never breaks APPROVE", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-verdict-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Structured trailer `Verdict: APPROVE | Blocking: 0` wins deterministically
  const structuredApprove = formatSubagentDeliverySummary({
    agentId: "rev-struct-1",
    turnKey: "t1",
    configDir: dir,
    rawText: [
      "Verified all changes.",
      "**blocking:** R1 item mentioned in prose context.",
      "Verdict: APPROVE | Blocking: 0",
    ].join("\n"),
  });
  assert.equal(structuredApprove.verdict, "APPROVE");
  assert.equal(structuredApprove.hasBlockingItems, false);

  // 2. Structured trailer with Chinese empty count (`Blocking: 无`)
  const structuredZhApprove = detectReplyVerdictMetadata(
    "复核通过。\n**Verdict: APPROVE | Blocking: 无**",
  );
  assert.deepEqual(structuredZhApprove, {
    verdict: "APPROVE",
    explicitBlockingCount: 0,
  });

  // 3. Structured trailer `Blocking: 2` forces hasBlockingItems=true even without prose prefix
  const structuredBlock = formatSubagentDeliverySummary({
    agentId: "rev-struct-2",
    turnKey: "t2",
    configDir: dir,
    rawText: [
      "1. Missing null check at src/a.ts:14",
      "2. Race condition at src/b.ts:88",
      "Verdict: REQUEST_CHANGES | Blocking: 2",
    ].join("\n"),
  });
  assert.equal(structuredBlock.verdict, "REQUEST_CHANGES");
  assert.equal(structuredBlock.hasBlockingItems, true);

  // 4. Truncated reply preserves structured trailer verdict + blocking count
  const longStructured = formatSubagentDeliverySummary({
    agentId: "rev-struct-long",
    turnKey: "t3",
    configDir: dir,
    inlineMaxChars: 200,
    rawText: `${"Detailed analysis line.\n".repeat(40)}\nVerdict: APPROVE | Blocking: 0`,
  });
  assert.equal(longStructured.verdict, "APPROVE");
  assert.equal(longStructured.hasBlockingItems, false);
  assert.match(longStructured.summary, /Verdict: APPROVE \| Blocking: 0/);

  // 5. Legacy replies (no `| Blocking:` trailer) with explanatory text after `无。` / `None.`
  for (const legacyApprove of [
    "**VERDICT: APPROVE**\n\n**blocking:** 无。R1 两项阻断均已按本轮验收边界闭合。",
    "**blocking: 无。** R1 两项阻塞均已关闭。\n\nVerdict: APPROVE",
    "- blocking: None. All prior blockers are verified fixed.\n\nVerdict: APPROVE",
    "- blocking: 0（全部闭合）\n\nVerdict: APPROVE",
  ]) {
    const out = formatSubagentDeliverySummary({
      agentId: "rev-legacy-ok",
      turnKey: "t4",
      configDir: dir,
      rawText: legacyApprove,
    });
    assert.equal(out.verdict, "APPROVE");
    assert.equal(
      out.hasBlockingItems,
      false,
      `Expected no blocking items for: ${legacyApprove}`,
    );
  }

  // 6. Real blockers starting with `无` or `0` (e.g. `无锁并发`, `0ms 超时`) MUST still be captured
  for (const realBlocker of [
    "- blocking: 无锁并发写入导致数据竞争 (src/ring.rs:42)\n\nVerdict: REQUEST_CHANGES",
    "- blocking: 0ms timeout breaks TLS handshake (src/net.rs:19)\n\nVerdict: REQUEST_CHANGES",
  ]) {
    const out = formatSubagentDeliverySummary({
      agentId: "rev-real-block",
      turnKey: "t5",
      configDir: dir,
      rawText: realBlocker,
    });
    assert.equal(out.verdict, "REQUEST_CHANGES");
    assert.equal(
      out.hasBlockingItems,
      true,
      `Expected real blocker for: ${realBlocker}`,
    );
  }
});

test("CoordinatorFailoverManager auto-compacts Antigravity/Claude coordinators at threshold with closed-loop backoff", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-18T10:00:00.000Z");

  // Keep quota failover OFF to prove auto-compact runs independently
  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-6.3-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
    coordinatorFailover: { strategy: "off", fallbacks: [] },
    coordinatorAutoCompactTokens: 300_000,
  });

  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => manager.dispose());

  env.agents.set("coord-agy", {
    id: "coord-agy",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Long session",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 500,
      contextWindowUsedTokens: 299_000,
      contextWindowMaxTokens: 1_048_576,
    },
  });

  const makeTurn = (id: string, provider: string, turnId: string) => ({
    agent: {
      id,
      workspaceId: "wks_ac",
      parentAgentId: null,
      provider,
      cwd: env.cwd,
      title: "Long session",
      background: false,
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    turnId,
    outcome: { kind: "completed" as const },
  });

  // 1. Below 300k -> no compact
  await manager.onTurnEnded(
    makeTurn("coord-agy", "antigravity", "t1"),
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 0);

  // 2. Crosses 300k -> sends bare `/compact`
  env.agents.get("coord-agy")!.lastUsage = {
    outputTokens: 420,
    contextWindowUsedTokens: 312_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    makeTurn("coord-agy", "antigravity", "t2"),
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, "coord-agy");
  assert.equal(env.sentMessages[0].text, "/compact");

  // 3. The `/compact` turn itself completes with 0 output tokens and still-high summarizer usage -> MUST NOT double-compact or trigger failover
  env.agents.get("coord-agy")!.lastUsage = {
    outputTokens: 0,
    contextWindowUsedTokens: 312_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    makeTurn("coord-agy", "antigravity", "t-compact-1"),
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);

  // 4. First normal turn after compaction shows reduced context (42k) -> healthy!
  nowMs += 90_000;
  env.agents.get("coord-agy")!.lastUsage = {
    outputTokens: 300,
    contextWindowUsedTokens: 42_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    makeTurn("coord-agy", "antigravity", "t3"),
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);

  // 5. Later climbs back above 300k -> triggers `/compact` again
  nowMs += 90_000;
  env.agents.get("coord-agy")!.lastUsage = {
    outputTokens: 600,
    contextWindowUsedTokens: 305_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    makeTurn("coord-agy", "antigravity", "t4"),
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);
  assert.equal(env.sentMessages[1].text, "/compact");

  // 6. Complete `/compact` #2, then simulate ineffective compaction (next normal turn still 310k) -> backs off instead of looping!
  await manager.onTurnEnded(
    makeTurn("coord-agy", "antigravity", "t-compact-2"),
    env.paseo,
  );
  nowMs += 90_000;
  env.agents.get("coord-agy")!.lastUsage = {
    outputTokens: 200,
    contextWindowUsedTokens: 310_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    makeTurn("coord-agy", "antigravity", "t5"),
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);

  // Still inside 10-minute backoff -> no retry
  nowMs += 120_000;
  await manager.onTurnEnded(
    makeTurn("coord-agy", "antigravity", "t6"),
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);

  // 7. Default scope ("antigravity") does NOT trigger `/compact` on Codex (avoids overlapping Codex native config),
  //    while switching scope to "all" enables Codex/Claude/capability-probed providers.
  //    Even with scope="all", waitingOn > 0 defers `/compact` so Paseo never coalesces queued notifications ahead of it!
  env.agents.set("coord-codex", {
    id: "coord-codex",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.2-sol",
    status: "idle",
    title: "Codex coord",
    waitingOn: 0,
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 500,
      contextWindowUsedTokens: 350_000,
      contextWindowMaxTokens: 500_000,
    },
  });
  await manager.onTurnEnded(
    makeTurn("coord-codex", "codex", "tc-default-scope"),
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);

  // Switch scope to "all": now waitingOn=1 still defers, waitingOn=0 triggers `/compact`
  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-6.3-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
    coordinatorFailover: { strategy: "off", fallbacks: [] },
    coordinatorAutoCompactTokens: 300_000,
    coordinatorAutoCompactScope: "all",
  });
  env.agents.get("coord-codex")!.waitingOn = 1;
  await manager.onTurnEnded(makeTurn("coord-codex", "codex", "tc0"), env.paseo);
  assert.equal(env.sentMessages.length, 2);

  env.agents.get("coord-codex")!.waitingOn = 0;
  await manager.onTurnEnded(makeTurn("coord-codex", "codex", "tc1"), env.paseo);
  assert.equal(env.sentMessages.length, 3);
  assert.equal(env.sentMessages[2].agentId, "coord-codex");
  assert.equal(env.sentMessages[2].text, "/compact");

  // 8. Dynamic capability check via handle.commands(): unknown provider WITH /compact triggers;
  //    unknown provider WITHOUT /compact does not!
  const basePaseo = env.paseo as unknown as {
    agents: { ref: (id: string) => Record<string, unknown> };
  };
  const origRef = basePaseo.agents.ref.bind(basePaseo.agents);
  const reloadedIds: string[] = [];
  const capPaseo = {
    ...basePaseo,
    agents: {
      ...basePaseo.agents,
      ref(id: string) {
        const base = origRef(id);
        return {
          ...base,
          async reload() {
            reloadedIds.push(id);
            return null;
          },
          async commands() {
            if (id === "coord-opencode") {
              return { commands: [{ name: "compact" }], error: null };
            }
            return { commands: [{ name: "help" }], error: null };
          },
        };
      },
    },
  } as never;

  env.agents.set("coord-no-compact", {
    id: "coord-no-compact",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "custom-plain",
    model: "plain-1",
    status: "idle",
    title: "Plain coord",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 500,
      contextWindowUsedTokens: 350_000,
      contextWindowMaxTokens: 1_000_000,
    },
  });
  await manager.onTurnEnded(
    makeTurn("coord-no-compact", "custom-plain", "tp1"),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, 3);

  env.agents.set("coord-opencode", {
    id: "coord-opencode",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "opencode",
    model: "oc-1",
    status: "idle",
    title: "OpenCode coord",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 500,
      contextWindowUsedTokens: 350_000,
      contextWindowMaxTokens: 1_000_000,
    },
  });
  await manager.onTurnEnded(
    makeTurn("coord-opencode", "opencode", "to1"),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, 4);
  assert.equal(env.sentMessages[3].agentId, "coord-opencode");
  assert.equal(env.sentMessages[3].text, "/compact");

  // 9. Post-compaction Team context re-injection:
  //    Add a live reusable subagent under coord-codex, finish Codex's `/compact`,
  //    verify handle.reload() runs, consumePostCompactSystemNote carries preset + subagent ID + workspaceId,
  //    AND the very next bridged subagent completion prepends the refresh block ONCE!
  env.agents.set("dev-under-codex", {
    id: "dev-under-codex",
    parentAgentId: "coord-codex",
    workspaceId: "wks_wt_codex",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Developer (hot-path)",
    labels: {
      "paseo.parent-agent-id": "coord-codex",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });
  env.agents.get("coord-codex")!.lastUsage = {
    outputTokens: 0,
    contextWindowUsedTokens: 28_000,
    contextWindowMaxTokens: 500_000,
  };
  await manager.onTurnEnded(
    makeTurn("coord-codex", "codex", "tc-compact-done"),
    capPaseo,
  );
  assert.deepEqual(reloadedIds, ["coord-codex"]);
  const sysNote = manager.consumePostCompactSystemNote("coord-codex");
  assert.ok(sysNote, "Expected post-compact system note for agent.open.before");
  assert.match(sysNote, /\[Team Post-Compact Context Refresh\]/);
  assert.match(sysNote, /Active Preset: `Default`/);
  assert.match(sysNote, /mcp__paseo__paseo_team_dispatch/);
  assert.match(sysNote, /`dev-under-codex`.*workspaceId=`wks_wt_codex`/);
  // One-shot consumption
  assert.equal(manager.consumePostCompactSystemNote("coord-codex"), null);

  // Next bridged subagent result gets the one-shot post-compact context refresh prepended
  env.timelines.set("dev-under-codex", [
    { turnId: "td1", item: { type: "assistant_message", text: "CI passed." } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-under-codex",
        workspaceId: "wks_wt_codex",
        parentAgentId: "coord-codex",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer (hot-path)",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "td1",
      outcome: { kind: "completed" },
    },
    capPaseo,
  );
  assert.equal(env.sentMessages.length, 5);
  assert.match(
    env.sentMessages[4].text,
    /^\[Team Post-Compact Context Refresh\]/,
  );
  assert.match(env.sentMessages[4].text, /dev-under-codex/);
  assert.match(env.sentMessages[4].text, /CI passed\./);

  // Second bridged subagent result does NOT duplicate the refresh block
  env.timelines.set("dev-under-codex", [
    {
      turnId: "td2",
      item: { type: "assistant_message", text: "Round 2 done." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-under-codex",
        workspaceId: "wks_wt_codex",
        parentAgentId: "coord-codex",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer (hot-path)",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "td2",
      outcome: { kind: "completed" },
    },
    capPaseo,
  );
  assert.equal(env.sentMessages.length, 6);
  assert.doesNotMatch(
    env.sentMessages[5].text,
    /\[Team Post-Compact Context Refresh\]/,
  );

  // 10. Setting coordinatorAutoCompactTokens=0 disables auto-compact,
  //     YET manual `/compact` (`type: "compaction"`) and built-in compaction (sharp drop)
  //     STILL re-inject Team context!
  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-6.3-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
    coordinatorFailover: { strategy: "off", fallbacks: [] },
    coordinatorAutoCompactTokens: 0,
  });
  env.agents.set("coord-claude", {
    id: "coord-claude",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    status: "idle",
    title: "Claude coord",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 500,
      contextWindowUsedTokens: 350_000,
      contextWindowMaxTokens: 1_000_000,
    },
  });
  await manager.onTurnEnded(
    makeTurn("coord-claude", "claude", "tcl1"),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, 6);
  assert.equal(manager.consumePostCompactSystemNote("coord-claude"), null);

  // Built-in compaction drops context sharply (350k -> 45k) -> triggers reload + refresh note!
  env.agents.get("coord-claude")!.lastUsage = {
    outputTokens: 400,
    contextWindowUsedTokens: 45_000,
    contextWindowMaxTokens: 1_000_000,
  };
  await manager.onTurnEnded(
    makeTurn("coord-claude", "claude", "tcl2"),
    capPaseo,
  );
  assert.ok(reloadedIds.includes("coord-claude"));
  assert.match(
    manager.consumePostCompactSystemNote("coord-claude") ?? "",
    /\[Team Post-Compact Context Refresh\]/,
  );

  // Manual `/compact` timeline entry with outputTokens=0 (even on a small session) -> triggers reload + refresh note!
  env.agents.set("coord-manual", {
    id: "coord-manual",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Manual compact coord",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 0,
      contextWindowUsedTokens: 20_000,
      contextWindowMaxTokens: 258_400,
    },
  });
  env.timelines.set("coord-manual", [
    {
      turnId: "tm1",
      item: { type: "user_message", text: "/compact" },
    },
    {
      turnId: "tm1",
      item: { type: "compaction", status: "completed", trigger: "manual" },
    },
  ]);
  await manager.onTurnEnded(makeTurn("coord-manual", "codex", "tm1"), capPaseo);
  assert.ok(reloadedIds.includes("coord-manual"));
  assert.match(
    manager.consumePostCompactSystemNote("coord-manual") ?? "",
    /\[Team Post-Compact Context Refresh\]/,
  );

  // 11. Pre-flight anti-collision guards against provider built-in auto-compaction:
  //     (a) Mid-turn provider auto-compaction (outputTokens > 0, peak usage >= 300k,
  //         timeline has `compaction: completed` BEFORE final `assistant_message`) ->
  //         MUST NOT send duplicate `/compact`, and MUST still reload + re-inject Team context!
  //     (b) Active `compaction: loading` -> MUST abort `/compact`!
  //     (c) 85% native-ceiling yield: 220k threshold on 258.4k model (>= 85%) yields to provider native compact!
  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-6.3-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
    coordinatorFailover: { strategy: "off", fallbacks: [] },
    coordinatorAutoCompactTokens: 300_000,
    coordinatorAutoCompactScope: "all",
  });

  const sentBeforePreflight = env.sentMessages.length;
  env.agents.set("coord-midturn", {
    id: "coord-midturn",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Midturn native compact",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 450,
      contextWindowUsedTokens: 315_000,
      contextWindowMaxTokens: 1_048_576,
    },
  });
  env.timelines.set("coord-midturn", [
    { turnId: "t-mid", item: { type: "user_message", text: "Continue task" } },
    {
      turnId: "t-mid",
      item: {
        type: "compaction",
        status: "completed",
        trigger: "auto",
        preTokens: 315_000,
      },
    },
    {
      turnId: "t-mid",
      item: { type: "assistant_message", text: "Finished step." },
    },
  ]);
  await manager.onTurnEnded(
    makeTurn("coord-midturn", "antigravity", "t-mid"),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, sentBeforePreflight);
  assert.ok(reloadedIds.includes("coord-midturn"));
  assert.match(
    manager.consumePostCompactSystemNote("coord-midturn") ?? "",
    /\[Team Post-Compact Context Refresh\]/,
  );

  // Active `compaction: loading` aborts `/compact`
  env.agents.set("coord-loading", {
    id: "coord-loading",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Loading compact",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 300,
      contextWindowUsedTokens: 315_000,
      contextWindowMaxTokens: 1_048_576,
    },
  });
  env.timelines.set("coord-loading", [
    { turnId: "t-load", item: { type: "user_message", text: "Continue" } },
    { turnId: "t-load", item: { type: "compaction", status: "loading" } },
  ]);
  await manager.onTurnEnded(
    makeTurn("coord-loading", "antigravity", "t-load"),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, sentBeforePreflight);

  // 85% native-ceiling yield: 220k >= 258.4k * 0.85 (219.64k) -> yields to Codex native auto-compact
  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-6.3-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
    coordinatorFailover: { strategy: "off", fallbacks: [] },
    coordinatorAutoCompactTokens: 220_000,
    coordinatorAutoCompactScope: "all",
  });
  env.agents.set("coord-astra", {
    id: "coord-astra",
    workspaceId: "wks_ac",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Astra 258k",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 300,
      contextWindowUsedTokens: 230_000,
      contextWindowMaxTokens: 258_400,
    },
  });
  await manager.onTurnEnded(
    makeTurn("coord-astra", "codex", "t-astra-yield"),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, sentBeforePreflight);
});

test("CoordinatorFailoverManager handles Antigravity /compact CHECKPOINT usage without double-compacting and appends compaction notice cards", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-18T14:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-6.3-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
    coordinatorFailover: { strategy: "off", fallbacks: [] },
    coordinatorAutoCompactTokens: 300_000,
    coordinatorAutoCompactScope: "all",
  });

  const reloadedIds: string[] = [];
  const basePaseo = env.paseo as unknown as {
    agents: {
      list: (...args: unknown[]) => Promise<unknown>;
      ref: (id: string) => Record<string, unknown>;
    };
    providers?: Record<string, unknown>;
  };
  const capPaseo = {
    ...basePaseo,
    agents: {
      ...basePaseo.agents,
      ref(id: string) {
        const inner = basePaseo.agents.ref(id);
        return {
          ...inner,
          async reload() {
            reloadedIds.push(id);
            return { agent: env.agents.get(id) };
          },
          async commands() {
            if (id === "coord-unsupported") {
              return { commands: [{ name: "help" }], error: null };
            }
            return { commands: [{ name: "compact" }], error: null };
          },
        };
      },
    },
  } as never;

  const makeTurn = (agentId: string, provider: string, turnId: string) => ({
    agent: {
      id: agentId,
      workspaceId: "wks_agy",
      parentAgentId: null,
      provider,
      cwd: env.cwd,
      title: "Antigravity coord",
      background: false,
      metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    },
    turnId,
    outcome: { kind: "completed" as const },
  });

  // Reusable subagent under coord-manual-agy so preservedSubagentCount === 1
  env.agents.set("sub-dev-1", {
    id: "sub-dev-1",
    workspaceId: "wks_agy",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Developer: live subagent",
    labels: {
      [TEAM_ROLE_LABEL_KEY]: "developer",
      "paseo.parent-agent-id": "coord-manual-agy",
    },
    metadata: { [TEAM_SUBAGENT_METADATA_KEY]: true },
  });

  // 1. Manual `/compact` on Antigravity at >= 300k:
  //    Antigravity reports CHECKPOINT summarizer usage (320,691 tokens, outputTokens=6761)
  //    with NO `compaction` timeline item and NO assistant message.
  //    MUST NOT double-compact, MUST reload + re-inject Team context immediately,
  //    and MUST append a card with trigger="manual" and meterRefreshPending=true.
  env.agents.set("coord-manual-agy", {
    id: "coord-manual-agy",
    workspaceId: "wks_agy",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Manual Antigravity compact",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      inputTokens: 4_545,
      cachedInputTokens: 309_385,
      outputTokens: 6_761,
      contextWindowUsedTokens: 320_691,
      contextWindowMaxTokens: 1_048_576,
    },
  });
  env.timelines.set("coord-manual-agy", [
    {
      turnId: "acp:msg_prev",
      item: { type: "assistant_message", text: "Previous answer." },
    },
    {
      turnId: "acp:msg_manual_compact",
      seq: 2350,
      item: {
        type: "user_message",
        text: "/compact",
        clientMessageId: "msg_manual_compact",
      },
    },
  ]);

  await manager.onTurnEnded(
    makeTurn("coord-manual-agy", "antigravity", "acp:msg_manual_compact"),
    capPaseo,
  );
  assert.equal(
    env.sentMessages.length,
    0,
    "Manual Antigravity /compact must never trigger a duplicate auto /compact",
  );
  assert.deepEqual(reloadedIds, ["coord-manual-agy"]);
  assert.match(
    manager.consumePostCompactSystemNote("coord-manual-agy") ?? "",
    /\[Team Post-Compact Context Refresh\]/,
  );

  const manualCard = env.appendedItems.find(
    (entry) =>
      entry.agentId === "coord-manual-agy" &&
      entry.item.kind === COORDINATOR_COMPACT_TIMELINE_KIND,
  );
  assert.ok(manualCard, "Expected compaction notice card on manual /compact");
  assert.deepEqual(
    {
      trigger: (manualCard.item.data as Record<string, unknown>).trigger,
      meterRefreshPending: (manualCard.item.data as Record<string, unknown>)
        .meterRefreshPending,
      preservedSubagentCount: (manualCard.item.data as Record<string, unknown>)
        .preservedSubagentCount,
      preCompactTokens: (manualCard.item.data as Record<string, unknown>)
        .preCompactTokens,
    },
    {
      trigger: "manual",
      meterRefreshPending: true,
      preservedSubagentCount: 1,
      preCompactTokens: 320_691,
    },
  );

  // Next normal turn drops to 35k -> must NOT trigger a second reload or second card!
  nowMs += 30_000;
  env.agents.get("coord-manual-agy")!.lastUsage = {
    inputTokens: 34_200,
    outputTokens: 800,
    contextWindowUsedTokens: 35_000,
    contextWindowMaxTokens: 1_048_576,
  };
  env.timelines.get("coord-manual-agy")!.push(
    {
      turnId: "acp:msg_after",
      item: { type: "user_message", text: "Continue work" },
    },
    {
      turnId: "acp:msg_after",
      item: { type: "assistant_message", text: "Resuming from checkpoint." },
    },
  );
  await manager.onTurnEnded(
    makeTurn("coord-manual-agy", "antigravity", "acp:msg_after"),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, 0);
  assert.equal(
    reloadedIds.filter((id) => id === "coord-manual-agy").length,
    1,
    "Post-compact drop on next turn must not double-reload",
  );
  assert.equal(
    env.appendedItems.filter(
      (e) =>
        e.agentId === "coord-manual-agy" &&
        e.item.kind === COORDINATOR_COMPACT_TIMELINE_KIND,
    ).length,
    1,
    "Post-compact drop on next turn must not append a duplicate notice card",
  );

  // 2. Plugin reload mid-compact (empty in-memory pendingAutoCompacts):
  //    Timeline carries clientMessageId="paseo-team:auto-compact:..." with CHECKPOINT usage (320,691).
  //    MUST recognize trigger="auto", avoid double-compact, reload, and append notice card.
  const freshManager = new CoordinatorFailoverManager({
    now: () => nowMs,
    random: () => 0,
  });
  t.after(() => freshManager.dispose());

  env.agents.set("coord-reloaded-agy", {
    id: "coord-reloaded-agy",
    workspaceId: "wks_agy",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Reloaded mid-compact",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      inputTokens: 4_545,
      cachedInputTokens: 309_385,
      outputTokens: 6_761,
      contextWindowUsedTokens: 320_691,
      contextWindowMaxTokens: 1_048_576,
    },
  });
  env.timelines.set("coord-reloaded-agy", [
    {
      turnId: "acp:paseo-team:auto-compact:coord-reloaded-agy:1797602622055",
      seq: 99,
      item: {
        type: "user_message",
        text: "/compact",
        clientMessageId:
          "paseo-team:auto-compact:coord-reloaded-agy:1797602622055",
      },
    },
  ]);

  await freshManager.onTurnEnded(
    makeTurn(
      "coord-reloaded-agy",
      "antigravity",
      "acp:paseo-team:auto-compact:coord-reloaded-agy:1797602622055",
    ),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, 0);
  assert.ok(reloadedIds.includes("coord-reloaded-agy"));
  const reloadedCard = env.appendedItems.find(
    (entry) =>
      entry.agentId === "coord-reloaded-agy" &&
      entry.item.kind === COORDINATOR_COMPACT_TIMELINE_KIND,
  );
  assert.ok(reloadedCard);
  assert.equal(
    (reloadedCard.item.data as Record<string, unknown>).trigger,
    "auto",
  );
  assert.equal(
    (reloadedCard.item.data as Record<string, unknown>).meterRefreshPending,
    true,
  );

  // 3. Codex auto-compact where meter drops immediately (310k -> 25k):
  //    Card has trigger="auto", preCompactTokens=310_000, and meterRefreshPending omitted/falsy.
  env.agents.set("coord-codex-drop", {
    id: "coord-codex-drop",
    workspaceId: "wks_agy",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Codex drop compact",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 400,
      contextWindowUsedTokens: 310_000,
      contextWindowMaxTokens: 1_000_000,
    },
  });
  await manager.onTurnEnded(
    makeTurn("coord-codex-drop", "codex", "t-cdx-1"),
    capPaseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].text, "/compact");

  env.agents.get("coord-codex-drop")!.lastUsage = {
    outputTokens: 0,
    contextWindowUsedTokens: 25_000,
    contextWindowMaxTokens: 1_000_000,
  };
  await manager.onTurnEnded(
    makeTurn("coord-codex-drop", "codex", "t-cdx-compact"),
    capPaseo,
  );
  const codexCard = env.appendedItems.find(
    (entry) =>
      entry.agentId === "coord-codex-drop" &&
      entry.item.kind === COORDINATOR_COMPACT_TIMELINE_KIND,
  );
  assert.ok(codexCard);
  assert.equal(
    (codexCard.item.data as Record<string, unknown>).trigger,
    "auto",
  );
  assert.equal(
    (codexCard.item.data as Record<string, unknown>).preCompactTokens,
    310_000,
  );
  assert.equal(
    (codexCard.item.data as Record<string, unknown>).meterRefreshPending,
    undefined,
  );

  // 4. Negative guards:
  //    (a) Unsupported provider (no `compact` command) -> `/compact` not treated as compaction.
  //    (b) Turn starting with `/compact` that produced an `assistant_message` -> not a silent compaction.
  env.agents.set("coord-unsupported", {
    id: "coord-unsupported",
    workspaceId: "wks_agy",
    cwd: env.cwd,
    provider: "custom-no-compact",
    model: "plain-1",
    status: "idle",
    title: "Unsupported provider",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 50,
      contextWindowUsedTokens: 100_000,
      contextWindowMaxTokens: 200_000,
    },
  });
  env.timelines.set("coord-unsupported", [
    { turnId: "tu1", item: { type: "user_message", text: "/compact" } },
  ]);
  await manager.onTurnEnded(
    makeTurn("coord-unsupported", "custom-no-compact", "tu1"),
    capPaseo,
  );
  assert.equal(reloadedIds.includes("coord-unsupported"), false);
  assert.equal(
    env.appendedItems.some((e) => e.agentId === "coord-unsupported"),
    false,
  );

  env.agents.set("coord-replied", {
    id: "coord-replied",
    workspaceId: "wks_agy",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Replied to /compact text",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 120,
      contextWindowUsedTokens: 120_000,
      contextWindowMaxTokens: 1_048_576,
    },
  });
  env.timelines.set("coord-replied", [
    {
      turnId: "tr1",
      item: { type: "user_message", text: "/compact explain how this works" },
    },
    {
      turnId: "tr1",
      item: { type: "assistant_message", text: "Here is how /compact works." },
    },
  ]);
  await manager.onTurnEnded(
    makeTurn("coord-replied", "antigravity", "tr1"),
    capPaseo,
  );
  assert.equal(reloadedIds.includes("coord-replied"), false);
  assert.equal(
    env.appendedItems.some((e) => e.agentId === "coord-replied"),
    false,
  );
});

test("post-compact context refresh injects fresh subagent state into parallel batches and notifyCoordinator, and survives normal turns without reload", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-20T10:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    parallelWaitTimeoutMs: 30 * 60_000,
  });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-6.3-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [
          { model: "claude/claude-opus-5-5" },
          { model: "codex/gpt-6.3-astra" },
        ],
        separatePlanReviewers: false,
        planReviewers: [
          { model: "claude/claude-opus-5-5" },
          { model: "codex/gpt-6.3-astra" },
        ],
      },
    },
    projects: {},
    coordinatorFailover: { strategy: "off", fallbacks: [] },
    coordinatorAutoCompactTokens: 400_000,
    coordinatorAutoCompactScope: "all",
  });

  // 1. Parallel batch receives fresh [Team Post-Compact Context Refresh] immediately (no 30m delay / stale snapshot)
  env.agents.set("coord-par", {
    id: "coord-par",
    workspaceId: "wks_p",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Parallel post-compact test",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    lastUsage: {
      outputTokens: 4_000,
      contextWindowUsedTokens: 405_000,
      contextWindowMaxTokens: 1_048_576,
    },
  });
  env.agents.set("rev-1", {
    id: "rev-1",
    workspaceId: "wks_p",
    parentAgentId: "coord-par",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    status: "running",
    title: "Code Reviewer #1",
    labels: {
      "paseo.parent-agent-id": "coord-par",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "cr-r1",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });
  env.agents.set("rev-2", {
    id: "rev-2",
    workspaceId: "wks_p",
    parentAgentId: "coord-par",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "running",
    title: "Code Reviewer #2",
    labels: {
      "paseo.parent-agent-id": "coord-par",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "cr-r1",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });

  // Trigger manual `/compact` completion on coord-par
  env.timelines.set("coord-par", [
    { turnId: "t-c", item: { type: "user_message", text: "/compact" } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-par",
        workspaceId: "wks_p",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Parallel post-compact test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-c",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );

  // Before reviewers finish, a new subagent is added and rev-1 becomes idle
  env.agents.set("dev-added-later", {
    id: "dev-added-later",
    workspaceId: "wks_p",
    parentAgentId: "coord-par",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "running",
    title: "Dev spawned after compact",
    labels: {
      "paseo.parent-agent-id": "coord-par",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });

  env.agents.get("rev-1")!.status = "idle";
  env.timelines.set("rev-1", [
    {
      turnId: "r1-t1",
      item: {
        type: "assistant_message",
        text: "Verdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-1",
        workspaceId: "wks_p",
        parentAgentId: "coord-par",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "r1-t1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  // Buffered waiting on rev-2
  assert.equal(env.sentMessages.length, 0);

  env.agents.get("rev-2")!.status = "idle";
  env.timelines.set("rev-2", [
    {
      turnId: "r2-t1",
      item: {
        type: "assistant_message",
        text: "Verdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-2",
        workspaceId: "wks_p",
        parentAgentId: "coord-par",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "r2-t1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );

  assert.equal(env.sentMessages.length, 1);
  assert.match(
    env.sentMessages[0].text,
    /^\[Team Post-Compact Context Refresh\]/,
  );
  assert.match(
    env.sentMessages[0].text,
    /\[Team Parallel Results\] 2 subagent/,
  );
  assert.match(
    env.sentMessages[0].text,
    /`dev-added-later`/,
    "Post-compact refresh must reflect fresh subagents at delivery time, not a stale snapshot",
  );

  // Subsequent single completion does NOT duplicate refresh
  env.agents.get("dev-added-later")!.status = "idle";
  env.timelines.set("dev-added-later", [
    { turnId: "d-t1", item: { type: "assistant_message", text: "Done." } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-added-later",
        workspaceId: "wks_p",
        parentAgentId: "coord-par",
        provider: "codex",
        cwd: env.cwd,
        title: "Dev spawned after compact",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "d-t1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);
  assert.doesNotMatch(
    env.sentMessages[1].text,
    /\[Team Post-Compact Context Refresh\]/,
  );

  // 2. notifyCoordinator (e.g. [Team Subagent Question]) consumes pending refresh immediately
  env.timelines.set("coord-par", [
    { turnId: "t-c2", item: { type: "user_message", text: "/compact" } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-par",
        workspaceId: "wks_p",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Parallel post-compact test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-c2",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  await manager.notifyCoordinator(
    env.paseo,
    "coord-par",
    "dev-added-later",
    "[Team Subagent Question] dev-added-later asked a question",
    "paseo-team:question:dev-added-later:q1",
  );
  assert.equal(env.sentMessages.length, 3);
  assert.match(
    env.sentMessages[2].text,
    /^\[Team Post-Compact Context Refresh\][\s\S]*\[Team Subagent Question\]/,
  );

  assert.equal(manager.consumePostCompactSystemNote("coord-par"), null);
  // 3. Without reload support a normal coordinator turn cannot confirm injection.
  env.timelines.set("coord-par", [
    { turnId: "t-c3", item: { type: "user_message", text: "/compact" } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-par",
        workspaceId: "wks_p",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Parallel post-compact test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-c3",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  env.agents.get("coord-par")!.lastUsage = {
    outputTokens: 300,
    contextWindowUsedTokens: 42_000,
    contextWindowMaxTokens: 1_048_576,
  };
  env.timelines.set("coord-par", [
    { turnId: "t-human", item: { type: "user_message", text: "Status?" } },
    {
      turnId: "t-human",
      item: { type: "assistant_message", text: "All good." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-par",
        workspaceId: "wks_p",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Parallel post-compact test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-human",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  env.timelines.set("dev-added-later", [
    {
      turnId: "d-t2",
      item: { type: "assistant_message", text: "Late report." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-added-later",
        workspaceId: "wks_p",
        parentAgentId: "coord-par",
        provider: "codex",
        cwd: env.cwd,
        title: "Dev spawned after compact",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "d-t2",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 4);
  assert.match(
    env.sentMessages[3].text,
    /^\[Team Post-Compact Context Refresh\][\s\S]*Late report\./,
  );
  assert.equal(manager.consumePostCompactSystemNote("coord-par"), null);
});

test("provider switch and provider_switch timeline entries do not falsely trigger compaction detection", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-20T10:00:00.000Z");
  const manager = new CoordinatorFailoverManager({ now: () => nowMs });
  t.after(() => manager.dispose());

  const reloadedIds: string[] = [];
  const basePaseo = env.paseo as unknown as {
    agents: {
      list: (...args: unknown[]) => Promise<unknown>;
      ref: (id: string) => Record<string, unknown>;
    };
  };
  const trackedPaseo = {
    ...basePaseo,
    agents: {
      ...basePaseo.agents,
      ref(id: string) {
        const inner = basePaseo.agents.ref(id);
        return {
          ...inner,
          async reload() {
            reloadedIds.push(id);
            return { agent: env.agents.get(id) };
          },
        };
      },
    },
  } as never;

  // Turn 1 on Codex at 160k tokens
  env.agents.set("coord-switch", {
    id: "coord-switch",
    workspaceId: "wks_sw",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Switch test",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    runtimeInfo: { sessionId: "codex-sess-1" },
    lastUsage: {
      outputTokens: 600,
      contextWindowUsedTokens: 160_000,
      contextWindowMaxTokens: 258_400,
    },
  });
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-switch",
        workspaceId: "wks_sw",
        parentAgentId: null,
        provider: "codex",
        cwd: env.cwd,
        title: "Switch test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-codex-1",
      outcome: { kind: "completed" },
    },
    trackedPaseo,
  );
  assert.equal(reloadedIds.length, 0);

  // Turn 2 after switching Codex -> Antigravity drops to 88k tokens: MUST NOT trigger compaction
  nowMs += 60_000;
  const swAgent = env.agents.get("coord-switch")!;
  swAgent.provider = "antigravity";
  swAgent.model = "gemini-4-neon";
  swAgent.runtimeInfo = { sessionId: "agy-sess-2" };
  swAgent.lastUsage = {
    outputTokens: 500,
    contextWindowUsedTokens: 88_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-switch",
        workspaceId: "wks_sw",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Switch test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-agy-2",
      outcome: { kind: "completed" },
    },
    trackedPaseo,
  );
  assert.equal(reloadedIds.length, 0);
  assert.equal(env.appendedItems.length, 0);
  assert.equal(manager.consumePostCompactSystemNote("coord-switch"), null);

  // Turn 3 grows to 180k on Antigravity, then Turn 4 has a timeline `provider_switch` dropping to 55k: MUST NOT trigger
  swAgent.lastUsage = {
    outputTokens: 500,
    contextWindowUsedTokens: 180_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-switch",
        workspaceId: "wks_sw",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Switch test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-agy-3",
      outcome: { kind: "completed" },
    },
    trackedPaseo,
  );
  swAgent.lastUsage = {
    outputTokens: 400,
    contextWindowUsedTokens: 55_000,
    contextWindowMaxTokens: 1_048_576,
  };
  env.timelines.set("coord-switch", [
    { turnId: null, item: { type: "provider_switch" } },
    { turnId: "t-agy-4", item: { type: "user_message", text: "Continue" } },
    { turnId: "t-agy-4", item: { type: "assistant_message", text: "OK" } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-switch",
        workspaceId: "wks_sw",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Switch test",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "t-agy-4",
      outcome: { kind: "completed" },
    },
    trackedPaseo,
  );
  assert.equal(reloadedIds.length, 0);
  assert.equal(env.appendedItems.length, 0);
});

test("provider cooldown clears immediately on early recovery with real output, but stays active on zero-output or quota turns", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-20T10:45:00.000Z");
  const manager = new CoordinatorFailoverManager({ now: () => nowMs });
  t.after(() => manager.dispose());

  saveConfig({
    schemaVersion: 5,
    default: "Default",
    teams: {
      Default: {
        developer: { model: "codex/gpt-6.3-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        separatePlanReviewers: false,
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
    coordinatorFailover: { strategy: "wait_reset", fallbacks: [] },
  });

  env.agents.set("coord-cd", {
    id: "coord-cd",
    workspaceId: "wks_cd",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Cooldown test",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  });
  env.agents.set("rev-claude", {
    id: "rev-claude",
    workspaceId: "wks_cd",
    parentAgentId: "coord-cd",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    status: "idle",
    title: "Code Reviewer #1",
    labels: {
      "paseo.parent-agent-id": "coord-cd",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_SLOT_LABEL_KEY]: "0",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });

  // Subagent hits Claude 5h limit -> cooldown recorded
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-claude",
        workspaceId: "wks_cd",
        parentAgentId: "coord-cd",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "t-limit",
      outcome: {
        kind: "failed",
        error: { message: "You've hit your 5-hour limit" },
      },
    },
    env.paseo,
  );
  assert.equal(manager.getProviderCooldowns().has("claude"), true);

  // Zero-output completed turn does NOT clear cooldown
  env.agents.get("rev-claude")!.lastUsage = { outputTokens: 0 };
  env.timelines.set("rev-claude", [
    { turnId: "t-zero", item: { type: "assistant_message", text: "" } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-claude",
        workspaceId: "wks_cd",
        parentAgentId: "coord-cd",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "t-zero",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(manager.getProviderCooldowns().has("claude"), true);

  // Manual recovery succeeds with real output -> clears Claude cooldown immediately
  manager.onTurnStarted("rev-claude");
  env.agents.get("rev-claude")!.lastUsage = { outputTokens: 1_250 };
  env.timelines.set("rev-claude", [
    {
      turnId: "t-ok",
      item: {
        type: "assistant_message",
        text: "Verdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-claude",
        workspaceId: "wks_cd",
        parentAgentId: "coord-cd",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "t-ok",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(manager.getProviderCooldowns().has("claude"), false);
});

test("reused subagents with activeGroup metadata fan in with newly created peers and isolate cleared groups", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-20T10:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    parallelWaitTimeoutMs: 30 * 60_000,
  });
  t.after(() => manager.dispose());

  env.agents.set("coord-mix", {
    id: "coord-mix",
    workspaceId: "wks_m",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Mixed wave fan-in",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  });
  // Reused dev-old has stale creation label `wave-1`, updated via metadata to `wave-2`
  env.agents.set("dev-old", {
    id: "dev-old",
    workspaceId: "wks_m",
    parentAgentId: "coord-mix",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Dev Pkg 1",
    labels: {
      "paseo.parent-agent-id": "coord-mix",
      [TEAM_ROLE_LABEL_KEY]: "developer",
      [TEAM_GROUP_LABEL_KEY]: "wave-1",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
      [TEAM_ACTIVE_GROUP_METADATA_KEY]: "wave-2",
    },
  });
  // Newly created dev-new has label `wave-2`
  env.agents.set("dev-new", {
    id: "dev-new",
    workspaceId: "wks_m",
    parentAgentId: "coord-mix",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "running",
    title: "Dev Pkg 2",
    labels: {
      "paseo.parent-agent-id": "coord-mix",
      [TEAM_ROLE_LABEL_KEY]: "developer",
      [TEAM_GROUP_LABEL_KEY]: "wave-2",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });

  env.timelines.set("dev-old", [
    { turnId: "do1", item: { type: "assistant_message", text: "Pkg 1 done." } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-old",
        workspaceId: "wks_m",
        parentAgentId: "coord-mix",
        provider: "codex",
        cwd: env.cwd,
        title: "Dev Pkg 1",
        background: false,
        metadata: {
          [TEAM_DISPATCHED_METADATA_KEY]: true,
          [TEAM_ACTIVE_GROUP_METADATA_KEY]: "wave-2",
        },
      },
      turnId: "do1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  // Held waiting for dev-new in wave-2!
  assert.equal(env.sentMessages.length, 0);

  env.agents.get("dev-new")!.status = "idle";
  env.timelines.set("dev-new", [
    { turnId: "dn1", item: { type: "assistant_message", text: "Pkg 2 done." } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-new",
        workspaceId: "wks_m",
        parentAgentId: "coord-mix",
        provider: "codex",
        cwd: env.cwd,
        title: "Dev Pkg 2",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "dn1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.match(
    env.sentMessages[0].text,
    /\[Team Parallel Results\] 2 subagent/,
  );
  assert.match(env.sentMessages[0].text, /Pkg 1 done\./);
  assert.match(env.sentMessages[0].text, /Pkg 2 done\./);
});

test("parallel batch default wait timeout is 30 minutes and 1-item timeout flush retains timeout hint", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-20T10:00:00.000Z");
  const manager = new CoordinatorFailoverManager({ now: () => nowMs });
  t.after(() => manager.dispose());

  env.agents.set("coord-to", {
    id: "coord-to",
    workspaceId: "wks_to",
    cwd: env.cwd,
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Timeout test",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
  });
  env.agents.set("rev-fast", {
    id: "rev-fast",
    workspaceId: "wks_to",
    parentAgentId: "coord-to",
    cwd: env.cwd,
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "idle",
    title: "Code Review #1",
    labels: {
      "paseo.parent-agent-id": "coord-to",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "cr-slow",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });
  env.agents.set("rev-slow", {
    id: "rev-slow",
    workspaceId: "wks_to",
    parentAgentId: "coord-to",
    cwd: env.cwd,
    provider: "claude",
    model: "claude-opus-5-5",
    status: "running",
    activeTurn: { turnId: "slow-1" },
    title: "Code Review #2",
    labels: {
      "paseo.parent-agent-id": "coord-to",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "cr-slow",
    },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  });

  env.timelines.set("rev-fast", [
    {
      turnId: "rf-1",
      item: {
        type: "assistant_message",
        text: "Verdict: REQUEST_CHANGES | Blocking: 1",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-fast",
        workspaceId: "wks_to",
        parentAgentId: "coord-to",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Review #1",
        background: false,
        metadata: { [TEAM_DISPATCHED_METADATA_KEY]: true },
      },
      turnId: "rf-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 0);

  // At 15 minutes (< 30m default): must STILL hold waiting for rev-slow
  nowMs += 15 * 60_000;
  await manager.flushPendingDeliveries(env.paseo);
  assert.equal(env.sentMessages.length, 0);

  // At 30 minutes: flushes single arrived item WITH explicit timeout hint
  nowMs += 15 * 60_000;
  await manager.flushPendingDeliveries(env.paseo);
  assert.equal(env.sentMessages.length, 1);
  assert.match(
    env.sentMessages[0].text,
    /Wait timeout reached; flushing arrived result first\./,
  );
  assert.match(env.sentMessages[0].text, /rev-slow/);
});

test("extractBlockingBlocks and formatSubagentDeliverySummary emit a compact Thin Manifest with exact line-numbered TOC, concise blocking index, and zero body duplication", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-deliv-blocks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const introPad =
    "已对照仓库源码、测试夹具与运行文档完成独立全范围核查。".repeat(2);
  const uniqueBodyFiller =
    "UNIQUE_BODY_DETAIL_SENTINEL_DO_NOT_DUPLICATE_INLINE。".repeat(320);
  const report = [
    "# 独立方案评审结论",
    "",
    "**REQUEST_CHANGES，发现 3 项阻塞问题、2 项非阻塞建议。**",
    "",
    introPad,
    "",
    "## 一、阻塞性问题",
    "",
    "### B1. 资金硬上限存在绕过路径",
    "",
    "**位置**：`src/risk/budget.rs:42-88`",
    "",
    uniqueBodyFiller,
    "",
    "### B2. 双协议切换导致孤儿挂单",
    "",
    "**位置**：`src/venue/pf.rs:110-165`",
    "",
    "失效路径：",
    "1. 市场由 Legacy 切至 V2。",
    "2. 旧挂单进入 `INVALIDATED` 但本地未释放预占。",
    "```rust",
    "// # inside fence must not break heading parsing",
    "assert!(order.is_settled());",
    "```",
    "",
    "### B3. 跨所赔付极性未校验",
    "",
    "**位置**：`src/discovery.rs:607-633`",
    "",
    "如果两边结果映射反序，80c 报价将直接反向亏损。",
    "",
    "## 二、非阻塞建议",
    "",
    "### non-blocking: 1. 补充定向回归测试",
    "- 建议增加边界单测覆盖空盘口场景。",
    "",
    "## 三、独立验证结果",
    "- `npm run test:unit`：42/42 通过，退出码 0。",
    "",
    "Verdict: REQUEST_CHANGES | Blocking: 3",
  ].join("\n");

  const blocks = extractBlockingBlocks(report);
  assert.equal(blocks.length, 3);
  assert.match(blocks[1].content, /src\/venue\/pf\.rs:110-165/);
  assert.match(blocks[1].content, /assert!\(order\.is_settled\(\)\);/);
  assert.match(blocks[2].content, /src\/discovery\.rs:607-633/);
  assert.equal(blocks[0].startLine, 9);
  assert.equal(blocks[1].startLine, 15);
  assert.equal(blocks[2].startLine, 27);

  // Verify exact 1-indexed Markdown TOC line numbers against the actual saved file lines
  const toc = extractMarkdownToc(report);
  const reportLines = report.split("\n");
  assert.ok(
    !toc.some((e) => e.heading.includes("inside fence")),
    "headings inside fenced code blocks must be ignored",
  );
  const sec1 = toc.find((e) => e.heading === "一、阻塞性问题")!;
  const sec2 = toc.find((e) => e.heading === "二、非阻塞建议")!;
  const sec3 = toc.find((e) => e.heading === "三、独立验证结果")!;
  assert.equal(reportLines[sec1.startLine - 1], "## 一、阻塞性问题");
  assert.equal(reportLines[sec2.startLine - 1], "## 二、非阻塞建议");
  assert.equal(reportLines[sec3.startLine - 1], "## 三、独立验证结果");
  assert.equal(sec1.endLine, 31);
  assert.equal(sec2.endLine, 36);
  assert.equal(sec3.endLine, reportLines.length);

  const formatted = formatSubagentDeliverySummary({
    agentId: "rev-block-full",
    turnKey: "turn-1",
    rawText: report,
    configDir: dir,
  });
  assert.equal(formatted.verdict, "REQUEST_CHANGES");
  assert.equal(formatted.hasBlockingItems, true);
  assert.ok(formatted.reportPath && existsSync(formatted.reportPath));
  assert.ok(
    formatted.summary.length < 2_000,
    `Thin manifest should stay compact (~1.5k-2k chars), got ${formatted.summary.length}`,
  );
  assert.match(formatted.summary, /\[Report Manifest\]/);
  assert.match(
    formatted.summary,
    /\[Verdict\]\nVerdict: REQUEST_CHANGES \| Blocking: 3/,
  );
  assert.match(formatted.summary, /\[Blocking Index \(3\)\]/);
  // Concise blocking index preserves title + location + line anchors without dumping huge bodies
  assert.match(
    formatted.summary,
    /B1\. 资金硬上限存在绕过路径.*src\/risk\/budget\.rs:42-88/,
  );
  assert.match(
    formatted.summary,
    /B2\. 双协议切换导致孤儿挂单.*src\/venue\/pf\.rs:110-165/,
  );
  assert.match(
    formatted.summary,
    /B3\. 跨所赔付极性未校验.*src\/discovery\.rs:607-633/,
  );
  // Zero body duplication: huge body filler and code fence snippet stay on disk, not dumped inline
  assert.ok(
    !formatted.summary.includes(
      "UNIQUE_BODY_DETAIL_SENTINEL_DO_NOT_DUPLICATE_INLINE。".repeat(4),
    ),
    "huge filler body must not be dumped inline",
  );
  assert.doesNotMatch(formatted.summary, /assert!\(order\.is_settled\(\)\);/);
  // Exact line-numbered TOC included inline
  assert.match(formatted.summary, /\[Sections \(TOC\)\]/);
  assert.match(formatted.summary, /- ## 一、阻塞性问题 \(L7-L31\)/);
  assert.match(formatted.summary, /- ## 二、非阻塞建议 \(L33-L36\)/);
  assert.match(
    formatted.summary,
    new RegExp(`- ## 三、独立验证结果 \\(L38-L${reportLines.length}\\)`),
  );
  // Non-blocking advice mentioning "测试" must NOT leak into Verification Highlights
  assert.doesNotMatch(formatted.summary, /建议增加边界单测/);
  // Real verification command/result IS kept
  assert.match(formatted.summary, /\[Verification Highlights\]/);
  assert.match(formatted.summary, /npm run test:unit.*42\/42/);

  // Oversized report with many blockers stays compact while still indexing every single blocker
  const hugeReport = [
    "# Review",
    "",
    "## Blocking",
    ...Array.from(
      { length: 8 },
      (_, idx) =>
        `### B${idx + 1}. Blocker ${idx + 1}\n\n${"Detailed failure evidence ".repeat(90)}`,
    ),
    "",
    "Verdict: REQUEST_CHANGES | Blocking: 8",
  ].join("\n");
  const hugeFormatted = formatSubagentDeliverySummary({
    agentId: "rev-block-huge",
    turnKey: "turn-2",
    rawText: hugeReport,
    configDir: dir,
  });
  assert.match(hugeFormatted.summary, /\[Blocking Index \(8\)\]/);
  assert.match(hugeFormatted.summary, /B1\. Blocker 1/);
  assert.match(hugeFormatted.summary, /B8\. Blocker 8/);
  assert.ok(
    hugeFormatted.summary.length < 2_200,
    `Even 8-blocker manifest should remain compact, got ${hugeFormatted.summary.length}`,
  );

  // Backtick/bold-wrapped heading (`### \`blocking:\``) and bare standalone label lines
  // (`\`blocking:\`` / `**\`blocking:\`**`) must extract every blocker and stop at `\`advice:\``
  const wrappedHeadingReport = [
    "### `blocking:`",
    "",
    "1. **Missing config-only safety gate**",
    "   - Location: `deploy/core.mjs:196-204`",
    "   - Impact: skips mandatory backup verification.",
    "2. **Cargo profile breaks PGO hash parity**",
    "   - Location: `Cargo.toml:42`",
    "",
    "### `advice:`",
    "- Not a blocker.",
    "",
    "Verdict: REQUEST_CHANGES | Blocking: 2",
  ].join("\n");
  const wrappedHeadingBlocks = extractBlockingBlocks(wrappedHeadingReport);
  assert.equal(wrappedHeadingBlocks.length, 2);
  assert.match(
    wrappedHeadingBlocks[0].header,
    /Missing config-only safety gate/,
  );
  assert.match(
    wrappedHeadingBlocks[1].header,
    /Cargo profile breaks PGO hash parity/,
  );

  const bareLabelReport = [
    "`blocking:`",
    "",
    "1. **Shortfall check uses unsigned abs**",
    "   - Location: `src/invariants.rs:233-246`",
    `   - Details: ${"extra context ".repeat(750)}`,
    "2. **Early return skips accounting finality promotion**",
    "   - Location: `src/redis_cursor.rs:1254-1305`",
    "",
    "`advice:`",
    "- Should never enter Blocking Index.",
    "",
    "Verdict: REQUEST_CHANGES | Blocking: 2",
  ].join("\n");
  const bareLabelBlocks = extractBlockingBlocks(bareLabelReport);
  assert.equal(bareLabelBlocks.length, 2);
  const bareManifest = formatSubagentDeliverySummary({
    agentId: "rev-bare-label",
    turnKey: "turn-bare",
    rawText: bareLabelReport,
    role: "plan-reviewer",
    configDir: dir,
  });
  assert.match(bareManifest.summary, /\[Blocking Index \(2\)\]/);
  assert.match(bareManifest.summary, /Shortfall check uses unsigned abs/);
  assert.match(
    bareManifest.summary,
    /Early return skips accounting finality promotion/,
  );
  assert.doesNotMatch(
    bareManifest.summary,
    /Should never enter Blocking Index/,
  );

  const boldCodeLabelReport = [
    "**`blocking:`**",
    "",
    "1. **First real defect**",
    "   - Location: `src/a.rs:10`",
    "",
    "**`advice:`**",
    "- Advisory bullet.",
    "",
    "Verdict: REQUEST_CHANGES | Blocking: 1",
  ].join("\n");
  assert.equal(extractBlockingBlocks(boldCodeLabelReport).length, 1);

  const emptyWrappedHeading = [
    "### `blocking:` 无",
    "",
    "1. Looks good overall.",
    "",
    "Verdict: APPROVE | Blocking: 0",
  ].join("\n");
  assert.equal(extractBlockingBlocks(emptyWrappedHeading).length, 0);
});

test("bridged subagent results use steer for Antigravity coordinators and queue for non-Antigravity coordinators", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  env.agents.set("coord-agy", {
    id: "coord-agy",
    workspaceId: "wks_agy",
    parentAgentId: null,
    provider: "antigravity",
    cwd: env.cwd,
    title: "Antigravity Coordinator",
    status: "running",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.agents.set("dev-agy", {
    id: "dev-agy",
    workspaceId: "wks_agy",
    parentAgentId: "coord-agy",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-agy",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("dev-agy", [
    { item: { type: "assistant_message", text: "Implemented v0.6 cleanly." } },
  ]);

  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-agy",
        workspaceId: "wks_agy",
        parentAgentId: "coord-agy",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "dev-turn-agy",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );

  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].agentId, "coord-agy");
  assert.equal(env.sentMessages[0].options.sourceAgentId, "dev-agy");
  assert.equal(env.sentMessages[0].options.activeTurnBehavior, "steer");
  assert.match(env.sentMessages[0].text, /\[Team Subagent Result\]/);

  env.agents.set("coord-claude", {
    id: "coord-claude",
    workspaceId: "wks_claude",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Claude Coordinator",
    status: "running",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.agents.set("dev-claude", {
    id: "dev-claude",
    workspaceId: "wks_claude",
    parentAgentId: "coord-claude",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-claude",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("dev-claude", [
    { item: { type: "assistant_message", text: "Done on claude team." } },
  ]);

  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-claude",
        workspaceId: "wks_claude",
        parentAgentId: "coord-claude",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "dev-turn-claude",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );

  assert.equal(env.sentMessages.length, 2);
  assert.equal(env.sentMessages[1].agentId, "coord-claude");
  assert.equal(env.sentMessages[1].options.sourceAgentId, "dev-claude");
  assert.equal(env.sentMessages[1].options.activeTurnBehavior, "queue");
});

test("result hints only request a shared snapshot for missing list entries", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());
  env.agents.set("coord", {
    ...reviewTurn("coord", "work").agent,
    status: "idle",
  });
  const usage = {
    contextWindowUsedTokens: 70000,
    contextWindowMaxTokens: 100000,
  };
  const child = reviewTurn("member", "first");
  env.agents.set("member", {
    ...child.agent,
    status: "idle",
    lastUsage: usage,
  });
  const reads = () =>
    env.refreshRequests.filter((id) => id === "member").length;
  const finish = async (turnId: string) => {
    env.timelines.set("member", [
      {
        turnId,
        item: {
          type: "assistant_message",
          text: "Verdict: APPROVE | Blocking: 0",
        },
      },
    ]);
    await manager.onTurnEnded({ ...child, turnId }, env.paseo);
    const text = env.sentMessages.at(-1)!.text;
    assert.match(text, /Verdict: APPROVE \| Blocking: 0/);
    return text;
  };
  assert.match(await finish("listed"), /High context usage: 70%/);
  assert.equal(reads(), 0);
  delete env.agents.get("member")!.lastUsage;
  assert.doesNotMatch(
    await finish("listed-without-usage"),
    /High context usage/,
  );
  assert.equal(reads(), 0);
  env.agents.delete("member");
  assert.doesNotMatch(await finish("missing"), /High context usage/);
  assert.equal(reads(), 1);
  saveConfig({
    schemaVersion: 5,
    default: "Test",
    projects: {},
    teams: {
      Test: {
        developer: { model: "codex/dev" },
        expert: { model: "claude/expert" },
        codeReviewers: [{ model: "codex/review" }],
        planReviewers: [{ model: "codex/review" }],
      },
    },
    coordinatorFailover: { strategy: "handoff", fallbacks: [] },
  });
  env.snapshotOnly.set("member", {
    ...child.agent,
    status: "idle",
    lastUsage: usage,
  });
  assert.match(await finish("failover"), /High context usage: 70%/);
  assert.equal(
    reads(),
    2,
    "failover and callback share one refresh when the list omits the subagent",
  );
  assert.equal(env.sentMessages.length, 4);
});

test("Assignment Quiescence suppresses stale async-question Turn 0 across single, parallel, answer allow/deny, and UI answer flows", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-25T10:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    parallelWaitTimeoutMs: 30 * 60_000,
  });
  t.after(() => manager.dispose());

  env.agents.set("coord-q", {
    id: "coord-q",
    workspaceId: "wks_q",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Production rollout",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });

  // 1. Single subagent raises Codex async question -> Turn 0 ends with pending question -> MUST NOT deliver
  env.agents.set("ops-async", {
    id: "ops-async",
    workspaceId: "wks_q",
    parentAgentId: "coord-q",
    provider: "codex",
    cwd: env.cwd,
    title: "DevOps (prod)",
    status: "idle",
    pendingPermissions: [
      {
        id: "q-async-1",
        kind: "question",
        name: "request_user_input_async",
      },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-q",
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
  });
  env.timelines.set("ops-async", [
    {
      turnId: "ops-t0",
      item: {
        type: "assistant_message",
        text: "BLOCKED: waiting on confirmation question.",
      },
    },
  ]);

  const opsHookAgent = {
    id: "ops-async",
    workspaceId: "wks_q",
    parentAgentId: "coord-q",
    provider: "codex",
    cwd: env.cwd,
    title: "DevOps (prod)",
    background: false,
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };

  const resultMessages = () =>
    env.sentMessages.filter(
      (m) => !m.text.includes("[Team Subagent Question]"),
    );

  await manager.onTurnEnded(
    {
      agent: opsHookAgent,
      turnId: "ops-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(
    resultMessages().length,
    0,
    "Turn 0 with pending async question must not be delivered",
  );
  assert.equal(
    env.sentMessages.length,
    1,
    "unnotified pending async question self-heals to coordinator",
  );
  assert.match(env.sentMessages[0].text, /\[Team Subagent Question\]/);

  // 2. Question answered -> Turn 1 is already running when a delayed Turn 0 callback arrives -> still suppressed!
  env.agents.get("ops-async")!.pendingPermissions = [];
  env.agents.get("ops-async")!.status = "running";
  env.agents.get("ops-async")!.activeTurn = { turnId: "ops-t1" };
  await manager.onTurnEnded(
    {
      agent: opsHookAgent,
      turnId: "ops-t0-late",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(
    resultMessages().length,
    0,
    "Turn 0 superseded by active Turn 1 must not be delivered",
  );

  // 3. Turn 1 finishes cleanly -> real result delivered!
  env.agents.get("ops-async")!.status = "idle";
  env.agents.get("ops-async")!.activeTurn = null;
  env.timelines.set("ops-async", [
    {
      turnId: "ops-t1",
      item: {
        type: "assistant_message",
        text: "Deployment verified healthy: all containers running.",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: opsHookAgent,
      turnId: "ops-t1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(resultMessages().length, 1);
  assert.match(resultMessages()[0].text, /Deployment verified healthy/);
  assert.doesNotMatch(resultMessages()[0].text, /waiting on confirmation/);

  // 4. Parallel group: sub-a buffers stale Turn 0, then user UI answer restarts sub-a Turn 1,
  //    then sub-b finishes -> flushBufferedBatchLocked MUST evict sub-a's stale Turn 0 and keep waiting for sub-a Turn 1!
  env.agents.set("rev-a", {
    id: "rev-a",
    workspaceId: "wks_q",
    parentAgentId: "coord-q",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-q",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "rev-grp-1",
    },
  });
  env.agents.set("rev-b", {
    id: "rev-b",
    workspaceId: "wks_q",
    parentAgentId: "coord-q",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #2",
    status: "running",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-q",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "rev-grp-1",
    },
  });
  env.timelines.set("rev-a", [
    {
      turnId: "rev-a-t0",
      item: {
        type: "assistant_message",
        text: "STALE_TURN_0_RESULT_SHOULD_BE_EVICTED",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-a",
        workspaceId: "wks_q",
        parentAgentId: "coord-q",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "rev-a-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(
    resultMessages().length,
    1,
    "rev-a Turn 0 buffered while rev-b runs",
  );

  // User answers question on rev-a via UI -> rev-a starts Turn 1!
  manager.onTurnStarted("rev-a");
  env.agents.get("rev-a")!.status = "running";
  env.agents.get("rev-a")!.activeTurn = { turnId: "rev-a-t1" };

  // Now rev-b finishes cleanly -> rev-a stale Turn 0 evicted, rev-b stays buffered waiting for rev-a Turn 1!
  env.agents.get("rev-b")!.status = "idle";
  env.timelines.set("rev-b", [
    {
      turnId: "rev-b-t0",
      item: {
        type: "assistant_message",
        text: "Verdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-b",
        workspaceId: "wks_q",
        parentAgentId: "coord-q",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "rev-b-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(
    resultMessages().length,
    1,
    "rev-b must keep waiting after evicting rev-a's obsolete Turn 0",
  );

  // Now rev-a Turn 1 completes -> both rev-b and rev-a Turn 1 flush together with ZERO stale Turn 0!
  env.agents.get("rev-a")!.status = "idle";
  env.agents.get("rev-a")!.activeTurn = null;
  env.timelines.set("rev-a", [
    {
      turnId: "rev-a-t1",
      item: {
        type: "assistant_message",
        text: "FRESH_TURN_1_APPROVE\nVerdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-a",
        workspaceId: "wks_q",
        parentAgentId: "coord-q",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "rev-a-t1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(resultMessages().length, 2);
  assert.match(resultMessages()[1].text, /\[Team Parallel Results\]/);
  assert.match(resultMessages()[1].text, /FRESH_TURN_1_APPROVE/);
  assert.doesNotMatch(
    resultMessages()[1].text,
    /STALE_TURN_0_RESULT_SHOULD_BE_EVICTED/,
  );

  // 5. Parallel group with `paseo_team_answer` deny (async question dismissed without new turn):
  //    waiting sibling MUST flush cleanly instead of hanging until timeout!
  env.agents.set("dev-deny-a", {
    id: "dev-deny-a",
    workspaceId: "wks_q",
    parentAgentId: "coord-q",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer A",
    status: "running",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-q",
      [TEAM_ROLE_LABEL_KEY]: "developer",
      [TEAM_GROUP_LABEL_KEY]: "dev-deny-grp",
    },
  });
  env.agents.set("dev-deny-b", {
    id: "dev-deny-b",
    workspaceId: "wks_q",
    parentAgentId: "coord-q",
    provider: "claude",
    cwd: env.cwd,
    title: "Developer B",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-q",
      [TEAM_ROLE_LABEL_KEY]: "developer",
      [TEAM_GROUP_LABEL_KEY]: "dev-deny-grp",
    },
  });
  env.timelines.set("dev-deny-b", [
    {
      turnId: "dev-deny-b-t0",
      item: { type: "assistant_message", text: "Module B finished." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-deny-b",
        workspaceId: "wks_q",
        parentAgentId: "coord-q",
        provider: "claude",
        cwd: env.cwd,
        title: "Developer B",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "dev-deny-b-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(
    resultMessages().length,
    2,
    "dev-deny-b buffered waiting on dev-deny-a",
  );

  // dev-deny-a raises async question and Turn 0 ends (suppressed), then coordinator denies question
  env.agents.get("dev-deny-a")!.status = "idle";
  env.agents.get("dev-deny-a")!.pendingPermissions = [
    { id: "q-deny-1", kind: "question", name: "request_user_input_async" },
  ];
  env.timelines.set("dev-deny-a", [
    {
      turnId: "dev-deny-a-t0",
      item: { type: "assistant_message", text: "BLOCKED waiting on q-deny-1" },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-deny-a",
        workspaceId: "wks_q",
        parentAgentId: "coord-q",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer A",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "dev-deny-a-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(resultMessages().length, 2);
  assert.match(env.sentMessages.at(-1)!.text, /\[Team Subagent Question\]/);

  // Question dismissed -> dev-deny-a stays idle with no pending permissions ->
  // deferred Turn 0 joins dev-deny-b and flushes cleanly in one parallel batch!
  env.agents.get("dev-deny-a")!.pendingPermissions = [];
  await manager.onSubagentQuestionResolvedLocked({
    paseo: env.paseo,
    coordinatorId: "coord-q",
    subagentId: "dev-deny-a",
    behavior: "deny",
    subagentSnapshot: { status: "idle", pendingPermissions: [] },
  });
  assert.equal(resultMessages().length, 3);
  assert.match(resultMessages()[2].text, /\[Team Parallel Results\]/);
  assert.match(resultMessages()[2].text, /Module B finished/);
  assert.match(resultMessages()[2].text, /BLOCKED waiting on q-deny-1/);

  // Idempotent duplicate permission.after fire produces ZERO extra messages
  const countBeforeDup = env.sentMessages.length;
  await manager.onPermissionResolved(
    {
      agent: {
        id: "dev-deny-a",
        workspaceId: "wks_q",
        parentAgentId: "coord-q",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer A",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      requestId: "q-deny-1",
      resolution: { behavior: "deny" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, countBeforeDup);
});

test("B1/B2/B3/B4: UI deny delivers deferred Turn 0, pending question blocks ALL APPROVED, lock-entry seq catches overtaken turns, and pendingDeliveries strips restarted members", async (t) => {
  const env = createFailoverEnv(t);
  let nowMs = Date.parse("2026-12-26T01:00:00.000Z");
  const manager = new CoordinatorFailoverManager({
    now: () => nowMs,
    parallelWaitTimeoutMs: 50,
    deliveryRetryBaseMs: 20,
  });
  t.after(() => manager.dispose());

  env.agents.set("coord-r2", {
    id: "coord-r2",
    workspaceId: "wks_r2",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "R2 Audit",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });

  // --- B1: Single subagent UI deny delivers staged Turn 0 instead of dropping forever ---
  env.agents.set("solo-deny", {
    id: "solo-deny",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "codex",
    cwd: env.cwd,
    title: "DevOps (solo)",
    status: "idle",
    pendingPermissions: [
      { id: "q-ui-1", kind: "question", name: "request_user_input_async" },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-r2",
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
  });
  env.timelines.set("solo-deny", [
    {
      turnId: "solo-t0",
      item: {
        type: "assistant_message",
        text: "Turn 0 findings before question.",
      },
    },
  ]);
  const soloHookAgent = {
    id: "solo-deny",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "codex",
    cwd: env.cwd,
    title: "DevOps (solo)",
    background: false,
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  const resultMessages = () =>
    env.sentMessages.filter(
      (m) => !m.text.includes("[Team Subagent Question]"),
    );
  await manager.onTurnEnded(
    { agent: soloHookAgent, turnId: "solo-t0", outcome: { kind: "completed" } },
    env.paseo,
  );
  assert.equal(resultMessages().length, 0, "staged while question pending");
  assert.equal(
    env.sentMessages.length,
    1,
    "unnotified question self-heals to coordinator",
  );
  assert.match(env.sentMessages[0].text, /\[Team Subagent Question\]/);

  // User clicks Deny in UI -> permission card disappears, agent stays idle -> permission.after delivers Turn 0!
  env.agents.get("solo-deny")!.pendingPermissions = [];
  await manager.onPermissionResolved(
    {
      agent: soloHookAgent,
      requestId: "q-ui-1",
      resolution: { behavior: "deny" },
    },
    env.paseo,
  );
  assert.equal(resultMessages().length, 1);
  assert.match(resultMessages()[0].text, /Turn 0 findings before question/);

  // --- B2: Idle peer with pending question counts as incomplete (no premature ALL APPROVED) ---
  env.agents.set("rev-q-wait", {
    id: "rev-q-wait",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    pendingPermissions: [
      { id: "q-rev-1", kind: "question", name: "request_user_input_async" },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-r2",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "rev-b2",
    },
  });
  env.agents.set("rev-ok-done", {
    id: "rev-ok-done",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #2",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-r2",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "rev-b2",
    },
  });
  env.timelines.set("rev-ok-done", [
    {
      turnId: "rev-ok-t0",
      item: {
        type: "assistant_message",
        text: "Verdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-ok-done",
        workspaceId: "wks_r2",
        parentAgentId: "coord-r2",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "rev-ok-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(
    resultMessages().length,
    1,
    "rev-ok-done must hold while rev-q-wait has pending question",
  );

  // Even after timeout flush, rev-q-wait is reported still in progress and ALL APPROVED is forbidden!
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(resultMessages().length, 2);
  assert.doesNotMatch(resultMessages()[1].text, /ALL APPROVED/);
  assert.doesNotMatch(
    resultMessages()[1].text,
    /All reviewers for this round have reported/,
  );
  assert.match(resultMessages()[1].text, /`rev-q-wait`/);
  env.agents.get("rev-q-wait")!.pendingPermissions = [];

  // --- B3: Stale Turn 0 waiting on tree lock is rejected when Turn 1 already started & completed ---
  env.agents.set("sub-race", {
    id: "sub-race",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (race)",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-r2",
      [TEAM_ROLE_LABEL_KEY]: "developer",
      [TEAM_GROUP_LABEL_KEY]: "solo-race",
    },
  });
  const raceAgent = {
    id: "sub-race",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (race)",
    background: false,
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  let releaseLock!: () => void;
  const lockBlocker = manager.runInCoordinatorLock(
    env.paseo,
    { id: "coord-r2" },
    () =>
      new Promise<void>((resolve) => {
        releaseLock = resolve;
      }),
  );
  // Wait a microtask so lockBlocker actually holds treeLock
  await new Promise((r) => setTimeout(r, 5));

  manager.onTurnStarted("sub-race", "race-t0");
  env.timelines.set("sub-race", [
    {
      turnId: "race-t0",
      item: { type: "assistant_message", text: "STALE_RACE_T0" },
    },
    {
      turnId: "race-t1",
      item: { type: "assistant_message", text: "FRESH_RACE_T1" },
    },
  ]);
  const t0Promise = manager.onTurnEnded(
    { agent: raceAgent, turnId: "race-t0", outcome: { kind: "completed" } },
    env.paseo,
  );
  // While t0 is blocked waiting for treeLock, Turn 1 starts & ends!
  manager.onTurnStarted("sub-race", "race-t1");
  const t1Promise = manager.onTurnEnded(
    { agent: raceAgent, turnId: "race-t1", outcome: { kind: "completed" } },
    env.paseo,
  );
  releaseLock();
  await Promise.all([lockBlocker, t0Promise, t1Promise]);

  assert.equal(resultMessages().length, 3);
  assert.match(resultMessages()[2].text, /FRESH_RACE_T1/);
  assert.doesNotMatch(resultMessages()[2].text, /STALE_RACE_T0/);

  // --- B4: pendingDeliveries strips restarted member and rebuilds prompt on retry ---
  let failCoordSend = true;
  const basePaseoB4 = env.paseo as unknown as {
    agents: {
      ref(id: string): {
        send(text: string, opts?: Record<string, unknown>): Promise<unknown>;
      };
    };
  };
  const flakyPaseo = {
    ...basePaseoB4,
    agents: {
      ...basePaseoB4.agents,
      ref(id: string) {
        const inner = basePaseoB4.agents.ref(id);
        return {
          ...inner,
          async send(text: string, opts?: Record<string, unknown>) {
            if (id === "coord-r2" && failCoordSend) {
              throw new Error("transient daemon disconnect");
            }
            return inner.send(text, opts);
          },
        };
      },
    },
  } as never;
  env.agents.set("b4-a", {
    id: "b4-a",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-r2",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "b4-grp",
    },
  });
  env.agents.set("b4-b", {
    id: "b4-b",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #2",
    status: "running",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-r2",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "b4-grp",
    },
  });
  env.timelines.set("b4-a", [
    {
      turnId: "b4a-t0",
      item: { type: "assistant_message", text: "B4_A_STALE_T0" },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "b4-a",
        workspaceId: "wks_r2",
        parentAgentId: "coord-r2",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "b4a-t0",
      outcome: { kind: "completed" },
    },
    flakyPaseo as never,
  );
  env.agents.get("b4-b")!.status = "idle";
  env.timelines.set("b4-b", [
    {
      turnId: "b4b-t0",
      item: { type: "assistant_message", text: "B4_B_VALID_T0" },
    },
  ]);
  // Merge flush tries to deliver [b4-a, b4-b], fails transiently -> queued in pendingDeliveries!
  await manager.onTurnEnded(
    {
      agent: {
        id: "b4-b",
        workspaceId: "wks_r2",
        parentAgentId: "coord-r2",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "b4b-t0",
      outcome: { kind: "completed" },
    },
    flakyPaseo as never,
  );
  assert.equal(
    resultMessages().length,
    3,
    "delivery failed and queued for retry",
  );

  // Before retry executes, b4-a starts Turn 1!
  // Under Invariant A-5 Step 3, because b4-a is now a healthy running peer in
  // the same `complete` group, b4-b is returned to bufferedBatches instead of
  // flushing prematurely; once b4-a finishes Turn 1, BOTH arrive together with
  // ZERO stale B4_A_STALE_T0!
  manager.onTurnStarted("b4-a", "b4a-t1");
  env.agents.get("b4-a")!.status = "running";
  failCoordSend = false;
  await manager.flushPendingDeliveries(flakyPaseo as never);
  assert.equal(
    resultMessages().length,
    3,
    "b4-b returns to bufferedBatches to wait for b4-a Turn 1",
  );

  env.agents.get("b4-a")!.status = "idle";
  env.timelines.set("b4-a", [
    {
      turnId: "b4a-t1",
      item: { type: "assistant_message", text: "B4_A_FRESH_T1" },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "b4-a",
        workspaceId: "wks_r2",
        parentAgentId: "coord-r2",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "b4a-t1",
      outcome: { kind: "completed" },
    },
    flakyPaseo as never,
  );
  assert.equal(resultMessages().length, 4);
  assert.match(resultMessages()[3].text, /B4_B_VALID_T0/);
  assert.match(resultMessages()[3].text, /B4_A_FRESH_T1/);
  assert.doesNotMatch(resultMessages()[3].text, /B4_A_STALE_T0/);

  // Also verify pre-eviction via tracked question `allow` rebuilds rec.prompt before retry!
  failCoordSend = true;
  env.agents.set("b4-c", {
    id: "b4-c",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-r2",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "b4-grp-2",
    },
  });
  env.agents.set("b4-d", {
    id: "b4-d",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #2",
    status: "running",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-r2",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "b4-grp-2",
    },
  });
  env.timelines.set("b4-c", [
    {
      turnId: "b4c-t0",
      item: { type: "assistant_message", text: "B4_C_EVICTED_ON_ALLOW" },
    },
  ]);
  const b4cAgent = {
    id: "b4-c",
    workspaceId: "wks_r2",
    parentAgentId: "coord-r2",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    background: false,
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
  };
  await manager.onTurnEnded(
    { agent: b4cAgent, turnId: "b4c-t0", outcome: { kind: "completed" } },
    flakyPaseo as never,
  );
  env.agents.get("b4-d")!.status = "idle";
  env.timelines.set("b4-d", [
    {
      turnId: "b4d-t0",
      item: { type: "assistant_message", text: "B4_D_SURVIVOR" },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "b4-d",
        workspaceId: "wks_r2",
        parentAgentId: "coord-r2",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "b4d-t0",
      outcome: { kind: "completed" },
    },
    flakyPaseo as never,
  );
  assert.equal(resultMessages().length, 4);

  // Tracked interactive question allow evicts b4-c from pendingDeliveries before retry runs
  manager.trackInteractivePermission({
    agentId: "b4-c",
    requestId: "q-b4c",
    kind: "question",
  });
  await manager.onPermissionResolved(
    {
      agent: b4cAgent,
      requestId: "q-b4c",
      resolution: { behavior: "allow" },
    },
    flakyPaseo as never,
  );
  failCoordSend = false;
  await manager.flushPendingDeliveries(flakyPaseo as never);
  assert.equal(resultMessages().length, 5);
  assert.match(resultMessages()[4].text, /B4_D_SURVIVOR/);
  assert.doesNotMatch(resultMessages()[4].text, /B4_C_EVICTED_ON_ALLOW/);
});

test("B7/B8/A1/A2/A3: disk-save failure delivers full text, 120-blocker index stays capped, redaction is ReDoS-safe, snapshot title fallback works, and LRU refreshes on same hash", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-r2-extras-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // --- B7: saveFullSubagentReport failure falls back to full redacted inline text ---
  const blockingFileAsConfigDir = path.join(dir, "not-a-directory");
  // Create a regular file at configDir so mkdirSync(reportsDir) fails cleanly
  const { writeFileSync } = await import("node:fs");
  writeFileSync(blockingFileAsConfigDir, "occupied");
  const longText = `Detailed findings with Bearer eyJhbGciOiJIUzI1NiJ9.secret99999999\n${"Important detail line.\n".repeat(750)}`;
  assert.ok(longText.length > 14_000);
  const saveFailRes = formatSubagentDeliverySummary({
    agentId: "dev-fail-save",
    turnKey: "t-save-fail",
    rawText: longText,
    configDir: blockingFileAsConfigDir,
  });
  assert.equal(saveFailRes.reportPath, undefined);
  assert.match(saveFailRes.summary, /^\[Report Save Failed\]/);
  assert.ok(
    saveFailRes.summary.length > 14_000,
    "full reply must be preserved inline when disk save fails",
  );
  assert.doesNotMatch(saveFailRes.summary, /secret99999999/);

  // --- A1: 120 blocking items stay hard-capped inside compact Thin Manifest ---
  const manyBlockers = [
    "# Massive Audit",
    "",
    "## Blocking",
    ...Array.from(
      { length: 120 },
      (_, i) =>
        `- blocking: src/mod-${i}.ts:${i + 10} defect description number ${i} causing state mismatch`,
    ),
    "",
    "Long appendix. ".repeat(1_200),
    "",
    "Verdict: REQUEST_CHANGES | Blocking: 120",
  ].join("\n");
  const capped = formatSubagentDeliverySummary({
    agentId: "rev-120",
    turnKey: "t-120",
    rawText: manyBlockers,
    configDir: dir,
  });
  assert.ok(capped.reportPath && existsSync(capped.reportPath));
  assert.match(capped.summary, /\[Blocking Index \(120\)\]/);
  assert.match(capped.summary, /\+\d+ more blocking items; read full report/);
  assert.ok(
    capped.summary.length < 2_200,
    `120-blocker Thin Manifest must stay hard-capped, got ${capped.summary.length}`,
  );

  // --- B8: dual-channel redaction + ReDoS linear-time guarantee ---
  const dirtyCmd = [
    "export db_password=lowerpass123; mycli --token tok_space_1 --api-key \"quoted_key_2\" --password 'single_pw_3'",
    "sshpass -p ssh_secret_4 ssh ops@host",
    "curl -u alice:curl_pass_5 https://host/api",
    '{"password":"json_pw_6","token":"json_tok_7","apiKey":"json_ak_8","secret":"json_sec_9"}',
    "redis://:empty_user_redis_pw_10@127.0.0.1:6379/0",
  ].join("\n");
  // Channel 2 redacts every CLI/env/JSON/URL secret
  const scrubbedCmd = redactPermissionCommand(dirtyCmd);
  for (const leaked of [
    "lowerpass123",
    "tok_space_1",
    "quoted_key_2",
    "single_pw_3",
    "ssh_secret_4",
    "curl_pass_5",
    "json_pw_6",
    "json_tok_7",
    "json_ak_8",
    "json_sec_9",
    "empty_user_redis_pw_10",
  ]) {
    assert.ok(
      !scrubbedCmd.includes(leaked),
      `expected Channel 2 to redact secret ${leaked}`,
    );
  }
  assert.match(scrubbedCmd, /redis:\/\/:\[REDACTED\]@127\.0\.0\.1:6379\/0/);
  // Channel 1 redacts empty-user URLs and ALL-UPPERCASE .env assignments without corrupting code
  assert.match(
    redactSensitiveText("redis://:empty_user_redis_pw_10@127.0.0.1:6379/0"),
    /redis:\/\/:\[REDACTED\]@127\.0\.0\.1:6379\/0/,
  );

  const t0 = performance.now();
  redactSensitiveText("a".repeat(100_000));
  redactSensitiveText("a://".repeat(25_000));
  redactPermissionCommand("a".repeat(50_000));
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 150,
    `redaction must run in linear time without ReDoS, took ${elapsedMs.toFixed(1)}ms`,
  );

  // --- A3: DeliveryOutboxStore refreshes LRU order on same-hash setLastSeenRoster ---
  let fakeNow = Date.parse("2026-12-26T00:00:00.000Z");
  const outbox = new DeliveryOutboxStore({
    configDir: path.join(dir, "lru"),
    now: () => fakeNow,
  });
  const baseRoles = {
    developer: "codex/dev",
    devops: "codex/dev",
    expert: "claude/exp",
    planReviewers: ["claude/rev"],
    codeReviewers: ["claude/rev"],
  };
  outbox.setLastSeenRoster("coord-active", {
    hash: "h-active",
    teamName: "Standard",
    roles: baseRoles,
    updatedAt: new Date(fakeNow).toISOString(),
  });
  for (let i = 0; i < 199; i += 1) {
    fakeNow += 1_000;
    outbox.setLastSeenRoster(`coord-other-${i}`, {
      hash: `h-${i}`,
      teamName: "Standard",
      roles: baseRoles,
      updatedAt: new Date(fakeNow).toISOString(),
    });
  }
  // Touch coord-active with SAME hash -> refreshes its LRU position & updatedAt
  fakeNow += 5_000;
  const refreshedIso = new Date(fakeNow).toISOString();
  outbox.setLastSeenRoster("coord-active", {
    hash: "h-active",
    teamName: "Standard",
    roles: baseRoles,
    updatedAt: refreshedIso,
  });
  // Insert 5 more coordinators -> evicts coord-other-0..4, NOT coord-active!
  for (let i = 200; i < 205; i += 1) {
    fakeNow += 1_000;
    outbox.setLastSeenRoster(`coord-other-${i}`, {
      hash: `h-${i}`,
      teamName: "Standard",
      roles: baseRoles,
      updatedAt: new Date(fakeNow).toISOString(),
    });
  }
  assert.equal(
    outbox.getLastSeenRoster("coord-active")?.updatedAt,
    refreshedIso,
  );
  assert.equal(outbox.getLastSeenRoster("coord-other-0"), undefined);

  // --- A2: Empty title in BOTH event.agent.title and liveMap falls back to detail snapshot title ---
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());
  env.agents.set("coord-a2", {
    id: "coord-a2",
    workspaceId: "wks_a2",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "A2 test",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  // Listed entry has empty title, while detail refresh snapshot has full title!
  env.agents.set("dev-a2", {
    id: "dev-a2",
    workspaceId: "wks_a2",
    parentAgentId: "coord-a2",
    provider: "codex",
    cwd: env.cwd,
    title: "",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-a2",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("dev-a2", [
    { turnId: "a2-1", item: { type: "assistant_message", text: "Done." } },
  ]);
  const basePaseoA2 = env.paseo as unknown as {
    agents: {
      ref(id: string): {
        refresh(): Promise<{ agent?: Record<string, unknown> } | null>;
      };
    };
  };
  const a2Paseo = {
    ...basePaseoA2,
    agents: {
      ...basePaseoA2.agents,
      ref(id: string) {
        const inner = basePaseoA2.agents.ref(id);
        return {
          ...inner,
          async refresh() {
            const res = await inner.refresh();
            if (id === "dev-a2" && res?.agent) {
              return {
                agent: { ...res.agent, title: "Developer (detail-snapshot)" },
              };
            }
            return res;
          },
        };
      },
    },
  } as never;
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-a2",
        workspaceId: "wks_a2",
        parentAgentId: "coord-a2",
        provider: "codex",
        cwd: env.cwd,
        title: "",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "a2-1",
      outcome: { kind: "completed" },
    },
    a2Paseo as never,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.match(
    env.sentMessages[0].text,
    /\(developer · Developer \(detail-snapshot\)\)/,
  );
});

test("B5: callback to busy coordinator prepends [Team Roster Updated] and immediately syncs baseline smoothly", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  const presetA = {
    developer: { model: "antigravity/gemini-4-neon" },
    expert: { model: "claude/claude-opus-5-5" },
    codeReviewers: [
      { model: "claude/claude-opus-5-5" },
      { model: "antigravity/gemini-4-neon" },
    ],
    separatePlanReviewers: false,
    planReviewers: [
      { model: "claude/claude-opus-5-5" },
      { model: "antigravity/gemini-4-neon" },
    ],
  };
  const presetB = {
    developer: { model: "codex/gpt-6.2-astra" },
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
  };
  saveConfig({
    schemaVersion: 5,
    default: "PresetA",
    projects: {},
    teams: { PresetA: presetA, PresetB: presetB },
  });

  env.agents.set("coord-busy", {
    id: "coord-busy",
    workspaceId: "wks_b",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Busy coord",
    status: "running",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  manager.recordSeenRoster(
    "coord-busy",
    computeRosterSnapshot({ teamName: "PresetA", preset: presetA }),
  );

  // Switch default to PresetB while coord-busy is mid-turn
  saveConfig({
    schemaVersion: 5,
    default: "PresetB",
    projects: {},
    teams: { PresetA: presetA, PresetB: presetB },
  });

  env.agents.set("dev-cb", {
    id: "dev-cb",
    workspaceId: "wks_b",
    parentAgentId: "coord-busy",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-busy",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("dev-cb", [
    { turnId: "cb-1", item: { type: "assistant_message", text: "Done." } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-cb",
        workspaceId: "wks_b",
        parentAgentId: "coord-busy",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "cb-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.match(env.sentMessages[0].text, /^\[Team Roster Updated\]/);
  // Baseline immediately syncs to PresetB once the update notice is delivered.
  assert.equal(manager.getLastSeenRoster("coord-busy")?.teamName, "PresetB");
});

test("peekLiveAgentMap reuse skips redundant agents.list during subagent completion", async (t) => {
  const env = createFailoverEnv(t);
  let listCalls = 0;
  const rawPaseo = env.paseo as unknown as {
    agents: { list(): Promise<unknown> } & Record<string, unknown>;
  } & Record<string, unknown>;
  const countedPaseo = {
    ...rawPaseo,
    agents: {
      ...rawPaseo.agents,
      async list() {
        listCalls += 1;
        return rawPaseo.agents.list();
      },
    },
  } as never;

  env.agents.set("coord-warm", {
    id: "coord-warm",
    workspaceId: "wks_w",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Warm Coord",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.agents.set("dev-warm", {
    id: "dev-warm",
    workspaceId: "wks_w",
    parentAgentId: "coord-warm",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-warm",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("dev-warm", [
    {
      turnId: "warm-t1",
      item: { type: "assistant_message", text: "Warm result done." },
    },
  ]);

  const warmMap = new Map([
    [
      "coord-warm",
      {
        id: "coord-warm",
        workspaceId: "wks_w",
        parentId: null,
        provider: "claude",
        cwd: env.cwd,
        title: "Warm Coord",
        status: "idle",
        rawStatus: "idle",
        hasActiveTurn: false,
        hasPendingInteraction: false,
        pendingInteractiveIds: [],
        labels: {},
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
    ],
    [
      "dev-warm",
      {
        id: "dev-warm",
        workspaceId: "wks_w",
        parentId: "coord-warm",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer",
        status: "idle",
        rawStatus: "idle",
        hasActiveTurn: false,
        hasPendingInteraction: false,
        pendingInteractiveIds: [],
        labels: {
          "paseo.parent-agent-id": "coord-warm",
          [TEAM_ROLE_LABEL_KEY]: "developer",
        },
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
    ],
  ]);

  const manager = new CoordinatorFailoverManager({
    peekLiveAgentMap: () => warmMap as never,
  });
  t.after(() => manager.dispose());

  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-warm",
        workspaceId: "wks_w",
        parentAgentId: "coord-warm",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "warm-t1",
      outcome: { kind: "completed" },
    },
    countedPaseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.match(env.sentMessages[0].text, /Warm result done\./);
  assert.equal(
    listCalls,
    1,
    "warm peekLiveAgentMap should leave only the single authoritative pre-send gate agents.list call",
  );

  // Lagging warm cache still reporting child as running MUST fall back to
  // authoritative fetch instead of falsely dropping the completed turn.
  const laggingWarm = warmMap.get("dev-warm")!;
  laggingWarm.status = "running";
  laggingWarm.rawStatus = "running";
  laggingWarm.hasActiveTurn = true;
  env.timelines.set("dev-warm", [
    {
      turnId: "warm-t2",
      item: {
        type: "assistant_message",
        text: "Lagging cache still delivered.",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-warm",
        workspaceId: "wks_w",
        parentAgentId: "coord-warm",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "warm-t2",
      outcome: { kind: "completed" },
    },
    countedPaseo,
  );
  assert.equal(env.sentMessages.length, 2);
  assert.match(env.sentMessages[1].text, /Lagging cache still delivered\./);
  assert.equal(
    listCalls,
    3,
    "lagging running warm cache should fall back to authoritative entry list + pre-send gate",
  );
});

test("parallel batch delivery uses 9,000-char member threshold while standalone uses 10,000-char threshold and expert uses 6,000-char threshold", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  env.agents.set("coord-bi", {
    id: "coord-bi",
    workspaceId: "wks_bi",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Bimodal test",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });

  // ~9,500-char reply: <= 10,000 (standalone inline), > 9,000 (parallel Thin Manifest)
  const mediumBody = [
    "# 详细审查报告",
    "",
    "核心结论：整体逻辑正确。",
    "",
    "## 一、代码分析",
    "分析说明。".repeat(1_890),
    "",
    "Verdict: APPROVE | Blocking: 0",
  ].join("\n");
  assert.ok(mediumBody.length > 9_000 && mediumBody.length < 10_000);

  // 1. Standalone reviewer -> full verbatim inline (NO Report Manifest!)
  env.agents.set("rev-solo", {
    id: "rev-solo",
    workspaceId: "wks_bi",
    parentAgentId: "coord-bi",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-bi",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "solo-grp",
    },
  });
  env.timelines.set("rev-solo", [
    { turnId: "solo-1", item: { type: "assistant_message", text: mediumBody } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-solo",
        workspaceId: "wks_bi",
        parentAgentId: "coord-bi",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "solo-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.doesNotMatch(env.sentMessages[0].text, /\[Report Manifest\]/);
  assert.ok(env.sentMessages[0].text.includes(mediumBody));

  // 2. Parallel 2-reviewer group -> same 10,500-char reply uses 9,000-char budget -> Thin Manifest!
  env.agents.set("rev-p1", {
    id: "rev-p1",
    workspaceId: "wks_bi",
    parentAgentId: "coord-bi",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-bi",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "par-grp",
    },
  });
  env.agents.set("rev-p2", {
    id: "rev-p2",
    workspaceId: "wks_bi",
    parentAgentId: "coord-bi",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #2",
    status: "running",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-bi",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "par-grp",
    },
  });
  env.timelines.set("rev-p1", [
    { turnId: "p1-1", item: { type: "assistant_message", text: mediumBody } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-p1",
        workspaceId: "wks_bi",
        parentAgentId: "coord-bi",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "p1-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  env.agents.get("rev-p2")!.status = "idle";
  env.timelines.set("rev-p2", [
    {
      turnId: "p2-1",
      item: {
        type: "assistant_message",
        text: "Looks good.\nVerdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-p2",
        workspaceId: "wks_bi",
        parentAgentId: "coord-bi",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "p2-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);
  assert.match(env.sentMessages[1].text, /\[Team Parallel Results\]/);
  assert.match(env.sentMessages[1].text, /\[Report Manifest\]/);
  assert.match(env.sentMessages[1].text, /- ## 一、代码分析 \(L5-L8\)/);

  // 3. Standalone expert (~7,000-char spec, > 6,000 expert threshold) spills to Thin Manifest
  const expertBody = [
    "# 架构设计方案",
    "",
    "核心决策：复用既有状态机。",
    "",
    "## 一、模块边界",
    "架构细节。".repeat(1_400),
  ].join("\n");
  assert.ok(expertBody.length > 6_000 && expertBody.length < 9_000);
  env.agents.set("exp-solo", {
    id: "exp-solo",
    workspaceId: "wks_bi",
    parentAgentId: "coord-bi",
    provider: "antigravity",
    cwd: env.cwd,
    title: "Expert Design",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-bi",
      [TEAM_ROLE_LABEL_KEY]: "expert",
    },
  });
  env.timelines.set("exp-solo", [
    { turnId: "exp-1", item: { type: "assistant_message", text: expertBody } },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "exp-solo",
        workspaceId: "wks_bi",
        parentAgentId: "coord-bi",
        provider: "antigravity",
        cwd: env.cwd,
        title: "Expert Design",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "exp-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 3);
  assert.match(env.sentMessages[2].text, /\[Report Manifest\]/);
  assert.match(env.sentMessages[2].text, /- ## 一、模块边界 \(L5-L6\)/);
});

test("resumed subagent with empty event.agent.title falls back to liveMap title for display and role inference", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  env.agents.set("coord-res", {
    id: "coord-res",
    workspaceId: "wks_res",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Resume task",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  // Case 1: explicit role label + empty event.agent.title -> falls back to liveMap title
  env.agents.set("dev-resumed", {
    id: "dev-resumed",
    workspaceId: "wks_res",
    parentAgentId: "coord-res",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (auth-middleware)",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-res",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("dev-resumed", [
    {
      turnId: "res-1",
      item: { type: "assistant_message", text: "Auth middleware updated." },
    },
  ]);

  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-resumed",
        workspaceId: "wks_res",
        parentAgentId: "coord-res",
        provider: "codex",
        cwd: env.cwd,
        title: "",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "res-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.match(
    env.sentMessages[0].text,
    /\(developer · Developer \(auth-middleware\)\)/,
  );
  assert.doesNotMatch(env.sentMessages[0].text, /\(developer · developer\)/);

  // Case 2: missing role label + empty event.agent.title -> inferTeamRole falls back to liveMap title!
  env.agents.set("ops-resumed", {
    id: "ops-resumed",
    workspaceId: "wks_res",
    parentAgentId: "coord-res",
    provider: "codex",
    cwd: env.cwd,
    title: "DevOps: Staging health check",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-res",
    },
  });
  env.timelines.set("ops-resumed", [
    {
      turnId: "res-2",
      item: { type: "assistant_message", text: "Staging healthy." },
    },
  ]);

  await manager.onTurnEnded(
    {
      agent: {
        id: "ops-resumed",
        workspaceId: "wks_res",
        parentAgentId: "coord-res",
        provider: "codex",
        cwd: env.cwd,
        title: "",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "res-2",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);
  assert.match(
    env.sentMessages[1].text,
    /\(devops · DevOps: Staging health check\)/,
  );
});

test("Roster Hash pre-emptive callback sync prepends [Team Roster Updated] once on preset drift and respects pinned overrides", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  const standardPreset = {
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
  };
  const astraPreset = {
    developer: { model: "codex/gpt-6.2-astra" },
    expert: { model: "claude/claude-opus-5-5" },
    codeReviewers: [
      { model: "codex/gpt-6.2-astra" },
      { model: "antigravity/gemini-4-neon" },
    ],
    separatePlanReviewers: false,
    planReviewers: [
      { model: "codex/gpt-6.2-astra" },
      { model: "antigravity/gemini-4-neon" },
    ],
  };

  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: { Standard: standardPreset, Astra63: astraPreset },
  });

  // Unpinned coordinator follows global default; pinned coordinator locks to Standard
  env.agents.set("coord-follow", {
    id: "coord-follow",
    workspaceId: "wks_r",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Follow default",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });
  env.agents.set("coord-pinned", {
    id: "coord-pinned",
    workspaceId: "wks_r",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Pinned preset",
    status: "idle",
    metadata: {
      [TEAM_ENABLED_METADATA_KEY]: true,
      [TEAM_DIRECTIVES_METADATA_KEY]: { teamOverride: "Standard" },
    },
    labels: {},
  });

  const initialSnap = computeRosterSnapshot({
    teamName: "Standard",
    preset: standardPreset,
  });
  manager.recordSeenRoster("coord-follow", initialSnap);
  manager.recordSeenRoster("coord-pinned", initialSnap);

  // Switch global default from Standard -> Astra63
  saveConfig({
    schemaVersion: 5,
    default: "Astra63",
    projects: {},
    teams: { Standard: standardPreset, Astra63: astraPreset },
  });

  // 1. Unpinned coordinator's next callback gets [Team Roster Updated] once
  env.agents.set("dev-f", {
    id: "dev-f",
    workspaceId: "wks_r",
    parentAgentId: "coord-follow",
    provider: "antigravity",
    cwd: env.cwd,
    title: "Developer",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-follow",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("dev-f", [
    {
      turnId: "df-1",
      item: { type: "assistant_message", text: "Part 1 done." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-f",
        workspaceId: "wks_r",
        parentAgentId: "coord-follow",
        provider: "antigravity",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "df-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.match(env.sentMessages[0].text, /^\[Team Roster Updated\]/);
  assert.match(
    env.sentMessages[0].text,
    /Active Preset changed: `Standard` -> `Astra63`/,
  );
  assert.match(env.sentMessages[0].text, /slot=2.*antigravity\/gemini-4-neon/);
  assert.match(env.sentMessages[0].text, /\[Team Subagent Result\]/);

  // 2. Subsequent callback does NOT repeat [Team Roster Updated]
  env.timelines.set("dev-f", [
    {
      turnId: "df-2",
      item: { type: "assistant_message", text: "Part 2 done." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-f",
        workspaceId: "wks_r",
        parentAgentId: "coord-follow",
        provider: "antigravity",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "df-2",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 2);
  assert.doesNotMatch(env.sentMessages[1].text, /\[Team Roster Updated\]/);

  // 3. Pinned coordinator stays locked to Standard (no spurious update on global default switch)
  env.agents.set("dev-p", {
    id: "dev-p",
    workspaceId: "wks_r",
    parentAgentId: "coord-pinned",
    provider: "antigravity",
    cwd: env.cwd,
    title: "Developer",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-pinned",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("dev-p", [
    {
      turnId: "dp-1",
      item: { type: "assistant_message", text: "Pinned done." },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "dev-p",
        workspaceId: "wks_r",
        parentAgentId: "coord-pinned",
        provider: "antigravity",
        cwd: env.cwd,
        title: "Developer",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "dp-1",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 3);
  assert.doesNotMatch(env.sentMessages[2].text, /\[Team Roster Updated\]/);
});

test("Domain A1/A2: deferredTurns persist across restart (UI deny & missed permission.after reconciliation), and buffered/pending turns losslessly demote on late questions", async (t) => {
  const env = createFailoverEnv(t);
  const cfgDir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-domain-a1-"));
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }));

  env.agents.set("coord-a1", {
    id: "coord-a1",
    workspaceId: "wks_a1",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Domain A1/A2",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });

  // --- A1a: Persisted deferredTurn survives manager restart & delivers on UI deny ---
  const m1 = new CoordinatorFailoverManager({ configDir: cfgDir });
  env.agents.set("sub-a1a", {
    id: "sub-a1a",
    workspaceId: "wks_a1",
    parentAgentId: "coord-a1",
    provider: "codex",
    cwd: env.cwd,
    title: "DevOps (restart deny)",
    status: "idle",
    pendingPermissions: [
      { id: "q-a1a", kind: "question", name: "request_user_input_async" },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-a1",
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
  });
  env.timelines.set("sub-a1a", [
    {
      turnId: "a1a-t0",
      item: { type: "assistant_message", text: "A1A_PERSISTED_TURN_0" },
    },
  ]);
  const subMeta = {
    [TEAM_SUBAGENT_METADATA_KEY]: true,
    [TEAM_DISPATCHED_METADATA_KEY]: true,
  };
  const a1aHook = {
    id: "sub-a1a",
    workspaceId: "wks_a1",
    parentAgentId: "coord-a1",
    provider: "codex",
    cwd: env.cwd,
    title: "DevOps (restart deny)",
    background: false,
    metadata: subMeta,
  };
  const resultMessages = () =>
    env.sentMessages.filter(
      (m) => !m.text.includes("[Team Subagent Question]"),
    );
  await m1.onTurnEnded(
    { agent: a1aHook, turnId: "a1a-t0", outcome: { kind: "completed" } },
    env.paseo,
  );
  assert.equal(resultMessages().length, 0);
  assert.equal(env.sentMessages.length, 1);
  assert.match(env.sentMessages[0].text, /\[Team Subagent Question\]/);
  m1.dispose();

  // New manager on same configDir simulates daemon restart / plugin reload
  const m2 = new CoordinatorFailoverManager({ configDir: cfgDir });
  t.after(() => m2.dispose());
  env.agents.get("sub-a1a")!.pendingPermissions = [];
  await m2.onPermissionResolved(
    { agent: a1aHook, requestId: "q-a1a", resolution: { behavior: "deny" } },
    env.paseo,
  );
  assert.equal(resultMessages().length, 1);
  assert.match(resultMessages()[0].text, /A1A_PERSISTED_TURN_0/);

  // --- A1b: Restart misses permission.after while offline -> flushPendingDeliveries auto-reconciles ---
  env.agents.set("sub-a1b", {
    id: "sub-a1b",
    workspaceId: "wks_a1",
    parentAgentId: "coord-a1",
    provider: "codex",
    cwd: env.cwd,
    title: "DevOps (missed hook)",
    status: "idle",
    pendingPermissions: [
      { id: "q-a1b", kind: "question", name: "request_user_input_async" },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-a1",
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
  });
  env.timelines.set("sub-a1b", [
    {
      turnId: "a1b-t0",
      item: { type: "assistant_message", text: "A1B_OFFLINE_RECOVERED_TURN_0" },
    },
  ]);
  await m2.onTurnEnded(
    {
      agent: {
        id: "sub-a1b",
        workspaceId: "wks_a1",
        parentAgentId: "coord-a1",
        provider: "codex",
        cwd: env.cwd,
        title: "DevOps (missed hook)",
        background: false,
        metadata: subMeta,
      },
      turnId: "a1b-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  m2.dispose();

  // While offline, user denied q-a1b (card gone, no new turn)
  env.agents.get("sub-a1b")!.pendingPermissions = [];
  const m3 = new CoordinatorFailoverManager({ configDir: cfgDir });
  t.after(() => m3.dispose());
  await m3.flushPendingDeliveries(env.paseo);
  assert.equal(resultMessages().length, 2);
  assert.match(resultMessages()[1].text, /A1B_OFFLINE_RECOVERED_TURN_0/);

  // --- A2a: Buffered parallel item demotes losslessly to deferredTurns on late question, recovers on deny ---
  env.agents.set("rev-a2a", {
    id: "rev-a2a",
    workspaceId: "wks_a1",
    parentAgentId: "coord-a1",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-a1",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "grp-a2a",
    },
  });
  env.agents.set("rev-a2b", {
    id: "rev-a2b",
    workspaceId: "wks_a1",
    parentAgentId: "coord-a1",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #2",
    status: "running",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-a1",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "grp-a2a",
    },
  });
  env.timelines.set("rev-a2a", [
    {
      turnId: "a2a-t0",
      item: {
        type: "assistant_message",
        text: "A2A_DEMOTED_THEN_RECOVERED\nVerdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  const revA2aHook = {
    id: "rev-a2a",
    workspaceId: "wks_a1",
    parentAgentId: "coord-a1",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    background: false,
    metadata: subMeta,
  };
  await m3.onTurnEnded(
    { agent: revA2aHook, turnId: "a2a-t0", outcome: { kind: "completed" } },
    env.paseo,
  );
  assert.equal(
    resultMessages().length,
    2,
    "rev-a2a buffered while rev-a2b runs",
  );

  // Late question appears on rev-a2a before rev-a2b completes
  env.agents.get("rev-a2a")!.pendingPermissions = [
    { id: "q-a2a-late", kind: "question", name: "request_user_input_async" },
  ];
  env.agents.get("rev-a2b")!.status = "idle";
  env.timelines.set("rev-a2b", [
    {
      turnId: "a2b-t0",
      item: {
        type: "assistant_message",
        text: "A2B_SIBLING_DONE\nVerdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await m3.onTurnEnded(
    {
      agent: {
        id: "rev-a2b",
        workspaceId: "wks_a1",
        parentAgentId: "coord-a1",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: subMeta,
      },
      turnId: "a2b-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  // rev-a2a demoted to deferredTurns (and its late unnotified question self-healed),
  // so rev-a2b stays buffered waiting on rev-a2a!
  assert.equal(resultMessages().length, 2);
  assert.match(env.sentMessages.at(-1)!.text, /q-a2a-late/);

  // User denies q-a2a-late with no new turn -> rev-a2a recovers and merges with rev-a2b!
  env.agents.get("rev-a2a")!.pendingPermissions = [];
  await m3.onPermissionResolved(
    {
      agent: revA2aHook,
      requestId: "q-a2a-late",
      resolution: { behavior: "deny" },
    },
    env.paseo,
  );
  assert.equal(resultMessages().length, 3);
  assert.match(resultMessages()[2].text, /A2A_DEMOTED_THEN_RECOVERED/);
  assert.match(resultMessages()[2].text, /A2B_SIBLING_DONE/);

  // --- A2b: PendingDelivery demotes losslessly on late question, recovers on deny ---
  let failSendA2b = true;
  const basePaseoA2b = env.paseo as unknown as {
    agents: {
      ref(id: string): {
        send(text: string, opts?: Record<string, unknown>): Promise<unknown>;
      };
    };
  };
  const flakyA2bPaseo = {
    ...basePaseoA2b,
    agents: {
      ...basePaseoA2b.agents,
      ref(id: string) {
        const inner = basePaseoA2b.agents.ref(id);
        return {
          ...inner,
          async send(text: string, opts?: Record<string, unknown>) {
            if (id === "coord-a1" && failSendA2b) {
              throw new Error("coord busy transient");
            }
            return inner.send(text, opts);
          },
        };
      },
    },
  } as never;

  env.agents.set("solo-a2b", {
    id: "solo-a2b",
    workspaceId: "wks_a1",
    parentAgentId: "coord-a1",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (A2b)",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-a1",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("solo-a2b", [
    {
      turnId: "solo-a2b-t0",
      item: {
        type: "assistant_message",
        text: "A2B_PENDING_DEMOTED_RECOVERED",
      },
    },
  ]);
  const soloA2bHook = {
    id: "solo-a2b",
    workspaceId: "wks_a1",
    parentAgentId: "coord-a1",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (A2b)",
    background: false,
    metadata: subMeta,
  };
  await m3.onTurnEnded(
    {
      agent: soloA2bHook,
      turnId: "solo-a2b-t0",
      outcome: { kind: "completed" },
    },
    flakyA2bPaseo,
  );
  assert.equal(resultMessages().length, 3);

  // Before retry succeeds, late question appears -> demotes to deferredTurns and notifies question!
  failSendA2b = false;
  env.agents.get("solo-a2b")!.pendingPermissions = [
    { id: "q-solo-a2b", kind: "question", name: "request_user_input_async" },
  ];
  await m3.flushPendingDeliveries(flakyA2bPaseo);
  assert.equal(resultMessages().length, 3, "must demote instead of sending");
  assert.match(env.sentMessages.at(-1)!.text, /q-solo-a2b/);

  // User denies q-solo-a2b -> Turn 0 recovers and delivers!
  env.agents.get("solo-a2b")!.pendingPermissions = [];
  await m3.onPermissionResolved(
    {
      agent: soloA2bHook,
      requestId: "q-solo-a2b",
      resolution: { behavior: "deny" },
    },
    flakyA2bPaseo,
  );
  assert.equal(resultMessages().length, 4);
  assert.match(resultMessages()[3].text, /A2B_PENDING_DEMOTED_RECOVERED/);
});

test("Domain A3/A4/A5/A6/A7: epoch-scoped eviction isolates A1 from late q0/tool/t0, pre-failover fence blocks stale 429, pre-send gate fails closed & refreshes ALL APPROVED, and plan cards defer cleanly", async (t) => {
  const env = createFailoverEnv(t);
  const manager = new CoordinatorFailoverManager({
    parallelWaitTimeoutMs: 60_000,
    deliveryRetryBaseMs: 60_000,
  });
  t.after(() => manager.dispose());

  env.agents.set("coord-ax", {
    id: "coord-ax",
    workspaceId: "wks_ax",
    parentAgentId: null,
    provider: "claude",
    cwd: env.cwd,
    title: "Domain A3-A7",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });

  // --- A3a + A3b: Late q0 allow AND late tool approval never evict completed A1 in bufferedBatches ---
  env.agents.set("sub-a3a", {
    id: "sub-a3a",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "grp-a3",
    },
  });
  env.agents.set("sub-a3b", {
    id: "sub-a3b",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #2",
    status: "running",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "grp-a3",
    },
  });
  const subMeta = {
    [TEAM_SUBAGENT_METADATA_KEY]: true,
    [TEAM_DISPATCHED_METADATA_KEY]: true,
  };
  const a3aHook = {
    id: "sub-a3a",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    background: false,
    metadata: subMeta,
  };

  // A0 starts, tracks q0, gets answered via paseo_team_answer(allow)
  manager.onTurnStarted("sub-a3a", "a3-t0");
  manager.trackInteractivePermission({
    agentId: "sub-a3a",
    requestId: "q0-a3",
    kind: "question",
  });
  await manager.onSubagentQuestionResolvedLocked({
    paseo: env.paseo,
    coordinatorId: "coord-ax",
    subagentId: "sub-a3a",
    requestId: "q0-a3",
    behavior: "allow",
  });

  // A1 starts (epoch 2) and completes into bufferedBatches while sub-a3b runs
  manager.onTurnStarted("sub-a3a", "a3-t1");
  env.timelines.set("sub-a3a", [
    {
      turnId: "a3-t1",
      item: {
        type: "assistant_message",
        text: "A3_FRESH_A1_SURVIVES\nVerdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    { agent: a3aHook, turnId: "a3-t1", outcome: { kind: "completed" } },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 0);

  // Late native permission.after for q0 (allow) AND late ordinary tool approval arrive!
  await manager.onPermissionResolved(
    { agent: a3aHook, requestId: "q0-a3", resolution: { behavior: "allow" } },
    env.paseo,
  );
  await manager.onPermissionResolved(
    {
      agent: a3aHook,
      requestId: "tool-bash-99",
      resolution: { behavior: "allow" },
    },
    env.paseo,
  );

  // --- A4: Late onTurnEnded(A, a3-t0) arrives AFTER a3-t1 is buffered -> MUST NOT evict a3-t1! ---
  await manager.onTurnEnded(
    { agent: a3aHook, turnId: "a3-t0", outcome: { kind: "completed" } },
    env.paseo,
  );

  // Now sub-a3b finishes -> BOTH A1 and sub-a3b MUST deliver intact!
  env.agents.get("sub-a3b")!.status = "idle";
  env.timelines.set("sub-a3b", [
    {
      turnId: "a3b-t0",
      item: {
        type: "assistant_message",
        text: "A3B_PEER_DONE\nVerdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "sub-a3b",
        workspaceId: "wks_ax",
        parentAgentId: "coord-ax",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: subMeta,
      },
      turnId: "a3b-t0",
      outcome: { kind: "completed" },
    },
    env.paseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.match(env.sentMessages[0].text, /A3_FRESH_A1_SURVIVES/);
  assert.match(env.sentMessages[0].text, /A3B_PEER_DONE/);

  // --- A5: Stale 429 failed turn arriving after Turn 1 started MUST NOT trigger failover/cooldown/wait_reset ---
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: {
      Standard: {
        developer: {
          model: "codex/gpt-6.2-astra",
          fallbacks: [{ model: "claude/claude-opus-5-5" }],
        },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    coordinatorFailover: {
      strategy: "handoff_then_wait",
      fallbacks: [{ model: "antigravity/gemini-4-neon" }],
      maxHandoffs: 3,
    },
  });
  env.agents.set("sub-a5", {
    id: "sub-a5",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (A5)",
    status: "running",
    activeTurn: { turnId: "a5-t1" },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  manager.onTurnStarted("sub-a5", "a5-t0");
  manager.onTurnStarted("sub-a5", "a5-t1");
  const createdBeforeA5 = env.createdAgents.length;
  const sentBeforeA5 = env.sentMessages.length;
  await manager.onTurnEnded(
    {
      agent: {
        id: "sub-a5",
        workspaceId: "wks_ax",
        parentAgentId: "coord-ax",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer (A5)",
        background: false,
        metadata: subMeta,
      },
      turnId: "a5-t0",
      outcome: {
        kind: "failed",
        error: { code: "rate_limit_exceeded", message: "HTTP 429 usage limit" },
      },
    },
    env.paseo,
  );
  assert.equal(manager.getProviderCooldowns().size, 0, "no cooldown written");
  assert.equal(env.createdAgents.length, createdBeforeA5, "no backup created");
  assert.equal(manager.getRecoveryState("sub-a5"), null, "no wait_reset armed");
  assert.equal(env.sentMessages.length, sentBeforeA5, "no waiting notice sent");
  // Reset failover off for remaining subtests
  saveConfig({
    schemaVersion: 5,
    default: "Standard",
    projects: {},
    teams: {
      Standard: {
        developer: { model: "codex/gpt-6.2-astra" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    coordinatorFailover: { strategy: "off", fallbacks: [] },
  });

  // --- A6a + A6c: pendingDeliveries rebuilds prompt fresh (forbidding stale ALL APPROVED when peer C
  //                gains a question), and fails closed when agents.list throws ---
  let failListA6 = false;
  let failSendA6 = true;
  const basePaseoA6 = env.paseo as unknown as {
    agents: {
      list(): Promise<unknown>;
      ref(id: string): {
        send(text: string, opts?: Record<string, unknown>): Promise<unknown>;
      };
    };
  };
  const a6Paseo = {
    ...basePaseoA6,
    agents: {
      ...basePaseoA6.agents,
      async list() {
        if (failListA6) throw new Error("daemon list unavailable");
        return basePaseoA6.agents.list();
      },
      ref(id: string) {
        const inner = basePaseoA6.agents.ref(id);
        return {
          ...inner,
          async send(text: string, opts?: Record<string, unknown>) {
            if (id === "coord-ax" && failSendA6) {
              throw new Error("transient coord send drop");
            }
            return inner.send(text, opts);
          },
        };
      },
    },
  } as never;

  // Clear sub-a5 running state so remainingInFlightIds is clean for A6a
  env.agents.get("sub-a5")!.status = "idle";
  delete env.agents.get("sub-a5")!.activeTurn;

  env.agents.set("rev-a6a", {
    id: "rev-a6a",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Code Reviewer #1",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "grp-a6",
    },
  });
  env.agents.set("rev-a6b", {
    id: "rev-a6b",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "claude",
    cwd: env.cwd,
    title: "Code Reviewer #2",
    status: "running",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "grp-a6",
    },
  });
  env.timelines.set("rev-a6a", [
    {
      turnId: "a6a-t0",
      item: {
        type: "assistant_message",
        text: "Verdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-a6a",
        workspaceId: "wks_ax",
        parentAgentId: "coord-ax",
        provider: "codex",
        cwd: env.cwd,
        title: "Code Reviewer #1",
        background: false,
        metadata: subMeta,
      },
      turnId: "a6a-t0",
      outcome: { kind: "completed" },
    },
    a6Paseo,
  );
  env.agents.get("rev-a6b")!.status = "idle";
  env.timelines.set("rev-a6b", [
    {
      turnId: "a6b-t0",
      item: {
        type: "assistant_message",
        text: "Verdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  // Merge into pendingDeliveries (initially ALL APPROVED), fails transiently
  await manager.onTurnEnded(
    {
      agent: {
        id: "rev-a6b",
        workspaceId: "wks_ax",
        parentAgentId: "coord-ax",
        provider: "claude",
        cwd: env.cwd,
        title: "Code Reviewer #2",
        background: false,
        metadata: subMeta,
      },
      turnId: "a6b-t0",
      outcome: { kind: "completed" },
    },
    a6Paseo,
  );
  assert.equal(env.sentMessages.length, 1);

  // A6c: When agents.list throws before retry, MUST Fail-Closed (not send!)
  failSendA6 = false;
  failListA6 = true;
  await manager.flushPendingDeliveries(a6Paseo);
  assert.equal(
    env.sentMessages.length,
    1,
    "Fail-Closed when agents.list fails",
  );

  // A6a: Peer C joins same tree with pending question -> retry MUST rebuild prompt WITHOUT ALL APPROVED!
  failListA6 = false;
  env.agents.set("rev-a6c", {
    id: "rev-a6c",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "antigravity",
    cwd: env.cwd,
    title: "Code Reviewer #3",
    status: "idle",
    pendingPermissions: [
      { id: "q-a6c", kind: "question", name: "request_user_input_async" },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "code-reviewer",
      [TEAM_GROUP_LABEL_KEY]: "grp-a6",
    },
  });
  await manager.flushPendingDeliveries(a6Paseo);
  assert.equal(env.sentMessages.length, 2);
  assert.doesNotMatch(env.sentMessages[1].text, /ALL APPROVED/);
  assert.match(
    env.sentMessages[1].text,
    /Other subagents still running:.*`rev-a6c`/,
  );
  env.agents.get("rev-a6c")!.pendingPermissions = [];

  // --- A6b: Question arrives DURING timeline.refetch -> MUST NOT use pre-refetch liveMap to send! ---
  env.agents.set("sub-a6b", {
    id: "sub-a6b",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (A6b refetch race)",
    status: "idle",
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  const basePaseoRefetch = env.paseo as unknown as {
    agents: {
      ref(id: string): {
        timeline: { refetch(opts?: Record<string, unknown>): Promise<unknown> };
      };
    };
  };
  const refetchRacePaseo = {
    ...basePaseoRefetch,
    agents: {
      ...basePaseoRefetch.agents,
      ref(id: string) {
        const inner = basePaseoRefetch.agents.ref(id);
        return {
          ...inner,
          timeline: {
            ...inner.timeline,
            async refetch(opts?: Record<string, unknown>) {
              if (id === "sub-a6b") {
                // Question card mounts while timeline.refetch is in flight!
                env.agents.get("sub-a6b")!.pendingPermissions = [
                  {
                    id: "q-refetch-race",
                    kind: "question",
                    name: "request_user_input_async",
                  },
                ];
              }
              return inner.timeline.refetch(opts);
            },
          },
        };
      },
    },
  } as never;
  env.timelines.set("sub-a6b", [
    {
      turnId: "a6b-race-t0",
      item: { type: "assistant_message", text: "A6B_DEFERRED_DURING_REFETCH" },
    },
  ]);
  const a6bHook = {
    id: "sub-a6b",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (A6b refetch race)",
    background: false,
    metadata: subMeta,
  };
  const resultMessages = () =>
    env.sentMessages.filter(
      (m) => !m.text.includes("[Team Subagent Question]"),
    );
  await manager.onTurnEnded(
    { agent: a6bHook, turnId: "a6b-race-t0", outcome: { kind: "completed" } },
    refetchRacePaseo,
  );
  assert.equal(
    resultMessages().length,
    2,
    "must defer when question mounted during timeline.refetch",
  );
  assert.match(env.sentMessages.at(-1)!.text, /q-refetch-race/);
  env.agents.get("sub-a6b")!.pendingPermissions = [];
  await manager.onPermissionResolved(
    {
      agent: a6bHook,
      requestId: "q-refetch-race",
      resolution: { behavior: "deny" },
    },
    env.paseo,
  );
  assert.equal(resultMessages().length, 3);
  assert.match(resultMessages()[2].text, /A6B_DEFERRED_DURING_REFETCH/);

  // --- A7: Codex `kind: "plan"` on idle subagent defers (never dropped as running!),
  //         recovers on deny, and invalidates on allow -> Turn 1 ---
  env.agents.set("sub-plan-a7", {
    id: "sub-plan-a7",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (plan card)",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [
      { id: "plan-a7-1", kind: "plan", description: "Approve migration plan" },
    ],
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("sub-plan-a7", [
    {
      turnId: "plan-t0",
      item: { type: "assistant_message", text: "A7_PLAN_TURN_0_PROPOSAL" },
    },
  ]);
  const planHook = {
    id: "sub-plan-a7",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (plan card)",
    background: false,
    metadata: subMeta,
  };
  manager.trackInteractivePermission({
    agentId: "sub-plan-a7",
    requestId: "plan-a7-1",
    kind: "plan",
  });
  await manager.onTurnEnded(
    { agent: planHook, turnId: "plan-t0", outcome: { kind: "completed" } },
    env.paseo,
  );
  assert.equal(resultMessages().length, 3, "deferred while plan card pending");

  // User denies plan-a7-1 with no new turn -> Turn 0 recovers!
  env.agents.get("sub-plan-a7")!.pendingPermissions = [];
  await manager.onPermissionResolved(
    {
      agent: planHook,
      requestId: "plan-a7-1",
      resolution: { behavior: "deny" },
    },
    env.paseo,
  );
  assert.equal(resultMessages().length, 4);
  assert.match(resultMessages()[3].text, /A7_PLAN_TURN_0_PROPOSAL/);

  // Second plan card: user approves (allow) -> Turn 0 invalidated -> Turn 1 delivers!
  manager.onTurnStarted("sub-plan-a7", "plan-t2");
  env.agents.get("sub-plan-a7")!.pendingPermissions = [
    { id: "plan-a7-2", kind: "plan", description: "Approve v2 plan" },
  ];
  env.timelines.set("sub-plan-a7", [
    {
      turnId: "plan-t2",
      item: { type: "assistant_message", text: "A7_PLAN_T2_SUPERSEDED" },
    },
  ]);
  manager.trackInteractivePermission({
    agentId: "sub-plan-a7",
    requestId: "plan-a7-2",
    kind: "plan",
  });
  await manager.onTurnEnded(
    { agent: planHook, turnId: "plan-t2", outcome: { kind: "completed" } },
    env.paseo,
  );
  assert.equal(resultMessages().length, 4);

  env.agents.get("sub-plan-a7")!.pendingPermissions = [];
  await manager.onPermissionResolved(
    {
      agent: planHook,
      requestId: "plan-a7-2",
      resolution: { behavior: "allow" },
    },
    env.paseo,
  );
  manager.onTurnStarted("sub-plan-a7", "plan-t3");
  env.timelines.set("sub-plan-a7", [
    {
      turnId: "plan-t3",
      item: { type: "assistant_message", text: "A7_PLAN_T3_EXECUTED_FINAL" },
    },
  ]);
  await manager.onTurnEnded(
    { agent: planHook, turnId: "plan-t3", outcome: { kind: "completed" } },
    env.paseo,
  );
  assert.equal(resultMessages().length, 5);
  assert.match(resultMessages()[4].text, /A7_PLAN_T3_EXECUTED_FINAL/);
  assert.doesNotMatch(resultMessages()[4].text, /A7_PLAN_T2_SUPERSEDED/);

  // --- A6c (member refresh throw Fail-Closed + zero-await sync final check before send) ---
  let failRefreshMember = true;
  let triggerTurnStartOnSendCheck = false;
  const basePaseoA6c = env.paseo as unknown as {
    agents: {
      list(): Promise<{ entries: Array<{ agent: Record<string, unknown> }> }>;
      ref(id: string): {
        refresh(): Promise<{ agent?: Record<string, unknown> } | null>;
        send(text: string, opts?: Record<string, unknown>): Promise<unknown>;
      };
    };
  };
  const a6cPaseo = {
    ...basePaseoA6c,
    agents: {
      ...basePaseoA6c.agents,
      async list() {
        const res = await basePaseoA6c.agents.list();
        // Omit sub-a6c-missing from list so pre-send gate must call ref("sub-a6c-missing").refresh()
        return {
          entries: res.entries.filter((e) => e.agent.id !== "sub-a6c-missing"),
        };
      },
      ref(id: string) {
        const inner = basePaseoA6c.agents.ref(id);
        return {
          ...inner,
          async refresh() {
            if (id === "sub-a6c-missing" && failRefreshMember) {
              throw new Error("transient member refresh failure");
            }
            if (id === "sub-a6c-sync" && triggerTurnStartOnSendCheck) {
              triggerTurnStartOnSendCheck = false;
              // Simulate a synchronous new turn starting mid-gate!
              manager.onTurnStarted("sub-a6c-sync", "a6c-sync-t1");
              env.agents.get("sub-a6c-sync")!.status = "running";
            }
            return inner.refresh();
          },
        };
      },
    },
  } as never;

  env.agents.set("sub-a6c-missing", {
    id: "sub-a6c-missing",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (A6c missing)",
    status: "idle",
    metadata: subMeta,
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("sub-a6c-missing", [
    {
      turnId: "a6c-m-t0",
      item: { type: "assistant_message", text: "A6C_MEMBER_REFRESH_RECOVERED" },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "sub-a6c-missing",
        workspaceId: "wks_ax",
        parentAgentId: "coord-ax",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer (A6c missing)",
        background: false,
        metadata: subMeta,
      },
      turnId: "a6c-m-t0",
      outcome: { kind: "completed" },
    },
    a6cPaseo,
  );
  // First attempt fails refresh (Fail-Closed!) -> does not send; retry after recovery delivers!
  assert.equal(resultMessages().length, 5);
  failRefreshMember = false;
  await manager.flushPendingDeliveries(a6cPaseo);
  assert.equal(resultMessages().length, 6);
  assert.match(resultMessages()[5].text, /A6C_MEMBER_REFRESH_RECOVERED/);

  // Zero-await sync final check catches turn started right before send!
  env.agents.set("sub-a6c-sync", {
    id: "sub-a6c-sync",
    workspaceId: "wks_ax",
    parentAgentId: "coord-ax",
    provider: "codex",
    cwd: env.cwd,
    title: "Developer (A6c sync)",
    status: "idle",
    metadata: subMeta,
    labels: {
      "paseo.parent-agent-id": "coord-ax",
      [TEAM_ROLE_LABEL_KEY]: "developer",
    },
  });
  env.timelines.set("sub-a6c-sync", [
    {
      turnId: "a6c-sync-t0",
      item: { type: "assistant_message", text: "A6C_SYNC_STALE_T0" },
    },
  ]);
  manager.onTurnStarted("sub-a6c-sync", "a6c-sync-t0");
  triggerTurnStartOnSendCheck = true;
  // Simulate turn starting during post-list check -> stale T0 MUST NOT be sent!
  const baseListSync = basePaseoA6c.agents.list.bind(basePaseoA6c.agents);
  let listCount = 0;
  const syncRacePaseo = {
    ...basePaseoA6c,
    agents: {
      ...basePaseoA6c.agents,
      async list() {
        listCount += 1;
        const res = await baseListSync();
        if (listCount >= 2 && triggerTurnStartOnSendCheck) {
          triggerTurnStartOnSendCheck = false;
          manager.onTurnStarted("sub-a6c-sync", "a6c-sync-t1");
        }
        return res;
      },
    },
  } as never;
  await manager.onTurnEnded(
    {
      agent: {
        id: "sub-a6c-sync",
        workspaceId: "wks_ax",
        parentAgentId: "coord-ax",
        provider: "codex",
        cwd: env.cwd,
        title: "Developer (A6c sync)",
        background: false,
        metadata: subMeta,
      },
      turnId: "a6c-sync-t0",
      outcome: { kind: "completed" },
    },
    syncRacePaseo,
  );
  assert.equal(resultMessages().length, 6, "sync final check aborted stale T0");
});

test("compaction barrier defers single-subagent callbacks and notices during /compact until post-compact reload finishes, then flushes with refresh prefix", async (t) => {
  const env = createFailoverEnv(t);
  saveConfig({
    schemaVersion: 5,
    default: "Default",
    projects: {},
    teams: {
      Default: {
        developer: { model: "antigravity/gemini-4-neon" },
        devops: { model: "antigravity/gemini-4-neon" },
        expert: { model: "antigravity/gemini-4-carbon" },
        codeReviewers: [{ model: "claude/claude-opus-5-6" }],
        planReviewers: [{ model: "claude/claude-opus-5-6" }],
      },
    },
    coordinatorAutoCompactTokens: 300_000,
    coordinatorAutoCompactScope: "antigravity",
  });

  const basePaseo = env.paseo as unknown as {
    agents: { ref: (id: string) => Record<string, unknown> };
  };
  const origRef = basePaseo.agents.ref.bind(basePaseo.agents);
  const reloadedIds: string[] = [];
  const compactPaseo = {
    ...basePaseo,
    agents: {
      ...basePaseo.agents,
      ref(id: string) {
        const base = origRef(id);
        return {
          ...base,
          async reload() {
            reloadedIds.push(id);
            return null;
          },
        };
      },
    },
  } as never;

  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  env.agents.set("coord-bar", {
    id: "coord-bar",
    workspaceId: "wks_bar",
    parentAgentId: null,
    provider: "antigravity",
    model: "gemini-4-neon",
    cwd: env.cwd,
    title: "Coordinator Barrier",
    status: "idle",
    activeTurn: null,
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    lastUsage: {
      outputTokens: 300,
      contextWindowUsedTokens: 350_000,
      contextWindowMaxTokens: 1_048_576,
    },
  });
  env.agents.set("ops-bar", {
    id: "ops-bar",
    workspaceId: "wks_bar",
    parentAgentId: "coord-bar",
    provider: "antigravity",
    model: "gemini-4-neon",
    cwd: env.cwd,
    title: "Prod Inspection",
    status: "running",
    activeTurn: { turnId: "ops-t1" },
    metadata: {
      [TEAM_SUBAGENT_METADATA_KEY]: true,
      [TEAM_DISPATCHED_METADATA_KEY]: true,
    },
    labels: {
      "paseo.parent-agent-id": "coord-bar",
      [TEAM_ROLE_LABEL_KEY]: "devops",
    },
  });

  // 1. Coordinator exceeds threshold -> plugin triggers `/compact`
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-bar",
        workspaceId: "wks_bar",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Coordinator Barrier",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "coord-long",
      outcome: { kind: "completed" },
    },
    compactPaseo,
  );
  assert.equal(env.sentMessages.length, 1);
  assert.equal(env.sentMessages[0].text, "/compact");

  // Simulate `/compact` currently running on the Antigravity coordinator
  env.agents.get("coord-bar")!.status = "running";
  env.agents.get("coord-bar")!.activeTurn = { turnId: "compact-t1" };

  // 2. While `/compact` is running, single devops subagent completes AND a notice arrives
  env.agents.get("ops-bar")!.status = "idle";
  env.agents.get("ops-bar")!.activeTurn = null;
  env.timelines.set("ops-bar", [
    {
      turnId: "ops-t1",
      item: { type: "assistant_message", text: "OPS_RESULT_DURING_COMPACT" },
    },
  ]);
  await manager.onTurnEnded(
    {
      agent: {
        id: "ops-bar",
        workspaceId: "wks_bar",
        parentAgentId: "coord-bar",
        provider: "antigravity",
        cwd: env.cwd,
        title: "Prod Inspection",
        background: false,
        metadata: {
          [TEAM_SUBAGENT_METADATA_KEY]: true,
          [TEAM_DISPATCHED_METADATA_KEY]: true,
        },
      },
      turnId: "ops-t1",
      outcome: { kind: "completed" },
    },
    compactPaseo,
  );
  await manager.notifyCoordinator(
    compactPaseo,
    "coord-bar",
    "ops-bar",
    "[Team Subagent Notice] Secondary alert during compact",
    "paseo-team:notice:bar-1",
    "antigravity",
  );

  // Neither callback nor notice may steer into the active `/compact` turn
  assert.equal(
    env.sentMessages.length,
    1,
    "callbacks and notices must wait behind compaction barrier",
  );
  assert.deepEqual(reloadedIds, []);

  // 3. `/compact` completes -> coordinator reloads cleanly, then both deferred deliveries flush
  env.agents.get("coord-bar")!.status = "idle";
  env.agents.get("coord-bar")!.activeTurn = null;
  env.agents.get("coord-bar")!.lastUsage = {
    outputTokens: 0,
    contextWindowUsedTokens: 350_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-bar",
        workspaceId: "wks_bar",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Coordinator Barrier",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "compact-t1",
      outcome: { kind: "completed" },
    },
    compactPaseo,
  );

  assert.deepEqual(reloadedIds, ["coord-bar"]);
  assert.equal(env.sentMessages.length, 3);
  assert.match(
    env.sentMessages[1].text,
    /^\[Team Post-Compact Context Refresh\][\s\S]*OPS_RESULT_DURING_COMPACT/,
  );
  assert.doesNotMatch(
    env.sentMessages[2].text,
    /^\[Team Post-Compact Context Refresh\]/,
  );
  assert.match(env.sentMessages[2].text, /Secondary alert during compact/);
});

test("deferred post-compact reload runs on next idle turn when compaction ended while coordinator was busy", async (t) => {
  const env = createFailoverEnv(t);
  saveConfig({
    schemaVersion: 5,
    default: "Default",
    projects: {},
    teams: {
      Default: {
        developer: { model: "antigravity/gemini-4-neon" },
        devops: { model: "antigravity/gemini-4-neon" },
        expert: { model: "antigravity/gemini-4-carbon" },
        codeReviewers: [{ model: "claude/claude-opus-5-6" }],
        planReviewers: [{ model: "claude/claude-opus-5-6" }],
      },
    },
    coordinatorAutoCompactTokens: 300_000,
    coordinatorAutoCompactScope: "antigravity",
  });

  const basePaseo = env.paseo as unknown as {
    agents: { ref: (id: string) => Record<string, unknown> };
  };
  const origRef = basePaseo.agents.ref.bind(basePaseo.agents);
  let reloads = 0;
  const manager = new CoordinatorFailoverManager();
  t.after(() => manager.dispose());

  const busyReloadPaseo = {
    ...basePaseo,
    agents: {
      ...basePaseo.agents,
      ref(id: string) {
        const base = origRef(id);
        return {
          ...base,
          async reload() {
            reloads += 1;
            manager.consumePostCompactSystemNote(id);
            return null;
          },
        };
      },
    },
  } as never;

  env.agents.set("coord-busy", {
    id: "coord-busy",
    workspaceId: "wks_busy",
    parentAgentId: null,
    provider: "antigravity",
    model: "gemini-4-neon",
    cwd: env.cwd,
    title: "Coordinator Busy",
    status: "idle",
    activeTurn: null,
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
    lastUsage: {
      outputTokens: 300,
      contextWindowUsedTokens: 360_000,
      contextWindowMaxTokens: 1_048_576,
    },
  });

  // Trigger `/compact`
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-busy",
        workspaceId: "wks_busy",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Coordinator Busy",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "busy-long",
      outcome: { kind: "completed" },
    },
    busyReloadPaseo,
  );
  assert.equal(env.sentMessages[0]?.text, "/compact");

  // Simulate human message already active when `/compact` turn.ended runs -> reload skipped as busy
  env.agents.get("coord-busy")!.status = "running";
  env.agents.get("coord-busy")!.activeTurn = { turnId: "human-interrupt" };
  env.agents.get("coord-busy")!.lastUsage = {
    outputTokens: 0,
    contextWindowUsedTokens: 360_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-busy",
        workspaceId: "wks_busy",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Coordinator Busy",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "busy-compact",
      outcome: { kind: "completed" },
    },
    busyReloadPaseo,
  );
  assert.equal(reloads, 0, "reload is skipped while human turn is active");

  // Interrupting human turn finishes and coordinator is now idle -> deferred reload runs once
  env.agents.get("coord-busy")!.status = "idle";
  env.agents.get("coord-busy")!.activeTurn = null;
  env.agents.get("coord-busy")!.lastUsage = {
    outputTokens: 200,
    contextWindowUsedTokens: 55_000,
    contextWindowMaxTokens: 1_048_576,
  };
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-busy",
        workspaceId: "wks_busy",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Coordinator Busy",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "human-interrupt",
      outcome: { kind: "completed" },
    },
    busyReloadPaseo,
  );
  assert.equal(reloads, 1, "deferred reload recovers on first idle turn");

  // Subsequent normal turn does not re-trigger reload
  await manager.onTurnEnded(
    {
      agent: {
        id: "coord-busy",
        workspaceId: "wks_busy",
        parentAgentId: null,
        provider: "antigravity",
        cwd: env.cwd,
        title: "Coordinator Busy",
        background: false,
        metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
      },
      turnId: "normal-after-reload",
      outcome: { kind: "completed" },
    },
    busyReloadPaseo,
  );
  assert.equal(reloads, 1);
});

test("formatSubagentDeliverySummary suppresses [Verdict] and [Blocking Index] for non-reviewer roles and excludes blocking-fix recap headings", (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-role-manifest-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const filler = "实现细节说明与回归验证记录。".repeat(1_100); // > 14,000 chars
  const devFixReply = [
    "已完成双盲 Code Review R1 的全部 **4 项 Blocking** 修复，全部离线门禁全绿。",
    "",
    "### 一、4 项 Blocking 修复明细",
    "",
    "#### 1. Blocking 修复",
    "- **[Opus B1]** 修复队名折叠问题 (`src/monitor.js:42`)",
    "- **[Astra B1]** 补齐缺失字段硬拒 (`src/resolvers.js:88`)",
    "- **[Astra B2]** 强绑定球员 UUID (`src/non-sports.js:120`)",
    "- **[Astra B3]** 透传 49c 护栏 (`src/hedge.js:55`)",
    "",
    "### 二、验证结果",
    "测试：npm test 全部通过 701/701",
    filler,
  ].join("\n");

  const devRes = formatSubagentDeliverySummary({
    agentId: "dev-fix-1",
    turnKey: "t-dev-1",
    role: "developer",
    rawText: devFixReply,
    configDir: tmp,
  });
  assert.equal(devRes.verdict, null);
  assert.equal(devRes.hasBlockingItems, false);
  assert.ok(devRes.reportPath);
  assert.match(devRes.summary, /\[Report Manifest\]/);
  assert.match(devRes.summary, /\[Sections \(TOC\)\]/);
  assert.doesNotMatch(devRes.summary, /\[Verdict\]/);
  assert.doesNotMatch(devRes.summary, /\[Blocking Index/);

  // Explicit BLOCKED from developer still surfaces verdict for urgent flush without fake Blocking Index
  const devBlocked = formatSubagentDeliverySummary({
    agentId: "dev-blocked-1",
    turnKey: "t-dev-blocked",
    role: "developer",
    rawText: `缺少必要接口凭据，无法继续。\n${filler}\nVerdict: BLOCKED`,
    configDir: tmp,
  });
  assert.equal(devBlocked.verdict, "BLOCKED");
  assert.equal(devBlocked.hasBlockingItems, false);
  assert.match(devBlocked.summary, /\[Verdict\]\nVerdict: BLOCKED/);
  assert.doesNotMatch(devBlocked.summary, /\[Blocking Index/);

  // Reviewer R2 recapping fixed R1 blocking items under "Blocking 修复明细" must not emit false blockers
  const r2ApproveReply = [
    "### 一、R1 Blocking 修复明细",
    "- B1 队名折叠已修复并验证通过",
    "- B2 球员 UUID 校验已闭合",
    "",
    "### 二、新增变更独立复审",
    "未发现新增缺陷。",
    filler,
    "",
    "Verdict: APPROVE | Blocking: 0",
  ].join("\n");
  const r2Res = formatSubagentDeliverySummary({
    agentId: "rev-r2-1",
    turnKey: "t-r2-1",
    role: "code-reviewer",
    rawText: r2ApproveReply,
    configDir: tmp,
  });
  assert.equal(r2Res.verdict, "APPROVE");
  assert.equal(r2Res.hasBlockingItems, false);
  assert.doesNotMatch(r2Res.summary, /\[Blocking Index/);

  // Genuine reviewer `## 必须修复` section is still extracted
  const r1BlockReply = [
    "## 必须修复",
    "### 1. 空指针竞态",
    "文件：`src/worker.ts:74` — 并发关闭时未加锁导致崩溃。",
    filler,
    "",
    "Verdict: REQUEST_CHANGES | Blocking: 1",
  ].join("\n");
  const r1Res = formatSubagentDeliverySummary({
    agentId: "rev-r1-1",
    turnKey: "t-r1-1",
    role: "code-reviewer",
    rawText: r1BlockReply,
    configDir: tmp,
  });
  assert.equal(r1Res.verdict, "REQUEST_CHANGES");
  assert.equal(r1Res.hasBlockingItems, true);
  assert.equal(r1Res.blockingCount, 1);
  assert.match(r1Res.summary, /\[Blocking Index \(1\)\]/);
  assert.equal(devRes.blockingCount, 0);
  assert.equal(r2Res.blockingCount, 0);
});

test("failover bridges blockingCount end-to-end and triggers [Complexity Check] on high-volume plan reviews but not routine low-volume rounds", async (t) => {
  const env = createFailoverEnv(t);

  env.agents.set("coord-cb", {
    id: "coord-cb",
    workspaceId: "wks_cb",
    parentAgentId: null,
    provider: "antigravity",
    cwd: env.cwd,
    title: "Coordinator CB",
    status: "idle",
    metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
    labels: {},
  });

  const makeReviewer = (
    id: string,
    role: "plan-reviewer" | "code-reviewer",
    group: string,
    title: string,
  ) => {
    env.agents.set(id, {
      id,
      workspaceId: "wks_cb",
      parentAgentId: "coord-cb",
      provider: "claude",
      cwd: env.cwd,
      title,
      status: "running",
      metadata: {
        [TEAM_SUBAGENT_METADATA_KEY]: true,
        [TEAM_DISPATCHED_METADATA_KEY]: true,
      },
      labels: {
        "paseo.parent-agent-id": "coord-cb",
        [TEAM_ROLE_LABEL_KEY]: role,
        [TEAM_GROUP_LABEL_KEY]: group,
      },
    });
    return {
      id,
      workspaceId: "wks_cb",
      parentAgentId: "coord-cb",
      provider: "claude",
      cwd: env.cwd,
      title,
      background: false,
      metadata: {
        [TEAM_SUBAGENT_METADATA_KEY]: true,
        [TEAM_DISPATCHED_METADATA_KEY]: true,
      },
    };
  };

  const manager = new CoordinatorFailoverManager({
    parallelWaitTimeoutMs: 5_000,
    deliveryRetryBaseMs: 50,
  });
  t.after(() => manager.dispose());

  // 1) Parallel plan-review round with 5 + 4 + 3 = 12 blockers -> fires [Complexity Check]
  const p1 = makeReviewer("pr-1", "plan-reviewer", "plan-r1", "Plan R1-1");
  const p2 = makeReviewer("pr-2", "plan-reviewer", "plan-r1", "Plan R1-2");
  const p3 = makeReviewer("pr-3", "plan-reviewer", "plan-r1", "Plan R1-3");
  env.timelines.set("pr-1", [
    {
      turnId: "t1",
      item: {
        type: "assistant_message",
        text: "Multiple dual-write issues.\nVerdict: REQUEST_CHANGES | Blocking: 5",
      },
    },
  ]);
  env.timelines.set("pr-2", [
    {
      turnId: "t2",
      item: {
        type: "assistant_message",
        text: "State sync races.\nVerdict: REQUEST_CHANGES | Blocking: 4",
      },
    },
  ]);
  env.timelines.set("pr-3", [
    {
      turnId: "t3",
      item: {
        type: "assistant_message",
        text: "Rollback gaps.\nVerdict: REQUEST_CHANGES | Blocking: 3",
      },
    },
  ]);

  for (const [agent, turnId] of [
    [p1, "t1"],
    [p2, "t2"],
    [p3, "t3"],
  ] as const) {
    env.agents.get(agent.id)!.status = "idle";
    await manager.onTurnEnded(
      { agent, turnId, outcome: { kind: "completed" } },
      env.paseo,
    );
  }

  assert.equal(env.sentMessages.length, 1);
  assert.match(
    env.sentMessages[0].text,
    /\[Complexity Check\] High blocking volume \(12 blocking items across 3 reviewers\): pause before patching item-by-item\./,
  );

  // 2) Routine code-review round with 1 + 0 = 1 blocker -> no [Complexity Check]
  const c1 = makeReviewer("cr-1", "code-reviewer", "code-r1", "Code R1-1");
  const c2 = makeReviewer("cr-2", "code-reviewer", "code-r1", "Code R1-2");
  env.timelines.set("cr-1", [
    {
      turnId: "ct1",
      item: {
        type: "assistant_message",
        text: "- blocking: src/a.ts:10 off-by-one\nVerdict: REQUEST_CHANGES | Blocking: 1",
      },
    },
  ]);
  env.timelines.set("cr-2", [
    {
      turnId: "ct2",
      item: {
        type: "assistant_message",
        text: "Looks good.\nVerdict: APPROVE | Blocking: 0",
      },
    },
  ]);
  for (const [agent, turnId] of [
    [c1, "ct1"],
    [c2, "ct2"],
  ] as const) {
    env.agents.get(agent.id)!.status = "idle";
    await manager.onTurnEnded(
      { agent, turnId, outcome: { kind: "completed" } },
      env.paseo,
    );
  }

  assert.equal(env.sentMessages.length, 2);
  assert.match(
    env.sentMessages[1].text,
    /All reviewers for this round have reported:/,
  );
  assert.doesNotMatch(env.sentMessages[1].text, /\[Complexity Check\]/);

  // 3) Single plan-reviewer with 4 blockers triggers [Complexity Check] via single-result path
  const solo = makeReviewer(
    "pr-solo",
    "plan-reviewer",
    "plan-solo",
    "Plan Solo",
  );
  env.timelines.set("pr-solo", [
    {
      turnId: "st1",
      item: {
        type: "assistant_message",
        text: "Too many coupled subsystems.\nVerdict: REQUEST_CHANGES | Blocking: 4",
      },
    },
  ]);
  env.agents.get("pr-solo")!.status = "idle";
  await manager.onTurnEnded(
    { agent: solo, turnId: "st1", outcome: { kind: "completed" } },
    env.paseo,
  );

  assert.equal(env.sentMessages.length, 3);
  assert.match(
    env.sentMessages[2].text,
    /\[Complexity Check\] High blocking volume \(4 blocking items\): pause before patching item-by-item\./,
  );
});

test("Paseo 0.23 backgroundPaseo: delivery retry timers outlive a disposed ephemeral RPC context.paseo", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-bg-paseo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const deliveredViaBg: Array<{ id: string; text: string }> = [];
  const bgPaseo = {
    agents: {
      ref(id: string) {
        return {
          async refresh() {
            return {
              agent: {
                id,
                provider: "claude",
                status: "idle",
                metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
              },
            };
          },
          async send(text: string) {
            deliveredViaBg.push({ id, text });
            return { ok: true };
          },
        };
      },
    },
  } as unknown as Parameters<
    CoordinatorFailoverManager["notifyCoordinator"]
  >[0];

  let rpcDisposed = false;
  let rpcCallsAfterDispose = 0;
  const ephemeralRpcPaseo = {
    agents: {
      ref(id: string) {
        return {
          async refresh() {
            if (rpcDisposed) {
              rpcCallsAfterDispose += 1;
              throw new Error("Plugin call scope ended");
            }
            return {
              agent: {
                id,
                provider: "claude",
                status: "idle",
                metadata: { [TEAM_ENABLED_METADATA_KEY]: true },
              },
            };
          },
          async send() {
            if (rpcDisposed) {
              rpcCallsAfterDispose += 1;
              throw new Error("Plugin call scope ended");
            }
            throw new Error("Transient send error during RPC");
          },
        };
      },
    },
  } as unknown as Parameters<
    CoordinatorFailoverManager["notifyCoordinator"]
  >[0];

  const outbox = new DeliveryOutboxStore({ configDir: dir });
  outbox.upsertPendingDelivery({
    deliveryId: "paseo-team:swapped:sub-1:sub-2",
    messageId: "paseo-team:swapped:sub-1:sub-2",
    targetCoordinatorId: "coord-1",
    sourceAgentId: "sub-1",
    prompt: "Subagent swapped to fallback model.",
    treeKey: "coord-1",
    attempts: 0,
    createdAt: new Date().toISOString(),
  });

  const manager = new CoordinatorFailoverManager({
    configDir: dir,
    backgroundPaseo: bgPaseo,
    deliveryRetryBaseMs: 20,
  });
  t.after(() => manager.dispose());

  // Simulate a flush invoked with an ephemeral RPC context.paseo that fails
  // transiently on attempt 1, then immediately closes as the RPC returns.
  await manager.flushPendingDeliveries(ephemeralRpcPaseo, "coord-1");
  rpcDisposed = true;

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    rpcCallsAfterDispose,
    0,
    "retry timer must never touch disposed RPC context.paseo",
  );
  assert.equal(deliveredViaBg.length, 1);
  assert.equal(deliveredViaBg[0].id, "coord-1");
  assert.match(deliveredViaBg[0].text, /Subagent swapped/);
});
