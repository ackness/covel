/**
 * Extension consent manifests, fixed-point active-package resolution, and
 * canonical data comparison for `game.pending()` and `game.agree()`.
 */
import {
  assembleLibrary,
  makeLibrary,
  normalizeSentence,
  type AssembledLibrary,
  type PreparedCode,
  type ResolvedReplacement,
} from "./items/index.js";
import { parseRef } from "./refs.js";
import {
  describeEffect,
  describeRuleItems,
  flatText,
  formatEffectWaitSuffix,
  mentionsAnySecret,
  pickPlainLanguage,
  secretLabel,
  type DescribeContext,
} from "./rules/index.js";
import { cmpRef } from "./state/index.js";
import type {
  Condition,
  Effect,
  Item,
  Json,
  Library,
  LoadedPackage,
  OtherItem,
  Problem,
  TriggerAction,
  TriggerItem,
} from "./types.js";
import { sameJson } from "./values.js";

/** One resolved cross-package change or replacement shown to the player. */
export interface ConsentItem {
  /** Human-readable plain-language description (for display only; never compared in `agree`). */
  readonly text: string;
  /** Canonical resolved rule data compared in `agree` and recorded in `packages.agreed`. */
  readonly data: Json;
}

/** One extension package that requires player consent before becoming active. */
export interface PendingPackage {
  readonly id: string;
  readonly name: string;
  readonly hasCode: boolean;
  /** Package IDs whose items this extension writes or replaces. */
  readonly targets: readonly string[];
  readonly items: readonly ConsentItem[];
}

/** One candidate extension in a replacement conflict for the same world trigger. */
export interface ReplaceChoiceOption {
  readonly package: string;
  readonly packageName: string;
  /** Human-readable plain-language description of this replacement. */
  readonly text: string;
  /** Canonical replacement data compared in `agree`. */
  readonly data: Json;
}

/** Two or more active or pending extensions replace the same world trigger. */
export interface ReplaceConflict {
  readonly target: string;
  readonly targetName: string;
  /** Plain-language description of the original world rule (secrets redacted). */
  readonly original: string;
  readonly options: readonly ReplaceChoiceOption[];
}

/** Snapshot returned by `game.pending()` and passed back to `game.agree()`. */
export interface PendingConsent {
  readonly revision: string;
  readonly packages: readonly PendingPackage[];
  readonly conflicts: readonly ReplaceConflict[];
}

export interface AgreeChoices {
  /** Subset of `manifest.packages` IDs to agree to (defaults to all listed). */
  readonly packages?: readonly string[];
  /** Explicit winner per conflicted target world trigger ref (`targetRef -> extPkgId`). */
  readonly replacing?: Readonly<Record<string, string>>;
}

export type AgreeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "stale" | "unsettled" | "conflict";
      readonly pending: PendingConsent;
      readonly message: string;
    };

export interface PackageConsent {
  readonly targets: readonly string[];
  readonly items: readonly ConsentItem[];
}

export interface ResolvedGameLibraries {
  /** Final active library (with unagreed extensions and their dependents excluded). */
  readonly active: AssembledLibrary;
  /** Pending consent packages and replacement conflicts as of `revision`. */
  readonly pending: PendingConsent;
}

function canonicalCondition(cond: Condition): Json {
  if ("all" in cond) return { all: cond.all.map(canonicalCondition) };
  if ("any" in cond) return { any: cond.any.map(canonicalCondition) };
  if ("not" in cond) return { not: canonicalCondition(cond.not) };
  if ("has" in cond) {
    return {
      has: {
        who: cond.has.who,
        thing: cond.has.thing,
        ...(cond.has.min !== undefined ? { min: cond.has.min } : {}),
        ...(cond.has.max !== undefined ? { max: cond.has.max } : {}),
      },
    };
  }
  if ("at" in cond) {
    return { at: { who: cond.at.who, place: cond.at.place } };
  }
  return {
    state: cond.state,
    test: {
      ...(cond.test.is !== undefined ? { is: cond.test.is } : {}),
      ...(cond.test.not !== undefined ? { not: cond.test.not } : {}),
      ...(cond.test.min !== undefined ? { min: cond.test.min } : {}),
      ...(cond.test.max !== undefined ? { max: cond.test.max } : {}),
      ...(cond.test.in !== undefined ? { in: [...cond.test.in] } : {}),
      ...(cond.test.has !== undefined ? { has: cond.test.has } : {}),
    },
  };
}

