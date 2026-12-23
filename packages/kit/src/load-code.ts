/**
 * Loads code/index.js modules for packages that declare code/, after warning
 * clearly that package code runs on this machine with the user's permissions.
 */
import { lstatSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { LoadedPackage, PackageCode } from "@covel/core";

export interface PackageWithDir {
  readonly dir: string;
  readonly pkg: LoadedPackage;
}

export interface LoadCodeOptions {
  readonly allowCode?: boolean;
  /** Interactive prompt callback; omitted in non-interactive mode. */
  readonly confirm?: (prompt: string) => Promise<boolean>;
  /** When set (e.g. `covel play`), broken plugin code files are skipped instead of throwing. */
  readonly onPackageError?: (entry: PackageWithDir, error: string) => void;
}

export function codePackageNotice(items: readonly PackageWithDir[]): string {
  const list = items
    .map((e) => `  - ${e.pkg.info!.id} (${path.join(e.dir, "code/index.js")})`)
    .join("\n");
  return [
    "The following package(s) contain JavaScript code that will run on this machine with your permissions:",
    list,
  ].join("\n");
}

/** Static check that a package declaring `code/` has a regular file at `code/index.js` (never imports it). */
export function codeEntryError(dir: string, id: string): string | undefined {
  const entryPath = path.resolve(dir, "code/index.js");
  let stat;
  try {
    stat = lstatSync(entryPath);
  } catch {
    return `Package "${id}" has code/ but is missing code/index.js`;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return `Package "${id}" code/index.js must be a regular file`;
  }
  return undefined;
}

async function loadOneCodeFile(
  dir: string,
  id: string,
): Promise<
  | { readonly ok: true; readonly code: PackageCode }
  | { readonly ok: false; readonly error: string }
> {
  const entryErr = codeEntryError(dir, id);
  if (entryErr) return { ok: false, error: entryErr };
  const entryPath = path.resolve(dir, "code/index.js");
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(entryPath).href)) as Record<
      string,
      unknown
    >;
  } catch (err) {
    return {
      ok: false,
      error: `Package "${id}" failed to load code/index.js: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, code: { ...mod } };
}

/** Loads in-memory JavaScript source as an ESM module without writing a temp file. */
export async function loadCodeSource(
  id: string,
  source: string,
): Promise<
  | { readonly ok: true; readonly code: PackageCode }
  | { readonly ok: false; readonly error: string }
> {
  const url = `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
  try {
    const mod = (await import(url)) as Record<string, unknown>;
    return { ok: true, code: { ...mod } };
  } catch (err) {
    return {
      ok: false,
      error: `Package "${id}" failed to load code/index.js: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function loadPackageCode(
  entries: readonly PackageWithDir[],
  options: LoadCodeOptions = {},
): Promise<Map<string, PackageCode>> {
  const withCode = entries.filter((e) => e.pkg.hasCode && e.pkg.info);
  const map = new Map<string, PackageCode>();
  if (withCode.length === 0) return map;

  if (!options.allowCode) {
    const notice = codePackageNotice(withCode);
    if (!options.confirm) {
      throw new Error(`${notice}\nPass --allow-code to run package code.`);
    }
    const ok = await options.confirm(`${notice}\nRun this code? [y/N] `);
    if (!ok) throw new Error("Aborted: package code was not allowed.");
  }

  for (const entry of withCode) {
    const id = entry.pkg.info!.id;
    const loaded = await loadOneCodeFile(entry.dir, id);
    if (loaded.ok) {
      map.set(id, loaded.code);
    } else if (options.onPackageError && entry.pkg.info!.kind !== "world") {
      options.onPackageError(entry, loaded.error);
    } else {
      throw new Error(loaded.error);
    }
  }
  return map;
}
