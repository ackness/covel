/**
 * Deterministic plain-language rendering of translated rule items (triggers and
 * hidden counter states) in Chinese and English, using display names only.
 */
import { buildNameMatcher } from "../create/secret-leak.js";
import {
  findEffectEntrypoints,
  findType,
  locate,
  type EffectEntrypoints,
} from "../items/index.js";
import { parseRef } from "../refs.js";
import {
  MINE,
  NONE,
  PLAYER,
  type Comparison,
  type Condition,
  type Item,
  type Json,
  type Library,
  type LoadedPackage,
  type LoadedRule,
  type RuleItem,
  type StateItem,
  type TriggerAction,
  type TriggerItem,
  type TypeItem,
  type ValueSpec,
} from "../types.js";
import { specAt } from "../values.js";
import type { RuleLockInspection, StuckRule } from "./lock.js";
import type { LoadedEffect } from "./sentences.js";

export type PlainLanguage = "zh" | "en";

export interface SecretMatcher {
  readonly matches: (text: string) => boolean;
  readonly safe: (
    text: string,
    lang: PlainLanguage,
    forceRedact?: boolean,
  ) => string;
}

export interface PlayerNameIndex {
  readonly language: PlainLanguage;
  readonly secretMatcher: SecretMatcher;
  /** Matches only `MINE`'s own secret items so coincidental world-secret names on `MINE` stay unredacted. */
  readonly mineSecretMatcher: SecretMatcher;
  readonly byName: ReadonlyMap<string, readonly Item[]>;
  readonly displayNameByRef: ReadonlyMap<string, string>;
  readonly pkgLabelById: ReadonlyMap<string, string>;
}

export interface DescribeContext {
  readonly library?: Library;
  readonly package?: LoadedPackage;
  readonly packageId: string;
  readonly language: PlainLanguage;
  /** Redact all secret items (own and foreign) as a generic placeholder for player-facing text. */
  readonly redactSecrets?: boolean;
  /** Precompiled secret matcher covering all packages in the current manifest. */
  readonly secretMatcher?: SecretMatcher;
  /** Pre-indexed non-secret display names scoped to the current manifest's library. */
  readonly playerIndex?: PlayerNameIndex;
  /** The table an `each` rule goes through. */
  readonly eachType?: TypeItem;
  /** Pre-replacement world triggers so `replaces` can render original vs replacement. */
  readonly originals?: ReadonlyMap<string, TriggerItem>;
  /** Safe public source sentence per original world trigger ref (for `replaces` "Before:"). */
  readonly originalSentences?: ReadonlyMap<string, string>;
}

const SECRET_ZH = "一项秘密内容";
const SECRET_EN = "a secret item";
export const secretLabel = (lang: PlainLanguage): string =>
  lang === "zh" ? SECRET_ZH : SECRET_EN;

/**
 * Formats the optional event-list header shown beside an effect in player
 * consent manifests (first step + remaining count when public, redacted when secret).
 */
export function formatEffectWaitSuffix(
  steps: readonly string[],
  lang: PlainLanguage,
  secret = false,
): string {
  if (steps.length === 0) return "";
  if (secret) {
    return lang === "zh"
      ? `（要发生：${secretLabel("zh")}）`
      : ` (must happen: ${secretLabel("en")})`;
  }
  if (steps.length === 1) {
    return lang === "zh"
      ? `（要发生：${steps[0]}）`
      : ` (must happen: ${steps[0]})`;
  }
  const rest = steps.length - 1;
  return lang === "zh"
    ? `（依次要发生：${steps[0]}，之后还有 ${rest} 步）`
    : ` (in order: ${steps[0]}, then ${rest} more ${rest === 1 ? "step" : "steps"})`;
}

/** Names the effect field in brackets where its table has several to mix up. */
function formatEffectTag(
  typeItem: TypeItem | undefined,
  field: string,
  lang: PlainLanguage,
  clean: (text: string) => string,
): string {
  const effects = Object.values(typeItem?.fields ?? {}).filter(
    (f) => f.means === "effect",
  );
  if (effects.length < 2) return "";
  return lang === "zh" ? `（${clean(field)}）` : ` (${clean(field)})`;
}

/** Shared effect heading formatter used by `covel rules`, `covel create`, and player consent. */
export function formatEffectHeading(opts: {
  readonly typeItem?: TypeItem;
  readonly itemTitle: string;
  readonly field: string;
  readonly lang: PlainLanguage;
  readonly safeText?: (text: string) => string;
}): string {
  const { typeItem, itemTitle, field, lang } = opts;
  const clean = opts.safeText ?? flatText;
  const typeLabel = typeItem ? clean(typeItem.name) : undefined;
  const fieldTag = formatEffectTag(typeItem, field, lang, clean);
  return typeLabel
    ? lang === "zh"
      ? `${typeLabel}「${itemTitle}」${fieldTag}`
      : `${typeLabel} "${itemTitle}"${fieldTag}`
    : `${itemTitle}${fieldTag}`;
}

/** Precompiles secret item name/id regexes once for a single manifest or lookup. */
export function createSecretMatcher(items: Iterable<Item>): SecretMatcher {
  const seen = new Set<string>();
  const patterns: RegExp[] = [];
  const addName = (raw: string) => {
    const key = flatText(raw).toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const re = buildNameMatcher(raw);
    if (re) patterns.push(re);
  };
  for (const item of items) {
    if (!item.secret) continue;
    addName(item.name);
    addName(item.id);
  }
  const matches = (text: string): boolean => {
    if (patterns.length === 0 || !text) return false;
    for (const re of patterns) {
      if (re.test(text)) return true;
    }
    return false;
  };
  const safe = (
    text: string,
    lang: PlainLanguage,
    forceRedact = false,
  ): string =>
    forceRedact || matches(text) ? secretLabel(lang) : flatText(text);
  return { matches, safe };
}

const NO_SECRET_MATCHER: SecretMatcher = {
  matches: () => false,
  safe: (text, lang, forceRedact = false) =>
    forceRedact ? secretLabel(lang) : flatText(text),
};

/** Shared O(1) name-collision & package-label index builder (no cross-call cache). */
function buildNameIndex(
  items: Iterable<Item>,
  packages: Iterable<{ readonly id: string; readonly name: string }>,
  language: PlainLanguage,
  redactSecrets: boolean,
  isHidden: (item: Item) => boolean,
  matcher: SecretMatcher,
  ownPkgId?: string,
): PlayerNameIndex {
  const itemList = [...items];
  const mineSecretMatcher = createSecretMatcher(
    itemList.filter((i) => i.secret && i.package === MINE),
  );
  const byName = new Map<string, Item[]>();
  const displayNameByRef = new Map<string, string>();
  const displayPkg = (id: string, raw: string) =>
    redactSecrets
      ? id !== MINE
        ? matcher.safe(raw, language)
        : flatText(raw)
      : id === ownPkgId
        ? flatText(raw)
        : matcher.safe(raw, language);
  for (const item of itemList) {
    if (isHidden(item)) continue;
    // `mine` authors cannot see foreign secrets, so matching names on `mine` are coincidence and stay unredacted.
    const name = redactSecrets
      ? (item.package === MINE ? mineSecretMatcher : matcher).safe(
          item.name,
          language,
        )
      : item.package === ownPkgId
        ? flatText(item.name)
        : matcher.safe(item.name, language);
    displayNameByRef.set(item.ref, name);
    const list = byName.get(name);
    if (list) list.push(item);
    else byName.set(name, [item]);
  }
  const pkgLabelById = new Map<string, string>();
  for (const p of packages) {
    if (!pkgLabelById.has(p.id))
      pkgLabelById.set(p.id, displayPkg(p.id, p.name));
  }
  return {
    language,
    secretMatcher: matcher,
    mineSecretMatcher,
    byName,
    displayNameByRef,
    pkgLabelById,
  };
}

/** Pre-indexes non-secret item names and package names once per library in a player manifest. */
export function createPlayerNameIndex(
  library: Library,
  language: PlainLanguage,
  secretMatcher: SecretMatcher,
): PlayerNameIndex {
  return buildNameIndex(
    library.items.values(),
    library.packages,
    language,
    true,
    (item) => item.secret,
    secretMatcher,
  );
}

/** Single choke point for plain-language text: hides secrets and collapses whitespace. */
export function safeText(
  text: string,
  hiddenItems: Iterable<Item>,
  lang: PlainLanguage,
  forceRedact = false,
): string {
  return forceRedact || mentionsAnySecret(text, hiddenItems)
    ? secretLabel(lang)
    : flatText(text);
}

/** Opening of a consent entry for a plugin that runs another package's effect by itself. */
export const formatAutoRun = (what: string, lang: PlainLanguage): string =>
  lang === "zh" ? `会自动执行 ${what}` : `will automatically run ${what}`;

/** True when `text` mentions the name or id of any secret item in `items`. */
export function mentionsAnySecret(
  text: string,
  items: Iterable<Item>,
): boolean {
  return createSecretMatcher(items).matches(text);
}

