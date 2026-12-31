import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveConfigDir } from "./config-store.ts";

export interface GitWorktreeContext {
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly mainRepoRoot: string;
}

export interface ClaudePermissionRule {
  readonly tool: string;
  readonly pattern: string | null;
}

export interface LoadedClaudePermissionRules {
  readonly ask: readonly ClaudePermissionRule[];
  readonly deny: readonly ClaudePermissionRule[];
  readonly blockReadsOutsideWorkingDirectories: boolean;
}

export interface WorktreePermissionEvaluationInput {
  readonly isTeamSubagent: boolean;
  readonly provider?: string | null;
  readonly modeId?: string | null;
  readonly role?: string | null;
  readonly cwd?: string | null;
  readonly request: {
    readonly kind?: string;
    readonly name?: string;
    readonly toolName?: string;
    readonly title?: string;
    readonly description?: string;
    readonly mcp?: unknown;
    readonly input?: unknown;
    readonly metadata?: Record<string, unknown>;
  };
  readonly toolName: string | null;
  readonly homeDir?: string;
}

export interface WorktreePermissionDecision {
  readonly allow: boolean;
  readonly reason: string;
}

const MAX_COMMAND_CHARS = 16_384;
const MAX_SUBSHELL_DEPTH = 3;
const WORKTREE_CACHE_TTL_MS = 10_000;
const MAX_WORKTREE_CACHE_ENTRIES = 64;
const WINDOWS = process.platform === "win32";
// macOS resolves /tmp to /private/tmp. Git Bash's /tmp, on the other hand,
// has no reliable mapping to a Windows drive in the daemon process.
const POSIX_TMP = WINDOWS ? null : safeRealpath("/tmp");

const worktreeCache = new Map<
  string,
  { ctx: GitWorktreeContext | null; expiresAt: number }
>();

const rulesCache = new Map<
  string,
  { signature: string; rules: LoadedClaudePermissionRules }
>();

const WRITE_CAPABLE_ROLES = new Set(["developer", "devops"]);
const READ_ONLY_TOOLS = new Set(["Read", "Glob", "Grep", "LS"]);
const WRITE_FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);

// Explicit hook / user-rule / policy signals in request text MUST stay with humans.
const EXPLICIT_POLICY_ASK_RE =
  /\b(?:hook|PreToolUse|guard-secrets|matchedAskRule|ask rule|configured\b[^.\n]*\bask|org_ask_ceiling|outside_reads_blocked|requires approval|requires confirmation|denied by|policy)\b/i;

// General-purpose high-risk deployment, publishing, and destructive script patterns.
// Project-specific rules belong in `.claude/settings.json` (`permissions.ask`/`deny`).
const HIGH_RISK_COMMAND_TEXT_RE =
  /(?:\bdeploy\S*(?:prod(?:uction)?|vps|release|live)\b|\b(?:npm|pnpm|yarn)\s+run\s+(?:deploy|vps|release|prod)\b|\blive[-_:]smoke\b|\bdrop[:_-]?(?:db|database|redis|schema|table)\b|migrate:[^\s]*--apply|prune-releases[^\n]*--delete|\bcargo\s+clean\b|\b(?:npm|pnpm|yarn|cargo|twine)\s+publish\b)/i;

const BLOCKED_SHELL_BINARIES = new Set([
  "sudo",
  "su",
  "doas",
  "chmod",
  "chown",
  "chgrp",
  "mkfs",
  "fdisk",
  "parted",
  "dd",
  "mount",
  "umount",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "systemctl",
  "service",
  "kill",
  "killall",
  "pkill",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "telnet",
  "curl",
  "wget",
  "docker",
  "podman",
  "kubectl",
  "helm",
  "terraform",
  "ansible",
  "pulumi",
  "aws",
  "gcloud",
  "az",
  "gh",
  "eval",
  "exec",
  "source",
  ".",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "xargs",
  "printenv",
  "set",
]);

const READ_ONLY_DISALLOWED_BINARIES = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "mkdir",
  "touch",
  "tee",
  "truncate",
  "patch",
  "ln",
  "install",
  "dd",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "merge-base",
  "check-ignore",
  "describe",
  "shortlog",
  "name-rev",
  "for-each-ref",
  "grep",
  "rev-list",
]);

const ENV_WRAPPERS = new Set([
  "env",
  "command",
  "nohup",
  "time",
  "nice",
  "ionice",
]);

const DANGEROUS_ENV_ASSIGNMENTS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
]);

const SYSTEM_EXECUTABLE_PREFIXES = [
  "/usr/bin/",
  "/bin/",
  "/usr/local/bin/",
  "/opt/homebrew/bin/",
];

function safeRealpath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Resolves symlinks on `target` or, if `target` does not exist yet (e.g. Write
 * creating a new file), resolves the nearest existing ancestor directory and
 * re-appends the remaining relative segments to defeat symlink escapes.
 */
