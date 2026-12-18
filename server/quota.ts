/**
 * Pure, side-effect-free quota/rate-limit classification, reset-time parsing,
 * multi-provider Paseo usage assessment, and handoff transcript redaction.
 *
 * Key safeguards:
 * - Zero-output native boilerplate detection & fail-closed multi-window usage checks
 * - Context/billing/auth error exclusions, text reset-time parsing, and bounded jitter
 * - Optional overload handling and credential redaction before cross-provider handoff
 * - Provider-agnostic usage window evaluation across Paseo providers
 */

import type { PluginTurnOutcome } from "@getpaseo/plugin/server";

export type InterruptionReason = "quota" | "overload";

export interface TurnInterruption {
  reason: InterruptionReason;
  detail: string;
  noticeId?: string;
  parsedResetsAt: string | null;
}

export interface ProviderUsageAssessment {
  state: "blocked" | "ready" | "unknown" | "no_source";
  reason: string;
  usedPct: number | null;
  resetsAt: string | null;
  exhaustedWindowIds: string[];
}

export const RESET_GRACE_MS = 60_000;
export const RESET_JITTER_MAX_MS = 15_000;
export const FALLBACK_CHECK_INTERVAL_MS = 15 * 60_000;
export const DEFAULT_PROVIDER_COOLDOWN_MS = 15 * 60_000;

const NON_QUOTA_EXCLUSION_PATTERNS: readonly RegExp[] = [
  /\bcontext[_ -]?length[_ -]?exceeded\b/i,
  /\bmaximum\s+context\s+length\b/i,
  /\bcontext\s+window\b/i,
  /\bprompt\s+(?:is\s+)?too\s+long\b/i,
  /\binput\s+(?:is\s+)?too\s+long\b/i,
  /\btoken\s+limit\s+exceeded\b/i,
  /\bcredit\s+balance\s+is\s+too\s+low\b/i,
  /\bpayment\s+required\b/i,
  /\binsufficient\s+funds\b/i,
  /\bbilling\s+hard\s+limit\b/i,
  /\binvalid[_ -]?api[_ -]?key\b/i,
  /\bauthentication[_ -]?(?:error|failed)\b/i,
  /\bHTTP\s+40[123]\b/i,
];

const QUOTA_FAILURE_PATTERNS: readonly RegExp[] = [
  /\b(?:usage|rate)[_ -]?limit(?:s|ed)?\b/i,
  /\brate[_ -]?limit[_ -]?error\b/i,
  /\busage[_ -]?limit[_ -]?reached\b/i,
  /\bquota\s+(?:exceeded|exhausted|reached|limit)\b/i,
  /\b(?:hit|reached|exceeded)\s+(?:your|the)\s+(?:[\w-]+\s+)?limit\b/i,
  /\b(?:5[- ]hour|five[- ]hour|session|weekly)\s+limit\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\b(?:HTTP\s*|status(?:\s+code)?\s*)429\b/i,
  /\bresource[_ -]?exhausted\b/i,
  /\bout\s+of\s+(?:usage|quota|extra\s+usage)\b/i,
];

const OVERLOAD_FAILURE_PATTERNS: readonly RegExp[] = [
  /\boverloaded[_ -]?error\b/i,
  /\b(?:provider|server|service|api|model)\s+(?:is\s+)?(?:temporarily\s+)?overloaded\b/i,
  /\b(?:HTTP\s*|status(?:\s+code)?\s*)529\b/i,
  /\bcapacity\s+(?:temporarily\s+)?exhausted\b/i,
  /\bhigh\s+demand\b/i,
];

