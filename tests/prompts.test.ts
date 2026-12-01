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

test("coordinator guide and kickoff prompt enforce contracts-over-micromanagement, 2D waves, on-demand Expert, and auto-rethink in EN/ZH", () => {
  const rosterLines = [
    '- Developer: provider="antigravity/gemini-4-neon" settings={"modeId":"auto","thinkingOptionId":"xhigh"} labels={"paseo-team.role":"developer"}',
    '- Expert: provider="claude/claude-opus-5-5" settings={"modeId":"auto","thinkingOptionId":"high"} labels={"paseo-team.role":"expert"}',
    '- Code Reviewer #1: provider="claude/claude-opus-5-5" settings={"modeId":"auto"} labels={"paseo-team.role":"code-reviewer","paseo-team.slot":"0"}',
  ];

  for (const lang of ["zh", "en"] as const) {
    const guide = buildCoordinatorTeamGuide({
      teamName: "标准",
      rosterLines,
      userConstraints: [
        lang === "zh" ? "- 用户明确要求代码审查。" : "- User requested review.",
      ],
      lang,
    });

    assert.match(guide, /paseo_team_dispatch/);
    assert.match(guide, /create_agent/);
    assert.match(guide, /send_agent_prompt/);
    assert.match(guide, /\.worktrees/);
    assert.match(guide, /git commit/);
    assert.match(guide, /get_agent_activity/);
    assert.match(guide, /git diff --stat/);
    assert.match(guide, /\/tmp/);
    assert.match(guide, /git status/);

    // 1. Coordinator defines contracts (What), never micromanages line-by-line implementation (How)
    assert.match(
      guide,
      lang === "zh"
        ? /主控定目标契约[\s\S]*禁止在未通读全量源码时编写行级/
        : /Coordinator owns contracts \(What\)[\s\S]*never bind Developer with line-by-line pseudocode/,
    );
    // 2. 2D slicing: parallel disjoint modules + sequential small waves for coupled files
    assert.match(
      guide,
      lang === "zh"
        ? /横向并行[\s\S]*纵向分波次[\s\S]*串行小波次/
        : /Parallel modules[\s\S]*Sequential waves/,
    );
    // 3. Default to first 2 reviewers for normal tasks; escalate to all only for complex/high-risk or explicit request
    assert.match(
      guide,
      lang === "zh"
        ? /常规任务默认仅派发前 2 位/
        : /default to dispatching only the first 2/i,
    );
    // 4. Never queue onto a running subagent
    assert.match(
      guide,
      lang === "zh"
        ? /不要对正在运行的 `agentId` 调用 `paseo_team_dispatch` 排队/
        : /do not queue a new task onto its `agentId` via `paseo_team_dispatch`/,
    );
    // 5. Coordinator relies on Developer's reported checks instead of re-running test suites
    assert.match(
      guide,
      lang === "zh"
        ? /主控不重复运行测试套件/
        : /Never re-run test suites yourself/,
    );
    // 6. Non-convergence after 2 rounds triggers automatic Expert structural rethink (proceeding automatically on internal shifts)
    assert.match(
      guide,
      lang === "zh"
        ? /自动派发 \*\*Expert\*\*[\s\S]*确认需求[\s\S]*取舍[\s\S]*抽象分层[\s\S]*重构架构[\s\S]*无需询问用户，直接自动推进[\s\S]*只做一次/
        : /automatically dispatch \*\*Expert\*\*[\s\S]*reconfirm requirements[\s\S]*feature trade-off[\s\S]*abstraction & layering[\s\S]*architectural refactor[\s\S]*proceed automatically without asking the user[\s\S]*at most once/,
    );
    // Must NOT mention deleted simple-mode self-drafting or v6 state-machine tools
    assert.doesNotMatch(
      guide,
      /set_route|task\.json|paseo_team\(|复杂模式|Complex Mode|主控亲自/,
    );

    const kickoff = buildKickoffPrompt({
      goal:
        lang === "zh"
          ? "新增用户偏好持久化"
          : "Add user preference persistence",
      teamName: "标准",
      rosterLines,
      lang,
    });
    assert.match(
      kickoff,
      lang === "zh" ? /^\[Team 任务启动\]/ : /^\[Team Kickoff\]/,
    );
    assert.doesNotMatch(kickoff, /模式：`simple`|mode: `simple`/);
    assert.match(kickoff, /antigravity\/gemini-4-neon/);

    const unsetNotice = buildCoordinatorTeamGuide({
      teamName: "标准",
      rosterLines: [],
      unsetRoles: ["Developer", "Expert", "Code Reviewer #1"],
      lang,
    });
    assert.match(unsetNotice, /Developer/);
    assert.match(unsetNotice, /Expert/);
    assert.match(unsetNotice, /\/paseo-team setup/);
  }
});

test("developer, expert, and reviewer prompts enforce autonomy, severity discipline, R2 convergence lock, and handoff continuity", () => {
  for (const lang of ["zh", "en"] as const) {
    const dev = buildDeveloperPrompt(lang);
    assert.doesNotMatch(dev, /paseo_team/);
    assert.match(dev, /\.worktrees/);
    assert.match(dev, lang === "zh" ? /文件白名单/ : /allowlist/);
    assert.match(
      dev,
      lang === "zh"
        ? /通读相关源码[\s\S]*正交/
        : /read the full relevant source[\s\S]*orthogonal/,
    );

    const exp = buildExpertPrompt(lang);
    assert.doesNotMatch(exp, /paseo_team/);
    assert.match(exp, /\/tmp/);
    assert.match(exp, /git status/);
    assert.match(
      exp,
      lang === "zh"
        ? /深读源码[\s\S]*升维破局/
        : /Deep source read[\s\S]*Structural rethink/,
    );

    const planPrompt = buildReviewerPrompt({ stage: "plan", lang });
    assert.match(
      planPrompt,
      lang === "zh"
        ? /删减多余概念或复杂度/
        : /unnecessary concepts or complexity can be cut/,
    );
    assert.match(planPrompt, /R2/);

    const codePrompt = buildReviewerPrompt({ stage: "code", lang });
    assert.match(
      codePrompt,
      lang === "zh"
        ? /正常使用与常规异常路径[\s\S]*第 2 轮复审（R2）\*\*仅核查首轮 `blocking:`/
        : /normal usage and realistic failure paths[\s\S]*In Round 2 \(R2\), \*\*check only whether R1 `blocking:`/,
    );

    for (const prompt of [planPrompt, codePrompt]) {
      assert.doesNotMatch(prompt, /paseo_team/);
      assert.match(prompt, /APPROVE/);
      assert.match(prompt, /REQUEST_CHANGES/);
      assert.match(prompt, /BLOCKED/);
      assert.match(prompt, /blocking:/);
      assert.match(prompt, /advice:/);
      assert.match(prompt, /\/tmp/);
      assert.match(prompt, /git status/);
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