function resolveRealpathWithMissingTail(target: string): string {
  const abs = path.resolve(target);
  try {
    return realpathSync.native(abs);
  } catch {
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = realpathSync.native(cur);
        return path.join(realAncestor, ...tail);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function isWithinDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel === "" ||
    (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`))
  );
}

export function resolveGitWorktreeContext(
  cwd: string,
): GitWorktreeContext | null {
  const trimmed = cwd.trim();
  if (!trimmed) return null;
  const now = Date.now();
  const cached = worktreeCache.get(trimmed);
  if (cached && now < cached.expiresAt) {
    return cached.ctx;
  }

  const compute = (): GitWorktreeContext | null => {
    let dir = safeRealpath(trimmed);
    while (true) {
      const dotGit = path.join(dir, ".git");
      let st;
      try {
        st = lstatSync(dotGit);
      } catch {
        st = null;
      }
      if (st) {
        if (!st.isFile()) {
          // Regular main repository checkout (`.git` is a directory), not a worktree.
          return null;
        }
        let raw = "";
        try {
          raw = readFileSync(dotGit, "utf8");
        } catch {
          return null;
        }
        const match = /^gitdir:\s*(.+)$/m.exec(raw);
        if (!match?.[1]) return null;
        const gitDir = safeRealpath(path.resolve(dir, match[1].trim()));

        // Distinguish genuine git worktrees from git submodules:
        // a worktree gitDir has a `commondir` file (or lives under `<git>/worktrees/<name>`).
        let gitCommonDir: string | null = null;
        try {
          const commonRaw = readFileSync(
            path.join(gitDir, "commondir"),
            "utf8",
          ).trim();
          if (commonRaw) {
            gitCommonDir = safeRealpath(path.resolve(gitDir, commonRaw));
          }
        } catch {
          if (path.basename(path.dirname(gitDir)) === "worktrees") {
            gitCommonDir = safeRealpath(path.dirname(path.dirname(gitDir)));
          }
        }
        if (!gitCommonDir) return null;
        const mainRepoRoot = path.dirname(gitCommonDir);
        if (!mainRepoRoot || mainRepoRoot === gitCommonDir) return null;
        return {
          worktreeRoot: dir,
          gitDir,
          gitCommonDir,
          mainRepoRoot,
        };
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  };

  const ctx = compute();
  if (worktreeCache.size >= MAX_WORKTREE_CACHE_ENTRIES) {
    worktreeCache.delete(worktreeCache.keys().next().value!);
  }
  worktreeCache.set(trimmed, { ctx, expiresAt: now + WORKTREE_CACHE_TTL_MS });
  return ctx;
}

export function clearWorktreePermissionCaches(): void {
  worktreeCache.clear();
  rulesCache.clear();
}

function parseClaudeRule(raw: string): ClaudePermissionRule | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const openIdx = trimmed.indexOf("(");
  if (openIdx === -1) {
    return { tool: trimmed, pattern: null };
  }
  if (!trimmed.endsWith(")")) return null;
  const tool = trimmed.slice(0, openIdx).trim();
  const pattern = trimmed.slice(openIdx + 1, -1).trim();
  if (!tool) return null;
  // Negation rules (`Read(!**/.env.example)`) are allowlist exceptions, not ask/deny triggers.
  if (pattern.startsWith("!")) return null;
  return { tool, pattern: pattern || null };
}

export function loadClaudePermissionRules(
  ctx: GitWorktreeContext,
  homeDir = os.homedir(),
): LoadedClaudePermissionRules {
  const candidateFiles = [
    path.join(homeDir, ".claude", "settings.json"),
    path.join(homeDir, ".claude", "settings.local.json"),
    path.join(ctx.mainRepoRoot, ".claude", "settings.json"),
    path.join(ctx.mainRepoRoot, ".claude", "settings.local.json"),
    path.join(ctx.worktreeRoot, ".claude", "settings.json"),
    path.join(ctx.worktreeRoot, ".claude", "settings.local.json"),
  ];
  const uniqueFiles = [...new Set(candidateFiles)];
  const sigParts: string[] = [];
  for (const filePath of uniqueFiles) {
    try {
      const st = statSync(filePath);
      sigParts.push(`${filePath}:${st.mtimeMs}:${st.size}`);
    } catch {
      sigParts.push(`${filePath}:missing`);
    }
  }
  const cacheKey = `${homeDir}|${ctx.mainRepoRoot}|${ctx.worktreeRoot}`;
  const signature = sigParts.join("|");
  const hit = rulesCache.get(cacheKey);
  if (hit && hit.signature === signature) {
    return hit.rules;
  }

  const ask: ClaudePermissionRule[] = [];
  const deny: ClaudePermissionRule[] = [];
  let blockReadsOutsideWorkingDirectories = false;

  for (const filePath of uniqueFiles) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(raw.replace(/^\uFEFF/, ""));
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      parsed = obj as Record<string, unknown>;
    } catch {
      continue;
    }
    const perms = parsed.permissions;
    if (!perms || typeof perms !== "object" || Array.isArray(perms)) continue;
    const permObj = perms as Record<string, unknown>;
    if (permObj.blockReadsOutsideWorkingDirectories === true) {
      blockReadsOutsideWorkingDirectories = true;
    }
    if (Array.isArray(permObj.ask)) {
      for (const entry of permObj.ask) {
        if (typeof entry !== "string") continue;
        const rule = parseClaudeRule(entry);
        if (rule) ask.push(rule);
      }
    }
    if (Array.isArray(permObj.deny)) {
      for (const entry of permObj.deny) {
        if (typeof entry !== "string") continue;
        const rule = parseClaudeRule(entry);
        if (rule) deny.push(rule);
      }
    }
  }

  const rules: LoadedClaudePermissionRules = {
    ask,
    deny,
    blockReadsOutsideWorkingDirectories,
  };
  if (rulesCache.size >= MAX_WORKTREE_CACHE_ENTRIES) {
    rulesCache.delete(rulesCache.keys().next().value!);
  }
  rulesCache.set(cacheKey, { signature, rules });
  return rules;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(
    `^${escaped}$`,
    WINDOWS || process.platform === "darwin" ? "i" : "",
  );
}

function bashRulePatternToRegExp(pattern: string): RegExp {
  // Support legacy Claude `cmd:*` prefix syntax as well as modern glob `*`.
  const normalized = pattern.endsWith(":*")
    ? `${pattern.slice(0, -2)}*`
    : pattern;
  if (!normalized.includes("*")) {
    const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped}(?:\\s|$)`);
  }
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[\\s\\S]*");
  return new RegExp(`^${escaped}$`);
}

function matchesBashRule(
  rule: ClaudePermissionRule,
  commandText: string,
): boolean {
  if (rule.tool !== "Bash") return false;
  if (rule.pattern === null) return true;
  const trimmed = commandText.trim();
  if (!trimmed) return false;
  const re = bashRulePatternToRegExp(rule.pattern);
  if (re.test(trimmed)) return true;
  // Also allow `Bash(foo *)` to match bare `foo` if pattern ends with ` *`.
  if (rule.pattern.endsWith(" *")) {
    const base = rule.pattern.slice(0, -2).trim();
    if (base && trimmed === base) return true;
  }
  return false;
}

function matchesPathRule(
  rule: ClaudePermissionRule,
  toolName: string,
  resolvedPath: string,
  ctx: GitWorktreeContext,
  homeDir: string,
): boolean {
  const toolMatches =
    rule.tool === toolName ||
    (toolName === "MultiEdit" && rule.tool === "Edit") ||
    ((toolName === "Grep" || toolName === "Glob" || toolName === "LS") &&
      rule.tool === "Read");
  if (!toolMatches) return false;
  if (rule.pattern === null) return true;

  let pat = rule.pattern.replaceAll("\\", "/");
  if (pat.startsWith("~/")) {
    pat = `${homeDir.replaceAll("\\", "/")}/${pat.slice(2)}`;
  }
  const normalizedTarget = resolvedPath.replaceAll("\\", "/");
  const candidates = new Set<string>([normalizedTarget]);
  for (const base of [ctx.worktreeRoot, ctx.mainRepoRoot]) {
    if (isWithinDir(base, resolvedPath)) {
      const rel = path.relative(base, resolvedPath).replaceAll("\\", "/");
      candidates.add(rel);
      candidates.add(`./${rel}`);
      candidates.add(`/${rel}`);
    }
  }
  const re = globToRegExp(pat);
  for (const cand of candidates) {
    if (re.test(cand)) return true;
  }
  return false;
}

