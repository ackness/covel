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
import { assetIdSchema } from "#contracts/assets";
import { assetsPlugin, createAssetStore, type AssetStore } from "../plugins/assets/index.ts";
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

export const forkedFromSchema = z.strictObject({ game: z.string().min(1), step: z.int().min(0) });
export type ForkedFrom = z.infer<typeof forkedFromSchema>;
export const originSchema = z.object({ world: z.string(), extensions: z.array(z.string()).default([]), forkedFrom: forkedFromSchema.optional() });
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

async function restoreGame(kernel: Kernel, packs: Packs, file: unknown, opts?: { id?: string; allowMissingWorld?: boolean }) {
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
    const pack = !opts?.allowMissingWorld ? packs.worlds.get(world) : undefined;
    if (!opts?.allowMissingWorld && (!pack || pack.extends || extensions.some((ext) => packs.worlds.get(ext)?.extends !== world)))
      throw fail("not_found", "Missing world or extension");
  } catch (error) {
    const { code } = toFailure(error);
    if (code === "not_found" || code === "unavailable") throw fail("missing_pack", "Missing world, extension or plugin");
    throw fail("invalid_save", "Invalid saved game");
  }
  const gameId = opts?.id ?? await freshId(kernel, world);
  try {
    return await kernel.restore(gameId, steps);
  } catch (error) {
    const { code, message } = toFailure(error);
    if (code === "not_found" && message.startsWith("Plugin ")) throw fail("missing_pack", "Missing world, extension or plugin");
    if (code === "unavailable" && message.includes(" needs a plugin that provides ")) throw fail("missing_pack", "Missing world, extension or plugin");
    if (code === "invalid_input" || (code === "internal" && message.startsWith("The save is damaged"))) throw fail("invalid_save", "Invalid saved game");
    throw error;
  }
}

export const restore = (kernel: Kernel, packs: Packs, file: unknown) => restoreGame(kernel, packs, file);

function collectAssetIds(value: unknown, out: Set<string>): void {
  if (typeof value === "string") { if (assetIdSchema.safeParse(value).success) out.add(value); return; }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const item of value) collectAssetIds(item, out); return; }
  for (const [k, v] of Object.entries(value)) { if (assetIdSchema.safeParse(k).success) out.add(k); collectAssetIds(v, out); }
}

function rewriteStrings<T>(value: T, map: ReadonlyMap<string, string>): T {
  if (typeof value === "string") return (map.get(value) ?? value) as T;
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => rewriteStrings(item, map)) as T;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [map.get(k) ?? k, rewriteStrings(v, map)])) as T;
}

export type ForkGameOptions = { step?: number; mode?: "line" | "all"; assets?: AssetStore; beforeRestore?: (saved: { covel: 1; steps: Step[] }) => void };

