import type {
  PluginButtonContentProps,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getConfigBundleRpc,
  setConversationPresetRpc,
  type TeamPresetDto,
} from "../shared/contracts.ts";
import { UI_TEXT, type UiLanguage } from "../shared/i18n.ts";
import { toUiLanguage } from "./locale.ts";
import { type HoverState, MONO_FONT, resolveUiTokens } from "./ui-theme.ts";
import { ToneBadge } from "./ui-primitives.tsx";

export interface PresetSwitcherAgentMeta {
  agentId: string;
  cwd?: string;
  teamOverride?: string | null;
}

const AUTO_MODEL_VALUE = "auto";

function isUnsetModel(model?: string): boolean {
  return !model || model === AUTO_MODEL_VALUE;
}

function hasUnsetRequiredRole(preset: TeamPresetDto): boolean {
  return (
    isUnsetModel(preset.developer?.model) ||
    isUnsetModel(preset.expert?.model) ||
    preset.codeReviewers.some((role) => isUnsetModel(role?.model)) ||
    (preset.separatePlanReviewers === true &&
      preset.planReviewers.some((role) => isUnsetModel(role?.model)))
  );
}

function formatDevModelLabel(model: string | undefined, unsetLabel: string) {
  if (isUnsetModel(model)) return unsetLabel;
  return model!;
}

