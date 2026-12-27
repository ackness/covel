import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export type TarEntryInput = {
  name: string;
  data: Buffer;
  mode?: number;
};

export type TarExtractLimits = {
  maxBytes?: number;
  maxEntries?: number;
};

const BLOCK = 512;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 25_000;
const HEADER_HEADROOM = 16 * 1024 * 1024;

function normalizeArchivePath(raw: string, allowTrailingSlash = false): string {
  const trimmed = allowTrailingSlash ? raw.replace(/\/+$/, "") : raw;
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new Error(`Invalid archive path: ${JSON.stringify(raw)}`);
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    throw new Error(`Absolute archive path rejected: ${JSON.stringify(raw)}`);
  }
  const parts = trimmed.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`Unsafe archive path segment rejected: ${JSON.stringify(raw)}`);
  }
  return parts.join("/");
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, "0");
  if (str.length > length - 1) throw new Error(`Tar numeric overflow: ${value}`);
  buf.write(str, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function buildHeader(name: string, size: number, mode: number, typeflag: string): Buffer {
  const header = Buffer.alloc(BLOCK);
  const nameBytes = Buffer.from(name, "utf8");
  if (nameBytes.length > 100) throw new Error(`Tar ustar name overflow: ${name}`);
  nameBytes.copy(header, 0);
  writeOctal(header, 100, 8, mode & 0o777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += header[i]!;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

function buildPaxRecord(key: string, value: string): Buffer {
  const payload = ` ${key}=${value}\n`;
  const payloadBytes = Buffer.byteLength(payload, "utf8");
  let totalLen = payloadBytes + 1;
  while (true) {
    const candidate = `${totalLen}${payload}`;
    const candidateBytes = Buffer.byteLength(candidate, "utf8");
    if (candidateBytes === totalLen) return Buffer.from(candidate, "utf8");
    totalLen = candidateBytes;
  }
}

function padBlock(size: number): Buffer {
  const rem = size % BLOCK;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rem);
}

/** Deterministically packs files into a gzipped POSIX ustar/PAX archive with zeroed timestamps. */
export function packTarGz(entries: readonly TarEntryInput[]): Buffer {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set<string>();
  const chunks: Buffer[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]!;
    const name = normalizeArchivePath(entry.name);
    if (seen.has(name)) throw new Error(`Duplicate archive entry: ${name}`);
    seen.add(name);

    // Normalize mode to 0o644 for cross-platform determinism (app-server files are run via Node, not OS execve).
    const mode = 0o644;
    const needsPax = Buffer.byteLength(name, "utf8") > 100 || /[^\x20-\x7e]/.test(name);
    if (needsPax) {
      const paxData = buildPaxRecord("path", name);
      chunks.push(buildHeader(`pax/${i}`, paxData.length, 0o644, "x"), paxData, padBlock(paxData.length));
    }
    const headerName = needsPax ? `pax/file-${i}` : name;
    chunks.push(buildHeader(headerName, entry.data.length, mode, "0"), entry.data, padBlock(entry.data.length));
  }

  chunks.push(Buffer.alloc(BLOCK * 2));
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
  // Zero gzip MTIME (bytes 4..7) and normalize OS byte (byte 9) for reproducible SHA-256 across OSes.
  if (gz.length >= 10) {
    gz.writeUInt32LE(0, 4);
    gz[9] = 255;
  }
  return gz;
}

function readString(buf: Buffer, offset: number, length: number): string {
  const end = buf.indexOf(0, offset);
  const stop = end >= 0 && end < offset + length ? end : offset + length;
  return buf.subarray(offset, stop).toString("utf8");
}

function readOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readString(buf, offset, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal field: ${JSON.stringify(raw)}`);
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid tar integer: ${raw}`);
  return value;
}

