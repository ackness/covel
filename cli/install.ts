import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { CovelError, fail, pick } from "#kernel";
import { isPostgresUrl } from "../plugins/storage-postgres/index.ts";
import { commitFilePair, readBodyBuffer, readRegularJson, safeDecode, statNoFollow, type FileCommitOp } from "./host-io.ts";
import { findPacks, packFile, parseJson, problem, readJson, readPluginManifest, readWorld, themeManifest } from "./packs.ts";
import { snapshot } from "./plugins.ts";
import { planRevocations, sanitizePathError } from "./trust.ts";
import { extractZipToDir, normalizeArchivePath, ZIP_LIMITS } from "./zip.ts";

export const DEFAULT_TRUSTED_SOURCES = ["github:covel-ai/*", "https://api.covel.cc", "https://plugins.covel.cc", "https://worlds.covel.cc"] as const;

const GH_CDN_HOSTS = new Set(["objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_PAGES = 20;
const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const GH_PART_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const GH_REF_RE = /^[a-zA-Z0-9._/-]{1,120}$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const V1_FILES = new Set(["world.yaml", "world.yml", "WORLD.md", "PLUGIN.md"]);
const V1_KEYS = ["apiVersion", "pluginId", "runtimes", "hooks", "worldId", "schemaVersion"];

export const packSlugSchema = z.string().regex(SLUG_RE);
const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("zip"), name: z.string().optional(), subpath: z.string().optional() }),
  z.object({ kind: z.literal("github"), owner: z.string(), repo: z.string(), ref: z.string().optional(), subpath: z.string().optional() }),
  z.object({
    kind: z.literal("catalog"), catalogUrl: z.string(), entryId: z.string(),
    archiveUrl: z.string().optional(), github: z.string().optional(), ref: z.string().optional(), subpath: z.string().optional(), sha256: z.string().optional(),
  }),
]);
const installedRecordSchema = z.object({
  slug: packSlugSchema, title: z.string(), kinds: z.array(z.enum(["world", "extension", "theme", "plugin"])),
  pluginId: z.string().optional(), packsDir: z.string().optional(), dirId: z.string().optional(),
  source: sourceSchema, installedAt: z.string(), updatedAt: z.string(),
  archiveSha256: z.string(), pluginDigest: z.string().optional(),
});
export type PackSource = z.infer<typeof sourceSchema>;
export type InstalledPackRecord = z.infer<typeof installedRecordSchema>;
export type CatalogPackEntry = {
  id: string; key?: string; title: string; summary: string; version?: string; kind?: string; installable: boolean;
  archiveUrl?: string; github?: string; ref?: string; subpath?: string; sha256?: string;
};
export type PreparedPack = {
  zipBytes: Buffer; slug: string; source: PackSource; subpath?: string; replace?: boolean;
  expectedRecord?: InstalledPackRecord; verifySource?: (sources: readonly string[]) => void;
};
export type CommitHooks = { writeFd?: (fd: number, data: Buffer | string) => void; rename?: typeof renameSync; beforeJsonCommit?: () => void; removeDir?: (path: string) => void };

const installedStoreSchema = z.record(z.string(), installedRecordSchema);
const sourcesStoreSchema = z.object({ sources: z.array(z.string()).default([]) });
const isLoopback = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "[::1]";
const ghZipUrl = (owner: string, repo: string, ref?: string) =>
  `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${(ref ?? "HEAD").split("/").map(encodeURIComponent).join("/")}`;
const validateGitHubRef = (ref: string) => {
  if (!GH_REF_RE.test(ref) || ref.includes("..") || ref.startsWith("/") || ref.endsWith("/") || ref.includes("//")) throw fail("invalid_input", "Invalid GitHub ref");
  return ref;
};
const normalizeSubpath = (raw?: string) => (raw ? normalizeArchivePath(raw.replace(/\/+$/, "")).path : undefined);
const wrapFs = <T>(fn: () => T, label: string): T => {
  try { return fn(); } catch (error) { if (error instanceof CovelError) throw error; throw fail("unavailable", `Could not access ${label}`); }
};
const hasFileGames = (gamesPath?: string): gamesPath is string => Boolean(gamesPath && gamesPath !== ":memory:" && !isPostgresUrl(gamesPath));

function configDir(gamesPath: string): string {
  if (!hasFileGames(gamesPath)) throw fail("not_allowed", "Pack installation is not configured here");
  return dirname(resolve(gamesPath));
}

function assertConfigDir(gamesPath: string): string {
  const dir = configDir(gamesPath);
  wrapFs(() => mkdirSync(dir, { recursive: true }), "config folder");
  statKind(dir, "dir", "Config folder");
  return dir;
}

function statKind(path: string, kind: "file" | "dir", label: string, msg = `${label} must be a regular ${kind === "file" ? "file" : "directory"}`): boolean {
  const st = statNoFollow(path, label, "unavailable");
  if (!st) return false;
  if (kind === "file" ? !st.isFile() : !st.isDirectory()) throw fail("not_allowed", msg);
  return true;
}

const readSafeJson = <T>(path: string, schema: z.ZodType<T>, fallback: T, label: string): T =>
  readRegularJson(path, (v) => schema.parse(v), label, { statCode: "unavailable", nonFileCode: "not_allowed", invalidCode: "invalid_input" }) ?? fallback;

