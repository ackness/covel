import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Contract } from "#kernel";
import { checkTexts, readTexts } from "../cli/texts.ts";

const REGEX_PREV = new Set(["", "(", "[", "{", ",", ";", ":", "=", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">", "return", "throw", "case", "of", "in", "typeof", "void", "delete", "await", "yield"]);

/** Parses TS/JS module specifiers (static imports/exports, dynamic import/require, parenthesized & concatenated literals) without external AST deps (TS 7 tsgo has no JS AST API). */
export function findModuleSpecifiers(source: string): string[] {
  const tokens: { k: "id" | "str" | "tpl" | "p"; v: string }[] = [];
  const tplStack: number[] = [];
  let i = 0, prev = "", braces = 0;
  const readQuoted = (q: string, tpl = false): { v: string; interp: boolean } => {
    let v = "";
    for (i++; i < source.length; i++) {
      const ch = source[i]!;
      if (ch === "\\") { if (++i < source.length) v += source[i]!; continue; }
      if (tpl && ch === "$" && source[i + 1] === "{") { i += 2; tplStack.push(++braces); return { v, interp: true }; }
      if (ch === q) { i++; return { v, interp: false }; }
      v += ch;
    }
    return { v, interp: false };
  };
  while (i < source.length) {
    const ch = source[i]!, next = source[i + 1] ?? "";
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && next === "/") { i = source.indexOf("\n", i + 2); if (i < 0) break; continue; }
    if (ch === "/" && next === "*") { i = source.indexOf("*/", i + 2); if (i < 0) break; i += 2; continue; }
    if (ch === "/" && REGEX_PREV.has(prev)) {
      for (i++; i < source.length && source[i] !== "\n"; i++) {
        if (source[i] === "\\") i++;
        else if (source[i] === "[") { while (++i < source.length && source[i] !== "]") if (source[i] === "\\") i++; }
        else if (source[i] === "/") { i++; break; }
      }
      prev = ")"; continue;
    }
    if (ch === "}" && tplStack.at(-1) === braces) { tplStack.pop(); braces--; readQuoted("`", true); prev = ")"; continue; }
    if (ch === '"' || ch === "'") { tokens.push({ k: "str", v: readQuoted(ch).v }); prev = ")"; continue; }
    if (ch === "`") { const t = readQuoted("`", true); tokens.push({ k: t.interp ? "tpl" : "str", v: t.v }); prev = ")"; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[\w$]/.test(source[end]!)) end++;
      prev = source.slice(i, end); tokens.push({ k: "id", v: prev }); i = end; continue;
    }
    if (ch === "{") braces++; else if (ch === "}") braces = Math.max(0, braces - 1);
    tokens.push({ k: "p", v: ch }); prev = ch; i++;
  }
  const readArgString = (start: number): string | undefined => {
    let k = start;
    while (tokens[k]?.k === "p" && tokens[k]?.v === "(") k++;
    if (tokens[k]?.k === "tpl") return tokens[k]!.v;
    k = start;
    const atom = (): string | undefined => {
      if (tokens[k]?.k === "p" && tokens[k]?.v === "(") {
        k++;
        const inner = expr();
        return inner !== undefined && tokens[k]?.k === "p" && tokens[k]?.v === ")" ? (k++, inner) : undefined;
      }
      return tokens[k]?.k === "str" ? tokens[k++]!.v : undefined;
    };
    const expr = (): string | undefined => {
      let left = atom();
      if (left === undefined) return undefined;
      while (tokens[k]?.k === "p" && tokens[k]?.v === "+") {
        k++;
        const right = atom();
        if (right === undefined) return undefined;
        left += right;
      }
      if (tokens[k]?.k === "id" && tokens[k]?.v === "as" && tokens[k + 1]?.k === "id") k += 2;
      return left;
    };
    const val = expr();
    return val !== undefined && tokens[k]?.k === "p" && (tokens[k]?.v === ")" || tokens[k]?.v === ",") ? val : undefined;
  };
  const skipParens = (openIdx: number): number => {
    let depth = 0;
    for (let k = openIdx; k < tokens.length; k++) {
      if (tokens[k]?.k === "p" && tokens[k]?.v === "(") depth++;
      else if (tokens[k]?.k === "p" && tokens[k]?.v === ")") if (--depth === 0) return k + 1;
    }
    return -1;
  };
  const out: string[] = [];
  for (let j = 0; j < tokens.length; j++) {
    const cur = tokens[j]!, t1 = tokens[j + 1];
    if (cur.k !== "id") continue;
    if ((cur.v === "import" || cur.v === "from") && t1?.k === "str") out.push(t1.v);
    else if ((cur.v === "import" || cur.v === "require") && t1?.k === "p" && t1.v === "(") {
      const spec = readArgString(j + 2);
      if (spec !== undefined) out.push(spec);
    } else if (cur.v === "createRequire" && t1?.k === "p" && t1.v === "(") {
      const after = skipParens(j + 1);
      if (after > 0 && tokens[after]?.k === "p" && tokens[after]?.v === "(") {
        const spec = readArgString(after + 1);
        if (spec !== undefined) out.push(spec);
      }
    }
  }
  return out;
}

