/**
 * Dual-channel secret redaction module (zero external dependencies).
 *
 * Channel 1 (`redactSensitiveText`):
 *   High-precision scrubber for subagent reports, handoff transcripts, and
 *   question payloads. Only matches deterministic credential fingerprints,
 *   URL userinfo passwords, and strict ALL-UPPERCASE `.env`-style assignments
 *   so programming-language code snippets (`if (password === input.password)`,
 *   `const accessToken = await refresh(user)`, `{ password: user.password }`)
 *   are preserved verbatim without corruption.
 *
 * Channel 2 (`redactPermissionCommand` / `redactPermissionSummary` /
 * `extractPermissionNoticeDetails`):
 *   High-recall, structure-aware, fail-closed scrubber for manual permission
 *   approval alerts (`[Team Subagent Awaiting Approval]`). Uses a single-pass
 *   O(N) shell lexer, command-context automaton, unified `[command, ...args]`
 *   token stream, bounded JSON / escaped-JSON / array / subshell recursion,
 *   and always redacts the full input BEFORE truncating.
 */

const MAX_RECURSION_DEPTH = 4;
const MAX_JSON_PARSE_CHARS = 16_384;
export const PERMISSION_DESCRIPTION_MAX_CHARS = 200;
export const PERMISSION_INPUT_SUMMARY_MAX_CHARS = 240;

// ---------------------------------------------------------------------------
// Channel 1: High-Precision Report & Transcript Redaction
// ---------------------------------------------------------------------------

const URL_USERINFO_PASSWORD_RE =
  /(^|[^a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{0,15}:\/\/[^:\s/@"'`]{0,128}:)([^@\s/"'`]+)(@)/g;

const HIGH_PRECISION_REDACTION_PATTERNS: readonly [RegExp, string][] = [
  [
    /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
    "[REDACTED]",
  ],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}\b/gi, "$1[REDACTED]"],
  [
    /\b(Authorization\s*:\s*(?:Basic|Token|Bearer|Digest)?\s*)[A-Za-z0-9._~+/=-]{8,}/gi,
    "$1[REDACTED]",
  ],
  [/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, "[REDACTED]"],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    "[REDACTED]",
  ],
  [URL_USERINFO_PASSWORD_RE, "$1$2[REDACTED]$4"],
  [
    /\b((?:[A-Z][A-Z0-9_]*)?(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET))(?<![=!<>])=(?![=>])(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n;|&"'`)(]+)/g,
    "$1=[REDACTED]",
  ],
];

/**
 * High-precision scrubber for subagent reports, handoff transcripts, and
 * question payloads. Preserves code syntax (`===`, camelCase variables, object
 * literals) while redacting deterministic secrets, URL credentials, and strict
 * ALL-UPPERCASE `.env`-style assignments.
 */
export function redactSensitiveText(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [pattern, replacement] of HIGH_PRECISION_REDACTION_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Channel 2: Lexical & Structure-Aware Permission Summary Redaction
// ---------------------------------------------------------------------------

const SENSITIVE_STEM_DELIMITED_RE =
  /(?:^|[-_.\s])(?:pass(?:word|wd|phrase)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|ssh[-_]?key|auth(?:orization)?|credential|creds?|cookie|session[-_]?id|bearer|jwt)(?:$|[-_.\s0-9])/i;

const SENSITIVE_COMPOUND_RE =
  /(?:password|passwd|passphrase|apikey|secretkey|accesstoken|authtoken|refreshtoken|idtoken|bearertoken|clientsecret|privatekey|ghtoken|githubtoken|npmtoken)/i;

const SENSITIVE_HEADER_EXTRA_RE =
  /(?:^|[-_.\s])(?:key|sig(?:nature)?|csrf|xsrf)(?:$|[-_.\s0-9])/i;

const BOOLEAN_NON_VALUE_FLAGS = new Set([
  "--password-stdin",
  "--no-password",
  "--ask-pass",
  "--ask-become-pass",
  "--no-auth",
  "--no-token",
  "--no-cookies",
]);

const COMMAND_WRAPPER_NAMES = new Set([
  "sudo",
  "env",
  "export",
  "declare",
  "typeset",
  "readonly",
  "local",
  "command",
  "exec",
  "nohup",
  "time",
  "timeout",
  "nice",
  "ionice",
  "xargs",
]);

// Flags on wrapper commands that consume the next positional argument.
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set([
    "-u",
    "--user",
    "-g",
    "--group",
    "-C",
    "-h",
    "-p",
    "-r",
    "-t",
  ]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "-P", "-u"]),
};

