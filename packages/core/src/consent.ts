/**
 * Extension consent manifests, fixed-point active-package resolution, and
 * SHA-256 behavior keys for `game.pending()` and `game.agree()`.
 */
import { sha256Hex } from "./create/hash.js";
import {
  assembleLibrary,
  extractEventField,
  makeLibrary,
  normalizeSentence,
  type AssembledLibrary,
  type PreparedCode,
  type ResolvedReplacement,
} from "./items/index.js";
import { parseRef } from "./refs.js";
import {
  buildOverlapNotes,
  canonicalActsPayload,
  canonicalRuntimePayload,
  describeActsCharacters,
  describeRuntime,
  runtimeNeedsConsent,
} from "./runtime-consent.js";
import {
  collectOriginalSentences,
  createPlayerNameIndex,
  createSecretMatcher,
  describeEffect,
  describeRuleItems,
  findConfirmedWorldRuleForTrigger,
  formatEffectHeading,
  formatEffectWaitSuffix,
  formatAutoRun,
  labelPlayerItem,
  pickPlainLanguage,
  secretLabel,
  type DescribeContext,
  type PlainLanguage,
  type PlayerNameIndex,
  type SecretMatcher,
} from "./rules/index.js";
import { cmpRef } from "./state/index.js";
import { eachTriggerRef, effectOf } from "./triggers/index.js";
import {
  MINE,
  type CharacterItem,
  type Condition,
  type Effect,
  type Item,
  type Json,
  type LoadedPackage,
  type OtherItem,
  type PackageInfo,
  type Problem,
  type StateItem,
  type TriggerAction,
  type TriggerItem,
} from "./types.js";
import { canonicalValueSpec, isRecord } from "./values.js";

/** One resolved cross-package change or replacement shown to the player. */
export interface ConsentItem {
  /** Human-readable plain-language description (for display only; never compared in `agree`). */
  readonly text: string;
  /** SHA-256 hex digest of this item's canonical effective behavior; never leaks secrets. */
  readonly key: string;
}

/** One extension package that requires player consent before becoming active. */
export interface PendingPackage {
  readonly id: string;
  readonly name: string;
  readonly hasCode: boolean;
  /** Package IDs whose items this extension writes or replaces. */
  readonly targets: readonly string[];
  /** Player-safe display names corresponding to `targets`. */
  readonly targetNames: readonly string[];
  readonly items: readonly ConsentItem[];
  /** Display-only overlap reminders (never part of any consent key). */
  readonly notes: readonly string[];
}

/** One candidate extension in a replacement conflict for the same world trigger. */
export interface ReplaceChoiceOption {
  readonly package: string;
  readonly packageName: string;
  /** Human-readable plain-language description of this replacement. */
  readonly text: string;
  /** SHA-256 hex digest of this replacement's canonical effective behavior. */
  readonly key: string;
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

interface PackageConsent {
  readonly targets: readonly string[];
  readonly items: readonly ConsentItem[];
  /** Normalized sentences of `type: rule` items included in `items`. */
  readonly ruleSentences: readonly string[];
  /** `${item.ref}.${field}` keys of item effects included in `items`. */
  readonly effectRefs: readonly string[];
}

export interface ResolvedGameLibraries {
  /** Final active library (with unagreed extensions and their dependents excluded). */
  readonly active: AssembledLibrary;
  /** Pending consent packages and replacement conflicts as of `revision`. */
  readonly pending: PendingConsent;
  /** Normalized `type: rule` sentences already listed in each pending package's consent manifest. */
  readonly consentedRuleSentences: ReadonlyMap<string, ReadonlySet<string>>;
  /** `${item.ref}.${field}` effect refs already listed in each pending package's consent manifest. */
  readonly consentedEffects: ReadonlyMap<string, ReadonlySet<string>>;
  /** What to ask the player when `candidates` all replace `target`. */
  readonly describeConflict: (
    target: string,
    candidates: readonly ResolvedReplacement[],
  ) => ReplaceConflict | undefined;
}

function stableJson(value: Json): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (!isRecord(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const keys = Object.keys(value).sort(cmpRef);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k]!)}`).join(",")}}`;
}

function sha256Key(value: Json): string {
  return sha256Hex(stableJson(value));
}