export function isSensitiveOrProtectedPath(targetPath: string): boolean {
  const normalized = targetPath.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const lower = seg.toLowerCase();
    // `.env*` secret files (exact `.env.example` is allowed as a non-secret template).
    if (lower.startsWith(".env") && seg !== ".env.example") {
      return true;
    }
    if (
      lower === ".ssh" ||
      lower === ".aws" ||
      lower === ".gnupg" ||
      lower === ".git-credentials" ||
      lower === ".netrc" ||
      lower === ".npmrc" ||
      lower === ".pypirc" ||
      lower === "auth.json" ||
      lower === "credentials.json" ||
      lower === ".credentials.json" ||
      lower === "vertex.json"
    ) {
      return true;
    }
    if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(seg)) {
      return true;
    }
    if (
      /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?!\.pub$)/i.test(seg) ||
      /_(?:ed25519|rsa|ecdsa)$/i.test(seg)
    ) {
      return true;
    }
    // Protect `.claude/settings*` and `.claude/hooks*` from automated bypass.
    if (lower === ".claude" && i + 1 < segments.length) {
      const next = segments[i + 1].toLowerCase();
      if (next.startsWith("settings") || next === "hooks") {
        return true;
      }
    }
    // Protect `.git/config`, `.git/hooks`, `.git/credentials`.
    if (lower === ".git" && i + 1 < segments.length) {
      const next = segments[i + 1].toLowerCase();
      if (next === "config" || next === "hooks" || next === "credentials") {
        return true;
      }
    }
    if (
      lower === "gh" &&
      i + 1 < segments.length &&
      segments[i + 1].toLowerCase() === "hosts.yml"
    ) {
      return true;
    }
  }
  return false;
}

function commandMentionsSecretPath(command: string): boolean {
  if (
    /(?:^|[\s'"=/:])\.env(?!\.example(?=$|[\s'";|&()<>]))[^\s'";|&()<>]*/i.test(
      command,
    )
  ) {
    return true;
  }
  if (
    /(?:\.git-credentials|\.ssh\/|\.aws\/|\.gnupg\/|gh\/hosts\.yml|auth\.json|\.credentials\.json|credentials\.json|vertex\.json|\.claude\/(?:settings|hooks)|\.git\/(?:config|hooks))/i.test(
      command,
    )
  ) {
    return true;
  }
  if (
    /(?:^|[\s'"=/])[A-Za-z0-9_.-]+\.(?:pem|key|p12|pfx)(?=$|[\s'";|&)])/i.test(
      command,
    )
  ) {
    return true;
  }
  return false;
}

type ParsedShellNode =
  | {
      readonly kind: "cmd";
      readonly raw: string;
      readonly tokens: readonly string[];
      readonly redirectTargets: readonly string[];
      readonly commandSubs: readonly (readonly ParsedShellNode[])[];
      readonly inPipeline: boolean;
    }
  | {
      readonly kind: "subshell";
      readonly nodes: readonly ParsedShellNode[];
    };

function parseShellNodes(command: string, depth = 0): ParsedShellNode[] | null {
  if (depth > MAX_SUBSHELL_DEPTH) return null;
  const nodes: ParsedShellNode[] = [];
  let tokens: string[] = [];
  let redirectTargets: string[] = [];
  let commandSubs: (readonly ParsedShellNode[])[] = [];
  let rawStart = 0;
  let current: string | null = null;
  let quote: "" | "'" | '"' = "";
  let expectRedirectTarget = false;
  let precededByPipe = false;

  const pushToken = () => {
    if (current === null) return;
    if (expectRedirectTarget) {
      redirectTargets.push(current);
      expectRedirectTarget = false;
    } else {
      tokens.push(current);
    }
    current = null;
  };

  const flushSubcommand = (endIdx: number, followedByPipe = false) => {
    pushToken();
    if (expectRedirectTarget) return false;
    const raw = command.slice(rawStart, endIdx).trim();
    if (
      tokens.length > 0 ||
      redirectTargets.length > 0 ||
      commandSubs.length > 0
    ) {
      nodes.push({
        kind: "cmd",
        raw,
        tokens,
        redirectTargets,
        commandSubs,
        inPipeline: precededByPipe || followedByPipe,
      });
    }
    tokens = [];
    redirectTargets = [];
    commandSubs = [];
    precededByPipe = followedByPipe;
    return true;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = "";
      } else {
        current = (current ?? "") + ch;
      }
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= command.length) return null; // Trailing unescaped backslash
      if (next === "\n") {
        i += 1;
        continue;
      }
      current = (current ?? "") + next;
      i += 1;
      continue;
    }

    // Backticks are disallowed (fail-closed).
    if (ch === "`") {
      return null;
    }

    // Command substitution `$(...)` outside single quotes: extract & recursively parse!
    if (ch === "$" && next === "(") {
      let nestedDepth = 1;
      let innerQuote: "" | "'" | '"' = "";
      let j = i + 2;
      for (; j < command.length; j++) {
        const c = command[j];
        if (innerQuote === "'") {
          if (c === "'") innerQuote = "";
          continue;
        }
        if (c === "\\") {
          j += 1;
          continue;
        }
        if (innerQuote === '"') {
          if (c === '"') innerQuote = "";
          continue;
        }
        if (c === "'" || c === '"') {
          innerQuote = c;
          continue;
        }
        if (c === "$" && command[j + 1] === "(") {
          nestedDepth += 1;
          j += 1;
        } else if (c === "(") {
          nestedDepth += 1;
        } else if (c === ")") {
          nestedDepth -= 1;
          if (nestedDepth === 0) break;
        }
      }
      if (nestedDepth !== 0) return null;
      const innerCmd = command.slice(i + 2, j).trim();
      if (!innerCmd) return null;
      const innerParsed = parseShellNodes(innerCmd, depth + 1);
      if (!innerParsed) return null;
      commandSubs.push(innerParsed);
      current = (current ?? "") + "$(...)";
      i = j;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = "";
      } else {
        current = (current ?? "") + ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current = current ?? "";
      continue;
    }

    // Reject process substitution `<(` / `>(`
    if ((ch === "<" || ch === ">") && next === "(") {
      return null;
    }

    // Balanced subshell grouping `(...)` at command boundary: evaluate in an isolated subshell scope.
    if (ch === "(" && current === null && tokens.length === 0) {
      let nestedDepth = 1;
      let innerQuote: "" | "'" | '"' = "";
      let j = i + 1;
      for (; j < command.length; j++) {
        const c = command[j];
        if (innerQuote === "'") {
          if (c === "'") innerQuote = "";
          continue;
        }
        if (c === "\\") {
          j += 1;
          continue;
        }
        if (innerQuote === '"') {
          if (c === '"') innerQuote = "";
          continue;
        }
        if (c === "'" || c === '"') {
          innerQuote = c;
          continue;
        }
        if (c === "(") nestedDepth += 1;
        else if (c === ")") {
          nestedDepth -= 1;
          if (nestedDepth === 0) break;
        }
      }
      if (nestedDepth !== 0) return null;
      const innerCmd = command.slice(i + 1, j).trim();
      if (!innerCmd) return null;
      const innerParsed = parseShellNodes(innerCmd, depth + 1);
      if (!innerParsed) return null;
      nodes.push({ kind: "subshell", nodes: innerParsed });
      i = j;
      rawStart = j + 1;
      continue;
    }

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushToken();
      continue;
    }

    // Subcommand separators: `;`, `\n`, `|`, `|&`, `||`, `&&`
    if (ch === ";" || ch === "\n") {
      if (!flushSubcommand(i, false)) return null;
      rawStart = i + 1;
      continue;
    }
    if (ch === "|") {
      const isLogicalOr = next === "|";
      if (!flushSubcommand(i, !isLogicalOr)) return null;
      if (isLogicalOr || next === "&") i += 1;
      rawStart = i + 1;
      continue;
    }
    if (ch === "&" && next === "&") {
      if (!flushSubcommand(i, false)) return null;
      i += 1;
      rawStart = i + 1;
      continue;
    }
    // Background `&` (not `>&` or `&>`): reject background process spawning for safety.
    if (ch === "&" && next !== ">") {
      return null;
    }

    // Output redirections: `2>&1`, `>&2`, `>/path`, `>>/path`, `2>/dev/null`, `&>/tmp/x`
    if (ch === ">" || (ch === "&" && next === ">")) {
      const fdPrefix = current !== null && /^\d+$/.test(current);
      if (fdPrefix) {
        current = null;
      } else {
        pushToken();
      }
      if (ch === "&" && next === ">") {
        i += 1; // now on `>`
      }
      if (command[i + 1] === ">") {
        i += 1; // `>>`
      } else if (command[i + 1] === "&") {
        // fd dup like `2>&1` or `>&2`
        i += 1;
        let k = i + 1;
        while (k < command.length && /\d/.test(command[k])) k += 1;
        if (k > i + 1) {
          i = k - 1;
          continue;
        }
        return null;
      }
      expectRedirectTarget = true;
      continue;
    }

    // Input redirection `<`: allow reading files (validated as tokens below), reject heredoc `<<` only if unparseable.
    if (ch === "<") {
      if (next === "<") return null; // Fail-closed on heredocs / herestrings
      pushToken();
      continue;
    }

    // Comments `#` at token boundary
    if (ch === "#" && current === null) {
      const nl = command.indexOf("\n", i);
      if (nl === -1) break;
      if (!flushSubcommand(i, false)) return null;
      i = nl;
      rawStart = nl + 1;
      continue;
    }

    current = (current ?? "") + ch;
  }

  if (quote !== "") return null;
  if (!flushSubcommand(command.length, false)) return null;
  return nodes;
}

