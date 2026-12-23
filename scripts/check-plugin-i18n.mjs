#!/usr/bin/env node
/**
 * check-plugin-i18n - enforce the I18nText contract for plugin-facing text.
 *
 * JSON UI specs:
 *   - Scans plugins/**\/ui/*.json and templates/**\/ui/*.json, including
 *     nested runtime ui directories.
 *   - A spec holds English text. Bare CJK strings are rejected; translations
 *     go in locales/<locale>.yaml under `messages`.
 *   - Every label and every text of a bundled plugin (manifest, UI, code) has
 *     a Chinese translation. The old inline `{ zh, en }` form made a missing
 *     one visible where the text was written; with the translation in another
 *     file this check does. A label translation must also be recorded in
 *     locales/lock.json against the English text it was made from.
 *
 * PLUGIN.md / RUNTIME.md frontmatter (active packages only):
 *   - Scans user-visible fields such as description, displayName, label,
 *     title, placeholder, and options[].label/description.
 *   - Bare CJK strings in those fields are rejected.
 *   - Inline locale maps are rejected; translations belong in locales/<locale>.yaml.
 *
 * Text that reaches a model:
 *   - Tool and parameter descriptions in plugin and template handlers are
 *     English. A Chinese tool definition goes to the model in every session.
 *   - Framework source holds Chinese only in the files recorded below.
 *
 * Exit code: 0 = OK, 1 = violations found.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { readPlainYamlFrontmatter } from "../packages/plugin-loader/src/plain-yaml-frontmatter.ts";
import {
  checkFrameworkChinese,
  findChineseToolText,
} from "./lib/model-facing-text.mjs";
import {
  applyLocaleOverlay,
  canonicalizeLocale,
  isKnownLocale,
  localeLanguage,
} from "@covel/shared";
// By path: a package-name import can resolve to a stale copy in a worktree.
import { pluginTranslationStatus } from "../packages/plugin-loader/src/locale-tooling.ts";
import { inlineManifestLabelProblems } from "../packages/plugin-loader/src/locale-labels.ts";

const CJK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const SCAN_ROOTS = ["plugins", "templates"];
const USER_VISIBLE_KEYS = new Set([
  "description",
  "displayName",
  "emptyText",
  "groupLabel",
  "help",
  "hint",
  "label",
  "message",
  "placeholder",
  "shortLabel",
  "subtitle",
  "summary",
  "text",
  "title",
  "tooltip",
]);
// Allow the author to exempt a specific path by prefix if a false positive
// ever appears. Keep empty by default.
const EXEMPT_PREFIXES = [];

const LANGUAGE_NAMES = new Intl.DisplayNames(["en"], {
  type: "language",
  fallback: "none",
});

function isLocaleKey(key) {
  const canonical = canonicalizeLocale(key);
  const language = localeLanguage(canonical);
  if (!language) return false;
  try {
    return LANGUAGE_NAMES.of(language) !== undefined;
  } catch {
    return false;
  }
}

function isEnglishLocaleKey(key) {
  return isLocaleKey(key) && localeLanguage(key) === "en";
}

function isI18nTextObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  return keys.every(
    (key) => isLocaleKey(key) && typeof value[key] === "string",
  );
}

function pathToString(pathStack) {
  return pathStack.length > 0 ? pathStack.join(".") : "(root)";
}

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".vendor",
  "coverage",
  ".git",
]);

function* walkFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    if (SKIP_DIRS.has(entry)) continue;
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      yield* walkFiles(fullPath);
    } else {
      yield fullPath;
    }
  }
}

function isUiJsonFile(rel) {
  const parts = rel.split(sep);
  return (
    (parts.length >= 4 &&
      parts[0] === "plugins" &&
      parts.includes("ui") &&
      rel.endsWith(".json")) ||
    (parts.length >= 4 &&
      parts[0] === "templates" &&
      parts.includes("ui") &&
      rel.endsWith(".json"))
  );
}

function isPluginMarkdownFile(rel) {
  const parts = rel.split(sep);
  return (
    (parts[0] === "plugins" || parts[0] === "templates") &&
    !parts[1]?.startsWith("_") &&
    ["PLUGIN.md", "RUNTIME.md"].includes(basename(rel))
  );
}

function isPluginHandlerJsFile(rel) {
  const parts = rel.split(sep);
  if (parts[0] !== "plugins" && parts[0] !== "templates") return false;
  if (!rel.endsWith(".js")) return false;
  if (rel.endsWith(".test.js")) return false;
  return true;
}

/**
 * Lines of Chinese text, outside comments, in each framework source file that
 * has any. A file that is not listed, or whose count changes, fails the check.
 * Before adding a line here, ask who reads the text: a model reads English
 * (or the Chinese variant of an instruction, chosen by `instructionLocaleFor`);
 * a player reads a locale pair.
 */
