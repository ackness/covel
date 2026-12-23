/**
 * Checking, merging and confirming what `covel.lock.yaml` holds for both
 * `type: rule` sentences and `effect` fields of typed items. Every entry is
 * checked alone, by reading the package as a game would. So a mistake always
 * belongs to one sentence, and none can lean on the counter of another.
 */
import {
  agentWritableStates,
  assembleLibrary,
  effectSentenceInItem,
  formatRuleLock,
  loadMinePackage,
  loadPackage,
  LOCK_FILE,
  readRawRuleLock,
  sanitizePluginProblem,
  stuckTriggers,
} from "../items/index.js";
import type {
  Library,
  LoadedPackage,
  LockEffectEntry,
  LockRuleEntry,
  PackageFiles,
  PackageInfo,
  Problem,
  TriggerItem,
} from "../types.js";
import {
  collectOriginalSentences,
  formatTranslationFailure,
  pickPlainLanguage,
} from "./describe.js";
import { renameRuleItems, wordsIn } from "./rename.js";
import {
  discoverEffects,
  effectKey,
  effectToSentence,
  entryToCandidate,
  ruleKey,
  ruleToSentence,
  sameEntry,
  type LockCandidate,
  type LockEntry,
  type RuleSentence,
} from "./sentences.js";

export interface ConfirmFailure {
  readonly number: number;
  readonly kind: "rule" | "effect";
  readonly sentence: string;
  readonly errors: readonly string[];
}

interface Failed {
  readonly ok: false;
  readonly error: string;
  readonly loadErrors?: readonly Problem[];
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
  /** `confirmed`: numbers in the unified list (rules then effects), from 1. */
  | (RuleLockUpdate & { readonly confirmed: readonly number[] })
  | (Failed & { readonly failures?: readonly ConfirmFailure[] });

/** An answer for one sentence, and what the lock said about it when it was asked. */
export interface RuleTranslation {
  readonly before: LockEntry | undefined;
  readonly entry: LockEntry;
}

interface CheckSentenceOptions {
  /** Replace errors from other packages with a generic message so secrets never leak to models. */
  readonly redactForeign?: boolean;
}

export interface OpenRuleLock {
  readonly ok: true;
  readonly pkg: LoadedPackage;
  readonly info: PackageInfo;
  /** Source load errors across the target package (excluding lock) and every `--with` package. */
  readonly loadErrors: readonly Problem[];
  /** Every name in the author's items and existing lock effects. */
  readonly authorNames: ReadonlySet<string>;
  /** Unified list: rules first, then effects in item order then type field order. */
  readonly sentences: readonly RuleSentence[];
  readonly entryOf: (sentence: RuleSentence) => LockEntry | undefined;
  /** Rule entries whose sentence is gone. */
  readonly staleRules: readonly LockRuleEntry[];
  /** Original lock effects in file order. */
  readonly rawEffects: readonly LockEffectEntry[];
  /** Keys of entries in `rawEffects` whose sentence is no longer present in source. */
  readonly staleEffectKeys: ReadonlySet<string>;
  /** Count of lock effects still in source that are currently unused (unloaded or non-effect type). */
  readonly inactiveEffects: number;
  /** Package IDs in `suggests` that are not currently active. */
  readonly missingSuggests: readonly string[];
  /** What is wrong with one rule or effect, as if only that one was confirmed. */
  readonly check: (
    sentence: RuleSentence,
    candidate: LockCandidate,
    opts?: CheckSentenceOptions,
  ) => string[];
  /** Which sentences can never act once all of these are in force, by sentence key. */
  readonly stuck: (
    entries: Iterable<LockEntry>,
  ) => ReadonlyMap<string, StuckRule>;
}

/** A rule or effect that waits for a value which nothing ever sets. */
export interface StuckRule {
  /** Whether that is so for only some of its triggers. */
  readonly partly: boolean;
  /** Refs of the states it waits for. */
  readonly states: readonly string[];
}

export interface RuleFindings {
  readonly errors: readonly string[];
  readonly stuck?: StuckRule;
}

export interface RuleLockInspection {
  readonly package: LoadedPackage;
  readonly library: Library;
  /** Pre-replacement world triggers so `replaces` renders before vs after cleanly. */
  readonly originals?: ReadonlyMap<string, TriggerItem>;
  /** Safe public source sentences for replaceable world triggers. */
  readonly originalSentences?: ReadonlyMap<string, string>;
  readonly sentences: readonly RuleSentence[];
  readonly findings: ReadonlyMap<number, RuleFindings>;
  /** Lock effect entries still in source that are currently unused. */
  readonly inactiveEffects: number;
  readonly missingSuggests: readonly string[];
  /** Source load errors across the target package (excluding lock) and `--with` packages. */
  readonly loadErrors: readonly Problem[];
}

const fail = (error: string): Failed => ({ ok: false, error });

export function openRuleLock(
  files: PackageFiles,
  withPackages: readonly LoadedPackage[] = [],
  opts?: { readonly allowMine?: boolean },
): OpenRuleLock | Failed {
  const loadPkg = opts?.allowMine ? loadMinePackage : loadPackage;
  const pkg = loadPkg(files);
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
    const loaded = loadPkg(own);
    const assembled = assembleLibrary([loaded, ...withPackages], {
      code: "unchecked",
    });
    const { library, originals, replacements } = assembled;
    const errors = library.problems.filter((p) => p.level === "error");
    return { loaded, library, originals, replacements, errors };
  };
  const plain = read();
  const known = new Set(plain.errors.map(problemKey));
  const loadErrors = collectLoadErrors(plain.loaded, withPackages);

