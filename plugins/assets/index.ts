import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync, type Stats } from "node:fs";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { definePlugin, fail } from "#kernel";
import { ALLOWED_MEDIA_MIMES, assetIdSchema, assetInfoSchema, assets, detectMediaMime, type AssetInfo, type AssetKind, type AssetStatus } from "#contracts/assets";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
export const MAX_PENDING_ASSETS = 64;

const ALLOWED_MIMES = ALLOWED_MEDIA_MIMES;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const indexSchema = z.array(assetInfoSchema);

/** Strictly identifies allowlisted image/audio formats from magic bytes alone; never trusts extensions or headers. */
export const detectAssetMime = (b: Buffer): { mime: string; kind: AssetKind; ext: string } | null => detectMediaMime(b);

export type AssetBlob = { info: AssetInfo; bytes: Buffer };
export type AssetFs = {
  lstatSync: (path: string) => Stats;
  fstatSync: typeof fstatSync;
  mkdirSync: typeof mkdirSync;
  openSync: typeof openSync;
  writeSync: typeof writeSync;
  closeSync: typeof closeSync;
  readFileSync: typeof readFileSync;
  writeFileSync: typeof writeFileSync;
  renameSync: (oldPath: string, newPath: string) => void;
  rmSync: typeof rmSync;
};
const defaultFs: AssetFs = { lstatSync, fstatSync, mkdirSync, openSync, writeSync, closeSync, readFileSync, writeFileSync, renameSync, rmSync };
export type AssetStoreOptions = { maxImageBytes?: number; maxAudioBytes?: number; maxTotalBytes?: number; maxPending?: number; lockTimeoutMs?: number; fs?: Partial<AssetFs> };
export type AssetStore = {
  reserve(input: { kind: AssetKind; label?: string; tags?: string[]; gameId?: string }): AssetInfo;
  put(input: { id?: string; kind?: AssetKind; mime?: string; data: Buffer | string; label?: string; tags?: string[]; gameId?: string }): AssetInfo;
  fail(input: { id: string; reason: string }): AssetInfo;
  info(id: string): AssetInfo | null;
  read(id: string): AssetBlob | null;
  missing(ids: ReadonlySet<string>): number;
  list(filter?: { gameId?: string; kind?: AssetKind; status?: AssetStatus; tag?: string } | null): { items: AssetInfo[]; totalBytes: number; maxTotalBytes: number };
  delete(id: string): void;
};
const cleanTags = (tags?: readonly string[]) => {
  if (!tags?.length) return undefined;
  const out = [...new Set(tags.map((t) => t.trim()).filter(Boolean))].slice(0, 16);
  return out.length ? out : undefined;
};

function decodeBase64(raw: string, maxBytes: number): Buffer {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !BASE64.test(cleaned)) throw fail("invalid_input", "Asset data must be valid base64");
  if (cleaned.length > Math.ceil(maxBytes / 3) * 4) throw fail("save_too_large", `Asset exceeds ${maxBytes} byte limit`);
  const bytes = Buffer.from(cleaned, "base64");
  if (!bytes.length) throw fail("invalid_input", "Asset data is empty");
  return bytes;
}

function writeAtomic(fs: AssetFs, dir: string, target: string, data: Buffer | string): void {
  const tmp = join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, target); }
  catch (error) { fs.rmSync(tmp, { force: true }); throw error; }
}

