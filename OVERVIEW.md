Turn your Paseo chat into a role-separated AI engineering team (Coordinator, Developer, DevOps, Expert, and independent cross-provider Reviewers) with structured review gates and live session tracking.

Solves self-review blind spots, single-thread context bloat on long tasks, and mid-task stalls when one model hits its usage limit.

A Developer edits files and runs checks. An optional DevOps session handles remote inspection, logs, containers and authorized deployments without modifying product source code (falling back to the Developer model when unset). An Expert can investigate a design problem, while Plan Reviewers and Code Reviewers examine the proposal and the implementation independently. The Coordinator sets the scope, assigns work and weighs the findings. Internal model prompts are unified in pure English while the Coordinator replies in your language, and the UI stays bilingual in English and Simplified Chinese.

## Start a task

1. Open **Team → Setup**. Choose a preset and select **Preview suggestions**. Review the proposed models for empty seats, then choose **Apply suggestions**. Pick any remaining models manually. The Coordinator uses the current chat's model.
2. Turn on **Team mode** in the composer or send a goal in an idle chat, such as `/paseo-team Fix CSV export for multiline fields and add a regression test with review`.
3. Open **Team** above the composer to see who is running, waiting for permission or idle, or choose **Switch preset** (or run `/paseo-team use <preset>`) to change presets for this chat without sending an extra turn. Open the relevant chat to read the verdict and test results. An idle session can still have unresolved findings.

## Requirements

Use a plugin-enabled Paseo host running 0.17.3 or later. Connect at least one provider and check access to each selected model. Cross-provider reviews and backups require multiple providers. Sessions, retries and handoffs can incur charges. The client uses Paseo's interface components. Coverage of operating systems and provider combinations is incomplete.

## Choose how much review to request

The Coordinator follows four risk levels, from single Developer or DevOps execution to a single review, a review with a second opinion when needed, or expert planning with parallel reviews. You can request a specific number of reviewers. Each first-round reviewer covers the whole assignment. Optional per-role **Instructions** add multiline guidance while preserving core role duties and review scope. Follow-up reviews target accepted blockers and regressions.

Suggestions favor reviewers from different providers than the authors and try to keep primary models separate from their backups. Check permissions for every model. If a quota runs out, you can configure switching or waiting for reset. **Start fresh coordinator** requests a checklist before opening a new chat. The checklist may omit details. Check the old chat and team graph before retrying.

## Permissions and data

The plugin reads session activity, timelines, model catalogs and usage. It can create sessions, send messages and approve team dispatch and selected queries automatically. Members share the Coordinator's workspace by default. The Coordinator can use `workspaceId` to start a member session in another active workspace of the same project or Git repository. Role instructions do not restrict filesystem access. Choose the least privilege available and check inherited permissions after a handoff.

Paseo may send prompts, code, tool results, reports and handoff context to selected providers, including backups. Redaction can miss secrets. The host stores settings, pending deliveries and long reports in its Paseo Team configuration directory. On load the queue skips items older than 24 hours. Saving a report triggers an attempt to remove reports older than seven days. Files can persist longer. Paseo history and provider retention policies apply separately.