function canonicalAction(action: TriggerAction): Json {
  switch (action.kind) {
    case "set":
      return { kind: "set", state: action.state, value: action.value };
    case "add":
      return { kind: "add", state: action.state, value: action.value };
    case "give":
      return {
        kind: "give",
        thing: action.thing,
        from: action.from,
        to: action.to,
        count: action.count,
      };
    case "tell":
      return { kind: "tell", text: action.text };
    case "reveal":
      return { kind: "reveal", item: action.item };
    case "end":
      return { kind: "end", text: action.text };
    case "notice":
      return { kind: "notice", text: action.text };
    case "apply":
      return { kind: "apply", effect: action.effect };
  }
}

function canonicalOutcomes(trigger: TriggerItem): Json {
  return trigger.outcomes.map((o) => ({
    ...(o.if !== undefined ? { if: o.if } : {}),
    do: o.do.map(canonicalAction),
  }));
}

function canonicalTriggerData(trigger: TriggerItem): Json {
  return {
    kind: "trigger",
    ...(trigger.each !== undefined
      ? { each: { type: trigger.each.type, event: trigger.each.event } }
      : {}),
    ...(trigger.event !== undefined ? { event: trigger.event } : {}),
    ...(trigger.when !== undefined
      ? { when: canonicalCondition(trigger.when) }
      : {}),
    ...(trigger.repeat !== undefined ? { repeat: trigger.repeat } : {}),
    ...(trigger.chance !== undefined ? { chance: trigger.chance } : {}),
    ...(trigger.forbid !== undefined ? { forbid: trigger.forbid } : {}),
    outcomes: canonicalOutcomes(trigger),
  };
}

/**
 * Canonical data for a `replaces` trigger. Inherited fields are recorded as
 * flags rather than copying the world's AST, so secret world counters never
 * enter consent manifests or logs.
 */
function canonicalReplacementData(repl: ResolvedReplacement): Json {
  const tr = repl.trigger;
  return {
    kind: "replaces",
    target: repl.target,
    ...(repl.inherited.event
      ? { inheritedEvent: true }
      : tr.event !== undefined
        ? { event: tr.event }
        : {}),
    ...(repl.inherited.when
      ? { inheritedWhen: true }
      : tr.when !== undefined
        ? { when: canonicalCondition(tr.when) }
        : {}),
    ...(repl.inherited.repeat
      ? { inheritedRepeat: true }
      : tr.repeat !== undefined
        ? { repeat: tr.repeat }
        : {}),
    ...(repl.inherited.chance
      ? { inheritedChance: true }
      : tr.chance !== undefined
        ? { chance: tr.chance }
        : {}),
    ...(tr.forbid !== undefined ? { forbid: tr.forbid } : {}),
    outcomes: canonicalOutcomes(tr),
  };
}

function canonicalEffectData(
  item: OtherItem,
  field: string,
  effect: Effect,
  afterField: string | undefined,
  normEvents: readonly string[],
): Json {
  return {
    kind: "effect",
    item: item.ref,
    type: item.definedBy ?? "",
    field,
    ...(afterField !== undefined
      ? { after: afterField, events: [...normEvents] }
      : {}),
    ...(effect.when !== undefined
      ? { when: canonicalCondition(effect.when) }
      : {}),
    repeat: effect.repeat,
    do: effect.do.map(canonicalAction),
  };
}

function foreignWritePackages(
  actions: readonly TriggerAction[],
  pkgId: string,
): string[] {
  const out = new Set<string>();
  for (const a of actions) {
    if (a.kind === "set" || a.kind === "add") {
      const p = parseRef(a.state)?.package;
      if (p && p !== pkgId) out.add(p);
    } else if (a.kind === "give") {
      const p = parseRef(a.thing)?.package;
      if (p && p !== pkgId) out.add(p);
    }
  }
  return [...out].sort(cmpRef);
}

