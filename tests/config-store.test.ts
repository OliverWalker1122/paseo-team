import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FocusSchema, TeamPresetSchema } from "../shared/contracts.ts";
import {
  AUTO_MODEL,
  DEFAULT_COORDINATOR_AUTO_COMPACT_SCOPE,
  DEFAULT_COORDINATOR_AUTO_COMPACT_TOKENS,
  configRevision,
  createEmptyConfig,
  defaultConfigPath,
  loadConfig,
  migrateConfig,
  normalizeCoordinatorAutoCompactScope,
  normalizeCoordinatorAutoCompactTokens,
  normalizeRoleSpec,
  resolveEffectiveTeam,
  resolveProjectKey,
  saveConfig,
} from "../server/config-store.ts";

test("speed survives config round trips and distinguishes otherwise identical review seats", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-team-speed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const model = "claude/opus";
  const config = migrateConfig({
    teams: {
      A: {
        developer: {
          model,
          speed: true,
          fallbacks: [{ model: "codex/gpt", speed: "fast" }],
        },
        expert: { model, speed: { plan_mode: true } },
        codeReviewers: [{ model, speed: false }],
        planReviewers: [{ model }],
      },
    },
    coordinatorFailover: {
      strategy: "handoff",
      fallbacks: [{ model, speed: false }],
    },
  });
  saveConfig(config, file);
  const loaded = loadConfig(file).config;
  assert.deepEqual(loaded, config);
  const team = loaded.teams.A;
  assert.equal(team.developer.speed, true);
  assert.equal(team.developer.fallbacks?.[0].speed, "fast");
  assert.equal(team.separatePlanReviewers, true);
  assert.equal(team.codeReviewers[0].speed, false);
  assert.equal(team.planReviewers[0].speed, undefined);
  assert.equal(loaded.coordinatorFailover?.fallbacks[0].speed, false);
  assert.deepEqual(team.expert, { model });
  assert.deepEqual(normalizeRoleSpec({ model: "auto", speed: true }), {
    model: "auto",
  });
  delete team.codeReviewers[0].speed;
  assert.notEqual(configRevision(loaded), configRevision(config));
});

test("createEmptyConfig and normalizeRoleSpec handle valid and legacy inputs", () => {
  const empty = createEmptyConfig();
  assert.equal(empty.schemaVersion, 5);
  assert.equal(empty.default, "Standard");
  assert.equal(empty.teams.Standard.developer.model, AUTO_MODEL);
  assert.equal(empty.teams.Standard.expert.model, AUTO_MODEL);
  assert.equal(empty.coordinatorFailover?.strategy, "off");
  assert.deepEqual(empty.coordinatorFailover?.fallbacks, []);
  assert.equal(empty.coordinatorFailover?.maxHandoffs, 3);

  assert.deepEqual(normalizeRoleSpec("bare-profile"), { model: AUTO_MODEL });
  assert.deepEqual(normalizeRoleSpec("codex/gpt-6"), { model: "codex/gpt-6" });
  assert.deepEqual(
    normalizeRoleSpec({
      model: "claude/opus",
      thinking: "high",
      mode: "bypassPermissions",
    }),
    {
      model: "claude/opus",
      thinking: "high",
      mode: "bypassPermissions",
    },
  );
  assert.deepEqual(
    normalizeRoleSpec({
      model: "antigravity/gemini-4-neon",
      mode: "auto_default",
    }),
    {
      model: "antigravity/gemini-4-neon",
    },
  );
  assert.deepEqual(normalizeRoleSpec(null), { model: AUTO_MODEL });
});

