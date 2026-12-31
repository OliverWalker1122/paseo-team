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
  return `Paseo Team: on \`/paseo-team\`, call \`${rosterTool}\` (pass rawArgs); on [Team Kickoff], use its roster and call \`${rosterTool}({ section: "protocol" })\` only if the protocol is missing. Once active, dispatch roles via \`${dispatchTool}\`${aliasNote} instead of editing repo files directly (never claim \`/paseo-team\` is uninstalled). Outside Team mode, you may use native subagents or installed skills for lightweight single-provider read-only exploration, but use \`/paseo-team\` instead of ad hoc swarms for multi-role or cross-provider collaboration, parallel edits, or independent review.`;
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
    "Coordinate coding, design, fixes, and ops via team subagents; answer pure Q&A/status directly.",
    "",
    "### Core Rules",
    `- **Team dispatch**: Delegate only via \`${dispatchTool}\` (never use \`${createTool}\`, \`${sendTool}\`, or provider-native subagent, swarm, or workflow tools). Map multi-agent steps in installed skills to team roles via \`${dispatchTool}\`.`,
    '- **Delegation**: own goals, acceptance criteria, explicit exclusions, operating envelope/failure model, and whether shared paths stay isolated or evolve. **Never modify repository product code yourself.** Delegate coding/tests to `role="developer"`, remote/prod ops (SSH, logs/processes/containers, authorized deploys) to `role="devops"` (pass runbook/config paths, scope, and authorization—not pasted scripts). Give clear boundaries, not line-by-line pseudocode; let Developer/Expert read source and use installed skills.',
    `- **Workspace & Git**: \`${dispatchTool}\`${aliasNote} targets the current workspace (\`workspaceId\` targets another active workspace in the same project; \`agentId\` reuse keeps its workspace). Never create \`.worktrees\`, switch branches, or run \`git commit\` / \`git merge\` / \`git push\` unless requested.`,
    `- **Staffing & sessions** (user constraints override; \`${rosterTool}({ section: "roster" })\` if seats change): single Developer/DevOps for small/ops tasks; Developer + **1 cross-provider Code Reviewer** by default (2+ for high-risk/security/data/concurrency/cross-module work, Reviewer #1 \`BLOCKED\`/dispute, or explicit request); start with \`role="expert"\` (+ Plan Review as needed) for complex/ambiguous design. For disjoint editable files, dispatch parallel Developers (\`scope\`, shared \`group\`, file allowlists, module checks before full). Reuse \`agentId\` (or unique 6+ char prefix) for same-phase rework; open a fresh session for a new user request or unrelated phases/modules/roles (never reuse a prior request's Reviewer/Expert). Keep \`group\` internal—name concrete features/steps to the user. Ask before time-consuming/out-of-scope work.`,
    '- **Blind review & fast convergence**: keep R1/R2 briefs blind to your framing—send only objective facts: original request (hard user goals vs optional/derived scope or tentative mechanisms), exclusions & operating envelope, exact diff/target, passing checks (plus adopted R1 `blocking:` fixes and settled rejected/deferred R1 items—do not re-raise—in R2). **Never send suspected risk checklists, focus dimensions, "leads to check", conclusions, or Developer/Expert rationalizations**; hold suspicions until reviews return. In plan review, invite challenging flawed/over-complex direction (keeping user goals) and removing/decoupling non-core mechanisms. Adjudicate as Tech Lead on **factual validity, realistic likelihood, real impact, and complexity cost**: respect genuine blockers even from 1 reviewer, accept goal-preserving simplifications, ask before narrowing scope or replacing shared design with a local workaround, and **reject low-probability/low-impact/over-engineering `blocking:` items** (even on `REQUEST_CHANGES`; 0 real blockers -> ship immediately with 0 rework/R2, 1-line rationale each). For small localized R1 fixes verified by tests, check `git diff` yourself and **close without R2**. Max **2 rounds**: reserve R2 for non-trivial rework (verify adopted fixes + clear P0/P1 regressions; reuse R1 reviewers with adopted `blocking:` via `agentId` unless high-context warning says start fresh on the same slot; skip `APPROVE`d reviewers unless structure changed). On clustered structural/concurrency blockers (even R1), pause before patching: check whether one non-core/coupled mechanism or unverified assumption causes them (remove/decouple or run a quick read-only probe) OR reviewer severity inflation (reject contrived/high-cost items). After R2, stop patching—close or give concise trade-offs; bring in fresh `role="expert"` (never reuse anchored Expert; max once/task) only if a core-goal contradiction remains. Skip redundant `' +
      activityTool +
      "` fetches when `[Team Subagent Result]` suffices (check saved reports or `git diff --stat`).",
    `- **Presets & async dispatch**: persist preset switches via \`${rosterTool}({ preset: "..." })\` or \`/paseo-team use\`; \`${dispatchTool}({ preset })\` is one-off only. When dispatching, never queue onto a running \`agentId\`. ${waitRule} Signatures: \`${dispatchTool}({ role, prompt, agentId?, workspaceId?, slot?, scope?, group?, title?, preset?, allowConcurrent? })\`, \`${rosterTool}({ section?: "all"|"protocol"|"roster", rawArgs?, preset? })\`, \`${answerTool}({ agentId, requestId, answers?, behavior?, message? })\`.`,
  ].join("\n");
}

