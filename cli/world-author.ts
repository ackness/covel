import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { canonicalLanguage, createKernel, definePlugin, fail, main as mainContract, pick, toFailure, type Json, type Plugin } from "#kernel";
import type { SchemaNode, WorldEditorState } from "../web/messages.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models } from "../plugins/models/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { DATA_FILE, WORLD_SLUG, worldAuthor, worldPackSchema, type WorldPackData } from "../plugins/world-author/index.ts";
import { checkPack } from "./check.ts";
import { EXCLUSIVE_SLOTS, loadGameplayPacks } from "./gameplay.ts";
import { dirIdentity, updateManagedPackDirId, withPackLock, type CommitHooks } from "./install.ts";
import { readModelsConfig, readSavedKeys } from "./models.ts";
import { findPacks, missing, parseJson, worldsFolder, type Packs } from "./packs.ts";
import { loadPlugins } from "./plugins.ts";
import { createProxyScrubber, resolveProxyFetch } from "./proxy.ts";

const CODE_FILE = /\.(?:[cm]?[tj]s)$/i;
const SAFE_STATIC = /^[\w-]+(?:\.[\w-]+)*\.(?:css|webp|png|jpg|jpeg|gif|woff2|woff|ttf|otf|ogg|mp3|wav|webm)$/i;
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

/** True iff folder is a user-owned pure-data world pack inside packsDir whose every file can be saved losslessly. */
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
      if (name !== "world.json" && !DATA_FILE.test(name) && !SAFE_STATIC.test(name)) return false;
      const st = lstatSync(join(full, name));
      if (st.isSymbolicLink() || !st.isFile()) return false;
    }
    return !("extends" in parseJson(readFileSync(join(full, "world.json"), "utf8"), "world.json"));
  } catch { return false; }
}