function canonicalCounterState(st: StateItem): Json {
  return {
    ref: st.ref,
    initial: st.initial,
    spec: canonicalValueSpec(st.spec),
    ...(st.each !== undefined ? { each: st.each } : {}),
  };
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
      return action.to !== undefined
        ? { kind: "tell", text: action.text, to: action.to }
        : { kind: "tell", text: action.text };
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

/**
 * Canonical effective trigger payload hashed into `ConsentItem.key`. Includes
 * bookkeeping `ref` and every effective merged field (including inherited world
 * `event`/`when`/`repeat`/`chance`) so world or rename changes always re-ask.
 */
function canonicalResolvedTrigger(trigger: TriggerItem): Json {
  return {
    ref: trigger.ref,
    ...(trigger.replaces !== undefined ? { replaces: trigger.replaces } : {}),
    ...(trigger.each !== undefined
      ? { each: { type: trigger.each.type, event: trigger.each.event } }
      : {}),
    ...(trigger.event !== undefined ? { event: trigger.event } : {}),
    ...(trigger.eventPackage !== undefined
      ? { eventPackage: trigger.eventPackage }
      : {}),
    ...(trigger.when !== undefined
      ? { when: canonicalCondition(trigger.when) }
      : {}),
    ...(trigger.whenPackage !== undefined
      ? { whenPackage: trigger.whenPackage }
      : {}),
    ...(trigger.repeat !== undefined ? { repeat: trigger.repeat } : {}),
    ...(trigger.chance !== undefined ? { chance: trigger.chance } : {}),
    ...(trigger.forbid !== undefined ? { forbid: trigger.forbid } : {}),
    outcomes: canonicalOutcomes(trigger),
  };
}

/**
 * When a replacement inherits the world trigger's condition or event and that
 * world trigger was translated from a confirmed rule (e.g. a counting rule),
 * includes that rule's sentence, counter states, and helper counting triggers
 * in the consent key so changes to how the world counts re-ask.
 */
function canonicalOriginalWorldRule(
  repl: ResolvedReplacement,
  assembled: AssembledLibrary,
): Json | undefined {
  if (!repl.inheritedConditionOrEvent) return undefined;
  const orig = assembled.originals.get(repl.target);
  if (!orig) return undefined;
  const rule = findConfirmedWorldRuleForTrigger(
    assembled.active.get(orig.package),
    orig.ref,
  );
  if (!rule) return undefined;

  const states: StateItem[] = [];
  const helpers: TriggerItem[] = [];
  for (const rawItem of rule.items) {
    if (rawItem.type === "state") {
      const resolved = assembled.library.items.get(rawItem.ref);
      if (resolved?.type === "state") states.push(resolved);
    } else if (rawItem.ref !== orig.ref) {
      const resolved = assembled.library.items.get(rawItem.ref);
      if (resolved?.type === "trigger") helpers.push(resolved);
    }
  }
  states.sort((a, b) => cmpRef(a.ref, b.ref));
  helpers.sort((a, b) => cmpRef(a.ref, b.ref));
  return {
    sentence: normalizeSentence(rule.sentence),
    states: states.map(canonicalCounterState),
    triggers: helpers.map(canonicalResolvedTrigger),
  };
}

function canonicalTriggerEntry(
  trigger: TriggerItem,
  repl: ResolvedReplacement | undefined,
  assembled: AssembledLibrary,
): Json {
  const base = canonicalResolvedTrigger(trigger);
  if (!repl) return base;
  const originalRule = canonicalOriginalWorldRule(repl, assembled);
  return originalRule !== undefined
    ? { ...(base as Record<string, Json>), originalRule }
    : base;
}

/**
 * Packages whose triggers and buttons count as built-in executors of an item's
 * effects: the item's own package, the type's package, the item package's
 * transitive `needs`, and any world package. Any other plugin executing the
 * effect via `each`+`apply` is consented on that plugin's own manifest instead.
 */
export function trustedExecutorPackages(
  itemPkgId: string,
  typeRef: string,
  packages: readonly PackageInfo[],
): Set<string> {
  const pkgById = new Map(packages.map((p) => [p.id, p] as const));
  const trusted = new Set<string>([itemPkgId]);
  const typePkg = parseRef(typeRef)?.package;
  if (typePkg) trusted.add(typePkg);
  for (const p of packages) {
    if (p.kind === "world") trusted.add(p.id);
  }
  const queue = [...(pkgById.get(itemPkgId)?.needs ?? [])];
  while (queue.length > 0) {
    const dep = queue.pop()!;
    if (trusted.has(dep)) continue;
    trusted.add(dep);
    for (const next of pkgById.get(dep)?.needs ?? []) queue.push(next);
  }
  return trusted;
}

/** Captures every trusted trigger and view button capable of executing `(typeRef, field)`. */
function canonicalEffectExecutors(
  allItems: readonly Item[],
  typeRef: string,
  field: string,
  trustedPackages: ReadonlySet<string>,
): Json {
  const triggers = allItems
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" &&
        trustedPackages.has(i.package) &&
        i.each?.type === typeRef &&
        i.outcomes.some((o) =>
          o.do.some((a) => a.kind === "apply" && a.effect === field),
        ),
    )
    .sort((a, b) => cmpRef(a.ref, b.ref))
    .map((tr): Json => ({
      ref: tr.ref,
      each: { type: tr.each!.type, event: tr.each!.event },
      ...(tr.event !== undefined ? { event: tr.event } : {}),
      ...(tr.when !== undefined ? { when: canonicalCondition(tr.when) } : {}),
      ...(tr.whenPackage !== undefined ? { whenPackage: tr.whenPackage } : {}),
      ...(tr.repeat !== undefined ? { repeat: tr.repeat } : {}),
      ...(tr.chance !== undefined ? { chance: tr.chance } : {}),
    }));
  const hasButton = allItems.some(
    (i) =>
      i.type === "view" &&
      trustedPackages.has(i.package) &&
      i.list === typeRef &&
      i.button?.apply === field,
  );
  return { triggers, hasButton };
}

