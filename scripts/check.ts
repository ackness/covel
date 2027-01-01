import { execFileSync } from "node:child_process";
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Contract } from "#kernel";
import root from "../package.json" with { type: "json" };
import engine from "../packages/engine/package.json" with { type: "json" };
import { findModuleSpecifiers, tokenizeSource, validateThemeCss } from "../cli/studio-packs.ts";
import { checkTexts, readTexts } from "../cli/texts.ts";

export { findModuleSpecifiers };

const HOST_CLI_IMPORTS = new Set(["../../cli/model-shared.ts", "../../cli/texts.ts"]);
const isSafeSubpath = (name: string, prefix: string) =>
  name.startsWith(prefix) && posix.normalize(name.slice(prefix.length)) === name.slice(prefix.length) && !name.slice(prefix.length).startsWith("..");

export const isAiSdkSpecifier = (name: string): boolean => name === "ai" || name.startsWith("ai/") || name.startsWith("@ai-sdk/");

/** Detects top-level `scope: "host"` inside `definePlugin({ ... })` using the shared TS/JS lexer. */
export function isHostPluginSource(source: string): boolean {
  const tokens = tokenizeSource(source);
  for (let i = 0; i < tokens.length - 3; i++) {
    if (tokens[i]!.k !== "id" || tokens[i]!.v !== "definePlugin" || tokens[i + 1]!.v !== "(" || tokens[i + 2]!.v !== "{") continue;
    let depth = 1, parens = 0, keyStart = true;
    for (let j = i + 3; j < tokens.length && depth > 0; j++) {
      const t = tokens[j]!;
      if (t.k === "p" && t.v === "{") { depth++; keyStart = false; continue; }
      if (t.k === "p" && t.v === "}") { depth--; continue; }
      if (depth !== 1) continue;
      if (t.k === "p" && (t.v === "(" || t.v === "[")) { parens++; keyStart = false; continue; }
      if (t.k === "p" && (t.v === ")" || t.v === "]")) { parens = Math.max(0, parens - 1); continue; }
      if (parens !== 0) continue;
      if (keyStart && (t.k === "id" || t.k === "str") && t.v === "scope" && tokens[j + 1]?.v === ":" && tokens[j + 2]?.k === "str" && tokens[j + 2]?.v === "host") return true;
      keyStart = t.k === "p" && t.v === ",";
    }
  }
  return false;
}

export const isAllowedPluginImport = (name: string, host: boolean): boolean => {
  if (name === "#kernel" || name === "zod" || isSafeSubpath(name, "#contracts/")) return true;
  if (name.startsWith("./")) return posix.normalize(name) === name.slice(2) && !name.slice(2).startsWith("..");
  if (!host) return false;
  if (HOST_CLI_IMPORTS.has(posix.normalize(name))) return name === posix.normalize(name);
  return !name.startsWith(".") && !name.startsWith("#") && !name.startsWith("/");
};

export const isAllowedContractImport = (name: string): boolean =>
  name === "#kernel" || name === "zod" || (name.startsWith("./") && posix.normalize(name) === name.slice(2) && !name.slice(2).startsWith(".."));

const SOURCE_FILE_ALARM = 600, TEST_FILE_ALARM = 700;
const GARBAGE_TEST_NAME = /(?:^|[-_])(fix|fixes|regression|regressions|misc|temp|tmp)\.(?:test|spec)\.ts$/i;
const CREATE_WEB_ALLOW = new Set(["tests/http-harness.ts", "tests/public.test.ts", "tests/health.test.ts"]);
const CLI_PLAY_ALLOW = new Set(["tests/fork.test.ts", "tests/models-ui.test.ts", "tests/narrators.test.ts", "tests/play.test.ts", "tests/v1-save-notice.test.ts", "tests/world.test.ts", "tests/worlds.test.ts"]);