const FRAMEWORK_CHINESE_LINES = {
  // Player-facing label and notice pairs.
  "apps/desktop/src/main-i18n.ts": 81,
  "apps/server/src/routes/api/bootstrap/compactor.ts": 1,
  "apps/server/src/routes/api/bootstrap/plugin-rpc-wiring.ts": 2,
  "apps/server/src/routes/api/plugin-diagnostics.ts": 1,
  "apps/server/src/routes/api/session/action-kinds.ts": 6,
  "apps/server/src/routes/api/session/commands.ts": 4,
  "apps/server/src/routes/misc-api/plugin-flow.ts": 6,
  // The numerals that number a line ("一、") in a secret that an agent may have copied.
  "packages/core/src/agents/secret-copy.ts": 1,
  // Author-facing and player-facing Chinese/English plain-language rendering and CLI output.
  "packages/core/src/agents/acts.ts": 2,
  "packages/core/src/context/host.ts": 2,
  "packages/core/src/create/choices.ts": 16,
  "packages/core/src/create/draft.ts": 2,
  "packages/core/src/create/examples.ts": 18,
  "packages/core/src/create/extend.ts": 4,
  "packages/core/src/create/item-label.ts": 3,
  "packages/core/src/create/item-summary.ts": 35,
  "packages/core/src/create/listing.ts": 83,
  "packages/core/src/create/next-steps.ts": 17,
  "packages/core/src/create/package-plan.ts": 1,
  "packages/core/src/create/readiness.ts": 28,
  "packages/core/src/game.ts": 4,
  "packages/core/src/midgame.ts": 35,
  "packages/core/src/mine.ts": 1,
  "packages/core/src/panels.ts": 10,
  "packages/core/src/rules/describe.ts": 119,
  "packages/core/src/runtime-consent.ts": 34,
  "packages/kit/src/authoring.ts": 5,
  "packages/kit/src/create-ask.ts": 25,
  "packages/kit/src/create-folder.ts": 8,
  "packages/kit/src/create.ts": 9,
  "packages/kit/src/lock.ts": 1,
  "packages/kit/src/play.ts": 43,
  "packages/kit/src/rules.ts": 10,
  // Player-name locale pair written into imported world content.
  "apps/server/src/world-import/st/macros.ts": 1,
  "packages/runtime/src/interaction/interaction-submission.ts": 18,
  "packages/plugin-handlers-utils/src/locale-registry.ts": 4,
  // Chinese variants of framework instructions, each beside its English text.
  // Adapter instructions use the host-selected session instruction language.
  "packages/ai-provider/src/adapters/structured-output.ts": 1,
  "packages/ai-provider/src/adapters/http/anthropic-readers.ts": 1,
  "packages/context/src/message-insertion.ts": 3,
  "packages/context/src/prompt-assembler.ts": 2,
  "packages/context/src/prompt-internals.ts": 14,
  "packages/context/src/session-context.ts": 1,
  "packages/plugin-handlers-utils/src/character-sheets.ts": 1,
  // Includes the Chinese speech-verb pattern for quotation lead-ins.
  "packages/plugin-handlers-utils/src/narrative-review.ts": 19,
  // Chinese omission marker and condensed-step header, selected by instructionLocaleFor.
  "packages/runtime/src/agent-loop/loop-context-policy.ts": 2,
  "packages/runtime/src/agent-loop/loop-prompts.ts": 1,
  "packages/runtime/src/agent-loop/request-context-budget.ts": 2,
  "packages/runtime/src/agent-loop/tool-result-text.ts": 2,
  "packages/runtime/src/commit/commit-ui.ts": 2,
  "packages/runtime/src/llm/gateway-llm-adapter.ts": 1,
  "packages/runtime/src/retry/retry-common.ts": 3,
  "packages/plugin-handlers-utils/src/dimension-query.ts": 1,
  // A Chinese variant of a context-truncation marker.
  "packages/context/src/budget.ts": 1,
  // Patterns that match Chinese text.
  "packages/create/src/validation-helpers.ts": 7,
  "packages/plugin-handlers-utils/src/objective-matching.ts": 6,
  "packages/runtime/src/agent-loop/story-output.ts": 1,
  "packages/tools/src/builtin/tool-search.ts": 2,
  // Example input for tests.
  "packages/plugin-test-utils/src/factories.ts": 1,
};