/** Computes an optimistic-concurrency version token combining directory identity and raw file contents. */
export function worldPackVersion(packsDir: string, slug: string): string {
  ensureSlug(slug);
  const root = assertRealPacksDir(packsDir);
  const folder = join(root, slug);
  const id = dirIdentity(folder);
  if (!id) throw fail("not_found", `World pack "${slug}" not found`);
  if (!isEditableWorldPack(folder, root)) throw fail("not_allowed", `World pack "${slug}" is not an editable pure-data pack`);
  const hash = createHash("sha256");
  for (const name of readdirSync(folder).sort()) {
    hash.update(name);
    hash.update("\0");
    hash.update(readFileSync(join(folder, name)));
    hash.update("\0");
  }
  return `${id}:${hash.digest("hex")}`;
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
type StageOpts = { mode: "create" | "update"; gamesFile?: string; expectedVersion?: string; hooks?: CommitHooks };

async function stageAndValidate(packsDir: string, slug: string, data: WorldPackData, opts: StageOpts): Promise<StageResult> {
  ensureSlug(slug);
  const parsed = worldPackSchema.parse(data);
  const root = assertRealPacksDir(packsDir, opts.mode === "create");
  const target = join(root, slug);
  if (opts.mode === "create" && readdirSync(root).some((n) => n.toLowerCase() === slug.toLowerCase())) throw fail("conflict", `World pack "${slug}" already exists`);
  if (opts.mode === "update") {
    if (!existsSync(target)) throw fail("not_found", `World pack "${slug}" not found`);
    if (!isEditableWorldPack(target, root)) throw fail("not_allowed", `World pack "${slug}" cannot be updated`);
    if (opts.expectedVersion && worldPackVersion(root, slug) !== opts.expectedVersion) {
      throw fail("conflict", `World pack "${slug}" changed while editing; reload and try again`);
    }
  }

  const packs = findPacks({ packs: root });
  const preErrs = precheckPack(parsed, packs);
  if (preErrs.length) return { problems: preErrs, cleanup: () => {} };

  const tmpRoot = mkdtempSync(join(dirname(root), ".covel-author-"));
  const staged = join(tmpRoot, slug);
  const cleanup = () => rmSync(tmpRoot, { recursive: true, force: true });
  try {
    mkdirSync(staged, { mode: 0o700 });
    if (opts.mode === "update") {
      for (const name of readdirSync(target)) {
        if (name === "world.json" || DATA_FILE.test(name)) continue;
        const st = lstatSync(join(target, name));
        if (!SAFE_STATIC.test(name) || st.isSymbolicLink() || !st.isFile()) {
          throw fail("not_allowed", `World pack "${slug}" contains unsupported entry "${name}" and cannot be updated safely`);
        }
        copyFileSync(join(target, name), join(staged, name));
      }
    }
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
          return withPackLock(root, opts.gamesFile, () => {
            const doRename = opts.hooks?.rename ?? renameSync;
            const backup = join(tmpRoot, ".prev");
            if (opts.mode === "create") {
              if (readdirSync(root).some((n) => n.toLowerCase() === slug.toLowerCase())) throw fail("conflict", `World pack "${slug}" already exists`);
              doRename(staged, target);
            } else {
              if (!existsSync(target)) throw fail("not_found", `World pack "${slug}" no longer exists`);
              if (!isEditableWorldPack(target, root)) {
                throw fail(opts.expectedVersion ? "conflict" : "not_allowed", `World pack "${slug}" is no longer an editable pure-data pack`);
              }
              if (opts.expectedVersion && worldPackVersion(root, slug) !== opts.expectedVersion) {
                throw fail("conflict", `World pack "${slug}" changed while editing; reload and try again`);
              }
              const prevDirId = dirIdentity(target);
              const nextDirId = dirIdentity(staged);
              if (!prevDirId || !nextDirId) throw fail("unavailable", `Could not inspect world pack "${slug}"`);
              doRename(target, backup);
              try {
                doRename(staged, target);
              } catch (err) {
                try {
                  doRename(backup, target);
                } catch {
                  keepBackup = true;
                  throw fail("unavailable", `Failed to update world pack "${slug}" and could not restore backup; previous copy preserved at ${backup}`);
                }
                throw err;
              }
              try {
                updateManagedPackDirId({
                  packsDir: root,
                  slug,
                  gamesPath: opts.gamesFile,
                  prevDirId,
                  nextDirId,
                  title: pick(parsed.manifest.title, "en") ?? Object.values(parsed.manifest.title)[0],
                  hooks: opts.hooks,
                });
              } catch (err) {
                try {
                  doRename(target, staged);
                  doRename(backup, target);
                } catch {
                  keepBackup = true;
                  throw fail("unavailable", `Failed to update install record for "${slug}" and could not restore backup; previous copy preserved at ${backup}`);
                }
                throw err;
              }
            }
            return { id: slug, folder: target, files: readdirSync(target).sort(), title: parsed.manifest.title };
          });
        } finally {
          if (!keepBackup) cleanup();
        }
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Validates a pure-data world pack via checkPack and writes/swaps it atomically (reusable by G3 world editor). */
export async function saveWorldPackData(packsDir: string, slug: string, data: WorldPackData, opts: StageOpts) {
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

async function runAuthorCall(opts: {
  packsDir: string;
  mode: "create" | "update";
  explicitSlug?: string;
  expectedVersion?: string;
  modelsPath?: string;
  gamesFile?: string;
  language: string;
  modelPlugin?: Plugin;
  commitWrap?: CommitWrap;
  hooks?: CommitHooks;
  method: "create" | "revise" | "translate";
  input: Json;
}) {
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
          const staged = await stageAndValidate(opts.packsDir, finalSlug, pack, {
            mode: opts.mode,
            gamesFile: opts.gamesFile,
            expectedVersion: opts.expectedVersion,
            hooks: opts.hooks,
          });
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
      const doCommit = pending!;
      pending = undefined;
      cleanupPending = () => {}; // Commit now owns tmpRoot cleanup (and preserves .prev on rollback failure).
      return doCommit();
    };
    const committed = opts.commitWrap ? await opts.commitWrap(runCommit) : runCommit();
    return { ...committed, title: pick(committed.title, opts.language) ?? Object.values(committed.title)[0] ?? committed.id };
  } finally { cleanupPending(); }
}

export async function authorCreateWorld(opts: { packsDir: string; prompt: string; language?: string; gameplay?: string; slug?: string; modelsPath?: string; gamesFile?: string; modelPlugin?: Plugin; commitWrap?: CommitWrap; hooks?: CommitHooks }) {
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
    language, modelPlugin: opts.modelPlugin, commitWrap: opts.commitWrap, hooks: opts.hooks, method: "create",
    input: { prompt: opts.prompt, language, main: gp.main, plugins: gp.plugins, ...(opts.slug ? { slug: opts.slug } : {}), schemas },
  });
}

