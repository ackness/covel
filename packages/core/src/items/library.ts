/**
 * Combines LoadedPackages, optional PackageCode (or "unchecked") and in-play
 * created items into an immutable Library. Deterministic and independent of
 * package order (apart from list order).
 */
import {
  SESSION,
  type Ability,
  type Item,
  type Library,
  type LoadedPackage,
  type PackageCode,
  type PackageInfo,
  type Problem,
  type Resolution,
} from "../types.js";
import {
  copyLines,
  loadPackageCode,
  matchCustomTypes,
  resolveInMap,
} from "./library-parts.js";
import { didYouMean, formatDidYouMean } from "./near.js";
import { resolveTrigger } from "./trigger-resolve.js";
import { fieldLine } from "./yaml-doc.js";

export interface BuildLibraryOptions {
  /** A Map of loaded code when playing, or "unchecked" for static check. */
  readonly code?: ReadonlyMap<string, PackageCode> | "unchecked";
  readonly created?: readonly Item[];
}

export function buildLibrary(
  packages: readonly LoadedPackage[],
  options?: BuildLibraryOptions,
): Library {
  const problems: Problem[] = [];
  const unchecked = options?.code === "unchecked";
  const codeMap =
    options?.code !== undefined && options.code !== "unchecked"
      ? options.code
      : undefined;

  const active = selectActivePackages(packages, codeMap, unchecked, problems);
  for (const pkg of active.values()) problems.push(...pkg.problems);

  const abilities = new Map<string, Ability>();
  const guards = new Map<string, NonNullable<PackageCode["guard"]>>();
  const turnEnds = new Map<string, NonNullable<PackageCode["onTurnEnd"]>>();
  const uncheckedCodePackages = new Set<string>();

  for (const pkg of active.values()) {
    const info = pkg.info!;
    if (unchecked) {
      if (pkg.hasCode) uncheckedCodePackages.add(info.id);
      continue;
    }
    const pkgCode = codeMap?.get(info.id);
    if (pkgCode) {
      loadPackageCode(info.id, pkgCode, abilities, guards, turnEnds, problems);
    }
  }

  const items = new Map<string, Item>();
  for (const pkg of active.values()) {
    for (const item of pkg.items) items.set(item.ref, item);
  }
  for (const created of options?.created ?? []) {
    if (!items.has(created.ref)) items.set(created.ref, created);
  }

  const resolve = (name: string, from?: string): Resolution =>
    resolveInMap(items, name, from);
  const resolveAbility = (name: string, from?: string): Resolution =>
    resolveInMap(abilities, name, from);

  resolveAboutPass(items, resolve, problems);

  let droppedTrigger = false;
  for (const item of [...items.values()]) {
    if (item.type !== "trigger") continue;
    const res = resolveTrigger(item, {
      items,
      abilities,
      uncheckedCodePackages,
      resolve,
      resolveAbility,
    });
    if (!res.ok) {
      problems.push(...res.problems);
      items.delete(item.ref);
      droppedTrigger = true;
    } else {
      copyLines(item, res.item);
      items.set(item.ref, res.item);
    }
  }
  if (droppedTrigger) resolveAboutPass(items, resolve, problems);

  matchCustomTypes(items, problems);

  const { packageInfos, start } = resolveStarts(active, resolve, problems);

  const aboutIndex = new Map<string, Item[]>();
  for (const item of items.values()) {
    if (item.about === undefined) continue;
    const list = aboutIndex.get(item.about);
    if (list) list.push(item);
    else aboutIndex.set(item.about, [item]);
  }

  return {
    packages: packageInfos,
    problems,
    ...(start !== undefined ? { start } : {}),
    items,
    abilities,
    guards,
    turnEnds,
    resolve,
    resolveAbility,
    about: (ref) => aboutIndex.get(ref) ?? [],
  };
}

