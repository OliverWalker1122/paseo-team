import {
  type PluginClientContext,
  type PluginSidebarItemProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { TeamComposerToggle } from "./client/composer-item.tsx";
import { registerTeamComposerPills } from "./client/composer-pill.tsx";
import {
  COORDINATOR_COMPACT_TIMELINE_KIND,
  CoordinatorCompactTimelineDataSchema,
  CoordinatorCompactCard,
} from "./client/CompactTimelineItem.tsx";
import {
  COORDINATOR_HANDOFF_TIMELINE_KIND,
  CoordinatorHandoffTimelineDataSchema,
  createCoordinatorHandoffCard,
} from "./client/HandoffTimelineItem.tsx";
import {
  KICKOFF_TIMELINE_KIND,
  kickoffTimelineDataSchema,
  parseKickoffMessage,
  TeamKickoffBubble,
} from "./client/KickoffTimelineItem.tsx";
import {
  hostTitles as titles,
  toUiLanguage,
  useUiLanguage,
} from "./client/locale.ts";
import { SettingsTeamConfigSurface } from "./client/TeamConfigScreen.tsx";
import {
  AgentConversationGraphPanel,
  ConversationTeamScreen,
  focusWorkspaceGraphAgent,
  GlobalTeamGraphScreen,
  WorkspaceConversationGraphPanel,
} from "./client/TeamGraphPanel.tsx";
import {
  createWorkspaceBadgeStore,
  type WorkspaceBadgeSnapshot,
  type WorkspaceBadgeStore,
} from "./client/workspace-badges.ts";
import {
  handoffCoordinatorRpc,
  relayCoordinatorRpc,
  setConversationPresetRpc,
  startTeamTaskRpc,
} from "./shared/contracts.ts";
import { UI_TEXT } from "./shared/i18n.ts";

export type PresetSlashAction =
  { kind: "open-setup" } | { kind: "set"; preset: string } | { kind: "reset" };

export function parsePresetSlashCommand(
  trimmed: string,
): PresetSlashAction | null {
  if (/^(?:use(?:\s+preset)?|preset)$/i.test(trimmed)) {
    return { kind: "open-setup" };
  }
  const match =
    /^(?:use(?:\s+preset)?|preset)\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/i.exec(
      trimmed,
    );
  if (!match) return null;
  const rawName = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  if (!rawName) return { kind: "open-setup" };
  if (/^(?:default|reset|默认)$/i.test(rawName)) {
    return { kind: "reset" };
  }
  return { kind: "set", preset: rawName };
}

function TeamSidebarHeaderItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Users"
      active={currentScreen?.screenId === "team-center"}
      onPress={() => openScreen({ screenId: "team-center" })}
    />
  );
}

function createTeamWorkspaceBadgeComponent(badgeStore: WorkspaceBadgeStore) {
  return function TeamWorkspaceBadge({
    workspaceId,
  }: PluginWorkspaceRowBadgeItemProps) {
    const lang = useUiLanguage();
    const [badge, setBadge] = useState<WorkspaceBadgeSnapshot | null>(() =>
      badgeStore.getSnapshot(workspaceId),
    );
    useEffect(() => {
      setBadge(badgeStore.getSnapshot(workspaceId));
      return badgeStore.subscribe(workspaceId, () => {
        setBadge(badgeStore.getSnapshot(workspaceId));
      });
    }, [workspaceId]);

    if (!badge) return null;
    const t = UI_TEXT[lang];

    if (badge.waitingReset) {
      return (
        <WorkspaceRowBadge
          icon="Clock"
          label={t.statusWaitingReset}
          tone="warning"
        />
      );
    }
    if (badge.attentionCount > 0) {
      return (
        <WorkspaceRowBadge
          icon="AlertTriangle"
          label={t.badgeAttention(badge.attentionCount)}
          tone="warning"
        />
      );
    }
    if (badge.runningCount > 0) {
      return (
        <WorkspaceRowBadge
          icon="Users"
          label={t.badgeRunning(badge.runningCount)}
          tone="info"
        />
      );
    }
    return null;
  };
}

