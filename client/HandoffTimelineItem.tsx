import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import {
  COORDINATOR_HANDOFF_TIMELINE_KIND,
  type CoordinatorHandoffTimelineDataDto,
  CoordinatorHandoffTimelineDataSchema,
} from "../shared/contracts.ts";
import { UI_TEXT } from "../shared/i18n.ts";
import { useUiLanguage } from "./locale.ts";

export {
  COORDINATOR_HANDOFF_TIMELINE_KIND,
  CoordinatorHandoffTimelineDataSchema,
};

export function createCoordinatorHandoffCard(options?: {
  onOpenTeamGraph?: (workspaceId: string, targetAgentId: string) => void;
}) {
  return function CoordinatorHandoffCard(
    props: PluginTimelineItemProps<CoordinatorHandoffTimelineDataDto>,
  ) {
    const { item, theme } = props;
    const navigation = (
      props as unknown as {
        navigation?: {
          openAgent?: (input: { agentId: string; focusHost?: boolean }) => void;
        };
      }
    ).navigation;
    const lang = useUiLanguage();
    const t = UI_TEXT[lang];
    const data = item.data;

    const reasonText =
      data.reason === "quota"
        ? t.handoffReasonQuota
        : data.reason === "overload"
          ? t.handoffReasonOverload
          : data.reason === "fresh"
            ? t.handoffReasonFresh
            : t.handoffReasonManual;

    const isSubagent = Boolean(data.role && data.role !== "coordinator");
    const isFresh = data.reason === "fresh";
    const title = isSubagent
      ? t.subagentHandoffCardTitle
      : isFresh
        ? data.direction === "to"
          ? t.handoffCardTitleFreshTo
          : t.handoffCardTitleFreshFrom
        : data.direction === "to"
          ? t.handoffCardTitleTo
          : t.handoffCardTitleFrom;
    const modelLine =
      isFresh && data.fromModel === data.toModel
        ? data.toModel
        : `${data.fromModel} -> ${data.toModel}`;
    const canOpenNewAgent = Boolean(
      !isSubagent &&
      data.direction === "from" &&
      data.toAgentId &&
      navigation?.openAgent,
    );

    return (
      <View style={{ paddingVertical: 6 }}>
        <View
          style={{
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.accent,
            borderWidth: 1,
            borderRadius: 12,
            paddingHorizontal: 14,
            paddingVertical: 11,
            gap: 8,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 7,
                flexShrink: 1,
              }}
            >
              <Icon
                name="ArrowRightLeft"
                size={14}
                color={theme.colors.accent}
              />
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 13,
                  fontWeight: "700",
                }}
              >
                {title}
              </Text>
            </View>
            <Text
              style={{
                color: theme.colors.statusWarning,
                fontSize: 11.5,
                fontWeight: "600",
              }}
            >
              {reasonText}
            </Text>
          </View>

          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 12.5,
              fontWeight: "500",
            }}
          >
            {modelLine}
          </Text>

          {!isSubagent ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
              }}
            >
              {t.handoffPreservedCount(data.preservedSubagents.length)}
            </Text>
          ) : null}

          {canOpenNewAgent || (data.workspaceId && options?.onOpenTeamGraph) ? (
            <View
              style={{
                flexDirection: "row",
                justifyContent: "flex-start",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              {canOpenNewAgent ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    navigation?.openAgent?.({
                      agentId: data.toAgentId,
                      focusHost: true,
                    })
                  }
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.accent,
                  }}
                >
                  <Icon
                    name="RefreshCw"
                    size={13}
                    color={theme.colors.surface1}
                  />
                  <Text
                    style={{
                      color: theme.colors.surface1,
                      fontSize: 12,
                      fontWeight: "600",
                    }}
                  >
                    {t.handoffOpenAgentBtn}
                  </Text>
                </Pressable>
              ) : null}
              {data.workspaceId && options?.onOpenTeamGraph ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    options.onOpenTeamGraph?.(data.workspaceId!, data.toAgentId)
                  }
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Icon name="Users" size={13} color={theme.colors.accent} />
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 12,
                      fontWeight: "600",
                    }}
                  >
                    {t.handoffOpenGraphBtn}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      </View>
    );
  };
}