function canonicalEffectKey(
  item: OtherItem,
  field: string,
  sentence: string,
  effect: Effect,
  afterField: string | undefined,
  normEvents: readonly string[],
  allItems: readonly Item[],
  trustedPackages: ReadonlySet<string>,
): string {
  const typeRef = item.definedBy ?? "";
  const typePackage = parseRef(typeRef)?.package ?? "";
  return sha256Key({
    kind: "effect",
    ref: `${item.ref}.${field}`,
    type: typeRef,
    typePackage,
    sentence,
    executors: canonicalEffectExecutors(
      allItems,
      typeRef,
      field,
      trustedPackages,
    ),
    ...(afterField !== undefined
      ? { after: afterField, events: [...normEvents] }
      : {}),
    ...(effect.when !== undefined
      ? { when: canonicalCondition(effect.when) }
      : {}),
    repeat: effect.repeat,
    do: effect.do.map(canonicalAction),
  });
}

/** What every entry of one manifest is worded with: one library, one language, one set of secrets. */
interface ConsentScope {
  readonly assembled: AssembledLibrary;
  readonly allItems: readonly Item[];
  readonly lang: PlainLanguage;
  readonly hostCalls?: number;
  readonly getSecretMatcher: () => SecretMatcher;
  readonly getPlayerIndex: () => PlayerNameIndex;
  readonly getOriginalSentences: () => ReadonlyMap<string, string>;
}

function describeContext(
  scope: ConsentScope,
  packageId: string,
): DescribeContext {
  const { assembled, lang } = scope;
  return {
    library: assembled.library,
    package: assembled.active.get(packageId),
    packageId,
    language: lang,
    redactSecrets: true,
    secretMatcher: scope.getSecretMatcher(),
    playerIndex: scope.getPlayerIndex(),
    originals: assembled.originals,
    originalSentences: scope.getOriginalSentences(),
  };
}

/** Renders one resolved item effect via `describeEffect`, shared by consent manifests and mid-game summaries. */
export function describeItemEffect(params: {
  readonly item: OtherItem;
  readonly field: string;
  readonly effect: Effect;
  readonly ctx: DescribeContext & {
    readonly executorPackages?: ReadonlySet<string>;
  };
  readonly safeName?: string;
  readonly safeSteps?: readonly string[];
  readonly eventField?: ReturnType<typeof extractEventField>;
}): string {
  const { item, field, effect, ctx } = params;
  const def = ctx.library?.items.get(item.definedBy!);
  const eventField =
    params.eventField !== undefined
      ? params.eventField
      : def?.type === "type"
        ? extractEventField(item, def)
        : undefined;
  const rawEvents = eventField?.events ?? [];
  const safeSteps = params.safeSteps ?? rawEvents;
  return describeEffect(
    {
      itemId: item.id,
      itemRef: item.ref,
      itemName: params.safeName ?? item.name,
      itemText: "",
      typeRef: item.definedBy!,
      field,
      after: eventField?.field,
      afterKind: eventField?.kind,
      events:
        ctx.redactSecrets && item.secret && rawEvents.length > 0
          ? [secretLabel(ctx.language)]
          : safeSteps,
      sentence: "",
      status: "confirmed",
      effect,
      secret: item.secret,
    },
    ctx,
  );
}

