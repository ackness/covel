import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { definePlugin, fail } from "#kernel";
import { assetIdSchema, assetInfoSchema, assets, type AssetInfo, type AssetKind, type AssetStatus } from "#contracts/assets";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

const ALLOWED_MIMES: Record<string, { kind: AssetKind; ext: string }> = {
  "image/png": { kind: "image", ext: "png" },
  "image/jpeg": { kind: "image", ext: "jpg" },
  "image/webp": { kind: "image", ext: "webp" },
  "audio/mpeg": { kind: "audio", ext: "mp3" },
  "audio/wav": { kind: "audio", ext: "wav" },
  "audio/ogg": { kind: "audio", ext: "ogg" },
  "audio/webm": { kind: "audio", ext: "webm" },
};
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const indexSchema = z.array(assetInfoSchema);

/** Strictly identifies allowlisted image/audio formats from magic bytes alone; never trusts extensions or headers. */
export function detectAssetMime(b: Buffer): { mime: string; kind: AssetKind; ext: string } | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a)
    return { mime: "image/png", ...ALLOWED_MIMES["image/png"]! };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
    return { mime: "image/jpeg", ...ALLOWED_MIMES["image/jpeg"]! };
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) {
    if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { mime: "image/webp", ...ALLOWED_MIMES["image/webp"]! };
    if (b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45) return { mime: "audio/wav", ...ALLOWED_MIMES["audio/wav"]! };
  }
  if (b.length >= 4 && b.subarray(0, 4).toString("ascii") === "OggS")
    return { mime: "audio/ogg", ...ALLOWED_MIMES["audio/ogg"]! };
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 && b.subarray(0, Math.min(b.length, 64)).includes(Buffer.from("webm")))
    return { mime: "audio/webm", ...ALLOWED_MIMES["audio/webm"]! };
  if (b.length >= 10 && b.subarray(0, 3).toString("ascii") === "ID3" && b[3]! < 0xff && b[4]! < 0xff && (b[6]! | b[7]! | b[8]! | b[9]!) < 0x80)
    return { mime: "audio/mpeg", ...ALLOWED_MIMES["audio/mpeg"]! };
  if (
    b.length >= 4 &&
    b[0] === 0xff &&
    (b[1]! & 0xe0) === 0xe0 &&
    (b[1]! & 0x18) !== 0x08 &&
    (b[1]! & 0x06) !== 0x00 &&
    (b[2]! & 0xf0) !== 0x00 &&
    (b[2]! & 0xf0) !== 0xf0 &&
    (b[2]! & 0x0c) !== 0x0c &&
    (b[3]! & 0x03) !== 0x02
  )
    return { mime: "audio/mpeg", ...ALLOWED_MIMES["audio/mpeg"]! };
  return null;
}

export type AssetBlob = { info: AssetInfo; bytes: Buffer };
export type AssetStoreOptions = { maxImageBytes?: number; maxAudioBytes?: number; maxTotalBytes?: number };
export type AssetStore = {
  reserve(input: { kind: AssetKind; label?: string; gameId?: string }): AssetInfo;
  put(input: { id?: string; kind?: AssetKind; mime?: string; data: Buffer | string; label?: string; gameId?: string }): AssetInfo;
  fail(input: { id: string; reason: string }): AssetInfo;
  info(id: string): AssetInfo | null;
  read(id: string): AssetBlob | null;
  list(filter?: { gameId?: string; kind?: AssetKind; status?: AssetStatus } | null): { items: AssetInfo[]; totalBytes: number; maxTotalBytes: number };
  delete(id: string): void;
};

function decodeBase64(raw: string, maxBytes: number): Buffer {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !BASE64.test(cleaned)) throw fail("invalid_input", "Asset data must be valid base64");
  if (cleaned.length > Math.ceil(maxBytes / 3) * 4) throw fail("save_too_large", `Asset exceeds ${maxBytes} byte limit`);
  const bytes = Buffer.from(cleaned, "base64");
  if (!bytes.length) throw fail("invalid_input", "Asset data is empty");
  return bytes;
}

function writeAtomic(dir: string, target: string, data: Buffer | string): void {
  const tmp = join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  try { writeFileSync(tmp, data); renameSync(tmp, target); }
  catch (error) { rmSync(tmp, { force: true }); throw error; }
}

