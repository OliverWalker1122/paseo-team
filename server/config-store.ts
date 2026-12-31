import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FocusSchema,
  SpeedSchema,
  type BaseRoleModelSpecDto,
  type RoleModelSpecDto,
  type TeamPresetDto,
} from "../shared/contracts.ts";

export type CoordinatorFailoverStrategy =
  "off" | "handoff" | "wait_reset" | "handoff_then_wait";

export type BaseRoleModelSpec = BaseRoleModelSpecDto;
export type RoleModelSpec = RoleModelSpecDto;
export type TeamPreset = TeamPresetDto;

export interface CoordinatorFailoverConfig {
  strategy: CoordinatorFailoverStrategy;
  fallbacks: BaseRoleModelSpec[];
  maxHandoffs?: number;
  triggerOnOverload?: boolean;
  continuePrompt?: string;
}

export type CoordinatorAutoCompactScope = "antigravity" | "all";

export interface PaseoTeamConfig {
  schemaVersion: 5;
  teams: Record<string, TeamPreset>;
  default: string | null;
  projects: Record<string, string>;
  coordinatorFailover?: CoordinatorFailoverConfig;
  coordinatorAutoCompactTokens?: number;
  coordinatorAutoCompactScope?: CoordinatorAutoCompactScope;
}

export const DEFAULT_MAX_HANDOFFS = 3;
export const DEFAULT_COORDINATOR_AUTO_COMPACT_TOKENS = 300_000;
export const MIN_COORDINATOR_AUTO_COMPACT_TOKENS = 80_000;
export const MAX_COORDINATOR_AUTO_COMPACT_TOKENS = 1_000_000;
export const DEFAULT_COORDINATOR_AUTO_COMPACT_SCOPE: CoordinatorAutoCompactScope =
  "antigravity";

export function normalizeCoordinatorAutoCompactScope(
  raw: unknown,
): CoordinatorAutoCompactScope {
  return raw === "all" ? "all" : DEFAULT_COORDINATOR_AUTO_COMPACT_SCOPE;
}

export function normalizeCoordinatorAutoCompactTokens(raw: unknown): number {
  if (raw === 0) return 0;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const rounded = Math.round(raw);
    if (rounded <= 0) return 0;
    return Math.min(
      MAX_COORDINATOR_AUTO_COMPACT_TOKENS,
      Math.max(MIN_COORDINATOR_AUTO_COMPACT_TOKENS, rounded),
    );
  }
  return DEFAULT_COORDINATOR_AUTO_COMPACT_TOKENS;
}

export function defaultCoordinatorFailover(): CoordinatorFailoverConfig {
  return {
    strategy: "off",
    fallbacks: [],
    maxHandoffs: DEFAULT_MAX_HANDOFFS,
    triggerOnOverload: false,
  };
}

export function normalizeCoordinatorFailover(
  raw: unknown,
): CoordinatorFailoverConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultCoordinatorFailover();
  }
  const r = raw as Record<string, unknown>;
  const strategy: CoordinatorFailoverStrategy =
    r.strategy === "handoff" ||
    r.strategy === "wait_reset" ||
    r.strategy === "handoff_then_wait"
      ? r.strategy
      : "off";
  const fallbacks = normalizeFallbackList(r.fallbacks);
  const rawMax =
    typeof r.maxHandoffs === "number" && Number.isFinite(r.maxHandoffs)
      ? Math.round(r.maxHandoffs)
      : DEFAULT_MAX_HANDOFFS;
  const maxHandoffs = Math.min(10, Math.max(1, rawMax));
  const triggerOnOverload = r.triggerOnOverload === true;
  const continuePrompt =
    typeof r.continuePrompt === "string" && r.continuePrompt.trim()
      ? r.continuePrompt.trim().slice(0, 500)
      : undefined;

  return {
    strategy,
    fallbacks,
    maxHandoffs,
    triggerOnOverload,
    ...(continuePrompt ? { continuePrompt } : {}),
  };
}

/** Stored marker for a role with no model picked yet; tasks refuse to start until it is set. */
export const AUTO_MODEL = "auto";