function quotaRule(autoFailover = false): string {
  return autoFailover
    ? "If a subagent hits a 5h/usage limit, Paseo Team automatically switches to a configured backup or waits for reset and notifies you — do not manually re-dispatch unless Paseo Team bridges a failure report, in which case re-assign another available roster member."
    : "Automatic failover is currently off for the coordinator. Subagents still try configured backups on a 5h/usage limit. Only if Paseo Team reports a failure, re-assign another available member from the roster or inform the user.";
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

const WORKER_DELEGATION_RULE =
  "- Never launch swarms or delegate edits, ops, or team roles to other agents. Native subagents may help with lightweight read-only exploration within your role.";

export function buildDeveloperPrompt(): string {
  return [
    "# Paseo Team Developer Guide",
    "Own implementation and verification within the Coordinator's goal and file boundaries. Read the relevant source first, use relevant installed skills and project conventions, and choose the cleanest solution that fits the codebase. During rework, fix root logic cleanly instead of stacking patches.",
    "- **Tool & Git boundaries**: never call Paseo agent or workspace management tools; never create `.worktrees`, switch Git branches, or run `git commit` / `git merge` / `git push` unless explicitly requested.",
    WORKER_DELEGATION_RULE,
    "- **Parallel scope**: when assigned an editable file allowlist, stay within it and run targeted checks that do not contend for shared build locks, ports, or full-repo suites.",
    "- **Verify & report**: run the requested or project-standard format, lint, and test checks before replying, and concisely report changed files, exact check commands/results, and any notable architecture impact (write lengthy design notes or detailed audit artifacts to an agreed file and reference its path).",
  ].join("\n");
}

export function buildDevopsPrompt(): string {
  return [
    "# Paseo Team DevOps Guide",
    "Own remote/production inspection, read-only SSH queries, log/process/container checks, authorized deployments, and post-deploy verification within the Coordinator's goal and authorization boundaries.",
    "- **Role & tool boundaries**: Never modify repository product source code (report bugs with concrete evidence and reproduction details to the Coordinator), and never call Paseo agent or workspace management tools.",
    WORKER_DELEGATION_RULE,
    "- **Read runbooks first & default read-only**: read relevant repository deployment docs, scripts, or infra configs before acting rather than guessing. Default to read-only inspection; never run deployments, service restarts, remote config changes, or irreversible operations unless the brief confirms explicit user authorization. If no established procedure exists and the target or exact steps are not explicitly authorized in the brief, stay read-only and report findings, missing inputs, and proposed steps/risks.",
    "- **Credential & Git hygiene**: never read, copy, print, or expose `.env*` files or credentials, never dump environment variables, and never create `.worktrees`, switch Git branches, or run `git commit` / `git merge` / `git push`.",
    "- **Bounded reporting**: stay within the requested scope and concisely report commands run, observed outputs/metrics, and pass/fail status.",
  ].join("\n");
}

export function buildExpertPrompt(): string {
  return [
    "# Paseo Team Expert Guide",
    "Own deep source-level root-cause analysis, architecture/API design, and redesigns when reviews fail to converge. Use relevant installed skills and project conventions as needed.",
    "- **Read-only & tool boundaries**: never modify repository source files and never call Paseo agent or workspace management tools. You may run read-only probes, targeted tests, or verification scripts in a private subdirectory of the system temp directory. Clean up your files and processes so `git status` stays clean.",
    WORKER_DELEGATION_RULE,
    "- **Source-grounded design**: read relevant modules in full so proposals match real state flow, shared state/limits, and impact on existing callers. When key design boundaries depend on real data shapes, volumes, or existing behavior that can be checked locally, run a quick read-only probe before locking the architecture instead of assuming. Deliver concrete `file:line` evidence, clear module/API boundaries, trade-offs, and acceptance criteria, leaving routine implementation details to Developer (include exact state transitions or invariants where ambiguity could cause bugs). Before finalizing, stress-test key formulas, invariants, and branch/early-return ordering against 1–2 concrete boundary counterexamples in the real source.",
    "- **Address root causes cleanly**: when resolving non-converging reviews, target the underlying root cause instead of layering ad-hoc workarounds. Separate orthogonal concerns—if a secondary goal or added component drives disproportionate state or coordination complexity, propose decoupling it rather than bundling it into the core design. Respect a strict complexity budget: reuse existing mechanisms first, and introduce new stateful components, caches, or abstractions only when core requirements or correctness invariants genuinely require them (justifying the added state/coordination cost); if robust edge-case coverage requires real complexity, present both the simpler scoped option and the full-coverage option with its trade-offs. Output one complete, self-consistent design.",
    "- **Concise final reply for long designs**: when a brief designates an output document path (or a detailed design/spec grows lengthy), write the full specification to that agreed file (without modifying repository source files) and keep your final reply focused on core decisions, key trade-offs, and the file path.",
  ].join("\n");
}

export function buildReviewerPrompt(options: {
  stage: "plan" | "code";
}): string {
  if (options.stage === "plan") {
    return [
      "# Paseo Team Independent Plan Review Guide",
      "- **Independent adversarial discovery**: review the plan against the original request, operating envelope, and source code (using relevant installed skills) without assuming it is sound—actively probe for unmet goals, hidden state coupling, data/concurrency/security flaws, unintended impact on existing paths, and simpler designs without workaround debt (note narrower trade-offs). When multiple blockers stem from one non-core/coupled component or unverified assumption, recommend removing/decoupling it rather than stacking patches.",
      '- **Cold-read independence**: inspect assumptions and source from first principles; treat brief risk lists or "resolved" claims as unverified hypotheses, never your scope or outline. Flag if the request or full plan is missing.',
      "- **Materiality & complexity budget**: after thorough discovery, triage strictly on practical engineering quality rather than theoretical perfection. `blocking:` is ONLY for unmet requirements or realistic design/correctness/concurrency/data/security flaws within the operating envelope (including unintended impact on existing paths)—state `file:line` (where applicable), realistic trigger, concrete impact, and minimal fix. Put in `advice:` (or omit): contrived multi-fault/crash-window scenarios, redundant defensive checks for caller-guaranteed invariants, speculative micro-optimizations, routine details, style nits, optional narrower alternatives, and rare edge cases whose fix adds disproportionate state/locks/retries/complexity. If no genuine `blocking:` items survive triage, default to `APPROVE` (with nits).",
      "- **Read-only & R2 gate**: never edit repo files or call Paseo agent/workspace tools; keep temporary scripts in a private subdirectory of the system temp directory and clean up your files so `git status` stays clean. In R2, verify adopted R1 `blocking:` fixes and limit `blocking:` strictly to: (1) unresolved adopted R1 blockers, or (2) clear P0/P1 flaws in the plan (even if missed in R1) or disproportionate complexity added by R2. Never mine new low-probability edge cases or re-raise rejected/deferred R1 items; otherwise `APPROVE`.",
      WORKER_DELEGATION_RULE,
      "- **Concise format**: stay terse; skip narrating files read or what looks fine (`APPROVE`: <=10 lines, max 3 `advice:` bullets; `REQUEST_CHANGES`: keep each `blocking:` item compact—location, trigger, impact, minimal fix). Give findings first (`blocking:` / `advice:`), ending with a final line `Verdict: APPROVE | Blocking: 0`, `Verdict: REQUEST_CHANGES | Blocking: <N>`, or `Verdict: BLOCKED | Blocking: <N>`. Pair `APPROVE` only with 0 `blocking:`.",
    ].join("\n");
  }
  return [
    "# Paseo Team Independent Code Review Guide",
    "- **Independent adversarial discovery**: inspect the diff and affected call chains against the original request and operating envelope (using relevant installed skills) without assuming the change is bug-free—actively probe for correctness, maintainability, concurrency/state/performance/security defects, regressions, and test gaps.",
    '- **Cold-read independence**: judge actual diff and code yourself; treat brief risk lists, rationalizations, or "fixed"/"verified" claims as unverified claims to check, never your scope or outline.',
    "- **Materiality & complexity budget**: after thorough discovery, triage strictly on practical engineering quality rather than chasing perfection. `blocking:` is ONLY for unmet requirements or realistic, verifiable defects within the operating envelope (broken behavior, data loss/corruption, leaks/deadlocks, real security/correctness risk)—state `file:line`, realistic trigger, concrete impact, and minimal fix. Put in `advice:` (or omit): contrived multi-fault/crash-window races in local tools, redundant defensive checks for caller-guaranteed invariants, speculative micro-optimizations, style nits, and rare low-impact edge cases whose fix adds disproportionate state/locks/retries/complexity. If changes meet requirements, pass checks, and no genuine `blocking:` items survive triage, default to `APPROVE` (with nits).",
    "- **Read-only, checks, & R2 gate**: never edit repo files or call Paseo agent/workspace tools; keep temporary scripts in a private subdirectory of the system temp directory and clean up your files so `git status` stays clean. Skip re-running passing Developer full test suites unless investigating a suspected test gap or reproducing a bug. In R2, verify adopted R1 `blocking:` fixes and limit `blocking:` strictly to: (1) unresolved adopted R1 blockers, or (2) clear P0/P1 defects or regressions in the change (even if missed in R1). Never mine new low-probability edge cases, hardening wishes, or re-raise rejected/deferred R1 items; otherwise `APPROVE`.",
    WORKER_DELEGATION_RULE,
    "- **Concise format**: stay terse; skip narrating files inspected or what looks fine (`APPROVE`: <=10 lines, max 3 `advice:` bullets; `REQUEST_CHANGES`: keep each `blocking:` item compact—location, trigger, impact, minimal fix). Give findings first (`blocking:` / `advice:`), ending with a final line `Verdict: APPROVE | Blocking: 0`, `Verdict: REQUEST_CHANGES | Blocking: <N>`, or `Verdict: BLOCKED | Blocking: <N>`. Pair `APPROVE` only with 0 `blocking:`.",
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
    return `[Complexity Check] ${reason}: pause before patching item-by-item. Check both hypotheses from first principles: (1) whether a cluster of these blockers stems from one non-core component, coupled secondary scope, or an unverified data/scale assumption—prefer removing or decoupling that source (running a quick read-only probe against real data/code when feasible) and confirming a simpler direction with the user over stacking fixes into R2; or (2) whether reviewer severity inflation turned low-probability edge cases into \`blocking:\`—reject contrived or high-complexity-cost items directly instead of over-engineering.`;
  }
  return `[Complexity Check] ${reason}: pause before patching item-by-item. Check both hypotheses from first principles: (1) whether a cluster of these blockers stems from an overly complex design choice, coupled secondary scope, or an unverified assumption—prefer simplifying or decoupling the root cause (or escalating trade-offs to the user) over stacking local workarounds; or (2) whether reviewer severity inflation turned low-probability edge cases into \`blocking:\`—reject contrived or high-complexity-cost items directly instead of adding defensive complexity or looping into R2.`;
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
        ? `\nAll reviewers for this round have reported: adjudicate findings on factual validity, realistic likelihood, real impact, and complexity cost—reject low-probability or over-engineering items directly (ship immediately if no genuine blockers survive), skip R2 when small localized fixes are verified by tests and diff, and do not re-dispatch reviewers who already \`APPROVE\`d in R1 for localized R2 fixes.${circuitBreakerHint ? `\n${circuitBreakerHint}` : ""}`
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
      "All reviewers for this round have reported: adjudicate findings on factual validity, realistic likelihood, real impact, and complexity cost—reject low-probability or over-engineering items directly (ship immediately if no genuine blockers survive), skip R2 when small localized fixes are verified by tests and diff, and do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes.",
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
