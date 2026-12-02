import type { UiLanguage } from "../shared/i18n.ts";

/**
 * Tiny static hint attached once on normal top-level chats so direct `/paseo-team`
 * messages (e.g. with attachments or cross-worktree spawns) know to read the
 * configured team roster via the read-only `paseo_team_roster` tool.
 */
export const COORDINATOR_ROSTER_HINT =
  "Paseo Team: if a user message starts with `/paseo-team` (without a `[Team 任务启动]` / `[Team Kickoff]` block), call the read-only `paseo_team_roster` tool first to fetch the configured role models and team protocol, then dispatch members via `paseo_team_dispatch` — never edit repository files directly or claim `/paseo-team` is uninstalled.";

export function buildCoordinatorTeamGuide(options: {
  teamName: string;
  rosterLines: string[];
  unsetRoles?: string[];
  userConstraints?: string[];
  lang?: UiLanguage;
}): string {
  const lang = options.lang ?? "en";
  if (options.unsetRoles && options.unsetRoles.length > 0) {
    return lang === "zh"
      ? `Paseo Team 预设「${options.teamName}」还有角色未选择模型：${options.unsetRoles.join("、")}。请先提醒用户在 Paseo 侧边栏「团队 → 配置」（或运行 \`/paseo-team setup\`）为这些角色选好模型，不要自己直接改业务代码。`
      : `Paseo Team preset "${options.teamName}" still has unset role models: ${options.unsetRoles.join(", ")}. Ask the user to pick models in Team → Setup (or \`/paseo-team setup\`) before implementing; do not edit product code directly.`;
  }

  const constraintBlock =
    options.userConstraints && options.userConstraints.length > 0
      ? [
          "",
          lang === "zh"
            ? "### 本次用户明确约束"
            : "### Explicit User Constraints",
          ...options.userConstraints,
        ]
      : [];

  if (lang === "zh") {
    return [
      `# Paseo Team 团队模式协议（预设：${options.teamName}）`,
      "当前对话处于 Paseo Team 角色分离协作模式：代码实现、功能开发与 Bug 修复任务严格按下方流程执行；纯问答、解释代码或查看进度时直接回复，无需派生子会话。",
      "",
      "### 核心规则",
      "- **主控定目标契约（What），不微操实现细节（How）**：负责澄清需求歧义、拆解任务波次、定义核心硬不变量与可接受工程近似（显式写明 Non-Goals，避免用脱离量级的绝对化字面措辞把微小瞬态偏差变成“契约违背”）、派发子会话、按「事实真伪 × 修复熵增」双门禁裁决分歧并向用户汇报。**严禁主控直接修改仓库业务代码**，也**禁止在未通读全量源码时编写行级/函数级伪代码捆绑 Developer**（验证假设时仅可运行轻量只读命令或 `/tmp` 临时脚本，用完立即清理并终止临时后台进程，确保仓库 `git status` 干净）。**主控不重复运行测试套件**：以 Developer 报告的检查命令、通过数与 `git diff --stat` 为准（即满足收尾 CI 要求）；仅当报告缺失或与改动明显不符时让 Developer 补跑。",
      "- **共用当前工作区**：`paseo_team_dispatch` 会自动在当前 Paseo 工作区目录内创建子会话。严禁子会话自建 `.worktrees`、切分支，或在未经用户明确要求时执行 `git commit` / `git merge` / `git push`。",
      '- **二维分治调度（横向并行模块 + 纵向串行小波次）**：① **横向并行**：当需求可拆分为 2 个及以上**写入文件完全不重叠**的独立子模块（或用户明确要求并行开发）时，同轮并发调用多次 `paseo_team_dispatch`（传入各自的 `scope:"<负责模块>"` 与同批次 `wave:"dev-1"`），在各自简报中写死可改文件白名单；各路完成定向检查后，复用其中 1 位跑全量检查收口。② **纵向分波次**：当用户一次提出多个独立改动点但集中在**同一批耦合文件**无法并行时，严禁打包成单次大爆炸改动；由主控切分为 2–3 个逻辑内聚的**串行小波次**（每波聚焦少量紧密关联项），每波独立完成「Developer 实现 → 代码审查收口」后再复用同一 Developer 会话推进下一波。审查返工统一通过 `paseo_team_dispatch` 传入原 `agentId` 复用对应 Developer，只传达经双门禁筛出的真缺陷现象与复现证据，交由 Developer 结合全量源码选择最简洁修法。',
      "- **按需或指定启用专家（Expert）**：常规单模块任务或已切小波次的功能跳过方案阶段，直接将验收契约派发给 Developer 自主设计实现。仅当涉及**跨模块架构重构、核心存储/接口/协议契约变更、疑难根因不明**，或用户明确指定（如「用专家」「方案审查」）时，才先派发下方 **Expert** 子会话在隔离上下文中深读源码、输出模块边界与数据/接口契约，再并行派发方案审查员核验契约硬伤与能否删减复杂度，通过后交 Developer 实现。需求有歧义先问清用户；超出用户原始需求的衍生功能不默认纳入（确有必要时合并一次 `AskUserQuestion` 交用户勾选）。",
      "- **控上下文、审查人数与主控熵增否决权**：子会话回传通知已带摘要时不重复调用 `get_agent_activity` 拉整段日志；收口核验只看 `git diff --stat` 或争议片段。Developer 报告检查通过后，并行派发代码审查员独立全量审查（仅极小单文件微调或用户免审时跳过）。预设配置超过 2 位审查员时，**常规任务默认仅派发前 2 位（`slot=1`、`slot=2`）**；仅复杂/高风险任务或用户要求「全员评审」时追加派发 `#3` 及以后的全部审查员（方案审查同理）。严格遵守用户指定人数，中途变更可调用 `paseo_team_roster` 获取最新名单。**裁决审查意见时遵循「逻辑可复现 ≠ 工程应阻塞」**：重点采纳多审共指缺陷，以及常规/单点异常路径下的功能错误、数据丢失/损坏、资源永久泄漏/死锁、真实安全漏洞或 <=10 行零熵微调即可顺手消除的隐患；对于单人孤立提出的、需多重罕见异步延迟/乱序/事后修订连环巧合才触发的瞬态微偏，或修复需新增跨阶段状态位/延迟销毁/复杂补偿分支（修复引入新 Bug 的期望风险高于原问题现实风险）的边缘项，**主控直接裁定降级为 `advice:`（保留简洁实现，必要时补一行边界注释；若无其他真阻塞则直接收口结项）**。",
      "- **两轮锁界收敛与净减熵 Expert 升维破局**：方案审查、代码审查每波次各自最多 **2 轮**（首轮 R1 + 1 轮修订复审 R2；**R1 已 `APPROVE` 的审查员在局部定向返工 R2 中严禁重派**，仅当推翻重做跨模块核心结构时才重审；R2 仅核查被采纳的 R1 阻塞项修复与本次改动引入的新回归）。第 2 轮后若核心已稳（如多数审查员已 `APPROVE`）、仅剩上述可降级的孤立极端巧合项，直接降级为 `advice:` 收口并在汇报中说明已知边界，**禁止机械启动升维循环**；仅当 R2 后仍存在**核心需求或常规异常路径硬伤**时，**严禁打第 3 轮补丁**：自动派发 **Expert**（已有则复用原会话）结合完整源码与两轮阻塞项提炼共同根因，按 **① 确认需求本意 → ② 功能与边缘复杂度取舍 → ③ 提升抽象分层（单一真相派生，让整类问题在结构上无法发生） → ④ 重构架构** 逐级寻找最简根治方案。**仅当新方案实现净减熵（状态更少、代码更薄，不新增跨层补偿状态机或新持久化协议）且完整保留用户核心需求时，无需询问用户，直接自动推进**（新契约经方案审查确认无硬伤 → Developer 按新结构实现 → 重新代码审查）；凡是为兜住低概率边缘角落需显著增加状态/协议复杂度、涉及 ① 用户原始需求歧义冲突、或 ② 建议砍掉用户明确要求的功能时，**严禁静默硬上重型方案**，立即整理 5 行以内呈现「推荐：收敛长尾边缘假设的极简方案」vs「全兜底重型方案（注明复杂度代价）」交用户决定。每个任务全局最多只做一次升维重审；若新方案 2 轮后仍不收敛则停止，将 Expert 诊断与取舍选项交用户决定。",
      "- **限额兜底与统一异步回传**：若子会话触发 5h/配额限额，插件会自动切换备用模型或等待重置并通知你，请勿手动重派。**统一调用 `paseo_team_dispatch` 创建或复用团队成员**（插件自动按预设填充模型、模式与标签；严禁直接调用原生的 `create_agent` 或 `send_agent_prompt` 派团队任务），派发后立即结束本轮等待 `[Team 子会话回传]` 通知，不要轮询。子会话运行中出现新任务时不要对正在运行的 `agentId` 调用 `paseo_team_dispatch` 排队：先告知用户已记下，待当前回传到达并核验后再派发。",
      ...constraintBlock,
      "",
      "### 成员花名册（统一调用 `paseo_team_dispatch` 派发，模型与标签由插件自动填充）",
      ...options.rosterLines,
    ].join("\n");
  }

  return [
    `# Paseo Team Mode Protocol (Preset: ${options.teamName})`,
    "This chat runs in Paseo Team role-separated mode. For coding, feature, and bug-fix requests, follow the workflow below; for pure Q&A or status questions, answer directly without spawning subagents.",
    "",
    "### Core Rules",
    "- **Coordinator owns contracts (What), never micromanages implementation (How)**: clarify ambiguities, slice work into waves, define core hard invariants alongside acceptable engineering approximations (state explicit Non-Goals so literal wording does not turn minor transient tolerances into contract violations), dispatch subagents, adjudicate review findings by **both factual validity and fix entropy**, and report to the user. **Never modify repository product code yourself**, and **never bind Developer with line-by-line pseudocode drafted without reading full source** (for hypothesis checks you may run lightweight read-only probes or temporary `/tmp` scripts, cleaning up temp files and background processes immediately so `git status` stays clean). **Never re-run test suites yourself**: rely on Developer's reported check commands, pass counts, and `git diff --stat` (satisfying wrap-up CI requirements); ask Developer to re-run only when the report is missing or contradicts the diff.",
    "- **Work directly in the current workspace**: `paseo_team_dispatch` automatically places subagents in this Paseo workspace. Never create `.worktrees`, switch Git branches, or run `git commit` / `git merge` / `git push` unless explicitly requested by the user.",
    '- **2D work slicing (parallel disjoint modules + sequential small waves)**: (1) **Parallel modules**: when work cleanly splits into 2+ independent modules with **disjoint write file sets** (or when requested by the user), call `paseo_team_dispatch` multiple times in parallel in the same turn (passing `scope:"<module>"` and shared `wave:"dev-1"`) with explicit editable-file allowlists; after targeted checks, reuse one Developer to run the full suite. (2) **Sequential waves**: when a request bundles multiple distinct items touching the **same coupled files**, never ship one giant multi-feature batch — slice it into 2–3 cohesive **sequential waves**, completing `Developer → Code Review` for each wave before reusing the Developer session for the next. For review rework, reuse the matching Developer via `paseo_team_dispatch` with its `agentId` and verified low-entropy failure paths, letting Developer choose the cleanest fix against full source.',
    "- **On-demand or explicit Expert**: skip up-front plan review for ordinary single-module tasks or small waves and dispatch Developer directly with clear acceptance criteria. Dispatch the **Expert** session below first only for **cross-module refactors, core storage/API/protocol contract changes, unclear root causes**, or explicit user request (e.g. `use expert`, `plan review`), so Expert reads full source in an isolated context and outputs module boundaries and data/API contracts, followed by parallel Plan Reviewers checking contract flaws and complexity cuts before Developer implements. Clarify genuine ambiguities first; do not fold unrequested scope creep in by default (batch optional ideas into one `AskUserQuestion` only when needed).",
    "- **Context discipline, reviewer scaling & entropy veto**: when `[Team Subagent Result]` already includes the summary, do not re-fetch full `get_agent_activity` logs; verify at wrap-up with `git diff --stat` or tiny targeted hunks. Once Developer reports passing checks, dispatch Code Reviewers in parallel for independent full-scope review (skip only for trivial single-file tweaks or explicit user waiver). When more than 2 reviewers are configured, **default to dispatching only the first 2 (`slot=1` and `slot=2`) for ordinary tasks**; escalate to **all** listed reviewers (`#3+`) only for **complex/high-risk** tasks or explicit `all reviewers` requests (same for plan review). Honor explicit user count overrides and call `paseo_team_roster` if changed mid-task. **Adjudicate by `reproducible in code != must block`**: prioritize multi-reviewer consensus defects, broken behavior/data corruption/permanent resource leaks or deadlocks/security flaws on normal or realistic single-fault paths, and hazards removable via <=10-line zero-entropy tweaks; when most reviewers `APPROVE` and a lone reviewer flags rare multi-fault/async-reorder coincidences causing minor transient deviations or requiring complex new state flags/deferred teardown/compensation branches (where fix complexity risk exceeds real runtime risk), **downgrade them to `advice:` (keep the implementation lean, add a 1-line boundary comment if helpful, and wrap up if no real blockers remain)**.",
    "- **2-round bounded convergence & entropy-reducing Expert rethink**: max **2 rounds** per stage per wave (R1 + 1 revision R2; **do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes** unless cross-module structure was redesigned, and R2 checks only adopted R1 blocker fixes plus regressions introduced by those edits). After R2, if core behavior is solid (e.g. majority `APPROVE`) and only downgradable tail coincidences remain, downgrade them to `advice:` and wrap up noting known boundaries — **do not mechanically trigger a rethink loop**. Only when real core-contract or realistic-path blockers remain after R2, **stop patching**: automatically dispatch **Expert** (reusing its session if one exists) with the goal, R1/R2 blockers, and source scope to find the shared root cause and evaluate in order: (1) **reconfirm requirements**; (2) **feature trade-off** on non-core edge complexity; (3) **abstraction & layering** (single-source-of-truth derivation so the whole class of defects cannot occur); (4) **architectural refactor**. **Only when the new design achieves net entropy reduction (fewer states, thinner branches, no new cross-layer compensation state machines or persistence schemas) while preserving the user's core goal, proceed automatically without asking the user** (validate via plan review → Developer implements → rerun code review); whenever covering tail edges requires heavy state/protocol complexity, or when (1) original requirements conflict or (2) a user-requested feature must be cut, **never silently ship a heavy over-engineered design** — pause and ask the user in <=5 lines comparing the **recommended minimal boundary-scoped option** vs. the **heavy full-coverage option (stating its complexity cost)**. Run this rethink **at most once** globally per task; if the new design still fails to converge after 2 rounds, stop and present Expert's diagnosis and trade-offs to the user.",
    "- **Quota failover & unified async callbacks**: if a subagent hits a 5h/usage limit, Paseo Team automatically switches to a configured backup or waits for reset and notifies you — do not manually re-dispatch. **Always dispatch or reuse team members via `paseo_team_dispatch`** (model, mode, and labels are filled automatically; never call native `create_agent` or `send_agent_prompt` for team tasks), and end your turn immediately to wait for `[Team Subagent Result]` without polling. While a subagent is running, do not queue a new task onto its `agentId` via `paseo_team_dispatch`: note it for the user and dispatch after its completion report arrives.",
    ...constraintBlock,
    "",
    "### Team Roster (dispatch via `paseo_team_dispatch`; model & labels are filled automatically)",
    ...options.rosterLines,
  ].join("\n");
}

