/**
 * Synthetic `mine` package assembly, ref rewriting, removal dependency checks,
 * and blank-game export verification for mid-game player additions.
 */
import { stringify } from "yaml";
import { say } from "./create/choices.js";
import {
  computeSuggestsForItems,
  KERNEL_DRAFT_TYPES,
  serializePackageItem,
} from "./create/record.js";
import {
  assembleLibrary,
  formatRuleLock,
  loadMinePackage,
  loadPackage,
  LOCK_FILE,
  type AssembledLibrary,
  type PreparedCode,
  type ResolvedReplacement,
} from "./items/index.js";
import { formatRef, parseRef } from "./refs.js";
import { flatText, type PlainLanguage } from "./rules/describe.js";
import { cmpRef } from "./state/index.js";
import {
  MINE,
  type Addition,
  type Item,
  type Json,
  type Library,
  type LoadedPackage,
  type LockEffectEntry,
  type LockRuleEntry,
  type PackageFiles,
  type Problem,
  type RuleLock,
  type TypeItem,
} from "./types.js";
import { isRecord, sameJson } from "./values.js";

export interface DependentAddition {
  readonly n: number;
  readonly note: string;
  readonly names: readonly string[];
}

const OMIT_SOURCE = new Set(["source"]);

export const minePackageName = (lang: PlainLanguage): string =>
  say(lang, "这一局加的内容", "Added in this game");

/**
 * Rewrites a whole-string ref whose package (or bracket `[key]` package)
 * matches `fromPkg` to `toPkg` (or strips the prefix when `toPkg` is omitted).
 * Non-ref strings are returned unchanged.
 */
export function rewritePkgRef(
  raw: string,
  fromPkg: string,
  toPkg?: string,
): string {
  const parsed = parseRef(raw.trim());
  if (!parsed) return raw;
  let key = parsed.key;
  if (key && key !== "*") {
    const kp = parseRef(key);
    if (kp?.package === fromPkg && !kp.key && kp.path.length === 0) {
      key = toPkg ? `${toPkg}#${kp.id}` : kp.id;
    }
  }
  const owner = parsed.package === fromPkg ? toPkg : parsed.package;
  if (owner === parsed.package && key === parsed.key) return raw;
  return formatRef({
    ...(owner !== undefined ? { package: owner } : {}),
    id: parsed.id,
    ...(key !== undefined ? { key } : {}),
    path: parsed.path,
  });
}

/**
 * Recursively rewrites whole-string `<fromPkg>#…` (and `[<fromPkg>#x]`) refs
 * across all string values and object keys in arbitrary JSON-like data.
 */
function rewritePkgRefs(
  value: unknown,
  fromPkg: string,
  toPkg?: string,
  opts?: {
    readonly omitKeys?: ReadonlySet<string>;
    readonly replaceBarePkg?: boolean;
  },
): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return rewritePkgRef(value, fromPkg, toPkg);
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) {
    return value.map((entry) => rewritePkgRefs(entry, fromPkg, toPkg, opts));
  }
  if (isRecord(value)) {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || opts?.omitKeys?.has(k)) continue;
      // Only `package` and `whenPackage` carry bare package IDs (never item names or prose).
      const nextVal =
        opts?.replaceBarePkg &&
        toPkg !== undefined &&
        (k === "package" || k === "whenPackage") &&
        v === fromPkg
          ? toPkg
          : rewritePkgRefs(v, fromPkg, toPkg, opts);
      out[rewritePkgRef(k, fromPkg, toPkg)] = nextVal;
    }
    return out;
  }
  return null;
}

const normalizeForCompare = (
  value: unknown,
  fromPkg: string,
  toPkg: string,
): Json =>
  rewritePkgRefs(value, fromPkg, toPkg, {
    omitKeys: OMIT_SOURCE,
    replaceBarePkg: true,
  });

/** Normalizes `<pkgId>#x` references inside a raw item record to bare `x`. */
export function normalizeOwnItemRefs(
  rawItem: Readonly<Record<string, Json>>,
  pkgId = MINE,
):
  | { readonly ok: true; readonly item: Readonly<Record<string, Json>> }
  | { readonly ok: false; readonly error: string } {
  if (isRecord(rawItem.stock)) {
    const seen = new Set<string>();
    for (const holder of Object.keys(rawItem.stock)) {
      const stripped = rewritePkgRef(holder, pkgId).trim();
      if (seen.has(stripped)) {
        return {
          ok: false,
          error: `duplicate holder "${stripped}" in "stock"`,
        };
      }
      seen.add(stripped);
    }
  }
  return {
    ok: true,
    item: rewritePkgRefs(rawItem, pkgId) as Readonly<Record<string, Json>>,
  };
}

