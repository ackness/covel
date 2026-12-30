import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join } from "node:path";
import { z } from "zod";
import { canonicalLanguage, fail, isNavigationCall, isNavigationStep, pick, resolveParents, toFailure, translate, type Failure, type Game, type Json, type Kernel, type Shown, type Step } from "#kernel";
import { applyGameplaySelection, describeGameplayPacks, pluginSetConflict, shouldAutoEnablePersona } from "../cli/gameplay.ts";
import { readBodyBuffer, safeDecode } from "../cli/host-io.ts";
import {
  DEFAULT_TRUSTED_SOURCES, addTrustedSource, commitPreparedPack, downloadCatalogPack, downloadGitHubPack, fetchCatalog,
  listInstalledPacks, packSlugSchema, prepareUpdatePack, prepareZipPack, readTrustedSources, removeInstalledPack, removeTrustedSource,
} from "../cli/install.ts";
import { MAX_TRANSCRIBE_BYTES } from "#contracts/transcribe";
import { describeModels, discoverModels, discoverModelsSchema, generateImageAsset, generateSpeechAsset, imageRequestSchema, readModelsConfig, readSavedKeys, saveModels, saveModelsSchema, speakSchema, testModelConnection, testModelSchema, transcribeAudioAsset } from "../cli/models.ts";
import { describe, describePlugins, hasPlayerMeta, localizeThemeSettings, missing, packFile, required, validateThemeSettings, type Packs, type ThemeSettingValue } from "../cli/packs.ts";
import { extensionOf, forkGame, freshId, loadExtension, loadWorld, originSchema, restore, saidIn, save } from "../cli/program.ts";
import {
  providerAccountActionSchema,
  providerAuthCompleteSchema,
  providerAuthPollSchema,
  providerAuthStartSchema,
  type ProviderPluginManager,
} from "../cli/provider-plugins.ts";
import { createProxyScrubber, describeNetwork, resolveProxyFetch, saveNetwork, saveNetworkSchema } from "../cli/proxy.ts";
import { MAX_BOOK_BYTES, parseBook } from "../cli/book-import.ts";
import { createStudioManager, createStudioReqSchema, type StudioManager } from "../cli/studio.ts";
import { isEditablePluginPack, isEditableThemePack } from "../cli/studio-packs.ts";
import { bookSourceSchema } from "../plugins/world-author/index.ts";
import { readTexts } from "../cli/texts.ts";
import { grantPermission, grantPermissionSchema, inspectPermissions, revokePermission, revokePermissionSchema } from "../cli/trust.ts";
import {
  authorCreateWorld, authorReviseWorld, authorTranslateWorld,
  checkWorldEditorData, editorSaveSchema, editorSubmitSchema, isEditableWorldPack, readWorldEditorState, removeEditableWorldPack, saveWorldEditorData,
} from "../cli/world-author.ts";
import { ZIP_LIMITS } from "../cli/zip.ts";
import { MAX_IMAGE_BYTES, type AssetStore } from "../plugins/assets/index.ts";
import { debugRetentionSchema, type DebugStore } from "../plugins/debug-jsonl/index.ts";
import { estimateCost, scrubKey } from "../cli/model-shared.ts";
import { createUpdateService, resolveBuildInfo } from "./build-info.ts";
import type { Branch, BuildInfo, NarrationPhase, ReplyVersion, ScreenEvent, ShownStep, Start } from "./messages.ts";
import { relayReply } from "./model-relay.ts";
import { localModelBase } from "./shared/model-relay.ts";
import type { PublicVisitors, VisitorSession } from "./visitors.ts";

/** The command line and the page say many of the same things, so they share their words. */
const texts = readTexts(join(import.meta.dirname, "../cli/texts"));
// CLI templates need input from local files and are never rendered by the browser.
const webTextKeys = Object.keys(texts.en!).filter((key) => !key.startsWith("cli."));
const defaultUiDir = join(import.meta.dirname, "../web-ui/dist");
const iconFile = join(import.meta.dirname, "icon.png");
const UI_ASSET = /^\/ui\/[\w-]+(?:\.[\w-]+)*\.(?:js|css|woff2?|png|svg)$/;
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
  ".ogg": "audio/ogg", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".webm": "video/webm", ".mp4": "video/mp4",
};
const statuses: Record<string, number> = {
  invalid_input: 400, invalid_save: 400, v1_save: 400, missing_pack: 400, v1_pack: 400,
  save_too_large: 413, pack_too_large: 413, not_allowed: 403, untrusted_source: 403, not_found: 404, conflict: 409,
};
const publicStatuses: Record<string, number> = { ...statuses, rate_limited: 429, unavailable: 503 };
const ASSET = /^[\w-]+(\.[\w-]+)*\.(css|webp|png|jpg|woff2|woff|ttf|otf|ogg|mp3|wav|webm|mp4)$/;
const wantsHtmlDocument = (request: IncomingMessage): boolean => {
  if (request.method !== "GET" || !(request.headers.accept ?? "").includes("text/html")) return false;
  const dest = request.headers["sec-fetch-dest"], mode = request.headers["sec-fetch-mode"];
  return (!dest || dest === "document") && (!mode || mode === "navigate");
};
const isKnownGetRoute = (area: string | undefined, id: string | undefined, action: string | undefined, rest: string[]): boolean =>
  (((area === "themes" || area === "worlds") && Boolean(id && action && ASSET.test(action) && rest.length === 0)) ||
    ((area === "start" || area === "packs" || area === "network" || area === "permissions" || area === "debug" || area === "update" || area === "provider-plugins") && id === undefined) ||
    (area === "studio" && Boolean(id) && action === "theme-preview" && rest.length === 0) ||
    (area === "worlds" && id === "editor" && Boolean(action) && rest.length === 0) ||
    (area === "games" && Boolean(id) && action === "save" && rest.length === 0) ||
    (area === "assets" && (id === undefined || (Boolean(id) && (action === undefined || action === "info") && rest.length === 0))));
const decode = (part: string) => safeDecode(part, "Bad address", "not_found");
const mediaType = (request: IncomingMessage) => (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
const streamEvent = (event: ScreenEvent) => `data: ${JSON.stringify(event)}\n\n`;
const isStory = (s: Shown): s is Shown & { block: { type: "text"; text: string } } =>
  s.block.type === "text" && typeof s.block.text === "string";
const initial = (game: Game, key: string) => game.steps()[0]!.changes.find((c) => c.key === key)!.value as string;

function installed(game: Game) {
  const steps = game.steps(), origin = originSchema.safeParse(steps[0]!.call.input).data;
  return { world: origin?.world, extensions: [...(origin?.extensions ?? []), ...steps.flatMap((step) => extensionOf(step) || [])] };
}

const newGame = z.object({
  world: z.string(), language: z.string(), extensions: z.array(z.string()).default([]),
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
  gameplay: z.string().trim().min(1).optional(), main: z.string().trim().min(1).optional(), plugins: z.array(z.string().trim().min(1)).min(1).max(64).optional(),
});
const AUTHOR_BODY_BYTES = 512_000;
const STUDIO_CALL_BODY_BYTES = 1_500_000;
const authorCreateReq = z.strictObject({
  prompt: z.string().trim().max(8000).default(""),
  book: bookSourceSchema.optional(),
  language: z.string().trim().min(1).optional(),
  gameplay: z.string().trim().min(1).optional(),
  slug: z.string().trim().min(1).optional(),
}).refine((v) => v.prompt.length > 0 || v.book !== undefined, "Provide a world prompt or a source book");
const authorReviseReq = z.strictObject({ slug: z.string().trim().min(1), request: z.string().trim().min(1).max(8000), language: z.string().trim().min(1).default("en") });
const authorTranslateReq = z.strictObject({ slug: z.string().trim().min(1), targetLanguage: z.string().trim().min(1), sourceLanguage: z.string().trim().min(1).optional() });
const packInstallSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("github"), spec: z.string().min(1), slug: z.string().optional(), subpath: z.string().optional(), replace: z.boolean().optional() }),
  z.object({ kind: z.literal("catalog"), catalogUrl: z.string().min(1), entryId: z.string().min(1), slug: z.string().optional(), replace: z.boolean().optional() }),
]);
const packUpdateSchema = z.object({ slug: packSlugSchema, ref: z.string().optional() });
const packRemoveSchema = z.object({ slug: packSlugSchema });
const packSourceSchema = z.object({ action: z.enum(["add", "remove"]), source: z.string().min(1) });
const packCatalogSchema = z.object({ url: z.string().min(1) });
const renameGame = z.object({ title: z.string().max(120) });
const updateActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("dismiss"), version: z.string().max(128) }),
  z.strictObject({ action: z.literal("check") }),
  z.strictObject({ action: z.literal("apply"), mode: z.enum(["incremental", "full"]).optional() }),
  z.strictObject({ action: z.literal("restart") }),
  z.strictObject({ action: z.literal("open_data_dir") }),
  z.strictObject({ action: z.literal("channel"), source: z.enum(["github", "custom"]), customUrl: z.string().max(512).optional() }),
]);

