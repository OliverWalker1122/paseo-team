import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginSurfaceProps,
  usePaseo,
  useRpc,
} from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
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
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  type BaseRoleModelSpecDto,
  type ConfigBundleDto,
  type CoordinatorFailoverConfigDto,
  type CoordinatorFailoverStrategyDto,
  FOCUS_MAX_LENGTH,
  FocusSchema,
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
import {
  automaticMode,
  concreteModels,
  isDangerousModeId,
  type ModeRole,
  pickCrossProviderModel,
  suggestModels,
  supportsEffort,
} from "./model-suggestions.ts";
import { type HoverState, MONO_FONT, resolveUiTokens } from "./ui-theme.ts";
import { moveArrayItem, ReorderableList } from "./ReorderableList.tsx";
import { CalloutBanner } from "./ui-primitives.tsx";

const AUTO_EFFORT = "auto";
const AUTO_MODE = "auto_default";
const EMPTY_OPTIONAL_SPEC: RoleModelSpecDto = { model: "auto" };
type HoverPicker = (
  anchor: View | null,
  label?: string,
  detail?: string,
) => void;
type PickerTooltip = {
  label: string;
  detail?: string;
  left: number;
  maxWidth: number;
  top?: number;
  bottom?: number;
};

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
  unsetLabel?: string,
): string {
  const t = UI_TEXT[lang];
  // "auto" is the stored marker for a role nobody has picked a model for yet.
  if (!modelValue || modelValue === "auto") {
    return unsetLabel ?? t.unsetModelLabel;
  }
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
  return [];
}

function modeChoicesFor(
  entry?: ProviderCatalogItemDto,
): ProviderModeChoiceDto[] {
  if (!entry) return [];
  if (entry.modeOptions && entry.modeOptions.length > 0) {
    return entry.modeOptions;
  }
  return entry.modes.map((id) => ({ id, label: capitalize(id) }));
}

function PickerButton({
  theme,
  label,
  accessibilityLabel,
  minWidth,
  maxWidth = "100%",
  detail,
  onHoverPicker,
  model,
  icon,
  tone,
  muted,
  disabled,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  accessibilityLabel?: string;
  minWidth: number;
  maxWidth?: number | "100%";
  detail?: string;
  onHoverPicker?: HoverPicker;
  model?: boolean;
  icon?: string;
  tone?: "warning";
  muted?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const anchorRef = useRef<View>(null);
  const sizing = { minWidth, maxWidth, flexShrink: 1 };
  const dismiss = () => onHoverPicker?.(null);
  const fg =
    tone === "warning"
      ? theme.colors.statusWarning
      : muted
        ? theme.colors.foregroundMuted
        : theme.colors.foreground;
  return (
    <View ref={anchorRef} style={sizing}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? label}
        disabled={disabled}
        onHoverIn={() => onHoverPicker?.(anchorRef.current, label, detail)}
        onHoverOut={dismiss}
        onPress={() => {
          dismiss();
          onPress();
        }}
        style={({ hovered }: HoverState) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          ...sizing,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 7,
          borderWidth: 1,
          borderColor:
            tone === "warning"
              ? theme.colors.statusWarning
              : theme.colors.border,
          backgroundColor:
            hovered && !disabled
              ? theme.colors.surface2
              : theme.colors.surface1,
          opacity: disabled ? 0.55 : 1,
        })}
      >
        {icon ? <Icon name={icon} size={13} color={fg} /> : null}
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            color: fg,
            fontFamily: model ? MONO_FONT : undefined,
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
    </View>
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
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              fontFamily: MONO_FONT,
            }}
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
        paddingTop: 12,
        paddingBottom: 4,
        letterSpacing: 0.4,
      }}
    >
      {text}
    </Text>
  );
}

function focusHint(
  hint: string | undefined,
  focus: string | undefined,
  label: string,
) {
  if (!focus) return hint;
  const chars = Array.from(focus.trim().replace(/\s+/g, " "));
  const snippet = chars.slice(0, 36).join("") + (chars.length > 36 ? "…" : "");
  return `${hint ? hint + " · " : ""}${label}: ${snippet}`;
}

function BackupDrawer({
  theme,
  compact,
  children,
}: {
  theme: PluginTheme;
  compact: boolean;
  children: ReactNode;
}) {
  const tokens = resolveUiTokens(theme, compact);
  return (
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
      <View
        style={{
          position: "absolute",
          width: 2,
          top: 10,
          bottom: 10,
          left: compact ? 6 : 12,
          backgroundColor: tokens.accentBorder,
        }}
      />
      {children}
    </View>
  );
}

function DiffRow({
  theme,
  children,
}: {
  theme: PluginTheme;
  children: ReactNode;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface0,
        borderRadius: 8,
        padding: 10,
      }}
    >
      <Text
        style={{
          color: theme.colors.foreground,
          fontFamily: MONO_FONT,
          fontSize: 12,
          lineHeight: 18,
        }}
      >
        {children}
      </Text>
    </View>
  );
}

type Speed = BaseRoleModelSpecDto["speed"];
type SpeedScope = Pick<TeamConfigProps, "hostId" | "cwd">;

function speedLabel(value: NonNullable<Speed>) {
  if (value === false || value === "default") return "Normal";
  // Codex can advertise Fast as "priority". Keep the raw id for dispatch.
  return value === true || value === "priority" ? "Fast" : capitalize(value);
}

