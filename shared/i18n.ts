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
    tabRunning: "Live",
    tabHistory: "History",
    tabConfig: "Setup",
    backToGraph: "Back to team",
    backToMainChat: "Back to main chat",
    configureTeam: "Setup",

    // Setup page
    setupIntro:
      "Choose a model and speed for each role. Changes save automatically.",
    loadingSetup: "Refreshing…",
    setupLoadError: "Could not load presets. Reopen Setup to retry.",
    missingModels: "Roles without a model",
    previewModels: "Preview suggestions",
    confirmModels: "Apply suggestions",
    previewHint: (name: string) =>
      `Only empty model slots in “${name}” will change. Permissions and reasoning effort stay the same.`,
    singleProvider:
      "Only one provider has models ready. Reviews may use the same provider as the author.",
    noReadyModels:
      "No models are ready. Connect a provider in Paseo and reopen Setup when its models appear.",
    manualModel: "Choose manually",
    manualModelHint:
      "Some roles need a manual choice. Check their permission modes and reasoning effort.",
    sharedReview: "Plan review uses the code reviewers and their instructions.",
    focusLabel: "Instructions",
    focusHint:
      "Optional extra instructions for this role. Core role duties, safety boundaries, and full independent review stay unchanged.",
    focusPlaceholder:
      "e.g. Read deploy/README.md before deploying; prefer plain Node.js for new scripts",
    focusInvalid: (limit: number) =>
      `Use up to ${limit} UTF-16 units without unsupported control characters.`,
    focusClear: "Clear",
    focusSave: "Save",
    refreshed: "Reloaded",
    saveUnconfirmed:
      "Could not confirm the save. The latest configuration is loaded. Check it and preview again before applying changes.",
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
    sectionDevops: "DevOps (optional)",
    sectionDevopsInfo:
      "Handles remote checks, logs, containers, and authorized deployments in an isolated session. Optional; falls back to Developer when unset.",
    devopsRoleTitle: "DevOps",
    devopsRoleHint: "Optional; falls back to Developer when unset",
    devopsUnsetLabel: "Follow Developer",
    devopsResetBtn: "Follow Developer",
    effortLabel: "Reasoning effort",
    effortDefault: "Model default",
    speedLabel: "Speed",
    speedDefault: "Use host default",
    speedHint:
      "Fast may use more quota or cost more. Changes apply to new sessions.",
    speedUnavailable: "This model offers no speed options.",
    speedError: "Could not load speed options.",
    speedRetry: "Retry",
    speedMissing:
      "The saved speed is no longer listed. Choose another speed or use the host default.",
    modeLabel: "Permission mode",
    modeDefault: "Default",
    modeDefaultOption: "Automatic",
    unknownMode: "Mode unknown",
    confirmChangeTitle: "Review changes",
    changeWarning:
      "This change may grant more access or replace your current settings. Check the changes before saving.",
    confirmChange: "Confirm change",
    sectionReview: "Code review",
    sectionReviewInfo:
      'The coordinator chooses reviewers based on task risk. Each reviewer covers the full scope in the first round. You can request "use 2 reviewers" or "all reviewers".',
    codeRevRoleTitle: (idx: number) => `Code Reviewer #${idx + 1}`,
    codeRevRoleHint: "Independent full-scope review",
    addCodeReviewerBtn: "Add reviewer",
    addPlanReviewerBtn: "Add plan reviewer",
    removeRoleBtn: "Remove",
    reorderHandleLabel: (title: string) => `Drag to reorder ${title}`,
    reorderHandleHint: "Drag up or down to change priority order",
    moveUpLabel: "Move up",
    moveDownLabel: "Move down",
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
      "When off, plan review shares code reviewers and their instructions. Separate seats can only be restored during this edit.",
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

    // Errors and toasts
    errEnterPresetName: "Enter a preset name.",
    errPresetExists: (n: string) => `A preset named "${n}" already exists.`,
    errKeepOnePreset: "At least one preset must remain.",

    // Sessions & Graph
    noRunningYet: "No team sessions are running right now.",
    statusArchived: "Archived",
    loadMoreHistoryBtn: "Load more",
    loadingMoreHistory: "Loading…",
    historyLoadError: "Couldn’t load history",
    historyRetryBtn: "Retry",
    historyEndCaption: (n: number) => `All ${n} sessions shown`,
    viewHistoryBtn: "View history",
    noHistoryYet:
      "No historical team sessions yet. Turn on the Team toggle or run /paseo-team in a chat.",
    pickNodeHint:
      "Select an agent card to inspect details or jump into its chat.",
    statusRunningCount: (n: number) => `${n} running`,
    statusAttentionCount: (n: number) =>
      `${n} need${n === 1 ? "s" : ""} attention`,
    statusIdle: "Idle",
    statusNotRunning: "No sessions running",
    statusError: "Error",
    statusRunning: "Running",
    statusInit: "Starting",
    statusPerm: "Needs approval",
    statusClosed: "Closed",
    collapsedStagesLabel: (stages: number, agents: number) =>
      `Show ${stages} earlier stage${stages === 1 ? "" : "s"} (${agents} agent${agents === 1 ? "" : "s"})`,
    collapseStagesBtn: (stages: number) =>
      `Hide ${stages} earlier stage${stages === 1 ? "" : "s"}`,
    terminalStage: "Team status",
    terminalSubtitle: "Open the main chat for details",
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
    pillRelaying: "Team · submitting request…",
    pillHandedOff: "Team · handed off",
    pillMenuOpenGraph: "Open Team graph",
    pillMenuFreshCoordinator: "Start fresh coordinator",
    pillMenuSwitchPreset: "Switch preset",
    pillMenuSwitchPresetActive: (name: string) => `Switch preset (${name})`,
    presetPopoverTitle: "Switch preset",
    presetPopoverHint:
      "Applies to new dispatches in this chat immediately without sending a message.",
    presetPopoverActiveLabel: "Active preset",
    presetPopoverPinnedBadge: "Pinned for this chat",
    presetPopoverDefaultBadge: "Using default",
    presetPopoverFollowDefaultBtn: "Follow default",
    presetPopoverFollowDefaultHint: (name: string) =>
      `Clear pin and use "${name}"`,
    presetPopoverLoading: "Loading presets…",
    presetPopoverLoadError: "Could not load presets.",
    presetPopoverEmpty: "No presets configured.",
    presetPopoverIncompleteBadge: "Models incomplete",
    presetPopoverUnsetShort: "Unset",
    presetPopoverUnsetNotice: (name: string, roles: string) =>
      `Switched to "${name}", but these roles still need a model in Setup: ${roles}.`,
    presetPopoverSummary: (
      devModel: string,
      reviewerCount: number,
      hasDevops: boolean,
    ) =>
      `Developer: ${devModel} · ${reviewerCount} reviewer${reviewerCount === 1 ? "" : "s"}${hasDevops ? " · DevOps" : ""}`,
    presetSlashUnsetNotice: (name: string, roles: string) =>
      `Switched this chat to preset "${name}", but these roles still have no model: ${roles}. Open Team Setup to pick them.`,
    freshPopoverTitle: "Start fresh coordinator",
    freshPopoverHint:
      "The current coordinator prepares a handoff checklist. A fresh coordinator can then take over with your chosen model. Check the list for omissions.",
    freshPopoverProviderLabel: "Provider",
    freshPopoverModelLabel: "Model",
    freshPopoverThinkingLabel: "Thinking",
    freshPopoverModeLabel: "Mode",
    freshPopoverStartCurrentBtn: "Start with current settings",
    freshPopoverModelDefault: "Model default",
    freshPopoverModeAuto: "Auto recommended",
    freshPopoverStartBtn: "Start fresh coordinator",
    freshPopoverStartingBtn: "Submitting request…",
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
    coordAutoCompactLabel: "Auto-compact context",
    coordAutoCompactHint:
      "Runs /compact when coordinator context hits this watermark (yields at >=85% of model ceiling). Team context re-injection runs automatically after any compaction on all providers.",
    coordAutoCompactOff: "Off",
    coordAutoCompactTokens: (k: number) => `${k}k tokens`,
    coordAutoCompactRecommended: (k: number) => `${k}k tokens (recommended)`,
    coordAutoCompactScopeLabel: "Auto-compact applies to",
    coordAutoCompactScopeHint:
      "Antigravity lacks a native threshold knob; Claude & Codex have native settings. Post-compact Team context re-injection always runs for every provider.",
    coordAutoCompactScopeAntigravity:
      "Antigravity only (recommended, avoids native overlap)",
    coordAutoCompactScopeAll: "All providers with /compact",
    sectionFailover: "Quota protection",
    sectionFailoverInfo:
      "With coordinator failover off, subagents still try their own backups on quota limits. Wait for reset pauses all affected roles without switching. Superseded tabs stay in place (never archived). Avoid running another auto-resume watchdog plugin simultaneously when Wait for reset is enabled.",
    failoverNoBackupsConfiguredHint:
      "No backup models configured yet. Expand Backup on Coordinator or any role above to add cross-provider models.",
    failoverStrategyLabel: "On 5h / usage limit",
    failoverOff: "Off for coordinator (role backups still apply)",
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
    compactCardTitle: "Context compacted",
    compactTriggerAuto: "Auto-compact",
    compactTriggerManual: "Manual /compact",
    compactTriggerProvider: "Native compact",
    compactCardSummary: (preTokensK: number | null, preservedCount: number) => {
      const parts: string[] = [];
      if (preTokensK !== null && preTokensK > 0) {
        parts.push(`Pre-compact ~${preTokensK}k tokens`);
      }
      parts.push(
        preservedCount > 0
          ? `Team context refreshed (${preservedCount} subagent${preservedCount === 1 ? "" : "s"} preserved)`
          : "Team context refreshed",
      );
      return parts.join(" · ");
    },
    compactMeterLagHint:
      "The context meter still reflects the compaction step and will refresh to the compacted size on your next message.",
    recoveryWaitingTitle: "Waiting to resume",
    recoveryCheckingTitle: "Checking quota",
    recoveryResumingTitle: "Resuming",
    recoveryHandingOffTitle: "Switching models",
    recoveryExhaustedTitle: "Recovery needs attention",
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
    tabRunning: "当前",
    tabHistory: "历史",
    tabConfig: "配置",
    backToGraph: "返回团队",
    backToMainChat: "返回主对话",
    configureTeam: "配置",

    // Setup page
    setupIntro: "为每个角色选择模型和速度，变更自动保存。",
    loadingSetup: "刷新中…",
    setupLoadError: "加载预设失败，请重新打开配置重试。",
    missingModels: "尚未设置模型的角色",
    previewModels: "预览模型建议",
    confirmModels: "确认补齐",
    previewHint: (name: string) =>
      `只补齐「${name}」中未设置的模型，权限和推理强度保持不变。`,
    singleProvider: "仅一家服务商有可用模型，审查员可能与作者使用同一服务商。",
    noReadyModels:
      "暂无可用模型。请在 Paseo 中连接服务商，看到模型列表后重新打开配置。",
    manualModel: "手动选择",
    manualModelHint: "部分角色需要手动选择，请核对权限模式和推理强度。",
    sharedReview: "方案审查共用代码审查席位和附加提示词。",
    focusLabel: "附加提示词",
    focusHint:
      "可选，为该角色补充额外要求或工作习惯。核心职责、安全边界与审查员独立全量审查不变。",
    focusPlaceholder:
      "例如：部署前先读 deploy/README.md；新增脚本优先用纯 Node.js",
    focusInvalid: (limit: number) =>
      `最多 ${limit} 个 UTF-16 单元，不含不支持的控制字符。`,
    focusClear: "清空",
    focusSave: "保存",
    refreshed: "已刷新",
    saveUnconfirmed:
      "无法确认保存结果，已加载最新配置。请核对后重新预览或编辑。",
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
    sectionDevops: "运维部署（可选）",
    sectionDevopsInfo:
      "在独立会话中负责远程巡检、日志进程与容器检查及已授权部署。可选，留空时自动沿用开发者模型。",
    devopsRoleTitle: "运维部署",
    devopsRoleHint: "可选，留空时自动沿用开发者模型",
    devopsUnsetLabel: "跟随开发者",
    devopsResetBtn: "恢复跟随开发者",
    effortLabel: "推理强度",
    effortDefault: "模型默认",
    speedLabel: "速度",
    speedDefault: "跟随宿主默认速度",
    speedHint: "Fast 可能消耗更多额度或产生额外费用。更改只对新会话生效。",
    speedUnavailable: "此模型未提供速度选项。",
    speedError: "无法加载速度选项。",
    speedRetry: "重试",
    speedMissing: "已保存的速度不在当前选项中，请重新选择或恢复默认速度。",
    modeLabel: "权限模式",
    modeDefault: "默认权限",
    modeDefaultOption: "自动选择",
    unknownMode: "权限未确定",
    confirmChangeTitle: "核对变更",
    changeWarning: "此变更可能扩大权限或替换当前设置。请核对以下变更后再保存。",
    confirmChange: "确认变更",
    sectionReview: "代码审查",
    sectionReviewInfo:
      "主控按任务风险决定是否审查和派几位审查员。首轮每位审查员独立全量审查。你也可以指定「用 2 个评审」或「全员评审」。",
    codeRevRoleTitle: (idx: number) => `代码审查 #${idx + 1}`,
    codeRevRoleHint: "独立全量代码审查",
    addCodeReviewerBtn: "添加审查员",
    addPlanReviewerBtn: "添加方案审查",
    removeRoleBtn: "移除",
    reorderHandleLabel: (title: string) => `拖动调整「${title}」顺序`,
    reorderHandleHint: "上下拖动以调整优先顺序",
    moveUpLabel: "上移",
    moveDownLabel: "下移",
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
    separatePlanRevHint:
      "关闭后共用代码审查席位和附加提示词。独立席位仅在本次编辑中可恢复。",
    planRevRoleTitle: (idx: number) => `方案审查 #${idx + 1}`,
    planRevRoleHint: "实现前的独立全量方案审查",
    roleFallbacksBtn: (n: number) => (n > 0 ? `备用 (${n})` : "备用"),
    roleFallbacksEmpty:
      "暂无备用模型。可添加跨 Provider 模型，在该角色遇到 5h 限额时自动切换。",
    roleFallbackSlot: (idx: number) => `备用 #${idx + 1}`,
    scopePrefix: "负责：",
    parallelLayerSuffix: (n: number) => ` · ${n} 路并行`,
    subagentHandoffCardTitle: "子会话已切换至备用模型",

    // Model picker
    unsetModelLabel: "未设置，请选择模型",
    selectModelTitle: "选择模型",
    searchModelPlaceholder: "按提供商或模型名筛选",
    noMatchingModels: "没有匹配的模型。",

    // Errors and toasts
    errEnterPresetName: "请输入预设名称。",
    errPresetExists: (n: string) => `已存在名为「${n}」的预设。`,
    errKeepOnePreset: "至少需要保留一个预设。",

    // Sessions & Graph
    noRunningYet: "当前没有运行中的团队协作。",
    statusArchived: "已归档",
    loadMoreHistoryBtn: "加载更多",
    loadingMoreHistory: "加载中…",
    historyLoadError: "无法加载历史记录",
    historyRetryBtn: "重试",
    historyEndCaption: (n: number) => `已展示全部 ${n} 条记录`,
    viewHistoryBtn: "查看历史记录",
    noHistoryYet:
      "还没有历史团队协作记录。在输入框点亮双人团队图标，或输入 /paseo-team 即可开始。",
    pickNodeHint: "点击上方任意角色卡片查看详情或进入对应对话。",
    statusRunningCount: (n: number) => `${n} 运行中`,
    statusAttentionCount: (n: number) => `${n} 待处理`,
    statusIdle: "空闲",
    statusNotRunning: "暂无会话运行",
    statusError: "异常",
    statusRunning: "运行中",
    statusInit: "启动中",
    statusPerm: "待授权",
    statusClosed: "已关闭",
    collapsedStagesLabel: (stages: number, agents: number) =>
      `展开早期 ${stages} 个阶段（${agents} 个会话）`,
    collapseStagesBtn: (stages: number) => `收起早期 ${stages} 个阶段`,
    terminalStage: "团队状态",
    terminalSubtitle: "打开主对话查看进展",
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
    pillRelaying: "团队 · 正在提交请求…",
    pillHandedOff: "团队 · 已换新主控",
    pillMenuOpenGraph: "打开团队图",
    pillMenuFreshCoordinator: "换新主控",
    pillMenuSwitchPreset: "切换预设",
    pillMenuSwitchPresetActive: (name: string) => `切换预设（${name}）`,
    presetPopoverTitle: "切换预设",
    presetPopoverHint: "立即作用于本对话后续派单，不会向模型发送额外消息。",
    presetPopoverActiveLabel: "当前预设",
    presetPopoverPinnedBadge: "本对话已指定",
    presetPopoverDefaultBadge: "跟随默认",
    presetPopoverFollowDefaultBtn: "恢复跟随默认",
    presetPopoverFollowDefaultHint: (name: string) =>
      `取消指定，跟随「${name}」`,
    presetPopoverLoading: "正在读取预设…",
    presetPopoverLoadError: "无法加载预设列表。",
    presetPopoverEmpty: "暂无可用预设。",
    presetPopoverIncompleteBadge: "未配齐模型",
    presetPopoverUnsetShort: "未设置",
    presetPopoverUnsetNotice: (name: string, roles: string) =>
      `已切换为「${name}」，但以下角色尚未选模型，请去配置页补齐：${roles}。`,
    presetPopoverSummary: (
      devModel: string,
      reviewerCount: number,
      hasDevops: boolean,
    ) =>
      `开发者：${devModel} · ${reviewerCount} 位审查员${hasDevops ? " · 独立运维" : ""}`,
    presetSlashUnsetNotice: (name: string, roles: string) =>
      `当前对话已切换至预设「${name}」，但以下角色尚未设置模型：${roles}。请打开团队配置补齐。`,
    freshPopoverTitle: "换新主控",
    freshPopoverHint:
      "当前主控先整理交接清单，再尝试按下方设置创建新主控。请核对清单有无遗漏。",
    freshPopoverProviderLabel: "提供商",
    freshPopoverModelLabel: "模型",
    freshPopoverThinkingLabel: "思考档",
    freshPopoverModeLabel: "权限模式",
    freshPopoverStartCurrentBtn: "确认换新主控（沿用当前）",
    freshPopoverModelDefault: "模型默认",
    freshPopoverModeAuto: "自动推荐",
    freshPopoverStartBtn: "确认换新主控",
    freshPopoverStartingBtn: "正在提交请求…",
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
    coordAutoCompactLabel: "主控自动压缩水位",
    coordAutoCompactHint:
      "主控上下文达到此水位后自动原地触发 /compact（超过模型上限 85% 时自动让位给原生压缩）。任意压缩完成后都会对所有 Provider 自动重注团队上下文。",
    coordAutoCompactOff: "关闭",
    coordAutoCompactTokens: (k: number) => `${k}k tokens`,
    coordAutoCompactRecommended: (k: number) => `${k}k tokens（推荐）`,
    coordAutoCompactScopeLabel: "自动压缩作用范围",
    coordAutoCompactScopeHint:
      "Antigravity 无原生阈值配置；Claude / Codex 已有各自原生配置项。压缩后自动重注团队协议与子会话状态始终对所有 Provider 生效。",
    coordAutoCompactScopeAntigravity:
      "仅 Antigravity（推荐，避免与原生配置重叠）",
    coordAutoCompactScopeAll: "全部支持 /compact 的 Provider",
    sectionFailover: "限额应对策略",
    sectionFailoverInfo:
      "关闭主控自动切换后，子会话遇到限额仍会尝试本角色的备用模型。选择「原会话等待」时，所有遇到限额的角色都等待重置。旧会话保留在原位，不归档。开启「等待重置续跑」时请避免同时启用其他自动续跑类插件。",
    failoverNoBackupsConfiguredHint:
      "尚未配置任何备用模型：请在上方「主控」或任意角色行右侧点击「备用」添加跨 Provider 模型。",
    failoverStrategyLabel: "遇到 5h 限额时",
    failoverOff: "关闭主控自动切换（角色备用仍生效）",
    failoverHandoff: "自动切换备用模型（跨 Provider）",
    failoverWaitReset: "原会话等待 5h 重置后自动续跑",
    failoverHandoffThenWait: "优先切备用模型，全耗尽再等重置",
    failoverAddFallback: "添加备用模型",
    failoverNoFallbacks:
      "请至少添加一个跨 Provider 备用模型，即可启用主控自动/手动切换。",
    failoverMaxHandoffsLabel: "单任务最大自动切换次数",
    failoverMaxHandoffsHint: "防止多 Provider 间反复切换死循环。",
    failoverOverloadLabel: "服务过载（529）时也触发",
    failoverOverloadHint: "临时过载或容量不足时也自动切换。",
    handoffNowBtn: "切换主控模型",
    handoffCardTitleFrom: "主控已交接至备用模型标签页",
    handoffCardTitleTo: "主控已接力接管",
    handoffCardTitleFreshFrom: "已交接至新主控会话",
    handoffCardTitleFreshTo: "新主控已承接交接清单",
    handoffReasonQuota: "触发 5h / 配额限额",
    handoffReasonOverload: "服务过载",
    handoffReasonManual: "手动切换",
    handoffReasonFresh: "换新主控接手",
    handoffPreservedCount: (n: number) =>
      n === 0
        ? "尚未派发子会话"
        : `已保留 ${n} 个原 Developer / Reviewer 会话可继续复用`,
    handoffOpenGraphBtn: "在团队图谱查看",
    handoffOpenAgentBtn: "打开新主控",
    compactCardTitle: "上下文已压缩",
    compactTriggerAuto: "自动压缩",
    compactTriggerManual: "手动 /compact",
    compactTriggerProvider: "内置压缩",
    compactCardSummary: (preTokensK: number | null, preservedCount: number) => {
      const parts: string[] = [];
      if (preTokensK !== null && preTokensK > 0) {
        parts.push(`压缩前约 ${preTokensK}k tokens`);
      }
      parts.push(
        preservedCount > 0
          ? `已重注团队协议（保留 ${preservedCount} 个子会话可继续复用）`
          : "已重注团队协议",
      );
      return parts.join(" · ");
    },
    compactMeterLagHint:
      "右下角上下文占用环当前仍显示压缩步用量，发送下一条消息后会自动刷新为压缩后的实际占比。",
    recoveryWaitingTitle: "等待恢复",
    recoveryCheckingTitle: "正在检查额度",
    recoveryResumingTitle: "正在续跑",
    recoveryHandingOffTitle: "正在切换模型",
    recoveryExhaustedTitle: "恢复需要处理",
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