export default function contribute(client: PluginClientContext) {
  const cleanups: (() => void)[] = [];

  cleanups.push(
    client.addScreen({
      id: "team-center",
      title: titles.message("team"),
      Component: GlobalTeamGraphScreen,
    }),
  );

  cleanups.push(
    client.addScreen({
      id: "team-conversation",
      title: titles.message("teamGraph"),
      Component: ConversationTeamScreen,
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "team-center",
      title: titles.message("team"),
      Component: TeamSidebarHeaderItem,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "team-settings",
      title: titles.message("team"),
      icon: "Users",
      Component: SettingsTeamConfigSurface,
    }),
  );

  const supportsAgentPanel = typeof client.addAgentPanel === "function";
  if (supportsAgentPanel) {
    cleanups.push(
      client.addAgentPanel({
        id: "team-agent-graph",
        title: titles.message("teamGraph"),
        icon: "Users",
        Component: AgentConversationGraphPanel,
      }),
    );
  }

  cleanups.push(
    client.addWorkspacePanel({
      id: "team-graph",
      title: titles.message("teamGraph"),
      icon: "Users",
      Component: WorkspaceConversationGraphPanel,
    }),
  );

  const workspaceBadgeStore = createWorkspaceBadgeStore(client);
  cleanups.push(() => workspaceBadgeStore.dispose());
  const TeamWorkspaceBadge =
    createTeamWorkspaceBadgeComponent(workspaceBadgeStore);

  cleanups.push(
    client.addWorkspaceRowBadgeItem({
      id: "team-badge",
      title: titles.message("teamStatus"),
      icon: "Users",
      Component: TeamWorkspaceBadge,
    }),
  );

  cleanups.push(registerTeamComposerPills(client));

  if (typeof client.addComposerItem === "function") {
    cleanups.push(
      client.addComposerItem({
        id: "team-mode",
        Component: TeamComposerToggle,
      }),
    );
  }

  if (
    typeof client.addTimelineTransformer === "function" &&
    typeof client.addTimelineRenderer === "function"
  ) {
    cleanups.push(
      client.addTimelineTransformer({
        id: "team-kickoff-compact",
        query: { itemType: "user_message" },
        transform({ item }) {
          const parsed = parseKickoffMessage(item.text);
          if (!parsed) return undefined;
          return {
            items: [
              {
                type: "plugin",
                kind: KICKOFF_TIMELINE_KIND,
                version: 1,
                data: parsed,
              },
            ],
          };
        },
      }),
    );
    cleanups.push(
      client.addTimelineRenderer({
        kind: KICKOFF_TIMELINE_KIND,
        version: 1,
        schema: kickoffTimelineDataSchema,
        Component: TeamKickoffBubble,
      }),
    );
    cleanups.push(
      client.addTimelineRenderer({
        kind: COORDINATOR_COMPACT_TIMELINE_KIND,
        version: 1,
        schema: CoordinatorCompactTimelineDataSchema,
        Component: CoordinatorCompactCard,
      }),
    );
    cleanups.push(
      client.addTimelineRenderer({
        kind: COORDINATOR_HANDOFF_TIMELINE_KIND,
        version: 1,
        schema: CoordinatorHandoffTimelineDataSchema,
        Component: createCoordinatorHandoffCard({
          onOpenTeamGraph(workspaceId, targetAgentId) {
            if (typeof client.openScreen === "function") {
              client.openScreen({
                screenId: "team-conversation",
                params: { workspaceId, agentId: targetAgentId },
              });
              return;
            }
            if (supportsAgentPanel) {
              client.openPanel("team-agent-graph", {
                workspaceId,
                agentId: targetAgentId,
              });
            } else {
              focusWorkspaceGraphAgent(workspaceId, targetAgentId);
              client.openPanel("team-graph", { workspaceId });
            }
          },
        }),
      }),
    );
  }

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-team-agent-graph",
      title: titles.message("openGraph"),
      icon: "Users",
      keywords: ["team", "graph", "pipeline", "agents", "subagents", "状态图"],
      context: "agent",
      onSelect({ workspace, agent, openScreen }) {
        openScreen({
          screenId: "team-conversation",
          params: { workspaceId: workspace.id, agentId: agent.id },
        });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "handoff-team-coordinator",
      title: titles.message("handoffCoordinator"),
      icon: "ArrowRightLeft",
      keywords: [
        "team",
        "handoff",
        "switch",
        "coordinator",
        "fallback",
        "quota",
        "切换主控",
        "交接",
      ],
      context: "agent",
      async onSelect({ workspace, agent, rpc, openScreen }) {
        const res = await rpc(handoffCoordinatorRpc, { agentId: agent.id });
        openScreen({
          screenId: "team-conversation",
          params: { workspaceId: workspace.id, agentId: res.toAgentId },
        });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "relay-team-coordinator",
      title: titles.message("freshCoordinator"),
      icon: "RefreshCw",
      keywords: [
        "team",
        "fresh",
        "relay",
        "coordinator",
        "handoff",
        "换新主控",
        "新主控",
        "接棒",
      ],
      context: "agent",
      async onSelect({ agent, rpc }) {
        await rpc(relayCoordinatorRpc, {
          agentId: agent.id,
          language: toUiLanguage(client.i18n.locale),
        });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-team-config",
      title: titles.message("openSetup"),
      icon: "Settings2",
      keywords: ["team", "setup", "config", "model", "reviewer", "配置"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "team-center", params: { tab: "config" } });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "paseo-team",
      description:
        "Start a team session with this chat as coordinator, switch preset or coordinator (fresh/handoff), or open setup / team graph",
      argumentHint:
        "[use <preset|default> | setup | status | fresh [provider/model] | handoff [provider/model] | task goal]",
      context: "agent",
      async onSubmit({ args, workspace, agent, rpc, openScreen }) {
        const trimmed = args.trim();
        if (trimmed === "setup" || trimmed === "config") {
          openScreen({
            screenId: "team-center",
            params: { tab: "config", cwd: workspace.directory },
          });
          return;
        }
        if (!trimmed || trimmed === "status" || trimmed === "graph") {
          openScreen({
            screenId: "team-conversation",
            params: { workspaceId: workspace.id, agentId: agent.id },
          });
          return;
        }
        const presetAction = parsePresetSlashCommand(trimmed);
        if (presetAction) {
          if (presetAction.kind === "open-setup") {
            openScreen({
              screenId: "team-center",
              params: { tab: "config", cwd: workspace.directory },
            });
            return;
          }
          const lang = toUiLanguage(client.i18n.locale);
          const res = await rpc(setConversationPresetRpc, {
            agentId: agent.id,
            cwd: workspace.directory,
            preset: presetAction.kind === "reset" ? null : presetAction.preset,
            language: lang,
          });
          if (res.unsetRoles.length > 0) {
            const sep = lang === "zh" ? "、" : ", ";
            throw new Error(
              UI_TEXT[lang].presetSlashUnsetNotice(
                res.effectiveTeamName,
                res.unsetRoles.join(sep),
              ),
            );
          }
          return;
        }
        const freshMatch = /^fresh(?:\s+(\S+))?$/i.exec(trimmed);
        if (freshMatch) {
          await rpc(relayCoordinatorRpc, {
            agentId: agent.id,
            ...(freshMatch[1] ? { targetModel: freshMatch[1] } : {}),
            language: toUiLanguage(client.i18n.locale),
          });
          return;
        }
        const handoffMatch = /^handoff(?:\s+(\S+))?$/i.exec(trimmed);
        if (handoffMatch) {
          const res = await rpc(handoffCoordinatorRpc, {
            agentId: agent.id,
            ...(handoffMatch[1] ? { targetModel: handoffMatch[1] } : {}),
          });
          openScreen({
            screenId: "team-conversation",
            params: { workspaceId: workspace.id, agentId: res.toAgentId },
          });
          return;
        }
        await rpc(startTeamTaskRpc, {
          cwd: workspace.directory,
          workspaceId: workspace.id,
          agentId: agent.id,
          rawArgs: trimmed,
        });
      },
    }),
  );

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