export function pickFreePackSlug(packsDir: string, base: string, reserved: ReadonlySet<string> = new Set(), label = "pack"): string {
  const taken = new Set([...reserved, ...(existsSync(packsDir) ? readdirSync(packsDir).map((n) => n.toLowerCase()) : [])]);
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`.toLowerCase())) return `${base}-${i}`;
  throw fail("conflict", `Could not choose a unique ${label} id`);
}

const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));

function canonicalPath(target: string): string {
  const abs = resolve(target);
  try { return realpathSync(abs); } catch {}
  const parent = dirname(abs);
  return parent === abs ? abs : join(canonicalPath(parent), basename(abs));
}

export function dirIdentity(target: string): string | undefined {
  try { const st = lstatSync(target, { bigint: true }); return st.isDirectory() ? `${st.dev}:${st.ino}` : undefined; } catch { return undefined; }
}

export function withPackLock<T>(packsDir: string, gamesPath: string | undefined, fn: () => T): T {
  const packsParent = dirname(resolve(packsDir));
  wrapFs(() => mkdirSync(packsParent, { recursive: true }), "packs parent folder");
  statKind(packsParent, "dir", "Packs parent folder");
  const dirs = [packsParent];
  if (hasFileGames(gamesPath)) {
    const cfgDir = assertConfigDir(gamesPath);
    if (canonicalPath(cfgDir) !== canonicalPath(packsParent)) dirs.push(cfgDir);
  }
  // Lock packsParent (plus distinct cfgDir) in sorted canonical order to avoid deadlocks.
  dirs.sort((a, b) => canonicalPath(a).localeCompare(canonicalPath(b)));
  return dirs.length === 2 ? withInstallLock(dirs[0]!, () => withInstallLock(dirs[1]!, fn)) : withInstallLock(dirs[0]!, fn);
}

function isDeadLockHolder(lockPath: string): boolean {
  let raw = "";
  try { raw = readFileSync(lockPath, "utf8").trim(); } catch { return false; }
  const match = /^(\d+)$/.exec(raw);
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

function withInstallLock<T>(dir: string, fn: () => T): T {
  const lockPath = join(dir, ".covel-install.lock");
  let fd: number | undefined, lockId: string | undefined;
  const deadline = Date.now() + 2500;
  for (;;) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`);
      closeSync(fd);
      fd = undefined;
      const st = lstatSync(lockPath, { bigint: true });
      lockId = `${st.dev}:${st.ino}`;
      break;
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd); } catch {} fd = undefined; }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw fail("unavailable", "Could not access pack lock");
      const st = statNoFollow(lockPath, "Pack lock", "unavailable");
      if (!st) continue;
      if (!st.isFile()) throw fail("not_allowed", "Pack lock must be a regular file");
      if (isDeadLockHolder(lockPath)) { try { rmSync(lockPath, { force: true }); } catch {} continue; }
      if (Date.now() >= deadline) throw fail("conflict", "Another pack operation is in progress; try again");
      Atomics.wait(LOCK_WAIT, 0, 0, 20);
    }
  }
  try { return fn(); }
  finally { try { const st = lstatSync(lockPath, { bigint: true }); if (`${st.dev}:${st.ino}` === lockId) rmSync(lockPath, { force: true }); } catch {} }
}

const commitJsonFiles = (ops: readonly FileCommitOp[], hooks?: CommitHooks) =>
  commitFilePair(ops, { ...hooks, nonFileCode: "not_allowed", fsErrorCode: "unavailable", folderLabel: "Config folder", defaultMode: 0o600 });
const writeSafeJson = (path: string, data: unknown, label: string) =>
  commitJsonFiles([{ path, content: `${JSON.stringify(data, null, 2)}\n`, label }]);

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
  if (!url || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash)
    throw fail("invalid_input", "Trusted URL source must be a plain origin without credentials or path");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname)))
    throw fail("invalid_input", "Trusted URL source must use https:// (or loopback http://)");
  if (url.hostname === "169.254.169.254") throw fail("not_allowed", "Metadata host is not allowed");
  return url.origin;
}

export function readTrustedSources(gamesPath?: string, strict = true): { defaults: string[]; custom: string[]; all: string[] } {
  const defaults = [...DEFAULT_TRUSTED_SOURCES];
  if (!hasFileGames(gamesPath)) return { defaults, custom: [], all: defaults };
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
  const normalized = normalizeTrustedSource(raw);
  return withInstallLock(assertConfigDir(gamesPath), () => {
    const current = readTrustedSources(gamesPath);
    if (!current.all.includes(normalized)) writeSafeJson(join(configDir(gamesPath), "sources.json"), { sources: [...current.custom, normalized] }, "sources.json");
    return readTrustedSources(gamesPath);
  });
}

export function removeTrustedSource(gamesPath: string, raw: string) {
  const normalized = normalizeTrustedSource(raw);
  return withInstallLock(assertConfigDir(gamesPath), () => {
    const current = readTrustedSources(gamesPath);
    if (current.defaults.includes(normalized)) throw fail("not_allowed", "Default trusted sources cannot be removed");
    writeSafeJson(join(configDir(gamesPath), "sources.json"), { sources: current.custom.filter((s) => s !== normalized) }, "sources.json");
    return readTrustedSources(gamesPath);
  });
}

