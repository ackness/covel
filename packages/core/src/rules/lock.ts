/**
 * Checking, merging and confirming what `covel.lock.yaml` holds. Every entry is
 * checked alone, by reading the package as a game would. So a mistake always
 * belongs to one sentence, and none can lean on the counter of another.
 */
import {
  buildLibrary,
  formatRuleLock,
  loadPackage,
  LOCK_FILE,
  normalizeSentence,
  readRawRuleLock,
  stuckTriggers,
} from "../items/index.js";
import {
  formatRef,
  idFromName,
  isItemId,
  numberedId,
  parseRef,
} from "../refs.js";
import type {
  Json,
  LoadedPackage,
  LoadedRule,
  LockEffectEntry,
  LockRuleEntry,
  PackageFiles,
  PackageInfo,
  Problem,
} from "../types.js";
import { isRecord } from "../values.js";
import { formatTranslationFailure, pickPlainLanguage } from "./describe.js";

export type RawRuleItem = Readonly<Record<string, Json>>;

export interface ConfirmFailure {
  readonly number: number;
  readonly sentence: string;
  readonly errors: readonly string[];
}

interface Failed {
  readonly ok: false;
  readonly error: string;
}

export interface RuleLockUpdate {
  readonly ok: true;
  /** False when there is nothing to write. */
  readonly changed: boolean;
  readonly lockYaml: string;
  readonly package: LoadedPackage;
}

export type MergeRuleLockResult = RuleLockUpdate | Failed;

export type ConfirmRulesResult =
  /** `confirmed`: numbers of the rules, from 1. */
  | (RuleLockUpdate & { readonly confirmed: readonly number[] })
  | (Failed & { readonly failures?: readonly ConfirmFailure[] });

/** An answer for one sentence, and what the lock said about it when it was asked. */
export interface RuleTranslation {
  readonly before: LockRuleEntry | undefined;
  readonly entry: LockRuleEntry;
}

export interface OpenRuleLock {
  readonly ok: true;
  readonly pkg: LoadedPackage;
  readonly info: PackageInfo;
  /** The first thing in the author's files that cannot be read. */
  readonly unreadable: string | undefined;
  /** Every name in the author's items, also of what they refer to in vain. */
  readonly authorNames: ReadonlySet<string>;
  readonly entryOf: (rule: LoadedRule) => LockRuleEntry | undefined;
  /** Entries whose sentence is gone. */
  readonly stale: readonly LockRuleEntry[];
  /** Existing effect entries in the lock, preserved untouched when rewriting rules. */
  readonly effects: readonly LockEffectEntry[];
  /** What is wrong with the items of one rule, as if only that one was confirmed. */
  readonly check: (
    rule: LoadedRule,
    items: readonly RawRuleItem[] | undefined,
  ) => string[];
  /** Which rules can never act once all of these are in force, by normalized sentence. */
  readonly stuck: (
    entries: Iterable<LockRuleEntry>,
  ) => ReadonlyMap<string, StuckRule>;
}

/** A rule that waits for a value which nothing ever sets. */
export interface StuckRule {
  /** Whether that is so for only some of its triggers. */
  readonly partly: boolean;
  /** Refs of the states it waits for. */
  readonly states: readonly string[];
}

const fail = (error: string): Failed => ({ ok: false, error });

