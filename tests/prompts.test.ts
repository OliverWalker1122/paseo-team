import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCoordinatorSubagentSwappedNotice,
  buildCoordinatorSubagentWaitingNotice,
  buildCoordinatorTeamGuide,
  buildDeveloperPrompt,
  buildExpertPrompt,
  buildKickoffPrompt,
  buildReviewerPrompt,
  buildSubagentHandoffPrompt,
  COORDINATOR_ROSTER_HINT,
} from "../server/prompts.ts";

process.env.SKIP_DOTENV = "true";
process.env.DOTENV_CONFIG_PATH = "/dev/null";

const OUT_OF_DOMAIN_PATTERNS = [
  /SKIP_DOTENV/,
  /DOTENV_CONFIG_PATH/,
  /printenv/,
  /\btrading\b/i,
  /获准交易/,
  /资金风险/,
  /financial risk/i,
  /\bzsh\b/i,
  /\.local\/state\/paseo-team/,
];

test("coordinator roster hint stays minimal and prompts omit out-of-domain personal/project rules", () => {
  assert.match(COORDINATOR_ROSTER_HINT, /paseo_team_roster/);
  for (const lang of ["zh", "en"] as const) {
    const samples = [
      buildCoordinatorTeamGuide({
        teamName: "Standard",
        complexMode: "simple",
        rosterLines: ['- Developer: provider="provider-a/model-1"'],
        lang,
      }),
      buildDeveloperPrompt(lang),
      buildExpertPrompt(lang),
      buildReviewerPrompt({ stage: "plan", lang }),
      buildReviewerPrompt({ stage: "code", lang }),
    ];
    for (const prompt of samples) {
      for (const re of OUT_OF_DOMAIN_PATTERNS) {
        assert.doesNotMatch(
          prompt,
          re,
          `prompt must not contain out-of-domain rule ${re}`,
        );
      }
    }
  }
});