function isInTempDirectory(target: string, tmpDir: string): boolean {
  return (
    (path.dirname(tmpDir) !== tmpDir && isWithinDir(tmpDir, target)) ||
    (POSIX_TMP !== null && POSIX_TMP !== "/" && isWithinDir(POSIX_TMP, target))
  );
}

function isStrictTmpChildPath(
  resolvedPath: string,
  tmpDir: string,
  ctx?: GitWorktreeContext,
): boolean {
  // Protect both roots and their ancestors even if TMPDIR is nested in /tmp.
  if (
    !isInTempDirectory(resolvedPath, tmpDir) ||
    isWithinDir(resolvedPath, tmpDir) ||
    (POSIX_TMP !== null && isWithinDir(resolvedPath, POSIX_TMP))
  )
    return false;
  if (ctx) {
    // Even if a test/CI repo lives under `/tmp`, never treat the repo, worktree,
    // git metadata, or any ancestor directory containing them as disposable `/tmp` scratch!
    const protectedDirs = [
      ctx.mainRepoRoot,
      ctx.worktreeRoot,
      ctx.gitCommonDir,
      ctx.gitDir,
    ];
    for (const dir of protectedDirs) {
      if (isWithinDir(dir, resolvedPath) || isWithinDir(resolvedPath, dir)) {
        return false;
      }
    }
  }
  return true;
}

function isAllowedPathForRead(
  resolvedPath: string,
  ctx: GitWorktreeContext,
  allowMainRepoRead: boolean,
  tmpDir: string,
  reportsDir?: string | null,
): boolean {
  if (isSensitiveOrProtectedPath(resolvedPath)) return false;
  if (isWithinDir(ctx.worktreeRoot, resolvedPath)) return true;
  if (isWithinDir(ctx.gitCommonDir, resolvedPath)) return true;
  if (isWithinDir(ctx.gitDir, resolvedPath)) return true;
  if (isWithinDir(ctx.mainRepoRoot, resolvedPath)) {
    return allowMainRepoRead;
  }
  if (reportsDir && isWithinDir(reportsDir, resolvedPath)) return true;
  return isInTempDirectory(resolvedPath, tmpDir);
}

function isAllowedPathForWrite(
  resolvedPath: string,
  ctx: GitWorktreeContext,
  tmpDir: string,
  allowTmpWrite: boolean,
): boolean {
  if (isSensitiveOrProtectedPath(resolvedPath)) return false;
  // Never write inside `.git` or `.claude` even when inside worktreeRoot!
  if (
    isWithinDir(ctx.gitDir, resolvedPath) ||
    isWithinDir(ctx.gitCommonDir, resolvedPath) ||
    isWithinDir(path.join(ctx.worktreeRoot, ".git"), resolvedPath) ||
    isWithinDir(path.join(ctx.worktreeRoot, ".claude"), resolvedPath)
  ) {
    return false;
  }
  if (isWithinDir(ctx.worktreeRoot, resolvedPath)) return true;
  // Never allow writing into the main repo checkout (even when the repo lives under `/tmp`)!
  if (isWithinDir(ctx.mainRepoRoot, resolvedPath)) return false;
  if (allowTmpWrite && isStrictTmpChildPath(resolvedPath, tmpDir, ctx)) {
    return true;
  }
  return false;
}