// Anchored single-line native boilerplate notices emitted by providers on zero-output turns.
// Anchoring prevents false positives when an agent discusses rate limits in prose or code blocks.
const NATIVE_QUOTA_NOTICE_PATTERNS: readonly RegExp[] = [
  /^You(?:'ve|’ve| have)\s+hit\s+your\s+(?:session|weekly|usage|5[- ]hour|five[- ]hour|rate)\s+limit(?:[ \t]*[·•\-–—,:][ \t]*[^\r\n]{1,140})?$/i,
  /^You(?:'ve|’ve| have)\s+reached\s+your\s+(?:session|weekly|usage|5[- ]hour|five[- ]hour|rate)\s+limit(?:[ \t]*[·•\-–—,:][ \t]*[^\r\n]{1,140})?$/i,
  /^(?:Usage|Rate|Session|Weekly|5[- ]hour)\s+limit\s+(?:reached|exceeded)(?:[ \t]*[·•\-–—,:][ \t]*[^\r\n]{1,140})?$/i,
  /^(?:Quota|Rate\s+limit)\s+exceeded(?:\.?\s*[^\r\n]{0,140})?$/i,
];

export function isExcludedNonQuotaError(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  return NON_QUOTA_EXCLUSION_PATTERNS.some((re) => re.test(trimmed));
}

export function isQuotaFailureMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || isExcludedNonQuotaError(trimmed)) return false;
  return QUOTA_FAILURE_PATTERNS.some((re) => re.test(trimmed));
}

export function isOverloadFailureMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || isExcludedNonQuotaError(trimmed)) return false;
  return OVERLOAD_FAILURE_PATTERNS.some((re) => re.test(trimmed));
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function getTimeZoneDateParts(
  utcMs: number,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const parts = fmt.formatToParts(new Date(utcMs));
    const read = (type: string) =>
      Number(parts.find((p) => p.type === type)?.value ?? Number.NaN);
    const year = read("year");
    const month = read("month") - 1;
    const day = read("day");
    const rawHour = read("hour");
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = read("minute");
    if (![year, month, day, hour, minute].every((v) => Number.isFinite(v))) {
      return null;
    }
    return { year, month, day, hour, minute };
  } catch {
    return null;
  }
}

/**
 * Converts a wall-clock date/time in an IANA time zone (e.g. "Asia/Taipei")
 * into epoch milliseconds using two fixed-point iterations to handle DST.
 */
function resolveIanaWallClockMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  const targetAsUtc = Date.UTC(year, month, day, hour, minute, 0, 0);
  let guess = targetAsUtc;
  for (let i = 0; i < 2; i += 1) {
    const observed = getTimeZoneDateParts(guess, timeZone);
    if (!observed) return null;
    const observedAsUtc = Date.UTC(
      observed.year,
      observed.month,
      observed.day,
      observed.hour,
      observed.minute,
      0,
      0,
    );
    const diff = targetAsUtc - observedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return Number.isFinite(guess) ? guess : null;
}

/**
 * Best-effort parser for reset timestamps embedded in provider quota errors or notices.
 * Supports ISO 8601 timestamps, relative durations ("in 2h 15m", "in 45 minutes"),
 * and clock expressions ("resets 5pm", "resets 1:50am (Asia/Taipei)", "resets Oct 28, 3pm").
 */