type TurnHub = {
  listeners: Set<(event: ScreenEvent) => void>;
  phase?: NarrationPhase;
  byStep: Map<number, string>;
};
const endsWithoutStep = (plugin: string, kind: string) => plugin === "kernel" && (kind === "step_aborted" || kind === "step_unchanged");
const hubs = new WeakMap<Game, TurnHub>();
function hubOf(game: Game): TurnHub {
  const cached = hubs.get(game);
  if (cached) return cached;
  const hub: TurnHub = { listeners: new Set(), byStep: new Map() };
  hubs.set(game, hub);
  const main = initial(game, "main");
  let pending = "";
  game.subscribe((event) => {
    if (event.type === "preview") return;
    if (event.type === "event") {
      const { plugin, kind, data } = event;
      if (plugin === main && kind === "narration" && (data === "generating_story" || data === "settling")) {
        hub.phase = data;
        for (const listener of hub.listeners) listener({ type: data });
      } else if (kind === "reasoning" && typeof data === "string") {
        pending += data.slice(0, 16_384 - pending.length);
        for (const listener of hub.listeners) listener({ type: "reasoning", text: data });
      }
      if (!endsWithoutStep(plugin, kind)) return;
    }
    if (event.type === "step" && pending.trim() && event.shows.some(isStory)) {
      hub.byStep.set(event.seq, pending);
      if (hub.byStep.size > 50) hub.byStep.delete(hub.byStep.keys().next().value!);
    }
    pending = "";
    hub.phase = undefined;
  });
  return hub;
}
const forkGameReq = z.strictObject({ step: z.int().min(0).optional(), mode: z.enum(["line", "all"]).optional() }).nullable().transform((v) => v ?? {});
const debugClearSchema = z.strictObject({ game: z.string().trim().min(1).max(120).optional() });
const playerCall = z.object({ name: z.string(), input: z.json(), request: z.string().min(1), seen: z.int().optional() });

// A successful call can commit zero, one or several steps before the stream catches up.
async function callPlayer(game: Game, ...args: Parameters<Game["call"]>) {
  hubOf(game); // A reader may first connect while this call is already running.
  const result = await game.call(...args);
  return result.ok ? { ...result, seen: game.steps().at(-1)!.seq } : result;
}

/** Filters browser defaults for game creation, refusing any non-player field for installed plugins. */
function playerDefaultsFor(given: Record<string, Record<string, Json>>, activePlugins: ReadonlySet<string>, packs: Packs): Record<string, Record<string, Json>> {
  const out: Record<string, Record<string, Json>> = {};
  for (const [id, fields] of Object.entries(given)) {
    const entry = packs.plugins.get(id);
    if (!entry || entry.problem) continue; // Ignore stale browser defaults for uninstalled/unavailable packs.
    const shape = entry.settings?.shape, allowed: Record<string, Json> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (!shape || !Object.hasOwn(shape, key) || !hasPlayerMeta(shape[key] as z.ZodType)) throw fail("not_allowed", `${id}/${key} cannot be set by players`);
      if (activePlugins.has(id)) allowed[key] = value;
    }
    if (Object.keys(allowed).length > 0) out[id] = allowed;
  }
  return out;
}

function storedSettings(game: Game): Record<string, Record<string, Json>> {
  const steps = game.steps();
  for (let i = steps.length - 1; i >= 0; i--) {
    const hit = steps[i]!.changes.find((c) => c.plugin === "kernel" && c.key === "settings");
    if (hit) return hit.value as Record<string, Record<string, Json>>;
  }
  return {};
}

/** Reads only player-editable settings of active plugins on the current branch, never exposing world secrets. */
function activePlayerSettings(game: Game, activeIds: readonly string[], packs: Packs): Record<string, Record<string, Json>> | undefined {
  const stored = storedSettings(game);
  const out: Record<string, Record<string, Json>> = {};
  for (const id of activeIds) {
    const schema = packs.plugins.get(id)?.settings;
    if (!schema) continue;
    const playerKeys = Object.entries(schema.shape).filter(([, field]) => hasPlayerMeta(field as z.ZodType)).map(([k]) => k);
    if (playerKeys.length === 0) continue;
    const raw = Object.hasOwn(stored, id) ? stored[id]! : {}, parsed = schema.safeParse(raw);
    const source = (parsed.success ? parsed.data : raw) as Record<string, Json>;
    out[id] = Object.fromEntries(playerKeys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]!]));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function prepareNewGame(input: z.output<typeof newGame>, targetPacks: Packs) {
  const world = required(targetPacks.worlds, input.world);
  const extensions = input.extensions.map((extId) => required(targetPacks.worlds, extId).folder);
  const { start: loaded } = await loadWorld(world.folder, input.language, extensions, targetPacks);
  const start = applyGameplaySelection(loaded, targetPacks, { gameplay: input.gameplay, main: input.main, plugins: input.plugins });
  const activeIds = new Set([...start.plugins, ...start.with.flatMap((w) => w.on)]);
  const autoPersona = shouldAutoEnablePersona(input.settings["official.persona"], activeIds, targetPacks);
  if (autoPersona) activeIds.add("official.persona");
  const set = playerDefaultsFor(input.settings, activeIds, targetPacks);
  const on = autoPersona ? ["official.persona"] : [];
  return { ...start, with: on.length > 0 || Object.keys(set).length > 0 ? [...start.with, { on, add: {}, set }] : start.with };
}

/** Distinct story routes (branch tips plus the current position when rewound), active first. */
export function branchesOf(steps: readonly Step[]): Branch[] {
  const { resolved, realParent } = resolveParents(steps);
  const current = resolved.at(-1), hasChild = new Set(realParent);
  const tips = steps.filter((s) => !isNavigationStep(s) && (s.seq === current || !hasChild.has(s.seq)));
  return tips.map(({ seq, time }) => {
    let turn = 0, preview = "";
    for (let at: number | null = seq; at !== null; at = steps[at]!.parent) {
      const step = steps[at]!, said = saidIn(step);
      const story = step.shows.find(isStory);
      if (said || story) turn++;
      if (!preview) { const text = said ?? story?.block.text ?? ""; if (text) preview = text.replace(/\s+/g, " ").trim().slice(0, 60); }
    }
    return { seq, turn, time, preview, active: seq === current };
  }).sort((a, b) => (a.active === b.active ? b.time.localeCompare(a.time) : a.active ? -1 : 1));
}

/** Precomputes real parents, sibling groups, and latest descendants in O(N) for a full screen replay. */
export function indexVersions(steps: readonly Step[], render: (shown: Shown) => { type: string; text?: string }): (seq: number) => ReplyVersion[] | undefined {
  const { realParent } = resolveParents(steps);
  const newest = Int32Array.from(steps, (s) => s.seq);
  for (let i = steps.length - 1; i >= 0; i--) {
    const parent = realParent[i]!;
    if (parent !== null) newest[parent] = Math.max(newest[parent]!, newest[i]!);
  }
  const bySeq = new Map<number, ReplyVersion[]>();
  for (const [parent, siblings] of Map.groupBy(steps, (s) => realParent[s.seq])) {
    if (parent === null || siblings.length < 2) continue;
    const versions: ReplyVersion[] = [];
    for (const step of siblings) {
      const texts = step.shows.filter(isStory).map((s) => render(s))
        .flatMap((block) => block.type === "text" && block.text ? [block.text] : []);
      if (!texts.length) continue;
      const said = saidIn(step);
      versions.push({ seq: step.seq, target: newest[step.seq]!, ...(said !== undefined && { said }), texts });
    }
    if (versions.length > 1) for (const { seq } of versions) bySeq.set(seq, versions);
  }
  return (seq) => bySeq.get(seq);
}

/** Sibling reply versions sharing the same real parent as `seq`, oldest first; undefined unless >= 2 exist. */
export const versionsOf = (steps: readonly Step[], seq: number, render: (shown: Shown) => { type: string; text?: string }) => indexVersions(steps, render)(seq);

export type WebOptions =
  | {
      kernel: Kernel; assets?: AssetStore; debug?: DebugStore; providerPlugins?: ProviderPluginManager; hasModel: boolean; models?: Record<string, string>;
      modelsPath?: string; gamesPath?: string; packsDir?: string; uiDir?: string;
      reload?: () => Promise<{ kernel: Kernel; packs: Packs }>; cancelBackground?: () => Promise<unknown>;
      packs: Packs; password?: string; testFetch?: typeof fetch; packFetch?: typeof fetch; studioWriteMeta?: (target: string, content: string) => void;
      buildInfo?: BuildInfo; updateFetch?: typeof fetch; updateApiUrl?: string; updateEnv?: NodeJS.ProcessEnv; allowHttpCustomUpdate?: boolean; public?: undefined;
    }
  | {
      public: PublicVisitors; password?: string; testFetch?: typeof fetch; packFetch?: undefined; uiDir?: string;
      buildInfo?: BuildInfo; updateFetch?: undefined; updateApiUrl?: undefined; updateEnv?: undefined; allowHttpCustomUpdate?: undefined;
      kernel?: undefined; assets?: undefined; debug?: undefined; providerPlugins?: undefined; packs?: undefined; hasModel?: undefined;
      models?: undefined; modelsPath?: undefined; gamesPath?: undefined; packsDir?: undefined; reload?: undefined; cancelBackground?: undefined; studioWriteMeta?: undefined;
    };

/**
 * A client like the command line: it only calls contracts and passes on what the game reports.
 * Everybody plays the same games in private mode; in public mode each visitor gets an isolated in-memory kernel.
 */
