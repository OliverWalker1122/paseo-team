import "./support/isolate-config.ts";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
  copyFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  PaseoAgent as ClientPaseoAgent,
  PaseoAgentConfig as ClientPaseoAgentConfig,
  PaseoAgentHandle as ClientPaseoAgentHandle,
  PaseoApi as ClientPaseoApi,
  PaseoProviderUsageResult as ClientPaseoProviderUsageResult,
} from "@getpaseo/client";
import type {
  PaseoAgent as DerivedPaseoAgent,
  PaseoAgentConfig as DerivedPaseoAgentConfig,
  PaseoAgentHandle as DerivedPaseoAgentHandle,
  PaseoApi as DerivedPaseoApi,
  PaseoProviderUsageResult as DerivedPaseoProviderUsageResult,
} from "../server/paseo-types.ts";
import pkg from "../package.json" with { type: "json" };
import {
  auditClientOrSharedSource,
  checkRepository,
  markdownSources,
  isSensitivePath,
  validateMarkdownLinks,
  validateOverviewContent,
  validatePluginManifest,
} from "../scripts/check.mjs";
import {
  badgeColorForPercent,
  parseCoverageSummary,
  renderCoverageBadgeSvg,
} from "../scripts/coverage.mjs";

test("repository passes plugin manifest, cross-platform client audit, and markdown checks", async () => {
  for (const file of ["OVERVIEW.md", "OVERVIEW.zh-CN.md", "assets/"]) {
    assert.ok(pkg.files.includes(file), `Missing package entry: ${file}`);
  }
  assert.deepEqual(await checkRepository(), []);
  assert.deepEqual(await checkRepository(undefined, { lintOnly: true }), []);
});

test("auditClientOrSharedSource catches DOM globals, HTML tags, and server/node imports", () => {
  const badDom = `export function Bad() { return <div className="x" onClick={() => window.alert(1)}>hi</div>; }`;
  const domErrors = auditClientOrSharedSource(
    badDom,
    "client/Bad.tsx",
    "client",
  );
  assert.ok(domErrors.length > 0);

  const badNode = `import fs from "node:fs"; export const x = fs;`;
  assert.ok(
    auditClientOrSharedSource(badNode, "client/Bad.tsx", "client").length > 0,
  );
  assert.ok(
    auditClientOrSharedSource(badNode, "shared/Bad.ts", "shared").length > 0,
  );

  const badServerImport = `import { loadConfig } from "../server/config-store.ts";`;
  assert.ok(
    auditClientOrSharedSource(badServerImport, "client/Bad.tsx", "client")
      .length > 0,
  );

  const badDevTypeImport = `import type { PaseoApi } from "@getpaseo/client";`;
  assert.ok(
    auditClientOrSharedSource(badDevTypeImport, "shared/agents.ts", "shared")
      .length > 0,
  );
  assert.ok(
    auditClientOrSharedSource(badDevTypeImport, "server/handlers.ts", "server")
      .length > 0,
  );
  assert.ok(
    auditClientOrSharedSource(
      `import { x } from "../client/locale.ts";`,
      "server/bad.ts",
      "server",
    ).length > 0,
  );
  assert.deepEqual(
    auditClientOrSharedSource(
      `import path from "node:path";\nimport type { PluginHandlerContext } from "@getpaseo/plugin/server";\nexport const p = path;`,
      "server/ok.ts",
      "server",
    ),
    [],
  );
});

test("server/paseo-types aliases stay exact with @getpaseo/client types", () => {
  type AssertExact<A, B> = [A] extends [B]
    ? [B] extends [A]
      ? true
      : never
    : never;
  const exactApi: AssertExact<DerivedPaseoApi, ClientPaseoApi> = true;
  const exactAgent: AssertExact<DerivedPaseoAgent, ClientPaseoAgent> = true;
  const exactConfig: AssertExact<
    DerivedPaseoAgentConfig,
    ClientPaseoAgentConfig
  > = true;
  const exactHandle: AssertExact<
    DerivedPaseoAgentHandle,
    ClientPaseoAgentHandle
  > = true;
  const exactUsage: AssertExact<
    DerivedPaseoProviderUsageResult,
    ClientPaseoProviderUsageResult
  > = true;
  assert.deepEqual(
    [exactApi, exactAgent, exactConfig, exactHandle, exactUsage],
    [true, true, true, true, true],
  );
});