export function openRuleLock(
  files: PackageFiles,
  withPackages: readonly LoadedPackage[] = [],
): OpenRuleLock | Failed {
  const pkg = loadPackage(files);
  const { info } = pkg;
  if (!info) {
    const first = pkg.problems.find((p) => p.level === "error");
    return fail(first?.message ?? "package.yaml is missing or invalid");
  }
  const lockProblems: Problem[] = [];
  const lock = readRawRuleLock(files, info.id, lockProblems);
  if (!lock.ok) {
    const why = lockProblems[0] ? `: ${lockProblems[0].message}` : "";
    return fail(
      `${LOCK_FILE} is broken${why}. Fix or delete ${LOCK_FILE} and try again.`,
    );
  }

  const read = (lockYaml?: string) => {
    const own = new Map(files);
    if (lockYaml === undefined) own.delete(LOCK_FILE);
    else own.set(LOCK_FILE, lockYaml);
    const loaded = loadPackage(own);
    const library = buildLibrary([loaded, ...withPackages], {
      code: "unchecked",
    });
    const errors = library.problems.filter((p) => p.level === "error");
    return { loaded, library, errors };
  };
  const plain = read();
  const known = new Set(plain.errors.map(problemKey));

  const check: OpenRuleLock["check"] = (rule, items = []) => {
    const { sentence } = rule;
    const { loaded, library, errors } = read(
      formatRuleLock({
        rules: [{ sentence, confirmed: true, items }],
        effects: [],
      }),
    );
    if (!library.packages.some((p) => p.id === info.id))
      return errors.filter((p) => p.package === info.id).map(formatProblem);
    const fresh = errors.filter((p) => !known.has(problemKey(p)));
    if (fresh.length > 0) return [...new Set(fresh.map(formatProblem))];

    const own = loaded.rules.find((r) => r.sentence === sentence)?.items ?? [];
    const found = own.some((i) => i.type === "trigger")
      ? []
      : ['needs at least one "trigger"'];
    const states = new Set<string>();
    for (const item of own) {
      if (item.type !== "state") continue;
      states.add(item.ref);
      // Adding to an empty value is refused, so such a counter never counts.
      if (item.initial === null)
        found.push(`state "${item.id}" needs a "value" to start with`);
    }
    for (const { ref } of own) {
      const item = library.items.get(ref);
      if (item?.type !== "trigger") continue;
      const actions = item.outcomes.flatMap((o) => o.do);
      if (actions.some((a) => a.kind === "reveal" && states.has(a.item)))
        found.push(
          `"${item.id}" cannot "reveal" the hidden state of this rule`,
        );
    }
    return found;
  };

  const preservedEffects: LockEffectEntry[] = lock.effects.map(
    ({ line: _line, ...entry }) => entry,
  );

  const stuck: OpenRuleLock["stuck"] = (some) => {
    const rules = [...some]
      .filter((e) => e.items)
      .map((e) => ({ ...e, confirmed: true }));
    const { loaded, library } = read(
      formatRuleLock({ rules, effects: preservedEffects }),
    );
    const coded = new Set(
      [loaded, ...withPackages].filter((p) => p.hasCode).map((p) => p.info?.id),
    );
    const found = new Map(
      stuckTriggers(library.items, (id) => coded.has(id))
        .filter((s) => s.kind === "trigger")
        .map((s) => [s.trigger.ref, s.states] as const),
    );
    const out = new Map<string, StuckRule>();
    for (const { sentence, items } of loaded.rules) {
      const own = items.filter((i) => i.type === "trigger");
      const waiting = own.filter((i) => found.has(i.ref));
      if (waiting.length === 0) continue;
      out.set(normalizeSentence(sentence), {
        partly: waiting.length < own.length,
        states: [...new Set(waiting.flatMap((i) => found.get(i.ref)!))],
      });
    }
    return out;
  };

  const entries = new Map(
    lock.entries.map((e) => [normalizeSentence(e.sentence), e]),
  );
  const seen = new Set(pkg.rules.map((r) => normalizeSentence(r.sentence)));
  const unreadable = plain.loaded.problems.find((p) => p.level === "error");
  return {
    ok: true,
    pkg,
    info,
    unreadable:
      unreadable && `${unreadable.file}: ${formatProblem(unreadable)}`,
    authorNames: wordsIn(plain.loaded.items),
    entryOf: (rule) => entries.get(normalizeSentence(rule.sentence)),
    stale: lock.entries.filter((e) => !seen.has(normalizeSentence(e.sentence))),
    effects: preservedEffects,
    check,
    stuck,
  };
}

export interface RuleFindings {
  readonly errors: readonly string[];
  readonly stuck?: StuckRule;
}