/** Stores generated or uploaded image/audio assets on disk (or in memory for tests) behind opaque ids. */
export function createAssetStore(root: string | ":memory:", options: AssetStoreOptions = {}): AssetStore {
  const maxImageBytes = options.maxImageBytes ?? MAX_IMAGE_BYTES;
  const maxAudioBytes = options.maxAudioBytes ?? MAX_AUDIO_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const memory = root === ":memory:";
  const dir = memory ? "" : resolve(root);
  const indexPath = memory ? "" : join(dir, "index.json");
  const lockPath = memory ? "" : join(dir, ".covel-assets.lock");
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  const records = new Map<string, AssetInfo>();
  const blobs = new Map<string, Buffer>();
  let lastStat = "";

  const assertSafeDir = () => {
    if (memory || !existsSync(dir)) return;
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail("not_allowed", "Asset storage directory is invalid");
  };
  const safeFile = (name: string) => {
    const target = resolve(dir, name);
    if (!target.startsWith(`${dir}${sep}`)) throw fail("not_allowed", "Invalid asset path");
    if (existsSync(target) && (lstatSync(target).isSymbolicLink() || !lstatSync(target).isFile()))
      throw fail("not_allowed", "Invalid asset file");
    return target;
  };
  const statSig = (): string => {
    if (memory || !existsSync(indexPath)) return "";
    const st = lstatSync(safeFile("index.json"));
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  };
  const reloadIndex = (force = false) => {
    if (memory) return;
    assertSafeDir();
    if (!existsSync(indexPath)) {
      if (force || lastStat !== "") (records.clear(), (lastStat = ""));
      return;
    }
    const path = safeFile("index.json");
    const st = lstatSync(path);
    const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
    if (!force && sig === lastStat) return;
    const parsed = indexSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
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
    mkdirSync(dir, { recursive: true });
    const deadline = Date.now() + 5000;
    let lockId: { dev: number; ino: number } | undefined;
    for (;;) {
      if (existsSync(lockPath)) {
        const st = lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile()) throw fail("not_allowed", "Invalid asset lock file");
      }
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeSync(fd, `${process.pid}:${Date.now()}`);
          const st = fstatSync(fd);
          lockId = { dev: st.dev, ino: st.ino };
        } finally { closeSync(fd); }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const st = lstatSync(lockPath);
          if (st.isSymbolicLink() || !st.isFile()) throw fail("not_allowed", "Invalid asset lock file");
          if (Date.now() - st.mtimeMs > 10_000) { rmSync(lockPath, { force: true }); continue; }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
        if (Date.now() >= deadline) throw fail("conflict", "Asset storage is busy", { retryable: true });
        Atomics.wait(waitBuf, 0, 0, 10);
      }
    }
    try {
      reloadIndex(true);
      return fn();
    } finally {
      try {
        const st = lstatSync(lockPath);
        if (lockId && st.dev === lockId.dev && st.ino === lockId.ino) rmSync(lockPath, { force: true });
      } catch {}
    }
  };
  const persistIndex = () => {
    if (memory) return;
    assertSafeDir();
    mkdirSync(dir, { recursive: true });
    writeAtomic(dir, safeFile("index.json"), JSON.stringify([...records.values()]));
    lastStat = statSig();
  };
  const totalBytes = () => [...records.values()].reduce((sum, item) => sum + (item.status === "ready" ? (item.bytes ?? 0) : 0), 0);
  const nextId = () => {
    for (let i = 0; i < 32; i++) { const id = `asset-${randomBytes(6).toString("hex")}`; if (!records.has(id)) return id; }
    throw fail("internal", "Could not allocate asset id");
  };
  const checkId = (id: string) => { if (!assetIdSchema.safeParse(id).success) throw fail("invalid_input", "Invalid asset id"); };

  if (!memory) reloadIndex(true);

  return {
    reserve({ kind, label, gameId }) {
      return withLock(() => {
        const info: AssetInfo = { id: nextId(), kind, status: "pending", ...(label ? { label } : {}), ...(gameId ? { gameId } : {}), createdAt: new Date().toISOString() };
        records.set(info.id, info);
        try { persistIndex(); }
        catch (error) { records.delete(info.id); throw error; }
        return { ...info };
      });
    },
    put({ id, kind, mime, data, label, gameId }) {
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
        const info: AssetInfo = {
          id: finalId, kind: detected.kind, status: "ready", mime: detected.mime, bytes: bytes.length,
          ...(label ?? existing?.label ? { label: label ?? existing?.label } : {}),
          ...(gameId ?? existing?.gameId ? { gameId: gameId ?? existing?.gameId } : {}),
          createdAt: existing?.createdAt ?? new Date().toISOString(),
        };
        const blobFile = memory ? "" : safeFile(`${finalId}.${detected.ext}`);
        if (memory) blobs.set(finalId, Buffer.from(bytes));
        else { assertSafeDir(); mkdirSync(dir, { recursive: true }); writeAtomic(dir, blobFile, bytes); }
        records.set(finalId, info);
        try { persistIndex(); }
        catch (error) {
          if (existing) records.set(finalId, existing); else records.delete(finalId);
          if (memory) blobs.delete(finalId); else rmSync(blobFile, { force: true });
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
      const spec = item?.status === "ready" && item.mime ? ALLOWED_MIMES[item.mime] : undefined;
      if (!item || !spec) return null;
      if (memory) { const bytes = blobs.get(id); return bytes ? { info: { ...item }, bytes: Buffer.from(bytes) } : null; }
      const file = safeFile(`${id}.${spec.ext}`);
      return existsSync(file) ? { info: { ...item }, bytes: readFileSync(file) } : null;
    },
    list(filter) {
      reloadIndex();
      const items = [...records.values()]
        .filter((i) => (!filter?.gameId || i.gameId === filter.gameId) && (!filter?.kind || i.kind === filter.kind) && (!filter?.status || i.status === filter.status))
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
        if (memory) blobs.delete(id);
        else if (blobFile) rmSync(blobFile, { force: true });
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
