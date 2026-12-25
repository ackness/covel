import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { CovelError, fail, pick } from "#kernel";
import { findPacks, packFile, parseJson, problem, readJson, readPluginManifest, readWorld, themeManifest } from "./packs.ts";
import { snapshot } from "./plugins.ts";
import { revokePermission, sanitizePathError } from "./trust.ts";
import { extractZipToDir, normalizeArchivePath, ZIP_LIMITS } from "./zip.ts";

export const DEFAULT_TRUSTED_SOURCES = [
  "github:covel-ai/*",
  "https://api.covel.cc",
  "https://plugins.covel.cc",
  "https://worlds.covel.cc",
] as const;

const GH_CDN_HOSTS = new Set(["objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const GH_PART_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const GH_REF_RE = /^[a-zA-Z0-9._/-]{1,120}$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const V1_FILES = new Set(["world.yaml", "world.yml", "WORLD.md", "PLUGIN.md"]);
const V1_KEYS = ["apiVersion", "pluginId", "runtimes", "hooks", "worldId", "schemaVersion"];

export const packSlugSchema = z.string().regex(SLUG_RE);
const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("zip"), name: z.string().optional() }),
  z.object({ kind: z.literal("github"), owner: z.string(), repo: z.string(), ref: z.string().optional(), subpath: z.string().optional() }),
  z.object({
    kind: z.literal("catalog"), catalogUrl: z.string(), entryId: z.string(),
    archiveUrl: z.string().optional(), github: z.string().optional(), ref: z.string().optional(), subpath: z.string().optional(), sha256: z.string().optional(),
  }),
]);
const installedRecordSchema = z.object({
  slug: packSlugSchema, title: z.string(), kinds: z.array(z.enum(["world", "extension", "theme", "plugin"])),
  pluginId: z.string().optional(), source: sourceSchema, installedAt: z.string(), updatedAt: z.string(),
  archiveSha256: z.string(), pluginDigest: z.string().optional(),
});
export type PackSource = z.infer<typeof sourceSchema>;
export type InstalledPackRecord = z.infer<typeof installedRecordSchema>;
export type CatalogPackEntry = {
  id: string; title: string; summary: string; version?: string; kind?: string;
  archiveUrl?: string; github?: string; ref?: string; subpath?: string; sha256?: string;
};
export type PreparedPack = {
  zipBytes: Buffer; slug: string; source: PackSource; subpath?: string; replace?: boolean;
  verifySource?: (sources: readonly string[]) => void;
};

const installedStoreSchema = z.record(z.string(), installedRecordSchema);
const sourcesStoreSchema = z.object({ sources: z.array(z.string()).default([]) });
const isLoopback = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "[::1]";
const ghZipUrl = (owner: string, repo: string, ref?: string) =>
  `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${(ref ?? "HEAD").split("/").map(encodeURIComponent).join("/")}`;
const safeDecode = (s: string) => { try { return decodeURIComponent(s); } catch { throw fail("invalid_input", "Malformed URL encoding"); } };
const wrapFs = <T>(fn: () => T, label: string): T => {
  try { return fn(); }
  catch (error) { if (error instanceof CovelError) throw error; throw fail("unavailable", `Could not access ${label}`); }
};

function configDir(gamesPath: string): string {
  if (!gamesPath || gamesPath === ":memory:") throw fail("not_allowed", "Pack installation is not configured here");
  return dirname(resolve(gamesPath));
}

