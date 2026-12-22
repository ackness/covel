/**
 * Builds an immutable Library from LoadedPackages and optional code modules.
 * Re-exports extendLibrary, restrictLibrary and locate.
 */
import { parseRef } from "../refs.js";
import {
  PLAYER,
  type Ability,
  type AbilityCode,
  type BuiltLibrary,
  type Effect,
  type Item,
  type Library,
  type LoadedPackage,
  type LockEffectEntry,
  type OtherItem,
  type PackageCode,
  type PackageInfo,
  type Problem,
  type TypeItem,
  type ViewItem,
} from "../types.js";
import { allMisfits, isRecord } from "../values.js";
import { readFields } from "./fields.js";
import { fieldHint, hintOf, nearest } from "./near.js";
import { KERNEL_TYPES } from "./read-item.js";
import { createReporter, reportAt, subReport, type Report } from "./report.js";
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
import {
  effectSentenceInItem,
  LOCK_FILE,
  normalizeSentence,
  ruleCounterRefs,
} from "./rule-read.js";
import { stuckTriggers } from "./stuck.js";
import { readEffectBody } from "./trigger-read.js";
import {
  resolveAction,
  resolveCond,
  resolveTrigger,
  type TriggerScope,
} from "./trigger-resolve.js";
import { findType, formatScopedTypeError } from "./type-lookup.js";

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
): BuiltLibrary {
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

  return assemble(
    active,
    loadCode(active, exported, unchecked, problems),
    problems,
  );
}

function assemble(
  active: ReadonlyMap<string, LoadedPackage>,
  code: ReturnType<typeof loadCode>,
  problems: Problem[],
): BuiltLibrary {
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
    abilities: new Map(
      [...code.abilities].filter(([, a]) => active.has(a.package)),
    ),
    guards: new Map([...code.guards].filter(([id]) => active.has(id))),
    turnEnds: new Map([...code.turnEnds].filter(([id]) => active.has(id))),
  };
  resolvePlacesAndThings(
    items,
    makeLibrary({ ...base, items: new Map(items) }),
    problems,
  );
  const types = [...items.values()]
    .filter((item): item is TypeItem => item.type === "type")
    .sort((a, b) => (a.ref < b.ref ? -1 : 1));
  matchTypes(items, types, problems);
  reportSuggestedUndefinedTypes(active, items, types, problems);
  const pkgById = new Map(base.packages.map((p) => [p.id, p]));
  resolveViews(items, types, pkgById, problems);

  // Names mean the same for every trigger and effect, also when some turn out broken.
  // Compute each package's trigger lookup scope once rather than per trigger.
  const names = makeLibrary({ ...base, items: new Map(items) });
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
      types,
      problems,
    );
    if (resolved) items.set(item.ref, resolved);
    else items.delete(item.ref);
  }
  reportUnusedEffectFields(items, types, problems);
  resolveEffects(active, items, triggerScopeFor, problems);
  for (const stuck of stuckTriggers(
    items,
    (pkg) => active.get(pkg)?.hasCode ?? false,
  )) {
    const namesText = stuck.states.map((s) => `"${s}"`).join(" or ");
    if (stuck.kind === "trigger") {
      reportAt(
        problems,
        itemWho(stuck.trigger),
        `"when" can never hold: nothing ever gives ${namesText} such a value`,
        {
          field: "when",
          hint: 'it is locked with "by: owner", so a trigger of its package has to set it',
          notice: true,
        },
      );
    } else {
      reportAt(
        problems,
        itemWho(stuck.item),
        `"when" of effect "${stuck.field}" can never hold: nothing ever gives ${namesText} such a value`,
        {
          field: stuck.field,
          hint: 'it is locked with "by: owner", so a trigger or effect of its package has to set it',
          notice: true,
        },
      );
    }
  }
  resolveAbout(items, makeLibrary(base), problems);
  return {
    ...makeLibrary({
      ...base,
      ...resolveStarts(active, makeLibrary(base), problems),
    }),
    only: (ids) => {
      const fresh: Problem[] = [];
      const wanted = [...active.values()].filter((p) => ids.has(p.info!.id));
      // The code stays as it was read: what was checked has to be what runs.
      return assemble(
        chooseActive(wanted, fresh, () => undefined),
        code,
        fresh,
      );
    },
  };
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
function matchTypes(
  items: Map<string, Item>,
  types: readonly TypeItem[],
  problems: Problem[],
) {
  for (const item of [...items.values()]) {
    if (item.type !== "other") continue;
    const found = findType(types, item.typeName, item.package, {
      extraKnown: KERNEL_TYPES,
    });
    if (!found.ok) {
      if (found.kind === "ambiguous") {
        reportAt(
          problems,
          itemWho(item),
          `type "${item.typeName}" is defined by several packages`,
          {
            field: "type",
            notice: true,
            hint: `use a full name: ${found.candidates.map((type) => type.ref).join(", ")}`,
          },
        );
      } else if (found.kind === "unknown" && found.near.length > 0) {
        // A type nobody defines is fine, a misspelt one is not what was meant.
        reportAt(
          problems,
          itemWho(item),
          `no active package defines type "${item.typeName}"`,
          { field: "type", notice: true, hint: hintOf(found.near) },
        );
      }
      continue;
    }

    const { type } = found;
    const misfits = allMisfits(type.fields, item.data);
    if (!misfits.length) items.set(item.ref, { ...item, definedBy: type.ref });
    for (const { field, reason, hint } of misfits)
      reportAt(
        problems,
        itemWho(item),
        `item "${item.id}" does not fit type "${type.ref}": ${reason}`,
        { field, hint: hint ?? fieldHint(field, type.fields), notice: true },
      );
  }
}

