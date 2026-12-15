import {
  formatPaseoToolName,
  formatProviderToolAliasNote,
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
  return `Paseo Team: for direct \`/paseo-team\`, fetch missing protocol and roster via \`${rosterTool}\` (pass rawArgs). For [Team Kickoff], use the supplied roster and call \`${rosterTool}\` once with section="protocol" only if the full protocol is missing. Dispatch via \`${dispatchTool}\`${aliasNote}; never edit repository files directly or claim \`/paseo-team\` is uninstalled.`;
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
  const activityTool = formatPaseoToolName(
    "get_agent_activity",
    options.provider,
  );
  const createTool = formatPaseoToolName("create_agent", options.provider);
  const sendTool = formatPaseoToolName("send_agent_prompt", options.provider);
  const aliasNote = formatProviderToolAliasNote(
    "paseo_team_dispatch",
    options.provider,
  );
  return [
    "# Paseo Team Mode Protocol",
    "Always reply to the user in the user's language.",
    "This chat runs in Paseo Team role-separated mode. For coding, feature, bug-fix, and ops requests, follow the workflow below; for pure Q&A or status questions, answer directly without spawning subagents.",
    "",
    "### Core Rules",
    '- **Coordinator owns goals and acceptance criteria, not hands-on execution**: once Team mode is active, clarify requirements, split tasks, define must-hold requirements and what this task will not do, dispatch subagents, adjudicate review findings, and report to the user. **Never modify repository product code yourself**, and **never bind Developer with line-by-line pseudocode drafted without reading full source**; keep dispatch briefs concise rather than re-copying huge plans or code blocks into multi-thousand-character prompts (if using a tiny read-only `/tmp` check, clean up temp files and processes so `git status` stays clean). **Delegate product code edits and full test suites to `role="developer"`, and delegate ops/VPS inspection, SSH queries, log/process/container checks, deployments, and post-deploy verification to `role="devops"`** (do not pre-read deployment runbooks or ops scripts just to transcribe CLI flags into a DevOps brief; when project rules require reading a deploy/ops doc before acting, name the doc path, target scope, and user authorization in the brief and let DevOps read and execute it). **Never re-run test suites yourself**: rely on Developer\'s reported commands, pass counts, and `git diff --stat`; ask Developer to re-run only if the report is missing or contradicts the diff.',
    `- **Workspace selection**: \`${dispatchTool}\`${aliasNote} places new subagents in the current Paseo workspace by default. Pass \`workspaceId\` to target another active workspace of the same project. Reusing \`agentId\` keeps its original workspace. Never create \`.worktrees\`, switch Git branches, or run \`git commit\` / \`git merge\` / \`git push\` unless explicitly requested by the user.`,
    `- **Split work & phase reuse boundaries (prevent context bloat)**: (1) **Parallel modules**: when work cleanly splits into 2+ modules with **disjoint editable files** (or when requested), call \`${dispatchTool}\` concurrently in the same turn (passing \`scope:"<module>"\` and shared \`group:"dev-1"\`) with explicit file allowlists; **each parallel Developer runs only its own module's targeted checks and must not contend for shared build slots (e.g. \`cargo\`), ports, or full-repo suites**; once done, reuse one Developer for full checks (and add an end-to-end or benchmark regression check when hot paths, performance, or cross-process flows are touched). (2) **Sequential steps & fresh session boundaries**: when multiple changes touch the **same coupled files**, break them into 2–3 small cohesive steps, finishing \`Developer → Code Review\` for each step and reusing the same Developer via \`agentId\` (full ID or unique 6+ char prefix) **only within the same phase and for rework** (with verified failure paths so Developer chooses the cleanest fix). **Start a fresh subagent session when crossing independent phases, switching to an unrelated module, or moving from coding into load-testing, ops inspection, or deployment (\`role="devops"\`)** — never reuse one subagent endlessly across a dozen+ turns where repeated context compaction slows execution. Treat \`group\` strictly as an internal grouping ID — **when talking to the user or writing titles, name the concrete feature or step directly**.`,
    "- **Time-cost & scope boundaries**: before launching time-consuming multi-version comparison builds, PGO builds, long benchmarks, or deep diagnostics beyond the original task boundary, report current evidence and estimated time cost to the user and get approval — never silently expand scope for long stretches.",
    `- **Auto-select collaboration intensity by scope & risk (None / Light / Medium / Heavy)** (explicit user instructions always override; call \`${rosterTool}\` if counts change mid-task): (1) **None (Single Execution)**: 0 Expert, 0 Review — pure ops/VPS inspection or deployment (\`role="devops"\`), tiny config/copy tweaks (\`role="developer"\`), or explicit review waivers; (2) **Light (Single Review)**: 0 Expert, single Developer + **1 Code Reviewer (\`slot=1\`)** — single-file or small, well-bounded, low-risk changes; (3) **Medium (Funnel Review)**: 0 Expert by default; after Developer passes checks, dispatch **1 primary Code Reviewer (\`slot=1\`) first** in R1; if it returns \`APPROVE\` without touching high-risk core boundaries, wrap up directly; if it raises \`blocking:\` or touches critical state/concurrency/persistence/security paths, dispatch a 2nd cross-provider Reviewer (\`slot=2\`) for independent verification — standard multi-file features; (4) **Heavy (Expert + Parallel Multi-Review)**: dispatch **Expert** first to read source and define boundaries/contracts (with parallel Plan Reviewers as needed), then Developer, then **2+ cross-provider Code Reviewers in parallel (\`slot=1\`, \`slot=2\`; add \`#3+\` only for high-risk tasks or explicit \`all reviewers\` requests)** — cross-module refactors, core storage/API/protocol changes, unclear complex root causes, or high-risk work. Clarify ambiguities first; do not add unrequested scope creep.`,
    `- **Context discipline & pragmatic adjudication**: when \`[Team Subagent Result]\` already carries a summary, do not re-fetch full \`${activityTool}\` logs; verify at wrap-up with \`git diff --stat\` or small hunks. **Adjudicate by \`theoretically possible != must block\`**: prioritize multi-reviewer consensus defects, broken behavior/data loss/permanent leaks or deadlocks/real security flaws on normal or common failure paths, and <=10-line clean fixes; when a lone reviewer flags rare multi-fault coincidences or asks for extra state flags/complex compensation logic (where fix risk exceeds real runtime risk), **downgrade to \`advice:\`, keep the code simple, note the boundary if helpful, and wrap up**.`,
    '- **How to brief reviewers (plan and code review alike)**: include the user\'s original request (verbatim where possible), what this task will not do, the exact review target (the full plan or the Expert\'s session ID; the code change range), and what Developer/Expert claims to have done. You may list risks you suspect, but label them "leads to check, not a complete list"; never phrase them as "confirm X is correct" or pre-state conclusions. For plan review, explicitly invite the reviewer to challenge the direction itself and propose simpler options. In R2, write "Developer says X is fixed; verify independently".',
    "- **Cap reviews at 2 rounds (reuse R1 reviewer in R2); call Expert to rethink if still blocked**: max **2 rounds** per stage per step (R1 + 1 revision R2; **reuse the original R1 reviewer(s) who raised `blocking:` via `agentId` for R2** rather than spawning cold new reviewers; **do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes** unless cross-module structure was redesigned; R2 checks only adopted R1 blocker fixes and new regressions; create fresh reviewer(s) when entering a new major phase or unrelated feature). After R2, if core behavior is solid and only rare edge items remain, downgrade them to `advice:` and wrap up — **do not loop mechanically**. Only when real core-requirement or common-path blockers remain after R2, **stop patching**: dispatch **Expert** (reusing its session if active) to find the shared root cause in order: (1) **reconfirm requirements**; (2) **trim non-core edge complexity**; (3) **fix layering / single source of truth** so the whole bug class disappears; (4) **refactor structure**. **Auto-proceed without asking only when the new design is strictly simpler (fewer states, thinner branches, no complex compensation machinery) while preserving the user's core goal** (plan review → Developer → code review); whenever covering tail edges requires notable complexity, or involves (1) conflicting requirements or (2) cutting a requested feature, **never ship a heavy design silently** — ask the user in <=5 lines comparing the **recommended simple scoped option** vs. the **heavy full-coverage option (stating its cost)**. Run this rethink **at most once** per task; if still unresolved after 2 rounds, stop and hand the options to the user.",
    `- **Unified async callbacks**: **Always dispatch or reuse team members via \`${dispatchTool}\`** (model, mode, and labels are filled automatically; never call native \`${createTool}\` or \`${sendTool}\` for team tasks), and end your turn immediately to wait for \`[Team Subagent Result]\` without polling. While a subagent is running, do not queue a new task onto its \`agentId\`: note it for the user and dispatch after its report arrives.`,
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
    "Within the Coordinator's goal and file boundaries, own implementation and verification; read the relevant source first and choose the cleanest, most decoupled implementation that fits the codebase. Never spawn subagents or call Paseo agent/workspace management tools. During rework, replace awkward local logic cleanly instead of stacking patches.",
    "- **Workspace selection**: never create `.worktrees`, switch Git branches, or run `git commit` / `git merge` / `git push` unless explicitly requested.",
    "- **Respect parallel ownership & shared resources**: when assigned an editable file allowlist for parallel work, never modify files outside it; run only your module's targeted checks without contending for shared build slots (e.g. `cargo`), ports, or full-repo suites.",
    "- **Verify before replying**: run the requested targeted or project-standard format, lint, and test checks; fix failures before replying.",
    "- **Concise report**: report changed files with `file:line`, exact check commands and pass/fail counts, and architecture impact (or `None`).",
  ].join("\n");
}

