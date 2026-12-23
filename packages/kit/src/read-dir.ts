/**
 * Reads a package directory into a consistent PackageFiles snapshot, refusing
 * symlinks, files over 1 MB, more than 2000 files, and binary files outside
 * code/ and assets/. Lists entries before and after reading (retrying up to 3
 * times) so readers never splice files across two package versions.
 */
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import path from "node:path";
import { IDEA_FILE, RECORD_FILE, type PackageFiles } from "@covel/core";

export const MAX_PACKAGE_FILE_BYTES = 1_048_576;
export const MAX_PACKAGE_FILES = 2_000;
const MAX_READ_ATTEMPTS = 3;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
export const UTF8_KEEP_BOM = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const IGNORED_ROOT_FILES = new Set([
  IDEA_FILE.toLowerCase(),
  RECORD_FILE.toLowerCase(),
]);

export interface ReadPackageDirOptions {
  /** Test hook called between completing the read pass and running the verify pass. */
  readonly onBeforeVerify?: (attempt: number) => void;
}

export interface PackageDirSnapshot {
  readonly files: PackageFiles;
  readonly fileCount: number;
}

interface FileMeta {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly size: number;
  readonly mtimeMs: number;
}

interface ListedEntry {
  readonly full: string;
  readonly meta: FileMeta;
}

class DirChangedError extends Error {}

const metaOf = (st: FileMeta): FileMeta => ({
  dev: st.dev,
  ino: st.ino,
  size: st.size,
  mtimeMs: st.mtimeMs,
});

const sameMeta = (a: FileMeta, b: FileMeta | undefined): boolean =>
  b !== undefined &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs;

function tryFs<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DirChangedError();
    }
    throw err;
  }
}

/** Reads raw bytes of one package file, refusing symlinks, non-files, >1 MB, and NUL bytes. */
export function readRawFileChecked(absPath: string, relLabel: string): Buffer {
  const st = lstatSync(absPath);
  if (st.isSymbolicLink())
    throw new Error(`Symlink is not allowed: ${relLabel}`);
  if (!st.isFile()) throw new Error(`Not a file: ${relLabel}`);
  const buf =
    st.size <= MAX_PACKAGE_FILE_BYTES ? readFileSync(absPath) : undefined;
  if (!buf || buf.length > MAX_PACKAGE_FILE_BYTES) {
    throw new Error(
      `File exceeds 1 MB (${buf?.length ?? st.size} bytes): ${relLabel}`,
    );
  }
  if (buf.includes(0))
    throw new Error(`Non-text file is not allowed: ${relLabel}`);
  return buf;
}

/** Reads and UTF-8 decodes one package file (preserving any leading BOM). */
export function readFileChecked(
  absPath: string,
  relLabel: string,
): { readonly buf: Buffer; readonly text: string } {
  const buf = readRawFileChecked(absPath, relLabel);
  try {
    return { buf, text: UTF8_KEEP_BOM.decode(buf) };
  } catch {
    throw new Error(`Non-UTF-8 file is not allowed: ${relLabel}`);
  }
}

/** Checks whether writing `pathsToWrite` (relative to package root) would exceed MAX_PACKAGE_FILES. */
export function checkPackageFileLimit(
  snapshot: PackageDirSnapshot,
  pathsToWrite: readonly string[],
): string | undefined {
  let added = 0;
  for (const rel of new Set(pathsToWrite)) {
    if (!snapshot.files.has(rel)) added++;
  }
  return snapshot.fileCount + added > MAX_PACKAGE_FILES
    ? `Package would exceed the limit of ${MAX_PACKAGE_FILES} files.`
    : undefined;
}

export function readPackageDir(
  dir: string,
  opts?: ReadPackageDirOptions,
): PackageFiles {
  return readPackageDirStats(dir, opts).files;
}

/** Walks `root` once, enforcing symlink, file-type, count, and 1 MB size limits. */
function listPackageEntries(root: string): Map<string, ListedEntry> {
  const out = new Map<string, ListedEntry>();
  const walk = (absDir: string, relDir: string): void => {
    const entries = tryFs(() =>
      readdirSync(absDir, { withFileTypes: true }),
    ).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const stat = tryFs(() => lstatSync(full));
      if (stat.isSymbolicLink()) {
        throw new Error(`symlink is not allowed: ${rel}`);
      }
      if (entry.name.startsWith(".")) continue;
      if (stat.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`unsupported file type is not allowed: ${rel}`);
      }
      if (!relDir && IGNORED_ROOT_FILES.has(entry.name.toLowerCase())) continue;
      if (out.size + 1 > MAX_PACKAGE_FILES) {
        throw new Error(
          `package exceeds the limit of ${MAX_PACKAGE_FILES} files`,
        );
      }
      if (stat.size > MAX_PACKAGE_FILE_BYTES) {
        throw new Error(`file exceeds 1 MB (${stat.size} bytes): ${rel}`);
      }
      out.set(rel, { full, meta: metaOf(stat) });
    }
  };
  walk(root, "");
  return out;
}

export function readPackageDirStats(
  dir: string,
  opts?: ReadPackageDirOptions,
): PackageDirSnapshot {
  // Resolve strips trailing slashes so lstatSync does not dereference a symlink.
  const root = path.resolve(dir);

  const statRoot = () => {
    let st;
    try {
      st = lstatSync(root);
    } catch {
      throw new Error(`package directory does not exist: ${dir}`);
    }
    if (st.isSymbolicLink())
      throw new Error(`symlinks are not allowed: ${dir}`);
    if (!st.isDirectory()) throw new Error(`not a directory: ${dir}`);
    return st;
  };

  for (let attempt = 1; attempt <= MAX_READ_ATTEMPTS; attempt++) {
    const rootBefore = statRoot();
    const files = new Map<string, string>();
    try {
      const before = listPackageEntries(root);
      for (const [rel, { full, meta }] of before) {
        const top = rel.split("/", 1)[0]!;
        if (top === "code") {
          files.set(rel, "");
          continue;
        }
        if (top === "assets") continue;

        const fd = tryFs(() => openSync(full, "r"));
        let buf: Buffer;
        let fst: ReturnType<typeof fstatSync>;
        try {
          fst = fstatSync(fd);
          if (!fst.isFile() || !sameMeta(meta, metaOf(fst))) {
            throw new DirChangedError();
          }
          buf = readFileSync(fd);
        } finally {
          closeSync(fd);
        }
        if (buf.length !== fst.size) throw new DirChangedError();
        if (buf.includes(0)) {
          throw new Error(`non-text file is not allowed: ${rel}`);
        }
        try {
          files.set(rel, UTF8.decode(buf));
        } catch {
          throw new Error(`non-UTF-8 file is not allowed: ${rel}`);
        }
      }

      opts?.onBeforeVerify?.(attempt);

      const rootAfter = statRoot();
      if (
        rootAfter.dev !== rootBefore.dev ||
        rootAfter.ino !== rootBefore.ino
      ) {
        throw new DirChangedError();
      }
      const after = listPackageEntries(root);
      if (after.size !== before.size) throw new DirChangedError();
      for (const [rel, { meta }] of before) {
        if (!sameMeta(meta, after.get(rel)?.meta)) throw new DirChangedError();
      }
      return { files, fileCount: before.size };
    } catch (err) {
      if (err instanceof DirChangedError) {
        if (attempt < MAX_READ_ATTEMPTS) continue;
        break;
      }
      throw err;
    }
  }
  throw new Error(
    `Package directory "${dir}" is being modified; please try again.`,
  );
}
