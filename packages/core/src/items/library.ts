/**
 * Builds an immutable Library from LoadedPackages and optional code modules.
 * Re-exports extendLibrary, restrictLibrary and locate.
 */
import { parseRef } from "../refs.js";
import {
  PLAYER,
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
  resolveHolder,
  resolvePlace,
  restrictLibrary,
  unresolved,
  type LocatedState,
  type ResolvedRef,
} from "./resolve.js";
import { stuckTriggers } from "./stuck.js";
import { resolveTrigger, type TriggerScope } from "./trigger-resolve.js";

const ABILITY_NAME = /^[a-z][a-zA-Z0-9_-]{0,40}$/;

export {
  extendLibrary,
  locate,
  resolveHolder,
  resolvePlace,
  restrictLibrary,
  unresolved,
  type LocatedState,
  type ResolvedRef,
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
    if (pkg.info!.kind === "world") return undefined;
    if (unchecked || !pkg.hasCode) return undefined;
    const read = readExports(codeMap?.get(pkg.info!.id));
    if (typeof read === "string") return read;
    exported.set(pkg.info!.id, read);
    return undefined;
  });

  const code = loadCode(active, exported, unchecked, problems);
  const items = new Map<string, Item>();
  for (const pkg of active.values()) {
    for (const item of pkg.items) {
      if (
        pkg.info!.kind === "world" &&
        (item.type === "type" || item.type === "view")
      ) {
        reportAt(
          problems,
          itemWho(item),
          `a world package cannot define a "${item.type}" item`,
          { field: "type" },
        );
        continue;
      }
      items.set(item.ref, item);
    }
  }

  const base = {
    packages: [...active.values()].map((p) => p.info!),
    problems,
    items,
    abilities: code.abilities,
    guards: code.guards,
    turnEnds: code.turnEnds,
  };
  resolvePlacesAndThings(
    items,
    makeLibrary({ ...base, items: new Map(items) }),
    problems,
  );
  // Names mean the same for every trigger, also when some of them turn out broken.
  // Compute each package's trigger lookup scope once rather than per trigger.
  const names = makeLibrary({ ...base, items: new Map(items) });
  const pkgById = new Map(base.packages.map((p) => [p.id, p]));
  const triggerScopeByPkg = new Map<string, TriggerScope>();
  const triggerScopeFor = (pkg: string): TriggerScope => {
    let scope = triggerScopeByPkg.get(pkg);
    if (!scope) {
      const info = pkgById.get(pkg);
      const kind = info?.kind ?? "plugin";
      const needs = new Set(kind === "plugin" ? (info?.needs ?? []) : []);
      scope = {
        from: pkg,
        kind,
        needs,
        library: filterLibrary(
          names,
          (i) => i.package === pkg || (needs.has(i.package) && !i.secret),
        ),
      };
      triggerScopeByPkg.set(pkg, scope);
    }
    return scope;
  };
  for (const item of names.items.values()) {
    if (item.type !== "trigger") continue;
    const resolved = resolveTrigger(
      item,
      triggerScopeFor(item.package),
      problems,
    );
    if (resolved) items.set(item.ref, resolved);
    else items.delete(item.ref);
  }
  for (const { trigger, states } of stuckTriggers(
    items,
    (pkg) => active.get(pkg)?.hasCode ?? false,
  ))
    reportAt(
      problems,
      itemWho(trigger),
      `"when" can never hold: nothing ever gives ${states.map((s) => `"${s}"`).join(" or ")} such a value`,
      {
        field: "when",
        hint: 'it is locked with "by: owner", so a trigger of its package has to set it',
        notice: true,
      },
    );
  resolveAbout(items, makeLibrary(base), problems);
  matchTypes(items, problems);
  return makeLibrary({
    ...base,
    ...resolveStarts(active, makeLibrary(base), problems),
  });
}

/** Lightweight scoped lookup view for build-time resolution and hints. */
function filterLibrary(
  library: Library,
  keepItem: (item: Item) => boolean,
): Library {
  const items = new Map<string, Item>();
  for (const [ref, item] of library.items) {
    if (keepItem(item)) items.set(ref, item);
  }
  return makeLibrary({ ...library, items });
}