// Some providers open a draft session for listControls. Only ask when the
// picker opens, and keep unrelated provider options out of the query cache.
function SpeedOptions({
  theme,
  lang,
  scope,
  spec,
  onSelect,
}: {
  theme: PluginTheme;
  lang: UiLanguage;
  scope: SpeedScope;
  spec: BaseRoleModelSpecDto;
  onSelect: (speed: Speed) => void;
}) {
  const t = UI_TEXT[lang];
  const paseo = usePaseo();
  const draft = {
    provider: spec.model,
    cwd: scope.cwd || "~",
    modeId: spec.mode,
    thinkingOptionId: spec.thinking,
  };
  const query = useQuery({
    queryKey: ["paseo-team", "speed", scope.hostId, draft],
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const { controls, error, options } =
        await paseo.providers.listControls(draft);
      if (error) throw new Error("Speed options unavailable");
      const control = controls?.find(
        (c) =>
          (c.key === "service_tier" && c.type === "select") ||
          (c.key === "fast_mode" && c.type === "toggle"),
      );
      if (!control) return { choices: [] };
      const choices =
        control.type === "select"
          ? control.choices
          : [
              { value: false, label: "Normal" },
              { value: true, label: control.label },
            ];
      const inherited = options?.[control.key] ?? control.defaultValue;
      return {
        choices,
        defaultLabel: choices.find((c) => c.value === inherited)?.label,
      };
    },
  });
  const choices = query.isSuccess ? query.data.choices : [];
  const hint = { color: theme.colors.foregroundMuted, fontSize: 13 };
  return (
    <>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <>
          <Text style={hint}>{t.speedError}</Text>
          <ActionButton
            theme={theme}
            label={t.speedRetry}
            onPress={() => void query.refetch()}
          />
        </>
      ) : (
        <Text style={hint}>
          {choices.length ? t.speedHint : t.speedUnavailable}
        </Text>
      )}
      {query.isSuccess &&
      spec.speed !== undefined &&
      !choices.some((c) => c.value === spec.speed) ? (
        <Text style={{ ...hint, color: theme.colors.statusWarning }}>
          {t.speedMissing}
        </Text>
      ) : null}
      {choices.length || spec.speed !== undefined ? (
        <OptionRow
          theme={theme}
          title={t.speedDefault}
          subtitle={query.data?.defaultLabel}
          selected={spec.speed === undefined}
          onPress={() => onSelect(undefined)}
        />
      ) : null}
      {choices.map(({ value, label }) => (
        <OptionRow
          key={String(value)}
          theme={theme}
          title={label}
          selected={spec.speed === value}
          onPress={() => onSelect(value)}
        />
      ))}
    </>
  );
}