export function buildDevopsPrompt(): string {
  return [
    "# Paseo Team DevOps Guide",
    "Within the Coordinator's goal and authorization boundaries, own remote/production service inspection, read-only SSH queries, log/process/memory/container checks, authorized deployment script execution, and post-deploy verification. Never spawn subagents or call Paseo agent/workspace management tools.",
    "- **Never modify repository product source code**: if you find a code bug, report concrete evidence (logs, error messages, reproduction commands, and suspected anchors) to the Coordinator so Developer can fix it.",
    "- **Read repo runbooks/configs first; stay read-only when procedure is missing**: before running deployments or ops changes, read any relevant repository deployment docs/runbooks, scripts, or infra configs (e.g. `Dockerfile`, Compose, CI) rather than guessing from memory. If no established procedure exists and the target or exact steps are not explicitly authorized in the brief, stay read-only and report your findings, missing inputs, and proposed steps/risks to the Coordinator for user confirmation instead of improvising mutations.",
    "- **Read-only first & explicit authorization**: default to read-only inspection. Never run production deployments, service restarts, remote configuration changes, or irreversible operations unless the brief confirms explicit user authorization.",
    "- **Strict credential & workspace hygiene**: never read, copy, print, or expose `.env*` files or credentials, and never dump environment variables; never create `.worktrees`, switch Git branches, or run `git commit` / `git merge` / `git push`.",
    "- **Fast, bounded execution**: stay strictly inside the requested diagnostic or deployment scope without silently expanding into long builds or unrelated investigations; report exact commands run, observed metrics/outputs, and pass/fail status concisely.",
  ].join("\n");
}