function makeVisibleCache(library: Library): (pkg: string) => Library {
  const byPkg = new Map<string, Library>();
  return (pkg: string) => {
    let lib = byPkg.get(pkg);
    if (!lib) {
      lib = filterLibrary(library, (i) => !i.secret || i.package === pkg);
      byPkg.set(pkg, lib);
    }
    return lib;
  };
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

  for (const pkg of active.values()) {
    const id = pkg.info!.id;
    if (pkg.info!.kind === "world") {
      if (pkg.hasCode)
        reportAt(
          problems,
          { package: id, source: { file: "code/index.js" } },
          'a world package cannot contain "code/"',
        );
      continue;
    }
    if (unchecked) continue;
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
  return { abilities, guards, turnEnds };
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

/** Resolves character `at` (notice on miss) and thing `stock` (error drops item). */
function resolvePlacesAndThings(
  items: Map<string, Item>,
  names: Library,
  problems: Problem[],
) {
  const visibleFor = makeVisibleCache(names);

  for (const item of [...items.values()]) {
    if (item.type !== "character" || item.at === undefined) continue;
    const res = resolvePlace(visibleFor(item.package), item.at, {
      from: item.package,
    });
    if (res.ok) {
      items.set(item.ref, { ...item, at: res.ref });
    } else {
      items.set(item.ref, { ...item, at: undefined });
      reportAt(problems, itemWho(item), res.reason, {
        field: "at",
        hint: res.hint,
        notice: true,
      });
    }
  }

  for (const item of [...items.values()]) {
    if (item.type !== "thing") continue;
    const visible = visibleFor(item.package);
    const resolvedEntries: [string, number][] = [];
    const seenResolved = new Set<string>();
    let failed = false;
    for (const [rawHolder, count] of Object.entries(item.stock)) {
      const res = resolveHolder(visible, rawHolder, { from: item.package });
      if (!res.ok) {
        reportAt(problems, itemWho(item), res.reason, {
          field: `stock.${rawHolder}`,
          hint: res.hint,
        });
        failed = true;
        continue;
      }
      if (seenResolved.has(res.ref)) {
        reportAt(
          problems,
          itemWho(item),
          `duplicate holder "${res.ref}" in "stock"`,
          { field: `stock.${rawHolder}` },
        );
        failed = true;
        continue;
      }
      seenResolved.add(res.ref);
      resolvedEntries.push([res.ref, count]);
    }
    if (failed) {
      items.delete(item.ref);
    } else {
      const resolvedStock = Object.fromEntries(resolvedEntries);
      const startsWithPlayer = Object.hasOwn(resolvedStock, PLAYER);
      const secret = item.secret && !startsWithPlayer;
      if (item.secret && startsWithPlayer) {
        reportAt(
          problems,
          itemWho(item),
          `secret thing "${item.id}" starts with player, so it will not be secret`,
          { field: "secret", notice: true },
        );
      }
      items.set(item.ref, { ...item, secret, stock: resolvedStock });
    }
  }
}

/** An `about` that means nothing is dropped; the item itself stays readable. */
function resolveAbout(
  items: Map<string, Item>,
  names: Library,
  problems: Problem[],
) {
  const visibleFor = makeVisibleCache(names);
  for (const item of [...items.values()]) {
    if (item.about === undefined) continue;
    const target = visibleFor(item.package).resolve(item.about, item.package);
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
  const activeWorlds: string[] = [];
  const resolvedStarts: string[] = [];
  const packages = [...active.values()].map((pkg): PackageInfo => {
    const info = pkg.info!;
    if (info.kind !== "world") return info;
    activeWorlds.push(info.id);
    if (info.start === undefined) return info;
    const p = parseRef(info.start);
    if (p?.package && p.package !== info.id) {
      reportAt(
        problems,
        { package: info.id, source: info.source },
        `world "start" must be an item of "${info.id}", not "${p.package}"`,
        { field: "start" },
      );
      return { ...info, start: undefined };
    }
    const ownLib = filterLibrary(library, (i) => i.package === info.id);
    const found = ownLib.resolve(info.start, info.id);
    if (found.ok) {
      resolvedStarts.push(found.ref);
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
  if (activeWorlds.length > 1) {
    const ids = [...activeWorlds].sort();
    reportAt(
      problems,
      { source: { file: "package.yaml" } },
      `several active worlds: ${ids.join(", ")}`,
      { field: "kind" },
    );
  }
  const start =
    activeWorlds.length === 1 && resolvedStarts.length === 1
      ? resolvedStarts[0]!
      : undefined;
  return { packages, start };
}