export function parseResetTimeFromText(
  text: string,
  nowMs = Date.now(),
): string | null {
  if (!text || typeof text !== "string") return null;

  // 1. Explicit ISO 8601 timestamp
  const isoMatch =
    /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(
      text,
    );
  if (isoMatch) {
    const ms = Date.parse(isoMatch[1]);
    if (Number.isFinite(ms) && ms > nowMs - 60_000) {
      return new Date(ms).toISOString();
    }
  }

  // 2. Relative duration ("resets in 2 hours 15 minutes", "try again in 45m", "in 90 seconds")
  const relMatch =
    /\b(?:resets?|again|wait|retry)\s+in\s+(?:(\d+)\s*(?:hours?|hrs?|h)\b)?(?:\s*(?:and|,)?\s*(\d+)\s*(?:minutes?|mins?|m)\b)?(?:\s*(?:and|,)?\s*(\d+)\s*(?:seconds?|secs?|s)\b)?/i.exec(
      text,
    );
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const hours = Number(relMatch[1] ?? 0);
    const mins = Number(relMatch[2] ?? 0);
    const secs = Number(relMatch[3] ?? 0);
    const deltaMs = (hours * 3600 + mins * 60 + secs) * 1000;
    if (deltaMs > 0 && deltaMs <= 14 * 24 * 3600 * 1000) {
      return new Date(nowMs + deltaMs).toISOString();
    }
  }

  // 3. Date + clock time ("resets Oct 28, 3pm", "resets Nov 2, 14:30 UTC", "resets Oct 28, 3pm (Asia/Taipei)")
  const dateClockMatch =
    /\bresets?\s+(?:at\s+|on\s+)?([A-Za-z]{3,9})\s+(\d{1,2})(?:,)?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(?([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+|[A-Z]{2,5})\)?)?/i.exec(
      text,
    );
  if (dateClockMatch) {
    const month = MONTH_INDEX[dateClockMatch[1].toLowerCase()];
    const day = Number(dateClockMatch[2]);
    let hour = Number(dateClockMatch[3]);
    const minute = Number(dateClockMatch[4] ?? 0);
    const meridiem = dateClockMatch[5]?.toLowerCase();
    const rawTz = dateClockMatch[6]?.trim();
    const tzUpper = rawTz?.toUpperCase();
    if (
      month !== undefined &&
      day >= 1 &&
      day <= 31 &&
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59
    ) {
      if (meridiem === "pm" && hour < 12) hour += 12;
      if (meridiem === "am" && hour === 12) hour = 0;
      const now = new Date(nowMs);
      const isUtc = tzUpper === "UTC" || tzUpper === "GMT";
      const ianaParts =
        !isUtc && rawTz?.includes("/")
          ? getTimeZoneDateParts(nowMs, rawTz)
          : null;
      const year = isUtc
        ? now.getUTCFullYear()
        : ianaParts
          ? ianaParts.year
          : now.getFullYear();
      const buildDateMs = (y: number): number | null => {
        if (isUtc) return Date.UTC(y, month, day, hour, minute, 0, 0);
        if (ianaParts && rawTz) {
          return resolveIanaWallClockMs(y, month, day, hour, minute, rawTz);
        }
        return new Date(y, month, day, hour, minute, 0, 0).getTime();
      };
      let candidate = buildDateMs(year);
      if (candidate !== null && candidate < nowMs - 24 * 3600 * 1000) {
        candidate = buildDateMs(year + 1);
      }
      if (
        candidate !== null &&
        Number.isFinite(candidate) &&
        candidate > nowMs
      ) {
        return new Date(candidate).toISOString();
      }
    }
  }

  // 4. Time-of-day clock ("resets 5pm", "resets at 5:30 PM", "resets 1:50am (Asia/Taipei)", "resets 17:00 UTC")
  const clockMatch =
    /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(?([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+|[A-Z]{2,5})\)?)?(?:\s|$|[.,)])/i.exec(
      text,
    );
  if (clockMatch && (clockMatch[2] !== undefined || clockMatch[3])) {
    let hour = Number(clockMatch[1]);
    const minute = Number(clockMatch[2] ?? 0);
    const meridiem = clockMatch[3]?.toLowerCase();
    const rawTz = clockMatch[4]?.trim();
    const tzUpper = rawTz?.toUpperCase();
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      if (meridiem === "pm" && hour < 12) hour += 12;
      if (meridiem === "am" && hour === 12) hour = 0;
      const now = new Date(nowMs);
      const isUtc = tzUpper === "UTC" || tzUpper === "GMT";
      const ianaParts =
        !isUtc && rawTz?.includes("/")
          ? getTimeZoneDateParts(nowMs, rawTz)
          : null;
      let candidate: number | null;
      if (isUtc) {
        candidate = Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate(),
          hour,
          minute,
          0,
          0,
        );
        if (candidate <= nowMs) {
          candidate += 24 * 3600 * 1000;
        }
      } else if (ianaParts && rawTz) {
        candidate = resolveIanaWallClockMs(
          ianaParts.year,
          ianaParts.month,
          ianaParts.day,
          hour,
          minute,
          rawTz,
        );
        if (candidate !== null && candidate <= nowMs) {
          candidate = resolveIanaWallClockMs(
            ianaParts.year,
            ianaParts.month,
            ianaParts.day + 1,
            hour,
            minute,
            rawTz,
          );
        }
      } else {
        candidate = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
          hour,
          minute,
          0,
          0,
        ).getTime();
        if (candidate <= nowMs) {
          candidate += 24 * 3600 * 1000;
        }
      }
      if (candidate !== null && Number.isFinite(candidate)) {
        return new Date(candidate).toISOString();
      }
    }
  }

  return null;
}