export function extractCodeDataSlots(sources: string[]): Set<string> {
  const slots = new Set<string>();
  for (const src of sources) {
    for (const m of src.matchAll(/\bdata-slot=["']([a-z0-9-]+)["']/g)) slots.add(m[1]!);
    for (const m of src.matchAll(/\bdata-slot=\{([^}]+)\}/g))
      for (const s of m[1]!.matchAll(/["']([a-z0-9-]+)["']/g)) slots.add(s[1]!);
  }
  return slots;
}

export function extractDocDataSlots(doc: string): Set<string> | null {
  const start = doc.indexOf("| Area | `data-slot` Hooks");
  if (start < 0) return null;
  const end = doc.indexOf("\n## ", start);
  const table = end < 0 ? doc.slice(start) : doc.slice(start, end);
  const slots = new Set<string>();
  for (const line of table.split("\n").slice(2)) {
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    for (const m of cells[1]!.matchAll(/`([a-z0-9-]+)`/g)) slots.add(m[1]!);
  }
  return slots;
}

export function checkTestHygiene(files: { path: string; src: string }[]): { problems: string[]; alarms: string[] } {
  const problems: string[] = [];
  const alarms: string[] = [];
  for (const { path, src } of files) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (GARBAGE_TEST_NAME.test(base)) problems.push(`${path}: fold regression assertions into the matching domain test file`);
    if (!path.startsWith("tests/browser/")) {
      if (/\bcreateWeb\s*\(/.test(src) && !CREATE_WEB_ALLOW.has(path)) problems.push(`${path}: use startWeb() from tests/http-harness.ts instead of raw createWeb()`);
      if (/cli\/play\.ts/.test(src) && !CLI_PLAY_ALLOW.has(path)) alarms.push(`${path}: spawns cli/play.ts (justify or fold into tests/play.test.ts)`);
    } else if (/\bwaitForFunction\s*\(\s*async\b/.test(src)) {
      problems.push(`${path}: avoid async page.waitForFunction(); use waitUntil() from tests/browser/harness.ts`);
    }
  }
  return { problems, alarms };
}

/** Keeps architecture borders, themeability, and test anti-boilerplate rules; reports test/file size alarms without rigid clamps. */
async function main(): Promise<void> {
  const problems: string[] = [];
  const alarms: string[] = [];
  const norm = (p: string) => p.replaceAll("\\", "/");
  const read = (path: string) => readFileSync(path, "utf8");
  const lineCount = (path: string) => read(path).split("\n").length - 1;
  const lines = (paths: string[]) => paths.reduce((sum, path) => sum + lineCount(path), 0);
  const imports = (path: string) => findModuleSpecifiers(read(path));
  const limit = (name: string, paths: string[], max: number, extra = "") => {
    const count = lines(paths);
    console.log(`${name}: ${count}/${max} lines${extra}`);
    if (count > max) problems.push(`${name} has ${count} lines; the limit is ${max}`);
  };
  const advise = (name: string, paths: string[], ref: number, extra = "") => {
    const count = lines(paths);
    console.log(`${name}: ${count} lines (ref ${ref})${extra}`);
    if (count > ref) alarms.push(`${name} at ${count} lines (above ${ref} reference; justify growth or simplify)`);
  };

  const { zod, "intl-messageformat": intl } = root.dependencies;
  if (engine.version !== root.version || !isDeepStrictEqual(engine.dependencies, { zod, "intl-messageformat": intl }))
    problems.push("packages/engine/package.json must match the root version and portable dependencies");
  for (const path of globSync("{kernel,contracts,plugins/storage-memory,packages/engine/src}/**/*.ts"))
    if (/\bnode:|\bBuffer\b|\bprocess\./.test(read(path))) problems.push(`${path} uses Node APIs in the portable engine`);

  const kernel = globSync("kernel/**/*.ts");
  limit("kernel", kernel, 1800);
  for (const path of kernel) for (const name of imports(path))
    if (!name.startsWith("./") && name !== "zod" && name !== "intl-messageformat") problems.push(`${path} may not import ${name}`);

  for (const path of globSync("contracts/**/*.ts"))
    for (const name of imports(path))
      if (!isAllowedContractImport(name)) problems.push(`${path} may not import ${name}`);

  const pluginEntries = globSync("plugins/*/index.ts");
  let maxPlugin = { name: "", count: 0 };
  for (const entry of pluginEntries) {
    const dir = norm(dirname(entry));
    const files = globSync(`${dir}/**/*.ts`);
    const count = lines(files);
    if (count > maxPlugin.count) maxPlugin = { name: dir, count };
    if (count > 500) problems.push(`${dir} has ${count} lines; the limit is 500`);
    const host = isHostPluginSource(read(entry));
    for (const path of files) for (const name of imports(path)) if (!isAllowedPluginImport(name, host)) problems.push(`${path} may not import ${name}`);
  }
  console.log(`plugins: ${pluginEntries.length} checked, max ${maxPlugin.name} (${maxPlugin.count}/500 lines)`);

  for (const path of globSync("{kernel,contracts,plugins,packages/engine/src,cli,web,scripts,tests}/**/*.ts"))
    if (!norm(path).startsWith("plugins/models/") && !norm(path).startsWith("plugins/media-models/"))
      for (const name of imports(path)) if (isAiSdkSpecifier(name)) problems.push(`${path} may not import ${name}; only plugins/models and plugins/media-models may use the AI SDK`);

  const allCode = globSync("{kernel,contracts,plugins,packages/engine/src,cli,web,scripts,themes}/**/*.{ts,js,css}");
  const webUiFiles = globSync("web-ui/src/**/*.{ts,tsx,css}");
  const unitTests = globSync("tests/*.ts");
  const browserTests = globSync("tests/browser/*.ts");
  const browserSpecs = globSync("tests/browser/*.spec.ts");
  limit("all code", allCode, 33500);
  limit("web-ui", webUiFiles, 24100);
  advise("unit tests", unitTests, 14000, ` (${unitTests.length} files, ref 48)`);
  if (unitTests.length > 48) alarms.push(`unit tests have ${unitTests.length} files (ref 48; justify new file or fold into existing domain test)`);
  advise("browser tests", browserTests, 7300, ` (${browserSpecs.length} specs, ref 14)`);
  if (browserSpecs.length > 14) alarms.push(`browser tests have ${browserSpecs.length} specs (ref 14; justify new spec or fold into existing UI domain)`);
  limit("AGENTS.md", ["AGENTS.md"], 90);

  const desktopSrc = globSync("desktop/src/**/*.ts");
  const largeFiles = [
    ...[...allCode, ...webUiFiles, ...desktopSrc].map((p) => ({ path: norm(p), n: lineCount(p), ref: SOURCE_FILE_ALARM })),
    ...[...unitTests, ...browserTests].map((p) => ({ path: norm(p), n: lineCount(p), ref: TEST_FILE_ALARM })),
  ].filter((f) => f.n > f.ref);
  if (largeFiles.length > 0) console.log(`large files (>${SOURCE_FILE_ALARM} src / >${TEST_FILE_ALARM} test): ${largeFiles.length}`);

  const testHygiene = checkTestHygiene([...unitTests, ...browserTests].map((p) => ({ path: norm(p), src: read(p) })));
  problems.push(...testHygiene.problems);
  alarms.push(...testHygiene.alarms);
  for (const alarm of alarms) console.log(`alarm: ${alarm}`);

  for (const path of [...kernel, ...globSync("{plugins,contracts,packages/engine/src,cli,web}/**/*.ts")])
    if (/[^\x00-\x7F]/.test(read(path))) problems.push(`${path} has text that belongs in a texts folder`);
  const htmlSink = /\b(?:dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML)\b/;
  for (const path of globSync("web/shared/**/*.ts"))
    if (htmlSink.test(read(path))) problems.push(`${path} uses a raw HTML sink`);
  const webUiSources: string[] = [];
  for (const path of globSync("web-ui/src/**/*.{ts,tsx}")) {
    const src = read(path);
    webUiSources.push(src);
    if (/[^\x00-\x7F]/.test(src)) problems.push(`${path} has non-ASCII text that belongs in a texts folder`);
    if (htmlSink.test(src)) problems.push(`${path} uses a raw HTML sink`);
    if (/\bstyle=\{\{/.test(src)) problems.push(`${path} uses a JSX inline style object; use CSS tokens or classes`);
    for (const name of imports(path)) if (isAiSdkSpecifier(name)) problems.push(`${path} may not import ${name}; only plugins/models may use the AI SDK`);
  }
  for (const path of globSync("themes/**/*.css")) {
    const siblings = new Set(readdirSync(dirname(path)));
    for (const issue of validateThemeCss(read(path), siblings)) problems.push(`${path}: ${issue}`);
  }

  const codeSlots = extractCodeDataSlots(webUiSources);
  const docSlots = extractDocDataSlots(read("docs/themes.md"));
  if (!docSlots) problems.push("docs/themes.md is missing the data-slot catalog table");
  else {
    const undocumented = [...codeSlots].filter((s) => !docSlots.has(s)).sort();
    const phantom = [...docSlots].filter((s) => !codeSlots.has(s)).sort();
    console.log(`data-slot parity: ${codeSlots.size}/${docSlots.size}`);
    if (undocumented.length > 0) problems.push(`docs/themes.md missing data-slot(s): ${undocumented.join(", ")}`);
    if (phantom.length > 0) problems.push(`docs/themes.md lists unused data-slot(s): ${phantom.join(", ")}`);
  }

  const tools = new Set<string>();
  for (const path of globSync("contracts/**/*.ts"))
    for (const { name, methods } of Object.values(await import(pathToFileURL(resolve(path)).href)) as Contract[])
      for (const [method, { input }] of Object.entries(methods ?? {}))
        for (const part of ["", ...Object.keys("shape" in input ? (input.shape as object) : {}).map((field) => `.${field}`)]) tools.add(`${name}/${method}${part}`);

  for (const folder of globSync("{plugins/*,cli}/texts")) {
    const texts = readTexts(folder);
    problems.push(...checkTexts(folder, texts, tools));
    for (const [language, messages] of Object.entries(texts)) {
      const missing = Object.keys(texts.en ?? {}).filter((key) => !(key in messages));
      if (missing.length > 0) console.log(`${folder}/${language} falls back for: ${missing.join(", ")}`);
    }
  }

  const secret = /\/(?:home|Users)\/[\w.-]+\/|[A-Z]:\\Users\\|\bsk-[\w-]{20,}|\bgh[opsu]_\w{30,}|\bgithub_pat_\w{30,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY/;
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "pipe", "ignore"] });
  for (const path of git("ls-files", "-z").split("\0")) if (path && existsSync(path) && secret.test(read(path))) problems.push(`${path} contains a private path or a key`);
  const baseRef = process.env.COVEL_CHECK_BASE_REF?.trim() || "origin/main";
  let commits: string[] = [];
  try { git("merge-base", baseRef, "HEAD"); commits = git("rev-list", `${baseRef}..HEAD`).split("\n").filter(Boolean); } catch {
    const note = `cannot verify commit history privacy against ${baseRef} (missing ref or shallow checkout)`;
    if (process.env.CI === "true" || process.env.COVEL_CHECK_BASE_REF?.trim()) problems.push(note); else console.warn(`warning: ${note}`);
  }
  const addedOf = (c: string) => git("show", "--format=", "--first-parent", c).split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++ ")).join("\n");
  for (const c of commits) if (secret.test(git("show", "-s", "--format=%B", c)) || secret.test(addedOf(c))) problems.push(`commit ${c.slice(0, 7)} contains a private path or a key; rewrite it before pushing`);

  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await main();
