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
import { allMisfits, isRecord } from "../values.js";
import { readFields } from "./fields.js";
import { fieldHint, hintOf, nearest } from "./near.js";
import { KERNEL_TYPES } from "./read-item.js";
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
  for (const pkg of packages)
    for (const problem of pkg.problems) problems.push(problem);
  const exported = new Map<string, Exports>();
  const active = chooseActive(packages, problems, (pkg) => {
    if (unchecked || !pkg.hasCode) return undefined;
    const read = readExports(codeMap?.get(pkg.info!.id));
    if (typeof read === "string") return read;
    exported.set(pkg.info!.id, read);
    return undefined;
  });

  const code = loadCode(active, exported, unchecked, problems);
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
  // Names mean the same for every item, also when some of them turn out broken.
  const names = makeLibrary({ ...base, items: new Map(items) });
  for (const item of names.items.values()) {
    if (item.type !== "trigger") continue;
    const resolved = resolveTrigger(item, names, code.uncheckedCode, problems);
    if (resolved) items.set(item.ref, resolved);
    else items.delete(item.ref);
  }
  resolveAbout(items, makeLibrary(base), problems);
  matchTypes(items, problems);
  return makeLibrary({
    ...base,
    ...resolveStarts(active, makeLibrary(base), problems),
  });
}

function chooseActive(
  packages: readonly LoadedPackage[],
  problems: Problem[],
  codeFault: (pkg: LoadedPackage) => string | undefined,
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
    // Without its guard a package would have to accept changes it forbids.
    const fault = codeFault(pkg);
    if (fault) {
      reportAt(
        problems,
        { package: info.id, source: { file: "code/index.js" } },
        `package "${info.id}" stays inactive: ${fault}`,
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

const EXPORTS: readonly string[] = ["abilities", "guard", "onTurnEnd"];

interface Exports {
  readonly guard?: PackageCode["guard"];
  readonly onTurnEnd?: unknown;
  readonly abilities: readonly (readonly [string, unknown])[];
  readonly unknown: readonly string[];
}

/** Reads each export once: what was checked has to be what runs. */
function readExports(module: unknown): Exports | string {
  if (module === undefined) return "its code/ was not provided";
  if (!isRecord(module)) return "code/index.js has no object as default export";
  try {
    const { guard, onTurnEnd, abilities = {} } = module as PackageCode;
    if (guard !== undefined && typeof guard !== "function")
      return '"guard" must be a function';
    if (!isRecord(abilities)) return '"abilities" must be an object';
    return {
      guard,
      onTurnEnd,
      abilities: Object.entries(abilities),
      unknown: Object.keys(module).filter((name) => !EXPORTS.includes(name)),
    };
  } catch {
    return "reading the exports of code/index.js failed";
  }
}

function loadCode(
  active: ReadonlyMap<string, LoadedPackage>,
  exported: ReadonlyMap<string, Exports>,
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
    const own = exported.get(id);
    if (!own) continue;
    const src = { package: id, source: { file: "code/index.js" } };
    for (const name of own.unknown)
      reportAt(problems, src, `unknown export "${name}"`, {
        field: name,
        hint: hintOf(nearest(name, EXPORTS, 1)),
        notice: true,
      });
    if (own.guard) guards.set(id, own.guard);
    if (own.onTurnEnd !== undefined) {
      if (typeof own.onTurnEnd === "function")
        turnEnds.set(
          id,
          own.onTurnEnd as NonNullable<PackageCode["onTurnEnd"]>,
        );
      else
        reportAt(problems, src, '"onTurnEnd" must be a function', {
          field: "onTurnEnd",
        });
    }
    for (const [name, def] of own.abilities) {
      const rep = createReporter(problems, { ...src, item: name });
      try {
        const ability = readAbility(id, name, def, rep.report);
        if (ability) abilities.set(ability.ref, ability);
      } catch {
        rep.report(`reading ability "${name}" failed`);
      }
    }
  }
  return { abilities, guards, turnEnds, uncheckedCode };
}

/** Package code comes from outside, so nothing about its shape is certain. */
function readAbility(
  pkg: string,
  name: string,
  def: unknown,
  report: Report,
): Ability | undefined {
  if (!ABILITY_NAME.test(name)) return report(`invalid ability name "${name}"`);
  const { description, run, input: rawInput } = (def ?? {}) as AbilityCode;
  if (typeof description !== "string" || !description.trim())
    return report(`ability "${name}" needs a description`, {
      field: "description",
    });
  if (typeof run !== "function")
    return report(`ability "${name}" needs a run function`, { field: "run" });
  const input = readFields(rawInput ?? {});
  if (!input.ok)
    return report(input.reason, {
      field: input.field ? `input.${input.field}` : "input",
    });
  return {
    ref: `${pkg}#${name}`,
    package: pkg,
    name,
    description,
    input: input.fields,
    run,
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
  const known = [...KERNEL_TYPES, ...types.flatMap((t) => [t.id, t.ref])];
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
    if (!type) {
      // A type nobody defines is fine, a misspelt one is not what was meant.
      const near = nearest(item.typeName, known, 1);
      if (near.length)
        reportAt(
          problems,
          itemWho(item),
          `no active package defines type "${item.typeName}"`,
          { field: "type", notice: true, hint: hintOf(near) },
        );
      continue;
    }
    if (found.length > 1) continue;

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
  const worlds: { readonly id: string; readonly start: string }[] = [];
  const packages = [...active.values()].map((pkg): PackageInfo => {
    const info = pkg.info!;
    if (info.start === undefined) return info;
    const found = library.resolve(info.start, info.id);
    if (found.ok) {
      worlds.push({ id: info.id, start: found.ref });
      return info;
    }
    reportAt(
      problems,
      { package: info.id, source: info.source },
      `start item "${info.start}" does not exist`,
      { field: "start", hint: hintOf(found.candidates) },
    );
    return { ...info, start: undefined };
  });
  if (worlds.length > 1) {
    const ids = worlds.map((world) => world.id).sort();
    reportAt(
      problems,
      { source: { file: "package.yaml" } },
      `several active packages define "start": ${ids.join(", ")}`,
      { field: "start" },
    );
  }
  const start = worlds.length === 1 ? worlds[0]!.start : undefined;
  return { packages, start };
}
