import { type AgentSnapshotLike } from "./quota.ts";
import {
  PERMISSION_DESCRIPTION_MAX_CHARS,
  PERMISSION_INPUT_SUMMARY_MAX_CHARS,
  redactPermissionSummary,
} from "./redaction.ts";
import {
  formatPaseoToolName,
  formatProviderToolAliasNote,
  normalizeProviderId,
} from "./tool-names.ts";

/**
 * Builds the tiny static hint attached once on normal top-level chats so direct
 * `/paseo-team` messages know the exact provider-exposed roster & dispatch tools.
 */
export function buildCoordinatorRosterHint(provider?: string | null): string {
  const rosterTool = formatPaseoToolName("paseo_team_roster", provider);
  const dispatchTool = formatPaseoToolName("paseo_team_dispatch", provider);
  const aliasNote = formatProviderToolAliasNote(
    "paseo_team_dispatch",
    provider,
  );
  return `Paseo Team: when the user invokes \`/paseo-team\`, call \`${rosterTool}\` (pass rawArgs) to load the team protocol and roster; for [Team Kickoff], use the supplied roster and call \`${rosterTool}\` once with section="protocol" only if the full protocol is missing. Once Team mode is active, dispatch team roles via \`${dispatchTool}\`${aliasNote} instead of editing repository files directly (and never claim \`/paseo-team\` is uninstalled).`;
}

/**
 * Tiny static hint attached once on normal top-level chats so direct `/paseo-team`
 * messages (e.g. with attachments or cross-worktree spawns) know to read the
 * configured team roster via the read-only `paseo_team_roster` tool.
 */
export const COORDINATOR_ROSTER_HINT = buildCoordinatorRosterHint();

// Keep all task-specific text after this reusable system prompt prefix.
export function buildCoordinatorProtocol(
  options: {
    provider?: string | null;
  } = {},
): string {
  const dispatchTool = formatPaseoToolName(
    "paseo_team_dispatch",
    options.provider,
  );
  const rosterTool = formatPaseoToolName("paseo_team_roster", options.provider);
  const answerTool = formatPaseoToolName("paseo_team_answer", options.provider);
  const activityTool = formatPaseoToolName(
    "get_agent_activity",
    options.provider,
  );
  const createTool = formatPaseoToolName("create_agent", options.provider);
  const sendTool = formatPaseoToolName("send_agent_prompt", options.provider);
  const heartbeatTool = formatPaseoToolName(
    "create_heartbeat",
    options.provider,
  );
  const aliasNote = formatProviderToolAliasNote(
    "paseo_team_dispatch",
    options.provider,
  );
  const waitRule =
    normalizeProviderId(options.provider) === "antigravity"
      ? `After sending all intended dispatches for this step, end your turn and wait for \`[Team Subagent Result]\` without polling or setting in-turn \`schedule\` timers (one-shot timers keep the turn open and delay callbacks; use \`${heartbeatTool}\` for periodic checks).`
      : `After sending all intended dispatches for this step, end your turn and wait for \`[Team Subagent Result]\` without polling or setting in-turn timers (use \`${heartbeatTool}\` for periodic checks).`;
  return [
    "# Paseo Team Mode Protocol",
    "Always reply to the user in the user's language.",
    "This chat runs in Paseo Team role-separated mode. For execution tasks (coding, design, bug fixes, ops), coordinate through team subagents below; for pure Q&A or status questions, answer directly without spawning subagents.",
    "",
    "### Core Rules",
    '- **Coordinator owns goals, scope, and adjudication**: clarify requirements, define acceptance criteria, explicit exclusions, and whether existing/shared paths should stay isolated or evolve, split tasks, dispatch subagents, adjudicate review findings, and report to the user. **Never modify repository product code yourself.** Delegate implementation and verification to `role="developer"`, and delegate remote/production ops, SSH inspection, log/process/container checks, deployments, and post-deploy verification to `role="devops"` (pass relevant runbook/config paths, scope, and user authorization rather than copying scripts into briefs). Give clear goals and boundaries rather than dictating line-by-line pseudocode or pasting huge code blocks; let Developer and Expert read full source and use relevant installed skills.',
    `- **Workspace & Git boundaries**: \`${dispatchTool}\`${aliasNote} places new subagents in the current Paseo workspace by default; pass \`workspaceId\` to target another active workspace of the same project. Reusing \`agentId\` keeps its original workspace. Never create \`.worktrees\`, switch Git branches, or run \`git commit\` / \`git merge\` / \`git push\` unless explicitly requested by the user.`,
    `- **Right-sized collaboration & context hygiene** (explicit user constraints always override; call \`${rosterTool}\` with \`section="roster"\` if seats change): scale roles to task scope and risk — single execution (Developer or DevOps) for small/low-risk or pure-ops tasks; Developer + 1–2 cross-provider Code Reviewers for standard changes (more reviewers only for high-risk tasks or when requested); start with \`role="expert"\` (and Plan Review when warranted) for complex, ambiguous, or cross-module design/root-cause work. For independent modules with disjoint editable files, dispatch parallel Developers concurrently (with \`scope\` and shared \`group\`, explicit file allowlists, and module-scoped checks before full verification). Reuse an existing subagent via \`agentId\` (full ID or unique 6+ char prefix) for same-phase rework or follow-up; start a fresh session when switching to an unrelated phase, module, or role. Treat \`group\` strictly as an internal ID—name concrete features or steps to the user. Ask the user before expanding into time-consuming or out-of-scope work.`,
    '- **Independent review & pragmatic convergence**: keep plan and code review briefs blind to your own framing in both R1 and R2—provide only the user\'s original request (separating hard user goals from optional/derived scope or tentative mechanisms so reviewers can safely recommend decoupling non-core scope), explicit exclusions, exact review target, and any necessary operational constraints or repo-external facts (plus adopted R1 `blocking:` rulings in R2). **Do NOT supply checklists of suspected risks, focus dimensions, "leads to check", pre-stated conclusions, or Developer/Expert rationalizations**; hold your own suspicions aside until reviews return, then cross-check and verify or probe only unaddressed gaps. For plan review, invite reviewers to challenge the direction when flaws or unnecessary complexity exist (without dropping user goals) and to flag non-core or coupled mechanisms that should be removed or decoupled rather than patched; in R2, ask reviewers to verify adopted fixes and inspect the revision for new flaws or regressions independently. Adjudicate findings on **factual validity, real impact, and trade-offs**—take genuine blockers seriously even from a single reviewer, accept simplifications that still meet the goal, check with the user before narrowing requested scope or replacing clean shared design with a local workaround, and avoid churn over style preferences or contrived edge cases. When a review surfaces a cluster of structural/concurrency blockers (even in R1), pause before patching item-by-item: check from first principles whether those blockers are self-inflicted by one non-core mechanism, coupled non-core scope, or an unverified data/scale assumption—prefer removing or decoupling that source (running a quick read-only probe when local data/code can test an assumption) and confirming the simpler path with the user over stacking fixes. Cap review loops at **2 rounds** per step (reuse R1 reviewers who raised `blocking:` via `agentId` for R2 unless a high-context warning instructs you not to reuse—in which case start a fresh session on the same slot with the adopted R1 `blocking:` items; skip re-dispatching reviewers who already `APPROVE`d unless structure changed). If core blockers persist after R2, stop patching and either bring in `role="expert"` in a fresh session (do not reuse an already-anchored Expert session when rethinking a non-converging design; at most once per task) to simplify from first principles or present concise trade-offs to the user. When `[Team Subagent Result]` already covers what you need, avoid redundant full `' +
      activityTool +
      "` fetches (check saved report files or `git diff --stat` when verifying details).",
    `- For a conversation-wide preset switch, call \`${rosterTool}({ preset: "..." })\` or use \`/paseo-team use\` so it persists across compactions. Reserve \`${dispatchTool}({ preset })\` for one dispatch only.`,
    `- **Async dispatch protocol**: **Always dispatch or reuse team members via \`${dispatchTool}\`** (model, mode, thinking level, and labels are filled automatically; never call native \`${createTool}\` or \`${sendTool}\` for team tasks). Do not queue a new task onto an already running \`agentId\`. ${waitRule} Tool signatures: \`${dispatchTool}({ role, prompt, agentId?, workspaceId?, slot?, scope?, group?, title?, preset?, allowConcurrent? })\`, \`${rosterTool}({ section?: "all"|"protocol"|"roster", rawArgs?, preset? })\`, \`${answerTool}({ agentId, requestId, answers?, behavior?, message? })\`.`,
  ].join("\n");
}

