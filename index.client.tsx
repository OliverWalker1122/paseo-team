import {
  type PluginClientContext,
  type PluginSidebarItemProps,
  type PluginWorkspaceRowBadgeItemProps,
  useSubscription,
} from "@getpaseo/plugin/client";
import { SidebarRow, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { TeamComposerToggle } from "./client/composer-item.tsx";
import { registerTeamComposerPills } from "./client/composer-pill.tsx";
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
  type AgentTreeSnapshotDto,
  handoffCoordinatorRpc,
  relayCoordinatorRpc,
  startTeamTaskRpc,
  watchConversationGraphSubscription,
} from "./shared/contracts.ts";
import { UI_TEXT } from "./shared/i18n.ts";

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

function TeamWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const [tree, setTree] = useState<AgentTreeSnapshotDto | null>(null);
  const lang = useUiLanguage();
  const graphInput = useMemo(
    () => ({ workspaceId, language: lang }),
    [workspaceId, lang],
  );

  useSubscription(watchConversationGraphSubscription, graphInput, (event) => {
    setTree(event.tree);
  });

  if (!tree) return null;
  const t = UI_TEXT[lang];

  if (tree.recovery?.phase === "waiting_reset") {
    return (
      <WorkspaceRowBadge
        icon="Clock"
        label={t.statusWaitingReset}
        tone="warning"
      />
    );
  }
  if (tree.attentionCount > 0) {
    return (
      <WorkspaceRowBadge
        icon="AlertTriangle"
        label={t.badgeAttention(tree.attentionCount)}
        tone="warning"
      />
    );
  }
  if (tree.runningCount > 0) {
    return (
      <WorkspaceRowBadge
        icon="Users"
        label={t.badgeRunning(tree.runningCount)}
        tone="info"
      />
    );
  }
  return null;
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
        "Start a team session with this chat as coordinator, switch coordinator (handoff), or open setup / team graph",
      argumentHint:
        "[setup | status | fresh [provider/model] | handoff [provider/model] | task goal]",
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
