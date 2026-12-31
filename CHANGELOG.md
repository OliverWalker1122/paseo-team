# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## Unreleased

## [0.7.7] - 2026-12-31

### Fixed

- Derive server-side Paseo client types from `@getpaseo/plugin/server` (`server/paseo-types.ts`) and make `listWorkspaceAgents` in `shared/agents.ts` dependency-free so clean directory, Git and registry installations without `node_modules` build and load cleanly on Paseo 0.23+.
- Expand `scripts/check.mjs` to audit external imports (including `import type`) across `client/`, `shared/` and `server/`, preventing dev-only dependencies such as `@getpaseo/client` from re-entering runtime plugin sources.

### 中文摘要

- 将服务端与共享模块中对开发依赖 `@getpaseo/client` 的类型引用改为从 `@getpaseo/plugin/server` 推导（新增 `server/paseo-types.ts`）及零外部依赖泛型签名，修复无 `node_modules` 的干净目录、Git 来源和商店安装在 Paseo 0.23+ 下编译失败的问题。
- 扩展 `scripts/check.mjs` 静态审计范围，覆盖 `client/`、`shared/` 与 `server/` 的全部外部导入（含 `import type`），防止开发期依赖再次进入插件运行时源码。

## [0.7.6] - 2026-12-31

### Fixed

- Read team settings, delivery records and Claude permission rules saved with a UTF-8 byte order mark. This prevents configuration errors, lost delivery history and skipped permission rules.
- Recognize equivalent workspace paths when a session has no workspace ID. A trailing slash or a Windows path separator no longer lets a review start while the developer is still working.
- Use the host's temporary directory for verification. Claude worktree checks leave ambiguous Windows paths and nested PowerShell, cmd and WSL commands to the host for approval.

### Changed

- Document how to select the correct host when Windows and WSL run separate Paseo daemons. Add Windows and macOS to Linux CI. The opt-in live test now handles Windows npm launchers and CRLF output.

### 中文摘要

- 兼容带 UTF-8 BOM 的团队配置、投递记录与 Claude 权限规则，避免配置读取失败、投递历史丢失或权限规则被跳过。
- 会话缺少工作区 ID 时，能识别末尾斜杠或 Windows 路径分隔符不同的同一目录，避免开发者仍在工作时提前启动审查。
- 临时验证使用主机的系统临时目录。Claude 工作树权限检查遇到含义不明确的 Windows 路径，或嵌套调用 PowerShell、cmd、WSL 时，保留宿主审批。
- 补充 Windows 与 WSL 各自运行 Paseo 服务时的主机选择说明。持续集成新增 Windows 和 macOS，按需运行的端到端测试适配 Windows npm 启动器与 CRLF 换行。

## [0.7.5] - 2026-12-30

### Added

- Added layered Git worktree permission governance for Claude Team subagents running in `bypassPermissions`: verified safe worktree false positives (compound Bash commands/pipelines, cross-worktree main-repo reads, and Developer/DevOps edits strictly inside the worktree root) are auto-approved natively while strictly preserving every user/project `permissions.ask`/`deny` rule, `PreToolUse` hook, secret path, and destructive/git-mutation redline.
- Added the `[Complexity Check]` review circuit breaker that fires on `BLOCKED` verdicts or high blocking volume (`>=4` from one reviewer or `>=6` total), prompting the Coordinator to pause and evaluate both design over-complexity and reviewer severity inflation before patching item-by-item.
- Setup now offers speed choices for each role and backup, including Coordinator backups. New sessions use the selected provider tier or Fast toggle. Existing presets keep the host default until you choose a speed.

### Changed