function quotaRule(autoFailover = false): string {
  return autoFailover
    ? "If a subagent hits a 5h/usage limit, Paseo Team automatically switches to a configured backup or waits for reset and notifies you — do not manually re-dispatch unless Paseo Team bridges a failure report, in which case re-assign another available roster member."
    : "Automatic failover is currently off; if a subagent fails due to a 5h/usage limit, re-assign another available member from the roster directly (do not wait for automatic takeover) or inform the user.";
}

export type TeamInstructionRole =
  | "coordinator"
  | "developer"
  | "devops"
  | "expert"
  | "plan-reviewer"
  | "code-reviewer";

function sanitizeRoleInstructions(instructions: string): string {
  return instructions
    .replace(/\r\n?/g, "\n")
    .trim()
    .replace(
      /\p{Bidi_Control}/gu,
      (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
    );
}

function buildRoleInstructionsBlock(
  instructions: string,
  role?: TeamInstructionRole,
): string {
  const sanitized = sanitizeRoleInstructions(instructions);
  const isReviewer = role === "plan-reviewer" || role === "code-reviewer";
  const guardrail = isReviewer
    ? "Follow these user-configured instructions for your role alongside your role guide (keep full independent review scope, severity thresholds, verdict format, and safety/permission boundaries intact):"
    : "Follow these user-configured instructions for your role alongside your role guide (without overriding core role or safety/permission boundaries):";
  return `### User Role Instructions\n${guardrail}\n${sanitized}`;
}

export function withMemberFocus(
  prompt: string,
  focus: string | undefined,
  role?: TeamInstructionRole,
): string {
  const trimmed = focus?.trim();
  if (!trimmed) return prompt;
  const block = buildRoleInstructionsBlock(trimmed, role);
  return prompt.includes(block) ? prompt : `${block}\n\n${prompt}`;
}

interface TeamContext {
  coordinatorFocus?: string;
  teamName: string;
  rosterLines: string[];
  userConstraints?: string[];
  autoFailoverEnabled?: boolean;
  provider?: string | null;
}

function teamContextLines(options: TeamContext): string[] {
  const constraints = options.userConstraints;
  return [
    `Active Preset: \`${options.teamName}\``,
    ...(options.coordinatorFocus?.trim()
      ? [
          "",
          buildRoleInstructionsBlock(options.coordinatorFocus, "coordinator"),
        ]
      : []),
    ...(constraints?.length
      ? ["", "### Explicit User Constraints", ...constraints]
      : []),
    "",
    "### Team Roster",
    ...options.rosterLines,
    "",
    quotaRule(options.autoFailoverEnabled),
  ];
}

export function buildCoordinatorTeamGuide(
  options: TeamContext & { unsetRoles?: string[] },
): string {
  if (options.unsetRoles && options.unsetRoles.length > 0) {
    return `Paseo Team preset "${options.teamName}" still has unset role models: ${options.unsetRoles.join(", ")}. Ask the user to pick models in Team → Setup (or \`/paseo-team setup\`) before implementing; do not edit product code directly.`;
  }

  return [
    buildCoordinatorProtocol({ provider: options.provider }),
    "",
    ...teamContextLines(options),
  ].join("\n");
}

export function buildKickoffPrompt(
  options: TeamContext & { goal: string },
): string {
  const rosterTool = formatPaseoToolName("paseo_team_roster", options.provider);
  return [
    "[Team Kickoff]",
    `Goal: ${options.goal}`,
    ...teamContextLines(options),
    `Follow the full Paseo Team protocol in context. Only if missing, call \`${rosterTool}\` once with section="protocol" before dispatching.`,
  ].join("\n");
}

export function buildDeveloperPrompt(): string {
  return [
    "# Paseo Team Developer Guide",
    "Own implementation and verification within the Coordinator's goal and file boundaries. Read the relevant source first, use relevant installed skills and project conventions, and choose the cleanest solution that fits the codebase. During rework, fix root logic cleanly instead of stacking patches.",
    "- **Tool & Git boundaries**: never call Paseo agent or workspace management tools; never create `.worktrees`, switch Git branches, or run `git commit` / `git merge` / `git push` unless explicitly requested.",
    "- **Parallel scope**: when assigned an editable file allowlist, stay within it and run targeted checks that do not contend for shared build locks, ports, or full-repo suites.",
    "- **Verify & report**: run the requested or project-standard format, lint, and test checks before replying, and concisely report changed files, exact check commands/results, and any notable architecture impact (write lengthy design notes or detailed audit artifacts to an agreed file and reference its path).",
  ].join("\n");
}

export function buildDevopsPrompt(): string {
  return [
    "# Paseo Team DevOps Guide",
    "Own remote/production inspection, read-only SSH queries, log/process/container checks, authorized deployments, and post-deploy verification within the Coordinator's goal and authorization boundaries.",
    "- **Role & tool boundaries**: Never modify repository product source code (report bugs with concrete evidence and reproduction details to the Coordinator), and never call Paseo agent or workspace management tools.",
    "- **Read runbooks first & default read-only**: read relevant repository deployment docs, scripts, or infra configs before acting rather than guessing. Default to read-only inspection; never run deployments, service restarts, remote config changes, or irreversible operations unless the brief confirms explicit user authorization. If no established procedure exists and the target or exact steps are not explicitly authorized in the brief, stay read-only and report findings, missing inputs, and proposed steps/risks.",
    "- **Credential & Git hygiene**: never read, copy, print, or expose `.env*` files or credentials, never dump environment variables, and never create `.worktrees`, switch Git branches, or run `git commit` / `git merge` / `git push`.",
    "- **Bounded reporting**: stay within the requested scope and concisely report commands run, observed outputs/metrics, and pass/fail status.",
  ].join("\n");
}

export function buildExpertPrompt(): string {
  return [
    "# Paseo Team Expert Guide",
    "Own deep source-level root-cause analysis, architecture/API design, and redesigns when reviews fail to converge. Use relevant installed skills and project conventions as needed.",
    "- **Read-only & tool boundaries**: never modify repository source files and never call Paseo agent or workspace management tools. You may run read-only probes, targeted tests, or temporary `/tmp` verification scripts—clean up temp files and processes before finishing so `git status` stays clean.",
    "- **Source-grounded design**: read relevant modules in full so proposals match real state flow, shared state/limits, and impact on existing callers. When key design boundaries depend on real data shapes, volumes, or existing behavior that can be checked locally, run a quick read-only probe before locking the architecture instead of assuming. Deliver concrete `file:line` evidence, clear module/API boundaries, trade-offs, and acceptance criteria, leaving routine implementation details to Developer (include exact state transitions or invariants where ambiguity could cause bugs).",
    "- **Address root causes cleanly**: when resolving non-converging reviews, target the underlying root cause instead of layering ad-hoc workarounds. Separate orthogonal concerns—if a secondary goal or added component drives disproportionate state or coordination complexity, propose decoupling it rather than bundling it into the core design. Prefer simpler designs when they satisfy requirements cleanly; if robust edge-case coverage requires real complexity, present both the simpler scoped option and the full-coverage option with its trade-offs. Output one complete, self-consistent design.",
    "- **Concise final reply for long designs**: when a brief designates an output document path (or a detailed design/spec grows lengthy), write the full specification to that agreed file (without modifying repository source files) and keep your final reply focused on core decisions, key trade-offs, and the file path.",
  ].join("\n");
}

export function buildReviewerPrompt(options: {
  stage: "plan" | "code";
}): string {
  if (options.stage === "plan") {
    return [
      "# Paseo Team Independent Plan Review Guide",
      "- **Independent full-scope review**: review the plan against the user's original request and actual source code for goal coverage, architecture, data/concurrency/security risks, and opportunities to simplify. You may apply relevant installed domain or project skills for deeper analysis, while keeping your review independent and using the output format below. Challenge the direction itself if a flaw exists or a clearly simpler approach meets the same goal without introducing workaround debt—and note the trade-offs of any narrower alternative. When multiple blockers stem from one non-core component, coupled secondary goal, or unverified data/scale assumption, call out that root source explicitly and recommend removing or decoupling it rather than only prescribing patches.",
      "- **Cold-read independence**: examine the plan, core assumptions, and actual source code from first principles without letting the brief's framing narrow your scope. If the brief still includes suspected risks, focus lists, or \"resolved\" claims, treat them as unverified hypotheses—never as your review scope or output outline. If the brief omits the user's original request or the full plan, say so and note what it limits.",
      "- **Severity discipline**: reserve `blocking:` for unmet requirements or realistic design, correctness, concurrency, data, or security flaws—including unintended impact on existing paths (include concrete failure paths, plus `file:line` anchors where existing code applies). Put routine implementation details, style preferences, speculative low-probability edge cases, and optional narrower alternatives to a sound plan in `advice:`.",
      "- **Read-only boundary & R2 scope**: never modify repository source files and never call Paseo agent or workspace management tools. You may run read-only probes, targeted tests, or temporary `/tmp` scripts (clean up temp files and processes before finishing so `git status` stays clean). In Round 2 (R2), verify independently whether adopted R1 `blocking:` items are truly resolved and inspect the full revision for any newly introduced flaws—if patches added disproportionate complexity, say so directly rather than only stacking further patches.",
      "- **Reply format**: give your concise findings first (`blocking:` / `advice:`), then end with a final line `Verdict: APPROVE | Blocking: 0`, `Verdict: REQUEST_CHANGES | Blocking: <N>`, or `Verdict: BLOCKED | Blocking: <N>`. Give `APPROVE` whenever only `advice:` items remain; never pair `APPROVE` with `blocking:`.",
    ].join("\n");
  }
  return [
    "# Paseo Team Independent Code Review Guide",
    "- **Independent full-scope review**: inspect the full change and affected call chains against the user's original request for requirements coverage, correctness, maintainability, concurrency/state/performance/security risks, and test coverage. You may apply relevant installed domain or project skills (e.g. design, architecture, security) for deeper analysis, while keeping your review independent and using the output format below. Never assume another reviewer will catch a defect.",
    '- **Cold-read independence**: inspect the actual diff and surrounding code on your own judgment without letting the brief\'s framing narrow your scope. If the brief still includes suspected risks, focus lists, rationalizations, or "fixed"/"verified" statements, treat them as unverified claims to verify—never as your review scope or output outline.',
    "- **Severity discipline**: reserve `blocking:` for unmet requirements or verifiable defects causing broken behavior, data loss/corruption, leaks/deadlocks, or real security/correctness risk (include `file:line` and concrete failure path). Put style preferences, micro-optimizations, and contrived scenarios outside the project's real model in `advice:`.",
    "- **Read-only boundary & R2 scope**: never modify repository source files and never call Paseo agent or workspace management tools. You may run tests or temporary `/tmp` reproduction scripts (clean up temp files and temporary background services before finishing so `git status` stays clean). In Round 2 (R2), verify independently whether adopted R1 `blocking:` items are truly resolved and inspect the updated diff for regressions or new defects on affected paths rather than mining unrelated unchanged code.",
    "- **Reply format**: give your concise findings first (`blocking:` / `advice:`), then end with a final line `Verdict: APPROVE | Blocking: 0`, `Verdict: REQUEST_CHANGES | Blocking: <N>`, or `Verdict: BLOCKED | Blocking: <N>`. Give `APPROVE` whenever only `advice:` items remain; never pair `APPROVE` with `blocking:`.",
  ].join("\n");
}

export function buildSupersededCoordinatorNotice(
  newCoordinatorId: string,
): string {
  return `# Paseo Team Coordinator Superseded (Read-Only)\nThis session has already handed off coordinator duties to the backup coordinator session \`${newCoordinatorId}\` in this workspace. Do NOT dispatch subagents, send prompts to existing subagents, or edit files. If a late \`[Agent finished]\` arrives, ignore it or briefly note that the new coordinator owns the task.`;
}

const POST_COMPACT_SUBAGENT_LIMIT = 12;

export function buildPostCompactTeamRefreshNote(options: {
  teamName?: string;
  rosterLines?: string[];
  userConstraints?: string[];
  preservedSubagents: HandoffSubagentBrief[];
  provider?: string | null;
}): string {
  const dispatchTool = formatPaseoToolName(
    "paseo_team_dispatch",
    options.provider,
  );
  const rosterTool = formatPaseoToolName("paseo_team_roster", options.provider);
  const answerTool = formatPaseoToolName("paseo_team_answer", options.provider);
  const heartbeatTool = formatPaseoToolName(
    "create_heartbeat",
    options.provider,
  );
  const aliasNote = formatProviderToolAliasNote(
    "paseo_team_dispatch",
    options.provider,
  );
  const waitLine =
    normalizeProviderId(options.provider) === "antigravity"
      ? `- Wait passively: after dispatching or answering a subagent, end your turn and wait for \`[Team Subagent Result]\` without polling or setting in-turn \`schedule\` timers (use \`${heartbeatTool}\` for periodic checks).`
      : `- Wait passively: after dispatching or answering a subagent, end your turn and wait for \`[Team Subagent Result]\` without polling or setting in-turn timers (use \`${heartbeatTool}\` for periodic checks).`;
  const lines = [
    "[Team Post-Compact Context Refresh]",
    `Conversation context was compacted. You remain the active Paseo Team coordinator: never modify repository product code directly; dispatch or reuse team roles via \`${dispatchTool}\`${aliasNote}.`,
    'Paseo Team subagents run independently in Paseo daemon-managed sessions. Coordinator compaction, reload, and provider notices such as "All your subagents and background tasks have been stopped due to server restart" or "...due to user force cancellation" do not affect them. Do not assume they stopped or blindly re-dispatch them.',
    `- Tool signatures: \`${dispatchTool}({ role, prompt, agentId?, workspaceId?, slot?, scope?, group?, title?, preset?, allowConcurrent? })\`, \`${rosterTool}({ section?: "all"|"protocol"|"roster", rawArgs?, preset? })\`, \`${answerTool}({ agentId, requestId, answers?, behavior?, message? })\`.`,
    waitLine,
  ];
  if (options.teamName) {
    lines.push(`- Active Preset: \`${options.teamName}\``);
  }
  if (options.userConstraints && options.userConstraints.length > 0) {
    lines.push("- Active Task Constraints:");
    for (const c of options.userConstraints) {
      lines.push(`  ${c}`);
    }
  }
  if (options.rosterLines && options.rosterLines.length > 0) {
    lines.push("- Active Team Roster:");
    for (const r of options.rosterLines) {
      lines.push(`  ${r}`);
    }
  }
  if (options.preservedSubagents.length > 0) {
    lines.push(
      "- Existing team subagents (reuse via `agentId` for same-phase rework/follow-up; keep their workspace):",
    );
    const listed = options.preservedSubagents.slice(
      -POST_COMPACT_SUBAGENT_LIMIT,
    );
    for (const s of listed) {
      const scopePart = s.scopeLabel ? ` | scope=${s.scopeLabel}` : "";
      lines.push(
        `  - \`${s.agentId}\` | ${s.role} | ${s.modelBadge} | status=${s.status}${scopePart}${handoffWorkspace(s)} | ${s.title}`,
      );
    }
    const omitted = options.preservedSubagents.length - listed.length;
    if (omitted > 0)
      lines.push(
        `  - ${omitted} additional ${omitted === 1 ? "subagent" : "subagents"} omitted.`,
      );
  }
  return lines.join("\n");
}

export interface HandoffSubagentBrief {
  agentId: string;
  workspaceId?: string;
  role: string;
  modelBadge: string;
  status: string;
  title: string;
  scopeLabel?: string;
  lastSummary?: string;
}

function handoffWorkspace(s: HandoffSubagentBrief): string {
  return s.workspaceId ? ` | workspaceId=\`${s.workspaceId}\`` : "";
}

export function buildSubagentHandoffPrompt(options: {
  role: string;
  fromAgentId: string;
  fromModel: string;
  reason: "quota" | "overload" | "manual";
  reasonDetail?: string;
  originalPrompt: string;
  partialProgress?: string;
  scopeLabel?: string;
}): string {
  const isDeveloper = options.role === "developer";
  const reasonLabel =
    options.reason === "quota"
      ? "Previous model hit a 5h / usage limit"
      : options.reason === "overload"
        ? "Previous model hit provider overload"
        : "Manual backup switch";

  const scopeLine = options.scopeLabel
    ? `Assigned scope: ${options.scopeLabel}`
    : "";

  const devContinuityRule = isDeveloper
    ? "- **Inspect existing workspace edits first**: run `git status` and `git diff` to see what the previous Developer already changed, then finish the remaining work and checks on top — **do not start from scratch**."
    : "- Deliver a complete, independent final result based on the original assignment and any partial progress below.";

  const progressBlock = options.partialProgress
    ? ["", "### Previous Partial Progress", options.partialProgress]
    : [];

  return [
    `[Team Subagent Backup Takeover · ${options.role}]`,
    `Reason: ${reasonLabel}${options.reasonDetail ? ` (${options.reasonDetail})` : ""}`,
    `Previous session: \`${options.fromAgentId}\` (${options.fromModel}, left read-only in place)`,
    scopeLine,
    devContinuityRule,
    "",
    "### Original Assignment",
    options.originalPrompt,
    ...progressBlock,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildCoordinatorSubagentSwappedNotice(options: {
  role: string;
  oldAgentId: string;
  newAgentId: string;
  oldModel: string;
  newModel: string;
  scopeLabel?: string;
  coordinatorProvider?: string | null;
}): string {
  const isDeveloper = options.role === "developer";
  const dispatchTool = formatPaseoToolName(
    "paseo_team_dispatch",
    options.coordinatorProvider,
  );
  return [
    `[Team Auto Backup Switch] Previous ${options.role}${options.scopeLabel ? ` (${options.scopeLabel})` : ""} \`${options.oldAgentId}\` (${options.oldModel}) hit a 5h/usage limit and was automatically switched to \`${options.newModel}\` (new session \`${options.newAgentId}\`).`,
    isDeveloper
      ? `- Do NOT manually re-dispatch; wait for \`${options.newAgentId}\` to finish and direct any future rework for this module to \`${dispatchTool}\` with \`agentId: "${options.newAgentId}"\`.`
      : `- Do NOT manually re-dispatch; simply wait for \`${options.newAgentId}\` to complete.`,
  ].join("\n");
}

export function buildCoordinatorSubagentWaitingNotice(options: {
  role: string;
  agentId: string;
  resetsAt: string | null;
}): string {
  return `[Team Waiting Quota Reset] ${options.role} \`${options.agentId}\` hit a usage limit and is scheduled to auto-resume${options.resetsAt ? ` (est. reset ${options.resetsAt})` : ""}. Do not re-dispatch; wait for completion.`;
}

export function buildTeamRosterUpdatedNotice(options: {
  previousTeamName?: string;
  teamName: string;
  rosterLines: string[];
}): string {
  const transition =
    options.previousTeamName && options.previousTeamName !== options.teamName
      ? `Active Preset changed: \`${options.previousTeamName}\` -> \`${options.teamName}\``
      : `Active Preset: \`${options.teamName}\` (seat/model configuration updated)`;
  return ["[Team Roster Updated]", transition, ...options.rosterLines].join(
    "\n",
  );
}

function sanitizePermissionNoticeSnippet(
  raw: string | null | undefined,
  maxChars: number,
): string {
  if (typeof raw !== "string") return "";
  return redactPermissionSummary(raw, maxChars);
}

export function buildCoordinatorSubagentPermissionNotice(options: {
  role: string;
  agentId: string;
  title: string;
  requestId?: string | null;
  toolName?: string | null;
  description?: string | null;
  inputSummary?: string | null;
  coordinatorProvider?: string | null;
}): string {
  const toolPart = options.toolName?.trim()
    ? ` (blocked on tool \`${options.toolName.trim()}\`)`
    : "";
  const description = sanitizePermissionNoticeSnippet(
    options.description,
    PERMISSION_DESCRIPTION_MAX_CHARS,
  );
  const inputSummary = sanitizePermissionNoticeSnippet(
    options.inputSummary,
    PERMISSION_INPUT_SUMMARY_MAX_CHARS,
  );
  const requestId = options.requestId?.trim() || "";
  const lines = [
    `[Team Subagent Awaiting Approval] \`${options.agentId}\` (${options.role} · ${options.title}) is paused waiting for manual permission approval${toolPart}.`,
  ];
  if (requestId) {
    lines.push(`- Request ID: \`${requestId}\``);
  }
  if (description) {
    lines.push(`- Reason: ${description}`);
  }
  if (inputSummary) {
    lines.push(`- Input: ${inputSummary}`);
  }
  if (requestId) {
    const answerTool = formatPaseoToolName(
      "paseo_team_answer",
      options.coordinatorProvider,
    );
    lines.push(
      `- If the blocked action is unnecessary or off-plan (e.g., Plan Mode, an avoidable cleanup, or a path outside the worktree), unblock the subagent directly via \`${answerTool}({ agentId: "${options.agentId}", requestId: "${requestId}", behavior: "deny", message: "<clear alternative instruction>" })\` and end your turn to wait.`,
    );
    lines.push(
      "- Otherwise (if the blocked action itself is genuinely required and needs human sign-off), notify the user to approve/deny it in that tab (do not try to `allow` tool/plan permissions via `paseo_team_answer`).",
    );
  } else {
    lines.push(
      "- Please notify the user to approve/deny it in that tab, or archive and replace the subagent instead of waiting indefinitely.",
    );
  }
  return lines.join("\n");
}

export function buildCoordinatorSubagentQuestionNotice(options: {
  role: string;
  agentId: string;
  title: string;
  requestId: string;
  inputJson: string;
  coordinatorProvider?: string | null;
}): string {
  const answerTool = formatPaseoToolName(
    "paseo_team_answer",
    options.coordinatorProvider,
  );
  const dispatchTool = formatPaseoToolName(
    "paseo_team_dispatch",
    options.coordinatorProvider,
  );
  const aliasNote = formatProviderToolAliasNote(
    "paseo_team_answer",
    options.coordinatorProvider,
  );

  return [
    `[Team Subagent Question] \`${options.agentId}\` (${options.role} · ${options.title}) raised a formal question (requestId: \`${options.requestId}\`):`,
    options.inputJson,
    `- Adjudicate only within existing user authorization: call \`${answerTool}\`${aliasNote} with \`agentId: "${options.agentId}"\`, \`requestId: "${options.requestId}"\`, and \`answers: ["<answer for question 1>", ...]\` (ordered 1:1 with \`questions\`; pass \`behavior: "deny"\` only to dismiss) to deliver the answer and close the question card.`,
    `- Do NOT send an ordinary \`${dispatchTool}\` follow-up instead (it leaves the question pending); if the user already answered it, stop without re-sending; if it requires a user decision, ask the user directly.`,
  ].join("\n");
}

export function buildCoordinatorHandoffPrompt(options: {
  fromAgentId: string;
  fromModel: string;
  reason: "quota" | "overload" | "manual";
  reasonDetail?: string;
  goal: string;
  recentTranscript: string[];
  preservedSubagents: HandoffSubagentBrief[];
  inFlightSubagentIds: string[];
  targetProvider?: string | null;
}): string {
  const dispatchTool = formatPaseoToolName(
    "paseo_team_dispatch",
    options.targetProvider,
  );
  const reasonLabel =
    options.reason === "quota"
      ? "Previous coordinator hit a 5h / usage limit"
      : options.reason === "overload"
        ? "Previous coordinator hit provider overload"
        : "Manual coordinator handoff";

  const subagentLines =
    options.preservedSubagents.length > 0
      ? options.preservedSubagents.map((s) => {
          const scopePart = s.scopeLabel ? ` | scope=${s.scopeLabel}` : "";
          const summaryPart = s.lastSummary
            ? `\n  - Last summary: ${s.lastSummary}`
            : "";
          return `- \`${s.agentId}\` | ${s.role}${scopePart} | ${s.modelBadge} | status=\`${s.status}\` | ${s.title}${handoffWorkspace(s)}${summaryPart}`;
        })
      : ["- No subagents spawned yet (dispatch per team protocol)."];

  const inFlightBlock =
    options.inFlightSubagentIds.length > 0
      ? [
          "",
          "### In-Flight Subagents (Do NOT Re-Dispatch)",
          `These subagents from the previous coordinator are still running: ${options.inFlightSubagentIds.map((id) => `\`${id}\``).join(", ")}.`,
          "Paseo Team will automatically forward their completion summaries to you when they finish. If no independent action is needed now, briefly acknowledge handoff and end your turn to wait.",
        ]
      : [];

  const transcriptBlock =
    options.recentTranscript.length > 0
      ? ["", "### Recent Coordinator Context", ...options.recentTranscript]
      : [];

  return [
    "[Team Coordinator Handoff]",
    `Reason: ${reasonLabel}${options.reasonDetail ? ` (${options.reasonDetail})` : ""}`,
    `Previous coordinator: \`${options.fromAgentId}\` (${options.fromModel}, left read-only in place)`,
    `Task goal: ${options.goal}`,
    "",
    "### Takeover Rules (Coordinator-Only Switch; Preserve Existing Subagents)",
    "- You are now the **sole active Coordinator** for this workspace. Follow the Paseo Team protocol in your system prompt (never edit repository product code yourself).",
    "- **Reuse existing subagent sessions**: all Developer (including parallel module Developers), DevOps, Expert, and Reviewer sessions listed below remain live. For same-phase rework or follow-ups, **call `" +
      dispatchTool +
      "` with the matching existing `agentId`** instead of creating a duplicate session.",
    "- Do NOT re-dispatch Reviewers that already `APPROVE`d in R1 for localized R2 fixes (re-review only if cross-module structure was redesigned); wait for in-flight subagents to finish rather than duplicating them.",
    "",
    "### Preserved Subagent Roster",
    ...subagentLines,
    ...inFlightBlock,
    ...transcriptBlock,
    "",
    "Review the current state and seamlessly continue the next step (or briefly acknowledge and end your turn if waiting on in-flight subagents).",
  ].join("\n");
}

export function buildSubagentContextHint(
  usage: AgentSnapshotLike["lastUsage"],
): string | undefined {
  const used = usage?.contextWindowUsedTokens;
  const max = usage?.contextWindowMaxTokens;
  if (
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    typeof max !== "number" ||
    !Number.isFinite(max) ||
    max <= 0
  )
    return;
  const ratio = used / max;
  if (ratio < 0.65) return;
  const tokens = (n: number) =>
    n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);
  const pct = Math.round(100 * ratio);
  if (ratio >= 0.75) {
    return `High context usage: ${pct}% (${tokens(used)}/${tokens(max)} tokens). Do NOT reuse this agentId—even for same-phase R2 re-reviews or follow-ups, start a fresh session instead (pass the adopted R1 blocking items and target directly) to avoid mid-turn compaction.`;
  }
  return `High context usage: ${pct}% (${tokens(used)}/${tokens(max)} tokens). Start a fresh session instead of reusing this agentId for the next unrelated phase or periodic check.`;
}

