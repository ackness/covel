import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { extname, join } from "node:path";
import { z } from "zod";
import { canonicalLanguage, fail, pick, toFailure, translate, type Game, type Json, type Kernel, type Step } from "#kernel";
import { describeModels, saveModels, saveModelsSchema, testModelConnection, testModelSchema } from "../cli/models.ts";
import { describe, describePlugins, hasPlayerMeta, missing, packFile, required, type Packs } from "../cli/packs.ts";
import { extensionOf, freshId, loadExtension, loadWorld, originSchema, restore, saidIn, save } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";
import { grantPermission, grantPermissionSchema, inspectPermissions, revokePermission, revokePermissionSchema } from "../cli/trust.ts";
import {
  addTrustedSource, commitPreparedPack, downloadCatalogPack, downloadGitHubPack, fetchCatalog,
  listInstalledPacks, packSlugSchema, prepareUpdatePack, prepareZipPack, readTrustedSources, removeInstalledPack, removeTrustedSource,
} from "../cli/install.ts";
import { ZIP_LIMITS } from "../cli/zip.ts";
import { MAX_IMAGE_BYTES, type AssetStore } from "../plugins/assets/index.ts";
import type { Branch, ScreenEvent, ShownStep, Start } from "./messages.ts";

/** The command line and the page say many of the same things, so they share their words. */
const texts = readTexts(join(import.meta.dirname, "../cli/texts"));

const page = join(import.meta.dirname, "page");
const files: Record<string, string> = {
  "/": "index.html",
  "/page.js": "page.ts",
  "/icon.png": "icon.png",
};
const PAGE_MODULE = /^\/(?:[\w-]+\/)?[\w-]+\.(?:ts|css)$/;
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};
const statuses: Record<string, number> = {
  invalid_input: 400, invalid_save: 400, missing_pack: 400, v1_pack: 400,
  save_too_large: 413, pack_too_large: 413, not_allowed: 403, untrusted_source: 403, not_found: 404, conflict: 409,
};
const ASSET = /^[\w-]+(\.[\w-]+)*\.(css|webp|png|jpg|woff2|woff|ttf|otf)$/;

const initial = (game: Game, key: string) => game.steps()[0]!.changes.find((c) => c.key === key)!.value as string;
function installed(game: Game) {
  const steps = game.steps();
  const origin = originSchema.safeParse(steps[0]!.call.input).data;
  const extensions = [...(origin?.extensions ?? []), ...steps.flatMap((step) => extensionOf(step) || [])];
  return { world: origin?.world, extensions };
}
const newGame = z.object({
  world: z.string(),
  language: z.string(),
  extensions: z.array(z.string()).default([]),
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});

/** Filters browser defaults for game creation, refusing any non-player field for installed plugins. */
function playerDefaultsFor(
  given: Record<string, Record<string, Json>>,
  activePlugins: ReadonlySet<string>,
  packs: Packs,
): Record<string, Record<string, Json>> {
  const out: Record<string, Record<string, Json>> = {};
  for (const [id, fields] of Object.entries(given)) {
    const entry = packs.plugins.get(id);
    if (!entry || entry.problem) continue; // Ignore stale browser defaults for uninstalled/unavailable packs.
    const shape = entry.settings?.shape;
    const allowed: Record<string, Json> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (!shape || !Object.hasOwn(shape, key) || !hasPlayerMeta(shape[key] as z.ZodType))
        throw fail("not_allowed", `${id}/${key} cannot be set by players`);
      if (activePlugins.has(id)) allowed[key] = value;
    }
    if (Object.keys(allowed).length > 0) out[id] = allowed;
  }
  return out;
}

/** Reads only player-editable settings of active plugins on the current branch, never exposing world secrets. */
function activePlayerSettings(game: Game, activeIds: readonly string[], packs: Packs): Record<string, Record<string, Json>> | undefined {
  let stored: Record<string, Record<string, Json>> = {};
  const steps = game.steps();
  for (let i = steps.length - 1; i >= 0; i--) {
    const hit = steps[i]!.changes.find((c) => c.plugin === "kernel" && c.key === "settings");
    if (hit) {
      stored = hit.value as Record<string, Record<string, Json>>;
      break;
    }
  }
  const out: Record<string, Record<string, Json>> = {};
  for (const id of activeIds) {
    const schema = packs.plugins.get(id)?.settings;
    if (!schema) continue;
    const playerKeys = Object.entries(schema.shape).filter(([, field]) => hasPlayerMeta(field as z.ZodType)).map(([k]) => k);
    if (playerKeys.length === 0) continue;
    const raw = Object.hasOwn(stored, id) ? stored[id]! : {};
    const parsed = schema.safeParse(raw);
    const source = (parsed.success ? parsed.data : raw) as Record<string, Json>;
    out[id] = Object.fromEntries(playerKeys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]!]));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
const packInstallSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("github"), spec: z.string().min(1), slug: z.string().optional(), subpath: z.string().optional(), replace: z.boolean().optional() }),
  z.object({ kind: z.literal("catalog"), catalogUrl: z.string().min(1), entryId: z.string().min(1), slug: z.string().optional(), replace: z.boolean().optional() }),
]);
const packUpdateSchema = z.object({ slug: packSlugSchema, ref: z.string().optional() });
const packRemoveSchema = z.object({ slug: packSlugSchema });
const packSourceSchema = z.object({ action: z.enum(["add", "remove"]), source: z.string().min(1) });
const packCatalogSchema = z.object({ url: z.string().min(1) });
const renameGame = z.object({ title: z.string().max(120) });
const playerCall = z.object({ name: z.string(), input: z.json(), request: z.string().min(1), seen: z.int().optional() });
const streamEvent = (event: ScreenEvent) => `data: ${JSON.stringify(event)}\n\n`;
const BACK: Record<string, true> = { "kernel@1/goto": true, "kernel@1/undo": true };

/** Distinct story routes (branch tips plus the current position when rewound), active first. */
export function branchesOf(steps: readonly Step[]): Branch[] {
  if (steps.length === 0) return [];
  const real = (seq: number | null): number | null => {
    let at = seq;
    while (at !== null && BACK[steps[at]!.call.name]) at = steps[at]!.parent;
    return at;
  };
  const current = real(steps.length - 1);
  const hasChild = new Set<number>();
  for (const step of steps) {
    if (BACK[step.call.name]) continue;
    const parent = real(step.parent);
    if (parent !== null) hasChild.add(parent);
  }
  const tips = steps.filter((s) => !BACK[s.call.name] && !hasChild.has(s.seq)).map((s) => s.seq);
  if (current !== null && !tips.includes(current)) tips.push(current);
  return tips
    .map((seq) => {
      let turn = 0;
      let preview = "";
      for (let at: number | null = seq; at !== null; at = steps[at]!.parent) {
        const step = steps[at]!;
        const said = saidIn(step);
        const story = step.shows.find((s): s is typeof s & { block: { type: "text"; text: string } } => s.block.type === "text" && typeof s.block.text === "string");
        if (said || story) turn++;
        if (!preview) {
          const text = said ?? story?.block.text ?? "";
          if (text) preview = text.replace(/\s+/g, " ").trim().slice(0, 60);
        }
      }
      return { seq, turn, time: steps[seq]!.time, preview, active: seq === current };
    })
    .sort((a, b) => (a.active === b.active ? b.time.localeCompare(a.time) : a.active ? -1 : 1));
}

/**
 * A client like the command line: it only calls contracts and passes on what the game reports.
 * Everybody plays the same games: one password for all, or none and then only under this computer's own names.
 */