const SHORT_P_SECRET_COMMANDS = new Set([
  "sshpass",
  "mysql",
  "mysqldump",
  "mysqladmin",
  "mariadb",
  "mariadb-dump",
  "docker",
  "podman",
  "helm",
  "nerdctl",
  "oras",
  "crane",
  "skopeo",
  "7z",
  "7za",
  "zip",
  "unzip",
  "rar",
  "unrar",
  "qpdf",
  "pdftk",
  "mosquitto_pub",
  "mosquitto_sub",
  "kinit",
]);

const SUBSHELL_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "cmd",
  "powershell",
  "pwsh",
]);

const COMMAND_OBJECT_KEYS = new Set([
  "command",
  "commandline",
  "cmd",
  "script",
]);

const PROSE_LEAD_VERBS = new Set([
  "run",
  "running",
  "execute",
  "executing",
  "allow",
  "allowing",
  "invoke",
  "invoking",
  "start",
  "starting",
  "launch",
  "launching",
]);

function normalizeCamelCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
}

/**
 * Classifies whether a flag, env var, JSON key, or query parameter name refers
 * to a credential without false positives on words like `monkey`, `keyboard`,
 * `tokenize`, `author`, or `bypass`.
 */
export function isSensitiveIdentifier(name: string): boolean {
  const cleaned = name.replace(/^-+/, "").trim();
  if (!cleaned) return false;
  const normalized = normalizeCamelCase(cleaned);
  return (
    SENSITIVE_STEM_DELIMITED_RE.test(normalized) ||
    SENSITIVE_COMPOUND_RE.test(cleaned)
  );
}

function isSensitiveHeaderName(name: string): boolean {
  const cleaned = name.trim();
  if (!cleaned) return false;
  const normalized = normalizeCamelCase(cleaned);
  return (
    isSensitiveIdentifier(cleaned) || SENSITIVE_HEADER_EXTRA_RE.test(normalized)
  );
}

function baseCommandName(token: string): string {
  const trimmed = token.trim();
  const slashIdx = Math.max(
    trimmed.lastIndexOf("/"),
    trimmed.lastIndexOf("\\"),
  );
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return base.replace(/\.exe$/i, "").toLowerCase();
}

export interface ShellToken {
  value: string;
  raw: string;
  quoted: boolean;
  quoteChar?: "'" | '"';
  unclosedQuote: boolean;
  isOperator: boolean;
  fromArray?: boolean;
}

/**
 * Single-pass O(N) shell tokenizer supporting quotes, backslash escapes,
 * partial-quote attachment (`-u"user:my pass"`, `TOKEN="a b"`), unclosed
 * quote detection, and command-segment operators (`;`, `|`, `||`, `&&`, `&`,
 * `\n`, `(`, `)`).
 */
export function tokenizeShellCommand(raw: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const len = raw.length;
  let i = 0;

  while (i < len) {
    const ch = raw[i];

    // Skip horizontal whitespace (newlines act as command separators).
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "\n") {
      tokens.push({
        value: "\n",
        raw: "\n",
        quoted: false,
        unclosedQuote: false,
        isOperator: true,
      });
      i += 1;
      continue;
    }

    // Two-character operators: &&, ||
    if ((ch === "&" || ch === "|") && i + 1 < len && raw[i + 1] === ch) {
      const op = ch + ch;
      tokens.push({
        value: op,
        raw: op,
        quoted: false,
        unclosedQuote: false,
        isOperator: true,
      });
      i += 2;
      continue;
    }

    // Single-character operators: ;, |, &, (, )
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      tokens.push({
        value: ch,
        raw: ch,
        quoted: false,
        unclosedQuote: false,
        isOperator: true,
      });
      i += 1;
      continue;
    }

    const start = i;
    let value = "";
    let quoted = false;
    let firstQuoteChar: "'" | '"' | undefined;
    let unclosedQuote = false;

    while (i < len) {
      const c = raw[i];
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === ";" ||
        c === "|" ||
        c === "&" ||
        c === "(" ||
        c === ")"
      ) {
        break;
      }

      if (c === "'") {
        quoted = true;
        if (!firstQuoteChar) firstQuoteChar = "'";
        i += 1;
        let closed = false;
        while (i < len) {
          if (raw[i] === "'") {
            closed = true;
            i += 1;
            break;
          }
          value += raw[i];
          i += 1;
        }
        if (!closed) {
          unclosedQuote = true;
        }
        continue;
      }

      if (c === '"') {
        quoted = true;
        if (!firstQuoteChar) firstQuoteChar = '"';
        i += 1;
        let closed = false;
        while (i < len) {
          if (raw[i] === "\\" && i + 1 < len) {
            const next = raw[i + 1];
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              value += next;
            } else {
              value += "\\" + next;
            }
            i += 2;
            continue;
          }
          if (raw[i] === '"') {
            closed = true;
            i += 1;
            break;
          }
          value += raw[i];
          i += 1;
        }
        if (!closed) {
          unclosedQuote = true;
        }
        continue;
      }

      if (c === "\\" && i + 1 < len) {
        value += raw[i + 1];
        i += 2;
        continue;
      }

      value += c;
      i += 1;
    }

    tokens.push({
      value,
      raw: raw.slice(start, i),
      quoted,
      ...(firstQuoteChar ? { quoteChar: firstQuoteChar } : {}),
      unclosedQuote,
      isOperator: false,
    });
  }

  return tokens;
}