/** Strips `<pkgId>#` from all lock rule triggers and effect bodies so exports stay package-ID agnostic. */
export function normalizeOwnLockRefs(lock: RuleLock, pkgId = MINE): RuleLock {
  const strip = (obj: Readonly<Record<string, Json>>) =>
    rewritePkgRefs(obj, pkgId) as Readonly<Record<string, Json>>;
  const rules: LockRuleEntry[] = lock.rules.map((r) =>
    r.items ? { ...r, items: r.items.map(strip) } : r,
  );
  const effects: LockEffectEntry[] = lock.effects.map((e) =>
    e.effect ? { ...e, effect: strip(e.effect) } : e,
  );
  return { rules, effects };
}

/** Builds the three canonical package files (`package.yaml`, `items.yaml`, `covel.lock.yaml`) for `mine` or an export. */
export function buildMineFiles(opts: {
  readonly id: string;
  readonly name: string;
  readonly worldId: string;
  readonly language?: string;
  readonly additions: readonly Addition[];
  readonly pluginTypes?: readonly TypeItem[];
}): PackageFiles {
  const allItems = opts.additions.flatMap((a) => a.items);
  const suggests = computeSuggestsForItems(
    allItems,
    opts.pluginTypes ?? [],
    opts.id,
  ).filter((p) => p !== opts.worldId && p !== opts.id && p !== MINE);

  const yamlOpts = { aliasDuplicateObjects: false, lineWidth: 0 };
  const packageYaml = stringify(
    {
      kind: "plugin",
      id: opts.id,
      name: opts.name,
      ...(opts.language ? { language: opts.language } : {}),
      needs: [opts.worldId],
      ...(suggests.length > 0 ? { suggests } : {}),
    },
    yamlOpts,
  );
  const itemsYaml = stringify(
    { items: allItems.map(serializePackageItem) },
    yamlOpts,
  );
  const lockYaml = formatRuleLock({
    rules: opts.additions.flatMap((a) => a.lock.rules),
    effects: opts.additions.flatMap((a) => a.lock.effects),
  });

  return new Map<string, string>([
    ["package.yaml", packageYaml],
    ["items.yaml", itemsYaml],
    [LOCK_FILE, lockYaml],
  ]);
}

/** Builds and parses the synthetic `MINE` package from active additions, or undefined when empty. */
export function loadMineFromAdditions(
  additions: readonly Addition[],
  opts: {
    readonly worldId: string;
    readonly language?: string;
    readonly lang: PlainLanguage;
    readonly pluginTypes?: readonly TypeItem[];
  },
): LoadedPackage | undefined {
  if (additions.length === 0) return undefined;
  return loadMinePackage(
    buildMineFiles({
      id: MINE,
      name: minePackageName(opts.lang),
      worldId: opts.worldId,
      language: opts.language,
      additions,
      pluginTypes: opts.pluginTypes,
    }),
  );
}

/** True when an addition carries rules, effects, or plugin-table rows (matters for old-turn catch-up). */
export function additionHasRules(addition: Addition): boolean {
  if (addition.lock.rules.length > 0 || addition.lock.effects.length > 0) {
    return true;
  }
  return addition.items.some((item) => {
    const rawType = typeof item.type === "string" ? item.type.trim() : "";
    return rawType === "rule" || !KERNEL_DRAFT_TYPES.has(rawType);
  });
}

/** Display names of non-rule items defined in one addition (for `/added` and dependency errors). */
export function additionDisplayNames(addition: Addition): string[] {
  const names: string[] = [];
  for (const item of addition.items) {
    if (item.type === "rule") continue;
    const raw =
      typeof item.name === "string" && item.name.trim()
        ? flatText(item.name)
        : typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : undefined;
    if (raw) names.push(raw);
  }
  return names;
}

function mineReplacementsBySource(
  asm: AssembledLibrary,
): Map<string, ResolvedReplacement> {
  const out = new Map<string, ResolvedReplacement>();
  for (const list of asm.replacements.values()) {
    for (const r of list) {
      if (r.package === MINE) out.set(r.sourceRef, r);
    }
  }
  return out;
}

const entryChanged = (before: unknown, after: unknown): boolean => {
  if (before === undefined && after === undefined) return false;
  if (before === undefined || after === undefined) return true;
  return !sameJson(
    normalizeForCompare(before, MINE, MINE),
    normalizeForCompare(after, MINE, MINE),
  );
};

/**
 * Finds remaining additions that depend on `targetN` by assembling with and
 * without `targetN` (without `brought`) and comparing every remaining item,
 * effect, trigger, replacement, and problem. Catches both broken refs and
 * short names that would silently fall back to a same-id world item.
 */