export interface TimelineEntryLike {
  provider?: string;
  turnId?: string | null;
  timestamp?: string;
  item?: {
    type?: string;
    text?: string;
    message?: string;
    messageId?: string;
    level?: string;
  };
}

export interface TimelinePageLike {
  entries?: TimelineEntryLike[];
  error?: unknown;
  hasNewer?: boolean;
  staleCursor?: boolean;
  gap?: boolean;
}

export interface AgentSnapshotLike {
  id: string;
  provider: string;
  status?: string;
  activeTurn?: unknown;
  pendingPermissions?: unknown[];
  waitingOn?: number;
  lastError?: string | null;
  lastUserMessageAt?: string | null;
  lastUsage?: {
    outputTokens?: number;
    contextWindowUsedTokens?: number;
    contextWindowMaxTokens?: number;
  } | null;
}

/**
 * Detects native boilerplate quota notices on turns where the provider reports
 * `completed` with zero output tokens (or appends an error/warning timeline item).
 */
export function findNativeQuotaNotice(options: {
  page: TimelinePageLike | null | undefined;
  snapshot: AgentSnapshotLike;
  turnId?: string | null;
  nowMs?: number;
}): { id: string; text: string; parsedResetsAt: string | null } | null {
  const { page, snapshot, turnId, nowMs = Date.now() } = options;
  if (
    !page ||
    page.error ||
    page.hasNewer ||
    page.staleCursor ||
    page.gap ||
    !Array.isArray(page.entries)
  ) {
    return null;
  }
  if (
    snapshot.activeTurn ||
    (Array.isArray(snapshot.pendingPermissions) &&
      snapshot.pendingPermissions.length > 0)
  ) {
    return null;
  }

  const lastUserMs =
    typeof snapshot.lastUserMessageAt === "string"
      ? Date.parse(snapshot.lastUserMessageAt)
      : Number.NaN;

  // Walk from tail to find the latest meaningful turn item.
  let tailEntry: TimelineEntryLike | undefined;
  for (let i = page.entries.length - 1; i >= 0; i -= 1) {
    const entry = page.entries[i];
    const t = entry?.item?.type;
    if (
      t === "user_message" ||
      t === "assistant_message" ||
      t === "error" ||
      t === "notification"
    ) {
      tailEntry = entry;
      break;
    }
  }
  if (!tailEntry?.item) return null;

  if (turnId && tailEntry.turnId && tailEntry.turnId !== turnId) {
    return null;
  }
  if (
    Number.isFinite(lastUserMs) &&
    typeof tailEntry.timestamp === "string" &&
    Number.isFinite(Date.parse(tailEntry.timestamp)) &&
    Date.parse(tailEntry.timestamp) < lastUserMs
  ) {
    return null;
  }

  if (
    tailEntry.item.type === "error" ||
    tailEntry.item.type === "notification"
  ) {
    const msg = String(tailEntry.item.message ?? "").trim();
    if (!msg || !isQuotaFailureMessage(msg)) return null;
    return {
      id: `${tailEntry.turnId ?? "turn"}:${tailEntry.timestamp ?? msg.slice(0, 48)}`,
      text: msg,
      parsedResetsAt: parseResetTimeFromText(msg, nowMs),
    };
  }

  if (tailEntry.item.type !== "assistant_message") {
    return null;
  }

  // Only inspect assistant text when outputTokens === 0 (native boilerplate guard).
  if (snapshot.lastUsage?.outputTokens !== 0) {
    return null;
  }
  const text = String(tailEntry.item.text ?? "").trim();
  if (!text || text.includes("\n") || text.includes("```")) {
    return null;
  }
  if (!NATIVE_QUOTA_NOTICE_PATTERNS.some((re) => re.test(text))) {
    return null;
  }

  const id =
    tailEntry.item.messageId ||
    `${tailEntry.turnId ?? "turn"}:${tailEntry.timestamp ?? text.slice(0, 48)}`;
  return {
    id,
    text,
    parsedResetsAt: parseResetTimeFromText(text, nowMs),
  };
}

/**
 * Classifies whether a finished coordinator turn was interrupted by a provider
 * quota/rate limit (or optional overload). Never triggers on canceled turns or
 * non-quota errors (context window, auth, billing).
 */
