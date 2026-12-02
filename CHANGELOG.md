# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [7.1.0] - 2026-12-02

Plugin-owned dispatch fencing, review convergence guardrails, and chronological DAG stage folding.

### Added

- **Split-brain-safe `paseo_team_dispatch` tool**: routes all role creation and rework dispatches through the plugin with per-team locking, dynamic active-coordinator callback routing, and hard fencing for superseded coordinators.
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
- **Unlimited independent full-scope Reviewers & parallel Developers**: dynamically add/remove Code and Plan Reviewers with per-task count overrides, and split disjoint modules across parallel Developers sharing one model spec (`paseo-team.scope` / `paseo-team.wave`).
- **Cross-provider quota failover & session-preserving handoff**: per-role collapsible backup models (Coordinator, Developer, Expert, Reviewers), optional wait-for-reset auto-resume, in-flight subagent callback bridging, and read-only superseded tabs preserved in place without archiving.
- **Per-role permission mode configuration**: choose provider-specific permission modes (`auto`, `full-access`, `bypassPermissions`, etc.) alongside model and reasoning effort for every role in **Team → Setup**.
- **Running / History split views**: sidebar **Team** screen defaults to **Running** sessions (with a top horizontal switcher when multiple teams run) and lists idle sessions under **History** with click-to-expand inline DAGs.
- **Terminal DAG node & subagent completion badges**: finished subagents display **Done** (`已完成`), and completed rounds end with a clickable **Round complete** (`本轮已收口`) node linking straight back to the Coordinator chat.
- **Shared real-time daemon stream hub**: single reference-counted `agents.list({ subscribe: {} })` stream with reconnect snapshot replacement and conditional active-session reconciliation so team views and badges stay continuously live.
- **Compact kickoff timeline bubble** for `/paseo-team` messages and tiered offline + opt-in live Paseo E2E tests (`test:unit`, `test:integration`, `test:coverage`, `test:e2e`).

### Changed

- **Strict Team session isolation & clean prompt boundaries**: Team hooks, graph views, badges, and composer pills scope strictly to Team sessions without touching non-team chats or independent Paseo skills; prompts stay focused on multi-agent collaboration protocols (while allowing temporary `/tmp` verification scripts by Coordinator, Expert, and Reviewers without modifying repo source files).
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

[7.1.0]: https://github.com/OliverWalker1122/paseo-team/compare/2b31323...v7.1.0
[7.0.0]: https://github.com/OliverWalker1122/paseo-team/commits/2b31323
[6.0.0]: https://github.com/OliverWalker1122/paseo-team/releases/tag/v6.0.0
