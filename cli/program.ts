import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { canonicalLanguage, createKernel, fail, isNavigationStep, kernel as contract, main, pick, shortId, stepSchema, toFailure, type Game, type Json, type Kernel, type NewGame, type Plugin, type ReadableBlock, type Step } from "#kernel";
import { inspectModelsConfig, readLiveModelSource } from "./models.ts";
import { fileName, findPacks, imageName, missing, packFile, parseJson, readWorld, type Packs } from "./packs.ts";
import { loadPlugins } from "./plugins.ts";
import { createProviderPluginManager } from "./provider-plugins.ts";
import { assetIdSchema } from "#contracts/assets";
import { assetsPlugin, createAssetStore, type AssetStore } from "../plugins/assets/index.ts";
import { createDebugStore, debugPlugin } from "../plugins/debug-jsonl/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { mediaModels } from "../plugins/media-models/index.ts";
import { models } from "../plugins/models/index.ts";
import { isPostgresUrl, storagePostgres } from "../plugins/storage-postgres/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const defaultHome = process.env.COVEL_HOME?.trim() ? resolve(process.env.COVEL_HOME.trim()) : join(homedir(), ".covel");
const envPath = (name: string) => {
  const raw = process.env[name]?.trim();
  return raw ? (isPostgresUrl(raw) ? raw : resolve(raw)) : undefined;
};
const defaultSqliteGames = join(defaultHome, "games.db");
const defaultGames = envPath("COVEL_GAMES") ?? defaultSqliteGames;
const defaultPacks = envPath("COVEL_PACKS") ?? join(defaultHome, "packs");
const defaultModels = envPath("COVEL_MODELS") ?? join(defaultHome, "models.json");
const defaultDebug = envPath("COVEL_DEBUG");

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
  debug: { type: "string", ...(defaultDebug ? { default: defaultDebug } : {}) },
} as const satisfies ParseArgsOptionsConfig;

export type StorageTarget = { kind: "sqlite"; path: string } | { kind: "postgres"; url: string };

/** Picks SQLite or PostgreSQL from --games / COVEL_GAMES (or COVEL_DATABASE_URL when --games stays at default). */
export function resolveStorageTarget(games?: string, databaseUrl = process.env.COVEL_DATABASE_URL): StorageTarget {
  const given = games?.trim();
  if (given && isPostgresUrl(given)) return { kind: "postgres", url: given };
  if (given && given !== defaultSqliteGames) return { kind: "sqlite", path: given };
  const fromEnv = databaseUrl?.trim();
  if (fromEnv) {
    if (!isPostgresUrl(fromEnv)) throw new Error("COVEL_DATABASE_URL must start with postgres:// or postgresql://");
    return { kind: "postgres", url: fromEnv };
  }
  return { kind: "sqlite", path: given || defaultSqliteGames };
}

/** Resolves the local state anchor beside SQLite (or beside models/packs when using PostgreSQL). */
export function resolveTrustGames(options: { games?: string; models?: string; packs?: string }, databaseUrl = process.env.COVEL_DATABASE_URL): string {
  const target = resolveStorageTarget(options.games, databaseUrl);
  if (target.kind === "sqlite") return target.path;
  if (options.models) return join(dirname(options.models), "games.db");
  if (options.packs) return join(dirname(options.packs), "games.db");
  return ":memory:";
}

