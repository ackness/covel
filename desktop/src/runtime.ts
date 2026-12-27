import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathsOverlap, type UpdateChannelConfig, type UpdateSource } from "./paths.ts";
import { compareVersions, normalizeVersion } from "./semver.ts";
import { extractTarGz, packTarGz, type TarEntryInput } from "./tar.ts";

export const RUNTIME_LAYERS = ["code", "deps", "worlds"] as const;
export type RuntimeLayerName = (typeof RUNTIME_LAYERS)[number];
export type RuntimeUpdateMode = "incremental" | "full";

export type BuildInfoFile = {
  version: string;
  commit?: string;
  repository?: string;
  minShellVersion?: string;
  layers?: Partial<Record<RuntimeLayerName, string>>;
};

export type RuntimeAssetSpec = {
  asset: string;
  sha256: string;
  size: number;
};

export type RuntimeLayerSpec = RuntimeAssetSpec & {
  id: string;
};

export type RuntimeManifest = {
  schema: 1;
  version: string;
  commit: string;
  minShellVersion: string;
  releaseUrl?: string;
  full?: RuntimeAssetSpec;
  layers: Record<RuntimeLayerName, RuntimeLayerSpec>;
};

export type RuntimeSlot = {
  version: string;
  dir: string;
  commit?: string;
  channel?: UpdateSource;
  customUrl?: string;
};

export type RuntimeState = {
  active?: RuntimeSlot;
  previous?: RuntimeSlot;
  staged?: RuntimeSlot;
  pending?: boolean;
  /** Slot directory names that failed startup (instance-level, never poisons a previously healthy slot). */
  failed: string[];
  /** Remote build keys (`<version>-<commit7>`) that failed without an already-healthy matching previous slot. */
  failedBuilds: string[];
};

export type ActiveRuntime = {
  serverRoot: string;
  source: "bundled" | "updated";
  version: string;
  commit?: string;
  slotDir?: string;
  pending: boolean;
  rolledBackFrom?: string;
};

export type IncrementalPlan = {
  missingLayers: RuntimeLayerName[];
  reusedLayers: RuntimeLayerName[];
  downloadBytes: number;
  fullBytes: number;
  reuseSources: Partial<Record<RuntimeLayerName, string>>;
};

const ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SLOT_DIR_RE = /^[A-Za-z0-9._-]+$/;
const AUTO_BACKUP_RE = /^games-before-[A-Za-z0-9._-]+-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{4}\.db$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const LAYER_ID_RE = /^[0-9a-f]{12,64}$/;
const MAX_LAYER_ASSET_BYTES = 160 * 1024 * 1024;
const MAX_BACKUPS = 5;
const STATE_FILE = "state.json";
const BUILD_INFO_FILE = "build-info.json";
const MANAGED_MARKER = ".covel-managed-runtime";
const CACHE_MARKER = ".covel-managed-cache";
const REQUIRED_RUNTIME_PATHS = ["package.json", "web/serve.ts", "web-ui/dist/index.html", "node_modules", "worlds"];

export function classifyLayerPath(relPosix: string): RuntimeLayerName | null {
  if (relPosix === BUILD_INFO_FILE || relPosix === MANAGED_MARKER || relPosix.endsWith("/.DS_Store") || relPosix === ".DS_Store") {
    return null;
  }
  if (relPosix === "node_modules" || relPosix.startsWith("node_modules/")) return "deps";
  if (relPosix === "worlds" || relPosix.startsWith("worlds/")) return "worlds";
  return "code";
}

export function runtimeSlotKey(version: string, commit?: string): string {
  return commit && COMMIT_RE.test(commit) ? `${version}-${commit.slice(0, 7).toLowerCase()}` : version;
}

/** True iff targetVersion is equal to or newer than currentVersion (allows upgrade or same-version repair, blocks downgrades). */
export function isAllowedRuntimeTarget(targetVersion: string, currentVersion: string): boolean {
  const cmp = compareVersions(targetVersion, currentVersion);
  return cmp !== null && cmp >= 0;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function generateSigningKeyPair(): { publicKey: string; privateKey: string } {
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

export function signManifestBytes(manifestBytes: Buffer, privateKeyPem: string): string {
  return sign(null, manifestBytes, privateKeyPem).toString("base64");
}

export function verifyManifestSignature(manifestBytes: Buffer, signatureBase64: string, publicKeyPem: string): boolean {
  const key = publicKeyPem.trim();
  const sigText = signatureBase64.trim();
  if (!key || !sigText) return false;
  try {
    const sig = Buffer.from(sigText, "base64");
    if (sig.length !== 64) return false;
    return verify(null, manifestBytes, key, sig);
  } catch {
    return false;
  }
}

function parseAssetSpec(raw: unknown): RuntimeAssetSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.asset !== "string" || !ASSET_NAME_RE.test(item.asset) ||
    typeof item.sha256 !== "string" || !SHA256_RE.test(item.sha256) ||
    typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > MAX_LAYER_ASSET_BYTES
  ) {
    return null;
  }
  return { asset: item.asset, sha256: item.sha256, size: item.size };
}

function cleanHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = URL.parse(raw.trim());
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
  return parsed.toString();
}

export function parseRuntimeManifest(raw: unknown): RuntimeManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 1) return null;
  const version = typeof obj.version === "string" ? normalizeVersion(obj.version) : null;
  const minShellVersion = typeof obj.minShellVersion === "string" ? normalizeVersion(obj.minShellVersion) : null;
  const commit = typeof obj.commit === "string" && COMMIT_RE.test(obj.commit.trim()) ? obj.commit.trim().toLowerCase() : null;
  if (!version || !minShellVersion || !commit) return null;
  if (!obj.layers || typeof obj.layers !== "object" || Array.isArray(obj.layers)) return null;

  const layersIn = obj.layers as Record<string, unknown>;
  const layers = {} as Record<RuntimeLayerName, RuntimeLayerSpec>;
  for (const name of RUNTIME_LAYERS) {
    const entry = layersIn[name];
    const assetSpec = parseAssetSpec(entry);
    const id = entry && typeof entry === "object" ? (entry as Record<string, unknown>).id : undefined;
    if (!assetSpec || typeof id !== "string" || !LAYER_ID_RE.test(id)) return null;
    layers[name] = { id, ...assetSpec };
  }

  let full: RuntimeAssetSpec | undefined;
  if (obj.full !== undefined) {
    const parsedFull = parseAssetSpec(obj.full);
    if (!parsedFull) return null;
    full = parsedFull;
  }
  const releaseUrl = cleanHttpsUrl(obj.releaseUrl);
  return { schema: 1, version, commit, minShellVersion, ...(releaseUrl ? { releaseUrl } : {}), ...(full ? { full } : {}), layers };
}

export function readBuildInfoFile(serverRoot: string): BuildInfoFile | null {
  const file = join(serverRoot, BUILD_INFO_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const version = typeof raw.version === "string" ? normalizeVersion(raw.version) : null;
    if (!version) return null;
    const commit = typeof raw.commit === "string" && COMMIT_RE.test(raw.commit.trim()) ? raw.commit.trim().toLowerCase() : undefined;
    const repository = typeof raw.repository === "string" && raw.repository.trim() ? raw.repository.trim() : undefined;
    const minShellVersion = typeof raw.minShellVersion === "string" ? normalizeVersion(raw.minShellVersion) ?? undefined : undefined;
    let layers: Partial<Record<RuntimeLayerName, string>> | undefined;
    if (raw.layers && typeof raw.layers === "object" && !Array.isArray(raw.layers)) {
      const map: Partial<Record<RuntimeLayerName, string>> = {};
      for (const name of RUNTIME_LAYERS) {
        const val = (raw.layers as Record<string, unknown>)[name];
        if (typeof val === "string" && LAYER_ID_RE.test(val)) map[name] = val;
      }
      if (Object.keys(map).length > 0) layers = map;
    }
    return { version, ...(commit ? { commit } : {}), ...(repository ? { repository } : {}), ...(minShellVersion ? { minShellVersion } : {}), ...(layers ? { layers } : {}) };
  } catch {
    return null;
  }
}

function readPackageVersion(serverRoot: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(serverRoot, "package.json"), "utf8")) as { version?: unknown };
    return (typeof pkg.version === "string" && normalizeVersion(pkg.version)) || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function isValidRuntimeDir(dir: string): boolean {
  return REQUIRED_RUNTIME_PATHS.every((rel) => existsSync(join(dir, rel)));
}

function normalizeSlotCustomUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return undefined;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function slotMatchesChannel(slot: RuntimeSlot, expected?: UpdateChannelConfig): boolean {
  if (!expected) return true;
  if (expected.source === "custom") {
    return slot.channel === "custom" && Boolean(expected.customUrl) && slot.customUrl === expected.customUrl;
  }
  return !slot.channel || slot.channel === "github";
}

