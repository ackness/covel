import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { createKernel, fail, pick, type Json, type NewGame, type Step } from "#kernel";
import { fileName, findPacks, imageName, missing, packFile, parseJson, readWorld, type Packs } from "./packs.ts";
import { loadPlugins } from "./plugins.ts";
import { debugJsonl } from "../plugins/debug-jsonl/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models, modelsSchema } from "../plugins/models/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

export const packHelp = `  --packs <folder>  Look here for additional packs
  --games <file>    Use this games database and the trusted.json beside it
  --help            Show this help`;

/** The options every program that opens games understands, for parseArgs. */
export const programOptions = {
  packs: { type: "string", default: join(homedir(), ".covel-v3", "packs") },
  /** The file with all games. */
  games: { type: "string", default: join(homedir(), ".covel-v3", "games.db") },
  /** Which models to use, see README.md. Without this file the answers are fixed. */
  models: { type: "string", default: join(homedir(), ".covel-v3", "models.json") },
  /** Writes every call to this file, to look for problems. */
  debug: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

export async function createProgram(options: { games: string; models?: string; debug?: string; packs?: string; worlds?: string; themes?: string }) {
  const packs = findPacks(options);
  const { plugins, texts } = await loadPlugins(packs, options.games);
  for (const [folder, error] of packs.errors) console.error(`${folder}: ${error}`);
  for (const { id, problem } of packs.plugins.values()) if (problem) console.error(`${id}: ${problem}`);
  const config = options.models && existsSync(options.models) ? modelsSchema.parse(JSON.parse(readFileSync(options.models, "utf8"))) : undefined;
  const kernel = createKernel({
    texts,
    plugins: [
      storageSqlite(options.games),
      ...(options.debug ? [debugJsonl(options.debug)] : []),
      config ? models(config) : modelDemo(),
      ...plugins,
    ],
  });
  return { kernel, packs, hasModel: config !== undefined };
}

const fileSetting = z.strictObject({ file: z.record(z.string(), fileName) });
const imageSetting = z.strictObject({ image: imageName });

/** What the player typed in this step, if they did. */
export const saidIn = ({ call }: Step): string | undefined => (call.name === "main@1/respond" ? (call.input as { text: string }).text : undefined);

async function content(folder: string, language: string) {
  const world = readWorld(folder);
  async function resolve(value: Json, inFile = false): Promise<Json> {
    if (typeof value !== "object" || value === null) return value;
    if (Array.isArray(value)) return Promise.all(value.map((item) => resolve(item, inFile)));
    if ("image" in value && Object.keys(value).length === 1) return `${basename(folder)}/${imageSetting.parse(value).image}`;
    if ("file" in value) {
      if (inFile) throw new Error(`${folder}: a file cannot stand for another file`); // They could go round in circles.
      const name = pick(fileSetting.parse(value).file, language);
      if (!name) throw new Error(`${folder}: no file for "${language}" or "en"`);
      const text = await readFile(packFile(folder, name), "utf8");
      return name.endsWith(".json") ? resolve(parseJson(text, name), true) : text;
    }
    return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await resolve(item, inFile)] as const)));
  }

  return { ...world, settings: await resolve(world.settings) as NonNullable<NewGame["settings"]> };
}

export async function loadExtension(folder: string, language: string, world?: string) {
  const data = await content(folder, language);
  if (!data.extends || (world && data.extends !== world)) throw fail("invalid_input", `${folder} does not extend ${world ?? "a world"}`);
  return { on: data.plugins, add: data.settings as Record<string, Record<string, Json[]>> }; // The kernel checks it.
}

/** The result is saved with the game, so later changes to the folder do not touch it. */
export async function loadWorld(folder: string, language: string, extensions: string[] = [], packs?: Packs) {
  const { title, main, first, plugins, settings, extends: base } = await content(folder, language);
  const world = basename(folder);
  if (base || !main) throw fail("invalid_input", `${world} is not a world`);
  const additions = await Promise.all(extensions.map((path) => loadExtension(path, language, world)));
  if (packs) {
    const problem = missing(packs, [...plugins, ...additions.flatMap(({ on }) => on)]);
    if (problem) throw fail("not_allowed", problem);
  }
  const origin = { world, extensions: extensions.map((path) => basename(path)) };
  return { title: pick(title, language) ?? world, start: { main, first, plugins, language, settings, with: additions, origin } };
}
