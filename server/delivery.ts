import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { UiLanguage } from "../shared/i18n.ts";
import { resolveConfigDir } from "./config-store.ts";
import { redactSensitiveText } from "./redaction.ts";

export const INLINE_FULL_REPLY_MAX_CHARS = 14_000;
export const PARALLEL_MEMBER_INLINE_REPLY_MAX_CHARS = 12_000;
const THIN_MANIFEST_ABSTRACT_MAX_CHARS = 360;
const THIN_MANIFEST_BLOCKING_ITEM_MAX_CHARS = 200;
const THIN_MANIFEST_BLOCKING_TOTAL_MAX_CHARS = 900;
const THIN_MANIFEST_BLOCKING_HARD_MAX_CHARS = 1_100;
const THIN_MANIFEST_TOC_MAX_ENTRIES = 16;
const THIN_MANIFEST_TOC_HEADING_MAX_CHARS = 80;
const THIN_MANIFEST_VERIFICATION_MAX_LINES = 3;
const THIN_MANIFEST_VERIFICATION_MAX_CHARS = 240;
const MAX_DELIVERED_IDS = 200;
const MAX_LAST_SEEN_ROSTERS = 200;
const MAX_TURN_FENCES = 400;
const MAX_TURN_EPOCH_HISTORY = 16;
const MAX_TRACKED_INTERACTIVE_REQUESTS = 200;
const MAX_PENDING_AGE_MS = 24 * 60 * 60 * 1_000;
const MAX_REPORT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export interface StoredRosterSnapshot {
  hash: string;
  teamName: string;
  roles: {
    developer: string;
    devops: string;
    expert: string;
    planReviewers: string[];
    codeReviewers: string[];
  };
  updatedAt: string;
}

export interface MarkdownTocEntry {
  level: number;
  heading: string;
  startLine: number;
  endLine: number;
}

export interface FormattedSubagentReply {
  summary: string;
  reportPath?: string;
  verdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null;
  hasBlockingItems: boolean;
  blockingCount: number;
  fullChars: number;
}

export interface BufferedBatchResult {
  deliveryItemKey: string;
  childAgentId: string;
  role: string;
  title: string;
  outcomeKind: "completed" | "failed" | "canceled";
  summary: string;
  reportPath?: string;
  verdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null;
  hasBlockingItems: boolean;
  blockingCount?: number;
  extraHint?: string;
  turnEpoch: number;
  turnId?: string | null;
  completedAt: string;
}

export interface PersistedTurnFence {
  /** Monotonically non-decreasing turn epoch persisted across reloads. */
  epoch: number;
  /** Most recently known started/active turnId for this agent. */
  latestTurnId: string | null;
  /** Recent turnId -> epoch mapping (capped at 16) for out-of-order turn.after detection. */
  turnEpochs?: Record<string, number>;
  /** Highest epoch explicitly invalidated by a question/plan `allow` resolution. */
  invalidatedEpoch?: number;
  updatedAt: string;
}

export interface TrackedInteractiveRequest {
  requestId: string;
  agentId: string;
  kind: "question" | "plan";
  /** Upper-bound subagent turn epoch bound when this interactive card was observed. */
  boundEpoch: number;
  createdAt: string;
  /** Active coordinator ID last notified about this interactive card. */
  notifiedCoordinatorId?: string;
  /** Timestamp when the coordinator notification was dispatched/queued. */
  notifiedAt?: string;
}

export interface TrackedApprovalRequest {
  requestId: string;
  agentId: string;
  kind: "tool" | "other" | "plan" | "mode";
  toolName?: string;
  description?: string;
  inputSummary?: string;
  createdAt: string;
  /** Active coordinator ID last notified about this manual approval card. */
  notifiedCoordinatorId?: string;
  /** Timestamp when the coordinator notification was dispatched/queued. */
  notifiedAt?: string;
}

export interface DeferredTurnRecord {
  childAgentId: string;
  parentId: string;
  treeKey: string;
  batchKey: string | null;
  groupId?: string;
  isPluginDispatched: boolean;
  turnEpoch: number;
  turnId: string | null;
  item: BufferedBatchResult;
  pendingRequestIds: string[];
  deferredAt: string;
}

export interface FreshRelayRequest {
  lang: UiLanguage;
  marker: string;
  targetModel?: string;
  targetModeId?: string;
  targetThinkingOptionId?: string;
}

export interface PendingDeliveryMemberEntry {
  deliveryItemKey: string;
  childAgentId: string;
  role: string;
  title: string;
  outcomeKind: "completed" | "failed" | "canceled";
  summary: string;
  reportPath?: string;
  verdict?: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null;
  hasBlockingItems?: boolean;
  blockingCount?: number;
  extraHint?: string;
  turnEpoch: number;
  turnId?: string | null;
}

export interface PendingDeliveryContext {
  parentId: string;
  role?: string;
  groupId?: string;
  batchKey?: string;
  flushReason?: "complete" | "urgent" | "timeout";
  isPluginDispatched?: boolean;
  needsPromptRebuild?: boolean;
  members: PendingDeliveryMemberEntry[];
}

export interface PendingDeliveryRecord {
  sourceAgentId?: string;
  freshRelay?: FreshRelayRequest;
  deliveryId: string;
  messageId: string;
  itemDeliveryKeys?: string[];
  deliveryContext?: PendingDeliveryContext;
  treeKey: string;
  targetCoordinatorId: string;
  prompt: string;
  attempts: number;
  createdAt: string;
  lastAttemptAt?: string;
  lastError?: string;
}

export interface BufferedBatchState {
  batchKey: string;
  treeKey: string;
  parentId: string;
  role: string;
  groupId?: string;
  createdAt: string;
  items: BufferedBatchResult[];
}

interface OutboxFileSchema {
  version: 1;
  deliveredIds: string[];
  pendingDeliveries: PendingDeliveryRecord[];
  bufferedBatches: Record<string, BufferedBatchState>;
  lastSeenRosters?: Record<string, StoredRosterSnapshot>;
  turnFences?: Record<string, PersistedTurnFence>;
  deferredTurns?: Record<string, DeferredTurnRecord>;
  interactiveRequests?: Record<string, TrackedInteractiveRequest>;
  pendingApprovals?: Record<string, TrackedApprovalRequest>;
}

function resolveOutboxPath(configDir = resolveConfigDir()): string {
  return path.join(configDir, "delivery-outbox.json");
}

function resolveReportsDir(configDir = resolveConfigDir()): string {
  return path.join(configDir, "reports");
}

function sanitizeFilenamePart(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "item";
}

const VERDICT_TOKEN_RE = /^(APPROVE|REQUEST_CHANGES|BLOCKED)\b/i;
const EXPLICIT_VERDICT_RE =
  /^(?:verdict|decision)[*_`]*\s*[:：][\s*_`]*(APPROVE|REQUEST_CHANGES|BLOCKED)(?:[\s*_`.\]]*$|\s*(?:[|｜]|[-—:(]))/i;
const STRUCTURED_BLOCKING_TRAILER_RE =
  /[|｜]\s*(?:[*_`]*blocking(?:[-_\s]?count)?[*_`]*)\s*[:：]\s*[*_`]*(\d+|none|n\/a|na|nil|null|无阻断项|无阻塞项|无阻断|无阻塞|暂无|没有|无)(?:[*_`.\s]*$|\s)/i;
const STANDALONE_VERDICT_RE = /^(APPROVE|REQUEST_CHANGES|BLOCKED)$/i;

function normalizeVerdictLine(line: string): string {
  return line
    .trim()
    .replace(/^[#>*_`+\-\s]+/, "")
    .replace(/[*_`.\s]+$/, "")
    .trim();
}

function parseVerdictToken(
  token: string,
): "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" {
  const upper = token.toUpperCase();
  if (upper === "APPROVE") return "APPROVE";
  if (upper === "REQUEST_CHANGES") return "REQUEST_CHANGES";
  return "BLOCKED";
}

function parseStructuredBlockingCount(line: string): number | null {
  const match = STRUCTURED_BLOCKING_TRAILER_RE.exec(line);
  if (!match) return null;
  const raw = match[1].trim().toLowerCase();
  if (/^\d+$/.test(raw)) {
    return Number.parseInt(raw, 10);
  }
  return 0;
}

export interface ReplyVerdictMetadata {
  verdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null;
  explicitBlockingCount: number | null;
}

export function detectReplyVerdictMetadata(text: string): ReplyVerdictMetadata {
  const nonEmpty = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmpty.length === 0) {
    return { verdict: null, explicitBlockingCount: null };
  }

  // Prefer explicit `Verdict: <TOKEN>` lines (scan bottom-to-top so the final verdict wins).
  for (let i = nonEmpty.length - 1; i >= 0; i -= 1) {
    const cleaned = normalizeVerdictLine(nonEmpty[i]);
    const explicit = EXPLICIT_VERDICT_RE.exec(cleaned);
    if (explicit) {
      return {
        verdict: parseVerdictToken(explicit[1]),
        explicitBlockingCount: parseStructuredBlockingCount(cleaned),
      };
    }
  }

  // Support reasoning-first replies ending with a standalone verdict token.
  const lastCleaned = normalizeVerdictLine(nonEmpty[nonEmpty.length - 1]);
  const lastStandalone = STANDALONE_VERDICT_RE.exec(lastCleaned);
  if (lastStandalone) {
    return {
      verdict: parseVerdictToken(lastStandalone[1]),
      explicitBlockingCount: null,
    };
  }

  // Backward-compatible first-line verdict token.
  const firstCleaned = normalizeVerdictLine(nonEmpty[0]);
  const firstMatch = VERDICT_TOKEN_RE.exec(firstCleaned);
  if (firstMatch) {
    return {
      verdict: parseVerdictToken(firstMatch[1]),
      explicitBlockingCount: parseStructuredBlockingCount(firstCleaned),
    };
  }

  return { verdict: null, explicitBlockingCount: null };
}

export function detectReplyVerdict(
  text: string,
): "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null {
  return detectReplyVerdictMetadata(text).verdict;
}

const EMPTY_BLOCKING_VALUE_RE =
  /^(?:none|n\/a|na|nil|null|0|无阻断项|无阻塞项|无阻断|无阻塞|暂无|没有|无)(?:[*_`）)\]]*(?:$|[。.!！,，;；:：—–\-（(]|\s))/i;
const INLINE_BLOCKING_RE =
  /^(?:[-*+]\s+|\d+\.\s+)?(?:`|\*\*|__)?blocking(?:`|\*\*|__)?\s*[:：]\s*(.*)$/i;
const HEADING_BLOCKING_ITEM_RE =
  /^#{1,6}\s+(?:`|\*\*|__)?blocking(?:`|\*\*|__)?\s*[:：]\s*(\S.*)$/i;
