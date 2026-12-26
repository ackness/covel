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
import { statNoFollow } from "./host-io.ts";
import { dirIdentity, updateManagedPackDirId, withPackLock, type CommitHooks } from "./install.ts";
import { readModelsConfig, readSavedKeys } from "./models.ts";
import { findPacks, missing, parseJson, worldsFolder, type Packs } from "./packs.ts";
import { loadPlugins } from "./plugins.ts";
import { createProxyScrubber, resolveProxyFetch } from "./proxy.ts";

export const CODE_FILE = /\.(?:[cm]?[tj]s)$/i;
export const SAFE_STATIC = /^[\w-]+(?:\.[\w-]+)*\.(?:css|webp|png|jpg|jpeg|gif|woff2|woff|ttf|otf|ogg|mp3|wav|webm|mp4)$/i;
const stubMain = definePlugin({ id: "author.session" }).provide(mainContract, { respond: async () => null, takeOver: async () => null });
const builtinNames = () => new Set(existsSync(worldsFolder) ? readdirSync(worldsFolder).map((n) => n.toLowerCase()) : []);
const sanitize = (msg: string, ...roots: (string | undefined)[]) => roots.reduce<string>((s, r) => (r ? s.replaceAll(r, "<pack>") : s), msg);

export function ensureSlug(slug: string): string {
  if (!WORLD_SLUG.test(slug)) throw fail("invalid_input", "World id must use only letters, digits, hyphens and underscores");
  if (builtinNames().has(slug.toLowerCase())) throw fail("not_allowed", `Cannot modify built-in world "${slug}"`);
  return slug;
}

export function assertRealPacksDir(packsDir: string, create = false): string {
  const root = resolve(packsDir);
  let st = statNoFollow(root, "Packs folder", "unavailable");
  if (!st) {
    if (!create) throw fail("not_found", "Packs folder does not exist");
    mkdirSync(root, { recursive: true });
    st = statNoFollow(root, "Packs folder", "unavailable");
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw fail("not_allowed", "Packs folder must be a regular directory");
  return root;
}

/** True iff folder is a user-owned pure-data world pack inside packsDir whose every file can be saved losslessly. */
export function isEditableWorldPack(folder: string, packsDir?: string): boolean {
  if (!packsDir) return false;
  try {
    const root = resolve(packsDir), full = resolve(folder);
    if (dirname(full) !== root || lstatSync(root).isSymbolicLink() || lstatSync(full).isSymbolicLink() || !lstatSync(full).isDirectory()) return false;
    const entries = readdirSync(full);
    if (!entries.includes("world.json") || entries.includes("plugin.json")) return false;
    for (const name of entries) {
      if (CODE_FILE.test(name) || (name !== "world.json" && !DATA_FILE.test(name) && !SAFE_STATIC.test(name))) return false;
      const st = lstatSync(join(full, name));
      if (st.isSymbolicLink() || !st.isFile()) return false;
    }
    return !("extends" in parseJson(readFileSync(join(full, "world.json"), "utf8"), "world.json"));
  } catch { return false; }
}

function openEditableFolder(root: string, slug: string, nonEditableCode: "not_allowed" | "conflict" = "not_allowed") {
  const folder = join(root, slug);
  if (!statNoFollow(folder, `World pack "${slug}"`, "unavailable")) throw fail("not_found", `World pack "${slug}" not found`);
  const id = dirIdentity(folder);
  if (!id || !isEditableWorldPack(folder, root)) throw fail(nonEditableCode, `World pack "${slug}" is not an editable pure-data pack`);
  return { folder, id };
}

function hashEditableFolder(folder: string, id: string, collect?: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const name of readdirSync(folder).sort()) {
    const buf = readFileSync(join(folder, name));
    hash.update(name); hash.update("\0"); hash.update(buf); hash.update("\0");
    if (collect && (name === "world.json" || DATA_FILE.test(name))) collect[name] = buf.toString("utf8");
  }
  return `${id}:${hash.digest("hex")}`;
}

function readEditablePack(packsDir: string, slug: string): { data: WorldPackData; version: string } {
  ensureSlug(slug);
  const { folder, id } = openEditableFolder(assertRealPacksDir(packsDir), slug), raw: Record<string, string> = {};
  const version = hashEditableFolder(folder, id, raw);
  const { "world.json": manifestRaw = "", ...files } = raw;
  return { version, data: worldPackSchema.parse({ manifest: parseJson(manifestRaw, "world.json"), files }) };
}