const isTrustedGitHub = (owner: string, repo: string, sources: readonly string[]) =>
  sources.includes(`github:${owner.toLowerCase()}/*`) || sources.includes(`github:${owner.toLowerCase()}/${repo.toLowerCase()}`);

function parseTrustedGitHubUrl(u: URL, sources: readonly string[], pinned?: { owner: string; repo: string }): { owner: string; repo: string } | null {
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.port !== "" || u.username || u.password || (host !== "github.com" && host !== "codeload.github.com")) return null;
  if (/(?:^|\/)(?:\.\.?|%2e)/i.test(u.pathname)) return null;
  const [owner, repo] = u.pathname.replace(/^\/+/, "").split("/");
  if (!owner || !repo || owner.includes("%") || repo.includes("%")) return null;
  if (!GH_PART_RE.test(owner) || owner.includes("..") || !GH_PART_RE.test(repo) || repo.includes("..")) return null;
  if (pinned && (owner.toLowerCase() !== pinned.owner.toLowerCase() || repo.toLowerCase() !== pinned.repo.toLowerCase())) return null;
  return isTrustedGitHub(owner, repo, sources) ? { owner, repo } : null;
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
    if (!url || url.protocol !== "https:" || url.port !== "" || url.hostname.toLowerCase() !== "github.com" || url.username || url.password)
      throw fail("invalid_input", "Only https://github.com/owner/repo URLs are supported");
    const segs = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (segs.length < 2) throw fail("invalid_input", "Invalid GitHub repository URL");
    owner = segs[0]!;
    repo = segs[1]!.replace(/\.git$/i, "");
    if (segs[2] === "tree" && segs[3]) {
      ref = safeDecode(segs[3]);
      if (segs.length > 4) subpath = segs.slice(4).map((s) => safeDecode(s)).join("/");
    } else if (segs.length > 2) throw fail("invalid_input", "Unsupported GitHub URL path");
    if (url.hash.length > 1) subpath = safeDecode(url.hash.slice(1));
  } else {
    const hashIdx = trimmed.indexOf("#"), beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    if (hashIdx >= 0 && hashIdx < trimmed.length - 1) subpath = trimmed.slice(hashIdx + 1);
    const atIdx = beforeHash.indexOf("@"), parts = (atIdx >= 0 ? beforeHash.slice(0, atIdx) : beforeHash).split("/");
    if (parts.length !== 2) throw fail("invalid_input", "Expected owner/repo[@ref][#subpath]");
    [owner, repo] = parts as [string, string];
    if (atIdx >= 0) ref = beforeHash.slice(atIdx + 1);
  }
  if (!GH_PART_RE.test(owner) || owner.includes("..") || !GH_PART_RE.test(repo) || repo.includes("..")) throw fail("invalid_input", "Invalid GitHub owner or repository name");
  if (ref !== undefined) validateGitHubRef(ref);
  if (subpath !== undefined) subpath = normalizeSubpath(subpath);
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
    return (await readBodyBuffer(res.body, options.maxBytes, { onLimit: () => fail("pack_too_large", "Download exceeds maximum allowed size") }))!;
  }
  throw fail("unavailable", "Too many redirects");
}

/** Fetches and normalizes a Covel catalog JSON from a trusted catalog origin (following bounded nextCursor pages). */
export async function fetchCatalog(catalogUrl: string, gamesPath?: string, options: { fetch?: typeof fetch } = {}): Promise<CatalogPackEntry[]> {
  const parsedUrl = isTrustedOrigin(catalogUrl, readTrustedSources(gamesPath).all);
  const out: CatalogPackEntry[] = [], seenCursors = new Set<string>();
  let nextUrl: URL | null = parsedUrl;
  for (let page = 0; nextUrl; page++) {
    const raw = await safeFetchBytes(nextUrl.href, { fetch: options.fetch, maxBytes: MAX_CATALOG_BYTES, allowRedirect: (n) => n.origin === parsedUrl.origin });
    let json: unknown;
    try { json = JSON.parse(raw.toString("utf8")); } catch { throw fail("invalid_input", "Catalog response is not valid JSON"); }
    const obj = json && typeof json === "object" ? (json as Record<string, unknown>) : null;
    const list = Array.isArray(json) ? json : Array.isArray(obj?.entries) ? obj.entries : Array.isArray(obj?.packs) ? obj.packs : Array.isArray(obj?.items) ? obj.items : null;
    if (!list) throw fail("invalid_input", "Catalog JSON must contain entries, packs, or items");
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const pickStr = (...keys: string[]) => keys.map((k) => r[k]).find((v): v is string => typeof v === "string");
      const id = pickStr("id", "key", "slug"), key = pickStr("key");
      if (!id) continue;
      const title = pickStr("title", "name") ?? (r.title && typeof r.title === "object" ? (pick(r.title as Record<string, string>, "en") ?? id) : id);
      const rawSha = r.sha256 ?? r.zipSha256;
      if (rawSha !== undefined && rawSha !== null && rawSha !== "" && (typeof rawSha !== "string" || !SHA256_RE.test(rawSha)))
        throw fail("invalid_input", "Malformed checksum in catalog entry");
      const sha = typeof rawSha === "string" && rawSha ? rawSha.toLowerCase() : undefined;
      const archiveUrl = pickStr("archiveUrl", "downloadUrl", "url"), github = pickStr("github", "repo");
      out.push({
        id, ...(key ? { key } : {}), title, summary: pickStr("summary", "description") ?? "", installable: Boolean(archiveUrl || github),
        ...(pickStr("version") ? { version: pickStr("version") } : {}), ...(pickStr("kind") ? { kind: pickStr("kind") } : {}),
        ...(archiveUrl ? { archiveUrl } : {}), ...(github ? { github } : {}),
        ...(pickStr("ref") ? { ref: pickStr("ref") } : {}), ...(pickStr("path", "subpath") ? { subpath: pickStr("path", "subpath") } : {}),
        ...(sha ? { sha256: sha } : {}),
      });
    }
    const cursor = Array.isArray(obj?.items) && typeof obj.nextCursor === "string" && obj.nextCursor ? obj.nextCursor : null;
    if (!cursor) break;
    if (seenCursors.has(cursor) || page + 1 >= MAX_CATALOG_PAGES) throw fail("pack_too_large", "Catalog pagination exceeds limit");
    seenCursors.add(cursor);
    nextUrl = new URL(parsedUrl.href);
    nextUrl.searchParams.set("cursor", cursor);
  }
  return out;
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
const recordsMatch = (a: InstalledPackRecord, b: InstalledPackRecord) =>
  a.slug === b.slug && a.installedAt === b.installedAt && a.updatedAt === b.updatedAt && a.archiveSha256 === b.archiveSha256 && JSON.stringify(a.source) === JSON.stringify(b.source);

