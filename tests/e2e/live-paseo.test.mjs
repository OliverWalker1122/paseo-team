/**
 * Level 3 Live Paseo E2E Acceptance Smoke Test for `paseo-team` v7.
 *
 * Exercises the exact composer Team toggle flow on a real Paseo daemon:
 * creates a brand-new chat with `metadata: { "paseo-team.enabled": true }`,
 * sends a plain natural-language prompt (NO `/paseo-team` prefix, ZERO `ToolSearch`
 * for plugin state tools!), and verifies the coordinator dispatches real Developer
 * and Code Reviewer subagents via `paseo_team_dispatch`.
 *
 * Usage:
 *   Set PASEO_E2E_CWD to a disposable workspace, then run npm run test:e2e.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const LIVE_ENABLED =
  process.argv.includes("--live") || process.env.PASEO_E2E_LIVE === "1";
const PASEO_HOME =
  process.env.PASEO_E2E_HOME || path.join(os.homedir(), ".paseo");
const TIMEOUT_MS = Number(process.env.PASEO_E2E_TIMEOUT_MS || 420_000);
const POLL_MS = 4_000;

function resolvePaseoBinaryRealpath() {
  if (process.platform === "win32") {
    // Avoid decoding where.exe output through the active console code page.
    // Run npm's JS entry directly so paths never pass through cmd.exe.
    for (const item of (process.env.PATH ?? "").split(path.delimiter)) {
      const dir = item.replace(/^"(.*)"$/, "$1");
      if (!path.isAbsolute(dir)) continue;
      const exe = path.join(dir, "paseo.exe");
      if (existsSync(exe)) return realpathSync.native(exe);
      if (!existsSync(path.join(dir, "paseo.cmd"))) continue;
      const modules =
        path.basename(dir) === ".bin"
          ? path.dirname(dir)
          : path.join(dir, "node_modules");
      const entry = path.join(modules, "@getpaseo", "cli", "bin", "paseo");
      if (existsSync(entry)) return realpathSync.native(entry);
    }
    throw new Error(
      "Cannot locate the Windows Paseo CLI executable or npm entry.",
    );
  }
  const paseoBin = execFileSync("which", ["paseo"], {
    encoding: "utf8",
  }).trim();
  return realpathSync(paseoBin);
}

function runPaseo(cli, args) {
  const env = process.env.PASEO_E2E_HOME
    ? { ...process.env, PASEO_HOME }
    : undefined;
  const useNode = process.platform === "win32" && !/\.exe$/i.test(cli);
  return execFileSync(
    useNode ? process.execPath : cli,
    useNode ? [cli, ...args] : args,
    {
      encoding: "utf8",
      windowsHide: true,
      ...(env ? { env } : {}),
    },
  );
}

async function importClientNodeModule(cliRealpath) {
  const cliRequire = createRequire(cliRealpath);
  try {
    const resolved = cliRequire.resolve("@getpaseo/client/node");
    return await import(pathToFileURL(resolved).href);
  } catch {
    // Fall back to local node_modules or direct sibling layout
  }
  const cliDist = path.dirname(cliRealpath);
  for (const candidate of [
    path.join(
      cliDist,
      "..",
      "node_modules",
      "@getpaseo",
      "client",
      "dist",
      "node",
      "index.js",
    ),
    path.join(
      cliDist,
      "..",
      "..",
      "@getpaseo",
      "client",
      "dist",
      "node",
      "index.js",
    ),
  ]) {
    if (existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
  }
  return await import("@getpaseo/client/node");
}

function resolveLegacyCliClientPath(cliRealpath) {
  if (
    process.env.PASEO_CLI_CLIENT &&
    existsSync(process.env.PASEO_CLI_CLIENT)
  ) {
    return process.env.PASEO_CLI_CLIENT;
  }
  const pkgDist = path.dirname(cliRealpath);
  for (const candidate of [
    path.join(pkgDist, "utils", "client.js"),
    path.join(pkgDist, "..", "dist", "utils", "client.js"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function connectLiveDaemon(cliRealpath) {
  if (process.env.PASEO_CLI_CLIENT) {
    const legacyPath = resolveLegacyCliClientPath(cliRealpath);
    if (!legacyPath) {
      throw new Error(
        `PASEO_CLI_CLIENT not found: ${process.env.PASEO_CLI_CLIENT}`,
      );
    }
    const clientMod = await import(pathToFileURL(legacyPath).href);
    return await clientMod.connectToDaemon({
      target: { kind: "instance", home: PASEO_HOME },
    });
  }

  const status = JSON.parse(
    runPaseo(cliRealpath, ["daemon", "status", "--json"]),
  );
  const endpoint =
    process.env.PASEO_E2E_ENDPOINT?.trim() ||
    status?.ownerEndpoint ||
    status?.listen;
  if (endpoint) {
    const clientNode = await importClientNodeModule(cliRealpath);
    if (typeof clientNode.createHostClient === "function") {
      const client = clientNode.createHostClient(String(endpoint), {
        clientId: "paseo-team-e2e",
        clientType: "cli",
        reconnect: { enabled: false },
      });
      await client.connect();
      return client;
    }
  }

  // Fallback for pre-0.23 @getpaseo/cli layouts without ownerEndpoint support
  const legacyPath = resolveLegacyCliClientPath(cliRealpath);
  if (legacyPath) {
    const clientMod = await import(pathToFileURL(legacyPath).href);
    return await clientMod.connectToDaemon({
      target: { kind: "instance", home: PASEO_HOME },
    });
  }
  throw new Error(
    "Could not connect to Paseo daemon; ensure `paseo daemon status --json` succeeds or set PASEO_E2E_ENDPOINT.",
  );
}

function assertPluginRunning(cli) {
  const out = runPaseo(cli, ["plugin", "ls"]);
  const line = out.split(/\r?\n/).find((l) => l.includes("paseo-team"));
  assert.ok(line, "paseo-team plugin must be installed in Paseo");
  assert.match(line, /\brunning\b/, `paseo-team must be running, got: ${line}`);
}

async function resolveWorkspaceId(client, cwd) {
  if (process.env.PASEO_E2E_WORKSPACE_ID) {
    return process.env.PASEO_E2E_WORKSPACE_ID;
  }
  const res = await client.fetchWorkspaces();
  const entries = res?.entries ?? res?.workspaces ?? res?.items ?? res;
  const normalized = realpathSync(cwd);
  for (const entry of Array.isArray(entries) ? entries : []) {
    const dir =
      entry?.workspaceDirectory ??
      entry?.directory ??
      entry?.cwd ??
      entry?.workspace?.workspaceDirectory ??
      entry?.workspace?.directory;
    if (!dir) continue;
    try {
      if (realpathSync(String(dir)) === normalized) {
        return entry?.id ?? entry?.workspace?.id;
      }
    } catch {
      if (path.resolve(String(dir)) === normalized) {
        return entry?.id ?? entry?.workspace?.id;
      }
    }
  }
  throw new Error(`No Paseo workspace found for ${cwd}`);
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

test(
  "L3 live Paseo E2E: composer Team toggle metadata starts team directly on Turn 1 and spawns Developer + Reviewers",
  { skip: !LIVE_ENABLED, timeout: TIMEOUT_MS + 60_000 },
  async () => {
    const workspace = process.env.PASEO_E2E_CWD?.trim();
    assert.ok(
      workspace && existsSync(workspace),
      "Set PASEO_E2E_CWD to an existing workspace",
    );
    const cwd = path.resolve(workspace);
    const cli = resolvePaseoBinaryRealpath();
    assertPluginRunning(cli);
    const client = await connectLiveDaemon(cli);
    const workspaceId = await resolveWorkspaceId(client, cwd);
    const probeFile = path.join(cwd, `.paseo-team-l3-${Date.now()}.txt`);
    writeFileSync(probeFile, "before=v7\n", "utf8");

    const e2eProvider = process.env.PASEO_E2E_PROVIDER?.trim() || "claude";
    const e2eModel = process.env.PASEO_E2E_MODEL?.trim();

    let coordId = null;
    const spawnedIds = [];
    try {
      const created = await client.createAgent({
        workspaceId,
        config: {
          provider: e2eProvider,
          ...(e2eModel ? { model: e2eModel } : {}),
          cwd,
          modeId: "auto",
          thinkingOptionId: "high",
        },
        title: "[L3 E2E v7] Team Toggle Smoke",
        background: false,
        metadata: { "paseo-team.enabled": true },
      });
      coordId = created?.id ?? created?.agent?.id;
      assert.ok(coordId, "expected coordinator agent id");

      await client.sendAgentMessage(
        coordId,
        `Edit only the single temporary file ${path.basename(probeFile)}: replace its contents with "after=v7" followed by a newline. Do not edit any other file, do not add tests, and do not run git commit. with review`,
      );

      const deadline = Date.now() + TIMEOUT_MS;
      let children = [];
      let done = false;
      while (Date.now() < deadline) {
        const listed = await client.fetchAgents({
          filter: { cwd },
          page: { limit: 50 },
        });
        const all = (listed?.entries ?? listed?.agents ?? [])
          .map((e) => e?.agent ?? e)
          .filter(Boolean);
        const coord = all.find((a) => a.id === coordId);
        children = all.filter(
          (a) =>
            a.parentAgentId === coordId ||
            a.labels?.["paseo.parent-agent-id"] === coordId,
        );
        for (const c of children) {
          if (!spawnedIds.includes(c.id)) spawnedIds.push(c.id);
        }
        const allIdle =
          Boolean(coord?.lastUserMessageAt) &&
          coord?.status === "idle" &&
          children.length >= 2 &&
          children.every((c) => c.status === "idle" || c.status === "closed");
        if (
          allIdle &&
          existsSync(probeFile) &&
          /^after=v7\r?\n$/.test(readFileSync(probeFile, "utf8"))
        ) {
          done = true;
          break;
        }
        await sleep(POLL_MS);
      }

      assert.equal(
        done,
        true,
        `expected coordinator to finish via Developer + Reviewers (children=${children.length})`,
      );
      assert.match(readFileSync(probeFile, "utf8"), /^after=v7\r?\n$/);
      assert.ok(
        children.some(
          (c) =>
            c.labels?.["paseo-team.role"] === "developer" ||
            /developer/i.test(c.title ?? ""),
        ),
        "expected Developer subagent",
      );
      assert.ok(
        children.some(
          (c) =>
            c.labels?.["paseo-team.role"] === "code-reviewer" ||
            /review/i.test(c.title ?? ""),
        ),
        "expected Code Reviewer subagent",
      );
    } finally {
      rmSync(probeFile, { force: true });
      const toArchive = [coordId, ...spawnedIds].filter(Boolean);
      for (const id of toArchive) {
        try {
          await client.archiveAgent?.(id);
        } catch {
          // Best-effort cleanup
        }
      }
      await client.close?.();
    }
  },
);