/** Computes an optimistic-concurrency version token combining directory identity and raw file contents. */
export function worldPackVersion(packsDir: string, slug: string): string {
  ensureSlug(slug);
  const { folder, id } = openEditableFolder(assertRealPacksDir(packsDir), slug);
  return hashEditableFolder(folder, id);
}

/** Reads an editable user pure-data world pack into structured data (reusable by G3 world editor). */
export const readWorldPackData = (packsDir: string, slug: string): WorldPackData => readEditablePack(packsDir, slug).data;

export function precheckPack(data: WorldPackData, packs: Packs): string[] {
  const { main, plugins } = data.manifest, miss = missing(packs, plugins);
  const errs = [
    ...(!plugins.includes(main) ? [`Main plugin ${main} must be listed in plugins`] : []),
    ...(plugins.filter((id) => EXCLUSIVE_SLOTS.main.includes(id)).length > 1 ? ["Choose only one narrator plugin"] : []),
    ...(plugins.filter((id) => EXCLUSIVE_SLOTS.combat.includes(id)).length > 1 ? ["Choose only one combat plugin"] : []),
    ...(plugins.includes("official.character") && plugins.includes("official.persona") ? ["Choose only one player character plugin (official.character, official.persona)"] : []),
    ...(miss ? [miss] : []),
  ];
  for (const [name, text] of Object.entries(data.files)) if (name.endsWith(".json")) try { JSON.parse(text); } catch { errs.push(`${name}: invalid JSON`); }
  return errs;
}

type SavedPack = { id: string; folder: string; files: string[]; title: Record<string, string> };
type StageResult = { problems: string[]; commit?: () => SavedPack; cleanup: () => void };
type StageOpts = { mode: "create" | "update"; gamesFile?: string; expectedVersion?: string; prechecked?: boolean; hooks?: CommitHooks };

export async function stageAndValidate(packsDir: string, slug: string, data: WorldPackData, opts: StageOpts & { extraStaticDir?: string }): Promise<StageResult> {
  ensureSlug(slug);
  const parsed = worldPackSchema.parse(data), root = assertRealPacksDir(packsDir, opts.mode === "create"), target = join(root, slug);
  if (opts.mode === "create" && readdirSync(root).some((n) => n.toLowerCase() === slug.toLowerCase())) throw fail("conflict", `World pack "${slug}" already exists`);
  if (opts.mode === "update" && !opts.prechecked) {
    const { id } = openEditableFolder(root, slug);
    if (opts.expectedVersion && hashEditableFolder(target, id) !== opts.expectedVersion) throw fail("conflict", `World pack "${slug}" changed while editing; reload and try again`);
  }
  const packs = findPacks({ packs: root }), preErrs = precheckPack(parsed, packs);
  if (preErrs.length) return { problems: preErrs, cleanup: () => {} };

  const tmpRoot = mkdtempSync(join(dirname(root), ".covel-author-")), staged = join(tmpRoot, slug);
  const cleanup = () => rmSync(tmpRoot, { recursive: true, force: true });
  try {
    mkdirSync(staged, { mode: 0o700 });
    const staticSource = opts.extraStaticDir ?? (opts.mode === "update" ? target : undefined);
    if (staticSource && existsSync(staticSource)) {
      for (const name of readdirSync(staticSource)) {
        if (name === "world.json" || DATA_FILE.test(name)) continue;
        const st = lstatSync(join(staticSource, name));
        if (!SAFE_STATIC.test(name) || st.isSymbolicLink() || !st.isFile()) {
          if (opts.extraStaticDir) continue;
          throw fail("not_allowed", `World pack "${slug}" contains unsupported entry "${name}" and cannot be updated safely`);
        }
        copyFileSync(join(staticSource, name), join(staged, name));
      }
    }
    writeFileSync(join(staged, "world.json"), `${JSON.stringify(parsed.manifest, null, 2)}\n`, { flag: "wx" });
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
      problems: [], cleanup,
      commit: () => {
        let keepBackup = false;
        try {
          return withPackLock(root, opts.gamesFile, () => {
            const doRename = opts.hooks?.rename ?? renameSync, backup = join(tmpRoot, ".prev");
            if (opts.mode === "create") {
              if (readdirSync(root).some((n) => n.toLowerCase() === slug.toLowerCase())) throw fail("conflict", `World pack "${slug}" already exists`);
              doRename(staged, target);
            } else {
              const { id: prevDirId } = openEditableFolder(root, slug, opts.expectedVersion ? "conflict" : "not_allowed");
              if (opts.expectedVersion && hashEditableFolder(target, prevDirId) !== opts.expectedVersion) throw fail("conflict", `World pack "${slug}" changed while editing; reload and try again`);
              const nextDirId = dirIdentity(staged);
              if (!nextDirId) throw fail("unavailable", `Could not inspect world pack "${slug}"`);
              doRename(target, backup);
              try { doRename(staged, target); } catch (err) {
                try { doRename(backup, target); } catch { keepBackup = true; throw fail("unavailable", `Failed to update world pack "${slug}" and could not restore backup; previous copy preserved at ${backup}`); }
                throw err;
              }
              try {
                updateManagedPackDirId({ packsDir: root, slug, gamesPath: opts.gamesFile, prevDirId, nextDirId, title: pick(parsed.manifest.title, "en") ?? Object.values(parsed.manifest.title)[0], hooks: opts.hooks });
              } catch (err) {
                try { doRename(target, staged); doRename(backup, target); } catch { keepBackup = true; throw fail("unavailable", `Failed to update install record for "${slug}" and could not restore backup; previous copy preserved at ${backup}`); }
                throw err;
              }
            }
            return { id: slug, folder: target, files: readdirSync(target).sort(), title: parsed.manifest.title };
          });
        } finally { if (!keepBackup) cleanup(); }
      },
    };
  } catch (error) { cleanup(); throw error; }
}