/** Each primary role and each backup owns its model, effort, speed and mode. */
function RoleModelRow({
  scope,
  onHoverPicker,
  theme,
  compact,
  lang,
  title,
  hint,
  leading,
  unsetLabel,
  resetLabel,
  inheritedMode,
  spec,
  role = "other",
  providers,
  fallbacks,
  onFallbacksChange,
  onReset,
  onRemove,
  onChange,
}: {
  scope: SpeedScope;
  theme: PluginTheme;
  compact: boolean;
  lang: UiLanguage;
  title: string;
  hint?: string;
  leading?: ReactNode;
  unsetLabel?: string;
  resetLabel?: string;
  inheritedMode?: string;
  spec: RoleModelSpecDto;
  role?: ModeRole;
  providers: ProviderCatalogItemDto[];
  fallbacks?: BaseRoleModelSpecDto[];
  onFallbacksChange?: (next: BaseRoleModelSpecDto[]) => void;
  onReset?: () => void;
  onRemove?: () => void;
  onHoverPicker?: HoverPicker;
  onChange: (next: RoleModelSpecDto | null) => void;
}) {
  const t = UI_TEXT[lang];
  const [dialog, setDialog] = useState<
    | {
        owner: RoleModelSpecDto;
        view: "model" | "effort" | "speed" | "mode";
      }
    | {
        owner: RoleModelSpecDto;
        view: "confirm";
        next: RoleModelSpecDto;
        nextMode?: string;
      }
    | null
  >(null);
  const picker = dialog?.owner === spec ? dialog : null;
  const [fallbacksOpen, setFallbacksOpen] = useState(false);
  const [query, setQuery] = useState("");

  const roleFallbacks = fallbacks ?? [];
  const currentModel = spec.model || "auto";
  const effortChoices = useMemo(
    () => effortChoicesFor(spec, providers),
    [spec, providers],
  );
  const currentEffort = spec.thinking || AUTO_EFFORT;
  const effortLabel =
    currentEffort === AUTO_EFFORT
      ? t.effortDefault
      : (effortChoices.find((c) => c.id === currentEffort)?.label ??
        capitalize(currentEffort));

  const currentMode = spec.mode || AUTO_MODE;
  const providerId = currentModel.split("/")[0];
  const entry =
    currentModel === "auto"
      ? undefined
      : providers.find((p) => p.provider === providerId);
  const modeChoices = useMemo(() => modeChoicesFor(entry), [entry]);
  const defaultMode = automaticMode(entry, role);
  const effectiveMode =
    currentMode === AUTO_MODE
      ? (defaultMode ?? (currentModel === "auto" ? inheritedMode : undefined))
      : currentMode;
  const modeLabel =
    currentMode === AUTO_MODE || isDangerousModeId(effectiveMode)
      ? (effectiveMode ??
        (currentModel === "auto" ? t.modeDefault : t.unknownMode))
      : (modeChoices.find((c) => c.id === currentMode)?.label ?? currentMode);

  const pickerTitles = {
    confirm: t.confirmChangeTitle,
    model: t.selectModelTitle,
    effort: t.effortLabel,
    speed: t.speedLabel,
    mode: t.modeLabel,
  };
  const filteredGroups = useMemo(() => {
    if (picker?.view !== "model") return [];
    const q = query.trim().toLowerCase();
    return providers.flatMap((provider) => {
      const models = concreteModels(provider).filter(
        (m) =>
          !q ||
          m.fullId.toLowerCase().includes(q) ||
          m.label.toLowerCase().includes(q) ||
          provider.label.toLowerCase().includes(q),
      );
      return models.length ? [{ provider, models }] : [];
    });
  }, [providers, query, picker?.view]);

  const closePicker = () => {
    setDialog(null);
    setQuery("");
  };

  const apply = (next: RoleModelSpecDto) => {
    closePicker();
    onChange(next);
  };

  const checkChange = (next: RoleModelSpecDto, nextMode?: string) => {
    const losesMode = currentMode !== AUTO_MODE && !next.mode;
    const losesEffort =
      currentEffort !== AUTO_EFFORT && next.thinking !== currentEffort;
    // Provider-specific modes have no shared privilege ordering. Show both
    // ids whenever a transition might relax the existing restriction.
    const initialAuto =
      currentModel === "auto" &&
      !effectiveMode &&
      (nextMode === "auto" || nextMode === "auto-review");
    const mayRaise =
      !nextMode ||
      isDangerousModeId(nextMode) ||
      (!initialAuto && nextMode !== effectiveMode && nextMode !== "read-only");
    if (losesMode || losesEffort || spec.speed !== next.speed || mayRaise) {
      setDialog({ owner: spec, view: "confirm", next, nextMode });
    } else {
      apply(next);
    }
  };

  const selectModel = (
    provider: ProviderCatalogItemDto,
    model: ProviderModelOptionDto,
  ) => {
    if (model.fullId === currentModel) return closePicker();
    const mode =
      currentMode !== AUTO_MODE && provider.modes.includes(currentMode)
        ? currentMode
        : undefined;
    const thinking =
      currentEffort !== AUTO_EFFORT && supportsEffort(model, currentEffort)
        ? currentEffort
        : supportsEffort(model, model.defaultThinkingId)
          ? model.defaultThinkingId
          : undefined;
    const next = { ...spec, model: model.fullId, thinking, mode };
    delete next.speed;
    checkChange(next, mode ?? automaticMode(provider, role));
  };

  const selectMode = (id: string) => {
    if (id === currentMode) return closePicker();
    const mode = id === AUTO_MODE ? undefined : id;
    checkChange({ ...spec, mode }, mode ?? defaultMode);
  };

  const rowContent = (
    <SettingsRow label={title} hint={focusHint(hint, spec.focus, t.focusLabel)}>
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
          model
          minWidth={compact ? 180 : 210}
          maxWidth={compact ? "100%" : 340}
          detail={currentModel}
          onHoverPicker={onHoverPicker}
          muted={Boolean(unsetLabel && currentModel === "auto")}
          label={formatModelButtonLabel(
            currentModel,
            providers,
            lang,
            unsetLabel,
          )}
          onPress={() => setDialog({ owner: spec, view: "model" })}
        />
        <PickerButton
          theme={theme}
          minWidth={88}
          detail={spec.thinking}
          onHoverPicker={onHoverPicker}
          muted={effortChoices.length === 0 || currentEffort === AUTO_EFFORT}
          disabled={effortChoices.length === 0}
          label={effortLabel}
          onPress={() => setDialog({ owner: spec, view: "effort" })}
        />
        {currentModel !== "auto" ? (
          <PickerButton
            theme={theme}
            minWidth={82}
            icon="Zap"
            accessibilityLabel={`${title} · ${t.speedLabel}`}
            label={
              spec.speed === undefined ? t.speedLabel : speedLabel(spec.speed)
            }
            detail={spec.speed === undefined ? t.speedDefault : t.speedLabel}
            muted={spec.speed === undefined}
            onHoverPicker={onHoverPicker}
            onPress={() => setDialog({ owner: spec, view: "speed" })}
          />
        ) : null}
        <PickerButton
          theme={theme}
          minWidth={112}
          detail={
            modeChoices.find((choice) => choice.id === effectiveMode)
              ?.description || effectiveMode
          }
          onHoverPicker={onHoverPicker}
          icon={isDangerousModeId(effectiveMode) ? "ShieldOff" : "ShieldCheck"}
          tone={isDangerousModeId(effectiveMode) ? "warning" : undefined}
          muted={modeChoices.length === 0 || currentMode === AUTO_MODE}
          disabled={modeChoices.length === 0}
          label={modeLabel}
          onPress={() => setDialog({ owner: spec, view: "mode" })}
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
        {onFallbacksChange ? (
          <FocusControl
            theme={theme}
            lang={lang}
            title={title}
            owner={spec}
            value={spec.focus}
            onSave={(focus) => onChange({ ...spec, focus })}
          />
        ) : null}
        {onReset ? (
          <ActionButton
            theme={theme}
            icon="RotateCcw"
            label={resetLabel ?? t.devopsResetBtn}
            accessibilityLabel={`${resetLabel ?? t.devopsResetBtn} · ${title}`}
            onPress={onReset}
          />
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

      {picker ? (
        <Modal
          title={`${pickerTitles[picker.view]} · ${title}`}
          open
          onOpenChange={(open) => {
            if (!open) closePicker();
          }}
        >
          <Modal.Content contentContainerStyle={{ gap: 6 }}>
            {picker.view === "confirm" ? (
              <>
                <CalloutBanner theme={theme}>
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 13 }}
                  >
                    {t.changeWarning}
                  </Text>
                </CalloutBanner>
                <DiffRow theme={theme}>
                  {currentModel} → {picker.next.model}
                </DiffRow>
                <DiffRow theme={theme}>
                  {t.modeLabel} · {effectiveMode ?? t.unknownMode} →{" "}
                  {picker.nextMode ?? t.unknownMode}
                </DiffRow>
                <DiffRow theme={theme}>
                  {t.effortLabel} · {spec.thinking ?? t.effortDefault} →{" "}
                  {picker.next.thinking ?? t.effortDefault}
                </DiffRow>
                {spec.speed !== undefined &&
                picker.next.speed !== spec.speed ? (
                  <DiffRow theme={theme}>
                    {t.speedLabel} · {speedLabel(spec.speed)} → {t.speedDefault}
                  </DiffRow>
                ) : null}
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    justifyContent: "flex-end",
                    gap: 8,
                  }}
                >
                  <ActionButton
                    theme={theme}
                    label={t.cancelBtn}
                    onPress={closePicker}
                  />
                  <ActionButton
                    theme={theme}
                    danger
                    label={t.confirmChange}
                    onPress={() => apply(picker.next)}
                  />
                </View>
              </>
            ) : picker.view === "model" ? (
              <>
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
                    marginBottom: 4,
                    fontFamily: MONO_FONT,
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
                    {query.trim() ? t.noMatchingModels : t.noReadyModels}
                  </Text>
                ) : (
                  filteredGroups.map(({ provider, models }) => (
                    <View key={provider.provider}>
                      <GroupLabel theme={theme} text={provider.label} />
                      {models.map((model) => (
                        <OptionRow
                          key={model.fullId}
                          theme={theme}
                          title={model.label || model.id}
                          subtitle={model.fullId}
                          selected={currentModel === model.fullId}
                          onPress={() => selectModel(provider, model)}
                        />
                      ))}
                    </View>
                  ))
                )}
              </>
            ) : picker.view === "speed" ? (
              <SpeedOptions
                theme={theme}
                lang={lang}
                spec={spec}
                scope={scope}
                onSelect={(speed) => {
                  if (speed === spec.speed) return closePicker();
                  const next = { ...spec, speed };
                  if (speed === undefined) delete next.speed;
                  apply(next);
                }}
              />
            ) : picker.view === "effort" ? (
              [
                { id: AUTO_EFFORT, label: t.effortDefault },
                ...effortChoices,
              ].map((choice) => (
                <OptionRow
                  key={choice.id}
                  theme={theme}
                  title={choice.label}
                  selected={currentEffort === choice.id}
                  onPress={() =>
                    apply({
                      ...spec,
                      thinking:
                        choice.id === AUTO_EFFORT ? undefined : choice.id,
                    })
                  }
                />
              ))
            ) : (
              [
                {
                  id: AUTO_MODE,
                  label: t.modeDefaultOption,
                  description: defaultMode ?? t.unknownMode,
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
              ))
            )}
          </Modal.Content>
        </Modal>
      ) : null}
    </SettingsRow>
  );

  return (
    <View>
      {leading ? (
        <View style={{ flexDirection: "row", alignItems: "stretch" }}>
          {leading}
          <View style={{ flex: 1, minWidth: 0 }}>{rowContent}</View>
        </View>
      ) : (
        rowContent
      )}

      {onFallbacksChange && fallbacksOpen ? (
        <BackupDrawer theme={theme} compact={compact}>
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
                    spec.model,
                  ]);
                  onFallbacksChange([{ model: initial }]);
                }}
              />
            </View>
          ) : (
            <>
              {roleFallbacks.map((fb, idx) => (
                <RoleModelRow
                  scope={scope}
                  onHoverPicker={onHoverPicker}
                  key={`${title}-fb-${idx}`}
                  theme={theme}
                  compact={compact}
                  lang={lang}
                  title={t.roleFallbackSlot(idx)}
                  role={role}
                  spec={fb}
                  providers={providers}
                  onChange={(next) => {
                    if (!next) return;
                    onFallbacksChange(
                      roleFallbacks.map((item, i) => (i === idx ? next : item)),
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
                        spec.model,
                        ...roleFallbacks.map((f) => f.model),
                      ]);
                      onFallbacksChange([...roleFallbacks, { model: initial }]);
                    }}
                  />
                </View>
              ) : null}
            </>
          )}
        </BackupDrawer>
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
  accessibilityLabel,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  primary?: boolean;
  danger?: boolean;
  accessibilityLabel?: string;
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
      accessibilityLabel={accessibilityLabel ?? label}
      onPress={onPress}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row",
        maxWidth: "100%",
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
          flexShrink: 1,
          fontSize: 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function FocusControl({
  theme,
  lang,
  title,
  owner,
  value,
  onSave,
}: {
  theme: PluginTheme;
  lang: UiLanguage;
  title: string;
  owner: RoleModelSpecDto | TeamPresetDto;
  value?: string;
  onSave: (focus?: string) => void;
}) {
  const t = UI_TEXT[lang];
  const label = `${title} · ${t.focusLabel}`;
  const tokens = resolveUiTokens(theme, false);
  // Reviewer indices are reused after removal. A draft belongs to the
  // exact seat that opened it, never to the next occupant of the row.
  const [edit, setEdit] = useState<{
    owner: typeof owner;
    text: string;
  } | null>(null);
  const open = edit?.owner === owner;
  const text = open ? edit.text : "";
  const normalizedLength = text.replace(/\r\n?/g, "\n").trim().length;
  const parsed = open ? FocusSchema.safeParse(text) : null;
  const save = () => {
    if (!open || !parsed?.success) return;
    setEdit(null);
    if (parsed.data !== value) onSave(parsed.data);
  };
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={() => setEdit({ owner, text: value ?? "" })}
        style={({ hovered }: HoverState) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 9,
          paddingVertical: 7,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: value ? tokens.accentBorder : theme.colors.border,
          backgroundColor: value
            ? tokens.accentSoft
            : hovered
              ? theme.colors.surface2
              : theme.colors.surface1,
          opacity: value && hovered ? 0.85 : 1,
        })}
      >
        <Icon
          name={value ? "Check" : "Pencil"}
          color={value ? theme.colors.accent : theme.colors.foregroundMuted}
          size={13}
        />
        <Text
          style={{
            fontSize: 12,
            fontWeight: "500",
            color: value
              ? theme.colors.foreground
              : theme.colors.foregroundMuted,
          }}
        >
          {t.focusLabel}
        </Text>
      </Pressable>
      {open ? (
        <Modal
          title={label}
          open
          onOpenChange={(next) => {
            if (!next) setEdit(null);
          }}
        >
          <Modal.Content contentContainerStyle={{ gap: 10 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              {t.focusHint}
            </Text>
            <TextInput
              autoFocus
              accessibilityLabel={label}
              value={text}
              onChangeText={(next) => setEdit({ owner, text: next })}
              multiline
              numberOfLines={5}
              maxLength={FOCUS_MAX_LENGTH}
              placeholder={t.focusPlaceholder}
              placeholderTextColor={theme.colors.foregroundMuted}
              textAlignVertical="top"
              style={{
                color: theme.colors.foreground,
                fontSize: 13,
                lineHeight: 19,
                minHeight: 112,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            />
            <Text
              style={{
                color: parsed?.success
                  ? theme.colors.foregroundMuted
                  : theme.colors.statusDanger,
                fontSize: 12,
              }}
            >
              {parsed?.success
                ? `${normalizedLength} / ${FOCUS_MAX_LENGTH}`
                : t.focusInvalid(FOCUS_MAX_LENGTH)}
            </Text>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "flex-end",
                gap: 8,
              }}
            >
              {text ? (
                <ActionButton
                  theme={theme}
                  label={t.focusClear}
                  onPress={() => setEdit({ owner, text: "" })}
                />
              ) : null}
              <ActionButton
                theme={theme}
                label={t.cancelBtn}
                onPress={() => setEdit(null)}
              />
              {parsed?.success ? (
                <ActionButton
                  theme={theme}
                  primary
                  label={t.focusSave}
                  onPress={save}
                />
              ) : null}
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}

function ModelSuggestions({
  theme,
  lang,
  name,
  preset,
  providers,
  onApply,
}: {
  theme: PluginTheme;
  lang: UiLanguage;
  name: string;
  preset: TeamPresetDto;
  providers: ProviderCatalogItemDto[];
  onApply: (patch: Partial<TeamPresetDto>) => void;
}) {
  const t = UI_TEXT[lang];
  const [preview, setPreview] = useState<TeamPresetDto | null>(null);
  const { missing, providerCount, patch } = useMemo(
    () => suggestModels(preset, providers, lang),
    [preset, providers, lang],
  );
  if (!missing.length) return null;
  const canApply = missing.some((row) => row.model);
  const hintStyle = { color: theme.colors.foregroundMuted, fontSize: 12 };
  const hint = !providerCount
    ? t.noReadyModels
    : [
        providerCount === 1 && canApply && t.singleProvider,
        missing.some((row) => !row.model) && t.manualModelHint,
      ]
        .filter(Boolean)
        .join(" ");
  return (
    <>
      <CalloutBanner
        theme={theme}
        action={
          canApply ? (
            <ActionButton
              theme={theme}
              primary
              label={t.previewModels}
              onPress={() => setPreview(preset)}
            />
          ) : null
        }
      >
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 13,
            fontWeight: "600",
          }}
        >
          {t.missingModels}
        </Text>
        <Text style={hintStyle}>{missing.map((r) => r.title).join(" · ")}</Text>
        {hint ? <Text style={hintStyle}>{hint}</Text> : null}
      </CalloutBanner>
      {preview === preset && canApply ? (
        <Modal
          title={t.previewModels}
          open
          onOpenChange={(next) => {
            if (!next) setPreview(null);
          }}
        >
          <Modal.Content contentContainerStyle={{ gap: 12 }}>
            <CalloutBanner theme={theme}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>
                {t.previewHint(name)}
              </Text>
            </CalloutBanner>
            {missing.map(({ title, model }) => (
              <DiffRow key={title} theme={theme}>
                {title} → {model ?? t.manualModel}
              </DiffRow>
            ))}
            {!preset.separatePlanReviewers ? (
              <Text style={hintStyle}>{t.sharedReview}</Text>
            ) : null}
            {hint ? <Text style={hintStyle}>{hint}</Text> : null}
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "flex-end",
                gap: 8,
              }}
            >
              <ActionButton
                theme={theme}
                label={t.cancelBtn}
                onPress={() => setPreview(null)}
              />
              <ActionButton
                theme={theme}
                primary
                label={t.confirmModels}
                onPress={() => {
                  setPreview(null);
                  onApply(patch);
                }}
              />
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}

// Reopen instantly from the same host and directory, then refresh in the background.
const bundleCache = new Map<string, ConfigBundleDto>();

function initialTeamName(res: ConfigBundleDto): string {
  return (
    res.effectiveTeamName ??
    res.config.default ??
    Object.keys(res.config.teams)[0] ??
    ""
  );
}

interface TeamConfigProps {
  theme: PluginTheme;
  compact: boolean;
  hostId?: string;
  cwd?: string;
}

export function TeamConfigView(props: TeamConfigProps) {
  return (
    <TeamConfigEditor
      key={JSON.stringify([props.hostId, props.cwd])}
      {...props}
    />
  );
}

function TeamConfigEditor(props: TeamConfigProps) {
  const { theme, compact, cwd } = props;
  const toast = useToast();
  const lang = useUiLanguage();
  const getBundle = useRpc(getConfigBundleRpc);
  const saveBundle = useRpc(saveConfigRpc);

  const rootRef = useRef<View>(null);
  const hoverTokenRef = useRef(0);
  const [tooltip, setTooltip] = useState<PickerTooltip | null>(null);
  const dismissTooltip = () => {
    hoverTokenRef.current++;
    setTooltip(null);
  };
  const onHoverPicker: HoverPicker = (anchor, label, detail) => {
    dismissTooltip();
    const token = hoverTokenRef.current;
    const root = rootRef.current;
    if (
      !label ||
      typeof anchor?.measureInWindow !== "function" ||
      typeof root?.measureInWindow !== "function"
    )
      return;
    root.measureInWindow((rx, ry, rw, rh) => {
      if (token !== hoverTokenRef.current || !rw || !rh) return;
      anchor.measureInWindow((ax, ay, _aw, ah) => {
        if (token !== hoverTokenRef.current || root !== rootRef.current) return;
        const maxWidth = Math.min(340, Math.max(180, rw - 16));
        const left = Math.max(8, Math.min(ax - rx, rw - maxWidth - 8));
        const y = ay - ry;
        setTooltip({
          label,
          detail: detail !== label ? detail : undefined,
          maxWidth,
          left,
          ...(y < 56
            ? { top: y + ah + 6 }
            : { bottom: Math.max(8, rh - y + 6) }),
        });
      });
    });
  };

  const cacheKey = JSON.stringify([props.hostId, cwd]);
  const cached = bundleCache.get(cacheKey) ?? null;
  const [selection, setSelection] = useState({
    bundle: cached,
    selectedTeam: cached ? initialTeamName(cached) : "",
    status: "loading" as "loading" | "ready" | "saving" | "error" | "refreshed",
  });
  // The save RPC replaces the entire config. Only the current, refreshed
  // snapshot may submit, once, even if two events arrive before a render.
  const current = useRef<typeof selection | null>(null);
  const publish = (next: typeof selection) => {
    current.current = next;
    setSelection(next);
  };
  const independentPlans = useRef(new Map<string, RoleModelSpecDto[]>());
  const [newTeamName, setNewTeamName] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [coordFallbacksOpen, setCoordFallbacksOpen] = useState(false);
  const [draggingRow, setDraggingRow] = useState(false);

  const handleDraggingChange = (dragging: boolean) => {
    if (dragging) dismissTooltip();
    setDraggingRow(dragging);
  };

  useEffect(() => {
    let active = true;
    void getBundle(cwd ? { cwd } : {})
      .then((res) => {
        if (!active) return;
        bundleCache.set(cacheKey, res);
        publish({
          bundle: res,
          selectedTeam: initialTeamName(res),
          status: "ready",
        });
      })
      .catch((err) => {
        if (!active) return;
        setSelection((prev) => ({ ...prev, status: "error" }));
        toast.error(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
      current.current = null;
    };
  }, [cacheKey, cwd, getBundle, toast]);

  const { bundle, selectedTeam, status } = selection;
  const t = UI_TEXT[lang];
  if (status === "error") {
    return (
      <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
        {t.setupLoadError}
      </Text>
    );
  }
  if (!bundle) return <Loading />;
  const draft = bundle.config;
  const saving = status === "saving";
  const refreshed = status === "refreshed";
  const ready = status === "ready" || refreshed;

  const teamNames = Object.keys(draft.teams);
  const activeName = draft.teams[selectedTeam]
    ? selectedTeam
    : (teamNames[0] ?? "");
  const activePreset: TeamPresetDto | undefined = activeName
    ? draft.teams[activeName]
    : undefined;
  const isDefault = draft.default === activeName;

  const persistNextConfig = async (
    nextConfig: PaseoTeamConfigDto,
    nextTeam = activeName,
  ) => {
    if (!ready || current.current !== selection) return;
    const pending = { ...selection, status: "saving" as const };
    publish(pending);
    try {
      const updated = await saveBundle({
        config: nextConfig,
        ...(bundle.revision !== undefined
          ? { expectedRevision: bundle.revision }
          : {}),
        ...(cwd ? { cwd } : {}),
      });
      if (current.current !== pending) return;
      if (bundle.revision !== undefined && !updated.revision) {
        throw new Error("Missing configuration revision");
      }
      // Schema 5 mirrors code seats while reviews are shared. Remember
      // independent seats for this editing session only after a saved change.
      const plans = independentPlans.current;
      if (!updated.config.teams[activeName]) plans.delete(activeName);
      else if (
        activePreset?.separatePlanReviewers &&
        !updated.config.teams[activeName].separatePlanReviewers
      )
        plans.set(activeName, activePreset.planReviewers);
      else if (!draft.teams[nextTeam]) {
        const independent = plans.get(activeName);
        if (independent) plans.set(nextTeam, independent.map(cloneRoleSpec));
      }
      bundleCache.set(cacheKey, updated);
      publish({ bundle: updated, selectedTeam: nextTeam, status: "ready" });
    } catch {
      if (current.current !== pending) return;
      // A rejected RPC may have written successfully. Discard this snapshot
      // and any hidden edits before allowing another whole-config save.
      const loading = {
        ...selection,
        bundle: null,
        status: "loading" as const,
      };
      publish(loading);
      if (bundleCache.get(cacheKey) === bundle) bundleCache.delete(cacheKey);
      independentPlans.current.clear();
      try {
        const latest = await getBundle(cwd ? { cwd } : {});
        if (current.current !== loading) return;
        bundleCache.set(cacheKey, latest);
        publish({
          bundle: latest,
          selectedTeam: latest.config.teams[activeName]
            ? activeName
            : initialTeamName(latest),
          status: "refreshed",
        });
        toast.error(t.saveUnconfirmed);
      } catch {
        if (current.current !== loading) return;
        publish({ ...loading, status: "error" });
        toast.error(t.setupLoadError);
      }
    }
  };

  const updatePreset = (patch: Partial<TeamPresetDto>) => {
    if (!activeName || !activePreset) return;
    const merged: TeamPresetDto = { ...activePreset, ...patch };
    if (merged.devops === undefined) {
      delete merged.devops;
    }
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
          ...(activePreset.devops
            ? { devops: cloneRoleSpec(activePreset.devops) }
            : {}),
          expert: cloneRoleSpec(activePreset.expert),
          codeReviewers: activePreset.codeReviewers.map(cloneRoleSpec),
          planReviewers: activePreset.planReviewers.map(cloneRoleSpec),
        }
      : {
          developer: { model: "auto" },
          expert: { model: "auto" },
          codeReviewers: [{ model: "auto" }, { model: "auto" }],
          separatePlanReviewers: false,
          planReviewers: [{ model: "auto" }, { model: "auto" }],
        };
    setNewTeamName("");
    setCreateOpen(false);
    void persistNextConfig(
      {
        ...draft,
        teams: { ...draft.teams, [name]: nextPreset },
      },
      name,
    );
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
    void persistNextConfig(
      {
        ...draft,
        default: nextDefault,
        teams: nextTeams,
        projects: nextProjects,
      },
      nextDefault ?? "",
    );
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

  const autoCompactTokens =
    typeof draft.coordinatorAutoCompactTokens === "number" &&
    Number.isFinite(draft.coordinatorAutoCompactTokens)
      ? Math.max(0, Math.round(draft.coordinatorAutoCompactTokens))
      : 300_000;
  const autoCompactScope =
    draft.coordinatorAutoCompactScope === "all" ? "all" : "antigravity";

  const autoCompactPresetValues = [
    0, 150_000, 200_000, 250_000, 300_000, 350_000, 400_000,
  ];
  const autoCompactValues = autoCompactPresetValues.includes(autoCompactTokens)
    ? autoCompactPresetValues
    : [...autoCompactPresetValues, autoCompactTokens].sort((a, b) => a - b);
  const autoCompactOptions = autoCompactValues.map((tokens) => {
    if (tokens === 0) {
      return { value: "0", label: t.coordAutoCompactOff };
    }
    const k = Math.round(tokens / 1_000);
    return {
      value: String(tokens),
      label:
        tokens === 300_000
          ? t.coordAutoCompactRecommended(k)
          : t.coordAutoCompactTokens(k),
    };
  });

  const pickInitialFallbackModel = (): string =>
    pickCrossProviderModel(
      bundle.providers,
      failover.fallbacks.map((f) => f.model),
    );

  const showFallbackChain =
    failover.strategy === "handoff" ||
    failover.strategy === "handoff_then_wait";

  const hasRoleBackup =
    Boolean(activePreset?.developer.fallbacks?.length) ||
    Boolean(activePreset?.devops?.fallbacks?.length) ||
    Boolean(activePreset?.expert?.fallbacks?.length) ||
    Boolean(activePreset?.codeReviewers.some((r) => r.fallbacks?.length)) ||
    Boolean(activePreset?.planReviewers.some((r) => r.fallbacks?.length));

  const hasAnyBackupConfigured = failover.fallbacks.length > 0 || hasRoleBackup;

  // Deleting the default hands the default to the first remaining preset.
  const deleteFallback = isDefault
    ? (teamNames.find((name) => name !== activeName) ?? "")
    : (draft.default ?? "");

  const editor = (
    <ScrollView
      scrollEnabled={Platform.OS === "web" || !draggingRow}
      onScroll={dismissTooltip}
      scrollEventThrottle={16}
      keyboardShouldPersistTaps="handled"
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        paddingHorizontal: compact ? 12 : 24,
        paddingVertical: compact ? 14 : 22,
      }}
    >
      <View
        key={activeName}
        pointerEvents={ready ? "auto" : "none"}
        accessibilityState={{ busy: !ready }}
        style={{
          width: "100%",
          maxWidth: 1040,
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
              name={refreshed ? "AlertTriangle" : ready ? "Check" : "Loader"}
              size={12}
              color={
                refreshed
                  ? theme.colors.statusWarning
                  : !ready
                    ? theme.colors.foregroundMuted
                    : theme.colors.statusSuccess
              }
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {refreshed
                ? t.refreshed
                : saving
                  ? t.savingStatus
                  : ready
                    ? t.savedStatus
                    : t.loadingSetup}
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
              disabled={!ready}
              onValueChange={(selectedTeam) => {
                if (ready && current.current === selection)
                  publish({ ...selection, selectedTeam });
              }}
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
          {activePreset ? (
            <ModelSuggestions
              theme={theme}
              lang={lang}
              name={activeName}
              preset={activePreset}
              providers={bundle.providers}
              onApply={updatePreset}
            />
          ) : null}
        </SettingsSection>

        <SettingsSection
          title={t.sectionCoordinator}
          info={t.sectionCoordinatorInfo}
        >
          <SettingsCard>
            <View>
              <SettingsRow
                label={t.coordRoleTitle}
                hint={focusHint(
                  t.coordRoleHint,
                  activePreset?.coordinatorFocus,
                  t.focusLabel,
                )}
              >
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
                  {activePreset ? (
                    <FocusControl
                      theme={theme}
                      lang={lang}
                      title={t.coordRoleTitle}
                      owner={activePreset}
                      value={activePreset.coordinatorFocus}
                      onSave={(coordinatorFocus) =>
                        updatePreset({ coordinatorFocus })
                      }
                    />
                  ) : null}
                </View>
              </SettingsRow>

              {coordFallbacksOpen ? (
                <BackupDrawer theme={theme} compact={compact}>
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
                          scope={props}
                          onHoverPicker={onHoverPicker}
                          key={`coord-fallback-${idx}`}
                          theme={theme}
                          compact={compact}
                          lang={lang}
                          title={t.roleFallbackSlot(idx)}
                          role="coordinator"
                          spec={spec}
                          providers={bundle.providers}
                          onChange={(next) => {
                            if (!next) return;
                            const updated = failover.fallbacks.map((item, i) =>
                              i === idx ? next : item,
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
                </BackupDrawer>
              ) : null}
            </View>
            <SettingsSelect
              label={t.coordAutoCompactLabel}
              hint={t.coordAutoCompactHint}
              value={String(autoCompactTokens)}
              options={autoCompactOptions}
              onValueChange={(value) => {
                const parsed = Number.parseInt(value, 10);
                void persistNextConfig({
                  ...draft,
                  coordinatorAutoCompactTokens: Number.isFinite(parsed)
                    ? parsed
                    : 300_000,
                });
              }}
            />
            {autoCompactTokens > 0 ? (
              <SettingsSelect
                label={t.coordAutoCompactScopeLabel}
                hint={t.coordAutoCompactScopeHint}
                value={autoCompactScope}
                options={[
                  {
                    value: "antigravity",
                    label: t.coordAutoCompactScopeAntigravity,
                  },
                  {
                    value: "all",
                    label: t.coordAutoCompactScopeAll,
                  },
                ]}
                onValueChange={(value) =>
                  void persistNextConfig({
                    ...draft,
                    coordinatorAutoCompactScope:
                      value === "all" ? "all" : "antigravity",
                  })
                }
              />
            ) : null}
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
                  scope={props}
                  onHoverPicker={onHoverPicker}
                  theme={theme}
                  compact={compact}
                  lang={lang}
                  title={t.devRoleTitle}
                  hint={t.devRoleHint}
                  role="developer"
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

            <SettingsSection title={t.sectionDevops} info={t.sectionDevopsInfo}>
              <SettingsCard>
                <RoleModelRow
                  scope={props}
                  onHoverPicker={onHoverPicker}
                  theme={theme}
                  compact={compact}
                  lang={lang}
                  title={t.devopsRoleTitle}
                  hint={t.devopsRoleHint}
                  unsetLabel={t.devopsUnsetLabel}
                  resetLabel={t.devopsResetBtn}
                  inheritedMode={
                    activePreset.developer.mode ??
                    automaticMode(
                      activePreset.developer.model !== "auto"
                        ? bundle.providers.find(
                            (p) =>
                              p.provider ===
                              activePreset.developer.model.split("/")[0],
                          )
                        : undefined,
                      "other",
                    )
                  }
                  spec={activePreset.devops ?? EMPTY_OPTIONAL_SPEC}
                  fallbacks={activePreset.devops?.fallbacks}
                  providers={bundle.providers}
                  onChange={(next) => {
                    if (!next) return;
                    const isEmpty =
                      (!next.model || next.model === "auto") &&
                      !next.thinking &&
                      !next.mode &&
                      !next.focus &&
                      !next.fallbacks?.length;
                    updatePreset({ devops: isEmpty ? undefined : next });
                  }}
                  onFallbacksChange={(nextFallbacks) => {
                    const base = activePreset.devops ?? EMPTY_OPTIONAL_SPEC;
                    const next: RoleModelSpecDto = {
                      ...base,
                      ...(nextFallbacks.length > 0
                        ? { fallbacks: nextFallbacks }
                        : { fallbacks: undefined }),
                    };
                    const isEmpty =
                      (!next.model || next.model === "auto") &&
                      !next.thinking &&
                      !next.mode &&
                      !next.focus &&
                      !next.fallbacks?.length;
                    updatePreset({ devops: isEmpty ? undefined : next });
                  }}
                  onReset={
                    activePreset.devops
                      ? () => updatePreset({ devops: undefined })
                      : undefined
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
                    const initial = pickCrossProviderModel(
                      bundle.providers,
                      activePreset.codeReviewers.map((r) => r.model),
                      [activePreset.developer.model, activePreset.expert.model],
                    );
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
                <ReorderableList
                  theme={theme}
                  compact={compact}
                  items={activePreset.codeReviewers}
                  disabled={!ready}
                  itemLabel={(idx) => t.codeRevRoleTitle(idx)}
                  reorderHandleLabel={t.reorderHandleLabel}
                  reorderHandleHint={t.reorderHandleHint}
                  moveUpLabel={t.moveUpLabel}
                  moveDownLabel={t.moveDownLabel}
                  onDraggingChange={handleDraggingChange}
                  onReorder={(fromIndex, toIndex) =>
                    updatePreset({
                      codeReviewers: moveArrayItem(
                        activePreset.codeReviewers,
                        fromIndex,
                        toIndex,
                      ),
                    })
                  }
                  renderItem={(rev, idx, meta) => (
                    <RoleModelRow
                      scope={props}
                      onHoverPicker={onHoverPicker}
                      theme={theme}
                      compact={compact}
                      lang={lang}
                      title={t.codeRevRoleTitle(meta.displayIndex)}
                      hint={t.codeRevRoleHint}
                      leading={meta.dragHandle}
                      spec={rev}
                      fallbacks={rev.fallbacks}
                      providers={bundle.providers}
                      onChange={(next) => {
                        if (!next) return;
                        updatePreset({
                          codeReviewers: activePreset.codeReviewers.map(
                            (r, i) => (i === idx ? next : r),
                          ),
                        });
                      }}
                      onFallbacksChange={(nextFallbacks) =>
                        updatePreset({
                          codeReviewers: activePreset.codeReviewers.map(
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
                        activePreset.codeReviewers.length > 1
                          ? () =>
                              updatePreset({
                                codeReviewers:
                                  activePreset.codeReviewers.filter(
                                    (_, i) => i !== idx,
                                  ),
                              })
                          : undefined
                      }
                    />
                  )}
                />
              </SettingsCard>
              {sameModelBlindspot ? (
                <CalloutBanner theme={theme}>
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 12 }}
                  >
                    {t.sameModelHint(activePreset.developer.model)}
                  </Text>
                </CalloutBanner>
              ) : null}
            </SettingsSection>

            <SettingsSection
              title={t.sectionComplex}
              info={t.sectionComplexInfo}
            >
              <SettingsCard>
                <RoleModelRow
                  scope={props}
                  onHoverPicker={onHoverPicker}
                  theme={theme}
                  compact={compact}
                  lang={lang}
                  title={t.expertRoleTitle}
                  hint={t.expertRoleHint}
                  spec={activePreset.expert}
                  fallbacks={activePreset.expert.fallbacks}
                  providers={bundle.providers}
                  onChange={(next) => {
                    if (next) updatePreset({ expert: next });
                  }}
                  onFallbacksChange={(nextFallbacks) =>
                    updatePreset({
                      expert: {
                        ...activePreset.expert,
                        ...(nextFallbacks.length > 0
                          ? { fallbacks: nextFallbacks }
                          : { fallbacks: undefined }),
                      },
                    })
                  }
                />
                <SettingsSwitch
                  label={t.separatePlanRevTitle}
                  hint={t.separatePlanRevHint}
                  value={activePreset.separatePlanReviewers ?? false}
                  onValueChange={(value) => {
                    updatePreset({
                      separatePlanReviewers: value,
                      planReviewers: (
                        independentPlans.current.get(activeName) ??
                        activePreset.codeReviewers
                      ).map(cloneRoleSpec),
                    });
                  }}
                />
                {activePreset.separatePlanReviewers ? (
                  <>
                    <ReorderableList
                      theme={theme}
                      compact={compact}
                      items={activePreset.planReviewers}
                      disabled={!ready}
                      itemLabel={(idx) => t.planRevRoleTitle(idx)}
                      reorderHandleLabel={t.reorderHandleLabel}
                      reorderHandleHint={t.reorderHandleHint}
                      moveUpLabel={t.moveUpLabel}
                      moveDownLabel={t.moveDownLabel}
                      onDraggingChange={handleDraggingChange}
                      onReorder={(fromIndex, toIndex) =>
                        updatePreset({
                          planReviewers: moveArrayItem(
                            activePreset.planReviewers,
                            fromIndex,
                            toIndex,
                          ),
                        })
                      }
                      renderItem={(rev, idx, meta) => (
                        <RoleModelRow
                          scope={props}
                          onHoverPicker={onHoverPicker}
                          theme={theme}
                          compact={compact}
                          lang={lang}
                          title={t.planRevRoleTitle(meta.displayIndex)}
                          hint={t.planRevRoleHint}
                          leading={meta.dragHandle}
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
                      )}
                    />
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
                            activePreset.planReviewers.map((r) => r.model),
                            [
                              activePreset.expert.model,
                              activePreset.developer.model,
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

            {showFallbackChain ||
            (failover.strategy === "off" && hasRoleBackup) ? (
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
            <CalloutBanner theme={theme}>
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                {t.failoverNoBackupsConfiguredHint}
              </Text>
            </CalloutBanner>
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
  return (
    <View
      ref={rootRef}
      style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}
    >
      {editor}
      {tooltip ? (
        <View
          style={{
            pointerEvents: "none",
            position: "absolute",
            left: tooltip.left,
            top: tooltip.top,
            bottom: tooltip.bottom,
            maxWidth: tooltip.maxWidth,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 6,
            zIndex: 50,
          }}
        >
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            {tooltip.label}
          </Text>
          {tooltip.detail ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
                fontFamily: MONO_FONT,
              }}
            >
              {tooltip.detail}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function SettingsTeamConfigSurface({
  host,
  theme,
  layout,
}: PluginSurfaceProps) {
  return (
    <TeamConfigView hostId={host?.id} theme={theme} compact={layout.compact} />
  );
}