export const REVIEW_CIRCUIT_BREAKER_SINGLE_BLOCKING = 4;
export const REVIEW_CIRCUIT_BREAKER_TOTAL_BLOCKING = 6;

interface ReviewCircuitBreakerMember {
  role: string;
  outcomeKind: "completed" | "failed" | "canceled";
  verdict?: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null;
  hasBlockingItems?: boolean;
  blockingCount?: number;
}

export function buildReviewCircuitBreakerHint(
  members: readonly ReviewCircuitBreakerMember[],
): string | undefined {
  if (members.length === 0) return undefined;
  const allReviewers = members.every(
    (m) => m.role === "code-reviewer" || m.role === "plan-reviewer",
  );
  if (!allReviewers || !members.every((m) => m.outcomeKind === "completed")) {
    return undefined;
  }

  let totalBlocking = 0;
  let maxSingleBlocking = 0;
  let anyBlocked = false;
  for (const m of members) {
    if (m.verdict === "BLOCKED") anyBlocked = true;
    const rawCount = m.blockingCount;
    const count =
      typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount >= 0
        ? Math.floor(rawCount)
        : m.hasBlockingItems
          ? 1
          : 0;
    totalBlocking += count;
    if (count > maxSingleBlocking) maxSingleBlocking = count;
  }

  const highVolume =
    maxSingleBlocking >= REVIEW_CIRCUIT_BREAKER_SINGLE_BLOCKING ||
    totalBlocking >= REVIEW_CIRCUIT_BREAKER_TOTAL_BLOCKING;
  if (!highVolume && !anyBlocked) return undefined;

  const isPlanReview = members.every((m) => m.role === "plan-reviewer");
  const itemWord = totalBlocking === 1 ? "item" : "items";
  const reason = highVolume
    ? `High blocking volume (${totalBlocking} blocking ${itemWord}${members.length > 1 ? ` across ${members.length} reviewers` : ""}${anyBlocked ? ", including BLOCKED" : ""})`
    : `Review returned BLOCKED${totalBlocking > 0 ? ` (${totalBlocking} blocking ${itemWord})` : ""}`;

  if (isPlanReview) {
    return `[Complexity Check] ${reason}: pause before patching item-by-item. Check from first principles whether a cluster of these blockers stems from one non-core component, coupled secondary scope, or an unverified data/scale assumption—prefer removing or decoupling that source (running a quick read-only probe against real data/code when feasible) and confirming a simpler direction with the user over stacking fixes into R2.`;
  }
  return `[Complexity Check] ${reason}: pause before patching item-by-item. Check from first principles whether a cluster of these blockers stems from an overly complex design choice, coupled secondary scope, or an unverified assumption—prefer simplifying or decoupling the root cause (or escalating trade-offs to the user) over stacking local workarounds.`;
}