export async function createProgram(options: { games: string; models?: string; debug?: string; packs?: string; worlds?: string; themes?: string; safe?: boolean; demo?: boolean }, demo: (packs: Packs) => Plugin = () => modelDemo()) {
  const target = resolveStorageTarget(options.games);
  // Demo and read-only commands still share the model directory's trust and asset store.
  const modelsPath = options.demo ? undefined : options.models;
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
  const providerPlugins = !options.safe && trustGames !== ":memory:" ? createProviderPluginManager({ gamesPath: trustGames, modelsPath }) : undefined;
  const readModelSource = readLiveModelSource(modelsPath, providerPlugins);
  const mediaPlugin = mediaModels(readModelSource, { assets, shutdownSignal: shutdown.signal, trackJob });
  const assemble = async () => {
    const packs = findPacks(options);
    await providerPlugins?.reload(packs);
    const modelPlugin = models(readModelSource, { fallback: demo(packs) });
    const { plugins, texts } = await loadPlugins(packs, trustGames);
    for (const [folder, error] of packs.errors) {
      if (error !== "Expected world.json, theme.json or plugin.json") console.error(`${folder}: ${error}`);
    }
    for (const { id, problem } of packs.plugins.values()) {
      if (problem && !problem.startsWith("not trusted")) console.error(`${id}: ${problem}`);
    }
    const kernel = createKernel({ texts, plugins: [store, assetsHost, debugHost, modelPlugin, mediaPlugin, ...plugins] });
    return { kernel, packs };
  };
  const { kernel, packs } = await assemble();
  const { config, error: modelError } = inspectModelsConfig(modelsPath);
  if (modelError) console.error(modelError);
  return {
    kernel,
    packs,
    assets,
    debug,
    providerPlugins,
    gamesPath: trustGames !== ":memory:" ? trustGames : undefined,
    packsDir: options.packs,
    reload: assemble,
    hasModel: config !== undefined,
    models: config?.text ?? {},
    ...(modelError ? { modelConfigError: modelError } : {}),
    modelsPath,
    cancelBackground,
    close: () =>
      (closePromise ??= (async () => {
        let firstError: unknown;
        const step = async (fn: () => Promise<unknown> | unknown) => {
          try { await fn(); } catch (err) { firstError ??= err; }
        };
        await step(cancelBackground);
        await step(() => providerPlugins?.dispose());
        if ("close" in store) await step(() => store.close());
        if (firstError !== undefined) throw firstError;
      })()),
  };
}

const fileSetting = z.strictObject({ file: z.record(z.string(), fileName) });
const imageSetting = z.strictObject({ image: imageName });

export const forkedFromSchema = z.strictObject({ game: z.string().min(1), step: z.int().min(0) });
export type ForkedFrom = z.infer<typeof forkedFromSchema>;
export const originSchema = z.object({
  world: z.string(),
  extensions: z.array(z.string()).default([]),
  forkedFrom: forkedFromSchema.optional(),
  worldTitle: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
});
export const extensionOf = ({ call }: Step) => call.name === "kernel@1/change" && (call.input as { extension?: string }).extension;
export const save = async (kernel: Kernel, id: string) => ({ covel: 1, steps: await kernel.save(id) });
export async function freshId(kernel: Kernel, world: string) {
  const taken = new Set((await kernel.list()).map(({ game }) => game));
  return shortId(world, (id) => taken.has(id));
}

const savedStep = stepSchema.extend({ time: z.iso.datetime() });
const savedGame = z.strictObject({ covel: z.literal(1), steps: z.array(savedStep).min(1) });

