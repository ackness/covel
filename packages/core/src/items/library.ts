/**
 * Builds an immutable Library from LoadedPackages and optional code modules.
 * Re-exports extendLibrary, restrictLibrary and locate.
 */
import {
  type Ability,
  type AbilityCode,
  type Item,
  type Library,
  type LoadedPackage,
  type PackageCode,
  type PackageInfo,
  type Problem,
  type TypeItem,
} from "../types.js";
import { allMisfits } from "../values.js";
import { readFields } from "./fields.js";
import { fieldHint, hintOf, nearest } from "./near.js";
import { createReporter, reportAt, type Report } from "./report.js";
import {
  extendLibrary,
  locate,
  makeLibrary,
  restrictLibrary,
  unresolved,
  type LocatedState,
} from "./resolve.js";
import { ABILITY_NAME, resolveTrigger } from "./trigger-resolve.js";

export {
  extendLibrary,
  locate,
  restrictLibrary,
  unresolved,
  type LocatedState,
};

export interface BuildLibraryOptions {
  /** Loaded code modules when playing, or "unchecked" for static check. */
  readonly code?: ReadonlyMap<string, PackageCode> | "unchecked";
}

export function buildLibrary(
  packages: readonly LoadedPackage[],
  options?: BuildLibraryOptions,
): Library {
  const problems: Problem[] = [];
  const unchecked = options?.code === "unchecked";
  const codeMap =
    options?.code && options.code !== "unchecked" ? options.code : undefined;

  // Also those of packages that stay inactive: their authors need them most.
  for (const pkg of packages) problems.push(...pkg.problems);
  const active = chooseActive(packages, codeMap, unchecked, problems);

  const code = loadCode(active, codeMap, unchecked, problems);
  const items = new Map<string, Item>();
  for (const pkg of active.values())
    for (const item of pkg.items) items.set(item.ref, item);

  const base = {
    packages: [...active.values()].map((p) => p.info!),
    problems,
    items,
    abilities: code.abilities,
    guards: code.guards,
    turnEnds: code.turnEnds,
  };
  const names = makeLibrary(base);
  for (const item of [...items.values()]) {
    if (item.type !== "trigger") continue;
    const resolved = resolveTrigger(item, names, code.uncheckedCode, problems);
    if (resolved) items.set(item.ref, resolved);
    else items.delete(item.ref);
  }
  resolveAbout(items, names, problems);
  matchTypes(items, problems);
  const { packageInfos, start } = resolveStarts(active, names, problems);
  return makeLibrary({ ...base, packages: packageInfos, start });
}

function chooseActive(
  packages: readonly LoadedPackage[],
  codeMap: ReadonlyMap<string, PackageCode> | undefined,
  unchecked: boolean,
  problems: Problem[],
) {
  const usable = packages.filter((pkg) => pkg.info);
  const ids = usable.map((pkg) => pkg.info!.id);
  const active = new Map<string, LoadedPackage>();
  for (const pkg of usable) {
    const info = pkg.info!;
    if (ids.indexOf(info.id) !== ids.lastIndexOf(info.id)) {
      if (usable[ids.indexOf(info.id)] === pkg)
        reportAt(
          problems,
          { package: info.id, source: info.source },
          `duplicate package id "${info.id}"`,
          { field: "id" },
        );
      continue;
    }
    // Playing requires code/ modules so package guards are never silently skipped.
    if (!unchecked && pkg.hasCode && !codeMap?.has(info.id)) {
      reportAt(
        problems,
        { package: info.id, source: { file: "code/index.js" } },
        `package "${info.id}" has code/ that was not provided`,
      );
      continue;
    }
    active.set(info.id, pkg);
  }
  // Synchronized rounds so package order never alters cascading missing needs.
  for (;;) {
    const drop = [...active.values()]
      .map((pkg) => ({
        pkg,
        missing: pkg.info!.needs.filter((n) => !active.has(n)),
      }))
      .filter((x) => x.missing.length);
    if (!drop.length) break;
    for (const { pkg, missing } of drop)
      reportAt(
        problems,
        { package: pkg.info!.id, source: pkg.info!.source },
        `package "${pkg.info!.id}" stays inactive without ${missing.join(", ")}`,
        {
          field: "needs",
          hint:
            missing.length === 1
              ? hintOf(nearest(missing[0]!, ids, 1))
              : undefined,
        },
      );
    for (const { pkg } of drop) active.delete(pkg.info!.id);
  }
  return active;
}