  const ruleEntries = new Map<string, LockRuleEntry>(
    lock.entries.map(({ line: _line, ...e }) => [ruleKey(e.sentence), e]),
  );
  const rawEffects: LockEffectEntry[] = lock.effects.map(
    ({ line: _line, ...entry }) => entry,
  );
  const effectEntries = new Map<string, LockEffectEntry>(
    rawEffects.map((e) => [effectKey(e.item, e.field, e.sentence), e]),
  );

  const activeEffects = discoverEffects(
    plain.loaded,
    plain.library,
    effectEntries,
    info.kind,
  );
  const activeEffectByKey = new Map(
    activeEffects.map((e) => [effectKey(e.itemId, e.field, e.sentence), e]),
  );
  const sentences: RuleSentence[] = [
    ...pkg.rules.map(ruleToSentence),
    ...activeEffects.map(effectToSentence),
  ];

  const readIsolated = (lockYaml: string, redactForeign: boolean) => {
    const res = read(lockYaml);
    if (!res.library.packages.some((p) => p.id === info.id)) {
      return {
        ...res,
        freshErrors: res.errors
          .filter((p) => p.package === info.id)
          .map(formatProblem),
      };
    }
    // When redacting foreign details, missing replacement targets (which degrade
    // to a notice in normal loads) must match secret-target errors verbatim.
    const fresh = res.library.problems.filter(
      (p) =>
        (p.level === "error" ||
          (redactForeign &&
            p.package === info.id &&
            p.field === "replaces" &&
            p.message.endsWith("does not exist; skipping this replacement"))) &&
        !known.has(problemKey(p)),
    );
    return {
      ...res,
      freshErrors: [
        ...new Set(
          fresh.map((p) => formatCheckProblem(p, info.id, redactForeign)),
        ),
      ],
    };
  };