export function createPresetSwitcherPopover(options: {
  client: PluginClientContext;
  getAgentMeta: (agentId: string) => PresetSwitcherAgentMeta | undefined;
  onPresetUpdated?: (agentId: string, overrideTeamName: string | null) => void;
}) {
  return function SwitchPresetPopover(props: PluginButtonContentProps) {
    const agentId = props.context === "agent" ? props.agentId : "";
    const { theme, layout, close } = props;
    const lang: UiLanguage = toUiLanguage(options.client.i18n?.locale);
    const t = UI_TEXT[lang];
    const meta = options.getAgentMeta(agentId);

    const [teams, setTeams] = useState<Record<string, TeamPresetDto>>({});
    const [defaultPresetName, setDefaultPresetName] = useState<string>("");
    const [currentOverride, setCurrentOverride] = useState<string | null>(
      meta?.teamOverride ?? null,
    );
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [warningText, setWarningText] = useState<string | null>(null);

    useEffect(() => {
      setCurrentOverride(meta?.teamOverride ?? null);
    }, [meta?.teamOverride]);

    useEffect(() => {
      let alive = true;
      setLoading(true);
      setLoadError(null);
      void options.client
        .rpc(getConfigBundleRpc, meta?.cwd ? { cwd: meta.cwd } : {})
        .then((bundle) => {
          if (!alive) return;
          const nextTeams = bundle?.config?.teams ?? {};
          const names = Object.keys(nextTeams);
          setTeams(nextTeams);
          setDefaultPresetName(
            bundle?.effectiveTeamName ||
              bundle?.config?.default ||
              names[0] ||
              "",
          );
          setLoading(false);
        })
        .catch(() => {
          if (!alive) return;
          setLoadError(t.presetPopoverLoadError);
          setLoading(false);
        });
      return () => {
        alive = false;
      };
    }, [meta?.cwd, t.presetPopoverLoadError]);

    const presetEntries = useMemo(() => Object.entries(teams), [teams]);
    const activePresetName =
      currentOverride && teams[currentOverride]
        ? currentOverride
        : currentOverride || defaultPresetName;

    const handleSelectPreset = async (targetPreset: string | null) => {
      if (!agentId || submitting) return;
      setSubmitting(true);
      setErrorText(null);
      setWarningText(null);
      try {
        const res = await options.client.rpc(setConversationPresetRpc, {
          agentId,
          ...(meta?.cwd ? { cwd: meta.cwd } : {}),
          preset: targetPreset,
          language: lang,
        });
        setCurrentOverride(res.overrideTeamName);
        options.onPresetUpdated?.(agentId, res.overrideTeamName);
        if (res.unsetRoles.length > 0) {
          const sep = lang === "zh" ? "、" : ", ";
          setWarningText(
            t.presetPopoverUnsetNotice(
              res.effectiveTeamName,
              res.unsetRoles.join(sep),
            ),
          );
        } else {
          close();
        }
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    };

    const isCompact = Boolean(layout?.compact);
    const tokens = resolveUiTokens(theme, isCompact);

    return (
      <View
        style={{
          width: isCompact ? 276 : 320,
          maxHeight: 440,
          maxWidth: "100%",
          padding: 12,
          gap: 8,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Layers" size={14} color={theme.colors.accent} />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 13,
                fontWeight: "700",
              }}
            >
              {t.presetPopoverTitle}
            </Text>
          </View>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11.5,
              lineHeight: 16,
            }}
          >
            {t.presetPopoverHint}
          </Text>
        </View>

        {activePresetName ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: 10,
              paddingVertical: 7,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <View style={{ flexShrink: 1, gap: 1 }}>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 10.5,
                  fontWeight: "600",
                }}
              >
                {t.presetPopoverActiveLabel}
              </Text>
              <Text
                numberOfLines={1}
                accessibilityLabel={activePresetName}
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12.5,
                  fontWeight: "700",
                }}
              >
                {activePresetName}
              </Text>
            </View>
            <ToneBadge
              theme={theme}
              tone={currentOverride ? "accent" : "neutral"}
              label={
                currentOverride
                  ? t.presetPopoverPinnedBadge
                  : t.presetPopoverDefaultBadge
              }
            />
          </View>
        ) : null}

        <ScrollView style={{ maxHeight: isCompact ? 190 : 210, flexShrink: 1 }}>
          <View style={{ gap: 7 }}>
            {loading && presetEntries.length === 0 ? (
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                }}
              >
                {t.presetPopoverLoading}
              </Text>
            ) : null}

            {!loading && loadError && presetEntries.length === 0 ? (
              <Text
                style={{
                  color: theme.colors.statusDanger,
                  fontSize: 11.5,
                }}
              >
                {loadError}
              </Text>
            ) : null}

            {!loading && !loadError && presetEntries.length === 0 ? (
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                }}
              >
                {t.presetPopoverEmpty}
              </Text>
            ) : null}

            {presetEntries.map(([name, preset]) => {
              const isActive = name === activePresetName;
              const isDefault = name === defaultPresetName;
              const incomplete = hasUnsetRequiredRole(preset);
              const hasDevops = !isUnsetModel(preset.devops?.model);
              const summary = t.presetPopoverSummary(
                formatDevModelLabel(
                  preset.developer?.model,
                  t.presetPopoverUnsetShort,
                ),
                preset.codeReviewers.length,
                hasDevops,
              );
              return (
                <Pressable
                  key={name}
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => handleSelectPreset(name)}
                  style={({ hovered }: HoverState) => ({
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: isActive
                      ? theme.colors.accent
                      : theme.colors.border,
                    backgroundColor:
                      hovered && !submitting
                        ? theme.colors.surface2
                        : isActive
                          ? tokens.accentSoft
                          : theme.colors.surface1,
                    opacity: submitting ? 0.65 : 1,
                    gap: 4,
                  })}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        flexShrink: 1,
                        flexWrap: "wrap",
                        gap: 5,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        accessibilityLabel={name}
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 12.5,
                          fontWeight: isActive ? "700" : "600",
                        }}
                      >
                        {name}
                      </Text>
                      {isDefault ? (
                        <ToneBadge
                          theme={theme}
                          tone="neutral"
                          label={t.isGlobalDefault}
                        />
                      ) : null}
                      {incomplete ? (
                        <ToneBadge
                          theme={theme}
                          tone="warning"
                          label={t.presetPopoverIncompleteBadge}
                        />
                      ) : null}
                    </View>
                    {isActive ? (
                      <Icon
                        name="Check"
                        size={14}
                        color={theme.colors.accent}
                      />
                    ) : null}
                  </View>
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                      lineHeight: 15,
                      fontFamily: MONO_FONT,
                    }}
                  >
                    {summary}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        {warningText ? (
          <Text
            accessibilityLabel={warningText}
            style={{
              color: theme.colors.statusWarning,
              fontSize: 11.5,
              lineHeight: 16,
            }}
          >
            {warningText}
          </Text>
        ) : null}

        {errorText ? (
          <Text
            accessibilityLabel={errorText}
            style={{
              color: theme.colors.statusDanger,
              fontSize: 11.5,
              lineHeight: 16,
            }}
          >
            {errorText}
          </Text>
        ) : null}

        {currentOverride ? (
          <Pressable
            accessibilityRole="button"
            disabled={submitting}
            onPress={() => handleSelectPreset(null)}
            style={({ hovered }: HoverState) => ({
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor:
                hovered && !submitting
                  ? tokens.accentSoft
                  : theme.colors.surface2,
              opacity: submitting ? 0.6 : 1,
              gap: 2,
            })}
          >
            <View
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Icon
                name="RotateCcw"
                size={13}
                color={theme.colors.foreground}
              />
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {t.presetPopoverFollowDefaultBtn}
              </Text>
            </View>
            {defaultPresetName ? (
              <Text
                numberOfLines={1}
                accessibilityLabel={t.presetPopoverFollowDefaultHint(
                  defaultPresetName,
                )}
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {t.presetPopoverFollowDefaultHint(defaultPresetName)}
              </Text>
            ) : null}
          </Pressable>
        ) : null}
      </View>
    );
  };
}
