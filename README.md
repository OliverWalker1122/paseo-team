# Paseo Team

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml/badge.svg)](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml)
[![Coverage](./.github/badges/coverage.svg)](https://github.com/OliverWalker1122/paseo-team/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen.svg)](./package.json)
[![Paseo](https://img.shields.io/badge/paseo-%3E%3D0.17.3-informational)](https://paseo.sh)

Turn your [Paseo](https://paseo.sh) chat into a role-separated AI engineering team (Coordinator, Developer, DevOps, Expert, and independent cross-provider Reviewers) with structured review gates and live session tracking.

Solves self-review blind spots, single-thread context bloat on long tasks, and mid-task stalls when one model hits its usage limit.

## Get started

Use a plugin-enabled Paseo host running 0.17.3 or later. Connect at least one provider, check model access and review the permissions you grant. Multiple sessions, retries and handoffs can cost money. Cross-provider review and recovery require multiple providers. We have not tested every platform and provider combination.

To install the GitHub version on the intended host, run the following command.

```bash
paseo plugin add git:OliverWalker1122/paseo-team
```

A Git install uses the remote repository. Local changes are visible only in a checkout that contains them. See [Contributing](./CONTRIBUTING.md) for development and local testing.

1. Open **Team → Setup** or run `/paseo-team setup`. Select a preset. The Coordinator uses the current chat's model.
2. Choose **Preview suggestions**, check the models and select **Apply suggestions**. Choose any remaining models manually, including the on-demand Expert. Check reasoning effort and permissions on every primary and backup.
3. Turn on **Team mode** in a new workspace, draft or existing chat. Alternatively, send a goal in an idle chat.

```text
/paseo-team Fix CSV export for multiline fields, add regression tests and use 2 reviewers
```

![Team Setup showing a configured preset with Developer and two Code Reviewers](./assets/team-en.png)

This example uses a configured preset. Available models, modes and reasoning options come from your host.

## Choose a team

The six roles have fixed responsibilities. The **Coordinator** defines acceptance criteria, dispatches work and resolves disagreements. The **Developer** edits files and runs checks. The optional **DevOps** role handles remote/VPS inspection, read-only SSH queries, log/process/container checks and authorized deployments in an isolated session without modifying repository product source code. The **Expert** investigates causes and proposes designs. **Plan Reviewers** assess proposals before implementation. **Code Reviewers** examine changes and affected callers.

The protocol guides the Coordinator by risk. Explicit requests take priority. These are model instructions, so check the actual assignments in the chat.

| Level  | Typical work                                          | Suggested workflow                                                                              |
| ------ | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| None   | Small copy edits, operational checks or waived review | Developer or DevOps alone                                                                       |
| Light  | Local fix with a clear boundary                       | One Code Reviewer                                                                               |
| Medium | Routine work across files                             | Start with one reviewer. Seek a second provider's opinion for blockers or sensitive boundaries. |
| Heavy  | Shared storage, concurrency or unclear causes         | Expert first, plan review as needed, then two or more parallel Code Reviewers where available   |

For disjoint file sets, request `2 parallel developers`. Give each a separate write scope and targeted checks. Keep coupled edits sequential, reusing a Developer within the same phase while opening a fresh session for independent phases or DevOps handoffs to avoid context bloat. For a new session, the Coordinator can pass `workspaceId` to `paseo_team_dispatch` to select another active workspace in the same Paseo project or Git repository, including a background workspace. Reusing `agentId` keeps the session in its original workspace.

In round one, each reviewer independently examines the full assigned scope and reports `APPROVE`, `REQUEST_CHANGES` or `BLOCKED`. Reviewers separate `blocking:` findings from `advice:`. For a local fix, round two reuses the relevant reviewer and checks accepted blockers and new regressions. If serious issues remain, the protocol calls for one Expert rethink, then a user decision if the revised approach still fails to converge.

### Presets and role instructions

- New configurations include **Standard** and **Fast**. Model suggestions fill only empty or `auto` required seats after confirmation; **DevOps** is optional and falls back to the Developer's model, settings and backups when unset, while still launching in an isolated session with DevOps instructions (reading repo deployment runbooks/configs itself and staying read-only to report a plan if none exist without explicit steps). You can assign DevOps its own model, reasoning effort, permission mode, instructions and backups, or reset it to follow Developer in one click. Suggestions use ready providers with concrete model IDs, check configured effort and mode, and avoid dangerous automatic defaults. An unavailable or incompatible seat can require manual selection.
- Suggestions first try to separate each primary from its backup providers, then prefer a different model ID if necessary. Reviewers favor providers different from the Developer and Expert. With limited choices the same provider may be reused. Different models on one provider can share quota.
- Use **Instructions** (stored in `coordinatorFocus` / seat `focus` for Schema 5 compatibility) to add multiline role-specific instructions up to 2,000 UTF-16 units after trimming. Members follow them alongside their role guide without overriding core role or safety/permission boundaries, and reviewers still keep full first-round scope, severity thresholds and verdict format. A new assignment includes the seat's instructions; follow-ups are sent verbatim; backup handoff can carry the primary seat's instructions.
- Plan review shares code review seats, instructions and backups until you turn on **Separate plan reviewers**. Switching back to shared seats saves the shared settings. You can restore the separate seats during the same edit session.
- Model changes save automatically. A manual switch that could relax permissions or lose an explicit effort setting shows a comparison for confirmation. Check the actual provider mode before starting. Provider defaults vary.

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

The plugin reads whole turns for member results, rejoins adjacent fragments with matching turn and message IDs, and can group parallel reports. Long replies are summarized with detected blockers, verification excerpts and a local report path when saving succeeds. A parsed verdict is evidence for the Coordinator to assess. Missing fragments or unusual formatting can affect the result.

With the 0.17.3 SDK, messages sent on behalf of an agent use `sourceAgentId` and `activeTurnBehavior: "queue"` when supported. A busy member cannot accept rework through dispatch. Merged reports without an agent source and Fresh checklist requests wait for a busy Coordinator's turn to end. If the SDK explicitly reports that the host lacks provenance support, plain sends also wait for idle. Delivery retries are bounded. Check the target conversation after timeouts before resending.

## Recovery and Fresh

Automatic quota recovery starts **off**. Choose cross-provider handoff, waiting for quota reset, or handoff followed by waiting if backups run out. Coordinator backups and the recovery policy are shared across presets. Configure member backups on each seat. Access, usage reporting and reset information vary. Avoid running a second auto-resume tool on the same sessions.

A Coordinator handoff keeps existing member sessions and redirects reports toward the new Coordinator. The old tab stays visible and plugin dispatch is blocked there. **Start fresh coordinator** requests a checklist, then tries to open a new chat using the current or selected model. The new Coordinator is asked to acknowledge the checklist and wait for instructions. A submitted request does not confirm a handoff or the completeness of the checklist. If no new chat appears, check both the graph and the original chat. You can retry once the server clears the pending request.

## Permissions and data

The plugin reads session activity, timelines, model catalogs and usage. It can create sessions, send prompts and automatically allow team dispatch, roster access, selected queries and responses to a team's pending questions. Role guides do not sandbox tools or files. Prefer restricted modes, especially for review. Check both primary and backup permissions. A Coordinator switch may inherit unattended access such as `full-access` or `bypassPermissions`.

Paseo can send prompts, code, tool results, reports and handoff context to your chosen providers, including backups. Pattern-based redaction can miss secrets. Keep sensitive material out of prompts and screenshots. Host history and provider retention policies apply separately.

The host uses `$XDG_CONFIG_HOME/paseo-team/` or `~/.config/paseo-team/` by default.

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