export function createWeb(options: {
  kernel: Kernel;
  assets?: AssetStore;
  hasModel: boolean;
  models?: Record<string, string>;
  modelsPath?: string;
  gamesPath?: string;
  packsDir?: string;
  reload?: () => Promise<{ kernel: Kernel; packs: Packs }>;
  packs: Packs;
  password?: string;
  testFetch?: typeof fetch;
  packFetch?: typeof fetch;
}) {
  const { assets, password, modelsPath, gamesPath, packsDir, reload, packFetch } = options;
  let { kernel, packs } = options;
  const readers = new Map<ServerResponse, { id: string; game: Game }>();
  const openGames = new Map<string, Game>();
  const canEditPermissions = Boolean(gamesPath && gamesPath !== ":memory:" && reload);
  const canInstallPacks = Boolean(canEditPermissions && packsDir);
  let trustQueue: Promise<unknown> = Promise.resolve();
  let kernelGen = 0;
  const serializeTrust = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = trustQueue.then(fn, fn);
    trustQueue = run.catch(() => {});
    return run;
  };
  const settledState = async () => {
    await trustQueue;
    return { kernel, packs, gen: kernelGen };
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
  const stopForPlugins = (pluginIds: readonly string[]) => {
    for (const id of pluginIds) for (const game of openGames.values()) if (game.plugins().some((p) => p.id === id && p.on)) game.stop();
  };
  const refreshAfterTrust = async (revoked?: string | readonly string[]): Promise<void> => {
    const ids = !revoked ? [] : typeof revoked === "string" ? [revoked] : revoked;
    kernelGen += 1;
    if (ids.length) stopForPlugins(ids);
    const next = await reload!();
    kernel = next.kernel;
    packs = next.packs;
    kernelGen += 1;
    if (ids.length) stopForPlugins(ids);
    openGames.clear();
    for (const [reader] of [...readers]) reader.end();
  };
  const safeProblem = (text: string | undefined) => text?.replace(/\. Review the code first, then run:.*$/, "");
  const describeWorlds = (language: string) => {
    const all = [...packs.worlds.values()];
    const choice = (w: typeof all[number]) => ({ ...describe(w, language), problem: safeProblem(missing(packs, w.plugins)) });
    return all.filter((w) => !w.extends).map((w) => ({
      ...choice(w), cover: w.cover && `${w.id}/${w.cover}`, theme: w.theme, style: w.style,
      extensions: all.filter((extension) => extension.extends === w.id).map(choice),
    }));
  };
  const describeThemes = (language: string) => [...packs.themes.values()].map(({ id, title, modes }) => ({ id, title: pick(title, language) ?? id, modes }));
  const packState = (language: string) => ({
    ok: true as const,
    installed: listInstalledPacks(packsDir, gamesPath, false),
    sources: readTrustedSources(gamesPath, false),
    permissions: inspectPermissions(packs, gamesPath, language),
    plugins: describePlugins(packs, language),
    worlds: describeWorlds(language),
    themes: describeThemes(language),
  });

  function admit({ headers }: IncomingMessage): boolean {
    // Without a password, another website could rename its own host to reach the games through this browser.
    if (!password) return ["localhost", "127.0.0.1"].includes((headers.host ?? "").replace(/:\d+$/, ""));
    const [, sent = ""] = /^Basic (.+)$/i.exec(headers.authorization ?? "") ?? [];
    const given = Buffer.from(sent, "base64").toString().replace(/^[^:]*:/, ""); // Any user name will do.
    const hash = (text: string) => createHash("sha256").update(text).digest();
    return timingSafeEqual(hash(given), hash(password));
  }

  async function start(language: string): Promise<Start> {
    const worlds = describeWorlds(language);
    const themes = describeThemes(language);
    const modelConfig = modelsPath ? describeModels(modelsPath) : { providers: [], text: options.models ?? {} };
    const hasModel = modelsPath ? Boolean(modelConfig.text.default) : options.hasModel;
    return {
      texts: Object.fromEntries(Object.keys(texts.en!).map((key) => [key, translate(texts, language, key, { names: "{names}", count: "{count}" })!])),
      languages: Object.keys(texts),
      themes,
      plugins: describePlugins(packs, language),
      permissions: inspectPermissions(packs, gamesPath, language),
      canEditPermissions,
      installedPacks: listInstalledPacks(packsDir, gamesPath, false),
      trustedSources: readTrustedSources(gamesPath, false),
      canInstallPacks,
      worlds,
      games: (await kernel.list()).map(({ game, time, origin, title }) => ({
        id: game, time, world: originSchema.safeParse(origin).data?.world ?? null, ...(title ? { title } : {}),
      })),
      hasModel,
      models: modelConfig.text,
      modelConfig,
      canEditModels: Boolean(modelsPath),
      sharedModels: Boolean(password),
    };
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!admit(request)) {
      response.writeHead(password ? 401 : 403, password ? { "www-authenticate": 'Basic realm="Covel", charset="UTF-8"' } : {}).end();
      return;
    }
    const url = URL.parse(request.url ?? "/", "http://localhost");
    if (!url) throw fail("invalid_input", "Bad address");
    const language = canonicalLanguage(url.searchParams.get("language") ?? "en");
    const file = files[url.pathname] ?? (PAGE_MODULE.test(url.pathname) ? url.pathname.slice(1) : undefined);
    if (request.method === "GET" && file) return sendFile(response, join(page, file));
    if (!["same-origin", "none", undefined].includes(request.headers["sec-fetch-site"] as string | undefined))
      throw fail("not_allowed", "Not from another website");

    const [area, id, action, ...rest] = url.pathname.split("/").slice(1);
    if (rest.length > 0) throw fail("not_found", "No such address");
    if (request.method === "GET") {
      if (area === "start" && id === undefined) return sendJson(response, await start(language));
      if (area === "permissions" && id === undefined) {
        return sendJson(response, { permissions: inspectPermissions(packs, gamesPath, language), canEditPermissions });
      }
      if (area === "packs" && id === undefined) {
        return sendJson(response, { installed: listInstalledPacks(packsDir, gamesPath, false), sources: readTrustedSources(gamesPath, false), canInstallPacks });
      }
      if (area === "games" && id && action === "save") {
        const name = decode(id);
        const file = await save(kernel, name);
        const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16));
        response.setHeader("content-disposition", `attachment; filename*=UTF-8''${encoded}.json`);
        return sendJson(response, file);
      }
      if (area === "assets") {
        if (id === undefined) {
          const kind = url.searchParams.get("kind");
          const status = url.searchParams.get("status");
          return sendJson(response, assets ? assets.list({
            gameId: url.searchParams.get("game") ?? undefined,
            kind: kind === "image" || kind === "audio" ? kind : undefined,
            status: status === "pending" || status === "ready" || status === "failed" ? status : undefined,
          }) : { items: [], totalBytes: 0, maxTotalBytes: 0 });
        }
        if (!assets) throw fail("not_found", "Assets are not enabled");
        const assetId = decode(id);
        const info = assets.info(assetId);
        if (!info) throw fail("not_found", "No such asset");
        if (action === "info") return sendJson(response, info);
        if (action !== undefined) throw fail("not_found", "No such address");
        if (info.status === "pending") return sendJson(response, info, 202);
        if (info.status === "failed") return sendJson(response, { ok: false, error: { code: "unavailable", message: info.reason ?? "Asset failed", retryable: false } }, 409);
        const blob = assets.read(assetId);
        if (!blob) throw fail("not_found", "No such asset");
        response.writeHead(200, {
          "content-type": blob.info.mime!,
          "content-length": String(blob.bytes.length),
          "x-content-type-options": "nosniff",
          "content-disposition": "inline",
          "content-security-policy": "default-src 'none'",
          "cache-control": "private, max-age=3600",
        }).end(blob.bytes);
        return;
      }
      // Only pictures, styles and fonts, so a world or theme cannot serve a page or a script under this address.
      if ((area === "themes" || area === "worlds") && id && action && ASSET.test(action)) {
        const { folder } = area === "themes" ? required(packs.themes, id) : required(packs.worlds, id);
        try {
          return sendFile(response, packFile(folder, action));
        } catch {
          throw fail("not_found", "No such file");
        }
      }
    }
    if (request.method === "POST" && area === "assets" && id === "upload" && action === undefined) {
      if (!assets) throw fail("unavailable", "Assets are not enabled");
      const rawType = (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (rawType && !["image/png", "image/jpeg", "image/webp", "application/octet-stream"].includes(rawType))
        throw fail("invalid_input", "Only PNG, JPEG or WebP images may be uploaded");
      const bytes = await rawBody(request, MAX_IMAGE_BYTES);
      const label = url.searchParams.get("label")?.trim().slice(0, 120) || undefined;
      const gameId = url.searchParams.get("game")?.trim().slice(0, 120) || undefined;
      return sendJson(response, assets.put({ kind: "image", mime: rawType && rawType !== "application/octet-stream" ? rawType : undefined, data: bytes, label, gameId }));
    }
    if (request.method === "DELETE" && area === "assets" && id && action === undefined) {
      if (!assets) throw fail("unavailable", "Assets are not enabled");
      assets.delete(decode(id));
      return sendJson(response, null);
    }
    if (request.method === "POST" && url.pathname === "/models") {
      if (!modelsPath) throw fail("not_allowed", "Models file is not configured");
      const input = await body(request, saveModelsSchema);
      const modelConfig = saveModels(modelsPath, input);
      return sendJson(response, { ok: true, modelConfig });
    }
    if (request.method === "POST" && url.pathname === "/models/test") {
      const input = await body(request, testModelSchema);
      const result = await testModelConnection(modelsPath, input, { fetch: options.testFetch });
      return sendJson(response, result);
    }
    if (request.method === "POST" && url.pathname === "/permissions/grant") {
      if (!canEditPermissions) throw fail("not_allowed", "Permissions cannot be changed here");
      const input = await body(request, grantPermissionSchema);
      return sendJson(
        response,
        await serializeTrust(async () => {
          grantPermission(packs, gamesPath!, input);
          await refreshAfterTrust();
          return {
            ok: true,
            permissions: inspectPermissions(packs, gamesPath, language),
            plugins: describePlugins(packs, language),
            worlds: describeWorlds(language),
          };
        }),
      );
    }
    if (request.method === "POST" && url.pathname === "/permissions/revoke") {
      if (!canEditPermissions) throw fail("not_allowed", "Permissions cannot be changed here");
      const input = await body(request, revokePermissionSchema);
      return sendJson(
        response,
        await serializeTrust(async () => {
          revokePermission(packs, gamesPath!, input.id);
          await refreshAfterTrust(input.id);
          return {
            ok: true,
            permissions: inspectPermissions(packs, gamesPath, language),
            plugins: describePlugins(packs, language),
            worlds: describeWorlds(language),
          };
        }),
      );
    }
    if (request.method === "POST" && area === "packs") {
      if (!canInstallPacks) throw fail("not_allowed", "Pack installation is not available here");
      if (id === "catalog" && action === undefined) {
        const { url: catalogUrl } = await body(request, packCatalogSchema);
        return sendJson(response, { entries: await fetchCatalog(catalogUrl, gamesPath, { fetch: packFetch }) });
      }
      if (id === "sources" && action === undefined) {
        const { action: op, source } = await body(request, packSourceSchema);
        return sendJson(response, await serializeTrust(async () => ({
          ok: true,
          sources: op === "add" ? addTrustedSource(gamesPath!, source) : removeTrustedSource(gamesPath!, source),
        })));
      }
      if (id === "install" && action === "zip") {
        const rawType = (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
        if (!["application/zip", "application/octet-stream", "application/x-zip-compressed"].includes(rawType)) {
          throw fail("invalid_input", "Send a ZIP file");
        }
        const zipBytes = await rawBody(request, ZIP_LIMITS.maxArchiveBytes, "pack_too_large");
        const prepared = prepareZipPack({
          zipBytes, slug: url.searchParams.get("slug") || undefined, name: url.searchParams.get("name") || undefined, replace: url.searchParams.get("replace") === "1",
        });
        return sendJson(response, await serializeTrust(async () => {
          const { record, affectedPluginIds } = commitPreparedPack(prepared, { packsDir: packsDir!, gamesPath: gamesPath! });
          await refreshAfterTrust(prepared.replace ? affectedPluginIds : undefined);
          return { ...packState(language), pack: record };
        }));
      }
      if (id === "install" && action === undefined) {
        const input = await body(request, packInstallSchema);
        const prepared = input.kind === "github"
          ? await downloadGitHubPack({ ...input, gamesPath: gamesPath!, fetch: packFetch })
          : await downloadCatalogPack({ ...input, gamesPath: gamesPath!, fetch: packFetch });
        return sendJson(response, await serializeTrust(async () => {
          const { record, affectedPluginIds } = commitPreparedPack(prepared, { packsDir: packsDir!, gamesPath: gamesPath! });
          await refreshAfterTrust(input.replace ? affectedPluginIds : undefined);
          return { ...packState(language), pack: record };
        }));
      }
      if (id === "update" && action === undefined) {
        const input = await body(request, packUpdateSchema);
        const prepared = await prepareUpdatePack({ ...input, gamesPath: gamesPath!, fetch: packFetch });
        return sendJson(response, await serializeTrust(async () => {
          if (!listInstalledPacks(packsDir, gamesPath).some((p) => p.slug === input.slug)) throw fail("not_found", `Installed pack "${input.slug}" not found`);
          const { record, affectedPluginIds } = commitPreparedPack(prepared, { packsDir: packsDir!, gamesPath: gamesPath! });
          await refreshAfterTrust(affectedPluginIds);
          return { ...packState(language), pack: record };
        }));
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
    if (request.method === "POST" && url.pathname === "/restore") {
      // Leave room for several MB of history while bounding the JSON we hold in memory.
      const file = await body(request, z.unknown(), 16_000_000);
      const state = await settledState();
      const game = await restore(state.kernel, state.packs, file);
      if (state.gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again");
      openGames.set(game.id, game);
      return sendJson(response, { id: game.id });
    }
    if (request.method === "POST" && area === "games") {
      if (id === undefined) {
        const input = await body(request, newGame);
        const state = await settledState();
        const world = required(state.packs.worlds, input.world);
        const extensions = input.extensions.map((id) => required(state.packs.worlds, id).folder);
        const { start } = await loadWorld(world.folder, input.language, extensions, state.packs);
        const activeIds = new Set([...start.plugins, ...start.with.flatMap((w) => w.on)]);
        const set = playerDefaultsFor(input.settings, activeIds, state.packs);
        const extra = Object.keys(set).length > 0 ? [...start.with, { on: [], add: {}, set }] : start.with;
        await trustQueue;
        if (state.gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again");
        const game = await state.kernel.create({ id: await freshId(state.kernel, input.world), ...start, with: extra });
        if (state.gen !== kernelGen) {
          game.stop();
          throw fail("conflict", "Plugin permissions changed; try again");
        }
        openGames.set(game.id, game);
        return sendJson(response, { id: game.id });
      }
      const name = decode(id);
      if (action === "rename") {
        const { title } = await body(request, renameGame);
        const state = await settledState();
        await state.kernel.rename(name, title);
        return sendJson(response, null);
      }
      if (action === "remove") {
        await body(request, z.null());
        const state = await settledState();
        await state.kernel.remove(name);
        openGames.delete(name);
        for (const [reader, open] of readers) if (open.id === name) reader.end(streamEvent({ type: "removed" }));
        return sendJson(response, null);
      }
      if (action === "events") {
        await body(request, z.null());
        const { game, gen, packs: snapPacks } = await openGame(name);
        if (response.destroyed) return;
        if (gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again");
        readers.set(response, { id: name, game });
        response.on("close", () => readers.delete(response));
        return follow(game, language, response, snapPacks);
      }
      if (action === "call") {
        const { name: method, input, request: requestId, seen } = await body(request, playerCall);
        const { game, gen, packs: snapPacks } = await openGame(name);
        if (method === "kernel@1/change" && input && typeof input === "object" && "extension" in input) {
          const { extension } = input;
          if (typeof extension !== "string") throw fail("invalid_input", "Expected an extension id");
          const { world, extensions } = installed(game);
          const pack = required(snapPacks.worlds, extension);
          if (!world || pack.extends !== world) throw fail("invalid_input", "Wrong world");
          const head = game.steps().at(-1)!;
          if (extensions.includes(extension) && (seen ?? head.seq) === head.seq && head.call.request !== requestId) throw fail("conflict", "Already installed");
          const extra = await loadExtension(pack.folder, initial(game, "language"), world);
          await trustQueue;
          if (gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again");
          return sendJson(response, await game.call(method, { extension, ...extra }, requestId, seen ?? head.seq));
        }
        await trustQueue;
        if (gen !== kernelGen) throw fail("conflict", "Plugin permissions changed; try again");
        return sendJson(response, await game.call(method, input as Json, requestId, seen));
      }
      if (action === "stop") {
        await body(request, z.null());
        const { game } = await openGame(name);
        game.stop();
        return sendJson(response, null);
      }
    }
    throw fail("not_found", "No such address");
  }

  return createServer((request, response) => {
    route(request, response).catch((error) => {
      const failure = toFailure(error);
      if (failure.code === "internal") console.error(error);
      const safeMessage = failure.code === "internal" ? "Something went wrong" : (safeProblem(failure.message) ?? failure.message);
      if (response.headersSent) response.end();
      else sendJson(response, { ok: false, error: { ...failure, message: safeMessage } }, statuses[failure.code] ?? 500);
    });
  });
}

/**
 * Everything that happens in a game, until the reader leaves. A page that comes back gets the whole screen again.
 * It answers a POST because free Cloudflare tunnels hold back the answer to a GET until it is complete.
 */
function follow(game: Game, language: string, response: ServerResponse, packs: Packs): void {
  const send = (event: ScreenEvent) => !response.writableEnded && response.write(streamEvent(event));
  const change = (step: Step) => {
    const { add = {}, on = [], off = [], set = {} } = step.call.input as { add?: object; on?: string[]; off?: string[]; set?: object };
    const extension = extensionOf(step);
    const title = (id: string) => pick(packs.plugins.get(id)?.title ?? {}, language) ?? id;
    if (extension) return translate(texts, language, "added", { names: pick(packs.worlds.get(extension)?.title ?? {}, language) ?? extension })!;
    const describeChange = (key: string, ids: string[]) => ids.length && translate(texts, language, key, { names: new Intl.ListFormat(language).format(ids.map(title)) });
    return [describeChange("added", Object.keys(add)), describeChange("enabled", on), describeChange("disabled", off), describeChange("updated", Object.keys(set))].filter(Boolean).join(" ");
  };
  const show = (step: Step): ShownStep => {
    const note = step.call.name === "kernel@1/change" ? change(step) : undefined;
    return {
      seq: step.seq,
      parent: step.parent,
      request: step.call.request,
      said: saidIn(step),
      shows: note !== undefined
        ? (note ? [{ block: { type: "text", text: note }, story: false }] : [])
        : step.shows.map((shown) => ({
            block: game.render(shown, language),
            story: shown.block.type === "text" && typeof shown.block.text === "string",
          })),
    };
  };
  const screen = (): ScreenEvent => ({ type: "screen", steps: game.steps().map(show) });

  let asked = false;
  /** Views wait in the queue of the game, so they come when everything before them is done, failed or not. */
  const sendViews = async () => {
    if (asked) return;
    asked = true;
    const views = await game.views().finally(() => (asked = false));
    const at = (place: string) =>
      views.filter((view) => view.place === place).map((view) => ({ plugin: view.plugin, block: game.render(view, language) }));
    const active = game.plugins().filter((p) => p.on);
    const canPropose = active.some((p) => p.provides.includes("propose@1"));
    const main = game.canChange() ? initial(game, "main") : null;
    const on = active.map((p) => p.id);
    const settings = activePlayerSettings(game, on, packs);
    send({ type: "views", main, canPropose, on, extensions: installed(game).extensions,
      ...(settings ? { settings } : {}),
      status: at("status"), panel: at("panel"), focus: at("focus"), ideas: at("ideas"), scene: at("scene"), undo: game.canUndo(),
      branches: branchesOf(game.allSteps()), seen: game.steps().at(-1)!.seq });
  };
  const refresh = () => void sendViews().catch((error) => send({ type: "failed", error: toFailure(error) }));

  const first = screen(); // If this fails, the page gets an error instead of an empty stream.
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  send(first);
  const leave = game.subscribe((event) => {
    if (event.type === "preview" || event.type === "failed") send(event);
    else if (event.type === "step" && event.parent === event.seq - 1) send({ type: "step", step: show(game.steps().at(-1)!) });
    else send(screen());
    refresh();
  });
  const alive = setInterval(() => response.write(":\n\n"), 25_000); // Proxies close silent connections.
  response.on("close", () => {
    leave();
    clearInterval(alive);
  });

  void game.resume().then((result) => {
    if (result && !result.ok) send({ type: "failed", error: result.error });
  });
  refresh();
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw fail("not_found", "Bad address");
  }
}

async function rawBody(request: IncomingMessage, limit: number, code = "save_too_large"): Promise<Buffer> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw fail(code, "Too large");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) throw fail(code, "Too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

async function body<T>(request: IncomingMessage, schema: z.ZodType<T>, saveLimit?: number): Promise<T> {
  // Browsers ask before sending this type across sites, and nobody answers them.
  if (!request.headers["content-type"]?.startsWith("application/json")) throw fail("invalid_input", "Send JSON");
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) {
    text += chunk;
    if (text.length > (saveLimit ?? 100_000)) throw fail(saveLimit ? "save_too_large" : "invalid_input", "Too long");
  }
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw fail("invalid_input", "This request has the wrong shape");
  }
}

function sendJson(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
}

async function sendFile(response: ServerResponse, path: string): Promise<void> {
  const type = extname(path);
  const content = await readFile(path).catch(() => {
    throw fail("not_found", "No such file");
  });
  response
    .writeHead(200, {
      "content-type": mime[type] ?? "application/octet-stream",
      "cache-control": "no-cache",
      "content-security-policy": "default-src 'self'",
    })
    .end(type === ".ts" ? stripTypeScriptTypes(content.toString()) : content);
}
