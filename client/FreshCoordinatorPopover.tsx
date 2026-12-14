import type {
  PluginButtonContentProps,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getConfigBundleRpc,
  type ProviderCatalogItemDto,
} from "../shared/contracts.ts";
import { UI_TEXT, type UiLanguage } from "../shared/i18n.ts";
import { concreteModels } from "./model-suggestions.ts";
import { toUiLanguage } from "./locale.ts";
import { type HoverState, MONO_FONT, resolveUiTokens } from "./ui-theme.ts";
import { ToneBadge } from "./ui-primitives.tsx";

export interface FreshCoordinatorAgentMeta {
  agentId: string;
  cwd?: string;
  provider?: string | null;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
}

export interface FreshRelaySelection {
  targetModel?: string;
  targetModeId?: string;
  targetThinkingOptionId?: string;
}

const AUTO_VALUE = "__auto__";

function formatFullModel(
  provider?: string | null,
  model?: string | null,
): string {
  if (!provider || !model) return "";
  return model.includes("/") ? model : `${provider}/${model}`;
}

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export function createFreshCoordinatorPopover(options: {
  client: PluginClientContext;
  getAgentMeta: (agentId: string) => FreshCoordinatorAgentMeta | undefined;
  isRelaying: (agentId: string) => boolean;
  onStartRelay: (
    agentId: string,
    selection: FreshRelaySelection,
  ) => Promise<void>;
}) {
  return function FreshCoordinatorPopover(props: PluginButtonContentProps) {
    const agentId = props.context === "agent" ? props.agentId : "";
    const { theme, close } = props;
    const isCompact = Boolean(props.layout?.compact);
    const tokens = resolveUiTokens(theme, isCompact);
    const lang: UiLanguage = toUiLanguage(options.client.i18n?.locale);
    const t = UI_TEXT[lang];
    const meta = options.getAgentMeta(agentId);

    const currentProvider = meta?.provider ?? "";
    const currentFullModel = formatFullModel(meta?.provider, meta?.model);
    const currentModeId = meta?.currentModeId ?? "";
    const currentThinkingId = meta?.thinkingOptionId ?? "";

    const [providers, setProviders] = useState<ProviderCatalogItemDto[]>([]);
    const [loading, setLoading] = useState(true);
    const [selectedProvider, setSelectedProvider] =
      useState<string>(currentProvider);
    const [selectedModel, setSelectedModel] =
      useState<string>(currentFullModel);
    const [selectedThinking, setSelectedThinking] = useState<string>(
      currentThinkingId || AUTO_VALUE,
    );
    const [selectedMode, setSelectedMode] = useState<string>(
      currentModeId || AUTO_VALUE,
    );
    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);

    useEffect(() => {
      let alive = true;
      setLoading(true);
      void options.client
        .rpc(getConfigBundleRpc, meta?.cwd ? { cwd: meta.cwd } : {})
        .then((bundle) => {
          if (!alive) return;
          const list = Array.isArray(bundle?.providers) ? bundle.providers : [];
          setProviders(
            list.map((entry) => ({ ...entry, models: concreteModels(entry) })),
          );
          setLoading(false);
        })
        .catch(() => {
          if (!alive) return;
          setLoading(false);
        });
      return () => {
        alive = false;
      };
    }, [meta?.cwd]);

    const availableProviders = useMemo(() => {
      const withModels = providers.filter(
        (p) =>
          p.models.length > 0 ||
          (p.provider === currentProvider && currentFullModel),
      );
      return [...withModels].sort((a, b) => {
        if (a.provider === currentProvider) return -1;
        if (b.provider === currentProvider) return 1;
        if (a.ready !== b.ready) return a.ready ? -1 : 1;
        return a.label.localeCompare(b.label);
      });
    }, [providers, currentProvider, currentFullModel]);

    const activeProviderEntry = useMemo(
      () => availableProviders.find((p) => p.provider === selectedProvider),
      [availableProviders, selectedProvider],
    );

    const modelOptions = activeProviderEntry?.models ?? [];
    const activeModelMeta = useMemo(
      () => modelOptions.find((m) => m.fullId === selectedModel),
      [modelOptions, selectedModel],
    );

    const thinkingChoices = useMemo(() => {
      if (activeModelMeta && activeModelMeta.thinkingOptions.length > 0) {
        return activeModelMeta.thinkingOptions.map((opt) => ({
          id: opt.id,
          label: capitalize(opt.label),
        }));
      }
      return [];
    }, [activeModelMeta]);

    const modeChoices = useMemo(() => {
      if (!activeProviderEntry) return [];
      if (
        activeProviderEntry.modeOptions &&
        activeProviderEntry.modeOptions.length > 0
      ) {
        return activeProviderEntry.modeOptions.map((m) => ({
          id: m.id,
          label: m.label || m.id,
        }));
      }
      return activeProviderEntry.modes.map((id) => ({ id, label: id }));
    }, [activeProviderEntry]);

    const handleSelectProvider = (entry: ProviderCatalogItemDto) => {
      setSelectedProvider(entry.provider);
      setErrorText(null);
      if (entry.provider === currentProvider && currentFullModel) {
        setSelectedModel(currentFullModel);
        setSelectedThinking(currentThinkingId || AUTO_VALUE);
        setSelectedMode(currentModeId || AUTO_VALUE);
        return;
      }
      const nextModel =
        entry.models.find((m) => m.isDefault) ?? entry.models[0];
      setSelectedModel(nextModel.fullId);
      setSelectedThinking(AUTO_VALUE);
      setSelectedMode(AUTO_VALUE);
    };

    const handleSelectModel = (fullId: string) => {
      setSelectedModel(fullId);
      setErrorText(null);
      if (fullId === currentFullModel) {
        setSelectedThinking(currentThinkingId || AUTO_VALUE);
      } else {
        setSelectedThinking(AUTO_VALUE);
      }
    };

    const isSameSelection =
      (!selectedModel || selectedModel === currentFullModel) &&
      (selectedMode === AUTO_VALUE || selectedMode === currentModeId) &&
      (selectedThinking === AUTO_VALUE ||
        selectedThinking === currentThinkingId);

    const busy = submitting || options.isRelaying(agentId);

    const handleConfirm = async () => {
      if (!agentId || submitting || options.isRelaying(agentId)) return;
      setSubmitting(true);
      setErrorText(null);
      const selection: FreshRelaySelection = {};
      if (selectedModel && selectedModel !== currentFullModel) {
        selection.targetModel = selectedModel;
      }
      if (selectedMode !== AUTO_VALUE) {
        if (
          selectedMode !== currentModeId ||
          selectedProvider !== currentProvider
        ) {
          selection.targetModeId = selectedMode;
        }
      }
      if (selectedThinking !== AUTO_VALUE) {
        if (
          selectedThinking !== currentThinkingId ||
          selectedModel !== currentFullModel
        ) {
          selection.targetThinkingOptionId = selectedThinking;
        }
      }
      try {
        await options.onStartRelay(agentId, selection);
        close();
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    };

    const chipStyle =
      (selected: boolean) =>
      ({ hovered }: HoverState) => ({
        maxWidth: "100%" as const,
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: selected
          ? theme.colors.accent
          : hovered
            ? tokens.accentBorder
            : theme.colors.border,
        backgroundColor: selected
          ? theme.colors.accent
          : hovered
            ? tokens.accentSoft
            : theme.colors.surface0,
        opacity: selected && hovered ? 0.9 : 1,
      });

    const chipTextStyle = (selected: boolean) => ({
      color: selected ? theme.colors.accentForeground : theme.colors.foreground,
      fontSize: 11.5,
      fontWeight: (selected ? "700" : "500") as "700" | "500",
    });

    return (
      <View
        style={{
          width: isCompact ? 280 : 316,
          maxHeight: 440,
          maxWidth: "100%",
          padding: 12,
          gap: 8,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 13,
                fontWeight: "700",
              }}
            >
              {t.freshPopoverTitle}
            </Text>
          </View>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11.5,
              lineHeight: 16,
            }}
          >
            {t.freshPopoverHint}
          </Text>
        </View>

        <ScrollView style={{ maxHeight: isCompact ? 200 : 230, flexShrink: 1 }}>
          <View style={{ gap: 10 }}>
            {loading && availableProviders.length === 0 ? (
              <View style={{ alignItems: "flex-start" }}>
                <ToneBadge
                  theme={theme}
                  tone="accent"
                  dot
                  label={t.freshPopoverLoading}
                />
              </View>
            ) : null}

            {availableProviders.length > 0 ? (
              <View style={{ gap: 5 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {t.freshPopoverProviderLabel}
                </Text>
                <View
                  style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}
                >
                  {availableProviders.map((entry) => {
                    const selected = entry.provider === selectedProvider;
                    return (
                      <Pressable
                        key={entry.provider}
                        accessibilityRole="button"
                        onPress={() => handleSelectProvider(entry)}
                        style={chipStyle(selected)}
                      >
                        <Text style={chipTextStyle(selected)}>
                          {entry.label || entry.provider}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {modelOptions.length > 0 ? (
              <View style={{ gap: 5 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {t.freshPopoverModelLabel}
                </Text>
                <View
                  style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}
                >
                  {modelOptions.map((m) => {
                    const selected = m.fullId === selectedModel;
                    return (
                      <Pressable
                        key={m.fullId}
                        accessibilityRole="button"
                        onPress={() => handleSelectModel(m.fullId)}
                        style={chipStyle(selected)}
                      >
                        <Text
                          style={{
                            ...chipTextStyle(selected),
                            fontFamily: MONO_FONT,
                          }}
                        >
                          {m.label || m.id}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {thinkingChoices.length > 0 ? (
              <View style={{ gap: 5 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {t.freshPopoverThinkingLabel}
                </Text>
                <View
                  style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setSelectedThinking(AUTO_VALUE)}
                    style={chipStyle(selectedThinking === AUTO_VALUE)}
                  >
                    <Text
                      style={chipTextStyle(selectedThinking === AUTO_VALUE)}
                    >
                      {t.freshPopoverModelDefault}
                    </Text>
                  </Pressable>
                  {thinkingChoices.map((opt) => {
                    const selected = selectedThinking === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        accessibilityRole="button"
                        onPress={() => setSelectedThinking(opt.id)}
                        style={chipStyle(selected)}
                      >
                        <Text style={chipTextStyle(selected)}>{opt.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {modeChoices.length > 0 ? (
              <View style={{ gap: 5 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {t.freshPopoverModeLabel}
                </Text>
                <View
                  style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setSelectedMode(AUTO_VALUE)}
                    style={chipStyle(selectedMode === AUTO_VALUE)}
                  >
                    <Text style={chipTextStyle(selectedMode === AUTO_VALUE)}>
                      {t.freshPopoverModeAuto}
                    </Text>
                  </Pressable>
                  {modeChoices.map((m) => {
                    const selected = selectedMode === m.id;
                    return (
                      <Pressable
                        key={m.id}
                        accessibilityRole="button"
                        onPress={() => setSelectedMode(m.id)}
                        style={chipStyle(selected)}
                      >
                        <Text style={chipTextStyle(selected)}>{m.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>
        </ScrollView>

        {errorText ? (
          <Text
            accessibilityLabel={errorText}
            style={{
              color: theme.colors.statusDanger,
              fontSize: 11.5,
            }}
          >
            {errorText}
          </Text>
        ) : null}

        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => handleConfirm()}
          style={({ hovered }: HoverState) => ({
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
            opacity: busy ? 0.6 : hovered ? 0.9 : 1,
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
              flexShrink: 1,
              textAlign: "center",
              fontSize: 12.5,
              fontWeight: "700",
            }}
          >
            {busy
              ? t.freshPopoverStartingBtn
              : isSameSelection && currentFullModel
                ? t.freshPopoverStartCurrentBtn
                : t.freshPopoverStartBtn}
          </Text>
        </Pressable>
      </View>
    );
  };
}