function validateStagePack(stageDir: string, packsDir: string, slug: string, allowReplace: boolean) {
  const has = (name: string) => existsSync(join(stageDir, name));
  const hasWorld = has("world.json"), hasTheme = has("theme.json"), hasPlugin = has("plugin.json");
  if (!hasWorld && !hasTheme && !hasPlugin) {
    if (isV1PackDir(stageDir)) throw fail("v1_pack", "This is a legacy Covel V1 pack and cannot be installed in this version.");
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
      pluginDigest = snapshot(stageDir, p.scope === "host").digest; // Purely static; NEVER executes plugin code.
      pluginId = p.id;
      kinds.push("plugin");
      if (!hasWorld && !hasTheme) title = pick(p.title, "en") ?? title;
    }
  } catch (error) {
    if (error instanceof CovelError) throw error;
    throw fail("invalid_input", sanitizePathError(problem(error), stageDir));
  }
  if (existsSync(packsDir)) {
    if (readdirSync(packsDir).some((n) => n.toLowerCase() === slugLower && (!allowReplace || n !== slug))) throw fail("conflict", `Pack "${slug}" is already installed`);
    if (pluginId) {
      const clash = findPacks({ packs: packsDir }).plugins.get(pluginId);
      if (clash && clash.external && basename(clash.folder).toLowerCase() !== slugLower) throw fail("conflict", `Plugin "${pluginId}" is already installed in another pack`);
    }
  }
  return { title, kinds, pluginId, pluginDigest };
}

function readInstalledStore(gamesPath?: string, strict = true): Record<string, InstalledPackRecord> {
  if (!hasFileGames(gamesPath)) return {};
  try { return readSafeJson(join(dirname(resolve(gamesPath)), "installed.json"), installedStoreSchema, {}, "installed.json"); }
  catch (error) { if (strict) throw error; return {}; }
}

function matchesPacksDir(record: InstalledPackRecord, packsDir: string, targetDir: string, requireTarget: boolean): boolean {
  if (!record.packsDir || canonicalPath(record.packsDir) !== canonicalPath(packsDir)) return false;
  const liveId = dirIdentity(targetDir);
  return liveId ? !record.dirId || record.dirId === liveId : !requireTarget;
}

export const listInstalledPacks = (packsDir?: string, gamesPath?: string, strict = true): InstalledPackRecord[] =>
  Object.entries(readInstalledStore(gamesPath, strict))
    .filter(([k, r]) => r.slug === k && (!packsDir || matchesPacksDir(r, packsDir, join(resolve(packsDir), r.slug), true)))
    .map(([, r]) => r)
    .sort((a, b) => a.slug.localeCompare(b.slug));

/** Updates a managed pack's dirId (and optional title) inside installed.json. Caller must hold withPackLock. */
export function updateManagedPackDirId(opts: { packsDir: string; slug: string; gamesPath?: string; prevDirId?: string; nextDirId: string; title?: string; hooks?: CommitHooks }): void {
  if (!hasFileGames(opts.gamesPath)) return;
  const storePath = join(assertConfigDir(opts.gamesPath), "installed.json");
  if (!statKind(storePath, "file", "installed.json")) return;
  const store = readInstalledStore(opts.gamesPath);
  const rawRec = Object.hasOwn(store, opts.slug) && store[opts.slug]!.slug === opts.slug ? store[opts.slug]! : undefined;
  if (!rawRec?.packsDir || canonicalPath(rawRec.packsDir) !== canonicalPath(opts.packsDir)) return;
  if (rawRec.dirId && opts.prevDirId && rawRec.dirId !== opts.prevDirId) return;
  const nextRec: InstalledPackRecord = { ...rawRec, ...(opts.title ? { title: opts.title } : {}), dirId: opts.nextDirId, updatedAt: new Date().toISOString() };
  commitJsonFiles([{ path: storePath, content: `${JSON.stringify({ ...store, [opts.slug]: nextRec }, null, 2)}\n`, label: "installed.json" }], opts.hooks);
}