function selectActivePackages(
  packages: readonly LoadedPackage[],
  codeMap: ReadonlyMap<string, PackageCode> | undefined,
  unchecked: boolean,
  problems: Problem[],
): Map<string, LoadedPackage> {
  const counts = new Map<string, number>();
  const usable: LoadedPackage[] = [];

  for (const pkg of packages) {
    if (!pkg.info) {
      problems.push(...pkg.problems);
      continue;
    }
    counts.set(pkg.info.id, (counts.get(pkg.info.id) ?? 0) + 1);
    usable.push(pkg);
  }

  const reportedDuplicates = new Set<string>();
  const active = new Map<string, LoadedPackage>();
  for (const pkg of usable) {
    const id = pkg.info!.id;
    if ((counts.get(id) ?? 0) > 1) {
      if (!reportedDuplicates.has(id)) {
        reportedDuplicates.add(id);
        problems.push({
          level: "error",
          code: "duplicate-package",
          package: id,
          file: "package.yaml",
          field: "id",
          message: `duplicate package id "${id}"`,
        });
      }
      continue;
    }
    // When playing, a package with code/ but no loaded module cannot run its guards.
    if (!unchecked && pkg.hasCode && !codeMap?.has(id)) {
      problems.push({
        level: "error",
        code: "missing-code",
        package: id,
        file: "code/index.js",
        message: `package "${id}" has code/ that was not provided`,
      });
      continue;
    }
    active.set(id, pkg);
  }

  // Cascading `needs` check in synchronized rounds so package order never changes results.
  for (;;) {
    const toDrop: { pkg: LoadedPackage; missing: string[] }[] = [];
    for (const pkg of active.values()) {
      const missing = pkg.info!.needs.filter((need) => !active.has(need));
      if (missing.length > 0) toDrop.push({ pkg, missing });
    }
    if (toDrop.length === 0) break;

    const activeIds = [...active.keys()];
    for (const { pkg, missing } of toDrop) {
      const info = pkg.info!;
      const hint =
        missing.length === 1 ? didYouMean(missing[0]!, activeIds) : undefined;
      problems.push({
        level: "error",
        code: "missing-need",
        package: info.id,
        file: "package.yaml",
        line: fieldLine(info, "needs", 1),
        field: "needs",
        message: `package "${info.id}" needs missing package${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`,
        ...(hint ? { hint } : {}),
      });
    }
    for (const { pkg } of toDrop) active.delete(pkg.info!.id);
  }

  return active;
}

function resolveAboutPass(
  items: Map<string, Item>,
  resolve: (name: string, from?: string) => Resolution,
  problems: Problem[],
): void {
  for (;;) {
    let dropped = false;
    for (const item of [...items.values()]) {
      if (item.about === undefined) continue;
      const from = item.package === SESSION ? undefined : item.package;
      const res = resolve(item.about, from);
      if (!res.ok) {
        const hint =
          res.reason === "ambiguous"
            ? `use a full name: ${res.candidates.join(", ")}`
            : formatDidYouMean(res.candidates);
        const line = fieldLine(item, "about", item.source?.line);
        problems.push({
          level: "error",
          code: res.reason === "ambiguous" ? "ambiguous-ref" : "unknown-ref",
          package: item.package,
          ...(item.source?.file ? { file: item.source.file } : {}),
          ...(line !== undefined ? { line } : {}),
          item: item.id,
          field: "about",
          message:
            res.reason === "ambiguous"
              ? `"about" target "${item.about}" is ambiguous`
              : `unknown "about" target "${item.about}"`,
          ...(hint ? { hint } : {}),
        });
        items.delete(item.ref);
        dropped = true;
      } else if (res.ref !== item.about) {
        const updated: Item = { ...item, about: res.ref };
        copyLines(item, updated);
        items.set(item.ref, updated);
      }
    }
    if (!dropped) break;
  }
}

function resolveStarts(
  active: ReadonlyMap<string, LoadedPackage>,
  resolve: (name: string, from?: string) => Resolution,
  problems: Problem[],
): { readonly packageInfos: PackageInfo[]; readonly start?: string } {
  const packageInfos: PackageInfo[] = [];
  const declaredStarts: string[] = [];
  const resolvedStarts: string[] = [];

  for (const pkg of active.values()) {
    const info = pkg.info!;
    if (info.start === undefined) {
      packageInfos.push(info);
      continue;
    }
    declaredStarts.push(info.id);
    const res = resolve(info.start, info.id);
    if (!res.ok) {
      const hint =
        res.reason === "ambiguous"
          ? `use a full name: ${res.candidates.join(", ")}`
          : formatDidYouMean(res.candidates);
      problems.push({
        level: "error",
        code: "missing-start",
        package: info.id,
        file: "package.yaml",
        line: fieldLine(info, "start", 1),
        field: "start",
        message:
          res.reason === "ambiguous"
            ? `start item "${info.start}" is ambiguous`
            : `start item "${info.start}" does not exist`,
        ...(hint ? { hint } : {}),
      });
      const { start: _dropped, ...withoutStart } = info;
      packageInfos.push(withoutStart);
    } else {
      resolvedStarts.push(res.ref);
      packageInfos.push(info);
    }
  }

  let start: string | undefined;
  if (declaredStarts.length > 1) {
    const sorted = [...declaredStarts].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    problems.push({
      level: "error",
      code: "multiple-starts",
      file: "package.yaml",
      field: "start",
      message: `several active packages define "start": ${sorted.join(", ")}`,
    });
  } else if (declaredStarts.length === 1 && resolvedStarts.length === 1) {
    start = resolvedStarts[0];
  }

  return { packageInfos, ...(start !== undefined ? { start } : {}) };
}