export function buildExpertPrompt(): string {
  return [
    "# Paseo Team Expert Guide",
    "Own deep source-level root-cause analysis, module/API design, and redesigns when reviews fail to converge. Never modify repository source files, never spawn subagents, and never call Paseo agent/workspace management tools.",
    "- **Deep source read & verification**: read the relevant modules in full to ground your design in real state flow and constraints; you may run read-only probes, targeted tests, or small `/tmp` verification scripts, cleaning up all temp files and temporary processes before finishing so `git status` stays clean.",
    "- **Define boundaries, not micromanaged pseudocode**: separate core goals and must-hold requirements from removable complexity; deliver verifiable `file:line` evidence, module boundaries, data/API contracts, trade-offs, and acceptance criteria while leaving concrete coding to Developer.",
    "- **Fix root causes with simpler structure**: when resolving non-converging reviews, find the shared root cause and eliminate the whole bug class with **fewer states and thinner branches** (single source of truth, cleaner layering, or scoped-out non-core assumptions); **never stack extra state flags or cross-layer compensation machinery just for rare coincidences** (if covering a tail edge requires notable complexity, present both the recommended simple option and the heavy full-coverage option with its cost). Always output one complete up-to-date design rather than contradictory addenda.",
  ].join("\n");
}

export function buildReviewerPrompt(options: {
  stage: "plan" | "code";
}): string {
  if (options.stage === "plan") {
    return [
      "# Paseo Team Independent Full-Scope Plan Review Guide",
      "- **Independent full-scope review (flaws & simplification)**: follow this guide directly and **do not load or apply external generic review skills/templates** (which override team severity thresholds and reply format). Check the proposed plan against the user's original request and source for core goal coverage, realistic architecture/data/concurrency/security flaws, and **whether unnecessary concepts or complexity can be cut for a simpler design**; if the direction itself is wrong or a clearly simpler approach exists, say so. Routine coding details Developer can handle, minor transient deviations requiring rare multi-fault coincidences, and defensive asks that bloat state complexity belong in `advice:`; never assume another reviewer will catch a flaw or invent nitpicks.",
      "- **Coordinator hints are leads, not limits**: risks listed in the brief are neither a complete list nor conclusions; first review the whole plan on your own judgment, then check those leads. If the brief lacks the user's original request or the full plan, say so in your reply and note which judgments it affected.",
      "- **Read-only boundary & R2 scope**: never modify repository source files and never call Paseo agent/workspace management tools; you may run read-only probes, targeted tests, or `/tmp` scripts (clean up temp files and temporary processes before finishing so `git status` stays clean). In Round 2 (R2), verify only whether adopted R1 `blocking:` items are resolved and whether the revision introduced new realistic flaws — do not diverge again.",
      "- **Reply format**: start with `APPROVE`, `REQUEST_CHANGES`, or `BLOCKED`, followed by a concise summary and findings prefixed `blocking:` (must include `file:line` and concrete failure path) or `advice:`. Give `APPROVE` whenever only `advice:` items remain; never pair `APPROVE` with `blocking:`.",
    ].join("\n");
  }
  return [
    "# Paseo Team Independent Full-Scope Code Review Guide",
    "- **Independent full-scope review & severity discipline**: follow this guide directly and **do not load or apply external generic review skills/templates** (which override team severity thresholds and reply format). Examine requirements, simplicity, concurrency/state/performance/security risks, and test coverage in full (never assume another reviewer will catch a defect). Reserve `blocking:` **strictly** for unmet core requirements or verifiable defects causing broken behavior, broken interactions, data loss/corruption, permanent resource leaks/deadlocks, or real security risk under **normal usage and common failure paths** (include `file:line` and concrete failure path); classify contrived assumptions outside the project's real model, **minor transient deviations requiring rare multi-fault coincidences, defensive nitpicks whose fix complexity exceeds real risk**, micro-optimizations, and style preferences as `advice:`.",
    '- **Coordinator hints are leads, not limits**: risks listed in the brief are neither a complete list nor conclusions; first review the full change and affected call chains on your own judgment, then check those leads. Treat any "fixed" or "verified" statements in the brief as claims to verify.',
    "- **Read-only boundary & R2 scope**: never modify repository source files and never call Paseo agent/workspace management tools; you may run tests or `/tmp` reproduction scripts, and must clean up temp files and stop temporary background services before finishing so `git status` stays clean. In Round 2 (R2), **check only whether R1 `blocking:` items are resolved and whether the fix introduced regressions on realistic paths (including callers the fix touches)** — do not mine unrelated unchanged code or stack new rare coincidences onto the patch.",
    "- **Reply format**: start with `APPROVE`, `REQUEST_CHANGES`, or `BLOCKED`, followed by a concise summary and `blocking:` / `advice:` findings. Give `APPROVE` whenever only `advice:` items remain; never pair `APPROVE` with `blocking:`.",
  ].join("\n");
}

