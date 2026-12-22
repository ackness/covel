/**
 * Reads a package directory into PackageFiles, refusing symlinks, files over
 * 1 MB, more than 2000 files, and binary files outside code/ and assets/.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { IDEA_FILE, RECORD_FILE, type PackageFiles } from "@covel/core";

export const MAX_PACKAGE_FILE_BYTES = 1_048_576;
const MAX_FILES = 2_000;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const IGNORED_ROOT_FILES = new Set([
  IDEA_FILE.toLowerCase(),
  RECORD_FILE.toLowerCase(),
]);

export function readPackageDir(dir: string): PackageFiles {
  // Resolve strips trailing slashes so lstatSync does not dereference a symlink.
  const root = path.resolve(dir);
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    throw new Error(`package directory does not exist: ${dir}`);
  }
  if (rootStat.isSymbolicLink())
    throw new Error(`symlinks are not allowed: ${dir}`);
  if (!rootStat.isDirectory()) throw new Error(`not a directory: ${dir}`);

  const files = new Map<string, string>();
  let count = 0;

  const walk = (absDir: string, relDir: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = path.join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink())
        throw new Error(`symlink is not allowed: ${rel}`);
      if (entry.name.startsWith(".")) continue;
      if (stat.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!stat.isFile())
        throw new Error(`unsupported file type is not allowed: ${rel}`);
      if (!relDir && IGNORED_ROOT_FILES.has(entry.name.toLowerCase())) {
        continue;
      }

      count += 1;
      if (count > MAX_FILES)
        throw new Error(`package exceeds the limit of ${MAX_FILES} files`);
      if (stat.size > MAX_PACKAGE_FILE_BYTES)
        throw new Error(`file exceeds 1 MB (${stat.size} bytes): ${rel}`);

      const top = rel.split("/", 1)[0]!;
      // code/ is never read as text; passing its path lets loadPackage set hasCode.
      if (top === "code") {
        files.set(rel, "");
        continue;
      }
      if (top === "assets") continue;

      const buf = readFileSync(full);
      if (buf.includes(0))
        throw new Error(`non-text file is not allowed: ${rel}`);
      let text: string;
      try {
        text = UTF8.decode(buf);
      } catch {
        throw new Error(`non-UTF-8 file is not allowed: ${rel}`);
      }
      files.set(rel, text);
    }
  };

  walk(root, "");
  return files;
}
