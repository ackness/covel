import { readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { Texts } from "#kernel";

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
      const content = readFileSync(join(folder, language, file), "utf8");
      if (extname(file) === ".json") Object.assign(found, JSON.parse(content));
      else if (extname(file) === ".md") found[basename(file, ".md")] = content.trim();
    }
    texts[language] = found;
  }
  return texts;
}
