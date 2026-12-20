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
import { redactSensitiveText } from "./quota.ts";

export const INLINE_FULL_REPLY_MAX_CHARS = 4_000;
const EXCERPT_LEAD_CHARS = 1_600;
const MAX_PRESERVED_BLOCKING_CHARS = 8_000;
const MAX_DELIVERED_IDS = 200;
const MAX_PENDING_AGE_MS = 24 * 60 * 60 * 1_000;
const MAX_REPORT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export interface FormattedSubagentReply {
  summary: string;
  reportPath?: string;
  verdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | null;
  hasBlockingItems: boolean;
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
  extraHint?: string;
  completedAt: string;
}

export interface FreshRelayRequest {
  lang: UiLanguage;
  marker: string;
  targetModel?: string;
  targetModeId?: string;
  targetThinkingOptionId?: string;
}

export interface PendingDeliveryRecord {
  sourceAgentId?: string;
  freshRelay?: FreshRelayRequest;
  deliveryId: string;
  messageId: string;
  itemDeliveryKeys?: string[];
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
  /(?:non[-_\s]?blocking|非阻断|非阻塞|advice|建议|复核结果|销项|verdict|裁决|摘要|summary|check)/i;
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
}

function trimBlockLines(lines: string[]): string {
  let end = lines.length;
  while (end > 0) {
    const t = lines[end - 1].trim();
    if (!t || /^[-=]{3,}$/.test(t)) {
      end -= 1;
    } else {
      break;
    }
  }
  return lines
    .slice(0, end)
    .map((l) => l.trimEnd())
    .join("\n");
}