const manifest = {
  id: "paseo-team",
  name: "Paseo Team",
  description: "Coordinate coding agents in Paseo.",
  translations: { "zh-CN": { name: "Paseo 团队", description: "协作开发。" } },
  requirements: { paseo: ">=0.17.3" },
  media: [],
};

test("both descriptions are required, but only listing requires a UI screenshot", () => {
  const source = JSON.stringify(manifest);
  assert.deepEqual(validatePluginManifest(source), []);
  assert.match(
    validatePluginManifest(source, { listing: true }).join(),
    /media is empty/,
  );
  assert.ok(validatePluginManifest("{}").length > 0);
  for (const change of [
    { description: "" },
    { description: "First. Second." },
    { translations: {} },
    { translations: { "zh-CN": { name: "团队", description: "English." } } },
    { media: "assets/team.png" },
    { icon: "assets/icon.jpg" },
    { translations: { ...manifest.translations, "zh-cn": { name: "团队" } } },
    {
      translations: { ...manifest.translations, fr: { media: ["../bad.png"] } },
    },
    { translations: { ...manifest.translations, fr: { extra: "bad" } } },
  ]) {
    assert.ok(
      validatePluginManifest(JSON.stringify({ ...manifest, ...change }))
        .length > 0,
    );
  }
});

