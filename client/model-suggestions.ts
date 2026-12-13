import type {
  ProviderCatalogItemDto,
  ProviderModelOptionDto,
  RoleModelSpecDto,
  TeamPresetDto,
} from "../shared/contracts.ts";
import { UI_TEXT, type UiLanguage } from "../shared/i18n.ts";

export function isDangerousModeId(modeId?: string): boolean {
  return modeId === "full-access" || modeId === "bypassPermissions";
}

export function concreteModels(entry: ProviderCatalogItemDto) {
  if (
    !entry.ready ||
    !entry.provider ||
    entry.provider !== entry.provider.trim() ||
    entry.provider.includes("/")
  )
    return [];
  return entry.models.filter(
    (m) =>
      m.id &&
      m.id.trim() === m.id &&
      m.id !== "auto" &&
      m.fullId === `${entry.provider}/${m.id}`,
  );
}

export function supportsEffort(model: ProviderModelOptionDto, effort?: string) {
  return (
    !effort ||
    effort === "auto" ||
    model.thinkingOptions.some((opt) => opt.id === effort) ||
    (!model.thinkingOptions.length && model.defaultThinkingId === effort)
  );
}

// Keep the displayed automatic mode aligned with role launch and failover.
export type ModeRole = "developer" | "coordinator" | "other";
export function automaticMode(
  entry?: ProviderCatalogItemDto,
  role: ModeRole = "other",
) {
  if (!entry) return undefined;
  if (role !== "coordinator" && entry.modes.includes("auto-review"))
    return "auto-review";
  if (entry.modes.includes("auto")) return "auto";
  if (role === "developer" && entry.modes.includes("acceptEdits"))
    return "acceptEdits";
  if (entry.modes.includes("auto-review")) return "auto-review";
  return entry.defaultModeId;
}

function providerOf(model?: string) {
  return model && model !== "auto" ? model.split("/")[0] : undefined;
}

function availableModels(providers: ProviderCatalogItemDto[]) {
  return providers.flatMap((entry) => {
    const models = concreteModels(entry);
    return models.length ? [{ entry, models }] : [];
  });
}

function pickModel(
  catalog: ReturnType<typeof availableModels>,
  avoid: string[],
  authors: string[],
  peers: Set<string | undefined> = new Set(),
  spec?: RoleModelSpecDto,
) {
  const mode = spec?.mode;
  if (isDangerousModeId(mode)) return undefined;
  const candidates = catalog.flatMap(({ entry, models }) => {
    if (mode && mode !== "auto_default") {
      if (!entry.modes.includes(mode)) return [];
    } else if (
      isDangerousModeId(entry.defaultModeId) ||
      (entry.modes.length && entry.modes.every(isDangerousModeId))
    )
      return [];
    const compatible = models.filter((m) => supportsEffort(m, spec?.thinking));
    const distinct = compatible.filter((m) => !avoid.includes(m.fullId));
    const pool = distinct.length ? distinct : compatible;
    const model = pool.find((m) => m.isDefault) ?? pool[0];
    return model ? [{ provider: entry.provider, model }] : [];
  });

  // Apply preferences in order, relaxing each only when it would empty the pool.
  let pool = candidates;
  function prefer(
    matches: (candidate: (typeof candidates)[number]) => boolean,
  ) {
    const choices = pool.filter(matches);
    if (choices.length) pool = choices;
  }
  const backups = new Set(avoid.map(providerOf));
  prefer(({ provider }) => !backups.has(provider));
  prefer(({ model }) => !avoid.includes(model.fullId));
  const writers = authors.map(providerOf);
  prefer(({ provider }) => !writers.includes(provider));
  prefer(({ provider }) => provider !== writers[0]);
  prefer(({ provider }) => !peers.has(provider));
  return (pool.find(({ model }) => model.isDefault) ?? pool[0])?.model.fullId;
}

export function pickCrossProviderModel(
  providers: ProviderCatalogItemDto[],
  excludeModels: string[],
  authors?: string[],
) {
  const catalog = availableModels(providers);
  const model = authors
    ? pickModel(catalog, [], authors, new Set(excludeModels.map(providerOf)))
    : pickModel(catalog, excludeModels, excludeModels);
  return model ?? "auto";
}

export function suggestModels(
  preset: TeamPresetDto,
  providers: ProviderCatalogItemDto[],
  lang: UiLanguage,
) {
  const t = UI_TEXT[lang];
  const catalog = availableModels(providers);
  const missing: { title: string; model?: string }[] = [];
  const fill = (
    spec: RoleModelSpecDto,
    title: string,
    authors: string[],
    peers: Set<string | undefined>,
  ) => {
    if (spec.model && spec.model !== "auto") return spec;
    const model = pickModel(
      catalog,
      spec.fallbacks?.map((f) => f.model) ?? [],
      authors,
      peers,
      spec,
    );
    missing.push({ title, model });
    if (!model) return spec;
    peers.add(providerOf(model));
    return { ...spec, model };
  };
  const used = (roles: RoleModelSpecDto[]) =>
    new Set(roles.map((role) => providerOf(role.model)));
  const code = used(preset.codeReviewers);
  const plan = preset.separatePlanReviewers ? used(preset.planReviewers) : code;
  const developer = fill(
    preset.developer,
    t.devRoleTitle,
    preset.codeReviewers.map((r) => r.model),
    new Set(),
  );
  const expert = fill(
    preset.expert,
    t.expertRoleTitle,
    (preset.separatePlanReviewers
      ? preset.planReviewers
      : preset.codeReviewers
    ).map((r) => r.model),
    new Set(),
  );
  const authors = [developer.model, expert.model];
  const codeReviewers = preset.codeReviewers.map((role, i) =>
    fill(role, t.codeRevRoleTitle(i), authors, code),
  );
  const planReviewers = preset.separatePlanReviewers
    ? preset.planReviewers.map((role, i) =>
        fill(
          role,
          t.planRevRoleTitle(i),
          [expert.model, developer.model],
          plan,
        ),
      )
    : codeReviewers;
  return {
    missing,
    providerCount: new Set(catalog.map(({ entry }) => entry.provider)).size,
    patch: { developer, expert, codeReviewers, planReviewers },
  };
}
