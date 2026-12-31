import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveConfigDir, resolveProjectKey } from "../server/config-store.ts";
import {
  clearWorktreePermissionCaches,
  evaluateClaudeWorktreeBypassPermission,
  isAmbiguousWindowsPath,
  isSensitiveOrProtectedPath,
  loadClaudePermissionRules,
  resolveGitWorktreeContext,
} from "../server/worktree-permissions.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createTempWorktreeFixture(t: test.TestContext): {
  rootDir: string;
  homeDir: string;
  mainRepo: string;
  worktree: string;
  worktreeSubdir: string;
  outsideDir: string;
} {
  const rootDir = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), "paseo-wt-perm-")),
  );
  t.after(() => {
    clearWorktreePermissionCaches();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const homeDir = path.join(rootDir, "home");
  const mainRepo = path.join(rootDir, "repo 团队");
  const outsideDir = path.join(rootDir, "outside");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(path.join(mainRepo, "packages", "app"), { recursive: true });
  mkdirSync(path.join(mainRepo, "docs"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(path.join(mainRepo, "README.md"), "# Test Repo\n");
  writeFileSync(
    path.join(mainRepo, ".env.example"),
    "API_URL=http://localhost\n",
  );
  writeFileSync(path.join(mainRepo, "docs", "guide.md"), "Guide\n");
  writeFileSync(path.join(mainRepo, "docs", "restricted.md"), "Restricted\n");
  writeFileSync(
    path.join(mainRepo, "packages", "app", "index.js"),
    "export const x = 1;\n",
  );
  writeFileSync(path.join(outsideDir, "secret-outside.txt"), "outside\n");

  git(mainRepo, ["init", "-b", "main"]);
  git(mainRepo, ["add", "."]);
  git(mainRepo, ["commit", "-m", "initial"]);

  const worktree = path.join(mainRepo, ".worktrees", "wt1");
  git(mainRepo, ["worktree", "add", "-b", "feat/wt1", worktree, "HEAD"]);
  const worktreeSubdir = path.join(worktree, "packages", "app");

  clearWorktreePermissionCaches();
  return { rootDir, homeDir, mainRepo, worktree, worktreeSubdir, outsideDir };
}

test("Windows path checks distinguish drive paths from ambiguous host and shell paths", () => {
  for (const target of [
    "D:\\团队 Repo\\app.ts",
    "d:/团队 Repo/app.ts",
    ".\\app.ts",
    "../file",
  ]) {
    assert.equal(isAmbiguousWindowsPath(target), false, target);
  }
  for (const target of [
    "D:relative",
    "/tmp/a",
    "/c/repo",
    "\\repo",
    "\\\\host\\share",
    "\\\\?\\D:\\repo",
    "app.ts:data",
    "D:/app.ts:stream",
    "D:\\project\\NUL.txt",
    "COM1",
    "foo.\\file",
    "foo ",
  ]) {
    assert.equal(isAmbiguousWindowsPath(target), true, target);
  }
});

test("resolveGitWorktreeContext distinguishes real git worktrees from main checkouts and submodules", (t) => {
  const fx = createTempWorktreeFixture(t);

  // Main repo checkout (`.git` directory) -> null
  assert.equal(resolveGitWorktreeContext(fx.mainRepo), null);
  assert.equal(resolveGitWorktreeContext(path.join(fx.mainRepo, "docs")), null);

  // Real worktree root and nested subdirectory -> valid context
  const ctxRoot = resolveGitWorktreeContext(fx.worktree);
  assert.ok(ctxRoot);
  assert.equal(ctxRoot.worktreeRoot, fx.worktree);
  assert.equal(ctxRoot.mainRepoRoot, fx.mainRepo);
  assert.equal(ctxRoot.gitCommonDir, path.join(fx.mainRepo, ".git"));

  const ctxSub = resolveGitWorktreeContext(fx.worktreeSubdir);
  assert.ok(ctxSub);
  assert.equal(ctxSub.worktreeRoot, fx.worktree);
  assert.equal(ctxSub.mainRepoRoot, fx.mainRepo);
  assert.equal(resolveProjectKey(fx.worktreeSubdir), fx.mainRepo);
  assert.equal(resolveProjectKey(fx.mainRepo), fx.mainRepo);

  // Fake git submodule (`.git` file pointing to `.git/modules/sub` without `commondir`) -> null
  const fakeSub = path.join(fx.rootDir, "fake-submodule");
  const fakeModulesDir = path.join(fx.mainRepo, ".git", "modules", "sub");
  mkdirSync(fakeSub, { recursive: true });
  mkdirSync(fakeModulesDir, { recursive: true });
  writeFileSync(path.join(fakeSub, ".git"), `gitdir: ${fakeModulesDir}\n`);
  assert.equal(resolveGitWorktreeContext(fakeSub), null);
});

test("loadClaudePermissionRules merges user/main/worktree settings and invalidates on file change", (t) => {
  const fx = createTempWorktreeFixture(t);
  const ctx = resolveGitWorktreeContext(fx.worktree)!;

  mkdirSync(path.join(fx.homeDir, ".claude"), { recursive: true });
  mkdirSync(path.join(fx.mainRepo, ".claude"), { recursive: true });
  mkdirSync(path.join(fx.worktree, ".claude"), { recursive: true });

  writeFileSync(
    path.join(fx.homeDir, ".claude", "settings.json"),
    "\uFEFF" +
      JSON.stringify({
        permissions: {
          ask: ["Bash(cargo clean *)", "Read(!**/.env.example)"],
          deny: ["Read(**/.env)"],
        },
      }),
  );
  writeFileSync(
    path.join(fx.mainRepo, ".claude", "settings.local.json"),
    JSON.stringify({
      permissions: {
        ask: ["Read(docs/restricted.md)"],
      },
    }),
  );

  const rules1 = loadClaudePermissionRules(ctx, fx.homeDir);
  assert.equal(rules1.blockReadsOutsideWorkingDirectories, false);
  assert.equal(rules1.ask.length, 2); // Negation rule `!` excluded
  assert.equal(rules1.deny.length, 1);

  // Mutate worktree settings.local.json -> cache must pick up the new rule immediately
  writeFileSync(
    path.join(fx.worktree, ".claude", "settings.local.json"),
    JSON.stringify({
      permissions: {
        blockReadsOutsideWorkingDirectories: true,
        ask: ["Bash(echo TRIGGER_ASK *)"],
      },
    }),
  );
  const rules2 = loadClaudePermissionRules(ctx, fx.homeDir);
  assert.equal(rules2.blockReadsOutsideWorkingDirectories, true);
  assert.equal(rules2.ask.length, 3);
});

test("evaluateClaudeWorktreeBypassPermission allows verified safe worktree false positives", (t) => {
  const fx = createTempWorktreeFixture(t);
  const reportsDir = path.join(resolveConfigDir(), "reports");
  mkdirSync(reportsDir, { recursive: true });
  const reportFile = path.join(reportsDir, "reply-test.md");
  writeFileSync(reportFile, "report\n");

  const evalReq = (
    toolName: string,
    input: Record<string, unknown>,
    role: string = "developer",
    cwd: string = fx.worktree,
  ) =>
    evaluateClaudeWorktreeBypassPermission({
      isTeamSubagent: true,
      provider: "claude",
      modeId: "bypassPermissions",
      role,
      cwd,
      request: { kind: "tool", name: toolName, input },
      toolName,
      homeDir: fx.homeDir,
    });

  // 1. Compound Bash with cd, export, subshell, pipeline, and test run
  assert.equal(
    evalReq("Bash", {
      command: `cd "${fx.worktreeSubdir.replaceAll("\\", "/")}" && export SKIP_DOTENV=true; (node --version 2>&1 | tail -n 5)`,
    }).allow,
    true,
  );

  // 2. Read-only git with command substitution `$(git merge-base ...)` + pipe
  assert.equal(
    evalReq(
      "Bash",
      {
        command: `git diff $(git merge-base HEAD main) -- packages/app | head -n 40`,
      },
      "code-reviewer",
    ).allow,
    true,
  );

  // 3. Cross-worktree Read/Grep/Glob of main repo, `.env.example`, and plugin reports dir
  assert.equal(
    evalReq(
      "Read",
      { file_path: path.join(fx.mainRepo, "README.md") },
      "code-reviewer",
    ).allow,
    true,
  );
  assert.equal(
    evalReq(
      "Read",
      { file_path: path.join(fx.mainRepo, ".env.example") },
      "code-reviewer",
    ).allow,
    true,
  );
  assert.equal(
    evalReq("Read", { file_path: reportFile }, "code-reviewer").allow,
    true,
  );
  assert.equal(
    evalReq("Grep", { path: fx.mainRepo, pattern: "Test" }, "expert").allow,
    true,
  );

  // 4. Use native, canonical scratch paths, including spaces and non-ASCII characters.
  const scratch = path.join(fx.rootDir, "review 验证").replaceAll("\\", "/");
  assert.equal(
    evalReq(
      "Bash",
      { command: `mkdir -p "${scratch}" && echo ok > "${scratch}/out.txt"` },
      "code-reviewer",
    ).allow,
    true,
  );
  assert.equal(
    evalReq("Bash", { command: `rm -rf "${scratch}"` }, "code-reviewer").allow,
    true,
  );
  const systemTmp = realpathSync.native(os.tmpdir()).replaceAll("\\", "/");
  assert.equal(
    evalReq("Bash", { command: `rm -rf "${systemTmp}"` }).allow,
    false,
  );
  assert.equal(
    evalReq("Bash", { command: "rm -rf /tmp/r1rev" }, "code-reviewer").allow,
    process.platform !== "win32",
  );
  const nativeScratch = path
    .join(os.tmpdir(), "review tmp")
    .replaceAll("\\", "/");
  assert.equal(
    evalReq("Bash", { command: `rm -rf "${nativeScratch}"` }, "code-reviewer")
      .allow,
    true,
  );
  for (const command of [
    "pwsh -Command Get-Location",
    "powershell.exe -NoProfile",
    "cmd.exe /c dir",
    "wsl.exe pwd",
  ]) {
    assert.equal(evalReq("Bash", { command }).allow, false, command);
  }
  if (process.platform === "win32") {
    for (const command of [
      "cat C:relative",
      "cd /c/other",
      "cat C:\\repo\\file",
      "echo ok > /tmp/file",
      "git.exe status",
    ]) {
      assert.equal(evalReq("Bash", { command }).allow, false, command);
    }
    assert.equal(
      evalReq("Write", { file_path: "README.md:stream" }).allow,
      false,
    );
    assert.equal(evalReq("Read", { file_path: "/tmp/file" }).allow, false);
  }

  // 5. Developer Edit/Write strictly inside worktreeRoot (existing & newly created files)
  assert.equal(
    evalReq(
      "Edit",
      { file_path: path.join(fx.worktree, "packages", "app", "index.js") },
      "developer",
    ).allow,
    true,
  );
  assert.equal(
    evalReq(
      "Write",
      { file_path: path.join(fx.worktree, "packages", "app", "new-file.js") },
      "developer",
    ).allow,
    true,
  );
  assert.equal(
    evalReq(
      "MultiEdit",
      { file_path: path.join(fx.worktree, "README.md") },
      "devops",
    ).allow,
    true,
  );
});

test("evaluateClaudeWorktreeBypassPermission strictly fail-closes on policy rules, secrets, redlines, role boundaries, and escape vectors", (t) => {
  const fx = createTempWorktreeFixture(t);

  mkdirSync(path.join(fx.mainRepo, ".claude"), { recursive: true });
  writeFileSync(
    path.join(fx.mainRepo, ".claude", "settings.json"),
    JSON.stringify({
      permissions: {
        ask: [
          "Bash(cargo clean *)",
          "Bash(echo TRIGGER_ASK *)",
          "Read(docs/restricted.md)",
        ],
        deny: ["Bash(forbidden-cmd *)"],
      },
    }),
  );

  // Junctions also work on Windows without file symlink privileges.
  symlinkSync(fx.mainRepo, path.join(fx.worktree, "link-main"), "junction");
  symlinkSync(
    path.dirname(process.execPath),
    path.join(fx.worktree, "link-outside"),
    "junction",
  );
  const linkedReadme = path.join(fx.worktree, "link-main", "README.md");
  const linkedOutside = path.join(
    fx.worktree,
    "link-outside",
    path.basename(process.execPath),
  );

  const check = (
    overrides: Partial<
      Parameters<typeof evaluateClaudeWorktreeBypassPermission>[0]
    > & {
      toolName?: string | null;
      command?: string;
      filePath?: string;
    },
  ) => {
    const toolName =
      overrides.toolName === undefined ? "Bash" : overrides.toolName;
    const input =
      overrides.request?.input ??
      (overrides.command !== undefined
        ? { command: overrides.command }
        : overrides.filePath !== undefined
          ? { file_path: overrides.filePath }
          : {});
    return evaluateClaudeWorktreeBypassPermission({
      isTeamSubagent: overrides.isTeamSubagent ?? true,
      provider: overrides.provider ?? "claude",
      modeId:
        overrides.modeId === undefined ? "bypassPermissions" : overrides.modeId,
      role: overrides.role ?? "developer",
      cwd: overrides.cwd ?? fx.worktree,
      request: {
        kind: "tool",
        name: toolName ?? undefined,
        input,
        ...(overrides.request ?? {}),
      },
      toolName,
      homeDir: fx.homeDir,
    });
  };

  // A. Scope / identity / mode gates
  assert.equal(check({ isTeamSubagent: false, command: "ls" }).allow, false);
  assert.equal(check({ provider: "codex", command: "ls" }).allow, false);
  assert.equal(check({ modeId: "auto", command: "ls" }).allow, false);
  assert.equal(check({ modeId: "acceptEdits", command: "ls" }).allow, false);
  assert.equal(check({ modeId: null, command: "ls" }).allow, false);
  assert.equal(check({ cwd: fx.mainRepo, command: "ls" }).allow, false);
  assert.equal(
    check({
      request: { kind: "plan", name: "ExitPlanMode" },
      toolName: "ExitPlanMode",
    }).allow,
    false,
  );
  assert.equal(
    check({
      request: { kind: "tool", mcp: { server: "paseo" } },
      toolName: "mcp_paseo_list_agents",
    }).allow,
    false,
  );

  // B. Explicit PreToolUse hook / ask metadata / descriptions
  assert.equal(
    check({
      command: "echo ok",
      request: {
        kind: "tool",
        description: "guard-secrets PreToolUse hook requested confirmation",
        input: { command: "echo ok" },
      },
    }).allow,
    false,
  );
  assert.equal(
    check({
      command: "echo ok",
      request: {
        kind: "tool",
        metadata: { matchedAskRule: "Bash(echo *)" },
        input: { command: "echo ok" },
      },
    }).allow,
    false,
  );

  // C. Loaded `.claude/settings.json` ask/deny rules even inside compound pipelines
  assert.equal(check({ command: "echo ok && cargo clean" }).allow, false);
  assert.equal(
    check({
      command: `cd "${fx.worktreeSubdir.replaceAll("\\", "/")}" && echo TRIGGER_ASK 1`,
    }).allow,
    false,
  );
  assert.equal(check({ command: "true && forbidden-cmd arg" }).allow, false);
  assert.equal(
    check({
      toolName: "Read",
      filePath: path.join(fx.worktree, "docs", "restricted.md"),
    }).allow,
    false,
  );

  // D. Secret / protected paths in Read, Write, and Bash
  assert.equal(isSensitiveOrProtectedPath("/repo/.env"), true);
  assert.equal(isSensitiveOrProtectedPath("/repo/.env.local"), true);
  assert.equal(isSensitiveOrProtectedPath("C:\\project\\.envrc"), true);
  assert.equal(isSensitiveOrProtectedPath("/repo/.env.example"), false);
  assert.equal(
    check({ toolName: "Read", filePath: path.join(fx.worktree, ".env") }).allow,
    false,
  );
  assert.equal(
    check({ toolName: "Read", filePath: path.join(fx.worktree, ".env.local") })
      .allow,
    false,
  );
  assert.equal(
    check({
      toolName: "Read",
      filePath: path.join(fx.homeDir, ".ssh", "id_ed25519"),
    }).allow,
    false,
  );
  assert.equal(
    check({
      toolName: "Read",
      filePath: path.join(fx.mainRepo, ".git", "config"),
    }).allow,
    false,
  );
  assert.equal(
    check({
      toolName: "Read",
      filePath: path.join(fx.mainRepo, ".claude", "settings.json"),
    }).allow,
    false,
  );
  assert.equal(check({ command: "cat .env.production" }).allow, false);
  assert.equal(check({ command: "cat server.pem" }).allow, false);
  assert.equal(
    check({ command: "cat .claude/hooks/guard-secrets.js" }).allow,
    false,
  );

  // E. Env dumping & dangerous env overrides
  for (const cmd of [
    "export",
    "export -p",
    "env",
    "printenv",
    "set",
    "LD_PRELOAD=/tmp/a.so ls",
    "export NODE_OPTIONS=--require=/tmp/x && ls",
    "node -e 'console.log(process.env)'",
    "python3 -c 'import os; print(os.environ)'",
  ]) {
    assert.equal(check({ command: cmd }).allow, false, `must reject: ${cmd}`);
  }

  // F. Nested shells, subshell/pipeline cd-leak attacks, git -c injection, & syntax escape vectors
  for (const cmd of [
    "bash -c 'echo ok'",
    "sh -c 'ls'",
    "ls | xargs rm",
    "find . -exec cat {} \\;",
    "find . -delete",
    "echo `whoami`",
    "cat <(ls)",
    "echo 'unclosed",
    "sleep 10 &",
    "cat <<EOF\nhi\nEOF",
    "git -c core.pager='rm -rf /' status",
    "(cd /tmp && true) && rm -rf packages",
    "cd /tmp && rm -rf relative_dir",
    `cd "${fx.mainRepo.replaceAll("\\", "/")}" && sed -i 's/Test/Hacked/' README.md`,
    `cd "${fx.mainRepo.replaceAll("\\", "/")}" && mv README.md README.bak`,
    `cd "${fx.mainRepo.replaceAll("\\", "/")}" && echo hi > README.md`,
  ]) {
    assert.equal(check({ command: cmd }).allow, false, `must reject: ${cmd}`);
  }

  // G. Destructive / network / deploy / live-smoke / git-mutation redlines
  for (const cmd of [
    "rm -rf .",
    "rm -rf /tmp",
    "rm -rf /tmp/..",
    `rm -rf "${fx.mainRepo.replaceAll("\\", "/")}"`,
    `rm -rf "${fx.rootDir.replaceAll("\\", "/")}"`,
    "git commit -m test",
    "git push origin main",
    "git reset --hard HEAD",
    "git branch -D feat/wt1",
    "curl https://example.com",
    "ssh user@host",
    "./ops/deploy-production.sh",
    "./ops/deploy-rust-production.sh",
    "node deploy/vps.js",
    "npm run vps",
    "npm run live-smoke",
    "npm run drop:redis",
    "npm publish",
  ]) {
    assert.equal(check({ command: cmd }).allow, false, `must reject: ${cmd}`);
  }

  // H. Role boundaries & symlink escapes
  assert.equal(
    check({
      role: "code-reviewer",
      toolName: "Edit",
      filePath: path.join(fx.worktree, "README.md"),
    }).allow,
    false,
  );
  assert.equal(
    check({
      role: "code-reviewer",
      command: "rm README.md",
    }).allow,
    false,
  );
  assert.equal(
    check({
      role: "code-reviewer",
      command: "sed -i 's/a/b/' README.md",
    }).allow,
    false,
  );
  assert.equal(
    check({
      role: "developer",
      toolName: "Edit",
      filePath: path.join(fx.mainRepo, "README.md"),
    }).allow,
    false,
  );
  // Symlink inside worktree pointing to mainRepo: Read allowed, Edit MUST FAIL!
  assert.equal(
    check({
      role: "developer",
      toolName: "Read",
      filePath: linkedReadme,
    }).allow,
    true,
  );
  assert.equal(
    check({
      role: "developer",
      toolName: "Edit",
      filePath: linkedReadme,
    }).allow,
    false,
  );
  // Symlink inside worktree pointing outside repo: BOTH Read and Edit MUST FAIL!
  assert.equal(
    check({
      role: "developer",
      toolName: "Read",
      filePath: linkedOutside,
    }).allow,
    false,
  );
  assert.equal(
    check({
      role: "developer",
      toolName: "Edit",
      filePath: linkedOutside,
    }).allow,
    false,
  );

  // I. Respect `blockReadsOutsideWorkingDirectories: true`
  mkdirSync(path.join(fx.worktree, ".claude"), { recursive: true });
  writeFileSync(
    path.join(fx.worktree, ".claude", "settings.local.json"),
    JSON.stringify({
      permissions: { blockReadsOutsideWorkingDirectories: true },
    }),
  );
  assert.equal(
    check({
      role: "code-reviewer",
      toolName: "Read",
      filePath: path.join(fx.mainRepo, "README.md"),
    }).allow,
    false,
  );
  assert.equal(
    check({
      role: "code-reviewer",
      command: `cd "${fx.mainRepo.replaceAll("\\", "/")}" && ls`,
    }).allow,
    false,
  );
});