function pathExistsOrSymlink(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function allocateFreshSlotDir(runtimeDir: string, baseSlot: string, inUse: ReadonlySet<string>): string {
  if (!inUse.has(baseSlot) && !pathExistsOrSymlink(join(runtimeDir, baseSlot))) return baseSlot;
  for (let i = 0; i < 32; i++) {
    const candidate = `${baseSlot}-${randomBytes(3).toString("hex")}`;
    if (!inUse.has(candidate) && !pathExistsOrSymlink(join(runtimeDir, candidate))) return candidate;
  }
  throw new Error(`Could not allocate a free runtime slot directory for ${baseSlot}`);
}

function parseSlot(raw: unknown): RuntimeSlot | undefined {
  if (typeof raw === "string") {
    const ver = normalizeVersion(raw);
    return ver && SLOT_DIR_RE.test(ver) ? { version: ver, dir: ver } : undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === "string" ? normalizeVersion(obj.version) : null;
  const dir = typeof obj.dir === "string" && SLOT_DIR_RE.test(obj.dir) && !obj.dir.includes("..") ? obj.dir : null;
  const commit = typeof obj.commit === "string" && COMMIT_RE.test(obj.commit) ? obj.commit.toLowerCase() : undefined;
  const channel: UpdateSource | undefined = obj.channel === "custom" ? "custom" : obj.channel === "github" ? "github" : undefined;
  const customUrl = channel === "custom" ? normalizeSlotCustomUrl(obj.customUrl) : undefined;
  if (!version || !dir) return undefined;
  return {
    version,
    dir,
    ...(commit ? { commit } : {}),
    ...(channel ? { channel } : {}),
    ...(customUrl ? { customUrl } : {}),
  };
}

export function readRuntimeState(runtimeDir: string): RuntimeState {
  const file = join(runtimeDir, STATE_FILE);
  if (!existsSync(file)) return { failed: [], failedBuilds: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const cleanList = (arr: unknown) =>
      Array.isArray(arr) ? [...new Set(arr.filter((v): v is string => typeof v === "string" && SLOT_DIR_RE.test(v)))] : [];
    return {
      active: parseSlot(raw.active),
      previous: parseSlot(raw.previous),
      staged: parseSlot(raw.staged),
      pending: raw.pending === true ? true : undefined,
      failed: cleanList(raw.failed),
      failedBuilds: cleanList(raw.failedBuilds),
    };
  } catch {
    return { failed: [], failedBuilds: [] };
  }
}

export function writeRuntimeState(runtimeDir: string, state: RuntimeState): void {
  mkdirSync(runtimeDir, { recursive: true });
  const target = join(runtimeDir, STATE_FILE);
  const tmp = join(runtimeDir, `.state-${randomBytes(6).toString("hex")}.tmp`);
  const clean: RuntimeState = {
    ...(state.active ? { active: state.active } : {}),
    ...(state.previous ? { previous: state.previous } : {}),
    ...(state.staged ? { staged: state.staged } : {}),
    ...(state.pending ? { pending: true } : {}),
    failed: [...new Set(state.failed)],
    failedBuilds: [...new Set(state.failedBuilds)],
  };
  writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8");
  renameSync(tmp, target);
}

/**
 * Computes OS-independent deterministic content hashes and entry tables for the 3 runtime layers.
 * Intentionally excludes POSIX mode bits so Linux-built packages verify identically on Windows NTFS.
 */
export async function collectRuntimeLayers(appServerDir: string): Promise<Record<RuntimeLayerName, { id: string; entries: TarEntryInput[] }>> {
  const root = resolve(appServerDir);
  const buckets: Record<RuntimeLayerName, TarEntryInput[]> = { code: [], deps: [], worlds: [] };

  async function walk(dir: string): Promise<void> {
    const items = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const full = join(dir, item.name);
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await walk(full);
      } else if (stat.isFile()) {
        const relPosix = relative(root, full).split(sep).join("/");
        const layer = classifyLayerPath(relPosix);
        if (!layer) continue;
        buckets[layer].push({ name: relPosix, data: await readFile(full) });
      }
    }
  }

  await walk(root);
  const out = {} as Record<RuntimeLayerName, { id: string; entries: TarEntryInput[] }>;
  for (const name of RUNTIME_LAYERS) {
    const entries = buckets[name].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const hash = createHash("sha256");
    for (const e of entries) {
      hash.update(JSON.stringify([e.name, e.data.length]));
      hash.update(e.data);
    }
    out[name] = { id: hash.digest("hex").slice(0, 16), entries };
  }
  return out;
}