/** Forks an existing save into a new independent save, cloning any stored assets so neither save can break the other. */
export async function forkGame(kernel: Kernel, packs: Packs, gameId: string, opts: ForkGameOptions = {}) {
  const allSteps = await kernel.save(gameId), mode = opts.mode ?? "line", step = opts.step ?? allSteps.length - 1;
  if (mode !== "line" && mode !== "all") throw fail("invalid_input", "Mode must be line or all");
  if (!Number.isInteger(step) || step < 0 || step >= allSteps.length) throw fail("invalid_input", `Step must be between 0 and ${allSteps.length - 1}`);
  const parsedOrigin = originSchema.safeParse(allSteps[0]?.call.input);
  if (!parsedOrigin.success) throw fail("invalid_save", "Cannot fork a game without world origin");
  const origin = parsedOrigin.data, title = (await kernel.list()).find((g) => g.game === gameId)?.title ?? "";
  const cloneStep = (s: Step, seq: number, parent: number | null): Step => {
    const c = structuredClone(s);
    c.seq = seq; c.parent = parent; c.call.request = crypto.randomUUID();
    return c;
  };
  let forkedSteps: Step[];
  if (mode === "line") {
    const rawLine: Step[] = [];
    for (let at: number | null = step; at !== null; ) {
      const cur: Step | undefined = allSteps[at];
      if (!cur || (cur.parent !== null && cur.parent >= at)) throw fail("invalid_save", `Invalid step ${at}`);
      rawLine.push(cur); at = cur.parent;
    }
    const kept = rawLine.reverse().filter(
      (s) => !((s.call.name === "kernel@1/goto" || s.call.name === "kernel@1/undo") && s.changes.length === 0 && s.shows.length === 0),
    );
    const oldToNew = new Map(kept.map((s, i) => [s.seq, i]));
    forkedSteps = kept.map((s, i) => {
      const c = cloneStep(s, i, i === 0 ? null : i - 1);
      if (c.call.name === "kernel@1/goto" && c.call.input && typeof c.call.input === "object" && !Array.isArray(c.call.input)) {
        const target = (c.call.input as { step?: unknown }).step;
        c.call.input = { step: (typeof target === "number" ? oldToNew.get(target) : undefined) ?? Math.max(0, i - 1) };
      }
      return c;
    });
  } else {
    forkedSteps = allSteps.map((s) => cloneStep(s, s.seq, s.parent));
    if (step !== allSteps.length - 1)
      forkedSteps.push({
        v: 1, seq: forkedSteps.length, parent: step, time: new Date().toISOString(),
        call: { name: "kernel@1/goto", input: { step }, from: { type: "player", id: "local" }, request: crypto.randomUUID() },
        result: null, changes: [], shows: [],
      });
  }
  const forkedFrom: ForkedFrom = { game: gameId, step }, newId = await freshId(kernel, origin.world), clonedAssets: string[] = [];
  let restoredId: string | undefined;
  try {
    if (opts.assets) {
      const forkRefs = new Set<string>(), allRefs = new Set<string>(), rewrite = new Map<string, string>();
      collectAssetIds(forkedSteps, forkRefs); collectAssetIds(allSteps, allRefs);
      const cloneAsset = (oldId: string) => {
        const blob = opts.assets!.read(oldId);
        if (!blob) return undefined;
        const created = opts.assets!.put({ kind: blob.info.kind, mime: blob.info.mime, data: blob.bytes, label: blob.info.label, gameId: newId });
        clonedAssets.push(created.id);
        return created.id;
      };
      for (const oldId of forkRefs) { const nextId = cloneAsset(oldId); if (nextId) rewrite.set(oldId, nextId); }
      for (const item of opts.assets.list({ gameId, status: "ready" }).items)
        if (!rewrite.has(item.id) && !(allRefs.has(item.id) && !forkRefs.has(item.id))) cloneAsset(item.id);
      if (rewrite.size > 0) forkedSteps = rewriteStrings(forkedSteps, rewrite);
    }
    const baseInput = forkedSteps[0]!.call.input;
    const originInput = baseInput && typeof baseInput === "object" && !Array.isArray(baseInput) ? baseInput : {};
    forkedSteps[0]!.call.input = { ...originInput, world: origin.world, extensions: origin.extensions, forkedFrom };
    const payload = { covel: 1 as const, steps: forkedSteps };
    opts.beforeRestore?.(payload);
    const game = await restoreGame(kernel, packs, payload, { id: newId, allowMissingWorld: true });
    restoredId = game.id;
    if (title) await kernel.rename(game.id, title);
    return { game, id: game.id, world: origin.world, title, forkedFrom, clonedAssets };
  } catch (error) {
    if (restoredId) await kernel.remove(restoredId).catch(() => {});
    for (const assetId of clonedAssets) try { opts.assets?.delete(assetId); } catch {}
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
  const range = (f: (typeof nums)[number]): [number, number] => [costs ? Math.max(f.min, f.base ?? f.min) : f.min, costs ? Math.min(f.max, (f.base ?? f.min) + costs.length - 1) : f.max];
  const costOf = (f: (typeof nums)[number], v: number) => (costs ? (costs[Math.max(0, Math.min(costs.length - 1, v - (f.base ?? f.min)))] ?? 0) : v - (f.base ?? f.min));
  const validCur = nums.every((f) => { const [lo, hi] = range(f); return f.value >= lo && f.value <= hi; });
  const cur = validCur ? nums.reduce((s, f) => s + costOf(f, f.value), 0) : NaN;
  if (validCur && cur <= total && (!exact || cur === total)) return out;
  const maxDrop = nums.reduce((s, f) => s + (costs ? 0 : Math.max(0, (f.base ?? f.min) - f.min)), 0);
  let dp = new Map<number, number[]>([[0, []]]);
  for (const f of nums) {
    const [lo, hi] = range(f), next = new Map<number, number[]>();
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
