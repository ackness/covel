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

  for (const { dir, pkg } of withCode) {
    const entryPath = path.resolve(dir, "code/index.js");
    let stat;
    try {
      stat = lstatSync(entryPath);
    } catch {
      throw new Error(
        `Package "${pkg.info!.id}" has code/ but is missing code/index.js`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(
        `Package "${pkg.info!.id}" code/index.js must be a regular file`,
      );
    }
    const mod = (await import(pathToFileURL(entryPath).href)) as {
      default?: PackageCode;
    };
    if (!mod.default || typeof mod.default !== "object") {
      throw new Error(
        `Package "${pkg.info!.id}" code/index.js must have a default export object`,
      );
    }
    map.set(pkg.info!.id, mod.default);
  }
  return map;
}