export const isAiSdkSpecifier = (name: string): boolean => name === "ai" || name.startsWith("ai/") || name.startsWith("@ai-sdk/");

const SOURCE_FILE_MAX = 600, TEST_FILE_MAX = 700;
const LEGACY_FILE_CAPS: Record<string, number> = {
  "web-ui/src/features/game/session.ts": 1172, "web-ui/src/features/game/index.tsx": 1010, "web-ui/src/features/settings/ModelsTab.tsx": 947,
  "web/server.ts": 944, "web-ui/src/features/story/FormBlock.tsx": 835, "web-ui/src/features/world-editor/index.tsx": 818, "kernel/kernel.ts": 816,
  "web-ui/src/features/settings/AppearanceTab.tsx": 777, "web-ui/src/features/story/StoryView.tsx": 776, "web-ui/src/components/SchemaForm.tsx": 683,
  "web-ui/src/features/game-settings/index.tsx": 670, "web-ui/src/state/app.tsx": 659, "web/shared/appearance.ts": 605, "cli/install.ts": 604,
  "web-ui/src/features/side/SidePanel.tsx": 603, "tests/browser/react-settings.spec.ts": 893, "tests/kernel.test.ts": 877,
  "tests/browser/react-themes-rescue.spec.ts": 854, "tests/public.test.ts": 715, "tests/browser/browser-saves.spec.ts": 715,
};
const GARBAGE_TEST_NAME = /(?:^|[-_])(fix|fixes|regression|regressions|misc|temp|tmp)\.(?:test|spec)\.ts$/i;
const CREATE_WEB_ALLOW = new Set(["tests/http-harness.ts", "tests/public.test.ts", "tests/health.test.ts"]);
const CLI_PLAY_ALLOW = new Set(["tests/fork.test.ts", "tests/import-st.test.ts", "tests/models-ui.test.ts", "tests/narrators.test.ts", "tests/play.test.ts", "tests/v1-save-notice.test.ts", "tests/world.test.ts", "tests/worlds.test.ts"]);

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

export function checkFileLineCaps(files: { path: string; lines: number; max: number }[], legacyCaps: Record<string, number>): { problems: string[]; hints: string[] } {
  const problems: string[] = [];
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const { path, lines, max } of files) {
    seen.add(path);
    const cap = legacyCaps[path] ?? max;
    if (lines > cap) problems.push(`${path} has ${lines} lines; per-file limit is ${cap}`);
    else if (path in legacyCaps && (lines <= max || cap - lines >= 25))
      hints.push(`ratchet: ${path} is ${lines}/${cap} (default ${max}); tighten LEGACY_FILE_CAPS`);
  }
  for (const path of Object.keys(legacyCaps)) if (!seen.has(path)) problems.push(`LEGACY_FILE_CAPS entry ${path} no longer exists; remove it`);
  return { problems, hints };
}

export function checkTestHygiene(files: { path: string; src: string }[]): string[] {
  const problems: string[] = [];
  for (const { path, src } of files) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (GARBAGE_TEST_NAME.test(base)) problems.push(`${path}: fold regression assertions into the matching domain test file`);
    if (!path.startsWith("tests/browser/")) {
      if (/\bcreateWeb\s*\(/.test(src) && !CREATE_WEB_ALLOW.has(path)) problems.push(`${path}: use startWeb() from tests/http-harness.ts instead of raw createWeb()`);
      if (/cli\/play\.ts/.test(src) && !CLI_PLAY_ALLOW.has(path)) problems.push(`${path}: avoid spawning cli/play.ts; cover CLI behavior in tests/play.test.ts`);
    }
  }
  return problems;
}

