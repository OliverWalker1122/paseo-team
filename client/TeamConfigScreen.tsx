import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  ScrollView,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import {
  Pressable,
  type PressableStateCallbackType,
  Text,
  View,
} from "react-native";
import {
  type BaseRoleModelSpecDto,
  type ConfigBundleDto,
  type CoordinatorFailoverConfigDto,
  type CoordinatorFailoverStrategyDto,
  getConfigBundleRpc,
  type PaseoTeamConfigDto,
  type ProviderCatalogItemDto,
  type ProviderModeChoiceDto,
  type ProviderModelOptionDto,
  type RoleModelSpecDto,
  saveConfigRpc,
  type TeamPresetDto,
} from "../shared/contracts.ts";
import { UI_TEXT, type UiLanguage } from "../shared/i18n.ts";
import { useUiLanguage } from "./locale.ts";

/** react-native-web adds `hovered` to the Pressable state on pointer devices. */
type HoverState = PressableStateCallbackType & { hovered?: boolean };

const AUTO_EFFORT = "auto";
const AUTO_MODE = "auto_default";
const MODEL_BUTTON_WIDTH = 196;
const EFFORT_BUTTON_WIDTH = 96;
const MODE_BUTTON_WIDTH = 122;

function findModelMeta(
  fullId: string,
  providers: ProviderCatalogItemDto[],
): ProviderModelOptionDto | undefined {
  for (const p of providers) {
    const found = p.models.find((m) => m.fullId === fullId);
    if (found) return found;
  }
  return undefined;
}

function formatModelButtonLabel(
  modelValue: string,
  providers: ProviderCatalogItemDto[],
  lang: UiLanguage,
): string {
  const t = UI_TEXT[lang];
  // "auto" is the stored marker for a role nobody has picked a model for yet.
  if (!modelValue || modelValue === "auto") return t.unsetModelLabel;
  const meta = findModelMeta(modelValue, providers);
  if (meta) {
    const prov = modelValue.split("/")[0] ?? "";
    return `${prov} / ${meta.label || meta.id}`;
  }
  return modelValue;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function pickCrossProviderModel(
  providers: ProviderCatalogItemDto[],
  excludeModels: Array<string | undefined>,
): string {
  const usedProviders = new Set(
    excludeModels
      .filter((m): m is string => Boolean(m && m !== "auto"))
      .map((m) => m.split("/")[0] ?? ""),
  );
  for (const p of providers) {
    if (!p.ready || usedProviders.has(p.provider)) continue;
    const defaultModel = p.models.find((m) => m.isDefault) ?? p.models[0];
    if (defaultModel) return defaultModel.fullId;
  }
  for (const p of providers) {
    if (!p.ready) continue;
    const defaultModel = p.models.find((m) => m.isDefault) ?? p.models[0];
    if (defaultModel) return defaultModel.fullId;
  }
  for (const p of providers) {
    if (usedProviders.has(p.provider)) continue;
    const defaultModel = p.models.find((m) => m.isDefault) ?? p.models[0];
    if (defaultModel) return defaultModel.fullId;
  }
  for (const p of providers) {
    const defaultModel = p.models.find((m) => m.isDefault) ?? p.models[0];
    if (defaultModel) return defaultModel.fullId;
  }
  return "auto";
}

function effortChoicesFor(
  spec: BaseRoleModelSpecDto | RoleModelSpecDto | null,
  providers: ProviderCatalogItemDto[],
): { id: string; label: string }[] {
  if (!spec || !spec.model || spec.model === "auto") return [];
  const meta = findModelMeta(spec.model, providers);
  if (meta && meta.thinkingOptions.length > 0) {
    // Providers disagree on casing ("high" vs "High"); show one style.
    return meta.thinkingOptions.map((o) => ({
      id: o.id,
      label: capitalize(o.label),
    }));
  }
  return [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
  ];
}

function modeChoicesFor(
  spec: BaseRoleModelSpecDto | RoleModelSpecDto | null,
  providers: ProviderCatalogItemDto[],
): ProviderModeChoiceDto[] {
  if (!spec || !spec.model || spec.model === "auto") return [];
  const providerId = spec.model.split("/")[0] ?? "";
  const entry = providers.find((p) => p.provider === providerId);
  if (!entry) return [];
  if (entry.modeOptions && entry.modeOptions.length > 0) {
    return entry.modeOptions;
  }
  return entry.modes.map((id) => ({ id, label: capitalize(id) }));
}

function isDangerousModeId(modeId: string): boolean {
  return modeId === "full-access" || modeId === "bypassPermissions";
}

function PickerButton({
  theme,
  label,
  width,
  icon,
  tone,
  muted,
  disabled,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  width: number;
  icon?: string;
  tone?: "warning";
  muted?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const fg =
    tone === "warning"
      ? theme.colors.statusWarning
      : muted
        ? theme.colors.foregroundMuted
        : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 6,
        width,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 7,
        borderWidth: 1,
        borderColor:
          tone === "warning" ? theme.colors.statusWarning : theme.colors.border,
        backgroundColor:
          hovered && !disabled ? theme.colors.surface2 : theme.colors.surface1,
        opacity: disabled ? 0.55 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={13} color={fg} /> : null}
      <Text
        numberOfLines={1}
        style={{
          flex: 1,
          color: fg,
          fontSize: 12,
          fontWeight: "500",
        }}
      >
        {label}
      </Text>
      {disabled ? null : (
        <Icon
          name="ChevronsUpDown"
          size={13}
          color={theme.colors.foregroundMuted}
        />
      )}
    </Pressable>
  );
}