/** Packs a staged app-server directory into 3 deterministic incremental layers + 1 full-overwrite archive + manifest. */
export async function packRuntimeLayers(options: {
  stageDir: string;
  outDir: string;
  version: string;
  commit: string;
  minShellVersion: string;
  releaseUrl?: string;
}): Promise<{ manifest: RuntimeManifest; manifestBytes: Buffer; layerFiles: Record<RuntimeLayerName, string>; fullFile: string }> {
  const version = normalizeVersion(options.version);
  const minShellVersion = normalizeVersion(options.minShellVersion);
  if (!version || !minShellVersion) throw new Error("Invalid version or minShellVersion");
  if (!COMMIT_RE.test(options.commit.trim())) throw new Error(`Invalid commit hash: ${options.commit}`);
  const commit = options.commit.trim().toLowerCase();

  await mkdir(options.outDir, { recursive: true });
  const collected = await collectRuntimeLayers(options.stageDir);
  const layers = {} as Record<RuntimeLayerName, RuntimeLayerSpec>;
  const layerFiles = {} as Record<RuntimeLayerName, string>;
  const allEntries: TarEntryInput[] = [];

  for (const name of RUNTIME_LAYERS) {
    const { id, entries } = collected[name];
    allEntries.push(...entries);
    const asset = name === "code" ? `covel-runtime-code-${version}.tar.gz` : `covel-runtime-${name}-${id}.tar.gz`;
    const archive = packTarGz(entries);
    const outPath = join(options.outDir, asset);
    await writeFile(outPath, archive);
    layerFiles[name] = outPath;
    layers[name] = { id, asset, sha256: sha256Hex(archive), size: archive.length };
  }

  const fullAsset = `covel-runtime-full-${version}.tar.gz`;
  const fullArchive = packTarGz(allEntries);
  const fullFile = join(options.outDir, fullAsset);
  await writeFile(fullFile, fullArchive);
  const full: RuntimeAssetSpec = { asset: fullAsset, sha256: sha256Hex(fullArchive), size: fullArchive.length };

  const releaseUrl = cleanHttpsUrl(options.releaseUrl);
  const manifest: RuntimeManifest = { schema: 1, version, commit, minShellVersion, ...(releaseUrl ? { releaseUrl } : {}), full, layers };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  await writeFile(join(options.outDir, "covel-runtime-manifest.json"), manifestBytes);
  return { manifest, manifestBytes, layerFiles, fullFile };
}

/** Plans which layers can be reused locally (0 bytes downloaded) vs downloaded, plus full-overwrite size. */
export function planIncrementalDownload(
  manifest: RuntimeManifest,
  bundledRoot: string,
  runtimeDir: string,
  state: RuntimeState,
): IncrementalPlan {
  const candidates: string[] = [];
  if (state.active) candidates.push(join(runtimeDir, state.active.dir));
  if (state.previous) candidates.push(join(runtimeDir, state.previous.dir));
  candidates.push(bundledRoot);

  const reuseSources: Partial<Record<RuntimeLayerName, string>> = {};
  for (const dir of candidates) {
    if (!existsSync(dir) || !isValidRuntimeDir(dir)) continue;
    const info = readBuildInfoFile(dir);
    if (!info?.layers) continue;
    for (const name of RUNTIME_LAYERS) {
      if (!reuseSources[name] && info.layers[name] === manifest.layers[name].id) {
        reuseSources[name] = dir;
      }
    }
  }

  const missingLayers: RuntimeLayerName[] = [];
  const reusedLayers: RuntimeLayerName[] = [];
  let downloadBytes = 0;
  let allLayersBytes = 0;
  for (const name of RUNTIME_LAYERS) {
    allLayersBytes += manifest.layers[name].size;
    if (reuseSources[name]) {
      reusedLayers.push(name);
    } else {
      missingLayers.push(name);
      downloadBytes += manifest.layers[name].size;
    }
  }
  const fullBytes = manifest.full ? manifest.full.size : allLayersBytes;
  return { missingLayers, reusedLayers, downloadBytes, fullBytes, reuseSources };
}

async function linkOrCopyFile(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  try {
    await link(src, dest);
  } catch {
    await copyFile(src, dest);
  }
}

async function copyLayerFromSource(sourceRoot: string, destRoot: string, layer: RuntimeLayerName): Promise<void> {
  const root = resolve(sourceRoot);
  async function walk(dir: string): Promise<void> {
    const items = await readdir(dir, { withFileTypes: true });
    for (const item of items) {
      const full = join(dir, item.name);
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) continue;
      const relPosix = relative(root, full).split(sep).join("/");
      if (stat.isDirectory()) {
        if (layer === "deps" && !relPosix.startsWith("node_modules")) continue;
        if (layer === "worlds" && !relPosix.startsWith("worlds")) continue;
        if (layer === "code" && (relPosix === "node_modules" || relPosix === "worlds")) continue;
        await walk(full);
      } else if (stat.isFile()) {
        if (classifyLayerPath(relPosix) !== layer) continue;
        await linkOrCopyFile(full, join(destRoot, relPosix));
      }
    }
  }

  if (layer === "deps") await walk(join(root, "node_modules"));
  else if (layer === "worlds") await walk(join(root, "worlds"));
  else await walk(root);
}

