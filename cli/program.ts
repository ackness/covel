import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { canonicalLanguage, createKernel, fail, kernel as contract, main, pick, shortId, stepSchema, toFailure, type Json, type Kernel, type NewGame, type ReadableBlock, type Step } from "#kernel";
import { inspectModelsConfig, readModelsConfig, readSavedKeys } from "./models.ts";
import { fileName, findPacks, imageName, missing, packFile, parseJson, readWorld, type Packs } from "./packs.ts";
import { loadPlugins } from "./plugins.ts";
import { createProxyScrubber, resolveProxyFetch } from "./proxy.ts";
import { assetsPlugin, createAssetStore } from "../plugins/assets/index.ts";
import { createDebugStore, debugPlugin } from "../plugins/debug-jsonl/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models } from "../plugins/models/index.ts";
import { isPostgresUrl, storagePostgres } from "../plugins/storage-postgres/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const defaultGames = join(homedir(), ".covel-v3", "games.db");
const defaultPacks = join(homedir(), ".covel-v3", "packs");
const defaultModels = join(homedir(), ".covel-v3", "models.json");

export const packHelp = `  --packs <folder>  Look here for additional packs
  --games <file>    Use this games database (SQLite path or PostgreSQL URL) and trusted.json beside it
  --help            Show this help`;