function frameworkRoots() {
  const packages = resolve(REPO_ROOT, "packages");
  return [
    "apps/server/src",
    "apps/desktop/src",
    ...readdirSync(packages)
      .filter((name) => existsSync(join(packages, name, "src")))
      .sort()
      .map((name) => `packages/${name}/src`),
  ];
}

// A UI-label-ish object key assigned a bare quoted string literal. Catches
// `label: "观察"` written into plugin_data by a tool/handler (which bypasses
// the JSON/frontmatter scans above and renders untranslated for en players),
// without matching I18nText objects (`label: { zh: … }` — the value starts with
// `{`, not a quote) or prose constants (not a `label:` assignment).
const HANDLER_LABEL_RE =
  /\b(label|title|placeholder|tooltip)\s*:\s*(["'`])((?:(?!\2).)*)\2/g;

// Locale branching must go through the shared resolver/default-locale helper.
// Prefix/split checks silently treat every new locale as one of two languages
// and can cross script boundaries such as zh-Hant -> zh-Hans.
const UNSAFE_HANDLER_LOCALE_BRANCH_RE =
  /\b(?:ctx\.)?locale\b[^\n]{0,160}(?:\.startsWith\(\s*["'`][a-z]{2}|\.split\(\s*["'`][-_])/gi;

function checkHandlerJsFiles() {
  const files = collectFiles(isPluginHandlerJsFile);
  let totalViolations = 0;

  for (const rel of files) {
    const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
    HANDLER_LABEL_RE.lastIndex = 0;
    let match;
    while ((match = HANDLER_LABEL_RE.exec(text)) !== null) {
      const key = match[1];
      const literal = match[3];
      if (!CJK_REGEX.test(literal)) continue;
      totalViolations += 1;
      console.error(
        `${rel}: \`${key}: "${literal.slice(0, 60)}"\` is a bare-CJK display label written from a handler - write the English text and translate it in locales/<locale>.yaml: labelText(ctx, "English") for text the client draws, translate(ctx, "English") for text in the session's language.`,
      );
    }
    for (const hit of findChineseToolText(text)) {
      totalViolations += 1;
      console.error(
        `${rel}:${hit.line}: tool or parameter description "${hit.text}" is Chinese - a tool definition is an instruction and goes to the model in every session language; write it in English.`,
      );
    }
    UNSAFE_HANDLER_LOCALE_BRANCH_RE.lastIndex = 0;
    while ((match = UNSAFE_HANDLER_LOCALE_BRANCH_RE.exec(text)) !== null) {
      totalViolations += 1;
      console.error(
        `${rel}: unsafe locale prefix/split branch "${match[0].slice(0, 120)}" - use translate() / labelText() from @covel/plugin-handlers-utils with locales/<locale>.yaml, or pickLocaleText() for an instruction that exists in English and Chinese only.`,
      );
    }
  }

  return { files, totalViolations };
}

function collectFiles(predicate) {
  const files = [];
  for (const root of SCAN_ROOTS) {
    for (const full of walkFiles(resolve(REPO_ROOT, root))) {
      const rel = relative(REPO_ROOT, full);
      if (EXEMPT_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
      if (predicate(rel)) files.push(rel);
    }
  }
  files.sort();
  return files;
}

function isTemplatedString(value) {
  return /^\s*\{\{[^}]+\}\}\s*$/.test(value);
}

function reportBareCjk(violations, pathStack, value, context) {
  if (!CJK_REGEX.test(value)) return;
  violations.push({
    kind: "bare-cjk",
    path: pathStack.slice(),
    value,
    context,
  });
}

function reportIncompleteLocale(violations, pathStack, value, context) {
  if (Object.keys(value).some(isEnglishLocaleKey)) return;
  violations.push({
    kind: "incomplete-locale",
    path: pathStack.slice(),
    value: JSON.stringify(value),
    context,
  });
}

function walkJsonValue(value, pathStack, violations) {
  if (value == null) return;
  if (typeof value === "string") {
    reportBareCjk(violations, pathStack, value, "JSON UI");
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      pathStack.push(`[${index}]`);
      walkJsonValue(item, pathStack, violations);
      pathStack.pop();
    });
    return;
  }
  if (typeof value === "object") {
    if (isI18nTextObject(value)) {
      reportIncompleteLocale(violations, pathStack, value, "JSON UI");
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      pathStack.push(key);
      walkJsonValue(child, pathStack, violations);
      pathStack.pop();
    }
  }
}

function fieldMayBeVisible(pathStack, keys = USER_VISIBLE_KEYS) {
  if (pathStack.length === 0) return false;
  const last = pathStack[pathStack.length - 1];
  if (keys.has(last)) return true;
  return pathStack.some((part) => keys.has(part));
}

function walkPluginField(
  value,
  pathStack,
  violations,
  context = "PLUGIN.md frontmatter",
  keys = USER_VISIBLE_KEYS,
) {
  if (value == null) return;
  const visible = fieldMayBeVisible(pathStack, keys);
  if (typeof value === "string") {
    if (visible && !isTemplatedString(value)) {
      reportBareCjk(violations, pathStack, value, context);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      pathStack.push(`[${index}]`);
      walkPluginField(item, pathStack, violations, context, keys);
      pathStack.pop();
    });
    return;
  }
  if (typeof value === "object") {
    if (visible && isI18nTextObject(value)) {
      // Plugin maps are diagnosed by the shared manifest-label check below.
      // Compiled world overlays still need their English fallback checked.
      if (context === "world.yaml")
        reportIncompleteLocale(violations, pathStack, value, context);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      pathStack.push(key);
      walkPluginField(child, pathStack, violations, context, keys);
      pathStack.pop();
    }
  }
}

function normalizeTemplatePlaceholders(frontmatter) {
  return frontmatter.replaceAll(/\{\{[^}]+\}\}/g, "template-placeholder");
}

function printViolation(rel, violation) {
  const pathStr = pathToString(violation.path);
  const sample = violation.value.slice(0, 120);
  if (violation.kind === "bare-cjk" && violation.context === "world.yaml") {
    console.error(
      `${rel}: "${pathStr}" has no English text ("${sample}") - add it under the same path in world.en-US.yaml beside world.yaml`,
    );
    return;
  }
  if (violation.kind === "bare-cjk") {
    console.error(
      `${rel}: "${pathStr}" contains bare CJK string "${sample}" in ${violation.context} - wrap it in an I18nText object with the target locale and an English fallback`,
    );
    return;
  }
  console.error(
    `${rel}: "${pathStr}" is an I18nText object without an English fallback locale: ${sample}`,
  );
}

function checkJsonFiles() {
  const files = collectFiles(isUiJsonFile);
  let totalViolations = 0;

  for (const rel of files) {
    const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      console.error(`${rel}: failed to parse JSON - ${err.message}`);
      totalViolations += 1;
      continue;
    }

    const violations = [];
    walkJsonValue(parsed, [], violations);
    for (const violation of violations) {
      totalViolations += 1;
      printViolation(rel, violation);
    }
  }

  return { files, totalViolations };
}