function loadCode(
  active: ReadonlyMap<string, LoadedPackage>,
  codeMap: ReadonlyMap<string, PackageCode> | undefined,
  unchecked: boolean,
  problems: Problem[],
) {
  const abilities = new Map<string, Ability>();
  const guards = new Map<string, NonNullable<PackageCode["guard"]>>();
  const turnEnds = new Map<string, NonNullable<PackageCode["onTurnEnd"]>>();
  const uncheckedCode = new Set<string>();

  for (const pkg of active.values()) {
    const id = pkg.info!.id;
    if (unchecked) {
      if (pkg.hasCode) uncheckedCode.add(id);
      continue;
    }
    const mod = codeMap?.get(id);
    if (!mod) continue;
    const src = { package: id, source: { file: "code/index.js" } };
    if (mod.guard !== undefined) {
      if (typeof mod.guard === "function") guards.set(id, mod.guard);
      else
        reportAt(problems, src, '"guard" must be a function', {
          field: "guard",
        });
    }
    if (mod.onTurnEnd !== undefined) {
      if (typeof mod.onTurnEnd === "function") turnEnds.set(id, mod.onTurnEnd);
      else
        reportAt(problems, src, '"onTurnEnd" must be a function', {
          field: "onTurnEnd",
        });
    }
    for (const [name, def] of Object.entries(mod.abilities ?? {})) {
      const rep = createReporter(problems, { ...src, item: name });
      const ability = readAbility(id, name, def, rep.report);
      if (ability) abilities.set(ability.ref, ability);
    }
  }
  return { abilities, guards, turnEnds, uncheckedCode };
}

/** Package code comes from outside, so nothing about its shape is certain. */
function readAbility(
  pkg: string,
  name: string,
  def: AbilityCode,
  report: Report,
): Ability | undefined {
  if (!ABILITY_NAME.test(name)) return report(`invalid ability name "${name}"`);
  if (typeof def?.description !== "string" || !def.description.trim())
    return report(`ability "${name}" needs a description`, {
      field: "description",
    });
  if (typeof def.run !== "function")
    return report(`ability "${name}" needs a run function`, { field: "run" });
  const input = readFields(def.input ?? {});
  if (!input.ok)
    return report(input.reason, {
      field: input.field ? `input.${input.field}` : "input",
    });
  return {
    ref: `${pkg}#${name}`,
    package: pkg,
    name,
    description: def.description,
    input: input.fields,
    run: def.run,
  };
}

/** An `about` that means nothing is dropped; the item itself stays readable. */
function resolveAbout(
  items: Map<string, Item>,
  names: Library,
  problems: Problem[],
) {
  for (const item of [...items.values()]) {
    if (item.about === undefined) continue;
    const target = names.resolve(item.about, item.package);
    items.set(item.ref, { ...item, about: target.ok ? target.ref : undefined });
    if (target.ok) continue;
    const { reason, hint } = unresolved('"about" target', item.about, target);
    reportAt(problems, itemWho(item), reason, {
      field: "about",
      hint,
      notice: true,
    });
  }
}

const itemWho = (item: Item) => ({
  package: item.package,
  item: item.id,
  source: item.source,
});

/** Marks items that fit a type some active package defines. */
function matchTypes(items: Map<string, Item>, problems: Problem[]) {
  const types = [...items.values()]
    .filter((item): item is TypeItem => item.type === "type")
    .sort((a, b) => (a.ref < b.ref ? -1 : 1));
  for (const item of [...items.values()]) {
    if (item.type !== "other") continue;
    const full = item.typeName.includes("#")
      ? item.typeName
      : `${item.package}#${item.typeName}`;
    const exact = types.find((type) => type.ref === full);
    const found = exact
      ? [exact]
      : types.filter((type) => type.id === item.typeName);
    if (found.length > 1)
      reportAt(
        problems,
        itemWho(item),
        `type "${item.typeName}" is defined by several packages`,
        {
          field: "type",
          notice: true,
          hint: `use a full name: ${found.map((type) => type.ref).join(", ")}`,
        },
      );
    const [type] = found;
    if (!type || found.length > 1) continue;

    const misfits = allMisfits(type.fields, item.data);
    if (!misfits.length) items.set(item.ref, { ...item, definedBy: type.ref });
    for (const { field, reason } of misfits)
      reportAt(
        problems,
        itemWho(item),
        `item "${item.id}" does not fit type "${type.ref}": ${reason}`,
        { field, hint: fieldHint(field, type.fields), notice: true },
      );
  }
}

function resolveStarts(
  active: ReadonlyMap<string, LoadedPackage>,
  library: Library,
  problems: Problem[],
) {
  const packageInfos: PackageInfo[] = [];
  const declared: string[] = [];
  const resolved: string[] = [];
  for (const pkg of active.values()) {
    const info = pkg.info!;
    if (info.start === undefined) {
      packageInfos.push(info);
      continue;
    }
    declared.push(info.id);
    const res = library.resolve(info.start, info.id);
    if (res.ok) {
      resolved.push(res.ref);
      packageInfos.push(info);
    } else {
      reportAt(
        problems,
        { package: info.id, source: info.source },
        `start item "${info.start}" does not exist`,
        { field: "start", hint: hintOf(res.candidates) },
      );
      const { start: _drop, ...withoutStart } = info;
      packageInfos.push(withoutStart);
    }
  }
  let start: string | undefined;
  if (declared.length > 1)
    reportAt(
      problems,
      { source: { file: "package.yaml" } },
      `several active packages define "start": ${[...declared].sort().join(", ")}`,
      { field: "start" },
    );
  else if (declared.length === 1 && resolved.length === 1) start = resolved[0];
  return { packageInfos, start };
}