export function resolveConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? path.resolve(xdg) : path.join(os.homedir(), ".config");
  return path.join(base, "paseo-team");
}

export function defaultConfigPath(): string {
  return path.join(resolveConfigDir(), "config.json");
}

// Resolves the main repository root so all git worktrees share one project key.
export function resolveProjectKey(cwd: string): string {
  const resolvedCwd = path.resolve(cwd);
  const git = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "-C",
      resolvedCwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (git.status === 0) {
    const commonDir = path.normalize(git.stdout.trim());
    if (path.isAbsolute(commonDir) && path.basename(commonDir) === ".git") {
      const repoRoot = path.dirname(commonDir);
      try {
        return realpathSync.native(repoRoot);
      } catch {
        return repoRoot;
      }
    }
  }
  try {
    return realpathSync.native(resolvedCwd);
  } catch {
    return resolvedCwd;
  }
}

function normalizeBaseRoleSpec(raw: unknown): BaseRoleModelSpec {
  // Schema v3/v4 stored Paseo agent-profile names as bare strings. Only
  // "provider/model" strings carry a model; anything else falls back to Auto.
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.includes("/") ? { model: trimmed } : { model: AUTO_MODEL };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    const model =
      typeof r.model === "string" && r.model.trim()
        ? r.model.trim()
        : AUTO_MODEL;
    const thinking =
      typeof r.thinking === "string" &&
      r.thinking.trim() &&
      r.thinking.trim() !== "auto"
        ? r.thinking.trim()
        : undefined;
    const speed =
      model !== AUTO_MODEL ? SpeedSchema.safeParse(r.speed).data : undefined;
    const mode =
      typeof r.mode === "string" &&
      r.mode.trim() &&
      r.mode.trim() !== "auto_default"
        ? r.mode.trim()
        : undefined;
    return {
      model,
      ...(thinking ? { thinking } : {}),
      ...(speed !== undefined ? { speed } : {}),
      ...(mode ? { mode } : {}),
    };
  }
  return { model: AUTO_MODEL };
}

function normalizeFallbackList(raw: unknown): BaseRoleModelSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: BaseRoleModelSpec[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    if (typeof item === "string" && !item.trim()) continue;
    const spec = normalizeBaseRoleSpec(item);
    if (spec.model && spec.model !== AUTO_MODEL && spec.model.includes("/")) {
      out.push(spec);
    }
  }
  return out;
}

export function normalizeRoleSpec(raw: unknown): RoleModelSpec {
  const base = normalizeBaseRoleSpec(raw);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    const fallbacks = normalizeFallbackList(r.fallbacks);
    const focus = FocusSchema.safeParse(r.focus).data;
    return {
      ...base,
      ...(focus ? { focus } : {}),
      ...(fallbacks.length ? { fallbacks } : {}),
    };
  }
  return base;
}

function normalizeRoleSpecList(raw: unknown): RoleModelSpec[] {
  if (!Array.isArray(raw)) return [{ model: AUTO_MODEL }];
  const out: RoleModelSpec[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    if (typeof item === "string" && !item.trim()) continue;
    const spec = normalizeRoleSpec(item);
    out.push(spec);
  }
  return out.length > 0 ? out : [{ model: AUTO_MODEL }];
}

function baseSpecEqual(a: BaseRoleModelSpec, b?: BaseRoleModelSpec): boolean {
  return (
    a.model === b?.model &&
    a.speed === b?.speed &&
    (a.thinking ?? "") === (b?.thinking ?? "") &&
    (a.mode ?? "") === (b?.mode ?? "")
  );
}

function specsEqual(a: RoleModelSpec[], b: RoleModelSpec[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, idx) => {
    const other = b[idx];
    if (!baseSpecEqual(item, other) || item.focus !== other?.focus)
      return false;
    const fa = item.fallbacks ?? [];
    const fb = other?.fallbacks ?? [];
    if (fa.length !== fb.length) return false;
    return fa.every((f, fIdx) => baseSpecEqual(f, fb[fIdx]));
  });
}

