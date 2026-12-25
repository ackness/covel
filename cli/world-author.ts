import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { canonicalLanguage, createKernel, definePlugin, fail, main as mainContract, pick, type Json, type Plugin } from "#kernel";
import type { SchemaNode, WorldEditorState } from "../web/messages.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models } from "../plugins/models/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { DATA_FILE, WORLD_SLUG, worldAuthor, worldPackSchema, type WorldPackData } from "../plugins/world-author/index.ts";
import { checkPack } from "./check.ts";
import { EXCLUSIVE_SLOTS, loadGameplayPacks } from "./gameplay.ts";
import { readModelsConfig, readSavedKeys } from "./models.ts";
import { findPacks, missing, parseJson, worldsFolder, type Packs } from "./packs.ts";
import { loadPlugins } from "./plugins.ts";
import { createProxyScrubber, resolveProxyFetch } from "./proxy.ts";

const CODE_FILE = /\.(?:[cm]?[tj]s)$/i;
const SAFE_STATIC = /^[\w-]+(?:\.[\w-]+)*\.(?:webp|png|jpg|css)$/i;
const stubMain = definePlugin({ id: "author.session" }).provide(mainContract, { respond: async () => null, takeOver: async () => null });
const builtinNames = () => new Set(existsSync(worldsFolder) ? readdirSync(worldsFolder).map((n) => n.toLowerCase()) : []);
const sanitize = (msg: string, ...roots: (string | undefined)[]) =>
  roots.reduce<string>((s, r) => (r ? s.replaceAll(r, "<pack>") : s), msg);

function ensureSlug(slug: string): string {
  if (!WORLD_SLUG.test(slug)) throw fail("invalid_input", "World id must use only letters, digits, hyphens and underscores");
  if (builtinNames().has(slug.toLowerCase())) throw fail("not_allowed", `Cannot modify built-in world "${slug}"`);
  return slug;
}

function assertRealPacksDir(packsDir: string, create = false): string {
  const root = resolve(packsDir);
  if (!existsSync(root)) {
    if (!create) throw fail("not_found", "Packs folder does not exist");
    mkdirSync(root, { recursive: true });
  }
  const st = lstatSync(root);
  if (st.isSymbolicLink() || !st.isDirectory()) throw fail("not_allowed", "Packs folder must be a regular directory");
  return root;
}

/** True iff folder is a user-owned pure-data world pack inside packsDir (never built-in or containing code). */
export function isEditableWorldPack(folder: string, packsDir?: string): boolean {
  if (!packsDir) return false;
  try {
    const root = resolve(packsDir);
    const full = resolve(folder);
    if (dirname(full) !== root || lstatSync(root).isSymbolicLink() || lstatSync(full).isSymbolicLink() || !lstatSync(full).isDirectory()) return false;
    const entries = readdirSync(full);
    if (!entries.includes("world.json") || entries.includes("plugin.json")) return false;
    for (const name of entries) {
      if (CODE_FILE.test(name)) return false;
      const st = lstatSync(join(full, name));
      if (st.isSymbolicLink() || !st.isFile()) return false;
    }
    return !("extends" in parseJson(readFileSync(join(full, "world.json"), "utf8"), "world.json"));
  } catch { return false; }
}

/** Reads an editable user pure-data world pack into structured data (reusable by G3 world editor). */
export function readWorldPackData(packsDir: string, slug: string): WorldPackData {
  ensureSlug(slug);
  const root = assertRealPacksDir(packsDir);
  const folder = join(root, slug);
  if (!existsSync(folder)) throw fail("not_found", `World pack "${slug}" not found`);
  if (!isEditableWorldPack(folder, root)) throw fail("not_allowed", `World pack "${slug}" is not an editable pure-data pack`);
  const manifest = parseJson(readFileSync(join(folder, "world.json"), "utf8"), "world.json");
  const files = Object.fromEntries(readdirSync(folder).filter((n) => n !== "world.json" && DATA_FILE.test(n)).map((n) => [n, readFileSync(join(folder, n), "utf8")]));
  return worldPackSchema.parse({ manifest, files });
}