  const check: OpenRuleLock["check"] = (sentence, candidate, opts) => {
    const redact = opts?.redactForeign === true;
    if (sentence.kind === "rule") {
      const items = candidate.kind === "rule" ? (candidate.items ?? []) : [];
      const { loaded, library, replacements, freshErrors } = readIsolated(
        formatRuleLock({
          rules: [{ sentence: sentence.sentence, confirmed: true, items }],
          effects: [],
        }),
        redact,
      );
      if (freshErrors.length > 0) return freshErrors;

      const own =
        loaded.rules.find((r) => r.sentence === sentence.sentence)?.items ?? [];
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
      for (const raw of own) {
        if (raw.type !== "trigger") continue;
        const lookupRef = raw.replaces ?? raw.ref;
        const matchedCand =
          raw.replaces !== undefined
            ? replacements
                .get(raw.replaces)
                ?.find((c) => c.sourceRef === raw.ref)?.trigger
            : undefined;
        const item =
          matchedCand ??
          (() => {
            const foundItem = library.items.get(lookupRef);
            return foundItem?.type === "trigger" &&
              foundItem.package === info.id
              ? foundItem
              : undefined;
          })();
        if (!item) {
          if (raw.replaces !== undefined) {
            found.push(
              redact
                ? `${raw.id}.replaces: target is not available`
                : `replaced trigger "${raw.replaces}" is not available`,
            );
          }
          continue;
        }
        const actions = item.outcomes.flatMap((o) => o.do);
        if (actions.some((a) => a.kind === "reveal" && states.has(a.item)))
          found.push(
            `"${raw.id}" cannot "reveal" the hidden state of this rule`,
          );
      }
      return found;
    }

    const eff = sentence.effect;
    const rawEffect =
      candidate.kind === "effect" ? candidate.effect : undefined;
    if (!rawEffect) return ['missing "effect" definition'];
    const { library, freshErrors } = readIsolated(
      formatRuleLock({
        rules: [],
        effects: [
          {
            item: eff.itemId,
            field: eff.field,
            sentence: eff.sentence,
            ...(eff.after !== undefined ? { after: eff.after } : {}),
            confirmed: true,
            effect: rawEffect,
          },
        ],
      }),
      redact,
    );
    if (freshErrors.length > 0) return freshErrors;

    const item = library.items.get(eff.itemRef);
    if (item?.type !== "other" || !item.effects?.[eff.field]) {
      return ["effect did not load cleanly"];
    }
    return [];
  };

  const stuck: OpenRuleLock["stuck"] = (some) => {
    const rules: LockRuleEntry[] = [];
    const effects: LockEffectEntry[] = [];
    for (const item of some) {
      if (item.kind === "rule") {
        if (item.entry.items) rules.push({ ...item.entry, confirmed: true });
      } else if (item.entry.effect) {
        const active = activeEffectByKey.get(
          effectKey(item.entry.item, item.entry.field, item.entry.sentence),
        );
        const { after: _oldAfter, ...rest } = item.entry;
        const nextAfter = active ? active.after : item.entry.after;
        effects.push({
          ...rest,
          ...(nextAfter !== undefined ? { after: nextAfter } : {}),
          confirmed: true,
        });
      }
    }
    const { loaded, library, replacements } = read(
      formatRuleLock({ rules, effects }),
    );
    const coded = new Set(
      [loaded, ...withPackages].filter((p) => p.hasCode).map((p) => p.info?.id),
    );
    const allStuck = stuckTriggers(
      library.items,
      (id) => coded.has(id),
      agentWritableStates(library.runtimes),
    );
    // Only attribute stuck diagnostics to this package's own active candidate triggers
    // (when competing replacements leave the world's original trigger in place, skip it).
    const foundTriggers = new Map(
      allStuck
        .filter(
          (s): s is Extract<typeof s, { kind: "trigger" }> =>
            s.kind === "trigger" && s.trigger.package === info.id,
        )
        .map((s) => [s.trigger.ref, s] as const),
    );
    const out = new Map<string, StuckRule>();
    for (const { sentence, items } of loaded.rules) {
      const own = items.filter((i) => i.type === "trigger");
      const waiting = own.flatMap((i) => {
        const entry = foundTriggers.get(i.replaces ?? i.ref);
        if (!entry) return [];
        if (i.replaces !== undefined) {
          const cand = replacements
            .get(i.replaces)
            ?.find((c) => c.sourceRef === i.ref);
          if (!cand || cand.trigger !== entry.trigger) return [];
        }
        return [entry.states];
      });
      if (waiting.length === 0) continue;
      out.set(ruleKey(sentence), {
        partly: waiting.length < own.length,
        states: [...new Set(waiting.flat())],
      });
    }
    for (const entry of allStuck) {
      if (entry.kind !== "effect" || entry.item.package !== info.id) continue;
      const active = activeEffects.find(
        (e) => e.itemId === entry.item.id && e.field === entry.field,
      );
      if (!active) continue;
      out.set(effectKey(active.itemId, active.field, active.sentence), {
        partly: false,
        states: entry.states,
      });
    }
    return out;
  };