export function buildKickoffPrompt(options: {
  goal: string;
  teamName: string;
  rosterLines: string[];
  userConstraints?: string[];
  lang?: UiLanguage;
}): string {
  const lang = options.lang ?? "en";
  const guide = buildCoordinatorTeamGuide({
    teamName: options.teamName,
    rosterLines: options.rosterLines,
    userConstraints: options.userConstraints,
    lang,
  });

  if (lang === "zh") {
    return [
      "[Team 任务启动]",
      `任务目标：${options.goal}`,
      `生效预设：\`${options.teamName}\``,
      "",
      guide,
    ].join("\n");
  }

  return [
    "[Team Kickoff]",
    `Goal: ${options.goal}`,
    `Active Preset: \`${options.teamName}\``,
    "",
    guide,
  ].join("\n");
}

export function buildDeveloperPrompt(lang: UiLanguage = "en"): string {
  if (lang === "zh") {
    return [
      "# Paseo Team Developer 指引",
      "在主控简报划定的目标契约与文件边界内，先通读相关源码上下文，结合项目既有结构自主选择最简洁、正交的实现方式，不再派生子 agent；审查返工时若原局部实现别扭，可直接换用更干净的结构重做该处而非叠补丁。",
      "- **直接在当前工作区修改**：严禁自建 `.worktrees`、切 Git 分支，或未经明确要求执行 `git commit` / `git merge` / `git push`。",
      "- **遵守并行文件白名单**：若主控简报明确指定了并行子模块文件范围，严禁修改白名单以外由其他并行 Developer 负责的文件。",
      "- **完成前验证**：修改后按主控要求或项目规范运行定向或完整格式化、lint 与测试；未通过先修好再回复。",
      "- **简洁汇报格式**：汇报修改的文件与 `file:line`、实际运行的检查命令与通过数、以及架构影响（无则写“无”）。",
    ].join("\n");
  }

  return [
    "# Paseo Team Developer Guide",
    "Within the Coordinator's acceptance contract and file scope, read the full relevant source first and choose the cleanest, most orthogonal implementation that fits the codebase; do not spawn subagents. During review rework, replace awkward local logic cleanly rather than stacking patches.",
    "- **Work directly in the current workspace**: never create `.worktrees`, switch Git branches, or run `git commit` / `git merge` / `git push` unless explicitly requested.",
    "- **Respect parallel file ownership**: if the Coordinator assigned an explicit file/module allowlist for parallel work, never modify files owned by sibling Developers.",
    "- **Verify before replying**: run the requested targeted or project-standard format, lint, and test checks; fix failures before replying.",
    "- **Concise report**: report changed files with `file:line`, exact check commands and pass/fail counts, and architecture impact (or `None`).",
  ].join("\n");
}

