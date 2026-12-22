/**
 * Builds an immutable Library from LoadedPackages and optional code modules.
 * Re-exports extendLibrary, restrictLibrary and locate.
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
  type TypeItem,
} from "../types.js";
import { misfitFields } from "../values.js";
import { readFields } from "./fields.js";
import { hintOf, nearest } from "./near.js";
import { reportAt } from "./report.js";
import {
  extendLibrary,
  locate,
  makeLibrary,
  restrictLibrary,
  splitUnresolved,
  type LocatedState,
} from "./resolve.js";
import { ABILITY_NAME, resolveTrigger } from "./trigger-resolve.js";

export { extendLibrary, locate, restrictLibrary, type LocatedState };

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

  const active = chooseActive(packages, codeMap, unchecked, problems);
  for (const pkg of active.values()) problems.push(...pkg.problems);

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
  const preLib = makeLibrary(base);
  for (const item of [...items.values()]) {
    if (item.type !== "trigger") continue;
    const resolved = resolveTrigger(item, preLib, code.uncheckedCode, problems);
    if (resolved) items.set(item.ref, resolved);
    else items.delete(item.ref);
  }

  const lib = makeLibrary(base);
  for (const item of [...items.values()]) {
    if (item.about === undefined) continue;
    const res = lib.resolve(
      item.about,
      item.package === SESSION ? undefined : item.package,
    );
    if (res.ok) {
      if (res.ref !== item.about)
        items.set(item.ref, { ...item, about: res.ref });
      continue;
    }
    const [msg, hint] = splitUnresolved('"about" target', item.about, res);
    reportAt(
      problems,
      { package: item.package, item: item.id, source: item.source },
      msg,
      { field: "about", hint, notice: true },
    );
    const { about: _drop, ...rest } = item;
    items.set(item.ref, rest);
  }

  matchTypes(items, problems);
  const { packageInfos, start } = resolveStarts(active, lib, problems);
  return makeLibrary({ ...base, packages: packageInfos, start });
}

function chooseActive(
  packages: readonly LoadedPackage[],
  codeMap: ReadonlyMap<string, PackageCode> | undefined,
  unchecked: boolean,
  problems: Problem[],
) {
  const counts = new Map<string, number>();
  const usable = packages.filter((p) =>
    p.info
      ? (counts.set(p.info.id, (counts.get(p.info.id) ?? 0) + 1), true)
      : (problems.push(...p.problems), false),
  );
  const dup = new Set<string>();
  const active = new Map<string, LoadedPackage>();
  for (const pkg of usable) {
    const info = pkg.info!;
    if ((counts.get(info.id) ?? 0) > 1) {
      if (!dup.has(info.id)) {
        dup.add(info.id);
        reportAt(
          problems,
          { package: info.id, source: info.source },
          `duplicate package id "${info.id}"`,
          { field: "id" },
        );
      }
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
    const ids = [...active.keys()];
    for (const { pkg, missing } of drop)
      reportAt(
        problems,
        { package: pkg.info!.id, source: pkg.info!.source },
        `package "${pkg.info!.id}" needs missing: ${missing.join(", ")}`,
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
      const who = { ...src, item: name };
      if (!ABILITY_NAME.test(name))
        reportAt(problems, who, `invalid ability name "${name}"`);
      else if (typeof def?.description !== "string" || !def.description.trim())
        reportAt(problems, who, `ability "${name}" needs a description`, {
          field: "description",
        });
      else if (typeof def.run !== "function")
        reportAt(problems, who, `ability "${name}" needs a run function`, {
          field: "run",
        });
      else {
        const parsed =
          def.input !== undefined
            ? readFields(def.input)
            : { ok: true as const, fields: {} };
        if (!parsed.ok)
          reportAt(problems, who, parsed.reason, {
            field: parsed.field ? `input.${parsed.field}` : "input",
          });
        else
          abilities.set(`${id}#${name}`, {
            ref: `${id}#${name}`,
            package: id,
            name,
            description: def.description,
            input: parsed.fields,
            run: def.run,
          });
      }
    }
  }
  return { abilities, guards, turnEnds, uncheckedCode };
}

function matchTypes(items: Map<string, Item>, problems: Problem[]) {
  const types = [...items.values()].filter(
    (i): i is TypeItem => i.type === "type",
  );
  const byRef = new Map(types.map((t) => [t.ref, t]));
  for (const item of [...items.values()]) {
    if (item.type !== "other") continue;
    const who = { package: item.package, item: item.id, source: item.source };
    let def = item.typeName.includes("#")
      ? byRef.get(item.typeName)
      : byRef.get(`${item.package}#${item.typeName}`);
    if (!def && !item.typeName.includes("#")) {
      const hits = types
        .filter((t) => t.id === item.typeName)
        .sort((a, b) => (a.ref < b.ref ? -1 : 1));
      if (hits.length > 1) {
        reportAt(
          problems,
          who,
          `type "${item.typeName}" is defined by several packages`,
          {
            field: "type",
            notice: true,
            hint: `use a full name: ${hits.map((h) => h.ref).join(", ")}`,
          },
        );
        continue;
      }
      def = hits[0];
    }
    if (!def) continue;
    const reason = misfitFields(def.fields, item.data);
    if (!reason) {
      items.set(item.ref, { ...item, definedBy: def.ref });
      continue;
    }
    const field = /field "([^"]+)"/.exec(reason)?.[1];
    const hint =
      field && !Object.hasOwn(def.fields, field)
        ? hintOf(nearest(field, Object.keys(def.fields), 1))
        : undefined;
    reportAt(
      problems,
      who,
      `item "${item.id}" does not fit type "${def.ref}": ${reason}`,
      { field, hint, notice: true },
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