/** Collects every resolved cross-package write or replacement of plugin `pkgId`. */
export function collectConsentForPackage(
  pkgId: string,
  assembled: AssembledLibrary,
  language: string,
): PackageConsent {
  const pkg = assembled.active.get(pkgId);
  if (!pkg?.info || pkg.info.kind === "world") {
    return { targets: [], items: [] };
  }

  const lang = pickPlainLanguage(language, pkg.info.name);
  const secretText = secretLabel(lang);
  const allItems = [...assembled.library.items.values()];
  const descCtx: DescribeContext = {
    library: assembled.library,
    package: pkg,
    packageId: pkgId,
    language: lang,
    redactSecrets: true,
    originals: assembled.originals,
  };

  const targets = new Set<string>();
  const items: ConsentItem[] = [];

  // 1. Non-`replaces` triggers writing foreign states or things.
  const ownTriggers = allItems
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" && i.package === pkgId && i.replaces === undefined,
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));

  for (const tr of ownTriggers) {
    const touched = foreignWritePackages(
      tr.outcomes.flatMap((o) => o.do),
      pkgId,
    );
    if (touched.length === 0) continue;
    for (const p of touched) targets.add(p);
    items.push({
      text: describeRuleItems([tr], descCtx),
      data: canonicalTriggerData(tr),
    });
  }

  // 2. Resolved `replaces` triggers authored by `pkgId`.
  const ownRepls = [...assembled.replacements.values()]
    .flat()
    .filter((r) => r.package === pkgId)
    .sort((a, b) => cmpRef(a.target, b.target));

  for (const repl of ownRepls) {
    const targetPkg = parseRef(repl.target)?.package;
    if (targetPkg && targetPkg !== pkgId) targets.add(targetPkg);
    for (const p of foreignWritePackages(
      repl.trigger.outcomes.flatMap((o) => o.do),
      pkgId,
    )) {
      targets.add(p);
    }
    items.push({
      text: describeRuleItems([repl.trigger], descCtx),
      data: canonicalReplacementData(repl),
    });
  }

  // 3. Confirmed effects on items of `pkgId` writing foreign states or things.
  const ownOthers = allItems
    .filter(
      (i): i is OtherItem =>
        i.type === "other" &&
        i.package === pkgId &&
        i.definedBy !== undefined &&
        i.effects !== undefined,
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));

  for (const item of ownOthers) {
    const typeItem = assembled.library.items.get(item.definedBy!);
    const afterEntry =
      typeItem?.type === "type"
        ? Object.entries(typeItem.fields).find(([, s]) => s.means === "event")
        : undefined;
    const afterField = afterEntry?.[0];
    const afterKind: "single" | "list" | undefined =
      afterEntry?.[1].spec.kind === "text"
        ? "single"
        : afterEntry?.[1].spec.kind === "list"
          ? "list"
          : undefined;
    const rawEventVal =
      afterField !== undefined && Object.hasOwn(item.data, afterField)
        ? item.data[afterField]
        : undefined;
    const rawEventList =
      afterKind === "single"
        ? typeof rawEventVal === "string"
          ? [rawEventVal]
          : []
        : afterKind === "list" && Array.isArray(rawEventVal)
          ? rawEventVal
          : [];
    const rawEvents = rawEventList
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s) => s.trim());
    const normEvents = rawEvents.map(normalizeSentence);

    for (const [field, effect] of Object.entries(item.effects!).sort(
      ([a], [b]) => cmpRef(a, b),
    )) {
      const touched = foreignWritePackages(effect.do, pkgId);
      if (touched.length === 0) continue;
      for (const p of touched) targets.add(p);

      const safeName =
        item.secret ||
        mentionsAnySecret(item.name, allItems, { includeOwn: true })
          ? secretText
          : flatText(item.name);
      const safeSteps = rawEvents.map((s) =>
        item.secret || mentionsAnySecret(s, allItems, { includeOwn: true })
          ? secretText
          : flatText(s),
      );
      const body = describeEffect(
        {
          itemId: item.id,
          itemRef: item.ref,
          itemName: safeName,
          itemText: "",
          typeRef: item.definedBy!,
          field,
          after: afterField,
          afterKind,
          events: safeSteps,
          sentence: "",
          status: "confirmed",
          effect,
          secret: item.secret,
        },
        {
          library: assembled.library,
          package: pkg,
          packageId: pkgId,
          language,
          redactSecrets: true,
          originals: assembled.originals,
        },
      );
      const waitLine = formatEffectWaitSuffix(safeSteps, lang);
      const typeLabel =
        typeItem?.type === "type" ? flatText(typeItem.name) : undefined;
      const multiEffect =
        typeItem?.type === "type" &&
        Object.values(typeItem.fields).filter((f) => f.means === "effect")
          .length > 1;
      const fieldTag = multiEffect
        ? lang === "zh"
          ? `（${field}）`
          : ` (${field})`
        : "";
      const headLabel = typeLabel
        ? lang === "zh"
          ? `${typeLabel}「${safeName}」${fieldTag}`
          : `${typeLabel} "${safeName}"${fieldTag}`
        : `${safeName}${fieldTag}`;
      const text = `${headLabel}${waitLine}\n${body}`;
      items.push({
        text,
        data: canonicalEffectData(item, field, effect, afterField, normEvents),
      });
    }
  }

  return { targets: [...targets].sort(cmpRef), items };
}