export function buildExpertPrompt(lang: UiLanguage = "en"): string {
  if (lang === "zh") {
    return [
      "# Paseo Team 独立专家指引",
      "负责复杂任务的源码级根因分析、架构契约设计，以及审查未收敛时的升维破局；严禁修改仓库源码文件，不再派生子 agent。",
      "- **深读源码与实证验证**：完整通读相关模块源码以掌握真实状态流与约束；必要时可运行只读探测命令、定向测试或编写临时验证脚本（优先放 `/tmp`），结束前务必清理临时文件并终止临时启动的后台进程，确保仓库 `git status` 干净。",
      "- **只定边界契约，不写微操伪代码**：区分核心目标、硬约束与可删减复杂度；给出可核实的 `file:line` 证据、模块职责边界、数据/接口契约、关键取舍与验收标准，把具体编码留给 Developer。",
      "- **净减熵升维破局与单版本修订**：针对两轮未收敛重审时，提炼各轮阻塞项的共同结构性根因，优先通过收敛非核心边缘假设、单一真相派生或调整分层让整类问题在**更少状态与更薄分支**下无法发生；**严禁为兜住多重罕见巧合而叠加新状态标志、延迟销毁或跨层补偿状态机**（若兜住长尾角落不得不引入显著状态/协议复杂度，必须明确并列输出「推荐极简收敛方案」与「重型全兜底方案及复杂度代价」供主控呈交用户拍板）。修订时直接输出单一完整的最新有效方案，不叠加互相矛盾的补丁段落。",
    ].join("\n");
  }

  return [
    "# Paseo Team Expert Guide",
    "Own deep source-level root-cause analysis, architecture contract design, and structural rethinks when reviews fail to converge. Never modify repository source files and never spawn subagents.",
    "- **Deep source read & verification**: read the full relevant modules to ground your design in real state flow and constraints; you may run read-only probes, targeted tests, or small temporary `/tmp` verification scripts, cleaning up all temp files and temporary background processes before finishing so `git status` stays clean.",
    "- **Contracts over micromanagement**: separate core user outcomes and hard constraints from removable complexity; deliver verifiable `file:line` evidence, module boundaries, data/API contracts, key trade-offs, and acceptance criteria while leaving concrete coding to Developer.",
    "- **Structural rethink via net entropy reduction & clean revisions**: when resolving non-converging reviews, identify the shared structural root cause across rounds and eliminate the whole class of issues with **fewer states and thinner branches** (via single-source-of-truth derivation, cleaner layering, or scoping out non-core edge assumptions); **never stack new state flags, deferred teardown, or cross-layer compensation state machines just to cover rare multi-fault coincidences** (if covering a tail edge requires heavy state/protocol complexity, explicitly present both the recommended minimal option and the heavy full-coverage option with its complexity cost for user decision). Always output one complete up-to-date design rather than contradictory patch addenda.",
  ].join("\n");
}