/** Verifies downloaded archive(s), assembles an incremental or full-overwrite runtime into an isolated slot, and stages it. */
export async function stageRuntimeUpdate(options: {
  mode: RuntimeUpdateMode;
  manifest: RuntimeManifest;
  fullArchive?: Buffer;
  layerBuffers?: Partial<Record<RuntimeLayerName, Buffer>>;
  reuseSources?: Partial<Record<RuntimeLayerName, string>>;
  runtimeDir: string;
  currentVersion?: string;
  channel?: UpdateChannelConfig;
  repository?: string;
}): Promise<RuntimeSlot> {
  const { mode, manifest, runtimeDir } = options;
  await mkdir(runtimeDir, { recursive: true });

  const currentState = readRuntimeState(runtimeDir);
  const floorVersion = options.currentVersion ?? currentState.active?.version;
  if (floorVersion && !isAllowedRuntimeTarget(manifest.version, floorVersion)) {
    throw new Error(`Refusing to downgrade runtime from v${floorVersion} to v${manifest.version}`);
  }

  const baseSlot = runtimeSlotKey(manifest.version, manifest.commit);
  const inUse = new Set([currentState.active?.dir, currentState.previous?.dir].filter((v): v is string => Boolean(v)));
  let targetDirName = allocateFreshSlotDir(runtimeDir, baseSlot, inUse);
  const stageDir = join(runtimeDir, `.staging-${targetDirName}-${randomBytes(4).toString("hex")}`);
  let finalDir = join(runtimeDir, targetDirName);

  try {
    await mkdir(stageDir, { recursive: true });
    await writeFile(join(stageDir, MANAGED_MARKER), `${manifest.version}\n`, "utf8");

    if (mode === "full" && options.fullArchive) {
      if (!manifest.full) throw new Error("Manifest does not declare a full archive");
      if (options.fullArchive.length !== manifest.full.size) {
        throw new Error(`Full archive size mismatch: expected ${manifest.full.size}, got ${options.fullArchive.length}`);
      }
      const actual = sha256Hex(options.fullArchive);
      if (actual !== manifest.full.sha256) {
        throw new Error(`Full archive SHA-256 mismatch: expected ${manifest.full.sha256}, got ${actual}`);
      }
      await extractTarGz(options.fullArchive, stageDir);
    } else {
      const layerBuffers = options.layerBuffers ?? {};
      const reuseSources = mode === "incremental" ? (options.reuseSources ?? {}) : {};
      for (const name of RUNTIME_LAYERS) {
        const spec = manifest.layers[name];
        const buf = layerBuffers[name];
        if (buf) {
          if (buf.length !== spec.size) {
            throw new Error(`Layer ${name} size mismatch: expected ${spec.size}, got ${buf.length}`);
          }
          const actual = sha256Hex(buf);
          if (actual !== spec.sha256) {
            throw new Error(`Layer ${name} SHA-256 mismatch: expected ${spec.sha256}, got ${actual}`);
          }
          await extractTarGz(buf, stageDir);
        } else if (reuseSources[name]) {
          await copyLayerFromSource(reuseSources[name]!, stageDir, name);
        } else {
          throw new Error(`Missing layer ${name} (mode=${mode})`);
        }
      }
    }

    const buildInfo: BuildInfoFile = {
      version: manifest.version,
      commit: manifest.commit,
      ...(options.repository ? { repository: options.repository } : {}),
      minShellVersion: manifest.minShellVersion,
      layers: {
        code: manifest.layers.code.id,
        deps: manifest.layers.deps.id,
        worlds: manifest.layers.worlds.id,
      },
    };
    await writeFile(join(stageDir, BUILD_INFO_FILE), JSON.stringify(buildInfo, null, 2) + "\n", "utf8");
    await writeFile(join(stageDir, MANAGED_MARKER), `${manifest.version}\n`, "utf8");

    // Re-hash every assembled layer to guarantee integrity even when local layers were reused.
    const verifiedLayers = await collectRuntimeLayers(stageDir);
    for (const name of RUNTIME_LAYERS) {
      if (verifiedLayers[name].id !== manifest.layers[name].id) {
        throw new Error(`Assembled layer ${name} integrity mismatch (expected ${manifest.layers[name].id}, got ${verifiedLayers[name].id})`);
      }
    }
    if (!isValidRuntimeDir(stageDir)) throw new Error("Staged runtime missing required entrypoints");

    // Never overwrite or delete an existing directory (managed or unmanaged); always land into a fresh free slot dir.
    const latestBeforeMove = readRuntimeState(runtimeDir);
    const liveUse = new Set([latestBeforeMove.active?.dir, latestBeforeMove.previous?.dir].filter((v): v is string => Boolean(v)));
    if (liveUse.has(targetDirName) || pathExistsOrSymlink(finalDir)) {
      targetDirName = allocateFreshSlotDir(runtimeDir, baseSlot, liveUse);
      finalDir = join(runtimeDir, targetDirName);
    }
    await rename(stageDir, finalDir);

    const slotChannel = options.channel?.source;
    const slotCustomUrl = slotChannel === "custom" ? normalizeSlotCustomUrl(options.channel?.customUrl) : undefined;
    const slot: RuntimeSlot = {
      version: manifest.version,
      commit: manifest.commit,
      dir: targetDirName,
      ...(slotChannel ? { channel: slotChannel } : {}),
      ...(slotCustomUrl ? { customUrl: slotCustomUrl } : {}),
    };
    const latestState = readRuntimeState(runtimeDir);
    writeRuntimeState(runtimeDir, {
      ...latestState,
      staged: slot,
      failed: latestState.failed.filter((dir) => dir !== targetDirName),
      failedBuilds: latestState.failedBuilds.filter((key) => key !== baseSlot),
    });
    return slot;
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Back-compat alias for staging an incremental update. */
export async function stageIncrementalRuntime(options: {
  manifest: RuntimeManifest;
  layerBuffers: Partial<Record<RuntimeLayerName, Buffer>>;
  reuseSources: Partial<Record<RuntimeLayerName, string>>;
  runtimeDir: string;
  repository?: string;
}): Promise<string> {
  const slot = await stageRuntimeUpdate({ mode: "incremental", ...options });
  return join(options.runtimeDir, slot.dir);
}

/** Safely removes an unused updater-managed slot directory (never symlinks, unmanaged folders, or anything overlapping dataDir). */
function removeManagedSlotDir(runtimeDir: string, dirName: string, dataDir?: string): void {
  const full = join(runtimeDir, dirName);
  if (dataDir && pathsOverlap(full, dataDir)) return;
  try {
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    if (existsSync(join(full, MANAGED_MARKER))) rmSync(full, { recursive: true, force: true });
  } catch {}
}

/** Clears any staged (not yet active) runtime from state.json and safely removes its unused managed folder. */
export function clearStagedRuntime(runtimeDir: string, dataDir?: string): void {
  const state = readRuntimeState(runtimeDir);
  if (!state.staged) return;
  const old = state.staged;
  writeRuntimeState(runtimeDir, { ...state, staged: undefined });
  if (old.dir === state.active?.dir || old.dir === state.previous?.dir) return;
  removeManagedSlotDir(runtimeDir, old.dir, dataDir);
}

function isCompatibleRuntime(dir: string, shellVersion: string): BuildInfoFile | null {
  if (!existsSync(dir) || !isValidRuntimeDir(dir)) return null;
  const info = readBuildInfoFile(dir);
  if (!info) return null;
  if (info.minShellVersion) {
    const cmp = compareVersions(shellVersion, info.minShellVersion);
    if (cmp === null || cmp < 0) return null;
  }
  return info;
}

/** Creates a fresh transactionally consistent online SQLite snapshot via `VACUUM INTO` before activating a new runtime. */
export function backupDatabaseBestEffort(dataDir: string, slotKey: string): string | undefined {
  const gamesDb = join(dataDir, "games.db");
  if (!existsSync(gamesDb)) return undefined;
  const backupDir = join(dataDir, "backups");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(backupDir, `games-before-${slotKey}-${stamp}-${randomBytes(2).toString("hex")}.db`);
  const tmp = join(backupDir, `.games-backup-${randomBytes(6).toString("hex")}.tmp`);
  try {
    mkdirSync(backupDir, { recursive: true });
    const db = new DatabaseSync(gamesDb, { readOnly: true, timeout: 3000 });
    try {
      db.prepare("VACUUM INTO ?").run(tmp);
    } finally {
      db.close();
    }
    renameSync(tmp, target);
    const backups = readdirSync(backupDir)
      .filter((name) => AUTO_BACKUP_RE.test(name))
      .map((name) => ({ name, full: join(backupDir, name), mtime: lstatSync(join(backupDir, name)).mtimeMs }))
      .sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name));
    for (const stale of backups.slice(MAX_BACKUPS)) rmSync(stale.full, { force: true });
    return target;
  } catch {
    rmSync(tmp, { force: true });
    return undefined;
  }
}