/** Verifies built web-ui/dist contains index.html, an entry script, and every local /ui/* asset it references. */
export function assertBuiltUi(uiDir: string): void {
  const indexPath = join(uiDir, "index.html");
  if (!existsSync(indexPath)) throw new Error("Built UI missing; run pnpm --dir web-ui run build");
  const html = readFileSync(indexPath, "utf8");
  const refs = new Set([...html.matchAll(/(?:src|href)=["'](\/ui\/[^"'?#]+)["']/gi)].map((m) => m[1]!));
  if (!/<script\b[^>]*\bsrc=["'](\/ui\/[^"'?#]+\.js)["']/i.test(html)) throw new Error("Built UI missing; run pnpm --dir web-ui run build");
  for (const ref of refs) if (!UI_ASSET.test(ref) || !existsSync(join(uiDir, ref.slice(1)))) throw new Error(`Built UI missing; run pnpm --dir web-ui run build (${ref})`);
}

export function createWeb(options: WebOptions) {
  const uiDir = options.uiDir ?? defaultUiDir;
  const reactIndex = join(uiDir, "index.html");
  assertBuiltUi(uiDir);
  const visitors = options.public, assets = visitors ? undefined : options.assets, debugStore = visitors ? undefined : options.debug, providerPlugins = visitors ? undefined : options.providerPlugins;
  const { password, modelsPath, gamesPath, packsDir, reload, packFetch } = options;
  let kernel = options.kernel, packs = visitors ? visitors.packs : options.packs;
  const readers = new Map<ServerResponse, { id: string; game: Game }>(), openGames = new Map<string, Game>(), mediaJobs = new Map<AbortController, Promise<unknown>>();
  const canEditPermissions = !visitors && Boolean(gamesPath && gamesPath !== ":memory:" && reload);
  const canInstallPacks = !visitors && Boolean(canEditPermissions && packsDir);
const canAuthorWorlds = !visitors && Boolean(packsDir && gamesPath && gamesPath !== ":memory:" && reload);
  const getPackFetch = () => packFetch ?? resolveProxyFetch(modelsPath);
  const localDataDir = !visitors ? (gamesPath && gamesPath !== ":memory:" ? dirname(gamesPath) : modelsPath ? dirname(modelsPath) : undefined) : undefined;
  const buildInfo = options.buildInfo ?? resolveBuildInfo({ dataDir: localDataDir, env: options.updateEnv });
  const build = visitors ? { version: buildInfo.version, ...visitors.publicBuild } : buildInfo;
  const updateService = !visitors ? createUpdateService({ build, getFetch: () => options.updateFetch ?? getPackFetch() ?? fetch, dataDir: localDataDir, apiUrl: options.updateApiUrl, env: options.updateEnv, allowHttpCustom: options.allowHttpCustomUpdate }) : undefined;
  let closing = false, trustQueue: Promise<unknown> = Promise.resolve(), kernelGen = 0;
  let studioPromise: Promise<StudioManager> | undefined;
  const getStudio = () => {
    requireFeature(canAuthorWorlds, "Pack Studio is not enabled here");
    return (studioPromise ??= createStudioManager({ packsDir: packsDir!, gamesPath, modelsPath, providerPlugins, runCommit: runCommitWithReload, writeMeta: options.studioWriteMeta }));
  };
  const studioReaders = new Map<ServerResponse, string>();
  const saveStudioReq = z.strictObject({ expectedSeen: z.int().min(0).optional() }).default({});

  const denyPublic = (msg = "Disabled on a public server") => { if (visitors) throw fail("not_allowed", msg); };
  const requireFeature = (enabled: boolean, offMsg: string) => { if (visitors || !enabled) throw fail("not_allowed", visitors ? "Disabled on a public server" : offMsg); };
  const serializeTrust = <T>(fn: () => Promise<T>): Promise<T> => { const run = trustQueue.then(fn, fn); trustQueue = run.catch(() => {}); return run; };
  const settledState = async () => { await trustQueue; return { kernel: kernel!, packs, gen: kernelGen }; };
  const stopForPlugins = (ids: readonly string[]) => { for (const id of ids) for (const g of openGames.values()) if (g.plugins().some((p) => p.id === id && p.on)) g.stop(); };
  const refreshAfterTrust = async (revoked?: string | readonly string[]) => {
    const ids = !revoked ? [] : typeof revoked === "string" ? [revoked] : revoked;
    kernelGen += 1;
    if (ids.length) stopForPlugins(ids);
    const next = await reload!();
    kernel = next.kernel; packs = next.packs; kernelGen += 1;
    if (ids.length) stopForPlugins(ids);
    openGames.clear();
    for (const [reader] of [...readers]) reader.end();
  };
  const runCommitWithReload = <R>(commit: () => Promise<R> | R, afterCommit?: (committed: R) => Promise<void> | void) =>
    serializeTrust(async () => {
      const committed = await commit();
      let reloadError: string | undefined;
      const note = (error: unknown) => {
        const msg = safeProblem(toFailure(error).message) ?? toFailure(error).message;
        reloadError = reloadError ? `${reloadError}; ${msg}` : msg;
      };
      if (afterCommit) try { await afterCommit(committed); } catch (error) { note(error); }
      try { await refreshAfterTrust(); } catch (error) { note(error); }
      return reloadError !== undefined ? { committed, reloadFailed: true as const, reloadError } : { committed };
    });
  const captureReload = () => {
    let reloadFailed = false, reloadError: string | undefined;
    const wrap = <R>(fn: () => Promise<R> | R) =>
      runCommitWithReload(fn).then((r) => { reloadFailed = Boolean(r.reloadFailed); reloadError = r.reloadError; return r.committed; });
    return { wrap, tail: () => (reloadFailed ? { reloadFailed: true as const, reloadError } : {}) };
  };
  const openGame = async (name: string): Promise<{ game: Game; gen: number; packs: Packs }> => {
    const state = await settledState();
    try {
      const game = await state.kernel.open(name);
      if (state.gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again");
      openGames.set(name, game);
      return { game, gen: state.gen, packs: state.packs };
    } catch (error) {
      const failure = toFailure(error);
      if (failure.code === "not_found" && failure.message.startsWith("Plugin ")) throw fail("missing_pack", failure.message);
      throw error;
    }
  };
  const safeProblem = (text: string | undefined) => text?.replace(/\. Review the code first, then run:.*$/, "");
  const describeWorlds = (language: string) => {
    const all = [...packs.worlds.values()], choice = (w: typeof all[number]) => ({ ...describe(w, language), problem: safeProblem(missing(packs, w.plugins)) });
    return all.filter((w) => !w.extends).map((w) => {
      const boundTheme = packs.themes.get(w.theme ?? "default");
      const themeSettings = w.themeSettings && boundTheme?.settings ? validateThemeSettings(boundTheme.settings, w.themeSettings).valid : undefined;
      return {
        ...choice(w), cover: w.cover && `${w.id}/${w.cover}`,
        ...(w.cast?.length ? { cast: w.cast.map((m) => ({ name: pick(m.name, language) ?? m.name.en ?? "", image: `${w.id}/${m.image}` })) } : {}),
        theme: w.theme, style: w.style,
        ...(themeSettings && Object.keys(themeSettings).length > 0 ? { themeSettings } : {}),
        main: w.main!, plugins: w.plugins, languages: Object.keys(w.title),
        ...(canAuthorWorlds && isEditableWorldPack(w.folder, packsDir) ? { editable: true } : {}),
        extensions: all.filter((extension) => extension.extends === w.id).map(choice),
      };
    });
  };
  const describeThemes = (language: string) =>
    [...packs.themes.values()].map(({ id, folder, title, modes, settings }) => {
      const localized = localizeThemeSettings(settings, language);
      return {
        id,
        title: pick(title, language) ?? id,
        modes,
        ...(canAuthorWorlds && isEditableThemePack(folder, packsDir) ? { editable: true } : {}),
        ...(localized ? { settings: localized } : {}),
      };
    });
  const describePermissions = (language: string) =>
    inspectPermissions(packs, gamesPath, language).map((perm) => {
      const entry = packs.plugins.get(perm.id);
      return canAuthorWorlds && entry && isEditablePluginPack(entry.folder, packsDir) ? { ...perm, editable: true } : perm;
    });
  const localizePack = (record: ReturnType<typeof listInstalledPacks>[number], language: string) => {
    const title = (packs.worlds.get(record.slug)?.title && pick(packs.worlds.get(record.slug)!.title, language))
      ?? (packs.themes.get(record.slug)?.title && pick(packs.themes.get(record.slug)!.title, language))
      ?? (record.pluginId && packs.plugins.get(record.pluginId)?.title && pick(packs.plugins.get(record.pluginId)!.title, language))
      ?? record.title;
    return title === record.title ? record : { ...record, title };
  };
  const installedViews = (language: string) => listInstalledPacks(packsDir, gamesPath, false).map((r) => localizePack(r, language));
  const catalogViews = (language: string) => ({
    permissions: describePermissions(language), plugins: describePlugins(packs, language),
    worlds: describeWorlds(language), themes: describeThemes(language),
  });
  const packState = (language: string) => ({
    ok: true as const, installed: installedViews(language), sources: readTrustedSources(gamesPath, false), ...catalogViews(language),
  });
  const trackMediaJob = async <T>(response: ServerResponse, abortOnClose: boolean, run: (signal: AbortSignal, handoff: (done: Promise<unknown>) => void) => Promise<T>): Promise<T> => {
    const job = new AbortController();
    let finishJob!: () => void, handedOff = false;
    mediaJobs.set(job, new Promise<void>((r) => { finishJob = r; }));
    const onClose = () => { if (abortOnClose && !response.writableEnded) job.abort(); };
    response.on("close", onClose);
    try {
      if (closing) throw fail("unavailable", "Server is shutting down", { retryable: true });
      return await run(job.signal, (done) => { handedOff = true; void done.finally(() => { mediaJobs.delete(job); finishJob(); }); });
    } finally {
      response.off("close", onClose);
      if (!handedOff) { mediaJobs.delete(job); finishJob(); }
    }
  };

  function admit({ headers }: IncomingMessage): boolean {
    if (!password) return visitors ? true : /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(headers.host ?? "");
    const [, sent = ""] = /^Basic (.+)$/i.exec(headers.authorization ?? "") ?? [];
    const given = Buffer.from(sent, "base64").toString().replace(/^[^:]*:/, ""); // Any user name will do.
    const a = Buffer.from(given), b = Buffer.from(password);
    return timingSafeEqual(a.length === b.length ? a : b, b) && a.length === b.length;
  }

  async function start(language: string, activeKernel?: Kernel, activeSession?: VisitorSession): Promise<Start> {
    let modelConfig: Start["modelConfig"] = { providers: [], text: visitors ? {} : (options.models ?? {}) }, modelConfigError: string | undefined;
    if (!visitors && modelsPath) {
      try { modelConfig = describeModels(modelsPath, providerPlugins, language); }
      catch (error) { modelConfig = { providers: [], text: {} }; modelConfigError = error instanceof Error ? error.message : "Models config file is invalid"; }
    }
    const providerPluginViews = !visitors && providerPlugins ? await providerPlugins.listViews(language) : undefined;
    const visitorModel = activeSession?.getModelView();
    const publicModels = visitors?.modelPolicy ? { ...visitors.modelPolicy, rev: activeSession?.getModelRev() ?? visitors.poolEpoch, ...(visitorModel ? { active: visitorModel } : {}) } : undefined;
    const hasModel = visitors ? Boolean(visitorModel) : modelConfigError ? false : modelsPath ? Boolean(modelConfig.text.default) : Boolean(options.hasModel);
    const games = activeKernel
      ? (await activeKernel.list()).map(({ game, time, origin, title }) => {
          const parsed = originSchema.safeParse(origin).data;
          return { id: game, time, world: parsed?.world ?? null, ...(title ? { title } : {}), ...(parsed?.forkedFrom ? { forkedFrom: parsed.forkedFrom } : {}) };
        })
      : [];
    const defaultSources = [...DEFAULT_TRUSTED_SOURCES];
    return {
      texts: Object.fromEntries(webTextKeys.map((key) => [key, translate(texts, language, key, { names: "{names}", count: "{count}", slot: "{slot}" })!])),
      languages: Object.keys(texts), themes: describeThemes(language), plugins: describePlugins(packs, language),
      gameplayPacks: describeGameplayPacks(packs, texts, language),
      permissions: visitors ? [] : describePermissions(language), canEditPermissions,
      installedPacks: visitors ? [] : installedViews(language),
      trustedSources: visitors ? { defaults: defaultSources, custom: [], all: defaultSources } : readTrustedSources(gamesPath, false), canInstallPacks,
      ...(canAuthorWorlds ? { canAuthorWorlds: true, studioSessions: await (await getStudio()).listSessions() } : {}),
      worlds: describeWorlds(language), games, hasModel,
      hasSpeech: !visitors && !modelConfigError && Boolean(modelConfig.text.speech) && Boolean(assets) && Boolean(modelsPath),
      hasTranscribe: !visitors && !modelConfigError && Boolean(modelConfig.text.transcribe) && Boolean(modelsPath),
      hasImage: !visitors && !modelConfigError && Boolean(modelConfig.text.image) && Boolean(assets) && Boolean(modelsPath),
      models: modelConfig.text, modelConfig, ...(modelConfigError ? { modelConfigError } : {}),
      ...(providerPluginViews ? { providerPlugins: providerPluginViews } : {}),
      network: !visitors && modelsPath ? describeNetwork(modelsPath) : describeNetwork(undefined, {}),
      canEditModels: !visitors && Boolean(modelsPath), sharedModels: !visitors && Boolean(password),
      ...(debugStore ? { canDebug: true } : {}), build, ...(!visitors ? { canCheckUpdates: true } : {}), ...(visitors ? { publicMode: true, publicBuild: visitors.publicBuild } : {}), ...(publicModels ? { publicModels } : {}),
    };
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = URL.parse(request.url ?? "/", "http://localhost");
    if (!url) throw fail("invalid_input", "Bad address");
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/healthz") {
      response.writeHead(closing ? 503 : 200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(request.method === "HEAD" ? undefined : JSON.stringify(closing ? { ok: false } : { ok: true, mode: visitors ? "public" : "private" }));
      return;
    }
    if (closing) throw fail("unavailable", "Server is shutting down", { retryable: true });
    if (!admit(request)) { response.writeHead(password ? 401 : 403, password ? { "www-authenticate": 'Basic realm="Covel", charset="UTF-8"' } : {}).end(); return; }
    const language = canonicalLanguage(url.searchParams.get("language") ?? "en");
    if (request.method === "GET") {
      if (url.pathname === "/") return sendReactHtml(response, reactIndex);
      if (UI_ASSET.test(url.pathname)) return sendFile(response, join(uiDir, url.pathname.slice(1)), "public, max-age=31536000, immutable");
      if (url.pathname === "/icon.png") return sendFile(response, iconFile);
    }
    const [area, id, action, ...rest] = url.pathname.split("/").slice(1);
    if (wantsHtmlDocument(request) && !isKnownGetRoute(area, id, action, rest)) return sendReactHtml(response, reactIndex, 404);
    if (!["same-origin", "none", undefined].includes(request.headers["sec-fetch-site"] as string | undefined)) throw fail("not_allowed", "Not from another website");

    if (rest.length > 0 && !(area === "worlds" && id === "editor" && rest.length === 1) && !(area === "provider-plugins" && id && action === "auth" && rest.length === 1)) throw fail("not_found", "No such address");
    if (request.method === "GET" && (area === "themes" || area === "worlds") && id && action && ASSET.test(action)) {
      const { folder } = area === "themes" ? required(packs.themes, id) : required(packs.worlds, id);
      try { return sendFile(response, packFile(folder, action)); } catch { throw fail("not_found", "No such file"); }
    }

    let session: VisitorSession | undefined;
    try {
      const acceptReply = visitors?.checkRequest(request);
      if (request.method === "POST" && url.pathname === "/models/relay" && visitors?.relay) {
        if (!acceptReply) return sendJson(response, { ok: false });
        const part = await body(request, relayReply, 512 * 1024).catch(async (error) => { await acceptReply(undefined); throw error; });
        return sendJson(response, { ok: await acceptReply(part) });
      }
      if (request.method === "GET" && url.pathname === "/models/relay-worker.js" && visitors?.relay) {
        const target = localModelBase(url.searchParams.get("origin") ?? "");
        if (!target) throw fail("not_allowed", "Invalid local model origin");
        const script = await readFile(join(import.meta.dirname, "relay-worker.js"));
        response.writeHead(200, {
          "content-type": "text/javascript", "cache-control": "no-store", "x-content-type-options": "nosniff",
          "content-security-policy": `default-src 'none'; connect-src ${target.origin}; frame-ancestors 'none'`,
        }).end(script);
        return;
      }
      if (request.method === "GET") {
        if (area === "start" && id === undefined) {
          if (visitors) session = visitors.lookup(request);
          return sendJson(response, await start(language, visitors ? session?.kernel : kernel, session));
        }
        if (area === "packs" && id === undefined) { denyPublic(); return sendJson(response, { installed: installedViews(language), sources: readTrustedSources(gamesPath, false), canInstallPacks }); }
        if (area === "network" && id === undefined) { denyPublic(); return sendJson(response, modelsPath ? describeNetwork(modelsPath) : describeNetwork(undefined, {})); }
        if (area === "permissions" && id === undefined) { denyPublic(); return sendJson(response, { permissions: describePermissions(language), canEditPermissions }); }
        if (area === "provider-plugins" && id === undefined) { denyPublic(); return sendJson(response, { providerPlugins: providerPlugins ? await providerPlugins.listViews(language) : [] }); }
        if (area === "update" && id === undefined) { denyPublic(); return sendJson(response, url.searchParams.has("notes") ? await updateService!.notes(language) : await updateService!.getStatus()); }
        if (area === "studio" && id && action === "theme-preview") {
          const mgr = await getStudio();
          const nonce = randomBytes(16).toString("base64url");
          const rawMode = url.searchParams.get("mode");
          const mode = rawMode === "dark" || rawMode === "light" ? rawMode : undefined;
          const safeMode = url.searchParams.get("safe") === "1" || url.searchParams.get("safe") === "true";
          const rawSettings = url.searchParams.get("s");
          let settings: Record<string, ThemeSettingValue> | undefined;
          if (rawSettings && rawSettings.length <= 4096) {
            try {
              const parsed = JSON.parse(rawSettings);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                settings = Object.fromEntries(
                  Object.entries(parsed).filter(([, v]) => typeof v === "boolean" || typeof v === "number" || typeof v === "string"),
                ) as Record<string, ThemeSettingValue>;
              }
            } catch {}
          }
          const theme = url.searchParams.get("theme")?.trim() || undefined;
          const html = await mgr.renderThemePreview(decode(id), { nonce, mode, safeMode, settings, language, theme });
          response.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
            "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
          }).end(html);
          return;
        }
        if (area === "worlds" && id === "editor" && action && rest.length === 0) {
          requireFeature(canAuthorWorlds, "World editor is not enabled here");
          return sendJson(response, await readWorldEditorState(packsDir!, decode(action), language, gamesPath));
        }
        if (area === "debug" && id === undefined) {
          denyPublic();
          if (!debugStore) throw fail("unavailable", "Debug log is not enabled");
          let cfg, proxyScrub: ((text: string) => string) | undefined;
          const secrets = new Set<string>();
          try { cfg = readModelsConfig(modelsPath); } catch {}
          if (modelsPath) {
            try { for (const s of Object.values(readSavedKeys(modelsPath))) if (s.key) secrets.add(s.key); } catch {}
            if (cfg) for (const p of Object.values(cfg.providers)) if (p.key && process.env[p.key]) secrets.add(process.env[p.key]!);
            try { proxyScrub = createProxyScrubber(modelsPath); } catch {}
          }
          const secretList = [...secrets];
          const scrub = (text: string) => {
            const s = secretList.reduce((acc, k) => scrubKey(acc, k), text);
            const p = proxyScrub ? proxyScrub(s) : s;
            return providerPlugins ? providerPlugins.scrub(p) : p;
          };
          const summaryOnly = url.searchParams.get("summary") === "1";
          return sendJson(response, debugStore.report({ game: url.searchParams.get("game")?.trim() || undefined, costOf: cfg ? (m, u) => estimateCost(cfg, m, u) : undefined, includeDetail: !summaryOnly, summaryOnly, scrub }));
        }
        if (area === "games" && id && action === "save") {
          const name = decode(id), active = visitors ? (session = visitors.require(request)).kernel : kernel!;
          const saved = await save(active, name);
          const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16));
          response.setHeader("content-disposition", `attachment; filename*=UTF-8''${encoded}.json`);
          return sendJson(response, saved);
        }
        if (area === "assets") {
          if (id === undefined) {
            const kind = url.searchParams.get("kind"), status = url.searchParams.get("status");
            return sendJson(response, assets ? assets.list({
              gameId: url.searchParams.get("game") ?? undefined,
              kind: kind === "image" || kind === "audio" ? kind : undefined,
              status: status === "pending" || status === "ready" || status === "failed" ? status : undefined,
            }) : { items: [], totalBytes: 0, maxTotalBytes: 0 });
          }
          if (!assets) throw fail("not_found", "Assets are not enabled");
          const assetId = decode(id), info = assets.info(assetId);
          if (!info) throw fail("not_found", "No such asset");
          if (action === "info") return sendJson(response, info);
          if (action !== undefined) throw fail("not_found", "No such address");
          if (info.status === "pending") return sendJson(response, info, 202);
          if (info.status === "failed") return sendJson(response, { ok: false, error: { code: "unavailable", message: info.reason ?? "Asset failed", retryable: false } }, 409);
          const blob = assets.read(assetId);
          if (!blob) throw fail("not_found", "No such asset");
          response.writeHead(200, {
            "content-type": blob.info.mime!, "content-length": String(blob.bytes.length),
            "x-content-type-options": "nosniff", "content-disposition": "inline",
            "content-security-policy": "default-src 'none'", "cache-control": "private, max-age=3600",
          }).end(blob.bytes);
          return;
        }
      }
      if (request.method === "POST" && area === "assets" && id === "upload" && action === undefined) {
        denyPublic();
        if (!assets) throw fail("unavailable", "Assets are not enabled");
        const rawType = mediaType(request);
        if (rawType && !["image/png", "image/jpeg", "image/webp", "application/octet-stream"].includes(rawType))
          throw fail("invalid_input", "Only PNG, JPEG or WebP images may be uploaded");
        const bytes = await rawBody(request, MAX_IMAGE_BYTES);
        return sendJson(response, assets.put({
          kind: "image", mime: rawType && rawType !== "application/octet-stream" ? rawType : undefined, data: bytes,
          label: url.searchParams.get("label")?.trim().slice(0, 120) || undefined, gameId: url.searchParams.get("game")?.trim().slice(0, 120) || undefined,
        }));
      }
      if (request.method === "DELETE" && area === "assets" && id && action === undefined) {
        denyPublic();
        if (!assets) throw fail("unavailable", "Assets are not enabled");
        assets.delete(decode(id));
        return sendJson(response, null);
      }
      if (request.method === "POST" && area === "provider-plugins" && id) {
        denyPublic();
        if (!providerPlugins) throw fail("unavailable", "Provider plugins are not enabled here");
        const pluginId = decode(id);
        if (action === "auth" && rest.length === 1) {
          const step = rest[0];
          if (step === "start") return sendJson(response, await providerPlugins.startAuth(pluginId, await body(request, providerAuthStartSchema), language));
          if (step === "complete") {
            const res = await providerPlugins.completeAuth(pluginId, await body(request, providerAuthCompleteSchema));
            return sendJson(response, { ...res, providerPlugins: await providerPlugins.listViews(language) });
          }
          if (step === "poll") {
            const res = await providerPlugins.pollAuth(pluginId, await body(request, providerAuthPollSchema));
            return sendJson(response, res.status === "authorized" ? { ...res, providerPlugins: await providerPlugins.listViews(language) } : res);
          }
        }
        if (action === "accounts" && rest.length === 0) {
          const res = await providerPlugins.manageAccount(pluginId, await body(request, providerAccountActionSchema));
          return sendJson(response, { ...res, providerPlugins: await providerPlugins.listViews(language) });
        }
        throw fail("not_found", "No such address");
      }
      if (request.method === "POST" && (url.pathname === "/models" || url.pathname === "/models/test" || url.pathname === "/models/discover")) {
        if (visitors) {
          if (!visitors.modelPolicy) throw fail("not_allowed", "Disabled on a public server");
          const raw = await body(request, z.unknown());
          session = visitors.lookup(request);
          if (url.pathname !== "/models") {
            if (response.destroyed) return;
            const result = await trackMediaJob(response, true, (signal) => visitors.probeVisitorModel(raw, url.pathname === "/models/discover", session, signal));
            if (!response.destroyed && !response.writableEnded) sendJson(response, result);
            return;
          }
          const parsed = visitors.parseVisitorModel(raw, session);
          if (!parsed) { session?.setModel(undefined); return sendJson(response, { ok: true, publicModels: { ...visitors.modelPolicy, rev: session?.getModelRev() ?? visitors.poolEpoch }, hasModel: false }); }
          if (!session) session = visitors.acquire(request, response);
          session.setModel(parsed);
          const active = session.getModelView();
          return sendJson(response, { ok: true, publicModels: { ...visitors.modelPolicy, rev: session.getModelRev(), ...(active ? { active } : {}) }, hasModel: Boolean(active) });
        }
        if (url.pathname === "/models") {
          if (!modelsPath) throw fail("not_allowed", "Models file is not configured");
          const modelConfig = saveModels(modelsPath, await body(request, saveModelsSchema), providerPlugins);
          return sendJson(response, {
            ok: true, modelConfig,
            hasSpeech: Boolean(modelConfig.text.speech) && Boolean(assets),
            hasTranscribe: Boolean(modelConfig.text.transcribe),
            hasImage: Boolean(modelConfig.text.image) && Boolean(assets),
          });
        }
        if (url.pathname === "/models/discover") {
          if (!modelsPath) throw fail("not_allowed", "Models file is not configured");
          const input = await body(request, discoverModelsSchema);
          return sendJson(response, await trackMediaJob(response, true, (signal) => discoverModels(modelsPath, input, { fetch: options.testFetch, signal, providerPlugins })));
        }
        return sendJson(response, await testModelConnection(modelsPath, await body(request, testModelSchema), { fetch: options.testFetch, providerPlugins }));
      }
      if (request.method === "POST" && url.pathname === "/network") {
        denyPublic();
        if (!modelsPath) throw fail("not_allowed", "Network settings cannot be saved here");
        return sendJson(response, { ok: true, network: saveNetwork(modelsPath, await body(request, saveNetworkSchema)) });
      }
      if (request.method === "POST" && url.pathname === "/update") {
        denyPublic();
        const input = await body(request, updateActionSchema);
        const res = await updateService!.runAction(input);
        return sendJson(response, res.body, res.status);
      }
      if (request.method === "POST" && area === "debug" && (id === "retention" || id === "clear") && action === undefined) {
        denyPublic();
        if (!debugStore) throw fail("unavailable", "Debug log is not enabled");
        if (id === "retention") return sendJson(response, { ok: true, retention: debugStore.setRetention(await body(request, debugRetentionSchema)) });
        debugStore.clear((await body(request, debugClearSchema)).game);
        return sendJson(response, { ok: true });
      }
      if (request.method === "POST" && url.pathname === "/transcribe") {
        denyPublic();
        if (!modelsPath) throw fail("unavailable", "Models file is not configured");
        const audioBytes = await rawBody(request, MAX_TRANSCRIBE_BYTES);
        const mime = mediaType(request) || undefined;
        const query = {
          ...(url.searchParams.get("language") ? { language: url.searchParams.get("language")! } : {}),
          ...(url.searchParams.get("prompt") ? { prompt: url.searchParams.get("prompt")! } : {}),
          ...(url.searchParams.get("purpose") ? { purpose: url.searchParams.get("purpose")! } : {}),
        };
        const res = await trackMediaJob(response, true, (signal) => transcribeAudioAsset(modelsPath, audioBytes, query, { mime, fetch: options.testFetch, signal, providerPlugins }));
        return sendJson(response, { ok: true, text: res.text, model: res.model, ...(res.language ? { language: res.language } : {}) });
      }
      if (request.method === "POST" && (url.pathname === "/speech" || url.pathname === "/image")) {
        denyPublic();
        if (!assets) throw fail("unavailable", "Assets are not enabled");
        if (!modelsPath) throw fail("unavailable", "Models file is not configured");
        if (url.pathname === "/speech") {
          const input = await body(request, speakSchema);
          const res = await trackMediaJob(response, true, (signal) => generateSpeechAsset(modelsPath, input, { assets, fetch: options.testFetch, signal, providerPlugins }));
          return sendJson(response, { ok: true, asset: res.asset, mime: res.mime, model: res.model });
        }
        const input = await body(request, imageRequestSchema);
        const res = await trackMediaJob(response, !input.async, async (signal, handoff) => {
          const out = await generateImageAsset(modelsPath, input, { assets, fetch: options.testFetch, signal, providerPlugins });
          if (out.done) handoff(out.done);
          return out;
        });
        return sendJson(response, { ok: true, asset: res.asset, pending: res.pending, ...(res.mime ? { mime: res.mime } : {}), model: res.model }, res.pending ? 202 : 200);
      }
      if (request.method === "POST" && (url.pathname === "/permissions/grant" || url.pathname === "/permissions/revoke")) {
        requireFeature(canEditPermissions, "Permissions cannot be changed here");
        const isGrant = url.pathname === "/permissions/grant";
        const payload = isGrant ? await body(request, grantPermissionSchema) : await body(request, revokePermissionSchema);
        return sendJson(response, await serializeTrust(async () => {
          if (isGrant) { grantPermission(packs, gamesPath!, payload as z.output<typeof grantPermissionSchema>); await refreshAfterTrust(); }
          else { const id = (payload as z.output<typeof revokePermissionSchema>).id; revokePermission(packs, gamesPath!, id); await refreshAfterTrust(id); }
          return { ok: true, permissions: inspectPermissions(packs, gamesPath, language), plugins: describePlugins(packs, language), worlds: describeWorlds(language) };
        }));
      }
      if (request.method === "POST" && area === "worlds" && id === "editor" && action && (rest[0] === "check" || rest[0] === "save")) {
        requireFeature(canAuthorWorlds, "World editor is not enabled here");
        const slug = decode(action);
        if (rest[0] === "check") return sendJson(response, await checkWorldEditorData(packsDir!, slug, await body(request, editorSubmitSchema, AUTHOR_BODY_BYTES, "pack_too_large"), gamesPath));
        const { wrap, tail } = captureReload();
        const saved = await saveWorldEditorData(packsDir!, slug, await body(request, editorSaveSchema, AUTHOR_BODY_BYTES, "pack_too_large"), { gamesFile: gamesPath, commitWrap: wrap });
        return sendJson(response, { ok: true, id: saved.id, files: saved.files, version: saved.version, ...tail(), worlds: describeWorlds(language) });
      }
      if (request.method === "POST" && area === "worlds" && id && id !== "editor" && id !== "author" && action === "remove" && rest.length === 0) {
        requireFeature(canAuthorWorlds, "World authoring is not enabled here");
        await body(request, z.null());
        const slug = decode(id);
        const removed = await runCommitWithReload(() => removeEditableWorldPack(packsDir!, slug, { gamesFile: gamesPath }));
        return sendJson(response, {
          ok: true, id: removed.committed.id,
          ...(removed.reloadFailed ? { reloadFailed: true, reloadError: removed.reloadError } : {}),
          worlds: describeWorlds(language),
        });
      }
      if (request.method === "POST" && area === "packs") {
        requireFeature(canInstallPacks, "Pack installation is not available here");
        const commitPack = (prepared: Parameters<typeof commitPreparedPack>[0], revokeAll: boolean) =>
          serializeTrust(async () => {
            const { record, affectedPluginIds } = commitPreparedPack(prepared, { packsDir: packsDir!, gamesPath: gamesPath! });
            await refreshAfterTrust(revokeAll ? affectedPluginIds : undefined);
            return { ...packState(language), pack: localizePack(record, language) };
          });
        if (id === "catalog" && action === undefined) return sendJson(response, { entries: await fetchCatalog((await body(request, packCatalogSchema)).url, gamesPath, { fetch: getPackFetch() }) });
        if (id === "sources" && action === undefined) {
          const { action: op, source } = await body(request, packSourceSchema);
          return sendJson(response, await serializeTrust(async () => ({ ok: true, sources: op === "add" ? addTrustedSource(gamesPath!, source) : removeTrustedSource(gamesPath!, source) })));
        }
        if (id === "install" && action === "zip") {
          if (!["application/zip", "application/octet-stream", "application/x-zip-compressed"].includes(mediaType(request))) throw fail("invalid_input", "Send a ZIP file");
          const zipBytes = await rawBody(request, ZIP_LIMITS.maxArchiveBytes, "pack_too_large");
          const prepared = prepareZipPack({
            zipBytes, slug: url.searchParams.get("slug") || undefined, name: url.searchParams.get("name") || undefined,
            subpath: url.searchParams.get("subpath") || undefined, replace: url.searchParams.get("replace") === "1",
          });
          return sendJson(response, await commitPack(prepared, Boolean(prepared.replace)));
        }
        if (id === "install" && action === undefined) {
          const input = await body(request, packInstallSchema);
          const prepared = input.kind === "github"
            ? await downloadGitHubPack({ ...input, gamesPath: gamesPath!, fetch: getPackFetch() })
            : await downloadCatalogPack({ ...input, gamesPath: gamesPath!, fetch: getPackFetch() });
          return sendJson(response, await commitPack(prepared, Boolean(input.replace)));
        }
        if (id === "update" && action === undefined) {
          const prepared = await prepareUpdatePack({ ...(await body(request, packUpdateSchema)), packsDir: packsDir!, gamesPath: gamesPath!, fetch: getPackFetch() });
          return sendJson(response, await commitPack(prepared, true));
        }
        if (id === "remove" && action === undefined) {
          const { slug } = await body(request, packRemoveSchema);
          return sendJson(response, await serializeTrust(async () => {
            const { removedPluginIds } = removeInstalledPack({ slug, packsDir: packsDir!, gamesPath: gamesPath! });
            await refreshAfterTrust(removedPluginIds);
            return packState(language);
          }));
        }
      }
      if (request.method === "POST" && area === "worlds" && id === "author" && action === "parse-book" && rest.length === 0) {
        requireFeature(canAuthorWorlds, "World authoring is not enabled here");
        if (!["application/octet-stream", "application/epub+zip"].includes(mediaType(request))) throw fail("invalid_input", "Send a book file");
        const name = url.searchParams.get("name")?.trim();
        if (!name) throw fail("invalid_input", "Missing book filename");
        const rawChapters = url.searchParams.get("chapters");
        const maxChapters = rawChapters === null || rawChapters === "" ? undefined : /^\d+$/.test(rawChapters) ? Number(rawChapters) : Number.NaN;
        const bookBytes = await rawBody(request, MAX_BOOK_BYTES, "pack_too_large");
        return sendJson(response, { ok: true, book: parseBook(bookBytes, name, { maxChapters }) });
      }
      if (request.method === "POST" && area === "worlds" && id === "author" && action && ["create", "revise", "translate"].includes(action)) {
        requireFeature(canAuthorWorlds, "World authoring is not enabled here");
        const { wrap, tail } = captureReload();
        const base = { packsDir: packsDir!, modelsPath, gamesFile: gamesPath, providerPlugins, commitWrap: wrap };
        const out = action === "create" ? await authorCreateWorld({ ...base, ...(await body(request, authorCreateReq, AUTHOR_BODY_BYTES, "pack_too_large")) })
          : action === "revise" ? await authorReviseWorld({ ...base, ...(await body(request, authorReviseReq)) })
            : await authorTranslateWorld({ ...base, ...(await body(request, authorTranslateReq)) });
        return sendJson(response, { ok: true, id: out.id, title: out.title, files: out.files, ...tail(), worlds: describeWorlds(language) });
      }
      if (request.method === "POST" && url.pathname === "/restore") {
        const saved = await body(request, z.unknown(), visitors ? visitors.maxRestoreBytes : 16_000_000);
        if (visitors) {
          session = visitors.acquire(request, response);
          try {
            return sendJson(response, await session.runMutation(async () => {
              visitors.guardRestore(session!, saved);
              return { id: (await restore(session!.kernel, packs, saved)).id };
            }));
          } catch (error) { session.rollbackNew(response); throw error; }
        }
        const state = await settledState();
        const game = await restore(state.kernel, state.packs, saved);
        if (state.gen !== kernelGen) { await state.kernel.remove(game.id).catch(() => {}); throw fail("conflict", "Plugin permissions changed; try again"); }
        openGames.set(game.id, game);
        return sendJson(response, { id: game.id });
      }
      if (request.method === "POST" && area === "games") {
        if (id === undefined) {
          const input = await body(request, newGame);
          if (visitors) {
            const spec = await prepareNewGame(input, packs);
            session = visitors.acquire(request, response);
            try {
              const game = await session.runMutation(async () =>
                session!.kernel.create({ id: await freshId(session!.kernel, input.world), ...spec }),
              );
              return sendJson(response, { id: game.id });
            } catch (error) { session.rollbackNew(response); throw error; }
          }
          const state = await settledState(), spec = await prepareNewGame(input, state.packs);
          await trustQueue;
          if (state.gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again");
          const game = await state.kernel.create({ id: await freshId(state.kernel, input.world), ...spec });
          if (state.gen !== kernelGen) { game.stop(); throw fail("conflict", "Plugin permissions changed; try again"); }
          openGames.set(game.id, game);
          return sendJson(response, { id: game.id });
        }
        const name = decode(id);
        if (action === "rename") {
          const { title } = await body(request, renameGame);
          const active = visitors ? (session = visitors.require(request)).kernel : (await settledState()).kernel;
          await active.rename(name, title);
          return sendJson(response, null);
        }
        if (action === "fork") {
          const input = await body(request, forkGameReq);
          const reply = ({ id: fid, world, title, forkedFrom }: Awaited<ReturnType<typeof forkGame>>) => ({ id: fid, world, title, forkedFrom });
          if (visitors) {
            session = visitors.require(request);
            return sendJson(response, await session.runMutation(async () => {
              if (!session!.storage.has(name)) throw fail("not_found", `No game ${name}`);
              return reply(await forkGame(session!.kernel, packs, name, { ...input, beforeRestore: (saved) => visitors.guardRestore(session!, saved) }));
            }), 201);
          }
          const state = await settledState(), forked = await forkGame(state.kernel, state.packs, name, { ...input, assets });
          if (state.gen !== kernelGen) {
            await state.kernel.remove(forked.id).catch(() => {});
            for (const assetId of forked.clonedAssets) try { assets?.delete(assetId); } catch {}
            throw fail("conflict", "Plugin permissions changed; try again");
          }
          openGames.set(forked.id, forked.game);
          return sendJson(response, reply(forked), 201);
        }
        if (action === "remove") {
          await body(request, z.null());
          if (visitors) {
            session = visitors.require(request);
            if (!session.storage.has(name)) throw fail("not_found", `No game ${name}`);
            await session.kernel.remove(name);
            for (const [reader, game] of session.readers) if (game === name) reader.end(streamEvent({ type: "removed" }));
            return sendJson(response, null);
          }
          await (await settledState()).kernel.remove(name);
          openGames.delete(name);
          for (const [reader, open] of readers) if (open.id === name) reader.end(streamEvent({ type: "removed" }));
          return sendJson(response, null);
        }
        if (action === "events") {
          await body(request, z.null());
          if (visitors) {
            const existing = visitors.lookup(request);
            if (!existing) {
              if (visitors.wasIdleEvicted(request)) { response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" }).end(streamEvent({ type: "idle" })); return; }
              throw fail("not_found", "No such game");
            }
            session = existing;
            visitors.guardStream(session);
            const game = await session.kernel.open(name);
            if (response.destroyed) return;
            if (closing || !server.listening || !session.isActive()) throw fail("unavailable", "Server is shutting down", { retryable: true });
            visitors.guardStream(session); // Re-check synchronously after await to prevent concurrent stream TOCTOU.
            session.readers.set(response, name);
            response.on("close", () => session!.readers.delete(response));
            return follow(game, language, response, packs);
          }
          const { game, gen, packs: snapPacks } = await openGame(name);
          if (response.destroyed) return;
          if (closing || !server.listening) throw fail("unavailable", "Server is shutting down", { retryable: true });
          if (gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again");
          readers.set(response, { id: name, game });
          response.on("close", () => readers.delete(response));
          return follow(game, language, response, snapPacks);
        }
        if (action === "call") {
          const { name: method, input, request: requestId, seen } = await body(request, playerCall);
          const { game, gen, packs: snapPacks } = visitors ? { game: await (session = visitors.require(request)).kernel.open(name), gen: kernelGen, packs } : await openGame(name);
          let payload = input as Json, targetSeen = seen;
          if (method === "kernel@1/change" && input && typeof input === "object" && "extension" in input) {
            const { extension } = input;
            if (typeof extension !== "string") throw fail("invalid_input", "Expected an extension id");
            const { world, extensions } = installed(game), pack = required(snapPacks.worlds, extension);
            if (!world || pack.extends !== world) throw fail("invalid_input", "Wrong world");
            const head = game.steps().at(-1)!;
            if (extensions.includes(extension) && (seen ?? head.seq) === head.seq && head.call.request !== requestId) throw fail("conflict", "Already installed");
            payload = { extension, ...(await loadExtension(pack.folder, initial(game, "language"), world)) };
            targetSeen = seen ?? head.seq;
          }
          if (method === "kernel@1/change" && payload && typeof payload === "object" && !Array.isArray(payload)) {
            const nextOn = new Set(game.plugins().filter((p) => p.on).map((p) => p.id));
            if (Array.isArray(payload.off)) for (const id of payload.off) if (typeof id === "string") nextOn.delete(id);
            if (Array.isArray(payload.on) && payload.on.length) {
              // Concurrent enables must still target the set we checked when their turn arrives.
              targetSeen ??= game.steps().at(-1)!.seq;
              for (const id of payload.on) if (typeof id === "string") nextOn.add(id);
            }
            const conflict = pluginSetConflict(nextOn, snapPacks);
            if (conflict) throw fail("invalid_input", conflict);
            if (nextOn.has("official.sheet") && (nextOn.has("official.scene") || nextOn.has("official.time"))) {
              const curVals = storedSettings(game)["official.sheet"]?.values;
              const addVals = (payload.add as Record<string, Record<string, unknown>> | undefined)?.["official.sheet"]?.values;
              const reserved = new Set<string>([
                ...(nextOn.has("official.scene") ? ["place", "mood"] : []),
                ...(nextOn.has("official.time") ? ["day", "part", "days", "elapsed", "weekday", "month", "year"] : []),
              ]);
              const clash = [...(Array.isArray(curVals) ? curVals : []), ...(Array.isArray(addVals) ? addVals : [])]
                .find((v) => v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" && reserved.has((v as { id: string }).id));
              if (clash) throw fail("conflict", `Several plugins provide value ${(clash as { id: string }).id}`);
            }
          }
          if (!visitors) { await trustQueue; if (gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again"); }
          return sendJson(response, await callPlayer(game, method, payload, requestId, targetSeen));
        }
        if (action === "stop") {
          const requestId = await body(request, z.string().min(1).max(128).nullable());
          const game = visitors ? await (session = visitors.require(request)).kernel.open(name) : (await openGame(name)).game;
          game.stop(requestId ?? undefined);
          return sendJson(response, null);
        }
      }
      if (request.method === "POST" && area === "studio") {
        const mgr = await getStudio();
        if (id === undefined) {
          const input = await body(request, createStudioReqSchema, AUTHOR_BODY_BYTES, "pack_too_large");
          return sendJson(response, await mgr.createSession({ ...input, language: input.language ?? input.book?.language ?? language }), 201);
        }
        const sid = decode(id);
        if (action === "events") {
          await body(request, z.null());
          const game = await mgr.openSession(sid);
          if (response.destroyed) return;
          if (closing || !server.listening) throw fail("unavailable", "Server is shutting down", { retryable: true });
          studioReaders.set(response, sid);
          response.on("close", () => studioReaders.delete(response));
          return follow(game, language, response, packs, true);
        }
        if (action === "call") {
          const { name: method, input, request: requestId, seen } = await body(request, playerCall, STUDIO_CALL_BODY_BYTES, "pack_too_large");
          const game = await mgr.openSession(sid);
          return sendJson(response, await callPlayer(game, method, input as Json, requestId, seen));
        }
        if (action === "stop") {
          await body(request, z.null());
          (await mgr.openSession(sid)).stop();
          return sendJson(response, null);
        }
        if (action === "save") {
          const { expectedSeen } = await body(request, saveStudioReq);
          const saved = await mgr.saveSession(sid, { expectedSeen, language });
          return sendJson(response, {
            ok: true, id: saved.id, kind: saved.kind, title: saved.title, files: saved.files,
            ...(saved.reloadFailed ? { reloadFailed: true, reloadError: saved.reloadError } : {}),
            ...(saved.kind === "plugin" ? { pluginId: saved.pluginId, digest: saved.digest, uses: saved.uses, needsConsent: true } : {}),
            ...catalogViews(language),
          });
        }
        if (action === "reload") {
          await body(request, z.null());
          await mgr.syncSession(sid);
          return sendJson(response, await serializeTrust(async () => { await refreshAfterTrust(); return { ok: true, ...catalogViews(language) }; }));
        }
        if (action === "remove") {
          await body(request, z.null());
          await mgr.removeSession(sid);
          for (const [reader, rid] of studioReaders) if (rid === sid) reader.end(streamEvent({ type: "removed" }));
          return sendJson(response, null);
        }
      }
      throw fail("not_found", "No such address");
    } finally { session?.release(); }
  }

  const server = createServer((request, response) => {
    const run = () => route(request, response);
    const task = visitors?.relay ? visitors.relay.run(request, response, run) : run();
    task.catch((error) => {
      const failure = toFailure(error);
      if (failure.code === "internal") console.error(error);
      const safeMessage = failure.code === "internal" ? (visitors ? "Internal error" : "Something went wrong") : (safeProblem(failure.message) ?? failure.message);
      if (response.headersSent && !response.getHeader("x-covel-stream")) response.end();
      else {
        if (!response.headersSent && closing) response.setHeader("connection", "close");
        if (!response.headersSent && visitors && failure.code === "rate_limited") response.setHeader("retry-after", String(visitors.retryAfterSeconds));
        sendJson(response, { ok: false, error: { ...failure, message: safeMessage } }, (visitors ? publicStatuses : statuses)[failure.code] ?? 500);
      }
    });
  });
  const closeServer = server.close.bind(server);
  let bgDrain: Promise<unknown> | undefined;
  const startClose = () => {
    if (closing) return;
    closing = true;
    for (const job of mediaJobs.keys()) job.abort();
    for (const res of readers.keys()) res.end();
    readers.clear();
    for (const res of studioReaders.keys()) res.end();
    studioReaders.clear();
    const studioClose = studioPromise ? studioPromise.then((m) => m.close()).catch(() => {}) : undefined;
    if (options.cancelBackground) bgDrain = options.cancelBackground();
    if (studioClose) bgDrain = bgDrain ? Promise.allSettled([bgDrain, studioClose]) : studioClose;
    visitors?.disposeAll();
  };
  server.close = ((cb?: (err?: Error) => void) => {
    startClose();
    const pending = [...mediaJobs.values(), ...(bgDrain ? [bgDrain] : [])];
    const ret = closeServer((err?: Error) => {
      if (pending.length === 0) return void cb?.(err);
      void Promise.allSettled(pending).finally(() => cb?.(err));
    });
    server.closeIdleConnections();
    return ret;
  }) as typeof server.close;
  server.on("close", startClose);
  return server;
}

/** Everything that happens in a game, until the reader leaves. Answers POST because free tunnels buffer GET streams. */
export function follow(game: Game, language: string, response: ServerResponse, packs: Packs, isStudio = false): void {
  const send = (event: ScreenEvent) => !response.writableEnded && response.write(streamEvent(event));
  const change = (step: Step) => {
    const { add = {}, on = [], off = [], set = {} } = step.call.input as { add?: object; on?: string[]; off?: string[]; set?: object };
    const extension = extensionOf(step), title = (id: string) => pick(packs.plugins.get(id)?.title ?? {}, language) ?? id;
    if (extension) return translate(texts, language, "added", { names: pick(packs.worlds.get(extension)?.title ?? {}, language) ?? extension })!;
    const describeChange = (key: string, ids: string[]) => ids.length && translate(texts, language, key, { names: new Intl.ListFormat(language).format(ids.map(title)) });
    return [describeChange("added", Object.keys(add)), describeChange("enabled", on), describeChange("disabled", off), describeChange("updated", Object.keys(set))].filter(Boolean).join(" ");
  };
  const hub = hubOf(game);
  const renderText = (shown: Shown) => game.render(shown, language);
  const show = (step: Step, versionsAt?: (seq: number) => ReplyVersion[] | undefined): ShownStep => {
    const note = step.call.name === "kernel@1/change" ? change(step) : undefined;
    const versions = note === undefined ? (versionsAt ? versionsAt(step.seq) : versionsOf(game.allSteps(), step.seq, renderText)) : undefined;
    const reasoning = note === undefined ? hub.byStep.get(step.seq) : undefined;
    return {
      seq: step.seq, parent: step.parent, request: step.call.request, said: saidIn(step),
      shows: note !== undefined ? (note ? [{ block: { type: "text", text: note }, story: false }] : [])
        : step.shows.map((shown) => ({ block: game.render(shown, language), story: isStory(shown) })),
      ...(reasoning ? { reasoning } : {}),
      ...(versions ? { versions } : {}),
    };
  };
  const screen = (): ScreenEvent => { const versionsAt = indexVersions(game.allSteps(), renderText); return { type: "screen", phase: hub.phase, steps: game.steps().map((step) => show(step, versionsAt)) }; };

  let refreshVersion = 0;
  const sendViews = async () => {
    if (++refreshVersion > 1) return; // The active reader will fetch the newer views.
    try {
      while (!response.writableEnded) {
        const version = refreshVersion;
        const seq = game.steps().at(-1)!.seq;
        const views = await game.views();
        if (response.writableEnded) return;
        if (version !== refreshVersion || game.steps().at(-1)!.seq !== seq) continue;
        const at = (place: string) => views.filter((v) => v.place === place).map((v) => ({ plugin: v.plugin, block: game.render(v, language) }));
        const active = game.plugins().filter((p) => p.on), on = active.map((p) => p.id), settings = activePlayerSettings(game, on, packs);
        const main = game.canChange() ? initial(game, "main") : null;
        const sole = (contract: string) => { const hits = active.filter((p) => p.provides.includes(contract)); return hits.length === 1 ? hits[0]!.id : undefined; };
        let relationsPlugin = isStudio ? undefined : sole("relations@1");
        let status = at("status"), panel = at("panel");
        let previewError: Failure | undefined;
        if (isStudio) {
          const preview = await game.call("studio@1/preview", null, undefined, seq);
          if (response.writableEnded) return;
          if (version !== refreshVersion || hub.phase || game.steps().at(-1)!.seq !== seq || (!preview.ok && preview.error.code === "expired")) continue;
          if (!preview.ok) previewError = preview.error;
          else if (preview.value && typeof preview.value === "object") {
            const p = preview.value as { status?: typeof status; panel?: typeof panel; relationsPlugin?: string };
            if (Array.isArray(p.status)) status = [...status, ...p.status];
            if (Array.isArray(p.panel)) panel = [...panel, ...p.panel];
            if (typeof p.relationsPlugin === "string") relationsPlugin = p.relationsPlugin;
          }
        }
        send({
          type: "views", main, canPropose: Boolean(sole("propose@1")), canSearchHistory: Boolean(sole("history@1")),
          ...(relationsPlugin ? { relationsPlugin } : {}), on, extensions: installed(game).extensions,
          ...(settings ? { settings } : {}), status, panel, focus: at("focus"), ideas: at("ideas"), scene: at("scene"),
          undo: game.canUndo(), branches: branchesOf(game.allSteps()), seen: seq,
        });
        if (previewError) send({ type: "failed", error: previewError });
        return;
      }
    } finally {
      refreshVersion = 0;
    }
  };
  const refresh = () => void sendViews().catch((error) => send({ type: "failed", error: toFailure(error) }));
  const first = screen();
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  send(first);
  hub.listeners.add(send);
  const leave = game.subscribe((event) => {
    if (event.type === "event") {
      if (!endsWithoutStep(event.plugin, event.kind)) return;
      send({ type: "discard", request: typeof event.data === "string" ? event.data : undefined });
      if (!refreshVersion) refresh();
      return;
    }
    if (event.type === "preview") return send(event);
    if (event.type === "failed") send(event);
    else if (event.type === "step" && event.parent === event.seq - 1) {
      const linear = !isNavigationCall(game.step(event.parent)?.call.name ?? "");
      send({ type: "step", step: show(game.step(event.seq)!, linear ? () => undefined : undefined) });
    } else send(screen());
    refresh();
  });
  const alive = setInterval(() => response.write(":\n\n"), 15_000);
  response.on("close", () => { hub.listeners.delete(send); leave(); clearInterval(alive); });
  void game.resume().then((result) => {
    if (result && !result.ok) for (const listener of hub.listeners) listener({ type: "failed", error: result.error });
  });
  refresh();
}

async function rawBody(request: IncomingMessage, limit: number, code = "save_too_large"): Promise<Buffer> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw fail(code, "Too large");
  return (await readBodyBuffer(request, limit, { onLimit: () => fail(code, "Too large") }))!;
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
async function body<T>(request: IncomingMessage, schema: z.ZodType<T>, saveLimit?: number, tooLarge?: string): Promise<T> {
  if (!request.headers["content-type"]?.startsWith("application/json")) throw fail("invalid_input", "Send JSON");
  const raw = await rawBody(request, saveLimit ?? 100_000, tooLarge ?? (saveLimit ? "save_too_large" : "invalid_input"));
  let text: string;
  try { text = utf8Fatal.decode(raw); } catch { throw fail(saveLimit && !tooLarge ? "invalid_save" : "invalid_input", "Invalid UTF-8"); }
  try { return schema.parse(JSON.parse(text)); } catch { throw fail("invalid_input", "This request has the wrong shape"); }
}

function sendJson(response: ServerResponse, value: unknown, status = 200): void {
  if (response.headersSent && response.getHeader("x-covel-stream")) {
    response.end(`data: ${JSON.stringify({ type: "result", value, status })}\n\n`);
    return;
  }
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
}

async function sendReactHtml(response: ServerResponse, path: string, status = 200): Promise<void> {
  const html = await readFile(path, "utf8").catch(() => { throw fail("not_found", "No such file"); });
  const nonce = randomBytes(16).toString("base64url");
  const injected = html.replace("</head>", `  <meta name="csp-nonce" content="${nonce}" />\n  </head>`);
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
    "content-security-policy": `default-src 'self'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`,
  }).end(injected);
}

async function sendFile(response: ServerResponse, path: string, cacheControl = "no-cache"): Promise<void> {
  const type = extname(path);
  const content = await readFile(path).catch(() => { throw fail("not_found", "No such file"); });
  response.writeHead(200, {
    "content-type": mime[type] ?? "application/octet-stream", "x-content-type-options": "nosniff",
    "cache-control": cacheControl, "content-security-policy": "default-src 'self'",
  }).end(content);
}
