/**
 * Deterministic plain-language rendering of translated rule items (triggers and
 * hidden counter states) in Chinese and English, using display names only.
 */
import { parseRef } from "../refs.js";
import {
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
} from "../types.js";
import type { StuckRule } from "./lock.js";

export type PlainLanguage = "zh" | "en";

export interface DescribeContext {
  readonly library?: Library;
  readonly package?: LoadedPackage;
  readonly packageId: string;
  readonly language: PlainLanguage;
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
): string {
  const clean = flatText(reason);
  return language === "zh"
    ? `没译成，换个说法试试。检查出的问题：${clean}`
    : `Could not translate this rule; try rephrasing it. Issues found: ${clean}`;
}

/** Renders one LoadedRule's translated items into plain language (empty if untranslated/missing). */
export function describeRule(
  rule: LoadedRule,
  ctx: {
    readonly library?: Library;
    readonly package?: LoadedPackage;
    readonly packageId: string;
    readonly language?: string;
    readonly stuck?: StuckRule;
  },
): string {
  if (rule.items.length === 0) return "";
  const { stuck, ...rest } = ctx;
  const language = pickPlainLanguage(ctx.language, rule.sentence);
  const plain = { ...rest, language };
  const text = describeRuleItems(rule.items, plain);
  if (!stuck) return text;
  const lookup = buildLookup(rule.items, plain);
  const names = stuck.states.map((s) => formatStateRef(s, lookup, plain));
  return `${text}\n${formatStuck(names, stuck.partly, language)}`;
}

function formatStuck(
  names: readonly string[],
  partly: boolean,
  language: PlainLanguage,
): string {
  if (language === "zh") {
    const list = names.map((n) => `「${n}」`).join("、");
    return `注意：这条规则${partly ? "有一部分" : ""}不会发生。它在等${list}变成要求的样子，但没有哪条能发生的规则会这样改。`;
  }
  const list = names.map((n) => `"${n}"`).join(", ");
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
    lines.push(formatCounterState(st, lookup, ctx.language));
  }
  for (const tr of triggers) {
    lines.push(...formatTrigger(tr, lookup, ctx));
  }
  return lines.join("\n");
}

interface NameLookup {
  readonly resolveItem: (rawRef: string) => Item | undefined;
  readonly labelItem: (item: Item) => string;
  readonly labelRef: (rawRef: string) => string;
  readonly labelHolder: (rawRef: string) => string;
}

function sameItemType(a: Item, b: Item): boolean {
  if (a.type !== b.type) return false;
  return a.type !== "other" || b.type !== "other" || a.typeName === b.typeName;
}

function buildLookup(
  localList: readonly RuleItem[],
  ctx: DescribeContext,
): NameLookup {
  const localItems = new Map<string, RuleItem>();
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
    localItems.set(item.id, item);
    localItems.set(item.ref, item);
    if (!allByRef.has(item.ref)) allByRef.set(item.ref, item);
  }
  const allItems = [...allByRef.values()];
  const zh = ctx.language === "zh";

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

  const labelItem = (item: Item): string => {
    const name = flatText(item.name);
    const duplicate = allItems.some(
      (other) =>
        other.ref !== item.ref &&
        other.package === item.package &&
        sameItemType(other, item) &&
        flatText(other.name) === name,
    );
    if (!duplicate) return name;
    return zh ? `${name}（${item.id}）` : `${name} (${item.id})`;
  };

  const labelRef = (rawRef: string): string => {
    const item = resolveItem(rawRef);
    return item ? labelItem(item) : flatText(rawRef);
  };

  const labelHolder = (rawRef: string): string => {
    const trimmed = rawRef.trim();
    if (trimmed === PLAYER) return zh ? "玩家" : "player";
    return labelRef(trimmed);
  };

  return { resolveItem, labelItem, labelRef, labelHolder };
}