/** Recognizes legacy Covel V1 save/checkpoint/archive JSON files without false-positiving on current saves or arbitrary JSON. */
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
  if (isV1Save(file)) throw fail("v1_save", "This is a legacy Covel V1 save and cannot be converted. Play it in Covel V1, or start a new game here.");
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
      const missingPlugins = missing(packs, plugins);
      if (missingPlugins) throw fail("not_found", missingPlugins);
    }
    const pack = !opts?.allowMissingWorld ? packs.worlds.get(world) : undefined;
    if (!opts?.allowMissingWorld && (!pack || pack.extends))
      throw fail("not_found", `Missing world "${world}" (pass --packs <folder> if stored locally)`);
    const badExt = !opts?.allowMissingWorld ? extensions.find((ext) => packs.worlds.get(ext)?.extends !== world) : undefined;
    if (badExt) throw fail("not_found", `Missing extension "${badExt}" for world "${world}"`);
  } catch (error) {
    const { code, message } = toFailure(error);
    if (code === "not_found" || code === "unavailable") throw fail("missing_pack", message || "Missing world, extension or plugin");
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

const isAssetRef = (v: unknown): v is string => typeof v === "string" && assetIdSchema.safeParse(v).success;
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const mapRef = (o: unknown, key: string, fn: (id: string) => string) => (isObj(o) && isAssetRef(o[key]) ? { ...o, [key]: fn(o[key]) } : o);
const mapPropArr = (o: Record<string, unknown>, key: string, fn: (item: unknown) => unknown) => (Array.isArray(o[key]) ? { [key]: o[key].map(fn) } : {});
function mapRecordValues(o: unknown, fn: (v: unknown) => unknown): unknown {
  if (!isObj(o)) return o;
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fn(v)]));
}
function mapPluginSettings(settings: unknown, fn: (id: string) => string): unknown {
  if (!isObj(settings)) return settings;
  const out = { ...settings }, sc = out["official.scene"], lo = out["official.lore"], mu = out["official.music"];
  const mapPlace = (item: unknown) => {
    const x = mapRef(mapRef(item, "image", fn), "foreground", fn);
    return isObj(x) ? { ...x, ...mapPropArr(x, "images", (e) => mapRef(mapRef(e, "image", fn), "foreground", fn)) } : x;
  };
  const mapCast = (item: unknown) => {
    const x = mapRef(item, "image", fn);
    return isObj(x) ? { ...x, ...mapPropArr(x, "expressions", (e) => mapRef(e, "image", fn)) } : x;
  };
  if (isObj(sc)) out["official.scene"] = { ...sc, ...mapPropArr(sc, "places", mapPlace), ...mapPropArr(sc, "cast", mapCast) };
  if (isObj(lo)) out["official.lore"] = { ...lo, ...mapPropArr(lo, "entries", (e) => mapRef(e, "image", fn)) };
  if (isObj(mu)) out["official.music"] = { ...mu, ...mapPropArr(mu, "tracks", (t) => mapRef(t, "asset", fn)) };
  return out;
}
const mapSceneChange = (key: string, value: unknown, fn: (id: string) => string): Json => {
  if (key === "placeMedia") return mapRecordValues(value, (v) => mapRef(mapRef(v, "backdrop", fn), "foreground", fn)) as Json;
  if (key === "castMedia") {
    return mapRecordValues(value, (v) => {
      const x = mapRef(v, "image", fn);
      return isObj(x) && isObj(x.expressions) ? { ...x, expressions: mapRecordValues(x.expressions, (e) => (isAssetRef(e) ? fn(e) : e)) } : x;
    }) as Json;
  }
  return value as Json;
};
const mapStepAssets = (steps: readonly Step[], fn: (id: string) => string): Step[] => steps.map((step) => {
  const { name, input } = step.call, res = step.result;
  const call = name === "kernel@1/change" && isObj(input)
    ? { ...step.call, input: { ...input, ...(input.add !== undefined && { add: mapPluginSettings(input.add, fn) }), ...(input.set !== undefined && { set: mapPluginSettings(input.set, fn) }) } as Json }
    : name === "scene@1/setMedia" && isObj(input)
      ? { ...step.call, input: mapRef(mapRef(mapRef(input, "backdrop", fn), "foreground", fn), "portrait", fn) as Json }
      : name === "music@1/register" && isObj(input)
        ? { ...step.call, input: mapRef(input, "asset", fn) as Json }
        : name.startsWith("assets@1/") ? { ...step.call, input: mapRef(input, "id", fn) as Json } : step.call;
  const result = (name === "image@1/generate" || name === "speech@1/speak" ? mapRef(res, "asset", fn) : name.startsWith("assets@1/") ? mapRef(res, "id", fn)
    : name === "scene@1/current" && isObj(res) ? { ...(mapRef(mapRef(res, "backdrop", fn), "foreground", fn) as Record<string, unknown>), ...mapPropArr(res, "present", (p) => mapRef(p, "image", fn)) }
      : name === "music@1/current" && isObj(res) ? mapRef(res, "asset", fn) : res) as Json;
  return {
    ...step, call, result,
    changes: step.changes.map((c) => {
      if (c.op === "del") return c;
      if (c.plugin === "kernel" && c.key === "settings") return { ...c, value: mapPluginSettings(c.value, fn) as Json };
      if (c.plugin === "official.scene" && (c.key === "placeMedia" || c.key === "castMedia")) return { ...c, value: mapSceneChange(c.key, c.value, fn) };
      if (c.plugin === "official.music" && c.key === "runtimeTracks" && Array.isArray(c.value)) return { ...c, value: c.value.map((t) => mapRef(t, "asset", fn)) as Json };
      return c;
    }),
    shows: step.shows.map((s) => {
      if (s.block.type === "sound") return isAssetRef(s.block.asset) ? { ...s, block: { ...s.block, asset: fn(s.block.asset) } } : s;
      if (s.block.type !== "card") return s;
      const img = isAssetRef(s.block.image) ? fn(s.block.image) : s.block.image;
      const m = s.block.media, media = m && m.kind !== "web" && isAssetRef(m.src) ? { ...m, src: fn(m.src) } : m;
      return img === s.block.image && media === m ? s : { ...s, block: { ...s.block, ...(img !== undefined && { image: img }), ...(media && { media }) } };
    }),
  };
});

