# Paseo Team

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml/badge.svg)](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml)
[![Coverage](./.github/badges/coverage.svg)](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](./package.json)
[![Paseo](https://img.shields.io/badge/paseo-%3E%3D0.17.3-informational)](https://paseo.sh)

Paseo Team lets your [Paseo](https://paseo.sh) chat coordinate work across separate sessions. Choose models by role, request independent reviews across providers and track progress in the team graph.

## Get started

Use a plugin-enabled Paseo host running 0.17.3 or later. Connect at least one provider, check model access and review the permissions you grant. Multiple sessions, retries and handoffs can cost money. Cross-provider review and recovery require multiple providers. We have not tested every platform and provider combination.

The same plugin runs on native Windows, macOS, Linux and WSL. WSL is optional on Windows. If Windows and WSL each run a Paseo daemon, choose the host that owns the project in **Settings → Plugins**. Enable plugins and enter `git:OliverWalker1122/paseo-team` as the plugin source. Each host manages its own plugins.

You can also run these commands in PowerShell or a terminal on the target host. The Git source requires Git and access to GitHub on that host.

```text
paseo plugin add git:OliverWalker1122/paseo-team
paseo plugin ls paseo-team
```

Look for `running`. For `disabled`, check both the host and plugin switches. For load failures, check the plugin logs on the same host. If the download times out, you can clone the repository yourself and use the absolute path of the checkout on that host as the plugin source. Keep the directory in place because Paseo uses it directly.

A Git install uses the remote repository. Local changes are visible only in a checkout that contains them. See [Contributing](./CONTRIBUTING.md) for development and local testing.

1. Open **Team → Setup** or run `/paseo-team setup`. Select a preset. The Coordinator uses the current chat's model.
2. Choose **Preview suggestions**, check the models and select **Apply suggestions**. Choose any remaining models manually, including the on-demand Expert. Check reasoning effort, speed and permissions on every primary and backup.
3. Turn on **Team mode** in a new workspace, draft or existing chat. Alternatively, send a goal in an idle chat.

```text
/paseo-team Fix CSV export for multiline fields, add regression tests and use 2 reviewers
```

![Team Setup showing a configured preset with Developer and two Code Reviewers](./assets/team-en.png)

This example uses a configured preset. Available models, modes and reasoning options come from your host.

## Choose a team

The six roles have fixed responsibilities. The **Coordinator** defines acceptance criteria, dispatches work and resolves disagreements. The **Developer** edits files and runs checks. The optional **DevOps** role handles remote/VPS inspection, read-only SSH queries, log/process/container checks and authorized deployments in an isolated session without modifying repository product source code. The **Expert** investigates causes and proposes designs. **Plan Reviewers** assess proposals before implementation. **Code Reviewers** examine changes and affected callers.

The protocol guides the Coordinator by risk. Explicit requests take priority. These are model instructions, so check the actual assignments in the chat.

| Typical work                         | Suggested workflow                                                           |
| ------------------------------------ | ---------------------------------------------------------------------------- |
| Small, low-risk or operational tasks | Developer or DevOps alone                                                    |
| Standard changes                     | Developer and one cross-provider Code Reviewer (escalate to 2+ on high risk) |
| Complex designs or unclear causes    | Expert first, with plan review as needed                                     |

For disjoint file sets, request `2 parallel developers`. Give each a separate write scope and targeted checks. Keep coupled edits sequential, reusing a Developer within the same phase while opening a fresh session for independent phases or DevOps handoffs to avoid context bloat. For a new session, the Coordinator can pass `workspaceId` to `paseo_team_dispatch` to select another active workspace in the same Paseo project or Git repository, including a background workspace. Reusing `agentId` keeps the session in its original workspace.

While a Developer is active in a workspace, dispatch blocks new read-only Expert or Reviewer sessions there by default unless the request uses the same `group` or sets `allowConcurrent: true`.

The protocol calls for blind plan and code reviews in both rounds. The Coordinator shares objective facts (the original request, exclusions, operating envelope, review target and passing checks) without suggesting likely findings. Reviewers perform independent adversarial discovery before pragmatic triage—reserving `blocking:` for realistic, material defects whose fix is proportionate to the risk and defaulting to `APPROVE` when no genuine blockers survive, ending with `Verdict: APPROVE | Blocking: 0`, `REQUEST_CHANGES`, or `BLOCKED`.

The Coordinator adjudicates findings as a human reviewer proxy, rejecting low-probability or over-engineering items directly and closing without round two when small localized fixes are verified by tests and diff. When round two is needed for non-trivial rework, it is strictly scoped to verifying adopted round-one fixes and catching clear regressions rather than mining new edge cases or re-raising settled items. If serious issues still remain, the Coordinator can ask an Expert to rethink the approach once or present the trade-offs to you. The guide calls for your approval before narrowing the requested scope or replacing a shared design with a local workaround.

### Presets and role instructions

- New configurations include **Standard** and **Fast**. Model suggestions fill only empty or `auto` required seats after confirmation; **DevOps** is optional and falls back to the Developer's model, settings and backups when unset, while still launching in an isolated session with DevOps instructions (reading repo deployment runbooks/configs itself and staying read-only to report a plan if none exist without explicit steps). You can assign DevOps its own model, reasoning effort, permission mode, instructions and backups, or reset it to follow Developer in one click. Suggestions use ready providers with concrete model IDs, check configured effort and mode, and avoid dangerous automatic defaults. An unavailable or incompatible seat can require manual selection.
- Suggestions first try to separate each primary from its backup providers, then prefer a different model ID if necessary. Reviewers favor providers different from the Developer and Expert. With limited choices the same provider may be reused. Different models on one provider can share quota.
- Use **Instructions** (stored in `coordinatorFocus` / seat `focus` for Schema 5 compatibility) to add multiline role-specific instructions up to 2,000 UTF-16 units after trimming. Members follow them alongside their role guide without overriding core role or safety/permission boundaries, and reviewers still keep full first-round scope, severity thresholds and verdict format. A new assignment includes the seat's instructions; follow-ups are sent verbatim; backup handoff can carry the primary seat's instructions.
- Drag the handles in **Setup** to reorder Code Reviewers. Plan review shares their order, instructions and backups until you enable **Separate plan reviewers**. You can then reorder Plan Reviewers independently. Switching back saves the shared settings. You can restore the separate seats during the same edit session.
- Dispatch can flag a reviewer using the same model as the Developer or Expert across presets. Passing `preset` to `paseo_team_dispatch` affects only that assignment. Use `/paseo-team use <preset>` to save a choice for the chat. Reused sessions keep their existing model.
- Choose **Speed** next to reasoning effort for each member and backup, including Coordinator backups. Paseo supplies the available choices, such as Normal, Flex and Fast. Leave speed unset to inherit the host default or select Normal to turn Fast off. Fast may cost more or use more quota. Speed affects new sessions only. Choosing the team preset named Fast does not enable faster processing.
- Model changes save automatically. Switching models resets the speed for that seat. A switch that clears a speed or effort setting or could relax permissions shows a comparison for confirmation. Check the actual provider mode before starting. Provider defaults vary.

### Commands and live status

| Command                                | Action                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| `/paseo-team <goal>`                   | Start work in the current chat                                               |
| `/paseo-team use <preset>`             | Pin a preset for this chat without sending a message (or `default` to reset) |
| `/paseo-team setup`                    | Edit presets and recovery settings                                           |
| `/paseo-team status`                   | Open the conversation graph                                                  |
| `/paseo-team handoff [provider/model]` | Request a switch to a configured backup or the specified model               |
| `/paseo-team fresh [provider/model]`   | Ask the current Coordinator for a checklist for a new chat                   |

Include phrases such as `use preset Fast`, `use expert`, `no expert`, `plan review`, `2 plan reviewers`, `with review`, `all reviewers`, `no review` or `single developer` in the goal. Use **Team** above the composer to open the graph, start a fresh coordinator, or open **Switch preset** for zero-turn preset switching in the current chat (alias `/paseo-team preset <preset>`). The sidebar groups active teams, pending attention and recovery under **Live**, and inactive teams under **History**. Idle means no turn is running in that session. Read the review and verification results before accepting changes.

## Context and delivery

All LLM-facing prompts, role guides, kickoff headers, tool responses and bridged reports use unified pure English while instructing the Coordinator to always reply in the user's language; Setup, the team graph, notices and inline directives remain bilingual in English and Simplified Chinese (with read-only support for legacy Chinese kickoff bubbles). For a given provider, the full team guide starts with a stable English protocol followed by the active preset, Coordinator instructions, task constraints and roster. This arrangement supports prefix KV cache reuse where available. Actual cache hits and costs depend on the provider. The kickoff sends the goal and current team context without repeating the full protocol. A Coordinator missing it can request it from `paseo_team_roster`.

Under **Setup → Coordinator**, set **Auto-compact context** to **Off** or choose a token threshold. The default is 300,000 tokens on Antigravity only. To include Codex and Claude, set **Auto-compact applies to** to **All providers with /compact**. The plugin checks for native compaction before sending and defers to the provider if the configured threshold reaches 85% of the known context window.

After detecting compaction, the plugin can refresh the active preset, task constraints, tools and member list on session reload. If reload fails, the next member result, batch or notice can carry the refresh. It lists up to 12 open sessions, prioritizing active ones. Check the team graph before repeating work after a provider restart notice.

The plugin reads whole turns, rejoins adjacent fragments with matching turn and message IDs and can group parallel reports. Parallel batches wait up to 30 minutes by default. Single and grouped results alert the Coordinator when a member reports at least 65% context usage. Consider a fresh session for unrelated work. Long replies are summarized with detected blockers, verification excerpts and a local report path when saving succeeds. Missing fragments or unusual formatting can affect the result.

Callbacks with a `sourceAgentId` normally use `queue`. For Antigravity Coordinators they use `steer` to wake a deferred turn and fall back to `queue` if the host lacks steering support. The guide tells the Coordinator to end the turn after dispatch without polling or setting timers. Busy members cannot accept rework. Merged reports without an agent source, Fresh checklist requests and plain sends on hosts without source support wait for idle. Delivery retries are bounded. Check the target conversation after timeouts before resending.

## Recovery and Fresh

Automatic quota recovery for the Coordinator starts **off**. Even when it is off, members that run out of quota still try the backups configured for their seats. Choose cross-provider handoff, waiting for quota reset, or handoff followed by waiting if backups run out. Coordinator backups and the recovery policy are shared across presets. Access, usage reporting and reset information vary. Avoid running a second auto-resume tool on the same sessions.

A Coordinator handoff keeps existing member sessions and redirects reports toward the new Coordinator. The old tab stays visible and plugin dispatch is blocked there. **Start fresh coordinator** requests a checklist, then tries to open a new chat using the current or selected model. The new Coordinator is asked to acknowledge the checklist and wait for instructions. A submitted request does not confirm a handoff or the completeness of the checklist. If no new chat appears, check both the graph and the original chat. You can retry once the server clears the pending request.

## Permissions and data

The plugin reads session activity, timelines, model catalogs and usage. It can create sessions, send prompts and automatically allow team dispatch, roster access, selected queries and responses to a team's pending questions. Role guides do not sandbox tools or files. Prefer restricted modes, especially for review. Check both primary and backup permissions. A Coordinator switch may inherit unattended access such as `full-access` or `bypassPermissions`.

With auto-compact enabled, the plugin can send `/compact` to an idle Coordinator. Detected compaction can trigger a session reload and add a notice card to the timeline. Turning off auto-compact still allows reloads, notices and context refreshes after manual or provider-initiated compaction.

Paseo can send prompts, code, tool results, reports and handoff context to your chosen providers, including backups. Pattern-based redaction can miss secrets. Keep sensitive material out of prompts and screenshots. Host history and provider retention policies apply separately.

Settings belong to the account running the daemon. When set, `XDG_CONFIG_HOME` holds the `paseo-team` directory. The default is `%USERPROFILE%\.config\paseo-team` on Windows and `~/.config/paseo-team/` on macOS, Linux and WSL.

For Claude team members using `bypassPermissions` in a Git worktree, the plugin checks file paths and Bash commands. PowerShell, cmd, cross-system shell calls and ambiguous paths retain host approval. Experts and reviewers use a private subdirectory of the system temp directory for scratch work.

| Path                   | What to expect                                                                                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.json`          | Schema 5 stores presets, project choices and recovery settings. Optional fields include `coordinatorFocus`, `devops` and seat `focus`. Settings persist until changed or removed. |
| `delivery-outbox.json` | Pending messages, buffered batches and recent delivery IDs. Loading skips pending items and batches older than 24 hours with valid timestamps.                                    |
| `reports/`             | Long member replies after redaction. Saving a report attempts to prune files older than seven days.                                                                               |

Files can remain on disk beyond these intervals. Setup uses a SHA-256 revision of the normalized configuration. With a versioned server, saves include `expectedRevision` to reject stale writes. On a conflict or an unconfirmed save, Setup reloads the latest configuration. Check it before applying the edit again. Older clients that omit the revision lack this protection.

## Development

Use Node.js 22.18 or later and `npm ci`. Run `npm run ci`, `npm run check:listing` and `npm run test:coverage` for offline verification. See [Contributing](./CONTRIBUTING.md), the [Code of Conduct](./CODE_OF_CONDUCT.md) and [security reporting instructions](./SECURITY.md).

## License

[MIT](./LICENSE) © OliverWalker1122
