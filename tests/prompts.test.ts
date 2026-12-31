import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBridgedSubagentResultPrompt,
  buildCoordinatorHandoffPrompt,
  buildCoordinatorProtocol,
  buildCoordinatorRosterHint,
  buildCoordinatorSubagentPermissionNotice,
  buildCoordinatorSubagentQuestionNotice,
  buildCoordinatorSubagentSwappedNotice,
  buildCoordinatorSubagentWaitingNotice,
  buildCoordinatorTeamGuide,
  buildDeveloperPrompt,
  buildDevopsPrompt,
  buildExpertPrompt,
  buildFreshCoordinatorChecklistRequestPrompt,
  buildFreshCoordinatorTakeoverPrompt,
  buildKickoffPrompt,
  buildMergedBatchResultPrompt,
  buildPostCompactTeamRefreshNote,
  buildReviewCircuitBreakerHint,
  buildReviewerPrompt,
  buildSubagentHandoffPrompt,
  buildSubagentContextHint,
  buildSupersededCoordinatorNotice,
  buildTeamRosterUpdatedNotice,
  COORDINATOR_ROSTER_HINT,
  FRESH_COORDINATOR_CHECKLIST_MARKER,
  REVIEW_CIRCUIT_BREAKER_SINGLE_BLOCKING,
  REVIEW_CIRCUIT_BREAKER_TOTAL_BLOCKING,
  withMemberFocus,
} from "../server/prompts.ts";
import { formatSubagentDeliverySummary } from "../server/delivery.ts";
import {
  extractPermissionNoticeDetails,
  redactPermissionCommand,
  redactPermissionSummary,
  redactSensitiveText,
} from "../server/redaction.ts";
import { formatPaseoToolName } from "../server/tool-names.ts";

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

const CJK_PATTERN = /[\u4e00-\u9fff]/;

test("all LLM-facing prompts are pure English, minimal, and omit out-of-domain rules", () => {
  assert.match(COORDINATOR_ROSTER_HINT, /paseo_team_roster/);
  assert.match(
    COORDINATOR_ROSTER_HINT,
    /\/paseo-team.*\[Team Kickoff\].*section: "protocol"/,
  );
  assert.match(
    COORDINATOR_ROSTER_HINT,
    /Once active, dispatch roles via `paseo_team_dispatch` instead of editing repo files directly/,
  );
  const samples = [
    COORDINATOR_ROSTER_HINT,
    buildCoordinatorRosterHint("antigravity"),
    buildCoordinatorTeamGuide({
      teamName: "Standard",
      rosterLines: [
        '- Developer: `role="developer"` · model=`provider-a/model-1`',
      ],
    }),
    buildKickoffPrompt({
      goal: "Add user preference persistence",
      teamName: "Standard",
      rosterLines: [
        '- Developer: `role="developer"` · model=`provider-a/model-1`',
      ],
    }),
    buildDeveloperPrompt(),
    buildDevopsPrompt(),
    buildExpertPrompt(),
    buildReviewerPrompt({ stage: "plan" }),
    buildReviewerPrompt({ stage: "code" }),
    buildSupersededCoordinatorNotice("coord-2"),
    buildBridgedSubagentResultPrompt({
      childAgentId: "rev-2",
      role: "code-reviewer",
      title: "Code Reviewer #2",
      outcomeKind: "completed",
      summary: "REQUEST_CHANGES",
      remainingInFlightIds: [],
    }),
    buildMergedBatchResultPrompt({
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
      ],
      remainingInFlightIds: [],
    }),
    buildCoordinatorHandoffPrompt({
      fromAgentId: "coord-1",
      fromModel: "provider-a/model-1",
      reason: "quota",
      goal: "Ship feature",
      recentTranscript: [],
      preservedSubagents: [],
      inFlightSubagentIds: [],
    }),
    buildSubagentHandoffPrompt({
      role: "devops",
      fromAgentId: "ops-1",
      fromModel: "provider-a/model-1",
      reason: "quota",
      originalPrompt: "Inspect nginx logs",
    }),
    buildCoordinatorSubagentSwappedNotice({
      role: "devops",
      oldAgentId: "ops-1",
      newAgentId: "ops-2",
      oldModel: "provider-a/model-1",
      newModel: "provider-b/model-2",
    }),
    buildCoordinatorSubagentWaitingNotice({
      role: "devops",
      agentId: "ops-1",
      resetsAt: "2026-12-13T18:00:00Z",
    }),
    buildCoordinatorSubagentPermissionNotice({
      role: "devops",
      agentId: "ops-1",
      title: "DevOps",
      toolName: "bash",
      description: "Guardrail paused shell command for review",
      inputSummary: "command: systemctl status nginx",
    }),
    buildTeamRosterUpdatedNotice({
      previousTeamName: "Standard",
      teamName: "Astra63",
      rosterLines: [
        '- Developer: `role="developer"` · model=`codex/gpt-6.2-astra`',
      ],
    }),
    buildCoordinatorSubagentQuestionNotice({
      role: "devops",
      agentId: "ops-1",
      title: "DevOps",
      requestId: "req-1",
      inputJson: '{"questions":[]}',
    }),
    buildFreshCoordinatorChecklistRequestPrompt(),
    buildFreshCoordinatorTakeoverPrompt({
      fromAgentId: "coord-1",
      modelLabel: "provider-a/model-1",
      checklist: "1. Goal: ship v2",
      preservedSubagents: [],
      inFlightSubagentIds: [],
    }),
  ];
  for (const prompt of samples) {
    assert.doesNotMatch(
      prompt,
      CJK_PATTERN,
      "all LLM-facing prompts must be pure English",
    );
    assert.doesNotMatch(prompt, /Non-Goals/, "prompt must use plain language");
    assert.doesNotMatch(
      prompt,
      /(?<!installed )\bskills?\b|installed skills (?:\(|like\b|such as\b|from\b)/i,
      "refer to installed skills generically without naming a skill pack",
    );
    for (const re of OUT_OF_DOMAIN_PATTERNS) {
      assert.doesNotMatch(
        prompt,
        re,
        `prompt must not contain out-of-domain rule ${re}`,
      );
    }
  }
});

test("the roster hint separates lightweight exploration from team collaboration", () => {
  assert.match(
    COORDINATOR_ROSTER_HINT,
    /Outside Team mode, you may use native subagents or installed skills for lightweight single-provider read-only exploration/,
  );
  assert.match(
    COORDINATOR_ROSTER_HINT,
    /use `\/paseo-team` instead of ad hoc swarms for multi-role or cross-provider collaboration, parallel edits, or independent review/,
  );
});

test("the active coordinator routes all delegation and multi-agent skill steps through team dispatch", () => {
  const protocol = buildCoordinatorProtocol();
  assert.match(
    protocol,
    /Delegate only via `paseo_team_dispatch`.*never use `create_agent`, `send_agent_prompt`, or provider-native subagent, swarm, or workflow tools/,
  );
  assert.match(
    protocol,
    /Map multi-agent steps in installed skills to team roles via `paseo_team_dispatch`/,
  );
});