const SECTION_HEADING_RE = /^(#{1,4})\s+(.+)$/;
const BLOCKING_SECTION_EXCLUDE_RE =
  /(?:non[-_\s]?blocking|非阻断|非阻塞|advice|建议|复核结果|销项|verdict|裁决|摘要|summary|check|修复明细|修复清单|修复情况|修复汇总|修复记录|收口明细|已修复|已解决|已收口|已闭环|(?:^|[^\u4e00-\u9fff])blocking\s*(?:修复|收口|核验|验证|闭环)|(?:fixed|resolved|closed|addressed|verified)\s+blocking)/i;
const BLOCKING_SECTION_MATCH_RE =
  /(?:\bblocking\b|^(?:[一二三四五六七八九十\d]+[、.)]\s*)?(?:阻断(?:性)?(?:项|问题)|阻塞(?:性)?(?:项|问题)|必须修改|必须修复)(?:\s*[（(].*[）)])?\s*[:：]?$)/i;
const VERIFICATION_SECTION_MATCH_RE =
  /(?:验证|复现|检查结果|测试结果|运行命令|verification|checks|test\s+results|reproduc)/i;
const VERIFICATION_ADVICE_PREFIX_RE =
  /^(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__)?(?:修改建议|修复建议|建议修订|修订要求|要求修改|建议|应|须|需)(?:\*\*|__)?\s*[:：]?/;
const VERIFICATION_RECOMMENDATION_RE =
  /(?:建议(?:补充|增加|新增|补齐|改用|修改)|(?:补充|增加|新增|补齐)[^。\n]{0,30}(?:测试|用例|断言|回归|检查))(?!.*(?:通过|失败|pass|fail|\d+\s*\/\s*\d+))/i;
const VERIFICATION_EVIDENCE_RE =
  /(?:`?(?:npm run|cargo |pytest|vitest|jest|node --test|git diff|git status)|tests?\s+\d|pass(?:ed)?\s*\d|fail(?:ed)?\s*\d|\b\d+\s*\/\s*\d+\s*(?:通过|pass|passed|失败|fail)|通过\s*\d|\d+\s*(?:项|个|条)[^。\n]{0,12}(?:通过|失败)|全部通过|全绿|零跳过|退出码\s*[`']?\d|exit(?:ed)?\s+(?:with\s+)?code\s+\d)/i;

export interface BlockingItemBlock {
  header: string;
  content: string;
  startLine: number;
  endLine: number;
}

interface NumberedLine {
  text: string;
  lineNo: number;
}

function trimNumberedBlockLines(lines: NumberedLine[]): {
  content: string;
  startLine: number;
  endLine: number;
} {
  let end = lines.length;
  while (end > 0) {
    const t = lines[end - 1].text.trim();
    if (!t || /^[-=]{3,}$/.test(t)) {
      end -= 1;
    } else {
      break;
    }
  }
  if (end === 0) {
    return { content: "", startLine: 0, endLine: 0 };
  }
  const sliced = lines.slice(0, end);
  return {
    content: sliced.map((l) => l.text.trimEnd()).join("\n"),
    startLine: sliced[0].lineNo,
    endLine: sliced[sliced.length - 1].lineNo,
  };
}

function flushBlockingSectionBlocks(
  sectionLines: NumberedLine[],
  sectionLevel: number,
  out: BlockingItemBlock[],
  seen: Set<string>,
): void {
  // Detect whether this section uses subheadings / bold numbered headings
  // vs a plain bulleted/numbered list (ignoring anything inside code fences).
  let minSubheadingLevel = Infinity;
  let hasBoldNumbered = false;
  let inFence = false;
  for (const raw of sectionLines) {
    const trimmed = raw.text.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const subheading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (subheading && subheading[1].length > sectionLevel) {
      if (subheading[1].length < minSubheadingLevel) {
        minSubheadingLevel = subheading[1].length;
      }
      continue;
    }
    if (/^\*\*\d+[.)、]\s+\S/.test(trimmed)) {
      hasBoldNumbered = true;
    }
  }

  const structuredMode = Number.isFinite(minSubheadingLevel) || hasBoldNumbered;
  const pushBlock = (header: string, lines: NumberedLine[]) => {
    const trimmed = trimNumberedBlockLines(lines);
    if (!trimmed.content) return;
    const key = `${header}\n---\n${trimmed.content}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        header: header.trimEnd(),
        content: trimmed.content,
        startLine: trimmed.startLine,
        endLine: trimmed.endLine,
      });
    }
  };

  let currentHeader: string | null = null;
  let currentLines: NumberedLine[] = [];
  let skipCurrent = false;
  inFence = false;

  const commitCurrent = () => {
    if (currentHeader && !skipCurrent) {
      pushBlock(currentHeader, currentLines);
    }
    currentHeader = null;
    currentLines = [];
    skipCurrent = false;
  };

  for (const raw of sectionLines) {
    const trimmed = raw.text.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      if (currentHeader && !skipCurrent) {
        currentLines.push(raw);
      }
      continue;
    }
    if (inFence) {
      if (currentHeader && !skipCurrent) {
        currentLines.push(raw);
      }
      continue;
    }

    if (structuredMode) {
      const subheading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
      if (subheading && subheading[1].length === minSubheadingLevel) {
        commitCurrent();
        const headingBody = subheading[2].replace(/[*_`]+/g, "").trim();
        if (
          BLOCKING_SECTION_EXCLUDE_RE.test(headingBody) ||
          isEmptyBlockingPlaceholder(subheading[2])
        ) {
          skipCurrent = true;
        } else {
          currentHeader = raw.text.trimEnd();
          currentLines = [{ text: raw.text.trimEnd(), lineNo: raw.lineNo }];
        }
        continue;
      }
      if (
        !Number.isFinite(minSubheadingLevel) &&
        /^\*\*\d+[.)、]\s+\S/.test(trimmed)
      ) {
        commitCurrent();
        currentHeader = raw.text.trimEnd();
        currentLines = [{ text: raw.text.trimEnd(), lineNo: raw.lineNo }];
        continue;
      }
      if (currentHeader && !skipCurrent) {
        if (
          /^(?:[-*+]\s+|\d+\.\s+)?`?(?:advice|non[-_\s]?blocking)\s*[:：]/i.test(
            trimmed,
          )
        ) {
          commitCurrent();
          continue;
        }
        currentLines.push(raw);
      }
      continue;
    }

    // Plain list mode
    const listMatch = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(trimmed);
    if (listMatch && !/^\s{2,}/.test(raw.text)) {
      commitCurrent();
      const value = listMatch[1].replace(
        /^(?:`|\*\*|__)?blocking(?:`|\*\*|__)?\s*[:：]\s*/i,
        "",
      );
      if (!isEmptyBlockingPlaceholder(value)) {
        currentHeader = raw.text.trimEnd();
        currentLines = [{ text: raw.text.trimEnd(), lineNo: raw.lineNo }];
      } else {
        skipCurrent = true;
      }
      continue;
    }
    if (currentHeader && !skipCurrent) {
      if (
        /^(?:[-*+]\s+|\d+\.\s+)?`?(?:advice|non[-_\s]?blocking)\s*[:：]/i.test(
          trimmed,
        )
      ) {
        commitCurrent();
        continue;
      }
      currentLines.push(raw);
    }
  }
  commitCurrent();
}