test("migrateConfig upgrades v3/v4 schemas to v5 and resolves effective teams", (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-cfg-"));
  const projDir = path.join(tmp, "repo");
  mkdirSync(projDir, { recursive: true });
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  assert.equal(migrateConfig(null).schemaVersion, 5);
  assert.equal(migrateConfig({ teams: {} }).default, "Standard");

  const migrated = migrateConfig({
    schemaVersion: 4,
    default: "标准",
    teams: {
      标准: {
        developer: {
          model: "antigravity/gemini-4-neon",
          thinking: "xhigh",
          mode: "full-access",
        },
        codeReviewers: [
          { model: "claude/claude-opus-5-5", thinking: "high" },
          { model: "codex/gpt-6.2-astra", thinking: "high" },
        ],
        planReviewers: [{ model: "claude/claude-opus-5-5", thinking: "high" }],
        expert: { model: "claude/claude-opus-5-5", thinking: "high" },
        description: "主力双审",
      },
      快速: {
        developer: "codex/gpt-6.2-astra",
        codeReviewers: [{ model: "claude/claude-sonnet-5-5", mode: "auto" }],
        planReviewers: [
          { model: "claude/claude-sonnet-5-5", mode: "bypassPermissions" },
        ],
        complexMode: "simple",
      },
    },
    projects: {
      [resolveProjectKey(projDir)]: "快速",
      "/nonexistent/invalid": "不存在预设",
    },
  });

  assert.equal(migrated.schemaVersion, 5);
  assert.equal(migrated.teams["标准"].developer.mode, "full-access");
  assert.equal(migrated.teams["标准"].expert.model, "claude/claude-opus-5-5");
  assert.equal(migrated.teams["标准"].separatePlanReviewers, true);
  assert.equal(migrated.teams["快速"].expert.model, AUTO_MODEL);
  assert.equal(Object.hasOwn(migrated.teams["快速"], "complexMode"), false);
  assert.equal(migrated.teams["快速"].separatePlanReviewers, true);
  assert.equal(
    migrated.teams["快速"].planReviewers[0].mode,
    "bypassPermissions",
  );
  assert.equal(migrated.projects["/nonexistent/invalid"], undefined);

  const byProj = resolveEffectiveTeam(migrated, projDir);
  assert.equal(byProj.source, "project");
  assert.equal(byProj.teamName, "快速");

  const byOverride = resolveEffectiveTeam(migrated, projDir, {
    teamOverride: "标准",
  });
  assert.equal(byOverride.source, "override");
  assert.equal(byOverride.teamName, "标准");
  assert.equal(byOverride.preset.expert.model, "claude/claude-opus-5-5");

  assert.throws(
    () => resolveEffectiveTeam(migrated, projDir, { teamOverride: "Missing" }),
    /does not exist/,
  );

  // Round-trip persistence & symlink protection
  const cfgPath = path.join(tmp, "config.json");
  assert.equal(loadConfig(cfgPath).exists, false);
  saveConfig(migrated, cfgPath);
  const loaded = loadConfig(cfgPath);
  assert.equal(loaded.exists, true);
  assert.equal(loaded.rawVersion, 5);
  assert.equal(loaded.config.default, "标准");
  writeFileSync(
    cfgPath,
    "\uFEFF" + JSON.stringify(migrated, null, 2).replaceAll("\n", "\r\n"),
  );
  assert.deepEqual(loadConfig(cfgPath).config, loaded.config);

  const badJsonPath = path.join(tmp, "bad.json");
  writeFileSync(badJsonPath, "{broken", "utf8");
  assert.throws(() => loadConfig(badJsonPath), /not valid JSON/);

  const symPath = path.join(tmp, "link.json");
  // A directory junction exercises lstat without Windows Developer Mode.
  if (process.platform === "win32") symlinkSync(projDir, symPath, "junction");
  else symlinkSync(cfgPath, symPath);
  assert.throws(() => loadConfig(symPath), /symlinked/);
  assert.throws(() => saveConfig(migrated, symPath), /symlinked/);
});

test("defaultConfigPath respects XDG_CONFIG_HOME overrides", (t) => {
  const prevCfg = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
  });

  const root = path.join(os.tmpdir(), "xdg 团队");
  process.env.XDG_CONFIG_HOME = root;
  assert.equal(
    defaultConfigPath(),
    path.join(root, "paseo-team", "config.json"),
  );
});

test("migrateConfig normalizes and persists coordinatorFailover settings safely", () => {
  const migrated = migrateConfig({
    schemaVersion: 5,
    default: "Standard",
    teams: {
      Standard: {
        developer: { model: "antigravity/gemini-4-neon" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "codex/gpt-6.2-astra" }],
        planReviewers: [{ model: "codex/gpt-6.2-astra" }],
      },
    },
    projects: {},
    coordinatorFailover: {
      strategy: "handoff_then_wait",
      fallbacks: [
        { model: "codex/gpt-6.2-astra", thinking: "high", mode: "auto" },
        { model: "auto" },
        "invalid-bare",
        "antigravity/gemini-4-neon",
      ],
      maxHandoffs: 99,
      triggerOnOverload: true,
      continuePrompt: "  继续完成任务  ",
    },
  });

  assert.equal(migrated.coordinatorFailover?.strategy, "handoff_then_wait");
  assert.deepEqual(migrated.coordinatorFailover?.fallbacks, [
    { model: "codex/gpt-6.2-astra", thinking: "high", mode: "auto" },
    { model: "antigravity/gemini-4-neon" },
  ]);
  assert.equal(migrated.coordinatorFailover?.maxHandoffs, 10);
  assert.equal(migrated.coordinatorFailover?.triggerOnOverload, true);
  assert.equal(migrated.coordinatorFailover?.continuePrompt, "继续完成任务");
});