function assetRefs(steps: readonly Step[]) {
  const refs = new Set<string>();
  mapStepAssets(steps, (id) => {
    refs.add(id);
    return id;
  });
  return refs;
}

/** Report unresolved media without turning a successful restore into a failed import. */
export function missingAssets(game: Game, assets?: AssetStore): number {
  const refs = assetRefs(game.allSteps());
  if (!refs.size || !assets) return refs.size;
  try { return assets.missing(refs); }
  catch { return refs.size; } // The local asset index is unavailable.
}

/** Rolls back a partially forked game, deleting cloned assets only if no game remains on disk. */
export async function rollbackForkedGame(
  kernel: Pick<Kernel, "remove">,
  gameId: string | undefined,
  clonedAssets: readonly string[],
  assets?: AssetStore,
  cause?: unknown,
): Promise<void> {
  if (gameId) {
    try {
      await kernel.remove(gameId);
    } catch (removeError) {
      const prefix = cause !== undefined ? `${toFailure(cause).message}; ` : "";
      throw fail(
        "unavailable",
        `${prefix}could not remove forked game "${gameId}" during rollback; preserved cloned assets (${toFailure(removeError).message})`,
      );
    }
  }
  for (const assetId of clonedAssets) {
    try { assets?.delete(assetId); } catch {}
  }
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
  const cloneStep = (s: Step, seq: number, parent: number | null): Step => { const c = structuredClone(s); c.seq = seq; c.parent = parent; c.call.request = crypto.randomUUID(); return c; };
  let forkedSteps: Step[];
  let oldToNew: Map<number, number> | undefined;
  if (mode === "line") {
    const rawLine: Step[] = [];
    for (let at: number | null = step; at !== null; ) {
      const cur: Step | undefined = allSteps[at];
      if (!cur || (cur.parent !== null && cur.parent >= at)) throw fail("invalid_save", `Invalid step ${at}`);
      rawLine.push(cur); at = cur.parent;
    }
    const kept = rawLine.reverse().filter((s) => !(isNavigationStep(s) && s.changes.length === 0 && s.shows.length === 0));
    oldToNew = new Map(kept.map((s, i) => [s.seq, i]));
    const oldKeys = [...oldToNew.keys()];
    const remapSeq = (seq: number) => {
      const exact = oldToNew!.get(seq);
      if (exact !== undefined) return exact;
      for (let k = oldKeys.length - 1; k >= 0; k--) if (oldKeys[k]! <= seq) return oldToNew!.get(oldKeys[k]!)!;
      return 0;
    };
    forkedSteps = kept.map((s, i) => {
      const c = cloneStep(s, i, i === 0 ? null : i - 1);
      if (c.call.name === "kernel@1/goto" && isObj(c.call.input)) c.call.input = { step: (typeof c.call.input.step === "number" ? oldToNew!.get(c.call.input.step) : undefined) ?? Math.max(0, i - 1) };
      if ((c.call.name === "watch@1/publish" || c.call.name === "watch@1/resolve") && isObj(c.result) && typeof c.result.since === "number") c.result.since = remapSeq(c.result.since);
      for (const ch of c.changes) {
        if (ch.op === "put" && ch.plugin === "official.watch" && ch.key === "items" && isObj(ch.value) && typeof ch.value.since === "number") ch.value.since = remapSeq(ch.value.since);
        if (ch.op === "append" && ch.plugin === "official.actors" && ch.key === "memory" && isObj(ch.value) && typeof ch.value.step === "number") ch.value.step = remapSeq(ch.value.step);
      }
      return c;
    });
  } else {
    forkedSteps = allSteps.map((s) => cloneStep(s, s.seq, s.parent));
    if (step !== allSteps.length - 1) forkedSteps.push({
      v: 1, seq: forkedSteps.length, parent: step, time: new Date().toISOString(),
      call: { name: "kernel@1/goto", input: { step }, from: { type: "player", id: "local" }, request: crypto.randomUUID() }, result: null, changes: [], shows: [],
    });
  }
  const forkedFrom: ForkedFrom = { game: gameId, step }, newId = await freshId(kernel, origin.world), clonedAssets: string[] = [];
  let restoredId: string | undefined;
  let restoreAttempted = false;
  try {
    if (opts.assets) {
      const forkRefs = assetRefs(forkedSteps), allRefs = assetRefs(allSteps), rewrite = new Map<string, string>();
      const STORY_TAG_RE = /^story:(\d+):(\d+)$/;
      const readyItems = opts.assets.list({ gameId, status: "ready" }).items;
      const mapStoryTag = (tag: string): string | undefined => {
        const m = STORY_TAG_RE.exec(tag);
        if (!m) return undefined;
        const mappedSeq = oldToNew ? oldToNew.get(Number(m[1])) : Number(m[1]);
        return mappedSeq !== undefined ? `${mappedSeq}:${m[2]}` : undefined;
      };
      const storyWinner = new Map<string, string>();
      for (const item of readyItems) {
        for (const tag of item.tags ?? []) {
          const slot = mapStoryTag(tag);
          if (slot && !storyWinner.has(slot)) storyWinner.set(slot, item.id);
        }
      }
      const normalizeTags = (oldId: string, tags?: readonly string[]) => {
        if (!tags?.length) return { nextTags: undefined as string[] | undefined, hasStory: false, keptStory: false };
        let hasStory = false, keptStory = false;
        const out: string[] = [];
        for (const tag of tags) {
          if (!STORY_TAG_RE.test(tag)) { out.push(tag); continue; }
          hasStory = true;
          const slot = mapStoryTag(tag);
          if (slot && storyWinner.get(slot) === oldId) { keptStory = true; out.push(`story:${slot}`); }
        }
        return { nextTags: out.length > 0 ? out : undefined, hasStory, keptStory };
      };
      const cloneAsset = (oldId: string) => {
        const blob = opts.assets!.read(oldId);
        if (!blob) return undefined;
        const { nextTags } = normalizeTags(oldId, blob.info.tags);
        const created = opts.assets!.put({ kind: blob.info.kind, mime: blob.info.mime, data: blob.bytes, label: blob.info.label, ...(nextTags ? { tags: nextTags } : {}), gameId: newId });
        return (clonedAssets.push(created.id), created.id);
      };
      for (const oldId of forkRefs) { const nextId = cloneAsset(oldId); if (nextId) rewrite.set(oldId, nextId); }
      for (const item of readyItems) {
        if (rewrite.has(item.id)) continue;
        const { hasStory, keptStory, nextTags } = normalizeTags(item.id, item.tags);
        if (keptStory) { cloneAsset(item.id); continue; }
        if (allRefs.has(item.id) && !forkRefs.has(item.id)) continue;
        if (hasStory && !nextTags) continue;
        cloneAsset(item.id);
      }
      if (rewrite.size > 0) forkedSteps = mapStepAssets(forkedSteps, (id) => rewrite.get(id) ?? id);
    }
    const baseInput = forkedSteps[0]!.call.input;
    forkedSteps[0]!.call.input = { ...(isObj(baseInput) ? baseInput : {}), world: origin.world, extensions: origin.extensions, forkedFrom };
    const payload = { covel: 1 as const, steps: forkedSteps };
    opts.beforeRestore?.(payload);
    restoreAttempted = true;
    const game = await restoreGame(kernel, packs, payload, { id: newId, allowMissingWorld: true });
    restoredId = game.id;
    if (title) await kernel.rename(game.id, title);
    return { game, id: game.id, world: origin.world, title, forkedFrom, clonedAssets };
  } catch (error) {
    // Reconcile the proposed fork ID if restore() may have persisted before throwing (e.g. lost COMMIT ack).
    await rollbackForkedGame(kernel, restoredId ?? (restoreAttempted ? newId : undefined), clonedAssets, opts.assets, error);
    throw error;
  }
}