function summarizeItemEffect(params: {
  readonly scope: ConsentScope;
  readonly item: OtherItem;
  readonly field: string;
  readonly effect: Effect;
  readonly trusted: ReadonlySet<string>;
  /** Foreign plugin about to run the effect: named in the text, not part of the key. */
  readonly runner?: string;
}): {
  readonly heading: string;
  readonly waitLine: string;
  readonly body: string;
  readonly key: string;
} {
  const { scope, item, field, effect, trusted, runner } = params;
  const { assembled, allItems, lang } = scope;
  const secretMatcher = scope.getSecretMatcher();
  const safe = (text: string, forceRedact = false) =>
    secretMatcher.safe(text, lang, forceRedact);
  const playerIndex = scope.getPlayerIndex();
  const ownSafe =
    item.package === MINE
      ? (text: string, forceRedact = false) =>
          playerIndex.mineSecretMatcher.safe(text, lang, forceRedact)
      : safe;
  const definedBy = assembled.library.items.get(item.definedBy!);
  const typeItem = definedBy?.type === "type" ? definedBy : undefined;
  const eventField = typeItem ? extractEventField(item, typeItem) : undefined;
  const rawEvents = eventField?.events ?? [];
  const rawSentence =
    Object.hasOwn(item.data, field) && typeof item.data[field] === "string"
      ? normalizeSentence(item.data[field] as string)
      : "";
  const safeName = item.secret
    ? secretLabel(lang)
    : labelPlayerItem(item, playerIndex);
  const safeSteps = rawEvents.map((s) => ownSafe(s, item.secret));
  const body = describeItemEffect({
    item,
    field,
    effect,
    ctx: {
      ...describeContext(scope, item.package),
      executorPackages: runner ? new Set([...trusted, runner]) : trusted,
    },
    safeName,
    safeSteps,
    eventField,
  });
  return {
    heading: formatEffectHeading({
      typeItem,
      itemTitle: safeName,
      field,
      lang,
      safeText: safe,
    }),
    waitLine: formatEffectWaitSuffix(safeSteps, lang, item.secret),
    body,
    key: canonicalEffectKey(
      item,
      field,
      rawSentence,
      effect,
      eventField?.field,
      rawEvents.map(normalizeSentence),
      allItems,
      trusted,
    ),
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

/** Collects every resolved cross-package change or replacement of plugin `pkgId`. */
function collectConsentForPackage(
  pkgId: string,
  scope: ConsentScope,
): PackageConsent {
  const { assembled, allItems } = scope;
  const pkg = assembled.active.get(pkgId);
  if (!pkg?.info || pkg.info.kind === "world") {
    return { targets: [], items: [], ruleSentences: [], effectRefs: [] };
  }

  let cachedDescCtx: DescribeContext | undefined;
  const getDescCtx = () => (cachedDescCtx ??= describeContext(scope, pkgId));

  const targets = new Set<string>();
  const items: ConsentItem[] = [];
  const ruleSentences: string[] = [];
  const effectRefs: string[] = [];

  const ownRepls = [...assembled.replacements.values()]
    .flat()
    .filter((r) => r.package === pkgId)
    .sort((a, b) => cmpRef(a.target, b.target));
  const replBySourceRef = new Map<string, ResolvedReplacement>(
    ownRepls.map((r) => [r.sourceRef, r]),
  );

  const claimedTriggerRefs = new Set<string>();
  const claimedReplSourceRefs = new Set<string>();

  // 1. Confirmed `type: rule` sentences: one manifest entry covers the whole
  //    sentence (all its counter states and triggers together).
  for (const rule of pkg.rules) {
    if (rule.status !== "confirmed" || rule.items.length === 0) continue;
    const ruleStates: StateItem[] = [];
    const ruleTriggers: {
      readonly trigger: TriggerItem;
      readonly repl?: ResolvedReplacement;
    }[] = [];
    for (const rawItem of rule.items) {
      if (rawItem.type === "state") {
        const resolved = assembled.library.items.get(rawItem.ref);
        if (resolved?.type === "state") ruleStates.push(resolved);
      } else if (rawItem.replaces !== undefined) {
        const repl = replBySourceRef.get(rawItem.ref);
        if (repl) ruleTriggers.push({ trigger: repl.trigger, repl });
      } else {
        const resolved = assembled.library.items.get(rawItem.ref);
        if (resolved?.type === "trigger") {
          ruleTriggers.push({ trigger: resolved });
        }
      }
    }
    if (ruleTriggers.length === 0) continue;

    ruleStates.sort((a, b) => cmpRef(a.ref, b.ref));
    ruleTriggers.sort(
      (a, b) =>
        cmpRef(a.trigger.ref, b.trigger.ref) ||
        cmpRef(a.repl?.sourceRef ?? "", b.repl?.sourceRef ?? ""),
    );

    const ruleTargets = new Set<string>();
    let needsConsent = false;
    for (const { trigger, repl } of ruleTriggers) {
      if (repl) {
        needsConsent = true;
        const targetPkg = parseRef(repl.target)?.package;
        if (targetPkg && targetPkg !== pkgId) ruleTargets.add(targetPkg);
      }
      for (const p of foreignWritePackages(
        trigger.outcomes.flatMap((o) => o.do),
        pkgId,
      )) {
        needsConsent = true;
        ruleTargets.add(p);
      }
    }
    if (!needsConsent) continue;

    for (const p of ruleTargets) targets.add(p);
    for (const { trigger, repl } of ruleTriggers) {
      if (repl) claimedReplSourceRefs.add(repl.sourceRef);
      else claimedTriggerRefs.add(trigger.ref);
    }
    const orderedTriggers = ruleTriggers.map((e) => e.trigger);
    const normSentence = normalizeSentence(rule.sentence);
    ruleSentences.push(normSentence);
    items.push({
      text: describeRuleItems(
        [...ruleStates, ...orderedTriggers],
        getDescCtx(),
      ),
      key: sha256Key({
        kind: "rule",
        sentence: normSentence,
        states: ruleStates.map(canonicalCounterState),
        triggers: ruleTriggers.map((e) =>
          canonicalTriggerEntry(e.trigger, e.repl, assembled),
        ),
      }),
    });
  }

  // 2. Standalone hand-written non-`replaces` triggers writing foreign items.
  const ownTriggers = allItems
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" &&
        i.package === pkgId &&
        i.replaces === undefined &&
        !claimedTriggerRefs.has(i.ref),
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
      text: describeRuleItems([tr], getDescCtx()),
      key: sha256Key({
        kind: "trigger",
        trigger: canonicalResolvedTrigger(tr),
      }),
    });
  }

  // 3. Standalone hand-written `replaces` triggers authored by `pkgId`.
  for (const repl of ownRepls) {
    if (claimedReplSourceRefs.has(repl.sourceRef)) continue;
    const targetPkg = parseRef(repl.target)?.package;
    if (targetPkg && targetPkg !== pkgId) targets.add(targetPkg);
    for (const p of foreignWritePackages(
      repl.trigger.outcomes.flatMap((o) => o.do),
      pkgId,
    )) {
      targets.add(p);
    }
    items.push({
      text: describeRuleItems([repl.trigger], getDescCtx()),
      key: sha256Key({
        kind: "trigger",
        trigger: canonicalTriggerEntry(repl.trigger, repl, assembled),
      }),
    });
  }

  // 4. Confirmed effects on items of `pkgId` writing foreign states or things.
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
    const trusted = trustedExecutorPackages(
      pkgId,
      item.definedBy!,
      assembled.library.packages,
    );
    for (const [field, effect] of Object.entries(item.effects!).sort(
      ([a], [b]) => cmpRef(a, b),
    )) {
      const touched = foreignWritePackages(effect.do, pkgId);
      if (touched.length === 0) continue;
      for (const p of touched) targets.add(p);

      const summary = summarizeItemEffect({
        scope,
        item,
        field,
        effect,
        trusted,
      });
      effectRefs.push(`${item.ref}.${field}`);
      items.push({
        text: `${summary.heading}${summary.waitLine}\n${summary.body}`,
        key: summary.key,
      });
    }
  }

  // 5. Consent-requiring runtimes (thing/type writes, `check on: give`, agents, `asks`).
  for (const rt of assembled.library.runtimes.values()) {
    if (rt.package !== pkgId || !runtimeNeedsConsent(rt)) continue;
    items.push({
      text: describeRuntime(rt, {
        library: assembled.library,
        lang: scope.lang,
        playerIndex: scope.getPlayerIndex(),
        secretMatcher: scope.getSecretMatcher(),
        hostCalls: scope.hostCalls,
      }),
      key: sha256Key(canonicalRuntimePayload(rt, assembled.library, sha256Key)),
    });
  }

  // 6. Independent character agents (`acts`): one entry per plugin package.
  const actsChars = allItems
    .filter(
      (i): i is CharacterItem =>
        i.type === "character" && i.package === pkgId && Boolean(i.acts),
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));
  if (actsChars.length > 0) {
    items.push({
      text: describeActsCharacters(actsChars.length, scope.lang),
      key: sha256Key(canonicalActsPayload(actsChars.map((c) => c.ref))),
    });
  }

  return {
    targets: [...targets].sort(cmpRef),
    items,
    ruleSentences,
    effectRefs,
  };
}