test("normalizeRoleSpec and migrateConfig preserve per-role 1-level fallbacks and 4+ dynamic reviewers", (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-dyn-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const specWithFallbacks = normalizeRoleSpec({
    model: "claude/claude-opus-5-5",
    thinking: "high",
    fallbacks: [
      {
        model: "codex/gpt-6.2-astra",
        thinking: "high",
        mode: "auto",
        // Nested fallbacks must be stripped (1-level only)
        fallbacks: [{ model: "antigravity/gemini-4-neon" }],
      },
      { model: "auto" },
      "bare-invalid",
      "antigravity/gemini-4-neon",
    ],
  });
  assert.deepEqual(specWithFallbacks, {
    model: "claude/claude-opus-5-5",
    thinking: "high",
    fallbacks: [
      { model: "codex/gpt-6.2-astra", thinking: "high", mode: "auto" },
      { model: "antigravity/gemini-4-neon" },
    ],
  });

  const migrated = migrateConfig({
    schemaVersion: 5,
    default: "Multi",
    teams: {
      Multi: {
        developer: {
          model: "antigravity/gemini-4-neon",
          fallbacks: [{ model: "codex/gpt-6.2-astra", thinking: "high" }],
        },
        codeReviewers: [
          {
            model: "claude/claude-opus-5-5",
            fallbacks: [{ model: "codex/gpt-6.2-astra" }],
          },
          { model: "codex/gpt-6.2-astra" },
          { model: "antigravity/gemini-4-neon" },
          { model: "claude/claude-sonnet-5-5" },
        ],
        planReviewers: [
          {
            model: "claude/claude-opus-5-5",
            fallbacks: [{ model: "antigravity/gemini-4-neon" }],
          },
          { model: "codex/gpt-6.2-astra" },
          { model: "antigravity/gemini-4-neon" },
        ],
        expert: { model: "claude/claude-opus-5-5" },
      },
    },
    projects: {},
  });

  assert.equal(migrated.teams.Multi.codeReviewers.length, 4);
  assert.equal(migrated.teams.Multi.planReviewers.length, 3);
  assert.equal(migrated.teams.Multi.separatePlanReviewers, true);
  assert.deepEqual(migrated.teams.Multi.developer.fallbacks, [
    { model: "codex/gpt-6.2-astra", thinking: "high" },
  ]);

  const cfgPath = path.join(tmp, "config.json");
  saveConfig(migrated, cfgPath);
  const reloaded = loadConfig(cfgPath);
  assert.equal(reloaded.config.teams.Multi.codeReviewers.length, 4);
  assert.deepEqual(reloaded.config.teams.Multi.codeReviewers[0].fallbacks, [
    { model: "codex/gpt-6.2-astra" },
  ]);
});

test("schema 5 retains independent multiline role instructions and mirrors shared seats on migration", () => {
  const limit = "🎯".repeat(1000);
  assert.equal(FocusSchema.parse("  " + limit + "  "), limit);
  assert.equal(FocusSchema.parse("   "), undefined);
  assert.equal(FocusSchema.parse("  line 1\r\n\tline 2  "), "line 1\n\tline 2");
  for (const invalid of [
    limit + "a",
    "\u001f",
    "\u007f",
    "\u009f",
    "a\u0085",
    "a\u2028b",
    "\u2029",
    "a\0b",
  ]) {
    assert.equal(FocusSchema.safeParse(invalid).success, false);
  }
  const preset = {
    coordinatorFocus: " scope \r\n line 2 ",
    developer: {
      model: "d/one",
      focus: " a ",
      fallbacks: [{ model: "b/two", focus: "ignored" }],
    },
    expert: { model: "e/one", focus: "bad\u0007control" },
    codeReviewers: [{ model: "r/one", focus: "code" }],
    planReviewers: [{ model: "r/one", focus: "plan" }],
  };
  assert.equal(TeamPresetSchema.safeParse(preset).success, false);
  const { teams, schemaVersion } = migrateConfig({
    schemaVersion: 5,
    teams: { A: preset, B: { ...preset, separatePlanReviewers: false } },
  });
  assert.equal(schemaVersion, 5);
  assert.equal(teams.A.coordinatorFocus, "scope \n line 2");
  assert.equal(teams.A.separatePlanReviewers, true);
  assert.equal(teams.A.expert.focus, undefined);
  assert.deepEqual(teams.A.developer, {
    model: "d/one",
    focus: "a",
    fallbacks: [{ model: "b/two" }],
  });
  assert.equal(teams.A.planReviewers[0].focus, "plan");
  assert.equal(teams.B.planReviewers[0].focus, "code");
});

