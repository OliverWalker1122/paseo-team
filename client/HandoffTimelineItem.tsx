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
import { type HoverState, resolveUiTokens } from "./ui-theme.ts";
import { AccentRail, ToneBadge, ModelTransitionBar } from "./ui-primitives.tsx";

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
    const tokens = resolveUiTokens(theme, false);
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
            borderWidth: 1,
            borderColor: tokens.accentBorder,
            overflow: "hidden",
            borderRadius: 12,
            paddingHorizontal: 14,
            paddingVertical: 11,
            gap: 8,
          }}
        >
          <AccentRail color={theme.colors.accent} />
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
            <ToneBadge
              theme={theme}
              tone={
                data.reason === "quota" || data.reason === "overload"
                  ? "warning"
                  : "accent"
              }
              label={reasonText}
            />
          </View>
          <ModelTransitionBar
            theme={theme}
            fromModel={data.fromModel}
            toModel={data.toModel}
            singleModel={isFresh && data.fromModel === data.toModel}
          />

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
                  style={({ hovered }: HoverState) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.accent,
                    opacity: hovered ? 0.9 : 1,
                  })}
                >
                  <Icon
                    name="RefreshCw"
                    size={13}
                    color={theme.colors.accentForeground}
                  />
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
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
                  style={({ hovered }: HoverState) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: hovered
                      ? theme.colors.accent
                      : tokens.accentBorder,
                    backgroundColor: hovered
                      ? tokens.accentSoft
                      : theme.colors.surface2,
                  })}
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