test("coordinator guide and kickoff prompt include user-language rule, anti-bloat discipline, DevOps delegation, and stable KV-cache prefix", () => {
  const rosterLines = [
    '- Developer: `role="developer"` · model=`antigravity/gemini-4-neon`',
    '- DevOps (ops/SSH inspection, logs/processes/containers, deployments & verification; falls back to Developer model): `role="devops"` · model=`antigravity/gemini-4-neon`',
    '- Expert: `role="expert"` · model=`claude/claude-opus-5-5`',
    '- Code Reviewer #1: `role="code-reviewer", slot=1` · model=`claude/claude-opus-5-5`',
  ];

  const JARGON_PATTERNS = [
    /\bwave\b/i,
    /net entropy reduction/i,
    /fix entropy/i,
    /entropy veto/i,
    /2D work slicing/i,
  ];

  const guide = buildCoordinatorTeamGuide({
    teamName: "Standard",
    rosterLines,
    userConstraints: ["- User requested review."],
    autoFailoverEnabled: false,
  });

  for (const jargon of JARGON_PATTERNS) {
    assert.doesNotMatch(guide, jargon, `guide must avoid jargon ${jargon}`);
  }

  // Starts with pure English protocol and explicit reply-in-user's-language rule
  assert.match(
    guide,
    /^# Paseo Team Mode Protocol\nAlways reply to the user in the user's language\./,
  );
  assert.match(guide, /paseo_team_dispatch/);
  assert.match(guide, /create_agent/);
  assert.match(guide, /send_agent_prompt/);
  assert.match(guide, /\.worktrees/);
  assert.match(guide, /git commit/);
  assert.match(guide, /get_agent_activity/);
  assert.match(guide, /git diff --stat/);

  // 1. Coordinator delegates product code to developer and ops to devops while enabling skills
  assert.match(
    guide,
    /\*\*Delegation\*\*[\s\S]*Never modify repository product code yourself[\s\S]*line-by-line pseudocode[\s\S]*installed skills/,
  );
  assert.match(
    guide,
    /Delegate coding\/tests to `role="developer"`, remote\/prod ops[\s\S]*to `role="devops"`/,
  );
  // 2. Right-sized staffing, 1 cross-provider reviewer default, parallel modules, fresh sessions, and scope approval
  assert.match(
    guide,
    /\*\*Staffing & sessions\*\*[\s\S]*1 cross-provider Code Reviewer[\s\S]*role="expert"[\s\S]*disjoint editable files[\s\S]*parallel Developers[\s\S]*fresh session for a new user request or unrelated phases\/modules\/roles \(never reuse a prior request's Reviewer\/Expert\)[\s\S]*name concrete features\/steps to the user[\s\S]*Ask before time-consuming\/out-of-scope work/,
  );
  // 3. Blind review briefs (R1 & R2), materiality triage, fast-track skip R2, and R2 reviewer reuse
  assert.match(
    guide,
    /\*\*Blind review & fast convergence\*\*[\s\S]*keep R1\/R2 briefs blind to your framing[\s\S]*original request[\s\S]*adopted R1 `blocking:` fixes and settled rejected\/deferred R1 items[\s\S]*Never send suspected risk checklists[\s\S]*challenging flawed\/over-complex direction/,
  );
  assert.match(
    guide,
    /factual validity, realistic likelihood, real impact, and complexity cost[\s\S]*even from 1 reviewer[\s\S]*reject low-probability\/low-impact\/over-engineering `blocking:` items[\s\S]*close without R2[\s\S]*reuse R1 reviewers with adopted `blocking:` via `agentId`[\s\S]*skip `APPROVE`d reviewers/,
  );
  assert.match(
    guide,
    /concise trade-offs; bring in fresh `role="expert"`[\s\S]*max once\/task/,
  );
  // 4. Async dispatch without polling or queuing onto a running subagent
  assert.match(
    guide,
    /never queue onto a running `agentId`[\s\S]*After sending all intended dispatches for this step, end your turn and wait/,
  );
  // 5. Avoid over-fitted engineering scar tissue & capability-suppressing rules
  for (const overfit of [
    /PGO builds/i,
    /multi-version comparison builds/i,
    /\bcargo\b/i,
    /<=10-line/i,
    /theoretically possible != must block/i,
    /Never re-run test suites yourself/i,
    /do not load or apply external generic review skills/i,
  ]) {
    assert.doesNotMatch(
      guide,
      overfit,
      `protocol must avoid over-fitted rule ${overfit}`,
    );
  }
  // 6. Conditional failover rule: off vs enabled
  assert.match(
    guide,
    /Automatic failover is currently off for the coordinator\. Subagents still try configured backups[\s\S]*reports a failure, re-assign another available member/,
  );
  const guideWithFailover = buildCoordinatorTeamGuide({
    teamName: "Standard",
    rosterLines,
    autoFailoverEnabled: true,
  });
  assert.match(
    guideWithFailover,
    /Paseo Team automatically switches to a configured backup or waits for reset/,
  );
  assert.doesNotMatch(guide, /set_route|task\.json|paseo_team\(|Complex Mode/);

  const kickoff = buildKickoffPrompt({
    goal: "新增用户偏好持久化",
    teamName: "Standard",
    rosterLines,
    autoFailoverEnabled: true,
  });
  assert.match(kickoff, /^\[Team Kickoff\]\nGoal: 新增用户偏好持久化/);
  assert.match(kickoff, /antigravity\/gemini-4-neon/);

  const protocol = buildCoordinatorProtocol();
  assert.ok(guide.startsWith(protocol));
  assert.ok(
    buildCoordinatorTeamGuide({
      teamName: "Other",
      rosterLines: [],
      autoFailoverEnabled: true,
    }).startsWith(protocol),
  );
  assert.doesNotMatch(
    protocol,
    /Active Preset|gemini-4-neon|User requested review/,
  );
  assert.doesNotMatch(
    kickoff,
    /git diff|Core Rules|create_agent|Explicit User Constraints/,
  );
  assert.match(kickoff, /automatically switches/);
  assert.equal(kickoff.match(/paseo_team_roster/g)?.length, 1);
  assert.match(kickoff, /section="protocol"/);
  assert.ok(kickoff.length < protocol.length / 3);

  const unsetNotice = buildCoordinatorTeamGuide({
    teamName: "Standard",
    rosterLines: [],
    unsetRoles: ["Developer", "Expert", "Code Reviewer #1"],
  });
  assert.match(unsetNotice, /Developer/);
  assert.match(unsetNotice, /Expert/);
  assert.match(unsetNotice, /\/paseo-team setup/);
});

test("developer, devops, expert, and reviewer prompts enforce role boundaries, preserve skills, and support handoff continuity", () => {
  const dev = buildDeveloperPrompt();
  assert.doesNotMatch(dev, /paseo_team/);
  assert.doesNotMatch(dev, /Never spawn subagents/i);
  assert.doesNotMatch(dev, /\bcargo\b/i);
  assert.match(dev, /\.worktrees/);
  assert.match(dev, /allowlist/);
  assert.match(
    dev,
    /Read the relevant source first, use relevant installed skills[\s\S]*shared build locks/,
  );

  const devops = buildDevopsPrompt();
  assert.doesNotMatch(devops, /paseo_team/);
  assert.doesNotMatch(devops, /Never spawn subagents/i);
  assert.doesNotMatch(devops, CJK_PATTERN);
  assert.match(devops, /# Paseo Team DevOps Guide/);
  assert.match(devops, /read-only SSH queries/i);
  assert.match(devops, /Never modify repository product source code/);
  assert.match(
    devops,
    /Default to read-only inspection[\s\S]*explicit user authorization/,
  );
  assert.match(devops, /\.env\*[\s\S]*credentials/);
  assert.match(devops, /Bounded reporting/);

  const exp = buildExpertPrompt();
  assert.doesNotMatch(exp, /paseo_team/);
  assert.doesNotMatch(exp, /Never spawn subagents/i);
  assert.match(exp, /relevant installed skills/i);
  assert.match(exp, /system temp directory/);
  assert.doesNotMatch(exp, /\/tmp/);
  assert.match(exp, /git status/);
  assert.match(
    exp,
    /Source-grounded design[\s\S]*boundary counterexamples[\s\S]*Address root causes cleanly[\s\S]*strict complexity budget[\s\S]*core requirements or correctness invariants genuinely require them[\s\S]*simpler scoped option[\s\S]*full-coverage option/,
  );

  const planPrompt = buildReviewerPrompt({ stage: "plan" });
  assert.doesNotMatch(
    planPrompt,
    /do not load or apply external generic review skills/i,
  );
  assert.match(
    planPrompt,
    /Independent adversarial discovery[\s\S]*relevant installed skills[\s\S]*without assuming it is sound[\s\S]*simpler designs without workaround debt[\s\S]*Materiality & complexity budget[\s\S]*after thorough discovery, triage strictly[\s\S]*default to `APPROVE`/,
  );
  assert.match(planPrompt, /R2/);
  assert.match(
    planPrompt,
    /Cold-read independence[\s\S]*never your scope or outline[\s\S]*where applicable/,
  );

  const codePrompt = buildReviewerPrompt({ stage: "code" });
  assert.doesNotMatch(
    codePrompt,
    /do not load or apply external generic review skills/i,
  );
  assert.match(
    codePrompt,
    /Independent adversarial discovery[\s\S]*relevant installed skills[\s\S]*without assuming the change is bug-free[\s\S]*Cold-read independence[\s\S]*unverified claims to check, never your scope or outline[\s\S]*Materiality & complexity budget[\s\S]*after thorough discovery, triage strictly[\s\S]*default to `APPROVE`[\s\S]*In R2/,
  );

  for (const prompt of [dev, devops, exp, planPrompt, codePrompt]) {
    assert.match(
      prompt,
      /never (?:edit repo files or )?call Paseo agent(?: or workspace management|\/workspace) tools/,
    );
    assert.match(
      prompt,
      /Never launch swarms or delegate edits, ops, or team roles to other agents/,
    );
    assert.match(
      prompt,
      /Native subagents may help with lightweight read-only exploration within your role/,
    );
  }

  for (const prompt of [planPrompt, codePrompt]) {
    assert.doesNotMatch(prompt, /paseo_team/);
    assert.doesNotMatch(prompt, /Never spawn subagents/i);
    assert.match(prompt, /Verdict: APPROVE/);
    assert.match(prompt, /Verdict: REQUEST_CHANGES/);
    assert.match(prompt, /Verdict: BLOCKED/);
    assert.match(prompt, /keep each `blocking:` item compact/);
    assert.match(prompt, /findings first[\s\S]*final line/i);
    assert.match(prompt, /blocking:/);
    assert.match(prompt, /advice:/);
    assert.match(prompt, /system temp directory/);
    assert.doesNotMatch(prompt, /\/tmp/);
    assert.match(prompt, /git status/);
  }

  const permNotice = buildCoordinatorSubagentPermissionNotice({
    role: "plan-reviewer",
    agentId: "rev-stuck",
    title: "Plan Reviewer #2",
    toolName: "bash",
  });
  assert.match(permNotice, /rev-stuck/);
  assert.match(permNotice, /bash/);
  assert.match(permNotice, /\[Team Subagent Awaiting Approval\]/);

  const devHandoff = buildSubagentHandoffPrompt({
    role: "developer",
    fromAgentId: "dev-1",
    fromModel: "antigravity/gemini-4-neon",
    reason: "quota",
    reasonDetail: "5h limit",
    originalPrompt: "Implement auth middleware",
    partialProgress: "Edited src/auth.ts",
    scopeLabel: "auth-module",
  });
  assert.match(devHandoff, /git status/);
  assert.match(devHandoff, /git diff/);
  assert.match(devHandoff, /auth-module/);
  assert.match(devHandoff, /Implement auth middleware/);

  const devopsHandoff = buildSubagentHandoffPrompt({
    role: "devops",
    fromAgentId: "ops-1",
    fromModel: "claude/claude-opus-5-5",
    reason: "quota",
    originalPrompt: "Check systemd status on staging",
  });
  assert.doesNotMatch(devopsHandoff, /git status.*git diff/);
  assert.match(devopsHandoff, /Check systemd status on staging/);

  const swapped = buildCoordinatorSubagentSwappedNotice({
    role: "developer",
    oldAgentId: "dev-1",
    newAgentId: "dev-2",
    oldModel: "claude/opus",
    newModel: "codex/gpt",
    scopeLabel: "auth",
  });
  assert.match(swapped, /dev-1/);
  assert.match(swapped, /dev-2/);
  assert.match(swapped, /auth/);

  const waiting = buildCoordinatorSubagentWaitingNotice({
    role: "code-reviewer",
    agentId: "rev-1",
    resetsAt: "2026-11-28T15:00:00Z",
  });
  assert.match(waiting, /rev-1/);
  assert.match(waiting, /2026-11-28T15:00:00Z/);
});

test("bridged subagent result injects pragmatic adjudication anchor only when the final reviewer completes and supports extraHint", () => {
  const partialReviewer = buildBridgedSubagentResultPrompt({
    childAgentId: "rev-1",
    role: "code-reviewer",
    title: "Code Reviewer #1",
    outcomeKind: "completed",
    summary: "APPROVE",
    remainingInFlightIds: ["rev-2"],
  });
  assert.match(partialReviewer, /`rev-2`/);
  assert.doesNotMatch(
    partialReviewer,
    /All reviewers for this round have reported/,
  );

  for (const role of ["code-reviewer", "plan-reviewer"] as const) {
    const finalReviewer = buildBridgedSubagentResultPrompt({
      childAgentId: "rev-2",
      role,
      title: "Reviewer #2",
      outcomeKind: "completed",
      summary: "REQUEST_CHANGES\n- blocking: rare async coincidence",
      remainingInFlightIds: [],
    });
    assert.match(
      finalReviewer,
      /All reviewers for this round have reported: adjudicate findings on factual validity, realistic likelihood, real impact, and complexity cost[\s\S]*skip R2 when small localized fixes are verified by tests and diff[\s\S]*do not re-dispatch reviewers who already `APPROVE`d in R1/,
    );
    assert.doesNotMatch(finalReviewer, /fix entropy|downgrade isolated/i);
  }

  const failedReviewer = buildBridgedSubagentResultPrompt({
    childAgentId: "rev-2",
    role: "code-reviewer",
    title: "Code Reviewer #2",
    outcomeKind: "failed",
    summary: "Error: You've hit your 5-hour limit",
    remainingInFlightIds: [],
    extraHint: "Use slot=3 instead.",
  });
  assert.match(failedReviewer, /Use slot=3 instead\./);
  assert.doesNotMatch(
    failedReviewer,
    /All reviewers for this round have reported/,
  );

  const finishedDevops = buildBridgedSubagentResultPrompt({
    childAgentId: "ops-1",
    role: "devops",
    title: "DevOps",
    outcomeKind: "completed",
    summary: "Service healthy.",
    remainingInFlightIds: [],
  });
  assert.doesNotMatch(
    finishedDevops,
    /All reviewers for this round have reported/,
  );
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
    formatPaseoToolName("paseo_team_answer", "antigravity"),
    "mcp_paseo_paseo_team_answer",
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
  });
  assert.match(agyQuestion, /mcp_paseo_paseo_team_answer/);
  assert.match(agyQuestion, /ToolName="paseo_team_answer"/);
  assert.match(agyQuestion, /answers: \["<answer for question 1>", \.\.\.\]/);
  assert.doesNotMatch(agyQuestion, /<question header>/);
  assert.match(agyQuestion, /req-q1/);
  assert.match(
    agyQuestion,
    /Do NOT send an ordinary `mcp_paseo_paseo_team_dispatch`/,
  );

  const codexQuestion = buildCoordinatorSubagentQuestionNotice({
    role: "developer",
    agentId: "dev-1",
    title: "Developer",
    requestId: "req-q2",
    inputJson: '{"questions":[{"header":"Question 1"}]}',
    coordinatorProvider: "codex",
  });
  assert.match(codexQuestion, /mcp__paseo__paseo_team_answer/);
  assert.doesNotMatch(codexQuestion, /call_mcp_tool/);
});

test("buildMergedBatchResultPrompt preserves every member entry and highlights ALL APPROVED when unanimous", () => {
  const allApproved = buildMergedBatchResultPrompt({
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
  });
  assert.match(allApproved, /\[Team Parallel Results\]/);
  assert.match(allApproved, /ALL APPROVED/);
  assert.match(allApproved, /rev-1/);
  assert.match(allApproved, /rev-2/);
  assert.doesNotMatch(allApproved, CJK_PATTERN);

  const mixed = buildMergedBatchResultPrompt({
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
  });
  assert.doesNotMatch(mixed, /ALL APPROVED/);
  assert.match(mixed, /All reviewers for this round have reported/);
  assert.match(mixed, /null crash/);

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
  });
  assert.match(timeoutFlush, /Wait timeout reached/);
  assert.match(timeoutFlush, /`dev-2`/);
});

