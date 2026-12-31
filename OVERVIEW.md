Paseo Team lets the current chat coordinate work across separate sessions. You can choose models by role, request plan and code reviews across providers and track progress in the team graph.

The coordinator sets the scope and weighs the findings. A developer edits files and runs checks. An expert can investigate design questions. An optional DevOps session handles remote inspections, logs, containers and authorized deployments. It uses the developer's model when unset. The interface supports English and Simplified Chinese.

## Requirements

Use the host that owns the workspace. Native Windows, macOS, Linux and WSL use the same plugin. Windows and WSL daemons keep separate settings by default.

Use a plugin-enabled Paseo host running 0.17.3 or later. Connect at least one provider and check access to each selected model. Connect multiple providers for cross-provider reviews and handoffs. Sessions, retries, handoffs and auto-compaction can incur charges. The client uses Paseo's interface components. Coverage of operating systems and provider combinations is incomplete.

## Start a task

1. Open **Team → Setup**. Choose a preset and select **Preview suggestions**. Review the proposed models for empty seats, then choose **Apply suggestions**. Pick any remaining models manually. The coordinator uses the current chat's model. You can choose **Speed** separately for members and backups. Fast may use more quota or cost more.
2. Turn on **Team mode** in the composer or send a goal in an idle chat, such as `/paseo-team Fix CSV export for multiline fields and add a regression test with review`.
3. Open **Team** above the composer to see who is running, waiting for permission or idle, or choose **Switch preset** (or run `/paseo-team use <preset>`) to change presets for this chat without sending an extra turn. Open the relevant chat to read the verdict and test results. An idle session can still have unresolved findings.

## Choose how much review to request

The coordinator chooses a review level based on risk. You can request a specific number of reviewers. In **Team → Setup**, drag code reviewers or separately configured plan reviewers to change their order. Each role can have multiline **Instructions**.

The blind review protocol asks the coordinator to leave suspected issues and expected conclusions out of both rounds of plan and code review. Each reviewer independently checks the full assignment in the first round. Follow-up reviews check accepted blockers and new defects in the revision.

Suggestions favor reviewers from different providers than the authors and try to keep primary models separate from their backups. Check permissions for every model. If a quota runs out, you can configure switching or waiting for reset. **Start fresh coordinator** requests a checklist before opening a new chat. The checklist may omit details. Check the old chat and team graph before retrying.

## Manage context

Set a threshold under **Auto-compact context** or turn it off. The default is 300,000 tokens on Antigravity only. You can extend it to all providers with `/compact`. Single and parallel results warn the coordinator when a member reports at least 65% context usage.

## Permissions and data

The plugin reads session activity, timelines, model catalogs and usage. It can create sessions, send messages and approve team dispatch and selected queries automatically. Members share the coordinator's workspace by default. The coordinator can use `workspaceId` to start a member session in another active workspace of the same project or Git repository. Role instructions do not restrict filesystem access. Choose the least privilege available and check inherited permissions after a handoff.

With auto-compact enabled, the plugin can send `/compact` to an idle coordinator. After detecting compaction, it can reload the idle coordinator session, append a compaction notice card to the timeline and refresh team context through the system prompt or a subsequent report. Turning off auto-compact still allows reloads, notices and context refreshes after manual or provider-initiated compaction.

Paseo may send prompts, code, tool results, reports and handoff context to selected providers, including backups. Redaction can miss secrets. The host stores settings, pending deliveries and long reports in its Paseo Team configuration directory. On load the queue skips items older than 24 hours. Saving a report triggers an attempt to remove reports older than seven days. Files can persist longer. Paseo history and provider retention policies apply separately.