/** True when every required item is already present in `agreedList`. */
export function isConsentSatisfied(
  items: readonly ConsentItem[],
  agreedList: readonly Json[] | undefined,
): boolean {
  if (items.length === 0) return true;
  if (!agreedList) return false;
  return items.every((item) => agreedList.some((a) => sameJson(a, item.data)));
}

/** Compares two consent manifests by revision and canonical data only, ignoring display prose. */
export function samePendingData(a: PendingConsent, b: PendingConsent): boolean {
  if (a.revision !== b.revision) return false;
  if (a.packages.length !== b.packages.length) return false;
  for (let i = 0; i < a.packages.length; i++) {
    const pa = a.packages[i]!;
    const pb = b.packages[i]!;
    if (
      pa.id !== pb.id ||
      pa.hasCode !== pb.hasCode ||
      pa.items.length !== pb.items.length
    ) {
      return false;
    }
    for (let j = 0; j < pa.items.length; j++) {
      if (!sameJson(pa.items[j]!.data, pb.items[j]!.data)) return false;
    }
  }
  if (a.conflicts.length !== b.conflicts.length) return false;
  for (let i = 0; i < a.conflicts.length; i++) {
    const ca = a.conflicts[i]!;
    const cb = b.conflicts[i]!;
    if (ca.target !== cb.target || ca.options.length !== cb.options.length) {
      return false;
    }
    for (let j = 0; j < ca.options.length; j++) {
      const oa = ca.options[j]!;
      const ob = cb.options[j]!;
      if (oa.package !== ob.package || !sameJson(oa.data, ob.data)) {
        return false;
      }
    }
  }
  return true;
}

const problemKey = (p: Problem): string =>
  `${p.level}\0${p.package ?? ""}\0${p.file ?? ""}\0${p.line ?? ""}\0${p.item ?? ""}\0${p.field ?? ""}\0${p.message}`;

/**
 * Computes the active library (excluding unagreed extensions and their
 * dependents to a fixed point so un-shadowed types cannot bypass consent)
 * together with the pending consent manifest and replacement conflicts.
 */
