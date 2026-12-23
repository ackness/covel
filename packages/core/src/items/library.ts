/**
 * Builds an immutable Library from LoadedPackages and optional code modules.
 * Re-exports extendLibrary, restrictLibrary and locate.
 */
import { parseRef } from "../refs.js";
import {
  PLAYER,
  type Effect,
  type Item,
  type Library,
  type LoadedPackage,
  type LockEffectEntry,
  type OtherItem,
  type PackageCode,
  type PackageInfo,
  type Problem,
  type Runtime,
  type TriggerItem,
  type TypeItem,
  type ViewItem,
} from "../types.js";
import { allMisfits } from "../values.js";
import { fieldHint, hintOf, nearest } from "./near.js";
import { KERNEL_TYPES } from "./read-item.js";
import { createReporter, fileStem, reportAt, subReport } from "./report.js";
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
  RULE_HINTS,
  ruleCounterRefs,
} from "./rule-read.js";
import {
  readCodeExports,
  resolveRuntimes,
  validatePackageChecks,
  type RuntimeExports,
} from "./runtime-resolve.js";
import { agentWritableStates, stuckTriggers } from "./stuck.js";
import { readEffectBody } from "./trigger-read.js";
import {
  mergeReplacedTrigger,
  resolveAction,
  resolveCond,
  resolveTrigger,
  type TriggerScope,
} from "./trigger-resolve.js";
import { findType, formatScopedTypeError } from "./type-lookup.js";