function recordFailedSlot(state: RuntimeState, bad: RuntimeSlot): RuntimeState {
  const badKey = runtimeSlotKey(bad.version, bad.commit);
  const prevKey = state.previous ? runtimeSlotKey(state.previous.version, state.previous.commit) : undefined;
  // Never poison failedBuilds when an already-healthy previous slot uses the same build key (e.g. failed reinstall).
  const failedBuilds = prevKey === badKey ? state.failedBuilds : [...new Set([...state.failedBuilds, badKey])];
  return {
    active: state.previous,
    previous: undefined,
    staged: state.staged?.dir === bad.dir ? undefined : state.staged,
    pending: false,
    failed: [...new Set([...state.failed, bad.dir])],
    failedBuilds,
  };
}

/** Resolves which runtime to boot on startup: rolls back crashed pending runtimes or promotes a staged update. */
export function prepareStartupRuntime(options: {
  bundledRoot: string;
  runtimeDir: string;
  dataDir: string;
  shellVersion: string;
  channel?: UpdateChannelConfig;
}): ActiveRuntime {
  const { bundledRoot, runtimeDir, dataDir, shellVersion } = options;
  const bundledInfo = readBuildInfoFile(bundledRoot);
  const bundledVersion = bundledInfo?.version ?? readPackageVersion(bundledRoot);
  let state = readRuntimeState(runtimeDir);
  let rolledBackFrom: string | undefined;

  // 1. Previous launch crashed before confirming health -> roll back automatically.
  if (state.pending && state.active) {
    rolledBackFrom = state.active.version;
    state = recordFailedSlot(state, state.active);
    writeRuntimeState(runtimeDir, state);
  }

  // 2. Promote staged update if compatible, matches the active channel, not previously failed, and not a downgrade.
  if (state.staged && !state.failed.includes(state.staged.dir)) {
    const stagedSlot = state.staged;
    const stagedDir = join(runtimeDir, stagedSlot.dir);
    const channelOk = slotMatchesChannel(stagedSlot, options.channel);
    const stagedInfo = channelOk ? isCompatibleRuntime(stagedDir, shellVersion) : null;
    const okVsBundled = stagedInfo ? isAllowedRuntimeTarget(stagedInfo.version, bundledVersion) : false;
    const okVsActive = stagedInfo && state.active ? isAllowedRuntimeTarget(stagedInfo.version, state.active.version) : true;
    if (stagedInfo && okVsBundled && okVsActive) {
      backupDatabaseBestEffort(dataDir, stagedSlot.dir);
      state = {
        active: stagedSlot,
        previous: state.active && state.active.dir !== stagedSlot.dir ? state.active : undefined,
        staged: undefined,
        pending: true,
        failed: state.failed,
        failedBuilds: state.failedBuilds,
      };
      writeRuntimeState(runtimeDir, state);
    } else {
      state = { ...state, staged: undefined };
      writeRuntimeState(runtimeDir, state);
      if (stagedSlot.dir !== state.active?.dir && stagedSlot.dir !== state.previous?.dir) {
        removeManagedSlotDir(runtimeDir, stagedSlot.dir, dataDir);
      }
    }
  }

  // 3. Boot active updated runtime only if compatible, >= bundled, and its specific slot dir did not fail.
  if (state.active && !state.failed.includes(state.active.dir)) {
    const activeDir = join(runtimeDir, state.active.dir);
    const activeInfo = isCompatibleRuntime(activeDir, shellVersion);
    if (activeInfo && isAllowedRuntimeTarget(activeInfo.version, bundledVersion)) {
      return {
        serverRoot: activeDir,
        source: "updated",
        version: activeInfo.version,
        commit: activeInfo.commit,
        slotDir: state.active.dir,
        pending: Boolean(state.pending),
        ...(rolledBackFrom ? { rolledBackFrom } : {}),
      };
    }
    writeRuntimeState(runtimeDir, { ...state, active: undefined, previous: undefined, pending: false });
  }

  return {
    serverRoot: bundledRoot,
    source: "bundled",
    version: bundledVersion,
    commit: bundledInfo?.commit,
    pending: false,
    ...(rolledBackFrom ? { rolledBackFrom } : {}),
  };
}