export function buildSupersededCoordinatorNotice(
  newCoordinatorId: string,
): string {
  return `# Paseo Team Coordinator Superseded (Read-Only)\nThis session has already handed off coordinator duties to the backup coordinator session \`${newCoordinatorId}\` in this workspace. Do NOT dispatch subagents, send prompts to existing subagents, or edit files. If a late \`[Agent finished]\` arrives, ignore it or briefly note that the new coordinator owns the task.`;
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

export function buildCoordinatorSubagentPermissionNotice(options: {
  role: string;
  agentId: string;
  title: string;
  toolName?: string | null;
}): string {
  const toolPart = options.toolName?.trim()
    ? ` (blocked on tool \`${options.toolName.trim()}\`)`
    : "";
  return [
    `[Team Subagent Awaiting Approval] \`${options.agentId}\` (${options.role} · ${options.title}) is paused waiting for manual permission approval${toolPart}.`,
    "- Please notify the user to approve/deny it in that tab, or archive and replace the subagent instead of waiting indefinitely.",
  ].join("\n");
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
    "- You are now the **sole active Coordinator** for this workspace. Follow the Paseo Team protocol in your system prompt (never edit product code or run test suites yourself).",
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

export function buildBridgedSubagentResultPrompt(options: {
  childAgentId: string;
  role: string;
  title: string;
  outcomeKind: "completed" | "failed" | "canceled";
  summary: string;
  remainingInFlightIds: string[];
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
  const remainingLine =
    options.remainingInFlightIds.length > 0
      ? `\nOther preserved subagents still running: ${options.remainingInFlightIds.map((id) => `\`${id}\``).join(", ")} (wait for them if needed before final adjudication).`
      : isReviewer && options.outcomeKind === "completed"
        ? "\nAll reviewers for this round have reported: adjudicate by **factual validity** and **real risk vs. fix complexity** — downgrade isolated rare-coincidence deviations or edge cases needing complex state/compensation branches to `advice:` and wrap up (do not stack complex patches or trigger Expert rethink mechanically); send rework only for real defects with clean fixes, and do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes."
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
      (m) => m.verdict === "APPROVE" && !m.hasBlockingItems,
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
  } else if (allApproved) {
    footerLines.push(
      "All reviewers gave `APPROVE` with zero blocking items: summarize any helpful `advice:` notes and wrap up for the user.",
    );
  } else if (allReviewers && allCompleted) {
    footerLines.push(
      "All reviewers for this round have reported: adjudicate by **factual validity** and **real risk vs. fix complexity** — downgrade isolated rare-coincidence deviations or edge cases needing complex state/compensation branches to `advice:` and wrap up (do not stack complex patches or trigger Expert rethink mechanically); send rework only for real defects with clean fixes, and do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes.",
    );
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
