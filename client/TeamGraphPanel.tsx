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
import { useEffect, useMemo, useState } from "react";
import {
  Pressable,
  type PressableStateCallbackType,
  Text,
  View,
} from "react-native";
import {
  type AgentRoleDto,
  type AgentTreeSnapshotDto,
  controlCoordinatorRecoveryRpc,
  type ConversationGraphPayloadDto,
  type CoordinatorRecoveryStateDto,
  type GraphNodeDto,
  handoffCoordinatorRpc,
  type LiveAgentStatusDto,
  watchActiveTreesSubscription,
  watchConversationGraphSubscription,
} from "../shared/contracts.ts";
import { UI_TEXT, type UiLanguage } from "../shared/i18n.ts";
import { useUiLanguage } from "./locale.ts";
import { TeamConfigView } from "./TeamConfigScreen.tsx";

type HoverState = PressableStateCallbackType & { hovered?: boolean };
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

function roleIconName(role: AgentRoleDto): string {
  switch (role) {
    case "coordinator":
      return "Compass";
    case "expert":
      return "Brain";
    case "plan-reviewer":
      return "FileSearch";
    case "developer":
      return "Code2";
    case "code-reviewer":
      return "ScanSearch";
    case "subagent":
      return "Bot";
  }
}

function statusMeta(
  theme: PluginTheme,
  lang: UiLanguage,
  status: LiveAgentStatusDto,
  role?: AgentRoleDto,
  treeRunningCount = 0,
) {
  const t = UI_TEXT[lang];
  switch (status) {
    case "running":
      return {
        dot: theme.colors.accent,
        border: theme.colors.accent,
        labelColor: theme.colors.foreground,
        pillBg: theme.colors.surface2,
        pillBorder: theme.colors.accent,
        label: t.statusRunning,
      };
    case "initializing":
      return {
        dot: theme.colors.accent,
        border: theme.colors.accent,
        labelColor: theme.colors.foreground,
        pillBg: theme.colors.surface2,
        pillBorder: theme.colors.accent,
        label: t.statusInit,
      };
    case "awaiting_permission":
      return {
        dot: theme.colors.statusWarning,
        border: theme.colors.statusWarning,
        labelColor: theme.colors.statusWarning,
        pillBg: theme.colors.surface2,
        pillBorder: theme.colors.statusWarning,
        label: t.statusPerm,
      };
    case "error":
      return {
        dot: theme.colors.statusDanger,
        border: theme.colors.statusDanger,
        labelColor: theme.colors.statusDanger,
        pillBg: theme.colors.surface2,
        pillBorder: theme.colors.statusDanger,
        label: t.statusError,
      };
    case "closed":
      return {
        dot: theme.colors.foregroundMuted,
        border: theme.colors.border,
        labelColor: theme.colors.foregroundMuted,
        pillBg: theme.colors.surface0,
        pillBorder: theme.colors.border,
        label: t.statusClosed,
      };
    case "idle":
    default:
      if (role === "coordinator" && treeRunningCount > 0) {
        return {
          dot: theme.colors.accent,
          border: theme.colors.border,
          labelColor: theme.colors.foreground,
          pillBg: theme.colors.surface2,
          pillBorder: theme.colors.accent,
          label: t.statusAwaitingTeam,
        };
      }
      return {
        dot: theme.colors.statusSuccess,
        border: theme.colors.border,
        labelColor: theme.colors.foreground,
        pillBg: theme.colors.surface0,
        pillBorder: theme.colors.border,
        label: role && role !== "coordinator" ? t.statusDone : t.statusIdle,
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

function StatusChip({
  theme,
  dotColor,
  borderColor,
  textColor,
  label,
}: {
  theme: PluginTheme;
  dotColor?: string;
  borderColor?: string;
  textColor?: string;
  label: string;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: borderColor ?? theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      {dotColor ? (
        <View
          style={{
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: dotColor,
          }}
        />
      ) : null}
      <Text
        numberOfLines={1}
        style={{
          color: textColor ?? theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </View>
  );
}

function NodeCard({
  node,
  theme,
  lang,
  selected,
  compact,
  siblingCount = 1,
  treeRunningCount = 0,
  onSelect,
}: {
  node: GraphNodeDto;
  theme: PluginTheme;
  lang: UiLanguage;
  selected: boolean;
  compact: boolean;
  siblingCount?: number;
  treeRunningCount?: number;
  onSelect: () => void;
}) {
  const t = UI_TEXT[lang];
  const isHandedOff = Boolean(node.handedOffTo);
  const pal = isHandedOff
    ? {
        dot: theme.colors.foregroundMuted,
        border: theme.colors.border,
        labelColor: theme.colors.foregroundMuted,
        pillBg: theme.colors.surface0,
        pillBorder: theme.colors.border,
        label: t.statusHandedOff,
      }
    : statusMeta(theme, lang, node.status, node.role, treeRunningCount);
  const isActive =
    !isHandedOff &&
    (node.status === "running" ||
      node.status === "initializing" ||
      node.status === "awaiting_permission");
  const isWideParallelRow = !compact && siblingCount >= 3;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onSelect}
      style={({ hovered }: HoverState) => ({
        width: compact ? "100%" : 288,
        maxWidth: compact ? 380 : 300,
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
          ? theme.colors.surface2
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
              fontSize: 14,
              fontWeight: "700",
            }}
          >
            {node.label}
          </Text>
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: pal.pillBorder,
            backgroundColor: pal.pillBg,
          }}
        >
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: pal.dot,
            }}
          />
          <Text
            numberOfLines={1}
            style={{
              color: pal.labelColor,
              fontSize: 11.5,
              fontWeight: "600",
            }}
          >
            {pal.label}
          </Text>
        </View>
      </View>

      <View style={{ gap: 3 }}>
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            fontWeight: "500",
          }}
        >
          {node.modelBadge}
        </Text>
        {node.scopeLabel ? (
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}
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
  treeRunningCount = 0,
  onOpenAgent,
}: {
  node: GraphNodeDto;
  theme: PluginTheme;
  lang: UiLanguage;
  treeRunningCount?: number;
  onOpenAgent?: OpenAgentFn;
}) {
  const t = UI_TEXT[lang];
  const pal = node.handedOffTo
    ? {
        dot: theme.colors.foregroundMuted,
        label: t.statusHandedOff,
      }
    : statusMeta(theme, lang, node.status, node.role, treeRunningCount);
  const metaLine = [
    node.modelBadge,
    pal.label,
    node.scopeLabel ? `${t.scopePrefix} ${node.scopeLabel}` : "",
    formatShortTime(node.updatedAt),
  ]
    .filter(Boolean)
    .join(" · ");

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
          <Text
            style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
            numberOfLines={2}
          >
            {metaLine}
          </Text>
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
          paddingTop: 10,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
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

function CoordinatorRecoveryBanner({
  recovery,
  theme,
  lang,
  onControl,
  busy,
}: {
  recovery: CoordinatorRecoveryStateDto;
  theme: PluginTheme;
  lang: UiLanguage;
  onControl: (action: "cancel" | "resume_now" | "handoff_now") => void;
  busy: boolean;
}) {
  const t = UI_TEXT[lang];
  const baseTitle =
    recovery.phase === "waiting_reset"
      ? t.recoveryWaitingTitle
      : recovery.phase === "checking"
        ? t.recoveryCheckingTitle
        : recovery.phase === "resuming"
          ? t.recoveryResumingTitle
          : recovery.phase === "handing_off"
            ? t.recoveryHandingOffTitle
            : t.recoveryExhaustedTitle;
  const subRoleTag =
    recovery.role && recovery.role !== "coordinator"
      ? `[${recovery.role}] `
      : "";
  const title = `${subRoleTag}${baseTitle}`;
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
    <View
      style={{
        padding: 14,
        borderRadius: 12,
        borderWidth: 1,
        borderColor:
          recovery.phase === "cooldown_exhausted"
            ? theme.colors.statusDanger
            : theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon
          name={recovery.phase === "handing_off" ? "ArrowRightLeft" : "Clock"}
          size={15}
          color={
            recovery.phase === "cooldown_exhausted"
              ? theme.colors.statusDanger
              : theme.colors.statusWarning
          }
        />
        <Text
          style={{
            flex: 1,
            color: theme.colors.foreground,
            fontSize: 13.5,
            fontWeight: "700",
          }}
        >
          {title}
        </Text>
      </View>

      {metaParts.length > 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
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

      {!busy &&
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
    </View>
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

  const collapseCutoffIdx = useMemo(() => {
    // Layer 0 is Coordinator and always stays visible. Collapse finished earlier
    // stages only when total layers > 5 and at least 2 earlier stages can be folded.
    if (tree.layers.length <= 5) return 1;

    const recoveryAgentId =
      tree.recovery && tree.recovery.phase !== "handed_off"
        ? tree.recovery.agentId
        : null;
    const firstLiveIdx = tree.layers.findIndex(
      (layer, idx) =>
        idx >= 1 &&
        (layer.status !== "idle" ||
          (recoveryAgentId !== null &&
            layer.nodes.some((n) => n.agentId === recoveryAgentId))),
    );

    // Keep 1 immediate upstream stage above the first live stage for context,
    // or keep the final 3 stages when the entire tree is idle.
    const anchorIdx =
      firstLiveIdx >= 1
        ? Math.max(1, firstLiveIdx - 1)
        : tree.layers.length - 3;
    return anchorIdx - 1 >= 2 ? anchorIdx : 1;
  }, [tree.layers, tree.recovery]);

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
              fontSize: compact ? 16 : 18,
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
              <StatusChip
                theme={theme}
                dotColor={theme.colors.accent}
                borderColor={theme.colors.accent}
                textColor={theme.colors.foreground}
                label={t.statusRunningCount(tree.runningCount)}
              />
            ) : null}
            {tree.attentionCount > 0 ? (
              <StatusChip
                theme={theme}
                dotColor={theme.colors.statusWarning}
                borderColor={theme.colors.statusWarning}
                textColor={theme.colors.statusWarning}
                label={t.statusAttentionCount(tree.attentionCount)}
              />
            ) : null}
            {tree.runningCount === 0 && tree.attentionCount === 0 ? (
              <StatusChip
                theme={theme}
                dotColor={theme.colors.statusSuccess}
                borderColor={
                  tree.totalAgents > 1
                    ? theme.colors.statusSuccess
                    : theme.colors.border
                }
                textColor={theme.colors.foreground}
                label={tree.totalAgents > 1 ? t.statusDone : t.statusIdle}
              />
            ) : null}
            <StatusChip
              theme={theme}
              label={`${t.agentCountLabel(tree.totalAgents)} · ${formatShortTime(tree.updatedAt)}`}
            />
          </View>
        </View>
      ) : null}

      {tree.recovery && onRecoveryControl ? (
        <CoordinatorRecoveryBanner
          recovery={tree.recovery}
          theme={theme}
          lang={lang}
          busy={Boolean(recoveryBusy)}
          onControl={(action) =>
            onRecoveryControl(tree.recovery!.agentId, action)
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
                    {t.collapsedStagesLabel(hiddenStageCount, hiddenAgentCount)}
                  </Text>
                </Pressable>
              </View>
            );
          }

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
                <View style={{ alignItems: "center", paddingVertical: 4 }}>
                  <View
                    style={{
                      width: 2,
                      height: 16,
                      backgroundColor: theme.colors.border,
                    }}
                  />
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: "600",
                      paddingVertical: 3,
                    }}
                  >
                    {layer.title}
                  </Text>
                  <View
                    style={{
                      width: 2,
                      height: 12,
                      backgroundColor: theme.colors.border,
                    }}
                  />
                </View>
              ) : null}

              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "center",
                  flexWrap: "wrap",
                  gap: layer.nodes.length >= 3 ? 12 : 14,
                  width: "100%",
                }}
              >
                {layer.nodes.map((node) => (
                  <NodeCard
                    key={node.agentId}
                    node={node}
                    theme={theme}
                    lang={lang}
                    selected={selectedId === node.agentId}
                    compact={compact}
                    siblingCount={layer.nodes.length}
                    treeRunningCount={tree.runningCount}
                    onSelect={() =>
                      setSelectedId((prev) =>
                        prev === node.agentId ? null : node.agentId,
                      )
                    }
                  />
                ))}
              </View>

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
                    treeRunningCount={tree.runningCount}
                    onOpenAgent={onOpenAgent}
                  />
                </View>
              ) : null}
            </View>
          );
        })}

        {tree.totalAgents > 1 && tree.runningCount === 0 ? (
          <View style={{ width: "100%", alignItems: "center" }}>
            <View style={{ alignItems: "center", paddingVertical: 4 }}>
              <View
                style={{
                  width: 2,
                  height: 16,
                  backgroundColor: theme.colors.border,
                }}
              />
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: "600",
                  paddingVertical: 3,
                }}
              >
                {tree.attentionCount > 0
                  ? t.terminalErrorStage
                  : t.terminalStage}
              </Text>
              <View
                style={{
                  width: 2,
                  height: 12,
                  backgroundColor: theme.colors.border,
                }}
              />
            </View>
            <Pressable
              accessibilityRole="button"
              disabled={!onOpenAgent}
              onPress={() => onOpenAgent?.({ agentId: tree.rootAgentId })}
              style={({ hovered }: HoverState) => ({
                width: compact ? "100%" : 320,
                maxWidth: 380,
                paddingHorizontal: 16,
                paddingVertical: 12,
                borderRadius: 14,
                borderWidth: 1.5,
                borderColor:
                  tree.attentionCount > 0
                    ? theme.colors.statusWarning
                    : theme.colors.statusSuccess,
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
                      : theme.colors.statusSuccess,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon
                  name={
                    tree.attentionCount > 0 ? "AlertTriangle" : "CheckCircle2"
                  }
                  size={16}
                  color={
                    tree.attentionCount > 0
                      ? theme.colors.statusWarning
                      : theme.colors.statusSuccess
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
                    numberOfLines={1}
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 14,
                      fontWeight: "700",
                    }}
                  >
                    {tree.attentionCount > 0
                      ? t.terminalErrorTitle
                      : t.terminalTitle}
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

function ConversationGraphPanelContent({
  theme,
  layout,
  workspaceId,
  agentId,
  navigation,
}: {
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
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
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
          <View
            style={{
              paddingVertical: 56,
              paddingHorizontal: 16,
              alignItems: "center",
              gap: 12,
            }}
          >
            <Icon name="Users" size={30} color={theme.colors.foregroundMuted} />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 16,
                fontWeight: "700",
                textAlign: "center",
              }}
            >
              {t.emptyTitle}
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 13.5,
                textAlign: "center",
                maxWidth: 440,
                lineHeight: 21,
              }}
            >
              {t.emptyDesc}
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

