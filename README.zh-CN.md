# Paseo Team

[English](./README.md) | 简体中文

[![CI](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml/badge.svg)](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml)
[![Coverage](./.github/badges/coverage.svg)](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](./package.json)
[![Paseo](https://img.shields.io/badge/paseo-%3E%3D0.17.3-informational)](https://paseo.sh)

一个轻量级的 [Paseo](https://paseo.sh) 角色分离多 Agent 协作插件：一次配好各角色模型、推理强度、权限模式与跨 Provider 备用模型，在任意输入框（含「新建 workspace」）一键点亮**团队模式**，直接基于 Paseo 原生会话树查看实时团队 DAG 视图。

## 设计理念

同一个 Agent 既写代码又自审，容易对自身盲点放行；而维护一套复杂的私有磁盘状态机，又容易和宿主状态漂移冲突。Paseo Team 坚持极简单一真源：

- **单一真源**：直接以 Paseo 实时会话树作为唯一状态来源，彻底去掉私有 `task.json` 状态机、本地锁和回复正则解析。
- **纯原生 Paseo 协作**：当前对话直接作为主控，通过 Paseo 原生 `create_agent` / `send_agent_prompt` 派发开发者与审查员并接收异步回调，零自定义交接工具。
- **按角色配置模型、权限与备用链**：在 **团队 → 配置** 里按角色选好提供商、模型、推理强度、权限模式与可折叠的跨 Provider **备用**模型链，修改自动保存。

## 功能

- **全场景输入框「团队模式」开关**：在 **新建 workspace**、**草稿对话** 和 **已有对话** 的底部工具栏都提供双人图标开关，点亮后直接发需求即可；也支持 `/paseo-team <任务目标>`。
- **清晰角色分离与实证验证边界**：
  - **主控**：负责对齐需求、切分波次、定义目标与验收契约（`What`）、派发与证据裁决，不直接修改仓库业务代码，也不越俎代庖微操具体编码实现（`How`）。
  - **开发者**：唯一修改仓库源码的角色，基于全量源码自主选择最简洁正交的实现。一套开发者模型同时支持**多路并行开发**（按不重叠文件白名单拆分子模块，`paseo-team.scope` / `paseo-team.wave`）与**串行小波次推进**（同文件多需求拆成小波次逐波收口）。
  - **按需专家（`Expert`）**：在跨模块架构重构、核心存储/接口契约变更或疑难根因任务中自动按需启用（也支持提示词显式指定「用专家」或「不用专家」），隔离重度源码调研上下文并输出清晰架构契约。
  - **无限扩展的独立全量代码 / 方案审查员**：在 **团队 → 配置** 中按需增删审查员；明确区分真实缺陷 `blocking:` 与非阻塞 `advice:`，并将第 2 轮复审锁定在核验首轮阻塞项修复与新回归上。若两轮仍未收敛，自动唤醒 **Expert** 按“确认需求 → 功能取舍 → 抽象分层 → 重构架构”做一次结构性升维破局（内部抽象分层与局部重构自动推进闭环，无需人工替想架构）；常规任务默认派发前 2 位审查员，复杂/高风险任务或「全员评审」时追加全部审查员。
- **跨 Provider 限额兜底与保活接力**：
  - 支持统一配置 5h / 配额限额策略（**自动切换备用模型**、**等待重置自动续跑**、**优先切备用全耗尽再等重置**、或**关闭**），并在主控、开发者、专家及每位审查员下展开配置跨 Provider **备用**模型。
  - 主控切换备用模型时，在同工作区新建接力主控标签页，**保留原有 Developer 与 Reviewer 会话不重建**，自动把在途子会话的完成结果桥接给新主控，旧会话保留在原位不归档并进入只读防脑裂保护。
  - 提示：启用「等待重置自动续跑」时，请避免同时开启其他自动续跑类插件监听同一团队会话，以免重复发送继续指令。
- **你的工作区，你来掌控 Git**：子会话直接继承你当前打开的 Paseo 工作区（本地目录或 Paseo worktree），不建隐藏 `.worktrees`，不擅自切分支、`git commit`、`git merge` 或 `git push`。
- **严格隔离非团队会话的实时团队视图**：
  - 服务端通过单条共享的 Paseo daemon 实时订阅流（`agents.list({ subscribe: {} })` + 运行中对账兜底）推送变更，**只追踪真正的团队会话**，绝不误劫持普通对话或其他 Paseo 技能的子会话。
  - 卡片展示清晰角色名、并行开发波次、接力交接链、恢复横幅与「本轮已收口」终结节点，支持一键跳转任意会话。
- **纯中文与英文双语**：中文界面统一使用纯中文角色名，Agent 指引自动跟随你的需求语言。

## 环境要求

- Paseo 0.17.3 或更高版本
- 至少连接一个 Agent 提供商（如 Claude、Codex、Antigravity 或 Pi）
- Node.js 22.18 或更高版本（仅开发插件时需要）

## 安装

从 GitHub 安装：

```bash
paseo plugin add git:OliverWalker1122/paseo-team
```

或从本地克隆安装：

```bash
git clone https://github.com/OliverWalker1122/paseo-team.git
cd paseo-team
npm ci
paseo plugin add "$(pwd)"
```

修改本地代码后运行 `paseo plugin reload paseo-team` 即可生效。

## 使用

1. 在 Paseo 侧边栏打开 **团队 → 配置**，为各角色选择模型、推理强度与权限模式（可随时点 `+ 添加审查员` 或展开任意角色右侧的 `备用` 配置跨 Provider 备用模型）。
2. 任选以下方式启动团队协作：
   - **新建 workspace / 草稿对话**：点亮输入框底部的双人「团队模式」图标，直接输入需求发送。
   - **已有对话**：输入 `/paseo-team <任务目标>`，或点击底部「团队模式」图标自动补全前缀。
3. 点击输入框上方的 **团队** 胶囊打开实时团队视图，查看并行波次、手动切换主控模型或一键跳转任意子会话。

### 命令

| 命令                                   | 作用                                     |
| -------------------------------------- | ---------------------------------------- |
| `/paseo-team <任务目标>`               | 以当前对话为主控启动团队协作             |
| `/paseo-team setup`                    | 打开角色模型、权限、备用模型与预设配置   |
| `/paseo-team status`                   | 打开当前工作区的实时团队视图             |
| `/paseo-team handoff [provider/model]` | 手动将主控交接至备用模型（保留原班成员） |

### 可选内联短语

| 短语                                 | 效果                            |
| ------------------------------------ | ------------------------------- |
| `需要审查` / `开启审查` / `必须审查` | 明确要求开启代码审查            |
| `方案审查`                           | 写代码前先进行方案评审          |
| `不要审查` / `跳过审查` / `免审`     | 本次跳过审查                    |
| `用 2 个评审` / `只要 3 个审查`      | 本轮启用前 N 位已配置的代码审查 |
| `全员评审` / `用全部评审`            | 本轮启用全部已配置的代码审查    |
| `用 2 个方案评审` / `全部方案评审`   | 指定本轮方案审查人数            |
| `2 路并行开发` / `并行开发`          | 按不重叠模块拆分多路并行开发    |
| `单开发` / `不要并行开发`            | 强制单 Developer 会话           |
| `用专家` / `先出方案`                | 编码前先派独立专家输出架构契约  |
| `不用专家` / `直接开发`              | 跳过事前专家阶段直接派开发者    |
| `用 <名称> 预设`                     | 临时使用指定预设                |

英文短语同样支持，见 [README.md](./README.md)。

## 架构说明

```mermaid
flowchart LR
  C["主控（当前对话 / 备用接力链）"] --> E["专家（可选 / 复杂任务）"]
  E --> P["方案审查员（N 位独立全量）"]
  C --> D1["开发者 #1（模块 A）"]
  C --> D2["开发者 #2（模块 B，并行）"]
  P --> D1
  P --> D2
  D1 --> R1["代码审查 #1（全量）"]
  D2 --> R2["代码审查 #2..N（全量）"]
  R1 --> S["本轮已收口（交回主控）"]
  R2 --> S
```

- **职责清晰的服务端 Hook**：
  - `agent.open.before`：为团队子会话（经 `paseo-team.role` 标签或团队父会话校验）注入对应角色精简指引（零自定义工具）；团队模式对话首轮直接注入完整角色参数表与协作协议；已交接旧会话进入只读提示；普通对话仅附带只读 `paseo_team_roster` 兜底工具。
  - `agent.permission.before`：为活跃团队主控自动放行只读 `paseo_team_roster` 与 Paseo 原生编排工具调用，并拒绝已交接旧会话的工具授权以防止脑裂。
  - `agent.turn.before` / `agent.turn.after` / `agent.close.after` / `agent.archive.after`：仅针对团队会话执行按树串行化的跨 Provider 限额交接、在途子会话回调桥接与可选的等待重置续跑。
- **共享实时订阅中心**：服务端维护单条引用计数的 daemon `agents.list({ subscribe: {} })` 长连接，实时驱动所有「团队」面板、运行中/历史页与工作区角标，支持断线重连全量快照覆盖和运行中低频对账兜底。

## 配置

配置保存在 `~/.config/paseo-team/config.json`（或 `$XDG_CONFIG_HOME/paseo-team/config.json`），使用 schema v5：

```json
{
  "schemaVersion": 5,
  "default": "Standard",
  "teams": {
    "Standard": {
      "developer": {
        "model": "codex/gpt-5.4",
        "thinking": "high",
        "mode": "full-access",
        "fallbacks": [{ "model": "claude/claude-sonnet-4-5" }]
      },
      "expert": {
        "model": "claude/claude-opus-4-5",
        "thinking": "high"
      },
      "codeReviewers": [
        { "model": "claude/claude-opus-4-5", "thinking": "high" },
        { "model": "codex/gpt-5.4", "thinking": "high" }
      ],
      "separatePlanReviewers": false,
      "planReviewers": []
    }
  },
  "projects": {},
  "coordinatorFailover": {
    "strategy": "handoff",
    "fallbacks": [{ "model": "codex/gpt-5.4", "thinking": "high" }],
    "maxHandoffs": 3,
    "triggerOnOverload": false
  }
}
```

某角色省略 `mode` 时，会自动按提供商推荐模式回退（`auto-review` → `auto` → 开发者用 `acceptEdits` → 提供商默认模式）。

### Paseo 0.18.2 的主控交接

防止旧主控重新工作需要同时使用本版插件和对应的 [daemon 补丁](patches/paseo-server-0.18.2.patch)。在维护窗口进入 daemon 实际使用的 `@getpaseo/server` 0.18.2 包目录，执行以下命令，再用更新后的插件重启 daemon。重新安装 server 包会覆盖补丁。

```sh
git apply --check /path/to/paseo-team/patches/paseo-server-0.18.2.patch
git apply /path/to/paseo-team/patches/paseo-server-0.18.2.patch
```

插件先创建待命的新主控。daemon 根据已有的交接标记中断旧主控的当前轮次，拒绝后续唤醒和原生工具调用。插件收到 daemon 的交接确认后才启动新主控。

## 安全与隐私

- 所有配置与状态完全留在本地，无遥测，插件自身不发起任何外部网络请求。
- 跨 Provider 交接上下文发送前，插件自动脱敏常见凭据模式（私钥、Bearer/Authorization 头、API Key 与密钥赋值）。
- 各模型提供商与仓库级的安全/凭据规范由你自身的全局规则与项目规范管理，插件不在提示词中越界重复或硬编码特定项目规则。

报告安全漏洞请见 [SECURITY.md](./SECURITY.md)。

## 开发

```bash
npm ci
npm run ci               # 格式检查、Markdown 检查、类型检查、插件审计、L1 + L2 测试
npm run test:unit        # L1：配置、提示词、兜底、处理器与前端 UI 单元测试（离线，<1s）
npm run test:integration # L2：服务端 Hook、RPC 与实时订阅集成测试（离线，<1s）
npm run test:coverage    # L1 + L2 覆盖率报告与 80% 行覆盖率门槛
npm run coverage:badge   # 更新覆盖率徽章
npm run test:e2e         # L3：真实 Paseo 实跑验收（按需手动触发）
npm run format           # Prettier 格式化
```

客户端代码必须保持跨平台（仅用 React Native 基础组件与 `@getpaseo/plugin/client/ui`，禁用 DOM 与 `node:` 模块），`npm run check:plugin` 会自动审计。

## 参与贡献

欢迎提交 Issue 和 Pull Request，请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与[行为准则](./CODE_OF_CONDUCT.md)。

## 许可证

[MIT](./LICENSE) © OliverWalker1122