test("coordinator guide and kickoff prompt use zero state-machine tools and embed roster & verification boundary in EN/ZH", () => {
  const rosterLines = [
    '- Developer: provider="antigravity/gemini-4-neon" settings={"modeId":"auto","thinkingOptionId":"xhigh"} labels={"paseo-team.role":"developer"}',
    '- Code Reviewer #1: provider="claude/claude-opus-5-5" settings={"modeId":"auto"} labels={"paseo-team.role":"code-reviewer","paseo-team.slot":"0"}',
  ];

  for (const lang of ["zh", "en"] as const) {
    for (const complexMode of ["simple", "expert"] as const) {
      const guide = buildCoordinatorTeamGuide({
        teamName: "标准",
        complexMode,
        rosterLines,
        userConstraints: [
          lang === "zh"
            ? "- 用户明确要求代码审查。"
            : "- User requested review.",
        ],
        lang,
      });

      assert.match(guide, /create_agent/);
      assert.match(guide, /send_agent_prompt/);
      assert.match(guide, /\.worktrees/);
      assert.match(guide, /git commit/);
      assert.match(guide, /get_agent_activity/);
      assert.match(guide, /git diff --stat/);
      // Coordinator may run small temporary verification scripts in /tmp without editing repo product code
      assert.match(guide, /\/tmp/);
      assert.match(guide, /git status/);
      // Default to first 2 reviewers for normal tasks; escalate to all only for complex/high-risk or explicit request
      assert.match(
        guide,
        lang === "zh"
          ? /常规任务默认仅派发前 2 位/
          : /default to dispatching only the first 2/i,
      );
      // Never queue onto a running subagent: Paseo's completion notice only carries the last turn's reply
      assert.match(
        guide,
        lang === "zh"
          ? /不要用 `send_agent_prompt` 排队/
          : /do not queue it via `send_agent_prompt`/,
      );
      // Coordinator relies on Developer's reported checks instead of re-running test suites
      assert.match(
        guide,
        lang === "zh"
          ? /主控不重复运行测试套件/
          : /Never re-run test suites yourself/,
      );
      // Derived features and low-impact edge cases need user confirmation before being built
      assert.match(
        guide,
        lang === "zh"
          ? /发散功能先问用户[\s\S]*AskUserQuestion/
          : /Ask before scope creep[\s\S]*AskUserQuestion/,
      );
      // Non-convergence after 2 rounds triggers requirement & design rethink, not more patching
      assert.match(
        guide,
        lang === "zh"
          ? /确认需求[\s\S]*功能取舍[\s\S]*抽象分层[\s\S]*重构架构[\s\S]*只做一次/
          : /reconfirm requirements[\s\S]*feature trade-off[\s\S]*abstraction & layering[\s\S]*architectural refactor[\s\S]*at most once/,
      );
      assert.match(
        guide,
        complexMode === "expert" ? /Expert/ : /主控亲自|as Coordinator/,
      );
      // Must NOT mention deleted v6 state-machine tools or actions.
      assert.doesNotMatch(guide, /set_route|task\.json|paseo_team\(/);

      const kickoff = buildKickoffPrompt({
        goal:
          lang === "zh"
            ? "新增用户偏好持久化"
            : "Add user preference persistence",
        teamName: "标准",
        complexMode,
        rosterLines,
        lang,
      });
      assert.match(
        kickoff,
        lang === "zh" ? /^\[Team 任务启动\]/ : /^\[Team Kickoff\]/,
      );
      assert.match(kickoff, /antigravity\/gemini-4-neon/);
    }

    const unsetNotice = buildCoordinatorTeamGuide({
      teamName: "标准",
      complexMode: "simple",
      rosterLines: [],
      unsetRoles: ["Developer", "Code Reviewer #1"],
      lang,
    });
    assert.match(unsetNotice, /Developer/);
    assert.match(unsetNotice, /\/paseo-team setup/);
  }
});

test("developer, expert, and reviewer prompts enforce full-scope review, temporary verification boundary, and subagent handoff continuity", () => {
  for (const lang of ["zh", "en"] as const) {
    const dev = buildDeveloperPrompt(lang);
    assert.doesNotMatch(dev, /paseo_team/);
    assert.match(dev, /\.worktrees/);
    assert.match(dev, lang === "zh" ? /文件白名单/ : /allowlist/);

    const exp = buildExpertPrompt(lang);
    assert.doesNotMatch(exp, /paseo_team/);
    assert.match(exp, /\/tmp/);
    assert.match(exp, /git status/);

    for (const stage of ["plan", "code"] as const) {
      const prompt = buildReviewerPrompt({ stage, lang });
      assert.doesNotMatch(prompt, /paseo_team/);
      assert.match(prompt, /APPROVE/);
      assert.match(prompt, /REQUEST_CHANGES/);
      assert.match(prompt, /BLOCKED/);
      assert.match(prompt, /blocking:/);
      assert.match(prompt, /advice:/);
      assert.match(prompt, /\/tmp/);
      assert.match(prompt, /git status/);
      assert.match(
        prompt,
        lang === "zh" ? /独立全量审核/ : /independent full-scope/i,
      );
    }

    const devHandoff = buildSubagentHandoffPrompt({
      role: "developer",
      fromAgentId: "dev-1",
      fromModel: "antigravity/gemini-4-neon",
      reason: "quota",
      reasonDetail: "5h limit",
      originalPrompt: "Implement auth middleware",
      partialProgress: "Edited src/auth.ts",
      scopeLabel: "auth-module",
      lang,
    });
    assert.match(devHandoff, /git status/);
    assert.match(devHandoff, /git diff/);
    assert.match(devHandoff, /auth-module/);
    assert.match(devHandoff, /Implement auth middleware/);

    const revHandoff = buildSubagentHandoffPrompt({
      role: "code-reviewer",
      fromAgentId: "rev-1",
      fromModel: "claude/claude-opus-5-5",
      reason: "quota",
      originalPrompt: "Review auth middleware",
      lang,
    });
    assert.doesNotMatch(revHandoff, /git status.*git diff/);
    assert.match(revHandoff, /Review auth middleware/);

    const swapped = buildCoordinatorSubagentSwappedNotice({
      role: "developer",
      oldAgentId: "dev-1",
      newAgentId: "dev-2",
      oldModel: "claude/opus",
      newModel: "codex/gpt",
      scopeLabel: "auth",
      lang,
    });
    assert.match(swapped, /dev-1/);
    assert.match(swapped, /dev-2/);
    assert.match(swapped, /auth/);

    const waiting = buildCoordinatorSubagentWaitingNotice({
      role: "code-reviewer",
      agentId: "rev-1",
      resetsAt: "2026-11-28T15:00:00Z",
      lang,
    });
    assert.match(waiting, /rev-1/);
    assert.match(waiting, /2026-11-28T15:00:00Z/);
  }
});