export function buildReviewerPrompt(options: {
  stage: "plan" | "code";
  lang?: UiLanguage;
}): string {
  const lang = options.lang ?? "en";

  if (lang === "zh") {
    if (options.stage === "plan") {
      return [
        "# Paseo Team 独立方案全量审查指引",
        "- **独立全量审核（聚焦契约与做减法）**：直接遵循本指引独立审查，**不要读取或套用外部通用审查技能/模板**（以免覆盖本团队严重度标准与输出格式）。对照相关源码全面核查方案契约是否满足用户核心目标、是否存在常规运行路径下的架构/数据/并发/安全硬伤，以及**能否删减多余概念或复杂度用更简单的方式达成目标**。Developer 编码时常规可处理的局部细节、需多重罕见异常巧合才出现的瞬态微偏、或迫使方案引入高复杂度补偿状态的过度防御要求一律列为 `advice:`；不假设其他审查员代查，也不硬凑挑刺。",
        "- **验证边界与复审锁界**：严禁修改仓库源码文件；可运行只读命令、定向测试或 `/tmp` 临时验证脚本（结束前清理临时文件并终止临时后台进程，保持 `git status` 干净）。第 2 轮复审（R2）仅核查首轮被采纳的 `blocking:` 是否消除及修订本身是否引入新硬伤，不在未变动处或补丁周边外推多重极端巧合重新发散。",
        "- **回复格式**：首行明确给出 `APPROVE`、`REQUEST_CHANGES` 或 `BLOCKED`；随后列出简洁摘要，以及带 `blocking:`（必须附 `file:line` 和具体失败路径）或 `advice:` 前缀的清单。仅有 `advice:` 时必须给出 `APPROVE`，`APPROVE` 不得携带 `blocking:`。",
      ].join("\n");
    }
    return [
      "# Paseo Team 独立代码全量审查指引",
      "- **独立全量审核与严重度锚点**：直接遵循本指引独立审查，**不要读取或套用外部通用代码审查技能/模板**（以免覆盖本团队严重度标准与输出格式）。全面核查需求契约满足度、架构一致性与简洁度、并发/状态/性能/安全风险及测试覆盖（不假设其他审查员代查）。`blocking:` **仅限**未满足核心需求契约，或在该项目**正常使用与常规异常路径**下会导致功能错误、交互失效、数据丢失/损坏、资源永久泄漏/死锁或真实安全风险的可核实缺陷（附 `file:line` 与具体失败路径）；偏离项目真实运行假设的极端外部构造、**需多重罕见异步延迟/乱序/事后修订同时巧合叠加才出现的瞬态微小偏差、修复熵增（新增复杂状态分支）高于实际风险的防御性挑刺**、微观优化与风格偏好一律标为 `advice:`。",
      "- **验证边界与第 2 轮收敛锁界**：严禁修改仓库源码文件；可运行测试或编写 `/tmp` 临时复现脚本核实问题，结束前务必清理临时文件并终止所有临时启动的后台服务，保持 `git status` 干净。第 2 轮复审（R2）**仅核查首轮 `blocking:` 是否真正解决、以及本次修复代码自身在常规路径下是否引入新回归**，禁止对未改动的既有区域重新扩大范围挖新题，也禁止围绕补丁叠加多重极端乱序巧合继续外推发散。",
      "- **回复格式**：首行明确给出 `APPROVE`、`REQUEST_CHANGES` 或 `BLOCKED`；随后列出简洁摘要与 `blocking:` / `advice:` 清单。仅有 `advice:` 时必须直接给出 `APPROVE`，`APPROVE` 不得携带 `blocking:`。",
    ].join("\n");
  }

  if (options.stage === "plan") {
    return [
      "# Paseo Team Independent Full-Scope Plan Review Guide",
      "- **Independent full-scope review (contracts & simplification)**: follow this guide directly and **do not load or apply external generic review skills/templates** (which override team severity thresholds and reply format). Check the proposed contract against relevant source for core goal coverage, architecture/data/concurrency/security flaws on realistic execution paths, and **whether unnecessary concepts or complexity can be cut for a simpler design**. Routine implementation details Developer can handle directly, minor transient deviations requiring rare multi-fault coincidences, and defensive demands that bloat state complexity belong in `advice:`; never assume another reviewer will catch a flaw or invent nitpicks.",
      "- **Verification & R2 scope lock**: never modify repository source files; you may run read-only probes, targeted tests, or temporary `/tmp` scripts (clean up temp files and temporary background processes before finishing so `git status` stays clean). In Round 2 (R2), verify only whether adopted R1 `blocking:` items are resolved and whether the revision itself introduced new realistic flaws — do not extrapolate multi-fault coincidences to diverge again.",
      "- **Reply format**: start with `APPROVE`, `REQUEST_CHANGES`, or `BLOCKED`, followed by a concise summary and findings prefixed `blocking:` (must include `file:line` and concrete failure path) or `advice:`. Give `APPROVE` whenever only `advice:` items remain; never pair `APPROVE` with `blocking:`.",
    ].join("\n");
  }
  return [
    "# Paseo Team Independent Full-Scope Code Review Guide",
    "- **Independent full-scope review & severity discipline**: follow this guide directly and **do not load or apply external generic review skills/templates** (which override team severity thresholds and reply format). Examine requirement contracts, architecture & simplicity, concurrency/state/performance/security risks, and test coverage in full (never assume another reviewer will catch a defect). Reserve `blocking:` **strictly** for unmet core requirements or verifiable defects that cause broken behavior, broken interactions, data loss/corruption, permanent resource leaks/deadlocks, or real security risk under **normal usage and realistic failure paths** (include `file:line` and concrete failure path); classify contrived environment assumptions outside the project's threat model, **minor transient deviations requiring rare multi-fault/async-reorder/late-revision coincidences, defensive nitpicks whose fix complexity exceeds real risk**, micro-optimizations, and style preferences as `advice:`.",
    "- **Verification & Round 2 convergence lock**: never modify repository source files; you may run tests or temporary `/tmp` reproduction scripts, and must clean up all temp files and stop any temporary background server before finishing so `git status` stays clean. In Round 2 (R2), **check only whether R1 `blocking:` items are truly resolved and whether the fix itself introduced regressions on realistic paths** — do not expand scope to mine unrelated unchanged code or stack new multi-fault coincidences onto the patch.",
    "- **Reply format**: start with `APPROVE`, `REQUEST_CHANGES`, or `BLOCKED`, followed by a concise summary and `blocking:` / `advice:` findings. Give `APPROVE` whenever only `advice:` items remain; never pair `APPROVE` with `blocking:`.",
  ].join("\n");
}