export function createEmptyConfig(): PaseoTeamConfig {
  return {
    schemaVersion: 5,
    teams: {
      Standard: {
        developer: { model: AUTO_MODEL },
        expert: { model: AUTO_MODEL },
        codeReviewers: [{ model: AUTO_MODEL }, { model: AUTO_MODEL }],
        separatePlanReviewers: false,
        planReviewers: [{ model: AUTO_MODEL }, { model: AUTO_MODEL }],
        description:
          "Role-separated developer, on-demand expert, and two cross reviewers",
      },
      Fast: {
        developer: { model: AUTO_MODEL },
        expert: { model: AUTO_MODEL },
        codeReviewers: [{ model: AUTO_MODEL }],
        separatePlanReviewers: false,
        planReviewers: [{ model: AUTO_MODEL }],
        description: "Lightweight single-reviewer preset for quick iterations",
      },
    },
    default: "Standard",
    projects: {},
    coordinatorFailover: defaultCoordinatorFailover(),
    coordinatorAutoCompactTokens: DEFAULT_COORDINATOR_AUTO_COMPACT_TOKENS,
    coordinatorAutoCompactScope: DEFAULT_COORDINATOR_AUTO_COMPACT_SCOPE,
  };
}

export function migrateConfig(raw: unknown): PaseoTeamConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyConfig();
  }
  const obj = raw as Record<string, unknown>;
  const rawTeams =
    obj.teams && typeof obj.teams === "object" && !Array.isArray(obj.teams)
      ? (obj.teams as Record<string, unknown>)
      : {};
  const teams: Record<string, TeamPreset> = {};

  for (const [name, entry] of Object.entries(rawTeams)) {
    if (
      !name.trim() ||
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry)
    ) {
      continue;
    }
    const e = entry as Record<string, unknown>;
    const coordinatorFocus = FocusSchema.safeParse(e.coordinatorFocus).data;
    const developer = normalizeRoleSpec(e.developer);
    const rawDevops =
      e.devops !== undefined && e.devops !== null && e.devops !== ""
        ? normalizeRoleSpec(e.devops)
        : undefined;
    const devops =
      rawDevops &&
      (rawDevops.model !== AUTO_MODEL ||
        rawDevops.focus ||
        rawDevops.fallbacks?.length ||
        rawDevops.thinking ||
        rawDevops.mode)
        ? rawDevops
        : undefined;
    const expert = normalizeRoleSpec(e.expert);
    const codeReviewers = normalizeRoleSpecList(e.codeReviewers);
    const rawPlan = Array.isArray(e.planReviewers)
      ? normalizeRoleSpecList(e.planReviewers)
      : [...codeReviewers];
    const separatePlanReviewers =
      typeof e.separatePlanReviewers === "boolean"
        ? e.separatePlanReviewers
        : !specsEqual(rawPlan, codeReviewers);
    const planReviewers = separatePlanReviewers ? rawPlan : [...codeReviewers];
    const description =
      typeof e.description === "string" && e.description.trim()
        ? e.description.trim()
        : undefined;

    teams[name.trim()] = {
      ...(coordinatorFocus ? { coordinatorFocus } : {}),
      developer,
      ...(devops ? { devops } : {}),
      expert,
      codeReviewers,
      separatePlanReviewers,
      planReviewers,
      ...(description ? { description } : {}),
    };
  }

  const projects: Record<string, string> = {};
  if (
    obj.projects &&
    typeof obj.projects === "object" &&
    !Array.isArray(obj.projects)
  ) {
    for (const [projPath, teamName] of Object.entries(
      obj.projects as Record<string, unknown>,
    )) {
      if (
        typeof projPath === "string" &&
        projPath.trim() &&
        typeof teamName === "string" &&
        teams[teamName.trim()]
      ) {
        projects[projPath.trim()] = teamName.trim();
      }
    }
  }

  const teamNames = Object.keys(teams);
  if (teamNames.length === 0) {
    return createEmptyConfig();
  }

  let defaultTeam: string | null = null;
  if (typeof obj.default === "string" && teams[obj.default.trim()]) {
    defaultTeam = obj.default.trim();
  } else {
    defaultTeam = teamNames[0];
  }

  return {
    schemaVersion: 5,
    teams,
    default: defaultTeam,
    projects,
    coordinatorFailover: normalizeCoordinatorFailover(obj.coordinatorFailover),
    coordinatorAutoCompactTokens: normalizeCoordinatorAutoCompactTokens(
      obj.coordinatorAutoCompactTokens,
    ),
    coordinatorAutoCompactScope: normalizeCoordinatorAutoCompactScope(
      obj.coordinatorAutoCompactScope,
    ),
  };
}