function isSafeGitSubcommand(args: readonly string[]): boolean {
  // Parse git global flags before the subcommand (`git -C <dir> --no-pager diff ...`).
  // Explicitly reject `-c` / `--config-env` because they can inject arbitrary
  // external executables via `core.pager`, `core.fsmonitor`, `diff.external`, etc.
  let idx = 0;
  while (idx < args.length) {
    const tok = args[idx];
    if (!tok.startsWith("-")) break;
    if (
      tok === "-c" ||
      tok.startsWith("-c") ||
      tok === "--config-env" ||
      tok.startsWith("--config-env=")
    ) {
      return false;
    }
    if (tok === "-C" || tok === "--git-dir" || tok === "--work-tree") {
      idx += 2;
      continue;
    }
    if (
      tok.startsWith("-C") ||
      tok.startsWith("--git-dir=") ||
      tok.startsWith("--work-tree=") ||
      tok === "--no-pager" ||
      tok === "-P" ||
      tok === "--bare" ||
      tok === "--literal-pathspecs"
    ) {
      idx += 1;
      continue;
    }
    idx += 1;
  }
  const sub = args[idx];
  if (!sub) return false;
  if (GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
  const rest = args.slice(idx + 1);
  if (sub === "branch") {
    // Allow read-only branch inspection ONLY (`--show-current`, `--list`, `-a`, `-r`, `-v`).
    if (rest.length === 0) return true;
    const mutatingFlags = rest.some((a) =>
      /^(?:-[dDmMcCf]|--delete|--move|--copy|--force|--set-upstream|--unset-upstream|--edit-description)$/.test(
        a,
      ),
    );
    if (mutatingFlags) return false;
    return rest.every(
      (a) =>
        a.startsWith("-") &&
        /^(?:--show-current|--list|--all|--remotes|--verbose|--contains|--no-contains|--merged|--no-merged|--sort=.*|--format=.*|-[arvl]+)$/.test(
          a,
        ),
    );
  }
  if (sub === "remote") {
    if (rest.length === 0) return true;
    return (
      rest[0] === "-v" ||
      rest[0] === "--verbose" ||
      rest[0] === "show" ||
      rest[0] === "get-url"
    );
  }
  if (sub === "config") {
    const joined = rest.join(" ").toLowerCase();
    if (/credential|token|password|secret|user\.|url\./.test(joined)) {
      return false;
    }
    return rest.some((a) => a === "--get" || a === "--list" || a === "-l");
  }
  return false;
}

// A drive-relative path depends on hidden per-drive state. Root-relative paths,
// devices, streams and network shares also need a decision from the host.
export function isAmbiguousWindowsPath(target: string): boolean {
  return (
    /^[\\/]/.test(target) ||
    target.replace(/^[a-z]:[\\/]/i, "").includes(":") ||
    target
      .split(/[\\/]/)
      .some(
        (part) =>
          (part !== "." && part !== ".." && /[. ]$/.test(part)) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  );
}

function validateExplicitPathToken(
  token: string,
  baseDir: string,
  ctx: GitWorktreeContext,
  allowMainRepoRead: boolean,
  tmpDir: string,
  homeDir: string,
  reportsDir?: string | null,
): boolean {
  if (!token || token === "/dev/null" || token === "$(...)") return true;
  // Ignore URLs, regexes, flags without path values, and standard system executable paths.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:\/\//.test(token)) return true;
  if (!WINDOWS && SYSTEM_EXECUTABLE_PREFIXES.some((p) => token.startsWith(p)))
    return true;

  // Extract value after `--flag=/path` or `-C/path` when present.
  let candidate = token;
  if (candidate.startsWith("-")) {
    const eq = candidate.indexOf("=");
    if (eq !== -1) {
      candidate = candidate.slice(eq + 1);
    } else if (/^-[A-Za-z](?:\/|~|\.\.|[a-zA-Z]:)/.test(candidate)) {
      candidate = candidate.slice(2);
    } else {
      return true;
    }
  }
  if (!candidate) return true;
  if (WINDOWS && isAmbiguousWindowsPath(candidate)) return false;

  const looksLikeExternalPath =
    path.isAbsolute(candidate) ||
    candidate.startsWith("~/") ||
    candidate === "~" ||
    candidate.includes("../") ||
    candidate === "..";
  if (!looksLikeExternalPath) return true;

  const expanded =
    candidate === "~"
      ? homeDir
      : candidate.startsWith("~/")
        ? path.join(homeDir, candidate.slice(2))
        : path.resolve(baseDir, candidate);
  const resolved = resolveRealpathWithMissingTail(expanded);
  return isAllowedPathForRead(
    resolved,
    ctx,
    allowMainRepoRead,
    tmpDir,
    reportsDir,
  );
}

function evaluateSubcommand(options: {
  sub: Extract<ParsedShellNode, { kind: "cmd" }>;
  currentDir: string;
  ctx: GitWorktreeContext;
  rules: LoadedClaudePermissionRules;
  isWriteRole: boolean;
  tmpDir: string;
  homeDir: string;
  reportsDir: string | null;
}): { ok: boolean; nextDir: string; reason: string } {
  const {
    sub,
    currentDir,
    ctx,
    rules,
    isWriteRole,
    tmpDir,
    homeDir,
    reportsDir,
  } = options;
  const allowMainRepoRead = !rules.blockReadsOutsideWorkingDirectories;

  // Validate any command substitutions `$(...)` inside an isolated copy of `currentDir`
  // so `cd` inside `$(...)` can never mutate the outer command's working directory.
  for (const subNodes of sub.commandSubs) {
    const innerRes = evaluateShellNodes({
      nodes: subNodes,
      initialDir: currentDir,
      ctx,
      rules,
      isWriteRole,
      tmpDir,
      homeDir,
      reportsDir,
    });
    if (!innerRes.ok) {
      return { ok: false, nextDir: currentDir, reason: innerRes.reason };
    }
  }

  if (sub.raw) {
    for (const rule of [...rules.deny, ...rules.ask]) {
      if (matchesBashRule(rule, sub.raw)) {
        return {
          ok: false,
          nextDir: currentDir,
          reason: `matches Claude permission rule ${rule.tool}(${rule.pattern ?? "*"})`,
        };
      }
    }
    if (HIGH_RISK_COMMAND_TEXT_RE.test(sub.raw)) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: "matches high-risk command redline",
      };
    }
  }

  // Validate all output redirection targets strictly.
  for (const target of sub.redirectTargets) {
    if (target === "/dev/null") continue;
    if (WINDOWS && isAmbiguousWindowsPath(target)) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: "ambiguous Windows redirection",
      };
    }
    const expanded = target.startsWith("~/")
      ? path.join(homeDir, target.slice(2))
      : path.resolve(currentDir, target);
    const resolved = resolveRealpathWithMissingTail(expanded);
    const allowed = isWriteRole
      ? isAllowedPathForWrite(resolved, ctx, tmpDir, true)
      : isStrictTmpChildPath(resolved, tmpDir, ctx);
    if (!allowed) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: `output redirection target outside allowed scope: ${target}`,
      };
    }
  }

  // Strip leading VAR=val assignments & safe wrappers.
  let idx = 0;
  while (idx < sub.tokens.length) {
    const tok = sub.tokens[idx];
    const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tok);
    if (assignMatch) {
      if (DANGEROUS_ENV_ASSIGNMENTS.has(assignMatch[1])) {
        return {
          ok: false,
          nextDir: currentDir,
          reason: `disallowed env override ${assignMatch[1]}`,
        };
      }
      idx += 1;
      continue;
    }
    const base = path.basename(tok);
    if (ENV_WRAPPERS.has(base)) {
      idx += 1;
      // Skip wrapper flags (e.g. `env -u FOO`, `timeout 30`).
      while (idx < sub.tokens.length && sub.tokens[idx].startsWith("-")) {
        const flag = sub.tokens[idx];
        idx += 1;
        if (
          (base === "env" && (flag === "-u" || flag === "-C")) ||
          (base === "nice" && flag === "-n")
        ) {
          idx += 1;
        }
      }
      continue;
    }
    if (base === "timeout") {
      idx += 1;
      while (idx < sub.tokens.length && sub.tokens[idx].startsWith("-")) {
        const flag = sub.tokens[idx];
        idx += 1;
        if (flag === "-k" || flag === "-s" || flag === "--signal") idx += 1;
      }
      // Skip duration argument (e.g. `30` or `30s`)
      if (
        idx < sub.tokens.length &&
        /^\d+(?:\.\d+)?[smhd]?$/.test(sub.tokens[idx])
      ) {
        idx += 1;
      }
      continue;
    }
    break;
  }

  if (idx >= sub.tokens.length) {
    // Allow pure redirection-only remainder after subshell unwrap (`(...) > /tmp/out`)
    // when validated above; reject bare `env` / pure assignment with no command.
    if (sub.tokens.length === 0 && sub.redirectTargets.length > 0) {
      return { ok: true, nextDir: currentDir, reason: "safe redirection" };
    }
    return {
      ok: false,
      nextDir: currentDir,
      reason: "bare env or empty subcommand not auto-approved",
    };
  }

  const cmdToken = sub.tokens[idx];
  const cmdName = path.basename(cmdToken);
  // The evaluator understands Bash syntax only. Do not apply those rules
  // inside a second shell or silently strip Windows executable extensions.
  if (
    /^(?:cmd|powershell|pwsh|wsl)(?:\.exe)?$/i.test(cmdName) ||
    (WINDOWS &&
      (/\.(?:exe|cmd|bat|ps1|com)$/i.test(cmdName) ||
        cmdName !== cmdName.toLowerCase()))
  ) {
    return {
      ok: false,
      nextDir: currentDir,
      reason: "unsupported shell or executable",
    };
  }
  const args = sub.tokens.slice(idx + 1);
  // Reject these before cd, rm or any other path probe can touch a share.
  if (
    WINDOWS &&
    args.some((arg) => arg.startsWith("//") || /^[a-z]:(?!\/)/i.test(arg))
  ) {
    return {
      ok: false,
      nextDir: currentDir,
      reason: "ambiguous Windows path argument",
    };
  }
  const effectiveCmdLine = [cmdName, ...args].join(" ");
  for (const rule of [...rules.deny, ...rules.ask]) {
    if (matchesBashRule(rule, effectiveCmdLine)) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: `unwrapped command matches Claude permission rule ${rule.tool}(${rule.pattern ?? "*"})`,
      };
    }
  }

  // `export VAR=val ...` is safe (e.g. `export SKIP_DOTENV=true DOTENV_CONFIG_PATH=/dev/null`),
  // whereas bare `export` or `export -p` dumps environment variables and MUST stay blocked.
  if (cmdName === "export") {
    if (args.length === 0) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: "bare export dumps environment variables",
      };
    }
    for (const arg of args) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(arg);
      if (!m) {
        return {
          ok: false,
          nextDir: currentDir,
          reason: `export requires explicit VAR=val assignments, got: ${arg}`,
        };
      }
      if (DANGEROUS_ENV_ASSIGNMENTS.has(m[1])) {
        return {
          ok: false,
          nextDir: currentDir,
          reason: `disallowed export override ${m[1]}`,
        };
      }
    }
    return { ok: true, nextDir: currentDir, reason: "safe export assignment" };
  }

  if (BLOCKED_SHELL_BINARIES.has(cmdName)) {
    return {
      ok: false,
      nextDir: currentDir,
      reason: `blocked shell binary: ${cmdName}`,
    };
  }

  // Read-only roles may only create and clean up files under a temp root.
  if (!isWriteRole && READ_ONLY_DISALLOWED_BINARIES.has(cmdName)) {
    const tmpScratchAllowed =
      cmdName === "rm" ||
      cmdName === "rmdir" ||
      cmdName === "mkdir" ||
      cmdName === "touch" ||
      cmdName === "tee";
    const pathArgs = args.filter((a) => !a.startsWith("-"));
    const allStrictTmp =
      tmpScratchAllowed &&
      pathArgs.length > 0 &&
      pathArgs.every((target) => {
        const resolved = resolveRealpathWithMissingTail(
          path.resolve(currentDir, target),
        );
        return (
          !isSensitiveOrProtectedPath(resolved) &&
          isStrictTmpChildPath(resolved, tmpDir, ctx)
        );
      });
    if (!allStrictTmp) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: `read-only role cannot auto-approve mutating binary: ${cmdName}`,
      };
    }
  }

  if (cmdName === "sed" || cmdName === "perl") {
    const isInPlace = args.some((a) => /^-i|^--in-place/.test(a));
    if (isInPlace) {
      if (!isWriteRole) {
        return {
          ok: false,
          nextDir: currentDir,
          reason: `read-only role cannot auto-approve in-place ${cmdName}`,
        };
      }
      if (!isAllowedPathForWrite(currentDir, ctx, tmpDir, true)) {
        return {
          ok: false,
          nextDir: currentDir,
          reason: `in-place ${cmdName} outside worktree/tmp is not auto-approved`,
        };
      }
      // Verify any explicit file operands stay inside worktreeRoot/tmp.
      const nonFlagArgs = args.filter((a) => !a.startsWith("-"));
      for (const candidate of nonFlagArgs.slice(1)) {
        const expanded = candidate.startsWith("~/")
          ? path.join(homeDir, candidate.slice(2))
          : path.resolve(currentDir, candidate);
        const resolved = resolveRealpathWithMissingTail(expanded);
        if (!isAllowedPathForWrite(resolved, ctx, tmpDir, true)) {
          return {
            ok: false,
            nextDir: currentDir,
            reason: `in-place ${cmdName} target outside worktree/tmp: ${candidate}`,
          };
        }
      }
    }
  }

  if (cmdName === "rm") {
    const isRecursive = args.some(
      (a) =>
        a === "--recursive" ||
        (a.startsWith("-") && !a.startsWith("--") && /[rR]/.test(a)),
    );
    const targets = args.filter((a) => !a.startsWith("-"));
    if (targets.length === 0) {
      return { ok: false, nextDir: currentDir, reason: "rm without targets" };
    }
    for (const t of targets) {
      const resolved = resolveRealpathWithMissingTail(
        path.resolve(currentDir, t),
      );
      if (isRecursive) {
        // Check both the written path and the resolved destination.
        const isExplicitTmp =
          path.isAbsolute(t) &&
          (isInTempDirectory(t, tmpDir) ||
            isWithinDir(os.tmpdir(), t) ||
            (POSIX_TMP !== null && isWithinDir("/tmp", t)));
        if (
          !isExplicitTmp ||
          isSensitiveOrProtectedPath(resolved) ||
          !isStrictTmpChildPath(resolved, tmpDir, ctx)
        ) {
          return {
            ok: false,
            nextDir: currentDir,
            reason: `recursive rm outside explicit temporary paths is never auto-approved: ${t}`,
          };
        }
      } else if (!isAllowedPathForWrite(resolved, ctx, tmpDir, true)) {
        return {
          ok: false,
          nextDir: currentDir,
          reason: `rm target outside worktree/tmp: ${t}`,
        };
      }
    }
  }

  if (cmdName === "find") {
    if (
      args.some((a) =>
        /^(?:-exec|-execdir|-ok|-okdir|-delete|-fprint|-fprint0|-fprintf|-fls)$/.test(
          a,
        ),
      )
    ) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: "find with -exec/-delete/-fprint is not auto-approved",
      };
    }
  }

  if (cmdName === "node" || cmdName === "python" || cmdName === "python3") {
    const inlineCode = args.join(" ");
    if (/\b(?:process\.env|os\.environ|getenv)\b/.test(inlineCode)) {
      return {
        ok: false,
        nextDir: currentDir,
        reason:
          "inline script accessing environment variables is not auto-approved",
      };
    }
    if (
      !isWriteRole &&
      /\b(?:writeFile|appendFile|rmSync|unlinkSync|unlink|rmdir|mkdirSync|renameSync|shutil\.rmtree|os\.remove)\b/.test(
        inlineCode,
      )
    ) {
      return {
        ok: false,
        nextDir: currentDir,
        reason:
          "read-only role inline script with file mutations is not auto-approved",
      };
    }
  }

  if (cmdName === "git") {
    if (!isSafeGitSubcommand(args)) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: `non-read-only git subcommand not auto-approved: ${args[0] ?? ""}`,
      };
    }
  }

  // Handle `cd <dir>` and track working directory across `&&` chains.
  let nextDir = currentDir;
  if (cmdName === "cd") {
    const dest = args.find((a) => !a.startsWith("-"));
    if (!dest) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: "bare cd (to home) not auto-approved",
      };
    }
    const expanded = dest.startsWith("~/")
      ? path.join(homeDir, dest.slice(2))
      : path.resolve(currentDir, dest);
    const resolved = safeRealpath(expanded);
    if (
      !isAllowedPathForRead(
        resolved,
        ctx,
        allowMainRepoRead,
        tmpDir,
        reportsDir,
      )
    ) {
      return {
        ok: false,
        nextDir: currentDir,
        reason: `cd target outside repo/worktree: ${dest}`,
      };
    }
    nextDir = sub.inPipeline ? currentDir : resolved;
  }

  // Check all explicit external path tokens against repo/worktree/tmp scope.
  for (const arg of args) {
    if (
      !validateExplicitPathToken(
        arg,
        currentDir,
        ctx,
        allowMainRepoRead,
        tmpDir,
        homeDir,
        reportsDir,
      )
    ) {
      return {
        ok: false,
        nextDir,
        reason: `path argument outside allowed worktree/repo scope: ${arg}`,
      };
    }
  }

  // For write-capable roles using mutating file binaries, ensure destination stays strictly inside worktree/tmp (never mainRepoRoot).
  if (
    isWriteRole &&
    (cmdName === "mv" ||
      cmdName === "cp" ||
      cmdName === "mkdir" ||
      cmdName === "touch" ||
      cmdName === "tee" ||
      cmdName === "rmdir" ||
      cmdName === "truncate" ||
      cmdName === "patch" ||
      cmdName === "ln" ||
      cmdName === "install")
  ) {
    const pathArgs = args.filter((a) => !a.startsWith("-"));
    if (
      cmdName === "patch" &&
      !isAllowedPathForWrite(currentDir, ctx, tmpDir, true)
    ) {
      return {
        ok: false,
        nextDir,
        reason: "patch outside worktree/tmp is not auto-approved",
      };
    }
    const writeTargets =
      cmdName === "mv" ||
      cmdName === "cp" ||
      cmdName === "ln" ||
      cmdName === "install"
        ? pathArgs.slice(-1)
        : pathArgs;
    for (const target of writeTargets) {
      const expanded = target.startsWith("~/")
        ? path.join(homeDir, target.slice(2))
        : path.resolve(currentDir, target);
      const resolved = resolveRealpathWithMissingTail(expanded);
      if (!isAllowedPathForWrite(resolved, ctx, tmpDir, true)) {
        return {
          ok: false,
          nextDir,
          reason: `${cmdName} target outside worktree/tmp: ${target}`,
        };
      }
    }
  }

  return { ok: true, nextDir, reason: "subcommand verified safe" };
}