  const seenRules = new Set(pkg.rules.map((r) => ruleKey(r.sentence)));
  const staleRules: LockRuleEntry[] = lock.entries
    .filter((e) => !seenRules.has(ruleKey(e.sentence)))
    .map(({ line: _line, ...entry }) => entry);

  const activePkgIds = new Set(plain.library.packages.map((p) => p.id));
  const ownItemsById = new Map(plain.loaded.items.map((i) => [i.id, i]));

  const staleEffectKeys = new Set<string>();
  let inactiveEffects = 0;
  for (const entry of rawEffects) {
    const key = effectKey(entry.item, entry.field, entry.sentence);
    if (activeEffectByKey.has(key)) continue;
    // Staleness depends only on the source package; any sentence still in source stays verbatim.
    if (!effectSentenceInItem(entry, ownItemsById.get(entry.item))) {
      staleEffectKeys.add(key);
    } else if (entry.effect !== undefined) {
      inactiveEffects++;
    }
  }

  return {
    ok: true,
    pkg,
    info,
    loadErrors,
    authorNames: new Set([
      ...wordsIn(plain.loaded.items),
      ...wordsIn(rawEffects.map((e) => e.effect)),
    ]),
    sentences,
    entryOf: (sentence) => {
      if (sentence.kind === "rule") {
        const entry = ruleEntries.get(sentence.key);
        return entry ? { kind: "rule", entry } : undefined;
      }
      const entry = effectEntries.get(sentence.key);
      return entry ? { kind: "effect", entry } : undefined;
    },
    staleRules,
    rawEffects,
    staleEffectKeys,
    inactiveEffects,
    missingSuggests: info.suggests.filter((id) => !activePkgIds.has(id)),
    check,
    stuck,
  };
}

/** Inspects all rules and active effects of a package for listing and reporting. */
export function inspectRuleLock(
  files: PackageFiles,
  withPackages: readonly LoadedPackage[] = [],
): RuleLockInspection {
  const lock = openRuleLock(files, withPackages);
  if (lock.ok) {
    const assembled = assembleLibrary([lock.pkg, ...withPackages], {
      code: "unchecked",
    });
    return {
      package: lock.pkg,
      library: assembled.library,
      originals: assembled.originals,
      originalSentences: collectOriginalSentences(
        assembled.active.values(),
        assembled.library,
        assembled.originals,
      ),
      sentences: lock.sentences,
      findings: checkLockSentences(lock),
      inactiveEffects: lock.inactiveEffects,
      missingSuggests: lock.missingSuggests,
      loadErrors: lock.loadErrors,
    };
  }

  const pkg = loadPackage(files);
  const assembled = assembleLibrary([pkg, ...withPackages], {
    code: "unchecked",
  });
  const library = assembled.library;
  const activePkgIds = new Set(library.packages.map((p) => p.id));
  const missingSuggests =
    pkg.info?.suggests.filter((id) => !activePkgIds.has(id)) ?? [];

  let sentences: RuleSentence[] = pkg.rules.map(ruleToSentence);
  let loadErrors: Problem[];
  if (pkg.info) {
    const own = new Map(files);
    own.delete(LOCK_FILE);
    const plainLoaded = loadPackage(own);
    const plainLib = assembleLibrary([plainLoaded, ...withPackages], {
      code: "unchecked",
    }).library;
    const effects = discoverEffects(
      plainLoaded,
      plainLib,
      new Map(),
      pkg.info.kind,
    );
    sentences = [...sentences, ...effects.map(effectToSentence)];
    loadErrors = collectLoadErrors(plainLoaded, withPackages);
  } else {
    loadErrors = collectLoadErrors(pkg, withPackages);
  }
  return {
    package: pkg,
    library,
    originals: assembled.originals,
    originalSentences: collectOriginalSentences(
      assembled.active.values(),
      library,
      assembled.originals,
    ),
    sentences,
    findings: new Map(),
    inactiveEffects: 0,
    missingSuggests,
    loadErrors,
  };
}

