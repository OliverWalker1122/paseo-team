import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { UiLanguage } from "../shared/i18n.ts";
import { resolveConfigDir } from "./config-store.ts";
import { redactSensitiveText } from "./quota.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 4_000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 50;
const MAX_SNAPSHOT_FILE_BYTES = 256 * 1024;
const MAX_STAT_LINES = 30;

interface ReviewFileSnapshot {
  hash: string;
  content?: string;
}

interface StoredReviewSnapshot {
  version: 1;
  round: number;
  cwd: string;
  updatedAt: string;
  fingerprint?: string;
  files: Record<string, ReviewFileSnapshot>;
  lastDelta?: {
    round: number;
    deltaFiles: string[];
    deltaPatchPath?: string;
  };
}

/**
 * Matches sensitive file paths (.env*, keys, certs, credential dirs) so the
 * review index NEVER reads, snapshots, or diffs secret material.
 */
export function isSensitiveReviewPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return normalized
    .split("/")
    .some(
      (segment) =>
        /^\.env(?:\.|$)/i.test(segment) ||
        [".aws", ".ssh", ".gnupg", ".credentials", ".paseo"].includes(
          segment,
        ) ||
        /\.(?:pem|key|p12|pfx)$/i.test(segment),
    );
}

const GIT_SENSITIVE_EXCLUDES = [
  ":(exclude).env*",
  ":(exclude)**/.env*",
  ":(exclude)*.pem",
  ":(exclude)**/*.pem",
  ":(exclude)*.key",
  ":(exclude)**/*.key",
  ":(exclude)*.p12",
  ":(exclude)**/*.p12",
  ":(exclude)*.pfx",
  ":(exclude)**/*.pfx",
];

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
    return { ok: true, stdout: stdout ?? "" };
  } catch (err) {
    const out =
      err &&
      typeof err === "object" &&
      "stdout" in err &&
      typeof (err as { stdout?: unknown }).stdout === "string"
        ? (err as { stdout: string }).stdout
        : "";
    return { ok: false, stdout: out };
  }
}

function parsePorcelainStatus(stdout: string): {
  changedFiles: string[];
  untrackedFiles: string[];
} {
  const changed = new Set<string>();
  const untracked = new Set<string>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    let filePart = line.slice(3).trim();
    const arrowIdx = filePart.indexOf(" -> ");
    if (arrowIdx >= 0) {
      filePart = filePart.slice(arrowIdx + 4).trim();
    }
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    if (!filePart || isSensitiveReviewPath(filePart)) continue;
    if (status === "??") {
      untracked.add(filePart);
    }
    changed.add(filePart);
  }
  return {
    changedFiles: [...changed].sort(),
    untrackedFiles: [...untracked].sort(),
  };
}

function snapshotFiles(
  cwd: string,
  relPaths: string[],
): Record<string, ReviewFileSnapshot> {
  const result: Record<string, ReviewFileSnapshot> = {};
  for (const rel of relPaths.slice(0, MAX_SNAPSHOT_FILES)) {
    if (isSensitiveReviewPath(rel)) continue;
    const abs = path.resolve(cwd, rel);
    const relativeCheck = path.relative(cwd, abs);
    if (relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck)) {
      continue;
    }
    try {
      if (!existsSync(abs)) {
        result[rel] = { hash: "DELETED", content: "" };
        continue;
      }
      const st = statSync(abs);
      if (!st.isFile()) continue;
      if (st.size > MAX_SNAPSHOT_FILE_BYTES) {
        result[rel] = { hash: `LARGE:${st.size}:${Math.trunc(st.mtimeMs)}` };
        continue;
      }
      const buf = readFileSync(abs);
      // Skip binary files
      if (buf.includes(0)) {
        result[rel] = {
          hash: `BIN:${createHash("sha256").update(buf).digest("hex").slice(0, 16)}`,
        };
        continue;
      }
      const text = redactSensitiveText(buf.toString("utf8"));
      result[rel] = {
        hash: createHash("sha256").update(text).digest("hex").slice(0, 16),
        content: text,
      };
    } catch {
      // Ignore unreadable individual file
    }
  }
  return result;
}