export function findDependentAdditions(
  additions: readonly Addition[],
  targetN: number,
  otherActivePackages: readonly LoadedPackage[],
  opts: {
    readonly worldId: string;
    readonly language?: string;
    readonly lang: PlainLanguage;
    readonly pluginTypes?: readonly TypeItem[];
  },
): DependentAddition[] {
  if (!additions.some((a) => a.n === targetN)) return [];
  const remaining = additions.filter((a) => a.n !== targetN);
  if (remaining.length === 0) return [];

  const beforePkg = loadMineFromAdditions(additions, opts);
  const afterPkg = loadMineFromAdditions(remaining, opts);
  if (!beforePkg || !afterPkg) {
    return remaining
      .sort((a, b) => a.n - b.n)
      .map((a) => ({ n: a.n, note: a.note, names: additionDisplayNames(a) }));
  }

  const beforeAsm = assembleLibrary([beforePkg, ...otherActivePackages], {
    code: "unchecked",
  });
  const afterAsm = assembleLibrary([afterPkg, ...otherActivePackages], {
    code: "unchecked",
  });
  const afterRepls = mineReplacementsBySource(afterAsm);
  const ownerById = new Map<string, number>();
  for (const other of remaining) {
    for (const raw of other.items) {
      if (raw.type !== "rule" && typeof raw.id === "string" && raw.id.trim()) {
        ownerById.set(raw.id.trim(), other.n);
      }
    }
    for (const r of other.lock.rules) {
      for (const it of r.items ?? []) {
        if (typeof it.id === "string" && it.id.trim()) {
          ownerById.set(it.id.trim(), other.n);
        }
      }
    }
  }

  const depNs = new Set<number>();
  const ownerOfRef = (ref: string): number | undefined => {
    const id = parseRef(ref)?.id;
    return id ? ownerById.get(id) : undefined;
  };
  const checkOwner = (
    owner: number | undefined,
    before: unknown,
    after: unknown,
  ) => {
    if (owner !== undefined && entryChanged(before, after)) depNs.add(owner);
  };

  for (const item of beforeAsm.library.items.values()) {
    if (item.package === MINE && item.type !== "trigger") {
      checkOwner(
        ownerById.get(item.id),
        item,
        afterAsm.library.items.get(item.ref),
      );
    }
  }
  for (const tr of beforeAsm.library.triggers.values()) {
    if (tr.package === MINE && tr.replaces === undefined) {
      checkOwner(
        ownerOfRef(tr.step?.item ?? tr.ref),
        tr,
        afterAsm.library.triggers.get(tr.ref),
      );
    }
  }
  for (const [sourceRef, repl] of mineReplacementsBySource(beforeAsm)) {
    checkOwner(ownerOfRef(sourceRef), repl, afterRepls.get(sourceRef));
  }

  const probKey = (p: Problem) =>
    `${p.item ?? ""}\0${p.field ?? ""}\0${p.message}`;
  const beforeProblems = new Set(
    beforeAsm.library.problems.filter((p) => p.package === MINE).map(probKey),
  );
  for (const p of afterAsm.library.problems) {
    if (p.package !== MINE) continue;
    if (p.level !== "error" && p.field !== "at" && p.field !== "about")
      continue;
    if (beforeProblems.has(probKey(p))) continue;
    const owner = p.item ? ownerById.get(p.item) : undefined;
    if (owner !== undefined) depNs.add(owner);
    else for (const other of remaining) depNs.add(other.n);
  }

  return remaining
    .filter((a) => depNs.has(a.n))
    .sort((a, b) => a.n - b.n)
    .map((a) => ({ n: a.n, note: a.note, names: additionDisplayNames(a) }));
}

function describeItemMismatch(
  liveItem: Item,
  normLive: Readonly<Record<string, Json>>,
  normBlank: Readonly<Record<string, Json>>,
): string {
  if (normLive.about !== normBlank.about) {
    return `exported item "${liveItem.id}" has a different "about" target in a blank game`;
  }
  if (liveItem.type === "character" && normLive.at !== normBlank.at) {
    return `exported character "${liveItem.id}" has a different starting place in a blank game`;
  }
  if (liveItem.type === "thing" && !sameJson(normLive.stock, normBlank.stock)) {
    return `exported thing "${liveItem.id}" has different starting holders in a blank game`;
  }
  if (liveItem.type === "other") {
    if (normLive.definedBy !== normBlank.definedBy) {
      return `exported item "${liveItem.id}" did not match its plugin type in a blank game`;
    }
    const le = isRecord(normLive.effects) ? normLive.effects : {};
    const be = isRecord(normBlank.effects) ? normBlank.effects : {};
    const diffKey = [...new Set([...Object.keys(le), ...Object.keys(be)])]
      .sort(cmpRef)
      .find((k) => !sameJson(le[k], be[k]));
    if (diffKey !== undefined) {
      return Object.hasOwn(le, diffKey) && Object.hasOwn(be, diffKey)
        ? `exported effect "${liveItem.id}.${diffKey}" differs in a blank game`
        : `exported item "${liveItem.id}" has different active effects in a blank game`;
    }
  }
  return `exported item "${liveItem.id}" differs in a blank game`;
}