/** Keeps the size limits, test hygiene, themeability, and plugin borders that the design promises. */
async function main(): Promise<void> {
  const problems: string[] = [];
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

  const kernel = globSync("kernel/**/*.ts");
  limit("kernel", kernel, 1500);
  for (const path of kernel) for (const name of imports(path))
    if (!name.startsWith("./") && name !== "zod" && name !== "intl-messageformat") problems.push(`${path} may not import ${name}`);

  const pluginEntries = globSync("plugins/*/index.ts");
  let maxPlugin = { name: "", count: 0 };
  for (const entry of pluginEntries) {
    const dir = norm(dirname(entry));
    const files = globSync(`${dir}/**/*.ts`);
    const count = lines(files);
    if (count > maxPlugin.count) maxPlugin = { name: dir, count };
    if (count > 500) problems.push(`${dir} has ${count} lines; the limit is 500`);
    const host = read(entry).includes('scope: "host"');
    const allowed = (name: string) => name === "#kernel" || name === "zod" || /^(#contracts|\.)\/[^.]/.test(name) || (host && !/^[.#]/.test(name));
    for (const path of files) for (const name of imports(path)) if (!allowed(name)) problems.push(`${path} may not import ${name}`);
  }
  console.log(`plugins: ${pluginEntries.length} checked, max ${maxPlugin.name} (${maxPlugin.count}/500 lines)`);

  for (const path of globSync("{kernel,contracts,plugins,cli,web,scripts,tests}/**/*.ts"))
    if (!norm(path).startsWith("plugins/models/"))
      for (const name of imports(path)) if (isAiSdkSpecifier(name)) problems.push(`${path} may not import ${name}; only plugins/models may use the AI SDK`);

  const allCode = globSync("{kernel,contracts,plugins,cli,web,scripts,themes}/**/*.{ts,css}");
  const webUiFiles = globSync("web-ui/src/**/*.{ts,tsx,css}");
  const unitTests = globSync("tests/*.ts");
  const browserTests = globSync("tests/browser/*.ts");
  const browserSpecs = globSync("tests/browser/*.spec.ts");
  limit("all code", allCode, 18600);
  limit("web-ui", webUiFiles, 19500);
  limit("unit tests", unitTests, 14000, ` (${unitTests.length}/48 files)`);
  if (unitTests.length > 48) problems.push(`unit tests have ${unitTests.length} files; the limit is 48`);
  limit("browser tests", browserTests, 7300, ` (${browserSpecs.length}/14 specs)`);
  if (browserSpecs.length > 14) problems.push(`browser tests have ${browserSpecs.length} spec files; the limit is 14`);
  limit("AGENTS.md", ["AGENTS.md"], 90);

  const capCheck = checkFileLineCaps([
    ...[...allCode, ...webUiFiles].map((p) => ({ path: norm(p), lines: lineCount(p), max: SOURCE_FILE_MAX })),
    ...[...unitTests, ...browserTests].map((p) => ({ path: norm(p), lines: lineCount(p), max: TEST_FILE_MAX })),
  ], LEGACY_FILE_CAPS);
  problems.push(...capCheck.problems);
  for (const hint of capCheck.hints) console.log(hint);

  problems.push(...checkTestHygiene([...unitTests, ...browserTests].map((p) => ({ path: norm(p), src: read(p) }))));

  for (const path of [...kernel, ...globSync("{plugins,contracts,cli,web}/**/*.ts")])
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
  for (const path of globSync("themes/**/*.css"))
    if (/!important|@import|\burl\(\s*['"]?(?:https?:|\/\/|data:)/i.test(read(path)))
      problems.push(`${path} uses forbidden !important, @import, or external/data URL`);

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
  for (const path of globSync("contracts/*.ts"))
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
  let unpushed: string[] = [];
  try { unpushed = git("rev-list", "origin/next..HEAD").split("\n").filter(Boolean); } catch {}
  for (const commit of unpushed) if (secret.test(git("show", "--format=%B", commit).replace(/^-.*$/gm, ""))) problems.push(`commit ${commit.slice(0, 7)} contains a private path or a key; rewrite it before pushing`);

  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await main();
