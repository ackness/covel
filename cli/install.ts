import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { fail, pick } from "#kernel";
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

const GH_HOSTS = new Set(["github.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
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

const installedStoreSchema = z.record(z.string(), installedRecordSchema);
const sourcesStoreSchema = z.object({ sources: z.array(z.string()).default([]) });
const isLoopback = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "[::1]";
const ghZipUrl = (owner: string, repo: string, ref?: string) =>
  `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${(ref ?? "HEAD").split("/").map(encodeURIComponent).join("/")}`;

function configDir(gamesPath: string): string {
  if (!gamesPath || gamesPath === ":memory:") throw fail("not_allowed", "Pack installation is not configured here");
  return dirname(gamesPath);
}

function readSafeJson<T>(path: string, schema: z.ZodType<T>, fallback: T, label: string): T {
  try {
    if (!lstatSync(path).isFile()) throw fail("not_allowed", `${label} must be a regular file`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
  try { return schema.parse(JSON.parse(readFileSync(path, "utf8"))); } catch { throw fail("invalid_input", `${label} is invalid`); }
}

function writeSafeJson(path: string, data: unknown, label: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory()) throw fail("not_allowed", "Config folder must be a directory");
  try {
    if (!lstatSync(path).isFile()) throw fail("not_allowed", `${label} must be a regular file`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmp = join(dir, `.${label}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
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
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw fail("invalid_input", "Trusted URL source must use https:// (or loopback http://)");
  }
  if (url.hostname === "169.254.169.254") throw fail("not_allowed", "Metadata host is not allowed");
  return url.origin;
}

export function readTrustedSources(gamesPath?: string): { defaults: string[]; custom: string[]; all: string[] } {
  const defaults = [...DEFAULT_TRUSTED_SOURCES];
  if (!gamesPath || gamesPath === ":memory:") return { defaults, custom: [], all: defaults };
  const { sources } = readSafeJson(join(dirname(gamesPath), "sources.json"), sourcesStoreSchema, { sources: [] }, "sources.json");
  const custom = [...new Set(sources.flatMap((s) => { try { return [normalizeTrustedSource(s)]; } catch { return []; } }))].filter(
    (s) => !defaults.includes(s as typeof DEFAULT_TRUSTED_SOURCES[number]),
  );
  return { defaults, custom, all: [...defaults, ...custom] };
}

export function addTrustedSource(gamesPath: string, raw: string) {
  const normalized = normalizeTrustedSource(raw);
  const current = readTrustedSources(gamesPath);
  if (!current.all.includes(normalized)) writeSafeJson(join(configDir(gamesPath), "sources.json"), { sources: [...current.custom, normalized] }, "sources.json");
  return readTrustedSources(gamesPath);
}

export function removeTrustedSource(gamesPath: string, raw: string) {
  const normalized = normalizeTrustedSource(raw);
  const current = readTrustedSources(gamesPath);
  if (current.defaults.includes(normalized)) throw fail("not_allowed", "Default trusted sources cannot be removed");
  writeSafeJson(join(configDir(gamesPath), "sources.json"), { sources: current.custom.filter((s) => s !== normalized) }, "sources.json");
  return readTrustedSources(gamesPath);
}

const isTrustedGitHub = (owner: string, repo: string, sources: readonly string[]) =>
  sources.includes(`github:${owner.toLowerCase()}/*`) || sources.includes(`github:${owner.toLowerCase()}/${repo.toLowerCase()}`);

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
    if (!url || url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || url.username || url.password) {
      throw fail("invalid_input", "Only https://github.com/owner/repo URLs are supported");
    }
    const segs = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (segs.length < 2) throw fail("invalid_input", "Invalid GitHub repository URL");
    owner = segs[0]!;
    repo = segs[1]!.replace(/\.git$/i, "");
    if (segs[2] === "tree" && segs[3]) {
      ref = decodeURIComponent(segs[3]);
      if (segs.length > 4) subpath = segs.slice(4).map((s) => decodeURIComponent(s)).join("/");
    } else if (segs.length > 2) throw fail("invalid_input", "Unsupported GitHub URL path");
    if (url.hash.length > 1) subpath = decodeURIComponent(url.hash.slice(1));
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

async function safeFetchBytes(
  startUrl: string,
  options: { fetch?: typeof fetch; maxBytes: number; allowOrigins?: ReadonlySet<string>; allowHosts?: ReadonlySet<string> },
): Promise<Buffer> {
  const fn = options.fetch ?? globalThis.fetch;
  const parsedStart = URL.parse(startUrl);
  if (!parsedStart) throw fail("invalid_input", "Invalid download URL");
  let current: URL = parsedStart;
  for (let hops = 0; hops <= 3; hops++) {
    const res = await fn(current.href, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      const next = loc ? URL.parse(loc, current) : null;
      if (!next || hops === 3 || next.username || next.password) throw fail("untrusted_source", "Refused unsafe or excessive redirect");
      if (current.protocol === "https:" && next.protocol !== "https:") throw fail("untrusted_source", "Refused HTTPS downgrade redirect");
      const ok = (options.allowOrigins?.has(next.origin) ?? false) || (next.protocol === "https:" && (options.allowHosts?.has(next.hostname.toLowerCase()) ?? false));
      if (!ok) throw fail("untrusted_source", `Refused redirect to untrusted host: ${next.hostname}`);
      current = next;
      continue;
    }
    if (!res.ok) throw fail("unavailable", `Download failed with HTTP ${res.status}`);
    if (Number(res.headers.get("content-length") ?? "0") > options.maxBytes) throw fail("pack_too_large", "Download exceeds maximum allowed size");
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
  const raw = await safeFetchBytes(parsedUrl.href, { fetch: options.fetch, maxBytes: MAX_CATALOG_BYTES, allowOrigins: new Set([parsedUrl.origin]) });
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
    const sha = str("sha256", "zipSha256");
    return [{
      id, title, summary: str("summary", "description") ?? "",
      ...(str("version") ? { version: str("version") } : {}), ...(str("kind") ? { kind: str("kind") } : {}),
      ...(str("archiveUrl", "downloadUrl", "url") ? { archiveUrl: str("archiveUrl", "downloadUrl", "url") } : {}),
      ...(str("github", "repo") ? { github: str("github", "repo") } : {}),
      ...(str("ref") ? { ref: str("ref") } : {}), ...(str("path", "subpath") ? { subpath: str("path", "subpath") } : {}),
      ...(sha && SHA256_RE.test(sha) ? { sha256: sha.toLowerCase() } : {}),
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

function requireSlug(raw: string): string {
  if (!SLUG_RE.test(raw)) throw fail("invalid_input", "Invalid pack folder id");
  return raw;
}

function sanitizeSlug(raw: string): string {
  return requireSlug(raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64));
}

function validateStagePack(stageDir: string, packsDir: string, slug: string, allowReplace: boolean) {
  const has = (name: string) => existsSync(join(stageDir, name));
  const hasWorld = has("world.json"), hasTheme = has("theme.json"), hasPlugin = has("plugin.json");
  if (!hasWorld && !hasTheme && !hasPlugin) {
    if (isV1PackDir(stageDir)) throw fail("v1_pack", "This is a Covel V1 pack and cannot be installed in Covel V3.");
    throw fail("invalid_input", "Pack must contain world.json, theme.json, or plugin.json");
  }
  const builtin = findPacks({});
  if (builtin.worlds.has(slug) || builtin.themes.has(slug)) throw fail("not_allowed", `Pack id "${slug}" conflicts with a built-in pack`);
  const kinds: InstalledPackRecord["kinds"] = [];
  let title = slug, pluginId: string | undefined, pluginDigest: string | undefined;
  try {
    if (hasWorld) {
      const w = readWorld(stageDir);
      if (w.cover) packFile(stageDir, w.cover);
      if (w.style) packFile(stageDir, w.style);
      kinds.push(w.extends ? "extension" : "world");
      title = pick(w.title, "en") ?? title;
    }
    if (hasTheme) {
      const t = themeManifest.parse(readJson(stageDir, "theme.json"));
      packFile(stageDir, "theme.css");
      kinds.push("theme");
      title = pick(t.title, "en") ?? title;
    }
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
    if (error && typeof error === "object" && "code" in error) throw error;
    throw fail("invalid_input", sanitizePathError(problem(error), stageDir));
  }
  if (pluginId && existsSync(packsDir)) {
    const clash = findPacks({ packs: packsDir }).plugins.get(pluginId);
    if (clash && clash.external && basename(clash.folder) !== slug) throw fail("conflict", `Plugin "${pluginId}" is already installed in another pack`);
  }
  if (!allowReplace && existsSync(join(packsDir, slug))) throw fail("conflict", `Pack "${slug}" is already installed`);
  return { title, kinds, pluginId, pluginDigest };
}

const readInstalledStore = (gamesPath?: string) =>
  gamesPath && gamesPath !== ":memory:" ? readSafeJson(join(dirname(gamesPath), "installed.json"), installedStoreSchema, {}, "installed.json") : {};

export const listInstalledPacks = (packsDir?: string, gamesPath?: string): InstalledPackRecord[] =>
  Object.values(readInstalledStore(gamesPath)).filter((r) => !packsDir || existsSync(join(packsDir, r.slug))).sort((a, b) => a.slug.localeCompare(b.slug));

function commitZipPack(opts: { zipBytes: Buffer; packsDir: string; gamesPath: string; slug: string; source: PackSource; subpath?: string; replace?: boolean }): InstalledPackRecord {
  const slug = requireSlug(opts.slug);
  const storePath = join(configDir(opts.gamesPath), "installed.json");
  mkdirSync(opts.packsDir, { recursive: true });
  if (!lstatSync(opts.packsDir).isDirectory()) throw fail("not_allowed", "Packs folder must be a directory");

  const stageDir = mkdtempSync(join(dirname(opts.packsDir), ".covel-stage-"));
  const targetDir = join(opts.packsDir, slug);
  let backupDir: string | undefined;
  try {
    extractZipToDir(opts.zipBytes, stageDir, { subpath: opts.subpath });
    const meta = validateStagePack(stageDir, opts.packsDir, slug, Boolean(opts.replace));
    const store = readInstalledStore(opts.gamesPath), now = new Date().toISOString();
    const record: InstalledPackRecord = {
      slug, title: meta.title, kinds: meta.kinds, ...(meta.pluginId ? { pluginId: meta.pluginId } : {}),
      source: opts.source, installedAt: store[slug]?.installedAt ?? now, updatedAt: now,
      archiveSha256: createHash("sha256").update(opts.zipBytes).digest("hex"), ...(meta.pluginDigest ? { pluginDigest: meta.pluginDigest } : {}),
    };
    let exists = false;
    try {
      if (!lstatSync(targetDir).isDirectory()) throw fail("not_allowed", "Existing pack path is not a regular directory");
      exists = true;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (exists && !opts.replace) throw fail("conflict", `Pack "${slug}" is already installed`);
    if (exists) { backupDir = join(dirname(opts.packsDir), `.covel-backup-${process.pid}-${randomBytes(4).toString("hex")}`); renameSync(targetDir, backupDir); }
    try {
      renameSync(stageDir, targetDir);
      writeSafeJson(storePath, { ...store, [slug]: record }, "installed.json");
    } catch (error) {
      try { rmSync(targetDir, { recursive: true, force: true }); } catch {}
      if (backupDir && existsSync(backupDir)) try { renameSync(backupDir, targetDir); } catch {}
      throw error;
    }
    if (backupDir) try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
    return record;
  } finally {
    if (existsSync(stageDir)) try { rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

export function installFromZip(opts: { zipBytes: Buffer; packsDir: string; gamesPath: string; slug?: string; name?: string; subpath?: string; replace?: boolean }): InstalledPackRecord {
  const slug = opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(opts.name ? opts.name.replace(/\.zip$/i, "") : "pack");
  return commitZipPack({ ...opts, slug, source: { kind: "zip", ...(opts.name ? { name: basename(opts.name) } : {}) } });
}

export async function installFromGitHub(opts: { spec: string; packsDir: string; gamesPath: string; slug?: string; subpath?: string; replace?: boolean; fetch?: typeof fetch }): Promise<InstalledPackRecord> {
  const parsed = parseGitHubSpec(opts.spec);
  const subpath = opts.subpath ? normalizeArchivePath(opts.subpath.replace(/\/+$/, "")).path : parsed.subpath;
  if (!isTrustedGitHub(parsed.owner, parsed.repo, readTrustedSources(opts.gamesPath).all)) throw fail("untrusted_source", `Untrusted source: github:${parsed.owner}/${parsed.repo}`);
  const zipBytes = await safeFetchBytes(ghZipUrl(parsed.owner, parsed.repo, parsed.ref), { fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes, allowHosts: GH_HOSTS });
  return commitZipPack({
    zipBytes, packsDir: opts.packsDir, gamesPath: opts.gamesPath, slug: opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(subpath ? basename(subpath) : parsed.repo),
    source: { kind: "github", owner: parsed.owner, repo: parsed.repo, ...(parsed.ref ? { ref: parsed.ref } : {}), ...(subpath ? { subpath } : {}) },
    subpath, replace: opts.replace,
  });
}

export async function installFromCatalog(opts: { catalogUrl: string; entryId: string; packsDir: string; gamesPath: string; slug?: string; replace?: boolean; fetch?: typeof fetch }): Promise<InstalledPackRecord> {
  const sources = readTrustedSources(opts.gamesPath).all;
  const catalog = isTrustedOrigin(opts.catalogUrl, sources);
  const entry = (await fetchCatalog(catalog.href, opts.gamesPath, { fetch: opts.fetch })).find((e) => e.id === opts.entryId);
  if (!entry) throw fail("not_found", `Catalog entry "${opts.entryId}" not found`);

  let zipBytes: Buffer;
  if (entry.archiveUrl) {
    const resolved = URL.parse(entry.archiveUrl, catalog);
    if (!resolved || resolved.username || resolved.password) throw fail("invalid_input", "Invalid archive URL in catalog");
    const host = resolved.hostname.toLowerCase();
    const trustedOrigin = resolved.origin === catalog.origin || sources.includes(resolved.origin);
    let trustedGh = false;
    if (!trustedOrigin && resolved.protocol === "https:" && (host === "github.com" || host === "codeload.github.com")) {
      const [owner, repo] = resolved.pathname.replace(/^\/+/, "").split("/");
      if (owner && repo && isTrustedGitHub(owner, repo, sources)) trustedGh = true;
    }
    if (!trustedOrigin && !trustedGh) throw fail("untrusted_source", `Untrusted archive source: ${resolved.hostname}`);
    if (catalog.protocol === "https:" && resolved.protocol !== "https:") throw fail("untrusted_source", "Refused insecure archive URL");
    zipBytes = await safeFetchBytes(resolved.href, {
      fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes,
      allowOrigins: trustedOrigin ? new Set([catalog.origin, resolved.origin]) : undefined,
      allowHosts: trustedGh ? GH_HOSTS : undefined,
    });
  } else if (entry.github) {
    const gh = parseGitHubSpec(entry.github);
    if (!isTrustedGitHub(gh.owner, gh.repo, sources)) throw fail("untrusted_source", `Untrusted source: github:${gh.owner}/${gh.repo}`);
    zipBytes = await safeFetchBytes(ghZipUrl(gh.owner, gh.repo, entry.ref ?? gh.ref), { fetch: opts.fetch, maxBytes: ZIP_LIMITS.maxArchiveBytes, allowHosts: GH_HOSTS });
  } else throw fail("invalid_input", "Catalog entry has no downloadable archive");

  if (entry.sha256 && createHash("sha256").update(zipBytes).digest("hex") !== entry.sha256) throw fail("invalid_input", "Downloaded archive checksum does not match catalog");
  return commitZipPack({
    zipBytes, packsDir: opts.packsDir, gamesPath: opts.gamesPath, slug: opts.slug !== undefined ? requireSlug(opts.slug) : sanitizeSlug(entry.id),
    source: {
      kind: "catalog", catalogUrl: catalog.href, entryId: entry.id,
      ...(entry.archiveUrl ? { archiveUrl: entry.archiveUrl } : {}), ...(entry.github ? { github: entry.github } : {}),
      ...(entry.ref ? { ref: entry.ref } : {}), ...(entry.subpath ? { subpath: entry.subpath } : {}), ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
    },
    subpath: entry.subpath, replace: opts.replace,
  });
}

export async function updateInstalledPack(opts: { slug: string; packsDir: string; gamesPath: string; zipBytes?: Buffer; ref?: string; fetch?: typeof fetch }): Promise<InstalledPackRecord> {
  const slug = requireSlug(opts.slug);
  const existing = readInstalledStore(opts.gamesPath)[slug];
  if (!existing) throw fail("not_found", `Installed pack "${slug}" not found`);
  if (opts.zipBytes) return installFromZip({ zipBytes: opts.zipBytes, packsDir: opts.packsDir, gamesPath: opts.gamesPath, slug, name: existing.source.kind === "zip" ? existing.source.name : `${slug}.zip`, replace: true });
  if (existing.source.kind === "github") {
    const ref = opts.ref ?? existing.source.ref;
    return installFromGitHub({ spec: `${existing.source.owner}/${existing.source.repo}${ref ? `@${ref}` : ""}${existing.source.subpath ? `#${existing.source.subpath}` : ""}`, packsDir: opts.packsDir, gamesPath: opts.gamesPath, slug, replace: true, fetch: opts.fetch });
  }
  if (existing.source.kind === "catalog") return installFromCatalog({ catalogUrl: existing.source.catalogUrl, entryId: existing.source.entryId, packsDir: opts.packsDir, gamesPath: opts.gamesPath, slug, replace: true, fetch: opts.fetch });
  throw fail("invalid_input", "Local ZIP packs require a new ZIP file to update");
}

export function removeInstalledPack(opts: { slug: string; packsDir: string; gamesPath: string }): { removedPluginId?: string } {
  const slug = requireSlug(opts.slug);
  const builtin = findPacks({});
  if (builtin.worlds.has(slug) || builtin.themes.has(slug)) throw fail("not_allowed", "Built-in packs cannot be removed");
  const storePath = join(configDir(opts.gamesPath), "installed.json");
  const store = readInstalledStore(opts.gamesPath), targetDir = join(opts.packsDir, slug);
  let isDir = false;
  try {
    isDir = lstatSync(targetDir).isDirectory();
    if (!isDir) throw fail("not_allowed", "Pack path is not a regular directory");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (!isDir && !store[slug]) throw fail("not_found", `Pack "${slug}" is not installed`);
  let removedPluginId = store[slug]?.pluginId;
  if (!removedPluginId && isDir && existsSync(join(targetDir, "plugin.json"))) try { removedPluginId = readPluginManifest(targetDir).id; } catch {}
  if (removedPluginId) {
    try { revokePermission(findPacks({ packs: opts.packsDir }), opts.gamesPath, removedPluginId); }
    catch (error) { if ((error as { code?: string }).code !== "not_found") throw error; }
  }
  if (isDir) rmSync(targetDir, { recursive: true, force: true });
  if (store[slug]) writeSafeJson(storePath, Object.fromEntries(Object.entries(store).filter(([k]) => k !== slug)), "installed.json");
  return { ...(removedPluginId ? { removedPluginId } : {}) };
}