function checkLockSentences(lock: OpenRuleLock): Map<number, RuleFindings> {
  const out = new Map<number, RuleFindings>();
  const allEntries = lock.sentences.flatMap((s) => lock.entryOf(s) ?? []);
  const allStuck = lock.stuck(allEntries);
  lock.sentences.forEach((sentence, i) => {
    const entry = lock.entryOf(sentence);
    const candidate = entry ? entryToCandidate(entry) : undefined;
    const errors = candidate ? lock.check(sentence, candidate) : [];
    const stuck = allStuck.get(sentence.key);
    if (errors.length > 0 || stuck) {
      out.set(i, { errors, ...(stuck ? { stuck } : {}) });
    }
  });
  return out;
}

/**
 * Puts new translations, by sentence key, into the lock of the package as
 * it is now, which may have changed since they were asked for.
 */
export function mergeRuleLock(options: {
  readonly files: PackageFiles;
  readonly withPackages?: readonly LoadedPackage[];
  readonly translations: ReadonlyMap<string, RuleTranslation>;
}): MergeRuleLockResult {
  return mergeRuleLockInternal(options);
}

/** Internal entry allowing the reserved `MINE` package and extra taken IDs. */
export function mergeRuleLockInternal(
  options: {
    readonly files: PackageFiles;
    readonly withPackages?: readonly LoadedPackage[];
    readonly translations: ReadonlyMap<string, RuleTranslation>;
  },
  internal?: {
    readonly allowMine?: boolean;
    readonly extraTakenNames?: ReadonlySet<string>;
  },
): MergeRuleLockResult {
  const lock = openRuleLock(options.files, options.withPackages, {
    allowMine: internal?.allowMine,
  });
  if (!lock.ok) return lock;
  if (lock.loadErrors.length > 0) {
    return {
      ...fail(formatLoadErrors(lock.loadErrors)),
      loadErrors: lock.loadErrors,
    };
  }
  const { info } = lock;

  const plan = lock.sentences.map((sentence) => {
    const entry = lock.entryOf(sentence);
    const answer = options.translations.get(sentence.key);
    // Somebody else dealt with it in the meantime: that stands.
    const stands = answer && !sameEntry(answer.before, entry);
    return { sentence, entry, fresh: stands ? undefined : answer?.entry };
  });

  const rulePlans = plan.filter((p) => p.sentence.kind === "rule");
  const effectPlans = plan.filter((p) => p.sentence.kind === "effect");

  // Existing lock effects are already in `lock.authorNames`; only add newly translated effects.
  const taken = new Set([
    ...lock.authorNames,
    ...(internal?.extraTakenNames ?? []),
    ...wordsIn(
      rulePlans
        .filter((p) => !p.fresh)
        .map((p) =>
          p.entry?.kind === "rule" ? p.entry.entry.items : undefined,
        ),
    ),
    ...wordsIn(
      effectPlans.map((p) =>
        p.fresh?.kind === "effect" ? p.fresh.entry.effect : undefined,
      ),
    ),
  ]);

  const nextRules = rulePlans.map(({ sentence, entry, fresh }) => {
    const existing = entry?.kind === "rule" ? entry.entry : undefined;
    const incoming = fresh?.kind === "rule" ? fresh.entry : undefined;
    if (!incoming?.items) return incoming ?? existing;
    const items = renameRuleItems(incoming.items, taken, info.id);
    const errors = lock.check(
      sentence,
      { kind: "rule", items },
      { redactForeign: true },
    );
    if (errors.length === 0)
      return { sentence: sentence.sentence, confirmed: false, items };
    const language = pickPlainLanguage(info.language, sentence.sentence);
    const missing = formatTranslationFailure(errors.join("; "), language);
    return { sentence: sentence.sentence, missing };
  });

  const freshEffects = new Map<string, LockEffectEntry>();
  for (const { sentence, fresh } of effectPlans) {
    const incoming = fresh?.kind === "effect" ? fresh.entry : undefined;
    if (!incoming) continue;
    if (!incoming.effect) {
      freshEffects.set(sentence.key, incoming);
      continue;
    }
    const eff = (sentence as Extract<RuleSentence, { kind: "effect" }>).effect;
    const errors = lock.check(
      sentence,
      { kind: "effect", effect: incoming.effect },
      { redactForeign: true },
    );
    const base = {
      item: eff.itemId,
      field: eff.field,
      sentence: eff.sentence,
      ...(eff.after !== undefined ? { after: eff.after } : {}),
    };
    if (errors.length === 0) {
      freshEffects.set(sentence.key, {
        ...base,
        confirmed: false,
        effect: incoming.effect,
      });
    } else {
      const language = pickPlainLanguage(info.language, eff.sentence);
      const missing = formatTranslationFailure(
        errors.join("; "),
        language,
        "effect",
      );
      freshEffects.set(sentence.key, { ...base, missing });
    }
  }

  // Keep existing effect order in-place, prune stale entries, and append new ones in discovery order.
  const placed = new Set<string>();
  const nextEffects: LockEffectEntry[] = [];
  for (const entry of lock.rawEffects) {
    const key = effectKey(entry.item, entry.field, entry.sentence);
    if (lock.staleEffectKeys.has(key)) continue;
    const replacement = freshEffects.get(key);
    if (replacement) {
      placed.add(key);
      nextEffects.push(replacement);
    } else {
      nextEffects.push(entry);
    }
  }
  for (const { sentence } of effectPlans) {
    if (placed.has(sentence.key)) continue;
    const added = freshEffects.get(sentence.key);
    if (added) nextEffects.push(added);
  }

  return updated(
    options.files,
    lock,
    nextRules,
    nextEffects,
    internal?.allowMine,
  );
}