export type EditablePackCommitResult = {
  id: string;
  folder: string;
  files: string[];
  title: Record<string, string>;
  version: string;
};

/** Atomically creates or replaces an editable pack directory under `withPackLock`, returning the lock-captured version. */
export function commitEditablePackDir(opts: {
  root: string;
  slug: string;
  staged: string;
  tmpRoot: string;
  mode: "create" | "update";
  title: Record<string, string>;
  gamesFile?: string;
  expectedVersion?: string;
  hooks?: CommitHooks;
  beforeCommit?: () => void;
  checkEditable: (folder: string, root: string) => boolean;
  versionOf: (root: string, slug: string) => string;
  listFiles?: (folder: string) => string[];
  nonEditableCode?: "not_allowed" | "conflict";
  label?: string;
}): EditablePackCommitResult {
  const target = join(opts.root, opts.slug);
  const label = opts.label ?? "Pack";
  let keepBackup = false;
  try {
    return withPackLock(opts.root, opts.gamesFile, () => {
      opts.beforeCommit?.();
      const doRename = opts.hooks?.rename ?? renameSync;
      const backup = join(opts.tmpRoot, ".prev");
      const files = opts.listFiles ? opts.listFiles(opts.staged) : readdirSync(opts.staged).sort();
      const version = opts.versionOf(opts.tmpRoot, opts.slug);
      if (opts.mode === "create") {
        if (readdirSync(opts.root).some((n) => n.toLowerCase() === opts.slug.toLowerCase()))
          throw fail("conflict", `${label} "${opts.slug}" already exists`);
        doRename(opts.staged, target);
      } else {
        const prevDirId = dirIdentity(target);
        if (!prevDirId || !opts.checkEditable(target, opts.root))
          throw fail(opts.nonEditableCode ?? "not_allowed", `${label} "${opts.slug}" is not editable`);
        if (opts.expectedVersion && opts.versionOf(opts.root, opts.slug) !== opts.expectedVersion)
          throw fail("conflict", `${label} "${opts.slug}" changed while editing; reload and try again`);
        const nextDirId = dirIdentity(opts.staged);
        if (!nextDirId) throw fail("unavailable", `Could not inspect ${label.toLowerCase()} "${opts.slug}"`);
        doRename(target, backup);
        try { doRename(opts.staged, target); } catch (err) {
          try { doRename(backup, target); } catch {
            keepBackup = true;
            throw fail("unavailable", `Failed to update ${label.toLowerCase()} "${opts.slug}" and could not restore backup; previous copy preserved at ${backup}`);
          }
          throw err;
        }
        try {
          updateManagedPackDirId({
            packsDir: opts.root, slug: opts.slug, gamesPath: opts.gamesFile, prevDirId, nextDirId,
            title: pick(opts.title, "en") ?? Object.values(opts.title)[0], hooks: opts.hooks,
          });
        } catch (err) {
          try { doRename(target, opts.staged); doRename(backup, target); } catch {
            keepBackup = true;
            throw fail("unavailable", `Failed to update install record for "${opts.slug}" and could not restore backup; previous copy preserved at ${backup}`);
          }
          throw err;
        }
      }
      return { id: opts.slug, folder: target, files, title: opts.title, version };
    });
  } finally {
    if (!keepBackup) try { (opts.hooks?.removeDir ?? ((p: string) => rmSync(p, { recursive: true, force: true })))(opts.tmpRoot); } catch {}
  }
}

function linkedPlugins(packsDir: string, slug: string, store: Record<string, InstalledPackRecord>): string[] {
  const ids = new Set<string>(store[slug]?.pluginId ? [store[slug]!.pluginId!] : []);
  const slugLower = slug.toLowerCase(), targetDir = join(packsDir, slug);
  if (existsSync(packsDir)) for (const p of findPacks({ packs: packsDir }).plugins.values()) if (p.external && basename(p.folder).toLowerCase() === slugLower) ids.add(p.id);
  if (existsSync(join(targetDir, "plugin.json"))) try { ids.add(readPluginManifest(targetDir).id); } catch {}
  return [...ids];
}

function commitPackDirAndJson(opts: {
  slug: string; packsDir: string; targetDir: string; backupExisting: boolean;
  stage?: { dir: string; dirId: string }; fileOps: readonly FileCommitOp[]; hooks?: CommitHooks;
}): void {
  const { stage } = opts;
  let backupDir: string | undefined, movedNewIn = false;
  try {
    if (opts.backupExisting) {
      backupDir = join(dirname(opts.packsDir), `.covel-backup-${process.pid}-${randomBytes(4).toString("hex")}`);
      wrapFs(() => renameSync(opts.targetDir, backupDir!), "pack folder");
    }
    if (stage) { wrapFs(() => renameSync(stage.dir, opts.targetDir), "pack folder"); movedNewIn = true; }
    opts.hooks?.beforeJsonCommit?.();
    commitJsonFiles(opts.fileOps, opts.hooks);
  } catch (error) {
    if (movedNewIn && stage) {
      const liveId = dirIdentity(opts.targetDir);
      if ((liveId && liveId !== stage.dirId) || (!liveId && existsSync(opts.targetDir)))
        throw fail("conflict", `Pack "${opts.slug}" changed on disk during rollback; preserved live directory and backup`);
      if (liveId === stage.dirId) try { rmSync(opts.targetDir, { recursive: true, force: true }); } catch {}
    }
    if (backupDir && existsSync(backupDir)) {
      if (existsSync(opts.targetDir))
        throw fail("conflict", `Pack "${opts.slug}" changed on disk during rollback; preserved live directory and backup`);
      try { renameSync(backupDir, opts.targetDir); } catch {}
    }
    throw error;
  }
  if (backupDir) try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
}

