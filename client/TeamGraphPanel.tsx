import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginAgentPanelProps,
  type PluginScreenProps,
  type PluginWorkspacePanelProps,
  useRpc,
  useSubscription,
  useWorkspace,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AgentTreeSnapshotDto,
  controlCoordinatorRecoveryRpc,
  type ConversationGraphPayloadDto,
  type CoordinatorRecoveryStateDto,
  type GraphNodeDto,
  handoffCoordinatorRpc,
  compareHistoryTrees,
  HISTORY_PAGE_DEFAULT_LIMIT,
  type HistoryTreesPageDto,
  listHistoryTreesRpc,
  watchActiveTreesSubscription,
  watchConversationGraphSubscription,
} from "../shared/contracts.ts";
import { UI_TEXT, type UiLanguage } from "../shared/i18n.ts";
import { useUiLanguage } from "./locale.ts";
import { TeamConfigView } from "./TeamConfigScreen.tsx";
import {
  type HoverState,
  MONO_FONT,
  resolveUiTokens,
  roleIconName,
} from "./ui-theme.ts";
import {
  ToneBadge,
  CalloutBanner,
  ExecutionBranchConnector,
} from "./ui-primitives.tsx";

const CARD_WIDTH = 288;
const layerTone = {
  running: "accent",
  awaiting_permission: "warning",
  error: "danger",
  idle: "neutral",
} as const;
type OpenAgentFn = (input: { agentId: string; focusHost?: boolean }) => void;

const focusedAgentByWorkspace = new Map<string, string>();
const focusListeners = new Map<string, Set<() => void>>();

export function focusWorkspaceGraphAgent(
  workspaceId: string,
  agentId: string,
): void {
  if (!workspaceId || !agentId) return;
  focusedAgentByWorkspace.set(workspaceId, agentId);
  for (const fn of focusListeners.get(workspaceId) ?? []) fn();
}

function subscribeWorkspaceFocus(
  workspaceId: string,
  listener: () => void,
): () => void {
  let set = focusListeners.get(workspaceId);
  if (!set) {
    set = new Set();
    focusListeners.set(workspaceId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) focusListeners.delete(workspaceId);
  };
}

function formatShortTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${mm}-${dd} ${hh}:${mi}`;
  } catch {
    return "";
  }
}

function folderBasename(cwd: string): string {
  const cleaned = cwd.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cwd;
}

function statusMeta(theme: PluginTheme, lang: UiLanguage, node: GraphNodeDto) {
  const t = UI_TEXT[lang];
  const status = node.handedOffTo ? "handed_off" : node.status;
  switch (status) {
    case "running":
    case "initializing":
      return {
        dot: theme.colors.accent,
        border: theme.colors.accent,
        tone: "accent" as const,
        label: status === "running" ? t.statusRunning : t.statusInit,
      };
    case "awaiting_permission":
      return {
        dot: theme.colors.statusWarning,
        border: theme.colors.statusWarning,
        tone: "warning" as const,
        label: t.statusPerm,
      };
    case "error":
      return {
        dot: theme.colors.statusDanger,
        border: theme.colors.statusDanger,
        tone: "danger" as const,
        label: t.statusError,
      };
    case "closed":
    case "handed_off":
    case "idle":
      return {
        dot: theme.colors.foregroundMuted,
        border: theme.colors.border,
        tone: "neutral" as const,
        label: {
          closed: t.statusClosed,
          handed_off: t.statusHandedOff,
          idle: t.statusIdle,
        }[status],
      };
  }
}

function ToolbarButton({
  theme,
  icon,
  label,
  primary,
  compact,
  onPress,
}: {
  theme: PluginTheme;
  icon: string;
  label: string;
  primary?: boolean;
  compact?: boolean;
  onPress: () => void;
}) {
  const fg = primary ? theme.colors.accentForeground : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ hovered }: HoverState) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: compact ? 5 : 7,
        paddingHorizontal: compact ? 10 : 14,
        paddingVertical: compact ? 6 : 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: primary ? theme.colors.accent : theme.colors.border,
        backgroundColor: primary
          ? theme.colors.accent
          : hovered
            ? theme.colors.surface2
            : theme.colors.surface0,
        opacity: primary && hovered ? 0.9 : 1,
      })}
    >
      <Icon name={icon} size={compact ? 14 : 15} color={fg} />
      <Text
        numberOfLines={1}
        style={{ color: fg, fontSize: compact ? 12.5 : 13, fontWeight: "600" }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function NodeCard({
  node,
  theme,
  lang,
  selected,
  compact,
  siblingCount = 1,
  onSelect,
}: {
  node: GraphNodeDto;
  theme: PluginTheme;
  lang: UiLanguage;
  selected: boolean;
  compact: boolean;
  siblingCount?: number;
  onSelect: () => void;
}) {
  const pal = statusMeta(theme, lang, node);
  const tokens = resolveUiTokens(theme, compact);
  const isActive = pal.tone !== "neutral";
  const isWideParallelRow = !compact && siblingCount >= 3;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onSelect}
      style={({ hovered }: HoverState) => ({
        width: compact ? "100%" : CARD_WIDTH,
        opacity: node.handedOffTo ? 0.72 : 1,
        maxWidth: compact ? 380 : "100%",
        paddingHorizontal: isWideParallelRow ? 14 : 16,
        paddingVertical: 14,
        borderRadius: 14,
        borderWidth: selected || isActive ? 1.5 : 1,
        borderColor: selected
          ? theme.colors.accent
          : isActive
            ? pal.border
            : hovered
              ? theme.colors.foregroundMuted
              : theme.colors.border,
        backgroundColor: selected
          ? tokens.accentSoft
          : hovered
            ? theme.colors.surface2
            : theme.colors.surface1,
        gap: 10,
      })}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            flex: 1,
            minWidth: 0,
          }}
        >
          <View
            style={{
              width: 32,
              height: 32,
              borderRadius: 9,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: pal.border,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name={roleIconName(node.role)} size={16} color={pal.dot} />
          </View>
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              color: theme.colors.foreground,
              fontSize: tokens.body,
              fontWeight: "700",
            }}
          >
            {node.label}
          </Text>
        </View>

        <ToneBadge theme={theme} label={pal.label} tone={pal.tone} dot />
      </View>
      <View style={{ gap: 6 }}>
        <Text
          numberOfLines={1}
          style={{
            fontFamily: MONO_FONT,
            color: theme.colors.foreground,
            fontSize: tokens.code,
            backgroundColor: theme.colors.surface0,
            paddingVertical: 4,
            paddingHorizontal: 7,
            borderRadius: 7,
            alignSelf: "flex-start",
            maxWidth: "100%",
          }}
        >
          {node.modelBadge}
        </Text>
        {node.scopeLabel ? (
          <Text
            numberOfLines={1}
            style={{
              alignSelf: "flex-start",
              maxWidth: "100%",
              fontSize: tokens.small,
              color: theme.colors.foregroundMuted,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              paddingHorizontal: 6,
              paddingVertical: 2,
            }}
          >
            {UI_TEXT[lang].scopePrefix} {node.scopeLabel}
          </Text>
        ) : node.title && node.title !== node.label ? (
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}
          >
            {node.title}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function NodeInspectorCard({
  node,
  theme,
  lang,
  onOpenAgent,
}: {
  node: GraphNodeDto;
  theme: PluginTheme;
  lang: UiLanguage;
  onOpenAgent?: OpenAgentFn;
}) {
  const t = UI_TEXT[lang];
  const pal = statusMeta(theme, lang, node);
  const tokens = resolveUiTokens(theme, false);
  return (
    <View
      style={{
        width: "100%",
        maxWidth: 580,
        padding: 16,
        borderRadius: 14,
        borderWidth: 1.5,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        gap: 12,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flex: 1, minWidth: 180, gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            <Icon name={roleIconName(node.role)} size={15} color={pal.dot} />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 15,
                fontWeight: "700",
              }}
            >
              {node.label}
            </Text>
          </View>
        </View>
        {onOpenAgent ? (
          <ToolbarButton
            theme={theme}
            primary
            icon="ArrowUpRight"
            label={t.openSubagentBtn}
            onPress={() => onOpenAgent({ agentId: node.agentId })}
          />
        ) : null}
      </View>

      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Text
          style={{
            fontFamily: MONO_FONT,
            fontSize: tokens.code,
            color: theme.colors.foreground,
            flexShrink: 1,
          }}
        >
          {node.modelBadge}
        </Text>
        <ToneBadge theme={theme} label={pal.label} tone={pal.tone} dot />
        {node.scopeLabel ? (
          <ToneBadge
            theme={theme}
            label={`${t.scopePrefix} ${node.scopeLabel}`}
          />
        ) : null}
        <Text
          style={{
            ...tokens.telemetry,
            fontSize: tokens.small,
            color: theme.colors.foregroundMuted,
          }}
        >
          {formatShortTime(node.updatedAt)}
        </Text>
      </View>
      <View
        style={{
          padding: 10,
          borderRadius: 8,
          backgroundColor: theme.colors.surface0,
          gap: 4,
        }}
      >
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 11.5,
            fontWeight: "600",
          }}
        >
          {t.responsibilityTitle}
        </Text>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 13.5,
            lineHeight: 20,
          }}
        >
          {node.title}
        </Text>
      </View>
    </View>
  );
}

function activeRecovery(tree: AgentTreeSnapshotDto) {
  return tree.recovery?.phase === "handed_off" ? null : tree.recovery;
}

function recoveryLabel(
  recovery: CoordinatorRecoveryStateDto,
  lang: UiLanguage,
) {
  const t = UI_TEXT[lang];
  switch (recovery.phase) {
    case "waiting_reset":
      return t.recoveryWaitingTitle;
    case "checking":
      return t.recoveryCheckingTitle;
    case "resuming":
      return t.recoveryResumingTitle;
    case "handing_off":
      return t.recoveryHandingOffTitle;
    case "handed_off":
      return t.statusHandedOff;
    case "cooldown_exhausted":
      return t.recoveryExhaustedTitle;
  }
}

function CoordinatorRecoveryBanner({
  recovery,
  agentLabel,
  theme,
  lang,
  onControl,
  busy,
}: {
  recovery: CoordinatorRecoveryStateDto;
  agentLabel?: string;
  theme: PluginTheme;
  lang: UiLanguage;
  onControl?: (action: "cancel" | "resume_now" | "handoff_now") => void;
  busy: boolean;
}) {
  const t = UI_TEXT[lang];
  const title = [agentLabel, recoveryLabel(recovery, lang)]
    .filter(Boolean)
    .join(" · ");
  const metaParts = [
    typeof recovery.usedPct === "number"
      ? t.recoveryUsedPct(recovery.usedPct)
      : "",
    recovery.resetsAt
      ? t.recoveryResetAt(formatShortTime(recovery.resetsAt))
      : "",
    recovery.nextCheckAt
      ? t.recoveryNextCheck(formatShortTime(recovery.nextCheckAt))
      : "",
  ].filter(Boolean);

  return (
    <CalloutBanner
      theme={theme}
      tone={recovery.phase === "cooldown_exhausted" ? "danger" : "warning"}
      icon={recovery.phase === "handing_off" ? "ArrowRightLeft" : "Clock"}
    >
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "700",
        }}
      >
        {title}
      </Text>
      {metaParts.length > 0 ? (
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            fontVariant: ["tabular-nums"],
          }}
        >
          {metaParts.join(" · ")}
        </Text>
      ) : null}

      {recovery.reason ? (
        <Text
          numberOfLines={2}
          style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
        >
          {recovery.reason}
        </Text>
      ) : null}

      {onControl &&
      !busy &&
      (recovery.phase === "waiting_reset" ||
        recovery.phase === "cooldown_exhausted") ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ToolbarButton
            theme={theme}
            primary
            icon="ArrowRightLeft"
            label={t.recoveryHandoffNowBtn}
            onPress={() => onControl("handoff_now")}
          />
          {recovery.phase === "waiting_reset" ? (
            <>
              <ToolbarButton
                theme={theme}
                icon="Play"
                label={t.recoveryResumeNowBtn}
                onPress={() => onControl("resume_now")}
              />
              <ToolbarButton
                theme={theme}
                icon="X"
                label={t.recoveryCancelBtn}
                onPress={() => onControl("cancel")}
              />
            </>
          ) : null}
        </View>
      ) : null}
    </CalloutBanner>
  );
}

function AgentTreeCanvas({
  tree,
  theme,
  compact,
  lang,
  hideHeader,
  onOpenAgent,
  onRecoveryControl,
  recoveryBusy,
}: {
  tree: AgentTreeSnapshotDto;
  theme: PluginTheme;
  compact: boolean;
  lang: UiLanguage;
  hideHeader?: boolean;
  onOpenAgent?: OpenAgentFn;
  onRecoveryControl?: (
    agentId: string,
    action: "cancel" | "resume_now" | "handoff_now",
  ) => void;
  recoveryBusy?: boolean;
}) {
  const t = UI_TEXT[lang];
  const tokens = resolveUiTokens(theme, compact);
  const [canvasWidth, setCanvasWidth] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showEarlierStages, setShowEarlierStages] = useState(false);

  const allNodes = useMemo(
    () => tree.layers.flatMap((l) => l.nodes),
    [tree.layers],
  );
  const selectedNode = useMemo(
    () => allNodes.find((n) => n.agentId === selectedId) ?? null,
    [allNodes, selectedId],
  );

  const recovery = activeRecovery(tree);
  const collapseCutoffIdx = useMemo(() => {
    // Layer 0 is Coordinator and always stays visible. Collapse inactive earlier
    // stages only when total layers > 5 and at least 2 earlier stages can be folded.
    if (tree.layers.length <= 5) return 1;

    const recoveryAgentId = recovery?.agentId;
    const firstLiveIdx = tree.layers.findIndex(
      (layer, idx) =>
        idx >= 1 &&
        (layer.status !== "idle" ||
          (recoveryAgentId !== undefined &&
            layer.nodes.some((n) => n.agentId === recoveryAgentId))),
    );

    // Keep 1 immediate upstream stage above the first live stage for context,
    // or keep the final 3 stages when the entire tree is idle.
    const anchorIdx =
      firstLiveIdx >= 1
        ? Math.max(1, firstLiveIdx - 1)
        : tree.layers.length - 3;
    return anchorIdx - 1 >= 2 ? anchorIdx : 1;
  }, [tree.layers, recovery]);

  const hiddenStageCount = collapseCutoffIdx > 1 ? collapseCutoffIdx - 1 : 0;
  const hiddenAgentCount = useMemo(
    () =>
      collapseCutoffIdx > 1
        ? tree.layers
            .slice(1, collapseCutoffIdx)
            .reduce((sum, l) => sum + l.nodes.length, 0)
        : 0,
    [collapseCutoffIdx, tree.layers],
  );
  const selectedInHiddenRange = useMemo(
    () =>
      Boolean(
        selectedId &&
        collapseCutoffIdx > 1 &&
        tree.layers
          .slice(1, collapseCutoffIdx)
          .some((l) => l.nodes.some((n) => n.agentId === selectedId)),
      ),
    [collapseCutoffIdx, selectedId, tree.layers],
  );
  const showSummary =
    !recovery && tree.totalAgents > 1 && tree.runningCount === 0;
  const earlierExpanded = showEarlierStages || selectedInHiddenRange;

  return (
    <View
      style={{
        width: "100%",
        maxWidth: 1080,
        alignSelf: "center",
        gap: 20,
      }}
    >
      {!hideHeader ? (
        <View
          style={{
            padding: compact ? 14 : 18,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 10,
          }}
        >
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: tokens.title,
              fontWeight: "700",
              lineHeight: 25,
            }}
            numberOfLines={3}
          >
            {tree.title}
          </Text>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            {tree.runningCount > 0 ? (
              <ToneBadge
                theme={theme}
                dot
                tone="accent"
                label={t.statusRunningCount(tree.runningCount)}
              />
            ) : null}
            {tree.attentionCount > 0 ? (
              <ToneBadge
                theme={theme}
                dot
                tone="warning"
                label={t.statusAttentionCount(tree.attentionCount)}
              />
            ) : null}
            {tree.archived ? (
              <ToneBadge theme={theme} label={t.statusArchived} />
            ) : !recovery &&
              tree.runningCount === 0 &&
              tree.attentionCount === 0 ? (
              <ToneBadge theme={theme} dot label={t.statusNotRunning} />
            ) : null}
            <ToneBadge
              theme={theme}
              label={`${t.agentCountLabel(tree.totalAgents)} · ${formatShortTime(tree.updatedAt)}`}
            />
          </View>
        </View>
      ) : null}

      {recovery ? (
        <CoordinatorRecoveryBanner
          recovery={recovery}
          agentLabel={
            allNodes.find((n) => n.agentId === recovery.agentId)?.label
          }
          theme={theme}
          lang={lang}
          busy={Boolean(recoveryBusy)}
          onControl={
            onRecoveryControl
              ? (action) => onRecoveryControl(recovery.agentId, action)
              : undefined
          }
        />
      ) : null}

      <View
        style={{
          alignItems: "center",
          paddingVertical: hideHeader ? 8 : 12,
          paddingHorizontal: compact ? 4 : 12,
        }}
      >
        <View
          style={{ width: "100%", alignItems: "center" }}
          onLayout={({ nativeEvent }) => {
            const width = Math.round(nativeEvent.layout.width);
            if (width !== canvasWidth) setCanvasWidth(width);
          }}
        >
          {tree.layers.map((layer, idx) => {
            const isCollapsibleStage =
              collapseCutoffIdx > 1 && idx >= 1 && idx < collapseCutoffIdx;
            if (isCollapsibleStage && !earlierExpanded) {
              if (idx !== 1) return null;
              return (
                <View
                  key="collapsed-earlier-stages"
                  style={{ width: "100%", alignItems: "center" }}
                >
                  <View
                    style={{
                      width: 2,
                      height: 14,
                      backgroundColor: theme.colors.border,
                    }}
                  />
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setShowEarlierStages(true)}
                    style={({ hovered }: HoverState) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingHorizontal: 14,
                      paddingVertical: 8,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: hovered
                        ? theme.colors.foregroundMuted
                        : theme.colors.border,
                      backgroundColor: hovered
                        ? theme.colors.surface2
                        : theme.colors.surface1,
                    })}
                  >
                    <Icon
                      name="ChevronRight"
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                    <Icon
                      name="History"
                      size={13}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: "600",
                      }}
                    >
                      {t.collapsedStagesLabel(
                        hiddenStageCount,
                        hiddenAgentCount,
                      )}
                    </Text>
                  </Pressable>
                </View>
              );
            }

            const gap = layer.nodes.length >= 3 ? 12 : 14;
            const step = CARD_WIDTH + gap;
            const measured = !compact && canvasWidth !== null;
            const maxCols = measured
              ? Math.max(1, Math.min(3, Math.floor((canvasWidth + gap) / step)))
              : 1;
            const rows: GraphNodeDto[][] = [];
            if (!measured || layer.nodes.length <= maxCols) {
              rows.push(layer.nodes);
            } else {
              for (
                let start = 0;
                start < layer.nodes.length;
                start += maxCols
              ) {
                rows.push(layer.nodes.slice(start, start + maxCols));
              }
            }
            // Wrapped cards are peers. A bus spanning only one row would imply a dependency.
            const branch =
              measured && rows.length === 1 && layer.nodes.length > 1;
            const railColor =
              branch && layer.status !== "idle"
                ? tokens[`${layerTone[layer.status]}Border`]
                : theme.colors.border;
            const selectedInLayer =
              selectedNode &&
              layer.nodes.some((n) => n.agentId === selectedNode.agentId)
                ? selectedNode
                : null;
            return (
              <View
                key={layer.layerId}
                style={{ width: "100%", alignItems: "center" }}
              >
                {idx === 1 && collapseCutoffIdx > 1 && earlierExpanded ? (
                  <View style={{ alignItems: "center", paddingTop: 4 }}>
                    <View
                      style={{
                        width: 2,
                        height: 12,
                        backgroundColor: theme.colors.border,
                      }}
                    />
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        setShowEarlierStages(false);
                        if (selectedInHiddenRange) setSelectedId(null);
                      }}
                      style={({ hovered }: HoverState) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        paddingHorizontal: 12,
                        paddingVertical: 6,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: hovered
                          ? theme.colors.foregroundMuted
                          : theme.colors.border,
                        backgroundColor: hovered
                          ? theme.colors.surface2
                          : theme.colors.surface0,
                      })}
                    >
                      <Icon
                        name="ChevronDown"
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: 11.5,
                          fontWeight: "600",
                        }}
                      >
                        {t.collapseStagesBtn(hiddenStageCount)}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {idx > 0 ? (
                  <>
                    <View
                      style={{
                        width: 2,
                        height: 16,
                        backgroundColor: theme.colors.border,
                      }}
                    />
                    <ToneBadge
                      theme={theme}
                      label={layer.title}
                      tone={layerTone[layer.status]}
                      dot
                    />
                  </>
                ) : null}

                {idx > 0 && rows.length === 1 ? (
                  <ExecutionBranchConnector
                    columns={branch ? layer.nodes.length : 1}
                    step={step}
                    direction="out"
                    color={railColor}
                  />
                ) : null}
                <View
                  style={{
                    width: "100%",
                    gap: 12,
                    marginTop: idx > 0 && rows.length > 1 ? 12 : 0,
                  }}
                >
                  {rows.map((row, rowIndex) => (
                    <View
                      key={rowIndex}
                      style={{
                        flexDirection: compact ? "column" : "row",
                        alignItems: compact ? "center" : "stretch",
                        justifyContent: "center",
                        flexWrap: measured ? "nowrap" : "wrap",
                        width: "100%",
                        gap,
                      }}
                    >
                      {row.map((node) => (
                        <NodeCard
                          key={node.agentId}
                          node={node}
                          theme={theme}
                          lang={lang}
                          selected={selectedId === node.agentId}
                          compact={compact}
                          siblingCount={layer.nodes.length}
                          onSelect={() =>
                            setSelectedId((prev) =>
                              prev === node.agentId ? null : node.agentId,
                            )
                          }
                        />
                      ))}
                    </View>
                  ))}
                </View>
                {branch && (idx < tree.layers.length - 1 || showSummary) ? (
                  <ExecutionBranchConnector
                    columns={layer.nodes.length}
                    step={step}
                    direction="in"
                    color={railColor}
                  />
                ) : null}
                {selectedInLayer ? (
                  <View
                    style={{
                      width: "100%",
                      alignItems: "center",
                      marginTop: 12,
                    }}
                  >
                    <NodeInspectorCard
                      node={selectedInLayer}
                      theme={theme}
                      lang={lang}
                      onOpenAgent={onOpenAgent}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
        {showSummary ? (
          <View style={{ width: "100%", alignItems: "center" }}>
            <View
              style={{
                width: 2,
                height: 16,
                backgroundColor: theme.colors.border,
              }}
            />
            <ToneBadge
              theme={theme}
              label={
                tree.attentionCount > 0 ? t.terminalErrorStage : t.terminalStage
              }
              tone={tree.attentionCount > 0 ? "warning" : "neutral"}
            />
            <View
              style={{
                width: 2,
                height: 12,
                backgroundColor: theme.colors.border,
              }}
            />
            <Pressable
              accessibilityRole="button"
              disabled={!onOpenAgent}
              onPress={() => onOpenAgent?.({ agentId: tree.rootAgentId })}
              style={({ hovered }: HoverState) => ({
                width: compact ? "100%" : 320,
                maxWidth: "100%",
                paddingHorizontal: 16,
                paddingVertical: 12,
                borderRadius: 14,
                borderWidth: 1.5,
                borderColor:
                  tree.attentionCount > 0
                    ? theme.colors.statusWarning
                    : theme.colors.border,
                backgroundColor:
                  hovered && onOpenAgent
                    ? theme.colors.surface2
                    : theme.colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
              })}
            >
              <View
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 16,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor:
                    tree.attentionCount > 0
                      ? theme.colors.statusWarning
                      : theme.colors.border,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon
                  name={tree.attentionCount > 0 ? "AlertTriangle" : "Users"}
                  size={16}
                  color={
                    tree.attentionCount > 0
                      ? theme.colors.statusWarning
                      : theme.colors.foregroundMuted
                  }
                />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text
                    numberOfLines={2}
                    style={{
                      flexShrink: 1,
                      color: theme.colors.foreground,
                      fontSize: 14,
                      fontWeight: "700",
                    }}
                  >
                    {tree.archived
                      ? t.statusArchived
                      : tree.attentionCount > 0
                        ? t.terminalErrorTitle
                        : t.statusNotRunning}
                  </Text>
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11.5,
                    }}
                  >
                    {formatShortTime(tree.updatedAt)}
                  </Text>
                </View>
                {tree.attentionCount > 0 || onOpenAgent ? (
                  <Text
                    numberOfLines={2}
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 12,
                    }}
                  >
                    {tree.attentionCount > 0
                      ? t.terminalErrorSubtitle
                      : t.terminalSubtitle}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          </View>
        ) : null}

        {!selectedNode ? (
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12.5,
              marginTop: 18,
            }}
          >
            {t.pickNodeHint}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function GraphEmptyState({
  theme,
  icon,
  title,
  description,
  children,
}: {
  theme: PluginTheme;
  icon: string;
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <View
      style={{
        flex: 1,
        padding: 16,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        style={{
          alignItems: "center",
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 14,
          width: "100%",
          maxWidth: 480,
          padding: 24,
          gap: 12,
        }}
      >
        <View
          style={{
            backgroundColor: theme.colors.surface0,
            borderRadius: 12,
            padding: 12,
          }}
        >
          <Icon name={icon} size={24} color={theme.colors.foregroundMuted} />
        </View>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 15,
            fontWeight: "600",
            textAlign: "center",
          }}
        >
          {title}
        </Text>
        {description ? (
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 13,
              lineHeight: 20,
              textAlign: "center",
            }}
          >
            {description}
          </Text>
        ) : null}
        {children}
      </View>
    </View>
  );
}

function ConversationGraphPanelContent({
  hostId,
  theme,
  layout,
  workspaceId,
  agentId,
  navigation,
}: {
  hostId?: string;
  theme: PluginTheme;
  layout: PluginWorkspacePanelProps["layout"];
  workspaceId: string;
  agentId?: string;
  navigation?: PluginWorkspacePanelProps["navigation"];
}) {
  const lang = useUiLanguage();
  const t = UI_TEXT[lang];
  const toast = useToast();
  const runHandoff = useRpc(handoffCoordinatorRpc);
  const controlRecovery = useRpc(controlCoordinatorRecoveryRpc);
  const [viewMode, setViewMode] = useState<"graph" | "config">("graph");
  const [actionBusy, setActionBusy] = useState(false);
  const [payload, setPayload] = useState<ConversationGraphPayloadDto | null>(
    null,
  );
  const effectiveWorkspaceId = payload?.workspaceId || workspaceId;
  const directory = useWorkspace(effectiveWorkspaceId, (ws) => ws.directory);

  const subInput = useMemo(
    () => ({
      ...(workspaceId ? { workspaceId } : {}),
      ...(agentId ? { agentId } : {}),
      language: lang,
    }),
    [workspaceId, agentId, lang],
  );

  useSubscription(watchConversationGraphSubscription, subInput, (ev) => {
    if (agentId) {
      if (ev.viewerAgentId && ev.viewerAgentId !== agentId) return;
    } else if (
      workspaceId &&
      ev.workspaceId &&
      ev.workspaceId !== workspaceId
    ) {
      return;
    }
    setPayload(ev);
  });

  const openAgent: OpenAgentFn | undefined = navigation?.openAgent
    ? ({ agentId: targetAgentId, focusHost }) =>
        navigation.openAgent({
          agentId: targetAgentId,
          ...(focusHost ? { focusHost } : {}),
        })
    : undefined;

  const mainChatId =
    payload?.tree?.rootAgentId ??
    (agentId ? (payload?.rootAgentId ?? agentId) : null);

  const handleManualHandoff = async (targetCoordId: string) => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await runHandoff({
        agentId: targetCoordId,
        language: lang,
      });
      toast.show(res.message);
      focusWorkspaceGraphAgent(workspaceId, res.toAgentId);
      openAgent?.({ agentId: res.toAgentId });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const handleRecoveryControl = async (
    targetCoordId: string,
    action: "cancel" | "resume_now" | "handoff_now",
  ) => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await controlRecovery({
        agentId: targetCoordId,
        action,
        language: lang,
      });
      toast.show(res.message);
      if (res.newAgentId) {
        focusWorkspaceGraphAgent(workspaceId, res.newAgentId);
        openAgent?.({ agentId: res.newAgentId });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const topBarPadding = layout.compact ? 14 : 22;

  if (viewMode === "config") {
    return (
      <View
        style={{
          flex: 1,
          minHeight: 0,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: topBarPadding,
            paddingVertical: 12,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 10,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <ToolbarButton
              theme={theme}
              icon="Users"
              label={t.backToGraph}
              onPress={() => setViewMode("graph")}
            />
            {mainChatId && openAgent ? (
              <ToolbarButton
                theme={theme}
                icon="ArrowLeft"
                label={t.backToMainChat}
                onPress={() => openAgent({ agentId: mainChatId })}
              />
            ) : null}
          </View>
        </View>
        <TeamConfigView
          hostId={hostId}
          theme={theme}
          compact={layout.compact}
          cwd={directory || undefined}
        />
      </View>
    );
  }

  if (!payload) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <Loading />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          paddingHorizontal: topBarPadding,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {mainChatId && openAgent ? (
            <ToolbarButton
              theme={theme}
              icon="ArrowLeft"
              label={t.backToMainChat}
              compact={layout.compact}
              onPress={() => openAgent({ agentId: mainChatId })}
            />
          ) : null}
        </View>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          {payload.tree && mainChatId && !actionBusy ? (
            <ToolbarButton
              theme={theme}
              icon="ArrowRightLeft"
              label={t.handoffNowBtn}
              compact={layout.compact}
              onPress={() => void handleManualHandoff(mainChatId)}
            />
          ) : null}
          <ToolbarButton
            theme={theme}
            icon="Settings2"
            label={t.configureTeam}
            compact={layout.compact}
            onPress={() => setViewMode("config")}
          />
        </View>
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: topBarPadding,
          paddingVertical: layout.compact ? 16 : 24,
        }}
      >
        {payload.tree ? (
          <AgentTreeCanvas
            key={payload.tree.rootAgentId}
            tree={payload.tree}
            theme={theme}
            compact={layout.compact}
            lang={lang}
            onOpenAgent={openAgent}
            onRecoveryControl={(id, act) => void handleRecoveryControl(id, act)}
            recoveryBusy={actionBusy}
          />
        ) : (
          <GraphEmptyState
            theme={theme}
            icon="Users"
            title={t.emptyTitle}
            description={t.emptyDesc}
          />
        )}
      </ScrollView>
    </View>
  );
}

export function ConversationTeamScreen({
  host,
  theme,
  layout,
  params,
  navigation,
}: PluginScreenProps) {
  const workspaceId = params?.workspaceId?.trim() ?? "";
  const agentId = params?.agentId?.trim() || undefined;
  return (
    <ConversationGraphPanelContent
      hostId={host?.id}
      key={`${workspaceId}:${agentId ?? ""}`}
      theme={theme}
      layout={layout}
      workspaceId={workspaceId}
      agentId={agentId}
      navigation={navigation}
    />
  );
}

export function AgentConversationGraphPanel({
  host,
  theme,
  layout,
  workspaceId,
  params,
  agentId,
  navigation,
}: PluginAgentPanelProps) {
  const targetAgentId = params?.agentId ?? agentId;
  return (
    <ConversationGraphPanelContent
      hostId={host?.id}
      key={`${workspaceId}:${targetAgentId ?? ""}`}
      theme={theme}
      layout={layout}
      workspaceId={workspaceId}
      agentId={targetAgentId}
      navigation={navigation}
    />
  );
}

export function WorkspaceConversationGraphPanel({
  host,
  theme,
  layout,
  workspaceId,
  navigation,
}: PluginWorkspacePanelProps) {
  const [, setFocusTick] = useState(0);

  useEffect(() => {
    return subscribeWorkspaceFocus(workspaceId, () => {
      setFocusTick((n) => n + 1);
    });
  }, [workspaceId]);

  const focusedAgentId = focusedAgentByWorkspace.get(workspaceId);

  return (
    <ConversationGraphPanelContent
      hostId={host?.id}
      key={`${workspaceId}:${focusedAgentId ?? ""}`}
      theme={theme}
      layout={layout}
      workspaceId={workspaceId}
      agentId={focusedAgentId}
      navigation={navigation}
    />
  );
}

function CollapsibleTreeList({
  trees,
  expandedId,
  onToggle,
  theme,
  compact,
  lang,
  padding,
  openAgent,
  showLiveStatus,
  footer,
}: {
  trees: AgentTreeSnapshotDto[];
  expandedId: string | null;
  onToggle: (rootAgentId: string) => void;
  theme: PluginTheme;
  compact: boolean;
  lang: UiLanguage;
  padding: number;
  openAgent?: OpenAgentFn;
  showLiveStatus?: boolean;
  footer?: ReactNode;
}) {
  const t = UI_TEXT[lang];
  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{ padding, gap: 10 }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: 1080,
          alignSelf: "center",
          gap: 10,
        }}
      >
        {trees.map((tr) => {
          const expanded = expandedId === tr.rootAgentId;
          const recovery = activeRecovery(tr);
          const statusDotColor =
            tr.attentionCount > 0 || recovery
              ? theme.colors.statusWarning
              : tr.runningCount > 0
                ? theme.colors.accent
                : null;
          const metaLine = [
            recovery ? recoveryLabel(recovery, lang) : "",
            showLiveStatus && tr.attentionCount > 0
              ? t.statusAttentionCount(tr.attentionCount)
              : "",
            showLiveStatus && tr.runningCount > 0
              ? t.statusRunningCount(tr.runningCount)
              : "",
            folderBasename(tr.cwd),
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <View
              key={tr.rootAgentId}
              style={{
                borderRadius: 12,
                borderWidth: 1,
                borderColor: expanded
                  ? theme.colors.accent
                  : theme.colors.border,
                backgroundColor: theme.colors.surface1,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingRight: openAgent ? 14 : 0,
                  gap: 10,
                }}
              >
                {showLiveStatus && statusDotColor ? (
                  <View
                    style={{
                      width: 3,
                      borderRadius: 2,
                      alignSelf: "stretch",
                      marginVertical: 10,
                      marginLeft: 10,
                      backgroundColor: statusDotColor,
                    }}
                  />
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onToggle(tr.rootAgentId)}
                  style={({ hovered }: HoverState) => ({
                    flex: 1,
                    minWidth: 0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    paddingLeft: showLiveStatus && statusDotColor ? 0 : 16,
                    paddingRight: 16,
                    paddingVertical: 14,
                    backgroundColor: hovered
                      ? theme.colors.surface2
                      : "transparent",
                  })}
                >
                  <Icon
                    name={expanded ? "ChevronDown" : "ChevronRight"}
                    size={16}
                    color={theme.colors.foregroundMuted}
                  />
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 7,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          color: theme.colors.foreground,
                          fontSize: 14,
                          fontWeight: "600",
                        }}
                      >
                        {tr.title}
                      </Text>
                      {tr.archived ? (
                        <ToneBadge theme={theme} label={t.statusArchived} />
                      ) : null}
                    </View>
                    <Text
                      numberOfLines={compact ? 2 : 1}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                      }}
                    >
                      {metaLine ? `${metaLine} · ` : ""}
                      <Text
                        style={{
                          fontFamily: MONO_FONT,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {t.agentCountLabel(tr.totalAgents)} ·{" "}
                        {formatShortTime(tr.updatedAt)}
                      </Text>
                    </Text>
                  </View>
                </Pressable>

                {openAgent ? (
                  <ToolbarButton
                    theme={theme}
                    icon="ArrowUpRight"
                    label={t.openSubagentBtn}
                    compact={compact}
                    onPress={() => openAgent({ agentId: tr.rootAgentId })}
                  />
                ) : null}
              </View>

              {expanded ? (
                <View
                  style={{
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    padding: compact ? 12 : 18,
                  }}
                >
                  <AgentTreeCanvas
                    key={tr.rootAgentId}
                    tree={tr}
                    theme={theme}
                    compact={compact}
                    lang={lang}
                    hideHeader
                    onOpenAgent={openAgent}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
        {footer ? (
          <View style={{ alignItems: "center", gap: 8 }}>{footer}</View>
        ) : null}
      </View>
    </ScrollView>
  );
}

type HistoryFeed = Omit<HistoryTreesPageDto, "trees"> & {
  lang: UiLanguage;
  status: "idle" | "loading" | "ready" | "error";
  items: AgentTreeSnapshotDto[];
  loadingMore: boolean;
  error: boolean;
};

function emptyHistory(lang: UiLanguage): HistoryFeed {
  return {
    lang,
    status: "idle",
    items: [],
    totalCount: 0,
    truncated: false,
    nextCursor: null,
    hasMore: false,
    loadingMore: false,
    error: false,
  };
}

function useHistoryFeed(enabled: boolean, lang: UiLanguage) {
  const list = useRpc(listHistoryTreesRpc);
  const [feed, setFeed] = useState<HistoryFeed>(() => emptyHistory(lang));
  const request = useRef(0);
  async function load() {
    const append = feed.lang === lang && feed.status === "ready";
    const cursor = append ? feed.nextCursor : null;
    if (append && (!cursor || feed.loadingMore)) return;
    const seq = ++request.current;
    setFeed(
      append
        ? { ...feed, loadingMore: true, error: false }
        : { ...emptyHistory(lang), status: "loading" },
    );
    try {
      const { trees, ...page } = await list({
        language: lang,
        ...(cursor ? { cursor } : {}),
      });
      if (seq !== request.current) return;
      const items = new Map<string, AgentTreeSnapshotDto>();
      if (append)
        feed.items.forEach((tree) => items.set(tree.rootAgentId, tree));
      trees.forEach((tree) => items.set(tree.rootAgentId, tree));
      setFeed({
        ...page,
        lang,
        items: [...items.values()],
        status: "ready",
        loadingMore: false,
        error: false,
      });
    } catch {
      if (seq !== request.current) return;
      setFeed(
        append
          ? { ...feed, loadingMore: false, error: true }
          : { ...emptyHistory(lang), status: "error", error: true },
      );
    }
  }
  useEffect(() => {
    if (enabled && (feed.status === "idle" || feed.lang !== lang)) void load();
  }, [enabled, feed.status, feed.lang, lang]);
  return { feed, load };
}

function visibleHistory(
  feed: HistoryFeed,
  running: AgentTreeSnapshotDto[],
  idle: AgentTreeSnapshotDto[],
) {
  if (feed.status !== "ready")
    return {
      visibleHistoryTrees: feed.status === "error" ? idle : [],
      prependedLiveIdleCount: 0,
    };
  const active = new Set(running.map((tr) => tr.rootAgentId));
  const items = new Map(
    feed.items
      .filter((tr) => !active.has(tr.rootAgentId))
      .map((tr) => [tr.rootAgentId, tr]),
  );
  const first = feed.items[0];
  let prependedLiveIdleCount = 0;
  idle.forEach((tr) => {
    const previous = items.get(tr.rootAgentId);
    if (previous) {
      const updated = Date.parse(tr.updatedAt);
      const previousTime = Date.parse(previous.updatedAt);
      if (
        previous.archived
          ? updated >
            Math.max(
              previousTime,
              Date.parse(previous.archivedAt ?? previous.updatedAt),
            )
          : updated >= previousTime
      )
        items.set(tr.rootAgentId, tr);
    } else if (
      !first ||
      Date.parse(tr.updatedAt) >= Date.parse(first.updatedAt)
    ) {
      items.set(tr.rootAgentId, tr);
      prependedLiveIdleCount++;
    }
  });
  return {
    visibleHistoryTrees: [...items.values()].sort(compareHistoryTrees),
    prependedLiveIdleCount,
  };
}

export function GlobalTeamGraphScreen({
  host,
  theme,
  layout,
  params,
  navigation,
}: PluginScreenProps) {
  const lang = useUiLanguage();
  const t = UI_TEXT[lang];
  const [tab, setTab] = useState<"running" | "history" | "config">(
    params?.tab === "config"
      ? "config"
      : params?.tab === "history"
        ? "history"
        : "running",
  );
  const [trees, setTrees] = useState<AgentTreeSnapshotDto[] | null>(null);
  const [expandedRunningId, setExpandedRunningId] = useState<string | null>(
    null,
  );
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (params?.tab === "config") setTab("config");
    else if (params?.tab === "history") setTab("history");
  }, [params?.tab]);

  const subInput = useMemo(() => ({ language: lang }), [lang]);
  useSubscription(watchActiveTreesSubscription, subInput, (ev) => {
    setTrees(ev.trees);
  });

  const openAgent: OpenAgentFn | undefined = navigation?.openAgent
    ? ({ agentId }) => navigation.openAgent({ agentId, focusHost: true })
    : undefined;

  const runningTrees = useMemo(
    () =>
      (trees ?? []).filter(
        (tr) =>
          tr.runningCount + tr.attentionCount > 0 ||
          Boolean(activeRecovery(tr)),
      ),
    [trees],
  );
  const fallbackIdleTrees = useMemo(
    () =>
      (trees ?? []).filter(
        (tr) =>
          !tr.archived &&
          tr.runningCount + tr.attentionCount === 0 &&
          !activeRecovery(tr),
      ),
    [trees],
  );

  const { feed, load } = useHistoryFeed(tab === "history", lang);
  const { visibleHistoryTrees, prependedLiveIdleCount } = useMemo(
    () => visibleHistory(feed, runningTrees, fallbackIdleTrees),
    [feed, runningTrees, fallbackIdleTrees],
  );
  const ready = feed.status === "ready" && feed.lang === lang;
  const displayCount = Math.max(
    visibleHistoryTrees.length,
    feed.totalCount + prependedLiveIdleCount,
  );
  const suffix =
    ready && displayCount > 0
      ? ` (${displayCount}${feed.truncated ? "+" : ""})`
      : "";
  const retry = (
    <ToolbarButton
      compact
      theme={theme}
      icon="RotateCcw"
      label={t.historyRetryBtn}
      onPress={load}
    />
  );
  const footer = feed.error ? (
    <>
      <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
        {t.historyLoadError}
      </Text>
      {retry}
    </>
  ) : feed.hasMore ? (
    <ToolbarButton
      compact
      theme={theme}
      icon={feed.loadingMore ? "Loader" : "ChevronDown"}
      label={feed.loadingMore ? t.loadingMoreHistory : t.loadMoreHistoryBtn}
      onPress={load}
    />
  ) : visibleHistoryTrees.length > HISTORY_PAGE_DEFAULT_LIMIT &&
    !feed.truncated ? (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
      {t.historyEndCaption(visibleHistoryTrees.length)}
    </Text>
  ) : null;
  const padding = layout.compact ? 14 : 24;

  return (
    <View
      style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: padding,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            padding: 3,
            borderRadius: 10,
            backgroundColor: theme.colors.surface0,
            maxWidth: "100%",
          }}
        >
          {(
            [
              {
                key: "running" as const,
                label:
                  runningTrees.length > 0
                    ? `${t.tabRunning} (${runningTrees.length})`
                    : t.tabRunning,
              },
              {
                key: "history" as const,
                label: t.tabHistory + suffix,
              },
              { key: "config" as const, label: t.tabConfig },
            ] as const
          ).map((item) => {
            const active = tab === item.key;
            return (
              <Pressable
                key={item.key}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setTab(item.key)}
                style={({ hovered }: HoverState) => ({
                  flexShrink: 1,
                  paddingHorizontal: layout.compact ? 9 : 14,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active ? theme.colors.accent : "transparent",
                  backgroundColor: active
                    ? theme.colors.surface1
                    : hovered
                      ? theme.colors.surface2
                      : "transparent",
                })}
              >
                <Text
                  style={{
                    color: active
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted,
                    fontSize: 13.5,
                    fontWeight: active ? "700" : "500",
                  }}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {tab === "config" ? (
        <TeamConfigView
          hostId={host?.id}
          theme={theme}
          compact={layout.compact}
          cwd={params?.cwd || undefined}
        />
      ) : tab === "running" ? (
        trees === null ? (
          <Loading />
        ) : runningTrees.length === 0 ? (
          <GraphEmptyState theme={theme} icon="Users" title={t.noRunningYet}>
            {!ready || displayCount > 0 ? (
              <ToolbarButton
                theme={theme}
                icon="History"
                label={t.viewHistoryBtn + suffix}
                onPress={() => setTab("history")}
              />
            ) : null}
          </GraphEmptyState>
        ) : (
          <CollapsibleTreeList
            trees={runningTrees}
            expandedId={expandedRunningId}
            onToggle={(id) =>
              setExpandedRunningId((prev) => (prev === id ? null : id))
            }
            theme={theme}
            compact={layout.compact}
            lang={lang}
            padding={padding}
            openAgent={openAgent}
            showLiveStatus
          />
        )
      ) : feed.lang !== lang ||
        feed.status === "loading" ||
        feed.status === "idle" ? (
        <Loading />
      ) : visibleHistoryTrees.length === 0 && feed.status === "error" ? (
        <GraphEmptyState
          theme={theme}
          icon="AlertTriangle"
          title={t.historyLoadError}
        >
          {retry}
        </GraphEmptyState>
      ) : visibleHistoryTrees.length === 0 && !feed.hasMore ? (
        <GraphEmptyState theme={theme} icon="History" title={t.noHistoryYet} />
      ) : (
        <CollapsibleTreeList
          trees={visibleHistoryTrees}
          footer={footer}
          expandedId={expandedHistoryId}
          onToggle={(id) =>
            setExpandedHistoryId((prev) => (prev === id ? null : id))
          }
          theme={theme}
          compact={layout.compact}
          lang={lang}
          padding={padding}
          openAgent={openAgent}
        />
      )}
    </View>
  );
}
