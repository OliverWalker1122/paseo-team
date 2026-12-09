export type UiLanguage = "en" | "zh";

export function detectPromptLanguage(
  goalText: string,
  fallback: UiLanguage = "en",
): UiLanguage {
  if (/[\u4e00-\u9fff]/.test(goalText)) {
    return "zh";
  }
  if (/[a-zA-Z]{3,}/.test(goalText)) {
    return "en";
  }
  return fallback;
}

export const UI_TEXT = {
  en: {
    // Navigation
    tabRunning: "Running",
    tabHistory: "History",
    tabConfig: "Setup",
    backToGraph: "Back to team",
    backToMainChat: "Back to main chat",
    configureTeam: "Setup",

    // Setup page
    setupIntro: "Pick a model for each role. Changes save automatically.",
    savedStatus: "Saved",
    savingStatus: "Saving…",
    sectionPresets: "Preset",
    sectionPresetsInfo:
      "A preset is a saved set of role models. New team sessions use the default preset.",
    presetEditing: "Editing",
    defaultSuffix: " (default)",
    presetDefaultRow: "Default preset",
    presetDefaultHintIs: "New team sessions use this preset.",
    presetDefaultHintNot: (name: string) =>
      `New team sessions currently use "${name}".`,
    setGlobalDefault: "Set as default",
    isGlobalDefault: "Default",
    presetDeleteRow: (name: string) => `Delete "${name}"`,
    presetDeleteConfirm: (
      name: string,
      fallback: string,
      wasDefault: boolean,
    ) =>
      wasDefault
        ? `"${name}" is the default. After deleting it, new sessions and its projects use "${fallback}".`
        : `Projects bound to "${name}" go back to the default "${fallback}".`,
    deletePresetBtn: "Delete",
    newPresetBtn: "New preset",
    newPresetPlaceholder: "Preset name",
    newPresetHint: (from: string) => `Starts as a copy of "${from}".`,
    createBtn: "Create",
    cancelBtn: "Cancel",
    sectionDeveloper: "Developer",
    sectionDeveloperInfo:
      "Edits files in this workspace. One model spec is shared when the coordinator splits independent modules into parallel developers.",
    effortLabel: "Reasoning effort",
    effortDefault: "Model default",
    modeLabel: "Permission mode",
    modeDefault: "Default",
    modeDefaultOption: "Default (auto)",
    modeDefaultDesc:
      "Automatically pick the provider's recommended non-interactive mode (e.g. auto-review / auto).",
    sectionReview: "Code review",
    sectionReviewInfo:
      'Add as many independent full-scope reviewers as you want. Ordinary tasks dispatch the first 2 by default; override per task with e.g. "use 2 reviewers" or "all reviewers".',
    codeRevRoleTitle: (idx: number) => `Code Reviewer #${idx + 1}`,
    codeRevRoleHint: "Independent full-scope review",
    addCodeReviewerBtn: "Add reviewer",
    addPlanReviewerBtn: "Add plan reviewer",
    removeRoleBtn: "Remove",
    devRoleTitle: "Developer",
    devRoleHint: "Writes code and runs checks (supports parallel modules)",
    sameModelHint: (model: string) =>
      `All reviewers use the Developer's model (${model}). Adding reviewers from other model families catches more blind spots.`,
    sectionComplex: "Expert & plan review",
    sectionComplexInfo:
      "Dispatched on demand for cross-module architecture, post-R2 structural rethinks, or explicit prompt requests.",
    expertRoleTitle: "Expert",
    expertRoleHint:
      "Reads source to draft architecture contracts and resolve non-converging reviews",
    separatePlanRevTitle: "Separate plan reviewers",
    separatePlanRevHint:
      "When off, plan review reuses the code reviewers above.",
    planRevRoleTitle: (idx: number) => `Plan Reviewer #${idx + 1}`,
    planRevRoleHint: "Independent full-scope plan review",
    roleFallbacksBtn: (n: number) => (n > 0 ? `Backup (${n})` : "Backup"),
    roleFallbacksEmpty:
      "No backup models yet. Add cross-provider models to auto-switch if this role hits a 5h limit.",
    roleFallbackSlot: (idx: number) => `Backup #${idx + 1}`,
    scopePrefix: "Scope:",
    parallelLayerSuffix: (n: number) => ` · ${n} parallel`,
    subagentHandoffCardTitle: "Subagent switched to backup model",

    // Model picker
    unsetModelLabel: "Not set — pick a model",
    selectModelTitle: "Choose model",
    searchModelPlaceholder: "Filter by provider or model",
    noMatchingModels: "No models match this filter.",
    providerDefaultModel: "Provider default model",

    // Errors and toasts
    errEnterPresetName: "Enter a preset name.",
    errPresetExists: (n: string) => `A preset named "${n}" already exists.`,
    errKeepOnePreset: "At least one preset must remain.",

    // Sessions & Graph
    noRunningYet: "No team sessions are running right now.",
    viewHistoryBtn: "View history",
    noHistoryYet:
      "No historical team sessions yet. Turn on the Team toggle or run /paseo-team in a chat.",
    pickNodeHint:
      "Select an agent card to inspect details or jump into its chat.",
    statusRunningCount: (n: number) => `${n} running`,
    statusAttentionCount: (n: number) => `${n} need you`,
    statusIdle: "Idle",
    statusAwaitingTeam: "Awaiting team",
    statusDone: "Done",
    statusError: "Error",
    statusRunning: "Running",
    statusInit: "Starting",
    statusPerm: "Needs approval",
    statusClosed: "Closed",
    collapsedStagesLabel: (stages: number, agents: number) =>
      `Show ${stages} earlier stage${stages === 1 ? "" : "s"} (${agents} agent${agents === 1 ? "" : "s"})`,
    collapseStagesBtn: (stages: number) =>
      `Hide ${stages} earlier stage${stages === 1 ? "" : "s"}`,
    terminalStage: "Summary",
    terminalTitle: "Round complete",
    terminalSubtitle: "All sessions finished · Open main chat to review",
    terminalErrorStage: "Needs attention",
    terminalErrorTitle: "Action required",
    terminalErrorSubtitle:
      "Check highlighted session above to approve or resolve",
    agentCountLabel: (n: number) => `${n} agent${n === 1 ? "" : "s"}`,
    openSubagentBtn: "Open chat",
    responsibilityTitle: "Session",
    emptyTitle: "No team session or subagents in this chat yet",
    emptyDesc:
      "Turn on the Team icon in the composer or run /paseo-team to start. Every subagent dispatched by this chat appears live here.",
    pillDefault: "Team",
    pillSubagents: (n: number) => `Team · ${n} agents`,
    pillRunning: (n: number) => `Team · ${n} running`,
    pillAttention: (n: number) => `Team · ${n} need you`,
    pillRelaying: "Team · preparing handoff…",
    pillHandedOff: "Team · handed off",
    pillMenuOpenGraph: "Open Team graph",
    pillMenuFreshCoordinator: "Start fresh coordinator",
    freshPopoverTitle: "Start fresh coordinator",
    freshPopoverHint:
      "The current coordinator writes a full handoff checklist first, then a clean coordinator starts with your chosen model.",
    freshPopoverProviderLabel: "Provider",
    freshPopoverModelLabel: "Model",
    freshPopoverThinkingLabel: "Thinking",
    freshPopoverModeLabel: "Mode",
    freshPopoverKeepCurrent: "Keep current",
    freshPopoverModelDefault: "Model default",
    freshPopoverModeAuto: "Auto recommended",
    freshPopoverStartBtn: "Start fresh coordinator",
    freshPopoverStartingBtn: "Preparing handoff…",
    freshPopoverLoading: "Loading available providers…",
    badgeRunning: (n: number) => `Team · ${n} running`,
    badgeAttention: (n: number) => `Team · ${n} need you`,
    kickoffDetails: "Details",
    kickoffHide: "Hide",
    composerTeamToggle: "Team mode",

    // Coordinator & quota policy
    sectionCoordinator: "Coordinator",
    sectionCoordinatorInfo:
      "Plans tasks, dispatches subagents, and resolves review disagreements. Uses the current chat's model; expand Backup to configure cross-provider failover (shared across presets).",
    coordRoleTitle: "Coordinator",
    coordRoleHint:
      "Follows the active chat's model; preserves existing Developer & Reviewer sessions on switch",
    coordCurrentChatBadge: "Current chat model",
    sectionFailover: "Quota protection",
    sectionFailoverInfo:
      "Shared 5h / usage limit policy for the Coordinator and any role with Backup models configured above. Superseded tabs stay in place (never archived). Avoid running another auto-resume watchdog plugin simultaneously when Wait for reset is enabled.",
    failoverNoBackupsConfiguredHint:
      "No backup models configured yet. Expand Backup on Coordinator or any role above to add cross-provider models.",
    failoverStrategyLabel: "On 5h / usage limit",
    failoverOff: "Off",
    failoverHandoff: "Switch to backup model (cross-provider)",
    failoverWaitReset: "Wait for quota reset and continue",
    failoverHandoffThenWait: "Switch to backup first, wait if all exhausted",
    failoverAddFallback: "Add backup model",
    failoverNoFallbacks:
      "Add at least one cross-provider model to enable automatic or manual coordinator switching.",
    failoverMaxHandoffsLabel: "Max automatic switches per task",
    failoverMaxHandoffsHint: "Prevents handoff loops across providers.",
    failoverOverloadLabel: "Also switch on provider overload (529)",
    failoverOverloadHint:
      "Treat temporary capacity/overload failures as handoff triggers.",
    handoffNowBtn: "Switch coordinator",
    handoffCardTitleFrom: "Coordinator handed off to backup tab",
    handoffCardTitleTo: "Coordinator resumed via handoff",
    handoffCardTitleFreshFrom: "Handed off to fresh coordinator",
    handoffCardTitleFreshTo: "Fresh coordinator resumed from checklist",
    handoffReasonQuota: "5h / usage limit reached",
    handoffReasonOverload: "Provider overloaded",
    handoffReasonManual: "Manual switch",
    handoffReasonFresh: "Fresh coordinator relay",
    handoffPreservedCount: (n: number) =>
      n === 0
        ? "No subagents spawned yet"
        : `${n} existing subagent${n === 1 ? "" : "s"} preserved for reuse`,
    handoffOpenGraphBtn: "Open Team graph",
    handoffOpenAgentBtn: "Open new coordinator",
    recoveryWaitingTitle: "Waiting for coordinator quota reset",
    recoveryCheckingTitle: "Checking coordinator quota",
    recoveryResumingTitle: "Resuming coordinator",
    recoveryHandingOffTitle: "Switching coordinator to backup model",
    recoveryExhaustedTitle: "All coordinator backups exhausted",
    recoveryResetAt: (time: string) => `Est. reset ${time}`,
    recoveryNextCheck: (time: string) => `Next check ${time}`,
    recoveryUsedPct: (pct: number) => `5h used ${Math.round(pct)}%`,
    recoveryCancelBtn: "Cancel wait",
    recoveryResumeNowBtn: "Continue now",
    recoveryHandoffNowBtn: "Switch backup now",
    statusHandedOff: "Handed off",
    statusWaitingReset: "Waiting reset",
  },
  zh: {
    // Navigation
    tabRunning: "运行中",
    tabHistory: "历史",
    tabConfig: "配置",
    backToGraph: "返回团队",
    backToMainChat: "返回主对话",
    configureTeam: "配置",

    // Setup page
    setupIntro: "为每个角色选择模型，修改自动保存。",
    savedStatus: "已保存",
    savingStatus: "保存中…",
    sectionPresets: "预设",
    sectionPresetsInfo: "预设是一组角色模型配置，新任务默认使用「默认预设」。",
    presetEditing: "正在编辑",
    defaultSuffix: "（默认）",
    presetDefaultRow: "默认预设",
    presetDefaultHintIs: "新任务都用这个预设。",
    presetDefaultHintNot: (name: string) => `新任务现在用「${name}」。`,
    setGlobalDefault: "设为默认",
    isGlobalDefault: "当前默认",
    presetDeleteRow: (name: string) => `删除「${name}」`,
    presetDeleteConfirm: (
      name: string,
      fallback: string,
      wasDefault: boolean,
    ) =>
      wasDefault
        ? `「${name}」是默认预设，删除后新任务和绑定它的项目改用「${fallback}」。`
        : `绑定「${name}」的项目会改用默认预设「${fallback}」。`,
    deletePresetBtn: "删除",
    newPresetBtn: "新建预设",
    newPresetPlaceholder: "预设名称",
    newPresetHint: (from: string) => `以「${from}」为副本创建。`,
    createBtn: "创建",
    cancelBtn: "取消",
    sectionDeveloper: "开发",
    sectionDeveloperInfo:
      "负责修改代码并跑检查；一套模型即可，独立子模块可由主控拆成多路并行开发。",
    effortLabel: "推理强度",
    effortDefault: "模型默认",
    modeLabel: "权限模式",
    modeDefault: "默认权限",
    modeDefaultOption: "默认（自动推荐）",
    modeDefaultDesc: "自动选择该模型提供商推荐的权限模式。",
    sectionReview: "代码审查",
    sectionReviewInfo:
      "可按需添加任意数量的独立全量审查员。常规任务默认启用前 2 位；任务里可指定如「用2个评审」或「全员评审」。",
    codeRevRoleTitle: (idx: number) => `代码审查 #${idx + 1}`,
    codeRevRoleHint: "独立全量代码审查",
    addCodeReviewerBtn: "添加审查员",
    addPlanReviewerBtn: "添加方案审查",
    removeRoleBtn: "移除",
    devRoleTitle: "开发者",
    devRoleHint: "写代码并跑检查（支持独立模块多路并行）",
    sameModelHint: (model: string) =>
      `全部审查员都在用开发者的模型（${model}）。加入其他模型家族更容易发现盲点。`,
    sectionComplex: "专家与方案审查",
    sectionComplexInfo:
      "在跨模块改造、2 轮审查未收敛需要换思路，或提示词明确指定时按需启用。",
    expertRoleTitle: "专家",
    expertRoleHint: "深读源码定方案和接口边界，并在审查未收敛时找根治方案",
    separatePlanRevTitle: "单独设置方案审查",
    separatePlanRevHint: "关闭时，方案审查复用上面的代码审查模型。",
    planRevRoleTitle: (idx: number) => `方案审查 #${idx + 1}`,
    planRevRoleHint: "实现前的独立全量方案审查",
    roleFallbacksBtn: (n: number) => (n > 0 ? `备用 (${n})` : "备用"),
    roleFallbacksEmpty:
      "暂无备用模型。可添加跨 Provider 模型，在该角色撞 5h 限额时自动切换。",
    roleFallbackSlot: (idx: number) => `备用 #${idx + 1}`,
    scopePrefix: "负责：",
    parallelLayerSuffix: (n: number) => ` · ${n} 路并行`,
    subagentHandoffCardTitle: "子会话已切换至备用模型",

    // Model picker
    unsetModelLabel: "未设置，请选择模型",
    selectModelTitle: "选择模型",
    searchModelPlaceholder: "按提供商或模型名筛选",
    noMatchingModels: "没有匹配的模型。",
    providerDefaultModel: "提供商默认模型",

    // Errors and toasts
    errEnterPresetName: "请输入预设名称。",
    errPresetExists: (n: string) => `已存在名为「${n}」的预设。`,
    errKeepOnePreset: "至少需要保留一个预设。",

    // Sessions & Graph
    noRunningYet: "当前没有运行中的团队协作。",
    viewHistoryBtn: "查看历史记录",
    noHistoryYet:
      "还没有历史团队协作记录。在输入框点亮双人团队图标，或输入 /paseo-team 即可开始。",
    pickNodeHint: "点击上方任意角色卡片查看详情或进入对应对话。",
    statusRunningCount: (n: number) => `${n} 运行中`,
    statusAttentionCount: (n: number) => `${n} 待你处理`,
    statusIdle: "已空闲",
    statusAwaitingTeam: "等待回传",
    statusDone: "已完成",
    statusError: "异常",
    statusRunning: "运行中",
    statusInit: "启动中",
    statusPerm: "待授权",
    statusClosed: "已关闭",
    collapsedStagesLabel: (stages: number, agents: number) =>
      `展开早期 ${stages} 个阶段（${agents} 个会话）`,
    collapseStagesBtn: (stages: number) => `收起早期 ${stages} 个阶段`,
    terminalStage: "交回主控",
    terminalTitle: "本轮已收口",
    terminalSubtitle: "全部会话已结束 · 点击回到主控查看结果",
    terminalErrorStage: "需要处理",
    terminalErrorTitle: "存在待处理项",
    terminalErrorSubtitle: "请查看上方高亮会话以授权或排查异常",
    agentCountLabel: (n: number) => `${n} 个会话`,
    openSubagentBtn: "进入对话",
    responsibilityTitle: "会话标题",
    emptyTitle: "当前对话还没有团队会话或子会话",
    emptyDesc:
      "点亮输入框底部的双人团队图标或运行 /paseo-team 启动协作；主控派出的所有子会话都会实时展示在这里。",
    pillDefault: "团队",
    pillSubagents: (n: number) => `团队 · ${n} 个会话`,
    pillRunning: (n: number) => `团队 · ${n} 运行中`,
    pillAttention: (n: number) => `团队 · ${n} 待处理`,
    pillRelaying: "团队 · 生成交接清单…",
    pillHandedOff: "团队 · 已换新主控",
    pillMenuOpenGraph: "打开团队图",
    pillMenuFreshCoordinator: "换新主控",
    freshPopoverTitle: "换新主控",
    freshPopoverHint:
      "先由当前主控写出完整交接清单，再按下方选择开启干净的新主控接棒。",
    freshPopoverProviderLabel: "提供商",
    freshPopoverModelLabel: "模型",
    freshPopoverThinkingLabel: "思考档",
    freshPopoverModeLabel: "权限模式",
    freshPopoverKeepCurrent: "沿用当前",
    freshPopoverModelDefault: "模型默认",
    freshPopoverModeAuto: "自动推荐",
    freshPopoverStartBtn: "确认换新主控",
    freshPopoverStartingBtn: "生成交接清单…",
    freshPopoverLoading: "正在读取可用模型…",
    badgeRunning: (n: number) => `团队 · ${n} 运行中`,
    badgeAttention: (n: number) => `团队 · ${n} 待处理`,
    kickoffDetails: "展开参数",
    kickoffHide: "收起",
    composerTeamToggle: "团队模式",

    // Coordinator & quota policy
    sectionCoordinator: "主控",
    sectionCoordinatorInfo:
      "负责拆解任务、调度子会话与裁决审查分歧；默认跟随当前对话所选模型，可展开「备用」配置跨 Provider 接力链（全局跨预设共用）。",
    coordRoleTitle: "主控",
    coordRoleHint: "跟随当前对话模型；切换备用时保留原有开发与审查会话",
    coordCurrentChatBadge: "跟随当前对话",
    sectionFailover: "限额兜底策略",
    sectionFailoverInfo:
      "全队共用的 5h / 配额限额处理策略：对上方「主控」及任意配置了「备用」模型的角色生效；旧会话一律保留在原位不归档。开启「等待重置续跑」时请避免同时启用其他自动续跑类插件。",
    failoverNoBackupsConfiguredHint:
      "尚未配置任何备用模型：请在上方「主控」或任意角色行右侧点击「备用」添加跨 Provider 模型。",
    failoverStrategyLabel: "撞 5h 限额策略",
    failoverOff: "关闭",
    failoverHandoff: "自动切换备用模型（跨 Provider）",
    failoverWaitReset: "原会话等待 5h 重置后自动续跑",
    failoverHandoffThenWait: "优先切备用模型，全耗尽再等重置",
    failoverAddFallback: "添加备用模型",
    failoverNoFallbacks:
      "请至少添加一个跨 Provider 备用模型，即可启用主控自动/手动切换。",
    failoverMaxHandoffsLabel: "单任务最大自动切换次数",
    failoverMaxHandoffsHint: "防止多 Provider 间反复切换死循环。",
    failoverOverloadLabel: "服务过载（529）时也触发",
    failoverOverloadHint: "将临时过载 / 容量不足纳入自动兜底触发条件。",
    handoffNowBtn: "切换主控模型",
    handoffCardTitleFrom: "主控已交接至备用模型标签页",
    handoffCardTitleTo: "主控已接力接管",
    handoffCardTitleFreshFrom: "已交接至新主控会话",
    handoffCardTitleFreshTo: "新主控已承接交接清单",
    handoffReasonQuota: "触发 5h / 配额限额",
    handoffReasonOverload: "服务过载",
    handoffReasonManual: "手动切换",
    handoffReasonFresh: "换新主控接棒",
    handoffPreservedCount: (n: number) =>
      n === 0
        ? "尚未派发子会话"
        : `已保留 ${n} 个原 Developer / Reviewer 会话可继续复用`,
    handoffOpenGraphBtn: "在团队图谱查看",
    handoffOpenAgentBtn: "打开新主控",
    recoveryWaitingTitle: "主控等待 5h 额度重置",
    recoveryCheckingTitle: "正在检查主控额度",
    recoveryResumingTitle: "额度已恢复，正在续跑主控",
    recoveryHandingOffTitle: "正在将主控切换至备用模型",
    recoveryExhaustedTitle: "备用主控模型均已耗尽",
    recoveryResetAt: (time: string) => `预计重置 ${time}`,
    recoveryNextCheck: (time: string) => `下次检查 ${time}`,
    recoveryUsedPct: (pct: number) => `5h 已用 ${Math.round(pct)}%`,
    recoveryCancelBtn: "取消等待",
    recoveryResumeNowBtn: "立即继续",
    recoveryHandoffNowBtn: "立即切备用",
    statusHandedOff: "已交接",
    statusWaitingReset: "等待重置",
  },
} as const;
