# Paseo Team

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml/badge.svg)](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml)
[![Coverage](./.github/badges/coverage.svg)](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](./package.json)
[![Paseo](https://img.shields.io/badge/paseo-%3E%3D0.17.3-informational)](https://paseo.sh)

A lightweight [Paseo](https://paseo.sh) plugin for role-separated multi-agent coding: configure models, reasoning effort, permission modes, and cross-provider backup models per role once, toggle **Team mode** in any composer (including New Workspace), and inspect the live agent DAG powered directly by Paseo's native sessions.

## Why

When one agent writes code and judges its own work, it often misses its own blind spots. At the same time, heavy plugin-side state machines drift out of sync with the host app. Paseo Team keeps things minimal and reliable:

- **Single source of truth**: Paseo's live agent tree is the only state. There is no local `task.json` state machine, no stale workspace lock, and no regex parsing of model replies.
- **Native Paseo orchestration**: Your open chat acts as Coordinator and dispatches Developer and Reviewers strictly through Paseo's native `create_agent` / `send_agent_prompt` callbacks.
- **Per-role model, permission & backup setup**: Configure provider, model, reasoning effort, permission mode (`auto`, `full-access`, `bypassPermissions`, etc.), and collapsible cross-provider **Backup** models per role once in **Team → Setup**.

## Features

- **Composer Team toggle everywhere**: Click the **Users** (`Team mode`) toggle in the composer toolbar on **New Workspace**, **draft chats**, or **existing chats** — or run `/paseo-team <goal>` directly.
- **Clear role separation & evidence-backed verification**:
  - **Coordinator** owns contracts (`What`), wave slicing, dispatch, and adjudication without editing repository product code or micromanaging line-by-line implementation (`How`).
  - **Developer** is the only role that edits repository source files, choosing the cleanest implementation against full source context. Supports both **parallel Developers** across disjoint module file allowlists (`paseo-team.scope` / `paseo-team.wave`) and **sequential small waves** when multiple features touch coupled files.
  - **On-demand Expert** isolates deep source reading and architecture contract design for cross-module changes or unclear root causes (and can be explicitly triggered or skipped per prompt), and automatically steps in if a review fails to converge after 2 rounds.
  - **Unlimited independent full-scope Code & Plan Reviewers**: add as many reviewers as you want in **Team → Setup**; reviewers enforce clear `blocking:` vs `advice:` severity boundaries and lock Round 2 to verifying R1 blocker fixes and regressions. If real blockers still remain after 2 rounds, **Expert** automatically performs a one-time structural rethink (reconfirming requirements → feature trade-offs → abstraction & layering → architectural refactor), applying internal abstraction/refactoring upgrades automatically without pushing architectural guesswork onto you. Ordinary tasks default to the first 2 reviewers while complex/high-risk tasks (or explicit `all reviewers`) escalate to all configured reviewers.
- **Cross-provider quota protection & session-preserving handoff**:
  - Configure a shared 5h / usage-limit policy (**Switch to backup model**, **Wait for quota reset and continue**, **Switch first, wait if all exhausted**, or **Off**) plus per-role cross-provider **Backup** chains.
  - When the Coordinator hands off to a backup tab in the same workspace, existing Developer and Reviewer sessions are preserved intact, in-flight callbacks are automatically bridged to the new Coordinator, and superseded tabs remain visible in place (never archived) in read-only mode.
  - Note: if you enable **Wait for quota reset**, avoid running another auto-resume watchdog plugin simultaneously on Team sessions to prevent duplicate continuation prompts.
- **Your workspace, your Git history**: Subagents inherit your open Paseo workspace (local checkout or Paseo worktree) without hidden `.worktrees`, unsolicited branch switches, commits, merges, or pushes.
- **Live Team DAG & Running/History views**:
  - Real-time updates stream directly from Paseo daemon (`agents.list({ subscribe: {} })` + active-session reconciliation), strictly scoped to Team sessions (never hijacking ordinary non-team chats or other Paseo skills).
  - Shows high-contrast role cards, parallel Developer waves (`Development · N parallel`), handoff chains, subagent **Done** status, recovery banners, and a terminal **Round complete** card linking back to the main chat.
- **English and Chinese**: UI follows the Paseo app language with clean localized role labels; agent instructions follow the language of your prompt.

## Requirements

- Paseo 0.17.3 or later
- At least one connected agent provider, such as Claude, Codex, Antigravity or Pi
- Node.js 22.18 or later (for plugin development only)

## Installation

Install from GitHub:

```bash
paseo plugin add git:OliverWalker1122/paseo-team
```

Or install from a local clone:

```bash
git clone https://github.com/OliverWalker1122/paseo-team.git
cd paseo-team
npm ci
paseo plugin add "$(pwd)"
```

After editing a local clone, run `paseo plugin reload paseo-team`.

## Usage

1. Open **Team → Setup** in the Paseo sidebar and pick a model, reasoning effort, and permission mode for each role (add more Code/Plan Reviewers or expand **Backup** on any role as needed).
2. Start a team session in either way:
   - On **New Workspace** or a **draft chat**: turn on the **Team mode** (`Users`) toggle in the composer toolbar and send your task directly.
   - In an **existing chat**: run `/paseo-team <task goal>` (or click the **Team mode** toggle).
3. Click the **Team** pill above the composer to inspect the live DAG, switch the Coordinator to a backup model, or jump between subagents and your main chat.

### Commands

| Command                                | What it does                                           |
| -------------------------------------- | ------------------------------------------------------ |
| `/paseo-team <task goal>`              | Starts a team workflow with this chat as coordinator   |
| `/paseo-team setup`                    | Opens role model, permission, backup, and preset setup |
| `/paseo-team status`                   | Opens the workspace live **Team** view                 |
| `/paseo-team handoff [provider/model]` | Manually hands off the Coordinator to a backup tab     |

### Optional phrases in the goal

| Phrase                  | Effect                                                        |
| ----------------------- | ------------------------------------------------------------- |
| `with review`           | Require code review                                           |
| `plan review`           | Require plan review before implementation                     |
| `no review`             | Skip review for this request                                  |
| `use 2 reviewers`       | Dispatch the first 2 configured code reviewers for this round |
| `all reviewers`         | Dispatch all configured code reviewers                        |
| `2 plan reviewers`      | Dispatch the first 2 configured plan reviewers                |
| `2 parallel developers` | Split disjoint modules across 2 parallel Developers           |
| `single developer`      | Force a single Developer session                              |
| `use expert`            | Dispatch Expert first to draft the architecture contract      |
| `no expert`             | Skip up-front Expert planning and dispatch Developer directly |
| `use preset <name>`     | Use a preset other than the default                           |

Chinese equivalents are supported too; see [README.zh-CN.md](./README.zh-CN.md).

## Architecture

```mermaid
flowchart LR
  C["Coordinator (current chat / backup chain)"] --> E["Expert (optional / complex tasks)"]
  E --> P["Plan Reviewers (N independent full-scope)"]
  C --> D1["Developer #1 (module A)"]
  C --> D2["Developer #2 (module B, parallel)"]
  P --> D1
  P --> D2
  D1 --> R1["Code Reviewer #1 (full-scope)"]
  D2 --> R2["Code Reviewer #2..N (full-scope)"]
  R1 --> S["Round complete (return to Coordinator)"]
  R2 --> S
```

- **Focused server hooks**:
  - `agent.open.before`: injects concise role guides for Team subagents (verified via `paseo-team.role` label or Team-enabled parent, zero custom tools), injects the resolved role roster + team protocol directly on Turn 1 when Team mode is enabled, marks superseded handoff tabs read-only, and attaches a read-only `paseo_team_roster` fallback tool on regular chats.
  - `agent.permission.before`: auto-allows read-only `paseo_team_roster` and native Paseo orchestration calls on active Team coordinators, and denies tool permissions on superseded handoff tabs to prevent split-brain.
  - `agent.turn.before` / `agent.turn.after` / `agent.close.after` / `agent.archive.after`: tracks Team-only cross-provider quota handoffs, serialized per-tree failover, in-flight subagent callback bridging, and optional fail-closed wait-for-reset recovery.
- **Shared real-time stream hub**: one reference-counted daemon `agents.list({ subscribe: {} })` stream per server instance feeds all open **Team** tabs, the **Running / History** screen, and workspace row badges, with reconnect snapshot replacement and conditional active-session reconciliation.

## Configuration

Settings are saved to `~/.config/paseo-team/config.json` (or `$XDG_CONFIG_HOME/paseo-team/config.json`) in schema v5:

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

When `mode` is omitted for a role, Paseo Team automatically picks the provider's recommended non-interactive mode (`auto-review` → `auto` → `acceptEdits` for Developer → provider default).

### Coordinator handoff on Paseo 0.18.2

Preventing a superseded coordinator from restarting requires the matching [daemon patch](patches/paseo-server-0.18.2.patch) and this plugin version. From the root of the daemon's `@getpaseo/server` 0.18.2 package, run the following during maintenance, then restart the daemon with the updated plugin. Reinstalling the server package replaces the patched files.

```sh
git apply --check /path/to/paseo-team/patches/paseo-server-0.18.2.patch
git apply /path/to/paseo-team/patches/paseo-server-0.18.2.patch
```

The plugin prepares the successor with no initial prompt. The daemon stops the old coordinator's active turn and rejects later turns and native tool calls using its existing handoff metadata. The successor starts once the daemon acknowledges retirement.

## Security and privacy

- Everything stays local on your machine. The plugin has no telemetry and makes no external network calls.
- Before sending any cross-provider handoff context, Paseo Team automatically redacts common secret patterns (private keys, Bearer/Authorization headers, API keys, and credential assignments).
- Provider-level and repository-level security rules stay in your own global provider instructions and repo policies rather than being duplicated in plugin prompts.

To report a vulnerability, see [SECURITY.md](./SECURITY.md).

## Development

```bash
npm ci
npm run ci               # format check, Markdown lint, typecheck, plugin audit, L1 + L2 tests
npm run test:unit        # L1: unit, prompt, failover, handler & client UI tests (offline, <1s)
npm run test:integration # L2: server hooks, RPCs & live stream subscription tests (offline, <1s)
npm run test:coverage    # L1 + L2 with Node native coverage report and 80% line gate
npm run coverage:badge   # regenerate .github/badges/coverage.svg
npm run test:e2e         # L3: live Paseo daemon E2E smoke test (opt-in)
npm run format           # apply Prettier
```

Client code must stay cross-platform (React Native primitives + `@getpaseo/plugin/client/ui` only, no DOM or `node:` imports). `npm run check:plugin` enforces this.

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](./CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) first.

## License

[MIT](./LICENSE) © OliverWalker1122