/** Validates a pure-data world pack via checkPack and writes/swaps it atomically (reusable by G3 world editor). */
export async function saveWorldPackData(packsDir: string, slug: string, data: WorldPackData, opts: StageOpts) {
  const res = await stageAndValidate(packsDir, slug, data, opts);
  if (res.problems.length > 0 || !res.commit) throw fail("invalid_input", res.problems.join("\n"));
  return res.commit();
}

export function pickFreeSlug(packsDir: string, base: string): string {
  const taken = new Set([...builtinNames(), ...(existsSync(packsDir) ? readdirSync(packsDir).map((n) => n.toLowerCase()) : [])]);
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`.toLowerCase())) return `${base}-${i}`;
  throw fail("conflict", "Could not choose a unique world id");
}

export async function pluginSchemasFor(packsDir: string, ids: string[], gamesFile?: string): Promise<Record<string, Json>> {
  const packs = findPacks({ packs: existsSync(packsDir) ? packsDir : undefined });
  const { plugins } = await loadPlugins({ ...packs, plugins: new Map([...packs.plugins].filter(([k]) => ids.includes(k))) }, gamesFile);
  return Object.fromEntries(plugins.filter((p) => p.settings).map((p) => [p.id, z.toJSONSchema(p.settings!, { io: "input", unrepresentable: "any" }) as Json]));
}

const resolveModel = (modelsPath?: string, modelPlugin?: Plugin): Plugin =>
  modelPlugin ?? models(() => {
    const config = readModelsConfig(modelsPath);
    return config ? { config, keys: modelsPath ? readSavedKeys(modelsPath) : {}, fetch: resolveProxyFetch(modelsPath), scrub: createProxyScrubber(modelsPath) } : {};
  }, { fallback: modelDemo() });

export type CommitWrap = <R>(fn: () => Promise<R> | R) => Promise<R>;
type AuthorBaseOpts = { packsDir: string; modelsPath?: string; gamesFile?: string; modelPlugin?: Plugin; commitWrap?: CommitWrap; hooks?: CommitHooks };

async function runAuthorCall(opts: AuthorBaseOpts & { mode: "create" | "update"; explicitSlug?: string; expectedVersion?: string; language: string; method: "create" | "revise" | "translate"; input: Json }) {
  let pending: (() => SavedPack) | undefined, cleanupPending = () => {};
  try {
    const kernel = createKernel({
      plugins: [
        storageSqlite(":memory:"),
        resolveModel(opts.modelsPath, opts.modelPlugin),
        worldAuthor(async (candidate, pack) => {
          cleanupPending();
          const finalSlug = opts.mode === "create" && !opts.explicitSlug ? pickFreeSlug(opts.packsDir, candidate) : candidate;
          const staged = await stageAndValidate(opts.packsDir, finalSlug, pack, { mode: opts.mode, gamesFile: opts.gamesFile, expectedVersion: opts.expectedVersion, hooks: opts.hooks });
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
    const runCommit = () => { const doCommit = pending!; pending = undefined; cleanupPending = () => {}; return doCommit(); };
    const committed = opts.commitWrap ? await opts.commitWrap(runCommit) : runCommit();
    return { ...committed, title: pick(committed.title, opts.language) ?? Object.values(committed.title)[0] ?? committed.id };
  } finally { cleanupPending(); }
}

export async function authorCreateWorld(opts: AuthorBaseOpts & { prompt: string; language?: string; gameplay?: string; slug?: string }) {
  const language = canonicalLanguage(opts.language ?? "en"), root = assertRealPacksDir(opts.packsDir, true);
  if (opts.slug) {
    ensureSlug(opts.slug);
    if (readdirSync(root).some((n) => n.toLowerCase() === opts.slug!.toLowerCase())) throw fail("conflict", `World pack "${opts.slug}" already exists`);
  }
  const gp = loadGameplayPacks(findPacks({ packs: root })).find((p) => p.id === (opts.gameplay ?? "story"));
  if (!gp) throw fail("not_found", `Unknown gameplay pack "${opts.gameplay}"`);
  const schemas = await pluginSchemasFor(root, gp.plugins, opts.gamesFile);
  return runAuthorCall({ ...opts, packsDir: root, mode: "create", explicitSlug: opts.slug, language, method: "create", input: { prompt: opts.prompt, language, main: gp.main, plugins: gp.plugins, ...(opts.slug ? { slug: opts.slug } : {}), schemas } });
}

export async function authorReviseWorld(opts: AuthorBaseOpts & { slug: string; request: string; language?: string }) {
  const language = canonicalLanguage(opts.language ?? "en"), { version: expectedVersion, data: current } = readEditablePack(opts.packsDir, opts.slug);
  const schemas = await pluginSchemasFor(opts.packsDir, current.manifest.plugins, opts.gamesFile);
  return runAuthorCall({ ...opts, mode: "update", explicitSlug: opts.slug, expectedVersion, language, method: "revise", input: { slug: opts.slug, request: opts.request, language, current, schemas } });
}

export async function authorTranslateWorld(opts: AuthorBaseOpts & { slug: string; targetLanguage: string; sourceLanguage?: string }) {
  const { version: expectedVersion, data: current } = readEditablePack(opts.packsDir, opts.slug);
  const targetLanguage = canonicalLanguage(opts.targetLanguage), sourceLanguage = canonicalLanguage(opts.sourceLanguage ?? Object.keys(current.manifest.title)[0] ?? "en");
  return runAuthorCall({ ...opts, mode: "update", explicitSlug: opts.slug, expectedVersion, language: targetLanguage, method: "translate", input: { slug: opts.slug, targetLanguage, sourceLanguage, current } });
}

export const editorSubmitSchema = z.strictObject({
  version: z.string().trim().min(1).optional(), language: z.string().trim().min(1), title: z.string().trim().min(1), summary: z.string().default(""),
  main: z.string().trim().min(1), first: z.string().trim().min(1).optional(), theme: z.string().trim().optional(),
  plugins: z.array(z.string().trim().min(1)).min(1).max(64), settings: z.record(z.string(), z.record(z.string(), z.json())).default({}),
});
export const editorSaveSchema = editorSubmitSchema.extend({ version: z.string().trim().min(1) });
export type WorldEditorSubmit = z.output<typeof editorSubmitSchema>;

const fileRefOf = (raw: Json): string | Record<string, string> | undefined =>
  raw && typeof raw === "object" && !Array.isArray(raw) && "file" in raw && (typeof raw.file === "string" || (raw.file && typeof raw.file === "object" && !Array.isArray(raw.file)))
    ? (raw.file as string | Record<string, string>) : undefined;

function resolvePackLang(keys: string[], rawTag: string): string {
  const tag = canonicalLanguage(rawTag);
  return keys.includes(tag) ? tag : keys.find((k) => k.toLowerCase() === tag.toLowerCase()) ?? keys.find((k) => k.toLowerCase() === tag.split("-")[0]!.toLowerCase()) ?? tag;
}

const serializeDataFile = (fileName: string, value: Json) => (!fileName.endsWith(".json") && typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
const pickFileName = (ref: string | Record<string, string>, lang: string) =>
  typeof ref === "string" ? ref : (ref[Object.keys(ref).find((k) => k.toLowerCase() === lang.toLowerCase()) ?? ""] ?? pick(ref, lang) ?? Object.values(ref)[0]);

function resolveValueForLang(pack: WorldPackData, raw: Json, lang: string, inFile = false): Json {
  if (raw === null || typeof raw !== "object") return raw;
  if (Array.isArray(raw)) return raw.map((item) => resolveValueForLang(pack, item, lang, inFile));
  const ref = !inFile ? fileRefOf(raw) : undefined;
  if (ref !== undefined) {
    const name = pickFileName(ref, lang);
    return name && name in pack.files ? (name.endsWith(".json") ? (parseJson(pack.files[name]!, name) as Json) : pack.files[name]!) : raw;
  }
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, resolveValueForLang(pack, v, lang, inFile)]));
}

function collectFileRefCounts(value: Json, counts: Map<string, number>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) return void value.forEach((item) => collectFileRefCounts(item, counts));
  const ref = fileRefOf(value);
  if (ref !== undefined) {
    for (const f of typeof ref === "string" ? [ref] : Object.values(ref)) counts.set(f.toLowerCase(), (counts.get(f.toLowerCase()) ?? 0) + 1);
    return;
  }
  for (const child of Object.values(value)) collectFileRefCounts(child, counts);
}

function hasOtherLangFileRef(v: Json, lang: string, packLangs: readonly string[]): boolean {
  if (!v || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((item) => hasOtherLangFileRef(item, lang, packLangs));
  const ref = fileRefOf(v);
  if (ref !== undefined) return typeof ref === "string" ? packLangs.length > 1 : Object.keys(ref).some((k) => k.toLowerCase() !== lang.toLowerCase());
  return Object.values(v).some((child) => hasOtherLangFileRef(child, lang, packLangs));
}

function allocateDistinctFile(sample: string, langTag: string, knownLangs: readonly string[], reserved: Set<string>): string {
  const dot = sample.lastIndexOf("."), ext = dot > 0 ? sample.slice(dot) : ".json";
  let base = dot > 0 ? sample.slice(0, dot) : sample;
  for (const l of knownLangs) if (base.toLowerCase().endsWith(`.${l.toLowerCase()}`)) { base = base.slice(0, -(l.length + 1)); break; }
  for (let n = 1; ; n++) {
    const candidate = `${base}.${langTag}${n === 1 ? "" : `-${n}`}${ext}`;
    if (!reserved.has(candidate.toLowerCase())) { reserved.add(candidate.toLowerCase()); return candidate; }
  }
}

type PatchCtx = { origFiles: Readonly<Record<string, string>>; files: Record<string, string>; reserved: Set<string>; refCounts: Map<string, number>; packLangs: string[] };

function writeFileRef(ref: string | Record<string, string>, value: Json, lang: string, ctx: PatchCtx, fieldHint: string): Json {
  if (typeof ref === "string") {
    if (!DATA_FILE.test(ref) || ref === "world.json") return value;
    const serialized = serializeDataFile(ref, value);
    if (ctx.origFiles[ref] === serialized) return { file: ref };
    if (ctx.packLangs.length <= 1 && (ctx.refCounts.get(ref.toLowerCase()) ?? 0) <= 1) { ctx.files[ref] = serialized; return { file: ref }; }
    const dedicated = allocateDistinctFile(ref, lang, ctx.packLangs, ctx.reserved);
    ctx.files[dedicated] = serializeDataFile(dedicated, value);
    return ctx.packLangs.length > 1 ? { file: { ...Object.fromEntries(ctx.packLangs.map((k) => [k, ref])), [lang]: dedicated } } : { file: dedicated };
  }
  const map: Record<string, string> = { ...ref }, key = Object.keys(map).find((k) => k.toLowerCase() === lang.toLowerCase()) ?? lang;
  const existing = map[key], langs = [...ctx.packLangs, ...Object.keys(map)];
  if (existing && DATA_FILE.test(existing) && existing !== "world.json") {
    const serialized = serializeDataFile(existing, value);
    if (ctx.origFiles[existing] === serialized) return { file: map };
    const target = (ctx.refCounts.get(existing.toLowerCase()) ?? 0) > 1 ? (map[key] = allocateDistinctFile(existing, key, langs, ctx.reserved)) : existing;
    ctx.files[target] = serializeDataFile(target, value);
    return { file: map };
  }
  const dedicated = allocateDistinctFile(map.en ?? Object.values(map)[0] ?? `${fieldHint}.json`, key, langs, ctx.reserved);
  if (!DATA_FILE.test(dedicated) || dedicated === "world.json") return value;
  map[key] = dedicated;
  ctx.files[dedicated] = serializeDataFile(dedicated, value);
  return { file: map };
}

const isIdObj = (v: Json | undefined): v is Record<string, Json> & { id: string } => Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof v.id === "string");

function patchValueWithRefs(prevRaw: Json | undefined, nextValue: Json, lang: string, ctx: PatchCtx, fieldHint: string): Json {
  if (prevRaw !== undefined) { const ref = fileRefOf(prevRaw); if (ref !== undefined) return writeFileRef(ref, nextValue, lang, ctx, fieldHint); }
  if (Array.isArray(nextValue) && Array.isArray(prevRaw)) {
    const prevById = new Map<string, { item: Json; idx: number }>(), dupPrevIds = new Set<string>(), usedPrev = new Set<number>();
    prevRaw.forEach((item, idx) => { if (isIdObj(item)) { if (prevById.has(item.id)) dupPrevIds.add(item.id); else prevById.set(item.id, { item, idx }); } });
    let unmatchedNext = 0;
    const pairs = nextValue.map((item, i) => {
      if (isIdObj(item)) {
        const hit = !dupPrevIds.has(item.id) ? prevById.get(item.id) : undefined;
        if (hit && !usedPrev.has(hit.idx)) { usedPrev.add(hit.idx); return { matched: hit.item, item }; }
      } else if (prevRaw[i] !== undefined && !isIdObj(prevRaw[i]) && !usedPrev.has(i)) { usedPrev.add(i); return { matched: prevRaw[i], item }; }
      unmatchedNext++;
      return { matched: undefined, item };
    });
    for (let i = 0; i < prevRaw.length; i++) {
      if (usedPrev.has(i) || !hasOtherLangFileRef(prevRaw[i]!, lang, ctx.packLangs)) continue;
      const lost = prevRaw[i]!;
      if (isIdObj(lost) && unmatchedNext > 0) throw fail("conflict", `Cannot rename or replace entry "${lost.id}" because it has linked files in other languages`);
      if (!isIdObj(lost) && nextValue.length !== prevRaw.length) throw fail("conflict", `Cannot reliably match modified entries in "${fieldHint}" that have linked files in other languages`);
    }
    return pairs.map(({ matched, item }, i) => patchValueWithRefs(matched, item, lang, ctx, `${fieldHint}-${i}`));
  }
  if (nextValue && typeof nextValue === "object" && !Array.isArray(nextValue) && prevRaw && typeof prevRaw === "object" && !Array.isArray(prevRaw)) {
    for (const [k, prevVal] of Object.entries(prevRaw)) {
      if (!Object.hasOwn(nextValue, k) && hasOtherLangFileRef(prevVal, lang, ctx.packLangs))
        throw fail("conflict", `Cannot clear "${fieldHint}.${k}" because it has linked files in other languages`);
    }
    return Object.fromEntries(Object.entries(nextValue).map(([k, v]) => [k, patchValueWithRefs(prevRaw[k], v, lang, ctx, k)]));
  }
  return nextValue;
}

function applyEditorPatch(existing: WorldPackData, input: WorldEditorSubmit): WorldPackData {
  const lang = resolvePackLang(Object.keys(existing.manifest.title), input.language);
  const manifest = structuredClone(existing.manifest), files: Record<string, string> = { ...existing.files };
  manifest.title[lang] = input.title;
  manifest.summary = { ...(manifest.summary ?? {}), [lang]: input.summary };
  manifest.main = input.main;
  manifest.plugins = [...new Set(input.plugins)];
  if (input.first && manifest.plugins.includes(input.first)) manifest.first = input.first; else delete manifest.first;
  const nextTheme = input.theme || undefined;
  if (nextTheme) manifest.theme = nextTheme; else delete manifest.theme;
  if (nextTheme !== existing.manifest.theme) delete manifest.themeSettings;

  const refCounts = new Map<string, number>();
  collectFileRefCounts(existing.manifest.settings as Json, refCounts);
  const reserved = new Set<string>(["world.json", ...Object.keys(files).map((n) => n.toLowerCase()), ...refCounts.keys()]);
  const ctx: PatchCtx = { origFiles: existing.files, files, reserved, refCounts, packLangs: Object.keys(manifest.title) };

  const nextSettings: Record<string, Record<string, Json>> = {};
  for (const pluginId of manifest.plugins) {
    const prevFields = existing.manifest.settings[pluginId] ?? {}, nextInput = input.settings[pluginId] ?? {}, fields: Record<string, Json> = {};
    for (const [field, prevVal] of Object.entries(prevFields)) {
      if (!Object.hasOwn(nextInput, field) && hasOtherLangFileRef(prevVal, lang, ctx.packLangs))
        throw fail("conflict", `Cannot clear "${field}" in ${pluginId} because it has linked files in other languages`);
    }
    for (const [field, value] of Object.entries(nextInput)) {
      const prevRaw = prevFields[field] !== undefined ? prevFields[field]! : pluginId === manifest.main && field === "world" ? existing.manifest.settings[existing.manifest.main]?.world : undefined;
      if (prevRaw === undefined && pluginId === manifest.main && field === "world" && typeof value === "string") {
        const fileName = allocateDistinctFile("world.md", lang, ctx.packLangs, ctx.reserved);
        files[fileName] = value;
        fields[field] = { file: { [lang]: fileName } };
      } else fields[field] = patchValueWithRefs(prevRaw, value, lang, ctx, field);
    }
    if (Object.keys(fields).length > 0) nextSettings[pluginId] = fields;
  }
  manifest.settings = nextSettings;
  return worldPackSchema.parse({ manifest, files });
}

/** Loads an editable user world pack + full plugin JSON Schemas for the G3 world editor. */
export async function readWorldEditorState(packsDir: string, slug: string, language = "en", gamesFile?: string): Promise<WorldEditorState> {
  const { version, data: pack } = readEditablePack(packsDir, slug), languages = Object.keys(pack.manifest.title);
  const matched = resolvePackLang(languages, language), lang = languages.includes(matched) ? matched : languages[0]!;
  const packs = findPacks({ packs: resolve(packsDir) });
  const schemas = (await pluginSchemasFor(packsDir, [...packs.plugins.keys()], gamesFile)) as Record<string, SchemaNode>;
  const settings = Object.fromEntries(Object.entries(pack.manifest.settings).map(([pid, fields]) => [pid, Object.fromEntries(Object.entries(fields).map(([f, raw]) => [f, resolveValueForLang(pack, raw, lang)]))]));
  return {
    slug, version, language: lang, languages, title: pack.manifest.title[lang] ?? "", summary: pack.manifest.summary?.[lang] ?? "",
    main: pack.manifest.main, ...(pack.manifest.first ? { first: pack.manifest.first } : {}), ...(pack.manifest.theme ? { theme: pack.manifest.theme } : {}),
    plugins: pack.manifest.plugins, settings, schemas,
  };
}

/** Validates proposed world editor changes via checkPack without modifying disk. */
export async function checkWorldEditorData(packsDir: string, slug: string, rawInput: unknown, gamesFile?: string) {
  let patched: WorldPackData;
  try { patched = applyEditorPatch(readWorldPackData(packsDir, slug), editorSubmitSchema.parse(rawInput)); }
  catch (err) { const failure = toFailure(err); if (failure.code === "conflict") return { ok: false, problems: [failure.message] }; throw err; }
  const staged = await stageAndValidate(packsDir, slug, patched, { mode: "update", gamesFile, prechecked: true });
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
  const input = parsed.data, { version, data: existing } = readEditablePack(packsDir, slug);
  if (version !== input.version) throw fail("conflict", `World pack "${slug}" changed while editing; reload and try again`);
  const staged = await stageAndValidate(packsDir, slug, applyEditorPatch(existing, input), { mode: "update", gamesFile: opts.gamesFile, expectedVersion: input.version, prechecked: true, hooks: opts.hooks });
  if (staged.problems.length > 0 || !staged.commit) { staged.cleanup(); throw fail("invalid_input", staged.problems.join("\n")); }
  let cleanupPending = staged.cleanup;
  try {
    const runCommit = () => { const doCommit = staged.commit!; cleanupPending = () => {}; return doCommit(); };
    return opts.commitWrap ? await opts.commitWrap(runCommit) : runCommit();
  } finally { cleanupPending(); }
}