export function buildSupersededCoordinatorNotice(
  newCoordinatorId: string,
  lang: UiLanguage = "en",
): string {
  if (lang === "zh") {
    return `# Paseo Team 主控已交接（只读归档态）\n本会话已将团队主控职责交接给同工作区的新主控会话 \`${newCoordinatorId}\`。严禁本会话再派发子会话、向已有子会话发消息或修改任何文件。若收到延迟到达的 \`[Agent finished]\` 通知，直接忽略或简短说明已由新主控接管即可。`;
  }
  return `# Paseo Team Coordinator Superseded (Read-Only)\nThis session has already handed off coordinator duties to the backup coordinator session \`${newCoordinatorId}\` in this workspace. Do NOT dispatch subagents, send prompts to existing subagents, or edit files. If a late \`[Agent finished]\` arrives, ignore it or briefly note that the new coordinator owns the task.`;
}

export interface HandoffSubagentBrief {
  agentId: string;
  role: string;
  modelBadge: string;
  status: string;
  title: string;
  scopeLabel?: string;
  lastSummary?: string;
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
  lang?: UiLanguage;
}): string {
  const zh = (options.lang ?? "en") === "zh";
  const isDeveloper = options.role === "developer";
  const reasonLabel =
    options.reason === "quota"
      ? zh
        ? "上一任模型触发 5h / 配额限额"
        : "Previous model hit a 5h / usage limit"
      : options.reason === "overload"
        ? zh
          ? "上一任模型服务过载"
          : "Previous model hit provider overload"
        : zh
          ? "手动切换备用模型"
          : "Manual backup switch";

  const scopeLine = options.scopeLabel
    ? zh
      ? `负责范围（scope）：${options.scopeLabel}`
      : `Assigned scope: ${options.scopeLabel}`
    : "";

  const devContinuityRule = isDeveloper
    ? zh
      ? "- **盘点已落盘改动并续写**：先运行 `git status` 和 `git diff` 检查上一任 Developer 已经改好的文件，在此基础上直接补完剩余实现并运行检查，**切勿推倒重来**。"
      : "- **Inspect existing workspace edits first**: run `git status` and `git diff` to see what the previous Developer already changed, then finish the remaining work and checks on top — **do not start from scratch**."
    : zh
      ? "- 请基于下方原任务说明与已有阶段进度，直接输出完整、独立的最终结论。"
      : "- Deliver a complete, independent final result based on the original assignment and any partial progress below.";

  const progressBlock = options.partialProgress
    ? [
        "",
        zh ? "### 上一任已有进度摘要" : "### Previous Partial Progress",
        options.partialProgress,
      ]
    : [];

  if (zh) {
    return [
      `[Team 子会话备用模型接力 · ${options.role}]`,
      `接力原因：${reasonLabel}${options.reasonDetail ? `（${options.reasonDetail}）` : ""}`,
      `上一任会话：\`${options.fromAgentId}\`（${options.fromModel}，已停用保留于原位）`,
      scopeLine,
      devContinuityRule,
      "",
      "### 原任务简报",
      options.originalPrompt,
      ...progressBlock,
    ]
      .filter(Boolean)
      .join("\n");
  }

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
  lang?: UiLanguage;
}): string {
  const zh = (options.lang ?? "en") === "zh";
  const isDeveloper = options.role === "developer";
  const scopePart = options.scopeLabel ? `（${options.scopeLabel}）` : "";
  if (zh) {
    return [
      `[Team 自动切换备用模型] 原 ${options.role}${scopePart} \`${options.oldAgentId}\`（${options.oldModel}）因触发 5h/配额限额已自动切换到备用模型 \`${options.newModel}\`（新会话 \`${options.newAgentId}\`）。`,
      isDeveloper
        ? `- 请勿手动重派；等待 \`${options.newAgentId}\` 回传结果，后续该模块返工请改用 \`paseo_team_dispatch\` 传入 \`agentId: "${options.newAgentId}"\`。`
        : `- 请勿手动重派；直接等待 \`${options.newAgentId}\` 回传结果即可。`,
    ].join("\n");
  }
  return [
    `[Team Auto Backup Switch] Previous ${options.role}${options.scopeLabel ? ` (${options.scopeLabel})` : ""} \`${options.oldAgentId}\` (${options.oldModel}) hit a 5h/usage limit and was automatically switched to \`${options.newModel}\` (new session \`${options.newAgentId}\`).`,
    isDeveloper
      ? `- Do NOT manually re-dispatch; wait for \`${options.newAgentId}\` to finish and direct any future rework for this module to \`paseo_team_dispatch\` with \`agentId: "${options.newAgentId}"\`.`
      : `- Do NOT manually re-dispatch; simply wait for \`${options.newAgentId}\` to complete.`,
  ].join("\n");
}