- Reworked Plan and Code Review prompts to decouple independent adversarial discovery from pragmatic triage: reviewers actively probe assumptions, diffs, and call chains without assuming correctness, then enforce a materiality and complexity-budget gate on `blocking:` items, defaulting to `APPROVE` (<=10 lines) only when no genuine blockers survive triage, avoiding redundant full test re-runs, and treating Round 2 strictly as a fix-verification and P0/P1 regression gate.
- Empowered the Coordinator to default to 1 cross-provider Code Reviewer for standard changes (escalating Reviewer #2+ for high-risk changes, disputes, or explicit multi-review requests), directly reject low-probability or complexity-inflating `blocking:` items and ship with 0 rework, skip R2 when small localized fixes are verified by tests and diff, and require fresh sessions for new user requests.
- Reduced Coordinator context bloat, daemon RPC overhead, and internal orchestration complexity: compressed Coordinator protocol (~25% shorter), roster hint, reviewer prompts, and tool schemas; switched bimodal inline reply thresholds to role-aware budgets (10,000/9,000 chars for decision payloads, 6,000/4,000 chars for `expert` design specs); strengthened Expert positive complexity-budget and boundary-counterexample self-checks and compact `REQUEST_CHANGES` formatting; reused live-agent hub caches and coalesced concurrent `agents.list` fetches; replaced stale slot-drift rejections with smooth latest-config dispatch plus `[Team Roster Updated]` notices; skipped synchronous outbox writes and lock allocations for ordinary non-team chats; and modularized `server/failover.ts` into dedicated `quota-failover.ts`, `compaction.ts`, `subagent-notices.ts`, `fresh-relay.ts`, and `failover-helpers.ts` controllers.

### Fixed

- Hardened subagent turn fences, roster consistency, bimodal Thin Manifest reports, compaction barriers, tiered high-context R2 fresh-session hints (>=75%), dual-channel permission redaction, and wrapped/standalone `blocking:` section parsing (including `` ### `blocking:` `` headings and standalone `` `blocking:` `` / ``**`blocking:`**`` label sections).
- Shortened subagent manual approval alerts from 30s to 10s, persisted pending approval watches across plugin reloads in the delivery outbox, included `requestId` in `[Team Subagent Awaiting Approval]` notices, and allowed Coordinators to safely unblock stalled non-question approval cards via `paseo_team_answer(..., behavior: "deny", message: "...")` while keeping `behavior: "allow"` strictly forbidden for non-question permissions.
- Coordinators now receive the final report when a subagent continues in the same turn after the Coordinator or user answers its question.
- Subagent question cards now forward reliably under Paseo 0.23.0 blocking `agent.permission.before` hooks, and deferred turns or plugin reloads self-heal any unnotified pending questions instead of stalling silently.
- Coalesced sidebar workspace badges onto one shared active-trees subscription and keyed server live-agent hubs and archived history scan caches by caller session (`origin.sessionId`) with seamless stream migration, eliminating Paseo 0.23.0 per-subscription connection/polling storms and repeated full history scans while preserving collaborator session isolation.
- Declared explicit least-privilege `permissions` on all RPC and subscription contracts so collaborators retain read and workspace-write access while keeping daemon-wide settings writes restricted to `daemon.manage`.
- Bound background failover retry and wait timers to the plugin's long-lived `server.paseo` client so retries outlive ephemeral Paseo 0.23.0 RPC call scopes, and updated `tests/e2e/live-paseo.test.mjs` to connect via `@getpaseo/client/node` and `paseo daemon status --json`.

### 中文摘要

- 新增 Claude 团队子代理（`bypassPermissions`）的 Git worktree 分层权限治理：原生自动放行经验证安全的 worktree 误报（复合 Bash 管道、跨 worktree 主仓只读、工作树内合法编辑），同时严格保留全部用户/项目 `permissions.ask`/`deny` 规则、`PreToolUse` 钩子、密钥路径与高危/变更红线；手动审批卡顿提示缩短至 10 秒并持久化跨重载恢复，主控可通过 `paseo_team_answer(..., behavior: "deny", message)` 安全引导解围，继续严禁非提问卡片 `allow`。
- 重构方案与代码审查及主控裁决机制：审查员解耦「独立对抗式排查」与「务实定级」，先不预设正确深入查证，再按实质影响与复杂度预算筛除低概率/过度防御条目，无真实阻塞时默认 `APPROVE`（≤10 行），免除冗余全量测试重跑，R2 严格限定为修复核验与 P0/P1 回归门禁；主控常规改动默认 1 位跨服务商代码审查员（高风险升配 2+）、支持直接驳回吹毛求疵项零返工交付、局部小改验完 diff 即跳过 R2，并引入 `[Complexity Check]` 高阻塞量第一性原理熔断提示；Expert 指南加入正向复杂度举证预算与边界反例自验。
- 大幅降低主控上下文、Daemon RPC 与磁盘 I/O 开销：精简主控协议（约缩短 25%）与工具 schema；双模态内联阈值改为按角色语义分层（决策必读载荷 10,000/9,000 字符，`expert` 长方案 6,000/4,000 字符），修复 `` ### `blocking:` `` 与独立行 `` `blocking:` `` 索引漏提；复用实时代理缓存、合并并发 `agents.list` 请求、消除普通非团队对话的同步写盘与锁开销，并将 `server/failover.ts` 拆分为职责清晰的子模块。
- 全面适配 Paseo 0.23.0：为所有 RPC 与订阅声明最小权限、按调用者会话隔离实时代理中心与归档历史缓存并合并侧边栏徽标订阅、修复阻塞式 `agent.permission.before` 下的子代理提问转发与同回合续跑报告留存、后台重试定时器改绑长生命周期 `server.paseo` 客户端，配置页支持按角色与备用席位选择模型速度。

## [0.7.4] - 2026-12-24

### Added

- Added Coordinator auto-compact with a configurable token threshold, defaulting to 300,000 tokens on Antigravity only. You can turn it off or extend it to all providers with `/compact`, including Codex and Claude. The plugin checks for native compaction before sending, yields when the threshold is at least 85% of the known context window and backs off after failed or ineffective attempts.
- Added detection of Antigravity `/compact` turns and a timeline notice card. When Team detects automatic, manual or provider-initiated compaction, it can refresh the Coordinator's system prompt on reload and include updated context in the next result, parallel batch or notice.
- Single and parallel result callbacks warn the Coordinator when a subagent reports at least 65% context usage.
- Setup now supports drag-to-reorder for Code Reviewers and separate Plan Reviewers.
- Dispatch can warn when a reviewer uses the author's model, even across presets, and explains when a preset override applies only to one dispatch and how to save it for the conversation.

### Changed

- The Coordinator guide calls for blind plan and code reviews in R1 and R2, withholding suspected issues and proposed conclusions. Plan reviewers weigh simplifications against user goals and workaround costs. The Coordinator should ask before narrowing scope or substituting a local workaround. Verdicts now include a blocking count.
- Dispatch guards against starting new Experts or Reviewers while a Developer is running in the same workspace, with exceptions for a shared group or explicit `allowConcurrent`.
- Antigravity callbacks with an agent source use `steer` to wake deferred Coordinator turns, falling back to `queue` on older hosts. The guide tells Coordinators to end the turn without polling or setting in-turn timers.
- Dispatch skips `providers.listUsage()` for seats without backups. Otherwise it shares in-flight requests and caches successful results for 30 seconds per Paseo client.
- Offline tests use temporary configuration directories isolated from `~/.config/paseo-team`.

### Fixed

- Kept the context refresh pending after a failed reload and guarded against treating provider restart notices as evidence that Team subagents stopped. Refresh notes exclude closed sessions and list up to 12 subagents, prioritizing active ones. Provider and session switches no longer count as compaction based on a token drop alone.
- Reused subagents now join the current parallel group and clear stale scope and group information. Parallel batches wait up to 30 minutes by default and retain timeout or urgent delivery hints even for a single result.
- Long report summaries preserve multi-line blocking findings and filter unrelated text from verification excerpts. Structured verdicts take precedence over ambiguous prose.
- Successful turns with normal output clear stale provider quota cooldowns.

### 中文摘要

- 主控自动压缩默认仅对 Antigravity 启用，阈值为 30 万 tokens。可关闭或扩展到所有支持 `/compact` 的服务商，包括 Codex 和 Claude。发送前检查原生压缩状态，阈值达到已知窗口上限的 85% 时让位给原生压缩，失败或效果不足时延后重试。
- 识别 Antigravity 的 `/compact` 回合并在时间线显示压缩提示卡。检测到压缩后，插件可在重载主控时刷新系统提示词，也可随下一次单条结果、并行报告或通知补充最新团队状态。重载失败后保留刷新请求，提醒主控勿凭服务商重启提示判断成员已停止。刷新名单排除已关闭会话，优先列出运行中的成员，最多 12 个。切换服务商或会话时避免把用量骤降误判为压缩。
- 单条和并行回传会提示上下文用量达到 65% 的成员。配置页支持拖动调整代码审查员和独立方案审查员的顺序。派单时可跨预设检查审查员是否与作者使用同一模型，并提示如何为当前对话保存预设。
- 方案和代码审查两轮均要求盲审，主控不预先给出疑点或结论。简化方案时要权衡用户目标与变通成本，缩减范围或改用局部变通方案前先征求用户意见。审查结论增加阻塞项数量，长报告摘要保留多行阻塞项并改进验证摘录。
- 同一工作区有开发者运行时，默认限制新建专家或审查会话，同组或明确允许并发时除外。Antigravity 通过 `steer` 唤醒等待中的主控，指引要求派单后结束回合，禁止在回合内设置等待计时器。
- 修复复用成员时的并行分组和范围同步。批次默认等待上限改为 30 分钟，单条提前或超时回传也保留原因。服务商恢复正常输出后，提前解除额度冷却。
- 无备用模型的席位派单时跳过用量查询，其余查询按客户端合并并发请求并缓存成功结果 30 秒。离线测试改用临时配置目录，隔离真实用户配置。

## [0.7.3] - 2026-12-18

### Changed

- Simplified the Coordinator protocol and role guides to reduce prompt overhead, remove over-fitted engineering heuristics, and allow Developer, Expert, and Reviewers to use installed domain and project skills while keeping role boundaries and review output contracts intact.
- Narrowed subagent restrictions from blocking all subagents to blocking only Paseo agent/workspace management tools, and scoped the top-level roster hint so direct repository edits are only redirected once Team mode is active.
- Updated Plan and Code Reviewers to report findings before ending with a final `Verdict: APPROVE`, `Verdict: REQUEST_CHANGES`, or `Verdict: BLOCKED` line, and updated `paseo_team_dispatch` return text so parallel dispatches in one turn are not cut short.

### Fixed

- Updated `detectReplyVerdict` and long-reply summary formatting to recognize trailing `Verdict:` lines and preserve the verdict block when reports exceed the inline limit.
- Improved `extractBlockingLines` to capture sectioned and heading-prefixed blocking findings (such as `## blocking:` / `### blocking:` / numbered bold items) while ignoring code fences and empty placeholders on `APPROVE` replies.

### 中文摘要

- 精简主控协议与各角色指引，移除特定场景的过度工程化规则，明确允许开发者、专家和审查员按需使用已安装的领域与项目 skills，同时保留角色分工与交接输出格式。
- 将子会话限制收窄为仅禁止调用 Paseo 编排/工作区管理工具，并将顶层提示词的“禁直接改文件”限定在 Team 模式激活后，避免影响普通对话。
- 审查员改为先给发现、末行输出 `Verdict: APPROVE / REQUEST_CHANGES / BLOCKED`，并优化 `paseo_team_dispatch` 返回提示以避免同轮并发派发被提前打断。
- 增强评审结论与阻断项提取：`detectReplyVerdict` 兼容末行 `Verdict:` 并在长回复截断时自动保留结论块；`extractBlockingLines` 支持分节式和标题前缀式阻断项并过滤代码块及空占位。

## [0.7.2] - 2026-12-16

### Changed

- The Coordinator guide now asks the Coordinator to include the required runbook path, scope and user authorization in the DevOps brief. DevOps is instructed to read the relevant docs, scripts and configuration before making changes and stay read-only if there is no established procedure and authorization is unclear.
- **Focus** is now **Instructions** and supports multiple lines up to 2,000 UTF-16 code units. Review your saved Focus entries when upgrading, as they now serve as role instructions. They cannot expand permissions or narrow the scope of independent review.

### Fixed

- The active Coordinator can use `paseo_team_answer` to answer pending questions from its team’s subagents in card order, avoiding failures caused by dynamic answer keys. The tool can also dismiss question cards but cannot approve tool permissions.

### 中文摘要

- 主控指引要求派单时注明必读的运维文档路径、操作范围和用户授权。运维部署角色在变更前自行查阅相关文档、脚本和配置。若无既定流程且授权不明确，则保持只读。
- 「关注点」（Focus）更名为「附加提示词」（Instructions），支持多行输入，上限为 2,000 个 UTF-16 代码单元。原有内容将沿用为角色指令，建议升级时检查。这些指令不能扩大权限或缩小独立审查范围。
- 当前主控可用 `paseo_team_answer` 按卡片中的问题顺序提交答案，避免动态键名导致的回答失败。该工具仅用于回答或关闭本团队子代理的待处理问题卡片，不能批准工具权限请求。

## [0.7.1] - 2026-12-15

For the first release in the official Paseo plugin store, we’re moving from internal preview version `7.1.0` to `0.7.1` in the pre-1.0 series.

### Changed

- `paseo_team_dispatch` now accepts Paseo’s optional `workspaceId` to dispatch a subagent to another active workspace in the same Paseo project or Git repository, including background workspaces. The team graph, report routing, session reuse checks and Coordinator handoffs preserve the subagent’s team and workspace.
- Added zero-turn conversation preset switching via `/paseo-team use <preset>` (alias `preset`, plus `default`/`reset` to follow the project or global default) and the **Switch preset** popover inside the composer **Team** menu, while persisting explicit `paseo_team_roster(preset=...)` overrides in conversation metadata across compactions and Fresh coordinator relays.
- Unified all LLM-facing prompts, role guides, kickoff headers, tool outputs and bridged summaries into pure English with an explicit rule to reply in the user's language, while keeping full English and Simplified Chinese UI, bilingual inline directive parsing and read-only support for legacy Chinese kickoff bubbles.
- Added an optional **DevOps** (`devops`) role across Schema 5 presets, dispatch, quota failover, the live team graph and Setup (with independent model/effort/mode/focus/backups, one-click reset, read-only-first operational guardrails and automatic fallback to the Developer model when unset).
- Tightened Coordinator protocol discipline with fresh-session boundaries across independent phases or coding-to-ops handoffs and explicit approval before long comparison or PGO builds.
- The Coordinator follows four levels of review based on risk. First-round assignments can include a quoted focus. Follow-ups preserve the new brief without repeating the initial review instructions.
- The full guide keeps its protocol before the variable roster and task constraints. Kickoff messages omit the repeated protocol.
- Member reports reassemble adjacent fragments of one message, can be grouped and may include a saved long report. Delivery uses the 0.17.3 SDK's agent provenance when available. Messages that cannot queue wait for the busy Coordinator's turn to end.
- Setup previews compatible models for missing seats and prefers provider diversity across authors, reviewers and backups. Risky manual changes ask for confirmation. Schema 5 supports optional focus and revision-checked saves.
- The team graph shows idle and recovery states without inferring review approval. Fresh requests can be retried after the server releases a pending request.
- Added English and Simplified Chinese listing materials, screenshots and an offline listing check. The READMEs describe provider data sharing, permissions and local report retention.

### 中文摘要

- `paseo_team_dispatch` 支持通过可选的 Paseo 原生 `workspaceId` 将子代理派到同一项目或同一 Git 主仓的其他活跃工作区（含后台工作区）。团队图、结果回传、会话复用校验和主控接棒均保留子代理的团队与工作区归属。
- 新增当前对话内零消息快捷切换预设：支持 `/paseo-team use <预设名>`（兼容 `preset` 别名及 `default`/`reset`/`默认` 恢复默认）与输入框上方「团队」胶囊菜单里的「切换预设」一键弹窗，并同步持久化主控口头调用 `paseo_team_roster(preset=...)` 时的预设覆盖，确保压缩重开与换新主控均稳定继承。
- 所有给模型看的提示词、角色指引、启动消息、工具返回与回传摘要统一为纯英文，并在协议开头明确要求始终按用户语言回复；界面、自然语言内联指令保持完整中英文双语，并兼容旧版中文启动气泡只读渲染。
- 全链路新增可选**运维部署**（`devops`）角色：Schema 5 兼容保存，未配置时不阻塞启动且自动沿用开发者模型与备用链并在独立会话注入只读优先、禁改源码的运维指引；配置页支持独立模型、推理档位、权限、关注点、备用模型与一键恢复跟随开发者，团队图支持运维部署节点展示。
- 在主控协议中补充跨独立阶段或转入压测/运维部署时新开会话的防膨胀纪律，以及耗时较长的对照编译/PGO 构建前先向用户确认的耗时边界。
- 主控按风险选择四档协作强度。首次派单可附加关注点，复审原样传递新简报。完整协议前缀保持稳定，启动消息省去重复协议。
- 回传会还原同一消息的相邻分片，支持合并报告和保存长回复。按 SDK 0.17.3 的来源标记发送，无法排队的消息等待主控结束当前回合。
- 配置页支持预览跨服务商推荐、确认高风险变更和校验保存版本。Schema 5 增加可选关注点。
- 团队图按会话状态显示空闲和恢复进度。换新主控请求在服务端解除待处理状态后可以重试。
- 补充中英文上架说明、截图和离线预检，说明服务商数据流向、权限与本地报告留存。

## [7.1.0] - 2026-12-02

Plugin-owned dispatch fencing, review convergence guardrails, and chronological DAG stage folding.

### Added

- **Plugin-owned `paseo_team_dispatch` tool**: routes all role creation and rework dispatches through the plugin with per-team locking, dynamic active-coordinator callback routing, and dispatch checks for superseded coordinators.
- **Entropy veto & JIT review adjudication anchor**: injects a concise risk-vs-fix-entropy anchor when the final reviewer of a round reports, empowering the Coordinator to downgrade rare multi-fault transient edge cases to `advice:` instead of stacking high-entropy state patches or mechanically looping into Expert rethinks.
- **Automatic historical stage folding & awaiting badge**: folds finished earlier stages into an expandable summary pill on deep (>5-layer) team trees while keeping immediate upstream context + live stages in view, and displays **Awaiting team** (`等待回传`) on an idle Coordinator while subagents run.

### Changed

- **Reviewer external-skill isolation & net-entropy Expert rethinks**: instructs Reviewers not to load external generic review templates that override team severity thresholds, prohibits re-dispatching `APPROVE`d R1 reviewers on localized R2 fixes, and requires Expert rethinks to ask the user rather than silently adding heavy state/protocol complexity.

### Fixed

- **Chronological wave grouping & reviewer slot numbering**: prevents reused `paseo-team.wave` identifiers from pulling later sequential waves backward across intermediate review/expert stages, honors explicit `paseo-team.slot` labels on single-reviewer layers, and resets review round titles per new development wave.

## [7.0.0] - 2026-11-28

Slim single-source-of-truth rewrite backed directly by Paseo's native agent tree, plus full UI redesign and per-role permission modes.

### Added

- **Composer Team mode toggle**: one-click `Users` toggle across New Workspace, draft chats, and existing chats.
- **Independent full-scope Reviewers & parallel Developers**: dynamically add/remove Code and Plan Reviewers with per-task count overrides, and split disjoint modules across parallel Developers sharing one model spec (`paseo-team.scope` / `paseo-team.wave`).
- **Cross-provider quota failover & session-preserving handoff**: per-role collapsible backup models (Coordinator, Developer, Expert, Reviewers), optional wait-for-reset auto-resume, in-flight subagent callback bridging, and read-only superseded tabs preserved in place without archiving.
- **Per-role permission mode configuration**: choose provider-specific permission modes (`auto`, `full-access`, `bypassPermissions`, etc.) alongside model and reasoning effort for every role in **Team → Setup**.
- **Running / History split views**: sidebar **Team** screen defaults to **Running** sessions (with a top horizontal switcher when multiple teams run) and lists idle sessions under **History** with click-to-expand inline DAGs.
- **Terminal DAG node & subagent completion badges**: finished subagents display **Done** (`已完成`), and completed rounds end with a clickable **Round complete** (`本轮已收口`) node linking straight back to the Coordinator chat.
- **Shared real-time daemon stream hub**: single reference-counted `agents.list({ subscribe: {} })` stream with reconnect snapshot replacement and conditional active-session reconciliation so team views and badges stay continuously live.
- **Compact kickoff timeline bubble** for `/paseo-team` messages and tiered offline + opt-in live Paseo E2E tests (`test:unit`, `test:integration`, `test:coverage`, `test:e2e`).

### Changed

- **Team session recognition and prompt boundaries**: Team hooks, graph views, badges and composer pills use session labels and metadata to identify teams. Prompts stay focused on multi-agent collaboration protocols (while allowing temporary `/tmp` verification scripts by Coordinator, Expert, and Reviewers without modifying repo source files).
- **Redesigned Team UI & pure localized labels**: unified tab/button naming to **Team** (`团队`), widened high-contrast DAG node cards, added a dedicated top toolbar with clear **Back to main chat** / **Setup** buttons, expanded **Complex tasks** permanently in setup, and removed mixed English/Chinese labels in Chinese UI.
- **Coordinator token & context discipline**: preserved Coordinator's architecture and root-cause role in `simple` mode while guiding parallel read-only lookups, avoiding redundant `get_agent_activity` / huge full `git diff` dumps, and avoiding legacy state paths.

### Removed

- Local `task.json` disk state machine (`server/task-store.ts`), custom quality gate (`server/quality-gate.ts`), passive turn observer (`server/turn-observer.ts`), workspace locks, and all custom subagent handoff tools.
- Dead helpers (`defaultStateRoot`, `formatRoleSpecShort`, unused `roleOverrides` / `GraphLayerSchema.subtitle`, obsolete `test:e2e:all` script).

## [6.0.0] - 2026-11-25

First public release as a native Paseo plugin.

### Added

- Team tasks started from any chat with `/paseo-team`, with this chat as the coordinator.
- Separate Developer, Code Reviewer and optional Expert and Plan Reviewer sessions, each with only the permissions its role needs.
- Cross review by two reviewers from opposing angles, limited to two rounds before the team asks you to decide.
- Quality gate with five checks, bound to a fingerprint of the current workspace contents.
- Credential-isolated CI runner that records results without command arguments.
- Setup screen to choose provider, model and reasoning effort per role, with saved presets.
- Live team graph for each chat, and a history view with every review round and its findings.
- English and Chinese UI that follows the Paseo app language.

[0.7.6]: https://github.com/OliverWalker1122/paseo-team/compare/v0.7.5...v0.7.6
[0.7.5]: https://github.com/OliverWalker1122/paseo-team/compare/v0.7.4...v0.7.5
[0.7.4]: https://github.com/OliverWalker1122/paseo-team/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/OliverWalker1122/paseo-team/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/OliverWalker1122/paseo-team/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/OliverWalker1122/paseo-team/compare/v7.1.0...v0.7.1
[7.1.0]: https://github.com/OliverWalker1122/paseo-team/compare/eb031eb...v7.1.0
[7.0.0]: https://github.com/OliverWalker1122/paseo-team/commits/eb031eb
[6.0.0]: https://github.com/OliverWalker1122/paseo-team/releases/tag/v6.0.0