export function loadConfig(configPath = defaultConfigPath()): {
  config: PaseoTeamConfig;
  rawVersion: number;
  exists: boolean;
  path: string;
} {
  const resolved = path.resolve(configPath);
  if (!existsSync(resolved)) {
    return {
      config: createEmptyConfig(),
      rawVersion: 5,
      exists: false,
      path: resolved,
    };
  }
  if (lstatSync(resolved).isSymbolicLink()) {
    throw new Error("Refusing to read symlinked config file.");
  }
  const text = readFileSync(resolved, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("paseo-team config.json is not valid JSON.");
  }
  const rawVersion =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Number((parsed as Record<string, unknown>).schemaVersion ?? 0)
      : 0;
  return {
    config: migrateConfig(parsed),
    rawVersion,
    exists: true,
    path: resolved,
  };
}

// Hash the normalized snapshot returned to the editor, excluding the live
// provider catalog and the workspace-specific effective team selection.
export function configRevision(config: PaseoTeamConfig): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

export function saveConfig(
  config: PaseoTeamConfig,
  configPath = defaultConfigPath(),
  expectedRevision?: string,
): PaseoTeamConfig {
  const resolved = path.resolve(configPath);
  if (existsSync(resolved) && lstatSync(resolved).isSymbolicLink()) {
    throw new Error("Refusing to write symlinked config file.");
  }
  // Plugin RPCs share this process. No await between comparison and rename.
  if (
    expectedRevision !== undefined &&
    configRevision(loadConfig(resolved).config) !== expectedRevision
  ) {
    throw new Error("Team configuration changed. Reload before saving.");
  }
  const normalized = migrateConfig(config);
  mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const temp = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(temp, resolved);
  return normalized;
}

export interface EffectiveTeamResolution {
  projectKey: string;
  teamName: string;
  source: "override" | "project" | "default" | "fallback";
  preset: TeamPreset;
}

export function resolveEffectiveTeam(
  config: PaseoTeamConfig,
  cwd: string,
  options?: {
    teamOverride?: string;
  },
): EffectiveTeamResolution {
  // Skip the synchronous Git lookup for named presets and global-only configs.
  const requested = options?.teamOverride?.trim();
  let key =
    !requested && Object.keys(config.projects).length
      ? resolveProjectKey(cwd)
      : undefined;
  const projectTeam = key && config.projects[key];
  let teamName = "";
  let source: EffectiveTeamResolution["source"] = "fallback";

  if (requested) {
    if (!config.teams[requested]) {
      throw new Error(`Preset "${requested}" does not exist.`);
    }
    teamName = requested;
    source = "override";
  } else if (projectTeam && config.teams[projectTeam]) {
    teamName = projectTeam;
    source = "project";
  } else if (config.default && config.teams[config.default]) {
    teamName = config.default;
    source = "default";
  } else {
    const first = Object.keys(config.teams)[0];
    if (!first) {
      throw new Error("No team presets configured in Paseo Team.");
    }
    teamName = first;
    source = "fallback";
  }

  const base = config.teams[teamName];
  const effectivePlanReviewers = base.separatePlanReviewers
    ? [...base.planReviewers]
    : [...base.codeReviewers];

  const preset: TeamPreset = {
    ...base,
    ...(base.devops ? { devops: { ...base.devops } } : {}),
    codeReviewers: [...base.codeReviewers],
    planReviewers: effectivePlanReviewers,
  };

  return {
    get projectKey() {
      return (key ??= resolveProjectKey(cwd));
    },
    teamName,
    source,
    preset,
  };
}