/**
 * Returns a managed V8 compile-cache directory stamped with CACHE_MARKER.
 * Reuses an existing directory ONLY if it is a real (non-symlink) directory already carrying CACHE_MARKER,
 * and otherwise creates it atomically (non-recursive mkdir) so unmanaged folders/symlinks are never adopted or pruned.
 */
export function ensureManagedCompileCache(compileCacheRoot: string, cacheKey: string): string | undefined {
  mkdirSync(compileCacheRoot, { recursive: true });
  const dir = join(compileCacheRoot, cacheKey);
  if (pathExistsOrSymlink(dir)) {
    try {
      const stat = lstatSync(dir);
      if (!stat.isSymbolicLink() && stat.isDirectory() && existsSync(join(dir, CACHE_MARKER))) return dir;
    } catch {}
    return undefined;
  }
  try {
    mkdirSync(dir);
    writeFileSync(join(dir, CACHE_MARKER), `${cacheKey}\n`, "utf8");
    return dir;
  } catch {
    return undefined;
  }
}

/**
 * Marks the currently active runtime healthy and safely prunes ONLY updater-managed runtime directories
 * and managed compile cache directories (strictly refusing to touch unmarked folders, symlinks, or anything overlapping dataDir).
 */
export function confirmRuntimeHealthy(
  runtimeDir: string,
  options?: { dataDir?: string; compileCacheRoot?: string; activeCacheKey?: string; expectedActiveDir?: string },
): void {
  const state = readRuntimeState(runtimeDir);
  if (options?.expectedActiveDir && state.active?.dir !== options.expectedActiveDir) {
    return;
  }
  if (state.pending) {
    writeRuntimeState(runtimeDir, { ...state, pending: false });
  }
  const dataDir = options?.dataDir;
  if (existsSync(runtimeDir)) {
    const keep = new Set(
      [state.active?.dir, state.previous?.dir, state.staged?.dir, STATE_FILE].filter((v): v is string => Boolean(v)),
    );
    try {
      for (const entry of readdirSync(runtimeDir)) {
        if (keep.has(entry) || entry.startsWith(".state-")) continue;
        const full = join(runtimeDir, entry);
        if (dataDir && pathsOverlap(full, dataDir)) continue;
        const stat = lstatSync(full);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
        if (existsSync(join(full, MANAGED_MARKER))) rmSync(full, { recursive: true, force: true });
      }
    } catch {}
  }
  const cacheRoot = options?.compileCacheRoot;
  const activeKey = options?.activeCacheKey;
  if (cacheRoot && activeKey && existsSync(cacheRoot)) {
    try {
      for (const entry of readdirSync(cacheRoot)) {
        if (entry === activeKey) continue;
        const full = join(cacheRoot, entry);
        if (dataDir && pathsOverlap(full, dataDir)) continue;
        const stat = lstatSync(full);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
        if (existsSync(join(full, CACHE_MARKER))) rmSync(full, { recursive: true, force: true });
      }
    } catch {}
  }
}