function checkPluginMarkdownFiles() {
  const files = collectFiles(isPluginMarkdownFile);
  let totalViolations = 0;

  for (const rel of files) {
    const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
    let parsed;
    try {
      parsed = readPlainYamlFrontmatter(
        normalizeTemplatePlaceholders(text),
      ).data;
    } catch (err) {
      console.error(`${rel}: failed to parse frontmatter - ${err.message}`);
      totalViolations += 1;
      continue;
    }

    const manifestFile = rel.split(sep).slice(2).join("/");
    for (const problem of inlineManifestLabelProblems(parsed, manifestFile)) {
      console.error(`${rel}: ${problem}`);
      totalViolations += 1;
    }

    const violations = [];
    walkPluginField(parsed, [], violations);
    for (const violation of violations) {
      totalViolations += 1;
      printViolation(rel, violation);
    }
  }

  return { files, totalViolations };
}

// World manifests: world.yaml display fields (name/summary + memoryBlocks /
// characterAttributes labels) must have an English text, same contract as
// plugins. world.yaml itself holds one language; the English text comes from
// the `world.<locale>.yaml` overlay, so the check runs on the manifest with its
// overlays compiled in, as the loader reads it. The `data/` content (character
// cards, rule prose) is authored narrative and is intentionally out of scope
// here.
const WORLD_VISIBLE_KEYS = new Set([
  ...USER_VISIBLE_KEYS,
  "name", // world title + characterAttributes[].name
  "extractionHint", // memoryBlocks[].extractionHint
]);