interface ForeignEachEntry {
  readonly item: ConsentItem;
  readonly targets: readonly string[];
  readonly eachRefs: readonly string[];
}

/**
 * Collects consent items for foreign `each`+`apply` pairs authored by `pkgId`
 * that execute effects on items of another package when `pkgId` is not a
 * trusted executor of that item.
 */
function collectForeignEachConsentForPackage(
  pkgId: string,
  scope: ConsentScope,
): readonly ForeignEachEntry[] {
  const { assembled, allItems, lang } = scope;
  const pkg = assembled.active.get(pkgId);
  if (!pkg?.info || pkg.info.kind === "world") {
    return [];
  }

  const allOthers = allItems
    .filter(
      (i): i is OtherItem =>
        i.type === "other" &&
        i.definedBy !== undefined &&
        i.package !== pkgId &&
        i.effects !== undefined,
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));

  const eachTriggers = allItems
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" && i.package === pkgId && i.each !== undefined,
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));

  const entries: ForeignEachEntry[] = [];

  for (const tr of eachTriggers) {
    const applyFields = [
      ...new Set(
        tr.outcomes
          .flatMap((o) => o.do)
          .filter(
            (a): a is Extract<TriggerAction, { kind: "apply" }> =>
              a.kind === "apply",
          )
          .map((a) => a.effect),
      ),
    ].sort(cmpRef);
    if (applyFields.length === 0) continue;

    const typeRef = tr.each!.type;
    // A package's secret items share one entry, so not even their number leaks.
    const groups = new Map<
      string,
      { text: string; targets: Set<string>; items: OtherItem[]; keys: Json[] }
    >();
    for (const item of allOthers) {
      if (item.definedBy !== typeRef) continue;
      const trusted = trustedExecutorPackages(
        item.package,
        typeRef,
        assembled.library.packages,
      );
      if (trusted.has(pkgId)) continue;
      const effects = applyFields.flatMap((field) => {
        const effect = effectOf(item, field);
        if (!effect) return [];
        const summary = summarizeItemEffect({
          scope,
          item,
          field,
          effect,
          trusted,
          runner: pkgId,
        });
        return [{ effect, summary }];
      });
      const first = effects[0];
      if (!first) continue;

      const groupKey = item.secret ? item.package : item.ref;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          text: item.secret
            ? formatAutoRun(first.summary.heading, lang)
            : effects
                .map(
                  ({ summary: { heading, waitLine, body } }) =>
                    `${formatAutoRun(heading + waitLine, lang)}\n${body}`,
                )
                .join("\n"),
          targets: new Set(),
          items: [],
          keys: [],
        };
        groups.set(groupKey, group);
      }
      group.items.push(item);
      group.keys.push(...effects.map((e) => e.summary.key));
      group.targets.add(item.package);
      for (const e of effects) {
        for (const p of foreignWritePackages(e.effect.do, pkgId)) {
          group.targets.add(p);
        }
      }
    }

    for (const group of groups.values()) {
      entries.push({
        item: {
          text: group.text,
          key: sha256Key({
            kind: "each-apply",
            trigger: canonicalResolvedTrigger(tr),
            effects: group.keys,
          }),
        },
        targets: [...group.targets],
        eachRefs: group.items.map((i) => eachTriggerRef(tr.ref, i.ref)),
      });
    }
  }

  return entries;
}