/** Rolls back a pending runtime after a startup failure. Returns true if an immediate fallback retry is available. */
export function rollbackPendingRuntime(runtimeDir: string): boolean {
  const state = readRuntimeState(runtimeDir);
  if (!state.pending || !state.active) return false;
  writeRuntimeState(runtimeDir, recordFailedSlot(state, state.active));
  return true;
}

/**
 * Orchestrates starting, verifying, loading, and confirming a runtime with guaranteed cleanup and automatic rollback.
 * Confirms health ONLY after `verifyAndLoad` succeeds with a navigated window (returns !== false) AND the candidate is still alive.
 * Any failure or premature candidate exit ALWAYS stops the candidate handle before rolling back.
 */
export async function launchRuntimeWithRollback<H extends { stop: () => Promise<void> }>(options: {
  bundledRoot: string;
  runtimeDir: string;
  dataDir: string;
  shellVersion: string;
  channel?: UpdateChannelConfig;
  compileCacheRoot?: string;
  isAborted?: () => boolean;
  isAlive?: (handle: H) => boolean;
  start: (active: ActiveRuntime, cacheKey: string) => Promise<H>;
  verifyAndLoad: (handle: H, active: ActiveRuntime) => Promise<boolean | void>;
  onStopCandidate?: (handle: H) => void;
  confirm?: (runtimeDir: string, opts: { dataDir: string; compileCacheRoot?: string; activeCacheKey: string; expectedActiveDir?: string }) => void;
}): Promise<{ active: ActiveRuntime; handle: H; confirmed: boolean } | null> {
  const confirmFn = options.confirm ?? confirmRuntimeHealthy;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (options.isAborted?.()) return null;
    const active = prepareStartupRuntime({
      bundledRoot: options.bundledRoot,
      runtimeDir: options.runtimeDir,
      dataDir: options.dataDir,
      shellVersion: options.shellVersion,
      channel: options.channel,
    });
    const cacheKey = `${options.shellVersion}-${active.slotDir ?? active.version}`;
    let handle: H | null = null;
    try {
      handle = await options.start(active, cacheKey);
      if (options.isAborted?.()) {
        await handle.stop().catch(() => {});
        return null;
      }
      const navigated = await options.verifyAndLoad(handle, active);
      if (options.isAlive && !options.isAlive(handle)) {
        throw new Error("Candidate runtime exited before verification completed");
      }
      if (options.isAborted?.()) {
        await handle.stop().catch(() => {});
        return null;
      }
      if (navigated === false) {
        return { active, handle, confirmed: false };
      }
      confirmFn(options.runtimeDir, {
        dataDir: options.dataDir,
        compileCacheRoot: options.compileCacheRoot,
        activeCacheKey: cacheKey,
        ...(active.slotDir ? { expectedActiveDir: active.slotDir } : {}),
      });
      return { active: { ...active, pending: false }, handle, confirmed: true };
    } catch (error) {
      if (handle) {
        options.onStopCandidate?.(handle);
        await handle.stop().catch(() => {});
        handle = null;
      }
      if (options.isAborted?.()) return null;
      if (active.pending && rollbackPendingRuntime(options.runtimeDir)) {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Failed to start Covel runtime after rollback");
}
