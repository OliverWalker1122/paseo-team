import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { UI_TEXT } from "../shared/i18n.ts";
import { useUiLanguage } from "./locale.ts";
import { type HoverState, MONO_FONT, resolveUiTokens } from "./ui-theme.ts";

export const KICKOFF_TIMELINE_KIND = "team-kickoff";

export const kickoffTimelineDataSchema = z.object({
  goal: z.string(),
  teamName: z.string(),
  rawText: z.string(),
});

export type KickoffTimelineData = z.output<typeof kickoffTimelineDataSchema>;

const ZH_HEADER = /^\[Team 任务启动\](?:\s+task_id=`[^`]+`)?\r?\n/;
const EN_HEADER = /^\[Team Kickoff\](?:\s+task_id=`[^`]+`)?\r?\n/;

/**
 * Recognizes plugin-generated `/paseo-team` kickoff user messages (including legacy headers)
 * so the timeline renders a compact goal bubble instead of the full prompt text.
 */
export function parseKickoffMessage(text: string): KickoffTimelineData | null {
  if (
    !text.startsWith("[Team 任务启动]") &&
    !text.startsWith("[Team Kickoff]")
  ) {
    return null;
  }

  const zhMatch = ZH_HEADER.exec(text);
  if (zhMatch) {
    const rest = text.slice(zhMatch[0].length);
    const body =
      /^任务目标：([\s\S]*?)\r?\n生效预设：`([^`]+)`(?:（模式：`[^`]+`）)?(?:\r?\n|$)/.exec(
        rest,
      );
    if (!body) return null;
    return {
      goal: body[1].trim(),
      teamName: body[2],
      rawText: text,
    };
  }

  const enMatch = EN_HEADER.exec(text);
  if (enMatch) {
    const rest = text.slice(enMatch[0].length);
    const body =
      /^Goal:\s*([\s\S]*?)\r?\nActive Preset:\s*`([^`]+)`(?:\s*\(mode:\s*`[^`]+`\))?(?:\r?\n|$)/.exec(
        rest,
      );
    if (!body) return null;
    return {
      goal: body[1].trim(),
      teamName: body[2],
      rawText: text,
    };
  }

  return null;
}

export function TeamKickoffBubble({
  item,
  theme,
}: PluginTimelineItemProps<KickoffTimelineData>) {
  const tokens = resolveUiTokens(theme, false);
  const [expanded, setExpanded] = useState(false);
  const lang = useUiLanguage();
  const t = UI_TEXT[lang];
  const { goal, teamName, rawText } = item.data;

  return (
    <View style={{ alignItems: "flex-end", paddingVertical: 4 }}>
      <View
        style={{
          maxWidth: "88%",
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 12,
          paddingHorizontal: 12,
          paddingVertical: 9,
          gap: 6,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              flexShrink: 1,
            }}
          >
            <Icon name="Users" size={13} color={theme.colors.accent} />
            <Text
              style={{
                color: theme.colors.accent,
                backgroundColor: tokens.accentSoft,
                borderColor: tokens.accentBorder,
                borderWidth: 1,
                borderRadius: 999,
                paddingHorizontal: 8,
                paddingVertical: 3,
                fontFamily: MONO_FONT,
                fontSize: 12,
                fontWeight: "600",
              }}
            >
              /paseo-team
            </Text>
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: theme.colors.foregroundMuted,
                fontSize: 11,
              }}
            >
              · {teamName}
            </Text>
          </View>
          <Pressable
            onPress={() => setExpanded((prev) => !prev)}
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            style={({ hovered }: HoverState) => ({
              paddingHorizontal: 6,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: hovered ? theme.colors.surface0 : "transparent",
            })}
          >
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
              }}
            >
              {expanded ? t.kickoffHide : t.kickoffDetails}
            </Text>
          </Pressable>
        </View>

        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 14,
            lineHeight: 20,
          }}
        >
          {goal}
        </Text>

        {expanded ? (
          <View
            style={{
              marginTop: 4,
              padding: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
              borderWidth: 1,
            }}
          >
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
                lineHeight: 16,
                fontFamily: MONO_FONT,
              }}
            >
              {rawText}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}