/** Returns true ONLY when the lock file names a numeric PID confirmed dead (ESRCH); never steals live locks by mtime. */
function isDeadLockHolder(fs: AssetFs, lockPath: string): boolean {
  let raw = "";
  try { raw = fs.readFileSync(lockPath, "utf8").trim(); } catch { return false; }
  const match = /^(\d+):/.exec(raw);
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Stores generated or uploaded image/audio assets on disk (or in memory for tests) behind opaque ids. */
export function createAssetStore(root: string | ":memory:", options: AssetStoreOptions = {}): AssetStore {
  const maxImageBytes = options.maxImageBytes ?? MAX_IMAGE_BYTES;
  const maxAudioBytes = options.maxAudioBytes ?? MAX_AUDIO_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const maxPending = Math.max(1, Math.trunc(options.maxPending ?? MAX_PENDING_ASSETS));
  const lockTimeoutMs = options.lockTimeoutMs ?? 5000;
  const fs: AssetFs = { ...defaultFs, ...options.fs };
  const memory = root === ":memory:";
  const dir = memory ? "" : resolve(root);
  const indexPath = memory ? "" : join(dir, "index.json");
  const lockPath = memory ? "" : join(dir, ".covel-assets.lock");
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  const records = new Map<string, AssetInfo>();
  const blobs = new Map<string, Buffer>();
  let lastStat = "";

  const assertSafeDir = () => {
    if (memory) return;
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail("not_allowed", "Asset storage directory is invalid");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  const statRegular = (target: string, message: string) => {
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) throw fail("not_allowed", message);
      return st;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const safeFile = (name: string) => {
    const target = resolve(dir, name);
    if (!target.startsWith(`${dir}${sep}`)) throw fail("not_allowed", "Invalid asset path");
    statRegular(target, "Invalid asset file");
    return target;
  };
  const statSig = (): string => {
    if (memory) return "";
    const st = statRegular(indexPath, "Invalid asset file");
    return st ? `${st.mtimeMs}:${st.size}:${st.ino}` : "";
  };
  const reloadIndex = (force = false) => {
    if (memory) return;
    assertSafeDir();
    const st = statRegular(indexPath, "Invalid asset file");
    if (!st) {
      if (force || lastStat !== "") (records.clear(), (lastStat = ""));
      return;
    }
    const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
    if (!force && sig === lastStat) return;
    const parsed = indexSchema.safeParse(JSON.parse(fs.readFileSync(indexPath, "utf8")));
    if (!parsed.success) throw fail("internal", "Corrupt asset index");
    const fresh = new Map<string, AssetInfo>();
    for (const item of parsed.data) {
      if (item.mime && !ALLOWED_MIMES[item.mime]) throw fail("internal", "Corrupt asset index");
      fresh.set(item.id, item);
    }
    records.clear();
    for (const [k, v] of fresh) records.set(k, v);
    lastStat = sig;
  };
  const withLock = <T>(fn: () => T): T => {
    if (memory) return fn();
    assertSafeDir();
    fs.mkdirSync(dir, { recursive: true });
    const deadline = Date.now() + lockTimeoutMs;
    let lockId: { dev: number; ino: number } | undefined;
    for (;;) {
      statRegular(lockPath, "Invalid asset lock file");
      try {
        const fd = fs.openSync(lockPath, "wx", 0o600);
        try {
          fs.writeSync(fd, `${process.pid}:${Date.now()}:${randomBytes(6).toString("hex")}`);
          const st = fs.fstatSync(fd);
          lockId = { dev: st.dev, ino: st.ino };
        } finally { fs.closeSync(fd); }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!statRegular(lockPath, "Invalid asset lock file")) continue;
        if (isDeadLockHolder(fs, lockPath)) { fs.rmSync(lockPath, { force: true }); continue; }
        if (Date.now() >= deadline) throw fail("conflict", "Asset storage is busy", { retryable: true });
        Atomics.wait(waitBuf, 0, 0, 10);
      }
    }
    try {
      reloadIndex(true);
      return fn();
    } finally {
      try {
        const st = fs.lstatSync(lockPath);
        if (lockId && st.dev === lockId.dev && st.ino === lockId.ino) fs.rmSync(lockPath, { force: true });
      } catch {}
    }
  };
  const persistIndex = () => {
    if (memory) return;
    writeAtomic(fs, dir, safeFile("index.json"), JSON.stringify([...records.values()]));
    // Index rename above is the commit point: never roll back committed data if post-commit stat fails.
    try { lastStat = statSig(); } catch { lastStat = ""; }
  };
  const totalBytes = () => [...records.values()].reduce((sum, item) => sum + (item.status === "ready" ? (item.bytes ?? 0) : 0), 0);
  const nextId = () => {
    for (let i = 0; i < 32; i++) { const id = `asset-${randomBytes(6).toString("hex")}`; if (!records.has(id)) return id; }
    throw fail("internal", "Could not allocate asset id");
  };
  const checkId = (id: string) => { if (!assetIdSchema.safeParse(id).success) throw fail("invalid_input", "Invalid asset id"); };
  const blobSource = (item: AssetInfo) => {
    const spec = item.status === "ready" && item.mime && ALLOWED_MIMES[item.mime];
    if (!spec) return;
    if (memory) return blobs.get(item.id);
    const file = resolve(dir, `${item.id}.${spec.ext}`);
    if (!file.startsWith(`${dir}${sep}`)) throw fail("not_allowed", "Invalid asset path");
    if (statRegular(file, "Invalid asset file")) return file;
  };

  if (!memory) reloadIndex(true);

  return {
    reserve({ kind, label, tags, gameId }) {
      return withLock(() => {
        let pending = 0;
        for (const item of records.values()) if (item.status === "pending") pending++;
        if (pending >= maxPending) throw fail("save_too_large", "Too many pending assets");
        const normTags = cleanTags(tags);
        const info: AssetInfo = { id: nextId(), kind, status: "pending", ...(label ? { label } : {}), ...(normTags ? { tags: normTags } : {}), ...(gameId ? { gameId } : {}), createdAt: new Date().toISOString() };
        records.set(info.id, info);
        try { persistIndex(); }
        catch (error) { records.delete(info.id); throw error; }
        return { ...info };
      });
    },
    put({ id, kind, mime, data, label, tags, gameId }) {
      return withLock(() => {
        if (id !== undefined) checkId(id);
        const existing = id ? records.get(id) : undefined;
        if (id && !existing) throw fail("not_found", `Unknown asset ${id}`);
        if (existing?.status === "ready") throw fail("conflict", `Asset ${id} is already finalized`);
        const expectedKind = existing?.kind ?? kind;
        const limit = expectedKind === "image" ? maxImageBytes : expectedKind === "audio" ? maxAudioBytes : Math.max(maxImageBytes, maxAudioBytes);
        const bytes = typeof data === "string" ? decodeBase64(data, limit) : data;
        if (!bytes.length) throw fail("invalid_input", "Asset data is empty");
        const detected = detectAssetMime(bytes);
        if (!detected) throw fail("invalid_input", "Unsupported or invalid image/audio file");
        if (expectedKind && detected.kind !== expectedKind) throw fail("invalid_input", `Expected ${expectedKind} asset, got ${detected.mime}`);
        if (mime) {
          const declared = mime.split(";")[0]!.trim().toLowerCase();
          if (!ALLOWED_MIMES[declared] || declared !== detected.mime)
            throw fail("invalid_input", `Declared type ${declared} does not match file content ${detected.mime}`);
        }
        const kindLimit = detected.kind === "image" ? maxImageBytes : maxAudioBytes;
        if (bytes.length > kindLimit) throw fail("save_too_large", `Asset exceeds ${kindLimit} byte limit`);
        if (totalBytes() + bytes.length > maxTotalBytes) throw fail("save_too_large", "Asset storage limit reached");

        const finalId = existing?.id ?? nextId();
        const normTags = cleanTags(tags ?? existing?.tags);
        const info: AssetInfo = {
          id: finalId, kind: detected.kind, status: "ready", mime: detected.mime, bytes: bytes.length,
          ...(label ?? existing?.label ? { label: label ?? existing?.label } : {}),
          ...(normTags ? { tags: normTags } : {}),
          ...(gameId ?? existing?.gameId ? { gameId: gameId ?? existing?.gameId } : {}),
          createdAt: existing?.createdAt ?? new Date().toISOString(),
        };
        const blobFile = memory ? "" : safeFile(`${finalId}.${detected.ext}`);
        if (memory) blobs.set(finalId, Buffer.from(bytes));
        else writeAtomic(fs, dir, blobFile, bytes);
        records.set(finalId, info);
        try { persistIndex(); }
        catch (error) {
          if (existing) records.set(finalId, existing); else records.delete(finalId);
          if (memory) blobs.delete(finalId); else fs.rmSync(blobFile, { force: true });
          throw error;
        }
        return { ...info };
      });
    },
    fail({ id, reason }) {
      return withLock(() => {
        checkId(id);
        const existing = records.get(id);
        if (!existing) throw fail("not_found", `Unknown asset ${id}`);
        if (existing.status === "ready") throw fail("conflict", `Asset ${id} is already finalized`);
        const next: AssetInfo = { ...existing, status: "failed", reason };
        records.set(id, next);
        try { persistIndex(); }
        catch (error) { records.set(id, existing); throw error; }
        return { ...next };
      });
    },
    info(id) { checkId(id); reloadIndex(); const item = records.get(id); return item ? { ...item } : null; },
    read(id) {
      checkId(id);
      reloadIndex();
      const item = records.get(id);
      const source = item && blobSource(item);
      if (!item || !source) return null;
      return { info: { ...item }, bytes: typeof source === "string" ? fs.readFileSync(source) : Buffer.from(source) };
    },
    missing(ids) {
      reloadIndex();
      let count = ids.size;
      for (const id of ids) {
        const item = records.get(id);
        try { if (item && blobSource(item)) count--; }
        catch { /* An unsafe or inaccessible file is unavailable. */ }
      }
      return count;
    },
    list(filter) {
      reloadIndex();
      const tagNeedle = filter?.tag?.trim().toLowerCase();
      const items = [...records.values()]
        .reverse()
        .filter((i) => (!filter?.gameId || i.gameId === filter.gameId) && (!filter?.kind || i.kind === filter.kind) && (!filter?.status || i.status === filter.status) && (!tagNeedle || Boolean(i.tags?.some((t) => t.toLowerCase() === tagNeedle))))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((i) => ({ ...i }));
      return { items, totalBytes: totalBytes(), maxTotalBytes };
    },
    delete(id) {
      return withLock(() => {
        checkId(id);
        const item = records.get(id);
        if (!item) throw fail("not_found", `Unknown asset ${id}`);
        const blobFile = !memory && item.mime && ALLOWED_MIMES[item.mime] ? safeFile(`${id}.${ALLOWED_MIMES[item.mime]!.ext}`) : "";
        records.delete(id);
        try { persistIndex(); }
        catch (error) { records.set(id, item); throw error; }
        if (memory) { blobs.delete(id); return; }
        if (blobFile) {
          try { fs.rmSync(blobFile, { force: true }); }
          catch (error) {
            records.set(id, item);
            try { persistIndex(); } catch { lastStat = ""; }
            throw error;
          }
        }
      });
    },
  };
}

/** Host plugin providing assets@1 backed by one AssetStore. */
export function assetsPlugin(store: AssetStore) {
  return definePlugin({ id: "official.assets", scope: "host" }).provide(assets, {
    reserve: async (input) => store.reserve(input),
    put: async (input) => store.put(input),
    fail: async (input) => store.fail(input),
    info: async ({ id }) => store.info(id),
    list: async (filter) => store.list(filter),
    delete: async ({ id }) => (store.delete(id), null),
  });
}