export async function authorReviseWorld(opts: { packsDir: string; slug: string; request: string; language?: string; modelsPath?: string; gamesFile?: string; modelPlugin?: Plugin; commitWrap?: CommitWrap; hooks?: CommitHooks }) {
  const language = canonicalLanguage(opts.language ?? "en");
  const expectedVersion = worldPackVersion(opts.packsDir, opts.slug);
  const current = readWorldPackData(opts.packsDir, opts.slug);
  const schemas = await pluginSchemasFor(opts.packsDir, current.manifest.plugins, opts.gamesFile);
  return runAuthorCall({
    packsDir: opts.packsDir, mode: "update", explicitSlug: opts.slug, expectedVersion, modelsPath: opts.modelsPath, gamesFile: opts.gamesFile,
    language, modelPlugin: opts.modelPlugin, commitWrap: opts.commitWrap, hooks: opts.hooks, method: "revise",
    input: { slug: opts.slug, request: opts.request, language, current, schemas },
  });
}

export const editorSubmitSchema = z.strictObject({
  version: z.string().trim().min(1).optional(),
  language: z.string().trim().min(1),
  title: z.string().trim().min(1),
  summary: z.string().default(""),
  main: z.string().trim().min(1),
  first: z.string().trim().min(1).optional(),
  theme: z.string().trim().optional(),
  plugins: z.array(z.string().trim().min(1)).min(1).max(64),
  settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});
export const editorSaveSchema = editorSubmitSchema.extend({ version: z.string().trim().min(1) });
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
  return keys.find((k) => k.toLowerCase() === base) ?? tag;
}

function serializeDataFile(fileName: string, value: Json): string {
  if (fileName.endsWith(".json")) return JSON.stringify(value, null, 2) + "\n";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n";
}

function pickFileName(ref: string | Record<string, string>, lang: string): string | undefined {
  if (typeof ref === "string") return ref;
  const exact = Object.keys(ref).find((k) => k.toLowerCase() === lang.toLowerCase());
  if (exact) return ref[exact];
  return pick(ref, lang) ?? Object.values(ref)[0];
}

function resolveValueForLang(pack: WorldPackData, raw: Json, lang: string, inFile = false): Json {
  if (raw === null || typeof raw !== "object") return raw;
  if (Array.isArray(raw)) return raw.map((item) => resolveValueForLang(pack, item, lang, inFile));
  const ref = !inFile ? fileRefOf(raw) : undefined;
  if (ref !== undefined) {
    const name = pickFileName(ref, lang);
    if (name && name in pack.files) {
      return name.endsWith(".json") ? (parseJson(pack.files[name]!, name) as Json) : pack.files[name]!;
    }
    return raw;
  }
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, resolveValueForLang(pack, v, lang, inFile)]));
}

function resolveSettingsForLang(pack: WorldPackData, lang: string): Record<string, Record<string, Json>> {
  const out: Record<string, Record<string, Json>> = {};
  for (const [pluginId, fields] of Object.entries(pack.manifest.settings)) {
    out[pluginId] = Object.fromEntries(Object.entries(fields).map(([field, raw]) => [field, resolveValueForLang(pack, raw, lang)]));
  }
  return out;
}

function collectFileRefCounts(value: Json, counts: Map<string, number>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { value.forEach((item) => collectFileRefCounts(item, counts)); return; }
  const ref = fileRefOf(value);
  if (ref !== undefined) {
    const bump = (f: string) => counts.set(f.toLowerCase(), (counts.get(f.toLowerCase()) ?? 0) + 1);
    if (typeof ref === "string") bump(ref);
    else for (const f of Object.values(ref)) bump(f);
    return;
  }
  for (const child of Object.values(value)) collectFileRefCounts(child, counts);
}