test("revision guards first save, normalized round trips and stale writes", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "team-rev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const first = loadConfig(file).config;
  const revision = configRevision(first);
  assert.match(revision, /^[a-f0-9]{64}$/);
  const draft = structuredClone(first);
  draft.teams.Standard.developer.focus = "  tests  ";
  const saved = saveConfig(draft, file, revision);
  assert.equal(saved.teams.Standard.developer.focus, "tests");
  assert.notEqual(configRevision(saved), revision);
  assert.throws(() => saveConfig(first, file, revision), /changed/);
  assert.deepEqual(loadConfig(file).config, saved);
  assert.deepEqual(saveConfig(saved, file, configRevision(saved)), saved);
});

test("schema 5 optionally persists devops spec and drops empty auto devops cleanly", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "team-devops-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");

  const migrated = migrateConfig({
    schemaVersion: 5,
    default: "WithOps",
    teams: {
      WithOps: {
        developer: { model: "codex/gpt-6" },
        devops: {
          model: "claude/claude-sonnet-5-5",
          thinking: "medium",
          mode: "auto",
          focus: "  nginx and systemd  ",
          fallbacks: [{ model: "codex/gpt-6", thinking: "low" }],
        },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
      EmptyOps: {
        developer: { model: "codex/gpt-6" },
        devops: { model: "auto" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
      LegacyNoOps: {
        developer: { model: "codex/gpt-6" },
        expert: { model: "claude/claude-opus-5-5" },
        codeReviewers: [{ model: "claude/claude-opus-5-5" }],
        planReviewers: [{ model: "claude/claude-opus-5-5" }],
      },
    },
    projects: {},
  });

  assert.equal(migrated.schemaVersion, 5);
  assert.deepEqual(migrated.teams.WithOps.devops, {
    model: "claude/claude-sonnet-5-5",
    thinking: "medium",
    mode: "auto",
    focus: "nginx and systemd",
    fallbacks: [{ model: "codex/gpt-6", thinking: "low" }],
  });
  assert.equal(Object.hasOwn(migrated.teams.EmptyOps, "devops"), false);
  assert.equal(Object.hasOwn(migrated.teams.LegacyNoOps, "devops"), false);
  assert.equal(
    TeamPresetSchema.safeParse(migrated.teams.WithOps).success,
    true,
  );
  assert.equal(
    TeamPresetSchema.safeParse(migrated.teams.LegacyNoOps).success,
    true,
  );

  saveConfig(migrated, file);
  const reloaded = loadConfig(file).config;
  assert.deepEqual(
    reloaded.teams.WithOps.devops,
    migrated.teams.WithOps.devops,
  );
  assert.equal(reloaded.teams.LegacyNoOps.devops, undefined);
});

test("coordinatorAutoCompactTokens defaults to 300k, allows 0 to disable, clamps extremes, and round-trips", (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "paseo-team-compact-cfg-"));
  const file = path.join(tmp, "config.json");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  assert.equal(
    createEmptyConfig().coordinatorAutoCompactTokens,
    DEFAULT_COORDINATOR_AUTO_COMPACT_TOKENS,
  );
  assert.equal(normalizeCoordinatorAutoCompactTokens(undefined), 300_000);
  assert.equal(normalizeCoordinatorAutoCompactTokens(0), 0);
  assert.equal(normalizeCoordinatorAutoCompactTokens(-500), 0);
  assert.equal(normalizeCoordinatorAutoCompactTokens(20_000), 80_000);
  assert.equal(normalizeCoordinatorAutoCompactTokens(2_000_000), 1_000_000);
  assert.equal(normalizeCoordinatorAutoCompactTokens(250_000), 250_000);

  const disabled = migrateConfig({
    ...createEmptyConfig(),
    coordinatorAutoCompactTokens: 0,
  });
  assert.equal(disabled.coordinatorAutoCompactTokens, 0);
  saveConfig(disabled, file);
  assert.equal(loadConfig(file).config.coordinatorAutoCompactTokens, 0);

  const custom = migrateConfig({
    ...createEmptyConfig(),
    coordinatorAutoCompactTokens: 250_000,
    coordinatorAutoCompactScope: "all",
  });
  saveConfig(custom, file);
  const loadedCustom = loadConfig(file).config;
  assert.equal(loadedCustom.coordinatorAutoCompactTokens, 250_000);
  assert.equal(loadedCustom.coordinatorAutoCompactScope, "all");
  assert.equal(
    createEmptyConfig().coordinatorAutoCompactScope,
    DEFAULT_COORDINATOR_AUTO_COMPACT_SCOPE,
  );
  assert.equal(normalizeCoordinatorAutoCompactScope(undefined), "antigravity");
  assert.equal(normalizeCoordinatorAutoCompactScope("invalid"), "antigravity");
  assert.equal(normalizeCoordinatorAutoCompactScope("all"), "all");
});
