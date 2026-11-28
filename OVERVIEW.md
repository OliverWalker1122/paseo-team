Role-separated multi-agent collaboration for Paseo with per-role model, effort, permission, and cross-provider backup setup, parallel Developers, unlimited independent full-scope Reviewers, a composer Team toggle across New Workspace and open chats, and a real-time agent DAG powered directly by Paseo's native sessions (English and Chinese).

## Highlights

- **Flexible Role & Backup Setup**: Configure `Developer`, optional `Expert`, and as many independent `Code Reviewer` / `Plan Reviewer` slots as you want, with collapsible cross-provider **Backup** chains under Coordinator and every role.
- **One-Click Team Toggle Everywhere**: Enable the Team toggle right in the composer toolbar on New Workspace, draft chats, and existing chats, or run `/paseo-team <goal>` directly.
- **Parallel Developers & Independent Full-Scope Review**: Split disjoint modules across parallel Developers with one Developer model spec, and run independent full-scope reviews (defaulting to the first 2 reviewers for ordinary tasks and escalating to all configured reviewers on complex/high-risk tasks or explicit `all reviewers`) with per-task count overrides and a 2-round cap that triggers a one-time escalating rethink (requirements → feature trade-offs → abstraction & layering → architectural refactor) instead of more patching.
- **Cross-Provider Quota Protection**: Automatically switch Coordinator or subagents to cross-provider backups (or wait for quota reset and continue) while preserving existing Developer and Reviewer sessions, bridging in-flight callbacks, and leaving superseded tabs visible in place without archiving.
- **Single Source of Truth**: Zero local task state machine, zero stale locks, and strict isolation from non-team chats. Your chat coordinates via Paseo's native `create_agent` and `send_agent_prompt` callbacks while the **Team** view streams live updates directly from Paseo daemon.
- **Native Workspace Integration**: Subagents work directly in your chosen Paseo Workspace (project folder or Paseo-managed worktree) without hidden worktrees or unsolicited commits, merges, or pushes.
- **Follows the Paseo App Language**: Pure Chinese UI when Paseo is set to Chinese, English otherwise; subagent instructions follow the language of your task.

## Quick Start

1. Click **Team** in the sidebar (or run `/paseo-team setup`) and pick a model, effort, permission mode, and optional cross-provider backup models for each role.
2. Turn on the **Team mode** icon in any composer (including New Workspace) and send your goal, or run `/paseo-team <your task goal>` in an open chat.
3. Click the **Team** composer pill to watch live parallel waves, hand off the coordinator if needed, and jump between subagents and your main chat.