/** Finds the confirmed world `LoadedRule` that compiled `triggerRef`, if any. */
export function findConfirmedWorldRuleForTrigger(
  worldPkg: LoadedPackage | undefined,
  triggerRef: string,
): LoadedRule | undefined {
  if (!worldPkg?.info || worldPkg.info.kind !== "world") return undefined;
  return worldPkg.rules.find(
    (r) =>
      r.status === "confirmed" &&
      r.items.some((it) => it.type === "trigger" && it.ref === triggerRef),
  );
}

/**
 * True when any compiled trigger of `rule` references a secret item other than
 * the rule's own generated counter states.
 */
function ruleReferencesSecretItem(
  rule: LoadedRule,
  library: Library,
  originals: ReadonlyMap<string, TriggerItem>,
): boolean {
  const ownCounters = new Set(
    rule.items.filter((i) => i.type === "state").map((i) => i.ref),
  );

  const isSecretRef = (rawRef: string, pkgId: string): boolean => {
    const trimmed = rawRef.trim();
    if (
      !trimmed ||
      trimmed === PLAYER ||
      trimmed === NONE ||
      trimmed === "turn"
    ) {
      return false;
    }
    const res = library.resolve(trimmed, pkgId);
    const ref = res.ok
      ? res.ref
      : trimmed.includes("#")
        ? trimmed
        : `${pkgId}#${trimmed}`;
    if (ownCounters.has(ref)) return false;
    return library.items.get(ref)?.secret === true;
  };

  const isSecretStateRef = (rawState: string, pkgId: string): boolean => {
    const trimmed = rawState.trim();
    if (trimmed === "turn") return false;
    const parsed = parseRef(trimmed);
    if (!parsed) return isSecretRef(trimmed, pkgId);
    const baseRef = parsed.package
      ? `${parsed.package}#${parsed.id}`
      : parsed.id;
    if (isSecretRef(baseRef, pkgId)) return true;
    return (
      parsed.key !== undefined &&
      parsed.key !== "*" &&
      isSecretRef(parsed.key, pkgId)
    );
  };

  const condRefsSecret = (cond: Condition, pkgId: string): boolean => {
    if ("all" in cond) return cond.all.some((c) => condRefsSecret(c, pkgId));
    if ("any" in cond) return cond.any.some((c) => condRefsSecret(c, pkgId));
    if ("not" in cond) return condRefsSecret(cond.not, pkgId);
    if ("has" in cond) {
      return (
        isSecretRef(cond.has.who, pkgId) || isSecretRef(cond.has.thing, pkgId)
      );
    }
    if ("at" in cond) {
      return (
        isSecretRef(cond.at.who, pkgId) || isSecretRef(cond.at.place, pkgId)
      );
    }
    return isSecretStateRef(cond.state, pkgId);
  };

  const actionRefsSecret = (action: TriggerAction, pkgId: string): boolean => {
    switch (action.kind) {
      case "set":
      case "add":
        return isSecretStateRef(action.state, pkgId);
      case "give":
        return (
          isSecretRef(action.thing, pkgId) ||
          isSecretRef(action.from, pkgId) ||
          isSecretRef(action.to, pkgId)
        );
      case "reveal":
        return true;
      case "tell":
        return action.to !== undefined;
      default:
        return false;
    }
  };

  for (const rawItem of rule.items) {
    if (rawItem.type !== "trigger") continue;
    const tr =
      originals.get(rawItem.ref) ?? library.items.get(rawItem.ref) ?? rawItem;
    if (tr.type !== "trigger") continue;
    if (tr.secret) return true;
    if (tr.each && isSecretRef(tr.each.type, tr.package)) return true;
    if (tr.when && condRefsSecret(tr.when, tr.whenPackage ?? tr.package)) {
      return true;
    }
    if (
      tr.outcomes.some((o) => o.do.some((a) => actionRefsSecret(a, tr.package)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Maps each replaceable world trigger ref to its safe public source sentence
 * when it came from a non-secret `type: rule` whose sentence mentions no
 * secret item across the manifest's packages and whose compiled items
 * reference no secret item.
 */
export function collectOriginalSentences(
  packages: Iterable<LoadedPackage>,
  library: Library,
  originals: ReadonlyMap<string, TriggerItem>,
  secretMatcher?: SecretMatcher,
): Map<string, string> {
  const out = new Map<string, string>();
  if (originals.size === 0) return out;
  const pkgList = [...packages];
  const pkgById = new Map<string, LoadedPackage>();
  for (const pkg of pkgList) {
    if (pkg.info) pkgById.set(pkg.info.id, pkg);
  }
  const matcher =
    secretMatcher ??
    createSecretMatcher([
      ...library.items.values(),
      ...pkgList.flatMap((p) => [
        ...p.items,
        ...p.rules.flatMap((r) => r.items),
      ]),
    ]);
  for (const [ref, orig] of originals) {
    const worldPkg = pkgById.get(orig.package);
    const rule = findConfirmedWorldRuleForTrigger(worldPkg, ref);
    if (!rule || rule.secret || !worldPkg) continue;
    if (matcher.matches(rule.sentence)) continue;
    if (ruleReferencesSecretItem(rule, library, originals)) continue;
    out.set(ref, flatText(rule.sentence));
  }
  return out;
}

/** Collapses line breaks and whitespace runs so free text can never forge another line. */
export const flatText = (text: string): string =>
  text.replace(/\s+/g, " ").trim();

/** Picks Chinese when package language starts with "zh", else checks for Han characters when unset. */
export function pickPlainLanguage(
  packageLanguage: string | undefined,
  sentence: string,
): PlainLanguage {
  const trimmed = packageLanguage?.trim();
  if (trimmed) {
    return trimmed.toLowerCase().startsWith("zh") ? "zh" : "en";
  }
  return /\p{Script=Han}/u.test(sentence) ? "zh" : "en";
}

/** Prefixes a check-failure reason in the author's language when translation could not pass checks. */
export function formatTranslationFailure(
  reason: string,
  language: PlainLanguage,
  kind: "rule" | "effect" = "rule",
): string {
  const clean = flatText(reason);
  return language === "zh"
    ? `没译成。把这句话写得更具体，或者拆成两句，再试一次。（查错用：${clean}）`
    : `Could not translate this ${kind}. Say it more precisely or split it in two, then try again. (For debugging: ${clean})`;
}

interface DescribeItemOptions {
  readonly library?: Library;
  readonly package?: LoadedPackage;
  readonly packageId: string;
  readonly language?: string;
  readonly stuck?: StuckRule;
  readonly redactSecrets?: boolean;
  readonly secretMatcher?: SecretMatcher;
  readonly playerIndex?: PlayerNameIndex;
  readonly originals?: ReadonlyMap<string, TriggerItem>;
  readonly originalSentences?: ReadonlyMap<string, string>;
  /** When set, limits which packages count as executors when describing an effect. */
  readonly executorPackages?: ReadonlySet<string>;
}

/** Renders one LoadedRule's translated items into plain language (empty if untranslated/missing). */
/** Renders a resolved Condition into plain language using the shared rule describer. */
export function describeCondition(
  cond: Condition,
  ctx: DescribeContext,
): string {
  return formatCondition(cond, buildLookup([], ctx), ctx);
}

export function describeRule(
  rule: LoadedRule,
  ctx: DescribeItemOptions,
): string {
  if (rule.items.length === 0) return "";
  const { stuck, ...rest } = ctx;
  const language = pickPlainLanguage(ctx.language, rule.sentence);
  const plain = { ...rest, language };
  const text = describeRuleItems(rule.items, plain);
  if (!stuck) return text;
  const lookup = buildLookup(rule.items, plain);
  const names = stuck.states.map((s) => formatStateRef(s, lookup, plain));
  return `${text}\n${formatStuck(names, stuck.partly, language, "rule")}`;
}

/** Renders one LoadedEffect's translated body into plain language (empty if untranslated/missing). */
export function describeEffect(
  eff: LoadedEffect,
  ctx: DescribeItemOptions,
): string {
  if (!eff.effect) return "";
  const { stuck, ...rest } = ctx;
  const language = pickPlainLanguage(ctx.language, eff.sentence);
  const zh = language === "zh";
  const plain = { ...rest, language };
  const lookup = buildLookup([], plain);

  const wait =
    eff.after === undefined
      ? ""
      : eff.afterKind === "list" && eff.events.length !== 1
        ? zh
          ? "上面几步都发生以后"
          : "after all steps above happen"
        : zh
          ? "前面这件事发生以后"
          : "after that event happens";

  const entrypoints = ctx.library
    ? findEffectEntrypoints(
        ctx.library.items.values(),
        eff.typeRef,
        eff.field,
        ctx.executorPackages,
      )
    : { triggerPackages: [], hasButton: false, buttonPanels: [] };
  const buttonPanels = [
    ...new Set(entrypoints.buttonPanels.map((n) => lookup.safeForeignText(n))),
  ];
  // The table's own plugin running its effects goes without saying; name everyone
  // once another plugin does, so a player sees why this change came up.
  const ownPackage = parseRef(eff.typeRef)?.package;
  const runners = entrypoints.triggerPackages.some((p) => p !== ownPackage)
    ? entrypoints.triggerPackages.map(lookup.labelPackage)
    : [];
  const triggerLine = formatEffectTriggering(
    wait,
    entrypoints,
    buttonPanels,
    runners,
    eff.secret,
    zh,
  );
  const hasEnd = eff.effect.do.some((a) => a.kind === "end");
  const repeat = formatEffectRepeat(eff.effect.repeat, hasEnd, entrypoints, zh);

  const redactText = Boolean(plain.redactSecrets && eff.secret);
  const mods: string[] = [];
  if (eff.effect.when) {
    const whenText = redactText
      ? secretLabel(language)
      : formatCondition(eff.effect.when, lookup, plain);
    mods.push(zh ? `前提：${whenText}` : `requires: ${whenText}`);
  }
  if (eff.secret) {
    mods.push(zh ? "秘密" : "secret");
  }
  const modText =
    mods.length === 0
      ? ""
      : zh
        ? `（${mods.join("，")}）`
        : ` (${mods.join("; ")})`;

  const head = zh
    ? `${triggerLine}，${repeat}${modText}：`
    : `${triggerLine}, ${repeat}${modText}:`;
  const lines = [
    head,
    ...formatOutcomeActions(eff.effect.do, lookup, plain, "  ", redactText),
  ];
  if (eff.afterMismatch) {
    lines.push(formatAfterMismatch(eff.afterMismatch.was, eff.after, language));
  }
  if (stuck) {
    const names = stuck.states.map((s) => formatStateRef(s, lookup, plain));
    lines.push(formatStuck(names, false, language, "effect"));
  }
  return lines.join("\n");
}

/** Renders resolved dynamic effect actions (`give`, `set`, `add`) into one plain-language line for players. */
export function describeDynamicActions(
  actions: readonly TriggerAction[],
  ctx: DescribeContext,
): string {
  if (actions.length === 0) return "";
  const lookup = buildLookup([], ctx);
  const sep = ctx.language === "zh" ? "；" : "; ";
  return actions
    .map((a) => formatAction(a, lookup, ctx) + formatAddLimit(a, lookup, ctx))
    .join(sep);
}

/** Where `add` stops: nobody confirms these texts, so they have to say it themselves. */
function formatAddLimit(
  action: TriggerAction,
  lookup: NameLookup,
  ctx: DescribeContext,
): string {
  if (
    action.kind !== "add" ||
    !ctx.library ||
    isHiddenStateRef(action.state, lookup)
  )
    return "";
  const loc = locate(ctx.library, action.state, ctx.packageId);
  const spec = loc.ok ? specAt(loc.state.spec, loc.path) : undefined;
  if (spec?.kind !== "number") return "";
  const limit = action.value > 0 ? spec.max : spec.min;
  if (limit === undefined) return "";
  const zh = ctx.language === "zh";
  if (action.value > 0) return zh ? `（最高 ${limit}）` : ` (at most ${limit})`;
  return zh ? `（最低 ${limit}）` : ` (at least ${limit})`;
}

function formatEffectTriggering(
  wait: string,
  entrypoints: EffectEntrypoints,
  buttonPanels: readonly string[],
  runners: readonly string[],
  secret: boolean,
  zh: boolean,
): string {
  const hasAuto = entrypoints.triggerPackages.length > 0;
  const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
  const by =
    runners.length === 0
      ? ""
      : zh
        ? `（由${runners.map((n) => `「${n}」`).join("、")}）`
        : ` (by ${runners.map((n) => `"${n}"`).join(", ")})`;
  const panelsZh = buttonPanels.map((n) => `‘${n}’`).join("、");
  const panelsEn = buttonPanels.map((n) => `"${n}"`).join(", ");
  const panelClause =
    buttonPanels.length > 0
      ? zh
        ? `由玩家在${panelsZh}面板上点按钮`
        : `by the player clicking the button on the ${panelsEn} panel`
      : zh
        ? "由玩家点按钮"
        : "by the player clicking a button";
  const secretButtonZh = (also: boolean) =>
    buttonPanels.length > 0
      ? `公开以后，玩家${also ? "也" : ""}可以在${panelsZh}面板上点按钮`
      : `公开以后，玩家${also ? "也" : ""}可以点按钮`;
  const secretButtonEn = (also: boolean) =>
    buttonPanels.length > 0
      ? `the player can ${also ? "also " : ""}click the button on the ${panelsEn} panel`
      : `the player can ${also ? "also " : ""}click a button`;

  if (hasAuto && entrypoints.hasButton) {
    if (secret) {
      return zh
        ? `${wait}自动执行${by}；${secretButtonZh(true)}`
        : `${wait ? `${cap(wait)}, runs` : "Runs"} automatically${by}; once revealed, ${secretButtonEn(true)}`;
    }
    return zh
      ? `${wait}自动执行${by}；也可以${panelClause}`
      : `${wait ? `${cap(wait)}, runs` : "Runs"} automatically${by}; can also be run ${panelClause}`;
  }
  if (hasAuto) {
    return zh
      ? `${wait}自动执行${by}`
      : `${wait ? `${cap(wait)}, runs` : "Runs"} automatically${by}`;
  }
  if (entrypoints.hasButton) {
    if (secret) {
      return zh
        ? `${wait ? `${wait}，` : ""}${secretButtonZh(false)}`
        : `${wait ? `${cap(wait)}, once revealed, ` : "Once revealed, "}${secretButtonEn(false)}`;
    }
    return zh
      ? `${wait ? `${wait}，` : ""}${panelClause}执行`
      : `${wait ? `${cap(wait)}, run` : "Run"} ${panelClause}`;
  }
  return zh
    ? `${wait ? `${wait}，` : ""}现在没有东西会执行它`
    : `${wait ? `${cap(wait)}, nothing` : "Nothing"} runs it right now`;
}

function formatEffectRepeat(
  repeat: "once" | "many",
  hasEnd: boolean,
  entrypoints: EffectEntrypoints,
  zh: boolean,
): string {
  // An ending can be reached at most once per game regardless of `repeat`.
  if (hasEnd) {
    return zh
      ? "只在还没有结局时能执行，最多成功一次"
      : "only while there is no ending yet, at most once";
  }
  if (repeat === "once") return zh ? "只一次" : "once";
  if (entrypoints.hasButton) return zh ? "可以多次" : "multiple times";
  if (entrypoints.triggerPackages.length > 0) {
    return zh
      ? "允许重复（当前无按钮，自动只触发一次）"
      : "allows repeat (no button right now; automatic trigger runs once)";
  }
  return zh ? "允许重复" : "allows repeat";
}

function formatAfterMismatch(
  was: string | undefined,
  now: string | undefined,
  language: PlainLanguage,
): string {
  if (language === "zh") {
    const oldLabel = was ? `「${was}」` : "无";
    const newLabel = now ? `「${now}」` : "无";
    return `注意：之前确认时等待的事件字段是 ${oldLabel}，现在类型要求 ${newLabel}，请重新确认。`;
  }
  const oldLabel = was ? `"${was}"` : "none";
  const newLabel = now ? `"${now}"` : "none";
  return `Note: previously confirmed for event field ${oldLabel}, now the type uses ${newLabel}; confirm again.`;
}

function formatStuck(
  names: readonly string[],
  partly: boolean,
  language: PlainLanguage,
  kind: "rule" | "effect",
): string {
  if (language === "zh") {
    const list = names.map((n) => `「${n}」`).join("、");
    if (kind === "effect") {
      return `注意：这条效果不会发生。它在等${list}变成要求的样子，但没有哪条能发生的规则或效果会这样改。`;
    }
    return `注意：这条规则${partly ? "有一部分" : ""}不会发生。它在等${list}变成要求的样子，但没有哪条能发生的规则会这样改。`;
  }
  const list = names.map((n) => `"${n}"`).join(", ");
  if (kind === "effect") {
    return `Note: this effect can never happen. It waits for ${list}, and no rule or effect that can happen ever sets that.`;
  }
  return `Note: ${partly ? "part of this rule" : "this rule"} can never happen. It waits for ${list}, and no rule that can happen ever sets that.`;
}

/** Renders a list of translated rule items (states first, then triggers) into plain language. */
export function describeRuleItems(
  items: readonly RuleItem[],
  ctx: DescribeContext,
): string {
  if (items.length === 0) return "";
  const lookup = buildLookup(items, ctx);

  const states = items.filter((i): i is StateItem => i.type === "state");
  const triggers = items.filter((i): i is TriggerItem => i.type === "trigger");
  const lines: string[] = [];

  for (const st of states) {
    lines.push(formatCounterState(st, lookup, ctx));
  }
  for (const tr of triggers) {
    lines.push(...formatTrigger(tr, lookup, ctx));
  }
  return lines.join("\n");
}

interface NameLookup {
  readonly resolveItem: (rawRef: string) => Item | undefined;
  readonly isHiddenRef: (rawRef: string) => boolean;
  readonly mentionsSecret: (text: string) => boolean;
  readonly safeText: (text: string, forceRedact?: boolean) => string;
  readonly safeForeignText: (text: string, forceRedact?: boolean) => string;
  readonly mentionsForeignSecret: (text: string) => boolean;
  readonly labelItem: (item: Item) => string;
  readonly labelRef: (rawRef: string) => string;
  readonly labelHolder: (rawRef: string) => string;
  readonly labelPackage: (pkgId: string) => string;
}

function sameItemType(a: Item, b: Item): boolean {
  if (a.type !== b.type) return false;
  return a.type !== "other" || b.type !== "other" || a.typeName === b.typeName;
}

function isHiddenItem(item: Item, ctx: DescribeContext): boolean {
  if (!item.secret) return false;
  return ctx.redactSecrets === true || item.package !== ctx.packageId;
}

/**
 * Disambiguates a public item for player-facing manifests using its unique
 * package display name, or a 1-based ref-sorted ordinal — never internal IDs.
 */
export function labelPlayerItem(
  item: Item,
  index: PlayerNameIndex,
  extraLocalItems: readonly Item[] = [],
): string {
  const {
    language,
    secretMatcher,
    mineSecretMatcher,
    byName,
    displayNameByRef,
    pkgLabelById,
  } = index;
  if (item.secret) return secretLabel(language);
  const zh = language === "zh";
  const safe = (text: string) => secretMatcher.safe(text, language);
  const safeOf = (it: Item) =>
    it.package === MINE
      ? mineSecretMatcher.safe(it.name, language)
      : safe(it.name);
  const name = displayNameByRef.get(item.ref) ?? safeOf(item);
  if (name === secretLabel(language)) return name;
  const group = [
    ...(byName.get(name) ?? []),
    ...extraLocalItems.filter((o) => !o.secret && safeOf(o) === name),
  ].filter((o) => o.ref === item.ref || sameItemType(o, item));
  if (group.every((o) => o.ref === item.ref)) return name;
  const labelPkg = (pkgId: string) => pkgLabelById.get(pkgId) ?? safe(pkgId);
  const crossPkg = group.some((o) => o.package !== item.package);
  const myPkgName = labelPkg(item.package);
  const uniquePkg =
    crossPkg &&
    group.every((o) => o.ref === item.ref || labelPkg(o.package) !== myPkgName);
  let tag: string;
  if (uniquePkg) {
    tag = myPkgName;
  } else {
    const refs = [...new Set([item.ref, ...group.map((o) => o.ref)])].sort(
      (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    );
    const pos = refs.indexOf(item.ref) + 1;
    tag = zh ? `第 ${pos} 个` : `no. ${pos}`;
  }
  return zh ? `${name}（${tag}）` : `${name} (${tag})`;
}

function buildLookup(
  localList: readonly RuleItem[],
  ctx: DescribeContext,
): NameLookup {
  const localItems = new Map<string, RuleItem>();
  for (const item of localList) {
    localItems.set(item.id, item);
    localItems.set(item.ref, item);
  }
  const zh = ctx.language === "zh";
  const playerIdx =
    ctx.redactSecrets === true && ctx.playerIndex?.language === ctx.language
      ? ctx.playerIndex
      : undefined;

  const resolveItem = (rawRef: string): Item | undefined => {
    const trimmed = rawRef.trim();
    const local =
      localItems.get(trimmed) ?? localItems.get(`${ctx.packageId}#${trimmed}`);
    if (local) return local;

    if (ctx.library) {
      const res = ctx.library.resolve(trimmed, ctx.packageId);
      if (res.ok) {
        const found = ctx.library.items.get(res.ref);
        if (found) return found;
      }
    }
    if (ctx.package) {
      return ctx.package.items.find(
        (i) =>
          i.ref === trimmed || (!trimmed.includes("#") && i.id === trimmed),
      );
    }
    return undefined;
  };

  let index: PlayerNameIndex;
  let extraLocalItems: readonly Item[] = [];
  if (playerIdx) {
    index =
      ctx.secretMatcher && ctx.secretMatcher !== playerIdx.secretMatcher
        ? { ...playerIdx, secretMatcher: ctx.secretMatcher }
        : playerIdx;
    extraLocalItems = localList.filter(
      (item) => !item.secret && !ctx.library?.items.has(item.ref),
    );
  } else {
    const allByRef = new Map<string, Item>();
    if (ctx.library) {
      for (const [ref, item] of ctx.library.items) allByRef.set(ref, item);
    }
    if (ctx.package) {
      for (const item of ctx.package.items) {
        if (!allByRef.has(item.ref)) allByRef.set(item.ref, item);
      }
    }
    for (const item of localList) {
      if (!allByRef.has(item.ref)) allByRef.set(item.ref, item);
    }
    const allItems = [...allByRef.values()];
    const matcher =
      ctx.secretMatcher ??
      createSecretMatcher(allItems.filter((item) => isHiddenItem(item, ctx)));
    const pkgs = [
      ...(ctx.library?.packages ?? []),
      ...(ctx.package?.info ? [ctx.package.info] : []),
    ];
    index = buildNameIndex(
      allItems,
      pkgs,
      ctx.language,
      ctx.redactSecrets === true,
      (item) => isHiddenItem(item, ctx),
      matcher,
      ctx.packageId,
    );
  }
  const {
    secretMatcher: allMatcher,
    mineSecretMatcher,
    byName,
    displayNameByRef,
    pkgLabelById,
  } = index;
  // For `mine`, authored strings are redacted only against `mine`'s own secrets
  // (when redacting) so coincidental matches with world secrets stay verbatim.
  const ownMatcher =
    ctx.packageId === MINE
      ? ctx.redactSecrets === true
        ? mineSecretMatcher
        : NO_SECRET_MATCHER
      : allMatcher;

  const isHiddenRef = (rawRef: string): boolean => {
    const item = resolveItem(rawRef);
    return item !== undefined && isHiddenItem(item, ctx);
  };

  // Single choke point for all string values written into plain language:
  // hides all secrets when `redactSecrets` is true, and always hides foreign secrets.
  const safe = (text: string, forceRedact = false): string =>
    ownMatcher.safe(text, ctx.language, forceRedact);
  const safeForeign = (text: string, forceRedact = false): string =>
    allMatcher.safe(text, ctx.language, forceRedact);

  const labelPackage = (pkgId: string): string => {
    const cached = pkgLabelById.get(pkgId);
    if (cached !== undefined) return cached;
    const raw = ctx.package?.info?.id === pkgId ? ctx.package.info.name : pkgId;
    return ctx.redactSecrets === true && pkgId !== MINE
      ? safeForeign(raw)
      : flatText(raw);
  };

  const labelItem = (item: Item): string => {
    if (isHiddenItem(item, ctx)) return secretLabel(ctx.language);
    if (ctx.redactSecrets === true) {
      return labelPlayerItem(item, index, extraLocalItems);
    }
    const name = displayNameByRef.get(item.ref) ?? flatText(item.name);
    // Ignore hidden items so a secret item can never leak through disambiguation.
    const group = (byName.get(name) ?? []).filter(
      (o) => o.ref === item.ref || sameItemType(o, item),
    );
    if (group.every((o) => o.ref === item.ref)) return name;
    const crossPkg = group.some((o) => o.package !== item.package);
    const tag = crossPkg ? item.ref : item.id;
    return zh ? `${name}（${tag}）` : `${name} (${tag})`;
  };

  const labelRef = (rawRef: string): string => {
    const item = resolveItem(rawRef);
    return item ? labelItem(item) : safeForeign(rawRef);
  };

  const labelHolder = (rawRef: string): string => {
    const trimmed = rawRef.trim();
    if (trimmed === PLAYER) return zh ? "玩家" : "player";
    return labelRef(trimmed);
  };

  return {
    resolveItem,
    isHiddenRef,
    mentionsSecret: ownMatcher.matches,
    safeText: safe,
    safeForeignText: safeForeign,
    mentionsForeignSecret: allMatcher.matches,
    labelItem,
    labelRef,
    labelHolder,
    labelPackage,
  };
}

function formatCounterState(
  st: StateItem,
  lookup: NameLookup,
  ctx: DescribeContext,
): string {
  const zh = ctx.language === "zh";
  const label = lookup.labelItem(st);
  if (isHiddenItem(st, ctx)) {
    return st.spec.kind === "number"
      ? zh
        ? `暗中记一个数：${label}`
        : `Keep a hidden counter: ${label}`
      : zh
        ? `暗中记录：${label}`
        : `Keep a hidden state: ${label}`;
  }
  if (st.spec.kind === "number") {
    if (typeof st.initial === "number") {
      return zh
        ? `暗中记一个数：${label}，从 ${st.initial} 开始`
        : `Keep a hidden counter: ${label}, starting at ${st.initial}`;
    }
    return zh
      ? `暗中记一个数：${label}，初始为空`
      : `Keep a hidden counter: ${label}, starting empty`;
  }
  return zh
    ? `暗中记录：${label}，开局：${formatPlainValue(st.initial, lookup, ctx.language)}`
    : `Keep a hidden state: ${label}, starts: ${formatPlainValue(st.initial, lookup, ctx.language)}`;
}

function formatChancePercent(chance: number): string {
  const pct = chance * 100;
  // Keep up to 6 significant digits without rounding open-interval values to 0% or 100%.
  const rounded = Number(pct.toPrecision(6));
  if (rounded <= 0) return `${pct.toExponential(1)}%`;
  if (rounded >= 100) {
    const text = pct.toFixed(12).replace(/0+$/, "");
    return text === "100." ? "99.999999%" : `${text}%`;
  }
  return `${rounded}%`;
}

function resolveTypeItem(
  rawType: string,
  lookup: NameLookup,
  ctx: DescribeContext,
): TypeItem | undefined {
  const direct = lookup.resolveItem(rawType);
  if (direct?.type === "type") return direct;
  if (!ctx.library) return undefined;
  const types = [...ctx.library.items.values()].filter(
    (item): item is TypeItem => item.type === "type",
  );
  const pkg = ctx.library.packages.find((p) => p.id === ctx.packageId);
  const allowedPackages = new Set([ctx.packageId, ...(pkg?.needs ?? [])]);
  const found = findType(types, rawType.trim(), ctx.packageId, {
    allowedPackages,
  });
  return found.ok ? found.type : undefined;
}

function formatTrigger(
  trigger: TriggerItem,
  lookup: NameLookup,
  ctx: DescribeContext,
): string[] {
  const zh = ctx.language === "zh";
  if (trigger.replaces !== undefined) {
    const targetRef = trigger.replaces;
    const targetPkg = parseRef(targetRef)?.package;
    const orig =
      ctx.originals?.get(targetRef) ??
      (() => {
        const candidate = ctx.library?.triggers.get(targetRef);
        return candidate && candidate.package !== trigger.package
          ? candidate
          : undefined;
      })();
    const targetName = orig
      ? lookup.safeForeignText(orig.name, isHiddenItem(orig, ctx))
      : lookup.safeForeignText(targetRef);
    const pkgLabel = targetPkg ? lookup.labelPackage(targetPkg) : undefined;
    const head = pkgLabel
      ? zh
        ? `替换「${pkgLabel}」的规则「${targetName}」：`
        : `Replaces rule "${targetName}" in "${pkgLabel}":`
      : zh
        ? `替换规则「${targetName}」：`
        : `Replaces rule "${targetName}":`;

    const inheritedWhen = Boolean(
      orig &&
      ((trigger.when === undefined && orig.when !== undefined) ||
        (trigger.whenPackage !== undefined &&
          trigger.whenPackage !== trigger.package)),
    );
    const inheritedEvent = Boolean(
      orig &&
      trigger.forbid === undefined &&
      ((trigger.event === undefined && orig.event !== undefined) ||
        (trigger.eventPackage !== undefined &&
          trigger.eventPackage !== trigger.package)),
    );
    const effectiveNow: TriggerItem = orig
      ? {
          ...trigger,
          replaces: undefined,
          ...(trigger.forbid === undefined
            ? {
                event: trigger.event ?? orig.event,
                when: trigger.when ?? orig.when,
                repeat: trigger.repeat ?? orig.repeat,
                chance: trigger.chance ?? orig.chance,
              }
            : {
                when: trigger.when ?? orig.when,
              }),
        }
      : { ...trigger, replaces: undefined };

    if (!orig) {
      return [
        head,
        ...formatTriggerBody(effectiveNow, lookup, ctx).map((l) => `  ${l}`),
      ];
    }
    // When `mine` replaces a world rule, `Before:` and any inherited world
    // `when`/`event` still redact world secrets while `mine`'s own `After:` does not.
    const origLookup: NameLookup =
      ctx.packageId === MINE
        ? {
            ...lookup,
            safeText: lookup.safeForeignText,
            mentionsSecret: lookup.mentionsForeignSecret,
          }
        : lookup;
    const origSentence = ctx.originalSentences?.get(targetRef);
    const origLines =
      origSentence !== undefined && !lookup.mentionsForeignSecret(origSentence)
        ? [origSentence]
        : formatTriggerBody(orig, origLookup, ctx);
    const nowLines = formatTriggerBody(
      effectiveNow,
      lookup,
      ctx,
      inheritedWhen ? origLookup : lookup,
      inheritedEvent ? origLookup : lookup,
    );
    return [
      head,
      zh ? "  原来：" : "  Before:",
      ...origLines.map((l) => `    ${l}`),
      zh ? "  现在：" : "  After:",
      ...nowLines.map((l) => `    ${l}`),
    ];
  }
  return formatTriggerBody(trigger, lookup, ctx);
}

function formatTriggerBody(
  trigger: TriggerItem,
  lookup: NameLookup,
  ctx: DescribeContext,
  whenLookup: NameLookup = lookup,
  eventLookup: NameLookup = lookup,
): string[] {
  const zh = ctx.language === "zh";
  const redactText = isHiddenItem(trigger, ctx);
  const safeText = (text: string): string => lookup.safeText(text, redactText);

  if (trigger.each !== undefined) {
    const actions = trigger.outcomes[0]?.do ?? [];
    if (redactText) {
      const head = zh
        ? `当：${secretLabel(ctx.language)}（每个条目各执行一次）：`
        : `When: ${secretLabel(ctx.language)} (once per item):`;
      return [
        head,
        ...formatOutcomeActions(actions, lookup, ctx, "  ", redactText),
      ];
    }
    const typeItem = resolveTypeItem(trigger.each.type, lookup, ctx);
    const typeLabel = typeItem
      ? lookup.labelItem(typeItem)
      : lookup.safeText(trigger.each.type);
    const isSingle = typeItem?.fields[trigger.each.event]?.spec.kind === "text";
    const secretPart =
      trigger.secret && !ctx.redactSecrets ? (zh ? "，秘密" : ", secret") : "";
    const head = isSingle
      ? zh
        ? `当每个「${typeLabel}」条目发生对应事件时（每个条目各执行一次${secretPart}）：`
        : `When each "${typeLabel}" item's event happens (once per item${secretPart}):`
      : zh
        ? `当每个「${typeLabel}」条目完成全部步骤时（每个条目各执行一次${secretPart}）：`
        : `When each "${typeLabel}" item finishes all steps (once per item${secretPart}):`;
    return [
      head,
      ...formatOutcomeActions(
        actions,
        lookup,
        { ...ctx, eachType: typeItem },
        "  ",
        redactText,
      ),
    ];
  }

  if (trigger.forbid !== undefined) {
    const whenText = redactText
      ? secretLabel(ctx.language)
      : trigger.when
        ? formatCondition(trigger.when, whenLookup, ctx)
        : "";
    const secretTag =
      trigger.secret && !ctx.redactSecrets
        ? zh
          ? "（秘密）"
          : " (secret)"
        : "";
    const head = zh
      ? `当：${whenText}${secretTag}`
      : `When: ${whenText}${secretTag}`;
    const body = zh
      ? `  提醒主持人不要让它发生：${safeText(trigger.forbid)}`
      : `  Remind host not to let this happen: ${safeText(trigger.forbid)}`;
    return [head, body];
  }

  const modifiers: string[] = [];
  if (trigger.repeat === "once") {
    modifiers.push(zh ? "只一次" : "once");
  } else if (trigger.repeat === "every-turn") {
    modifiers.push(zh ? "每回合末" : "end of every turn");
  } else if (trigger.event !== undefined) {
    modifiers.push(
      zh ? "发生了的每一回合都算一次" : "counts once in every turn it happens",
    );
  } else {
    modifiers.push(
      zh
        ? "每次变成这样时算一次（同一回合最多一次）"
        : "once each time this becomes true (at most once per turn)",
    );
  }
  if (trigger.chance !== undefined) {
    const pct = formatChancePercent(trigger.chance);
    modifiers.push(zh ? `${pct} 概率` : `${pct} chance`);
  }
  if (trigger.secret && !ctx.redactSecrets) {
    modifiers.push(zh ? "秘密" : "secret");
  }

  let head: string;
  if (redactText) {
    head = zh
      ? `当：${secretLabel("zh")}（${modifiers.join("，")}）`
      : `When: ${secretLabel("en")} (${modifiers.join(", ")})`;
  } else if (trigger.event !== undefined) {
    const eventText = eventLookup.safeText(trigger.event, redactText);
    if (trigger.when) {
      const whenText = formatCondition(trigger.when, whenLookup, ctx);
      head = zh
        ? `当：${eventText}（前提：${whenText}，${modifiers.join("，")}）`
        : `When: ${eventText} (requires: ${whenText}; ${modifiers.join(", ")})`;
    } else {
      head = zh
        ? `当：${eventText}（${modifiers.join("，")}）`
        : `When: ${eventText} (${modifiers.join(", ")})`;
    }
  } else {
    const whenText = trigger.when
      ? formatCondition(trigger.when, whenLookup, ctx)
      : "";
    head = zh
      ? `当：${whenText}（${modifiers.join("，")}）`
      : `When: ${whenText} (${modifiers.join(", ")})`;
  }

  const lines = [head];
  if (trigger.outcomes.length === 1 && trigger.outcomes[0]!.if === undefined) {
    lines.push(
      ...formatOutcomeActions(
        trigger.outcomes[0]!.do,
        lookup,
        ctx,
        "  ",
        redactText,
      ),
    );
  } else {
    lines.push(
      zh
        ? "  最多发生其中一种，分不清就都不发生："
        : "  At most one happens; if unclear, none happens:",
    );
    for (const outcome of trigger.outcomes) {
      const label = safeText(outcome.if ?? "");
      lines.push(zh ? `  如果「${label}」：` : `  If "${label}":`);
      lines.push(
        ...formatOutcomeActions(outcome.do, lookup, ctx, "    ", redactText),
      );
    }
  }
  return lines;
}

function formatOutcomeActions(
  actions: readonly TriggerAction[],
  lookup: NameLookup,
  ctx: DescribeContext,
  indent: string,
  redactText = false,
): string[] {
  const zh = ctx.language === "zh";
  const lines = actions.map(
    (action) => `${indent}${formatAction(action, lookup, ctx, redactText)}`,
  );

  // Highlight one-sided gifts from a character to the player unless the player or a playable character pays.
  const givesFromCharToPlayer = actions.some((a) => {
    if (a.kind !== "give" || a.to.trim() !== PLAYER) return false;
    if (lookup.isHiddenRef(a.thing)) return false;
    const from = a.from.trim();
    if (from === NONE || from === PLAYER) return false;
    return lookup.resolveItem(from)?.type === "character";
  });
  const givesFromPlayer = actions.some((a) => {
    if (a.kind !== "give") return false;
    const from = a.from.trim();
    if (from === PLAYER) return true;
    const item = lookup.resolveItem(from);
    return item?.type === "character" && item.playable;
  });
  if (givesFromCharToPlayer && !givesFromPlayer) {
    lines.push(
      `${indent}${zh ? "这一步玩家不用交出东西" : "the player gives up nothing in this step"}`,
    );
  }
  return lines;
}

function isHiddenStateRef(rawState: string, lookup: NameLookup): boolean {
  const trimmed = rawState.trim();
  if (trimmed === "turn") return false;
  const parsed = parseRef(trimmed);
  if (!parsed) return lookup.isHiddenRef(trimmed);
  const baseRef = parsed.package ? `${parsed.package}#${parsed.id}` : parsed.id;
  if (lookup.isHiddenRef(baseRef)) return true;
  if (parsed.key && parsed.key !== "*" && lookup.isHiddenRef(parsed.key)) {
    return true;
  }
  return false;
}

function formatAction(
  action: TriggerAction,
  lookup: NameLookup,
  ctx: DescribeContext,
  redactText = false,
): string {
  const zh = ctx.language === "zh";
  const safeText = (text: string): string => lookup.safeText(text, redactText);

  switch (action.kind) {
    case "give": {
      if (lookup.isHiddenRef(action.thing)) {
        return zh
          ? `转移${secretLabel(ctx.language)}`
          : `transfer ${secretLabel(ctx.language)}`;
      }
      const thing = lookup.labelRef(action.thing);
      const fromRaw = action.from.trim();
      const toRaw = action.to.trim();
      if (fromRaw === NONE) {
        const to = lookup.labelHolder(toRaw);
        return zh
          ? `凭空新增 → ${to}  ${thing} ×${action.count}`
          : `created from nothing -> ${to}: ${thing} x${action.count}`;
      }
      if (toRaw === NONE) {
        const from = lookup.labelHolder(fromRaw);
        return zh
          ? `${from} 用掉  ${thing} ×${action.count}`
          : `${from} uses up ${thing} x${action.count}`;
      }
      const from = lookup.labelHolder(fromRaw);
      const to = lookup.labelHolder(toRaw);
      return zh
        ? `${from} → ${to}  ${thing} ×${action.count}`
        : `${from} -> ${to}: ${thing} x${action.count}`;
    }
    case "set": {
      if (isHiddenStateRef(action.state, lookup)) {
        return zh
          ? `改动${secretLabel(ctx.language)}`
          : `change ${secretLabel(ctx.language)}`;
      }
      const st = formatStateRef(action.state, lookup, ctx);
      if (
        typeof action.value === "boolean" &&
        stateValueSpec(action.state, lookup)?.kind === "flag"
      ) {
        return zh
          ? `${st} 变为${action.value ? "成立" : "不成立"}`
          : `${st} ${action.value ? "now holds" : "no longer holds"}`;
      }
      const val = formatPlainValue(
        action.value,
        lookup,
        ctx.language,
        false,
        redactText,
      );
      return zh ? `${st} 设为 ${val}` : `set ${st} to ${val}`;
    }
    case "add": {
      if (isHiddenStateRef(action.state, lookup)) {
        return zh
          ? `改动${secretLabel(ctx.language)}`
          : `change ${secretLabel(ctx.language)}`;
      }
      const st = formatStateRef(action.state, lookup, ctx);
      const delta =
        action.value >= 0 ? `+${action.value}` : String(action.value);
      return `${st} ${delta}`;
    }
    case "tell": {
      if (action.to !== undefined) {
        const target = lookup.resolveItem(action.to);
        const targetPkg = target?.package ?? parseRef(action.to)?.package;
        const who = lookup.labelRef(action.to);
        // Hide private tell text in player consent and when another package views a replaced rule.
        if (
          ctx.redactSecrets === true ||
          redactText ||
          (targetPkg !== undefined && targetPkg !== ctx.packageId)
        ) {
          return zh
            ? `会私下告诉${who}一件事`
            : `privately tells ${who} something`;
        }
        return zh
          ? `私下告诉${who}：${safeText(action.text)}`
          : `Tell ${who} privately: ${safeText(action.text)}`;
      }
      return zh
        ? `告诉主持人：${safeText(action.text)}`
        : `Tell host: ${safeText(action.text)}`;
    }
    case "reveal": {
      const item = lookup.labelRef(action.item);
      return zh ? `公开秘密：${item}` : `reveal secret: ${item}`;
    }
    case "end":
      return zh
        ? `达成结局：${safeText(action.text)}`
        : `reach ending: ${safeText(action.text)}`;
    case "notice":
      return zh
        ? `提示玩家：${safeText(action.text)}`
        : `Notice player: ${safeText(action.text)}`;
    case "apply": {
      const tag = formatEffectTag(
        ctx.eachType,
        action.effect,
        ctx.language,
        safeText,
      );
      return zh
        ? `执行该条目的效果${tag}（单独成组，失败不影响其余）`
        : `apply this item's effect${tag} (runs separately; failure does not affect the rest)`;
    }
  }
}

function unwrapCondition(cond: Condition): Condition {
  let cur = cond;
  for (;;) {
    if ("all" in cur && cur.all.length === 1) cur = cur.all[0]!;
    else if ("any" in cur && cur.any.length === 1) cur = cur.any[0]!;
    else return cur;
  }
}

function formatCondition(
  rawCond: Condition,
  lookup: NameLookup,
  ctx: DescribeContext,
  parent?: "all" | "any",
): string {
  const cond = unwrapCondition(rawCond);
  const zh = ctx.language === "zh";
  if ("all" in cond) {
    const joined = cond.all
      .map((c) => formatCondition(c, lookup, ctx, "all"))
      .join(zh ? " 且 " : " and ");
    return parent === "any" && cond.all.length > 1
      ? wrapParen(joined, zh)
      : joined;
  }
  if ("any" in cond) {
    const joined = cond.any
      .map((c) => formatCondition(c, lookup, ctx, "any"))
      .join(zh ? " 或 " : " or ");
    return parent === "all" && cond.any.length > 1
      ? wrapParen(joined, zh)
      : joined;
  }
  if ("not" in cond) {
    const inner = unwrapCondition(cond.not);
    if ("has" in inner) {
      if (
        lookup.isHiddenRef(inner.has.who) ||
        lookup.isHiddenRef(inner.has.thing)
      ) {
        return zh ? `不是：${secretLabel("zh")}` : `not: ${secretLabel("en")}`;
      }
      const who = lookup.labelHolder(inner.has.who);
      const thing = lookup.labelRef(inner.has.thing);
      const min =
        inner.has.min ?? (inner.has.max === undefined ? 1 : undefined);
      const max = inner.has.max;
      if (min === 1 && max === undefined) {
        return zh ? `${who}没有${thing}` : `${who} does not have ${thing}`;
      }
      if ((min === 0 || min === undefined) && max === 0) {
        return zh ? `${who}拥有${thing}` : `${who} has ${thing}`;
      }
    }
    const text = formatCondition(inner, lookup, ctx);
    const compound =
      ("all" in inner && inner.all.length > 1) ||
      ("any" in inner && inner.any.length > 1);
    return zh
      ? `不是：${compound ? wrapParen(text, true) : text}`
      : `not: ${compound ? wrapParen(text, false) : text}`;
  }
  if ("has" in cond) {
    if (
      lookup.isHiddenRef(cond.has.who) ||
      lookup.isHiddenRef(cond.has.thing)
    ) {
      return secretLabel(ctx.language);
    }
    const who = lookup.labelHolder(cond.has.who);
    const thing = lookup.labelRef(cond.has.thing);
    const min = cond.has.min ?? (cond.has.max === undefined ? 1 : undefined);
    const max = cond.has.max;
    return formatHasCondition(who, thing, min, max, zh);
  }
  if ("at" in cond) {
    if (lookup.isHiddenRef(cond.at.who) || lookup.isHiddenRef(cond.at.place)) {
      return secretLabel(ctx.language);
    }
    const who = lookup.labelHolder(cond.at.who);
    const place = lookup.labelRef(cond.at.place);
    return zh ? `${who} 在 ${place}` : `${who} is at ${place}`;
  }
  if (isHiddenStateRef(cond.state, lookup)) {
    return secretLabel(ctx.language);
  }
  const label = formatStateRef(cond.state, lookup, ctx);
  const isFlag = stateValueSpec(cond.state, lookup)?.kind === "flag";
  return formatComparison(label, cond.test, lookup, ctx.language, isFlag);
}

/** Resolves the ValueSpec of a state ref (walking record `path` through typed `fields`). */
function stateValueSpec(
  rawState: string,
  lookup: NameLookup,
): ValueSpec | undefined {
  const trimmed = rawState.trim();
  if (trimmed === "turn") return { kind: "number" };
  const parsed = parseRef(trimmed);
  if (!parsed) return undefined;
  const baseRef = parsed.package ? `${parsed.package}#${parsed.id}` : parsed.id;
  const item = lookup.resolveItem(baseRef);
  if (item?.type !== "state") return undefined;
  let spec: ValueSpec | undefined = item.spec;
  for (const seg of parsed.path) {
    if (
      spec?.kind === "record" &&
      spec.fields &&
      Object.hasOwn(spec.fields, seg)
    ) {
      spec = spec.fields[seg]!.spec;
    } else {
      return undefined;
    }
  }
  return spec;
}

function formatHasCondition(
  who: string,
  thing: string,
  min: number | undefined,
  max: number | undefined,
  zh: boolean,
): string {
  if (min !== undefined && max !== undefined) {
    if (min === 0 && max === 0)
      return zh ? `${who}没有${thing}` : `${who} has no ${thing}`;
    if (min === max)
      return zh
        ? `${who} 拥有恰好 ${min} 件 ${thing}`
        : `${who} has exactly ${min} ${thing}`;
    return zh
      ? `${who} 拥有 ${min} 到 ${max} 件 ${thing}`
      : `${who} has ${min} to ${max} ${thing}`;
  }
  if (max !== undefined) {
    if (max === 0) return zh ? `${who}没有${thing}` : `${who} has no ${thing}`;
    return zh
      ? `${who} 最多拥有 ${max} 件 ${thing}`
      : `${who} has at most ${max} ${thing}`;
  }
  const count = min ?? 1;
  if (count === 1) return zh ? `${who} 拥有 ${thing}` : `${who} has ${thing}`;
  return zh
    ? `${who} 至少拥有 ${count} 件 ${thing}`
    : `${who} has at least ${count} ${thing}`;
}

function formatComparison(
  label: string,
  test: Comparison,
  lookup: NameLookup,
  lang: PlainLanguage,
  isFlag: boolean,
): string {
  const zh = lang === "zh";
  const flagPhrase = (holds: boolean) =>
    zh
      ? `‘${label}’${holds ? "成立" : "不成立"}`
      : `"${label}" ${holds ? "holds" : "does not hold"}`;

  const hasOther =
    test.min !== undefined ||
    test.max !== undefined ||
    test.in !== undefined ||
    test.has !== undefined;
  if (
    isFlag &&
    !hasOther &&
    typeof test.is === "boolean" &&
    test.not === undefined
  ) {
    return flagPhrase(test.is);
  }
  if (
    isFlag &&
    !hasOther &&
    typeof test.not === "boolean" &&
    test.is === undefined
  ) {
    return flagPhrase(!test.not);
  }

  const clauses: string[] = [];

  if (test.is !== undefined) {
    const val = formatPlainValue(test.is, lookup, lang, true);
    clauses.push(zh ? `为 ${val}` : `is ${val}`);
  }
  if (test.not !== undefined) {
    const val = formatPlainValue(test.not, lookup, lang, true);
    clauses.push(zh ? `不是 ${val}` : `is not ${val}`);
  }
  if (test.min !== undefined && test.max !== undefined) {
    if (test.min === test.max) {
      clauses.push(zh ? `为 ${test.min}` : `is ${test.min}`);
    } else {
      clauses.push(
        zh
          ? `在 ${test.min} 到 ${test.max} 之间`
          : `is between ${test.min} and ${test.max}`,
      );
    }
  } else if (test.min !== undefined) {
    clauses.push(zh ? `至少为 ${test.min}` : `is at least ${test.min}`);
  } else if (test.max !== undefined) {
    clauses.push(zh ? `最多为 ${test.max}` : `is at most ${test.max}`);
  }
  if (test.in !== undefined) {
    const list = test.in
      .map((v) => formatPlainValue(v, lookup, lang, true))
      .join(zh ? "、" : ", ");
    clauses.push(zh ? `是 ${list} 之一` : `is one of ${list}`);
  }
  if (test.has !== undefined) {
    const val = formatPlainValue(test.has, lookup, lang, true);
    clauses.push(zh ? `包含 ${val}` : `contains ${val}`);
  }

  return `${label} ${clauses.join(zh ? " 且 " : " and ")}`;
}

function formatStateRef(
  rawState: string,
  lookup: NameLookup,
  ctx: DescribeContext,
): string {
  const zh = ctx.language === "zh";
  const trimmed = rawState.trim();
  if (trimmed === "turn") return zh ? "回合数" : "turn";
  const parsed = parseRef(trimmed);
  if (!parsed) return lookup.labelRef(trimmed);

  const baseRef = parsed.package ? `${parsed.package}#${parsed.id}` : parsed.id;
  const stateItem = lookup.resolveItem(baseRef);
  const stateName = stateItem
    ? lookup.labelItem(stateItem)
    : lookup.safeForeignText(baseRef);
  const pathSafe =
    stateItem?.package === MINE ? lookup.safeText : lookup.safeForeignText;
  const pathPart =
    parsed.path.length > 0
      ? `.${parsed.path.map((seg) => pathSafe(seg)).join(".")}`
      : "";
  if (parsed.key === undefined) return `${stateName}${pathPart}`;
  if (parsed.key === "*") {
    return zh
      ? `某个角色的${stateName}${pathPart}`
      : `some character's ${stateName}${pathPart}`;
  }
  const whoName = lookup.labelHolder(parsed.key);
  return zh
    ? `${whoName}的${stateName}${pathPart}`
    : `${whoName}'s ${stateName}${pathPart}`;
}

function formatPlainValue(
  value: Json,
  lookup: NameLookup,
  lang: PlainLanguage,
  quoteStrings = false,
  redactStrings = false,
): string {
  const zh = lang === "zh";
  if (value === null) return zh ? "空" : "empty";
  if (typeof value === "boolean")
    return zh ? (value ? "成立" : "不成立") : value ? "yes" : "no";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    if (redactStrings) return secretLabel(lang);
    const flat = flatText(value);
    if (flat.length === 0) return zh ? "空文本" : '""';
    if (lookup.mentionsSecret(flat)) return secretLabel(lang);
    return quoteStrings ? (zh ? `「${flat}」` : `"${flat}"`) : flat;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => formatPlainValue(v, lookup, lang, quoteStrings, redactStrings)).join(zh ? "、" : ", ")}]`;
  }
  return `{${Object.entries(value)
    .map(
      ([k, v]) =>
        `${lookup.safeText(k, redactStrings)}: ${formatPlainValue(v, lookup, lang, quoteStrings, redactStrings)}`,
    )
    .join(zh ? "，" : ", ")}}`;
}

const wrapParen = (text: string, zh: boolean): string =>
  zh ? `（${text}）` : `(${text})`;

export interface DuplicateGiveOverlap {
  /** Where the two stand in the list the author sees. */
  readonly numbers: readonly [number, number];
  readonly thing: string;
  readonly from: string;
  readonly to: string;
  readonly count: number;
}

function canonicalGiveRef(
  raw: string,
  pkgId: string,
  library: Library,
): string {
  const trimmed = raw.trim();
  if (trimmed === PLAYER || trimmed === NONE) return trimmed;
  const res = library.resolve(trimmed, pkgId);
  if (res.ok) return res.ref;
  return trimmed.includes("#") ? trimmed : `${pkgId}#${trimmed}`;
}

/**
 * Finds transfers with identical thing, sender, receiver, and count in two
 * translated rules, or in a rule and an effect, of the same package.
 */
export function findDuplicateGiveOverlaps(
  inspection: RuleLockInspection,
): DuplicateGiveOverlap[] {
  const pkgId = inspection.package.info?.id;
  if (!pkgId) return [];
  const lib = inspection.library;

  interface GiveEntry {
    readonly num: number;
    readonly isRule: boolean;
    readonly key: string;
    readonly thing: string;
    readonly from: string;
    readonly to: string;
    readonly count: number;
  }

  const gives: GiveEntry[] = [];
  inspection.sentences.forEach((sentence, idx) => {
    if (sentence.status !== "pending" && sentence.status !== "confirmed")
      return;
    const isRule = sentence.kind === "rule";
    const actions = isRule
      ? sentence.rule.items.flatMap((item) =>
          item.type === "trigger" ? item.outcomes.flatMap((o) => o.do) : [],
        )
      : (sentence.effect.effect?.do ?? []);
    const seen = new Set<string>();
    for (const action of actions) {
      if (action.kind !== "give") continue;
      const thing = canonicalGiveRef(action.thing, pkgId, lib);
      const from = canonicalGiveRef(action.from, pkgId, lib);
      const to = canonicalGiveRef(action.to, pkgId, lib);
      const key = `${thing}\0${from}\0${to}\0${action.count}`;
      if (seen.has(key)) continue;
      seen.add(key);
      gives.push({
        num: idx + 1,
        isRule,
        key,
        thing,
        from,
        to,
        count: action.count,
      });
    }
  });

  // Rules come first in the list. Two effects are two offers, which is normal.
  return gives.flatMap((a, i) =>
    a.isRule
      ? gives
          .slice(i + 1)
          .filter((b) => b.key === a.key)
          .map((b) => ({
            numbers: [a.num, b.num] as const,
            thing: a.thing,
            from: a.from,
            to: a.to,
            count: a.count,
          }))
      : [],
  );
}

/** Formats those transfers as notes in plain author language. */
export function formatDuplicateGiveHints(
  inspection: RuleLockInspection,
  language: PlainLanguage,
): string[] {
  const pkgId = inspection.package.info?.id;
  if (!pkgId) return [];
  const overlaps = findDuplicateGiveOverlaps(inspection);
  if (overlaps.length === 0) return [];

  const ctx: DescribeContext = {
    library: inspection.library,
    package: inspection.package,
    packageId: pkgId,
    language,
  };
  const lookup = buildLookup([], ctx);
  const zh = language === "zh";

  return overlaps.map((o) => {
    const thing = lookup.labelRef(o.thing);
    const transfer =
      o.from === NONE
        ? zh
          ? `凭空新增 ${thing} ×${o.count} 给 ${lookup.labelHolder(o.to)}`
          : `create ${thing} x${o.count} for ${lookup.labelHolder(o.to)}`
        : o.to === NONE
          ? zh
            ? `${lookup.labelHolder(o.from)} 用掉 ${thing} ×${o.count}`
            : `${lookup.labelHolder(o.from)} uses up ${thing} x${o.count}`
          : zh
            ? `${lookup.labelHolder(o.from)} → ${lookup.labelHolder(o.to)} ${thing} ×${o.count}`
            : `${lookup.labelHolder(o.from)} -> ${lookup.labelHolder(o.to)}: ${thing} x${o.count}`;
    return zh
      ? `提示：第 ${o.numbers[0]} 条和第 ${o.numbers[1]} 条都会执行「${transfer}」。可能会给两次；东西只有一份时，先发生的会让另一条做不成。`
      : `Note: #${o.numbers[0]} and #${o.numbers[1]} both transfer "${transfer}". It may be granted twice; when there is only one, whichever happens first keeps the other from working.`;
  });
}

function ruleStatusLabel(
  status: "untranslated" | "pending" | "confirmed" | "missing",
  lang: PlainLanguage,
): string {
  if (lang === "zh") {
    switch (status) {
      case "untranslated":
        return "未翻译";
      case "pending":
        return "待确认";
      case "confirmed":
        return "已确认";
      case "missing":
        return "缺东西";
    }
  }
  return status;
}

function formatEffectTitle(
  itemId: string,
  itemName: string,
  inspection: RuleLockInspection,
  lang: PlainLanguage,
): string {
  const name = flatText(itemName);
  const duplicate = inspection.package.items.some(
    (other) =>
      other.type === "other" &&
      other.id !== itemId &&
      flatText(other.name) === name,
  );
  if (!duplicate) return name;
  return lang === "zh" ? `${name}（${itemId}）` : `${name} (${itemId})`;
}

/** Formats one numbered rule or effect entry from a RuleLockInspection. */
export function formatRuleSentenceBlock(
  index: number,
  inspection: RuleLockInspection,
): string {
  const pkg = inspection.package;
  const lib = inspection.library;
  const info = pkg.info!;
  const sentence = inspection.sentences[index]!;
  const findings = inspection.findings.get(index);
  const lang = pickPlainLanguage(info.language, sentence.sentence);

  const foreignHidden = [...lib.items.values()].filter(
    (i) => i.secret && i.package !== info.id,
  );
  const head =
    sentence.kind === "rule"
      ? `${index + 1}. [${ruleStatusLabel(sentence.status, lang)}] ${sentence.sentence}`
      : (() => {
          const title = formatEffectTitle(
            sentence.effect.itemId,
            sentence.effect.itemName,
            inspection,
            lang,
          );
          const typeItem = lib.items.get(sentence.effect.typeRef);
          const label = formatEffectHeading({
            typeItem: typeItem?.type === "type" ? typeItem : undefined,
            itemTitle: title,
            field: sentence.effect.field,
            lang,
            safeText: (s) => safeText(s, foreignHidden, lang),
          });
          return lang === "zh"
            ? `${index + 1}. [${ruleStatusLabel(sentence.status, lang)}] ${label}：${sentence.sentence}`
            : `${index + 1}. [${ruleStatusLabel(sentence.status, lang)}] ${label}: ${sentence.sentence}`;
        })();
  const lines = [head];

  if (sentence.kind === "effect" && sentence.effect.events.length > 0) {
    const safeEvs = sentence.effect.events.map((s) =>
      safeText(s, foreignHidden, lang),
    );
    lines.push(
      safeEvs.length === 1
        ? lang === "zh"
          ? `   要发生：${safeEvs[0]}`
          : `   Must happen: ${safeEvs[0]}`
        : lang === "zh"
          ? `   依次要发生：${safeEvs.join(" → ")}`
          : `   In order: ${safeEvs.join(" -> ")}`,
    );
  }

  if (sentence.status === "missing" && sentence.missing) {
    const cleanMissing = flatText(sentence.missing);
    lines.push(
      lang === "zh"
        ? `   缺少：${cleanMissing}`
        : `   Missing: ${cleanMissing}`,
    );
  } else {
    const describeCtx = {
      library: lib,
      package: pkg,
      packageId: info.id,
      language: info.language,
      stuck: findings?.stuck,
      originals: inspection.originals,
      originalSentences: inspection.originalSentences,
    };
    const plain =
      sentence.kind === "rule"
        ? describeRule(sentence.rule, describeCtx)
        : describeEffect(sentence.effect, describeCtx);
    if (plain) {
      for (const line of plain.split("\n")) lines.push(`   ${line}`);
    }
  }

  for (const err of findings?.errors ?? []) {
    lines.push(lang === "zh" ? `   错误：${err}` : `   Error: ${err}`);
  }
  return lines.join("\n");
}

/**
 * Formats the unified numbered list of rules and effects (with any duplicate
 * rule/effect transfer hints), shared by `covel rules` and `covel create`.
 */
export function formatRuleListing(
  inspection: RuleLockInspection,
  language?: PlainLanguage,
): string {
  const info = inspection.package.info!;
  const sample = inspection.sentences.map((s) => s.sentence).join(" ");
  const uiLang = language ?? pickPlainLanguage(info.language, sample);
  if (inspection.sentences.length === 0) {
    return uiLang === "zh"
      ? `${info.id} 中没有规则。`
      : `No rules in ${info.id}.`;
  }
  const blocks = inspection.sentences.map((_, i) =>
    formatRuleSentenceBlock(i, inspection),
  );
  const hints = formatDuplicateGiveHints(inspection, uiLang);
  return hints.length > 0
    ? `${blocks.join("\n")}\n\n${hints.join("\n")}`
    : blocks.join("\n");
}