export function commitPreparedPack(prepared: PreparedPack, opts: { packsDir: string; gamesPath: string; hooks?: CommitHooks }): { record: InstalledPackRecord; affectedPluginIds: string[] } {
  const slug = requireSlug(prepared.slug), packsDir = resolve(opts.packsDir), cfgDir = assertConfigDir(opts.gamesPath);
  return withPackLock(packsDir, opts.gamesPath, () => {
    const storePath = join(cfgDir, "installed.json");
    statKind(storePath, "file", "installed.json");
    prepared.verifySource?.(readTrustedSources(opts.gamesPath).all);
    wrapFs(() => mkdirSync(packsDir, { recursive: true }), "packs folder");
    statKind(packsDir, "dir", "packs folder");
    const canonPacks = canonicalPath(packsDir), store = readInstalledStore(opts.gamesPath), targetDir = join(packsDir, slug);
    const exists = statKind(targetDir, "dir", "pack folder", "Existing pack path is not a regular directory");
    const rawRec = Object.hasOwn(store, slug) && store[slug]!.slug === slug ? store[slug]! : undefined;
    const managed = rawRec && matchesPacksDir(rawRec, packsDir, targetDir, false) ? rawRec : undefined;
    if (prepared.expectedRecord) {
      if (!managed || !exists) throw fail("not_found", `Installed pack "${slug}" not found`);
      if (!recordsMatch(managed, prepared.expectedRecord)) throw fail("conflict", `Pack "${slug}" changed while updating; try again`);
    }
    if (exists && !prepared.replace) throw fail("conflict", `Pack "${slug}" is already installed`);
    if (exists && !managed) throw fail("not_allowed", `Directory "${slug}" is not managed by the pack installer`);
    if (!exists && rawRec && !managed) throw fail("conflict", `Pack "${slug}" is already installed in another packs folder`);

    // Inherit prior subpath on replace/ZIP update when caller didn't pass a new subpath explicitly.
    const inheritedSubpath = prepared.replace && prepared.source.kind === "zip" && prepared.subpath === undefined ? managed?.source.subpath : undefined;
    const effectiveSubpath = normalizeSubpath(prepared.subpath ?? inheritedSubpath);
    const effectiveSource: PackSource = prepared.source.kind === "zip" && effectiveSubpath ? { ...prepared.source, subpath: effectiveSubpath } : prepared.source;

    const stageDir = wrapFs(() => mkdtempSync(join(dirname(packsDir), ".covel-stage-")), "staging folder");
    try {
      extractZipToDir(prepared.zipBytes, stageDir, { subpath: effectiveSubpath });
      const meta = validateStagePack(stageDir, packsDir, slug, Boolean(prepared.replace));
      const now = new Date().toISOString();
      const prevPluginIds = prepared.replace ? linkedPlugins(packsDir, slug, store) : [];
      const revokeTargets = prevPluginIds.filter((id) => id !== meta.pluginId);
      const trustPlan = revokeTargets.length > 0 ? planRevocations(opts.gamesPath, revokeTargets) : undefined;
      if (trustPlan?.next) statKind(trustPlan.path, "file", "trusted.json");
      const movedDirId = dirIdentity(stageDir);
      if (!movedDirId) throw fail("unavailable", "Could not access staging folder");
      const record: InstalledPackRecord = {
        slug, title: meta.title, kinds: meta.kinds, ...(meta.pluginId ? { pluginId: meta.pluginId } : {}),
        packsDir: canonPacks, dirId: movedDirId, source: effectiveSource, installedAt: managed?.installedAt ?? now, updatedAt: now,
        archiveSha256: createHash("sha256").update(prepared.zipBytes).digest("hex"), ...(meta.pluginDigest ? { pluginDigest: meta.pluginDigest } : {}),
      };
      const fileOps: FileCommitOp[] = [
        { path: storePath, content: `${JSON.stringify({ ...store, [slug]: record }, null, 2)}\n`, label: "installed.json" },
        ...(trustPlan?.next ? [{ path: trustPlan.path, content: `${JSON.stringify(trustPlan.next, null, 2)}\n`, label: "trusted.json" }] : []),
      ];
      commitPackDirAndJson({ slug, packsDir, targetDir, backupExisting: exists, stage: { dir: stageDir, dirId: movedDirId }, fileOps, hooks: opts.hooks });
      return { record, affectedPluginIds: [...new Set([...prevPluginIds, ...(meta.pluginId ? [meta.pluginId] : [])])] };
    } finally { if (existsSync(stageDir)) try { rmSync(stageDir, { recursive: true, force: true }); } catch {} }
  });
}

export function readLocalZip(file: string): Buffer {
  const full = resolve(file);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = statSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw fail("not_found", `ZIP file not found: ${file}`);
    throw error;
  }
  if (!st.isFile()) throw fail("invalid_input", "Not a regular file");
  if (st.size > ZIP_LIMITS.maxArchiveBytes) throw fail("pack_too_large", "ZIP archive exceeds maximum size");
  return readFileSync(full);
}