/** The options every program that opens games understands, for parseArgs. */
export const programOptions = {
  packs: { type: "string", default: defaultPacks },
  /** The file with all games, or a PostgreSQL URL (COVEL_DATABASE_URL also sets it). */
  games: { type: "string", default: defaultGames },
  /** Which models to use, see README.md. Without this file the answers are fixed. */
  models: { type: "string", default: defaultModels },
  /** Writes every call to this file, to look for problems. */
  debug: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

export type StorageTarget = { kind: "sqlite"; path: string } | { kind: "postgres"; url: string };

/** Picks SQLite or PostgreSQL from --games (or COVEL_DATABASE_URL when --games stays at default). */
export function resolveStorageTarget(games?: string, databaseUrl = process.env.COVEL_DATABASE_URL): StorageTarget {
  const given = games?.trim();
  if (given && given !== defaultGames)
    return isPostgresUrl(given) ? { kind: "postgres", url: given } : { kind: "sqlite", path: given };
  const fromEnv = databaseUrl?.trim();
  if (fromEnv) {
    if (!isPostgresUrl(fromEnv)) throw new Error("COVEL_DATABASE_URL must start with postgres:// or postgresql://");
    return { kind: "postgres", url: fromEnv };
  }
  return { kind: "sqlite", path: given || defaultGames };
}

/** Resolves the local state anchor beside SQLite (or beside models/packs when using PostgreSQL). */
export function resolveTrustGames(options: { games?: string; models?: string; packs?: string }, databaseUrl = process.env.COVEL_DATABASE_URL): string {
  const target = resolveStorageTarget(options.games, databaseUrl);
  if (target.kind === "sqlite") return target.path;
  if (options.models) return join(dirname(options.models), "games.db");
  if (options.packs) return join(dirname(options.packs), "games.db");
  return ":memory:";
}

export async function createProgram(options: { games: string; models?: string; debug?: string; packs?: string; worlds?: string; themes?: string }) {
  const target = resolveStorageTarget(options.games);
  const trustGames = resolveTrustGames(options);
  const store = target.kind === "postgres" ? storagePostgres(target.url) : storageSqlite(target.path);
  const assets = createAssetStore(trustGames === ":memory:" ? ":memory:" : join(dirname(trustGames), "assets"));
  const assetsHost = assetsPlugin(assets);
  const debug = createDebugStore(options.debug ? { tracePath: options.debug, path: `${options.debug}.summary.json` } : {});
  const debugHost = debugPlugin(debug);
  const shutdown = new AbortController();
  const bgJobs = new Set<Promise<unknown>>();
  const trackJob = (done: Promise<unknown>) => {
    bgJobs.add(done);
    void done.finally(() => bgJobs.delete(done));
  };
  const cancelBackground = async () => {
    shutdown.abort();
    while (bgJobs.size > 0) await Promise.allSettled([...bgJobs]);
  };
  let closePromise: Promise<void> | undefined;
  const modelPlugin = models(
    () => {
      const current = readModelsConfig(options.models);
      if (!current) return {};
      return {
        config: current,
        keys: options.models ? readSavedKeys(options.models) : {},
        fetch: resolveProxyFetch(options.models),
        scrub: createProxyScrubber(options.models),
      };
    },
    { fallback: modelDemo(), assets, shutdownSignal: shutdown.signal, trackJob },
  );
  const assemble = async () => {
    const packs = findPacks(options);
    const { plugins, texts } = await loadPlugins(packs, trustGames);
    for (const [folder, error] of packs.errors) console.error(`${folder}: ${error}`);
    for (const { id, problem } of packs.plugins.values()) if (problem) console.error(`${id}: ${problem}`);
    const kernel = createKernel({ texts, plugins: [store, assetsHost, debugHost, modelPlugin, ...plugins] });
    return { kernel, packs };
  };
  const { kernel, packs } = await assemble();
  const { config, error: modelError } = inspectModelsConfig(options.models);
  if (modelError) console.error(modelError);
  return {
    kernel,
    packs,
    assets,
    debug,
    gamesPath: trustGames !== ":memory:" ? trustGames : undefined,
    packsDir: options.packs,
    reload: assemble,
    hasModel: config !== undefined,
    models: config?.text ?? {},
    ...(modelError ? { modelConfigError: modelError } : {}),
    modelsPath: options.models,
    cancelBackground,
    close: () =>
      (closePromise ??= (async () => {
        await cancelBackground();
        if ("close" in store) await store.close();
      })()),
  };
}

const fileSetting = z.strictObject({ file: z.record(z.string(), fileName) });
const imageSetting = z.strictObject({ image: imageName });

export const originSchema = z.object({ world: z.string(), extensions: z.array(z.string()).default([]) });
export const extensionOf = ({ call }: Step) => call.name === "kernel@1/change" && (call.input as { extension?: string }).extension;
export const save = async (kernel: Kernel, id: string) => ({ covel: 1, steps: await kernel.save(id) });
export async function freshId(kernel: Kernel, world: string) {
  const taken = new Set((await kernel.list()).map(({ game }) => game));
  return shortId(world, (id) => taken.has(id));
}

const savedStep = stepSchema.extend({ time: z.iso.datetime() });
const savedGame = z.strictObject({ covel: z.literal(1), steps: z.array(savedStep).min(1) });

/** Recognizes Covel V1 save/checkpoint/archive JSON files without false-positiving on V3 saves or arbitrary JSON. */
export function isV1Save(file: unknown): boolean {
  if (!file || typeof file !== "object" || Array.isArray(file) || "covel" in file) return false;
  const v = file as Record<string, unknown>;
  if (v.format === "covel-player-archive") return true;
  const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x));
  const arr = (k: string) => Array.isArray(v[k]);
  const obj = (k: string) => isObj(v[k]);
  const str = (rec: Record<string, unknown>, k: string) => typeof rec[k] === "string" && rec[k].length > 0;
  const hasItem = (k: string, pred: (item: Record<string, unknown>) => boolean) =>
    Array.isArray(v[k]) && (v[k] as unknown[]).some((item) => isObj(item) && pred(item));
  const hasV1Session = (s: Record<string, unknown>) =>
    (str(s, "id") && str(s, "worldId")) || (str(s, "sessionId") && str(s, "worldId"));
  const hasV1Turn = (t: Record<string, unknown>) => str(t, "id");
  const hasV1Result = (r: Record<string, unknown>) => str(r, "id") || str(r, "sessionId") || typeof r.turnNumber === "number";
  const hasV1Msg = (m: Record<string, unknown>) => str(m, "role") && typeof m.content === "string";
  const hasV1Snap = (s: Record<string, unknown>) => str(s, "id") || str(s, "sessionId") || typeof s.turnNumber === "number";
  const hasV1Plugin = (p: Record<string, unknown>) => str(p, "pluginId") || str(p, "id");
  if (typeof v.schemaVersion === "number" && str(v, "sessionId") && (obj("session") || arr("turnResults") || arr("turnMessages") || arr("pluginData"))) return true;
  if (obj("session") && hasV1Session(v.session as Record<string, unknown>) && (arr("messages") || arr("turns") || arr("turnResults") || arr("turnMessages") || arr("pluginState") || arr("pluginData") || arr("snapshots") || typeof v.schemaVersion === "number")) return true;
  if (str(v, "worldId") && (hasItem("turnResults", hasV1Result) || hasItem("turnMessages", hasV1Msg) || hasItem("pluginData", hasV1Plugin) || hasItem("snapshots", hasV1Snap) || hasItem("turns", hasV1Turn))) return true;
  return hasItem("turnResults", hasV1Result) && hasItem("messages", hasV1Msg);
}

