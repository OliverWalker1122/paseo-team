import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBridgedSubagentResultPrompt,
  buildCoordinatorHandoffPrompt,
  buildCoordinatorRosterHint,
  buildCoordinatorSubagentPermissionNotice,
  buildCoordinatorSubagentQuestionNotice,
  buildCoordinatorSubagentSwappedNotice,
  buildCoordinatorSubagentWaitingNotice,
  buildCoordinatorTeamGuide,
  buildDeveloperPrompt,
  buildExpertPrompt,
  buildFreshCoordinatorChecklistRequestPrompt,
  buildFreshCoordinatorTakeoverPrompt,
  buildKickoffPrompt,
  buildMergedBatchResultPrompt,
  buildReviewerPrompt,
  buildSubagentHandoffPrompt,
  COORDINATOR_ROSTER_HINT,
  FRESH_COORDINATOR_CHECKLIST_MARKER_EN,
  FRESH_COORDINATOR_CHECKLIST_MARKER_ZH,
} from "../server/prompts.ts";
import { formatPaseoToolName } from "../server/tool-names.ts";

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
      buildBridgedSubagentResultPrompt({
        childAgentId: "rev-2",
        role: "code-reviewer",
        title: "Code Reviewer #2",
        outcomeKind: "completed",
        summary: "REQUEST_CHANGES",
        remainingInFlightIds: [],
        lang,
      }),
      buildCoordinatorHandoffPrompt({
        fromAgentId: "coord-1",
        fromModel: "provider-a/model-1",
        reason: "quota",
        goal: "Ship feature",
        recentTranscript: [],
        preservedSubagents: [],
        inFlightSubagentIds: [],
        lang,
      }),
    ];
    for (const prompt of samples) {
      assert.doesNotMatch(
        prompt,
        /收口|硬伤|兜底|兜住|冷启动|接棒|漏斗|花名册|拍板|班子|Non-Goals/,
        "prompt must use plain language",
      );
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

test("coordinator guide and kickoff prompt use plain language, conditional failover rules, resource isolation, and external term separation in EN/ZH", () => {
  const rosterLines = [
    '- Developer: provider="antigravity/gemini-4-neon" settings={"modeId":"auto","thinkingOptionId":"xhigh"} labels={"paseo-team.role":"developer"}',
    '- Expert: provider="claude/claude-opus-5-5" settings={"modeId":"auto","thinkingOptionId":"high"} labels={"paseo-team.role":"expert"}',
    '- Code Reviewer #1: provider="claude/claude-opus-5-5" settings={"modeId":"auto"} labels={"paseo-team.role":"code-reviewer","paseo-team.slot":"0"}',
  ];

  const JARGON_PATTERNS = [
    /净减熵/,
    /熵增/,
    /升维破局/,
    /锁界收敛/,
    /二维分治/,
    /硬不变量/,
    /波次/,
    /\bwave\b/i,
    /net entropy reduction/i,
    /fix entropy/i,
    /entropy veto/i,
    /2D work slicing/i,
  ];

  for (const lang of ["zh", "en"] as const) {
    const guide = buildCoordinatorTeamGuide({
      teamName: "标准",
      rosterLines,
      userConstraints: [
        lang === "zh" ? "- 用户明确要求代码审查。" : "- User requested review.",
      ],
      autoFailoverEnabled: false,
      lang,
    });

    for (const jargon of JARGON_PATTERNS) {
      assert.doesNotMatch(guide, jargon, `guide must avoid jargon ${jargon}`);
    }

    assert.match(guide, /paseo_team_dispatch/);
    assert.match(guide, /create_agent/);
    assert.match(guide, /send_agent_prompt/);
    assert.match(guide, /\.worktrees/);
    assert.match(guide, /git commit/);
    assert.match(guide, /get_agent_activity/);
    assert.match(guide, /git diff --stat/);
    assert.match(guide, /\/tmp/);
    assert.match(guide, /git status/);

    // 1. Coordinator owns goals/acceptance criteria, never micromanages line-by-line code or bloated prompts
    assert.match(
      guide,
      lang === "zh"
        ? /主控定目标和验收标准[\s\S]*不要在未通读源码时写逐行伪代码限死 Developer 的写法/
        : /Coordinator owns goals and acceptance criteria[\s\S]*never bind Developer with line-by-line pseudocode/,
    );
    // 2. Clean splitting: parallel disjoint modules (with shared build slot isolation) + sequential small steps + internal group isolation
    assert.match(
      guide,
      lang === "zh"
        ? /并行开发[\s\S]*group:"dev-1"[\s\S]*共享编译槽[\s\S]*分步推进[\s\S]*直接用具体功能名或步骤名/
        : /Parallel modules[\s\S]*group:"dev-1"[\s\S]*shared build slots[\s\S]*Sequential steps[\s\S]*name the concrete feature or step directly/,
    );
    // 3. Auto-select 4 intensity tiers (None/Light/Medium-Funnel/Heavy-Parallel) + delegate ops/VPS to Developer + R2 reviewer reuse
    assert.match(
      guide,
      lang === "zh"
        ? /无（单开发直做）[\s\S]*轻度（单审核）[\s\S]*中度（先单审、按需加审）[\s\S]*重度（专家 \+ 并行多审核）/
        : /None \(Developer only\)[\s\S]*Light \(Single Review\)[\s\S]*Medium \(Funnel Review\)[\s\S]*Heavy \(Expert \+ Parallel Multi-Review\)/,
    );
    // Review briefs must not narrow reviews: original request, leads not checklists, independent R2 verification
    assert.match(
      guide,
      lang === "zh"
        ? /派审简报怎么写[\s\S]*用户原始需求[\s\S]*不是完整清单[\s\S]*质疑方向本身[\s\S]*请独立核验/
        : /How to brief reviewers[\s\S]*original request[\s\S]*not a complete list[\s\S]*challenge the direction itself[\s\S]*verify independently/,
    );
    assert.match(
      guide,
      lang === "zh"
        ? /运维与 VPS 操作\/查询[\s\S]*留给 Developer/
        : /ops\/VPS operations & queries[\s\S]*to Developer/i,
    );
    assert.match(
      guide,
      lang === "zh"
        ? /R2 复审用 `agentId` 复用 R1 提出 `blocking:` 的原审查员/
        : /reuse the original R1 reviewer\(s\) who raised `blocking:` via `agentId` for R2/,
    );
    // 4. Never queue onto a running subagent
    assert.match(
      guide,
      lang === "zh"
        ? /不要往其 `agentId` 排队发新任务/
        : /do not queue a new task onto its `agentId`/,
    );
    // 5. Coordinator relies on Developer's reported checks instead of re-running test suites
    assert.match(
      guide,
      lang === "zh"
        ? /主控不重复跑测试套件/
        : /Never re-run test suites yourself/,
    );
    // 6. Pragmatic adjudication and never re-dispatch R1 APPROVE reviewers on localized R2 fixes
    assert.match(
      guide,
      lang === "zh"
        ? /理论上能凑出问题 ≠ 必须拦住[\s\S]*降级为 `advice:`[\s\S]*R1 已 `APPROVE` 的审查员在局部返工 R2 中严禁重派/
        : /theoretically possible != must block[\s\S]*downgrade to `advice:`[\s\S]*do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes/,
    );
    // 7. Non-convergence after 2 rounds calls Expert for simpler redesign; asks user if heavy complexity is needed
    assert.match(
      guide,
      lang === "zh"
        ? /派 \*\*Expert\*\*[\s\S]*核对需求[\s\S]*取舍[\s\S]*调整分层[\s\S]*重构结构[\s\S]*更简单[\s\S]*无需问用户，直接自动推进[\s\S]*严禁擅自上重型方案[\s\S]*最多重想 1 次/
        : /dispatch \*\*Expert\*\*[\s\S]*reconfirm requirements[\s\S]*trim non-core edge complexity[\s\S]*fix layering[\s\S]*refactor structure[\s\S]*Auto-proceed without asking[\s\S]*strictly simpler[\s\S]*never ship a heavy design silently[\s\S]*at most once/,
    );
    // 8. Conditional failover rule: off vs enabled
    assert.match(
      guide,
      lang === "zh"
        ? /当前未开启自动切备用[\s\S]*改派成员名单中其他可用成员/
        : /automatic failover is currently off[\s\S]*re-assign another available member/,
    );
    const guideWithFailover = buildCoordinatorTeamGuide({
      teamName: "标准",
      rosterLines,
      autoFailoverEnabled: true,
      lang,
    });
    assert.match(
      guideWithFailover,
      lang === "zh"
        ? /插件会按配置自动切换备用模型或等待重置并通知你/
        : /Paseo Team automatically switches to a configured backup or waits for reset/,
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
      autoFailoverEnabled: true,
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

test("developer, expert, and reviewer prompts enforce autonomy, plain language, no Paseo management tools, and handoff continuity", () => {
  for (const lang of ["zh", "en"] as const) {
    const dev = buildDeveloperPrompt(lang);
    assert.doesNotMatch(dev, /paseo_team/);
    assert.match(dev, /\.worktrees/);
    assert.match(dev, lang === "zh" ? /文件白名单/ : /allowlist/);
    assert.match(
      dev,
      lang === "zh"
        ? /通读相关源码[\s\S]*共享编译槽/
        : /read the relevant source[\s\S]*shared build slots/,
    );

    const exp = buildExpertPrompt(lang);
    assert.doesNotMatch(exp, /paseo_team/);
    assert.doesNotMatch(exp, /净减熵|升维破局/);
    assert.match(exp, /\/tmp/);
    assert.match(exp, /git status/);
    assert.match(
      exp,
      lang === "zh"
        ? /深读源码[\s\S]*用更简单的结构根治问题[\s\S]*更少状态和更薄分支/
        : /Deep source read[\s\S]*Fix root causes with simpler structure[\s\S]*fewer states and thinner branches/,
    );

    const planPrompt = buildReviewerPrompt({ stage: "plan", lang });
    assert.match(
      planPrompt,
      lang === "zh"
        ? /不要读取或套用外部通用审查技能\/模板[\s\S]*删掉多余概念或复杂度/
        : /do not load or apply external generic review skills\/templates[\s\S]*unnecessary concepts or complexity can be cut/,
    );
    assert.match(planPrompt, /R2/);

    const codePrompt = buildReviewerPrompt({ stage: "code", lang });
    assert.doesNotMatch(codePrompt, /熵增/);
    assert.match(
      codePrompt,
      lang === "zh"
        ? /不要读取或套用外部通用代码审查技能\/模板[\s\S]*正常使用与常见异常路径[\s\S]*改动代价[\s\S]*第 2 轮复审（R2）\*\*只核查首轮 `blocking:`/
        : /do not load or apply external generic review skills\/templates[\s\S]*normal usage and common failure paths[\s\S]*fix complexity exceeds real risk[\s\S]*In Round 2 \(R2\), \*\*check only whether R1 `blocking:`/,
    );

    // Coordinator hints are leads, not limits; plan review may challenge direction
    assert.match(
      planPrompt,
      lang === "zh"
        ? /方向本身不对[\s\S]*主控给的重点只是线索/
        : /direction itself is wrong[\s\S]*Coordinator hints are leads, not limits/,
    );
    assert.match(
      codePrompt,
      lang === "zh"
        ? /主控给的重点只是线索[\s\S]*待核实的声明/
        : /Coordinator hints are leads, not limits[\s\S]*claims to verify/,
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

    const permNotice = buildCoordinatorSubagentPermissionNotice({
      role: "plan-reviewer",
      agentId: "rev-stuck",
      title: "Plan Reviewer #2",
      toolName: "bash",
      lang,
    });
    assert.match(permNotice, /rev-stuck/);
    assert.match(permNotice, /bash/);
    assert.match(
      permNotice,
      lang === "zh"
        ? /\[Team 子会话等待授权\]/
        : /\[Team Subagent Awaiting Approval\]/,
    );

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

test("bridged subagent result injects pragmatic adjudication anchor only when the final reviewer completes and supports extraHint", () => {
  for (const lang of ["zh", "en"] as const) {
    const partialReviewer = buildBridgedSubagentResultPrompt({
      childAgentId: "rev-1",
      role: "code-reviewer",
      title: "Code Reviewer #1",
      outcomeKind: "completed",
      summary: "APPROVE",
      remainingInFlightIds: ["rev-2"],
      lang,
    });
    assert.match(partialReviewer, /`rev-2`/);
    assert.doesNotMatch(
      partialReviewer,
      lang === "zh"
        ? /本轮审查已全部回传/
        : /All reviewers for this round have reported/,
    );

    for (const role of ["code-reviewer", "plan-reviewer"] as const) {
      const finalReviewer = buildBridgedSubagentResultPrompt({
        childAgentId: "rev-2",
        role,
        title: "Reviewer #2",
        outcomeKind: "completed",
        summary: "REQUEST_CHANGES\n- blocking: rare async coincidence",
        remainingInFlightIds: [],
        lang,
      });
      assert.match(
        finalReviewer,
        lang === "zh"
          ? /本轮审查已全部回传[\s\S]*实际风险 vs 改动代价[\s\S]*降级为 `advice:`[\s\S]*R1 已 `APPROVE` 的审查员在局部返工 R2 中不要重派/
          : /All reviewers for this round have reported[\s\S]*real risk vs\. fix complexity[\s\S]*downgrade[\s\S]*`advice:`[\s\S]*do not re-dispatch reviewers who already `APPROVE`d in R1/,
      );
      assert.doesNotMatch(finalReviewer, /修复熵增|fix entropy/i);
    }

    const failedReviewer = buildBridgedSubagentResultPrompt({
      childAgentId: "rev-2",
      role: "code-reviewer",
      title: "Code Reviewer #2",
      outcomeKind: "failed",
      summary: "Error: You've hit your 5-hour limit",
      remainingInFlightIds: [],
      extraHint: "Use slot=3 instead.",
      lang,
    });
    assert.match(failedReviewer, /Use slot=3 instead\./);
    assert.doesNotMatch(
      failedReviewer,
      lang === "zh"
        ? /本轮审查已全部回传/
        : /All reviewers for this round have reported/,
    );

    const finishedDeveloper = buildBridgedSubagentResultPrompt({
      childAgentId: "dev-1",
      role: "developer",
      title: "Developer",
      outcomeKind: "completed",
      summary: "All tests pass.",
      remainingInFlightIds: [],
      lang,
    });
    assert.doesNotMatch(
      finishedDeveloper,
      lang === "zh"
        ? /本轮审查已全部回传/
        : /All reviewers for this round have reported/,
    );
  }
});

test("provider-adapted tool names render exact callable MCP names across Antigravity, Claude, Codex, and default", () => {
  assert.equal(
    formatPaseoToolName("paseo_team_dispatch", "antigravity"),
    "mcp_paseo_paseo_team_dispatch",
  );
  assert.equal(
    formatPaseoToolName("paseo_team_dispatch", "claude/claude-opus-5-5"),
    "mcp__paseo__paseo_team_dispatch",
  );
  assert.equal(
    formatPaseoToolName("respond_to_permission", "codex"),
    "mcp__paseo__respond_to_permission",
  );
  assert.equal(
    formatPaseoToolName("paseo_team_dispatch"),
    "paseo_team_dispatch",
  );

  const agyHint = buildCoordinatorRosterHint("antigravity");
  assert.match(agyHint, /mcp_paseo_paseo_team_roster/);
  assert.match(agyHint, /mcp_paseo_paseo_team_dispatch/);
  assert.match(agyHint, /call_mcp_tool/);

  const claudeGuide = buildCoordinatorTeamGuide({
    teamName: "Standard",
    rosterLines: ['- Developer: `role="developer"`'],
    provider: "claude",
    lang: "zh",
  });
  assert.match(claudeGuide, /mcp__paseo__paseo_team_dispatch/);
  assert.match(claudeGuide, /mcp__paseo__paseo_team_roster/);
  assert.match(claudeGuide, /mcp__paseo__get_agent_activity/);

  const agyQuestion = buildCoordinatorSubagentQuestionNotice({
    role: "developer",
    agentId: "dev-1",
    title: "Developer",
    requestId: "req-q1",
    inputJson: '{"questions":[{"title":"Pick one"}]}',
    coordinatorProvider: "antigravity",
    lang: "zh",
  });
  assert.match(agyQuestion, /mcp_paseo_respond_to_permission/);
  assert.match(agyQuestion, /req-q1/);
  assert.match(agyQuestion, /不要改用 `mcp_paseo_paseo_team_dispatch`/);
});

test("buildMergedBatchResultPrompt preserves every member entry and highlights ALL APPROVED when unanimous", () => {
  const allApprovedZh = buildMergedBatchResultPrompt({
    members: [
      {
        childAgentId: "rev-1",
        role: "code-reviewer",
        title: "Code Reviewer #1",
        outcomeKind: "completed",
        summary: "APPROVE\nLooks clean.",
        verdict: "APPROVE",
        hasBlockingItems: false,
      },
      {
        childAgentId: "rev-2",
        role: "code-reviewer",
        title: "Code Reviewer #2",
        outcomeKind: "completed",
        summary: "APPROVE\nadvice: minor rename",
        verdict: "APPROVE",
        hasBlockingItems: false,
      },
    ],
    remainingInFlightIds: [],
    lang: "zh",
  });
  assert.match(allApprovedZh, /\[Team 并行结果汇总\]/);
  assert.match(allApprovedZh, /全部 APPROVE/);
  assert.match(allApprovedZh, /rev-1/);
  assert.match(allApprovedZh, /rev-2/);

  const mixedEn = buildMergedBatchResultPrompt({
    members: [
      {
        childAgentId: "rev-1",
        role: "code-reviewer",
        title: "Code Reviewer #1",
        outcomeKind: "completed",
        summary: "APPROVE",
        verdict: "APPROVE",
        hasBlockingItems: false,
      },
      {
        childAgentId: "rev-2",
        role: "code-reviewer",
        title: "Code Reviewer #2",
        outcomeKind: "completed",
        summary: "REQUEST_CHANGES\nblocking: src/a.ts:9 null crash",
        verdict: "REQUEST_CHANGES",
        hasBlockingItems: true,
      },
    ],
    remainingInFlightIds: [],
    lang: "en",
  });
  assert.doesNotMatch(mixedEn, /ALL APPROVED/);
  assert.match(mixedEn, /All reviewers for this round have reported/);
  assert.match(mixedEn, /null crash/);

  const timeoutFlush = buildMergedBatchResultPrompt({
    members: [
      {
        childAgentId: "dev-1",
        role: "developer",
        title: "Developer A",
        outcomeKind: "completed",
        summary: "Module A done.",
      },
    ],
    remainingInFlightIds: ["dev-2"],
    flushReason: "timeout",
    lang: "zh",
  });
  assert.match(timeoutFlush, /等待超时/);
  assert.match(timeoutFlush, /`dev-2`/);
});

test("fresh coordinator checklist request and takeover prompts preserve verbatim checklist and wait for user", () => {
  const reqZh = buildFreshCoordinatorChecklistRequestPrompt("zh");
  assert.ok(reqZh.includes(FRESH_COORDINATOR_CHECKLIST_MARKER_ZH));
  assert.match(reqZh, /不修改任何文件/);
  assert.match(reqZh, /零遗漏的完整交接清单/);

  const reqEn = buildFreshCoordinatorChecklistRequestPrompt("en");
  assert.ok(reqEn.includes(FRESH_COORDINATOR_CHECKLIST_MARKER_EN));
  assert.match(reqEn, /Do NOT edit any files/);
  assert.match(reqEn, /lossless handoff checklist/i);

  const takeoverZh = buildFreshCoordinatorTakeoverPrompt({
    fromAgentId: "coord-old",
    modelLabel: "antigravity/gemini-4-neon",
    checklist: "1. 目标：完成 Phase 3\n2. 约束：严禁改 UI",
    preservedSubagents: [
      {
        agentId: "dev-1",
        role: "developer",
        modelBadge: "codex/gpt-6",
        status: "running",
        title: "Developer",
      },
    ],
    inFlightSubagentIds: ["dev-1"],
    targetProvider: "antigravity",
    lang: "zh",
  });
  assert.match(takeoverZh, /\[Team 新主控接手\]/);
  assert.match(takeoverZh, /严禁改 UI/);
  assert.match(takeoverZh, /mcp_paseo_paseo_team_dispatch/);
  assert.match(takeoverZh, /等待用户下一步指令/);

  const takeoverEn = buildFreshCoordinatorTakeoverPrompt({
    fromAgentId: "coord-old",
    modelLabel: "claude/claude-opus-5-5",
    checklist: "1. Goal: ship v2\n2. Non-goal: keep UI untouched",
    preservedSubagents: [],
    inFlightSubagentIds: [],
    targetProvider: "claude",
    lang: "en",
  });
  assert.match(takeoverEn, /\[Team Fresh Coordinator Takeover\]/);
  assert.match(takeoverEn, /keep UI untouched/);
  assert.match(takeoverEn, /mcp__paseo__paseo_team_dispatch/);
  assert.match(takeoverEn, /wait for the user's next instruction/i);
});