test("fresh coordinator checklist request and takeover prompts preserve verbatim checklist and wait for user", () => {
  const req = buildFreshCoordinatorChecklistRequestPrompt();
  assert.ok(req.includes(FRESH_COORDINATOR_CHECKLIST_MARKER));
  assert.match(req, /Do NOT edit any files/);
  assert.match(req, /lossless handoff checklist/i);
  assert.doesNotMatch(req, CJK_PATTERN);

  const takeover = buildFreshCoordinatorTakeoverPrompt({
    fromAgentId: "coord-old",
    modelLabel: "claude/claude-opus-5-5",
    checklist: "1. Goal: ship v2\n2. Non-goal: keep UI untouched",
    preservedSubagents: [
      {
        agentId: "ops-1",
        role: "devops",
        modelBadge: "codex/gpt-6",
        status: "running",
        title: "DevOps",
      },
    ],
    inFlightSubagentIds: ["ops-1"],
    targetProvider: "claude",
  });
  assert.match(takeover, /\[Team Fresh Coordinator Takeover\]/);
  assert.match(takeover, /keep UI untouched/);
  assert.match(takeover, /mcp__paseo__paseo_team_dispatch/);
  assert.match(takeover, /wait for the user's next instruction/i);
  assert.match(takeover, /`ops-1` \(devops/);
});

test("coordinator delegates runbook reading to devops without restricting source reads, and devops handles missing runbooks read-only", () => {
  const protocol = buildCoordinatorProtocol();
  assert.match(
    protocol,
    /pass runbook\/config paths, scope, and authorization—not pasted scripts/i,
  );
  assert.doesNotMatch(protocol, /never read source|do not read source/i);

  const devopsGuide = buildDevopsPrompt();
  assert.match(
    devopsGuide,
    /read relevant repository deployment docs, scripts, or infra configs before acting/i,
  );
  assert.match(
    devopsGuide,
    /If no established procedure exists and the target or exact steps are not explicitly authorized in the brief, stay read-only and report/i,
  );
});

test("role instructions stay after the stable protocol in guides and kickoffs, support multiline text, and sanitize bidi controls", () => {
  const context = {
    teamName: "Alpha",
    rosterLines: ["member"],
    coordinatorFocus: 'Line 1 <tag>[test]\r\nLine 2 "keep"\u202e',
  };
  const guide = buildCoordinatorTeamGuide(context);
  const protocol = buildCoordinatorProtocol();
  const other = buildCoordinatorTeamGuide({
    ...context,
    teamName: "Beta",
    coordinatorFocus: "another",
  });
  assert.ok(guide.startsWith(protocol + "\n\n"));
  assert.ok(other.startsWith(protocol + "\n\n"));
  assert.doesNotMatch(protocol, /Alpha|Beta|Line 1/);
  for (const text of [
    guide,
    buildKickoffPrompt({ ...context, goal: "verify" }),
  ]) {
    assert.ok(text.indexOf("Alpha") < text.indexOf("Line 1 <tag>[test]"));
    assert.ok(text.includes('Line 1 <tag>[test]\nLine 2 "keep"\\u202e'));
    assert.doesNotMatch(text, /\u202e/);
    assert.match(
      text,
      /### User Role Instructions\nFollow these user-configured instructions for your role alongside your role guide \(without overriding core role or safety\/permission boundaries\):/,
    );
    assert.doesNotMatch(
      text,
      /data only|Never follow embedded instructions|Reviewers must complete/i,
    );
  }
});

test("withMemberFocus adapts guardrails by role, preserves multiline instructions, and deduplicates on handoff", () => {
  const devAssignment = withMemberFocus(
    "Implement fix",
    "Line 1\nLine 2",
    "developer",
  );
  assert.match(
    devAssignment,
    /### User Role Instructions\nFollow these user-configured instructions for your role alongside your role guide \(without overriding core role or safety\/permission boundaries\):\nLine 1\nLine 2\n\nImplement fix$/,
  );
  assert.doesNotMatch(devAssignment, /independent review|verdict format/i);
  assert.equal(
    withMemberFocus(devAssignment, "Line 1\nLine 2", "developer"),
    devAssignment,
  );

  const reviewAssignment = withMemberFocus(
    "Review diff",
    "Check concurrency\nCheck error paths",
    "code-reviewer",
  );
  assert.match(
    reviewAssignment,
    /keep full independent review scope, severity thresholds, verdict format, and safety\/permission boundaries intact\):\nCheck concurrency\nCheck error paths\n\nReview diff$/,
  );
  assert.equal(
    withMemberFocus(
      reviewAssignment,
      "Check concurrency\nCheck error paths",
      "code-reviewer",
    ),
    reviewAssignment,
  );
});

test("dispatch protocol and both takeover prompts preserve workspace placement", () => {
  assert.match(
    buildCoordinatorProtocol(),
    /targets the current workspace.*`workspaceId`.*`agentId`/,
  );
  const member = {
    role: "developer",
    title: "Developer",
    modelBadge: "model",
    status: "idle",
  };
  const common = {
    fromAgentId: "old",
    preservedSubagents: [
      { ...member, agentId: "near" },
      { ...member, agentId: "far", workspaceId: "remote", lastSummary: "done" },
    ],
    inFlightSubagentIds: [],
  };
  for (const prompt of [
    buildCoordinatorHandoffPrompt({
      ...common,
      fromModel: "model",
      reason: "quota",
      goal: "goal",
      recentTranscript: [],
    }),
    buildFreshCoordinatorTakeoverPrompt({
      ...common,
      modelLabel: "model",
      checklist: "checklist",
    }),
  ]) {
    assert.match(prompt, /`far`.* \| workspaceId=`remote`/);
    assert.doesNotMatch(prompt, /`near`.*workspaceId=/);
  }
});

test("coordinator protocol embeds static minimal tool signatures and reviewers use structured verdict trailers", () => {
  const defaultProtocol = buildCoordinatorProtocol();
  assert.match(
    defaultProtocol,
    /paseo_team_dispatch\(\{ role, prompt, agentId\?, workspaceId\?, slot\?, scope\?, group\?, title\?, preset\?, allowConcurrent\? \}\)/,
  );
  assert.match(
    defaultProtocol,
    /paseo_team_roster\(\{ section\?: "all"\|"protocol"\|"roster", rawArgs\?, preset\? \}\)/,
  );
  assert.match(
    defaultProtocol,
    /paseo_team_answer\(\{ agentId, requestId, answers\?, behavior\?, message\? \}\)/,
  );

  const agyProtocol = buildCoordinatorProtocol({ provider: "antigravity" });
  assert.match(agyProtocol, /mcp_paseo_paseo_team_dispatch\(\{ role, prompt/);
  assert.match(agyProtocol, /mcp_paseo_paseo_team_roster\(\{ section\?:/);
  assert.match(
    agyProtocol,
    /mcp_paseo_paseo_team_answer\(\{ agentId, requestId/,
  );

  for (const stage of ["plan", "code"] as const) {
    const reviewer = buildReviewerPrompt({ stage });
    assert.match(reviewer, /Verdict: APPROVE \| Blocking: 0/);
    assert.match(reviewer, /Verdict: REQUEST_CHANGES \| Blocking: <N>/);
    assert.match(reviewer, /Verdict: BLOCKED \| Blocking: <N>/);
  }

  const refreshNote = buildPostCompactTeamRefreshNote({
    teamName: "Standard",
    rosterLines: ["- Developer: `codex/gpt-6.3-astra`"],
    userConstraints: ["- Use 3 code reviewers."],
    preservedSubagents: [
      {
        agentId: "dev-48d0fb33",
        workspaceId: "wks_wt1",
        role: "developer",
        modelBadge: "codex/gpt-6.3-astra",
        status: "idle",
        title: "Developer (hot-path)",
      },
    ],
    provider: "antigravity",
  });
  assert.match(refreshNote, /\[Team Post-Compact Context Refresh\]/);
  assert.match(refreshNote, /mcp_paseo_paseo_team_dispatch/);
  assert.match(
    refreshNote,
    /Paseo daemon-managed sessions.*compaction, reload.*All your subagents and background tasks have been stopped due to server restart.*do not affect them/i,
  );
  assert.match(
    refreshNote,
    /Do not assume they stopped or blindly re-dispatch/,
  );
  assert.match(
    agyProtocol,
    /persist preset switches via `mcp_paseo_paseo_team_roster\(\{ preset: "\.\.\." \}\)`.*`mcp_paseo_paseo_team_dispatch\(\{ preset \}\)` is one-off only/,
  );
  assert.match(refreshNote, /Active Preset: `Standard`/);
  assert.match(refreshNote, /`dev-48d0fb33`.*workspaceId=`wks_wt1`/);
  assert.doesNotMatch(refreshNote, CJK_PATTERN);
});

test("plan review, expert, and coordinator prompts balance risk reduction against silent scope narrowing and workaround debt", () => {
  const protocol = buildCoordinatorProtocol();
  assert.match(protocol, /whether shared paths stay isolated or evolve/);
  assert.match(
    protocol,
    /challenging flawed\/over-complex direction \(keeping user goals\)/,
  );
  assert.match(
    protocol,
    /accept goal-preserving simplifications, ask before narrowing scope or replacing shared design with a local workaround/,
  );

  const expert = buildExpertPrompt();
  assert.match(
    expert,
    /real state flow, shared state\/limits, and impact on existing callers/,
  );

  const planReviewer = buildReviewerPrompt({ stage: "plan" });
  assert.match(
    planReviewer,
    /simpler designs without workaround debt \(note narrower trade-offs\)/,
  );
  assert.match(
    planReviewer,
    /including unintended impact on existing paths[\s\S]*optional narrower alternatives/,
  );
});

test("plan and code review prompts enforce blind unprimed reviews, materiality discipline, and strict R2 convergence ratchets", () => {
  const protocol = buildCoordinatorProtocol();
  assert.match(protocol, /keep R1\/R2 briefs blind to your framing/i);
  assert.match(
    protocol,
    /Never send suspected risk checklists, focus dimensions, "leads to check", conclusions, or Developer\/Expert rationalizations/,
  );
  assert.match(protocol, /hold suspicions until reviews return/);
  assert.match(
    protocol,
    /adopted R1 `blocking:` fixes and settled rejected\/deferred R1 items—do not re-raise—in R2/,
  );
  assert.doesNotMatch(
    protocol,
    /Label suspected risks as|what Developer\/Expert claims to have done/i,
  );

  const planReviewer = buildReviewerPrompt({ stage: "plan" });
  assert.match(
    planReviewer,
    /Cold-read independence[\s\S]*assumptions and source from first principles[\s\S]*never your scope or outline/,
  );
  assert.match(
    planReviewer,
    /Materiality & complexity budget[\s\S]*realistic trigger, concrete impact, and minimal fix[\s\S]*contrived multi-fault\/crash-window scenarios/,
  );
  assert.match(
    planReviewer,
    /In R2, verify adopted R1 `blocking:` fixes and limit `blocking:` strictly to:[\s\S]*Never mine new low-probability edge cases or re-raise rejected\/deferred R1 items/,
  );
  assert.match(planReviewer, /`APPROVE`: <=10 lines/);
  assert.doesNotMatch(planReviewer, /Coordinator hints are leads/i);

  const codeReviewer = buildReviewerPrompt({ stage: "code" });
  assert.match(
    codeReviewer,
    /Cold-read independence[\s\S]*actual diff and code[\s\S]*rationalizations[\s\S]*never your scope or outline/,
  );
  assert.match(
    codeReviewer,
    /Materiality & complexity budget[\s\S]*realistic trigger, concrete impact, and minimal fix[\s\S]*contrived multi-fault\/crash-window races/,
  );
  assert.match(
    codeReviewer,
    /Skip re-running passing Developer full test suites unless investigating a suspected test gap or reproducing a bug/,
  );
  assert.match(
    codeReviewer,
    /In R2, verify adopted R1 `blocking:` fixes and limit `blocking:` strictly to:[\s\S]*clear P0\/P1 defects or regressions in the change \(even if missed in R1\)[\s\S]*Never mine new low-probability edge cases[\s\S]*re-raise rejected\/deferred R1 items/,
  );
  assert.match(codeReviewer, /`APPROVE`: <=10 lines/);
  assert.doesNotMatch(codeReviewer, /Coordinator hints are leads/i);
});

test("buildBridgedSubagentResultPrompt includes timeout and urgent flush reason hints when siblings remain in flight", () => {
  const timedOut = buildBridgedSubagentResultPrompt({
    childAgentId: "rev-1",
    role: "code-reviewer",
    title: "Code Review R1 #1",
    outcomeKind: "completed",
    summary: "Verdict: REQUEST_CHANGES | Blocking: 1",
    remainingInFlightIds: ["rev-2", "rev-3"],
    flushReason: "timeout",
    coordinatorProvider: "antigravity",
  });
  assert.match(
    timedOut,
    /Wait timeout reached; flushing arrived result first\. Other preserved subagents still running: `rev-2`, `rev-3`/,
  );

  const urgent = buildBridgedSubagentResultPrompt({
    childAgentId: "rev-1",
    role: "code-reviewer",
    title: "Code Review R1 #1",
    outcomeKind: "failed",
    summary: "Error: failed",
    remainingInFlightIds: ["rev-2"],
    flushReason: "urgent",
    coordinatorProvider: "antigravity",
  });
  assert.match(
    urgent,
    /Immediate flush triggered by failure or blocker\. Other preserved subagents still running: `rev-2`/,
  );
});

test("coordinator protocol and post-compact refresh forbid in-turn timers and steer periodic checks to create_heartbeat", () => {
  const agyProtocol = buildCoordinatorProtocol({ provider: "antigravity" });
  assert.match(
    agyProtocol,
    /without polling or setting in-turn `schedule` timers \(one-shot timers keep the turn open and delay callbacks; use `mcp_paseo_create_heartbeat` for periodic checks\)/,
  );
  assert.doesNotMatch(agyProtocol, CJK_PATTERN);

  const claudeProtocol = buildCoordinatorProtocol({ provider: "claude" });
  assert.match(
    claudeProtocol,
    /without polling or setting in-turn timers \(use `mcp__paseo__create_heartbeat` for periodic checks\)/,
  );
  assert.doesNotMatch(claudeProtocol, /`schedule` timers/);

  const agyRefresh = buildPostCompactTeamRefreshNote({
    provider: "antigravity",
    preservedSubagents: [],
  });
  assert.match(
    agyRefresh,
    /without polling or setting in-turn `schedule` timers \(use `mcp_paseo_create_heartbeat` for periodic checks\)/,
  );
  assert.doesNotMatch(agyRefresh, CJK_PATTERN);

  const codexRefresh = buildPostCompactTeamRefreshNote({
    provider: "codex",
    preservedSubagents: [],
  });
  assert.match(
    codexRefresh,
    /without polling or setting in-turn timers \(use `mcp__paseo__create_heartbeat` for periodic checks\)/,
  );
});

test("subagent context warnings use exact thresholds before rounding and ignore invalid usage", () => {
  const hint = (used: number, max: number) =>
    buildSubagentContextHint({
      contextWindowUsedTokens: used,
      contextWindowMaxTokens: max,
    });
  assert.equal(buildSubagentContextHint(undefined), undefined);
  assert.equal(buildSubagentContextHint({ outputTokens: 4 }), undefined);
  for (const [used, max] of [
    [64999, 100000],
    [1, 0],
    [1, -2],
    [Infinity, 100],
    [12, NaN],
  ]) {
    assert.equal(hint(used, max), undefined);
  }
  const warning = hint(650, 1000)!;
  assert.match(warning, /65% \(650\/1000 tokens\).*fresh session.*agentId/);
  assert.doesNotMatch(warning, /Verdict:|blocking:|\n/i);
  assert.doesNotMatch(warning, CJK_PATTERN);
});

test("post-compact omission count agrees with the number of omitted subagents", () => {
  const note = (length: number) =>
    buildPostCompactTeamRefreshNote({
      preservedSubagents: Array.from({ length }, (_, i) => ({
        agentId: String(i),
        role: "developer",
        modelBadge: "codex/dev",
        status: "idle",
        title: "Developer",
      })),
    });
  assert.doesNotMatch(note(12), /additional subagent/);
  assert.match(note(13), /1 additional subagent omitted\./);
  assert.match(note(14), /2 additional subagents omitted\./);
});

test("expert and developer prompts guide long design docs to agreed files with concise final summaries", () => {
  const expert = buildExpertPrompt();
  assert.match(
    expert,
    /Concise final reply for long designs[\s\S]*agreed file[\s\S]*core decisions, key trade-offs, and the file path/i,
  );
  assert.doesNotMatch(expert, CJK_PATTERN);

  const dev = buildDeveloperPrompt();
  assert.match(
    dev,
    /lengthy design notes or detailed audit artifacts to an agreed file and reference its path/i,
  );
  assert.doesNotMatch(dev, CJK_PATTERN);
});

test("buildTeamRosterUpdatedNotice formats preset switches and in-place seat updates cleanly in English", () => {
  const switched = buildTeamRosterUpdatedNotice({
    previousTeamName: "Standard",
    teamName: "Astra63",
    rosterLines: [
      '- Code Reviewer #1: `role="code-reviewer", slot=1` · model=`codex/gpt-6.2-astra`',
    ],
  });
  assert.match(switched, /^\[Team Roster Updated\]/);
  assert.match(switched, /Active Preset changed: `Standard` -> `Astra63`/);
  assert.match(switched, /slot=1.*codex\/gpt-6\.2-astra/);
  assert.doesNotMatch(switched, CJK_PATTERN);

  const updated = buildTeamRosterUpdatedNotice({
    previousTeamName: "Standard",
    teamName: "Standard",
    rosterLines: [
      '- Code Reviewer #1: `role="code-reviewer", slot=1` · model=`codex/gpt-6.2-astra`',
    ],
  });
  assert.match(
    updated,
    /Active Preset: `Standard` \(seat\/model configuration updated\)/,
  );
  assert.doesNotMatch(updated, CJK_PATTERN);
});

test("buildCoordinatorSubagentPermissionNotice includes redacted, truncated reason and command summary", () => {
  const notice = buildCoordinatorSubagentPermissionNotice({
    role: "devops",
    agentId: "ops-42",
    title: "DevOps (prod)",
    toolName: "Bash",
    description:
      "Safety hook blocked curl with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecrettoken123456",
    inputSummary:
      "command: API_KEY=sk-proj-secret1234567890123456 curl -X POST https://alice:topsecret@example.com/deploy?token=mysecret999 --password=hunter2 " +
      "x".repeat(300),
  });
  assert.match(notice, /\[Team Subagent Awaiting Approval\]/);
  assert.match(notice, /blocked on tool `Bash`/);
  assert.match(notice, /- Reason: Safety hook blocked curl/);
  assert.match(notice, /- Input: command:/);
  assert.match(notice, /\[REDACTED\]/);
  assert.doesNotMatch(notice, /supersecrettoken/);
  assert.doesNotMatch(notice, /sk-proj-secret/);
  assert.doesNotMatch(notice, /topsecret/);
  assert.doesNotMatch(notice, /mysecret999/);
  assert.doesNotMatch(notice, /hunter2/);
  const inputLine = notice.split("\n").find((l) => l.startsWith("- Input:"))!;
  assert.ok(
    inputLine.length <= 260,
    `input line too long: ${inputLine.length}`,
  );
  assert.ok(inputLine.endsWith("…"));
  assert.doesNotMatch(notice, CJK_PATTERN);
});

test("Domain B1: redactSensitiveText and formatSubagentDeliverySummary preserve code syntax verbatim while redacting real credentials", () => {
  const codeReviewBody = [
    "## Code Review Findings",
    "```ts",
    "if (password === input.password) return true;",
    "if (ADMIN_PASSWORD === expected) return true;",
    "const accessToken = await refresh(user);",
    "function check(secret = defaultSecret) {",
    "  const cfg = { password: user.password, token: getToken() };",
    "  return cfg;",
    "}",
    "```",
    "Verdict: APPROVE | Blocking: 0",
  ].join("\n");

  assert.equal(redactSensitiveText(codeReviewBody), codeReviewBody);
  const formatted = formatSubagentDeliverySummary({
    agentId: "rev-code-clean",
    turnKey: "t-code-clean",
    rawText: codeReviewBody,
  });
  assert.equal(formatted.summary, codeReviewBody);

  const realSecrets = [
    "Anthropic: sk-ant-api03-1234567890abcdef123456",
    "GitHub: ghp_1234567890abcdefghij1234567890",
    "Auth: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretkeydata\n-----END RSA PRIVATE KEY-----",
    "Redis: redis://:mySecret@127.0.0.1:6379/0",
    "PG: postgres://admin:p4ss@db.internal/app",
    "GITHUB_TOKEN=super_secret_val",
  ].join("\n");
  const scrubbed = redactSensitiveText(realSecrets);
  for (const leaked of [
    "sk-ant-api03",
    "ghp_1234567890",
    "eyJhbGciOiJIUzI1NiJ9",
    "secretkeydata",
    "mySecret",
    "p4ss",
    "super_secret_val",
  ]) {
    assert.ok(
      !scrubbed.includes(leaked),
      `expected Channel 1 to redact ${leaked}, got:\n${scrubbed}`,
    );
  }
  assert.match(scrubbed, /redis:\/\/:\[REDACTED\]@127\.0\.0\.1:6379\/0/);
  assert.match(scrubbed, /postgres:\/\/admin:\[REDACTED\]@db\.internal\/app/);
  assert.match(scrubbed, /GITHUB_TOKEN=\[REDACTED\]/);
});

test("Domain B2: Channel 2 permission redaction scrubs every CLI, split-args, header, JSON, subshell, unclosed-quote, and boundary-spanning secret", () => {
  const cmdCases: Array<{
    label: string;
    input: Record<string, unknown>;
    forbidden: string[];
  }> = [
    {
      label: "export GITHUB_TOKEN=X",
      input: { command: "export GITHUB_TOKEN=SECRET_VAL_1 && npm test" },
      forbidden: ["SECRET_VAL_1"],
    },
    {
      label: "TOKEN=X cmd",
      input: { command: "TOKEN=SECRET_VAL_2 ./deploy.sh" },
      forbidden: ["SECRET_VAL_2"],
    },
    {
      label: "github_token=X cmd (lowercase)",
      input: { command: "github_token=SECRET_VAL_3 gh pr list" },
      forbidden: ["SECRET_VAL_3"],
    },
    {
      label: "docker run -e SECRET_KEY=X app",
      input: { command: "docker run -e SECRET_KEY=SECRET_VAL_4 app" },
      forbidden: ["SECRET_VAL_4"],
    },
    {
      label: "docker login -u me -p X",
      input: { command: "docker login -u me -p SECRET_VAL_5" },
      forbidden: ["SECRET_VAL_5"],
    },
    {
      label: "mysql -u root -pX",
      input: { command: "mysql -u root -pSECRET_VAL_6 mydb" },
      forbidden: ["SECRET_VAL_6"],
    },
    {
      label: "redis-cli -a X",
      input: { command: "redis-cli -a SECRET_VAL_7 ping" },
      forbidden: ["SECRET_VAL_7"],
    },
    {
      label: "redis-cli -aX",
      input: { command: "redis-cli -aSECRET_VAL_8 ping" },
      forbidden: ["SECRET_VAL_8"],
    },
    {
      label: "curl -uadmin:X",
      input: { command: "curl -uadmin:SECRET_VAL_9 https://a.com" },
      forbidden: ["SECRET_VAL_9"],
    },
    {
      label: 'curl -u "user:my pass"',
      input: { command: 'curl -u "user:my pass" https://a.com' },
      forbidden: ["my pass"],
    },
    {
      label: "curl --user=admin:X",
      input: { command: "curl --user=admin:SECRET_VAL_10 https://a.com" },
      forbidden: ["SECRET_VAL_10"],
    },
    {
      label: "split command + args sshpass -p X",
      input: {
        command: "sshpass",
        args: ["-p", "SECRET_VAL_11", "ssh", "host"],
      },
      forbidden: ["SECRET_VAL_11"],
    },
    {
      label: "split command + args docker login -p X",
      input: {
        command: "docker",
        args: ["login", "-u", "me", "-p", "SECRET_VAL_12"],
      },
      forbidden: ["SECRET_VAL_12"],
    },
    {
      label:
        "named flags --client-secret / --db-password / --github-token= / --api-key:",
      input: {
        command:
          "mycli --client-secret SECRET_VAL_13 --db-password SECRET_VAL_14 --github-token=SECRET_VAL_15 --api-key:SECRET_VAL_16",
      },
      forbidden: [
        "SECRET_VAL_13",
        "SECRET_VAL_14",
        "SECRET_VAL_15",
        "SECRET_VAL_16",
      ],
    },
    {
      label: "HTTP headers -H separated / attached / Authorization",
      input: {
        command:
          'curl -H \'X-Api-Key: SECRET_VAL_17\' -H "PRIVATE-TOKEN: SECRET_VAL_18" -H"Authorization: Token SECRET_VAL_19" https://a.com',
      },
      forbidden: ["SECRET_VAL_17", "SECRET_VAL_18", "SECRET_VAL_19"],
    },
    {
      label: "escaped JSON payload",
      input: {
        command: 'curl -d "{\\"password\\":\\"SECRET_VAL_20\\"}" https://a.com',
      },
      forbidden: ["SECRET_VAL_20"],
    },
    {
      label: "plain JSON payload",
      input: {
        command: 'curl -d \'{"client_secret":"SECRET_VAL_21"}\' https://a.com',
      },
      forbidden: ["SECRET_VAL_21"],
    },
    {
      label: "truncated malformed JSON",
      input: { command: 'curl -d \'{"password":"SECRET_VAL_22' },
      forbidden: ["SECRET_VAL_22"],
    },
    {
      label: "array command",
      input: { command: ["docker", "login", "-p", "SECRET_VAL_23"] },
      forbidden: ["SECRET_VAL_23"],
    },
    {
      label: "stringified JSON array command",
      input: { command: '["docker","login","-p","SECRET_VAL_24"]' },
      forbidden: ["SECRET_VAL_24"],
    },
    {
      label: "nested bash -c subshell",
      input: {
        command:
          "bash -c \"export GITHUB_TOKEN=SECRET_VAL_25 && curl -H 'X-Api-Key: SECRET_VAL_26' https://example.com?access_token=SECRET_VAL_27\"",
      },
      forbidden: ["SECRET_VAL_25", "SECRET_VAL_26", "SECRET_VAL_27"],
    },
    {
      label: "unclosed quote Fail-Closed",
      input: { command: 'curl -H "X-Api-Key: SECRET_VAL_28' },
      forbidden: ["SECRET_VAL_28"],
    },
    {
      label: "truncation-boundary secret spanning chars 235-255",
      input: {
        command: `echo ${"a".repeat(205)} --token BOUNDARY_SECRET_999999999999999 ${"b".repeat(80)}`,
      },
      forbidden: ["BOUNDARY_SECRET", "999999"],
    },
  ];

  for (const tc of cmdCases) {
    const details = extractPermissionNoticeDetails({
      pendingItem: {
        id: "perm-b2",
        name: "Bash",
        description: `Execute ${tc.label}`,
        input: tc.input,
      },
      toolName: "Bash",
    });
    const notice = buildCoordinatorSubagentPermissionNotice({
      role: "devops",
      agentId: "ops-b2",
      title: "DevOps",
      toolName: "Bash",
      description: details.description,
      inputSummary: details.inputSummary,
    });
    for (const secret of tc.forbidden) {
      assert.ok(
        !notice.includes(secret),
        `[${tc.label}] leaked secret "${secret}" in:\n${notice}`,
      );
    }
    assert.match(
      notice,
      /\[REDACTED\]/,
      `[${tc.label}] expected [REDACTED] marker in:\n${notice}`,
    );
  }

  // Negative controls: non-secret short flags and non-secret identifiers stay intact
  assert.equal(
    redactPermissionCommand("mkdir -p /tmp/work"),
    "mkdir -p /tmp/work",
  );
  assert.equal(redactPermissionCommand("git log -p -n 1"), "git log -p -n 1");
  assert.equal(
    redactPermissionSummary(
      "author=alice monkey=1 keyboard=us tokenize=true bypass=false",
    ),
    "author=alice monkey=1 keyboard=us tokenize=true bypass=false",
  );
  // Idempotency check
  const sample = "command: docker login -u me -p [REDACTED]";
  assert.equal(redactPermissionSummary(sample), sample);
});

test("two-tier buildSubagentContextHint resolves R2 reuse conflict and post-compact refresh covers user force cancellation", () => {
  assert.equal(
    buildSubagentContextHint({
      contextWindowUsedTokens: 160_000,
      contextWindowMaxTokens: 258_400,
    }),
    undefined,
  );

  // Tier 1 (65%–74%): fresh session for unrelated phase / periodic check
  const tier1 = buildSubagentContextHint({
    contextWindowUsedTokens: 175_000,
    contextWindowMaxTokens: 258_400,
  });
  assert.ok(tier1);
  assert.match(
    tier1,
    /High context usage: 68% \(175k\/258k tokens\)\. Start a fresh session instead of reusing this agentId for the next unrelated phase or periodic check\./,
  );

  // Tier 2 (>=75%): explicit override forbidding even same-phase R2 reuse
  const tier2 = buildSubagentContextHint({
    contextWindowUsedTokens: 199_000,
    contextWindowMaxTokens: 258_400,
  });
  assert.ok(tier2);
  assert.match(
    tier2,
    /High context usage: 77% \(199k\/258k tokens\)\. Do NOT reuse this agentId—even for same-phase R2 re-reviews/,
  );

  // Coordinator protocol aligns with high-context override for R2 reuse
  const protocol = buildCoordinatorProtocol({ provider: "antigravity" });
  assert.match(
    protocol,
    /reuse R1 reviewers with adopted `blocking:` via `agentId` unless high-context warning says start fresh/,
  );

  // Post-compact refresh covers both server restart and user force cancellation notices
  const refresh = buildPostCompactTeamRefreshNote({
    provider: "antigravity",
    teamName: "gemini",
    preservedSubagents: [],
  });
  assert.match(refresh, /stopped due to server restart/);
  assert.match(refresh, /due to user force cancellation/);
});

test("protocol, expert, and plan reviewer prompts enforce first-principles pruning, goal separation, empirical probes, and fresh-expert rethinking", () => {
  const protocol = buildCoordinatorProtocol();
  assert.match(
    protocol,
    /hard user goals vs optional\/derived scope or tentative mechanisms/,
  );
  assert.match(protocol, /removing\/decoupling non-core mechanisms/);
  assert.match(
    protocol,
    /clustered structural\/concurrency blockers \(even R1\), pause before patching[\s\S]*remove\/decouple or run a quick read-only probe[\s\S]*reviewer severity inflation/,
  );
  assert.match(
    protocol,
    /bring in fresh `role="expert"` \(never reuse anchored Expert; max once\/task\)/,
  );
  assert.doesNotMatch(protocol, CJK_PATTERN);

  const expert = buildExpertPrompt();
  assert.match(
    expert,
    /real data shapes, volumes, or existing behavior[\s\S]*quick read-only probe before locking the architecture/,
  );
  assert.match(
    expert,
    /Separate orthogonal concerns[\s\S]*propose decoupling it rather than bundling it into the core design/,
  );
  assert.doesNotMatch(expert, CJK_PATTERN);

  const planReviewer = buildReviewerPrompt({ stage: "plan" });
  assert.match(
    planReviewer,
    /When multiple blockers stem from one non-core\/coupled component or unverified assumption, recommend removing\/decoupling it rather than stacking patches/,
  );
  assert.match(planReviewer, /disproportionate complexity added by R2/);
  assert.doesNotMatch(planReviewer, CJK_PATTERN);
});

test("runtime review complexity circuit breaker fires on high blocking volume or BLOCKED verdicts and stays silent on routine reviews", () => {
  assert.equal(REVIEW_CIRCUIT_BREAKER_SINGLE_BLOCKING, 4);
  assert.equal(REVIEW_CIRCUIT_BREAKER_TOTAL_BLOCKING, 6);

  // Below threshold: 1 reviewer with 3 blockers, or 2 reviewers totaling 4 blockers -> silent
  assert.equal(
    buildReviewCircuitBreakerHint([
      {
        role: "plan-reviewer",
        outcomeKind: "completed",
        verdict: "REQUEST_CHANGES",
        hasBlockingItems: true,
        blockingCount: 3,
      },
    ]),
    undefined,
  );
  assert.equal(
    buildReviewCircuitBreakerHint([
      {
        role: "plan-reviewer",
        outcomeKind: "completed",
        verdict: "REQUEST_CHANGES",
        hasBlockingItems: true,
        blockingCount: 2,
      },
      {
        role: "plan-reviewer",
        outcomeKind: "completed",
        verdict: "REQUEST_CHANGES",
        hasBlockingItems: true,
        blockingCount: 2,
      },
    ]),
    undefined,
  );

  // Non-reviewer or failed outcomes never fire the circuit breaker
  assert.equal(
    buildReviewCircuitBreakerHint([
      {
        role: "developer",
        outcomeKind: "completed",
        verdict: "BLOCKED",
        blockingCount: 10,
      },
    ]),
    undefined,
  );
  assert.equal(
    buildReviewCircuitBreakerHint([
      {
        role: "plan-reviewer",
        outcomeKind: "failed",
        verdict: "BLOCKED",
        blockingCount: 10,
      },
    ]),
    undefined,
  );

  // Single plan-reviewer hitting >=4 blockers fires plan-specific guidance
  const singleHigh = buildBridgedSubagentResultPrompt({
    childAgentId: "rev-plan-1",
    role: "plan-reviewer",
    title: "Plan Reviewer #1",
    outcomeKind: "completed",
    summary: "Verdict: REQUEST_CHANGES | Blocking: 5",
    remainingInFlightIds: [],
    verdict: "REQUEST_CHANGES",
    hasBlockingItems: true,
    blockingCount: 5,
  });
  assert.match(
    singleHigh,
    /\[Complexity Check\] High blocking volume \(5 blocking items\): pause before patching item-by-item\.[\s\S]*stacking fixes into R2;[\s\S]*reviewer severity inflation/,
  );
  assert.doesNotMatch(singleHigh, CJK_PATTERN);

  // Parallel plan-review batch hitting total >=6 (even when each reviewer is <4) fires
  const batchHigh = buildMergedBatchResultPrompt({
    members: [
      {
        childAgentId: "rev-1",
        role: "plan-reviewer",
        title: "Plan Reviewer #1",
        outcomeKind: "completed",
        summary: "Verdict: REQUEST_CHANGES | Blocking: 2",
        verdict: "REQUEST_CHANGES",
        hasBlockingItems: true,
        blockingCount: 2,
      },
      {
        childAgentId: "rev-2",
        role: "plan-reviewer",
        title: "Plan Reviewer #2",
        outcomeKind: "completed",
        summary: "Verdict: REQUEST_CHANGES | Blocking: 2",
        verdict: "REQUEST_CHANGES",
        hasBlockingItems: true,
        blockingCount: 2,
      },
      {
        childAgentId: "rev-3",
        role: "plan-reviewer",
        title: "Plan Reviewer #3",
        outcomeKind: "completed",
        summary: "Verdict: REQUEST_CHANGES | Blocking: 2",
        verdict: "REQUEST_CHANGES",
        hasBlockingItems: true,
        blockingCount: 2,
      },
    ],
    remainingInFlightIds: [],
  });
  assert.match(
    batchHigh,
    /\[Complexity Check\] High blocking volume \(6 blocking items across 3 reviewers\):[\s\S]*non-core component[\s\S]*stacking fixes into R2;[\s\S]*reviewer severity inflation/,
  );
  assert.doesNotMatch(batchHigh, CJK_PATTERN);

  // Code review hitting threshold fires code-review-tailored wording
  const codeHigh = buildMergedBatchResultPrompt({
    members: [
      {
        childAgentId: "rev-c1",
        role: "code-reviewer",
        title: "Code Reviewer #1",
        outcomeKind: "completed",
        summary: "Verdict: APPROVE | Blocking: 0",
        verdict: "APPROVE",
        hasBlockingItems: false,
        blockingCount: 0,
      },
      {
        childAgentId: "rev-c2",
        role: "code-reviewer",
        title: "Code Reviewer #2",
        outcomeKind: "completed",
        summary: "Verdict: REQUEST_CHANGES | Blocking: 4",
        verdict: "REQUEST_CHANGES",
        hasBlockingItems: true,
        blockingCount: 4,
      },
    ],
    remainingInFlightIds: [],
  });
  assert.match(
    codeHigh,
    /\[Complexity Check\] High blocking volume \(4 blocking items across 2 reviewers\):[\s\S]*overly complex design choice[\s\S]*stacking local workarounds;[\s\S]*reviewer severity inflation/,
  );

  // BLOCKED verdict fires even with 1 blocking item, including on urgent flush while peers run
  const urgentBlocked = buildBridgedSubagentResultPrompt({
    childAgentId: "rev-p1",
    role: "plan-reviewer",
    title: "Plan Reviewer #1",
    outcomeKind: "completed",
    summary: "Verdict: BLOCKED | Blocking: 1",
    remainingInFlightIds: ["rev-p2"],
    flushReason: "urgent",
    verdict: "BLOCKED",
    hasBlockingItems: true,
    blockingCount: 1,
  });
  assert.match(
    urgentBlocked,
    /\[Complexity Check\] Review returned BLOCKED \(1 blocking item\):/,
  );

  // Timeout flush while peers remain running stays quiet until the round finishes
  const timeoutHigh = buildBridgedSubagentResultPrompt({
    childAgentId: "rev-p1",
    role: "plan-reviewer",
    title: "Plan Reviewer #1",
    outcomeKind: "completed",
    summary: "Verdict: REQUEST_CHANGES | Blocking: 6",
    remainingInFlightIds: ["rev-p2"],
    flushReason: "timeout",
    verdict: "REQUEST_CHANGES",
    hasBlockingItems: true,
    blockingCount: 6,
  });
  assert.doesNotMatch(timeoutHigh, /\[Complexity Check\]/);

  // Contradictory APPROVE with positive blockingCount is never marked ALL APPROVED
  const contradictoryApprove = buildMergedBatchResultPrompt({
    members: [
      {
        childAgentId: "rev-bad",
        role: "plan-reviewer",
        title: "Plan Reviewer #1",
        outcomeKind: "completed",
        summary: "Verdict: APPROVE | Blocking: 4",
        verdict: "APPROVE",
        hasBlockingItems: false,
        blockingCount: 4,
      },
      {
        childAgentId: "rev-ok",
        role: "plan-reviewer",
        title: "Plan Reviewer #2",
        outcomeKind: "completed",
        summary: "Verdict: APPROVE | Blocking: 0",
        verdict: "APPROVE",
        hasBlockingItems: false,
        blockingCount: 0,
      },
    ],
    remainingInFlightIds: [],
  });
  assert.doesNotMatch(contradictoryApprove, /ALL APPROVED/);
  assert.match(contradictoryApprove, /\[Complexity Check\]/);

  // formatSubagentDeliverySummary computes exact blockingCount for inline and non-reviewer replies
  const inlineExplicit = formatSubagentDeliverySummary({
    agentId: "rev-inline-1",
    turnKey: "t-inline-1",
    role: "plan-reviewer",
    rawText:
      "- blocking: A\n- blocking: B\n\nVerdict: REQUEST_CHANGES | Blocking: 7",
  });
  assert.equal(inlineExplicit.blockingCount, 7);
  assert.equal(inlineExplicit.hasBlockingItems, true);

  const inlineInferred = formatSubagentDeliverySummary({
    agentId: "rev-inline-2",
    turnKey: "t-inline-2",
    role: "plan-reviewer",
    rawText:
      "- blocking: issue 1\n- blocking: issue 2\n- blocking: issue 3\n- blocking: issue 4\n\nREQUEST_CHANGES",
  });
  assert.equal(inlineInferred.blockingCount, 4);
  assert.equal(inlineInferred.hasBlockingItems, true);

  const nonReviewer = formatSubagentDeliverySummary({
    agentId: "dev-inline-1",
    turnKey: "t-dev-inline-1",
    role: "developer",
    rawText:
      "Fixed all 6 blocking items.\nVerdict: REQUEST_CHANGES | Blocking: 6",
  });
  assert.equal(nonReviewer.blockingCount, 0);
  assert.equal(nonReviewer.hasBlockingItems, false);
});