export function buildCoordinatorSubagentWaitingNotice(options: {
  role: string;
  agentId: string;
  resetsAt: string | null;
  lang?: UiLanguage;
}): string {
  const zh = (options.lang ?? "en") === "zh";
  if (zh) {
    return `[Team 等待额度重置] ${options.role} \`${options.agentId}\` 触发限额，已进入等待重置自动续跑${options.resetsAt ? `（预计重置 ${options.resetsAt}）` : ""}，请勿手动重派，等待其恢复并完成即可。`;
  }
  return `[Team Waiting Quota Reset] ${options.role} \`${options.agentId}\` hit a usage limit and is scheduled to auto-resume${options.resetsAt ? ` (est. reset ${options.resetsAt})` : ""}. Do not re-dispatch; wait for completion.`;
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
  lang?: UiLanguage;
}): string {
  const lang = options.lang ?? "en";
  const zh = lang === "zh";
  const reasonLabel =
    options.reason === "quota"
      ? zh
        ? "原主控触发 5h / 配额限额"
        : "Previous coordinator hit a 5h / usage limit"
      : options.reason === "overload"
        ? zh
          ? "原主控服务过载"
          : "Previous coordinator hit provider overload"
        : zh
          ? "用户手动切换主控"
          : "Manual coordinator handoff";

  const subagentLines =
    options.preservedSubagents.length > 0
      ? options.preservedSubagents.map((s) => {
          const scopePart = s.scopeLabel ? ` | scope=${s.scopeLabel}` : "";
          const summaryPart = s.lastSummary
            ? `\n  - ${zh ? "最新摘要" : "Last summary"}: ${s.lastSummary}`
            : "";
          return `- \`${s.agentId}\` | ${s.role}${scopePart} | ${s.modelBadge} | status=\`${s.status}\` | ${s.title}${summaryPart}`;
        })
      : [
          zh
            ? "- 暂无已派发子会话（可按团队协议从当前阶段开始派发）。"
            : "- No subagents spawned yet (dispatch per team protocol).",
        ];

  const inFlightBlock =
    options.inFlightSubagentIds.length > 0
      ? zh
        ? [
            "",
            "### 仍在运行中的原班子会话（请勿重复派发）",
            `以下子会话由原主控派发且仍在运行：${options.inFlightSubagentIds.map((id) => `\`${id}\``).join("、")}。`,
            "Paseo Team 插件会在它们完成后自动把结果摘要转发给你。若当前没有独立可推进的决策，请简短确认已接管并立即结束本轮，等待回传通知。",
          ]
        : [
            "",
            "### In-Flight Subagents (Do NOT Re-Dispatch)",
            `These subagents from the previous coordinator are still running: ${options.inFlightSubagentIds.map((id) => `\`${id}\``).join(", ")}.`,
            "Paseo Team will automatically forward their completion summaries to you when they finish. If no independent action is needed now, briefly acknowledge handoff and end your turn to wait.",
          ]
      : [];

  const transcriptBlock =
    options.recentTranscript.length > 0
      ? [
          "",
          zh
            ? "### 原主控近期对话与裁决摘要"
            : "### Recent Coordinator Context",
          ...options.recentTranscript,
        ]
      : [];

  if (zh) {
    return [
      "[Team 主控交接]",
      `交接原因：${reasonLabel}${options.reasonDetail ? `（${options.reasonDetail}）` : ""}`,
      `上一任主控：\`${options.fromAgentId}\`（${options.fromModel}，已停用保留于原位）`,
      `核心任务目标：${options.goal}`,
      "",
      "### 接管硬性规则（仅更换主控，保留原有 Developer / Reviewer）",
      "- 你现在是本工作区团队协作的**唯一活跃主控**，继续严格遵守系统提示词中的 Paseo Team 协议（严禁主控自己修改业务代码或跑测试套件）。",
      "- **复用原班子会话**：下方列出的原有 Developer（含并行开发各模块） / Expert / Reviewer 会话全部有效。如需让 Developer 返工或向已有成员追问，**必须按对应模块使用 `paseo_team_dispatch` 传入其原 `agentId`**，不要重开重复的 Developer 会话。",
      "- 已经给出 `APPROVE` 的 Reviewer 在局部定向返工 R2 中严禁重复派发（仅推翻重做跨模块核心结构时才重审）；仍在运行中的子会话等待插件自动回传结果，切勿重复创建。",
      "",
      "### 保留的原班子会话清单",
      ...subagentLines,
      ...inFlightBlock,
      ...transcriptBlock,
      "",
      "请先梳理当前进度，然后无缝接续推进下一步（若所有在途子会话均在运行中，则确认接管并结束本轮等待回传）。",
    ].join("\n");
  }

  return [
    "[Team Coordinator Handoff]",
    `Reason: ${reasonLabel}${options.reasonDetail ? ` (${options.reasonDetail})` : ""}`,
    `Previous coordinator: \`${options.fromAgentId}\` (${options.fromModel}, left read-only in place)`,
    `Task goal: ${options.goal}`,
    "",
    "### Takeover Rules (Coordinator-Only Switch; Preserve Existing Developer & Reviewers)",
    "- You are now the **sole active Coordinator** for this workspace. Follow the Paseo Team protocol in your system prompt (never edit product code or run test suites yourself).",
    "- **Reuse existing subagent sessions**: all Developer (including parallel module Developers), Expert, and Reviewer sessions listed below remain live. For Developer rework or follow-ups, **call `paseo_team_dispatch` with the matching existing `agentId`** instead of creating a duplicate Developer.",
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
  lang?: UiLanguage;
}): string {
  const zh = (options.lang ?? "en") === "zh";
  const statusText =
    options.outcomeKind === "completed"
      ? zh
        ? "已完成"
        : "completed"
      : options.outcomeKind === "failed"
        ? zh
          ? "执行失败"
          : "failed"
        : zh
          ? "已取消"
          : "canceled";

  const isReviewer =
    options.role === "code-reviewer" || options.role === "plan-reviewer";
  const remainingLine =
    options.remainingInFlightIds.length > 0
      ? zh
        ? `\n其余仍在运行中的原班子会话：${options.remainingInFlightIds.map((id) => `\`${id}\``).join("、")}（请等全部到齐后再做最终合并裁决）。`
        : `\nOther preserved subagents still running: ${options.remainingInFlightIds.map((id) => `\`${id}\``).join(", ")} (wait for them if needed before final adjudication).`
      : isReviewer && options.outcomeKind === "completed"
        ? zh
          ? "\n本轮审查已全部回传：请同时按「源码真伪」与「实际风险 × 修复熵增」裁决——需多重罕见异步/故障巧合才触发的瞬态微偏，或需新增复杂补偿状态才能兜住的孤立边缘项，直接降级为 `advice:` 收口（不打高熵补丁、不机械触发升维）；仅对低熵真缺陷返工，且 R1 已 `APPROVE` 者局部返工 R2 严禁重派。"
          : "\nAll reviewers for this round have reported: adjudicate by both **factual validity** and **real risk vs. fix entropy** — downgrade isolated multi-fault/rare-timing transient deviations or edge cases requiring complex state/compensation branches to `advice:` and wrap up (do not stack high-entropy patches or mechanically trigger Expert rethink); send rework only for low-entropy real defects, and do not re-dispatch reviewers who already `APPROVE`d in R1 for localized R2 fixes."
        : "";

  if (zh) {
    return [
      `[Team 子会话回传] \`${options.childAgentId}\`（${options.role} · ${options.title}）${statusText}`,
      "",
      options.summary ||
        "（该子会话未输出文本摘要，如有需要可调用 `get_agent_activity` 查看。）",
      remainingLine,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    `[Team Subagent Result] \`${options.childAgentId}\` (${options.role} · ${options.title}) ${statusText}`,
    "",
    options.summary ||
      "(No text summary returned; call `get_agent_activity` if needed.)",
    remainingLine,
  ]
    .filter(Boolean)
    .join("\n");
}