export function extractBlockingBlocks(text: string): BlockingItemBlock[] {
  const lines = text.split("\n");
  const out: BlockingItemBlock[] = [];
  const seen = new Set<string>();
  let inFence = false;
  let activeSectionLevel: number | null = null;
  let activeSectionLines: NumberedLine[] = [];
  let standaloneHeadingLevel: number | null = null;
  let standaloneHeader: string | null = null;
  let standaloneLines: NumberedLine[] = [];
  let inlineHeader: string | null = null;
  let inlineLines: NumberedLine[] = [];

  const pushUnique = (header: string, blockLines: NumberedLine[]) => {
    const trimmed = trimNumberedBlockLines(blockLines);
    if (!trimmed.content) return;
    const key = `${header}\n---\n${trimmed.content}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        header: header.trimEnd(),
        content: trimmed.content,
        startLine: trimmed.startLine,
        endLine: trimmed.endLine,
      });
    }
  };

  const closeSection = () => {
    if (activeSectionLevel !== null) {
      flushBlockingSectionBlocks(
        activeSectionLines,
        activeSectionLevel,
        out,
        seen,
      );
      activeSectionLevel = null;
      activeSectionLines = [];
    }
  };

  const closeStandalone = () => {
    if (standaloneHeader !== null) {
      pushUnique(standaloneHeader, standaloneLines);
      standaloneHeadingLevel = null;
      standaloneHeader = null;
      standaloneLines = [];
    }
  };

  const closeInline = () => {
    if (inlineHeader !== null) {
      pushUnique(inlineHeader, inlineLines);
      inlineHeader = null;
      inlineLines = [];
    }
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;
    const numbered: NumberedLine = { text: line, lineNo };
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      closeInline();
      if (activeSectionLevel !== null) {
        activeSectionLines.push(numbered);
      } else if (standaloneHeader !== null) {
        standaloneLines.push(numbered);
      }
      continue;
    }
    if (inFence) {
      if (activeSectionLevel !== null) {
        activeSectionLines.push(numbered);
      } else if (standaloneHeader !== null) {
        standaloneLines.push(numbered);
      }
      continue;
    }

    // 1. Heading-prefixed explicit blocking item (`### blocking: 1. ...`)
    const headingItem = HEADING_BLOCKING_ITEM_RE.exec(trimmed);
    if (headingItem) {
      closeInline();
      const lvl = /^#+/.exec(trimmed)?.[0].length ?? 6;
      if (activeSectionLevel !== null) {
        if (lvl <= activeSectionLevel) {
          closeSection();
        } else {
          activeSectionLines.push(numbered);
          continue;
        }
      }
      closeStandalone();
      if (!isEmptyBlockingPlaceholder(headingItem[1])) {
        standaloneHeadingLevel = lvl;
        standaloneHeader = line.trimEnd();
        standaloneLines = [{ text: line.trimEnd(), lineNo }];
      }
      continue;
    }

    // 2. Markdown section heading
    const secHeading = SECTION_HEADING_RE.exec(trimmed);
    if (secHeading) {
      closeInline();
      const level = secHeading[1].length;
      const headingBody = secHeading[2].replace(/[*_`]+/g, "").trim();
      if (standaloneHeadingLevel !== null && level <= standaloneHeadingLevel) {
        closeStandalone();
      }
      if (activeSectionLevel !== null && level <= activeSectionLevel) {
        closeSection();
      }
      if (
        activeSectionLevel === null &&
        standaloneHeadingLevel === null &&
        !BLOCKING_SECTION_EXCLUDE_RE.test(headingBody) &&
        BLOCKING_SECTION_MATCH_RE.test(headingBody)
      ) {
        activeSectionLevel = level;
        activeSectionLines = [];
        continue;
      }
      if (activeSectionLevel !== null) {
        activeSectionLines.push(numbered);
        continue;
      }
      if (standaloneHeadingLevel !== null) {
        if (BLOCKING_SECTION_EXCLUDE_RE.test(headingBody)) {
          closeStandalone();
        } else {
          standaloneLines.push(numbered);
        }
        continue;
      }
      continue;
    }

    if (activeSectionLevel !== null) {
      const cleaned = normalizeVerdictLine(trimmed);
      if (
        EXPLICIT_VERDICT_RE.test(cleaned) ||
        STANDALONE_VERDICT_RE.test(cleaned)
      ) {
        closeSection();
        continue;
      }
      activeSectionLines.push(numbered);
      continue;
    }

    if (standaloneHeadingLevel !== null) {
      const cleaned = normalizeVerdictLine(trimmed);
      if (
        EXPLICIT_VERDICT_RE.test(cleaned) ||
        STANDALONE_VERDICT_RE.test(cleaned) ||
        /^(?:[-*+]\s+|\d+\.\s+)?`?(?:advice|non[-_\s]?blocking)\s*[:：]/i.test(
          trimmed,
        )
      ) {
        closeStandalone();
        continue;
      }
      standaloneLines.push(numbered);
      continue;
    }

    // 3. Inline `blocking:` bullet or line (outside a blocking section)
    const inlineMatch = INLINE_BLOCKING_RE.exec(trimmed);
    if (inlineMatch) {
      closeInline();
      if (!isEmptyBlockingPlaceholder(inlineMatch[1])) {
        inlineHeader = line.trimEnd();
        inlineLines = [{ text: line.trimEnd(), lineNo }];
      }
      continue;
    }

    if (inlineHeader !== null) {
      if (!trimmed) {
        closeInline();
        continue;
      }
      if (
        /^(?:[-*+]\s+|\d+\.\s+|#+\s+)/.test(trimmed) &&
        !/^\s{2,}/.test(line)
      ) {
        closeInline();
        continue;
      }
      if (
        /^(?:[-*+]\s+|\d+\.\s+)?`?(?:advice|non[-_\s]?blocking)\s*[:：]/i.test(
          trimmed,
        )
      ) {
        closeInline();
        continue;
      }
      inlineLines.push(numbered);
    }
  }

  closeInline();
  closeStandalone();
  closeSection();
  return out;
}

function isEmptyBlockingPlaceholder(text: string): boolean {
  const cleaned = text
    .trim()
    .replace(/^[-*+•\s(（【\[*_`]+/, "")
    .replace(/[\s)）】\]*_`]+$/, "")
    .trim();
  return !cleaned || EMPTY_BLOCKING_VALUE_RE.test(cleaned);
}

function flushBlockingSection(
  sectionLines: string[],
  sectionLevel: number,
  out: string[],
  seen: Set<string>,
): void {
  const structured: string[] = [];
  const listItems: string[] = [];
  for (const raw of sectionLines) {
    const trimmed = raw.trim();
    if (!trimmed || /^[-=]{3,}$/.test(trimmed) || /^\|/.test(trimmed)) {
      continue;
    }
    const subheading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (subheading && subheading[1].length > sectionLevel) {
      if (!isEmptyBlockingPlaceholder(subheading[2])) {
        structured.push(raw.trimEnd());
      }
      continue;
    }
    if (/^\*\*\d+[.)、]\s+\S/.test(trimmed)) {
      structured.push(raw.trimEnd());
      continue;
    }
    const listMatch = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(trimmed);
    if (listMatch && !/^\s{2,}/.test(raw)) {
      const value = listMatch[1].replace(
        /^(?:`|\*\*|__)?blocking(?:`|\*\*|__)?\s*[:：]\s*/i,
        "",
      );
      if (!isEmptyBlockingPlaceholder(value)) {
        listItems.push(raw.trimEnd());
      }
    }
  }
  const chosen = structured.length > 0 ? structured : listItems;
  for (const line of chosen) {
    if (!seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  }
}

export function extractBlockingLines(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  const seen = new Set<string>();
  let inFence = false;
  let inInlineBlocking = false;
  let activeSectionLevel: number | null = null;
  let activeSectionLines: string[] = [];

  const pushUnique = (line: string) => {
    const trimmedEnd = line.trimEnd();
    if (!seen.has(trimmedEnd)) {
      seen.add(trimmedEnd);
      out.push(trimmedEnd);
    }
  };

  const closeSection = () => {
    if (activeSectionLevel !== null) {
      flushBlockingSection(activeSectionLines, activeSectionLevel, out, seen);
      activeSectionLevel = null;
      activeSectionLines = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      inInlineBlocking = false;
      continue;
    }
    if (inFence) continue;

    // 1. Heading-prefixed explicit blocking item (`### blocking: 1. ...`)
    const headingItem = HEADING_BLOCKING_ITEM_RE.exec(trimmed);
    if (headingItem) {
      inInlineBlocking = false;
      const lvl = /^#+/.exec(trimmed)?.[0].length ?? 6;
      if (activeSectionLevel !== null) {
        if (lvl <= activeSectionLevel) {
          closeSection();
        } else {
          activeSectionLines.push(line);
          continue;
        }
      }
      if (!isEmptyBlockingPlaceholder(headingItem[1])) {
        pushUnique(line);
      }
      continue;
    }

    // 2. Markdown section heading (`## blocking:`, `## 必须修改（blocking）`, `## 一、阻断项`)
    const secHeading = SECTION_HEADING_RE.exec(trimmed);
    if (secHeading) {
      inInlineBlocking = false;
      const level = secHeading[1].length;
      const headingBody = secHeading[2].replace(/[*_`]+/g, "").trim();
      if (activeSectionLevel !== null && level <= activeSectionLevel) {
        closeSection();
      }
      if (
        activeSectionLevel === null &&
        !BLOCKING_SECTION_EXCLUDE_RE.test(headingBody) &&
        BLOCKING_SECTION_MATCH_RE.test(headingBody)
      ) {
        activeSectionLevel = level;
        activeSectionLines = [];
        continue;
      }
      if (activeSectionLevel !== null) {
        activeSectionLines.push(line);
        continue;
      }
      continue;
    }

    if (activeSectionLevel !== null) {
      if (EXPLICIT_VERDICT_RE.test(normalizeVerdictLine(trimmed))) {
        closeSection();
        continue;
      }
      activeSectionLines.push(line);
      continue;
    }

    // 3. Inline `blocking:` bullet or line (outside a blocking section)
    const inlineMatch = INLINE_BLOCKING_RE.exec(trimmed);
    if (inlineMatch) {
      if (isEmptyBlockingPlaceholder(inlineMatch[1])) {
        inInlineBlocking = false;
      } else {
        inInlineBlocking = true;
        pushUnique(line);
      }
      continue;
    }

    if (inInlineBlocking) {
      if (!trimmed) {
        inInlineBlocking = false;
        continue;
      }
      if (
        /^(?:[-*+]\s+|\d+\.\s+|#+\s+)/.test(trimmed) &&
        !/^\s{2,}/.test(line)
      ) {
        inInlineBlocking = false;
        continue;
      }
      if (
        /^(?:[-*+]\s+|\d+\.\s+)?`?(?:advice|non[-_\s]?blocking)\s*[:：]/i.test(
          trimmed,
        )
      ) {
        inInlineBlocking = false;
        continue;
      }
      pushUnique(line);
    }
  }

  closeSection();
  return out;
}

function extractVerificationLines(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;
  let excludedSectionLevel: number | null = null;
  let verificationSectionLevel: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;

    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      const body = heading[2].replace(/[*_`]+/g, "").trim();
      if (excludedSectionLevel !== null && level <= excludedSectionLevel) {
        excludedSectionLevel = null;
      }
      if (
        verificationSectionLevel !== null &&
        level <= verificationSectionLevel
      ) {
        verificationSectionLevel = null;
      }
      if (
        excludedSectionLevel === null &&
        /(?:non[-_\s]?blocking|非阻断|非阻塞|advice|建议)/i.test(body)
      ) {
        excludedSectionLevel = level;
      } else if (
        excludedSectionLevel === null &&
        VERIFICATION_SECTION_MATCH_RE.test(body)
      ) {
        verificationSectionLevel = level;
      }
      continue;
    }

    if (excludedSectionLevel !== null) continue;
    if (
      VERIFICATION_ADVICE_PREFIX_RE.test(trimmed) ||
      VERIFICATION_RECOMMENDATION_RE.test(trimmed)
    ) {
      continue;
    }
    if (
      VERIFICATION_EVIDENCE_RE.test(trimmed) ||
      (verificationSectionLevel !== null &&
        /^(?:[-*+]|\d+[.)])\s+/.test(trimmed))
    ) {
      out.push(trimmed);
      if (out.length >= 8) break;
    }
  }
  return out;
}

function pruneOldReports(dir: string, nowMs: number): void {
  try {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      try {
        const st = statSync(full);
        if (st.isFile() && nowMs - st.mtimeMs > MAX_REPORT_AGE_MS) {
          unlinkSync(full);
        }
      } catch {
        // Ignore individual prune errors
      }
    }
  } catch {
    // Ignore missing directory
  }
}

export function saveFullSubagentReport(options: {
  agentId: string;
  turnKey: string;
  fullText: string;
  configDir?: string;
  nowMs?: number;
}): string | undefined {
  const configDir = options.configDir ?? resolveConfigDir();
  const reportsDir = resolveReportsDir(configDir);
  const nowMs = options.nowMs ?? Date.now();
  try {
    mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
    pruneOldReports(reportsDir, nowMs);
    const hash = createHash("sha256")
      .update(`${options.agentId}:${options.turnKey}`)
      .digest("hex")
      .slice(0, 12);
    const filename = `reply-${sanitizeFilenamePart(options.agentId.slice(0, 12))}-${hash}.md`;
    const filePath = path.join(reportsDir, filename);
    writeFileSync(filePath, `${options.fullText}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return filePath;
  } catch {
    return undefined;
  }
}

function formatLineRange(startLine: number, endLine: number): string {
  return endLine > startLine ? `L${startLine}-L${endLine}` : `L${startLine}`;
}

function clampSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Extracts ATX Markdown section headings (`#`..`####`) with exact 1-indexed
 * start/end line ranges matching the persisted report file, ignoring headings
 * inside fenced code blocks.
 */
export function extractMarkdownToc(text: string): MarkdownTocEntry[] {
  const lines = text.split("\n");
  const rawHeadings: Array<{
    level: number;
    heading: string;
    startLine: number;
  }> = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0] as "`" | "~";
      const markerLen = fenceMatch[1].length;
      if (fenceChar === null) {
        fenceChar = markerChar;
        fenceLen = markerLen;
      } else if (markerChar === fenceChar && markerLen >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    const headingMatch = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (!headingMatch) continue;
    const heading = headingMatch[2].trim();
    if (!heading) continue;
    rawHeadings.push({
      level: headingMatch[1].length,
      heading,
      startLine: i + 1,
    });
  }

  return rawHeadings.map((entry, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < rawHeadings.length; j += 1) {
      if (rawHeadings[j].level <= entry.level) {
        endLine = rawHeadings[j].startLine - 1;
        break;
      }
    }
    while (endLine > entry.startLine && !lines[endLine - 1].trim()) {
      endLine -= 1;
    }
    return {
      level: entry.level,
      heading: entry.heading,
      startLine: entry.startLine,
      endLine: Math.max(entry.startLine, endLine),
    };
  });
}

function cleanBlockingTitle(header: string): string {
  return header
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^(?:`|\*\*|__)?blocking(?:`|\*\*|__)?\s*[:：]\s*/i, "")
    .replace(/^\*\*(.+)\*\*$/, "$1")
    .replace(/^__(.+)__$/, "$1")
    .trim();
}

const LOCATION_LINE_RE =
  /^(?:[-*+]\s+)?(?:\*\*|__)?(?:位置|文件|file|location|anchor|path)(?:\*\*|__)?\s*[:：]\s*(.+)$/i;
const FILE_LINE_ANCHOR_RE =
  /`([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+(?::\d+(?:-\d+)?)?)`|\b([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+:\d+(?:-\d+)?)\b/;

function formatBlockingIndexEntry(
  block: BlockingItemBlock,
  includeCoreDetail: boolean,
): string {
  const range = formatLineRange(block.startLine, block.endLine);
  const title = clampSingleLine(cleanBlockingTitle(block.header), 110);
  if (!includeCoreDetail) {
    return `- ${title} (${range})`;
  }

  const bodyLines = block.content.split("\n").slice(1);
  let location: string | null = null;
  let coreLine: string | null = null;
  let inFence = false;

  for (const raw of bodyLines) {
    const trimmed = raw.trim();
    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || /^[-=]{3,}$/.test(trimmed)) continue;

    const locMatch = LOCATION_LINE_RE.exec(trimmed);
    if (locMatch) {
      if (!location) {
        location = clampSingleLine(locMatch[1], 72);
      }
      continue;
    }

    if (!location && !FILE_LINE_ANCHOR_RE.test(title)) {
      const anchor = FILE_LINE_ANCHOR_RE.exec(trimmed);
      if (anchor) {
        location = `\`${anchor[1] ?? anchor[2]}\``;
      }
    }

    if (!coreLine && !/^#{1,6}\s+/.test(trimmed) && !/^\|/.test(trimmed)) {
      const cleaned = trimmed
        .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
        .replace(
          /^(?:\*\*|__)?(?:原因|问题|影响|失效路径|details?|impact|cause)(?:\*\*|__)?\s*[:：]\s*/i,
          "",
        )
        .trim();
      if (cleaned && cleaned !== location) {
        coreLine = clampSingleLine(cleaned, 110);
      }
    }
    if (location && coreLine) break;
  }

  const parts: string[] = [title];
  if (location && !title.includes(location.replace(/`/g, ""))) {
    parts.push(`| ${location}`);
  }
  if (coreLine && !title.includes(coreLine.slice(0, 24))) {
    parts.push(`— ${coreLine}`);
  }
  const combined = clampSingleLine(
    parts.join(" "),
    THIN_MANIFEST_BLOCKING_ITEM_MAX_CHARS - range.length - 4,
  );
  return `- ${combined} (${range})`;
}

function extractOpeningAbstract(
  text: string,
  maxChars = THIN_MANIFEST_ABSTRACT_MAX_CHARS,
): string {
  const lines = text.split("\n");
  const collected: string[] = [];
  let collectedChars = 0;
  let inFence = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence;
      if (collectedChars > 0) break;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) {
      if (collectedChars >= 120) break;
      continue;
    }
    if (/^[-=]{3,}$/.test(trimmed) || /^\|/.test(trimmed)) {
      if (collectedChars > 0) break;
      continue;
    }

    // Stop before inline blocking items or blocking sections so they aren't duplicated.
    if (
      INLINE_BLOCKING_RE.test(trimmed) ||
      HEADING_BLOCKING_ITEM_RE.test(trimmed)
    ) {
      break;
    }
    const secHeading = SECTION_HEADING_RE.exec(trimmed);
    if (secHeading) {
      const level = secHeading[1].length;
      const headingBody = secHeading[2].replace(/[*_`]+/g, "").trim();
      if (
        !BLOCKING_SECTION_EXCLUDE_RE.test(headingBody) &&
        BLOCKING_SECTION_MATCH_RE.test(headingBody)
      ) {
        break;
      }
      if (level >= 2 && collectedChars > 0) {
        break;
      }
      // Skip bare document title line if body text follows; keep if nothing else.
      continue;
    }

    const cleanedVerdict = normalizeVerdictLine(trimmed);
    if (
      EXPLICIT_VERDICT_RE.test(cleanedVerdict) ||
      STANDALONE_VERDICT_RE.test(cleanedVerdict)
    ) {
      continue;
    }

    const sep = collected.length > 0 ? 1 : 0;
    if (collectedChars + sep + trimmed.length <= maxChars) {
      collected.push(trimmed);
      collectedChars += sep + trimmed.length;
    } else {
      const remaining = maxChars - collectedChars - sep;
      if (remaining >= 40) {
        collected.push(clampSingleLine(trimmed, remaining));
      }
      break;
    }
  }

  return collected.join("\n").trim();
}