export function resolveGameLibraries(opts: {
  readonly packages: readonly LoadedPackage[];
  readonly preparedCode: PreparedCode;
  readonly brought?: ReadonlyMap<string, Item>;
  readonly agreed: Readonly<Record<string, readonly Json[]>>;
  readonly replacing: Readonly<Record<string, string>>;
  readonly revision: string;
  readonly language?: string;
}): ResolvedGameLibraries {
  const { packages, preparedCode, brought, agreed, replacing, revision } = opts;

  const allRes = assembleLibrary(packages, {
    preparedCode,
    keepWorldOnIdCollision: true,
    brought,
    replacing,
    sanitizeForPlayer: true,
  });
  const worldInfo = allRes.library.packages.find((p) => p.kind === "world");
  const language =
    opts.language ??
    worldInfo?.language ??
    allRes.library.packages.find((p) => p.language)?.language ??
    "English";

  let pool = [...allRes.active.values()];
  let cur = allRes;
  const unagreed = new Map<
    string,
    {
      readonly pkg: LoadedPackage;
      readonly consent: PackageConsent;
      readonly library: Library;
      readonly originals: ReadonlyMap<string, TriggerItem>;
    }
  >();
  const extraRepls = new Map<string, Map<string, ResolvedReplacement>>();
  const recordRepls = (
    repls: ReadonlyMap<string, readonly ResolvedReplacement[]>,
  ) => {
    for (const [target, list] of repls) {
      let byPkg = extraRepls.get(target);
      if (!byPkg) {
        byPkg = new Map();
        extraRepls.set(target, byPkg);
      }
      for (const r of list) {
        if (!byPkg.has(r.package)) byPkg.set(r.package, r);
      }
    }
  };

  for (;;) {
    recordRepls(cur.replacements);
    const dropNow = new Set<string>();
    for (const pkgId of cur.active.keys()) {
      const pkg = cur.active.get(pkgId)!;
      if (pkg.info!.kind === "world") continue;
      const consent = collectConsentForPackage(pkgId, cur, language);
      if (!isConsentSatisfied(consent.items, agreed[pkgId])) {
        dropNow.add(pkgId);
        if (!unagreed.has(pkgId)) {
          unagreed.set(pkgId, {
            pkg,
            consent,
            library: cur.library,
            originals: cur.originals,
          });
        }
      }
    }
    if (dropNow.size === 0) break;

    // Cascade-drop dependents quietly so waiting on consent never produces fake missing-needs errors.
    const removed = new Set(dropNow);
    for (;;) {
      let grew = false;
      for (const pkg of pool) {
        const id = pkg.info!.id;
        if (removed.has(id)) continue;
        if (pkg.info!.needs.some((n) => removed.has(n))) {
          removed.add(id);
          grew = true;
        }
      }
      if (!grew) break;
    }
    pool = pool.filter((p) => !removed.has(p.info!.id));
    cur = assembleLibrary(pool, {
      preparedCode,
      keepWorldOnIdCollision: true,
      brought,
      replacing,
      sanitizeForPlayer: true,
    });
  }

  // Keep problems on inactive/unagreed packages from the full pass (e.g. secret-target errors).
  const mergedProblems: Problem[] = [];
  const seen = new Set<string>();
  const pushProb = (p: Problem) => {
    const k = problemKey(p);
    if (!seen.has(k)) {
      seen.add(k);
      mergedProblems.push(p);
    }
  };
  for (const p of cur.library.problems) pushProb(p);
  for (const p of allRes.library.problems) {
    if (!p.package || !cur.active.has(p.package)) pushProb(p);
  }
  const activeLibrary =
    mergedProblems.length === cur.library.problems.length
      ? cur.library
      : makeLibrary({ ...cur.library, problems: mergedProblems });
  const active: AssembledLibrary = {
    ...cur,
    library: activeLibrary,
  };

  // Build sorted PendingPackage list.
  const pendingPackages: PendingPackage[] = [...unagreed.values()]
    .sort((a, b) => cmpRef(a.pkg.info!.id, b.pkg.info!.id))
    .map(({ pkg, consent }) => ({
      id: pkg.info!.id,
      name: flatText(pkg.info!.name),
      hasCode: pkg.hasCode,
      targets: consent.targets,
      items: consent.items,
    }));

  // Build replacement conflicts across active + pending candidate packages.
  const lang = pickPlainLanguage(language, worldInfo?.name ?? "");
  const conflicts: ReplaceConflict[] = [];
  const allTargets = [...extraRepls.keys()].sort(cmpRef);
  for (const target of allTargets) {
    const byPkg = extraRepls.get(target)!;
    const candidates = [...byPkg.values()]
      .filter((r) => cur.active.has(r.package) || unagreed.has(r.package))
      .sort((a, b) => cmpRef(a.package, b.package));
    if (candidates.length < 2) continue;

    const chosen = Object.hasOwn(replacing, target)
      ? replacing[target]
      : undefined;
    const anyPending = candidates.some((c) => unagreed.has(c.package));
    const resolvedActive =
      !anyPending &&
      chosen !== undefined &&
      candidates.some((c) => c.package === chosen && cur.active.has(c.package));
    if (resolvedActive) continue;

    const orig = allRes.originals.get(target) ?? cur.originals.get(target);
    if (!orig) continue;
    const allItems = [...allRes.library.items.values()];
    const targetName = mentionsAnySecret(orig.name, allItems, {
      includeOwn: true,
    })
      ? secretLabel(lang)
      : flatText(orig.name);
    const originalText = describeRuleItems([orig], {
      library: allRes.library,
      packageId: orig.package,
      language: lang,
      redactSecrets: true,
    });
    const options: ReplaceChoiceOption[] = candidates.map((cand) => {
      const pkg =
        allRes.active.get(cand.package) ?? unagreed.get(cand.package)?.pkg;
      const pkgName = pkg?.info ? flatText(pkg.info.name) : cand.package;
      const ctxLib = unagreed.get(cand.package)?.library ?? allRes.library;
      const ctxOriginals =
        unagreed.get(cand.package)?.originals ?? allRes.originals;
      return {
        package: cand.package,
        packageName: pkgName,
        text: describeRuleItems([cand.trigger], {
          library: ctxLib,
          package: pkg,
          packageId: cand.package,
          language: lang,
          redactSecrets: true,
          originals: ctxOriginals,
        }),
        data: canonicalReplacementData(cand),
      };
    });
    conflicts.push({
      target,
      targetName,
      original: originalText,
      options,
    });
  }

  return {
    active,
    pending: {
      revision,
      packages: pendingPackages,
      conflicts,
    },
  };
}