export {
  extendLibrary,
  locate,
  makeLibrary,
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

/** Pre-read code exports so a package's getters are read once across rebuilds. */
export interface PreparedCode {
  readonly exports: ReadonlyMap<string, RuntimeExports>;
  readonly faults: ReadonlyMap<string, string>;
}

export interface ResolvedReplacement {
  readonly package: string;
  readonly sourceRef: string;
  readonly target: string;
  readonly trigger: TriggerItem;
  /** True when the replacement inherited the world trigger's `when` or `event`. */
  readonly inheritedConditionOrEvent: boolean;
}

export interface AssembleLibraryOptions extends BuildLibraryOptions {
  /** Reuse already-read code exports instead of re-reading `code` getters. */
  readonly preparedCode?: PreparedCode;
  /** Keep the world package active when a plugin collides with the world's ID. */
  readonly keepWorldOnIdCollision?: boolean;
  /** First-seen non-world characters, places and things retained from the game log. */
  readonly brought?: ReadonlyMap<string, Item>;
  /** Explicit target-trigger -> extension-package selections; undefined applies single replacements automatically. */
  readonly replacing?: Readonly<Record<string, string>>;
  /** Redact foreign-target refs in plugin problems so players never see secret names or IDs. */
  readonly sanitizeForPlayer?: boolean;
}

export interface AssembledLibrary {
  readonly library: Library;
  readonly active: ReadonlyMap<string, LoadedPackage>;
  /** Resolved public ordinary world triggers before any replacement is applied. */
  readonly originals: ReadonlyMap<string, TriggerItem>;
  /** Resolved replacement candidates grouped by target world trigger ref. */
  readonly replacements: ReadonlyMap<string, readonly ResolvedReplacement[]>;
}

/** Reads every plugin's code exports once so later rebuilds run what was checked. */
export function prepareCode(
  packages: readonly LoadedPackage[],
  code?: ReadonlyMap<string, PackageCode>,
): PreparedCode {
  const exports = new Map<string, RuntimeExports>();
  const faults = new Map<string, string>();
  for (const pkg of packages) {
    const info = pkg.info;
    if (!info || info.kind === "world" || !pkg.hasCode) continue;
    if (exports.has(info.id) || faults.has(info.id)) continue;
    const read = readCodeExports(code?.get(info.id));
    if (typeof read === "string") faults.set(info.id, read);
    else exports.set(info.id, read);
  }
  return { exports, faults };
}

export function assembleLibrary(
  packages: readonly LoadedPackage[],
  options?: AssembleLibraryOptions,
): AssembledLibrary {
  const problems: Problem[] = [];
  const unchecked = options?.code === "unchecked";
  const codeMap =
    options?.code && options.code !== "unchecked" ? options.code : undefined;
  const prepared = options?.preparedCode;

  // Also those of packages that stay inactive: their authors need them most.
  for (const pkg of packages) {
    if (pkg.broken === "secret" && options?.sanitizeForPlayer) continue;
    for (const problem of pkg.problems) problems.push(problem);
  }
  const exported = new Map<string, RuntimeExports>();
  const active = chooseActive(
    packages,
    problems,
    (pkg) => {
      if (pkg.info!.kind === "world") return undefined;
      if (unchecked || !pkg.hasCode) return undefined;
      if (prepared) {
        const fault = prepared.faults.get(pkg.info!.id);
        if (fault !== undefined) return fault;
        const exp = prepared.exports.get(pkg.info!.id);
        if (exp) {
          exported.set(pkg.info!.id, exp);
          return undefined;
        }
        return "its code/ was not provided";
      }
      const read = readCodeExports(codeMap?.get(pkg.info!.id));
      if (typeof read === "string") return read;
      exported.set(pkg.info!.id, read);
      return undefined;
    },
    (pkg) =>
      validatePackageChecks(
        pkg,
        exported.get(pkg.info!.id),
        unchecked,
        problems,
        options?.brought,
      ),
    options?.keepWorldOnIdCollision === true,
  );

  const secretItemsByPkg = collectSecretItemsByPkg(packages, options?.brought);
  const result = assemble(
    active,
    exported,
    unchecked,
    problems,
    options?.brought,
    options?.replacing,
    options?.sanitizeForPlayer === true,
    secretItemsByPkg,
  );
  return {
    library: result.library,
    active,
    originals: result.originals,
    replacements: result.replacements,
  };
}

export function buildLibrary(
  packages: readonly LoadedPackage[],
  options?: BuildLibraryOptions,
): Library {
  return assembleLibrary(packages, options).library;
}

interface SecretItemInfo {
  readonly id: string;
  readonly name: string;
}

function collectSecretItemsByPkg(
  packages: readonly LoadedPackage[],
  brought?: ReadonlyMap<string, Item>,
): Map<string, readonly SecretItemInfo[]> {
  const byPkg = new Map<string, SecretItemInfo[]>();
  const add = (pkgId: string, id: string, name: string) => {
    let list = byPkg.get(pkgId);
    if (!list) {
      list = [];
      byPkg.set(pkgId, list);
    }
    list.push({ id, name });
  };
  for (const pkg of packages) {
    const pkgId = pkg.info?.id;
    if (!pkgId) continue;
    for (const item of pkg.items) {
      if (item.secret) add(pkgId, item.id, item.name);
    }
    for (const rule of pkg.rules) {
      for (const item of rule.items) {
        if (item.secret) add(pkgId, item.id, item.name);
      }
    }
  }
  if (brought) {
    for (const item of brought.values()) {
      if (item.secret) add(item.package, item.id, item.name);
    }
  }
  return byPkg;
}

const FOREIGN_REF_RE =
  /([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?)#[^\s"',;)]+/g;

const flatSpaces = (s: string) => s.replace(/\s+/g, " ").trim();

function textMentionsOwnSecret(
  text: string | undefined,
  pkgId: string,
  ownSecrets: readonly SecretItemInfo[],
): boolean {
  if (!text || ownSecrets.length === 0) return false;
  const flat = flatSpaces(text);
  for (const s of ownSecrets) {
    if (
      s.id &&
      (text.includes(`"${s.id}"`) || text.includes(`${pkgId}#${s.id}`))
    ) {
      return true;
    }
    const name = flatSpaces(s.name);
    if (name && name !== s.id && flat.includes(name)) return true;
  }
  return false;
}

/**
 * Scrubs foreign item references (and, when `ownSecrets` is passed for
 * player-facing diagnostics, the package's own secret items) so players and
 * translation models never learn hidden names, IDs, or structure.
 */
export function sanitizePluginProblem(
  p: Problem,
  pkgId: string,
  ownSecrets?: readonly SecretItemInfo[],
): Problem {
  const secrets = ownSecrets ?? [];
  // An item without an ID may be reported by its name, or go by that of its file.
  const isSecret = (word: string | undefined) =>
    word && secrets.some((s) => s.id === word || s.name === word);
  if (
    isSecret(p.item?.replace(`${pkgId}#`, "")) ||
    isSecret(p.file && fileStem(p.file)) ||
    textMentionsOwnSecret(p.message, pkgId, secrets) ||
    textMentionsOwnSecret(p.field, pkgId, secrets)
  ) {
    return {
      level: p.level,
      message: "a secret item has a problem",
      ...(p.package !== undefined ? { package: p.package } : {}),
    };
  }

  const hasForeign = (text: string | undefined): boolean => {
    if (!text) return false;
    for (const m of text.matchAll(FOREIGN_REF_RE)) {
      if (m[1] !== pkgId) return true;
    }
    return false;
  };

  if (hasForeign(p.message) || hasForeign(p.field) || hasForeign(p.hint)) {
    const cleanField = p.field
      ? p.field
          .split(".")
          .filter((seg) => !hasForeign(seg))
          .join(".") || undefined
      : undefined;
    return {
      level: p.level,
      message: "target is not available",
      ...(p.package !== undefined ? { package: p.package } : {}),
      ...(p.file !== undefined ? { file: p.file } : {}),
      ...(p.line !== undefined ? { line: p.line } : {}),
      ...(p.item !== undefined ? { item: p.item } : {}),
      ...(cleanField !== undefined ? { field: cleanField } : {}),
    };
  }

  if (textMentionsOwnSecret(p.hint, pkgId, secrets)) {
    const { hint: _dropped, ...rest } = p;
    return rest;
  }
  return p;
}

function sanitizeProblemsForPlayer(
  problems: readonly Problem[],
  worldId: string | undefined,
  secretItemsByPkg: ReadonlyMap<string, readonly SecretItemInfo[]>,
): Problem[] {
  return problems.map((p) =>
    !p.package || p.package === worldId
      ? p
      : sanitizePluginProblem(p, p.package, secretItemsByPkg.get(p.package)),
  );
}

function assemble(
  active: ReadonlyMap<string, LoadedPackage>,
  exported: ReadonlyMap<string, RuntimeExports>,
  unchecked: boolean,
  problems: Problem[],
  brought?: ReadonlyMap<string, Item>,
  replacing?: Readonly<Record<string, string>>,
  sanitizeForPlayer = false,
  secretItemsByPkg: ReadonlyMap<string, readonly SecretItemInfo[]> = new Map(),
): {
  readonly library: Library;
  readonly originals: ReadonlyMap<string, TriggerItem>;
  readonly replacements: ReadonlyMap<string, readonly ResolvedReplacement[]>;
} {
  const items = new Map<string, Item>();
  for (const pkg of active.values()) {
    for (const item of pkg.items) {
      if (
        pkg.info!.kind === "world" &&
        (item.type === "type" ||
          item.type === "view" ||
          item.type === "runtime")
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

  // Restore missing brought entities (and preserve original entities if a
  // reinstalled package reused the same ID for a different type) before
  // resolving `stock` and `at`; strip `byOwner` on restored things.
  const restoredRefs = new Set<string>();
  if (brought) {
    for (const [ref, entity] of brought) {
      if (
        entity.type !== "character" &&
        entity.type !== "place" &&
        entity.type !== "thing"
      ) {
        continue;
      }
      const existing = items.get(ref);
      if (existing !== undefined) {
        if (existing.type === entity.type) continue;
        reportAt(
          problems,
          itemWho(existing),
          `item "${existing.id}" changed type from "${entity.type}" to "${existing.type}"; keeping the original ${entity.type} from this game and skipping this item`,
          { field: "type", notice: true },
        );
      }
      restoredRefs.add(ref);
      const restored: Item =
        entity.type === "thing"
          ? { ...entity, byOwner: false, source: undefined }
          : entity.type === "character"
            ? (({ acts: _acts, ...rest }) => ({ ...rest, source: undefined }))(
                entity,
              )
            : { ...entity, source: undefined };
      items.set(ref, restored);
    }
  }

  const base = {
    packages: [...active.values()].map((p) => p.info!),
    problems,
    items,
    runtimes: new Map<string, Runtime>(),
  };
  resolvePlacesAndThings(
    items,
    makeLibrary({ ...base, items: new Map(items) }),
    problems,
    brought,
    restoredRefs,
  );
  const types = [...items.values()]
    .filter((item): item is TypeItem => item.type === "type")
    .sort((a, b) => (a.ref < b.ref ? -1 : 1));
  matchTypes(items, types, problems);
  reportSuggestedUndefinedTypes(active, items, types, problems);
  const pkgById = new Map(base.packages.map((p) => [p.id, p]));
  base.runtimes = resolveRuntimes({
    active,
    items,
    types,
    pkgById,
    exported,
    unchecked,
    problems,
  });
  resolveViews(items, types, base.runtimes, pkgById, problems);

  // All conditions use the same names, even when some items turn out broken.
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
  const rawReplaces: TriggerItem[] = [];
  for (const item of names.items.values()) {
    if (item.type === "runtime" && item.when) {
      const rep = createReporter(problems, itemWho(item));
      const when = resolveCond(
        item.when,
        triggerScopeFor(item.package),
        rep.report,
      );
      if (rep.failed()) {
        items.delete(item.ref);
        base.runtimes.delete(item.ref);
      } else {
        items.set(item.ref, { ...item, when });
        base.runtimes.set(item.ref, { ...base.runtimes.get(item.ref)!, when });
      }
      continue;
    }
    if (item.type !== "trigger") continue;
    if (item.replaces !== undefined) {
      rawReplaces.push(item);
      items.delete(item.ref);
      continue;
    }
    const resolved = resolveTrigger(
      item,
      triggerScopeFor(item.package),
      types,
      problems,
    );
    if (resolved) items.set(item.ref, resolved);
    else items.delete(item.ref);
  }

  const originals = new Map<string, TriggerItem>();
  for (const item of items.values()) {
    if (
      item.type === "trigger" &&
      !item.secret &&
      item.each === undefined &&
      pkgById.get(item.package)?.kind === "world"
    ) {
      originals.set(item.ref, item);
    }
  }

  const replacements = resolveReplacements(
    rawReplaces,
    names,
    originals,
    pkgById,
    triggerScopeFor,
    types,
    problems,
  );
  for (const [targetRef, candidates] of replacements) {
    if (replacing !== undefined) {
      const chosenPkg = Object.hasOwn(replacing, targetRef)
        ? replacing[targetRef]
        : undefined;
      const chosen = chosenPkg
        ? candidates.find((c) => c.package === chosenPkg)
        : undefined;
      if (chosen) items.set(targetRef, chosen.trigger);
    } else if (candidates.length === 1) {
      items.set(targetRef, candidates[0]!.trigger);
    } else if (candidates.length > 1) {
      const pkgs = candidates.map((c) => c.package).join(", ");
      for (const cand of candidates) {
        reportAt(
          problems,
          itemWho(cand.trigger),
          `multiple packages (${pkgs}) replace "${targetRef}"; the player will choose one during play`,
          { field: "replaces", notice: true },
        );
      }
    }
  }

  reportUnusedEffectFields(items, types, base.runtimes, problems);
  resolveEffects(active, items, triggerScopeFor, problems);
  for (const stuck of stuckTriggers(
    items,
    (pkg) => active.get(pkg)?.hasCode ?? false,
    agentWritableStates(base.runtimes),
  )) {
    const namesText = stuck.states.map((s) => `"${s}"`).join(" or ");
    if (stuck.kind !== "effect") {
      reportAt(
        problems,
        itemWho(stuck.kind === "trigger" ? stuck.trigger : stuck.item),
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
  resolveAbout(items, makeLibrary(base), problems, restoredRefs);
  const starts = resolveStarts(active, makeLibrary(base), problems);
  const worldId = starts.packages.find((p) => p.kind === "world")?.id;
  return {
    library: makeLibrary({
      ...base,
      ...starts,
      problems: sanitizeForPlayer
        ? sanitizeProblemsForPlayer(problems, worldId, secretItemsByPkg)
        : problems,
    }),
    originals,
    replacements,
  };
}

/** Validates, resolves and merges `replaces` triggers against public ordinary world triggers. */
function resolveReplacements(
  rawReplaces: readonly TriggerItem[],
  names: Library,
  originals: ReadonlyMap<string, TriggerItem>,
  pkgById: ReadonlyMap<string, PackageInfo>,
  triggerScopeFor: (pkg: string) => TriggerScope,
  types: readonly TypeItem[],
  problems: Problem[],
): Map<string, readonly ResolvedReplacement[]> {
  const sorted = [...rawReplaces].sort((a, b) =>
    a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0,
  );
  const byPkgTarget = new Map<string, TriggerItem[]>();
  for (const item of sorted) {
    const key = `${item.package}\0${item.replaces!}`;
    const list = byPkgTarget.get(key);
    if (list) list.push(item);
    else byPkgTarget.set(key, [item]);
  }

  const dupKeys = new Set<string>();
  for (const [key, list] of byPkgTarget) {
    if (list.length <= 1) continue;
    dupKeys.add(key);
    for (const item of list) {
      reportAt(
        problems,
        itemWho(item),
        `multiple triggers in "${item.package}" replace "${item.replaces!}"`,
        { field: "replaces" },
      );
    }
  }

  const byTarget = new Map<string, ResolvedReplacement[]>();
  for (const item of sorted) {
    const targetRef = item.replaces!;
    if (dupKeys.has(`${item.package}\0${targetRef}`)) continue;
    const targetPkgId = parseRef(targetRef)?.package;
    const scope = triggerScopeFor(item.package);
    if (!targetPkgId || !scope.needs.has(targetPkgId)) {
      reportAt(
        problems,
        itemWho(item),
        `trigger in "${item.package}" cannot replace "${targetRef}" because "${targetPkgId ?? targetRef}" is not in "needs"`,
        { field: "replaces" },
      );
      continue;
    }
    const targetPkgInfo = pkgById.get(targetPkgId);
    if (!targetPkgInfo || targetPkgInfo.kind !== "world") {
      reportAt(
        problems,
        itemWho(item),
        `"replaces" can only target a world trigger, not package "${targetPkgId}"`,
        { field: "replaces" },
      );
      continue;
    }
    const rawTarget = names.items.get(targetRef);
    if (!rawTarget) {
      reportAt(
        problems,
        itemWho(item),
        `replaced trigger "${targetRef}" does not exist; skipping this replacement`,
        { field: "replaces", notice: true },
      );
      continue;
    }
    if (rawTarget.secret) {
      // Never disclose the secret trigger's name or ID in diagnostics.
      reportAt(problems, itemWho(item), "target is not available", {
        field: "replaces",
      });
      continue;
    }
    if (rawTarget.type !== "trigger") {
      reportAt(
        problems,
        itemWho(item),
        `replaced target "${targetRef}" is a ${rawTarget.type}, not a trigger`,
        { field: "replaces" },
      );
      continue;
    }
    const orig = originals.get(targetRef);
    if (!orig) continue;

    const resolvedExt = resolveTrigger(item, scope, types, problems);
    if (!resolvedExt) continue;

    const rep = createReporter(problems, itemWho(item));
    const merged = mergeReplacedTrigger(resolvedExt, orig, rep.report);
    if (!merged) continue;
    const inheritedConditionOrEvent =
      merged.whenPackage !== undefined || merged.eventPackage !== undefined;

    const entry: ResolvedReplacement = {
      package: item.package,
      sourceRef: item.ref,
      target: targetRef,
      trigger: merged,
      inheritedConditionOrEvent,
    };
    const list = byTarget.get(targetRef);
    if (list) list.push(entry);
    else byTarget.set(targetRef, [entry]);
  }

  for (const list of byTarget.values()) {
    list.sort((a, b) =>
      a.package < b.package ? -1 : a.package > b.package ? 1 : 0,
    );
  }
  return byTarget;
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
  checksValid: (pkg: LoadedPackage) => boolean,
  keepWorldOnIdCollision = false,
) {
  const usable = packages.filter((pkg) => pkg.info);
  const ids = usable.map((pkg) => pkg.info!.id);
  const worldsById = new Map<string, LoadedPackage[]>();
  for (const pkg of usable) {
    if (pkg.info!.kind === "world") {
      const list = worldsById.get(pkg.info!.id) ?? [];
      list.push(pkg);
      worldsById.set(pkg.info!.id, list);
    }
  }
  const active = new Map<string, LoadedPackage>();
  for (const pkg of usable) {
    const info = pkg.info!;
    if (ids.indexOf(info.id) !== ids.lastIndexOf(info.id)) {
      const uniqueWorld =
        keepWorldOnIdCollision &&
        info.kind === "world" &&
        worldsById.get(info.id)?.length === 1;
      if (uniqueWorld) {
        active.set(info.id, pkg);
        continue;
      }
      if (
        (keepWorldOnIdCollision &&
          worldsById.get(info.id)?.length === 1 &&
          info.kind === "plugin") ||
        usable[ids.indexOf(info.id)] === pkg
      )
        reportAt(
          problems,
          { package: info.id, source: info.source },
          `duplicate package id "${info.id}"`,
          { field: "id" },
        );
      continue;
    }
    if (pkg.broken) {
      reportAt(
        problems,
        { package: info.id },
        `package "${info.id}" stays inactive: a file with ${pkg.broken === "secret" ? '"secret" items' : 'the word "check"'} has errors`,
      );
      continue;
    }
    const fault = codeFault(pkg);
    if (fault) {
      reportAt(
        problems,
        { package: info.id, source: { file: "code/index.js" } },
        `package "${info.id}" stays inactive: ${fault}`,
      );
      continue;
    }
    // Without a check runtime a package would accept changes it meant to block.
    if (!checksValid(pkg)) continue;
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

/** Resolves character `at` (notice on miss) and thing `stock` (error drops item). */
function resolvePlacesAndThings(
  items: Map<string, Item>,
  names: Library,
  problems: Problem[],
  brought?: ReadonlyMap<string, Item>,
  restoredRefs?: ReadonlySet<string>,
) {
  const visibleFor = makeVisibleCache(names);

  for (const item of [...items.values()]) {
    if (item.type !== "character") continue;
    if (restoredRefs?.has(item.ref)) continue;
    const pinned = brought?.get(item.ref);
    if (pinned?.type === "character") {
      items.set(item.ref, { ...item, at: pinned.at });
      continue;
    }
    if (item.at === undefined) continue;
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
    if (restoredRefs?.has(item.ref)) continue;
    const pinned = brought?.get(item.ref);
    if (pinned?.type === "thing") {
      // Pin opening stock to the first-seen snapshot without failing on absent holders.
      const startsWithPlayer = Object.hasOwn(pinned.stock, PLAYER);
      const secret = item.secret && !startsWithPlayer;
      items.set(item.ref, {
        ...item,
        secret,
        stock: { ...pinned.stock },
      });
      continue;
    }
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
  restoredRefs?: ReadonlySet<string>,
) {
  const visibleFor = makeVisibleCache(names);
  for (const item of [...items.values()]) {
    if (item.about === undefined) continue;
    const target = visibleFor(item.package).resolve(item.about, item.package);
    items.set(item.ref, { ...item, about: target.ok ? target.ref : undefined });
    if (target.ok || restoredRefs?.has(item.ref)) continue;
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

/** Resolves each view's `list` (type or own public list state), `show`, and `button` (`apply` or `run`). */
function resolveViews(
  items: Map<string, Item>,
  types: readonly TypeItem[],
  runtimes: ReadonlyMap<string, Runtime>,
  pkgById: ReadonlyMap<string, PackageInfo>,
  problems: Problem[],
) {
  for (const item of [...items.values()]) {
    if (item.type !== "view") continue;
    const view: ViewItem = item;
    const rep = createReporter(problems, itemWho(view));
    const info = pkgById.get(view.package);
    const allowed = new Set([view.package, ...(info?.needs ?? [])]);

    const parsed = parseRef(view.list);
    const listed =
      parsed && parsed.key === undefined && parsed.path.length === 0
        ? items.get(`${parsed.package ?? view.package}#${parsed.id}`)
        : undefined;
    // A secret state of another package stays unknown.
    if (
      listed?.type === "state" &&
      (listed.package === view.package || !listed.secret)
    ) {
      const wrong =
        listed.package !== view.package
          ? `view can only list a list state of "${view.package}", not "${listed.package}"`
          : listed.secret
            ? `view cannot list secret state "${listed.ref}"`
            : listed.spec.kind !== "list"
              ? `state "${listed.ref}" has kind "${listed.spec.kind}"; view "list" requires a "list" state or a type`
              : listed.each !== undefined
                ? `state "${listed.ref}" is per character; view "list" requires a plain "list" state`
                : undefined;
      if (wrong) rep.report(wrong, { field: "list" });
      if (view.button)
        rep.report('a view listing a state cannot have a "button"', {
          field: "button",
        });
      if (rep.failed()) items.delete(view.ref);
      else items.set(view.ref, { ...view, list: listed.ref });
      continue;
    }

    const ownListStates = [...items.values()]
      .filter(
        (i) =>
          i.package === view.package &&
          i.type === "state" &&
          !i.secret &&
          i.spec.kind === "list" &&
          i.each === undefined,
      )
      .map((i) => i.id);
    const found = findType(types, view.list, view.package, {
      allowedPackages: allowed,
      extraKnown: ownListStates,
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
    let resolvedButton = view.button;
    if (view.button?.apply !== undefined) {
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
    } else if (view.button?.run !== undefined) {
      const rtRef = `${view.package}#${view.button.run}`;
      const rt = runtimes.get(rtRef);
      const ownPlayerIds = [...runtimes.values()]
        .filter((r) => r.package === view.package && r.at === "player")
        .map((r) => r.id);
      if (!rt) {
        rep.report(
          `unknown player runtime "${view.button.run}" in "button.run"`,
          {
            field: "button.run",
            hint: hintOf(nearest(view.button.run, ownPlayerIds, 1)),
          },
        );
      } else if (rt.at !== "player") {
        rep.report(
          `runtime "${view.button.run}" has "at: ${rt.at}"; button "run" requires "at: player"`,
          { field: "button.run" },
        );
      } else {
        resolvedButton = { text: view.button.text, run: rt.ref };
      }
    }
    if (rep.failed()) items.delete(view.ref);
    else
      items.set(view.ref, {
        ...view,
        list: type.ref,
        ...(resolvedButton ? { button: resolvedButton } : {}),
      });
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
              hint: RULE_HINTS.untranslated,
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
              hint: RULE_HINTS.missing,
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
              hint: RULE_HINTS.pending,
            },
          );
          continue;
        }
        if (entry.confirmed !== true) {
          reportAt(problems, itemWho(item), "effect is not confirmed yet", {
            field: fieldName,
            notice: true,
            hint: RULE_HINTS.pending,
          });
          continue;
        }

        const rawEff = entry.effect;
        if (!rawEff) continue;
        const effRep = createReporter(problems, itemWho(item));
        const sr = subReport(effRep.report, fieldName);
        const parsed = readEffectBody(rawEff, pkgKind, sr, pkgId);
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
  /** Unique raw `view.name` values of active views whose button applies this effect field. */
  readonly buttonPanels: readonly string[];
}

const EMPTY_ENTRYPOINTS: EffectEntrypoints = {
  triggerPackages: [],
  hasButton: false,
  buttonPanels: [],
};

/** Indexes which active `each` triggers and view buttons can execute each `(typeRef, field)`. */
function collectEffectEntrypoints(
  items: Iterable<Item>,
  allowedPackages?: ReadonlySet<string>,
): Map<string, EffectEntrypoints> {
  const map = new Map<
    string,
    {
      readonly triggerPackages: string[];
      readonly seenPkg: Set<string>;
      hasButton: boolean;
      readonly buttonPanels: string[];
      readonly seenPanel: Set<string>;
    }
  >();
  const ensure = (typeRef: string, field: string) => {
    const key = `${typeRef}\0${field}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        triggerPackages: [],
        seenPkg: new Set(),
        hasButton: false,
        buttonPanels: [],
        seenPanel: new Set(),
      };
      map.set(key, entry);
    }
    return entry;
  };
  for (const item of items) {
    if (allowedPackages && !allowedPackages.has(item.package)) continue;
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
    } else if (item.type === "view" && item.button?.apply) {
      const entry = ensure(item.list, item.button.apply);
      entry.hasButton = true;
      if (!entry.seenPanel.has(item.name)) {
        entry.seenPanel.add(item.name);
        entry.buttonPanels.push(item.name);
      }
    }
  }
  return map;
}

/** Shared source of truth for which active triggers and buttons run one effect field. */
export function findEffectEntrypoints(
  items: Iterable<Item>,
  typeRef: string,
  field: string,
  allowedPackages?: ReadonlySet<string>,
): EffectEntrypoints {
  return (
    collectEffectEntrypoints(items, allowedPackages).get(
      `${typeRef}\0${field}`,
    ) ?? EMPTY_ENTRYPOINTS
  );
}

/** Notices `effect` fields of a `type` that no trigger, view button, or runtime (`writes`) runs. */
function reportUnusedEffectFields(
  items: ReadonlyMap<string, Item>,
  types: readonly TypeItem[],
  runtimes: ReadonlyMap<string, Runtime>,
  problems: Problem[],
) {
  const entrypoints = collectEffectEntrypoints(items.values());
  const runtimeWritableTypes = new Set<string>();
  for (const rt of runtimes.values()) {
    for (const typeRef of rt.writes.types) runtimeWritableTypes.add(typeRef);
  }

  for (const typeItem of types) {
    if (runtimeWritableTypes.has(typeItem.ref)) continue;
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

export interface WorldPlayability {
  readonly playable: boolean;
  /** World-level errors matching the filter `covel play` uses to block opening. */
  readonly worldErrors: readonly Problem[];
  /** True when `library.start` is missing or does not resolve to an item in `library`. */
  readonly missingStart: boolean;
}

/**
 * Shared playability check used by `covel play`, `covel rules`, and `covel create`.
 * A world can open iff it has a valid start item in `library` and zero world-level
 * errors; unconfirmed or untranslated rules and broken extra packages do not stop opening.
 */
export function checkWorldPlayability(
  worldPkg: LoadedPackage,
  library: Library,
): WorldPlayability {
  const worldId = worldPkg.info?.id;
  const ownProblems = new Set(worldPkg.problems);
  const worldErrors: Problem[] = [];
  const seen = new Set<Problem>();
  const push = (p: Problem) => {
    if (p.level !== "error" || seen.has(p)) return;
    seen.add(p);
    worldErrors.push(p);
  };
  for (const p of worldPkg.problems) push(p);
  for (const p of library.problems) {
    if (
      ownProblems.has(p) ||
      (worldId !== undefined && p.package === worldId) ||
      (worldId === undefined && p.package === undefined)
    ) {
      push(p);
    }
  }
  const missingStart = !library.start || !library.items.has(library.start);
  return {
    playable: worldErrors.length === 0 && !missingStart,
    worldErrors,
    missingStart,
  };
}

/**
 * Shared extra (`--with`) package filter used by `covel play` and playability
 * checks: rejects unreadable manifests, a second world, or a world-ID collision.
 */
export function extraPackageRejection(
  pkg: LoadedPackage,
  worldId: string | undefined,
): string | undefined {
  if (!pkg.info) return "package manifest could not be read";
  if (pkg.info.kind === "world") {
    return `cannot attach a second world package ("${pkg.info.id}")`;
  }
  if (worldId !== undefined && pkg.info.id === worldId) {
    return `package id "${pkg.info.id}" collides with the world package`;
  }
  return undefined;
}