/** Resolves each view's `list` type and checks its `show` and `button.apply` fields. */
function resolveViews(
  items: Map<string, Item>,
  types: readonly TypeItem[],
  pkgById: ReadonlyMap<string, PackageInfo>,
  problems: Problem[],
) {
  for (const item of [...items.values()]) {
    if (item.type !== "view") continue;
    const view: ViewItem = item;
    const rep = createReporter(problems, itemWho(view));
    const info = pkgById.get(view.package);
    const allowed = new Set([view.package, ...(info?.needs ?? [])]);
    const found = findType(types, view.list, view.package, {
      allowedPackages: allowed,
    });
    if (!found.ok) {
      const { message, hint } = formatScopedTypeError(view.list, found);
      rep.report(message, { field: "list", hint });
      items.delete(view.ref);
      continue;
    }
    const { type } = found;
    const validShow = ["name", "text", ...Object.keys(type.fields)];
    for (const field of view.show) {
      if (
        field !== "name" &&
        field !== "text" &&
        !Object.hasOwn(type.fields, field)
      ) {
        rep.report(`type "${type.ref}" has no field "${field}"`, {
          field: "show",
          hint: hintOf(nearest(field, validShow, 1)),
        });
      }
    }
    if (view.button) {
      const btnField = Object.hasOwn(type.fields, view.button.apply)
        ? type.fields[view.button.apply]
        : undefined;
      if (!btnField) {
        rep.report(`type "${type.ref}" has no field "${view.button.apply}"`, {
          field: "button.apply",
          hint: fieldHint(view.button.apply, type.fields),
        });
      } else if (btnField.means !== "effect") {
        rep.report(
          `field "${view.button.apply}" of type "${type.ref}" is not an "effect" field`,
          { field: "button.apply" },
        );
      }
    }
    if (rep.failed()) items.delete(view.ref);
    else items.set(view.ref, { ...view, list: type.ref });
  }
}

