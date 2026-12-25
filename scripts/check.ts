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

/** Keeps the size limits and the borders between plugins that the design promises. */
async function main(): Promise<void> {
  const problems: string[] = [];
  const read = (path: string) => readFileSync(path, "utf8");
  const lines = (paths: string[]) => paths.reduce((sum, path) => sum + read(path).split("\n").length - 1, 0);
  const imports = (path: string) => findModuleSpecifiers(read(path));
  const limit = (name: string, paths: string[], max: number) => {
    const count = lines(paths);
    console.log(`${name}: ${count}/${max} lines`);
    if (count > max) problems.push(`${name} has ${count} lines; the limit is ${max}`);
  };

  const kernel = globSync("kernel/**/*.ts");
  limit("kernel", kernel, 1500);
  for (const path of kernel) for (const name of imports(path))
    if (!name.startsWith("./") && name !== "zod" && name !== "intl-messageformat") problems.push(`${path} may not import ${name}`);

  for (const entry of globSync("plugins/*/index.ts")) {
    const files = globSync(`${dirname(entry)}/**/*.ts`);
    limit(dirname(entry), files, 500);
    const host = read(entry).includes('scope: "host"');
    const allowed = (name: string) => name === "#kernel" || name === "zod" || /^(#contracts|\.)\/[^.]/.test(name) || (host && !/^[.#]/.test(name));
    for (const path of files) for (const name of imports(path)) if (!allowed(name)) problems.push(`${path} may not import ${name}`);
  }

  for (const path of globSync("{kernel,contracts,plugins,cli,web,scripts,tests}/**/*.ts"))
    if (!path.replaceAll("\\", "/").startsWith("plugins/models/"))
      for (const name of imports(path)) if (isAiSdkSpecifier(name)) problems.push(`${path} may not import ${name}; only plugins/models may use the AI SDK`);

  limit("all code", globSync("{kernel,contracts,plugins,cli,web,scripts,themes}/**/*.{ts,css}"), 18600);
  limit("web-ui", globSync("web-ui/src/**/*.{ts,tsx,css}"), 19500);
  for (const path of [...kernel, ...globSync("{plugins,contracts,cli,web}/**/*.ts")])
    if (/[^\x00-\x7F]/.test(read(path))) problems.push(`${path} has text that belongs in a texts folder`);
  const htmlSink = /\b(?:dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML)\b/;
  for (const path of globSync("web/shared/**/*.ts"))
    if (htmlSink.test(read(path))) problems.push(`${path} uses a raw HTML sink`);
  for (const path of globSync("web-ui/src/**/*.{ts,tsx}")) {
    const src = read(path);
    if (/[^\x00-\x7F]/.test(src)) problems.push(`${path} has non-ASCII text that belongs in a texts folder`);
    if (htmlSink.test(src)) problems.push(`${path} uses a raw HTML sink`);
    for (const name of imports(path)) if (isAiSdkSpecifier(name)) problems.push(`${path} may not import ${name}; only plugins/models may use the AI SDK`);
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