export function buildBridgedSubagentResultPrompt(options: {
  childAgentId: string;
  role: string;
  title: string;
  outcomeKind: "completed" | "failed" | "canceled";
  summary: string;
  remainingInFlightIds: string[];
  flushReason?: "complete" | "urgent" | "timeout";
  verdict?: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null;
  hasBlockingItems?: boolean;
  blockingCount?: number;
  extraHint?: string;
  coordinatorProvider?: string | null;
}): string {
  const activityTool = formatPaseoToolName(
    "get_agent_activity",
    options.coordinatorProvider,
  );
  const statusText =
    options.outcomeKind === "completed"
      ? "completed"
      : options.outcomeKind === "failed"
        ? "failed"
        : "canceled";

  const isReviewer =
    options.role === "code-reviewer" || options.role === "plan-reviewer";
  const reasonTag =
    options.flushReason === "timeout"
      ? "Wait timeout reached; flushing arrived result first. "
      : options.flushReason === "urgent"
        ? "Immediate flush triggered by failure or blocker. "
        : "";
  const hasBlockedVerdict = options.verdict === "BLOCKED";
  const circuitBreakerHint =
    options.remainingInFlightIds.length === 0 ||
    (options.flushReason === "urgent" && hasBlockedVerdict)
      ? buildReviewCircuitBreakerHint([
          {
            role: options.role,
            outcomeKind: options.outcomeKind,
            verdict: options.verdict,
            hasBlockingItems: options.hasBlockingItems,
            blockingCount: options.blockingCount,
          },
        ])
      : undefined;
  const remainingLine =
    options.remainingInFlightIds.length > 0
      ? `\n${reasonTag}Other preserved subagents still running: ${options.remainingInFlightIds.map((id) => `\`${id}\``).join(", ")} (wait for them if needed before final adjudication).${circuitBreakerHint ? `\n${circuitBreakerHint}` : ""}`
      : isReviewer && options.outcomeKind === "completed"
        ? `\nAll reviewers for this round have reported: adjudicate findings on factual validity and real impact, send rework for genuine blockers, and do not re-dispatch reviewers who already \`APPROVE\`d in R1 for localized R2 fixes.${circuitBreakerHint ? `\n${circuitBreakerHint}` : ""}`
        : "";

  const extraLine = options.extraHint?.trim()
    ? `\n${options.extraHint.trim()}`
    : "";

  return [
    `[Team Subagent Result] \`${options.childAgentId}\` (${options.role} · ${options.title}) ${statusText}`,
    "",
    options.summary ||
      `(No text summary returned; call \`${activityTool}\` if needed.)`,
    extraLine,
    remainingLine,
  ]
    .filter(Boolean)
    .join("\n");
}

