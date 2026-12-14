import type { PluginTheme } from "@getpaseo/plugin";
import { Platform, type PressableStateCallbackType } from "react-native";
import type { AgentRoleDto } from "../shared/contracts.ts";

export type HoverState = PressableStateCallbackType & { hovered?: boolean };
export type ExtendedPluginTheme = PluginTheme & {
  readonly fontSize?: Partial<
    Record<"sm" | "base" | "lg" | "xl" | "code", number>
  >;
};
export const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";

const scalar = /^[+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?$/;
function channel(value: string, max: number) {
  const percent = value.endsWith("%");
  const raw = percent ? value.slice(0, -1) : value;
  if (!scalar.test(raw) || !Number.isFinite(Number(raw))) return NaN;
  return Math.max(
    0,
    Math.min(max, percent ? (Number(raw) / 100) * max : Number(raw)),
  );
}

function hslToRgb([h, s, l]: string[]) {
  const unit = h.match(/deg$|rad$|turn$/)?.[0] ?? "";
  const raw = h.slice(0, h.length - unit.length);
  if (!scalar.test(raw) || !s.endsWith("%") || !l.endsWith("%")) return null;
  const degrees =
    Number(raw) * (unit === "turn" ? 360 : unit === "rad" ? 180 / Math.PI : 1);
  const hue = ((degrees % 360) + 360) % 360;
  const lightness = channel(l, 1);
  const amplitude = channel(s, 1) * Math.min(lightness, 1 - lightness);
  // Sample the three channels of the HSL color wheel, one third of a turn apart.
  return [0, 8, 4].map((offset) => {
    const k = (offset + hue / 30) % 12;
    return (
      255 * (lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1)))
    );
  });
}

function parseColor(color: string) {
  if (/^#(?:[a-f\d]{3,4}|[a-f\d]{6}(?:[a-f\d]{2})?)$/.test(color)) {
    return [0, 1, 2].map((i) => {
      const start = 1 + 2 * i;
      return parseInt(
        color.length <= 5
          ? color[i + 1].repeat(2)
          : color.slice(start, start + 2),
        16,
      );
    });
  }
  const match = /^(rgba?|hsla?)\(([^()]*)\)$/.exec(color);
  if (!match) return null;
  const body = match[2].trim();
  const comma = body.includes(",");
  const parts = comma ? body.split(/\s*,\s*/) : body.split(/\s*\/\s*/);
  if (parts.length > (comma ? 4 : 2)) return null;
  const channels = comma ? parts.slice(0, 3) : parts[0].split(/\s+/);
  const alpha = parts[comma ? 3 : 1];
  if (
    channels.length !== 3 ||
    (alpha !== undefined && !Number.isFinite(channel(alpha, 1)))
  )
    return null;
  return match[1].startsWith("hsl")
    ? hslToRgb(channels)
    : channels.map((c) => channel(c, 255));
}

export function withAlpha(
  color: string,
  alpha: number,
  fallback: string,
): string {
  if (!Number.isFinite(alpha)) return fallback;
  const rgb = parseColor(color.trim().toLowerCase());
  if (!rgb?.every(Number.isFinite)) return fallback;
  return `rgba(${rgb.map(Math.round).join(", ")}, ${Math.min(1, Math.max(0, alpha))})`;
}

function palette({ colors: c }: PluginTheme) {
  const soft = (color: string) => withAlpha(color, 0.12, c.surface2);
  const border = (color: string) => withAlpha(color, 0.4, color);
  return {
    accentSoft: soft(c.accent),
    accentBorder: border(c.accent),
    warningSoft: soft(c.statusWarning),
    warningBorder: border(c.statusWarning),
    dangerSoft: soft(c.statusDanger),
    dangerBorder: border(c.statusDanger),
    successSoft: soft(c.statusSuccess),
    successBorder: border(c.statusSuccess),
  };
}

// A graph can contain many badges sharing a single host palette.
const palettes = new WeakMap<
  PluginTheme["colors"],
  ReturnType<typeof palette>
>();
export function resolveUiTokens(theme: ExtendedPluginTheme, compact: boolean) {
  let tones = palettes.get(theme.colors);
  if (!tones) {
    tones = palette(theme);
    palettes.set(theme.colors, tones);
  }
  const size = theme.fontSize;
  return {
    ...tones,
    small: size?.sm ?? (compact ? 11 : 12),
    body: size?.base ?? (compact ? 13 : 14),
    title: (compact ? size?.lg : size?.xl) ?? (compact ? 16 : 18),
    code: size?.code ?? (compact ? 11 : 12),
    telemetry: {
      fontFamily: MONO_FONT,
      fontVariant: ["tabular-nums" as const],
    },
  };
}

export function roleIconName(role: AgentRoleDto): string {
  switch (role) {
    case "coordinator":
      return "Compass";
    case "expert":
      return "Brain";
    case "plan-reviewer":
      return "FileSearch";
    case "developer":
      return "Code2";
    case "devops":
      return "Terminal";
    case "code-reviewer":
      return "ScanSearch";
    case "subagent":
      return "Bot";
  }
}
