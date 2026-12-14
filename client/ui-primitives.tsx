import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { MONO_FONT, resolveUiTokens } from "./ui-theme.ts";

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";
function toneColors(theme: PluginTheme, tone: Tone) {
  const c = theme.colors;
  if (tone === "neutral")
    return { ink: c.foregroundMuted, fill: c.surface1, border: c.border };
  const tokens = resolveUiTokens(theme, false);
  const ink = {
    accent: c.accent,
    success: c.statusSuccess,
    warning: c.statusWarning,
    danger: c.statusDanger,
  }[tone];
  return { ink, fill: tokens[`${tone}Soft`], border: tokens[`${tone}Border`] };
}

export function ToneBadge({
  theme,
  tone = "neutral",
  dot,
  label,
}: {
  theme: PluginTheme;
  tone?: Tone;
  dot?: boolean;
  label: string;
}) {
  const { ink, fill, border } = toneColors(theme, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        maxWidth: "100%",
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: border,
        backgroundColor: fill,
      }}
    >
      {dot ? (
        <View
          style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: ink }}
        />
      ) : null}
      <Text
        numberOfLines={1}
        style={{
          flexShrink: 1,
          color: ink,
          fontSize: 11.5,
          fontWeight: "600",
          fontVariant: ["tabular-nums"],
        }}
      >
        {label}
      </Text>
    </View>
  );
}

export function AccentRail({ color }: { color: string }) {
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        bottom: 0,
        width: 3,
        backgroundColor: color,
      }}
    />
  );
}

export function CalloutBanner({
  theme,
  tone = "warning",
  icon = "AlertTriangle",
  children,
  action,
}: {
  theme: PluginTheme;
  tone?: Tone;
  icon?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  const { ink, fill, border } = toneColors(theme, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 10,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: border,
        overflow: "hidden",
        backgroundColor: fill,
      }}
    >
      <AccentRail color={ink} />
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          flexGrow: 1,
          flexShrink: 1,
          flexBasis: 220,
          gap: 8,
        }}
      >
        <View style={{ paddingTop: 2 }}>
          <Icon name={icon} size={15} color={ink} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 5 }}>{children}</View>
      </View>
      {action}
    </View>
  );
}

export function ModelTransitionBar({
  theme,
  fromModel,
  toModel,
  singleModel,
}: {
  theme: PluginTheme;
  fromModel: string;
  toModel: string;
  singleModel: boolean;
}) {
  const tokens = resolveUiTokens(theme, false);
  const pill = {
    flexShrink: 1,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
    borderWidth: 1,
    maxWidth: "100%" as const,
  };
  const modelText = {
    fontFamily: MONO_FONT,
    fontSize: tokens.code,
    color: theme.colors.foreground,
  };
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 7,
      }}
    >
      {!singleModel ? (
        <>
          <View
            style={{
              ...pill,
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={modelText}>{fromModel}</Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted }}>→</Text>
        </>
      ) : null}
      <View
        style={{
          ...pill,
          backgroundColor: tokens.accentSoft,
          borderColor: tokens.accentBorder,
        }}
      >
        <Text style={modelText}>{toModel}</Text>
      </View>
    </View>
  );
}

export function ExecutionBranchConnector({
  columns,
  step,
  color,
  direction,
}: {
  columns: number;
  step: number;
  color: string;
  direction: "out" | "in";
}) {
  const line = { width: 2, backgroundColor: color };
  if (columns < 2) return <View style={{ ...line, height: 14 }} />;
  const outward = direction === "out";
  const busWidth = (columns - 1) * step;
  return (
    <View
      style={{
        alignItems: "center",
        flexDirection: outward ? "column" : "column-reverse",
      }}
    >
      <View style={{ ...line, height: 10 }} />
      <View style={{ width: busWidth, height: 2, backgroundColor: color }} />
      <View style={{ width: busWidth, height: 15 }}>
        {Array.from({ length: columns }, (_, index) => (
          <View
            key={index}
            style={{
              position: "absolute",
              top: 0,
              left: index * step - 2.5,
              alignItems: "center",
              flexDirection: outward ? "column" : "column-reverse",
            }}
          >
            <View style={{ ...line, height: 10 }} />
            <View
              style={{
                width: 5,
                height: 5,
                borderRadius: 3,
                backgroundColor: color,
              }}
            />
          </View>
        ))}
      </View>
    </View>
  );
}