/**
 * Loads the exported package in a blank game alongside the current world and
 * active non-`mine` packages (without `brought`) and verifies that all items,
 * effects, and triggers match the live game after remapping `mine` -> `exportId`.
 */
export function verifyExportedMine(opts: {
  readonly exportId: string;
  readonly exportedFiles: PackageFiles;
  readonly liveLibrary: Library;
  readonly liveMinePkg: LoadedPackage;
  readonly liveReplacing: Readonly<Record<string, string>>;
  readonly otherActivePackages: readonly LoadedPackage[];
  readonly preparedCode?: PreparedCode;
}): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  const { exportId, exportedFiles, liveLibrary, liveMinePkg } = opts;
  const exportedPkg = loadPackage(exportedFiles);
  const pkgErr = exportedPkg.problems.find((p) => p.level === "error");
  if (!exportedPkg.info) {
    return fail(pkgErr?.message ?? "exported package.yaml could not be read");
  }
  if (pkgErr) return fail(`exported package has error: ${pkgErr.message}`);

  const blankReplacing = Object.fromEntries(
    Object.entries(opts.liveReplacing).map(([target, winner]) => [
      target,
      winner === MINE ? exportId : winner,
    ]),
  );
  const blankLib = assembleLibrary([...opts.otherActivePackages, exportedPkg], {
    ...(opts.preparedCode
      ? { preparedCode: opts.preparedCode }
      : { code: "unchecked" }),
    keepWorldOnIdCollision: true,
    replacing: blankReplacing,
  }).library;

  const exportErrors = blankLib.problems.filter(
    (p) => p.level === "error" && p.package === exportId,
  );
  if (!blankLib.packages.some((p) => p.id === exportId)) {
    return fail(
      `exported package "${exportId}" did not activate in a blank game${exportErrors[0] ? `: ${exportErrors[0].message}` : ""}`,
    );
  }
  if (exportErrors.length > 0) {
    return fail(
      `exported package failed blank-game check: ${exportErrors.map((e) => e.message).join("; ")}`,
    );
  }

  // Only active `mine` items (excluding `brought`-only removed entities) are compared.
  const activeMineRefs = new Set(liveMinePkg.items.map((i) => i.ref));
  const liveItems = [...liveLibrary.items.values()]
    .filter(
      (i) =>
        i.package === MINE && activeMineRefs.has(i.ref) && i.type !== "trigger",
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));

  for (const liveItem of liveItems) {
    const blankItem = blankLib.items.get(
      rewritePkgRef(liveItem.ref, MINE, exportId),
    );
    if (!blankItem || blankItem.type !== liveItem.type) {
      return fail(
        `exported item "${liveItem.id}" did not load identically in a blank game`,
      );
    }
    const normLive = normalizeForCompare(liveItem, MINE, exportId) as Record<
      string,
      Json
    >;
    const normBlank = normalizeForCompare(
      blankItem,
      exportId,
      exportId,
    ) as Record<string, Json>;
    if (!sameJson(normLive, normBlank)) {
      return fail(describeItemMismatch(liveItem, normLive, normBlank));
    }
  }

  const liveTriggers = [...liveLibrary.triggers.values()]
    .filter((tr) => tr.package === MINE)
    .sort((a, b) => cmpRef(a.ref, b.ref));
  const blankTriggers = [...blankLib.triggers.values()]
    .filter((tr) => tr.package === exportId)
    .sort((a, b) => cmpRef(a.ref, b.ref));
  if (liveTriggers.length !== blankTriggers.length) {
    return fail(
      `exported package has ${blankTriggers.length} active trigger(s) in a blank game, expected ${liveTriggers.length}`,
    );
  }
  for (const liveTr of liveTriggers) {
    const blankTr = blankLib.triggers.get(
      rewritePkgRef(liveTr.ref, MINE, exportId),
    );
    if (!blankTr || blankTr.package !== exportId) {
      return fail(
        `exported rule "${liveTr.name}" did not load in a blank game`,
      );
    }
    if (
      !sameJson(
        normalizeForCompare(liveTr, MINE, exportId),
        normalizeForCompare(blankTr, exportId, exportId),
      )
    ) {
      return fail(
        `exported rule "${liveTr.name}" behaves differently in a blank game`,
      );
    }
  }

  return { ok: true };
}
