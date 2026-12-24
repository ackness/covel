import { globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { IntlMessageFormat } from "intl-messageformat";
import { canonicalLanguage, type Contract } from "#kernel";
import { readTexts } from "../cli/texts.ts";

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
  // A game plugin must also run in a sandbox one day, so it gets nothing but JSON and contracts.
  const host = read(entry).includes('scope: "host"');
  const allowed = (name: string) => name === "#kernel" || name === "zod" || /^(#contracts|\.)\/[^.]/.test(name) || (host && !/^[.#]/.test(name));
  for (const path of files) for (const name of imports(path)) if (!allowed(name)) problems.push(`${path} may not import ${name}`);
}

// Everything but tests, texts and worlds. When it is full, something has to go before anything new comes in.
limit("all code", globSync("{kernel,contracts,plugins,cli,web,scripts,themes}/**/*.{ts,css}"), 6000);

// Texts live in texts/<language>/, never in code, so that every language is only more data.
for (const path of [...kernel, ...globSync("{plugins,contracts,cli,web}/**/*.ts")])
  if (/[^\x00-\x7F]/.test(read(path))) problems.push(`${path} has text that belongs in a texts folder`);

const LITERAL = 0; // The parser package that names it is not a dependency of ours.
type Element = { type: number; value?: string; options?: Record<string, { value: Element[] }> };
/** The names a message needs, also inside its plural forms. */
function variables(text: string, language: string): string {
  const names = new Set<string>();
  const visit = (elements: Element[]) => {
    for (const { type, value, options } of elements) {
      if (type !== LITERAL && value) names.add(value);
      for (const option of Object.values(options ?? {})) visit(option.value);
    }
  };
  visit(new IntlMessageFormat(text, language, undefined, { ignoreTag: true }).getAst() as Element[]);
  return [...names].sort().join();
}

/** What a translation of the tools may name: "combat@1/start" and its "combat@1/start.enemy". */
const tools = new Set<string>();
for (const path of globSync("contracts/*.ts"))
  for (const { name, methods } of Object.values(await import(resolve(path))) as Contract[])
    for (const [method, { input }] of Object.entries(methods ?? {}))
      for (const part of ["", ...Object.keys("shape" in input ? (input.shape as object) : {}).map((field) => `.${field}`)]) tools.add(`${name}/${method}${part}`);

for (const folder of globSync("{plugins/*,cli}/texts")) {
  const { en = {}, ...others } = readTexts(folder);
  for (const [language, texts] of Object.entries({ en, ...others })) {
    if (canonicalLanguage(language) !== language) problems.push(`${folder}/${language} should be ${canonicalLanguage(language)}`);
    const missing = Object.keys(en).filter((key) => !(key in texts));
    if (missing.length > 0) console.log(`${folder}/${language} falls back for: ${missing.join(", ")}`);
    for (const [key, text] of Object.entries(texts)) {
      let needs = "";
      try {
        needs = variables(text, language);
      } catch (error) {
        problems.push(`${folder}/${language}: "${key}" is not a valid message: ${error}`);
      }
      // Keys like "combat@1/start" translate a contract, whose English is in the contract itself.
      if (key.includes("@")) {
        if (!tools.has(key)) problems.push(`${folder}/${language}: no contract has "${key}"`);
        continue;
      }
      if (!(key in en)) problems.push(`${folder}/${language}: "${key}" does not exist in English`);
      else if (needs !== variables(en[key]!, "en")) problems.push(`${folder}/${language}: "${key}" uses other values than English`);
    }
  }
}

for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exitCode = 1;