/** Puts pending rules and effects in force, all of the chosen ones or none. */
export function confirmRules(
  files: PackageFiles,
  selector: "all" | readonly number[],
  withPackages?: readonly LoadedPackage[],
): ConfirmRulesResult {
  const lock = openRuleLock(files, withPackages);
  if (!lock.ok) return lock;
  if (lock.loadErrors.length > 0) {
    return {
      ...fail(formatLoadErrors(lock.loadErrors)),
      loadErrors: lock.loadErrors,
    };
  }
  const { sentences } = lock;
  const hasEffects = sentences.some((s) => s.kind === "effect");

  const confirmed =
    selector === "all"
      ? sentences.flatMap((s, i) => (s.status === "pending" ? [i + 1] : []))
      : [...new Set(selector)].sort((a, b) => a - b);
  const failures: ConfirmFailure[] = [];
  for (const number of confirmed) {
    const sentence = sentences[number - 1];
    if (!sentence) {
      return fail(
        `${hasEffects ? "entry" : "rule"} number ${number} is out of range (package has ${sentences.length})`,
      );
    }
    if (sentence.status !== "pending") {
      const label = sentence.kind === "rule" ? "rule" : "effect";
      const target = hasEffects ? "entries" : "rules";
      return fail(
        `${label} #${number} is ${sentence.status}, not pending; only pending ${target} can be confirmed`,
      );
    }
    const entry = lock.entryOf(sentence);
    const candidate = entry ? entryToCandidate(entry) : undefined;
    const errors = candidate
      ? lock.check(sentence, candidate)
      : ["missing lock entry"];
    if (errors.length > 0) {
      failures.push({
        number,
        kind: sentence.kind,
        sentence: sentence.sentence,
        errors,
      });
    }
  }
  if (failures.length > 0) {
    const error = failures
      .map((f) => `${f.kind} #${f.number}: ${f.errors.join("; ")}`)
      .join("\n");
    return { ...fail(error), failures };
  }

  const chosen = new Set(confirmed);
  const nextRules: (LockRuleEntry | undefined)[] = [];
  const confirmedEffects = new Map<string, string | undefined>();
  sentences.forEach((sentence, i) => {
    const isChosen = chosen.has(i + 1);
    if (sentence.kind === "rule") {
      const entry = lock.entryOf(sentence);
      const ruleEntry = entry?.kind === "rule" ? entry.entry : undefined;
      nextRules.push(
        ruleEntry && isChosen ? { ...ruleEntry, confirmed: true } : ruleEntry,
      );
    } else if (isChosen) {
      confirmedEffects.set(sentence.key, sentence.effect.after);
    }
  });

  // Confirm touches only chosen effects in-place; all other effects stay verbatim and in order.
  const nextEffects = lock.rawEffects.map((entry) => {
    const key = effectKey(entry.item, entry.field, entry.sentence);
    if (!confirmedEffects.has(key)) return entry;
    const nextAfter = confirmedEffects.get(key);
    const { after: _oldAfter, ...rest } = entry;
    return {
      ...rest,
      ...(nextAfter !== undefined ? { after: nextAfter } : {}),
      confirmed: true,
    };
  });

  return {
    ...updated(files, lock, [...nextRules, ...lock.staleRules], nextEffects),
    confirmed,
  };
}