function formatShellTokenOutput(
  value: string,
  preferQuote?: "'" | '"',
): string {
  if (!value) return '""';
  const needsQuoting =
    /[\s;|&()<>]/.test(value) ||
    (preferQuote !== undefined && /['":,{}[\]]/.test(value));
  if (!needsQuoting) return value;
  if (preferQuote === "'" && !value.includes("'")) {
    return `'${value}'`;
  }
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function scrubUrlQueryAndCredentials(text: string): string {
  let out = redactSensitiveText(text);
  // Scrub query parameters and form-urlencoded pairs whose key is sensitive.
  out = out.replace(
    /(^|[?&])([A-Za-z0-9_.-]{1,64})=([^&#\s"'`]*)/g,
    (full, sep: string, key: string) =>
      isSensitiveIdentifier(key) ? `${sep}${key}=[REDACTED]` : full,
  );
  return out;
}

function scrubMalformedJsonLinear(text: string): string {
  // Non-backtracking linear pattern matching quoted or escaped-quoted JSON keys
  // even when the trailing quote/brace was truncated.
  return text.replace(
    /((?:\\?"|'))([A-Za-z0-9_.-]{1,64})((?:\\?"|'))(\s*:\s*)(?:((?:\\?"|'))([^"'\r\n,}\]]*)|([^\s,}\]\r\n]+))/g,
    (
      full,
      openK: string,
      key: string,
      closeK: string,
      sep: string,
      openV: string | undefined,
      quotedVal: string | undefined,
      bareVal: string | undefined,
    ) => {
      if (!isSensitiveIdentifier(key)) return full;
      if (openV !== undefined && quotedVal !== undefined) {
        return `${openK}${key}${closeK}${sep}${openV}[REDACTED]`;
      }
      if (bareVal !== undefined) {
        return `${openK}${key}${closeK}${sep}[REDACTED]`;
      }
      return full;
    },
  );
}

function redactJsonValueRecursive(
  val: unknown,
  depth: number,
  keyName?: string,
): unknown {
  if (depth > MAX_RECURSION_DEPTH) {
    return typeof val === "string" ? "[REDACTED]" : val;
  }
  if (keyName && isSensitiveIdentifier(keyName)) {
    return "[REDACTED]";
  }
  if (typeof val === "string") {
    if (keyName && COMMAND_OBJECT_KEYS.has(keyName.toLowerCase())) {
      return redactPermissionCommand(val, depth + 1);
    }
    return redactNestedStructuredString(val, depth + 1);
  }
  if (Array.isArray(val)) {
    if (
      val.length > 0 &&
      val.every((el) => typeof el === "string") &&
      (keyName === undefined ||
        keyName === "args" ||
        keyName === "argv" ||
        COMMAND_OBJECT_KEYS.has(keyName.toLowerCase()))
    ) {
      const tokens: ShellToken[] = (val as string[]).map((part) => ({
        value: part,
        raw: part,
        quoted: false,
        unclosedQuote: false,
        isOperator: false,
        fromArray: true,
      }));
      return sanitizeShellTokenStreamValues(tokens, depth + 1);
    }
    return val.map((item) => redactJsonValueRecursive(item, depth + 1));
  }
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = redactJsonValueRecursive(v, depth + 1, k);
    }
    return out;
  }
  return val;
}

function tryRedactJsonString(
  raw: string,
  depth: number,
): { matched: true; value: string } | { matched: false } {
  if (depth > MAX_RECURSION_DEPTH) return { matched: false };
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > MAX_JSON_PARSE_CHARS) {
    return { matched: false };
  }
  const hasBraceOrBracket = trimmed.includes("{") || trimmed.includes("[");
  if (!hasBraceOrBracket) return { matched: false };

  // 1. Direct JSON object or array
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object") {
        const redacted = redactJsonValueRecursive(parsed, depth + 1);
        return { matched: true, value: JSON.stringify(redacted) };
      }
    } catch {
      // Fall through to escaped / malformed handling
    }
  }

  // 2. JSON-stringified JSON (e.g. "\"{\\\"password\\\":\\\"X\\\"}\"")
  if (trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') {
    try {
      const inner = JSON.parse(trimmed) as unknown;
      if (typeof inner === "string") {
        const innerRes = tryRedactJsonString(inner, depth + 1);
        if (innerRes.matched) {
          return { matched: true, value: JSON.stringify(innerRes.value) };
        }
      }
    } catch {
      // Fall through
    }
  }

  // 3. Single-level backslash-escaped JSON literal (e.g. {\"password\":\"X\"})
  if (trimmed.includes('\\"')) {
    const unescaped = trimmed.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    if (unescaped[0] === "{" || unescaped[0] === "[") {
      try {
        const parsed = JSON.parse(unescaped) as unknown;
        if (parsed && typeof parsed === "object") {
          const redacted = redactJsonValueRecursive(parsed, depth + 1);
          const serialized = JSON.stringify(redacted);
          return {
            matched: true,
            value: serialized.replace(/\\/g, "\\\\").replace(/"/g, '\\"'),
          };
        }
      } catch {
        // Fall through to malformed linear scrub
      }
    }
  }

  // 4. Truncated / malformed JSON fail-closed linear scan
  const scrubbed = scrubMalformedJsonLinear(raw);
  if (scrubbed !== raw) {
    return { matched: true, value: scrubbed };
  }
  return { matched: false };
}

function redactNestedStructuredString(
  value: string,
  depth: number,
  rawFallback?: string,
): string {
  const jsonRes = tryRedactJsonString(value, depth);
  if (jsonRes.matched) {
    return scrubUrlQueryAndCredentials(jsonRes.value);
  }
  if (rawFallback && rawFallback !== value) {
    const rawJsonRes = tryRedactJsonString(rawFallback, depth);
    if (rawJsonRes.matched) {
      return scrubUrlQueryAndCredentials(rawJsonRes.value);
    }
  }
  return scrubUrlQueryAndCredentials(value);
}

function redactUserPassValue(val: string, unclosedQuote: boolean): string {
  const colonIdx = val.indexOf(":");
  if (colonIdx >= 0) {
    return `${val.slice(0, colonIdx + 1)}[REDACTED]`;
  }
  return unclosedQuote ? "[REDACTED]" : scrubUrlQueryAndCredentials(val);
}

function redactHeaderValue(
  val: string,
  unclosedQuote: boolean,
  depth: number,
): string {
  const colonIdx = val.indexOf(":");
  if (colonIdx < 0) {
    if (unclosedQuote || isSensitiveHeaderName(val)) {
      return "[REDACTED]";
    }
    return redactNestedStructuredString(val, depth + 1);
  }
  const headerName = val.slice(0, colonIdx).trim();
  const headerVal = val.slice(colonIdx + 1).trim();
  if (isSensitiveHeaderName(headerName)) {
    return `${headerName}: [REDACTED]`;
  }
  if (unclosedQuote) {
    return `${headerName}: [REDACTED]`;
  }
  return `${headerName}: ${redactNestedStructuredString(headerVal, depth + 1)}`;
}

function sanitizeShellTokenStreamInternal(
  tokens: readonly ShellToken[],
  depth: number,
): { rendered: string[]; values: string[] } {
  const rendered: string[] = [];
  const values: string[] = [];

  let atCommandPrefix = true;
  let currentCmd: string | null = null;
  let pendingWrapperValue = false;
  let pendingTimeoutDuration = false;

  const pushToken = (
    val: string,
    preferQuote?: "'" | '"',
    rawOverride?: string,
  ) => {
    values.push(val);
    rendered.push(rawOverride ?? formatShellTokenOutput(val, preferQuote));
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    if (tok.isOperator) {
      pushToken(tok.value, undefined, tok.raw);
      atCommandPrefix = true;
      currentCmd = null;
      pendingWrapperValue = false;
      pendingTimeoutDuration = false;
      continue;
    }

    const val = tok.value;

    // 1. Universal `NAME=VALUE` assignment check (env prefix, `export`, `-e`, `--build-arg`, etc.)
    const envAssignMatch = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(val);
    if (envAssignMatch) {
      const [, varName, varVal] = envAssignMatch;
      if (isSensitiveIdentifier(varName)) {
        pushToken(`${varName}=[REDACTED]`, undefined, `${varName}=[REDACTED]`);
      } else {
        const scrubbedVal = tok.unclosedQuote
          ? "[REDACTED]"
          : redactNestedStructuredString(varVal, depth + 1);
        const combined = `${varName}=${scrubbedVal}`;
        pushToken(combined, tok.quoteChar);
      }
      // Stay at command prefix when assigning env vars before command name.
      continue;
    }

    // 2. Command prefix & wrapper resolution (`sudo`, `env`, `export`, `timeout`, ...)
    if (atCommandPrefix) {
      if (pendingWrapperValue) {
        pendingWrapperValue = false;
        pushToken(
          tok.unclosedQuote
            ? "[REDACTED]"
            : redactNestedStructuredString(val, depth + 1),
          tok.quoteChar,
        );
        continue;
      }
      if (pendingTimeoutDuration && !val.startsWith("-")) {
        pendingTimeoutDuration = false;
        pushToken(val, tok.quoteChar);
        continue;
      }
      const cmdLower = baseCommandName(val);
      if (COMMAND_WRAPPER_NAMES.has(cmdLower)) {
        currentCmd = cmdLower;
        if (cmdLower === "timeout") pendingTimeoutDuration = true;
        pushToken(val, tok.quoteChar);
        continue;
      }
      if (
        val.startsWith("-") &&
        currentCmd &&
        COMMAND_WRAPPER_NAMES.has(currentCmd)
      ) {
        const valFlags = WRAPPER_VALUE_FLAGS[currentCmd];
        if (valFlags?.has(val)) {
          pendingWrapperValue = true;
        }
        pushToken(val, tok.quoteChar);
        continue;
      }
      currentCmd = cmdLower;
      atCommandPrefix = false;
      const scrubbedCmdTok = redactNestedStructuredString(
        val,
        depth + 1,
        tok.raw,
      );
      pushToken(scrubbedCmdTok, tok.quoteChar);
      continue;
    }

    // Prose-prefixed descriptions like "Run docker login -u me -p X": promote
    // the immediate command token after a leading verb so `-p`/`-a` context applies.
    if (
      currentCmd &&
      PROSE_LEAD_VERBS.has(currentCmd) &&
      !val.startsWith("-")
    ) {
      const candidateCmd = baseCommandName(val);
      if (
        SHORT_P_SECRET_COMMANDS.has(candidateCmd) ||
        SUBSHELL_COMMANDS.has(candidateCmd) ||
        COMMAND_WRAPPER_NAMES.has(candidateCmd) ||
        candidateCmd === "redis-cli" ||
        candidateCmd === "ldapsearch" ||
        candidateCmd === "curl"
      ) {
        currentCmd = candidateCmd;
        pushToken(val, tok.quoteChar);
        continue;
      }
    }

    // 3. Subshell script recursion (`bash -c "..."`, `sh -lc "..."`, `pwsh -Command "..."`)
    if (
      currentCmd &&
      SUBSHELL_COMMANDS.has(currentCmd) &&
      (/^-.*c$/.test(val) || /^-(?:c|command)$/i.test(val)) &&
      i + 1 < tokens.length &&
      !tokens[i + 1].isOperator
    ) {
      pushToken(val, tok.quoteChar);
      const scriptTok = tokens[i + 1];
      const redactedScript =
        depth < MAX_RECURSION_DEPTH
          ? redactPermissionCommand(scriptTok.value, depth + 1)
          : "[REDACTED]";
      pushToken(redactedScript, scriptTok.quoteChar ?? '"');
      i += 1;
      continue;
    }

    // 4. `openssl` style `pass:SECRET`
    if (/^pass:[\s\S]+$/i.test(val)) {
      pushToken("pass:[REDACTED]", undefined, "pass:[REDACTED]");
      continue;
    }

    // 5. HTTP Header flags (`-H`, `--header`, `--proxy-header`) — separated, attached, or `=`
    if (
      /^(?:-H|--header|--proxy-header)$/.test(val) &&
      i + 1 < tokens.length &&
      !tokens[i + 1].isOperator
    ) {
      pushToken(val, tok.quoteChar);
      const nextTok = tokens[i + 1];
      const scrubbed = redactHeaderValue(
        nextTok.value,
        nextTok.unclosedQuote,
        depth,
      );
      pushToken(scrubbed, nextTok.quoteChar ?? "'");
      i += 1;
      continue;
    }
    const attachedHeaderMatch = /^(-H|--(?:proxy-)?header=?)([\s\S]+)$/.exec(
      val,
    );
    if (
      attachedHeaderMatch &&
      (attachedHeaderMatch[1] === "-H" || attachedHeaderMatch[1].endsWith("="))
    ) {
      const [, prefix, headerBody] = attachedHeaderMatch;
      const scrubbed = redactHeaderValue(headerBody, tok.unclosedQuote, depth);
      const out = `${prefix}${formatShellTokenOutput(scrubbed, tok.quoteChar ?? '"')}`;
      pushToken(`${prefix}${scrubbed}`, undefined, out);
      continue;
    }

    // 6. Basic Auth flags (`-u`, `--user`, `--proxy-user`, `-U`) — separated, attached, or `=`
    if (
      /^(?:-u|-U|--user|--proxy-user)$/.test(val) &&
      i + 1 < tokens.length &&
      !tokens[i + 1].isOperator
    ) {
      pushToken(val, tok.quoteChar);
      const nextTok = tokens[i + 1];
      const scrubbed = redactUserPassValue(
        nextTok.value,
        nextTok.unclosedQuote,
      );
      pushToken(scrubbed, nextTok.quoteChar);
      i += 1;
      continue;
    }
    const assignUserMatch = /^(--(?:proxy-)?user=)([\s\S]+)$/.exec(val);
    if (assignUserMatch) {
      const [, prefix, userBody] = assignUserMatch;
      const scrubbed = redactUserPassValue(userBody, tok.unclosedQuote);
      pushToken(`${prefix}${scrubbed}`, tok.quoteChar);
      continue;
    }
    if (
      val.length > 2 &&
      (val.startsWith("-u") || val.startsWith("-U")) &&
      val.includes(":")
    ) {
      const prefix = val.slice(0, 2);
      const userBody = val.slice(2);
      const scrubbed = redactUserPassValue(userBody, tok.unclosedQuote);
      pushToken(`${prefix}${scrubbed}`, tok.quoteChar);
      continue;
    }

    // 7. Context-specific short secret flags (`-p`, `-a`, `-w`, `-b`) — separated & attached
    if (currentCmd && SHORT_P_SECRET_COMMANDS.has(currentCmd)) {
      if (val === "-p" && i + 1 < tokens.length && !tokens[i + 1].isOperator) {
        pushToken("-p", undefined, "-p");
        pushToken("[REDACTED]", undefined, "[REDACTED]");
        i += 1;
        continue;
      }
      if (val.length > 2 && val.startsWith("-p") && !val.startsWith("--")) {
        pushToken("-p[REDACTED]", undefined, "-p[REDACTED]");
        continue;
      }
    }
    if (currentCmd === "redis-cli") {
      if (val === "-a" && i + 1 < tokens.length && !tokens[i + 1].isOperator) {
        pushToken("-a", undefined, "-a");
        pushToken("[REDACTED]", undefined, "[REDACTED]");
        i += 1;
        continue;
      }
      if (val.length > 2 && val.startsWith("-a") && !val.startsWith("--")) {
        pushToken("-a[REDACTED]", undefined, "-a[REDACTED]");
        continue;
      }
    }
    if (currentCmd === "ldapsearch") {
      if (val === "-w" && i + 1 < tokens.length && !tokens[i + 1].isOperator) {
        pushToken("-w", undefined, "-w");
        pushToken("[REDACTED]", undefined, "[REDACTED]");
        i += 1;
        continue;
      }
      if (val.length > 2 && val.startsWith("-w") && !val.startsWith("--")) {
        pushToken("-w[REDACTED]", undefined, "-w[REDACTED]");
        continue;
      }
    }
    if (currentCmd === "curl") {
      if (val === "-b" && i + 1 < tokens.length && !tokens[i + 1].isOperator) {
        pushToken("-b", undefined, "-b");
        pushToken("[REDACTED]", undefined, "[REDACTED]");
        i += 1;
        continue;
      }
      if (val.length > 2 && val.startsWith("-b") && !val.startsWith("--")) {
        pushToken("-b[REDACTED]", undefined, "-b[REDACTED]");
        continue;
      }
    }

    // 8. Named sensitive CLI flags: assignment form (`--flag=X`, `--flag:X`, `-Ddb.password=X`)
    const flagAssignMatch = /^(--?[A-Za-z0-9_.-]+?)([=:])([\s\S]*)$/.exec(val);
    if (flagAssignMatch) {
      const [, flagName, sep, flagVal] = flagAssignMatch;
      if (isSensitiveIdentifier(flagName)) {
        pushToken(
          `${flagName}${sep}[REDACTED]`,
          undefined,
          `${flagName}${sep}[REDACTED]`,
        );
        continue;
      }
      const scrubbed = tok.unclosedQuote
        ? "[REDACTED]"
        : redactNestedStructuredString(flagVal, depth + 1);
      pushToken(`${flagName}${sep}${scrubbed}`, tok.quoteChar);
      continue;
    }

    // 9. Named sensitive CLI flags: separated form (`--client-secret X`, `--db-password X`, `-password X`)
    if (
      /^--?[A-Za-z0-9_.-]+$/.test(val) &&
      !BOOLEAN_NON_VALUE_FLAGS.has(val.toLowerCase()) &&
      isSensitiveIdentifier(val) &&
      i + 1 < tokens.length &&
      !tokens[i + 1].isOperator
    ) {
      pushToken(val, tok.quoteChar);
      pushToken("[REDACTED]", undefined, "[REDACTED]");
      i += 1;
      continue;
    }

    // 10. Nested JSON / array / URL / credential scrubbing + unclosed-quote Fail-Closed
    let scrubbed = redactNestedStructuredString(val, depth + 1, tok.raw);
    if (tok.unclosedQuote && scrubbed === val) {
      if (
        val.includes("=") ||
        val.includes(":") ||
        isSensitiveIdentifier(val)
      ) {
        scrubbed = "[REDACTED]";
      }
    }
    pushToken(scrubbed, tok.quoteChar);
  }

  return { rendered, values };
}

function sanitizeShellTokenStreamValues(
  tokens: readonly ShellToken[],
  depth: number,
): string[] {
  return sanitizeShellTokenStreamInternal(tokens, depth).values;
}

export function sanitizeShellTokenStream(
  tokens: readonly ShellToken[],
  depth = 0,
): string {
  return sanitizeShellTokenStreamInternal(tokens, depth)
    .rendered.join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Redacts a shell command string (Channel 2) using single-pass lexing,
 * command-context tracking, nested JSON/array/subshell recursion, and
 * fail-closed handling for truncated/unclosed secrets.
 */
export function redactPermissionCommand(command: string, depth = 0): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  if (depth > MAX_RECURSION_DEPTH) return "[REDACTED]";

  // Direct JSON array or JSON object passed as a command string.
  const directJson = tryRedactJsonString(trimmed, depth);
  if (
    directJson.matched &&
    (trimmed[0] === "{" ||
      trimmed[0] === "[" ||
      (trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') ||
      trimmed.startsWith('{\\"'))
  ) {
    return directJson.value;
  }

  const tokens = tokenizeShellCommand(trimmed);
  return redactSensitiveText(sanitizeShellTokenStream(tokens, depth));
}

/**
 * Channel 2 idempotent redactor for permission approval notice descriptions
 * and input summaries. Always redacts the FULL text BEFORE clamping length.
 */
export function redactPermissionSummary(
  raw: string,
  maxChars?: number,
): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  let scrubbed: string;
  const labeledCmd = /^(command:\s+)([\s\S]+)$/i.exec(trimmed);
  const labeledUrl = /^(url:\s+)([\s\S]+)$/i.exec(trimmed);
  const labeledPath = /^(path:\s+)([\s\S]+)$/i.exec(trimmed);

  if (labeledCmd) {
    scrubbed = `${labeledCmd[1]}${redactPermissionCommand(labeledCmd[2], 0)}`;
  } else if (labeledUrl) {
    scrubbed = `${labeledUrl[1]}${scrubUrlQueryAndCredentials(labeledUrl[2])}`;
  } else if (labeledPath) {
    scrubbed = `${labeledPath[1]}${redactSensitiveText(labeledPath[2])}`;
  } else {
    const withBackticksScrubbed = trimmed.replace(
      /`([^`\r\n]+)`/g,
      (_full, inner: string) => `\`${redactPermissionCommand(inner, 0)}\``,
    );
    scrubbed = redactPermissionCommand(withBackticksScrubbed, 0);
  }

  const collapsed = redactSensitiveText(scrubbed).replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (maxChars === undefined || collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// Permission Notice Detail Extraction
// ---------------------------------------------------------------------------

export function extractToolInput(req: unknown): Record<string, unknown> | null {
  if (!req || typeof req !== "object") return null;
  const r = req as Record<string, unknown>;
  const rawInput =
    r.input && typeof r.input === "object" && !Array.isArray(r.input)
      ? (r.input as Record<string, unknown>)
      : null;
  if (!rawInput) return null;
  const rawName =
    (typeof r.toolName === "string" && r.toolName) ||
    (typeof r.name === "string" && r.name) ||
    "";
  if (/(?:^|__|_|\/|:|\.)call_mcp_tool$/.test(rawName)) {
    const args = rawInput.Arguments ?? rawInput.arguments;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      return args as Record<string, unknown>;
    }
  }
  return rawInput;
}

function readRawNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim() ? value : null;
}