/** What the player typed in this step, if they did. */
export const saidIn = ({ call }: Step): string | undefined => (call.name === "main@1/respond" ? (call.input as { text: string }).text : undefined);

export type ReadableForm = Extract<ReadableBlock, { type: "form" }>;
export const formPayload = (form: ReadableForm, values: Record<string, Json>): Json =>
  form.nest ? { ...form.input, [form.nest]: values } : { ...form.input, ...values };

/** Computes a verified legal field value map for a form block, returning null when no valid budget allocation exists. */
export function trySolveForm(form: ReadableForm): Record<string, Json> | null {
  const out: Record<string, Json> = Object.fromEntries(form.fields.map((f) => [f.name, f.value]));
  if (!form.budget) return out;
  const { total, exact, costs } = form.budget;
  const nums = form.fields.filter((f): f is Extract<ReadableForm["fields"][number], { kind: "number" }> => f.kind === "number");
  const valid: { first: number; hi: number; base: number }[] = [];
  for (const f of nums) {
    const base = f.base ?? f.min, first = f.min + Math.ceil((Math.max(f.min, costs ? base : f.min) - f.min) / f.step) * f.step;
    const hi = costs ? Math.min(f.max, base + costs.length - 1) : f.max;
    if (first > hi) return null;
    valid.push({ first, hi, base });
  }
  const costOf = (i: number, v: number) => (costs ? costs[v - valid[i]!.base]! : v - valid[i]!.base);
  const verify = (vals: readonly number[]) =>
    vals.length === nums.length && vals.every((v, i) => Number.isInteger(v) && v >= valid[i]!.first && v <= valid[i]!.hi && (v - nums[i]!.min) % nums[i]!.step === 0) &&
    ((spent) => spent <= total && (!exact || spent === total))(vals.reduce((acc, v, i) => acc + costOf(i, v), 0));
  if (verify(nums.map((f) => f.value))) return out;
  const remDrop = new Array<number>(nums.length).fill(0);
  if (!costs) for (let i = nums.length - 2; i >= 0; i--) remDrop[i] = remDrop[i + 1]! + Math.max(0, valid[i + 1]!.base - valid[i + 1]!.first);
  let dp = new Map<number, number[]>([[0, []]]);
  for (let i = 0; i < nums.length; i++) {
    const f = nums[i]!, { first, hi } = valid[i]!, cap = total + remDrop[i]!, next = new Map<number, number[]>();
    for (const [spent, chosen] of dp) for (let v = first; v <= hi; v += f.step) {
      const sum = spent + costOf(i, v);
      if (sum > cap) { if (!costs) break; continue; }
      if (!next.has(sum)) next.set(sum, [...chosen, v]);
    }
    if ((dp = next).size === 0) return null;
  }
  const hit = dp.get(total) ?? (!exact ? [...dp.entries()].filter(([k]) => k <= total).sort((a, b) => b[0] - a[0])[0]?.[1] : undefined);
  if (!hit || !verify(hit)) return null;
  nums.forEach((f, i) => { out[f.name] = hit[i]!; });
  return out;
}

export function solveForm(form: ReadableForm): Record<string, Json> {
  const solved = trySolveForm(form);
  if (!solved) throw fail("invalid_input", "No valid budget allocation exists for this form");
  return solved;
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
  const origin = {
    world,
    extensions: extensions.map((path) => basename(path)),
    ...(!packs?.worlds.has(world) ? { worldTitle: title } : {}),
  };
  return { title: pick(title, language) ?? Object.values(title)[0] ?? world, start: { main, first, plugins, language, settings, with: additions, origin } };
}