function precheckPack(data: WorldPackData, packs: Packs): string[] {
  const errs: string[] = [];
  const { main, plugins } = data.manifest;
  if (!plugins.includes(main)) errs.push(`Main plugin ${main} must be listed in plugins`);
  if (plugins.filter((id) => EXCLUSIVE_SLOTS.main.includes(id)).length > 1) errs.push("Choose only one narrator plugin");
  if (plugins.filter((id) => EXCLUSIVE_SLOTS.combat.includes(id)).length > 1) errs.push("Choose only one combat plugin");
  const miss = missing(packs, plugins);
  if (miss) errs.push(miss);
  for (const [name, text] of Object.entries(data.files)) if (name.endsWith(".json")) try { JSON.parse(text); } catch { errs.push(`${name}: invalid JSON`); }
  return errs;
}

type SavedPack = { id: string; folder: string; files: string[]; title: Record<string, string> };
type StageResult = { problems: string[]; commit?: () => SavedPack; cleanup: () => void };

async function stageAndValidate(packsDir: string, slug: string, data: WorldPackData, opts: { mode: "create" | "update"; gamesFile?: string }): Promise<StageResult> {
  ensureSlug(slug);
  const parsed = worldPackSchema.parse(data);
  const root = assertRealPacksDir(packsDir, opts.mode === "create");
  const target = join(root, slug);
  if (opts.mode === "create" && readdirSync(root).some((n) => n.toLowerCase() === slug.toLowerCase())) throw fail("conflict", `World pack "${slug}" already exists`);
  if (opts.mode === "update" && !isEditableWorldPack(target, root)) throw fail("not_allowed", `World pack "${slug}" cannot be updated`);

  const packs = findPacks({ packs: root });
  const preErrs = precheckPack(parsed, packs);
  if (preErrs.length) return { problems: preErrs, cleanup: () => {} };

  const tmpRoot = mkdtempSync(join(dirname(root), ".covel-author-"));
  const staged = join(tmpRoot, slug);
  const cleanup = () => rmSync(tmpRoot, { recursive: true, force: true });
  try {
    mkdirSync(staged, { mode: 0o700 });
    if (opts.mode === "update")
      for (const name of readdirSync(target)) if (SAFE_STATIC.test(name) && !lstatSync(join(target, name)).isSymbolicLink()) copyFileSync(join(target, name), join(staged, name));
    writeFileSync(join(staged, "world.json"), JSON.stringify(parsed.manifest, null, 2) + "\n", { flag: "wx" });
    for (const [name, content] of Object.entries(parsed.files)) writeFileSync(join(staged, name), content, { flag: "wx" });
    const gamesDir = opts.gamesFile && opts.gamesFile !== ":memory:" ? dirname(resolve(opts.gamesFile)) : undefined;
    const single = findPacks({ packs: tmpRoot });
    if (single.errors.size > 0 || !single.worlds.has(slug)) {
      const problems = [...single.errors.values()].map((m) => sanitize(m, staged, tmpRoot, root, opts.gamesFile, gamesDir));
      cleanup();
      return { problems: problems.length ? problems : ["Invalid world manifest"], cleanup: () => {} };
    }
    const { problems } = await checkPack({ ...packs, worlds: new Map([...packs.worlds, [slug, single.worlds.get(slug)!]]) }, staged, opts.gamesFile);
    if (problems.length > 0) {
      cleanup();
      return { problems: problems.map((m) => sanitize(m, staged, tmpRoot, root, opts.gamesFile, gamesDir)), cleanup: () => {} };
    }
    return {
      problems: [],
      cleanup,
      commit: () => {
        let keepBackup = false;
        try {
          if (opts.mode === "create") {
            if (readdirSync(root).some((n) => n.toLowerCase() === slug.toLowerCase())) throw fail("conflict", `World pack "${slug}" already exists`);
            renameSync(staged, target);
          } else {
            const backup = join(tmpRoot, ".prev");
            renameSync(target, backup);
            try { renameSync(staged, target); } catch (err) {
              try { renameSync(backup, target); } catch { keepBackup = true; }
              throw err;
            }
          }
        } finally { if (!keepBackup) cleanup(); }
        return { id: slug, folder: target, files: ["world.json", ...Object.keys(parsed.files).sort()], title: parsed.manifest.title };
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Validates a pure-data world pack via checkPack and writes/swaps it atomically (reusable by G3 world editor). */
export async function saveWorldPackData(packsDir: string, slug: string, data: WorldPackData, opts: { mode: "create" | "update"; gamesFile?: string }) {
  const res = await stageAndValidate(packsDir, slug, data, opts);
  if (res.problems.length > 0 || !res.commit) throw fail("invalid_input", res.problems.join("\n"));
  return res.commit();
}

function pickFreeSlug(packsDir: string, base: string): string {
  const taken = new Set([...builtinNames(), ...(existsSync(packsDir) ? readdirSync(packsDir).map((n) => n.toLowerCase()) : [])]);
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`.toLowerCase())) return `${base}-${i}`;
  throw fail("conflict", "Could not choose a unique world id");
}

async function pluginSchemasFor(packsDir: string, ids: string[], gamesFile?: string): Promise<Record<string, Json>> {
  const packs = findPacks({ packs: existsSync(packsDir) ? packsDir : undefined });
  const { plugins } = await loadPlugins({ ...packs, plugins: new Map([...packs.plugins].filter(([k]) => ids.includes(k))) }, gamesFile);
  return Object.fromEntries(plugins.filter((p) => p.settings).map((p) => [p.id, z.toJSONSchema(p.settings!, { io: "input", unrepresentable: "any" }) as Json]));
}

const resolveModel = (modelsPath?: string, modelPlugin?: Plugin): Plugin =>
  modelPlugin ??
  models(
    () => {
      const config = readModelsConfig(modelsPath);
      return config
        ? { config, keys: modelsPath ? readSavedKeys(modelsPath) : {}, fetch: resolveProxyFetch(modelsPath), scrub: createProxyScrubber(modelsPath) }
        : {};
    },
    { fallback: modelDemo() },
  );

export type CommitWrap = <R>(fn: () => Promise<R> | R) => Promise<R>;

async function runAuthorCall(opts: { packsDir: string; mode: "create" | "update"; explicitSlug?: string; modelsPath?: string; gamesFile?: string; language: string; modelPlugin?: Plugin; commitWrap?: CommitWrap; method: "create" | "revise" | "translate"; input: Json }) {
  let pending: (() => SavedPack) | undefined;
  let cleanupPending = () => {};
  try {
    const kernel = createKernel({
      plugins: [
        storageSqlite(":memory:"),
        resolveModel(opts.modelsPath, opts.modelPlugin),
        worldAuthor(async (candidate, pack) => {
          cleanupPending();
          const finalSlug = opts.mode === "create" && !opts.explicitSlug ? pickFreeSlug(opts.packsDir, candidate) : candidate;
          const staged = await stageAndValidate(opts.packsDir, finalSlug, pack, { mode: opts.mode, gamesFile: opts.gamesFile });
          if (staged.problems.length === 0 && staged.commit) { pending = staged.commit; cleanupPending = staged.cleanup; }
          return { slug: finalSlug, problems: staged.problems };
        }),
        stubMain,
      ],
    });
    const game = await kernel.create({ id: "author", main: stubMain.id, plugins: [stubMain.id], language: opts.language });
    const res = await game.call(`world-author@1/${opts.method}`, opts.input);
    if (!res.ok) throw fail(res.error.code, res.error.message, { retryable: res.error.retryable });
    if (!pending) throw fail("internal", "World pack was not staged");
    const runCommit = () => {
      const done = pending!();
      cleanupPending = () => {};
      return done;
    };
    const committed = opts.commitWrap ? await opts.commitWrap(runCommit) : runCommit();
    return { ...committed, title: pick(committed.title, opts.language) ?? committed.id };
  } finally { cleanupPending(); }
}

export async function authorCreateWorld(opts: { packsDir: string; prompt: string; language?: string; gameplay?: string; slug?: string; modelsPath?: string; gamesFile?: string; modelPlugin?: Plugin; commitWrap?: CommitWrap }) {
  const language = canonicalLanguage(opts.language ?? "en");
  const root = assertRealPacksDir(opts.packsDir, true);
  if (opts.slug) {
    ensureSlug(opts.slug);
    if (readdirSync(root).some((n) => n.toLowerCase() === opts.slug!.toLowerCase())) throw fail("conflict", `World pack "${opts.slug}" already exists`);
  }
  const gp = loadGameplayPacks(findPacks({ packs: root })).find((p) => p.id === (opts.gameplay ?? "story"));
  if (!gp) throw fail("not_found", `Unknown gameplay pack "${opts.gameplay}"`);
  const schemas = await pluginSchemasFor(root, gp.plugins, opts.gamesFile);
  return runAuthorCall({
    packsDir: root, mode: "create", explicitSlug: opts.slug, modelsPath: opts.modelsPath, gamesFile: opts.gamesFile,
    language, modelPlugin: opts.modelPlugin, commitWrap: opts.commitWrap, method: "create",
    input: { prompt: opts.prompt, language, main: gp.main, plugins: gp.plugins, ...(opts.slug ? { slug: opts.slug } : {}), schemas },
  });
}

export async function authorReviseWorld(opts: { packsDir: string; slug: string; request: string; language?: string; modelsPath?: string; gamesFile?: string; modelPlugin?: Plugin; commitWrap?: CommitWrap }) {
  const language = canonicalLanguage(opts.language ?? "en");
  const current = readWorldPackData(opts.packsDir, opts.slug);
  const schemas = await pluginSchemasFor(opts.packsDir, current.manifest.plugins, opts.gamesFile);
  return runAuthorCall({
    packsDir: opts.packsDir, mode: "update", explicitSlug: opts.slug, modelsPath: opts.modelsPath, gamesFile: opts.gamesFile,
    language, modelPlugin: opts.modelPlugin, commitWrap: opts.commitWrap, method: "revise",
    input: { slug: opts.slug, request: opts.request, language, current, schemas },
  });
}

export const editorSubmitSchema = z.strictObject({
  language: z.string().trim().min(1),
  title: z.string().trim().min(1),
  summary: z.string().default(""),
  main: z.string().trim().min(1),
  first: z.string().trim().min(1).optional(),
  theme: z.string().trim().optional(),
  plugins: z.array(z.string().trim().min(1)).min(1).max(64),
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});
export type WorldEditorSubmit = z.output<typeof editorSubmitSchema>;

const fileRefOf = (raw: Json): string | Record<string, string> | undefined =>
  raw && typeof raw === "object" && !Array.isArray(raw) && "file" in raw && (typeof raw.file === "string" || (raw.file && typeof raw.file === "object" && !Array.isArray(raw.file)))
    ? (raw.file as string | Record<string, string>)
    : undefined;

function resolvePackLang(keys: string[], rawTag: string): string {
  const tag = canonicalLanguage(rawTag);
  if (keys.includes(tag)) return tag;
  const ci = keys.find((k) => k.toLowerCase() === tag.toLowerCase());
  if (ci) return ci;
  const base = tag.split("-")[0]!.toLowerCase();
  return keys.find((k) => k.toLowerCase() === base) ?? base;
}

function resolveSettingsForLang(pack: WorldPackData, lang: string): Record<string, Record<string, Json>> {
  const out: Record<string, Record<string, Json>> = {};
  for (const [pluginId, fields] of Object.entries(pack.manifest.settings)) {
    out[pluginId] = Object.fromEntries(Object.entries(fields).map(([field, raw]) => {
      const ref = fileRefOf(raw);
      const name = typeof ref === "string" ? ref : ref ? (ref[lang] ?? ref[lang.split("-")[0]!.toLowerCase()] ?? ref.en ?? Object.values(ref)[0]) : undefined;
      if (name && name in pack.files) return [field, name.endsWith(".json") ? (parseJson(pack.files[name]!, name) as Json) : pack.files[name]!];
      return [field, raw];
    }));
  }
  return out;
}

function applyEditorPatch(existing: WorldPackData, input: WorldEditorSubmit): WorldPackData {
  const lang = resolvePackLang(Object.keys(existing.manifest.title), input.language);
  const manifest = structuredClone(existing.manifest);
  const files: Record<string, string> = { ...existing.files };
  manifest.title[lang] = input.title;
  manifest.summary = { ...(manifest.summary ?? {}), [lang]: input.summary };
  manifest.main = input.main;
  manifest.plugins = [...new Set(input.plugins)];
  if (input.first && manifest.plugins.includes(input.first)) manifest.first = input.first; else delete manifest.first;
  if (input.theme) manifest.theme = input.theme; else delete manifest.theme;

  const nextSettings: Record<string, Record<string, Json>> = {};
  for (const pluginId of manifest.plugins) {
    const prevFields = existing.manifest.settings[pluginId] ?? {};
    const fields: Record<string, Json> = {};
    for (const [field, value] of Object.entries(input.settings[pluginId] ?? {})) {
      const prevRaw =
        prevFields[field] !== undefined
          ? prevFields[field]!
          : pluginId === manifest.main && field === "world"
            ? existing.manifest.settings[existing.manifest.main]?.world
            : undefined;
      const ref = prevRaw !== undefined ? fileRefOf(prevRaw) : undefined;
      if (ref) {
        const map = typeof ref === "string" ? { [lang]: ref } : { ...ref };
        const fileKey = map[lang] ? lang : resolvePackLang(Object.keys(map), lang);
        let fileName = map[fileKey];
        if (!fileName) {
          const sample = map.en ?? Object.values(map)[0] ?? `${field}.json`;
          const dot = sample.lastIndexOf(".");
          fileName = `${sample.slice(0, dot).replace(/\.[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/, "")}.${lang.toLowerCase()}${sample.slice(dot)}`;
          map[lang] = fileName;
        }
        if (DATA_FILE.test(fileName) && fileName !== "world.json") {
          files[fileName] = typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n";
          fields[field] = { file: typeof ref === "string" ? fileName : map };
          continue;
        }
      }
      if (pluginId === manifest.main && field === "world" && typeof value === "string") {
        const fileName = `world.${lang.toLowerCase()}.md`;
        files[fileName] = value;
        fields[field] = { file: { [lang]: fileName } };
        continue;
      }
      fields[field] = value;
    }
    if (Object.keys(fields).length > 0) nextSettings[pluginId] = fields;
  }
  manifest.settings = nextSettings;
  return worldPackSchema.parse({ manifest, files });
}

/** Loads an editable user world pack + full plugin JSON Schemas for the G3 world editor. */
export async function readWorldEditorState(packsDir: string, slug: string, language = "en", gamesFile?: string): Promise<WorldEditorState> {
  const pack = readWorldPackData(packsDir, slug);
  const languages = Object.keys(pack.manifest.title);
  const matched = resolvePackLang(languages, language);
  const lang = languages.includes(matched) ? matched : languages[0]!;
  const packs = findPacks({ packs: resolve(packsDir) });
  const schemas = (await pluginSchemasFor(packsDir, [...packs.plugins.keys()], gamesFile)) as Record<string, SchemaNode>;
  return {
    slug, language: lang, languages, title: pack.manifest.title[lang] ?? "", summary: pack.manifest.summary?.[lang] ?? "",
    main: pack.manifest.main, ...(pack.manifest.first ? { first: pack.manifest.first } : {}), ...(pack.manifest.theme ? { theme: pack.manifest.theme } : {}),
    plugins: pack.manifest.plugins, settings: resolveSettingsForLang(pack, lang), schemas,
  };
}

/** Validates proposed world editor changes via checkPack without modifying disk. */
export async function checkWorldEditorData(packsDir: string, slug: string, rawInput: unknown, gamesFile?: string) {
  const staged = await stageAndValidate(packsDir, slug, applyEditorPatch(readWorldPackData(packsDir, slug), editorSubmitSchema.parse(rawInput)), { mode: "update", gamesFile });
  staged.cleanup();
  return { ok: staged.problems.length === 0, problems: staged.problems };
}

/** Validates via checkPack and saves world editor changes atomically (serialized inside commitWrap when supplied). */
export async function saveWorldEditorData(packsDir: string, slug: string, rawInput: unknown, opts: { gamesFile?: string; commitWrap?: CommitWrap } = {}) {
  const input = editorSubmitSchema.parse(rawInput);
  const run = async () => {
    const staged = await stageAndValidate(packsDir, slug, applyEditorPatch(readWorldPackData(packsDir, slug), input), { mode: "update", gamesFile: opts.gamesFile });
    if (staged.problems.length > 0 || !staged.commit) { staged.cleanup(); throw fail("invalid_input", staged.problems.join("\n")); }
    return staged.commit();
  };
  return opts.commitWrap ? opts.commitWrap(run) : run();
}

export async function authorTranslateWorld(opts: { packsDir: string; slug: string; targetLanguage: string; sourceLanguage?: string; modelsPath?: string; gamesFile?: string; modelPlugin?: Plugin; commitWrap?: CommitWrap }) {
  const current = readWorldPackData(opts.packsDir, opts.slug);
  const targetLanguage = canonicalLanguage(opts.targetLanguage);
  const sourceLanguage = canonicalLanguage(opts.sourceLanguage ?? Object.keys(current.manifest.title)[0] ?? "en");
  return runAuthorCall({
    packsDir: opts.packsDir, mode: "update", explicitSlug: opts.slug, modelsPath: opts.modelsPath, gamesFile: opts.gamesFile,
    language: targetLanguage, modelPlugin: opts.modelPlugin, commitWrap: opts.commitWrap, method: "translate",
    input: { slug: opts.slug, targetLanguage, sourceLanguage, current },
  });
}