function checkWorldFiles() {
  const files = [];
  for (const full of walkFiles(resolve(REPO_ROOT, "worlds"))) {
    const rel = relative(REPO_ROOT, full);
    if (basename(rel) !== "world.yaml") continue;
    files.push(rel);
  }
  files.sort();

  let totalViolations = 0;
  for (const rel of files) {
    const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
    let parsed;
    try {
      parsed = YAML.parse(text);
    } catch (err) {
      console.error(`${rel}: failed to parse world.yaml - ${err.message}`);
      totalViolations += 1;
      continue;
    }
    const worldDir = resolve(REPO_ROOT, rel, "..");
    const baseLocale =
      typeof parsed?.defaultLocale === "string"
        ? parsed.defaultLocale
        : "zh-CN";
    let compiled = parsed;
    try {
      for (const name of readdirSync(worldDir).sort()) {
        const tag = /^world\.([A-Za-z0-9-]+)\.yaml$/.exec(name)?.[1];
        const locale = tag ? canonicalizeLocale(tag) : undefined;
        if (!locale || !isKnownLocale(locale)) continue;
        compiled = applyLocaleOverlay(
          compiled,
          YAML.parse(readFileSync(join(worldDir, name), "utf8")),
          { mode: "compile", locale, baseLocale },
        ).value;
      }
    } catch (err) {
      console.error(`${rel}: failed to read a locale file - ${err.message}`);
      totalViolations += 1;
      continue;
    }
    const violations = [];
    walkPluginField(compiled, [], violations, "world.yaml", WORLD_VISIBLE_KEYS);
    for (const violation of violations) {
      totalViolations += 1;
      printViolation(rel, violation);
    }
  }
  return { files, totalViolations };
}

/**
 * Bundled plugins ship Chinese: every label, and every text of the UI and
 * the code, needs a `zh` translation. A label translation also has to belong
 * to the English text the manifest has now: `locales/lock.json` records the
 * text each one was made from.
 */
async function checkBundledTranslations() {
  const pluginsDir = resolve(REPO_ROOT, "plugins");
  let problems = 0;
  const report = (message) => {
    problems += 1;
    console.error(message);
  };
  for (const name of readdirSync(pluginsDir).sort()) {
    const root = join(pluginsDir, name);
    if (name.startsWith("_") || !existsSync(join(root, "PLUGIN.md"))) continue;
    const zh = `plugins/${name}/locales/zh.yaml`;
    let state;
    try {
      state = await pluginTranslationStatus(root, "zh");
    } catch (error) {
      report(`plugins/${name}: ${error.message}`);
      continue;
    }
    const { labels, messages } = state;
    for (const unit of labels.missing)
      report(
        `plugins/${name}/${unit.file}: ${unit.pointer} "${unit.text.slice(0, 60)}" has no Chinese translation - add it to ${zh} under "${unit.file}".`,
      );
    for (const unit of labels.stale)
      report(
        `plugins/${name}/${unit.file}: ${unit.pointer} changed after its Chinese translation was made - update the translation in ${zh}, then run \`pnpm i18n lock plugins/${name}\`.`,
      );
    if (labels.unlocked.length > 0)
      report(
        `plugins/${name}: ${labels.unlocked.length} label translation(s) are not recorded in locales/lock.json - check them against the English text, then run \`pnpm i18n lock plugins/${name}\`.`,
      );
    for (const { file, where, text } of messages.missing)
      report(
        `plugins/${name}/${file}: ${where} "${text.slice(0, 60)}" has no Chinese translation - add it to ${zh} under messages (repeat the English text when it is the same in Chinese).`,
      );
  }
  return problems;
}

const jsonResult = checkJsonFiles();
const uiCoverageMissing = await checkBundledTranslations();
const pluginMdResult = checkPluginMarkdownFiles();
const handlerJsResult = checkHandlerJsFiles();
const worldResult = checkWorldFiles();
const frameworkProblems = checkFrameworkChinese({
  repoRoot: REPO_ROOT,
  roots: frameworkRoots(),
  allowed: FRAMEWORK_CHINESE_LINES,
});
for (const problem of frameworkProblems) console.error(problem);
const totalViolations =
  jsonResult.totalViolations +
  uiCoverageMissing +
  pluginMdResult.totalViolations +
  handlerJsResult.totalViolations +
  worldResult.totalViolations +
  frameworkProblems.length;

if (totalViolations > 0) {
  console.error(
    `\ncheck-plugin-i18n: ${totalViolations} violation(s) across ${jsonResult.files.length} plugin/template UI file(s), ${pluginMdResult.files.length} PLUGIN.md file(s), ${handlerJsResult.files.length} handler .js file(s), and ${worldResult.files.length} world.yaml file(s)`,
  );
  process.exit(1);
}

console.log(
  `check-plugin-i18n: OK (${jsonResult.files.length} plugin/template UI file(s), ${pluginMdResult.files.length} PLUGIN.md file(s), ${handlerJsResult.files.length} handler .js file(s), ${worldResult.files.length} world.yaml file(s), ${Object.keys(FRAMEWORK_CHINESE_LINES).length} framework file(s) with recorded Chinese text scanned)`,
);