export function classifyTurnInterruption(options: {
  outcome: PluginTurnOutcome;
  snapshot: AgentSnapshotLike;
  timelinePage?: TimelinePageLike | null;
  turnId?: string | null;
  triggerOnOverload?: boolean;
  nowMs?: number;
}): TurnInterruption | null {
  const {
    outcome,
    snapshot,
    timelinePage,
    turnId,
    triggerOnOverload = false,
    nowMs = Date.now(),
  } = options;

  if (outcome.kind === "canceled") return null;

  if (outcome.kind === "failed") {
    const raw = [outcome.error.code, outcome.error.message, snapshot.lastError]
      .filter(
        (part): part is string =>
          typeof part === "string" && Boolean(part.trim()),
      )
      .join(" ")
      .trim();
    if (isQuotaFailureMessage(raw)) {
      return {
        reason: "quota",
        detail: outcome.error.message || raw,
        parsedResetsAt: parseResetTimeFromText(raw, nowMs),
      };
    }
    if (triggerOnOverload && isOverloadFailureMessage(raw)) {
      return {
        reason: "overload",
        detail: outcome.error.message || raw,
        parsedResetsAt: parseResetTimeFromText(raw, nowMs),
      };
    }
    return null;
  }

  // outcome.kind === "completed": check zero-output native quota boilerplate
  const notice = findNativeQuotaNotice({
    page: timelinePage,
    snapshot,
    turnId,
    nowMs,
  });
  if (!notice) return null;
  return {
    reason: "quota",
    detail: notice.text,
    noticeId: notice.id,
    parsedResetsAt: notice.parsedResetsAt,
  };
}

interface UsageWindowLike {
  id?: unknown;
  label?: unknown;
  shortLabel?: unknown;
  usedPct?: unknown;
  remainingPct?: unknown;
  resetsAt?: unknown;
  durationSeconds?: unknown;
}

interface UsageProviderEntryLike {
  providerId?: unknown;
  sourceId?: unknown;
  status?: unknown;
  fetchedAt?: unknown;
  windows?: unknown;
  report?: {
    status?: unknown;
    windows?: unknown;
  };
}

function normalizeUsageEntries(
  usageResponse: unknown,
): UsageProviderEntryLike[] {
  if (!usageResponse || typeof usageResponse !== "object") return [];
  if (Array.isArray(usageResponse)) {
    return usageResponse.filter((x): x is UsageProviderEntryLike =>
      Boolean(x && typeof x === "object"),
    );
  }
  const obj = usageResponse as Record<string, unknown>;
  if (Array.isArray(obj.providers)) {
    return obj.providers.filter((x): x is UsageProviderEntryLike =>
      Boolean(x && typeof x === "object"),
    );
  }
  if (Array.isArray(obj.reports)) {
    return obj.reports.filter((x): x is UsageProviderEntryLike =>
      Boolean(x && typeof x === "object"),
    );
  }
  return [];
}

function extractEntryWindows(entry: UsageProviderEntryLike): {
  status: string;
  windows: UsageWindowLike[];
} {
  const rawStatus =
    typeof entry.status === "string"
      ? entry.status
      : typeof entry.report?.status === "string"
        ? entry.report.status
        : "unavailable";
  const rawWindows = Array.isArray(entry.windows)
    ? entry.windows
    : Array.isArray(entry.report?.windows)
      ? entry.report.windows
      : [];
  return {
    status: rawStatus,
    windows: rawWindows.filter((w): w is UsageWindowLike =>
      Boolean(w && typeof w === "object"),
    ),
  };
}

function windowUsedPct(win: UsageWindowLike): number | null {
  if (
    typeof win.usedPct === "number" &&
    Number.isFinite(win.usedPct) &&
    win.usedPct >= 0 &&
    win.usedPct <= 100
  ) {
    return win.usedPct;
  }
  if (
    typeof win.remainingPct === "number" &&
    Number.isFinite(win.remainingPct) &&
    win.remainingPct >= 0 &&
    win.remainingPct <= 100
  ) {
    return Math.max(0, Math.min(100, 100 - win.remainingPct));
  }
  return null;
}