function hasOtherLangFileRef(v: Json, lang: string, packLangs: readonly string[]): boolean {
  if (!v || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((item) => hasOtherLangFileRef(item, lang, packLangs));
  const ref = fileRefOf(v);
  if (ref !== undefined) {
    if (typeof ref === "string") return packLangs.length > 1;
    return Object.keys(ref).some((k) => k.toLowerCase() !== lang.toLowerCase());
  }
  return Object.values(v).some((child) => hasOtherLangFileRef(child, lang, packLangs));
}

function allocateDistinctFile(sample: string, langTag: string, knownLangs: readonly string[], reserved: Set<string>): string {
  const dot = sample.lastIndexOf(".");
  let base = dot > 0 ? sample.slice(0, dot) : sample;
  const ext = dot > 0 ? sample.slice(dot) : ".json";
  for (const l of knownLangs) {
    if (base.toLowerCase().endsWith(`.${l.toLowerCase()}`)) {
      base = base.slice(0, -(l.length + 1));
      break;
    }
  }
  const first = `${base}.${langTag}${ext}`;
  if (!reserved.has(first.toLowerCase())) {
    reserved.add(first.toLowerCase());
    return first;
  }
  for (let n = 2; ; n++) {
    const candidate = `${base}.${langTag}-${n}${ext}`;
    if (!reserved.has(candidate.toLowerCase())) {
      reserved.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

type PatchCtx = {
  origFiles: Readonly<Record<string, string>>;
  files: Record<string, string>;
  reserved: Set<string>;
  refCounts: Map<string, number>;
  packLangs: string[];
};

function writeFileRef(ref: string | Record<string, string>, value: Json, lang: string, ctx: PatchCtx, fieldHint: string): Json {
  if (typeof ref === "string") {
    if (!DATA_FILE.test(ref) || ref === "world.json") return value;
    const serialized = serializeDataFile(ref, value);
    // Compare against the original snapshot so unchanged sibling references never overwrite or fork unnecessarily.
    if (ctx.origFiles[ref] === serialized) return { file: ref };
    const shared = ctx.packLangs.length > 1 || (ctx.refCounts.get(ref.toLowerCase()) ?? 0) > 1;
    if (!shared) {
      ctx.files[ref] = serialized;
      return { file: ref };
    }
    const dedicated = allocateDistinctFile(ref, lang, ctx.packLangs, ctx.reserved);
    ctx.files[dedicated] = serializeDataFile(dedicated, value);
    if (ctx.packLangs.length > 1) {
      const map = Object.fromEntries(ctx.packLangs.map((k) => [k, ref]));
      map[lang] = dedicated;
      return { file: map };
    }
    return { file: dedicated };
  }
  const map: Record<string, string> = { ...ref };
  const exactKey = Object.keys(map).find((k) => k.toLowerCase() === lang.toLowerCase());
  const key = exactKey ?? lang;
  const existing = map[key];
  const shared = Boolean(existing && (ctx.refCounts.get(existing.toLowerCase()) ?? 0) > 1);

  if (existing && DATA_FILE.test(existing) && existing !== "world.json") {
    const serialized = serializeDataFile(existing, value);
    if (ctx.origFiles[existing] === serialized) return { file: map };
    if (shared) {
      const dedicated = allocateDistinctFile(existing, key, [...ctx.packLangs, ...Object.keys(map)], ctx.reserved);
      map[key] = dedicated;
      ctx.files[dedicated] = serializeDataFile(dedicated, value);
      return { file: map };
    }
    ctx.files[existing] = serialized;
    return { file: map };
  }
  const sample = map.en ?? Object.values(map)[0] ?? `${fieldHint}.json`;
  const dedicated = allocateDistinctFile(sample, key, [...ctx.packLangs, ...Object.keys(map)], ctx.reserved);
  if (DATA_FILE.test(dedicated) && dedicated !== "world.json") {
    map[key] = dedicated;
    ctx.files[dedicated] = serializeDataFile(dedicated, value);
    return { file: map };
  }
  return value;
}

const isIdObj = (v: Json | undefined): v is Record<string, Json> & { id: string } =>
  Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof v.id === "string");

function patchValueWithRefs(prevRaw: Json | undefined, nextValue: Json, lang: string, ctx: PatchCtx, fieldHint: string): Json {
  if (prevRaw !== undefined) {
    const ref = fileRefOf(prevRaw);
    if (ref !== undefined) return writeFileRef(ref, nextValue, lang, ctx, fieldHint);
  }
  if (Array.isArray(nextValue) && Array.isArray(prevRaw)) {
    const prevById = new Map<string, { item: Json; idx: number }>();
    const dupPrevIds = new Set<string>();
    for (let i = 0; i < prevRaw.length; i++) {
      const item = prevRaw[i]!;
      if (!isIdObj(item)) continue;
      if (prevById.has(item.id)) dupPrevIds.add(item.id);
      else prevById.set(item.id, { item, idx: i });
    }
    const usedPrev = new Set<number>();
    let unmatchedNext = 0;
    const pairs = nextValue.map((item, i) => {
      if (isIdObj(item)) {
        const hit = !dupPrevIds.has(item.id) ? prevById.get(item.id) : undefined;
        if (hit && !usedPrev.has(hit.idx)) {
          usedPrev.add(hit.idx);
          return { matched: hit.item, item };
        }
        unmatchedNext++;
        return { matched: undefined, item };
      }
      const at = prevRaw[i];
      if (at !== undefined && !isIdObj(at) && !usedPrev.has(i)) {
        usedPrev.add(i);
        return { matched: at, item };
      }
      unmatchedNext++;
      return { matched: undefined, item };
    });
    for (let i = 0; i < prevRaw.length; i++) {
      if (usedPrev.has(i)) continue;
      const lost = prevRaw[i]!;
      if (!hasOtherLangFileRef(lost, lang, ctx.packLangs)) continue;
      if (isIdObj(lost)) {
        if (unmatchedNext > 0) {
          throw fail("conflict", `Cannot rename or replace entry "${lost.id}" because it has linked files in other languages`);
        }
      } else if (nextValue.length !== prevRaw.length) {
        throw fail("conflict", `Cannot reliably match modified entries in "${fieldHint}" that have linked files in other languages`);
      }
    }
    return pairs.map(({ matched, item }, i) => patchValueWithRefs(matched, item, lang, ctx, `${fieldHint}-${i}`));
  }
  if (nextValue && typeof nextValue === "object" && !Array.isArray(nextValue) && prevRaw && typeof prevRaw === "object" && !Array.isArray(prevRaw)) {
    return Object.fromEntries(Object.entries(nextValue).map(([k, v]) => [k, patchValueWithRefs(prevRaw[k], v, lang, ctx, k)]));
  }
  return nextValue;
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

  const refCounts = new Map<string, number>();
  collectFileRefCounts(existing.manifest.settings as Json, refCounts);
  const reserved = new Set<string>(["world.json", ...Object.keys(files).map((n) => n.toLowerCase()), ...refCounts.keys()]);
  const ctx: PatchCtx = { origFiles: existing.files, files, reserved, refCounts, packLangs: Object.keys(manifest.title) };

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
      if (prevRaw === undefined && pluginId === manifest.main && field === "world" && typeof value === "string") {
        const fileName = allocateDistinctFile("world.md", lang, ctx.packLangs, ctx.reserved);
        files[fileName] = value;
        fields[field] = { file: { [lang]: fileName } };
        continue;
      }
      fields[field] = patchValueWithRefs(prevRaw, value, lang, ctx, field);
    }
    if (Object.keys(fields).length > 0) nextSettings[pluginId] = fields;
  }
  manifest.settings = nextSettings;
  return worldPackSchema.parse({ manifest, files });
}

/** Loads an editable user world pack + full plugin JSON Schemas for the G3 world editor. */
export async function readWorldEditorState(packsDir: string, slug: string, language = "en", gamesFile?: string): Promise<WorldEditorState> {
  const version = worldPackVersion(packsDir, slug);
  const pack = readWorldPackData(packsDir, slug);
  const languages = Object.keys(pack.manifest.title);
  const matched = resolvePackLang(languages, language);
  const lang = languages.includes(matched) ? matched : languages[0]!;
  const packs = findPacks({ packs: resolve(packsDir) });
  const schemas = (await pluginSchemasFor(packsDir, [...packs.plugins.keys()], gamesFile)) as Record<string, SchemaNode>;
  return {
    slug, version, language: lang, languages, title: pack.manifest.title[lang] ?? "", summary: pack.manifest.summary?.[lang] ?? "",
    main: pack.manifest.main, ...(pack.manifest.first ? { first: pack.manifest.first } : {}), ...(pack.manifest.theme ? { theme: pack.manifest.theme } : {}),
    plugins: pack.manifest.plugins, settings: resolveSettingsForLang(pack, lang), schemas,
  };
}

/** Validates proposed world editor changes via checkPack without modifying disk. */
export async function checkWorldEditorData(packsDir: string, slug: string, rawInput: unknown, gamesFile?: string) {
  let patched: WorldPackData;
  try {
    patched = applyEditorPatch(readWorldPackData(packsDir, slug), editorSubmitSchema.parse(rawInput));
  } catch (err) {
    const failure = toFailure(err);
    if (failure.code === "conflict") return { ok: false, problems: [failure.message] };
    throw err;
  }
  const staged = await stageAndValidate(packsDir, slug, patched, { mode: "update", gamesFile });
  staged.cleanup();
  return { ok: staged.problems.length === 0, problems: staged.problems };
}

/** Validates via checkPack and saves world editor changes atomically (serialized inside commitWrap and pack lock). */
export async function saveWorldEditorData(packsDir: string, slug: string, rawInput: unknown, opts: { gamesFile?: string; commitWrap?: CommitWrap; hooks?: CommitHooks } = {}) {
  const parsed = editorSaveSchema.safeParse(rawInput);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw fail("invalid_input", issue?.path.join(".") === "version" ? "World editor save requires a version token; reload and try again" : (issue?.message ?? "Invalid world editor input"));
  }
  const input = parsed.data;
  const root = assertRealPacksDir(packsDir);
  if (worldPackVersion(root, slug) !== input.version) {
    throw fail("conflict", `World pack "${slug}" changed while editing; reload and try again`);
  }
  const staged = await stageAndValidate(packsDir, slug, applyEditorPatch(readWorldPackData(packsDir, slug), input), {
    mode: "update",
    gamesFile: opts.gamesFile,
    expectedVersion: input.version,
    hooks: opts.hooks,
  });
  if (staged.problems.length > 0 || !staged.commit) {
    staged.cleanup();
    throw fail("invalid_input", staged.problems.join("\n"));
  }
  let cleanupPending = staged.cleanup;
  try {
    const runCommit = () => {
      const doCommit = staged.commit!;
      cleanupPending = () => {};
      return doCommit();
    };
    return opts.commitWrap ? await opts.commitWrap(runCommit) : runCommit();
  } finally {
    cleanupPending();
  }
}

export async function authorTranslateWorld(opts: { packsDir: string; slug: string; targetLanguage: string; sourceLanguage?: string; modelsPath?: string; gamesFile?: string; modelPlugin?: Plugin; commitWrap?: CommitWrap; hooks?: CommitHooks }) {
  const expectedVersion = worldPackVersion(opts.packsDir, opts.slug);
  const current = readWorldPackData(opts.packsDir, opts.slug);
  const targetLanguage = canonicalLanguage(opts.targetLanguage);
  const sourceLanguage = canonicalLanguage(opts.sourceLanguage ?? Object.keys(current.manifest.title)[0] ?? "en");
  return runAuthorCall({
    packsDir: opts.packsDir, mode: "update", explicitSlug: opts.slug, expectedVersion, modelsPath: opts.modelsPath, gamesFile: opts.gamesFile,
    language: targetLanguage, modelPlugin: opts.modelPlugin, commitWrap: opts.commitWrap, hooks: opts.hooks, method: "translate",
    input: { slug: opts.slug, targetLanguage, sourceLanguage, current },
  });
}