function formatCompactTocLines(entries: MarkdownTocEntry[]): string[] {
  if (entries.length === 0) return [];
  let chosen = entries;
  let omitted = 0;

  if (chosen.length > THIN_MANIFEST_TOC_MAX_ENTRIES) {
    const topTwo = entries.filter((e) => e.level <= 2);
    if (topTwo.length >= 2 && topTwo.length <= THIN_MANIFEST_TOC_MAX_ENTRIES) {
      omitted = entries.length - topTwo.length;
      chosen = topTwo;
    } else {
      const topThree = entries.filter((e) => e.level <= 3);
      if (
        topThree.length >= 2 &&
        topThree.length <= THIN_MANIFEST_TOC_MAX_ENTRIES
      ) {
        omitted = entries.length - topThree.length;
        chosen = topThree;
      } else {
        omitted = entries.length - THIN_MANIFEST_TOC_MAX_ENTRIES;
        chosen = entries.slice(0, THIN_MANIFEST_TOC_MAX_ENTRIES);
      }
    }
  }

  const rendered = chosen.map(
    (entry) =>
      `- ${"#".repeat(entry.level)} ${clampSingleLine(entry.heading, THIN_MANIFEST_TOC_HEADING_MAX_CHARS)} (${formatLineRange(entry.startLine, entry.endLine)})`,
  );
  if (omitted > 0) {
    rendered.push(`- ... (+${omitted} more sections)`);
  }
  return rendered;
}

/**
 * Bimodal delivery formatting:
 * - Replies <= threshold (14,000 chars single / 12,000 chars parallel member)
 *   are delivered 100% verbatim inline with zero disk spill.
 * - Longer replies save the full redacted text to `reports/reply-*.md` and
 *   return a compact Thin Manifest (~1.5k–2k chars): Verdict + blocking count
 *   (reviewer roles only), concise blocking index with line anchors,
 *   exact-line-numbered Markdown TOC, short opening summary, verification
 *   highlights, and saved report path.
 */
export function formatSubagentDeliverySummary(options: {
  agentId: string;
  turnKey: string;
  rawText: string;
  role?: string;
  lang?: UiLanguage;
  configDir?: string;
  nowMs?: number;
  inlineMaxChars?: number;
}): FormattedSubagentReply {
  const normalized = redactSensitiveText(options.rawText)
    .replace(/\r\n/g, "\n")
    .trim();
  const isReviewerRole =
    !options.role ||
    options.role === "code-reviewer" ||
    options.role === "plan-reviewer";
  const detected = detectReplyVerdictMetadata(normalized);
  // Only reviewer roles produce review verdicts and blocking lists; non-reviewer
  // roles (developer/devops/expert) often summarize *fixed* blocking items, so
  // only preserve an explicit `BLOCKED` status for urgent-flush signaling.
  const verdict = isReviewerRole
    ? detected.verdict
    : detected.verdict === "BLOCKED"
      ? "BLOCKED"
      : null;
  const explicitBlockingCount = isReviewerRole
    ? detected.explicitBlockingCount
    : null;
  const blockingLines = isReviewerRole ? extractBlockingLines(normalized) : [];
  const blockingBlocks = isReviewerRole
    ? extractBlockingBlocks(normalized)
    : [];
  const blockingCount = isReviewerRole
    ? explicitBlockingCount !== null
      ? explicitBlockingCount
      : blockingBlocks.length > 0
        ? blockingBlocks.length
        : blockingLines.length
    : 0;
  const hasBlockingItems = blockingCount > 0;
  const maxInline = options.inlineMaxChars ?? INLINE_FULL_REPLY_MAX_CHARS;

  if (normalized.length <= maxInline) {
    return {
      summary: normalized,
      verdict,
      hasBlockingItems,
      blockingCount,
      fullChars: normalized.length,
    };
  }

  const reportPath = saveFullSubagentReport({
    agentId: options.agentId,
    turnKey: options.turnKey,
    fullText: normalized,
    configDir: options.configDir,
    nowMs: options.nowMs,
  });

  // Never silently truncate into a thin manifest if persisting the full report
  // to disk failed — deliver the full redacted reply inline instead.
  if (!reportPath) {
    return {
      summary: `[Report Save Failed] Could not persist full reply (${normalized.length} chars) to disk; delivering full redacted reply inline.\n\n${normalized}`,
      verdict,
      hasBlockingItems,
      blockingCount,
      fullChars: normalized.length,
    };
  }

  const totalLines = normalized ? normalized.split("\n").length : 0;
  const sections: string[] = [];

  sections.push(
    `[Report Manifest] Full reply (${normalized.length} chars, ${totalLines} lines) saved to: \`${reportPath}\``,
  );

  if (verdict) {
    const blockingSuffix =
      explicitBlockingCount !== null || blockingCount > 0
        ? ` | Blocking: ${blockingCount}`
        : "";
    sections.push(`[Verdict]\nVerdict: ${verdict}${blockingSuffix}`);
  } else if (blockingCount > 0) {
    sections.push(`[Verdict]\nBlocking: ${blockingCount}`);
  }

  const openingAbstract = extractOpeningAbstract(normalized);
  if (openingAbstract) {
    sections.push(`[Summary]\n${openingAbstract}`);
  }

  let renderedBlockingText = "";
  if (blockingBlocks.length > 0) {
    const indexLines: string[] = [];
    let usedChars = 0;
    const omittedTrailerReserve = 64;
    for (let i = 0; i < blockingBlocks.length; i += 1) {
      const block = blockingBlocks[i];
      const detailed = formatBlockingIndexEntry(block, true);
      const compact = formatBlockingIndexEntry(block, false);
      const sep = indexLines.length > 0 ? 1 : 0;
      const remainingAfter = blockingBlocks.length - i - 1;
      const reserve = remainingAfter > 0 ? omittedTrailerReserve : 0;
      const candidate =
        usedChars + sep + detailed.length + reserve <=
        THIN_MANIFEST_BLOCKING_TOTAL_MAX_CHARS
          ? detailed
          : compact;

      if (
        indexLines.length > 0 &&
        usedChars + sep + candidate.length + reserve >
          THIN_MANIFEST_BLOCKING_HARD_MAX_CHARS
      ) {
        const omittedCount = blockingBlocks.length - i;
        indexLines.push(
          `- ... (+${omittedCount} more blocking ${omittedCount === 1 ? "item" : "items"}; read full report)`,
        );
        break;
      }
      indexLines.push(candidate);
      usedChars += sep + candidate.length;
    }
    renderedBlockingText = indexLines.join("\n");
    sections.push(
      `[Blocking Index (${blockingBlocks.length})]\n${renderedBlockingText}`,
    );
  }

  const tocLines = formatCompactTocLines(extractMarkdownToc(normalized));
  if (tocLines.length > 0) {
    sections.push(`[Sections (TOC)]\n${tocLines.join("\n")}`);
  }

  const verifyLines: string[] = [];
  let verifyChars = 0;
  for (const line of extractVerificationLines(normalized)) {
    if (openingAbstract.includes(line) || renderedBlockingText.includes(line)) {
      continue;
    }
    const compact = clampSingleLine(line, 120);
    const sep = verifyLines.length > 0 ? 1 : 0;
    if (
      verifyLines.length >= THIN_MANIFEST_VERIFICATION_MAX_LINES ||
      verifyChars + sep + compact.length > THIN_MANIFEST_VERIFICATION_MAX_CHARS
    ) {
      break;
    }
    verifyLines.push(compact);
    verifyChars += sep + compact.length;
  }
  if (verifyLines.length > 0) {
    sections.push(`[Verification Highlights]\n${verifyLines.join("\n")}`);
  }

  if (reportPath) {
    sections.push(
      `Read specific line ranges from \`${reportPath}\` when full details are needed.`,
    );
  }

  return {
    summary: sections.join("\n\n"),
    ...(reportPath ? { reportPath } : {}),
    verdict,
    hasBlockingItems,
    blockingCount,
    fullChars: normalized.length,
  };
}

