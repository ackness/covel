import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { createKernel, pick, type Block, type Game, type Json, type NewGame, type Step } from "#kernel";
import { characterPlugin } from "../plugins/character/index.ts";
import { checks } from "../plugins/checks/index.ts";
import { combatPlugin } from "../plugins/combat/index.ts";
import { guide } from "../plugins/guide/index.ts";
import { itemsPlugin } from "../plugins/items/index.ts";
import { journalPlugin } from "../plugins/journal/index.ts";
import { lore } from "../plugins/lore/index.ts";
import { plotPlugin } from "../plugins/plot/index.ts";
import { sheetPlugin } from "../plugins/sheet/index.ts";
import { bookkeeper } from "../plugins/bookkeeper/index.ts";
import { debugJsonl } from "../plugins/debug-jsonl/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models, modelsSchema } from "../plugins/models/index.ts";
import { narrator } from "../plugins/narrator/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { readTexts } from "./texts.ts";

const plugins = join(import.meta.dirname, "../plugins");
/** The plugins a world can choose from; each lives in the folder that its id names. */
export const gamePlugins = [characterPlugin, narrator, bookkeeper, lore, sheetPlugin, plotPlugin, itemsPlugin, journalPlugin, guide, checks, combatPlugin];
export const officialTexts = Object.fromEntries(
  gamePlugins.map(({ id }) => [id, join(plugins, id.slice("official.".length), "texts")] as const)
    .filter(([, folder]) => existsSync(folder))
    .map(([id, folder]) => [id, readTexts(folder)]),
);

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
      ...gamePlugins,
    ],
  });
  return { kernel, hasModel: config !== undefined };
}

// Only names, never paths: a world must not be able to read other files of this computer.
const idName = z.string().regex(/^[\w-]+$/);
const fileName = z.string().regex(/^[\w-]+(\.[\w-]+)*$/);
const IMAGE = /\.(webp|png|jpg)$/;
const STYLE = /\.css$/;
const worldSchema = z.object({
  title: z.record(z.string(), z.string()),
  /** One or two sentences for somebody choosing a world. */
  summary: z.record(z.string(), z.string()).default({}),
  /** The file name of a picture. */
  cover: fileName.regex(IMAGE).optional(),
  /** Optional theme id for the web page. */
  theme: idName.optional(),
  /** Optional stylesheet in the world's folder, loaded after its theme. */
  style: fileName.regex(STYLE).optional(),
  main: z.string(),
  first: z.string().optional(),
  plugins: z.array(z.string()),
  /**
   * By plugin. `{ "file": { "en": "en.md" } }` stands for the content of the file in the game's language, and
   * `{ "image": "name.webp" }` for a picture of this world. A .json file may contain pictures, but no files.
   */
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});
const fileSetting = z.strictObject({ file: z.record(z.string(), fileName) });
const imageSetting = z.strictObject({ image: fileName.regex(IMAGE) });

const readWorld = async (folder: string) => worldSchema.parse(JSON.parse(await readFile(join(folder, "world.json"), "utf8")));

export async function describeWorld(folder: string, language: string) {
  const { title, summary, cover, theme, style } = await readWorld(folder);
  return { title: pick(title, language) ?? basename(folder), summary: pick(summary, language) ?? "", cover, theme, style };
}

/** The step to continue from to be before the last thing the player did. */
export function undoTarget(game: Game): number | null {
  const last = game.steps().findLast((step) => step.call.from.type === "player" && step.call.name !== "kernel@1/goto");
  return last?.parent ?? null;
}

/** What the player typed in this step, if they did. */
export const saidIn = ({ call }: Step): string | undefined => (call.name === "main@1/respond" ? (call.input as { text: string }).text : undefined);

/** Options that only propose what to say. Whoever would rather say something else can. */
export const isSuggestion = (block: Block): boolean =>
  block.type === "choices" && block.options.every((option) => option.call === "main@1/respond");

/** What the player sees now. While something like a fight wants a decision, there is nothing to suggest. */
export async function currentViews(game: Game) {
  const views = await game.views();
  const hasToChoose = views.some(({ place, block }) => place === "focus" && !isSuggestion(block));
  return hasToChoose ? views.filter(({ block }) => !isSuggestion(block)) : views;
}

/** Reads a world folder. The result is saved with the game, so later changes to the folder do not touch it. */
export async function loadWorld(folder: string, language: string): Promise<{ title: string; start: Omit<NewGame, "id"> }> {
  const { title, main, first, plugins, settings } = await readWorld(folder);

  async function resolve(value: Json, inFile = false): Promise<Json> {
    if (typeof value !== "object" || value === null) return value;
    if (Array.isArray(value)) return Promise.all(value.map((item) => resolve(item, inFile)));
    if ("image" in value && Object.keys(value).length === 1) return `${basename(folder)}/${imageSetting.parse(value).image}`;
    if ("file" in value) {
      if (inFile) throw new Error(`${folder}: a file cannot stand for another file`); // They could go round in circles.
      const name = pick(fileSetting.parse(value).file, language);
      if (!name) throw new Error(`${folder}: no file for "${language}" or "en"`);
      const text = await readFile(join(folder, name), "utf8");
      return name.endsWith(".json") ? resolve(JSON.parse(text), true) : text;
    }
    return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await resolve(item, inFile)] as const)));
  }

  const loaded = (await resolve(settings)) as NewGame["settings"];
  return { title: pick(title, language) ?? basename(folder), start: { main, first, plugins, language, settings: loaded } };
}