function arrayToShellTokens(rawParts: readonly unknown[]): ShellToken[] {
  const out: ShellToken[] = [];
  for (const part of rawParts) {
    if (typeof part !== "string") continue;
    out.push({
      value: part,
      raw: part,
      quoted: false,
      unclosedQuote: false,
      isOperator: false,
      fromArray: true,
    });
  }
  return out;
}

function extractRedactedCommandField(
  input: Record<string, unknown> | null,
  detail: unknown,
): string | null {
  const keys = ["command", "CommandLine", "cmd", "script"] as const;
  if (input) {
    for (const key of keys) {
      const val = input[key];
      if (typeof val === "string" && val.trim()) {
        const extraArray = Array.isArray(input.args)
          ? input.args
          : Array.isArray(input.argv)
            ? input.argv
            : null;
        if (extraArray && extraArray.length > 0) {
          // Combine command head + argv array into ONE unified token stream so
          // `{ command: "sshpass", args: ["-p", "X", ...] }` preserves context!
          const combinedTokens = [
            ...tokenizeShellCommand(val),
            ...arrayToShellTokens(extraArray),
          ];
          const sanitized = sanitizeShellTokenStream(combinedTokens, 0);
          if (sanitized) return sanitized;
        }
        const sanitized = redactPermissionCommand(val, 0);
        if (sanitized) return sanitized;
      } else if (Array.isArray(val) && val.length > 0) {
        const tokens = arrayToShellTokens(val);
        if (tokens.length > 0) {
          const sanitized = sanitizeShellTokenStream(tokens, 0);
          if (sanitized) return sanitized;
        }
      }
    }
  }
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    const d = detail as Record<string, unknown>;
    if (typeof d.command === "string" && d.command.trim()) {
      const sanitized = redactPermissionCommand(d.command, 0);
      if (sanitized) return sanitized;
    } else if (Array.isArray(d.command) && d.command.length > 0) {
      const tokens = arrayToShellTokens(d.command);
      if (tokens.length > 0) {
        const sanitized = sanitizeShellTokenStream(tokens, 0);
        if (sanitized) return sanitized;
      }
    }
  }
  return null;
}