/** What is wrong with the translated rules of a package, by index in `rules`. */
export function checkLockRules(
  files: PackageFiles,
  withPackages?: readonly LoadedPackage[],
): Map<number, RuleFindings> {
  const out = new Map<number, RuleFindings>();
  const lock = openRuleLock(files, withPackages);
  if (!lock.ok) return out;
  const { rules } = lock.pkg;
  const allStuck = lock.stuck(rules.flatMap((r) => lock.entryOf(r) ?? []));
  rules.forEach((rule, i) => {
    const items = lock.entryOf(rule)?.items;
    const errors = items ? lock.check(rule, items) : [];
    const stuck = allStuck.get(normalizeSentence(rule.sentence));
    if (errors.length > 0 || stuck)
      out.set(i, { errors, ...(stuck ? { stuck } : {}) });
  });
  return out;
}

/**
 * Puts new translations, by normalized sentence, into the lock of the package as
 * it is now, which may have changed since they were asked for.
 */
export function mergeRuleLock(options: {
  readonly files: PackageFiles;
  readonly withPackages?: readonly LoadedPackage[];
  readonly translations: ReadonlyMap<string, RuleTranslation>;
}): MergeRuleLockResult {
  const lock = openRuleLock(options.files, options.withPackages);
  if (!lock.ok) return lock;
  const { info } = lock;

  const plan = lock.pkg.rules.map((rule) => {
    const entry = lock.entryOf(rule);
    const answer = options.translations.get(normalizeSentence(rule.sentence));
    // Somebody else dealt with it in the meantime: that stands.
    const stands = answer && !sameEntry(answer.before, entry);
    return { rule, entry, fresh: stands ? undefined : answer?.entry };
  });
  // Their sentences may only be out of sight while a file cannot be read.
  const stale = lock.unreadable ? lock.stale : [];
  const taken = new Set([
    ...lock.authorNames,
    ...wordsIn(plan.filter((p) => !p.fresh).map((p) => p.entry?.items)),
    ...wordsIn(stale.map((e) => e.items)),
  ]);
  const next = plan.map(({ rule, entry, fresh }) => {
    if (!fresh?.items) return fresh ?? entry;
    const { sentence } = rule;
    const items = renameRuleItems(fresh.items, taken, info.id);
    const errors = lock.check(rule, items);
    if (errors.length === 0) return { sentence, confirmed: false, items };
    const language = pickPlainLanguage(info.language, sentence);
    const missing = formatTranslationFailure(errors.join("; "), language);
    return { sentence, missing };
  });
  return updated(options.files, lock, [...next, ...stale]);
}

/** Puts pending rules in force, all of the chosen ones or none. */
export function confirmRules(
  files: PackageFiles,
  selector: "all" | readonly number[],
  withPackages?: readonly LoadedPackage[],
): ConfirmRulesResult {
  const lock = openRuleLock(files, withPackages);
  if (!lock.ok) return lock;
  const { rules } = lock.pkg;

  const confirmed =
    selector === "all"
      ? rules.flatMap((r, i) => (r.status === "pending" ? [i + 1] : []))
      : [...new Set(selector)].sort((a, b) => a - b);
  const failures: ConfirmFailure[] = [];
  for (const number of confirmed) {
    const rule = rules[number - 1];
    if (!rule)
      return fail(
        `rule number ${number} is out of range (package has ${rules.length})`,
      );
    if (rule.status !== "pending")
      return fail(
        `rule #${number} is ${rule.status}, not pending; only pending rules can be confirmed`,
      );
    const errors = lock.check(rule, lock.entryOf(rule)?.items);
    if (errors.length > 0)
      failures.push({ number, sentence: rule.sentence, errors });
  }
  if (failures.length > 0) {
    const error = failures
      .map((f) => `rule #${f.number}: ${f.errors.join("; ")}`)
      .join("\n");
    return { ...fail(error), failures };
  }

  const chosen = new Set(confirmed);
  const next = rules.map((rule, i) => {
    const entry = lock.entryOf(rule);
    return entry && chosen.has(i + 1) ? { ...entry, confirmed: true } : entry;
  });
  return { ...updated(files, lock, [...next, ...lock.stale]), confirmed };
}

