import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createKernel, pick, type Json, type NewGame } from "#kernel";
import { combatPlugin } from "../plugins/combat/index.ts";
import { debugJsonl } from "../plugins/debug-jsonl/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { modelVercel } from "../plugins/model-vercel/index.ts";
import { narrator } from "../plugins/narrator/index.ts";
import { storageJsonl } from "../plugins/storage-jsonl/index.ts";
import { readTexts } from "./texts.ts";

const plugins = join(import.meta.dirname, "../plugins");
export const officialTexts = {
  [narrator.id]: readTexts(join(plugins, "narrator/texts")),
  [combatPlugin.id]: readTexts(join(plugins, "combat/texts")),
};

const { COVEL_MODEL_URL: baseURL, COVEL_MODEL_KEY: apiKey, COVEL_MODEL: model } = process.env;
export const hasModel = Boolean(baseURL && model);

/** The kernel with the official plugins. */
export function createProgram(options: { games: string; debug?: string }) {
  return createKernel({
    texts: officialTexts,
    plugins: [
      storageJsonl(options.games),
      ...(options.debug ? [debugJsonl(options.debug)] : []),
      baseURL && model ? modelVercel({ baseURL, apiKey, model }) : modelDemo(),
      narrator,
      combatPlugin,
    ],
  });
}

const worldSchema = z.object({
  title: z.record(z.string(), z.string()),
  main: z.string(),
  plugins: z.array(z.string()),
  /** By plugin. `{ "file": { "en": "en.md" } }` stands for the content of the file in the game's language. */
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});
const fileSetting = z.strictObject({ file: z.record(z.string(), z.string()) });

/** Reads a world folder. The result is saved with the game, so later changes to the folder do not touch it. */
export async function loadWorld(folder: string, language: string): Promise<Omit<NewGame, "id">> {
  const { main, plugins, settings } = worldSchema.parse(JSON.parse(await readFile(join(folder, "world.json"), "utf8")));
  const loaded: Record<string, Record<string, Json>> = {};
  for (const [plugin, values] of Object.entries(settings)) {
    loaded[plugin] = {};
    for (const [key, value] of Object.entries(values)) {
      const reference = fileSetting.safeParse(value);
      const name = reference.success ? pick(reference.data.file, language) : undefined;
      if (reference.success && !name) throw new Error(`${folder}: no text for "${language}" or "en" in ${plugin}/${key}`);
      loaded[plugin][key] = name ? await readFile(join(folder, name), "utf8") : (value as Json);
    }
  }
  return { main, plugins, language, settings: loaded };
}
