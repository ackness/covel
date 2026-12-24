import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { createKernel, pick, type Game, type Json, type NewGame } from "#kernel";
import { combatPlugin } from "../plugins/combat/index.ts";
import { bookkeeper } from "../plugins/bookkeeper/index.ts";
import { debugJsonl } from "../plugins/debug-jsonl/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models, modelsSchema } from "../plugins/models/index.ts";
import { narrator } from "../plugins/narrator/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { readTexts } from "./texts.ts";

const plugins = join(import.meta.dirname, "../plugins");
export const officialTexts = {
  [narrator.id]: readTexts(join(plugins, "narrator/texts")),
  [bookkeeper.id]: readTexts(join(plugins, "bookkeeper/texts")),
  [combatPlugin.id]: readTexts(join(plugins, "combat/texts")),
};

/** The options every program that opens games understands, for parseArgs. */
export const programOptions = {
  /** The file with all games. */
  games: { type: "string", default: join(homedir(), ".covel-v3", "games.db") },
  /** Which models to use, see README.md. Without this file the answers are fixed. */
  models: { type: "string", default: join(homedir(), ".covel-v3", "models.json") },
  /** Writes every call to this file, to look for problems. */
  debug: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;
export const worldsFolder = join(import.meta.dirname, "../worlds");

/** The kernel with the official plugins. */
export function createProgram(options: { games: string; models?: string; debug?: string }) {
  const config = options.models && existsSync(options.models) ? modelsSchema.parse(JSON.parse(readFileSync(options.models, "utf8"))) : undefined;
  const kernel = createKernel({
    texts: officialTexts,
    plugins: [
      storageSqlite(options.games),
      ...(options.debug ? [debugJsonl(options.debug)] : []),
      config ? models(config) : modelDemo(),
      narrator,
      bookkeeper,
      combatPlugin,
    ],
  });
  return { kernel, hasModel: config !== undefined };
}

// Only names, never paths: a world must not be able to read other files of this computer.
const fileName = z.string().regex(/^[\w-]+(\.[\w-]+)*$/);
const worldSchema = z.object({
  title: z.record(z.string(), z.string()),
  /** One or two sentences for somebody choosing a world. */
  summary: z.record(z.string(), z.string()).default({}),
  /** The file name of a picture. */
  cover: fileName.regex(/\.(webp|png|jpg)$/).optional(),
  main: z.string(),
  plugins: z.array(z.string()),
  /** By plugin. `{ "file": { "en": "en.md" } }` stands for the content of the file in the game's language. */
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});
const fileSetting = z.strictObject({ file: z.record(z.string(), fileName) });

const readWorld = async (folder: string) => worldSchema.parse(JSON.parse(await readFile(join(folder, "world.json"), "utf8")));

export async function describeWorld(folder: string, language: string) {
  const { title, summary, cover } = await readWorld(folder);
  return { title: pick(title, language) ?? basename(folder), summary: pick(summary, language) ?? "", cover };
}

/** The step to continue from to be before the last thing the player did. */
export function undoTarget(game: Game): number | null {
  const last = game.steps().findLast((step) => step.call.from.type === "player" && step.call.name !== "kernel@1/goto");
  return last?.parent ?? null;
}

/** Reads a world folder. The result is saved with the game, so later changes to the folder do not touch it. */
export async function loadWorld(folder: string, language: string): Promise<{ title: string; start: Omit<NewGame, "id"> }> {
  const { title, main, plugins, settings } = await readWorld(folder);
  const loaded: Record<string, Record<string, Json>> = {};
  for (const [plugin, values] of Object.entries(settings)) {
    loaded[plugin] = {};
    for (const [key, value] of Object.entries(values)) {
      const isFile = value !== null && typeof value === "object" && "file" in value;
      const name = isFile ? pick(fileSetting.parse(value).file, language) : undefined;
      if (isFile && !name) throw new Error(`${folder}: no text for "${language}" or "en" in ${plugin}/${key}`);
      loaded[plugin][key] = name ? await readFile(join(folder, name), "utf8") : (value as Json);
    }
  }
  return { title: pick(title, language) ?? basename(folder), start: { main, plugins, language, settings: loaded } };
}
