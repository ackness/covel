import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { canonicalLanguage, CovelError, createKernel, fail, pick, shortId, toFailure, translate, type Game, type Json, type Kernel, type Plugin, type Texts } from "#kernel";
import { studioKindSchema, type StudioBookInfo, type StudioFileEntry, type StudioKind, type StudioMeta, type StudioPatch, type StudioPreviewResult, type StudioThemeOption } from "#contracts/studio";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models } from "../plugins/models/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { studioPlugin } from "../plugins/studio/index.ts";
import { bookSourceSchema, DATA_FILE, MAX_DATA_FILE_BYTES, MAX_DATA_FILES, slugifyWorld, worldManifestSchema, worldPackSchema, type BookSource, type WorldPackData } from "../plugins/world-author/index.ts";
import { formatBookReference } from "./book-import.ts";
import { checkPack } from "./check.ts";
import { loadGameplayPacks } from "./gameplay.ts";
import { readLiveModelSource } from "./models.ts";
import type { ProviderPluginManager } from "./provider-plugins.ts";
import { findPacks, localizeThemeSettings, parseJson, themesFolder, worldsFolder, type ThemeSettingValue } from "./packs.ts";
import { loadPlugins } from "./plugins.ts";
import { loadWorld } from "./program.ts";
import { inspectStudioSchema, listStudioGuides, parseMarkdownSections, readMarkdownSections, readStudioGuide } from "./studio-guides.ts";
import { buildDraftFilesBlock, buildWorldInspectorPanels, extractWorldPreviewSample, type StudioPanelItem } from "./studio-preview.ts";
import {
  copyPluginSnapshot, copyThemeSnapshot, ensurePluginPackSlug, ensureThemeSlug, isAllowedPluginDraftPath,
  isEditablePluginPack, isEditableThemePack, packFolderVersion, remixManifestTitle,
  renderThemePreviewHtml, runPluginDryRun, slugifyTheme, stagePluginDraft, stageThemeDraft,
  validatePluginDraftStatic, validateThemeCss, validateThemeDraft, writeBlankPluginSnapshot, writeBlankThemeSnapshot,
} from "./studio-packs.ts";
import { pickFreePackSlug, type EditablePackCommitResult } from "./install.ts";
import { readTexts } from "./texts.ts";
import { assertRealPacksDir, ensureSlug, isEditableWorldPack, precheckPack, SAFE_STATIC, stageAndValidate, worldPackVersion } from "./world-author.ts";

const ASSET_REF_KEYS = new Set(["cover", "image", "backdrop", "foreground", "asset", "avatar", "src"]);
const STUDIO_TEXTS_DIR = join(import.meta.dirname, "../plugins/studio/texts");
const SESSION_ID_RE = /^[\w-]+$/;
const MAX_PREVIEW_CACHE = 16;
const EMPTY_RELATIONS: StudioPreviewResult["relations"] = { nodes: [], edges: [] };

export const createStudioReqSchema = z.strictObject({
  kind: studioKindSchema.default("world"),
  mode: z.enum(["blank", "edit", "clone"]).default("blank"),
  sourceSlug: z.string().trim().min(1).optional(),
  slug: z.string().trim().min(1).optional(),
  gameplay: z.string().trim().min(1).optional(),
  language: z.string().trim().min(1).optional(),
  book: bookSourceSchema.optional(),
  prompt: z.string().trim().max(8000).optional(),
});

export type CreateStudioInput = z.input<typeof createStudioReqSchema>;
export type StudioSummary = { id: string; slug: string; kind: StudioKind; title: string; time: string; sourceSlug?: string };
type HostSessionMeta = { targetMode: "create" | "update"; targetSlug: string; expectedVersion?: string; kind: StudioKind };

const studioOriginSchema = z.object({
  studio: z.literal(true),
  kind: studioKindSchema.default("world"),
  slug: z.string(),
  sourceSlug: z.string().optional(),
});

function rewriteAssetRefs(value: Json, fromSlug: string, toSlug: string): Json {
  if (Array.isArray(value)) return value.map((v) => rewriteAssetRefs(v, fromSlug, toSlug));
  if (!value || typeof value !== "object") return value;
  const prefix = `${fromSlug}/`;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      typeof v === "string" && ASSET_REF_KEYS.has(k) && v.startsWith(prefix)
        ? `${toSlug}/${v.slice(prefix.length)}`
        : rewriteAssetRefs(v, fromSlug, toSlug),
    ]),
  );
}

function copyWorldSnapshot(sourceDir: string, destDir: string, rewrite?: { from: string; to: string }): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(sourceDir)) {
    const src = join(sourceDir, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const isText = name === "world.json" || DATA_FILE.test(name);
    if (!isText && !SAFE_STATIC.test(name)) continue;
    const dst = join(destDir, name);
    if (rewrite && (name === "world.json" || name.endsWith(".json"))) {
      try {
        const parsed = JSON.parse(readFileSync(src, "utf8")) as Json;
        writeFileSync(dst, `${JSON.stringify(rewriteAssetRefs(parsed, rewrite.from, rewrite.to), null, 2)}\n`);
        continue;
      } catch { /* fall through to verbatim copy */ }
    }
    copyFileSync(src, dst);
  }
}

