import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { fail } from "#kernel";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export const ZIP_LIMITS = {
  maxArchiveBytes: 20 * 1024 * 1024,
  maxEntries: 500,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 25 * 1024 * 1024,
  maxPathLength: 240,
  maxDepth: 16,
} as const;

export type ZipLimits = Partial<Record<keyof typeof ZIP_LIMITS, number>>;
export type ZipFile = { path: string; data: Buffer };

/** Validates a relative archive path, rejecting traversal, drive letters, backslashes, and control characters. */
export function normalizeArchivePath(raw: string, maxLength: number = ZIP_LIMITS.maxPathLength, maxDepth: number = ZIP_LIMITS.maxDepth): { path: string; isDir: boolean } {
  if (!raw || raw.length > maxLength) throw fail("invalid_input", "Invalid archive path length");
  if (/[\x00-\x1f\x7f\\]/.test(raw)) throw fail("invalid_input", "Invalid characters in archive path");
  if (raw.startsWith("/") || raw.startsWith("~") || /^[A-Za-z]:/.test(raw)) throw fail("invalid_input", "Absolute path in archive is not allowed");
  const isDir = raw.endsWith("/");
  const trimmed = isDir ? raw.slice(0, -1) : raw;
  if (!trimmed) throw fail("invalid_input", "Empty path in archive");
  const parts = trimmed.split("/");
  if (parts.length > maxDepth) throw fail("invalid_input", "Archive path nesting exceeds limit");
  for (const part of parts) if (!part || part === "." || part === "..") throw fail("invalid_input", "Path traversal in archive is not allowed");
  return { path: parts.join("/"), isDir };
}

function findEocd(buf: Buffer): number {
  for (let pos = buf.length - 22; pos >= Math.max(0, buf.length - 22 - 65535); pos--) {
    if (buf.readUInt32LE(pos) === 0x06054b50 && pos + 22 + buf.readUInt16LE(pos + 20) === buf.length) return pos;
  }
  throw fail("invalid_input", "Not a valid ZIP archive");
}

/**
 * Safely parses a ZIP archive in memory using Node's native zlib.
 * Enforces entry/size/bomb caps, CRC-32 checks, and rejects symlinks, traversal, encryption, and collisions.
 */