export interface MergedBatchMemberEntry {
  childAgentId: string;
  role: string;
  title: string;
  outcomeKind: "completed" | "failed" | "canceled";
  summary: string;
  verdict?: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null;
  hasBlockingItems?: boolean;
  blockingCount?: number;
  extraHint?: string;
}

export function buildMergedBatchResultPrompt(options: {
  members: MergedBatchMemberEntry[];
  remainingInFlightIds: string[];
  flushReason?: "complete" | "urgent" | "timeout";
  coordinatorProvider?: string | null;
}): string {
  const activityTool = formatPaseoToolName(
    "get_agent_activity",
    options.coordinatorProvider,
  );
  const allReviewers =
    options.members.length > 0 &&
    options.members.every(
      (m) => m.role === "code-reviewer" || m.role === "plan-reviewer",
    );
  const allCompleted = options.members.every(
    (m) => m.outcomeKind === "completed",
  );
  const allApproved =
    allReviewers &&
    allCompleted &&
    options.remainingInFlightIds.length === 0 &&
    options.members.every(
      (m) =>
        m.verdict === "APPROVE" &&
        !m.hasBlockingItems &&
        !(typeof m.blockingCount === "number" && m.blockingCount > 0),
    );

  const header = `[Team Parallel Results] ${options.members.length} subagent results collected${allApproved ? " (ALL APPROVED, no blocking items)" : ""}`;

  const sections = options.members.map((m, idx) => {
    const statusText =
      m.outcomeKind === "completed"
        ? "completed"
        : m.outcomeKind === "failed"
          ? "failed"
          : "canceled";
    const body =
      m.summary ||
      `(No text summary returned; call \`${activityTool}\` if needed.)`;
    const extra = m.extraHint?.trim() ? `\n${m.extraHint.trim()}` : "";
    return [
      `### ${idx + 1}. \`${m.childAgentId}\` (${m.role} · ${m.title}) ${statusText}`,
      body + extra,
    ].join("\n");
  });

  const footerLines: string[] = [];
  if (options.remainingInFlightIds.length > 0) {
    const reasonTag =
      options.flushReason === "timeout"
        ? "Wait timeout reached; flushing arrived results first. "
        : options.flushReason === "urgent"
          ? "Immediate flush triggered by failure or blocker. "
          : "";
    footerLines.push(
      `${reasonTag}Other subagents still running: ${options.remainingInFlightIds.map((id) => `\`${id}\``).join(", ")}.`,
    );
    if (
      options.flushReason === "urgent" &&
      options.members.some((m) => m.verdict === "BLOCKED")
    ) {
      const circuitBreakerHint = buildReviewCircuitBreakerHint(options.members);
      if (circuitBreakerHint) {
        footerLines.push(circuitBreakerHint);
      }
    }
  } else if (allApproved) {
    footerLines.push(
      "All reviewers gave `APPROVE` with zero blocking items: summarize any helpful `advice:` notes and wrap up for the user.",
    );
  } else if (allReviewers && allCompleted) {
    footerLines.push(
      "All reviewers for this round have reported: adjudicate findings on factual validity and real impact, send rework for genuine blockers, and do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes.",
    );
    const circuitBreakerHint = buildReviewCircuitBreakerHint(options.members);
    if (circuitBreakerHint) {
      footerLines.push(circuitBreakerHint);
    }
  }

  return [
    header,
    "",
    ...sections,
    ...(footerLines.length > 0 ? ["", ...footerLines] : []),
  ].join("\n");
}

export const FRESH_COORDINATOR_CHECKLIST_MARKER =
  "[Team Fresh Coordinator Handoff Request]";

export function buildFreshCoordinatorChecklistRequestPrompt(): string {
  return [
    FRESH_COORDINATOR_CHECKLIST_MARKER,
    "The user requested a **Fresh Coordinator** relay. **Do NOT edit any files, dispatch any subagents, or run unnecessary tools.** Directly from your full current context, output a **lossless handoff checklist** for the fresh coordinator session that will be created next:",
    "1. **Overall goal & current phase**: completed milestones/changes and exact current stopping point;",
    "2. **All user requirements, constraints, preferences, and what this task will not do**: list every detail, including ad-hoc constraints mentioned mid-chat;",
    "3. **Verified facts & key file anchors**: modified files, `file:line` anchors, key decisions, pitfalls, and ruled-out options;",
    "4. **Active or reusable subagents**: `agentId`, role, and latest state (or None);",
    "5. **Concrete next steps & acceptance criteria**.",
    "Output the handoff checklist directly without running tools or dispatching tasks.",
  ].join("\n");
}

export function buildFreshCoordinatorTakeoverPrompt(options: {
  fromAgentId: string;
  modelLabel: string;
  checklist: string;
  preservedSubagents: HandoffSubagentBrief[];
  inFlightSubagentIds: string[];
  targetProvider?: string | null;
}): string {
  const dispatchTool = formatPaseoToolName(
    "paseo_team_dispatch",
    options.targetProvider,
  );
  const subagentBlock =
    options.preservedSubagents.length > 0
      ? options.preservedSubagents.map((s) => {
          const scopeText = s.scopeLabel ? ` [${s.scopeLabel}]` : "";
          return `- \`${s.agentId}\` (${s.role}${scopeText} · ${s.modelBadge} · ${s.status}) — ${s.title}${handoffWorkspace(s)}`;
        })
      : ["- No existing or running subagents."];

  return [
    `[Team Fresh Coordinator Takeover] Continuing from previous coordinator \`${options.fromAgentId}\` (${options.modelLabel}).`,
    "",
    "### Original Coordinator Handoff Checklist (Verbatim)",
    options.checklist.trim(),
    "",
    "### Preserved Team Subagents",
    ...subagentBlock,
    ...(options.inFlightSubagentIds.length > 0
      ? [
          "",
          `> ${options.inFlightSubagentIds.length} subagent(s) still running (${options.inFlightSubagentIds.map((id) => `\`${id}\``).join(", ")}): wait for their automatic \`[Team Subagent Result]\` callbacks instead of re-dispatching.`,
        ]
      : []),
    "",
    "### Next Action",
    `- Continue dispatching or reusing team members via \`${dispatchTool}\`.`,
    "- **Confirm receipt in 3–5 concise lines (highlighting key constraints and immediate next steps), then wait for the user's next instruction — do NOT dispatch new tasks or edit files on your own.**",
  ].join("\n");
}
