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
  buildReviewerPrompt,
  buildSubagentHandoffPrompt,
  buildSupersededCoordinatorNotice,
  COORDINATOR_ROSTER_HINT,
  FRESH_COORDINATOR_CHECKLIST_MARKER,
  withMemberFocus,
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

const CJK_PATTERN = /[\u4e00-\u9fff]/;

test("all LLM-facing prompts are pure English, minimal, and omit out-of-domain rules", () => {
  assert.match(COORDINATOR_ROSTER_HINT, /paseo_team_roster/);
  assert.match(
    COORDINATOR_ROSTER_HINT,
    /\/paseo-team.*\[Team Kickoff\].*section="protocol"/,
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
    for (const re of OUT_OF_DOMAIN_PATTERNS) {
      assert.doesNotMatch(
        prompt,
        re,
        `prompt must not contain out-of-domain rule ${re}`,
      );
    }
  }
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
  assert.match(guide, /\/tmp/);
  assert.match(guide, /git status/);

  // 1. Coordinator delegates product code to developer and ops/VPS to devops
  assert.match(
    guide,
    /Coordinator owns goals and acceptance criteria[\s\S]*never bind Developer with line-by-line pseudocode/,
  );
  assert.match(
    guide,
    /Delegate product code edits and full test suites to `role="developer"`, and delegate ops\/VPS inspection[\s\S]*to `role="devops"`/,
  );
  // 2. Anti-slowness & anti-bloat phase reuse boundaries + time-cost boundaries
  assert.match(
    guide,
    /Parallel modules[\s\S]*group:"dev-1"[\s\S]*shared build slots[\s\S]*Sequential steps & fresh session boundaries[\s\S]*Start a fresh subagent session when crossing independent phases[\s\S]*role="devops"[\s\S]*context compaction slows execution[\s\S]*name the concrete feature or step directly/,
  );
  assert.match(
    guide,
    /Time-cost & scope boundaries[\s\S]*multi-version comparison builds, PGO builds[\s\S]*report current evidence and estimated time cost to the user and get approval/,
  );
  // 3. Auto-select 4 intensity tiers
  assert.match(
    guide,
    /None \(Single Execution\)[\s\S]*Light \(Single Review\)[\s\S]*Medium \(Funnel Review\)[\s\S]*Heavy \(Expert \+ Parallel Multi-Review\)/,
  );
  // 4. Review briefs & R2 reviewer reuse
  assert.match(
    guide,
    /How to brief reviewers[\s\S]*original request[\s\S]*not a complete list[\s\S]*challenge the direction itself[\s\S]*verify independently/,
  );
  assert.match(
    guide,
    /reuse the original R1 reviewer\(s\) who raised `blocking:` via `agentId` for R2/,
  );
  // 5. Never queue onto a running subagent or re-run test suites
  assert.match(guide, /do not queue a new task onto its `agentId`/);
  assert.match(guide, /Never re-run test suites yourself/);
  // 6. Pragmatic adjudication and Expert rethink boundaries
  assert.match(
    guide,
    /theoretically possible != must block[\s\S]*downgrade to `advice:`[\s\S]*do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes/,
  );
  assert.match(
    guide,
    /dispatch \*\*Expert\*\*[\s\S]*reconfirm requirements[\s\S]*trim non-core edge complexity[\s\S]*fix layering[\s\S]*refactor structure[\s\S]*Auto-proceed without asking[\s\S]*strictly simpler[\s\S]*never ship a heavy design silently[\s\S]*at most once/,
  );
  // 7. Conditional failover rule: off vs enabled
  assert.match(
    guide,
    /Automatic failover is currently off[\s\S]*re-assign another available member/,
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

test("developer, devops, expert, and reviewer prompts enforce role boundaries and handoff continuity", () => {
  const dev = buildDeveloperPrompt();
  assert.doesNotMatch(dev, /paseo_team/);
  assert.match(dev, /\.worktrees/);
  assert.match(dev, /allowlist/);
  assert.match(dev, /read the relevant source[\s\S]*shared build slots/);

  const devops = buildDevopsPrompt();
  assert.doesNotMatch(devops, /paseo_team/);
  assert.doesNotMatch(devops, CJK_PATTERN);
  assert.match(devops, /# Paseo Team DevOps Guide/);
  assert.match(devops, /read-only SSH queries/i);
  assert.match(devops, /Never modify repository product source code/);
  assert.match(devops, /Read-only first & explicit authorization/);
  assert.match(devops, /\.env\*[\s\S]*credentials/);
  assert.match(devops, /Fast, bounded execution/);

  const exp = buildExpertPrompt();
  assert.doesNotMatch(exp, /paseo_team/);
  assert.match(exp, /\/tmp/);
  assert.match(exp, /git status/);
  assert.match(
    exp,
    /Deep source read[\s\S]*Fix root causes with simpler structure[\s\S]*fewer states and thinner branches/,
  );

  const planPrompt = buildReviewerPrompt({ stage: "plan" });
  assert.match(
    planPrompt,
    /do not load or apply external generic review skills\/templates[\s\S]*unnecessary concepts or complexity can be cut/,
  );
  assert.match(planPrompt, /R2/);
  assert.match(
    planPrompt,
    /direction itself is wrong[\s\S]*Coordinator hints are leads, not limits/,
  );

  const codePrompt = buildReviewerPrompt({ stage: "code" });
  assert.match(
    codePrompt,
    /do not load or apply external generic review skills\/templates[\s\S]*normal usage and common failure paths[\s\S]*fix complexity exceeds real risk[\s\S]*In Round 2 \(R2\), \*\*check only whether R1 `blocking:`/,
  );
  assert.match(
    codePrompt,
    /Coordinator hints are leads, not limits[\s\S]*claims to verify/,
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
      /All reviewers for this round have reported[\s\S]*real risk vs\. fix complexity[\s\S]*downgrade[\s\S]*`advice:`[\s\S]*do not re-dispatch reviewers who already `APPROVE`d in R1/,
    );
    assert.doesNotMatch(finalReviewer, /fix entropy/i);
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
    /do not pre-read deployment runbooks or ops scripts just to transcribe CLI flags into a DevOps brief/i,
  );
  assert.match(
    protocol,
    /name the doc path, target scope, and user authorization in the brief and let DevOps read and execute it/i,
  );
  assert.doesNotMatch(protocol, /never read source|do not read source/i);

  const devopsGuide = buildDevopsPrompt();
  assert.match(
    devopsGuide,
    /read any relevant repository deployment docs\/runbooks, scripts, or infra configs/i,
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
    /current Paseo workspace by default.*`workspaceId`.*`agentId`/,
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