export function parseZip(buf: Buffer, options: { subpath?: string; stripRoot?: boolean; limits?: ZipLimits } = {}): { files: ZipFile[]; totalBytes: number } {
  const lim = { ...ZIP_LIMITS, ...options.limits };
  if (buf.length < 22) throw fail("invalid_input", "Not a valid ZIP archive");
  if (buf.length > lim.maxArchiveBytes) throw fail("pack_too_large", "ZIP archive exceeds maximum size");

  const eocd = findEocd(buf);
  const disk = buf.readUInt16LE(eocd + 4), cdDisk = buf.readUInt16LE(eocd + 6);
  const diskCount = buf.readUInt16LE(eocd + 8), total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12), cdOff = buf.readUInt32LE(eocd + 16);
  if (disk || cdDisk || diskCount !== total || total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    throw fail("invalid_input", "Multi-disk or ZIP64 archives are not supported");
  }
  if (total > lim.maxEntries) throw fail("pack_too_large", "ZIP archive contains too many entries");
  if (cdOff + cdSize > eocd) throw fail("invalid_input", "Corrupt ZIP central directory");

  const seen = new Set<string>(), dirs = new Set<string>(), rawFiles: ZipFile[] = [];
  let declaredTotal = 0, actualTotal = 0, at = cdOff;

  for (let i = 0; i < total; i++) {
    if (at + 46 > cdOff + cdSize || buf.readUInt32LE(at) !== 0x02014b50) throw fail("invalid_input", "Corrupt ZIP central directory entry");
    const madeBy = buf.readUInt16LE(at + 4) >> 8, flags = buf.readUInt16LE(at + 8), method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16), comp = buf.readUInt32LE(at + 20), uncomp = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28), extraLen = buf.readUInt16LE(at + 30), commentLen = buf.readUInt16LE(at + 32);
    const entryDisk = buf.readUInt16LE(at + 34), extAttr = buf.readUInt32LE(at + 38), localOff = buf.readUInt32LE(at + 42);
    const next = at + 46 + nameLen + extraLen + commentLen;
    if (next > cdOff + cdSize) throw fail("invalid_input", "Truncated ZIP central directory entry");
    if (entryDisk || comp === 0xffffffff || uncomp === 0xffffffff || localOff === 0xffffffff) throw fail("invalid_input", "Unsupported ZIP64 or multi-disk entry");
    if ((flags & 1) !== 0) throw fail("invalid_input", "Encrypted ZIP archives are not supported");
    if (method !== 0 && method !== 8) throw fail("invalid_input", "Unsupported ZIP compression method");

    const mode = (extAttr >>> 16) & 0o170000;
    if (mode === 0o120000) throw fail("invalid_input", "ZIP archive contains a symbolic link");
    if ((madeBy === 3 || mode !== 0) && mode !== 0 && mode !== 0o100000 && mode !== 0o040000) {
      throw fail("invalid_input", "ZIP archive contains an unsupported special file");
    }

    // Cross-check Local File Header against Central Directory using raw bytes and fatal UTF-8.
    if (localOff + 30 > cdOff || buf.readUInt32LE(localOff) !== 0x04034b50) throw fail("invalid_input", "Corrupt ZIP local file header");
    const lfhFlags = buf.readUInt16LE(localOff + 6), lfhNameLen = buf.readUInt16LE(localOff + 26);
    const dataStart = localOff + 30 + lfhNameLen + buf.readUInt16LE(localOff + 28);
    if ((lfhFlags & 1) !== 0 || (lfhFlags & 0x08) !== (flags & 0x08) || buf.readUInt16LE(localOff + 8) !== method || dataStart + comp > cdOff) {
      throw fail("invalid_input", "Inconsistent ZIP local file header");
    }
    if ((lfhFlags & 0x08) === 0 && (buf.readUInt32LE(localOff + 14) !== crc || buf.readUInt32LE(localOff + 18) !== comp || buf.readUInt32LE(localOff + 22) !== uncomp)) {
      throw fail("invalid_input", "Inconsistent ZIP local file header");
    }
    const cdNameBytes = buf.subarray(at + 46, at + 46 + nameLen);
    if (!cdNameBytes.equals(buf.subarray(localOff + 30, localOff + 30 + lfhNameLen))) throw fail("invalid_input", "Mismatched filename between ZIP headers");
    let rawName: string;
    try { rawName = utf8.decode(cdNameBytes); } catch { throw fail("invalid_input", "Invalid UTF-8 filename in ZIP archive"); }
    const { path, isDir } = normalizeArchivePath(rawName, lim.maxPathLength, lim.maxDepth);
    const lower = path.toLowerCase();
    if (seen.has(lower)) throw fail("invalid_input", "Duplicate or conflicting path in ZIP archive");
    seen.add(lower);

    if (isDir || mode === 0o040000) {
      if (uncomp !== 0) throw fail("invalid_input", "Directory entry in ZIP cannot contain data");
      if (comp > 0) {
        if (method === 0) throw fail("invalid_input", "Directory entry in ZIP cannot contain data");
        let dirData: Buffer;
        try { dirData = inflateRawSync(buf.subarray(dataStart, dataStart + comp), { maxOutputLength: 1 }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw fail("invalid_input", "Directory entry in ZIP cannot contain data");
          throw fail("invalid_input", "Failed to decompress ZIP entry");
        }
        if (dirData.length !== 0 || crc32(dirData) >>> 0 !== crc) throw fail("invalid_input", "Directory entry in ZIP cannot contain data");
      }
      dirs.add(lower);
      at = next;
      continue;
    }
    if (uncomp > lim.maxFileBytes || (declaredTotal += uncomp) > lim.maxTotalBytes) throw fail("pack_too_large", "ZIP archive uncompressed size exceeds the limit");

    const compressed = buf.subarray(dataStart, dataStart + comp);
    let data: Buffer;
    if (method === 0) {
      if (comp !== uncomp) throw fail("invalid_input", "Corrupt stored entry in ZIP archive");
      data = Buffer.from(compressed);
    } else {
      const cap = Math.max(1, Math.min(lim.maxFileBytes, lim.maxTotalBytes - actualTotal));
      try {
        data = inflateRawSync(compressed, { maxOutputLength: cap });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw fail("pack_too_large", "ZIP archive uncompressed size exceeds the limit");
        throw fail("invalid_input", "Failed to decompress ZIP entry");
      }
    }
    if (data.length > lim.maxFileBytes || (actualTotal += data.length) > lim.maxTotalBytes) throw fail("pack_too_large", "ZIP archive uncompressed size exceeds the limit");
    if (data.length !== uncomp) throw fail("invalid_input", "ZIP entry size mismatch");
    if (crc32(data) >>> 0 !== crc) throw fail("invalid_input", "ZIP entry checksum mismatch");
    rawFiles.push({ path, data });
    at = next;
  }
  if (at !== cdOff + cdSize) throw fail("invalid_input", "Corrupt ZIP central directory size");

  const fileSet = new Set(rawFiles.map((f) => f.path.toLowerCase()));
  for (const f of rawFiles) {
    const parts = f.path.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) if (fileSet.has(parts.slice(0, i).join("/"))) throw fail("invalid_input", "Conflicting file and directory paths in ZIP");
  }
  for (const d of dirs) if (fileSet.has(d)) throw fail("invalid_input", "Conflicting file and directory paths in ZIP");

  let files = rawFiles;
  if (options.stripRoot !== false && files.length > 0) {
    const root = files[0]!.path.split("/")[0]!;
    if (files.every((f) => f.path.startsWith(root + "/"))) files = files.map((f) => ({ path: f.path.slice(root.length + 1), data: f.data }));
  }
  if (options.subpath) {
    const prefix = normalizeArchivePath(options.subpath.replace(/\/+$/, ""), lim.maxPathLength, lim.maxDepth).path + "/";
    files = files.filter((f) => f.path.startsWith(prefix)).map((f) => ({ path: f.path.slice(prefix.length), data: f.data }));
  }
  if (files.length === 0) throw fail("invalid_input", "ZIP archive contains no matching files");
  return { files, totalBytes: files.reduce((sum, f) => sum + f.data.length, 0) };
}

/** Extracts validated ZIP files into a fresh, empty target directory without following symlinks. */
export function extractZipToDir(buf: Buffer, targetDir: string, options: { subpath?: string; stripRoot?: boolean; limits?: ZipLimits } = {}): { files: string[]; totalBytes: number } {
  if (!lstatSync(targetDir).isDirectory()) throw fail("not_allowed", "Target unpack path must be a directory");
  if (readdirSync(targetDir).length > 0) throw fail("not_allowed", "Target unpack directory must be empty");
  const { files, totalBytes } = parseZip(buf, options);
  for (const file of files) {
    const outPath = join(targetDir, file.path);
    mkdirSync(dirname(outPath), { recursive: true });
    if (!lstatSync(dirname(outPath)).isDirectory()) throw fail("not_allowed", "Unexpected non-directory in unpack target");
    writeFileSync(outPath, file.data, { flag: "wx" });
  }
  return { files: files.map((f) => f.path), totalBytes };
}