function isFiveHourWindow(win: UsageWindowLike): boolean {
  const id = typeof win.id === "string" ? win.id.toLowerCase() : "";
  const shortLabel =
    typeof win.shortLabel === "string" ? win.shortLabel.toLowerCase() : "";
  const label = typeof win.label === "string" ? win.label.toLowerCase() : "";
  if (
    id === "five_hour" ||
    id.endsWith(":five_hour") ||
    id.includes("5h") ||
    shortLabel === "5h" ||
    /5[- ]?hour/i.test(label)
  ) {
    return true;
  }
  if (
    typeof win.durationSeconds === "number" &&
    win.durationSeconds >= 4.5 * 3600 &&
    win.durationSeconds <= 5.5 * 3600
  ) {
    return true;
  }
  return false;
}

/**
 * Provider-agnostic, fail-closed assessment of Paseo `providers.listUsage()`.
 * - Returns `no_source` when the provider has no registered usage source.
 * - Returns `blocked` if ANY window is >= 99% used (covering 5h, weekly, model limits).
 * - Returns `unknown` if a previously exhausted window disappeared or usage is in the 95-99% gray zone.
 * - Returns `ready` only when all valid windows are <= 95% used.
 */
export function assessProviderUsage(options: {
  usageResponse: unknown;
  providerId: string;
  nowMs?: number;
  requiredWindowIds?: readonly string[];
}): ProviderUsageAssessment {
  const {
    usageResponse,
    providerId,
    nowMs = Date.now(),
    requiredWindowIds = [],
  } = options;
  const entries = normalizeUsageEntries(usageResponse);
  const matching = entries.filter((e) => {
    const id =
      typeof e.providerId === "string"
        ? e.providerId
        : typeof e.sourceId === "string"
          ? e.sourceId
          : "";
    return id.toLowerCase() === providerId.toLowerCase();
  });

  if (matching.length === 0) {
    return {
      state: "no_source",
      reason: `No usage source reported for ${providerId}`,
      usedPct: null,
      resetsAt: null,
      exhaustedWindowIds: [],
    };
  }

  const available = matching.find(
    (e) => extractEntryWindows(e).status === "available",
  );
  if (!available) {
    return {
      state: "unknown",
      reason: `Usage data for ${providerId} is currently unavailable`,
      usedPct: null,
      resetsAt: null,
      exhaustedWindowIds: [],
    };
  }

  if (typeof available.fetchedAt === "string") {
    const fetchedMs = Date.parse(available.fetchedAt);
    if (
      Number.isFinite(fetchedMs) &&
      Math.abs(nowMs - fetchedMs) > 15 * 60_000
    ) {
      return {
        state: "unknown",
        reason: `Usage reading for ${providerId} is stale`,
        usedPct: null,
        resetsAt: null,
        exhaustedWindowIds: [],
      };
    }
  }

  const { windows } = extractEntryWindows(available);
  if (windows.length === 0) {
    return {
      state: "unknown",
      reason: `Usage report for ${providerId} contains no quota windows`,
      usedPct: null,
      resetsAt: null,
      exhaustedWindowIds: [],
    };
  }

  const parsedWindows = windows.map((w, idx) => ({
    id: typeof w.id === "string" && w.id ? w.id : `window-${idx}`,
    usedPct: windowUsedPct(w),
    resetsAt:
      typeof w.resetsAt === "string" && Number.isFinite(Date.parse(w.resetsAt))
        ? new Date(Date.parse(w.resetsAt)).toISOString()
        : null,
    isFiveHour: isFiveHourWindow(w),
  }));

  const primary = parsedWindows.find((w) => w.isFiveHour) ?? parsedWindows[0];
  const windowIds = new Set(parsedWindows.map((w) => w.id));

  if (requiredWindowIds.some((id) => !windowIds.has(id))) {
    return {
      state: "unknown",
      reason:
        "Previously exhausted quota window is missing from the latest report",
      usedPct: primary?.usedPct ?? null,
      resetsAt: primary?.resetsAt ?? null,
      exhaustedWindowIds: [],
    };
  }

  const exhausted = parsedWindows.filter(
    (w) => w.usedPct !== null && w.usedPct >= 99,
  );
  if (exhausted.length > 0) {
    // Pick the latest reset among exhausted windows so fail-closed wait clears all blocks.
    const exhaustedResets = exhausted
      .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN))
      .filter((ms) => Number.isFinite(ms) && ms > nowMs);
    const chosenReset =
      exhaustedResets.length > 0
        ? new Date(Math.max(...exhaustedResets)).toISOString()
        : (primary?.resetsAt ?? null);
    return {
      state: "blocked",
      reason: "Provider quota window is exhausted (>= 99%)",
      usedPct: primary?.usedPct ?? 100,
      resetsAt: chosenReset,
      exhaustedWindowIds: exhausted.map((w) => w.id),
    };
  }

  const validPcts = parsedWindows
    .map((w) => w.usedPct)
    .filter((v): v is number => v !== null);
  if (validPcts.length === 0) {
    return {
      state: "unknown",
      reason: "Quota percentages are missing",
      usedPct: null,
      resetsAt: primary?.resetsAt ?? null,
      exhaustedWindowIds: [],
    };
  }

  const maxPct = Math.max(...validPcts);
  if (maxPct <= 95) {
    return {
      state: "ready",
      reason: "All reported quota windows are below 95%",
      usedPct: primary?.usedPct ?? maxPct,
      resetsAt: primary?.resetsAt ?? null,
      exhaustedWindowIds: [],
    };
  }

  return {
    state: "unknown",
    reason: "Quota usage is still near ceiling (95%-99%)",
    usedPct: primary?.usedPct ?? maxPct,
    resetsAt: primary?.resetsAt ?? null,
    exhaustedWindowIds: [],
  };
}