function updated(
  files: PackageFiles,
  lock: OpenRuleLock,
  entries: readonly (LockRuleEntry | undefined)[],
): RuleLockUpdate {
  const rules = entries.filter((e) => e !== undefined);
  const lockYaml = formatRuleLock({ rules, effects: lock.effects });
  const before = files.get(LOCK_FILE);
  const changed =
    before === undefined
      ? rules.length > 0 || lock.effects.length > 0
      : before !== lockYaml;
  return {
    ok: true,
    changed,
    lockYaml,
    package: changed
      ? loadPackage(new Map([...files, [LOCK_FILE, lockYaml]]))
      : lock.pkg,
  };
}

/**
 * Gives the items of one rule IDs that are not `taken` yet, and adds them there.
 * Conditions and changes follow a renamed state; `reveal` does not, because it
 * can only mean an item the author wrote.
 */
export function renameRuleItems(
  items: readonly RawRuleItem[],
  taken: Set<string>,
  pkgId: string,
): RawRuleItem[] {
  const words = wordsIn(items);
  const ownStates = new Set<string>();
  const renames = new Map<string, string>();
  const named = items.map((raw) => {
    const id = effectiveItemId(raw);
    // Written out, so that the lock shows every ID that is in use.
    const item = id ? { ...raw, id } : raw;
    const isState = typeOf(raw) === "state";
    // Two states of the same name: nobody knows which one is meant. Leave the
    // duplicate for the check.
    if (!id || (isState && ownStates.has(id))) return item;
    if (isState) ownStates.add(id);
    if (!taken.has(id)) {
      taken.add(id);
      return item;
    }
    let n = 2;
    while (taken.has(numberedId(id, n)) || words.has(numberedId(id, n))) n++;
    const next = numberedId(id, n);
    taken.add(next);
    if (isState) renames.set(id, next);
    return { ...item, id: next };
  });
  if (renames.size === 0) return named;

  const rename = (key: string) => {
    const parsed = parseRef(key);
    const next = parsed && renames.get(parsed.id);
    const foreign = parsed?.package !== undefined && parsed.package !== pkgId;
    return next && !foreign ? formatRef({ ...parsed, id: next }) : key;
  };
  return named.map((item) =>
    typeOf(item) === "trigger"
      ? (renameStateKeys(item, rename) as RawRuleItem)
      : item,
  );
}

const NAMES_STATES = new Set(["when", "set", "add"]);
const GROUPS = new Set(["all", "any", "not"]);
const OTHER_TESTS = new Set(["has", "at", "turn"]);

/** States are only ever named by the keys in `when`, `set` and `add`. */
function renameStateKeys(
  raw: Json,
  rename: (key: string) => string,
  names = false,
): Json {
  if (Array.isArray(raw))
    return raw.map((entry) => renameStateKeys(entry, rename, names));
  if (!isRecord(raw)) return raw;
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => {
      if (names && !GROUPS.has(key))
        return [OTHER_TESTS.has(key) ? key : rename(key), value];
      return [
        key,
        renameStateKeys(value, rename, names || NAMES_STATES.has(key)),
      ];
    }),
  );
}

/** Every word in it that could be an ID; some words too many do no harm. */
const wordsIn = (value: unknown): Set<string> =>
  new Set(JSON.stringify(value).match(/[\p{L}\p{M}\p{N}_-]+/gu));

const sameEntry = (
  a: LockRuleEntry | undefined,
  b: LockRuleEntry | undefined,
): boolean =>
  formatRuleLock({ rules: a ? [a] : [], effects: [] }) ===
  formatRuleLock({ rules: b ? [b] : [], effects: [] });

const typeOf = (raw: RawRuleItem) =>
  typeof raw.type === "string" ? raw.type.trim() : undefined;

function effectiveItemId(raw: RawRuleItem): string {
  if (typeof raw.id === "string" && isItemId(raw.id)) return raw.id;
  return typeof raw.name === "string" ? idFromName(raw.name) : "";
}

const problemKey = (p: Problem): string =>
  JSON.stringify([p.package, p.file, p.line, p.item, p.field, p.message]);

function formatProblem(p: Problem): string {
  const target = [p.item, p.field].filter(Boolean).join(".");
  const hint = p.hint ? ` (${p.hint})` : "";
  return `${target ? `${target}: ` : ""}${p.message}${hint}`;
}