/** True when every required key is present in `agreedKeys`. */
function isConsentSatisfied(
  items: readonly ConsentItem[],
  agreedKeys: readonly string[] | undefined,
): boolean {
  if (items.length === 0) return true;
  if (!agreedKeys) return false;
  const known = new Set(agreedKeys);
  return items.every((item) => known.has(item.key));
}

export const problemKey = (p: Problem): string =>
  `${p.level}\0${p.package ?? ""}\0${p.file ?? ""}\0${p.line ?? ""}\0${p.item ?? ""}\0${p.field ?? ""}\0${p.message}`;

/**
 * Computes the active library (excluding unagreed extensions and their
 * dependents to a fixed point so un-shadowed types cannot bypass consent)
 * together with the pending consent manifest and replacement conflicts.
 */
export function resolveGameLibraries(opts: {
  readonly packages: readonly LoadedPackage[];
  readonly preparedCode?: PreparedCode;
  readonly code?: "unchecked";
  readonly brought?: ReadonlyMap<string, Item>;
  readonly agreed: Readonly<Record<string, readonly string[]>>;
  readonly replacing: Readonly<Record<string, string>>;
  readonly revision: string;
  readonly language?: string;
  readonly hostCalls?: number;
}): ResolvedGameLibraries {
  const {
    packages,
    preparedCode,
    code,
    brought,
    agreed,
    replacing,
    revision,
    hostCalls,
  } = opts;
  const assembleOpts = {
    ...(code === "unchecked" ? { code } : { preparedCode }),
    keepWorldOnIdCollision: true,
    brought,
    replacing,
    sanitizeForPlayer: true,
  };

  const allRes = assembleLibrary(packages, assembleOpts);
  const worldInfo = allRes.library.packages.find((p) => p.kind === "world");
  const language =
    opts.language ??
    worldInfo?.language ??
    allRes.library.packages.find((p) => p.language)?.language ??
    "English";
  const lang = pickPlainLanguage(language, worldInfo?.name ?? "");

  // Build ONE secret matcher lazily only when a plugin manifest or conflict actually needs it.
  let cachedSecretMatcher: SecretMatcher | undefined;
  const getSecretMatcher = (): SecretMatcher =>
    (cachedSecretMatcher ??= createSecretMatcher([
      ...allRes.library.items.values(),
      ...packages.flatMap((p) => [
        ...p.items,
        ...p.rules.flatMap((r) => r.items),
      ]),
    ]));
  const scopeCache = new Map<AssembledLibrary, ConsentScope>();
  const scopeFor = (assembled: AssembledLibrary): ConsentScope => {
    let cached = scopeCache.get(assembled);
    if (!cached) {
      const { active, library, originals } = assembled;
      let cachedIndex: PlayerNameIndex | undefined;
      let cachedSentences: ReadonlyMap<string, string> | undefined;
      cached = {
        assembled,
        allItems: [...library.items.values()],
        lang,
        hostCalls,
        getSecretMatcher,
        getPlayerIndex: () =>
          (cachedIndex ??= createPlayerNameIndex(
            library,
            lang,
            getSecretMatcher(),
          )),
        getOriginalSentences: () =>
          (cachedSentences ??= collectOriginalSentences(
            active.values(),
            library,
            originals,
            getSecretMatcher(),
          )),
      };
      scopeCache.set(assembled, cached);
    }
    return cached;
  };

  let pool = [...allRes.active.values()];
  let cur = allRes;
  const unagreed = new Map<
    string,
    {
      readonly pkg: LoadedPackage;
      readonly consent: PackageConsent;
      readonly assembled: AssembledLibrary;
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
      for (const r of list) byPkg.set(r.package, r);
    }
  };

  for (;;) {
    recordRepls(cur.replacements);
    const dropNow = new Set<string>();
    for (const pkgId of cur.active.keys()) {
      const pkg = cur.active.get(pkgId)!;
      if (pkg.info!.kind === "world") continue;
      const ownConsent = collectConsentForPackage(pkgId, scopeFor(cur));
      const agreedKeys = Object.hasOwn(agreed, pkgId)
        ? agreed[pkgId]
        : undefined;
      if (!isConsentSatisfied(ownConsent.items, agreedKeys)) {
        dropNow.add(pkgId);
        const eachConsent = collectForeignEachConsentForPackage(
          pkgId,
          scopeFor(allRes),
        );
        const targets = [
          ...new Set([
            ...ownConsent.targets,
            ...eachConsent.flatMap((e) => e.targets),
          ]),
        ].sort(cmpRef);
        const items = [...ownConsent.items, ...eachConsent.map((e) => e.item)];
        unagreed.set(pkgId, {
          pkg,
          consent: {
            targets,
            items,
            ruleSentences: ownConsent.ruleSentences,
            effectRefs: ownConsent.effectRefs,
          },
          assembled: cur,
        });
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
    cur = assembleLibrary(pool, assembleOpts);
  }

  // Active packages stay active even when foreign `each`+`apply` pairs are not
  // yet agreed: only those runs are skipped. The manifest lists pairs with every
  // installed package, also ones not agreed to yet, so one answer covers all.
  const unagreedEachRuns = new Set<string>();
  for (const pkgId of cur.active.keys()) {
    const pkg = cur.active.get(pkgId)!;
    if (pkg.info!.kind === "world") continue;
    const known = new Set(Object.hasOwn(agreed, pkgId) ? agreed[pkgId] : []);
    const unknownIn = (assembled: AssembledLibrary) =>
      collectForeignEachConsentForPackage(pkgId, scopeFor(assembled)).filter(
        (e) => !known.has(e.item.key),
      );
    const running = unknownIn(cur);
    for (const ref of running.flatMap((e) => e.eachRefs)) {
      unagreedEachRuns.add(ref);
    }
    const pendingEntries = [
      ...new Map(
        [...unknownIn(allRes), ...running].map((e) => [e.item.key, e]),
      ).values(),
    ];
    if (pendingEntries.length === 0) continue;
    const targets = [...new Set(pendingEntries.flatMap((e) => e.targets))].sort(
      cmpRef,
    );
    unagreed.set(pkgId, {
      pkg,
      consent: {
        targets,
        items: pendingEntries.map((e) => e.item),
        ruleSentences: [],
        effectRefs: [],
      },
      assembled: cur,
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
    mergedProblems.length === cur.library.problems.length &&
    unagreedEachRuns.size === 0
      ? cur.library
      : makeLibrary({
          ...cur.library,
          problems: mergedProblems,
          unagreedEachRuns,
        });
  const active: AssembledLibrary = {
    ...cur,
    library: activeLibrary,
  };

  // Build sorted PendingPackage list.
  const safeAny = (text: string, forceRedact = false) =>
    getSecretMatcher().safe(text, lang, forceRedact);
  const pkgNameById = new Map<string, string>();
  let overlapNotesFor: ((pkgId: string) => string[]) | undefined;
  if (unagreed.size > 0) {
    for (const p of packages) {
      if (p.info && !pkgNameById.has(p.info.id)) {
        pkgNameById.set(p.info.id, safeAny(p.info.name));
      }
    }
    overlapNotesFor = buildOverlapNotes(
      allRes,
      lang,
      scopeFor(allRes).getPlayerIndex(),
    );
  }
  const pendingPackages: PendingPackage[] = [...unagreed.values()]
    .sort((a, b) => cmpRef(a.pkg.info!.id, b.pkg.info!.id))
    .map(({ pkg, consent }) => ({
      id: pkg.info!.id,
      name: safeAny(pkg.info!.name),
      hasCode: pkg.hasCode,
      targets: consent.targets,
      targetNames: consent.targets.map(
        (id) => pkgNameById.get(id) ?? safeAny(id),
      ),
      items: consent.items,
      notes: cur.active.has(pkg.info!.id)
        ? []
        : (overlapNotesFor?.(pkg.info!.id) ?? []),
    }));

  const describeConflict = (
    target: string,
    candidates: readonly ResolvedReplacement[],
  ): ReplaceConflict | undefined => {
    const orig = allRes.originals.get(target) ?? cur.originals.get(target);
    if (!orig) return undefined;
    const allScope = scopeFor(allRes);
    const targetName = safeAny(orig.name, orig.secret);
    const originalText =
      allScope.getOriginalSentences().get(target) ??
      describeRuleItems([orig], describeContext(allScope, orig.package));
    const options = candidates.map((cand): ReplaceChoiceOption => {
      const pkg =
        allRes.active.get(cand.package) ?? unagreed.get(cand.package)?.pkg;
      const pkgName = pkg?.info
        ? safeAny(pkg.info.name)
        : safeAny(cand.package);
      const ctxAssembled = unagreed.get(cand.package)?.assembled ?? allRes;
      return {
        package: cand.package,
        packageName: pkgName,
        text: describeRuleItems(
          [cand.trigger],
          describeContext(scopeFor(ctxAssembled), cand.package),
        ),
        key: sha256Key({
          kind: "replace-option",
          target: cand.target,
          trigger: canonicalTriggerEntry(cand.trigger, cand, ctxAssembled),
        }),
      };
    });
    return { target, targetName, original: originalText, options };
  };

  // Build replacement conflicts across active + pending candidate packages.
  const conflicts: ReplaceConflict[] = [];
  for (const target of [...extraRepls.keys()].sort(cmpRef)) {
    const candidates = [...extraRepls.get(target)!.values()]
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

    const conflict = describeConflict(target, candidates);
    if (conflict) conflicts.push(conflict);
  }

  const consentedRuleSentences = new Map<string, ReadonlySet<string>>();
  const consentedEffects = new Map<string, ReadonlySet<string>>();
  for (const [pkgId, entry] of unagreed) {
    if (entry.consent.ruleSentences.length > 0) {
      consentedRuleSentences.set(pkgId, new Set(entry.consent.ruleSentences));
    }
    if (entry.consent.effectRefs.length > 0) {
      consentedEffects.set(pkgId, new Set(entry.consent.effectRefs));
    }
  }

  return {
    active,
    pending: {
      revision,
      packages: pendingPackages,
      conflicts,
    },
    consentedRuleSentences,
    consentedEffects,
    describeConflict,
  };
}

/** True when plugin `pkgId` has confirmed cross-package changes requiring player consent. */
export function packageNeedsConsent(
  pkgId: string,
  packages: readonly LoadedPackage[],
): boolean {
  const resolved = resolveGameLibraries({
    packages,
    code: "unchecked",
    agreed: {},
    replacing: {},
    revision: "0",
  });
  return resolved.pending.packages.some((p) => p.id === pkgId);
}