/** Clears every `confirmed: true` in `covel.lock.yaml` while preserving all translations. */
export function stripLockConfirmations(
  lockYaml: string,
  pkgId: string,
):
  | { readonly ok: true; readonly changed: boolean; readonly lockYaml: string }
  | { readonly ok: false; readonly error: string } {
  const problems: Problem[] = [];
  const parsed = readRawRuleLock(
    new Map([[LOCK_FILE, lockYaml]]),
    pkgId,
    problems,
  );
  if (!parsed.ok) {
    const why = problems[0] ? `: ${problems[0].message}` : "";
    return {
      ok: false,
      error: `${LOCK_FILE} is broken${why}. Fix or delete ${LOCK_FILE} and try again.`,
    };
  }
  const rules: LockRuleEntry[] = parsed.entries.map(({ line: _line, ...e }) =>
    e.confirmed === true ? { ...e, confirmed: false } : e,
  );
  const effects: LockEffectEntry[] = parsed.effects.map(
    ({ line: _line, ...e }) =>
      e.confirmed === true ? { ...e, confirmed: false } : e,
  );
  const next = formatRuleLock({ rules, effects });
  return { ok: true, changed: next !== lockYaml, lockYaml: next };
}

export function formatLoadErrors(errors: readonly Problem[]): string {
  const lines = errors.map((p) => {
    const pkg = p.package ? `[${p.package}] ` : "";
    const loc =
      p.file && p.line !== undefined
        ? `${p.file}:${p.line}`
        : (p.file ?? "<package>");
    return `${pkg}${loc}: ${formatProblem(p)}`;
  });
  return `Fix this first: ${lines.join("\n")}`;
}

function collectLoadErrors(
  plainLoaded: LoadedPackage,
  withPackages: readonly LoadedPackage[],
): Problem[] {
  const out: Problem[] = [];
  for (const p of plainLoaded.problems) {
    if (p.level === "error") out.push(p);
  }
  for (const wp of withPackages) {
    for (const p of wp.problems) {
      if (p.level === "error") out.push(p);
    }
  }
  return out;
}

function updated(
  files: PackageFiles,
  lock: OpenRuleLock,
  ruleEntries: readonly (LockRuleEntry | undefined)[],
  effectEntries: readonly (LockEffectEntry | undefined)[],
  allowMine = false,
): RuleLockUpdate {
  const rules = ruleEntries.filter((e) => e !== undefined);
  const effects = effectEntries.filter((e) => e !== undefined);
  const lockYaml = formatRuleLock({ rules, effects });
  const before = files.get(LOCK_FILE);
  const changed =
    before === undefined
      ? rules.length > 0 || effects.length > 0
      : before !== lockYaml;
  const loadPkg = allowMine ? loadMinePackage : loadPackage;
  return {
    ok: true,
    changed,
    lockYaml,
    package: changed
      ? loadPkg(new Map([...files, [LOCK_FILE, lockYaml]]))
      : lock.pkg,
  };
}

const problemKey = (p: Problem): string =>
  JSON.stringify([p.package, p.file, p.line, p.item, p.field, p.message]);

function formatCheckProblem(
  p: Problem,
  targetPkgId: string,
  redactForeign: boolean,
): string {
  if (!redactForeign) return formatProblem(p);
  if (p.package !== targetPkgId) {
    return p.package
      ? `it breaks something in package "${p.package}"`
      : "it breaks something in another package";
  }
  return formatProblem(sanitizePluginProblem(p, targetPkgId));
}

function formatProblem(p: Problem): string {
  const target = [p.item, p.field].filter(Boolean).join(".");
  const hint = p.hint ? ` (${p.hint})` : "";
  return `${target ? `${target}: ` : ""}${p.message}${hint}`;
}