function verifyHeaderChecksum(header: Buffer): void {
  const stored = readOctal(header, 148, 8);
  let computed = 0;
  for (let i = 0; i < BLOCK; i++) {
    computed += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (computed !== stored) throw new Error("Invalid tar header checksum");
}

function parsePax(data: Buffer): { path?: string; size?: number } {
  const out: { path?: string; size?: number } = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space <= offset) throw new Error("Malformed PAX record length");
    const len = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isSafeInteger(len) || len <= space - offset || offset + len > data.length) {
      throw new Error("Invalid PAX record bounds");
    }
    const line = data.subarray(space + 1, offset + len).toString("utf8");
    if (!line.endsWith("\n")) throw new Error("PAX record missing newline");
    const eq = line.indexOf("=");
    if (eq > 0) {
      const key = line.slice(0, eq);
      const val = line.slice(eq + 1, -1);
      if (key === "path") out.path = val;
      else if (key === "size") {
        const parsed = Number.parseInt(val, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid PAX size");
        out.size = parsed;
      }
    }
    offset += len;
  }
  return out;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < BLOCK; i++) if (buf[offset + i] !== 0) return false;
  return true;
}

/** Safely extracts a gzipped POSIX ustar/PAX archive into destDir, rejecting traversal, symlinks, and bombs. */
export async function extractTarGz(archive: Buffer, destDir: string, limits: TarExtractLimits = {}): Promise<string[]> {
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const tar = gunzipSync(archive, { maxOutputLength: maxBytes + HEADER_HEADROOM });
  if (tar.length % BLOCK !== 0) throw new Error("Truncated tar stream");

  const root = resolve(destDir);
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  await mkdir(root, { recursive: true });

  const extracted: string[] = [];
  const seenFiles = new Set<string>();
  const seenLower = new Set<string>();
  let totalBytes = 0;
  let entryCount = 0;
  let pax: { path?: string; size?: number } | null = null;
  let offset = 0;

  while (offset + BLOCK <= tar.length) {
    if (isZeroBlock(tar, offset)) {
      if (pax) throw new Error("Dangling PAX header at end of archive");
      break;
    }
    const header = tar.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    verifyHeaderChecksum(header);

    const typeflag = String.fromCharCode(header[156]!);
    const rawSize = readOctal(header, 124, 12);
    const mode = readOctal(header, 100, 8);
    const size = pax?.size ?? rawSize;
    const dataBlocks = Math.ceil(size / BLOCK) * BLOCK;
    if (offset + dataBlocks > tar.length) throw new Error("Unexpected end of tar entry data");
    const data = tar.subarray(offset, offset + size);
    offset += dataBlocks;

    if (typeflag === "x") {
      pax = parsePax(data);
      continue;
    }

    const prefix = readString(header, 345, 155);
    const baseName = readString(header, 0, 100);
    const rawPath = pax?.path ?? (prefix ? `${prefix}/${baseName}` : baseName);
    pax = null;

    if (++entryCount > maxEntries) throw new Error(`Archive exceeds max entries (${maxEntries})`);

    if (typeflag === "5") {
      if (rawPath === "." || rawPath === "./") continue;
      const rel = normalizeArchivePath(rawPath, true);
      const target = resolve(root, rel);
      if (!target.startsWith(rootPrefix)) throw new Error(`Path escapes destination: ${rel}`);
      await mkdir(target, { recursive: true });
      continue;
    }

    if (typeflag !== "0" && typeflag !== "\0") {
      throw new Error(`Unsupported tar entry type: ${JSON.stringify(typeflag)}`);
    }

    const rel = normalizeArchivePath(rawPath, false);
    const relLower = rel.toLowerCase();
    if (seenFiles.has(rel) || seenLower.has(relLower)) throw new Error(`Duplicate archive entry: ${rel}`);
    seenFiles.add(rel);
    seenLower.add(relLower);

    totalBytes += data.length;
    if (totalBytes > maxBytes) throw new Error(`Archive exceeds max extracted size (${maxBytes})`);

    const target = resolve(root, rel);
    if (!target.startsWith(rootPrefix)) throw new Error(`Path escapes destination: ${rel}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data, { mode: (mode & 0o111) !== 0 ? 0o755 : 0o644 });
    extracted.push(rel);
  }

  return extracted;
}
