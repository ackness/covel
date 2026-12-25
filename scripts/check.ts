import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Contract } from "#kernel";
import { checkTexts, readTexts } from "../cli/texts.ts";

/** Keeps the size limits and the borders between plugins that the design promises. */
const problems: string[] = [];
const read = (path: string) => readFileSync(path, "utf8");
const lines = (paths: string[]) => paths.reduce((sum, path) => sum + read(path).split("\n").length - 1, 0);
const imports = (path: string) =>
  [...read(path).matchAll(/\b(?:from|import)\s*\(?\s*["']([^"'\n]+)["']/g)].map((match) => match[1]!);

function limit(name: string, paths: string[], max: number): void {
  const count = lines(paths);
  console.log(`${name}: ${count}/${max} lines`);
  if (count > max) problems.push(`${name} has ${count} lines; the limit is ${max}`);
}

const kernel = globSync("kernel/**/*.ts");
limit("kernel", kernel, 1500);
for (const path of kernel)
  for (const name of imports(path))
    if (!name.startsWith("./") && name !== "zod" && name !== "intl-messageformat") problems.push(`${path} may not import ${name}`);

for (const entry of globSync("plugins/*/index.ts")) {
  const directory = dirname(entry);
  const files = globSync(`${directory}/**/*.ts`);
  limit(directory, files, 500);
  // Keep game plugins portable across the sandbox boundary.
  const host = read(entry).includes('scope: "host"');
  const allowed = (name: string) => name === "#kernel" || name === "zod" || /^(#contracts|\.)\/[^.]/.test(name) || (host && !/^[.#]/.test(name));
  for (const path of files) for (const name of imports(path)) if (!allowed(name)) problems.push(`${path} may not import ${name}`);
}

// Only plugins/models may talk to providers, and always through the Vercel AI SDK.
for (const path of globSync("{kernel,contracts,plugins,cli,web,scripts,tests}/**/*.ts"))
  if (!path.replaceAll("\\", "/").startsWith("plugins/models/"))
    for (const name of imports(path))
      if (name === "ai" || name.startsWith("ai/") || name.startsWith("@ai-sdk/"))
        problems.push(`${path} may not import ${name}; only plugins/models may use the AI SDK`);

// Everything but tests, texts and worlds. When it is full, something has to go before anything new comes in.
limit("all code", globSync("{kernel,contracts,plugins,cli,web,scripts,themes}/**/*.{ts,css}"), 19700);

// Texts live in texts/<language>/, never in code, so that every language is only more data.
for (const path of [...kernel, ...globSync("{plugins,contracts,cli,web}/**/*.ts")])
  if (/[^\x00-\x7F]/.test(read(path))) problems.push(`${path} has text that belongs in a texts folder`);

/** What a translation of the tools may name: "combat@1/start" and its "combat@1/start.enemy". */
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

// What was pushed once stays public, so also look through commits that are not pushed yet. Never print what was found.
const secret = /\/(?:home|Users)\/[\w.-]+\/|[A-Z]:\\Users\\|\bsk-[\w-]{20,}|\bgh[opsu]_\w{30,}|\bgithub_pat_\w{30,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY/;
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "pipe", "ignore"] });
for (const path of git("ls-files", "-z").split("\0"))
  if (path && existsSync(path) && secret.test(read(path))) problems.push(`${path} contains a private path or a key`);
let unpushed: string[] = [];
try {
  unpushed = git("rev-list", "origin/next..HEAD").split("\n").filter(Boolean);
} catch {} // A copy without that branch has nothing to compare with.
for (const commit of unpushed)
  if (secret.test(git("show", "--format=%B", commit).replace(/^-.*$/gm, ""))) problems.push(`commit ${commit.slice(0, 7)} contains a private path or a key; rewrite it before pushing`);

for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exitCode = 1;