/**
 * Checks whether a candidate fallback provider is eligible (not in cooldown and
 * not reported exhausted by Paseo usage reports). Providers without a usage
 * source remain eligible as long as they are ready in Paseo.
 */
export function isFallbackProviderEligible(options: {
  providerId: string;
  usageResponse: unknown;
  cooldownUntilMs?: number;
  nowMs?: number;
}): { eligible: boolean; reason?: string } {
  const {
    providerId,
    usageResponse,
    cooldownUntilMs,
    nowMs = Date.now(),
  } = options;
  if (cooldownUntilMs !== undefined && cooldownUntilMs > nowMs) {
    return {
      eligible: false,
      reason: `in cooldown until ${new Date(cooldownUntilMs).toISOString()}`,
    };
  }
  const usage = assessProviderUsage({ usageResponse, providerId, nowMs });
  if (usage.state === "blocked") {
    return { eligible: false, reason: usage.reason };
  }
  return { eligible: true };
}

/**
 * Computes next check delay with a safety grace period and small bounded jitter
 * so concurrent paused sessions do not fire simultaneously at reset boundaries.
 */
export function computeResetDelayMs(options: {
  resetsAt: string | null;
  nowMs?: number;
  jitterRatio?: number;
  graceMs?: number;
  fallbackIntervalMs?: number;
}): number {
  const {
    resetsAt,
    nowMs = Date.now(),
    jitterRatio = Math.random(),
    graceMs = RESET_GRACE_MS,
    fallbackIntervalMs = FALLBACK_CHECK_INTERVAL_MS,
  } = options;
  if (!resetsAt) return fallbackIntervalMs;
  const resetMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) {
    return fallbackIntervalMs;
  }
  const clampedRatio = Math.max(0, Math.min(1, jitterRatio));
  const jitter = Math.round(clampedRatio * RESET_JITTER_MAX_MS);
  return Math.max(10, resetMs - nowMs + graceMs + jitter);
}

const REDACTION_PATTERNS: readonly [RegExp, string][] = [
  [
    /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
    "[REDACTED]",
  ],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]"],
  [
    /\b(Authorization\s*:\s*(?:Basic|Token|Bearer)?\s*)[^\s\r\n]{8,}/gi,
    "$1[REDACTED]",
  ],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [
    /\b([A-Z0-9_]*(?:API_KEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD)\s*=\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s\r\n]+)/g,
    "$1[REDACTED]",
  ],
];

/** Scrubs common credential patterns before cross-provider handoff transmission. */
export function redactSensitiveText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}