/** Matches lock `effects` against items that fit a type, resolving confirmed effects in their authoring package scope. */
function resolveEffects(
  active: ReadonlyMap<string, LoadedPackage>,
  items: Map<string, Item>,
  triggerScopeFor: (pkg: string) => TriggerScope,
  problems: Problem[],
) {
  for (const pkg of active.values()) {
    const pkgId = pkg.info!.id;
    const pkgKind = pkg.info!.kind;
    const lockBroken = pkg.problems.some(
      (p) => p.level === "error" && p.file === LOCK_FILE,
    );
    const byKey = new Map<string, LockEffectEntry>();
    for (const entry of pkg.effects) {
      byKey.set(
        `${entry.item}\0${entry.field}\0${normalizeSentence(entry.sentence)}`,
        entry,
      );
    }
    const matched = new Set<LockEffectEntry>();
    // Rule counters stay private to their own rule, so dangling effect refs cannot bind to them.
    const ruleStateRefs = ruleCounterRefs(pkg);
    const baseScope = triggerScopeFor(pkgId);
    const scope =
      ruleStateRefs.size > 0
        ? {
            ...baseScope,
            library: filterLibrary(
              baseScope.library,
              (i) => !ruleStateRefs.has(i.ref),
            ),
          }
        : baseScope;

    for (const item of [...items.values()]) {
      if (item.package !== pkgId || item.type !== "other" || !item.definedBy)
        continue;
      const typeItem = items.get(item.definedBy);
      if (typeItem?.type !== "type") continue;
      const expectedAfter = Object.entries(typeItem.fields).find(
        ([, spec]) => spec.means === "event",
      )?.[0];

      const resolvedEffects: [string, Effect][] = [];
      for (const [fieldName, fieldSpec] of Object.entries(typeItem.fields)) {
        if (fieldSpec.means !== "effect") continue;
        const rawSentence = Object.hasOwn(item.data, fieldName)
          ? item.data[fieldName]
          : undefined;
        if (typeof rawSentence !== "string" || !rawSentence.trim()) continue;
        const norm = normalizeSentence(rawSentence);
        const entry = byKey.get(`${item.id}\0${fieldName}\0${norm}`);
        if (!entry) {
          if (!lockBroken) {
            reportAt(problems, itemWho(item), "effect is not translated yet", {
              field: fieldName,
              notice: true,
              hint: 'run "covel rules <dir> --with <plugin-dir> --model <slot>"',
            });
          }
          continue;
        }
        matched.add(entry);
        if (entry.missing !== undefined) {
          reportAt(
            problems,
            itemWho(item),
            `effect could not be translated: ${entry.missing}`,
            {
              field: fieldName,
              notice: true,
              hint: 'fix the package or sentence, then run "covel rules <dir> --with <plugin-dir> --model <slot>"',
            },
          );
          continue;
        }
        if (entry.after !== expectedAfter) {
          reportAt(
            problems,
            itemWho(item),
            `effect in ${LOCK_FILE} was confirmed for event field ${entry.after ? `"${entry.after}"` : "(none)"}, which does not match type "${typeItem.ref}" (${expectedAfter ? `"${expectedAfter}"` : "no event field"}); effect is not active`,
            {
              field: fieldName,
              notice: true,
              hint: 'run "covel rules <dir> --with <plugin-dir>" to review, then "--confirm all" or "--confirm <n>"',
            },
          );
          continue;
        }
        if (entry.confirmed !== true) {
          reportAt(problems, itemWho(item), "effect is not confirmed yet", {
            field: fieldName,
            notice: true,
            hint: 'run "covel rules <dir> --with <plugin-dir>" to review, then "--confirm all" or "--confirm <n>"',
          });
          continue;
        }

        const rawEff = entry.effect;
        if (!rawEff) continue;
        const effRep = createReporter(problems, itemWho(item));
        const sr = subReport(effRep.report, fieldName);
        const parsed = readEffectBody(rawEff, pkgKind, sr);
        if (effRep.failed() || !parsed) continue;

        const when = parsed.when
          ? resolveCond(parsed.when, scope, sr)
          : undefined;
        const actions = parsed.do.flatMap(
          (action) => resolveAction(action, scope, sr) ?? [],
        );
        if (effRep.failed()) continue;

        resolvedEffects.push([
          fieldName,
          {
            ...(when !== undefined ? { when } : {}),
            repeat: parsed.repeat,
            do: actions,
          },
        ]);
      }

      if (resolvedEffects.length > 0) {
        const next: OtherItem = {
          ...item,
          effects: Object.fromEntries(resolvedEffects),
        };
        items.set(item.ref, next);
      }
    }

    for (const entry of pkg.effects) {
      if (matched.has(entry)) continue;
      const existing = items.get(`${pkgId}#${entry.item}`);
      if (effectSentenceInItem(entry, existing)) {
        // Sentence is still in source: stay silent when no type matched, or explain when the loaded type does not treat this field as an effect.
        if (existing?.type === "other" && existing.definedBy !== undefined) {
          reportAt(
            problems,
            { package: pkgId, item: entry.item, source: { file: LOCK_FILE } },
            `type "${existing.definedBy}" does not treat field "${entry.field}" as an effect, so this translation in ${LOCK_FILE} has no effect and is kept`,
            {
              field: entry.field,
              notice: true,
              hint: `load the plugin that defines "${entry.field}" as an effect field if you want it active`,
            },
          );
        }
        continue;
      }
      reportAt(
        problems,
        { package: pkgId, item: entry.item, source: { file: LOCK_FILE } },
        `effect in ${LOCK_FILE} no longer matches any sentence and has no effect`,
        {
          field: entry.field,
          notice: true,
          hint: 'it will be removed the next time "covel rules --model" updates the lock file',
        },
      );
    }
  }
}