function writeBlankWorldSnapshot(
  destDir: string, slug: string, lang: string, gameplayId: string, studioTexts: Texts,
  plugins: readonly Plugin[], seed?: { book?: BookSource; prompt?: string },
): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const gpList = loadGameplayPacks(findPacks());
  const gp = gpList.find((g) => g.id === gameplayId) ?? gpList.find((g) => g.id === "chronicle") ?? gpList[0]!;
  const worldFile = `world.${lang}.md`;
  const book = seed?.book;
  const guidance = seed?.prompt?.trim();
  const title = book?.title ?? (slug.split(/[-_]+/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : "")).join(" ") || "New World");
  const summary = book?.summary ?? (translate(studioTexts, lang, "blank_summary") ?? "A new world drafted in Pack Studio.");
  // Keep raw book chapter excerpts in the read-only Studio guide (outside base/), never pre-copying them into exported world files.
  const baseBody = book
    ? [`# ${book.title}`, ...(book.author ? [book.author] : []), book.summary].join("\n\n")
    : (translate(studioTexts, lang, "blank_world_md", { title }) ?? `# ${title}\n\nA new world waiting to be shaped.\n`);
  const body = guidance ? `${baseBody.trimEnd()}\n\n${guidance}` : baseBody;
  const settings: Record<string, Record<string, Json>> = { [gp.main]: { world: { file: { [lang]: worldFile } } } };
  for (const id of gp.plugins) {
    if (id === gp.main) continue;
    const pl = plugins.find((p) => p.id === id);
    if (!pl?.settings) continue;
    const raw = z.toJSONSchema(pl.settings, { io: "input", unrepresentable: "any" }) as { required?: string[]; properties?: Record<string, { type?: string }> };
    const init = Object.fromEntries((raw.required ?? []).filter((k) => raw.properties?.[k]?.type === "array").map((k) => [k, [] as Json]));
    if (Object.keys(init).length > 0) settings[id] = init;
  }
  const manifest = { title: { [lang]: title }, summary: { [lang]: summary }, main: gp.main, plugins: gp.plugins, settings };
  writeFileSync(join(destDir, "world.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(destDir, worldFile), `${body.trimEnd()}\n`);
}

function readSnapshotDir(baseDir: string, kind: StudioKind): { text: Map<string, string>; binaries: StudioFileEntry[] } {
  const text = new Map<string, string>();
  const binaries: StudioFileEntry[] = [];
  if (!existsSync(baseDir)) return { text, binaries };
  if (kind === "plugin") {
    for (const ent of readdirSync(baseDir, { recursive: true, withFileTypes: true })) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      const full = join(ent.parentPath, ent.name);
      const rel = relative(baseDir, full).split(sep).join("/");
      if (isAllowedPluginDraftPath(rel)) text.set(rel, readFileSync(full, "utf8"));
    }
    return { text, binaries };
  }
  for (const name of readdirSync(baseDir).sort()) {
    const full = join(baseDir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (kind === "theme") {
      if (name === "theme.json" || name === "theme.css") text.set(name, readFileSync(full, "utf8"));
      else if (SAFE_STATIC.test(name) && !name.endsWith(".css")) binaries.push({ path: name, kind: "binary", bytes: st.size });
    } else if (name === "world.json" || DATA_FILE.test(name)) {
      text.set(name, readFileSync(full, "utf8"));
    } else if (SAFE_STATIC.test(name)) {
      binaries.push({ path: name, kind: "binary", bytes: st.size });
    }
  }
  return { text, binaries };
}

function overlayTextFiles(baseDir: string, kind: StudioKind, patches: readonly StudioPatch[]) {
  const { text, binaries } = readSnapshotDir(baseDir, kind);
  for (const p of patches) {
    if (p.content === null) text.delete(p.path);
    else text.set(p.path, p.content);
  }
  return { text, binaries };
}

function parseWorldDraft(files: Map<string, string>): { pack?: WorldPackData; problems: string[] } {
  const rawManifest = files.get("world.json");
  if (!rawManifest) return { problems: ["Missing world.json"] };
  try {
    const manifest = worldManifestSchema.parse(parseJson(rawManifest, "world.json"));
    const dataFiles: Record<string, string> = {};
    for (const [k, v] of files) if (k !== "world.json") dataFiles[k] = v;
    return { pack: worldPackSchema.parse({ manifest, files: dataFiles }), problems: [] };
  } catch (err) {
    return { problems: [toFailure(err).message] };
  }
}

function materializeTempWorld(slug: string, baseDir: string, textFiles: Map<string, string>): { root: string; folder: string; cleanup: () => void } {
  const root = mkdtempSync(join(dirname(baseDir), ".covel-studio-tmp-"));
  const folder = join(root, slug);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (existsSync(baseDir)) {
    for (const name of readdirSync(baseDir)) {
      if (name === "world.json" || DATA_FILE.test(name)) continue;
      const src = join(baseDir, name);
      const st = lstatSync(src);
      if (!st.isSymbolicLink() && st.isFile() && SAFE_STATIC.test(name)) copyFileSync(src, join(folder, name));
    }
  }
  for (const [name, content] of textFiles) writeFileSync(join(folder, name), content);
  return { root, folder, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function readTitleFromManifest(baseDir: string, kind: StudioKind, lang: string, fallback: string): string {
  const file = kind === "theme" ? "theme.json" : kind === "plugin" ? "plugin.json" : "world.json";
  try {
    const mf = parseJson(readFileSync(join(baseDir, file), "utf8"), file) as { title?: Record<string, string> };
    return (mf.title && (pick(mf.title, lang) ?? Object.values(mf.title)[0])) || fallback;
  } catch {
    return fallback;
  }
}

export type StudioCommitRunner = <R>(
  commit: () => Promise<R> | R,
  afterCommit: (committed: R) => Promise<void> | void,
) => Promise<{ committed: R; reloadFailed?: boolean; reloadError?: string }>;

export type StudioManagerOptions = {
  packsDir: string;
  gamesPath?: string;
  modelsPath?: string;
  providerPlugins?: ProviderPluginManager;
  modelPlugin?: Plugin;
  runCommit?: StudioCommitRunner;
  writeMeta?: (target: string, content: string) => void;
};

/** Isolated Pack Studio kernel & draft manager (`studio.db` + `studio/<id>/base/` + append-only text patches) for World, Theme, and Plugin packs. */
export async function createStudioManager(options: StudioManagerOptions) {
  const ephemeral = !options.gamesPath || options.gamesPath === ":memory:";
  const studioDb = ephemeral ? ":memory:" : join(dirname(options.gamesPath!), "studio.db");
  const studioRoot = ephemeral ? mkdtempSync(join(dirname(resolve(options.packsDir)), ".covel-studio-")) : join(dirname(options.gamesPath!), "studio");
  mkdirSync(studioRoot, { recursive: true, mode: 0o700 });

  const store = ephemeral ? storageMemory() : storageSqlite(studioDb);
  const builtinPacks = findPacks();
  const builtinLoaded = await loadPlugins(builtinPacks);
  const studioTexts: Record<string, Texts> = existsSync(STUDIO_TEXTS_DIR) ? { "official.studio": readTexts(STUDIO_TEXTS_DIR) } : {};
  const previewCache = new Map<string, StudioPreviewResult>();
  const cachePreview = (key: string, value: StudioPreviewResult): StudioPreviewResult => {
    previewCache.delete(key);
    while (previewCache.size >= MAX_PREVIEW_CACHE) previewCache.delete(previewCache.keys().next().value!);
    previewCache.set(key, value);
    return value;
  };

  const makeLiveModel = (): Plugin => options.modelPlugin ?? models(readLiveModelSource(options.modelsPath, options.providerPlugins), { fallback: modelDemo() });
  // Share built-in + user theme packs while strictly restricting preview/playtest plugins to built-in official plugins.
  const studioThemePacks = () => ({ ...builtinPacks, themes: findPacks({ packs: options.packsDir }).themes });
  const mergeTempWorld = (slug: string, tmpRoot: string) => {
    const base = studioThemePacks();
    const single = findPacks({ packs: tmpRoot });
    return single.worlds.has(slug)
      ? { ...base, worlds: new Map([...base.worlds, [slug, single.worlds.get(slug)!]]) }
      : base;
  };

  const baseDirOf = (sessionId: string) => join(studioRoot, sessionId, "base");
  const metaPathOf = (sessionId: string) => join(studioRoot, sessionId, "meta.json");
  const bookPathOf = (sessionId: string) => (SESSION_ID_RE.test(sessionId) ? join(studioRoot, sessionId, "book.md") : "");
  const hasBookFile = (sessionId: string) => { const p = bookPathOf(sessionId); return Boolean(p && existsSync(p)); };
  const readBookSections = (sessionId: string) => (hasBookFile(sessionId) ? parseMarkdownSections(readFileSync(bookPathOf(sessionId), "utf8")) : undefined);
  const cleanBookBody = (body: string) => body.replace(/^##[^\n]*\n*/, "").replace(/^\\(?=#)/, "").trim();
  const readBookInfo = (sessionId: string, chapter?: number): StudioBookInfo | null => {
    const secs = readBookSections(sessionId);
    if (!secs?.length) return null;
    const overview = secs[0]!.body;
    const field = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, "m").exec(overview)?.[1]?.trim() ?? "";
    const chapters = secs.slice(1).map((s, i) => {
      const flat = cleanBookBody(s.body).replace(/\s+/g, " ");
      return {
        index: i + 1,
        title: s.heading.replace(/^\d+\.\s*/, "").trim() || `Chapter ${i + 1}`,
        summary: flat.length <= 160 ? flat : `${flat.slice(0, 157)}...`,
      };
    });
    let content: string | undefined;
    if (chapter !== undefined) {
      const target = chapter >= 1 && chapter < secs.length ? secs[chapter] : undefined;
      if (!target) throw fail("not_found", `No chapter ${chapter} in attached book`);
      content = cleanBookBody(target.body);
    }
    return {
      title: field("Title") || secs[0]!.heading,
      author: field("Author"),
      language: field("Language") || "en",
      summary: field("Summary"),
      chapters,
      ...(content !== undefined ? { content } : {}),
    };
  };
  const listAvailableThemes = (language: string): StudioThemeOption[] => {
    const all = findPacks({ packs: options.packsDir }).themes;
    return [...all.values()]
      .sort((a, b) => (a.id === "default" ? -1 : b.id === "default" ? 1 : a.id.localeCompare(b.id)))
      .map(({ id, title, modes, settings }) => {
        const localized = localizeThemeSettings(settings, language) as Record<string, Json> | undefined;
        return { id, title: pick(title, language) ?? Object.values(title)[0] ?? id, modes, ...(localized ? { settings: localized } : {}) };
      });
  };
  const pendingMeta = new Map<string, HostSessionMeta>();
  const readHostMeta = (sessionId: string): HostSessionMeta =>
    pendingMeta.get(sessionId) ?? (parseJson(readFileSync(metaPathOf(sessionId), "utf8"), "meta.json") as HostSessionMeta);
  const writeHostMeta = (sessionId: string, meta: HostSessionMeta) => {
    const target = metaPathOf(sessionId), content = `${JSON.stringify(meta, null, 2)}\n`, tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      mkdirSync(join(studioRoot, sessionId), { recursive: true, mode: 0o700 });
      if (options.writeMeta) options.writeMeta(target, content);
      else { writeFileSync(tmp, content, { mode: 0o600 }); renameSync(tmp, target); }
      pendingMeta.delete(sessionId);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch {}
      if (error instanceof CovelError) throw error;
      throw fail("unavailable", `Could not update studio metadata: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const guideCatalogText = listStudioGuides().map((g) => `- ${g.id}: ${g.title} [${g.sections.slice(0, 6).join(", ")}]`).join("\n");

  const withTempWorld = async <T>(meta: StudioMeta, text: Map<string, string>, fn: (tmp: { root: string; folder: string }) => Promise<T>): Promise<T> => {
    const tmp = materializeTempWorld(meta.slug, baseDirOf(meta.sessionId), text);
    try { return await fn(tmp); } finally { tmp.cleanup(); }
  };
  const openTempGame = async (meta: StudioMeta, tmp: { root: string; folder: string }, language: string, id: string, useRealModel = false) => {
    const lang = canonicalLanguage(language);
    const { start } = await loadWorld(tmp.folder, lang, [], mergeTempWorld(meta.slug, tmp.root));
    const tempKernel = createKernel({ plugins: [storageMemory(), useRealModel ? makeLiveModel() : modelDemo(), ...builtinLoaded.plugins], texts: builtinLoaded.texts });
    const game = await tempKernel.create({ id, ...start, first: undefined, language: lang });
    return { game, start, lang };
  };

  const runPreview = async (meta: StudioMeta, patches: readonly StudioPatch[], language: string): Promise<StudioPreviewResult> => {
    const { text, binaries } = overlayTextFiles(baseDirOf(meta.sessionId), meta.kind, patches);
    const fileCount = text.size + binaries.length;
    const tStudio = (key: string, values?: Record<string, string | number>) =>
      translate(studioTexts["official.studio"] ?? {}, language, key, values) ?? key;
    const filesCard = buildDraftFilesBlock(text, binaries, tStudio);

    if (meta.kind === "theme") {
      const checked = validateThemeDraft(text, new Set(binaries.map((b) => b.path)));
      const localizedSettings = localizeThemeSettings(checked.manifest?.settings, language) as Record<string, Json> | undefined;
      return {
        status: [], panel: [filesCard], relations: EMPTY_RELATIONS, problems: checked.problems, plugins: [], fileCount,
        themeModes: checked.manifest?.modes ?? ["dark"], ...(localizedSettings ? { themeSettings: localizedSettings } : {}),
      };
    }

    if (meta.kind === "plugin") {
      // Purely static analysis: NEVER executes guest plugin code automatically during chat or preview.
      const checked = validatePluginDraftStatic(text);
      return {
        status: [], panel: [filesCard], relations: EMPTY_RELATIONS, problems: checked.problems, plugins: [], fileCount,
        ...(checked.digest ? { digest: checked.digest } : {}), uses: checked.uses, sensitive: checked.sensitive,
      };
    }

    const themePacks = studioThemePacks();
    const themeDigest = createHash("sha1")
      .update(JSON.stringify([...themePacks.themes.values()].sort((a, b) => a.id.localeCompare(b.id)).map((t) => [t.id, t.modes, t.settings ?? null])))
      .digest("hex").slice(0, 12);
    const digest = createHash("sha1").update(JSON.stringify(patches)).digest("hex").slice(0, 12);
    const cacheKey = `${meta.sessionId}:${patches.length}:${digest}:${language}:${themeDigest}`;
    const hit = previewCache.get(cacheKey);
    if (hit) return hit;

    const parsed = parseWorldDraft(text);
    if (!parsed.pack) return { status: [], panel: [filesCard], relations: EMPTY_RELATIONS, problems: parsed.problems, plugins: [], fileCount };
    const { manifest } = parsed.pack;
    const worldThemeMeta = {
      ...(manifest.theme ? { worldTheme: manifest.theme } : {}),
      ...(manifest.themeSettings ? { worldThemeSettings: manifest.themeSettings as Record<string, Json> } : {}),
    };
    const externalPlugins = manifest.plugins.filter((id) => !builtinPacks.plugins.has(id));
    const problems = [
      ...precheckPack(parsed.pack, themePacks),
      ...externalPlugins.map((id) => `External plugin "${id}" is not executed in Studio preview and requires explicit verification before play`),
    ];
    if (problems.length > 0) {
      return cachePreview(cacheKey, { status: [], panel: [filesCard], relations: EMPTY_RELATIONS, problems, plugins: manifest.plugins, fileCount, ...worldThemeMeta });
    }

    try {
      return await withTempWorld(meta, text, async (tmp) => {
        const { game: previewGame, start, lang } = await openTempGame(meta, tmp, language, "studio-preview");
        const rawViews = await previewGame.views();
        const status = rawViews.filter((v) => v.place === "status").map((v) => ({ plugin: v.plugin, block: previewGame.render(v, lang) as Json }));
        const livePanel = rawViews.filter((v) => v.place === "panel").map((v) => ({ plugin: v.plugin, block: previewGame.render(v, lang) as Json }));
        const inspector = buildWorldInspectorPanels({ manifest, settings: start.settings, lang, existingPanelPlugins: new Set(livePanel.map((p) => p.plugin)), t: tStudio });
        const byPlugin = new Map<string, StudioPanelItem[]>();
        for (const item of [...livePanel, ...inspector.filter((p) => p.plugin !== "official.studio")]) {
          const list = byPlugin.get(item.plugin);
          if (list) list.push(item); else byPlugin.set(item.plugin, [item]);
        }
        const orderedIds = [...new Set([manifest.main, ...byPlugin.keys()])];
        const panel: StudioPanelItem[] = [...inspector.filter((p) => p.plugin === "official.studio"), filesCard, ...orderedIds.flatMap((id) => byPlugin.get(id) ?? [])];
        let relData: StudioPreviewResult["relations"] = EMPTY_RELATIONS;
        const relationsPlugin = previewGame.plugins().find((p) => p.on && p.provides.includes("relations@1"))?.id;
        if (relationsPlugin) {
          const relRes = await previewGame.call("relations@1/list", null);
          if (relRes.ok && relRes.value && typeof relRes.value === "object" && "nodes" in relRes.value) relData = relRes.value as StudioPreviewResult["relations"];
        }
        const out: StudioPreviewResult = { status, panel, relations: relData, ...(relationsPlugin ? { relationsPlugin } : {}), problems: [], plugins: manifest.plugins, fileCount, ...worldThemeMeta };
        return cachePreview(cacheKey, out);
      });
    } catch (err) {
      return { status: [], panel: [filesCard], relations: EMPTY_RELATIONS, problems: [toFailure(err).message], plugins: manifest.plugins, fileCount, ...worldThemeMeta };
    }
  };

  const checkWorldSnapshot = async (meta: StudioMeta, text: Map<string, string>): Promise<{ ok: boolean; problems: string[] }> => {
    const parsed = parseWorldDraft(text);
    if (!parsed.pack) return { ok: false, problems: parsed.problems };
    const themePacks = studioThemePacks();
    const preErrs = precheckPack(parsed.pack, themePacks);
    if (preErrs.length > 0) return { ok: false, problems: preErrs };
    try {
      return await withTempWorld(meta, text, async (tmp) => {
        const single = findPacks({ packs: tmp.root });
        if (single.errors.size > 0 || !single.worlds.has(meta.slug)) {
          return { ok: false, problems: [...single.errors.values()].map((m) => m.replaceAll(tmp.root, "<draft>")) };
        }
        const { problems } = await checkPack({ ...themePacks, worlds: new Map([...themePacks.worlds, [meta.slug, single.worlds.get(meta.slug)!]]) }, tmp.folder);
        return { ok: problems.length === 0, problems: problems.map((m) => m.replaceAll(tmp.root, "<draft>")) };
      });
    } catch (err) {
      return { ok: false, problems: [toFailure(err).message] };
    }
  };

  const runFullCheck = async (meta: StudioMeta, patches: readonly StudioPatch[]): Promise<{ ok: boolean; problems: string[] }> => {
    const { text, binaries } = overlayTextFiles(baseDirOf(meta.sessionId), meta.kind, patches);
    if (meta.kind === "theme") { const c = validateThemeDraft(text, new Set(binaries.map((b) => b.path))); return { ok: c.ok, problems: c.problems }; }
    if (meta.kind === "plugin") { const c = validatePluginDraftStatic(text); return { ok: c.ok, problems: c.problems }; }
    return checkWorldSnapshot(meta, text);
  };

  const runPlaytest = async (meta: StudioMeta, patches: readonly StudioPatch[], language: string, useRealModel?: boolean) => {
    if (meta.kind !== "world") return { ok: false, opening: "", problems: ["Playtest is only available for world drafts"] };
    const { text } = overlayTextFiles(baseDirOf(meta.sessionId), "world", patches);
    const checked = await checkWorldSnapshot(meta, text);
    if (!checked.ok) return { ok: false, opening: "", problems: checked.problems };
    try {
      return await withTempWorld(meta, text, async (tmp) => {
        const { game: testGame, lang } = await openTempGame(meta, tmp, language, "studio-playtest", useRealModel);
        const res = await testGame.resume();
        if (res && !res.ok) return { ok: false, opening: "", problems: [res.error.message] };
        const opening = testGame.steps().flatMap((s) => s.shows.map((sh) => testGame.render(sh, lang)))
          .filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n\n").trim();
        return { ok: true, opening: opening || "(opening succeeded with no prose)", problems: [] };
      });
    } catch (err) {
      return { ok: false, opening: "", problems: [toFailure(err).message] };
    }
  };

  const hostPlugin = studioPlugin({
    guideCatalog(meta) {
      const secs = readBookSections(meta.sessionId);
      if (!secs?.length) return guideCatalogText;
      return `${guideCatalogText}\n- book: Attached source book reference (read-only, never exported to the pack; call read_guide with topic "book" for TOC or a chapter number such as "1")`;
    },
    readGuide(meta, topic, section) {
      if (topic.trim() === "book") {
        const secs = readBookSections(meta.sessionId);
        if (secs?.length) {
          const numMatch = section ? /^(\d+)\.?$/.exec(section.trim()) : null;
          if (numMatch) {
            const idx = Number(numMatch[1]);
            const target = idx >= 1 && idx < secs.length ? secs[idx] : undefined;
            return target ? target.body.slice(0, 10_000) : `No chapter ${numMatch[1]} in "book". Available: 1-${secs.length - 1}`;
          }
          return readMarkdownSections(secs, "book", section);
        }
      }
      return readStudioGuide(topic, section);
    },
    inspectSchema: (id) => inspectStudioSchema(options.packsDir, id),
    listFiles(meta, patches) {
      const { text, binaries } = overlayTextFiles(baseDirOf(meta.sessionId), meta.kind, patches);
      return [
        ...[...text.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, c]) => ({ path, kind: "text" as const, bytes: Buffer.byteLength(c, "utf8") })),
        ...binaries,
      ];
    },
    readFile(meta, patches, path, startLine, endLine) {
      const { text } = overlayTextFiles(baseDirOf(meta.sessionId), meta.kind, patches);
      const content = text.get(path);
      if (content === undefined) return `File not found: ${path}`;
      const lines = content.split("\n");
      const from = Math.max(1, startLine ?? 1);
      const to = Math.min(lines.length, endLine ?? from + 199);
      return lines.slice(from - 1, to).map((line, i) => `${from + i}: ${line}`).join("\n");
    },
    readFileRaw(meta, patches, path) {
      const { text } = overlayTextFiles(baseDirOf(meta.sessionId), meta.kind, patches);
      const content = text.get(path);
      if (content === undefined) throw fail("not_found", `File not found: ${path}`);
      return content;
    },
    hasBook(meta) {
      return meta.kind === "world" && hasBookFile(meta.sessionId);
    },
    readBook(meta, chapter) {
      return meta.kind === "world" ? readBookInfo(meta.sessionId, chapter) : null;
    },
    availableThemes: listAvailableThemes,
    validateEdit(meta, patches, changes) {
      const { text } = overlayTextFiles(baseDirOf(meta.sessionId), meta.kind, patches);
      const next = new Map(text);
      const reserveBook = meta.kind === "world" && hasBookFile(meta.sessionId);
      for (const ch of changes) {
        if (meta.kind === "world") {
          if (reserveBook && ch.path.toLowerCase() === "book.md") return 'Path "book.md" is reserved for the attached read-only source book';
          if (ch.path !== "world.json" && !DATA_FILE.test(ch.path)) return `Invalid path "${ch.path}": world packs only allow world.json and pure-data .md/.txt/.json files`;
          if (ch.path === "world.json" && ch.content === null) return "Cannot delete world.json";
        } else if (meta.kind === "theme") {
          if (ch.path !== "theme.json" && ch.path !== "theme.css") return `Invalid path "${ch.path}": theme packs only allow theme.json and theme.css`;
          if (ch.content === null) return `Cannot delete ${ch.path}`;
        } else {
          if (!isAllowedPluginDraftPath(ch.path)) return `Invalid plugin path "${ch.path}"`;
          if ((ch.path === "plugin.json" || ch.path === "index.ts") && ch.content === null) return `Cannot delete ${ch.path}`;
        }
        if (ch.content !== null) {
          if (Buffer.byteLength(ch.content, "utf8") > MAX_DATA_FILE_BYTES) return `${ch.path} exceeds ${MAX_DATA_FILE_BYTES} bytes`;
          if (ch.path.endsWith(".json")) {
            try { JSON.parse(ch.content); } catch { return `${ch.path}: invalid JSON syntax`; }
          }
          next.set(ch.path, ch.content);
        } else {
          next.delete(ch.path);
        }
      }
      const maxFiles = meta.kind === "plugin" ? 32 : MAX_DATA_FILES + 1;
      if (next.size > maxFiles) return `Too many draft files (max ${maxFiles})`;
      return null;
    },
    checkDraft: runFullCheck,
    previewDraft: runPreview,
    playtestDraft: runPlaytest,
    dryRunDraft(meta, patches, confirmDigest, language) {
      if (meta.kind !== "plugin") throw fail("not_allowed", "Dry-run is only available for plugin drafts");
      const { text } = overlayTextFiles(baseDirOf(meta.sessionId), "plugin", patches);
      return runPluginDryRun(text, confirmDigest, language, builtinLoaded.plugins, builtinLoaded.texts);
    },
  });

  const studioSupportIds = new Set(["official.agent", "official.watch"]);
  const studioSupportPlugins = builtinLoaded.plugins.filter((p) => studioSupportIds.has(p.id));
  const studioSupportTexts = Object.fromEntries(Object.entries(builtinLoaded.texts).filter(([id]) => studioSupportIds.has(id)));
  const kernel: Kernel = createKernel({
    plugins: [store, makeLiveModel(), hostPlugin, ...studioSupportPlugins],
    texts: { ...studioTexts, ...studioSupportTexts },
  });
  const openSessions = new Map<string, Game>();
  const sessionQueues = new Map<string, Promise<unknown>>();
  const withSessionLock = <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = sessionQueues.get(sessionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    sessionQueues.set(sessionId, tail);
    void tail.finally(() => { if (sessionQueues.get(sessionId) === tail) sessionQueues.delete(sessionId); });
    return run;
  };
  const openSession = async (id: string): Promise<Game> => {
    const cached = openSessions.get(id);
    if (cached) return cached;
    const game = await kernel.open(id);
    openSessions.set(id, game);
    return game;
  };

  async function createSession(rawInput: CreateStudioInput): Promise<{ id: string; slug: string; kind: StudioKind; title: string }> {
    const input = createStudioReqSchema.parse(rawInput);
    if ((input.book || input.prompt) && (input.kind !== "world" || input.mode !== "blank")) {
      throw fail("invalid_input", "Book or prompt seed is only supported for new world drafts");
    }
    const lang = canonicalLanguage(input.language ?? input.book?.language ?? "en");
    const root = assertRealPacksDir(options.packsDir, true);
    const packs = findPacks({ packs: root });
    const existingList = await kernel.list();
    const existingIds = new Set(existingList.map((g) => g.game));
    const activeDraftSlugs = new Set(existingList.map((g) => studioOriginSchema.safeParse(g.origin).data?.slug?.toLowerCase()).filter((s): s is string => Boolean(s)));
    const builtinWorlds = new Set(existsSync(worldsFolder) ? readdirSync(worldsFolder).map((n) => n.toLowerCase()) : []);
    const builtinThemes = new Set(existsSync(themesFolder) ? readdirSync(themesFolder).map((n) => n.toLowerCase()) : []);

    let targetSlug: string;
    let targetMode: "create" | "update" = "create";
    let expectedVersion: string | undefined;
    let sourceFolder: string | undefined;
    let sourceSlug: string | undefined;

    const assertFreeSlug = (slug: string, label: string) => {
      if (readdirSync(root).some((n) => n.toLowerCase() === slug.toLowerCase())) throw fail("conflict", `${label} "${slug}" already exists`);
    };
    const needSource = (verb: string) => {
      if (!input.sourceSlug) throw fail("invalid_input", `sourceSlug is required when ${verb} a ${input.kind}`);
      return input.sourceSlug;
    };
    const resolveNewSlug = (ensure: (s: string) => string, slugify: (s: string) => string, fallback: string, reserved: ReadonlySet<string>, label: string) => {
      const slug = input.slug ? ensure(slugify(input.slug)) : pickFreePackSlug(root, fallback, reserved);
      assertFreeSlug(slug, label);
      return slug;
    };

    if (input.kind === "plugin") {
      if (input.mode === "clone") throw fail("not_allowed", "Plugin cloning is not supported; create a new plugin or edit an existing pack");
      if (input.mode === "edit") {
        const srcId = needSource("editing");
        const byId = packs.plugins.get(srcId);
        const candidateFolder = byId ? byId.folder : join(root, ensurePluginPackSlug(srcId));
        if (!isEditablePluginPack(candidateFolder, root)) throw fail("not_allowed", `Plugin "${srcId}" is not an editable user pack`);
        targetSlug = basename(candidateFolder);
        sourceFolder = candidateFolder; sourceSlug = byId?.id ?? targetSlug; targetMode = "update";
        expectedVersion = packFolderVersion(root, targetSlug);
      } else {
        targetSlug = resolveNewSlug(ensurePluginPackSlug, slugifyWorld, "custom-plugin", activeDraftSlugs, "Plugin pack");
      }
    } else {
      const isWorld = input.kind === "world";
      const map = isWorld ? packs.worlds : packs.themes;
      const ensure = isWorld ? ensureSlug : ensureThemeSlug;
      const slugify = isWorld ? slugifyWorld : slugifyTheme;
      const isEditable = isWorld ? isEditableWorldPack : isEditableThemePack;
      const versionOf = isWorld ? worldPackVersion : packFolderVersion;
      const reserved = new Set([...(isWorld ? builtinWorlds : builtinThemes), ...activeDraftSlugs]);
      const label = isWorld ? "World pack" : "Theme pack";
      const cap = isWorld ? "World" : "Theme";
      if (input.mode === "edit") {
        targetSlug = ensure(needSource("editing"));
        const entry = map.get(targetSlug);
        if (!entry || !isEditable(entry.folder, root)) throw fail("not_allowed", `${cap} "${targetSlug}" is not an editable user pack`);
        sourceFolder = entry.folder; sourceSlug = targetSlug; targetMode = "update";
        expectedVersion = versionOf(root, targetSlug);
      } else if (input.mode === "clone") {
        const src = map.get(needSource("cloning"));
        if (!src) throw fail("not_found", `${cap} "${input.sourceSlug}" not found`);
        sourceFolder = src.folder; sourceSlug = src.id;
        targetSlug = resolveNewSlug(ensure, slugify, isWorld ? `${src.id}-custom` : slugifyTheme(`${src.id}-custom`), reserved, label);
      } else {
        targetSlug = resolveNewSlug(ensure, slugify, isWorld ? (input.book ? slugifyWorld(input.book.title, "book") : "new-world") : "custom-theme", reserved, label);
      }
    }

    const sessionId = shortId(`studio-${targetSlug}`, (id) => existingIds.has(id) || existsSync(join(studioRoot, id)));
    const sessionDir = join(studioRoot, sessionId);
    const baseDir = baseDirOf(sessionId);
    const cloneTexts = input.mode === "clone" ? studioTexts["official.studio"] : undefined;
    try {
      if (input.kind === "world") {
        if (sourceFolder) {
          copyWorldSnapshot(sourceFolder, baseDir, input.mode === "clone" && sourceSlug ? { from: sourceSlug, to: targetSlug } : undefined);
          remixManifestTitle(join(baseDir, "world.json"), cloneTexts);
        } else {
          writeBlankWorldSnapshot(baseDir, targetSlug, lang, input.gameplay ?? "chronicle", studioTexts["official.studio"] ?? {}, builtinLoaded.plugins, { book: input.book, prompt: input.prompt });
          if (input.book) writeFileSync(bookPathOf(sessionId), formatBookReference(input.book, input.prompt), { mode: 0o600 });
        }
      } else if (input.kind === "theme") {
        if (sourceFolder) copyThemeSnapshot(sourceFolder, baseDir, cloneTexts);
        else writeBlankThemeSnapshot(baseDir, targetSlug, lang, studioTexts["official.studio"] ?? {});
      } else {
        if (sourceFolder) copyPluginSnapshot(sourceFolder, baseDir);
        else writeBlankPluginSnapshot(baseDir, targetSlug, lang);
      }

      writeHostMeta(sessionId, { targetMode, targetSlug, ...(expectedVersion ? { expectedVersion } : {}), kind: input.kind });
      const title = readTitleFromManifest(baseDir, input.kind, lang, targetSlug);
      const game = await kernel.create({
        id: sessionId,
        main: "official.studio",
        plugins: ["official.studio", ...studioSupportPlugins.map((p) => p.id)],
        language: lang,
        origin: { studio: true, kind: input.kind, slug: targetSlug, ...(sourceSlug ? { sourceSlug } : {}) },
        settings: {
          "official.studio": { kind: input.kind, slug: targetSlug, language: lang, sessionId, ...(sourceSlug ? { sourceSlug } : {}) },
          ...(studioSupportPlugins.some((p) => p.id === "official.watch") ? { "official.watch": { autoReview: false } } : {}),
        },
      });
      await kernel.rename(sessionId, title);
      openSessions.set(sessionId, game);
      return { id: sessionId, slug: targetSlug, kind: input.kind, title };
    } catch (error) {
      openSessions.delete(sessionId);
      pendingMeta.delete(sessionId);
      try { await kernel.remove(sessionId); } catch {}
      try { rmSync(sessionDir, { recursive: true, force: true }); } catch {}
      throw error;
    }
  }

  async function listSessions(): Promise<StudioSummary[]> {
    return (await kernel.list()).map(({ game, time, origin, title }) => {
      const parsed = studioOriginSchema.safeParse(origin).data;
      return {
        id: game,
        slug: parsed?.slug ?? game,
        kind: parsed?.kind ?? "world",
        title: title ?? parsed?.slug ?? game,
        time,
        ...(parsed?.sourceSlug ? { sourceSlug: parsed.sourceSlug } : {}),
      };
    });
  }

  async function renderThemePreview(
    sessionId: string,
    opts: { nonce: string; mode?: "dark" | "light"; safeMode?: boolean; settings?: Record<string, ThemeSettingValue>; language?: string; theme?: string },
  ): Promise<string> {
    const game = await openSession(sessionId);
    const statusRes = await game.call("studio@1/status", null);
    if (!statusRes.ok) throw fail(statusRes.error.code, statusRes.error.message);
    const st = statusRes.value as { kind: StudioKind; slug: string; language: string; patches: StudioPatch[] };
    const lang = canonicalLanguage(opts.language ?? st.language);
    if (st.kind === "theme") {
      const { text, binaries } = overlayTextFiles(baseDirOf(sessionId), "theme", st.patches);
      const checked = validateThemeDraft(text, new Set(binaries.map((b) => b.path)));
      const title = (checked.manifest?.title && (pick(checked.manifest.title, lang) ?? Object.values(checked.manifest.title)[0])) || st.slug;
      const allowedModes = checked.manifest?.modes ?? ["dark"];
      const mode = opts.mode && allowedModes.includes(opts.mode) ? opts.mode : allowedModes[0]!;
      return renderThemePreviewHtml({
        nonce: opts.nonce,
        title,
        language: lang,
        texts: studioTexts["official.studio"],
        mode,
        css: checked.css ?? "",
        cssValid: checked.ok,
        safeMode: Boolean(opts.safeMode),
        specs: checked.manifest?.settings,
        settings: opts.settings,
        problems: checked.problems,
      });
    }
    if (st.kind !== "world") throw fail("not_allowed", "Theme preview is only available for world and theme drafts");
    const { text } = overlayTextFiles(baseDirOf(sessionId), "world", st.patches);
    const parsed = parseWorldDraft(text);
    const manifest = parsed.pack?.manifest;
    const title = (manifest?.title && (pick(manifest.title, lang) ?? Object.values(manifest.title)[0])) || st.slug;
    const draftThemeId = manifest?.theme || "default";
    const targetThemeId = opts.theme && opts.theme !== "__default__" ? opts.theme : draftThemeId;
    const allThemes = findPacks({ packs: options.packsDir }).themes;
    const themePack = allThemes.get(targetThemeId) ?? allThemes.get("default");
    const themeCss = themePack ? readFileSync(join(themePack.folder, "theme.css"), "utf8") : "";
    const themeStatics = themePack ? new Set(readdirSync(themePack.folder)) : new Set<string>();
    const cssProblems = validateThemeCss(themeCss, themeStatics);
    const allowedModes = themePack?.modes ?? ["dark", "light"];
    const mode = opts.mode && allowedModes.includes(opts.mode) ? opts.mode : allowedModes[0]!;
    const settings = opts.settings ?? (targetThemeId === draftThemeId ? (manifest?.themeSettings as Record<string, ThemeSettingValue> | undefined) : undefined);
    const sample = extractWorldPreviewSample(manifest, text, lang);
    return renderThemePreviewHtml({
      nonce: opts.nonce,
      title,
      language: lang,
      texts: studioTexts["official.studio"],
      mode,
      css: themeCss,
      cssValid: cssProblems.length === 0,
      safeMode: Boolean(opts.safeMode),
      specs: themePack?.settings,
      settings,
      problems: cssProblems,
      sample,
    });
  }

  async function saveSession(sessionId: string, opts: { expectedSeen?: number; language?: string } = {}) {
    return withSessionLock(sessionId, async () => {
      const game = await openSession(sessionId);
      const checkSeen = () => {
        const curSeen = game.steps().at(-1)?.seq ?? 0;
        if (opts.expectedSeen !== undefined && curSeen !== opts.expectedSeen) {
          throw fail("conflict", "Studio draft changed while saving; refresh and try again");
        }
        return curSeen;
      };
      const beforeSeen = checkSeen();
      const statusRes = await game.call("studio@1/status", null);
      if (!statusRes.ok) throw fail(statusRes.error.code, statusRes.error.message);
      const capturedSeen = game.steps().at(-1)?.seq ?? 0;
      if (capturedSeen !== beforeSeen) throw fail("conflict", "Studio draft changed while saving; refresh and try again");
      const assertUnchangedAtCommit = () => {
        if ((game.steps().at(-1)?.seq ?? 0) !== capturedSeen) {
          throw fail("conflict", "Studio draft changed while saving; refresh and try again");
        }
      };
      const st = statusRes.value as { slug: string; patches: StudioPatch[]; language: string };
      const hostMeta = readHostMeta(sessionId);
      type CommittedPack = EditablePackCommitResult & { pluginId?: string; digest?: string; uses?: string[]; needsConsent?: true };
      const commonOpts = { mode: hostMeta.targetMode, gamesFile: options.gamesPath, expectedVersion: hostMeta.expectedVersion, beforeCommit: assertUnchangedAtCommit };
      let staged: { commit: () => CommittedPack; cleanup: () => void };

      if (hostMeta.kind === "theme") {
        const { text, binaries } = overlayTextFiles(baseDirOf(sessionId), "theme", st.patches);
        staged = stageThemeDraft(options.packsDir, hostMeta.targetSlug, baseDirOf(sessionId), text, new Set(binaries.map((b) => b.path)), commonOpts);
      } else if (hostMeta.kind === "plugin") {
        const { text } = overlayTextFiles(baseDirOf(sessionId), "plugin", st.patches);
        staged = stagePluginDraft(options.packsDir, hostMeta.targetSlug, text, commonOpts);
      } else {
        const { text } = overlayTextFiles(baseDirOf(sessionId), "world", st.patches);
        if (hasBookFile(sessionId) && [...text.keys()].some((k) => k.toLowerCase() === "book.md")) {
          throw fail("invalid_input", 'Draft cannot export reserved "book.md" file');
        }
        const parsed = parseWorldDraft(text);
        if (!parsed.pack) throw fail("invalid_input", parsed.problems.join("\n"));
        const res = await stageAndValidate(options.packsDir, hostMeta.targetSlug, parsed.pack, { ...commonOpts, extraStaticDir: baseDirOf(sessionId) });
        if (!res.ok) throw fail("invalid_input", res.problems.join("\n"));
        staged = res;
      }

      let cleanupPending = staged.cleanup, title = "", reloadFailed = false, reloadError: string | undefined;
      const doCommit = (): CommittedPack => { const run = staged.commit; cleanupPending = () => {}; return run(); };
      const afterCommit = async (res: CommittedPack) => {
        const nextMeta: HostSessionMeta = { ...hostMeta, targetMode: "update", expectedVersion: res.version };
        pendingMeta.set(sessionId, nextMeta);
        title = pick(res.title, opts.language ?? st.language) ?? Object.values(res.title)[0] ?? res.id;
        // Persist session targetMode + lock-captured expectedVersion immediately after disk commit, before runtime reload.
        writeHostMeta(sessionId, nextMeta);
        try { await kernel.rename(sessionId, title); } catch {}
      };
      let committed: CommittedPack;
      try {
        if (options.runCommit) ({ committed, reloadFailed = false, reloadError } = await options.runCommit(doCommit, afterCommit));
        else {
          committed = doCommit();
          try { await afterCommit(committed); }
          catch (err) { reloadFailed = true; reloadError = toFailure(err).message; }
        }
      } finally { cleanupPending(); }
      return { ...committed, kind: hostMeta.kind, title, ...(reloadFailed ? { reloadFailed: true as const, reloadError } : {}) };
    });
  }

  async function syncSession(sessionId: string): Promise<void> {
    return withSessionLock(sessionId, async () => {
      await openSession(sessionId);
      const pending = pendingMeta.get(sessionId);
      if (pending) writeHostMeta(sessionId, pending);
    });
  }

  async function removeSession(sessionId: string): Promise<void> {
    if (!SESSION_ID_RE.test(sessionId)) throw fail("not_found", "Studio session not found");
    return withSessionLock(sessionId, async () => {
      const exists = (await kernel.list()).some((g) => g.game === sessionId);
      if (!exists) throw fail("not_found", "Studio session not found");
      const sessionDir = resolve(studioRoot, sessionId);
      if (dirname(sessionDir) !== resolve(studioRoot)) throw fail("not_allowed", "Invalid studio session path");
      openSessions.delete(sessionId);
      pendingMeta.delete(sessionId);
      await kernel.remove(sessionId);
      rmSync(sessionDir, { recursive: true, force: true });
    });
  }

  return {
    kernel,
    createSession,
    openSession,
    listSessions,
    renderThemePreview,
    saveSession,
    syncSession,
    removeSession,
    previewCacheSize: () => previewCache.size,
    async close() {
      openSessions.clear();
      previewCache.clear();
      if ("close" in store && typeof store.close === "function") await store.close();
      if (ephemeral) rmSync(studioRoot, { recursive: true, force: true });
    },
  };
}

export type StudioManager = Awaited<ReturnType<typeof createStudioManager>>;