function evaluateShellNodes(options: {
  nodes: readonly ParsedShellNode[];
  initialDir: string;
  ctx: GitWorktreeContext;
  rules: LoadedClaudePermissionRules;
  isWriteRole: boolean;
  tmpDir: string;
  homeDir: string;
  reportsDir: string | null;
}): { ok: boolean; reason: string } {
  let currentDir = options.initialDir;
  for (const node of options.nodes) {
    if (node.kind === "subshell") {
      // Subshell `(...)` runs with a copy of `currentDir`; any `cd` inside
      // NEVER leaks out to subsequent outer commands!
      const inner = evaluateShellNodes({
        ...options,
        nodes: node.nodes,
        initialDir: currentDir,
      });
      if (!inner.ok) return inner;
      continue;
    }
    const check = evaluateSubcommand({
      sub: node,
      currentDir,
      ctx: options.ctx,
      rules: options.rules,
      isWriteRole: options.isWriteRole,
      tmpDir: options.tmpDir,
      homeDir: options.homeDir,
      reportsDir: options.reportsDir,
    });
    if (!check.ok) {
      return { ok: false, reason: check.reason };
    }
    currentDir = check.nextDir;
  }
  return { ok: true, reason: "all nodes verified safe" };
}

/**
 * Fail-closed layered evaluator for Claude `bypassPermissions` subagents
 * running inside a Git worktree. Auto-approves ONLY safe worktree false-positive
 * prompts (compound Bash commands, git/test pipelines, cross-worktree main-repo
 * reads, and developer writes strictly inside `worktreeRoot`), while strictly
 * preserving every user/project `permissions.ask` / `deny` rule, PreToolUse
 * hook, secret-path guardrail, and destructive/git-mutation redline.
 */