async function computeIncrementalDeltaPatch(
  prevFiles: Record<string, ReviewFileSnapshot>,
  currFiles: Record<string, ReviewFileSnapshot>,
): Promise<{ deltaFiles: string[]; patchText: string }> {
  const allPaths = [
    ...new Set([...Object.keys(prevFiles), ...Object.keys(currFiles)]),
  ].sort();
  const deltaFiles: string[] = [];
  const chunks: string[] = [];
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-delta-"));
  try {
    for (const rel of allPaths) {
      if (isSensitiveReviewPath(rel)) continue;
      const before = prevFiles[rel];
      const after = currFiles[rel];
      const beforeHash = before?.hash ?? "ABSENT";
      const afterHash = after?.hash ?? "ABSENT";
      if (beforeHash === afterHash) continue;
      deltaFiles.push(rel);

      if (before?.content !== undefined || after?.content !== undefined) {
        const prevText = before?.content ?? "";
        const currText = after?.content ?? "";
        const fA = path.join(tmpDir, "a");
        const fB = path.join(tmpDir, "b");
        writeFileSync(fA, prevText, "utf8");
        writeFileSync(fB, currText, "utf8");
        const diffRes = await runGit(tmpDir, [
          "diff",
          "--no-index",
          "--unified=3",
          "--",
          fA,
          fB,
        ]);
        const cleaned = diffRes.stdout
          .replaceAll(fA, `a/${rel}`)
          .replaceAll(fB, `b/${rel}`)
          .trim();
        if (cleaned) chunks.push(cleaned);
      } else {
        chunks.push(`# ${rel}: changed (${beforeHash} -> ${afterHash})`);
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  return {
    deltaFiles,
    patchText: redactSensitiveText(chunks.join("\n\n")),
  };
}

function capStatLines(rawStat: string): string {
  const lines = rawStat
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0 && !isSensitiveReviewPath(l));
  if (lines.length <= MAX_STAT_LINES) return lines.join("\n");
  return [
    ...lines.slice(0, MAX_STAT_LINES - 1),
    `... (${lines.length - (MAX_STAT_LINES - 1)} more lines)`,
  ].join("\n");
}

function snapshotFilePath(
  configDir: string,
  treeKey: string,
  cwd: string,
): { snapPath: string; hashKey: string } {
  const hashKey = createHash("sha256")
    .update(`${treeKey}::${path.resolve(cwd)}`)
    .digest("hex")
    .slice(0, 16);
  return {
    hashKey,
    snapPath: path.join(configDir, "review-snapshots", `${hashKey}.json`),
  };
}

/**
 * Appends a read-only, 0-token git change index (and R1->R2 incremental diff
 * path on subsequent review rounds) to a Code Reviewer prompt WITHOUT ever
 * editing, trimming, or replacing the Coordinator's original prompt.
 */
export async function appendCodeReviewDiffContext(options: {
  cwd: string;
  treeKey: string;
  prompt: string;
  isReuse?: boolean;
  lang?: UiLanguage;
  configDir?: string;
}): Promise<{ prompt: string; attached: boolean; isIncremental: boolean }> {
  const { cwd, treeKey, prompt, isReuse = false, lang = "en" } = options;
  const configDir = options.configDir ?? resolveConfigDir();
  const zh = lang === "zh";

  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { prompt, attached: false, isIncremental: false };
  }

  const statusRes = await runGit(cwd, [
    "status",
    "--porcelain=v1",
    "-uall",
    "--",
    ".",
    ...GIT_SENSITIVE_EXCLUDES,
  ]);
  if (!statusRes.ok) {
    return { prompt, attached: false, isIncremental: false };
  }

  const { changedFiles, untrackedFiles } = parsePorcelainStatus(
    statusRes.stdout,
  );
  if (changedFiles.length === 0) {
    return { prompt, attached: false, isIncremental: false };
  }

  const headCheck = await runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
  const diffBaseArgs = headCheck.ok ? ["diff", "HEAD"] : ["diff"];

  const statRes = await runGit(cwd, [
    ...diffBaseArgs,
    "--stat=100",
    "--",
    ".",
    ...GIT_SENSITIVE_EXCLUDES,
  ]);
  const statBlock = capStatLines(statRes.stdout);

  const fullDiffRes = await runGit(cwd, [
    ...diffBaseArgs,
    "--",
    ".",
    ...GIT_SENSITIVE_EXCLUDES,
  ]);
  const redactedFullDiff = redactSensitiveText(fullDiffRes.stdout).trim();

  const { snapPath, hashKey } = snapshotFilePath(configDir, treeKey, cwd);
  const reportsDir = path.join(configDir, "reports");
  let prevSnapshot: StoredReviewSnapshot | null = null;
  try {
    if (existsSync(snapPath)) {
      const parsed = JSON.parse(
        readFileSync(snapPath, "utf8"),
      ) as StoredReviewSnapshot;
      if (parsed && parsed.version === 1 && parsed.files) {
        prevSnapshot = parsed;
      }
    }
  } catch {
    prevSnapshot = null;
  }

  const currentFiles = snapshotFiles(cwd, changedFiles);
  const currentFingerprint = createHash("sha256")
    .update(
      Object.entries(currentFiles)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v.hash}`)
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 16);

  let deltaFiles: string[] = [];
  let deltaPatchPath: string | undefined;
  let isIncremental = false;
  let computedNewDelta = false;

  if (prevSnapshot) {
    if (
      prevSnapshot.fingerprint === currentFingerprint &&
      prevSnapshot.lastDelta &&
      prevSnapshot.lastDelta.deltaFiles.length > 0
    ) {
      // Parallel sibling reviewer in the same R2+ round shares the same incremental diff.
      isIncremental = true;
      deltaFiles = prevSnapshot.lastDelta.deltaFiles;
      deltaPatchPath = prevSnapshot.lastDelta.deltaPatchPath;
    } else {
      const delta = await computeIncrementalDeltaPatch(
        prevSnapshot.files,
        currentFiles,
      );
      if (delta.deltaFiles.length > 0) {
        isIncremental = true;
        computedNewDelta = true;
        deltaFiles = delta.deltaFiles;
        try {
          mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
          const nextRound = prevSnapshot.round + 1;
          const dp = path.join(
            reportsDir,
            `review-delta-${hashKey}-r${nextRound}.patch`,
          );
          writeFileSync(dp, `${delta.patchText}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });
          deltaPatchPath = dp;
        } catch {
          deltaPatchPath = undefined;
        }
      } else if (isReuse) {
        isIncremental = true;
      }
    }
  }

  const nextRound = prevSnapshot
    ? computedNewDelta
      ? prevSnapshot.round + 1
      : prevSnapshot.round
    : 1;

  let fullPatchPath: string | undefined;
  if (redactedFullDiff) {
    try {
      mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
      const fp = path.join(
        reportsDir,
        `review-diff-${hashKey}-r${nextRound}.patch`,
      );
      writeFileSync(fp, `${redactedFullDiff}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fullPatchPath = fp;
    } catch {
      fullPatchPath = undefined;
    }
  }

  // Persist snapshot on first review or when files actually moved since previous round.
  if (!prevSnapshot || computedNewDelta) {
    try {
      mkdirSync(path.dirname(snapPath), { recursive: true, mode: 0o700 });
      const nextSnap: StoredReviewSnapshot = {
        version: 1,
        round: nextRound,
        cwd: path.resolve(cwd),
        updatedAt: new Date().toISOString(),
        fingerprint: currentFingerprint,
        files: currentFiles,
        ...(computedNewDelta
          ? {
              lastDelta: {
                round: nextRound,
                deltaFiles,
                ...(deltaPatchPath ? { deltaPatchPath } : {}),
              },
            }
          : {}),
      };
      writeFileSync(snapPath, JSON.stringify(nextSnap), {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // Ignore snapshot write failure
    }
  }

  const indexLines: string[] = [
    "",
    "---",
    isIncremental
      ? zh
        ? `[Team 自动附带改动索引 · 第 ${nextRound} 轮复审增量参考]`
        : `[Team Auto-Attached Change Index · Round ${nextRound} Incremental Reference]`
      : zh
        ? "[Team 自动附带改动索引 · 只读参考]"
        : "[Team Auto-Attached Change Index · Read-Only Reference]",
  ];

  if (isIncremental) {
    if (deltaFiles.length > 0) {
      indexLines.push(
        zh
          ? `- 相比上一轮审查发生变更的文件（${deltaFiles.length} 个）：${deltaFiles.slice(0, 20).join("、")}${deltaFiles.length > 20 ? " 等" : ""}`
          : `- Files changed since previous review round (${deltaFiles.length}): ${deltaFiles.slice(0, 20).join(", ")}${deltaFiles.length > 20 ? ", ..." : ""}`,
      );
      if (deltaPatchPath) {
        indexLines.push(
          zh
            ? `- 上一轮至今增量 Diff 文件：\`${deltaPatchPath}\``
            : `- Incremental diff (previous round -> current): \`${deltaPatchPath}\``,
        );
      }
    } else {
      indexLines.push(
        zh
          ? "- 相比上一轮审查暂无新增工作区文件变化。"
          : "- No additional working-tree file changes detected since the previous review round.",
      );
    }
  }

  if (statBlock) {
    indexLines.push(
      zh
        ? `- 当前工作区改动统计（\`git diff --stat\`）：\n\`\`\`text\n${statBlock}\n\`\`\``
        : `- Current working-tree diff stat (\`git diff --stat\`):\n\`\`\`text\n${statBlock}\n\`\`\``,
    );
  }
  if (untrackedFiles.length > 0) {
    indexLines.push(
      zh
        ? `- 新增未跟踪文件（${untrackedFiles.length} 个）：${untrackedFiles.slice(0, 20).join("、")}${untrackedFiles.length > 20 ? " 等" : ""}`
        : `- Untracked new files (${untrackedFiles.length}): ${untrackedFiles.slice(0, 20).join(", ")}${untrackedFiles.length > 20 ? ", ..." : ""}`,
    );
  }
  if (fullPatchPath) {
    indexLines.push(
      zh
        ? `- 完整 Diff 文件：\`${fullPatchPath}\``
        : `- Full diff file: \`${fullPatchPath}\``,
    );
  }
  indexLines.push(
    zh
      ? "- 说明：以上仅作快速定位参考，原任务要求未做任何删减；你仍可按需读取完整源码。"
      : "- Note: read-only quick index appended without altering the Coordinator's prompt; read any full source files as needed.",
  );

  return {
    prompt: `${prompt}${indexLines.join("\n")}`,
    attached: true,
    isIncremental,
  };
}
