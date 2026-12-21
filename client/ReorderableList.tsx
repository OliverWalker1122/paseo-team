import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  type AccessibilityActionEvent,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  Platform,
  View,
  type ViewStyle,
} from "react-native";
import { resolveUiTokens } from "./ui-theme.ts";

const DEFAULT_ROW_HEIGHT = 72;

export function moveArrayItem<T>(
  items: readonly T[],
  fromIndex: number,
  toIndex: number,
): T[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function clampDragOffset(
  heights: readonly number[],
  fromIndex: number,
  rawDy: number,
): number {
  const n = heights.length;
  if (n <= 1 || fromIndex < 0 || fromIndex >= n || !Number.isFinite(rawDy)) {
    return 0;
  }
  let startTop = 0;
  let totalHeight = 0;
  for (let i = 0; i < n; i++) {
    const h = heights[i] > 0 ? heights[i] : DEFAULT_ROW_HEIGHT;
    if (i < fromIndex) startTop += h;
    totalHeight += h;
  }
  const dragHeight =
    heights[fromIndex] > 0 ? heights[fromIndex] : DEFAULT_ROW_HEIGHT;
  const minDy = -startTop;
  const maxDy = Math.max(0, totalHeight - dragHeight) - startTop;
  const clamped = Math.max(minDy, Math.min(maxDy, rawDy));
  return clamped === 0 ? 0 : clamped;
}

export function computeDropIndex(
  heights: readonly number[],
  fromIndex: number,
  clampedDy: number,
): number {
  const n = heights.length;
  if (n <= 1 || fromIndex < 0 || fromIndex >= n) return fromIndex;
  const safeHeights = heights.map((h) => (h > 0 ? h : DEFAULT_ROW_HEIGHT));
  let startTop = 0;
  for (let i = 0; i < fromIndex; i++) startTop += safeHeights[i];
  const dragHeight = safeHeights[fromIndex];
  const dragCenter = startTop + dragHeight / 2 + clampedDy;

  let cursor = 0;
  let target = 0;
  for (let i = 0; i < n; i++) {
    if (i === fromIndex) continue;
    // Halfway between placing the dragged item before row i vs after row i.
    const midpoint = cursor + (safeHeights[i] + dragHeight) / 2;
    if (dragCenter > midpoint) {
      target++;
    } else {
      break;
    }
    cursor += safeHeights[i];
  }
  return target;
}

export function computeItemDragLayout(
  index: number,
  fromIndex: number,
  toIndex: number,
  dragHeight: number,
  clampedDy: number,
): { translateY: number; displayIndex: number } {
  if (index === fromIndex) {
    return { translateY: clampedDy, displayIndex: toIndex };
  }
  if (fromIndex < toIndex && index > fromIndex && index <= toIndex) {
    return { translateY: -dragHeight, displayIndex: index - 1 };
  }
  if (toIndex < fromIndex && index >= toIndex && index < fromIndex) {
    return { translateY: dragHeight, displayIndex: index + 1 };
  }
  return { translateY: 0, displayIndex: index };
}

function webOnlyStyle(style: Record<string, string>): ViewStyle | undefined {
  return Platform.OS === "web" ? (style as unknown as ViewStyle) : undefined;
}

function readPageY(event?: GestureResponderEvent): number | null {
  const ne = event?.nativeEvent;
  if (typeof ne?.pageY === "number" && Number.isFinite(ne.pageY)) {
    return ne.pageY;
  }
  const firstTouch = ne?.touches?.[0] ?? ne?.changedTouches?.[0];
  if (
    typeof firstTouch?.pageY === "number" &&
    Number.isFinite(firstTouch.pageY)
  ) {
    return firstTouch.pageY;
  }
  return null;
}

interface ActiveDrag<T> {
  sourceItems: readonly T[];
  fromIndex: number;
  toIndex: number;
  startPageY: number;
  dy: number;
  heights: number[];
}

interface PendingOrder<T> {
  sourceItems: readonly T[];
  fromIndex: number;
  toIndex: number;
}

export interface ReorderableItemMeta {
  displayIndex: number;
  isDragging: boolean;
  dragHandle: ReactNode;
}

export interface ReorderableListProps<T> {
  theme: PluginTheme;
  compact: boolean;
  items: readonly T[];
  disabled?: boolean;
  itemLabel: (index: number) => string;
  reorderHandleLabel: (label: string) => string;
  reorderHandleHint: string;
  moveUpLabel: string;
  moveDownLabel: string;
  onReorder: (fromIndex: number, toIndex: number) => void;
  onDraggingChange?: (dragging: boolean) => void;
  renderItem: (item: T, index: number, meta: ReorderableItemMeta) => ReactNode;
}

export function ReorderableList<T>({
  theme,
  compact,
  items,
  disabled = false,
  itemLabel,
  reorderHandleLabel,
  reorderHandleHint,
  moveUpLabel,
  moveDownLabel,
  onReorder,
  onDraggingChange,
  renderItem,
}: ReorderableListProps<T>) {
  const tokens = resolveUiTokens(theme, compact);
  const heightsRef = useRef<number[]>([]);
  const nextKeyIdRef = useRef(0);
  const keysRef = useRef<string[]>([]);
  const dragRef = useRef<ActiveDrag<T> | null>(null);
  const [drag, setDrag] = useState<ActiveDrag<T> | null>(null);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [pendingOrder, setPendingOrder] = useState<PendingOrder<T> | null>(
    null,
  );
  const onDraggingChangeRef = useRef(onDraggingChange);
  onDraggingChangeRef.current = onDraggingChange;

  // Keep stable keys per slot so expanded local row state (e.g. backups) follows reordered rows.
  if (keysRef.current.length < items.length) {
    while (keysRef.current.length < items.length) {
      keysRef.current.push(`row-${nextKeyIdRef.current++}`);
    }
  } else if (keysRef.current.length > items.length) {
    keysRef.current.length = items.length;
  }
  if (heightsRef.current.length > items.length) {
    heightsRef.current.length = items.length;
  }

  const activeDrag =
    !disabled && drag && drag.sourceItems === items ? drag : null;

  const isPendingActive = Boolean(
    pendingOrder && pendingOrder.sourceItems === items && disabled,
  );
  const displayedItems = useMemo(
    () =>
      isPendingActive && pendingOrder
        ? moveArrayItem(items, pendingOrder.fromIndex, pendingOrder.toIndex)
        : items,
    [isPendingActive, items, pendingOrder],
  );

  // Release any stale drag or pending visual order when source items or disabled state changes.
  useEffect(() => {
    if (
      dragRef.current &&
      (disabled || dragRef.current.sourceItems !== items)
    ) {
      dragRef.current = null;
      setDrag(null);
      onDraggingChangeRef.current?.(false);
    }
  }, [disabled, items]);

  useEffect(() => {
    if (pendingOrder && (!disabled || pendingOrder.sourceItems !== items)) {
      if (pendingOrder.sourceItems === items && !disabled) {
        // Save never started or was ignored; restore key and height ordering to match unchanged items.
        keysRef.current = moveArrayItem(
          keysRef.current,
          pendingOrder.toIndex,
          pendingOrder.fromIndex,
        );
        heightsRef.current = moveArrayItem(
          heightsRef.current,
          pendingOrder.toIndex,
          pendingOrder.fromIndex,
        );
      }
      setPendingOrder(null);
    }
  }, [disabled, items, pendingOrder]);

  useEffect(() => {
    return () => {
      if (dragRef.current) {
        dragRef.current = null;
        onDraggingChangeRef.current?.(false);
      }
    };
  }, []);

  const canReorder = items.length > 1;
  const isListDragging = activeDrag !== null;

  const commitReorder = (fromIndex: number, toIndex: number) => {
    if (
      disabled ||
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= items.length ||
      toIndex >= items.length
    ) {
      return;
    }
    keysRef.current = moveArrayItem(keysRef.current, fromIndex, toIndex);
    heightsRef.current = moveArrayItem(heightsRef.current, fromIndex, toIndex);
    setPendingOrder({ sourceItems: items, fromIndex, toIndex });
    onReorder(fromIndex, toIndex);
  };

  const handleDragGrant = (fromIndex: number, event: GestureResponderEvent) => {
    if (disabled || !canReorder) return;
    const startPageY = readPageY(event) ?? 0;
    const measured = items.map((_, i) => {
      const h = heightsRef.current[i];
      return h && h > 0 ? h : DEFAULT_ROW_HEIGHT;
    });
    const nextDrag: ActiveDrag<T> = {
      sourceItems: items,
      fromIndex,
      toIndex: fromIndex,
      startPageY,
      dy: 0,
      heights: measured,
    };
    dragRef.current = nextDrag;
    setDrag(nextDrag);
    onDraggingChangeRef.current?.(true);
  };

  const handleDragMove = (event: GestureResponderEvent) => {
    const current = dragRef.current;
    if (!current) return;
    const pageY = readPageY(event);
    if (pageY === null) return;
    const rawDy = pageY - current.startPageY;
    const clampedDy = clampDragOffset(
      current.heights,
      current.fromIndex,
      rawDy,
    );
    const nextToIndex = computeDropIndex(
      current.heights,
      current.fromIndex,
      clampedDy,
    );
    if (clampedDy === current.dy && nextToIndex === current.toIndex) return;
    const updated: ActiveDrag<T> = {
      ...current,
      dy: clampedDy,
      toIndex: nextToIndex,
    };
    dragRef.current = updated;
    setDrag(updated);
  };

  const handleDragEnd = (commit: boolean, event?: GestureResponderEvent) => {
    const current = dragRef.current;
    if (!current) return;
    let finalToIndex = current.toIndex;
    if (commit) {
      const pageY = readPageY(event);
      if (pageY !== null) {
        const clampedDy = clampDragOffset(
          current.heights,
          current.fromIndex,
          pageY - current.startPageY,
        );
        finalToIndex = computeDropIndex(
          current.heights,
          current.fromIndex,
          clampedDy,
        );
      }
    }
    dragRef.current = null;
    setDrag(null);
    setHoveredIndex(null);
    onDraggingChangeRef.current?.(false);
    if (commit && finalToIndex !== current.fromIndex) {
      commitReorder(current.fromIndex, finalToIndex);
    }
  };

  const handleRowLayout = (index: number, event: LayoutChangeEvent) => {
    if (dragRef.current) return;
    const height = event?.nativeEvent?.layout?.height;
    if (typeof height === "number" && Number.isFinite(height) && height > 0) {
      heightsRef.current[index] = height;
    }
  };

  return (
    <View
      style={isListDragging ? webOnlyStyle({ userSelect: "none" }) : undefined}
    >
      {displayedItems.map((item, idx) => {
        const dragHeight = activeDrag
          ? (activeDrag.heights[activeDrag.fromIndex] ?? DEFAULT_ROW_HEIGHT)
          : DEFAULT_ROW_HEIGHT;
        const { translateY, displayIndex } = activeDrag
          ? computeItemDragLayout(
              idx,
              activeDrag.fromIndex,
              activeDrag.toIndex,
              dragHeight,
              activeDrag.dy,
            )
          : { translateY: 0, displayIndex: idx };

        const isRowDragged = activeDrag?.fromIndex === idx;
        const isRowHovered = !isListDragging && hoveredIndex === idx;
        const label = itemLabel(displayIndex);

        const accessibilityActions = canReorder
          ? [
              ...(idx > 0 ? [{ name: "increment", label: moveUpLabel }] : []),
              ...(idx < items.length - 1
                ? [{ name: "decrement", label: moveDownLabel }]
                : []),
            ]
          : undefined;

        const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
          const actionName = event?.nativeEvent?.actionName;
          if (actionName === "increment" && idx > 0) {
            commitReorder(idx, idx - 1);
          } else if (actionName === "decrement" && idx < items.length - 1) {
            commitReorder(idx, idx + 1);
          }
        };

        const dragHandle = canReorder ? (
          <View
            accessible
            accessibilityRole="adjustable"
            accessibilityLabel={reorderHandleLabel(label)}
            accessibilityHint={reorderHandleHint}
            accessibilityActions={accessibilityActions}
            onAccessibilityAction={handleAccessibilityAction}
            onPointerEnter={() => {
              if (!disabled && !dragRef.current) setHoveredIndex(idx);
            }}
            onPointerLeave={() => {
              setHoveredIndex((prev) => (prev === idx ? null : prev));
            }}
            onStartShouldSetResponder={() => !disabled}
            onMoveShouldSetResponder={() => !disabled}
            onResponderTerminationRequest={() => false}
            onResponderGrant={(event) => handleDragGrant(idx, event)}
            onResponderMove={handleDragMove}
            onResponderRelease={(event) => handleDragEnd(true, event)}
            onResponderTerminate={() => handleDragEnd(false)}
            style={[
              {
                justifyContent: compact ? "flex-start" : "center",
                alignItems: "center",
                paddingLeft: 6,
                paddingTop: compact ? 14 : 0,
                marginRight: compact ? -8 : -10,
                zIndex: 1,
              },
              webOnlyStyle({
                cursor: disabled
                  ? "default"
                  : isRowDragged
                    ? "grabbing"
                    : "grab",
                touchAction: "none",
                userSelect: "none",
              }),
            ]}
          >
            <View
              pointerEvents="none"
              style={{
                width: 20,
                height: 28,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: isRowDragged
                  ? tokens.accentSoft
                  : isRowHovered
                    ? theme.colors.surface2
                    : "transparent",
              }}
            >
              <Icon
                name="GripVertical"
                size={14}
                color={
                  isRowDragged
                    ? theme.colors.accent
                    : isRowHovered
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted
                }
              />
            </View>
          </View>
        ) : null;

        const siblingTransitionStyle =
          isListDragging && !isRowDragged
            ? webOnlyStyle({
                transitionProperty: "transform",
                transitionDuration: "160ms",
                transitionTimingFunction: "cubic-bezier(0.2, 0, 0, 1)",
              })
            : undefined;

        const rowStyle: ViewStyle = {
          borderTopWidth: !isRowDragged && displayIndex > 0 ? 1 : 0,
          borderTopColor: theme.colors.border,
          ...(isRowDragged
            ? {
                zIndex: 20,
                elevation: 6,
                opacity: 0.97,
                backgroundColor: theme.colors.surface2,
                borderRadius: 8,
                shadowColor: "#000",
                shadowOpacity: 0.14,
                shadowRadius: 8,
                shadowOffset: { width: 0, height: 4 },
              }
            : {
                zIndex: 0,
              }),
          ...(translateY !== 0 ? { transform: [{ translateY }] } : {}),
        };

        return (
          <View
            key={keysRef.current[idx] ?? `row-${idx}`}
            onLayout={(event) => handleRowLayout(idx, event)}
            style={
              siblingTransitionStyle
                ? [rowStyle, siblingTransitionStyle]
                : rowStyle
            }
          >
            {renderItem(item, idx, {
              displayIndex,
              isDragging: isRowDragged,
              dragHandle,
            })}
            {isRowDragged ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  bottom: 0,
                  left: 0,
                  borderRadius: 8,
                  borderWidth: 1.5,
                  borderColor: tokens.accentBorder,
                }}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