export function ConversationTeamScreen({
  theme,
  layout,
  params,
  navigation,
}: PluginScreenProps) {
  const workspaceId = params?.workspaceId?.trim() ?? "";
  const agentId = params?.agentId?.trim() || undefined;
  return (
    <ConversationGraphPanelContent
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
          const statusDotColor =
            tr.attentionCount > 0
              ? theme.colors.statusWarning
              : tr.runningCount > 0
                ? theme.colors.accent
                : null;
          const metaLine = [
            showLiveStatus && tr.attentionCount > 0
              ? t.statusAttentionCount(tr.attentionCount)
              : "",
            showLiveStatus && tr.runningCount > 0
              ? t.statusRunningCount(tr.runningCount)
              : "",
            folderBasename(tr.cwd),
            t.agentCountLabel(tr.totalAgents),
            formatShortTime(tr.updatedAt),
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
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onToggle(tr.rootAgentId)}
                  style={({ hovered }: HoverState) => ({
                    flex: 1,
                    minWidth: 0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    paddingHorizontal: 16,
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
                      {showLiveStatus && statusDotColor ? (
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 4,
                            backgroundColor: statusDotColor,
                          }}
                        />
                      ) : null}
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
                    </View>
                    <Text
                      numberOfLines={1}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                      }}
                    >
                      {metaLine}
                    </Text>
                  </View>
                </Pressable>

                {openAgent ? (
                  <ToolbarButton
                    theme={theme}
                    icon="ArrowUpRight"
                    label={t.openSubagentBtn}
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
      </View>
    </ScrollView>
  );
}

export function GlobalTeamGraphScreen({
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
          Boolean(tr.recovery && tr.recovery.phase !== "handed_off"),
      ),
    [trees],
  );
  const historyTrees = useMemo(
    () =>
      (trees ?? []).filter(
        (tr) =>
          tr.runningCount + tr.attentionCount === 0 &&
          !(tr.recovery && tr.recovery.phase !== "handed_off"),
      ),
    [trees],
  );

  const padding = layout.compact ? 14 : 24;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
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
                label:
                  historyTrees.length > 0
                    ? `${t.tabHistory} (${historyTrees.length})`
                    : t.tabHistory,
              },
              { key: "config" as const, label: t.tabConfig },
            ] as const
          ).map((item) => {
            const active = tab === item.key;
            return (
              <Pressable
                key={item.key}
                accessibilityRole="tab"
                onPress={() => setTab(item.key)}
                style={({ hovered }: HoverState) => ({
                  paddingHorizontal: 14,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active ? theme.colors.accent : "transparent",
                  backgroundColor: active
                    ? theme.colors.surface2
                    : hovered
                      ? theme.colors.surface0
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
          theme={theme}
          compact={layout.compact}
          cwd={params?.cwd || undefined}
        />
      ) : trees === null ? (
        <Loading />
      ) : tab === "running" ? (
        runningTrees.length === 0 ? (
          <View
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              padding: 36,
              gap: 14,
            }}
          >
            <Icon name="Users" size={30} color={theme.colors.foregroundMuted} />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: 15,
                fontWeight: "600",
                textAlign: "center",
              }}
            >
              {t.noRunningYet}
            </Text>
            {historyTrees.length > 0 ? (
              <ToolbarButton
                theme={theme}
                icon="History"
                label={`${t.viewHistoryBtn} (${historyTrees.length})`}
                onPress={() => setTab("history")}
              />
            ) : null}
          </View>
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
      ) : historyTrees.length === 0 ? (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: 36,
            gap: 12,
          }}
        >
          <Icon name="History" size={28} color={theme.colors.foregroundMuted} />
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 13.5,
              textAlign: "center",
              maxWidth: 420,
              lineHeight: 20,
            }}
          >
            {t.noHistoryYet}
          </Text>
        </View>
      ) : (
        <CollapsibleTreeList
          trees={historyTrees}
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