function statKind(path: string, kind: "file" | "dir", label: string, msg = `${label} must be a regular ${kind === "file" ? "file" : "directory"}`): boolean {
  return wrapFs(() => {
    try {
      const st = lstatSync(path);
      if (kind === "file" ? !st.isFile() : !st.isDirectory()) throw fail("not_allowed", msg);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }, label);
}

function readSafeJson<T>(path: string, schema: z.ZodType<T>, fallback: T, label: string): T {
  if (!statKind(path, "file", label)) return fallback;
  const raw = wrapFs(() => readFileSync(path, "utf8"), label);
  try { return schema.parse(JSON.parse(raw)); } catch { throw fail("invalid_input", `${label} is invalid`); }
}

function writeSafeJson(path: string, data: unknown, label: string): void {
  const dir = dirname(path);
  wrapFs(() => mkdirSync(dir, { recursive: true }), label);
  statKind(dir, "dir", "Config folder");
  statKind(path, "file", label);
  wrapFs(() => {
    const tmp = join(dir, `.${label}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try { writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 }); renameSync(tmp, path); }
    catch (error) { try { rmSync(tmp, { force: true }); } catch {} throw error; }
  }, label);
}

/** Validates a trusted source (`github:owner/*`, `github:owner/repo`, `https://host`, or loopback `http://`). */
export function normalizeTrustedSource(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) throw fail("invalid_input", "Invalid trusted source");
  if (trimmed.toLowerCase().startsWith("github:")) {
    const parts = trimmed.slice(7).split("/");
    if (parts.length !== 2) throw fail("invalid_input", "GitHub source must be github:owner/* or github:owner/repo");
    const [owner, repo] = parts as [string, string];
    if (!GH_PART_RE.test(owner) || owner.includes("..")) throw fail("invalid_input", "Invalid GitHub owner");
    if (repo !== "*" && (!GH_PART_RE.test(repo) || repo.includes(".."))) throw fail("invalid_input", "Invalid GitHub repository");
    return `github:${owner.toLowerCase()}/${repo.toLowerCase()}`;
  }
  const url = URL.parse(trimmed);
  if (!url || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw fail("invalid_input", "Trusted URL source must be a plain origin without credentials or path");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) throw fail("invalid_input", "Trusted URL source must use https:// (or loopback http://)");
  if (url.hostname === "169.254.169.254") throw fail("not_allowed", "Metadata host is not allowed");
  return url.origin;
}

export function readTrustedSources(gamesPath?: string, strict = true): { defaults: string[]; custom: string[]; all: string[] } {
  const defaults = [...DEFAULT_TRUSTED_SOURCES];
  if (!gamesPath || gamesPath === ":memory:") return { defaults, custom: [], all: defaults };
  try {
    const { sources } = readSafeJson(join(dirname(resolve(gamesPath)), "sources.json"), sourcesStoreSchema, { sources: [] }, "sources.json");
    const custom = [...new Set(sources.flatMap((s) => { try { return [normalizeTrustedSource(s)]; } catch { return []; } }))].filter(
      (s) => !defaults.includes(s as typeof DEFAULT_TRUSTED_SOURCES[number]),
    );
    return { defaults, custom, all: [...defaults, ...custom] };
  } catch (error) {
    if (strict) throw error;
    return { defaults, custom: [], all: defaults };
  }
}

export function addTrustedSource(gamesPath: string, raw: string) {
  const normalized = normalizeTrustedSource(raw), current = readTrustedSources(gamesPath);
  if (!current.all.includes(normalized)) writeSafeJson(join(configDir(gamesPath), "sources.json"), { sources: [...current.custom, normalized] }, "sources.json");
  return readTrustedSources(gamesPath);
}

export function removeTrustedSource(gamesPath: string, raw: string) {
  const normalized = normalizeTrustedSource(raw), current = readTrustedSources(gamesPath);
  if (current.defaults.includes(normalized)) throw fail("not_allowed", "Default trusted sources cannot be removed");
  writeSafeJson(join(configDir(gamesPath), "sources.json"), { sources: current.custom.filter((s) => s !== normalized) }, "sources.json");
  return readTrustedSources(gamesPath);
}

const isTrustedGitHub = (owner: string, repo: string, sources: readonly string[]) =>
  sources.includes(`github:${owner.toLowerCase()}/*`) || sources.includes(`github:${owner.toLowerCase()}/${repo.toLowerCase()}`);

function parseTrustedGitHubUrl(u: URL, sources: readonly string[], pinned?: { owner: string; repo: string }): { owner: string; repo: string } | null {
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.port !== "" || u.username || u.password) return null;
  if (host !== "github.com" && host !== "codeload.github.com") return null;
  if (/(?:^|\/)(?:\.\.?|%2e)/i.test(u.pathname)) return null;
  const segs = u.pathname.replace(/^\/+/, "").split("/");
  const [owner, repo] = segs;
  if (!owner || !repo || owner.includes("%") || repo.includes("%")) return null;
  if (!GH_PART_RE.test(owner) || owner.includes("..") || !GH_PART_RE.test(repo) || repo.includes("..")) return null;
  if (pinned && (owner.toLowerCase() !== pinned.owner.toLowerCase() || repo.toLowerCase() !== pinned.repo.toLowerCase())) return null;
  if (!isTrustedGitHub(owner, repo, sources)) return null;
  return { owner, repo };
}

const ghRedirectCheck = (sources: readonly string[], pinned: { owner: string; repo: string }) => (next: URL) =>
  Boolean(parseTrustedGitHubUrl(next, sources, pinned)) || (next.protocol === "https:" && next.port === "" && GH_CDN_HOSTS.has(next.hostname.toLowerCase()));

function isTrustedOrigin(rawUrl: string, sources: readonly string[]): URL {
  const url = URL.parse(rawUrl);
  if (!url || url.username || url.password) throw fail("invalid_input", "Invalid URL");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) throw fail("untrusted_source", "Only HTTPS or trusted loopback sources are allowed");
  if (!sources.includes(url.origin)) throw fail("untrusted_source", `Untrusted source: ${url.origin}`);
  return url;
}

/** Parses `owner/repo[@ref][#subpath]` or `https://github.com/owner/repo[/tree/ref[/subpath]]`. */
export function parseGitHubSpec(raw: string): { owner: string; repo: string; ref?: string; subpath?: string } {
  const trimmed = raw.trim();
  if (!trimmed) throw fail("invalid_input", "Expected a GitHub repository (owner/repo)");
  let owner: string, repo: string, ref: string | undefined, subpath: string | undefined;
  if (/^https?:\/\//i.test(trimmed)) {
    const url = URL.parse(trimmed);
    if (!url || url.protocol !== "https:" || url.port !== "" || url.hostname.toLowerCase() !== "github.com" || url.username || url.password) {
      throw fail("invalid_input", "Only https://github.com/owner/repo URLs are supported");
    }
    const segs = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (segs.length < 2) throw fail("invalid_input", "Invalid GitHub repository URL");
    owner = segs[0]!;
    repo = segs[1]!.replace(/\.git$/i, "");
    if (segs[2] === "tree" && segs[3]) {
      ref = safeDecode(segs[3]);
      if (segs.length > 4) subpath = segs.slice(4).map(safeDecode).join("/");
    } else if (segs.length > 2) throw fail("invalid_input", "Unsupported GitHub URL path");
    if (url.hash.length > 1) subpath = safeDecode(url.hash.slice(1));
  } else {
    const [beforeHash, hashPart] = trimmed.split("#", 2) as [string, string | undefined];
    if (hashPart) subpath = hashPart;
    const [repoPart, refPart] = beforeHash.split("@", 2) as [string, string | undefined];
    const parts = repoPart.split("/");
    if (parts.length !== 2) throw fail("invalid_input", "Expected owner/repo[@ref][#subpath]");
    [owner, repo] = parts as [string, string];
    if (refPart) ref = refPart;
  }
  if (!GH_PART_RE.test(owner) || owner.includes("..") || !GH_PART_RE.test(repo) || repo.includes("..")) throw fail("invalid_input", "Invalid GitHub owner or repository name");
  if (ref !== undefined && (!GH_REF_RE.test(ref) || ref.includes("..") || ref.startsWith("/") || ref.endsWith("/") || ref.includes("//"))) throw fail("invalid_input", "Invalid GitHub ref");
  if (subpath !== undefined) subpath = normalizeArchivePath(subpath.replace(/\/+$/, "")).path;
  return { owner, repo, ...(ref ? { ref } : {}), ...(subpath ? { subpath } : {}) };
}

async function safeFetchBytes(startUrl: string, options: { fetch?: typeof fetch; maxBytes: number; allowRedirect: (next: URL) => boolean }): Promise<Buffer> {
  const fn = options.fetch ?? globalThis.fetch;
  const parsedStart = URL.parse(startUrl);
  if (!parsedStart) throw fail("invalid_input", "Invalid download URL");
  let current: URL = parsedStart;
  for (let hops = 0; hops <= 3; hops++) {
    const res = await fn(current.href, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      const next = loc ? URL.parse(loc, current) : null;
      if (!next || hops === 3 || next.username || next.password) throw fail("untrusted_source", "Refused unsafe or excessive redirect");
      if (current.protocol === "https:" && next.protocol !== "https:") throw fail("untrusted_source", "Refused HTTPS downgrade redirect");
      if (!options.allowRedirect(next)) throw fail("untrusted_source", `Refused redirect to untrusted target: ${next.hostname}`);
      current = next;
      continue;
    }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw fail("unavailable", `Download failed with HTTP ${res.status}`); }
    if (Number(res.headers.get("content-length") ?? "0") > options.maxBytes) { await res.body?.cancel().catch(() => {}); throw fail("pack_too_large", "Download exceeds maximum allowed size"); }
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader(), chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((total += value.byteLength) > options.maxBytes) { await reader.cancel().catch(() => {}); throw fail("pack_too_large", "Download exceeds maximum allowed size"); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  }
  throw fail("unavailable", "Too many redirects");
}

/** Fetches and normalizes a Covel catalog JSON from a trusted catalog origin. */
export async function fetchCatalog(catalogUrl: string, gamesPath?: string, options: { fetch?: typeof fetch } = {}): Promise<CatalogPackEntry[]> {
  const parsedUrl = isTrustedOrigin(catalogUrl, readTrustedSources(gamesPath).all);
  const raw = await safeFetchBytes(parsedUrl.href, { fetch: options.fetch, maxBytes: MAX_CATALOG_BYTES, allowRedirect: (n) => n.origin === parsedUrl.origin });
  let json: unknown;
  try { json = JSON.parse(raw.toString("utf8")); } catch { throw fail("invalid_input", "Catalog response is not valid JSON"); }
  const obj = json && typeof json === "object" ? (json as Record<string, unknown>) : null;
  const list = Array.isArray(json) ? json : Array.isArray(obj?.entries) ? obj.entries : Array.isArray(obj?.packs) ? obj.packs : null;
  if (!list) throw fail("invalid_input", "Catalog JSON must contain entries or packs");
  return list.flatMap((item): CatalogPackEntry[] => {
    if (!item || typeof item !== "object") return [];
    const r = item as Record<string, unknown>;
    const str = (...keys: string[]) => keys.map((k) => r[k]).find((v): v is string => typeof v === "string");
    const id = str("id", "key", "slug");
    if (!id) return [];
    const title = str("title", "name") ?? (r.title && typeof r.title === "object" ? (pick(r.title as Record<string, string>, "en") ?? id) : id);
    const rawSha = r.sha256 ?? r.zipSha256;
    if (rawSha !== undefined && rawSha !== null && rawSha !== "" && (typeof rawSha !== "string" || !SHA256_RE.test(rawSha))) {
      throw fail("invalid_input", "Malformed checksum in catalog entry");
    }
    const sha = typeof rawSha === "string" && rawSha ? rawSha.toLowerCase() : undefined;
    return [{
      id, title, summary: str("summary", "description") ?? "",
      ...(str("version") ? { version: str("version") } : {}), ...(str("kind") ? { kind: str("kind") } : {}),
      ...(str("archiveUrl", "downloadUrl", "url") ? { archiveUrl: str("archiveUrl", "downloadUrl", "url") } : {}),
      ...(str("github", "repo") ? { github: str("github", "repo") } : {}),
      ...(str("ref") ? { ref: str("ref") } : {}), ...(str("path", "subpath") ? { subpath: str("path", "subpath") } : {}),
      ...(sha ? { sha256: sha } : {}),
    }];
  });
}

function isV1PackDir(dir: string): boolean {
  const names = readdirSync(dir);
  if (names.some((n) => V1_FILES.has(n))) return true;
  if (!names.includes("manifest.json")) return false;
  try {
    const m = parseJson(readFileSync(packFile(dir, "manifest.json"), "utf8"), "manifest.json");
    return Boolean(m && typeof m === "object" && V1_KEYS.some((k) => k in (m as object)));
  } catch { return false; }
}

const requireSlug = (raw: string) => { if (!SLUG_RE.test(raw)) throw fail("invalid_input", "Invalid pack folder id"); return raw; };
const sanitizeSlug = (raw: string) => requireSlug(raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[_-]+|[-]+$/g, "").slice(0, 64) || "pack");
const isBuiltinSlug = (builtin: ReturnType<typeof findPacks>, slug: string) =>
  [...builtin.worlds.keys(), ...builtin.themes.keys()].some((k) => k.toLowerCase() === slug.toLowerCase());

function revokeIds(packsDir: string, gamesPath: string, ids: readonly string[]): void {
  for (const id of ids) {
    try { revokePermission(findPacks({ packs: packsDir }), gamesPath, id); }
    catch (error) { if ((error as { code?: string }).code !== "not_found") throw error; }
  }
}

function validateStagePack(stageDir: string, packsDir: string, slug: string, allowReplace: boolean) {
  const has = (name: string) => existsSync(join(stageDir, name));
  const hasWorld = has("world.json"), hasTheme = has("theme.json"), hasPlugin = has("plugin.json");
  if (!hasWorld && !hasTheme && !hasPlugin) {
    if (isV1PackDir(stageDir)) throw fail("v1_pack", "This is a Covel V1 pack and cannot be installed in Covel V3.");
    throw fail("invalid_input", "Pack must contain world.json, theme.json, or plugin.json");
  }
  const builtin = findPacks({}), slugLower = slug.toLowerCase();
  if (isBuiltinSlug(builtin, slug)) throw fail("not_allowed", `Pack id "${slug}" conflicts with a built-in pack`);
  const kinds: InstalledPackRecord["kinds"] = [];
  let title = slug, pluginId: string | undefined, pluginDigest: string | undefined;
  try {
    if (hasWorld) { const w = readWorld(stageDir); if (w.cover) packFile(stageDir, w.cover); if (w.style) packFile(stageDir, w.style); kinds.push(w.extends ? "extension" : "world"); title = pick(w.title, "en") ?? title; }
    if (hasTheme) { const t = themeManifest.parse(readJson(stageDir, "theme.json")); packFile(stageDir, "theme.css"); kinds.push("theme"); title = pick(t.title, "en") ?? title; }
    if (hasPlugin) {
      const p = readPluginManifest(stageDir);
      if (p.id.startsWith("official.") || builtin.plugins.has(p.id)) throw fail("not_allowed", `Plugin id "${p.id}" conflicts with a built-in plugin`);
      packFile(stageDir, "index.ts");
      pluginDigest = snapshot(stageDir).digest; // Purely static; NEVER executes plugin code.
      pluginId = p.id;
      kinds.push("plugin");
      if (!hasWorld && !hasTheme) title = pick(p.title, "en") ?? title;
    }
  } catch (error) {
    if (error instanceof CovelError) throw error;
    throw fail("invalid_input", sanitizePathError(problem(error), stageDir));
  }
  if (existsSync(packsDir)) {
    const dirNames = readdirSync(packsDir);
    if (dirNames.some((n) => n.toLowerCase() === slugLower && (!allowReplace || n !== slug))) throw fail("conflict", `Pack "${slug}" is already installed`);
    if (pluginId) {
      const clash = findPacks({ packs: packsDir }).plugins.get(pluginId);
      if (clash && clash.external && basename(clash.folder).toLowerCase() !== slugLower) throw fail("conflict", `Plugin "${pluginId}" is already installed in another pack`);
    }
  }
  return { title, kinds, pluginId, pluginDigest };
}

function readInstalledStore(gamesPath?: string, strict = true): Record<string, InstalledPackRecord> {
  if (!gamesPath || gamesPath === ":memory:") return {};
  try { return readSafeJson(join(dirname(resolve(gamesPath)), "installed.json"), installedStoreSchema, {}, "installed.json"); }
  catch (error) { if (strict) throw error; return {}; }
}

export const listInstalledPacks = (packsDir?: string, gamesPath?: string, strict = true): InstalledPackRecord[] =>
  Object.values(readInstalledStore(gamesPath, strict)).filter((r) => !packsDir || existsSync(join(resolve(packsDir), r.slug))).sort((a, b) => a.slug.localeCompare(b.slug));

function linkedPlugins(packsDir: string, slug: string, store: Record<string, InstalledPackRecord>): string[] {
  const ids = new Set<string>();
  if (store[slug]?.pluginId) ids.add(store[slug]!.pluginId!);
  const slugLower = slug.toLowerCase(), targetDir = join(packsDir, slug);
  if (existsSync(packsDir)) {
    for (const p of findPacks({ packs: packsDir }).plugins.values()) if (p.external && basename(p.folder).toLowerCase() === slugLower) ids.add(p.id);
  }
  if (existsSync(join(targetDir, "plugin.json"))) try { ids.add(readPluginManifest(targetDir).id); } catch {}
  return [...ids];
}

export function commitPreparedPack(prepared: PreparedPack, opts: { packsDir: string; gamesPath: string }): { record: InstalledPackRecord; affectedPluginIds: string[] } {
  const slug = requireSlug(prepared.slug), packsDir = resolve(opts.packsDir);
  const storePath = join(configDir(opts.gamesPath), "installed.json");
  if (prepared.verifySource) prepared.verifySource(readTrustedSources(opts.gamesPath).all);
  wrapFs(() => mkdirSync(packsDir, { recursive: true }), "packs folder");
  statKind(packsDir, "dir", "packs folder");

  const stageDir = wrapFs(() => mkdtempSync(join(dirname(packsDir), ".covel-stage-")), "staging folder");
  const targetDir = join(packsDir, slug);
  let backupDir: string | undefined;
  try {
    extractZipToDir(prepared.zipBytes, stageDir, { subpath: prepared.subpath });
    const meta = validateStagePack(stageDir, packsDir, slug, Boolean(prepared.replace));
    const store = readInstalledStore(opts.gamesPath), now = new Date().toISOString();
    const prevPluginIds = prepared.replace ? linkedPlugins(packsDir, slug, store) : [];
    const record: InstalledPackRecord = {
      slug, title: meta.title, kinds: meta.kinds, ...(meta.pluginId ? { pluginId: meta.pluginId } : {}),
      source: prepared.source, installedAt: store[slug]?.installedAt ?? now, updatedAt: now,
      archiveSha256: createHash("sha256").update(prepared.zipBytes).digest("hex"), ...(meta.pluginDigest ? { pluginDigest: meta.pluginDigest } : {}),
    };
    const exists = statKind(targetDir, "dir", "pack folder", "Existing pack path is not a regular directory");
    if (exists && !prepared.replace) throw fail("conflict", `Pack "${slug}" is already installed`);
    if (exists) { backupDir = join(dirname(packsDir), `.covel-backup-${process.pid}-${randomBytes(4).toString("hex")}`); wrapFs(() => renameSync(targetDir, backupDir!), "pack folder"); }
    try {
      wrapFs(() => renameSync(stageDir, targetDir), "pack folder");
      writeSafeJson(storePath, { ...store, [slug]: record }, "installed.json");
    } catch (error) {
      try { rmSync(targetDir, { recursive: true, force: true }); } catch {}
      if (backupDir && existsSync(backupDir)) try { renameSync(backupDir, targetDir); } catch {}
      throw error;
    }
    if (backupDir) try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
    revokeIds(packsDir, opts.gamesPath, prevPluginIds.filter((id) => id !== meta.pluginId));
    return { record, affectedPluginIds: [...new Set([...prevPluginIds, ...(meta.pluginId ? [meta.pluginId] : [])])] };
  } finally {
    if (existsSync(stageDir)) try { rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

export function prepareZipPack(opts: { zipBytes: Buffer; slug?: string; name?: string; subpath?: string; replace?: boolean }): PreparedPack {
  const cleanName = opts.name?.split(/[/\\]/).pop() || undefined;
  const slug = opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(cleanName ? cleanName.replace(/\.zip$/i, "") : "pack");
  return { zipBytes: opts.zipBytes, slug, source: { kind: "zip", ...(cleanName ? { name: cleanName } : {}) }, subpath: opts.subpath, replace: opts.replace };
}

export const installFromZip = (opts: { zipBytes: Buffer; packsDir: string; gamesPath: string; slug?: string; name?: string; subpath?: string; replace?: boolean }): InstalledPackRecord =>
  commitPreparedPack(prepareZipPack(opts), opts).record;

export async function downloadGitHubPack(opts: { spec: string; gamesPath: string; slug?: string; subpath?: string; replace?: boolean; fetch?: typeof fetch }): Promise<PreparedPack> {
  const parsed = parseGitHubSpec(opts.spec);
  const subpath = opts.subpath ? normalizeArchivePath(opts.subpath.replace(/\/+$/, "")).path : parsed.subpath;
  const verify = (sources: readonly string[]) => { if (!isTrustedGitHub(parsed.owner, parsed.repo, sources)) throw fail("untrusted_source", `Untrusted source: github:${parsed.owner}/${parsed.repo}`); };
  const sources = readTrustedSources(opts.gamesPath).all;
  verify(sources);
  const zipBytes = await safeFetchBytes(ghZipUrl(parsed.owner, parsed.repo, parsed.ref), { fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes, allowRedirect: ghRedirectCheck(sources, parsed) });
  return {
    zipBytes, slug: opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(subpath ? basename(subpath) : parsed.repo),
    source: { kind: "github", owner: parsed.owner, repo: parsed.repo, ...(parsed.ref ? { ref: parsed.ref } : {}), ...(subpath ? { subpath } : {}) },
    subpath, replace: opts.replace, verifySource: verify,
  };
}

export async function downloadCatalogPack(opts: { catalogUrl: string; entryId: string; gamesPath: string; slug?: string; replace?: boolean; fetch?: typeof fetch }): Promise<PreparedPack> {
  const sources = readTrustedSources(opts.gamesPath).all, catalog = isTrustedOrigin(opts.catalogUrl, sources);
  const entry = (await fetchCatalog(catalog.href, opts.gamesPath, { fetch: opts.fetch })).find((e) => e.id === opts.entryId);
  if (!entry) throw fail("not_found", `Catalog entry "${opts.entryId}" not found`);
  let zipBytes: Buffer, verify: (s: readonly string[]) => void;
  if (entry.archiveUrl) {
    const resolved = URL.parse(entry.archiveUrl, catalog);
    if (!resolved || resolved.username || resolved.password) throw fail("invalid_input", "Invalid archive URL in catalog");
    const trustedOrigin = resolved.origin === catalog.origin || sources.includes(resolved.origin);
    const gh = trustedOrigin ? null : parseTrustedGitHubUrl(resolved, sources);
    if (!trustedOrigin && !gh) throw fail("untrusted_source", `Untrusted archive source: ${resolved.hostname}`);
    if (catalog.protocol === "https:" && resolved.protocol !== "https:") throw fail("untrusted_source", "Refused insecure archive URL");
    verify = (s) => { isTrustedOrigin(catalog.href, s); if (gh ? !isTrustedGitHub(gh.owner, gh.repo, s) : resolved.origin !== catalog.origin && !s.includes(resolved.origin)) throw fail("untrusted_source", "Untrusted source"); };
    zipBytes = await safeFetchBytes(resolved.href, {
      fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes,
      allowRedirect: gh ? ghRedirectCheck(sources, gh) : (n) => n.origin === catalog.origin || n.origin === resolved.origin,
    });
  } else if (entry.github) {
    const gh = parseGitHubSpec(entry.github);
    verify = (s) => { isTrustedOrigin(catalog.href, s); if (!isTrustedGitHub(gh.owner, gh.repo, s)) throw fail("untrusted_source", `Untrusted source: github:${gh.owner}/${gh.repo}`); };
    verify(sources);
    zipBytes = await safeFetchBytes(ghZipUrl(gh.owner, gh.repo, entry.ref ?? gh.ref), { fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes, allowRedirect: ghRedirectCheck(sources, gh) });
  } else throw fail("invalid_input", "Catalog entry has no downloadable archive");
  if (entry.sha256 && createHash("sha256").update(zipBytes).digest("hex") !== entry.sha256) throw fail("invalid_input", "Downloaded archive checksum does not match catalog");
  return {
    zipBytes, slug: opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(entry.id),
    source: {
      kind: "catalog", catalogUrl: catalog.href, entryId: entry.id,
      ...(entry.archiveUrl ? { archiveUrl: entry.archiveUrl } : {}), ...(entry.github ? { github: entry.github } : {}),
      ...(entry.ref ? { ref: entry.ref } : {}), ...(entry.subpath ? { subpath: entry.subpath } : {}), ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
    },
    subpath: entry.subpath, replace: opts.replace, verifySource: verify,
  };
}

export async function prepareUpdatePack(opts: { slug: string; gamesPath: string; zipBytes?: Buffer; ref?: string; fetch?: typeof fetch }): Promise<PreparedPack> {
  const slug = requireSlug(opts.slug), existing = readInstalledStore(opts.gamesPath)[slug];
  if (!existing) throw fail("not_found", `Installed pack "${slug}" not found`);
  if (opts.zipBytes) return { zipBytes: opts.zipBytes, slug, source: { kind: "zip", name: existing.source.kind === "zip" ? existing.source.name : `${slug}.zip` }, replace: true };
  if (existing.source.kind === "github") {
    const ref = opts.ref ?? existing.source.ref;
    return downloadGitHubPack({ spec: `${existing.source.owner}/${existing.source.repo}${ref ? `@${ref}` : ""}${existing.source.subpath ? `#${existing.source.subpath}` : ""}`, gamesPath: opts.gamesPath, slug, replace: true, fetch: opts.fetch });
  }
  if (existing.source.kind === "catalog") return downloadCatalogPack({ catalogUrl: existing.source.catalogUrl, entryId: existing.source.entryId, gamesPath: opts.gamesPath, slug, replace: true, fetch: opts.fetch });
  throw fail("invalid_input", "Local ZIP packs require a new ZIP file to update");
}

export const installFromGitHub = async (opts: { spec: string; packsDir: string; gamesPath: string; slug?: string; subpath?: string; replace?: boolean; fetch?: typeof fetch }) =>
  commitPreparedPack(await downloadGitHubPack(opts), opts).record;

export const installFromCatalog = async (opts: { catalogUrl: string; entryId: string; packsDir: string; gamesPath: string; slug?: string; replace?: boolean; fetch?: typeof fetch }) =>
  commitPreparedPack(await downloadCatalogPack(opts), opts).record;

export const updateInstalledPack = async (opts: { slug: string; packsDir: string; gamesPath: string; zipBytes?: Buffer; ref?: string; fetch?: typeof fetch }) =>
  commitPreparedPack(await prepareUpdatePack(opts), opts).record;

export function removeInstalledPack(opts: { slug: string; packsDir: string; gamesPath: string }): { removedPluginIds: string[] } {
  const slug = requireSlug(opts.slug), packsDir = resolve(opts.packsDir);
  if (isBuiltinSlug(findPacks({}), slug)) throw fail("not_allowed", "Built-in packs cannot be removed");
  const storePath = join(configDir(opts.gamesPath), "installed.json"), store = readInstalledStore(opts.gamesPath);
  const targetDir = join(packsDir, slug);
  const isDir = statKind(packsDir, "dir", "packs folder") && statKind(targetDir, "dir", "pack folder", "Pack path is not a regular directory");
  if (!isDir && !store[slug]) throw fail("not_found", `Pack "${slug}" is not installed`);
  const removedPluginIds = linkedPlugins(packsDir, slug, store);
  revokeIds(packsDir, opts.gamesPath, removedPluginIds);
  if (isDir) wrapFs(() => rmSync(targetDir, { recursive: true, force: true }), "pack folder");
  if (store[slug]) writeSafeJson(storePath, Object.fromEntries(Object.entries(store).filter(([k]) => k !== slug)), "installed.json");
  return { removedPluginIds };
}