function readPathLikeField(
  input: Record<string, unknown> | null,
): string | null {
  if (!input) return null;
  const keys = [
    "file_path",
    "filePath",
    "TargetFile",
    "target_file",
    "path",
    "Path",
    "directory",
    "dir",
  ] as const;
  for (const key of keys) {
    const raw = readRawNonEmptyString(input[key]);
    if (raw) return raw.replace(/\s+/g, " ").trim();
  }
  return null;
}

export function extractPermissionNoticeDetails(options: {
  pendingItem?: unknown;
  request?: unknown;
  toolName?: string | null;
}): { description?: string; inputSummary?: string } {
  const pendingObj =
    options.pendingItem && typeof options.pendingItem === "object"
      ? (options.pendingItem as Record<string, unknown>)
      : null;
  const reqObj =
    options.request && typeof options.request === "object"
      ? (options.request as Record<string, unknown>)
      : null;

  const toolLower = options.toolName?.trim().toLowerCase() ?? "";
  const rawDescription =
    readRawNonEmptyString(pendingObj?.description) ??
    readRawNonEmptyString(reqObj?.description) ??
    (() => {
      const title =
        readRawNonEmptyString(pendingObj?.title) ??
        readRawNonEmptyString(reqObj?.title);
      if (!title) return null;
      return title.trim().toLowerCase() === toolLower ? null : title;
    })();
  const description = rawDescription
    ? redactPermissionSummary(rawDescription, PERMISSION_DESCRIPTION_MAX_CHARS)
    : undefined;

  const input =
    extractToolInput(pendingObj) ?? extractToolInput(reqObj) ?? null;
  const detail = pendingObj?.detail ?? reqObj?.detail;

  let inputSummary: string | undefined;
  const redactedCommand = extractRedactedCommandField(input, detail);
  const targetPath = readPathLikeField(input);
  const rawUrl =
    readRawNonEmptyString(input?.url) ?? readRawNonEmptyString(input?.uri);

  if (redactedCommand) {
    // Full redaction already ran above; only normalize & clamp at the end.
    const full = `command: ${redactedCommand}`.replace(/\s+/g, " ").trim();
    inputSummary =
      full.length <= PERMISSION_INPUT_SUMMARY_MAX_CHARS
        ? full
        : `${full.slice(0, PERMISSION_INPUT_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
  } else if (targetPath) {
    inputSummary = redactPermissionSummary(
      `path: ${targetPath}`,
      PERMISSION_INPUT_SUMMARY_MAX_CHARS,
    );
  } else if (rawUrl) {
    inputSummary = redactPermissionSummary(
      `url: ${rawUrl}`,
      PERMISSION_INPUT_SUMMARY_MAX_CHARS,
    );
  } else if (input) {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(input)) {
      if (parts.length >= 2) break;
      if (isSensitiveIdentifier(key)) {
        parts.push(`${key}: [REDACTED]`);
        continue;
      }
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        const rendered = redactPermissionSummary(String(value));
        if (rendered) parts.push(`${key}: ${rendered}`);
      } else if (value && typeof value === "object") {
        try {
          const redactedObj = redactJsonValueRecursive(value, 0, key);
          const rendered = JSON.stringify(redactedObj);
          if (rendered) parts.push(`${key}: ${rendered}`);
        } catch {
          // Skip non-serializable values
        }
      }
    }
    if (parts.length > 0) {
      const full = parts.join(", ").replace(/\s+/g, " ").trim();
      inputSummary =
        full.length <= PERMISSION_INPUT_SUMMARY_MAX_CHARS
          ? full
          : `${full.slice(0, PERMISSION_INPUT_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
    }
  }

  return {
    ...(description ? { description } : {}),
    ...(inputSummary ? { inputSummary } : {}),
  };
}