export function evaluateClaudeWorktreeBypassPermission(
  params: WorktreePermissionEvaluationInput,
): WorktreePermissionDecision {
  if (!params.isTeamSubagent) {
    return { allow: false, reason: "not a team subagent" };
  }
  if (params.provider !== "claude") {
    return { allow: false, reason: "not a claude subagent" };
  }
  if (params.modeId !== "bypassPermissions") {
    return {
      allow: false,
      reason: "subagent is not in bypassPermissions mode",
    };
  }
  if (params.request.kind !== "tool") {
    return {
      allow: false,
      reason: `non-tool request kind: ${params.request.kind ?? "unknown"}`,
    };
  }
  if (params.request.mcp) {
    return {
      allow: false,
      reason: "MCP tools are never worktree auto-approved",
    };
  }
  const toolName = params.toolName?.trim() || "";
  if (!toolName || /^mcp[_:]/i.test(toolName)) {
    return { allow: false, reason: "missing or MCP tool name" };
  }

  // Respect explicit hook / ask-rule / policy metadata and descriptions.
  const meta = params.request.metadata;
  if (meta?.requiresUserInteraction === true || Boolean(meta?.matchedAskRule)) {
    return { allow: false, reason: "explicit user interaction or ask rule" };
  }
  const reasonText = [params.request.description, params.request.title]
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .join(" ");
  if (reasonText && EXPLICIT_POLICY_ASK_RE.test(reasonText)) {
    return { allow: false, reason: "description indicates hook/policy ask" };
  }

  const cwd = params.cwd?.trim();
  if (!cwd) {
    return { allow: false, reason: "missing subagent cwd" };
  }
  const ctx = resolveGitWorktreeContext(cwd);
  if (!ctx) {
    return { allow: false, reason: "cwd is not a git worktree" };
  }

  const homeDir = params.homeDir ?? os.homedir();
  const tmpDir = safeRealpath(os.tmpdir());
  const reportsDir = safeRealpath(path.join(resolveConfigDir(), "reports"));
  const rules = loadClaudePermissionRules(ctx, homeDir);
  const role = params.role?.trim().toLowerCase() ?? "";
  const isWriteRole = WRITE_CAPABLE_ROLES.has(role);
  const inputObj =
    params.request.input && typeof params.request.input === "object"
      ? (params.request.input as Record<string, unknown>)
      : null;

  const rawTarget =
    typeof inputObj?.file_path === "string"
      ? inputObj.file_path
      : typeof inputObj?.path === "string"
        ? inputObj.path
        : "";
  if (
    (READ_ONLY_TOOLS.has(toolName) || WRITE_FILE_TOOLS.has(toolName)) &&
    (rawTarget.trim() !== rawTarget ||
      (WINDOWS &&
        (isAmbiguousWindowsPath(rawTarget) || rawTarget.startsWith("~\\"))))
  ) {
    return { allow: false, reason: "ambiguous file path" };
  }

  // 1. Read-only file & search tools (`Read`, `Glob`, `Grep`, `LS`)
  if (READ_ONLY_TOOLS.has(toolName)) {
    const resolvedTarget = rawTarget
      ? resolveRealpathWithMissingTail(
          rawTarget.startsWith("~/")
            ? path.join(homeDir, rawTarget.slice(2))
            : path.resolve(cwd, rawTarget),
        )
      : safeRealpath(cwd);

    if (
      !isAllowedPathForRead(
        resolvedTarget,
        ctx,
        !rules.blockReadsOutsideWorkingDirectories,
        tmpDir,
        reportsDir,
      )
    ) {
      return {
        allow: false,
        reason: "read target outside worktree/repo scope or sensitive",
      };
    }
    for (const rule of [...rules.deny, ...rules.ask]) {
      if (matchesPathRule(rule, toolName, resolvedTarget, ctx, homeDir)) {
        return {
          allow: false,
          reason: `read target matches Claude rule ${rule.tool}(${rule.pattern ?? "*"})`,
        };
      }
    }
    return {
      allow: true,
      reason: "safe worktree/repo read in bypassPermissions",
    };
  }

  // 2. Write file tools (`Edit`, `Write`, `MultiEdit`) — strictly inside `worktreeRoot` & write roles only!
  if (WRITE_FILE_TOOLS.has(toolName)) {
    if (!isWriteRole) {
      return { allow: false, reason: `role ${role || "unknown"} is read-only` };
    }
    if (!rawTarget.trim()) {
      return { allow: false, reason: "missing file_path for write tool" };
    }
    const resolvedTarget = resolveRealpathWithMissingTail(
      rawTarget.startsWith("~/")
        ? path.join(homeDir, rawTarget.slice(2))
        : path.resolve(cwd, rawTarget),
    );
    if (!isAllowedPathForWrite(resolvedTarget, ctx, tmpDir, false)) {
      return {
        allow: false,
        reason: "write target outside worktreeRoot or protected",
      };
    }
    for (const rule of [...rules.deny, ...rules.ask]) {
      if (matchesPathRule(rule, toolName, resolvedTarget, ctx, homeDir)) {
        return {
          allow: false,
          reason: `write target matches Claude rule ${rule.tool}(${rule.pattern ?? "*"})`,
        };
      }
    }
    return {
      allow: true,
      reason: "safe developer/devops worktree edit in bypassPermissions",
    };
  }

  // 3. Shell tool (`Bash`)
  if (toolName === "Bash") {
    const command =
      typeof inputObj?.command === "string" ? inputObj.command : "";
    if (!command.trim() || command.length > MAX_COMMAND_CHARS) {
      return { allow: false, reason: "empty or oversized Bash command" };
    }
    if (WINDOWS && command.includes("\\")) {
      return { allow: false, reason: "ambiguous Windows Bash escapes" };
    }
    if (commandMentionsSecretPath(command)) {
      return {
        allow: false,
        reason: "command references sensitive/protected path",
      };
    }
    if (HIGH_RISK_COMMAND_TEXT_RE.test(command)) {
      return { allow: false, reason: "command matches high-risk redline" };
    }
    for (const rule of [...rules.deny, ...rules.ask]) {
      if (matchesBashRule(rule, command)) {
        return {
          allow: false,
          reason: `command matches Claude rule ${rule.tool}(${rule.pattern ?? "*"})`,
        };
      }
    }

    const parsed = parseShellNodes(command);
    if (!parsed || parsed.length === 0) {
      return {
        allow: false,
        reason: "unparseable or unsupported shell syntax (fail-closed)",
      };
    }

    const evalRes = evaluateShellNodes({
      nodes: parsed,
      initialDir: safeRealpath(cwd),
      ctx,
      rules,
      isWriteRole,
      tmpDir,
      homeDir,
      reportsDir,
    });
    if (!evalRes.ok) {
      return { allow: false, reason: evalRes.reason };
    }
    return {
      allow: true,
      reason: "safe worktree Bash command/pipeline in bypassPermissions",
    };
  }

  return {
    allow: false,
    reason: `tool ${toolName} not in worktree auto-allowlist`,
  };
}