function formatCounterState(
  st: StateItem,
  lookup: NameLookup,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const label = lookup.labelItem(st);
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
    ? `暗中记录：${label}，初始为 ${formatPlainValue(st.initial, lang)}`
    : `Keep a hidden state: ${label}, starting at ${formatPlainValue(st.initial, lang)}`;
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

function formatTrigger(
  trigger: TriggerItem,
  lookup: NameLookup,
  ctx: DescribeContext,
): string[] {
  const zh = ctx.language === "zh";

  if (trigger.forbid !== undefined) {
    const whenText = trigger.when
      ? formatCondition(trigger.when, lookup, ctx)
      : "";
    const secretTag = trigger.secret ? (zh ? "（秘密）" : " (secret)") : "";
    const head = zh
      ? `当：${whenText}${secretTag}`
      : `When: ${whenText}${secretTag}`;
    const body = zh
      ? `  提醒主持人不要让它发生：${flatText(trigger.forbid)}`
      : `  Remind host not to let this happen: ${flatText(trigger.forbid)}`;
    return [head, body];
  }

  const modifiers: string[] = [];
  if (trigger.repeat === "once") {
    modifiers.push(zh ? "只一次" : "once");
  } else if (trigger.repeat === "every-turn") {
    modifiers.push(zh ? "每回合末" : "end of every turn");
  } else if (trigger.event !== undefined) {
    modifiers.push(
      zh
        ? "每次发生，一回合最多一次"
        : "each time it happens, at most once per turn",
    );
  } else {
    modifiers.push(
      zh
        ? "每次变成这样时，一回合最多一次"
        : "each time this becomes true, at most once per turn",
    );
  }
  if (trigger.chance !== undefined) {
    const pct = formatChancePercent(trigger.chance);
    modifiers.push(zh ? `${pct} 概率` : `${pct} chance`);
  }
  if (trigger.secret) {
    modifiers.push(zh ? "秘密" : "secret");
  }

  let head: string;
  if (trigger.event !== undefined) {
    const eventText = flatText(trigger.event);
    if (trigger.when) {
      const whenText = formatCondition(trigger.when, lookup, ctx);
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
      ? formatCondition(trigger.when, lookup, ctx)
      : "";
    head = zh
      ? `当：${whenText}（${modifiers.join("，")}）`
      : `When: ${whenText} (${modifiers.join(", ")})`;
  }

  const lines = [head];
  if (trigger.outcomes.length === 1 && trigger.outcomes[0]!.if === undefined) {
    lines.push(
      ...formatOutcomeActions(trigger.outcomes[0]!.do, lookup, ctx, "  "),
    );
  } else {
    lines.push(
      zh
        ? "  最多发生其中一种，分不清就都不发生："
        : "  At most one happens; if unclear, none happens:",
    );
    for (const outcome of trigger.outcomes) {
      const label = flatText(outcome.if ?? "");
      lines.push(zh ? `  如果「${label}」：` : `  If "${label}":`);
      lines.push(...formatOutcomeActions(outcome.do, lookup, ctx, "    "));
    }
  }
  return lines;
}

function formatOutcomeActions(
  actions: readonly TriggerAction[],
  lookup: NameLookup,
  ctx: DescribeContext,
  indent: string,
): string[] {
  const zh = ctx.language === "zh";
  const lines = actions.map(
    (action) => `${indent}${formatAction(action, lookup, ctx)}`,
  );

  // Highlight one-sided gifts to the player unless the player or a playable character pays.
  const givesToPlayer = actions.some(
    (a) => a.kind === "give" && a.to.trim() === PLAYER,
  );
  const givesFromPlayer = actions.some((a) => {
    if (a.kind !== "give") return false;
    const from = a.from.trim();
    if (from === PLAYER) return true;
    const item = lookup.resolveItem(from);
    return item?.type === "character" && item.playable;
  });
  if (givesToPlayer && !givesFromPlayer) {
    lines.push(
      `${indent}${zh ? "玩家不交出任何物品" : "player gives up nothing"}`,
    );
  }
  return lines;
}

function formatAction(
  action: TriggerAction,
  lookup: NameLookup,
  ctx: DescribeContext,
): string {
  const zh = ctx.language === "zh";
  switch (action.kind) {
    case "give": {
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
      const st = formatStateRef(action.state, lookup, ctx);
      const val = formatPlainValue(action.value, ctx.language);
      return zh ? `${st} 设为 ${val}` : `set ${st} to ${val}`;
    }
    case "add": {
      const st = formatStateRef(action.state, lookup, ctx);
      const delta =
        action.value >= 0 ? `+${action.value}` : String(action.value);
      return `${st} ${delta}`;
    }
    case "tell":
      return zh
        ? `告诉主持人：${flatText(action.text)}`
        : `Tell host: ${flatText(action.text)}`;
    case "reveal": {
      const item = lookup.labelRef(action.item);
      return zh ? `公开秘密：${item}` : `reveal secret: ${item}`;
    }
    case "end":
      return zh
        ? `达成结局：${flatText(action.text)}`
        : `reach ending: ${flatText(action.text)}`;
    case "notice":
      return zh
        ? `提示玩家：${flatText(action.text)}`
        : `Notice player: ${flatText(action.text)}`;
    case "apply":
      return zh ? `执行「${action.effect}」的效果` : `apply "${action.effect}"`;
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
    const inner = formatCondition(cond.not, lookup, ctx);
    return zh ? `并非（${inner}）` : `not (${inner})`;
  }
  if ("has" in cond) {
    const who = lookup.labelHolder(cond.has.who);
    const thing = lookup.labelRef(cond.has.thing);
    const min = cond.has.min ?? (cond.has.max === undefined ? 1 : undefined);
    const max = cond.has.max;
    return formatHasCondition(who, thing, min, max, zh);
  }
  if ("at" in cond) {
    const who = lookup.labelHolder(cond.at.who);
    const place = lookup.labelRef(cond.at.place);
    return zh ? `${who} 在 ${place}` : `${who} is at ${place}`;
  }
  const label = formatStateRef(cond.state, lookup, ctx);
  return formatComparison(label, cond.test, ctx.language);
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
      return zh ? `${who} 没有 ${thing}` : `${who} has no ${thing}`;
    if (min === max)
      return zh
        ? `${who} 拥有恰好 ${min} 件 ${thing}`
        : `${who} has exactly ${min} ${thing}`;
    return zh
      ? `${who} 拥有 ${min} 到 ${max} 件 ${thing}`
      : `${who} has ${min} to ${max} ${thing}`;
  }
  if (max !== undefined) {
    if (max === 0)
      return zh ? `${who} 没有 ${thing}` : `${who} has no ${thing}`;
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
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const clauses: string[] = [];

  if (test.is !== undefined) {
    const val = formatPlainValue(test.is, lang);
    clauses.push(zh ? `为 ${val}` : `is ${val}`);
  }
  if (test.not !== undefined) {
    const val = formatPlainValue(test.not, lang);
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
      .map((v) => formatPlainValue(v, lang))
      .join(zh ? "、" : ", ");
    clauses.push(zh ? `是 ${list} 之一` : `is one of ${list}`);
  }
  if (test.has !== undefined) {
    const val = formatPlainValue(test.has, lang);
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
  const stateName = lookup.labelRef(baseRef);
  const pathPart = parsed.path.length > 0 ? `.${parsed.path.join(".")}` : "";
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

function formatPlainValue(value: Json, lang: PlainLanguage): string {
  const zh = lang === "zh";
  if (value === null) return zh ? "空" : "empty";
  if (typeof value === "boolean")
    return zh ? (value ? "真" : "假") : value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    const clean = flatText(value);
    return clean.length > 0 ? clean : zh ? "空文本" : '""';
  }
  return flatText(JSON.stringify(value));
}

const wrapParen = (text: string, zh: boolean): string =>
  zh ? `（${text}）` : `(${text})`;