function OptionRow({
  theme,
  title,
  subtitle,
  selected,
  onPress,
}: {
  theme: PluginTheme;
  title: string;
  subtitle?: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 7,
        backgroundColor: selected
          ? theme.colors.surface2
          : hovered
            ? theme.colors.surface1
            : "transparent",
      })}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foreground,
            fontSize: 13,
            fontWeight: selected ? "600" : "400",
          }}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>
      {selected ? (
        <Icon name="Check" size={14} color={theme.colors.accent} />
      ) : null}
    </Pressable>
  );
}

function GroupLabel({ theme, text }: { theme: PluginTheme; text: string }) {
  return (
    <Text
      style={{
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600",
        paddingHorizontal: 10,
        paddingTop: 8,
        paddingBottom: 2,
      }}
    >
      {text}
    </Text>
  );
}

/** One settings row per role: model + effort + mode pickers, plus optional collapsible backups and remove button. */
function RoleModelRow({
  theme,
  compact,
  lang,
  title,
  hint,
  spec,
  providers,
  fallbacks,
  onFallbacksChange,
  onRemove,
  onChange,
}: {
  theme: PluginTheme;
  compact: boolean;
  lang: UiLanguage;
  title: string;
  hint?: string;
  spec: RoleModelSpecDto | BaseRoleModelSpecDto | null;
  providers: ProviderCatalogItemDto[];
  fallbacks?: BaseRoleModelSpecDto[];
  onFallbacksChange?: (next: BaseRoleModelSpecDto[]) => void;
  onRemove?: () => void;
  onChange: (next: RoleModelSpecDto | null) => void;
}) {
  const t = UI_TEXT[lang];
  const [modelOpen, setModelOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const [modeOpen, setModeOpen] = useState(false);
  const [fallbacksOpen, setFallbacksOpen] = useState(false);
  const [query, setQuery] = useState("");

  const roleFallbacks = fallbacks ?? [];
  const currentModel = spec?.model || "auto";
  const effortChoices = useMemo(
    () => effortChoicesFor(spec, providers),
    [spec, providers],
  );
  const currentEffort = spec?.thinking || AUTO_EFFORT;
  const effortLabel =
    effortChoices.length === 0
      ? t.effortDefault
      : currentEffort === AUTO_EFFORT
        ? t.effortDefault
        : (effortChoices.find((c) => c.id === currentEffort)?.label ??
          capitalize(currentEffort));

  const modeChoices = useMemo(
    () => modeChoicesFor(spec, providers),
    [spec, providers],
  );
  const currentMode = spec?.mode || AUTO_MODE;
  const modeLabel =
    modeChoices.length === 0
      ? t.modeDefault
      : currentMode === AUTO_MODE
        ? t.modeDefault
        : (modeChoices.find((c) => c.id === currentMode)?.label ?? currentMode);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return providers
      .map((prov) => ({
        provider: prov.provider,
        label: prov.label,
        ready: prov.ready,
        models: prov.models.filter(
          (m) =>
            !q ||
            m.fullId.toLowerCase().includes(q) ||
            m.label.toLowerCase().includes(q) ||
            prov.label.toLowerCase().includes(q),
        ),
      }))
      .filter((g) => g.models.length > 0 || (!q && g.ready));
  }, [providers, query]);

  const preservedFallbacks =
    spec && "fallbacks" in spec && spec.fallbacks && spec.fallbacks.length > 0
      ? { fallbacks: spec.fallbacks }
      : {};

  const selectModel = (nextModel: string) => {
    setModelOpen(false);
    setQuery("");
    const nextMeta = findModelMeta(nextModel, providers);
    const keepThinking =
      spec?.thinking &&
      (!nextMeta ||
        nextMeta.thinkingOptions.length === 0 ||
        nextMeta.thinkingOptions.some((opt) => opt.id === spec.thinking))
        ? spec.thinking
        : nextMeta?.defaultThinkingId;
    const nextProviderId = nextModel.split("/")[0] ?? "";
    const nextProvider = providers.find((p) => p.provider === nextProviderId);
    const keepMode =
      spec?.mode && nextProvider && nextProvider.modes.includes(spec.mode)
        ? spec.mode
        : undefined;
    onChange({
      model: nextModel,
      ...(keepThinking ? { thinking: keepThinking } : {}),
      ...(keepMode ? { mode: keepMode } : {}),
      ...preservedFallbacks,
    });
  };

  const selectEffort = (id: string) => {
    setEffortOpen(false);
    if (!spec) return;
    onChange({
      model: spec.model,
      ...(id === AUTO_EFFORT ? {} : { thinking: id }),
      ...(spec.mode ? { mode: spec.mode } : {}),
      ...preservedFallbacks,
    });
  };

  const selectMode = (id: string) => {
    setModeOpen(false);
    if (!spec) return;
    onChange({
      model: spec.model,
      ...(spec.thinking ? { thinking: spec.thinking } : {}),
      ...(id === AUTO_MODE ? {} : { mode: id }),
      ...preservedFallbacks,
    });
  };

  return (
    <View>
      <SettingsRow label={title} {...(hint ? { hint } : {})}>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: compact ? "flex-start" : "flex-end",
            gap: 6,
          }}
        >
          <PickerButton
            theme={theme}
            width={compact ? 190 : MODEL_BUTTON_WIDTH}
            label={formatModelButtonLabel(currentModel, providers, lang)}
            onPress={() => setModelOpen(true)}
          />
          <PickerButton
            theme={theme}
            width={EFFORT_BUTTON_WIDTH}
            muted={effortChoices.length === 0 || currentEffort === AUTO_EFFORT}
            disabled={effortChoices.length === 0}
            label={effortLabel}
            onPress={() => setEffortOpen(true)}
          />
          <PickerButton
            theme={theme}
            width={MODE_BUTTON_WIDTH}
            icon={isDangerousModeId(currentMode) ? "ShieldOff" : "ShieldCheck"}
            tone={isDangerousModeId(currentMode) ? "warning" : undefined}
            muted={modeChoices.length === 0 || currentMode === AUTO_MODE}
            disabled={modeChoices.length === 0}
            label={modeLabel}
            onPress={() => setModeOpen(true)}
          />
          {onFallbacksChange ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${title} · ${t.roleFallbacksBtn(roleFallbacks.length)}`}
              onPress={() => setFallbacksOpen((prev) => !prev)}
              style={({ hovered }: HoverState) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 9,
                paddingVertical: 7,
                borderRadius: 7,
                borderWidth: 1,
                borderColor:
                  fallbacksOpen || roleFallbacks.length > 0
                    ? theme.colors.accent
                    : theme.colors.border,
                backgroundColor:
                  hovered || fallbacksOpen
                    ? theme.colors.surface2
                    : theme.colors.surface1,
              })}
            >
              <Icon
                name={fallbacksOpen ? "ChevronDown" : "ChevronRight"}
                size={13}
                color={
                  roleFallbacks.length > 0
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
              />
              <Text
                numberOfLines={1}
                style={{
                  color:
                    roleFallbacks.length > 0
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "500",
                }}
              >
                {t.roleFallbacksBtn(roleFallbacks.length)}
              </Text>
            </Pressable>
          ) : null}
          {onRemove ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t.removeRoleBtn} · ${title}`}
              onPress={onRemove}
              style={({ hovered }: HoverState) => ({
                alignItems: "center",
                justifyContent: "center",
                width: 30,
                height: 30,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: hovered
                  ? theme.colors.statusDanger
                  : theme.colors.border,
                backgroundColor: hovered
                  ? theme.colors.surface2
                  : theme.colors.surface1,
              })}
            >
              <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
            </Pressable>
          ) : null}
        </View>

        <Modal
          title={`${t.selectModelTitle} · ${title}`}
          open={modelOpen}
          onOpenChange={setModelOpen}
        >
          <Modal.Content contentContainerStyle={{ gap: 4 }}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t.searchModelPlaceholder}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                color: theme.colors.foreground,
                fontSize: 13,
                paddingHorizontal: 10,
                paddingVertical: 8,
                marginBottom: 6,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            />

            {filteredGroups.length === 0 ? (
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                  padding: 10,
                }}
              >
                {t.noMatchingModels}
              </Text>
            ) : (
              filteredGroups.map((group) => (
                <View key={group.provider}>
                  <GroupLabel theme={theme} text={group.label} />
                  {group.models.length === 0 ? (
                    <OptionRow
                      theme={theme}
                      title={t.providerDefaultModel}
                      subtitle={group.provider}
                      selected={currentModel === group.provider}
                      onPress={() => selectModel(group.provider)}
                    />
                  ) : (
                    group.models.map((m) => (
                      <OptionRow
                        key={m.fullId}
                        theme={theme}
                        title={m.label}
                        subtitle={m.fullId}
                        selected={currentModel === m.fullId}
                        onPress={() => selectModel(m.fullId)}
                      />
                    ))
                  )}
                </View>
              ))
            )}
          </Modal.Content>
        </Modal>

        <Modal
          title={`${t.effortLabel} · ${title}`}
          open={effortOpen}
          onOpenChange={setEffortOpen}
        >
          <Modal.Content contentContainerStyle={{ gap: 2 }}>
            {[
              { id: AUTO_EFFORT, label: t.effortDefault },
              ...effortChoices,
            ].map((choice) => (
              <OptionRow
                key={choice.id}
                theme={theme}
                title={choice.label}
                selected={currentEffort === choice.id}
                onPress={() => selectEffort(choice.id)}
              />
            ))}
          </Modal.Content>
        </Modal>

        <Modal
          title={`${t.modeLabel} · ${title}`}
          open={modeOpen}
          onOpenChange={setModeOpen}
        >
          <Modal.Content contentContainerStyle={{ gap: 2 }}>
            {[
              {
                id: AUTO_MODE,
                label: t.modeDefaultOption,
                description: t.modeDefaultDesc,
              },
              ...modeChoices,
            ].map((choice) => (
              <OptionRow
                key={choice.id}
                theme={theme}
                title={choice.label}
                subtitle={choice.description ?? choice.id}
                selected={currentMode === choice.id}
                onPress={() => selectMode(choice.id)}
              />
            ))}
          </Modal.Content>
        </Modal>
      </SettingsRow>

      {onFallbacksChange && fallbacksOpen ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            paddingLeft: compact ? 10 : 20,
            paddingRight: 8,
            paddingVertical: 8,
            gap: 4,
          }}
        >
          {roleFallbacks.length === 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
                paddingHorizontal: 8,
                paddingVertical: 4,
              }}
            >
              <Text
                style={{
                  flex: 1,
                  minWidth: 180,
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                }}
              >
                {t.roleFallbacksEmpty}
              </Text>
              <ActionButton
                theme={theme}
                icon="Plus"
                label={t.failoverAddFallback}
                onPress={() => {
                  const initial = pickCrossProviderModel(providers, [
                    spec?.model,
                  ]);
                  onFallbacksChange([{ model: initial }]);
                }}
              />
            </View>
          ) : (
            <>
              {roleFallbacks.map((fb, idx) => (
                <RoleModelRow
                  key={`${title}-fb-${idx}`}
                  theme={theme}
                  compact={compact}
                  lang={lang}
                  title={t.roleFallbackSlot(idx)}
                  spec={fb}
                  providers={providers}
                  onChange={(next) => {
                    if (!next) return;
                    const base: BaseRoleModelSpecDto = {
                      model: next.model,
                      ...(next.thinking ? { thinking: next.thinking } : {}),
                      ...(next.mode ? { mode: next.mode } : {}),
                    };
                    onFallbacksChange(
                      roleFallbacks.map((item, i) => (i === idx ? base : item)),
                    );
                  }}
                  onRemove={() =>
                    onFallbacksChange(roleFallbacks.filter((_, i) => i !== idx))
                  }
                />
              ))}
              {roleFallbacks.length < 4 ? (
                <View
                  style={{
                    flexDirection: "row",
                    justifyContent: "flex-end",
                    paddingHorizontal: 8,
                    paddingTop: 2,
                  }}
                >
                  <ActionButton
                    theme={theme}
                    icon="Plus"
                    label={t.failoverAddFallback}
                    onPress={() => {
                      const initial = pickCrossProviderModel(providers, [
                        spec?.model,
                        ...roleFallbacks.map((f) => f.model),
                      ]);
                      onFallbacksChange([...roleFallbacks, { model: initial }]);
                    }}
                  />
                </View>
              ) : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

function ActionButton({
  theme,
  label,
  icon,
  primary,
  danger,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  primary?: boolean;
  danger?: boolean;
  onPress: () => void;
}) {
  const fg = primary
    ? theme.colors.accentForeground
    : danger
      ? theme.colors.statusDanger
      : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: primary
          ? theme.colors.accent
          : hovered
            ? theme.colors.surface2
            : "transparent",
      })}
    >
      {icon ? <Icon name={icon} size={13} color={fg} /> : null}
      <Text
        style={{
          color: fg,
          fontSize: 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

// Last bundle per cwd: reopening Team renders at once and refreshes in the background.
const bundleCache = new Map<string, ConfigBundleDto>();

function initialTeamName(res: ConfigBundleDto): string {
  return (
    res.effectiveTeamName ??
    res.config.default ??
    Object.keys(res.config.teams)[0] ??
    ""
  );
}

export function TeamConfigView({
  theme,
  compact,
  cwd,
}: {
  theme: PluginTheme;
  compact: boolean;
  cwd?: string;
}) {
  const toast = useToast();
  const lang = useUiLanguage();
  const getBundle = useRpc(getConfigBundleRpc);
  const saveBundle = useRpc(saveConfigRpc);

  const cacheKey = cwd ?? "";
  const cached = bundleCache.get(cacheKey) ?? null;
  const [bundle, setBundle] = useState<ConfigBundleDto | null>(cached);
  const [draft, setDraft] = useState<PaseoTeamConfigDto | null>(
    cached?.config ?? null,
  );
  const [selectedTeam, setSelectedTeam] = useState<string>(
    cached ? initialTeamName(cached) : "",
  );
  const [newTeamName, setNewTeamName] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [coordFallbacksOpen, setCoordFallbacksOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void getBundle(cwd ? { cwd } : {})
      .then((res) => {
        bundleCache.set(cacheKey, res);
        if (!active) return;
        setBundle(res);
        setDraft(res.config);
        setSelectedTeam((prev) =>
          prev && res.config.teams[prev] ? prev : initialTeamName(res),
        );
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [cacheKey, cwd, getBundle, toast]);

  if (!bundle || !draft) {
    return <Loading />;
  }

  const t = UI_TEXT[lang];
  const teamNames = Object.keys(draft.teams);
  const activeName = draft.teams[selectedTeam]
    ? selectedTeam
    : (teamNames[0] ?? "");
  const activePreset: TeamPresetDto | undefined = activeName
    ? draft.teams[activeName]
    : undefined;
  const isDefault = draft.default === activeName;

  const persistNextConfig = async (nextConfig: PaseoTeamConfigDto) => {
    setDraft(nextConfig);
    setSaving(true);
    try {
      const updated = await saveBundle({
        config: nextConfig,
        ...(cwd ? { cwd } : {}),
      });
      bundleCache.set(cacheKey, updated);
      setBundle(updated);
      setDraft(updated.config);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const updatePreset = (patch: Partial<TeamPresetDto>) => {
    if (!activeName || !activePreset) return;
    const merged: TeamPresetDto = { ...activePreset, ...patch };
    if (!merged.separatePlanReviewers) {
      merged.planReviewers = [...merged.codeReviewers];
    }
    void persistNextConfig({
      ...draft,
      teams: { ...draft.teams, [activeName]: merged },
    });
  };

  const cloneRoleSpec = (spec: RoleModelSpecDto): RoleModelSpecDto => ({
    ...spec,
    ...(spec.fallbacks
      ? { fallbacks: spec.fallbacks.map((f) => ({ ...f })) }
      : {}),
  });

  const handleCreatePreset = () => {
    const name = newTeamName.trim();
    if (!name) {
      toast.error(t.errEnterPresetName);
      return;
    }
    if (draft.teams[name]) {
      toast.error(t.errPresetExists(name));
      return;
    }
    const nextPreset: TeamPresetDto = activePreset
      ? {
          ...activePreset,
          developer: cloneRoleSpec(activePreset.developer),
          codeReviewers: activePreset.codeReviewers.map(cloneRoleSpec),
          planReviewers: activePreset.planReviewers.map(cloneRoleSpec),
          ...(activePreset.expert
            ? { expert: cloneRoleSpec(activePreset.expert) }
            : {}),
        }
      : {
          developer: { model: "auto" },
          codeReviewers: [{ model: "auto" }, { model: "auto" }],
          separatePlanReviewers: false,
          planReviewers: [{ model: "auto" }, { model: "auto" }],
          complexMode: "simple",
        };
    setSelectedTeam(name);
    setNewTeamName("");
    setCreateOpen(false);
    void persistNextConfig({
      ...draft,
      teams: { ...draft.teams, [name]: nextPreset },
    });
  };

  const handleDeletePreset = (name: string) => {
    setDeleteOpen(false);
    if (teamNames.length <= 1) {
      toast.error(t.errKeepOnePreset);
      return;
    }
    const nextTeams = { ...draft.teams };
    const nextProjects = { ...draft.projects };
    for (const [repo, presetName] of Object.entries(nextProjects)) {
      if (presetName === name) delete nextProjects[repo];
    }
    delete nextTeams[name];
    const nextDefault =
      draft.default && draft.default !== name
        ? draft.default
        : (Object.keys(nextTeams)[0] ?? null);
    if (selectedTeam === name) setSelectedTeam(nextDefault ?? "");
    void persistNextConfig({
      ...draft,
      default: nextDefault,
      teams: nextTeams,
      projects: nextProjects,
    });
  };

  const sameModelBlindspot =
    activePreset &&
    activePreset.developer.model !== "auto" &&
    activePreset.codeReviewers.length > 0 &&
    activePreset.codeReviewers.every(
      (r) => r.model === activePreset.developer.model,
    );

  const failover: CoordinatorFailoverConfigDto = draft.coordinatorFailover ?? {
    strategy: "off",
    fallbacks: [],
    maxHandoffs: 3,
    triggerOnOverload: false,
  };

  const updateFailover = (patch: Partial<CoordinatorFailoverConfigDto>) => {
    void persistNextConfig({
      ...draft,
      coordinatorFailover: {
        ...failover,
        ...patch,
      },
    });
  };

  const pickInitialFallbackModel = (): string =>
    pickCrossProviderModel(
      bundle.providers,
      failover.fallbacks.map((f) => f.model),
    );

  const showFallbackChain =
    failover.strategy === "handoff" ||
    failover.strategy === "handoff_then_wait";

  const hasAnyBackupConfigured =
    failover.fallbacks.length > 0 ||
    Boolean(activePreset?.developer.fallbacks?.length) ||
    Boolean(activePreset?.expert?.fallbacks?.length) ||
    Boolean(activePreset?.codeReviewers.some((r) => r.fallbacks?.length)) ||
    Boolean(activePreset?.planReviewers.some((r) => r.fallbacks?.length));

  // Deleting the default hands the default to the first remaining preset.
  const deleteFallback = isDefault
    ? (teamNames.find((name) => name !== activeName) ?? "")
    : (draft.default ?? "");

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        paddingHorizontal: compact ? 12 : 24,
        paddingVertical: compact ? 14 : 22,
      }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: 880,
          alignSelf: "center",
          gap: 22,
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
          <Text
            style={{
              flex: 1,
              color: theme.colors.foregroundMuted,
              fontSize: 13,
            }}
          >
            {t.setupIntro}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon
              name={saving ? "Loader" : "Check"}
              size={12}
              color={
                saving
                  ? theme.colors.foregroundMuted
                  : theme.colors.statusSuccess
              }
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {saving ? t.savingStatus : t.savedStatus}
            </Text>
          </View>
        </View>

        <SettingsSection
          title={t.sectionPresets}
          info={t.sectionPresetsInfo}
          trailing={
            <View style={{ flexDirection: "row", gap: 4 }}>
              <ActionButton
                theme={theme}
                icon="Plus"
                label={t.newPresetBtn}
                onPress={() => setCreateOpen(true)}
              />
              {teamNames.length > 1 ? (
                <ActionButton
                  theme={theme}
                  danger
                  icon="Trash2"
                  label={t.deletePresetBtn}
                  onPress={() => setDeleteOpen(true)}
                />
              ) : null}
            </View>
          }
        >
          <SettingsCard>
            <SettingsSelect
              label={t.presetEditing}
              value={activeName}
              options={teamNames.map((name) => ({
                value: name,
                label:
                  draft.default === name ? `${name}${t.defaultSuffix}` : name,
              }))}
              onValueChange={(value) => setSelectedTeam(value)}
            />
            {isDefault ? (
              <SettingsRow
                label={t.presetDefaultRow}
                hint={t.presetDefaultHintIs}
              >
                <Text
                  style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                >
                  {t.isGlobalDefault}
                </Text>
              </SettingsRow>
            ) : (
              <SettingsRow
                label={t.presetDefaultRow}
                hint={t.presetDefaultHintNot(draft.default ?? "")}
              >
                <ActionButton
                  theme={theme}
                  label={t.setGlobalDefault}
                  onPress={() =>
                    void persistNextConfig({ ...draft, default: activeName })
                  }
                />
              </SettingsRow>
            )}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          title={t.sectionCoordinator}
          info={t.sectionCoordinatorInfo}
        >
          <SettingsCard>
            <View>
              <SettingsRow label={t.coordRoleTitle} hint={t.coordRoleHint}>
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: compact ? "flex-start" : "flex-end",
                    gap: 6,
                  }}
                >
                  <View
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: "500",
                      }}
                    >
                      {t.coordCurrentChatBadge}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${t.coordRoleTitle} · ${t.roleFallbacksBtn(failover.fallbacks.length)}`}
                    onPress={() => setCoordFallbacksOpen((prev) => !prev)}
                    style={({ hovered }: HoverState) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 9,
                      paddingVertical: 7,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor:
                        coordFallbacksOpen || failover.fallbacks.length > 0
                          ? theme.colors.accent
                          : theme.colors.border,
                      backgroundColor:
                        hovered || coordFallbacksOpen
                          ? theme.colors.surface2
                          : theme.colors.surface1,
                    })}
                  >
                    <Icon
                      name={coordFallbacksOpen ? "ChevronDown" : "ChevronRight"}
                      size={13}
                      color={
                        failover.fallbacks.length > 0
                          ? theme.colors.accent
                          : theme.colors.foregroundMuted
                      }
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        color:
                          failover.fallbacks.length > 0
                            ? theme.colors.foreground
                            : theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: "500",
                      }}
                    >
                      {t.roleFallbacksBtn(failover.fallbacks.length)}
                    </Text>
                  </Pressable>
                </View>
              </SettingsRow>

              {coordFallbacksOpen ? (
                <View
                  style={{
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    paddingLeft: compact ? 10 : 20,
                    paddingRight: 8,
                    paddingVertical: 8,
                    gap: 4,
                  }}
                >
                  {failover.fallbacks.length === 0 ? (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 8,
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                      }}
                    >
                      <Text
                        style={{
                          flex: 1,
                          minWidth: 180,
                          color: theme.colors.foregroundMuted,
                          fontSize: 12,
                        }}
                      >
                        {t.failoverNoFallbacks}
                      </Text>
                      <ActionButton
                        theme={theme}
                        icon="Plus"
                        label={t.failoverAddFallback}
                        onPress={() => {
                          const initialModel = pickInitialFallbackModel();
                          updateFailover({
                            fallbacks: [{ model: initialModel }],
                          });
                        }}
                      />
                    </View>
                  ) : (
                    <>
                      {failover.fallbacks.map((spec, idx) => (
                        <RoleModelRow
                          key={`coord-fallback-${idx}`}
                          theme={theme}
                          compact={compact}
                          lang={lang}
                          title={t.roleFallbackSlot(idx)}
                          spec={spec}
                          providers={bundle.providers}
                          onChange={(next) => {
                            if (!next) return;
                            const base: BaseRoleModelSpecDto = {
                              model: next.model,
                              ...(next.thinking
                                ? { thinking: next.thinking }
                                : {}),
                              ...(next.mode ? { mode: next.mode } : {}),
                            };
                            const updated = failover.fallbacks.map((item, i) =>
                              i === idx ? base : item,
                            );
                            updateFailover({ fallbacks: updated });
                          }}
                          onRemove={() => {
                            const updated = failover.fallbacks.filter(
                              (_, i) => i !== idx,
                            );
                            updateFailover({ fallbacks: updated });
                          }}
                        />
                      ))}
                      {failover.fallbacks.length < 4 ? (
                        <View
                          style={{
                            flexDirection: "row",
                            justifyContent: "flex-end",
                            paddingHorizontal: 8,
                            paddingTop: 2,
                          }}
                        >
                          <ActionButton
                            theme={theme}
                            icon="Plus"
                            label={t.failoverAddFallback}
                            onPress={() => {
                              const initialModel = pickInitialFallbackModel();
                              updateFailover({
                                fallbacks: [
                                  ...failover.fallbacks,
                                  { model: initialModel },
                                ],
                              });
                            }}
                          />
                        </View>
                      ) : null}
                    </>
                  )}
                </View>
              ) : null}
            </View>
          </SettingsCard>
        </SettingsSection>

        {activePreset ? (
          <>
            <SettingsSection
              title={t.sectionDeveloper}
              info={t.sectionDeveloperInfo}
            >
              <SettingsCard>
                <RoleModelRow
                  theme={theme}
                  compact={compact}
                  lang={lang}
                  title={t.devRoleTitle}
                  hint={t.devRoleHint}
                  spec={activePreset.developer}
                  fallbacks={activePreset.developer.fallbacks}
                  providers={bundle.providers}
                  onChange={(next) => {
                    if (next) updatePreset({ developer: next });
                  }}
                  onFallbacksChange={(nextFallbacks) =>
                    updatePreset({
                      developer: {
                        ...activePreset.developer,
                        ...(nextFallbacks.length > 0
                          ? { fallbacks: nextFallbacks }
                          : { fallbacks: undefined }),
                      },
                    })
                  }
                />
              </SettingsCard>
            </SettingsSection>

            <SettingsSection
              title={t.sectionReview}
              info={t.sectionReviewInfo}
              trailing={
                <ActionButton
                  theme={theme}
                  icon="Plus"
                  label={t.addCodeReviewerBtn}
                  onPress={() => {
                    const initial = pickCrossProviderModel(bundle.providers, [
                      activePreset.developer.model,
                      ...activePreset.codeReviewers.map((r) => r.model),
                    ]);
                    updatePreset({
                      codeReviewers: [
                        ...activePreset.codeReviewers,
                        { model: initial },
                      ],
                    });
                  }}
                />
              }
            >
              <SettingsCard>
                {activePreset.codeReviewers.map((rev, idx) => (
                  <RoleModelRow
                    key={`code-rev-${idx}`}
                    theme={theme}
                    compact={compact}
                    lang={lang}
                    title={t.codeRevRoleTitle(idx)}
                    hint={t.codeRevRoleHint}
                    spec={rev}
                    fallbacks={rev.fallbacks}
                    providers={bundle.providers}
                    onChange={(next) => {
                      if (!next) return;
                      updatePreset({
                        codeReviewers: activePreset.codeReviewers.map((r, i) =>
                          i === idx ? next : r,
                        ),
                      });
                    }}
                    onFallbacksChange={(nextFallbacks) =>
                      updatePreset({
                        codeReviewers: activePreset.codeReviewers.map((r, i) =>
                          i === idx
                            ? {
                                ...r,
                                ...(nextFallbacks.length > 0
                                  ? { fallbacks: nextFallbacks }
                                  : { fallbacks: undefined }),
                              }
                            : r,
                        ),
                      })
                    }
                    onRemove={
                      activePreset.codeReviewers.length > 1
                        ? () =>
                            updatePreset({
                              codeReviewers: activePreset.codeReviewers.filter(
                                (_, i) => i !== idx,
                              ),
                            })
                        : undefined
                    }
                  />
                ))}
              </SettingsCard>
              {sameModelBlindspot ? (
                <View
                  style={{
                    flexDirection: "row",
                    gap: 6,
                    alignItems: "flex-start",
                    paddingTop: 8,
                  }}
                >
                  <Icon
                    name="AlertTriangle"
                    size={13}
                    color={theme.colors.statusWarning}
                  />
                  <Text
                    style={{
                      flex: 1,
                      color: theme.colors.statusWarning,
                      fontSize: 12,
                    }}
                  >
                    {t.sameModelHint(activePreset.developer.model)}
                  </Text>
                </View>
              ) : null}
            </SettingsSection>

            <SettingsSection
              title={t.sectionComplex}
              info={t.sectionComplexInfo}
            >
              <SettingsCard>
                <SettingsSelect
                  label={t.planAuthorLabel}
                  value={activePreset.complexMode}
                  options={[
                    { value: "simple" as const, label: t.planAuthorSimple },
                    { value: "expert" as const, label: t.planAuthorExpert },
                  ]}
                  onValueChange={(value) =>
                    updatePreset({
                      complexMode: value,
                      ...(value === "expert" && !activePreset.expert
                        ? { expert: { model: "auto" } }
                        : {}),
                    })
                  }
                />
                {activePreset.complexMode === "expert" ? (
                  <RoleModelRow
                    theme={theme}
                    compact={compact}
                    lang={lang}
                    title={t.expertRoleTitle}
                    hint={t.expertRoleHint}
                    spec={activePreset.expert ?? { model: "auto" }}
                    fallbacks={activePreset.expert?.fallbacks}
                    providers={bundle.providers}
                    onChange={(next) => {
                      if (next) updatePreset({ expert: next });
                    }}
                    onFallbacksChange={(nextFallbacks) => {
                      const base = activePreset.expert ?? { model: "auto" };
                      updatePreset({
                        expert: {
                          ...base,
                          ...(nextFallbacks.length > 0
                            ? { fallbacks: nextFallbacks }
                            : { fallbacks: undefined }),
                        },
                      });
                    }}
                  />
                ) : null}
                <SettingsSwitch
                  label={t.separatePlanRevTitle}
                  hint={t.separatePlanRevHint}
                  value={activePreset.separatePlanReviewers ?? false}
                  onValueChange={(value) =>
                    updatePreset({
                      separatePlanReviewers: value,
                      planReviewers:
                        activePreset.codeReviewers.map(cloneRoleSpec),
                    })
                  }
                />
                {activePreset.separatePlanReviewers ? (
                  <>
                    {activePreset.planReviewers.map((rev, idx) => (
                      <RoleModelRow
                        key={`plan-rev-${idx}`}
                        theme={theme}
                        compact={compact}
                        lang={lang}
                        title={t.planRevRoleTitle(idx)}
                        hint={t.planRevRoleHint}
                        spec={rev}
                        fallbacks={rev.fallbacks}
                        providers={bundle.providers}
                        onChange={(next) => {
                          if (!next) return;
                          updatePreset({
                            planReviewers: activePreset.planReviewers.map(
                              (r, i) => (i === idx ? next : r),
                            ),
                          });
                        }}
                        onFallbacksChange={(nextFallbacks) =>
                          updatePreset({
                            planReviewers: activePreset.planReviewers.map(
                              (r, i) =>
                                i === idx
                                  ? {
                                      ...r,
                                      ...(nextFallbacks.length > 0
                                        ? { fallbacks: nextFallbacks }
                                        : { fallbacks: undefined }),
                                    }
                                  : r,
                            ),
                          })
                        }
                        onRemove={
                          activePreset.planReviewers.length > 1
                            ? () =>
                                updatePreset({
                                  planReviewers:
                                    activePreset.planReviewers.filter(
                                      (_, i) => i !== idx,
                                    ),
                                })
                            : undefined
                        }
                      />
                    ))}
                    <View
                      style={{
                        flexDirection: "row",
                        justifyContent: "flex-end",
                        paddingHorizontal: 14,
                        paddingVertical: 8,
                        borderTopWidth: 1,
                        borderTopColor: theme.colors.border,
                      }}
                    >
                      <ActionButton
                        theme={theme}
                        icon="Plus"
                        label={t.addPlanReviewerBtn}
                        onPress={() => {
                          const initial = pickCrossProviderModel(
                            bundle.providers,
                            [
                              activePreset.developer.model,
                              ...activePreset.planReviewers.map((r) => r.model),
                            ],
                          );
                          updatePreset({
                            planReviewers: [
                              ...activePreset.planReviewers,
                              { model: initial },
                            ],
                          });
                        }}
                      />
                    </View>
                  </>
                ) : null}
              </SettingsCard>
            </SettingsSection>
          </>
        ) : null}

        <SettingsSection title={t.sectionFailover} info={t.sectionFailoverInfo}>
          <SettingsCard>
            <SettingsSelect
              label={t.failoverStrategyLabel}
              value={failover.strategy}
              options={[
                {
                  value: "off" as CoordinatorFailoverStrategyDto,
                  label: t.failoverOff,
                },
                {
                  value: "handoff" as CoordinatorFailoverStrategyDto,
                  label: t.failoverHandoff,
                },
                {
                  value: "wait_reset" as CoordinatorFailoverStrategyDto,
                  label: t.failoverWaitReset,
                },
                {
                  value: "handoff_then_wait" as CoordinatorFailoverStrategyDto,
                  label: t.failoverHandoffThenWait,
                },
              ]}
              onValueChange={(value) =>
                updateFailover({
                  strategy: value as CoordinatorFailoverStrategyDto,
                })
              }
            />

            {showFallbackChain ? (
              <SettingsSelect
                label={t.failoverMaxHandoffsLabel}
                hint={t.failoverMaxHandoffsHint}
                value={String(failover.maxHandoffs ?? 3)}
                options={[
                  { value: "1", label: "1" },
                  { value: "2", label: "2" },
                  { value: "3", label: "3" },
                  { value: "5", label: "5" },
                ]}
                onValueChange={(value) =>
                  updateFailover({ maxHandoffs: Number(value) || 3 })
                }
              />
            ) : null}

            {failover.strategy !== "off" ? (
              <SettingsSwitch
                label={t.failoverOverloadLabel}
                hint={t.failoverOverloadHint}
                value={failover.triggerOnOverload ?? false}
                onValueChange={(value) =>
                  updateFailover({ triggerOnOverload: value })
                }
              />
            ) : null}
          </SettingsCard>
          {showFallbackChain && !hasAnyBackupConfigured ? (
            <View
              style={{
                flexDirection: "row",
                gap: 6,
                alignItems: "flex-start",
                paddingTop: 8,
              }}
            >
              <Icon
                name="AlertTriangle"
                size={13}
                color={theme.colors.statusWarning}
              />
              <Text
                style={{
                  flex: 1,
                  color: theme.colors.statusWarning,
                  fontSize: 12,
                }}
              >
                {t.failoverNoBackupsConfiguredHint}
              </Text>
            </View>
          ) : null}
        </SettingsSection>
      </View>

      <Modal
        title={t.newPresetBtn}
        open={createOpen}
        onOpenChange={setCreateOpen}
      >
        <Modal.Content contentContainerStyle={{ gap: 10 }}>
          <TextInput
            value={newTeamName}
            onChangeText={setNewTeamName}
            onSubmitEditing={handleCreatePreset}
            autoFocus
            placeholder={t.newPresetPlaceholder}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              color: theme.colors.foreground,
              fontSize: 13,
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            }}
          />
          {activeName ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t.newPresetHint(activeName)}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <ActionButton
              theme={theme}
              primary
              label={t.createBtn}
              onPress={handleCreatePreset}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title={t.presetDeleteRow(activeName)}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
      >
        <Modal.Content contentContainerStyle={{ gap: 12 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>
            {t.presetDeleteConfirm(activeName, deleteFallback, isDefault)}
          </Text>
          <View
            style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}
          >
            <ActionButton
              theme={theme}
              label={t.cancelBtn}
              onPress={() => setDeleteOpen(false)}
            />
            <Pressable
              accessibilityRole="button"
              onPress={() => handleDeletePreset(activeName)}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 6,
                backgroundColor: theme.colors.statusDanger,
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {t.deletePresetBtn}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </ScrollView>
  );
}

export function SettingsTeamConfigSurface({
  theme,
  layout,
}: PluginSurfaceProps) {
  return <TeamConfigView theme={theme} compact={layout.compact} />;
}