test("media must be local screenshot paths under assets, even outside listing mode", () => {
  const source = JSON.stringify({ ...manifest, media: ["assets/team.png"] });
  assert.deepEqual(validatePluginManifest(source, { listing: true }), []);
  for (const part of [".env", ".ENVrc", ".envxxxx", ".ssh", "account.pem"]) {
    assert.ok(isSensitivePath("assets/" + part + "/screen.png"));
  }
  for (const image of [
    null,
    "https://example.com/team.png",
    "/assets/team.png",
    "assets/../team.png",
    "assets/%2e%2e/team.png",
    "assets/.envrc/team.png",
    "assets/team.svg",
    "assets/team.png?download",
  ]) {
    const source = JSON.stringify({ ...manifest, media: [image] });
    assert.match(validatePluginManifest(source).join(), /assets\//);
  }
});

test("localized media is validated and cannot replace the English screenshot", () => {
  const translated = (image: string) =>
    JSON.stringify({
      ...manifest,
      translations: {
        "zh-CN": { ...manifest.translations["zh-CN"], media: [image] },
      },
    });
  assert.match(
    validatePluginManifest(translated("../team.png")).join(),
    /translations\.zh-CN\.media/,
  );
  assert.match(
    validatePluginManifest(translated("assets/team-zh.png"), {
      listing: true,
    }).join(),
    /media is empty/,
  );
});

test("both overviews reject empty content, em dashes and installation commands", () => {
  for (const name of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
    for (const text of [
      " ",
      "An em dash — here",
      "paseo plugin install foo",
      "paseo plugin add foo",
      "npm install foo",
      "NPM i -g foo",
    ]) {
      assert.ok(
        validateOverviewContent(text, name).some((error: string) =>
          error.includes(name),
        ),
        text,
      );
    }
    assert.deepEqual(
      validateOverviewContent("Run /paseo-team setup.", name),
      [],
    );
  }
});

test("overview links reject missing images, local URLs, traversal and sensitive targets", async () => {
  const root = new URL("../", import.meta.url);
  const errors = await validateMarkdownLinks(
    [
      "![UI](assets/missing-ui.png)",
      "![UI](README.md)",
      "[file](file:///tmp/example)",
      "[escape](%2e%2e/outside)",
      "[private](%2eenvrc)",
      "[valid](./README.md)",
    ].join("\n"),
    fileURLToPath(new URL("OVERVIEW.zh-CN.md", root)),
    fileURLToPath(root),
  );
  assert.equal(errors.length, 5);
  assert.match(errors.join(), /Missing or unreadable image/);
  assert.match(errors.join(), /sensitive/);
});

test("coverage helper parses Node coverage output and renders a valid SVG badge", () => {
  const sample =
    "ℹ all files        |  84.25 |    79.96 |   73.78 |\nℹ end of coverage report\n";
  assert.deepEqual(parseCoverageSummary(sample), {
    lines: 84.25,
    branches: 79.96,
    functions: 73.78,
  });
  assert.equal(parseCoverageSummary("no table here"), null);

  assert.equal(badgeColorForPercent(92), "#4c1");
  assert.equal(badgeColorForPercent(84.2), "#97ca00");
  assert.equal(badgeColorForPercent(75), "#a4a61d");
  assert.equal(badgeColorForPercent(65), "#dfb317");
  assert.equal(badgeColorForPercent(50), "#e05d44");

  const svg = renderCoverageBadgeSvg(84.26);
  assert.match(svg, /^<svg /);
  assert.match(svg, /coverage: 84\.3%/);
  assert.match(svg, /#97ca00/);
  assert.match(svg, /<\/svg>\n$/);
});

test("listing validates packaged files, both image headers and symlink boundaries", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "paseo-listing-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "plugin");
  for (const dir of ["client", "shared", "server", "assets"])
    await mkdir(path.join(root, dir), { recursive: true });
  for (const doc of markdownSources)
    await writeFile(path.join(root, doc), "# Paseo 团队\n");
  await writeFile(path.join(root, "index.client.tsx"), "");
  await writeFile(path.join(root, "index.server.ts"), "");
  const writeMetadata = (en: string[], zh: string[]) =>
    writeFile(
      path.join(root, "paseo-plugin.json"),
      JSON.stringify({
        ...manifest,
        media: en,
        translations: {
          "zh-CN": { ...manifest.translations["zh-CN"], media: zh },
        },
      }),
    );
  const strict = () => checkRepository(root, { listing: true });
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      description: manifest.description,
      files: ["paseo-plugin.json", "OVERVIEW.md", "OVERVIEW.zh-CN.md"],
    }),
  );
  const en = "assets/test.png";
  const zh = "assets/local.png";
  await copyFile(
    new URL("../assets/team-en.png", import.meta.url),
    path.join(root, en),
  );
  await writeMetadata([], [en]);
  assert.deepEqual(await checkRepository(root), []);
  const errors = (await strict()).join();
  assert.match(errors, /media is empty/);
  assert.match(errors, /files entry: assets/);
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ description: manifest.description, files: pkg.files }),
  );
  await writeMetadata([en], [zh]);
  await writeFile(path.join(root, zh), Buffer.alloc(32));
  assert.match((await checkRepository(root)).join(), /header.*local.png/);
  await copyFile(
    new URL("../assets/team-zh-CN.png", import.meta.url),
    path.join(root, zh),
  );
  assert.deepEqual(await strict(), []);
  await writeFile(path.join(root, en), Buffer.from("89504e470d0a1a0a", "hex"));
  assert.match((await strict()).join(), /header.*test.png/);
  await symlink(temp, path.join(root, "assets", "linked"), "junction");
  await writeMetadata(["assets/linked/outside.png"], [zh]);
  assert.match((await strict()).join(), /without links/);
});

test("all unit and integration test suites isolate XDG_CONFIG_HOME from user config", async () => {
  const testsDir = fileURLToPath(new URL("./", import.meta.url));
  const files = (await readdir(testsDir)).filter((name) =>
    name.endsWith(".test.ts"),
  );
  assert.ok(files.length > 0);
  const unsupportedConfigEnv = new RegExp(
    `\\b${"PASEO_TEAM"}_${"CONFIG_DIR"}\\b`,
  );
  for (const name of files) {
    const content = await readFile(path.join(testsDir, name), "utf8");
    assert.match(
      content,
      /^import "\.\/support\/isolate-config\.ts";/m,
      `${name} must import ./support/isolate-config.ts so tests never touch user ~/.config/paseo-team`,
    );
    assert.doesNotMatch(
      content,
      unsupportedConfigEnv,
      `${name} must use XDG_CONFIG_HOME instead of an unsupported config dir env var`,
    );
  }
});