/**
 * Lightweight, atomic, self-pruning persistent outbox for subagent-to-coordinator
 * deliveries and parallel-batch buffers. Ensures plugin reloads and transient
 * daemon send failures never drop or duplicate subagent completion reports.
 */
export class DeliveryOutboxStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private deliveredIds: string[] = [];
  private deliveredSet = new Set<string>();
  private pendingDeliveries = new Map<string, PendingDeliveryRecord>();
  private bufferedBatches = new Map<string, BufferedBatchState>();
  private lastSeenRosters = new Map<string, StoredRosterSnapshot>();
  private turnFences = new Map<string, PersistedTurnFence>();
  private deferredTurns = new Map<string, DeferredTurnRecord>();
  private interactiveRequests = new Map<string, TrackedInteractiveRequest>();
  private pendingApprovals = new Map<string, TrackedApprovalRequest>();

  constructor(options?: { configDir?: string; now?: () => number }) {
    this.filePath = resolveOutboxPath(options?.configDir);
    this.now = options?.now ?? (() => Date.now());
    this.load();
  }

  private load(): void {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<OutboxFileSchema>;
      if (!parsed || typeof parsed !== "object") return;
      const nowMs = this.now();

      if (Array.isArray(parsed.deliveredIds)) {
        for (const id of parsed.deliveredIds) {
          if (typeof id === "string" && id && !this.deliveredSet.has(id)) {
            this.deliveredIds.push(id);
            this.deliveredSet.add(id);
          }
        }
        while (this.deliveredIds.length > MAX_DELIVERED_IDS) {
          const old = this.deliveredIds.shift();
          if (old) this.deliveredSet.delete(old);
        }
      }

      if (Array.isArray(parsed.pendingDeliveries)) {
        for (const rec of parsed.pendingDeliveries) {
          if (
            !rec ||
            typeof rec.deliveryId !== "string" ||
            typeof rec.targetCoordinatorId !== "string" ||
            typeof rec.prompt !== "string"
          ) {
            continue;
          }
          const createdMs = Date.parse(rec.createdAt ?? "");
          if (
            Number.isFinite(createdMs) &&
            nowMs - createdMs > MAX_PENDING_AGE_MS
          ) {
            continue;
          }
          if (!this.deliveredSet.has(rec.deliveryId)) {
            if (rec.deliveryContext?.members) {
              rec.deliveryContext = {
                ...rec.deliveryContext,
                members: rec.deliveryContext.members.map((m) => ({
                  ...m,
                  turnEpoch:
                    typeof m.turnEpoch === "number" &&
                    Number.isFinite(m.turnEpoch)
                      ? m.turnEpoch
                      : 0,
                })),
              };
            }
            this.pendingDeliveries.set(rec.deliveryId, rec);
          }
        }
      }

      if (
        parsed.bufferedBatches &&
        typeof parsed.bufferedBatches === "object"
      ) {
        for (const [key, batch] of Object.entries(parsed.bufferedBatches)) {
          if (!batch || !Array.isArray(batch.items) || batch.items.length === 0)
            continue;
          const createdMs = Date.parse(batch.createdAt ?? "");
          if (
            Number.isFinite(createdMs) &&
            nowMs - createdMs > MAX_PENDING_AGE_MS
          ) {
            continue;
          }
          this.bufferedBatches.set(key, {
            ...batch,
            items: batch.items.map((item) => ({
              ...item,
              turnEpoch:
                typeof item.turnEpoch === "number" &&
                Number.isFinite(item.turnEpoch)
                  ? item.turnEpoch
                  : 0,
            })),
          });
        }
      }

      if (
        parsed.lastSeenRosters &&
        typeof parsed.lastSeenRosters === "object"
      ) {
        for (const [coordId, snap] of Object.entries(parsed.lastSeenRosters)) {
          if (
            !coordId ||
            !snap ||
            typeof snap.hash !== "string" ||
            typeof snap.teamName !== "string" ||
            !snap.roles ||
            typeof snap.roles.developer !== "string" ||
            typeof snap.roles.devops !== "string" ||
            typeof snap.roles.expert !== "string" ||
            !Array.isArray(snap.roles.planReviewers) ||
            !Array.isArray(snap.roles.codeReviewers)
          ) {
            continue;
          }
          const updatedMs = Date.parse(snap.updatedAt ?? "");
          if (
            Number.isFinite(updatedMs) &&
            nowMs - updatedMs > MAX_REPORT_AGE_MS
          ) {
            continue;
          }
          this.lastSeenRosters.set(coordId, snap);
        }
        while (this.lastSeenRosters.size > MAX_LAST_SEEN_ROSTERS) {
          const oldest = this.lastSeenRosters.keys().next().value;
          if (oldest) this.lastSeenRosters.delete(oldest);
        }
      }

      if (parsed.turnFences && typeof parsed.turnFences === "object") {
        for (const [agentId, fence] of Object.entries(parsed.turnFences)) {
          if (
            !agentId ||
            !fence ||
            typeof fence.epoch !== "number" ||
            !Number.isFinite(fence.epoch)
          ) {
            continue;
          }
          const updatedMs = Date.parse(fence.updatedAt ?? "");
          if (
            Number.isFinite(updatedMs) &&
            nowMs - updatedMs > MAX_REPORT_AGE_MS
          ) {
            continue;
          }
          const turnEpochs: Record<string, number> = {};
          if (fence.turnEpochs && typeof fence.turnEpochs === "object") {
            for (const [tid, ep] of Object.entries(fence.turnEpochs)) {
              if (tid && typeof ep === "number" && Number.isFinite(ep)) {
                turnEpochs[tid] = ep;
              }
            }
          }
          this.turnFences.set(agentId, {
            epoch: fence.epoch,
            latestTurnId:
              typeof fence.latestTurnId === "string"
                ? fence.latestTurnId
                : null,
            ...(Object.keys(turnEpochs).length > 0 ? { turnEpochs } : {}),
            ...(typeof fence.invalidatedEpoch === "number" &&
            Number.isFinite(fence.invalidatedEpoch)
              ? { invalidatedEpoch: fence.invalidatedEpoch }
              : {}),
            updatedAt:
              typeof fence.updatedAt === "string"
                ? fence.updatedAt
                : new Date(nowMs).toISOString(),
          });
        }
      }

      if (parsed.deferredTurns && typeof parsed.deferredTurns === "object") {
        for (const [agentId, deferred] of Object.entries(
          parsed.deferredTurns,
        )) {
          if (
            !agentId ||
            !deferred ||
            typeof deferred.childAgentId !== "string" ||
            typeof deferred.parentId !== "string" ||
            typeof deferred.treeKey !== "string" ||
            !deferred.item ||
            typeof deferred.item.deliveryItemKey !== "string"
          ) {
            continue;
          }
          const deferredMs = Date.parse(deferred.deferredAt ?? "");
          if (
            Number.isFinite(deferredMs) &&
            nowMs - deferredMs > MAX_PENDING_AGE_MS
          ) {
            continue;
          }
          if (this.deliveredSet.has(deferred.item.deliveryItemKey)) {
            continue;
          }
          const turnEpoch =
            typeof deferred.turnEpoch === "number" &&
            Number.isFinite(deferred.turnEpoch)
              ? deferred.turnEpoch
              : 0;
          this.deferredTurns.set(agentId, {
            ...deferred,
            turnEpoch,
            turnId:
              typeof deferred.turnId === "string" ? deferred.turnId : null,
            item: { ...deferred.item, turnEpoch },
            pendingRequestIds: Array.isArray(deferred.pendingRequestIds)
              ? deferred.pendingRequestIds.filter(
                  (id): id is string => typeof id === "string" && Boolean(id),
                )
              : [],
          });
        }
      }

      if (
        parsed.interactiveRequests &&
        typeof parsed.interactiveRequests === "object"
      ) {
        for (const [key, req] of Object.entries(parsed.interactiveRequests)) {
          if (
            !key ||
            !req ||
            typeof req.requestId !== "string" ||
            typeof req.agentId !== "string" ||
            (req.kind !== "question" && req.kind !== "plan")
          ) {
            continue;
          }
          const createdMs = Date.parse(req.createdAt ?? "");
          if (
            Number.isFinite(createdMs) &&
            nowMs - createdMs > MAX_PENDING_AGE_MS
          ) {
            continue;
          }
          this.interactiveRequests.set(key, {
            requestId: req.requestId,
            agentId: req.agentId,
            kind: req.kind,
            boundEpoch:
              typeof req.boundEpoch === "number" &&
              Number.isFinite(req.boundEpoch)
                ? req.boundEpoch
                : 0,
            createdAt:
              typeof req.createdAt === "string"
                ? req.createdAt
                : new Date(nowMs).toISOString(),
            ...(typeof req.notifiedCoordinatorId === "string" &&
            req.notifiedCoordinatorId.trim()
              ? { notifiedCoordinatorId: req.notifiedCoordinatorId.trim() }
              : {}),
            ...(typeof req.notifiedAt === "string" && req.notifiedAt.trim()
              ? { notifiedAt: req.notifiedAt.trim() }
              : {}),
          });
        }
        while (
          this.interactiveRequests.size > MAX_TRACKED_INTERACTIVE_REQUESTS
        ) {
          const oldest = this.interactiveRequests.keys().next().value;
          if (oldest) this.interactiveRequests.delete(oldest);
        }
      }

      if (
        parsed.pendingApprovals &&
        typeof parsed.pendingApprovals === "object"
      ) {
        for (const [key, req] of Object.entries(parsed.pendingApprovals)) {
          if (
            !key ||
            !req ||
            typeof req.requestId !== "string" ||
            typeof req.agentId !== "string" ||
            (req.kind !== "tool" &&
              req.kind !== "other" &&
              req.kind !== "plan" &&
              req.kind !== "mode")
          ) {
            continue;
          }
          const createdMs = Date.parse(req.createdAt ?? "");
          if (
            Number.isFinite(createdMs) &&
            nowMs - createdMs > MAX_PENDING_AGE_MS
          ) {
            continue;
          }
          this.pendingApprovals.set(key, {
            requestId: req.requestId,
            agentId: req.agentId,
            kind: req.kind,
            ...(typeof req.toolName === "string" && req.toolName.trim()
              ? { toolName: req.toolName.trim() }
              : {}),
            ...(typeof req.description === "string" && req.description.trim()
              ? { description: req.description.trim() }
              : {}),
            ...(typeof req.inputSummary === "string" && req.inputSummary.trim()
              ? { inputSummary: req.inputSummary.trim() }
              : {}),
            createdAt:
              typeof req.createdAt === "string"
                ? req.createdAt
                : new Date(nowMs).toISOString(),
            ...(typeof req.notifiedCoordinatorId === "string" &&
            req.notifiedCoordinatorId.trim()
              ? { notifiedCoordinatorId: req.notifiedCoordinatorId.trim() }
              : {}),
            ...(typeof req.notifiedAt === "string" && req.notifiedAt.trim()
              ? { notifiedAt: req.notifiedAt.trim() }
              : {}),
          });
        }
        while (this.pendingApprovals.size > MAX_TRACKED_INTERACTIVE_REQUESTS) {
          const oldest = this.pendingApprovals.keys().next().value;
          if (oldest) this.pendingApprovals.delete(oldest);
        }
      }
      this.pruneTurnFences();
    } catch {
      // Fresh outbox
    }
  }

  private collectPinnedFenceAgentIds(): Set<string> {
    const pinned = new Set<string>();
    for (const agentId of this.deferredTurns.keys()) {
      pinned.add(agentId);
    }
    for (const batch of this.bufferedBatches.values()) {
      for (const item of batch.items) {
        pinned.add(item.childAgentId);
      }
    }
    for (const rec of this.pendingDeliveries.values()) {
      if (rec.deliveryContext?.members) {
        for (const m of rec.deliveryContext.members) {
          pinned.add(m.childAgentId);
        }
      }
    }
    for (const req of this.interactiveRequests.values()) {
      pinned.add(req.agentId);
    }
    return pinned;
  }

  private pruneTurnFences(): void {
    if (this.turnFences.size <= MAX_TURN_FENCES) return;
    const pinned = this.collectPinnedFenceAgentIds();
    const candidates = [...this.turnFences.entries()]
      .filter(([agentId]) => !pinned.has(agentId))
      .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
    for (const [agentId] of candidates) {
      if (this.turnFences.size <= MAX_TURN_FENCES) break;
      this.turnFences.delete(agentId);
    }
  }

  private persist(): void {
    try {
      const dir = path.dirname(this.filePath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const payload: OutboxFileSchema = {
        version: 1,
        deliveredIds: this.deliveredIds,
        pendingDeliveries: [...this.pendingDeliveries.values()],
        bufferedBatches: Object.fromEntries(this.bufferedBatches.entries()),
        ...(this.lastSeenRosters.size > 0
          ? {
              lastSeenRosters: Object.fromEntries(
                this.lastSeenRosters.entries(),
              ),
            }
          : {}),
        ...(this.turnFences.size > 0
          ? {
              turnFences: Object.fromEntries(this.turnFences.entries()),
            }
          : {}),
        ...(this.deferredTurns.size > 0
          ? {
              deferredTurns: Object.fromEntries(this.deferredTurns.entries()),
            }
          : {}),
        ...(this.interactiveRequests.size > 0
          ? {
              interactiveRequests: Object.fromEntries(
                this.interactiveRequests.entries(),
              ),
            }
          : {}),
        ...(this.pendingApprovals.size > 0
          ? {
              pendingApprovals: Object.fromEntries(
                this.pendingApprovals.entries(),
              ),
            }
          : {}),
      };
      const tmp = `${this.filePath}.${process.pid}.${this.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, this.filePath);
    } catch {
      // Never crash daemon hook on disk write failure; in-memory state remains intact
    }
  }

  hasDelivered(id: string): boolean {
    return this.deliveredSet.has(id);
  }

  markDelivered(ids: string | string[]): void {
    const list = Array.isArray(ids) ? ids : [ids];
    let changed = false;
    for (const id of list) {
      if (!id) continue;
      if (this.pendingDeliveries.delete(id)) changed = true;
      if (!this.deliveredSet.has(id)) {
        this.deliveredIds.push(id);
        this.deliveredSet.add(id);
        changed = true;
      }
    }
    while (this.deliveredIds.length > MAX_DELIVERED_IDS) {
      const old = this.deliveredIds.shift();
      if (old) this.deliveredSet.delete(old);
      changed = true;
    }
    if (changed) this.persist();
  }

  upsertPendingDelivery(record: PendingDeliveryRecord): void {
    this.pendingDeliveries.set(record.deliveryId, record);
    this.persist();
  }

  recordDeliveryFailure(deliveryId: string, errorMessage: string): void {
    const existing = this.pendingDeliveries.get(deliveryId);
    if (!existing) return;
    existing.attempts += 1;
    existing.lastAttemptAt = new Date(this.now()).toISOString();
    existing.lastError = errorMessage.slice(0, 300);
    this.persist();
  }

  removePendingDelivery(deliveryId: string): void {
    if (this.pendingDeliveries.delete(deliveryId)) {
      this.persist();
    }
  }

  listPendingDeliveries(): PendingDeliveryRecord[] {
    return [...this.pendingDeliveries.values()];
  }

  addBufferedItem(
    batchMeta: Omit<BufferedBatchState, "items" | "createdAt">,
    item: BufferedBatchResult,
  ): BufferedBatchState {
    let batch = this.bufferedBatches.get(batchMeta.batchKey);
    if (!batch) {
      batch = {
        ...batchMeta,
        createdAt: new Date(this.now()).toISOString(),
        items: [],
      };
      this.bufferedBatches.set(batchMeta.batchKey, batch);
    }
    const existingIdx = batch.items.findIndex(
      (i) => i.childAgentId === item.childAgentId,
    );
    if (existingIdx >= 0) {
      if (batch.items[existingIdx].turnEpoch > item.turnEpoch) {
        // Never overwrite a newer epoch with a stale turn result.
        return batch;
      }
      batch.items[existingIdx] = item;
    } else {
      batch.items.push(item);
    }
    this.persist();
    return batch;
  }

  getBufferedBatch(batchKey: string): BufferedBatchState | undefined {
    return this.bufferedBatches.get(batchKey);
  }

  listBufferedBatches(): BufferedBatchState[] {
    return [...this.bufferedBatches.values()];
  }

  listBufferedBatchesForTree(treeKey: string): BufferedBatchState[] {
    return [...this.bufferedBatches.values()].filter(
      (b) => b.treeKey === treeKey,
    );
  }

  takeBufferedBatch(batchKey: string): BufferedBatchState | undefined {
    const batch = this.bufferedBatches.get(batchKey);
    if (!batch) return undefined;
    this.bufferedBatches.delete(batchKey);
    this.persist();
    return batch;
  }

  replaceBufferedBatchItems(
    batchKey: string,
    items: BufferedBatchResult[],
  ): BufferedBatchState | undefined {
    const batch = this.bufferedBatches.get(batchKey);
    if (!batch) return undefined;
    if (items.length === 0) {
      this.bufferedBatches.delete(batchKey);
      this.persist();
      return undefined;
    }
    batch.items = [...items];
    this.persist();
    return batch;
  }

  // -------------------------------------------------------------------------
  // Monotonic TurnFence, Tracked Interactive Requests & Deferred Turns
  // -------------------------------------------------------------------------

  private trimTurnEpochs(
    turnEpochs: Record<string, number>,
  ): Record<string, number> {
    const entries = Object.entries(turnEpochs);
    if (entries.length <= MAX_TURN_EPOCH_HISTORY) return turnEpochs;
    entries.sort((a, b) => b[1] - a[1]);
    return Object.fromEntries(entries.slice(0, MAX_TURN_EPOCH_HISTORY));
  }

  getTurnFence(agentId: string): PersistedTurnFence | undefined {
    return this.turnFences.get(agentId);
  }

  getTurnEpoch(agentId: string): number {
    return this.turnFences.get(agentId)?.epoch ?? 0;
  }

  recordTurnStarted(
    agentId: string,
    turnId?: string | null,
  ): PersistedTurnFence {
    const nowIso = new Date(this.now()).toISOString();
    const prev = this.turnFences.get(agentId);
    const trimmedTurnId =
      typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
    const prevEpochs = { ...(prev?.turnEpochs ?? {}) };

    // Avoid double-bumping if observeActiveTurn already created this exact turnId's epoch.
    const alreadyCurrentTurn = Boolean(
      trimmedTurnId &&
      prev &&
      prev.latestTurnId === trimmedTurnId &&
      prevEpochs[trimmedTurnId] === prev.epoch,
    );
    const nextEpoch = alreadyCurrentTurn ? prev!.epoch : (prev?.epoch ?? 0) + 1;
    if (trimmedTurnId) {
      prevEpochs[trimmedTurnId] = nextEpoch;
    }
    const trimmedEpochs = this.trimTurnEpochs(prevEpochs);
    const nextFence: PersistedTurnFence = {
      epoch: nextEpoch,
      latestTurnId: trimmedTurnId ?? prev?.latestTurnId ?? null,
      ...(Object.keys(trimmedEpochs).length > 0
        ? { turnEpochs: trimmedEpochs }
        : {}),
      ...(prev?.invalidatedEpoch !== undefined
        ? { invalidatedEpoch: prev.invalidatedEpoch }
        : {}),
      updatedAt: nowIso,
    };
    this.turnFences.delete(agentId);
    this.turnFences.set(agentId, nextFence);
    this.pruneTurnFences();
    this.persist();
    return nextFence;
  }

  observeActiveTurn(
    agentId: string,
    turnId?: string | null,
  ): PersistedTurnFence | undefined {
    const trimmedTurnId =
      typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
    if (!trimmedTurnId) return this.turnFences.get(agentId);
    const prev = this.turnFences.get(agentId);
    if (
      prev &&
      (prev.latestTurnId === trimmedTurnId ||
        prev.turnEpochs?.[trimmedTurnId] !== undefined)
    ) {
      return prev;
    }
    return this.recordTurnStarted(agentId, trimmedTurnId);
  }

  resolveTurnEpochForEndedTurn(
    agentId: string,
    turnId?: string | null,
  ): number {
    const fence = this.turnFences.get(agentId);
    if (!fence) return 0;
    const trimmedTurnId =
      typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
    if (trimmedTurnId && fence.turnEpochs?.[trimmedTurnId] !== undefined) {
      return fence.turnEpochs[trimmedTurnId];
    }
    return fence.epoch;
  }

  markTurnEpochInvalidated(agentId: string, maxEpoch: number): void {
    const nowIso = new Date(this.now()).toISOString();
    const prev = this.turnFences.get(agentId);
    const nextInvalidated = Math.max(prev?.invalidatedEpoch ?? 0, maxEpoch);
    const nextFence: PersistedTurnFence = {
      epoch: Math.max(prev?.epoch ?? 0, maxEpoch),
      latestTurnId: prev?.latestTurnId ?? null,
      ...(prev?.turnEpochs ? { turnEpochs: { ...prev.turnEpochs } } : {}),
      invalidatedEpoch: nextInvalidated,
      updatedAt: nowIso,
    };
    this.turnFences.delete(agentId);
    this.turnFences.set(agentId, nextFence);
    this.pruneTurnFences();
    this.persist();
  }

  isTurnEpochSuperseded(
    agentId: string,
    turnEpoch: number,
    turnId?: string | null,
  ): boolean {
    const fence = this.turnFences.get(agentId);
    if (!fence) return false;
    if (
      fence.invalidatedEpoch !== undefined &&
      turnEpoch <= fence.invalidatedEpoch
    ) {
      return true;
    }
    if (fence.epoch > turnEpoch) {
      return true;
    }
    const trimmedTurnId =
      typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
    if (
      trimmedTurnId &&
      fence.latestTurnId &&
      fence.latestTurnId !== trimmedTurnId
    ) {
      return true;
    }
    return false;
  }

  deleteTurnFence(agentId: string): void {
    if (this.turnFences.delete(agentId)) {
      this.persist();
    }
  }

  private interactiveRequestKey(agentId: string, requestId: string): string {
    return `${agentId}:${requestId}`;
  }

  trackInteractiveRequest(options: {
    agentId: string;
    requestId: string;
    kind: "question" | "plan";
    boundEpoch?: number;
  }): TrackedInteractiveRequest {
    const key = this.interactiveRequestKey(options.agentId, options.requestId);
    const existing = this.interactiveRequests.get(key);
    if (existing) return existing;
    const rec: TrackedInteractiveRequest = {
      requestId: options.requestId,
      agentId: options.agentId,
      kind: options.kind,
      boundEpoch: options.boundEpoch ?? this.getTurnEpoch(options.agentId),
      createdAt: new Date(this.now()).toISOString(),
    };
    this.interactiveRequests.set(key, rec);
    while (this.interactiveRequests.size > MAX_TRACKED_INTERACTIVE_REQUESTS) {
      const oldest = this.interactiveRequests.keys().next().value;
      if (oldest) this.interactiveRequests.delete(oldest);
    }
    this.persist();
    return rec;
  }

  getInteractiveRequest(
    agentId: string,
    requestId: string,
  ): TrackedInteractiveRequest | undefined {
    return this.interactiveRequests.get(
      this.interactiveRequestKey(agentId, requestId),
    );
  }

  removeInteractiveRequest(
    agentId: string,
    requestId: string,
  ): TrackedInteractiveRequest | undefined {
    const key = this.interactiveRequestKey(agentId, requestId);
    const existing = this.interactiveRequests.get(key);
    if (!existing) return undefined;
    this.interactiveRequests.delete(key);
    this.persist();
    return existing;
  }

  hasTrackedInteractiveRequest(agentId: string): boolean {
    for (const req of this.interactiveRequests.values()) {
      if (req.agentId === agentId) return true;
    }
    return false;
  }

  listInteractiveRequests(): TrackedInteractiveRequest[] {
    return [...this.interactiveRequests.values()];
  }

  listInteractiveRequestsForAgent(
    agentId: string,
  ): TrackedInteractiveRequest[] {
    const out: TrackedInteractiveRequest[] = [];
    for (const req of this.interactiveRequests.values()) {
      if (req.agentId === agentId) out.push(req);
    }
    return out;
  }

  markInteractiveRequestNotified(options: {
    agentId: string;
    requestId: string;
    coordinatorId: string;
    kind?: "question" | "plan";
    boundEpoch?: number;
  }): TrackedInteractiveRequest {
    const agentId = options.agentId.trim();
    const requestId = options.requestId.trim();
    const coordinatorId = options.coordinatorId.trim();
    const key = this.interactiveRequestKey(agentId, requestId);
    const nowIso = new Date(this.now()).toISOString();
    const existing = this.interactiveRequests.get(key);
    const next: TrackedInteractiveRequest = existing
      ? {
          ...existing,
          notifiedCoordinatorId: coordinatorId,
          notifiedAt: nowIso,
        }
      : {
          requestId,
          agentId,
          kind: options.kind ?? "question",
          boundEpoch: options.boundEpoch ?? this.getTurnEpoch(agentId),
          createdAt: nowIso,
          notifiedCoordinatorId: coordinatorId,
          notifiedAt: nowIso,
        };
    this.interactiveRequests.set(key, next);
    while (this.interactiveRequests.size > MAX_TRACKED_INTERACTIVE_REQUESTS) {
      const oldest = this.interactiveRequests.keys().next().value;
      if (oldest) this.interactiveRequests.delete(oldest);
    }
    this.persist();
    return next;
  }

  isInteractiveRequestNotified(
    agentId: string,
    requestId: string,
    coordinatorId: string,
  ): boolean {
    const rec = this.getInteractiveRequest(agentId.trim(), requestId.trim());
    return Boolean(
      rec &&
      rec.notifiedCoordinatorId &&
      rec.notifiedCoordinatorId === coordinatorId.trim(),
    );
  }

  clearInteractiveRequestsForAgent(agentId: string): void {
    let changed = false;
    for (const [key, req] of [...this.interactiveRequests.entries()]) {
      if (req.agentId === agentId) {
        this.interactiveRequests.delete(key);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  trackPendingApproval(options: {
    agentId: string;
    requestId: string;
    kind: "tool" | "other" | "plan" | "mode";
    toolName?: string | null;
    description?: string | null;
    inputSummary?: string | null;
  }): TrackedApprovalRequest {
    const agentId = options.agentId.trim();
    const requestId = options.requestId.trim();
    const key = this.interactiveRequestKey(agentId, requestId);
    const existing = this.pendingApprovals.get(key);
    const next: TrackedApprovalRequest = {
      requestId,
      agentId,
      kind: options.kind,
      ...(options.toolName?.trim()
        ? { toolName: options.toolName.trim() }
        : existing?.toolName
          ? { toolName: existing.toolName }
          : {}),
      ...(options.description?.trim()
        ? { description: options.description.trim() }
        : existing?.description
          ? { description: existing.description }
          : {}),
      ...(options.inputSummary?.trim()
        ? { inputSummary: options.inputSummary.trim() }
        : existing?.inputSummary
          ? { inputSummary: existing.inputSummary }
          : {}),
      createdAt: existing?.createdAt ?? new Date(this.now()).toISOString(),
      ...(existing?.notifiedCoordinatorId
        ? { notifiedCoordinatorId: existing.notifiedCoordinatorId }
        : {}),
      ...(existing?.notifiedAt ? { notifiedAt: existing.notifiedAt } : {}),
    };
    this.pendingApprovals.set(key, next);
    while (this.pendingApprovals.size > MAX_TRACKED_INTERACTIVE_REQUESTS) {
      const oldest = this.pendingApprovals.keys().next().value;
      if (oldest) this.pendingApprovals.delete(oldest);
    }
    this.persist();
    return next;
  }

  getPendingApproval(
    agentId: string,
    requestId: string,
  ): TrackedApprovalRequest | undefined {
    return this.pendingApprovals.get(
      this.interactiveRequestKey(agentId.trim(), requestId.trim()),
    );
  }

  listPendingApprovals(): TrackedApprovalRequest[] {
    return [...this.pendingApprovals.values()];
  }

  markPendingApprovalNotified(options: {
    agentId: string;
    requestId: string;
    coordinatorId: string;
    kind?: "tool" | "other" | "plan" | "mode";
    toolName?: string | null;
    description?: string | null;
    inputSummary?: string | null;
  }): TrackedApprovalRequest {
    const agentId = options.agentId.trim();
    const requestId = options.requestId.trim();
    const coordinatorId = options.coordinatorId.trim();
    const key = this.interactiveRequestKey(agentId, requestId);
    const nowIso = new Date(this.now()).toISOString();
    const existing = this.pendingApprovals.get(key);
    const next: TrackedApprovalRequest = {
      requestId,
      agentId,
      kind: existing?.kind ?? options.kind ?? "tool",
      ...(existing?.toolName || options.toolName?.trim()
        ? { toolName: existing?.toolName ?? options.toolName!.trim() }
        : {}),
      ...(existing?.description || options.description?.trim()
        ? { description: existing?.description ?? options.description!.trim() }
        : {}),
      ...(existing?.inputSummary || options.inputSummary?.trim()
        ? {
            inputSummary:
              existing?.inputSummary ?? options.inputSummary!.trim(),
          }
        : {}),
      createdAt: existing?.createdAt ?? nowIso,
      notifiedCoordinatorId: coordinatorId,
      notifiedAt: nowIso,
    };
    this.pendingApprovals.set(key, next);
    while (this.pendingApprovals.size > MAX_TRACKED_INTERACTIVE_REQUESTS) {
      const oldest = this.pendingApprovals.keys().next().value;
      if (oldest) this.pendingApprovals.delete(oldest);
    }
    this.persist();
    return next;
  }

  isPendingApprovalNotified(
    agentId: string,
    requestId: string,
    coordinatorId: string,
  ): boolean {
    const rec = this.getPendingApproval(agentId, requestId);
    return Boolean(
      rec &&
      rec.notifiedCoordinatorId &&
      rec.notifiedCoordinatorId === coordinatorId.trim(),
    );
  }

  removePendingApproval(
    agentId: string,
    requestId: string,
  ): TrackedApprovalRequest | undefined {
    const key = this.interactiveRequestKey(agentId.trim(), requestId.trim());
    const existing = this.pendingApprovals.get(key);
    if (!existing) return undefined;
    this.pendingApprovals.delete(key);
    this.persist();
    return existing;
  }

  clearPendingApprovalsForAgent(agentId: string): void {
    let changed = false;
    for (const [key, req] of [...this.pendingApprovals.entries()]) {
      if (req.agentId === agentId) {
        this.pendingApprovals.delete(key);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  getDeferredTurn(childAgentId: string): DeferredTurnRecord | undefined {
    return this.deferredTurns.get(childAgentId);
  }

  listDeferredTurns(): DeferredTurnRecord[] {
    return [...this.deferredTurns.values()];
  }

  upsertDeferredTurn(record: DeferredTurnRecord): boolean {
    if (
      this.isTurnEpochSuperseded(
        record.childAgentId,
        record.turnEpoch,
        record.turnId,
      )
    ) {
      return false;
    }
    const existing = this.deferredTurns.get(record.childAgentId);
    if (existing && existing.turnEpoch > record.turnEpoch) {
      return false;
    }
    const mergedRequestIds =
      existing && existing.item.deliveryItemKey === record.item.deliveryItemKey
        ? [
            ...new Set([
              ...existing.pendingRequestIds,
              ...record.pendingRequestIds,
            ]),
          ]
        : [...new Set(record.pendingRequestIds)];
    this.deferredTurns.set(record.childAgentId, {
      ...record,
      pendingRequestIds: mergedRequestIds,
    });
    this.persist();
    return true;
  }

  takeDeferredTurn(childAgentId: string): DeferredTurnRecord | undefined {
    const existing = this.deferredTurns.get(childAgentId);
    if (!existing) return undefined;
    this.deferredTurns.delete(childAgentId);
    this.persist();
    return existing;
  }

  removeDeferredRequestId(
    childAgentId: string,
    requestId: string,
  ): DeferredTurnRecord | undefined {
    const existing = this.deferredTurns.get(childAgentId);
    if (!existing) return undefined;
    const filtered = existing.pendingRequestIds.filter(
      (id) => id !== requestId,
    );
    if (filtered.length !== existing.pendingRequestIds.length) {
      existing.pendingRequestIds = filtered;
      this.persist();
    }
    return existing;
  }

  deleteDeferredTurn(childAgentId: string): void {
    if (this.deferredTurns.delete(childAgentId)) {
      this.persist();
    }
  }

  demoteBufferedItemToDeferredTurn(options: {
    batchKey: string;
    item: BufferedBatchResult;
    pendingRequestIds: string[];
    isPluginDispatched?: boolean;
  }): DeferredTurnRecord | null {
    const batch = this.bufferedBatches.get(options.batchKey);
    if (!batch) return null;
    const nextItems = batch.items.filter(
      (i) => i.deliveryItemKey !== options.item.deliveryItemKey,
    );
    if (nextItems.length === 0) {
      this.bufferedBatches.delete(options.batchKey);
    } else {
      batch.items = nextItems;
    }
    const deferred: DeferredTurnRecord = {
      childAgentId: options.item.childAgentId,
      parentId: batch.parentId,
      treeKey: batch.treeKey,
      batchKey: options.batchKey,
      ...(batch.groupId ? { groupId: batch.groupId } : {}),
      isPluginDispatched: options.isPluginDispatched ?? true,
      turnEpoch: options.item.turnEpoch,
      turnId: options.item.turnId ?? null,
      item: options.item,
      pendingRequestIds: [...new Set(options.pendingRequestIds)],
      deferredAt: new Date(this.now()).toISOString(),
    };
    const stored = this.upsertDeferredTurn(deferred);
    if (!stored) {
      this.persist();
      return null;
    }
    return this.deferredTurns.get(options.item.childAgentId) ?? deferred;
  }

  demotePendingMemberToDeferredTurn(options: {
    ctx: PendingDeliveryContext;
    treeKey: string;
    member: PendingDeliveryMemberEntry;
    pendingRequestIds: string[];
  }): DeferredTurnRecord | null {
    const { ctx, treeKey, member, pendingRequestIds } = options;
    const item: BufferedBatchResult = {
      deliveryItemKey: member.deliveryItemKey,
      childAgentId: member.childAgentId,
      role: member.role,
      title: member.title,
      outcomeKind: member.outcomeKind,
      summary: member.summary,
      ...(member.reportPath ? { reportPath: member.reportPath } : {}),
      verdict: member.verdict ?? null,
      hasBlockingItems: Boolean(member.hasBlockingItems),
      ...(typeof member.blockingCount === "number"
        ? { blockingCount: member.blockingCount }
        : {}),
      ...(member.extraHint ? { extraHint: member.extraHint } : {}),
      turnEpoch: member.turnEpoch,
      ...(member.turnId !== undefined ? { turnId: member.turnId } : {}),
      completedAt: new Date(this.now()).toISOString(),
    };
    const deferred: DeferredTurnRecord = {
      childAgentId: member.childAgentId,
      parentId: ctx.parentId,
      treeKey,
      batchKey: ctx.batchKey ?? null,
      ...(ctx.groupId ? { groupId: ctx.groupId } : {}),
      isPluginDispatched: ctx.isPluginDispatched ?? true,
      turnEpoch: member.turnEpoch,
      turnId: member.turnId ?? null,
      item,
      pendingRequestIds: [...new Set(pendingRequestIds)],
      deferredAt: new Date(this.now()).toISOString(),
    };
    const stored = this.upsertDeferredTurn(deferred);
    return stored
      ? (this.deferredTurns.get(member.childAgentId) ?? deferred)
      : null;
  }

  /**
   * Epoch-scoped eviction (Invariant A-1): removes ONLY turns whose `turnEpoch
   * <= maxEpoch` across `deferredTurns`, `bufferedBatches`, and
   * `pendingDeliveries`, guaranteeing newer turns (`turnEpoch > maxEpoch`) are
   * never destroyed by late stale events.
   */
  evictSubagentTurnsUpToEpoch(
    childAgentId: string,
    maxEpoch: number,
  ): {
    affectedBatches: Array<{
      batchKey: string;
      treeKey: string;
      emptied: boolean;
    }>;
    removedDeliveryIds: string[];
    modifiedDeliveryIds: string[];
    clearedDeferred: boolean;
  } {
    const affectedBatches: Array<{
      batchKey: string;
      treeKey: string;
      emptied: boolean;
    }> = [];
    const removedDeliveryIds: string[] = [];
    const modifiedDeliveryIds: string[] = [];
    let clearedDeferred = false;
    let changed = false;

    const deferred = this.deferredTurns.get(childAgentId);
    if (deferred && deferred.turnEpoch <= maxEpoch) {
      this.deferredTurns.delete(childAgentId);
      clearedDeferred = true;
      changed = true;
    }

    for (const [batchKey, batch] of [...this.bufferedBatches.entries()]) {
      const filtered = batch.items.filter(
        (item) =>
          item.childAgentId !== childAgentId || item.turnEpoch > maxEpoch,
      );
      if (filtered.length === batch.items.length) continue;
      changed = true;
      if (filtered.length === 0) {
        this.bufferedBatches.delete(batchKey);
        affectedBatches.push({
          batchKey,
          treeKey: batch.treeKey,
          emptied: true,
        });
      } else {
        batch.items = filtered;
        affectedBatches.push({
          batchKey,
          treeKey: batch.treeKey,
          emptied: false,
        });
      }
    }

    for (const [deliveryId, rec] of [...this.pendingDeliveries.entries()]) {
      const ctx = rec.deliveryContext;
      if (!ctx || ctx.members.length === 0) continue;
      const remaining = ctx.members.filter(
        (m) => m.childAgentId !== childAgentId || m.turnEpoch > maxEpoch,
      );
      if (remaining.length === ctx.members.length) continue;
      changed = true;
      if (remaining.length === 0) {
        this.pendingDeliveries.delete(deliveryId);
        removedDeliveryIds.push(deliveryId);
      } else {
        rec.deliveryContext = {
          ...ctx,
          members: remaining,
          needsPromptRebuild: true,
        };
        rec.itemDeliveryKeys = remaining.map((m) => m.deliveryItemKey);
        rec.sourceAgentId =
          remaining.length === 1 ? remaining[0].childAgentId : undefined;
        modifiedDeliveryIds.push(deliveryId);
      }
    }

    if (changed) this.persist();
    return {
      affectedBatches,
      removedDeliveryIds,
      modifiedDeliveryIds,
      clearedDeferred,
    };
  }

  hasSubagentQueuedOrBuffered(childAgentId: string): boolean {
    for (const batch of this.bufferedBatches.values()) {
      if (batch.items.some((i) => i.childAgentId === childAgentId)) {
        return true;
      }
    }
    for (const rec of this.pendingDeliveries.values()) {
      if (
        rec.deliveryContext?.members?.some(
          (m) => m.childAgentId === childAgentId,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  getLastSeenRoster(coordinatorId: string): StoredRosterSnapshot | undefined {
    return this.lastSeenRosters.get(coordinatorId);
  }

  setLastSeenRoster(
    coordinatorId: string,
    snapshot: StoredRosterSnapshot,
  ): void {
    const existing = this.lastSeenRosters.get(coordinatorId);
    const unchanged =
      existing &&
      existing.hash === snapshot.hash &&
      existing.updatedAt === snapshot.updatedAt;
    // Always refresh LRU insertion order even when hash is unchanged so active
    // long-running coordinators are never evicted by older inactive entries.
    this.lastSeenRosters.delete(coordinatorId);
    this.lastSeenRosters.set(coordinatorId, snapshot);
    while (this.lastSeenRosters.size > MAX_LAST_SEEN_ROSTERS) {
      const oldest = this.lastSeenRosters.keys().next().value;
      if (oldest) this.lastSeenRosters.delete(oldest);
    }
    if (!unchanged) {
      this.persist();
    }
  }

  deleteLastSeenRoster(coordinatorId: string): void {
    if (this.lastSeenRosters.delete(coordinatorId)) {
      this.persist();
    }
  }
}
