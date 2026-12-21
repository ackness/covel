import { isRecord } from "../../lib/is-record.js";
import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { readStructuredFile } from "../structured-file.js";
import { resolveContainedPath } from "../safe-path.js";

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readWorldManifest(worldRoot: string) {
  const file = await resolveContainedPath(worldRoot, "world.yaml", {
    rejectSymlinks: true,
  });
  if (!file) throw new Error("Missing world.yaml");
  const raw = await readStructuredFile(file, "yaml");
  if (!isRecord(raw)) throw new Error("Invalid world.yaml");
  return {
    id: typeof raw.id === "string" ? raw.id : path.basename(worldRoot),
    defaultLocale:
      typeof raw.defaultLocale === "string" ? raw.defaultLocale : undefined,
  };
}
export async function resolveWorldRoot(
  worldId: string,
  worldsDirs: readonly string[],
): Promise<string | null> {
  for (const worldsDir of [...worldsDirs].reverse()) {
    const matches = await findWorldPackageRoots(worldId, worldsDir);
    if (matches.length > 1) {
      throw new Error(
        `Multiple world packages declare id "${worldId}" in one root`,
      );
    }
    if (matches.length === 1) return matches[0]!;
  }
  return null;
}

/** Locate immediate packages by manifest identity, excluding symlinked packages/manifests. */
export async function findWorldPackageRoots(
  worldId: string,
  worldsDir: string,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(worldsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const worldDir = path.join(worldsDir, entry.name);
    const manifestPath = await resolveContainedPath(worldDir, "world.yaml", {
      rejectSymlinks: true,
    });
    if (!manifestPath) continue;
    try {
      const manifest = await readWorldManifest(path.dirname(manifestPath));
      if ((manifest.id ?? entry.name) === worldId)
        matches.push(path.dirname(manifestPath));
    } catch (error) {
      // One malformed neighboring package must not disable healthy worlds.
      console.warn(
        `[world-data] Cannot read world manifest in ${entry.name}:`,
        error,
      );
    }
  }
  return matches;
}
