import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import {
  COORDINATOR_COMPACT_TIMELINE_KIND,
  type CoordinatorCompactTimelineDataDto,
  CoordinatorCompactTimelineDataSchema,
} from "../shared/contracts.ts";
import { UI_TEXT } from "../shared/i18n.ts";
import { useUiLanguage } from "./locale.ts";
import { AccentRail, ToneBadge } from "./ui-primitives.tsx";
import { resolveUiTokens } from "./ui-theme.ts";

export {
  COORDINATOR_COMPACT_TIMELINE_KIND,
  CoordinatorCompactTimelineDataSchema,
};

export function CoordinatorCompactCard({
  item,
  theme,
}: PluginTimelineItemProps<CoordinatorCompactTimelineDataDto>) {
  const lang = useUiLanguage();
  const t = UI_TEXT[lang];
  const data = item.data;
  const tokens = resolveUiTokens(theme, false);

  const triggerLabel =
    data.trigger === "auto"
      ? t.compactTriggerAuto
      : data.trigger === "manual"
        ? t.compactTriggerManual
        : t.compactTriggerProvider;
  const preTokensK =
    typeof data.preCompactTokens === "number" &&
    Number.isFinite(data.preCompactTokens) &&
    data.preCompactTokens >= 1_000
      ? Math.round(data.preCompactTokens / 1_000)
      : null;

  return (
    <View style={{ paddingVertical: 4 }}>
      <View
        style={{
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: tokens.successBorder,
          overflow: "hidden",
          borderRadius: 10,
          paddingHorizontal: 12,
          paddingVertical: 9,
          gap: 5,
        }}
      >
        <AccentRail color={theme.colors.statusSuccess} />
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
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
            <Icon
              name="Minimize2"
              size={13}
              color={theme.colors.statusSuccess}
            />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 12.5,
                fontWeight: "700",
              }}
            >
              {t.compactCardTitle}
            </Text>
          </View>
          <ToneBadge
            theme={theme}
            tone={data.trigger === "auto" ? "accent" : "neutral"}
            label={triggerLabel}
          />
        </View>

        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            lineHeight: 17,
          }}
        >
          {t.compactCardSummary(preTokensK, data.preservedSubagentCount)}
        </Text>

        {data.meterRefreshPending ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "flex-start",
              gap: 5,
              paddingTop: 1,
            }}
          >
            <View style={{ paddingTop: 2 }}>
              <Icon
                name="Info"
                size={12}
                color={theme.colors.foregroundMuted}
              />
            </View>
            <Text
              style={{
                flex: 1,
                color: theme.colors.foregroundMuted,
                fontSize: 11.5,
                lineHeight: 16,
              }}
            >
              {t.compactMeterLagHint}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}