export function prepareZipPack(opts: { zipBytes: Buffer; slug?: string; name?: string; subpath?: string; replace?: boolean; expectedRecord?: InstalledPackRecord }): PreparedPack {
  const cleanName = opts.name?.split(/[/\\]/).pop() || undefined, subpath = normalizeSubpath(opts.subpath);
  const slug = opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(cleanName ? cleanName.replace(/\.zip$/i, "") : "pack");
  return { zipBytes: opts.zipBytes, slug, source: { kind: "zip", ...(cleanName ? { name: cleanName } : {}), ...(subpath ? { subpath } : {}) }, subpath, replace: opts.replace, expectedRecord: opts.expectedRecord };
}

export const installFromZip = (opts: { zipBytes: Buffer; packsDir: string; gamesPath: string; slug?: string; name?: string; subpath?: string; replace?: boolean }): InstalledPackRecord =>
  commitPreparedPack(prepareZipPack(opts), opts).record;

export async function downloadGitHubPack(opts: { spec: string; gamesPath: string; slug?: string; subpath?: string; replace?: boolean; expectedRecord?: InstalledPackRecord; fetch?: typeof fetch }): Promise<PreparedPack> {
  const parsed = parseGitHubSpec(opts.spec), subpath = normalizeSubpath(opts.subpath) ?? parsed.subpath;
  const verify = (sources: readonly string[]) => { if (!isTrustedGitHub(parsed.owner, parsed.repo, sources)) throw fail("untrusted_source", `Untrusted source: github:${parsed.owner}/${parsed.repo}`); };
  const sources = readTrustedSources(opts.gamesPath).all;
  verify(sources);
  const zipBytes = await safeFetchBytes(ghZipUrl(parsed.owner, parsed.repo, parsed.ref), { fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes, allowRedirect: ghRedirectCheck(sources, parsed) });
  return {
    zipBytes, slug: opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(subpath ? basename(subpath) : parsed.repo),
    source: { kind: "github", owner: parsed.owner, repo: parsed.repo, ...(parsed.ref ? { ref: parsed.ref } : {}), ...(subpath ? { subpath } : {}) },
    subpath, replace: opts.replace, expectedRecord: opts.expectedRecord, verifySource: verify,
  };
}

export async function downloadCatalogPack(opts: { catalogUrl: string; entryId: string; gamesPath: string; slug?: string; replace?: boolean; expectedRecord?: InstalledPackRecord; fetch?: typeof fetch }): Promise<PreparedPack> {
  const sources = readTrustedSources(opts.gamesPath).all, catalog = isTrustedOrigin(opts.catalogUrl, sources);
  const all = await fetchCatalog(catalog.href, opts.gamesPath, { fetch: opts.fetch });
  const byKey = all.find((e) => e.key === opts.entryId);
  const matches = byKey ? [byKey] : all.filter((e) => e.id === opts.entryId);
  if (!matches.length) throw fail("not_found", `Catalog entry "${opts.entryId}" not found`);
  if (matches.length > 1) throw fail("conflict", `Multiple catalog entries match "${opts.entryId}"; specify the unique entry key`);
  const entry = matches[0]!;
  let zipBytes: Buffer, verify: (s: readonly string[]) => void, subpath = normalizeSubpath(entry.subpath), finalRef = entry.ref ? validateGitHubRef(entry.ref) : undefined;
  if (entry.archiveUrl) {
    const resolved = URL.parse(entry.archiveUrl, catalog);
    if (!resolved || resolved.username || resolved.password) throw fail("invalid_input", "Invalid archive URL in catalog");
    const trustedOrigin = resolved.origin === catalog.origin || sources.includes(resolved.origin);
    const gh = trustedOrigin ? null : parseTrustedGitHubUrl(resolved, sources);
    if (!trustedOrigin && !gh) throw fail("untrusted_source", `Untrusted archive source: ${resolved.hostname}`);
    if (catalog.protocol === "https:" && resolved.protocol !== "https:") throw fail("untrusted_source", "Refused insecure archive URL");
    verify = (s) => { isTrustedOrigin(catalog.href, s); if (gh ? !isTrustedGitHub(gh.owner, gh.repo, s) : resolved.origin !== catalog.origin && !s.includes(resolved.origin)) throw fail("untrusted_source", "Untrusted source"); };
    zipBytes = await safeFetchBytes(resolved.href, { fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes, allowRedirect: gh ? ghRedirectCheck(sources, gh) : (n) => n.origin === catalog.origin || n.origin === resolved.origin });
  } else if (entry.github) {
    const gh = parseGitHubSpec(entry.github);
    subpath = subpath ?? gh.subpath;
    finalRef = finalRef ?? gh.ref;
    verify = (s) => { isTrustedOrigin(catalog.href, s); if (!isTrustedGitHub(gh.owner, gh.repo, s)) throw fail("untrusted_source", `Untrusted source: github:${gh.owner}/${gh.repo}`); };
    verify(sources);
    zipBytes = await safeFetchBytes(ghZipUrl(gh.owner, gh.repo, finalRef), { fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes, allowRedirect: ghRedirectCheck(sources, gh) });
  } else throw fail("invalid_input", "Catalog entry has no downloadable archive");
  if (entry.sha256 && createHash("sha256").update(zipBytes).digest("hex") !== entry.sha256) throw fail("invalid_input", "Downloaded archive checksum does not match catalog");
  return {
    zipBytes, slug: opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(entry.id),
    source: {
      kind: "catalog", catalogUrl: catalog.href, entryId: entry.key ?? entry.id,
      ...(entry.archiveUrl ? { archiveUrl: entry.archiveUrl } : {}), ...(entry.github ? { github: entry.github } : {}),
      ...(finalRef ? { ref: finalRef } : {}), ...(subpath ? { subpath } : {}), ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
    },
    subpath, replace: opts.replace, expectedRecord: opts.expectedRecord, verifySource: verify,
  };
}