function flushBlockingSectionBlocks(
  sectionLines: string[],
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
    const trimmed = raw.trim();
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
  const pushBlock = (header: string, lines: string[]) => {
    const content = trimBlockLines(lines);
    if (!content) return;
    const key = `${header}\n---\n${content}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ header: header.trimEnd(), content });
    }
  };

  let currentHeader: string | null = null;
  let currentLines: string[] = [];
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
    const trimmed = raw.trim();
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
          currentHeader = raw.trimEnd();
          currentLines = [raw.trimEnd()];
        }
        continue;
      }
      if (
        !Number.isFinite(minSubheadingLevel) &&
        /^\*\*\d+[.)、]\s+\S/.test(trimmed)
      ) {
        commitCurrent();
        currentHeader = raw.trimEnd();
        currentLines = [raw.trimEnd()];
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
    if (listMatch && !/^\s{2,}/.test(raw)) {
      commitCurrent();
      const value = listMatch[1].replace(
        /^(?:`|\*\*|__)?blocking(?:`|\*\*|__)?\s*[:：]\s*/i,
        "",
      );
      if (!isEmptyBlockingPlaceholder(value)) {
        currentHeader = raw.trimEnd();
        currentLines = [raw.trimEnd()];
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
  let activeSectionLines: string[] = [];
  let standaloneHeadingLevel: number | null = null;
  let standaloneHeader: string | null = null;
  let standaloneLines: string[] = [];
  let inlineHeader: string | null = null;
  let inlineLines: string[] = [];

  const pushUnique = (header: string, blockLines: string[]) => {
    const content = trimBlockLines(blockLines);
    if (!content) return;
    const key = `${header}\n---\n${content}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ header: header.trimEnd(), content });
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

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      closeInline();
      if (activeSectionLevel !== null) {
        activeSectionLines.push(line);
      } else if (standaloneHeader !== null) {
        standaloneLines.push(line);
      }
      continue;
    }
    if (inFence) {
      if (activeSectionLevel !== null) {
        activeSectionLines.push(line);
      } else if (standaloneHeader !== null) {
        standaloneLines.push(line);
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
          activeSectionLines.push(line);
          continue;
        }
      }
      closeStandalone();
      if (!isEmptyBlockingPlaceholder(headingItem[1])) {
        standaloneHeadingLevel = lvl;
        standaloneHeader = line.trimEnd();
        standaloneLines = [line.trimEnd()];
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
        activeSectionLines.push(line);
        continue;
      }
      if (standaloneHeadingLevel !== null) {
        if (BLOCKING_SECTION_EXCLUDE_RE.test(headingBody)) {
          closeStandalone();
        } else {
          standaloneLines.push(line);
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
      activeSectionLines.push(line);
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
      standaloneLines.push(line);
      continue;
    }

    // 3. Inline `blocking:` bullet or line (outside a blocking section)
    const inlineMatch = INLINE_BLOCKING_RE.exec(trimmed);
    if (inlineMatch) {
      closeInline();
      if (!isEmptyBlockingPlaceholder(inlineMatch[1])) {
        inlineHeader = line.trimEnd();
        inlineLines = [line.trimEnd()];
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
      inlineLines.push(line);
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

/**
 * Formats a subagent reply without blind 2,400-char slicing:
 * - Replies <= 4,000 chars are kept 100% verbatim inline.
 * - Longer replies save the full redacted text to disk and keep verdict,
 *   all `blocking:` items, verification lines, and a leading excerpt inline,
 *   plus the exact path to the full report file.
 */
export function formatSubagentDeliverySummary(options: {
  agentId: string;
  turnKey: string;
  rawText: string;
  lang?: UiLanguage;
  configDir?: string;
  nowMs?: number;
  inlineMaxChars?: number;
}): FormattedSubagentReply {
  const normalized = redactSensitiveText(options.rawText)
    .replace(/\r\n/g, "\n")
    .trim();
  const { verdict, explicitBlockingCount } =
    detectReplyVerdictMetadata(normalized);
  const blockingLines = extractBlockingLines(normalized);
  const blockingBlocks = extractBlockingBlocks(normalized);
  const hasBlockingItems =
    explicitBlockingCount !== null
      ? explicitBlockingCount > 0
      : blockingLines.length > 0 || blockingBlocks.length > 0;
  const maxInline = options.inlineMaxChars ?? INLINE_FULL_REPLY_MAX_CHARS;

  if (normalized.length <= maxInline) {
    return {
      summary: normalized,
      verdict,
      hasBlockingItems,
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

  let lead = normalized.slice(0, EXCERPT_LEAD_CHARS).trimEnd();
  const missingBlocks = blockingBlocks.filter(
    (block) => !lead.includes(block.content),
  );
  // If the leading excerpt sliced mid-way through a blocking item that will be
  // preserved cleanly below, trim the partial trailing stub so it isn't duplicated.
  if (missingBlocks.length > 0) {
    const partialStart = lead.indexOf(missingBlocks[0].header);
    if (partialStart >= 80) {
      lead = lead
        .slice(0, partialStart)
        .replace(/(?:\n+#{1,4}\s+[^\n]+)?\s*$/, "")
        .trimEnd();
    }
  }

  const sections: string[] = [lead];

  if (verdict && detectReplyVerdict(lead) !== verdict) {
    const blockingSuffix =
      explicitBlockingCount !== null
        ? ` | Blocking: ${explicitBlockingCount}`
        : "";
    sections.push(`[Verdict]\nVerdict: ${verdict}${blockingSuffix}`);
  }

  let preservedBlockingText = "";
  if (missingBlocks.length > 0) {
    const renderedBlocks: string[] = [];
    let usedChars = 0;
    let truncated = false;
    for (const block of missingBlocks) {
      const sep = renderedBlocks.length > 0 ? 2 : 0;
      if (
        usedChars + sep + block.content.length <=
        MAX_PRESERVED_BLOCKING_CHARS
      ) {
        renderedBlocks.push(block.content);
        usedChars += sep + block.content.length;
        continue;
      }
      truncated = true;
      const remaining = MAX_PRESERVED_BLOCKING_CHARS - usedChars - sep;
      if (remaining >= Math.max(240, block.header.length + 80)) {
        const snippet = block.content.slice(0, remaining - 4).trimEnd();
        renderedBlocks.push(`${snippet}\n...`);
        usedChars = MAX_PRESERVED_BLOCKING_CHARS;
      } else {
        renderedBlocks.push(block.header);
      }
    }
    preservedBlockingText = renderedBlocks.join("\n\n");
    const blockingHeading = truncated
      ? "[All Blocking Items (Partial — read full report file for remaining details)]"
      : "[All Blocking Items (Preserved in Full)]";
    sections.push(`${blockingHeading}\n${preservedBlockingText}`);
  }

  const verifyLines = extractVerificationLines(normalized).filter(
    (line) => !lead.includes(line) && !preservedBlockingText.includes(line),
  );
  if (verifyLines.length > 0) {
    sections.push("[Verification Highlights]\n" + verifyLines.join("\n"));
  }

  if (reportPath) {
    sections.push(
      `Full reply (${normalized.length} chars) saved to: \`${reportPath}\` (read directly if full details are needed; nothing was discarded).`,
    );
  }

  return {
    summary: sections.join("\n\n"),
    ...(reportPath ? { reportPath } : {}),
    verdict,
    hasBlockingItems,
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
          this.bufferedBatches.set(key, batch);
        }
      }
    } catch {
      // Fresh outbox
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
}
