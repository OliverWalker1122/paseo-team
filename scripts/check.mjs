import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import MarkdownIt from "markdown-it";
import { lint } from "markdownlint/promise";

// Audit only public docs, plugin sources and explicitly referenced listing images.
const overviews = ["OVERVIEW.md", "OVERVIEW.zh-CN.md"];
export const markdownSources = Object.freeze([
  "README.md",
  "README.zh-CN.md",
  ...overviews,
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
  "SECURITY.md",
  "CHANGELOG.md",
]);

const markdown = new MarkdownIt();
// Parse file: links too so the audit can reject them. We never render this HTML.
markdown.validateLink = () => true;
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const markdownLintConfig = Object.freeze({
  default: true,
  MD013: false,
  MD024: { siblings_only: true },
  MD033: false,
  MD036: false,
  MD041: false,
  MD060: false,
});

export async function validateMarkdownStyle(source, name = "document.md") {
  const result = await lint({
    strings: { [name]: source },
    config: markdownLintConfig,
  });
  return result[name];
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

export function isSensitivePath(target) {
  return target
    .replaceAll("\\", "/")
    .split("/")
    .some(
      (segment) =>
        /^\.env/i.test(segment) ||
        [".aws", ".ssh", ".gnupg", ".credentials", ".paseo"].includes(
          segment.toLowerCase(),
        ) ||
        /\.(?:pem|key|p12|pfx)$/i.test(segment),
    );
}

function inspectManifest(source, { listing = false } = {}) {
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(source);
  } catch {
    return { errors: ["paseo-plugin.json is not valid JSON."] };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { errors: ["paseo-plugin.json must be a JSON object."] };
  }
  if (manifest.id !== "paseo-team") {
    errors.push("paseo-plugin.json id must be paseo-team.");
  }
  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    errors.push("paseo-plugin.json must have a non-empty name.");
  }
  const zh = manifest.translations?.["zh-CN"];
  if (typeof zh?.name !== "string" || !zh.name.trim()) {
    errors.push("paseo-plugin.json must have a translations.zh-CN.name.");
  }
  for (const [field, text, language] of [
    ["description", manifest.description, /[a-z]/i],
    ["translations.zh-CN.description", zh?.description, /\p{Script=Han}/u],
  ]) {
    if (
      typeof text !== "string" ||
      !language.test(text) ||
      (field === "description" && /\p{Script=Han}/u.test(text)) ||
      /[\r\n—]|[.!?]\s+\S|[。！？]\s*\S/.test(text)
    ) {
      errors.push(
        `paseo-plugin.json ${field} must be one localized sentence without em dashes.`,
      );
    }
  }
  if (
    !manifest.requirements ||
    typeof manifest.requirements !== "object" ||
    typeof manifest.requirements.paseo !== "string" ||
    !manifest.requirements.paseo.trim()
  ) {
    errors.push(
      "paseo-plugin.json must declare a requirements.paseo version range.",
    );
  }
  const images = [];
  const fields = [["media", manifest.media]];
  for (const [tag, entry] of Object.entries(manifest.translations ?? {})) {
    const field = `translations.${tag}`;
    try {
      if (tag === "en" || Intl.getCanonicalLocales(tag)[0] !== tag) {
        errors.push(
          `${field}: expected a canonical translation tag other than en.`,
        );
      }
    } catch {
      errors.push(`${field}: invalid language tag.`);
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${field}: expected a translation object.`);
      continue;
    }
    for (const [key, text] of Object.entries(entry)) {
      if (key === "media") fields.push([`${field}.media`, text]);
      else if (
        !["name", "description"].includes(key) ||
        typeof text !== "string" ||
        !text.trim()
      )
        errors.push(
          `${field}.${key}: expected a non-empty name or description.`,
        );
    }
  }
  if ("icon" in manifest) fields.push(["icon", [manifest.icon]]);
  for (const [field, media] of fields) {
    if (!Array.isArray(media)) {
      errors.push(`paseo-plugin.json ${field} must be an array.`);
      continue;
    }
    if (listing && field === "media" && !media.length) {
      errors.push(
        "Listing not ready: media is empty. Add a verified screenshot of the actual plugin UI in English.",
      );
    }
    for (const image of media) {
      if (
        field === "icon" &&
        (typeof image !== "string" || !/\.png$/i.test(image))
      )
        errors.push("paseo-plugin.json icon must be a local PNG.");
      else if (isListingImagePath(image)) images.push(image);
      else errors.push(`paseo-plugin.json ${field}: ${imagePathError}`);
    }
  }
  return { errors, images, description: manifest.description };
}

export function validatePluginManifest(source, options = {}) {
  return inspectManifest(source, options).errors;
}

// Local screenshot formats. Header checks cannot verify what an image depicts.
const imageSignatures = new Map([
  [".png", /^89504e470d0a1a0a0000000d49484452/],
  [".jpg", /^ffd8ff/],
  [".jpeg", /^ffd8ff/],
  [".webp", /^52494646.{8}57454250565038(?:20|4c|58)/],
]);
const imagePathError =
  "Expected a relative PNG, JPEG or WebP path under assets/.";

function isListingImagePath(image) {
  return (
    typeof image === "string" &&
    /^(?:\.\/)?assets\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(image) &&
    !isSensitivePath(image) &&
    imageSignatures.has(path.extname(image).toLowerCase())
  );
}

async function checkListingImage(root, image) {
  const target = path.join(root, image);
  let file = root;
  try {
    for (const segment of image.split("/")) {
      file = path.join(file, segment);
      const entry = await lstat(file);
      if (
        file === target
          ? !entry.isFile() || entry.nlink !== 1
          : !entry.isDirectory()
      ) {
        return `Expected a regular file without links: ${image}`;
      }
    }
    const handle = await open(target, "r");
    try {
      const { buffer, bytesRead } = await handle.read({ length: 24 });
      const extension = path.extname(image).toLowerCase();
      const signature = imageSignatures.get(extension);
      if (
        bytesRead < 24 ||
        (extension === ".png" &&
          (!buffer.readUInt32BE(16) || !buffer.readUInt32BE(20))) ||
        !signature.test(buffer.toString("hex", 0, bytesRead))
      ) {
        return `Image header does not match its extension: ${image}`;
      }
    } finally {
      await handle.close();
    }
  } catch {
    return `Missing or unreadable image: ${image}`;
  }
}

export function validateOverviewContent(source, name = "OVERVIEW.md") {
  const errors = [];
  if (!source.trim()) {
    errors.push(`${name} must not be empty.`);
  }
  if (source.includes("—")) {
    errors.push(
      `${name} contains an em dash (—), which the Paseo plugin directory does not allow.`,
    );
  }
  if (
    /\b(?:paseo\s+plugins?|npm|pnpm|yarn|bun)\s+(?:-\S+\s+)*(?:install|add|i)\b/i.test(
      source,
    )
  ) {
    errors.push(
      `${name} must not contain an install command (the Paseo page already shows one).`,
    );
  }
  return errors;
}

const allowedRuntimeSpecifiers = Object.freeze({
  client: new Set([
    "@getpaseo/plugin",
    "@getpaseo/plugin/client",
    "@getpaseo/plugin/client/ui",
    "@tanstack/react-query",
    "react",
    "react-native",
    "zod",
  ]),
  shared: new Set(["@getpaseo/plugin", "zod"]),
  server: new Set([
    "@getpaseo/plugin",
    "@getpaseo/plugin/server",
    "@getpaseo/plugin/server/acp",
    "@getpaseo/plugin/server/provider",
    "@getpaseo/plugin/server/usage",
    "zod",
  ]),
});

function extractImportSpecifiers(source) {
  const specifiers = new Set();
  const staticImportRe =
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"'\n]+)["']/g;
  for (const match of source.matchAll(staticImportRe)) {
    specifiers.add(match[1]);
  }
  const dynamicImportRe = /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g;
  for (const match of source.matchAll(dynamicImportRe)) {
    specifiers.add(match[1]);
  }
  return [...specifiers];
}

export function auditClientOrSharedSource(source, relativePath, kind) {
  const errors = [];
  const specifiers = extractImportSpecifiers(source);
  for (const specifier of specifiers) {
    if (specifier.startsWith("node:")) {
      if (kind !== "server") {
        errors.push(`${relativePath}: ${kind} modules must not import node:*.`);
      }
      continue;
    }
    if (specifier.startsWith(".")) {
      if (kind === "client" && /^(?:\.\.?\/)+server\//.test(specifier)) {
        errors.push(
          `${relativePath}: client code must not import server/ modules.`,
        );
      } else if (kind === "server" && /^(?:\.\.?\/)+client\//.test(specifier)) {
        errors.push(
          `${relativePath}: server code must not import client/ modules.`,
        );
      } else if (
        kind === "shared" &&
        /^(?:\.\.?\/)+(?:client|server)\//.test(specifier)
      ) {
        errors.push(
          `${relativePath}: shared/ modules must not depend on client, server or React.`,
        );
      }
      continue;
    }
    if (!allowedRuntimeSpecifiers[kind]?.has(specifier)) {
      errors.push(
        `${relativePath}: ${kind} module imports disallowed or dev-only dependency "${specifier}" (must resolve without node_modules on Paseo 0.23+).`,
      );
    }
  }
  if (kind === "client") {
    const domHit =
      /\b(?:document|window|localStorage|navigator)\.|className=|onClick=|<\/?(?:div|span|button|input|textarea|select|option|form|label|section|article|header|footer|main|nav|aside|p|a|ul|ol|li|table|thead|tbody|tr|td|th|svg|path|circle|rect|line|g|canvas|iframe|img|h[1-6])(?:\s|>|\/)/m.exec(
        source,
      );
    if (domHit) {
      errors.push(
        `${relativePath}: DOM/HTML usage (${domHit[0].trim()}) is not cross-platform and will crash on mobile.`,
      );
    }
  }
  return errors;
}

function collectDestinations(tokens, result = new Map()) {
  for (const token of tokens) {
    if (token.type === "link_open") {
      const href = token.attrGet("href");
      if (!result.has(href)) result.set(href, "link");
    } else if (token.type === "image") {
      result.set(token.attrGet("src"), "image");
    }
    if (token.children) {
      collectDestinations(token.children, result);
    }
  }
  return result;
}

export async function validateMarkdownLinks(source, sourceFile, root) {
  const errors = [];
  const resolvedRoot = await realpath(root);
  const overview = overviews.includes(path.basename(sourceFile));
  for (const [destination, kind] of collectDestinations(
    markdown.parse(source, {}),
  )) {
    if (overview && kind === "image") {
      const error = isListingImagePath(destination)
        ? await checkListingImage(resolvedRoot, destination)
        : imagePathError;
      if (error) errors.push(error);
      continue;
    }
    if (!destination || destination.startsWith("#")) continue;
    if (/^(?:file|javascript|vbscript|data|[a-z]):/i.test(destination)) {
      errors.push("Use a web URL or a repository-relative link.");
      continue;
    }
    if (/^[a-z][a-z\d+.-]*:/i.test(destination)) continue;
    if (destination.startsWith("//")) continue;

    let localPath;
    try {
      localPath = decodeURIComponent(
        destination.split(/[?#]/, 1)[0],
      ).replaceAll("\\", "/");
    } catch {
      errors.push(`Link has invalid URL encoding: ${destination}`);
      continue;
    }
    if (!localPath) continue;
    if (
      path.isAbsolute(localPath) ||
      /^[a-z]:\//i.test(localPath) ||
      localPath.includes("\0")
    ) {
      errors.push(
        `Local links must be relative paths inside the repository: ${destination}`,
      );
      continue;
    }

    const target = path.resolve(path.dirname(sourceFile), localPath);
    if (!isWithin(root, target)) {
      errors.push(
        `Relative link points outside the repository: ${destination}`,
      );
      continue;
    }
    if (isSensitivePath(localPath)) {
      errors.push(
        "Doc link points to a sensitive file or credential directory; target not accessed.",
      );
      continue;
    }
    try {
      const resolvedTarget = await realpath(target);
      if (!isWithin(resolvedRoot, resolvedTarget)) {
        errors.push(
          `Relative link escapes the repository through a symlink: ${destination}`,
        );
      } else if (isSensitivePath(resolvedTarget)) {
        errors.push(
          "Doc link points to a sensitive file or credential directory; target not read.",
        );
      }
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        errors.push(`Relative link target does not exist: ${destination}`);
      } else {
        errors.push(`Could not verify relative link target: ${destination}`);
      }
    }
  }
  return errors;
}

async function listTsFiles(dir) {
  if (!(await lstat(dir)).isDirectory())
    throw new Error("Expected a source directory.");
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    if (isSensitivePath(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (/\.(?:ts|tsx)$/.test(e.name)) {
      files.push(full);
    }
  }
  return files;
}

async function readPublicFile(resolvedRoot, relative) {
  const file = path.join(resolvedRoot, relative);
  if (
    !isWithin(resolvedRoot, file) ||
    isSensitivePath(relative) ||
    !(await lstat(file)).isFile()
  ) {
    throw new Error("Unsafe public file path.");
  }
  return readFile(file, "utf8");
}

export async function checkRepository(
  root = repositoryRoot,
  { lintOnly = false, listing = false } = {},
) {
  const errors = [];
  const resolvedRoot = await realpath(root);

  if (!lintOnly) {
    let description;
    try {
      const source = await readPublicFile(resolvedRoot, "paseo-plugin.json");
      const result = inspectManifest(source, { listing });
      description = result.description;
      errors.push(...result.errors);
      for (const image of result.images ?? []) {
        const error = await checkListingImage(resolvedRoot, image);
        if (error) errors.push(`paseo-plugin.json media/icon: ${error}`);
      }
    } catch {
      errors.push("paseo-plugin.json is missing, unsafe or unreadable.");
    }

    if (listing) {
      try {
        const pkg = JSON.parse(
          await readPublicFile(resolvedRoot, "package.json"),
        );
        if (pkg.description !== description)
          errors.push(
            "package.json and paseo-plugin.json descriptions must match.",
          );
        for (const entry of ["paseo-plugin.json", ...overviews, "assets/"]) {
          if (!Array.isArray(pkg.files) || !pkg.files.includes(entry))
            errors.push(`Missing package.json files entry: ${entry}`);
        }
      } catch {
        errors.push("package.json is missing, unsafe or unreadable.");
      }
    }

    for (const [kind, entry] of [
      ["client", "index.client.tsx"],
      ["shared", null],
      ["server", "index.server.ts"],
    ]) {
      const files = await listTsFiles(path.join(resolvedRoot, kind)).catch(
        () => {
          errors.push(`Could not audit ${kind} sources.`);
          return [];
        },
      );
      if (entry) {
        files.unshift(path.join(resolvedRoot, entry));
      }
      for (const file of files) {
        const rel = path.relative(resolvedRoot, file).replaceAll("\\", "/");
        try {
          const text = await readPublicFile(resolvedRoot, rel);
          errors.push(...auditClientOrSharedSource(text, rel, kind));
        } catch {
          errors.push(`Could not read ${kind} module: ${rel}`);
        }
      }
    }
  }

  for (const relative of markdownSources) {
    const sourceFile = path.resolve(root, relative);
    let source;
    try {
      source = await readPublicFile(resolvedRoot, relative);
    } catch {
      errors.push(
        `${relative}: required doc is missing, unsafe or unreadable.`,
      );
      continue;
    }

    if (lintOnly || listing) {
      for (const issue of await validateMarkdownStyle(source, relative)) {
        errors.push(
          `${relative}:${issue.lineNumber} ${issue.ruleNames[0]} ${issue.ruleDescription}`,
        );
      }
      if (lintOnly) continue;
    }

    if (overviews.includes(relative)) {
      errors.push(...validateOverviewContent(source, relative));
    }

    errors.push(
      ...(await validateMarkdownLinks(source, sourceFile, root)).map(
        (m) => `${relative}：${m}`,
      ),
    );
  }
  return errors;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const listing = process.argv.includes("--listing");
  const lintOnly = !listing && process.argv.includes("--lint");
  const errors = await checkRepository(repositoryRoot, { lintOnly, listing });
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(error);
    }
    process.exitCode = 1;
  } else if (listing) {
    console.log(
      "OK: local listing checks passed. Verify UI screenshots manually before submission.",
    );
  } else {
    console.log(
      lintOnly
        ? `OK: Markdown lint passed for ${markdownSources.length} public docs.`
        : "OK: plugin manifest, cross-platform client audit and doc links.",
    );
  }
}