/** One notice per package when undefined-type items sit beside unloaded `suggests` packages. */
function reportSuggestedUndefinedTypes(
  active: ReadonlyMap<string, LoadedPackage>,
  items: ReadonlyMap<string, Item>,
  types: readonly TypeItem[],
  problems: Problem[],
) {
  for (const pkg of active.values()) {
    const info = pkg.info!;
    const missing = info.suggests.filter((id) => !active.has(id));
    if (missing.length === 0) continue;

    let count = 0;
    const unknownTypes = new Set<string>();
    for (const item of items.values()) {
      if (
        item.package !== info.id ||
        item.type !== "other" ||
        item.definedBy !== undefined
      ) {
        continue;
      }
      const found = findType(types, item.typeName, item.package, {
        extraKnown: KERNEL_TYPES,
      });
      if (!found.ok && found.kind === "unknown") {
        count++;
        unknownTypes.add(item.typeName);
      }
    }
    if (count === 0) continue;

    const typeList = [...unknownTypes].map((t) => `"${t}"`).join(", ");
    const noun = unknownTypes.size === 1 ? "a type" : "types";
    const subject =
      count === 1
        ? `1 item has ${noun} nobody defines (${typeList}) and is`
        : `${count} items have ${noun} nobody defines (${typeList}) and are`;
    reportAt(
      problems,
      { package: info.id, source: info.source },
      `${subject} only read as material`,
      {
        field: "suggests",
        notice: true,
        hint: `suggested package(s) not loaded: ${missing.join(", ")}; pass the plugin with --with <plugin-dir> to check them`,
      },
    );
  }
}

export interface EffectEntrypoints {
  /** Unique package IDs of active `each` triggers that `apply` this effect field. */
  readonly triggerPackages: readonly string[];
  /** Whether any active `view` has a button applying this effect field. */
  readonly hasButton: boolean;
}

const EMPTY_ENTRYPOINTS: EffectEntrypoints = {
  triggerPackages: [],
  hasButton: false,
};

/** Indexes which active `each` triggers and view buttons can execute each `(typeRef, field)`. */
function collectEffectEntrypoints(
  items: Iterable<Item>,
): Map<string, EffectEntrypoints> {
  const map = new Map<
    string,
    {
      readonly triggerPackages: string[];
      readonly seenPkg: Set<string>;
      hasButton: boolean;
    }
  >();
  const ensure = (typeRef: string, field: string) => {
    const key = `${typeRef}\0${field}`;
    let entry = map.get(key);
    if (!entry) {
      entry = { triggerPackages: [], seenPkg: new Set(), hasButton: false };
      map.set(key, entry);
    }
    return entry;
  };
  for (const item of items) {
    if (item.type === "trigger" && item.each) {
      for (const outcome of item.outcomes) {
        for (const action of outcome.do) {
          if (action.kind !== "apply") continue;
          const entry = ensure(item.each.type, action.effect);
          if (!entry.seenPkg.has(item.package)) {
            entry.seenPkg.add(item.package);
            entry.triggerPackages.push(item.package);
          }
        }
      }
    } else if (item.type === "view" && item.button) {
      ensure(item.list, item.button.apply).hasButton = true;
    }
  }
  return map;
}

/** Shared source of truth for which active triggers and buttons run one effect field. */
export function findEffectEntrypoints(
  items: Iterable<Item>,
  typeRef: string,
  field: string,
): EffectEntrypoints {
  return (
    collectEffectEntrypoints(items).get(`${typeRef}\0${field}`) ??
    EMPTY_ENTRYPOINTS
  );
}

/** Notices `effect` fields of a `type` that neither an `each` trigger nor a view button runs. */
function reportUnusedEffectFields(
  items: ReadonlyMap<string, Item>,
  types: readonly TypeItem[],
  problems: Problem[],
) {
  const entrypoints = collectEffectEntrypoints(items.values());

  for (const typeItem of types) {
    for (const [fieldName, fieldSpec] of Object.entries(typeItem.fields)) {
      if (fieldSpec.means !== "effect") continue;
      const entry = entrypoints.get(`${typeItem.ref}\0${fieldName}`);
      if (entry && (entry.triggerPackages.length > 0 || entry.hasButton))
        continue;
      reportAt(
        problems,
        itemWho(typeItem),
        `effect field "${fieldName}" of type "${typeItem.ref}" will never run: no trigger applies it and no view has a button for it`,
        {
          field: `fields.${fieldName}`,
          notice: true,
          hint: 'add an "each" trigger with "apply" or a "view" with "button.apply"',
        },
      );
    }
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
