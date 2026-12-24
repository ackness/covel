import { readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { IntlMessageFormat } from "intl-messageformat";
import { canonicalLanguage, type Texts } from "#kernel";
import { parseJson } from "./packs.ts";

/**
 * Reads a texts folder: one folder per language, named by its tag. A .json file holds short texts by key;
 * a .md file is one long text whose key is the file name. Adding a language needs no code.
 */
export function readTexts(folder: string): Texts {
  const texts: Texts = {};
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const language = entry.name;
    const found: Record<string, string> = {};
    for (const file of readdirSync(join(folder, language))) {
      const path = join(folder, language, file);
      if (extname(file) === ".json") Object.assign(found, parseJson(readFileSync(path, "utf8"), path));
      else if (extname(file) === ".md") found[basename(file, ".md")] = readFileSync(path, "utf8").trim();
    }
    texts[language] = found;
  }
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

export function checkTexts(folder: string, { en = {}, ...others }: Texts, tools?: Set<string>) {
  const problems: string[] = [];
  for (const [language, messages] of Object.entries({ en, ...others })) {
    const path = `${folder}/${language}`;
    if (canonicalLanguage(language) !== language) problems.push(`${path} should be ${canonicalLanguage(language)}`);
    for (const [key, text] of Object.entries(messages)) {
      try {
        const needs = variables(text, language);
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