export async function restore(kernel: Kernel, packs: Packs, file: unknown) {
  if (isV1Save(file)) throw fail("v1_save", "This is a Covel V1 save and cannot be converted. Play it in Covel V1, or start a new game in V3.");
  let steps: Step[];
  let world: string;
  try {
    steps = savedGame.parse(file).steps;
    const origin = originSchema.parse(steps[0]!.call.input);
    world = origin.world;
    const extensions = [...origin.extensions];
    const language = steps[0]!.changes.find((c) => c.plugin === "kernel" && c.key === "language");
    canonicalLanguage(z.string().parse(language?.value));
    // Also check branches the player could return to and the fields the clients display.
    for (const step of steps) {
      if (step.call.name === "main@1/respond") main.methods.respond.input.parse(step.call.input);
      if (step.call.name === "kernel@1/change") contract.methods.change.input.parse(step.call.input);
      const extension = extensionOf(step);
      if (extension) extensions.push(extension);
      const plugins = step.shows.map((shown) => shown.plugin);
      for (const { plugin, key, value } of step.changes) {
        if (plugin !== "kernel") plugins.push(plugin);
        else if (key === "plugins") plugins.push(...z.array(z.string()).parse(value));
      }
      if (missing(packs, plugins)) throw fail("not_found", "Missing plugin");
      if (step.shows.some(({ block }) => block.type === "choices" || block.type === "form")) throw fail("invalid_input", "Choices and forms belong in views");
    }
    const pack = packs.worlds.get(world);
    if (!pack || pack.extends || extensions.some((id) => packs.worlds.get(id)?.extends !== world))
      throw fail("not_found", "Missing world or extension");
  } catch (error) {
    const { code } = toFailure(error);
    if (code === "not_found" || code === "unavailable") throw fail("missing_pack", "Missing world, extension or plugin");
    throw fail("invalid_save", "Invalid saved game");
  }
  const id = await freshId(kernel, world);
  try {
    return await kernel.restore(id, steps);
  } catch (error) {
    const { code, message } = toFailure(error);
    if (code === "not_found" && message.startsWith("Plugin ")) throw fail("missing_pack", "Missing world, extension or plugin");
    if (code === "unavailable" && message.includes(" needs a plugin that provides ")) throw fail("missing_pack", "Missing world, extension or plugin");
    if (code === "invalid_input" || (code === "internal" && message.startsWith("The save is damaged"))) throw fail("invalid_save", "Invalid saved game");
    throw error;
  }
}

/** What the player typed in this step, if they did. */
export const saidIn = ({ call }: Step): string | undefined => (call.name === "main@1/respond" ? (call.input as { text: string }).text : undefined);

export type ReadableForm = Extract<ReadableBlock, { type: "form" }>;
export const formPayload = (form: ReadableForm, values: Record<string, Json>): Json =>
  form.nest ? { ...form.input, [form.nest]: values } : { ...form.input, ...values };

/** Computes a valid field value map for a form block, solving any shared point-buy budget. */
export function solveForm(form: ReadableForm): Record<string, Json> {
  const out: Record<string, Json> = Object.fromEntries(form.fields.map((f) => [f.name, f.value]));
  if (!form.budget) return out;
  const { total, exact, costs } = form.budget;
  const nums = form.fields.filter((f): f is Extract<ReadableForm["fields"][number], { kind: "number" }> => f.kind === "number");
  const costOf = (f: (typeof nums)[number], v: number) => (costs ? costs[v - (f.base ?? f.min)]! : v - (f.base ?? f.min));
  const cur = nums.reduce((s, f) => s + costOf(f, f.value), 0);
  if (cur <= total && (!exact || cur === total)) return out;
  const maxDrop = nums.reduce((s, f) => s + (costs ? 0 : Math.max(0, (f.base ?? f.min) - f.min)), 0);
  let dp = new Map<number, number[]>([[0, []]]);
  for (const f of nums) {
    const base = f.base ?? f.min, lo = costs ? base : f.min, hi = costs ? Math.min(f.max, base + costs.length - 1) : f.max;
    const next = new Map<number, number[]>();
    for (const [spent, chosen] of dp) for (let v = lo; v <= hi; v += f.step) {
      const sum = spent + costOf(f, v);
      if (sum <= total + maxDrop && !next.has(sum)) next.set(sum, [...chosen, v]);
    }
    dp = next;
  }
  const hit = dp.get(total) ?? (!exact ? [...dp.entries()].filter(([k]) => k <= total).sort((a, b) => b[0] - a[0])[0]?.[1] : undefined);
  if (hit) nums.forEach((f, i) => { out[f.name] = hit[i]!; });
  return out;
}

async function content(folder: string, language: string) {
  const world = readWorld(folder);
  async function resolve(value: Json, inFile = false): Promise<Json> {
    if (typeof value !== "object" || value === null) return value;
    if (Array.isArray(value)) return Promise.all(value.map((item) => resolve(item, inFile)));
    if ("image" in value && Object.keys(value).length === 1) return `${basename(folder)}/${imageSetting.parse(value).image}`;
    if ("file" in value) {
      if (inFile) throw new Error(`${folder}: a file cannot stand for another file`); // They could go round in circles.
      const files = fileSetting.parse(value).file;
      const name = pick(files, language) ?? Object.values(files)[0];
      if (!name) throw new Error(`${folder}: no file for "${language}"`);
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
  return { title: pick(title, language) ?? Object.values(title)[0] ?? world, start: { main, first, plugins, language, settings, with: additions, origin } };
}