export async function prepareUpdatePack(opts: { slug: string; packsDir?: string; gamesPath: string; zipBytes?: Buffer; ref?: string; subpath?: string; fetch?: typeof fetch }): Promise<PreparedPack> {
  const slug = requireSlug(opts.slug), store = readInstalledStore(opts.gamesPath);
  const rawRec = Object.hasOwn(store, slug) && store[slug]!.slug === slug ? store[slug]! : undefined;
  const existing = rawRec && (!opts.packsDir || matchesPacksDir(rawRec, resolve(opts.packsDir), join(resolve(opts.packsDir), slug), true)) ? rawRec : undefined;
  if (!existing) throw fail("not_found", `Installed pack "${slug}" not found`);
  if (opts.zipBytes)
    return prepareZipPack({ zipBytes: opts.zipBytes, slug, name: existing.source.kind === "zip" ? existing.source.name : `${slug}.zip`, subpath: opts.subpath ?? existing.source.subpath, replace: true, expectedRecord: existing });
  if (existing.source.kind === "github") {
    const ref = opts.ref !== undefined ? validateGitHubRef(opts.ref) : existing.source.ref;
    return downloadGitHubPack({ spec: `${existing.source.owner}/${existing.source.repo}${ref ? `@${ref}` : ""}`, gamesPath: opts.gamesPath, slug, subpath: opts.subpath ?? existing.source.subpath, replace: true, expectedRecord: existing, fetch: opts.fetch });
  }
  if (existing.source.kind === "catalog")
    return downloadCatalogPack({ catalogUrl: existing.source.catalogUrl, entryId: existing.source.entryId, gamesPath: opts.gamesPath, slug, replace: true, expectedRecord: existing, fetch: opts.fetch });
  throw fail("invalid_input", "Local ZIP packs require a new ZIP file to update");
}

export const installFromGitHub = async (opts: { spec: string; packsDir: string; gamesPath: string; slug?: string; subpath?: string; replace?: boolean; fetch?: typeof fetch }) => commitPreparedPack(await downloadGitHubPack(opts), opts).record;
export const installFromCatalog = async (opts: { catalogUrl: string; entryId: string; packsDir: string; gamesPath: string; slug?: string; replace?: boolean; fetch?: typeof fetch }) => commitPreparedPack(await downloadCatalogPack(opts), opts).record;
export const updateInstalledPack = async (opts: { slug: string; packsDir: string; gamesPath: string; zipBytes?: Buffer; ref?: string; subpath?: string; fetch?: typeof fetch; hooks?: CommitHooks }) => commitPreparedPack(await prepareUpdatePack(opts), opts).record;

export function removeInstalledPack(opts: { slug: string; packsDir: string; gamesPath: string; hooks?: CommitHooks }): { removedPluginIds: string[] } {
  const slug = requireSlug(opts.slug), packsDir = resolve(opts.packsDir);
  if (isBuiltinSlug(findPacks({}), slug)) throw fail("not_allowed", "Built-in packs cannot be removed");
  const cfgDir = assertConfigDir(opts.gamesPath);
  return withPackLock(packsDir, opts.gamesPath, () => {
    const storePath = join(cfgDir, "installed.json");
    statKind(storePath, "file", "installed.json");
    const store = readInstalledStore(opts.gamesPath), targetDir = join(packsDir, slug);
    const isDir = statKind(packsDir, "dir", "packs folder") && statKind(targetDir, "dir", "pack folder", "Pack path is not a regular directory");
    const rawRec = Object.hasOwn(store, slug) && store[slug]!.slug === slug ? store[slug]! : undefined;
    const managed = rawRec && matchesPacksDir(rawRec, packsDir, targetDir, false) ? rawRec : undefined;
    if (!managed) throw isDir ? fail("not_allowed", `Directory "${slug}" is not managed by the pack installer`) : fail("not_found", `Pack "${slug}" is not installed`);
    const removedPluginIds = linkedPlugins(packsDir, slug, store);
    const trustPlan = removedPluginIds.length > 0 ? planRevocations(opts.gamesPath, removedPluginIds) : undefined;
    if (trustPlan?.next) statKind(trustPlan.path, "file", "trusted.json");
    const nextStore = Object.fromEntries(Object.entries(store).filter(([k]) => k !== slug));
    const fileOps: FileCommitOp[] = [
      { path: storePath, content: `${JSON.stringify(nextStore, null, 2)}\n`, label: "installed.json" },
      ...(trustPlan?.next ? [{ path: trustPlan.path, content: `${JSON.stringify(trustPlan.next, null, 2)}\n`, label: "trusted.json" }] : []),
    ];
    commitPackDirAndJson({ slug, packsDir, targetDir, backupExisting: isDir, fileOps, hooks: opts.hooks });
    return { removedPluginIds };
  });
}
