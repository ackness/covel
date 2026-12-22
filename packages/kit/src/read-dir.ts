/**
 * Reads a package directory into a consistent PackageFiles snapshot, refusing
 * symlinks, files over 1 MB, more than 2000 files, and binary files outside
 * code/ and assets/. Verifies that no file changed during the walk (retrying
 * up to 3 times) so readers never splice files across two package versions.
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

class DirChangedError extends Error {}

const metaOf = (st: {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly size: number;
  readonly mtimeMs: number;
}): FileMeta => ({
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

export function readPackageDir(
  dir: string,
  opts?: ReadPackageDirOptions,
): PackageFiles {
  return readPackageDirStats(dir, opts).files;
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
    const seen = new Map<string, FileMeta>();
    let count = 0;

    try {
      const walkRead = (absDir: string, relDir: string): void => {
        let entries;
        try {
          entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
            a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
          );
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            throw new DirChangedError();
          }
          throw err;
        }
        for (const entry of entries) {
          const full = path.join(absDir, entry.name);
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
          let stat;
          try {
            stat = lstatSync(full);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              throw new DirChangedError();
            }
            throw err;
          }
          if (stat.isSymbolicLink()) {
            throw new Error(`symlink is not allowed: ${rel}`);
          }
          if (entry.name.startsWith(".")) continue;
          if (stat.isDirectory()) {
            walkRead(full, rel);
            continue;
          }
          if (!stat.isFile()) {
            throw new Error(`unsupported file type is not allowed: ${rel}`);
          }
          if (!relDir && IGNORED_ROOT_FILES.has(entry.name.toLowerCase())) {
            continue;
          }

          count += 1;
          if (count > MAX_PACKAGE_FILES) {
            throw new Error(
              `package exceeds the limit of ${MAX_PACKAGE_FILES} files`,
            );
          }
          if (stat.size > MAX_PACKAGE_FILE_BYTES) {
            throw new Error(`file exceeds 1 MB (${stat.size} bytes): ${rel}`);
          }

          const top = rel.split("/", 1)[0]!;
          if (top === "code") {
            seen.set(rel, metaOf(stat));
            files.set(rel, "");
            continue;
          }
          if (top === "assets") {
            seen.set(rel, metaOf(stat));
            continue;
          }

          let fd: number;
          try {
            fd = openSync(full, "r");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              throw new DirChangedError();
            }
            throw err;
          }
          let buf: Buffer;
          let fst: ReturnType<typeof fstatSync>;
          try {
            fst = fstatSync(fd);
            if (!fst.isFile() || fst.dev !== stat.dev || fst.ino !== stat.ino) {
              throw new DirChangedError();
            }
            if (fst.size > MAX_PACKAGE_FILE_BYTES) {
              throw new Error(`file exceeds 1 MB (${fst.size} bytes): ${rel}`);
            }
            buf = readFileSync(fd);
          } finally {
            closeSync(fd);
          }
          if (buf.length !== fst.size) throw new DirChangedError();
          if (buf.includes(0)) {
            throw new Error(`non-text file is not allowed: ${rel}`);
          }
          let text: string;
          try {
            text = UTF8.decode(buf);
          } catch {
            throw new Error(`non-UTF-8 file is not allowed: ${rel}`);
          }
          seen.set(rel, metaOf(fst));
          files.set(rel, text);
        }
      };

      walkRead(root, "");
      opts?.onBeforeVerify?.(attempt);

      // Verify exact file set and every file's (dev, ino, size, mtimeMs) still match.
      const rootAfter = statRoot();
      if (
        rootAfter.dev !== rootBefore.dev ||
        rootAfter.ino !== rootBefore.ino
      ) {
        throw new DirChangedError();
      }
      const after = new Map<string, FileMeta>();
      const walkVerify = (absDir: string, relDir: string): void => {
        let entries;
        try {
          entries = readdirSync(absDir, { withFileTypes: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            throw new DirChangedError();
          }
          throw err;
        }
        for (const entry of entries) {
          const full = path.join(absDir, entry.name);
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
          let stat;
          try {
            stat = lstatSync(full);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              throw new DirChangedError();
            }
            throw err;
          }
          if (stat.isSymbolicLink()) {
            throw new Error(`symlink is not allowed: ${rel}`);
          }
          if (entry.name.startsWith(".")) continue;
          if (stat.isDirectory()) {
            walkVerify(full, rel);
            continue;
          }
          if (!stat.isFile()) {
            throw new Error(`unsupported file type is not allowed: ${rel}`);
          }
          if (!relDir && IGNORED_ROOT_FILES.has(entry.name.toLowerCase())) {
            continue;
          }
          after.set(rel, metaOf(stat));
        }
      };

      walkVerify(root, "");
      if (after.size !== seen.size) throw new DirChangedError();
      for (const [rel, meta] of seen) {
        if (!sameMeta(meta, after.get(rel))) throw new DirChangedError();
      }
      return { files, fileCount: count };
    } catch (err) {
      if (err instanceof DirChangedError) {
        if (attempt < MAX_READ_ATTEMPTS) continue;
        throw new Error(
          `Package directory "${dir}" is being modified; please try again.`,
        );
      }
      throw err;
    }
  }

  throw new Error(
    `Package directory "${dir}" is being modified; please try again.`,
  );
}
