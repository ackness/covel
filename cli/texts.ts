import { globSync, readFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { IntlMessageFormat } from "intl-messageformat";
import { canonicalLanguage, type Texts } from "#kernel";
import { parseJson } from "./packs.ts";

/**
 * Reads a texts folder: one folder per language, named by its tag. A .json file holds short texts by key;
 * a .md file is one long text whose key is the file name. Adding a language needs no code.
 */
export function readTexts(folder: string, files?: Map<string, Buffer>): Texts {
  const texts: Texts = Object.create(null);
  const paths = new Map<string, string>();
  const names = files ? files.keys() : globSync("*/*.{json,md}", { cwd: folder }).map(p => "texts/" + p.split(sep).join("/"));
  for (const name of names) {
    const [, language, file] = /^texts\/([^/]+)\/([^/]+\.(?:json|md))$/.exec(name) ?? [];
    if (!language || !file) continue;
    const path = join(folder, language, file);
    const raw = files ? files.get(name)!.toString() : readFileSync(path, "utf8");
    const entries = file.endsWith(".md") ? { [basename(file, ".md")]: raw.trim() } : parseJson(raw, path);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw Error(path + ": expected a text dictionary");
    const messages = texts[language] ??= Object.create(null);
    for (const [key, text] of Object.entries(entries)) {
      if (typeof text !== "string") throw Error(path + ": expected text for " + key);
      paths.set(language + "/" + key, path);
      messages[key] = text;
    }
  }
  const errors = files && checkTexts(folder, texts, undefined, paths);
  if (errors?.length) throw Error(errors.join("\n"));
  return texts;
}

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

export function checkTexts(folder: string, { en = {}, ...others }: Texts, tools?: Set<string>, paths?: Map<string, string>) {
  const problems: string[] = [];
  for (const [language, messages] of Object.entries({ en, ...others })) {
    const directory = `${folder}/${language}`;
    if (canonicalLanguage(language) !== language) problems.push(`${directory} should be ${canonicalLanguage(language)}`);
    for (const [key, text] of Object.entries(messages)) {
      const path = paths?.get(language + "/" + key) ?? directory;
      try {
        const needs = variables(text, language);
        if (key.startsWith("settings.") && needs) throw Error("Settings labels take no values");
        // Tool descriptions have their English source in the contract.
        if (key.includes("@")) {
          if (tools && !tools.has(key)) problems.push(`${path}: no contract has "${key}"`);
        } else if (!Object.hasOwn(en, key)) problems.push(`${path}: "${key}" does not exist in English`);
        else if (language !== "en" && needs !== variables(en[key]!, "en")) problems.push(`${path}: "${key}" uses other values than English`);
      } catch (error) {
        problems.push(`${path}: "${key}" is not a valid message: ${error}`);
      }
    }
  }
  return problems;
}
