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
  type PreparedCode,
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

/** World trigger refs replaced by any rule trigger in `additions`. */
export const additionReplaceTargets = (
  additions: readonly Addition[],
): Set<string> =>
  new Set(
    additions.flatMap((add) =>
      add.lock.rules.flatMap((r) =>
        (r.items ?? []).flatMap((it) =>
          typeof it.replaces === "string" && it.replaces.trim()
            ? [it.replaces.trim()]
            : [],
        ),
      ),
    ),
  );

const SKIP_DEP_KEYS = new Set(["id", "type", "name", "text"]);

function stringRefsTarget(
  raw: string,
  targetIds: ReadonlySet<string>,
): boolean {
  const isOwn = (p: ReturnType<typeof parseRef>) =>
    Boolean(p && (!p.package || p.package === MINE) && targetIds.has(p.id));
  const parsed = parseRef(raw.trim());
  if (!parsed) return false;
  if (isOwn(parsed)) return true;
  return Boolean(
    parsed.key && parsed.key !== "*" && isOwn(parseRef(parsed.key)),
  );
}

function valueRefsTarget(
  value: unknown,
  targetIds: ReadonlySet<string>,
): boolean {
  if (typeof value === "string") return stringRefsTarget(value, targetIds);
  if (Array.isArray(value))
    return value.some((v) => valueRefsTarget(v, targetIds));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([k, v]) =>
      !SKIP_DEP_KEYS.has(k) &&
      (stringRefsTarget(k, targetIds) || valueRefsTarget(v, targetIds)),
  );
}

/**
 * Finds remaining additions that reference any ID defined by `targetN` anywhere
 * in their `items` or `lock` (keys and string values, skipping `id`, `type`,
 * `name`, `text`), whether currently active or inactive.
 */
export function findDependentAdditions(
  additions: readonly Addition[],
  targetN: number,
): DependentAddition[] {
  const target = additions.find((a) => a.n === targetN);
  if (!target) return [];
  const trimmedId = (raw: Readonly<Record<string, Json>>) =>
    typeof raw.id === "string" && raw.id.trim() ? [raw.id.trim()] : [];
  const targetIds = new Set([
    ...target.items.flatMap((r) => (r.type === "rule" ? [] : trimmedId(r))),
    ...target.lock.rules.flatMap((r) => (r.items ?? []).flatMap(trimmedId)),
  ]);
  if (targetIds.size === 0) return [];

  const dependents: DependentAddition[] = [];
  for (const other of additions
    .filter((a) => a.n !== targetN)
    .sort((a, b) => a.n - b.n)) {
    const names = new Set<string>();
    const addName = (raw: string | undefined) => {
      const label = raw ? flatText(raw) : "";
      if (label) names.add(label);
    };
    const coveredEffectItems = new Set<string>();
    for (const raw of other.items) {
      if (raw.type === "rule") continue;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      if (id) coveredEffectItems.add(id);
      const effHits =
        id !== "" &&
        other.lock.effects.some(
          (e) => e.item === id && valueRefsTarget(e.effect, targetIds),
        );
      if (valueRefsTarget(raw, targetIds) || effHits) {
        addName(
          typeof raw.name === "string" && raw.name.trim() ? raw.name : id,
        );
      }
    }
    for (const r of other.lock.rules) {
      if (valueRefsTarget(r.items, targetIds))
        addName(r.sentence || other.note);
    }
    for (const e of other.lock.effects) {
      if (
        !coveredEffectItems.has(e.item) &&
        valueRefsTarget(e.effect, targetIds)
      ) {
        addName(e.sentence || e.item);
      }
    }
    if (names.size > 0) {
      dependents.push({ n: other.n, note: other.note, names: [...names] });
    }
  }
  return dependents;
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

  // Compare the exact item sets on both sides (excluding `brought`-only removed `mine` entities).
  const activeMineRefs = new Set(liveMinePkg.items.map((i) => i.ref));
  const liveItems = [...liveLibrary.items.values()]
    .filter(
      (i) =>
        i.package === MINE && activeMineRefs.has(i.ref) && i.type !== "trigger",
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));
  const liveByRef = new Map(liveItems.map((i) => [i.ref, i]));
  const blankItems = [...blankLib.items.values()]
    .filter((i) => i.package === exportId && i.type !== "trigger")
    .sort((a, b) => cmpRef(a.ref, b.ref));
  for (const blankItem of blankItems) {
    if (!liveByRef.has(rewritePkgRef(blankItem.ref, exportId, MINE))) {
      return fail(`exported item "${blankItem.id}" is not active in this game`);
    }
  }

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
