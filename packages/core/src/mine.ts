/**
 * Synthetic `mine` package assembly, short-ref normalization, removal
 * dependency checks, plain-language "what was added" summaries, and blank-game
 * export verification for mid-game player additions.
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
  findType,
  formatRuleLock,
  loadMinePackage,
  loadPackage,
  LOCK_FILE,
  normalizeSentence,
  type PreparedCode,
} from "./items/index.js";
import { formatRef, parseRef } from "./refs.js";
import {
  describeRuleItems,
  flatText,
  type PlainLanguage,
} from "./rules/describe.js";
import { cmpRef } from "./state/index.js";
import {
  MINE,
  NONE,
  PLAYER,
  type Addition,
  type Condition,
  type Effect,
  type Json,
  type Library,
  type LoadedPackage,
  type LockEffectEntry,
  type LockRuleEntry,
  type OtherItem,
  type PackageFiles,
  type RuleLock,
  type TriggerAction,
  type TriggerItem,
  type TypeItem,
} from "./types.js";
import { isRecord, sameJson } from "./values.js";

export interface DependentAddition {
  readonly n: number;
  readonly note: string;
  readonly names: readonly string[];
}

export const minePackageName = (lang: PlainLanguage): string =>
  say(lang, "这一局加的内容", "Added in this game");

/** Strips `<pkgId>#` from a ref (and from its `[key]` when present) so exports never depend on `mine`. */
export function stripOwnPackageRef(raw: string, pkgId = MINE): string {
  const trimmed = raw.trim();
  const parsed = parseRef(trimmed);
  if (!parsed) return trimmed;
  let key = parsed.key;
  if (key && key !== "*") {
    const kp = parseRef(key);
    if (kp?.package === pkgId && !kp.key && kp.path.length === 0) {
      key = kp.id;
    }
  }
  const owner = parsed.package === pkgId ? undefined : parsed.package;
  if (owner === parsed.package && key === parsed.key) return trimmed;
  return formatRef({
    ...(owner !== undefined ? { package: owner } : {}),
    id: parsed.id,
    ...(key !== undefined ? { key } : {}),
    path: parsed.path,
  });
}

/** Normalizes `<pkgId>#x` references inside a raw item record (`at`, `stock`, `about`) to bare `x`. */
export function normalizeOwnItemRefs(
  rawItem: Readonly<Record<string, Json>>,
  pkgId = MINE,
):
  | { readonly ok: true; readonly item: Readonly<Record<string, Json>> }
  | { readonly ok: false; readonly error: string } {
  const next: Record<string, Json> = { ...rawItem };
  if (typeof next.at === "string" && next.at.trim()) {
    next.at = stripOwnPackageRef(next.at, pkgId);
  }
  if (typeof next.about === "string" && next.about.trim()) {
    next.about = stripOwnPackageRef(next.about, pkgId);
  }
  if (isRecord(next.stock)) {
    const out: Record<string, Json> = {};
    for (const [holder, count] of Object.entries(next.stock)) {
      const stripped = stripOwnPackageRef(holder, pkgId);
      if (Object.hasOwn(out, stripped)) {
        return {
          ok: false,
          error: `duplicate holder "${stripped}" in "stock"`,
        };
      }
      out[stripped] = count;
    }
    next.stock = out;
  }
  return { ok: true, item: next };
}

function normalizeConditionJson(value: Json, pkgId: string): Json {
  if (!isRecord(value)) return value;
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(value)) {
    if ((k === "all" || k === "any") && Array.isArray(v)) {
      out[k] = v.map((entry) => normalizeConditionJson(entry, pkgId));
    } else if (k === "not") {
      out[k] = normalizeConditionJson(v, pkgId);
    } else if (k === "has" && isRecord(v)) {
      out[k] = {
        ...v,
        ...(typeof v.who === "string"
          ? { who: stripOwnPackageRef(v.who, pkgId) }
          : {}),
        ...(typeof v.thing === "string"
          ? { thing: stripOwnPackageRef(v.thing, pkgId) }
          : {}),
      };
    } else if (k === "at" && isRecord(v)) {
      out[k] = {
        ...v,
        ...(typeof v.who === "string"
          ? { who: stripOwnPackageRef(v.who, pkgId) }
          : {}),
        ...(typeof v.place === "string"
          ? { place: stripOwnPackageRef(v.place, pkgId) }
          : {}),
      };
    } else {
      out[stripOwnPackageRef(k, pkgId)] = v;
    }
  }
  return out;
}

function normalizeActionJson(value: Json, pkgId: string): Json {
  if (!isRecord(value)) return value;
  const out: Record<string, Json> = { ...value };
  if (isRecord(out.set)) {
    out.set = Object.fromEntries(
      Object.entries(out.set).map(([k, v]) => [
        stripOwnPackageRef(k, pkgId),
        v,
      ]),
    );
  }
  if (isRecord(out.add)) {
    out.add = Object.fromEntries(
      Object.entries(out.add).map(([k, v]) => [
        stripOwnPackageRef(k, pkgId),
        v,
      ]),
    );
  }
  if (isRecord(out.give)) {
    const g = out.give;
    out.give = {
      ...g,
      ...(typeof g.thing === "string"
        ? { thing: stripOwnPackageRef(g.thing, pkgId) }
        : {}),
      ...(typeof g.from === "string"
        ? { from: stripOwnPackageRef(g.from, pkgId) }
        : {}),
      ...(typeof g.to === "string"
        ? { to: stripOwnPackageRef(g.to, pkgId) }
        : {}),
    };
  }
  if (typeof out.reveal === "string") {
    out.reveal = stripOwnPackageRef(out.reveal, pkgId);
  }
  return out;
}

function normalizeTriggerItemJson(
  item: Readonly<Record<string, Json>>,
  pkgId: string,
): Readonly<Record<string, Json>> {
  const out: Record<string, Json> = { ...item };
  if (out.when !== undefined) {
    out.when = normalizeConditionJson(out.when, pkgId);
  }
  if (Array.isArray(out.do)) {
    out.do = out.do.map((a) => normalizeActionJson(a, pkgId));
  }
  if (Array.isArray(out.cases)) {
    out.cases = out.cases.map((c) =>
      isRecord(c) && Array.isArray(c.do)
        ? { ...c, do: c.do.map((a) => normalizeActionJson(a, pkgId)) }
        : c,
    );
  }
  return out;
}

/** Strips `<pkgId>#` from all lock rule triggers and effect bodies so exports stay package-ID agnostic. */
export function normalizeOwnLockRefs(lock: RuleLock, pkgId = MINE): RuleLock {
  const rules: LockRuleEntry[] = lock.rules.map((r) =>
    r.items
      ? {
          ...r,
          items: r.items.map((it) => normalizeTriggerItemJson(it, pkgId)),
        }
      : r,
  );
  const effects: LockEffectEntry[] = lock.effects.map((e) =>
    e.effect
      ? {
          ...e,
          effect: normalizeTriggerItemJson(e.effect, pkgId),
        }
      : e,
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

  const manifestObj: Record<string, unknown> = {
    kind: "plugin",
    id: opts.id,
    name: opts.name,
    ...(opts.language ? { language: opts.language } : {}),
    needs: [opts.worldId],
    ...(suggests.length > 0 ? { suggests } : {}),
  };
  const packageYaml = stringify(manifestObj, {
    aliasDuplicateObjects: false,
    lineWidth: 0,
  });

  const itemsYaml = stringify(
    { items: allItems.map(serializePackageItem) },
    { aliasDuplicateObjects: false, lineWidth: 0 },
  );

  const rules = opts.additions.flatMap((a) => a.lock.rules);
  const effects = opts.additions.flatMap((a) => a.lock.effects);
  const lockYaml = formatRuleLock({ rules, effects });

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

function collectOwnRefsFromString(
  raw: string,
  pkgId: string,
  out: Set<string>,
): void {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === PLAYER || trimmed === NONE || trimmed === "turn")
    return;
  const parsed = parseRef(trimmed);
  if (!parsed) return;
  if (parsed.package === undefined || parsed.package === pkgId) {
    out.add(parsed.id);
  }
  if (parsed.key && parsed.key !== "*") {
    const kp = parseRef(parsed.key);
    if (kp && (kp.package === undefined || kp.package === pkgId)) {
      out.add(kp.id);
    }
  }
}

function collectOwnRefsFromCondition(
  val: Json,
  pkgId: string,
  out: Set<string>,
): void {
  if (!isRecord(val)) return;
  for (const [k, v] of Object.entries(val)) {
    if ((k === "all" || k === "any") && Array.isArray(v)) {
      for (const entry of v) collectOwnRefsFromCondition(entry, pkgId, out);
    } else if (k === "not") {
      collectOwnRefsFromCondition(v, pkgId, out);
    } else if (k === "has" && isRecord(v)) {
      if (typeof v.who === "string")
        collectOwnRefsFromString(v.who, pkgId, out);
      if (typeof v.thing === "string")
        collectOwnRefsFromString(v.thing, pkgId, out);
    } else if (k === "at" && isRecord(v)) {
      if (typeof v.who === "string")
        collectOwnRefsFromString(v.who, pkgId, out);
      if (typeof v.place === "string")
        collectOwnRefsFromString(v.place, pkgId, out);
    } else {
      collectOwnRefsFromString(k, pkgId, out);
    }
  }
}

function collectOwnRefsFromAction(
  val: Json,
  pkgId: string,
  out: Set<string>,
): void {
  if (!isRecord(val)) return;
  if (isRecord(val.set)) {
    for (const k of Object.keys(val.set))
      collectOwnRefsFromString(k, pkgId, out);
  }
  if (isRecord(val.add)) {
    for (const k of Object.keys(val.add))
      collectOwnRefsFromString(k, pkgId, out);
  }
  if (isRecord(val.give)) {
    if (typeof val.give.thing === "string")
      collectOwnRefsFromString(val.give.thing, pkgId, out);
    if (typeof val.give.from === "string")
      collectOwnRefsFromString(val.give.from, pkgId, out);
    if (typeof val.give.to === "string")
      collectOwnRefsFromString(val.give.to, pkgId, out);
  }
  if (typeof val.reveal === "string") {
    collectOwnRefsFromString(val.reveal, pkgId, out);
  }
}

function collectAdditionDefinedIds(addition: Addition): Set<string> {
  const ids = new Set<string>();
  for (const item of addition.items) {
    if (typeof item.id === "string" && item.id.trim()) ids.add(item.id.trim());
  }
  for (const r of addition.lock.rules) {
    for (const it of r.items ?? []) {
      if (typeof it.id === "string" && it.id.trim()) ids.add(it.id.trim());
    }
  }
  return ids;
}

function collectAdditionReferencedOwnIds(addition: Addition): Set<string> {
  const refs = new Set<string>();
  for (const item of addition.items) {
    if (typeof item.at === "string")
      collectOwnRefsFromString(item.at, MINE, refs);
    if (typeof item.about === "string")
      collectOwnRefsFromString(item.about, MINE, refs);
    if (isRecord(item.stock)) {
      for (const h of Object.keys(item.stock))
        collectOwnRefsFromString(h, MINE, refs);
    }
  }
  for (const r of addition.lock.rules) {
    for (const it of r.items ?? []) {
      if (it.when !== undefined)
        collectOwnRefsFromCondition(it.when, MINE, refs);
      if (Array.isArray(it.do)) {
        for (const a of it.do) collectOwnRefsFromAction(a, MINE, refs);
      }
      if (Array.isArray(it.cases)) {
        for (const c of it.cases) {
          if (isRecord(c) && Array.isArray(c.do)) {
            for (const a of c.do) collectOwnRefsFromAction(a, MINE, refs);
          }
        }
      }
    }
  }
  for (const e of addition.lock.effects) {
    collectOwnRefsFromString(e.item, MINE, refs);
    if (e.effect) {
      if (e.effect.when !== undefined)
        collectOwnRefsFromCondition(e.effect.when, MINE, refs);
      if (Array.isArray(e.effect.do)) {
        for (const a of e.effect.do) collectOwnRefsFromAction(a, MINE, refs);
      }
    }
  }
  return refs;
}

/**
 * Finds remaining active additions that depend on items or counters introduced
 * by addition `targetN`, combining direct ref checks and full no-`brought`
 * library assembly as a safety net.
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
  const target = additions.find((a) => a.n === targetN);
  if (!target) return [];
  const remaining = additions.filter((a) => a.n !== targetN);
  if (remaining.length === 0) return [];

  const removedIds = collectAdditionDefinedIds(target);
  const depNs = new Set<number>();
  const ownerById = new Map<string, number>();

  for (const other of remaining) {
    for (const id of collectAdditionDefinedIds(other))
      ownerById.set(id, other.n);
    const refs = collectAdditionReferencedOwnIds(other);
    for (const r of refs) {
      if (removedIds.has(r)) {
        depNs.add(other.n);
        break;
      }
    }
  }

  // Safety net: assemble the remaining additions without `brought` and check for any new errors or dangling refs.
  const beforePkg = loadMineFromAdditions(additions, opts);
  const afterPkg = loadMineFromAdditions(remaining, opts);
  if (beforePkg && afterPkg) {
    const beforeLib = assembleLibrary([beforePkg, ...otherActivePackages], {
      code: "unchecked",
    }).library;
    const afterLib = assembleLibrary([afterPkg, ...otherActivePackages], {
      code: "unchecked",
    }).library;
    const beforeProblemKeys = new Set(
      beforeLib.problems
        .filter((p) => p.package === MINE)
        .map((p) => `${p.item ?? ""}\0${p.field ?? ""}\0${p.message}`),
    );
    for (const p of afterLib.problems) {
      if (p.package !== MINE) continue;
      if (p.level !== "error" && p.field !== "at" && p.field !== "about")
        continue;
      const k = `${p.item ?? ""}\0${p.field ?? ""}\0${p.message}`;
      if (beforeProblemKeys.has(k)) continue;
      const owner = p.item ? ownerById.get(p.item) : undefined;
      if (owner !== undefined) depNs.add(owner);
      else for (const other of remaining) depNs.add(other.n);
    }
  }

  return remaining
    .filter((a) => depNs.has(a.n))
    .sort((a, b) => a.n - b.n)
    .map((a) => ({
      n: a.n,
      note: a.note,
      names: additionDisplayNames(a),
    }));
}

/**
 * Formats plain-language "what was added" lines for a proposed `Addition`.
 * Never shows raw YAML or internal IDs, and never redacts `mine`'s own names
 * against world secrets.
 */
export function describeAddedItems(opts: {
  readonly addition: Addition;
  readonly library: Library;
  readonly minePkg: LoadedPackage;
  readonly lang: PlainLanguage;
  /** Normalized rule sentences already shown in `mine`'s cross-package consent section. */
  readonly consentedRuleSentences?: ReadonlySet<string>;
}): string[] {
  const { addition, library, minePkg, lang } = opts;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const types = [...library.items.values()].filter(
    (i): i is TypeItem => i.type === "type",
  );
  const nameOf = (rawRef: string): string => {
    const trimmed = rawRef.trim();
    if (trimmed === PLAYER) return t("玩家", "player");
    const res = library.resolve(trimmed, MINE);
    const item = res.ok
      ? library.items.get(res.ref)
      : library.items.get(trimmed);
    return item ? flatText(item.name) : flatText(trimmed);
  };
  const plainVal = (v: Json): string => {
    if (v === null) return t("空", "empty");
    if (typeof v === "boolean")
      return t(v ? "成立" : "不成立", v ? "yes" : "no");
    if (typeof v === "string") return flatText(v);
    if (typeof v === "number") return String(v);
    if (Array.isArray(v)) return v.map(plainVal).join(t("、", ", "));
    return Object.entries(v)
      .map(([k, val]) => `${k}: ${plainVal(val)}`)
      .join(t("，", ", "));
  };

  const lines: string[] = [];
  for (const raw of addition.items) {
    const rawType = typeof raw.type === "string" ? raw.type.trim() : "";
    const secretTag = raw.secret === true ? t(" [秘密]", " [secret]") : "";

    if (rawType === "rule") {
      const sentence =
        typeof raw.text === "string" ? normalizeSentence(raw.text) : "";
      if (opts.consentedRuleSentences?.has(sentence)) continue;
      const loadedRule = minePkg.rules.find(
        (r) => normalizeSentence(r.sentence) === sentence,
      );
      if (loadedRule && loadedRule.items.length > 0) {
        const desc = describeRuleItems(loadedRule.items, {
          library,
          package: minePkg,
          packageId: MINE,
          language: lang,
          redactSecrets: false,
        });
        const indented = desc
          .split("\n")
          .map((l, i) => (i === 0 ? `${t("规则：", "Rule: ")}${l}` : `  ${l}`))
          .join("\n");
        lines.push(indented);
      } else if (sentence) {
        lines.push(`${t("规则：", "Rule: ")}${flatText(sentence)}${secretTag}`);
      }
      continue;
    }

    const displayName =
      typeof raw.name === "string" && raw.name.trim()
        ? flatText(raw.name)
        : typeof raw.id === "string"
          ? flatText(raw.id)
          : "";
    const desc =
      typeof raw.text === "string" && raw.text.trim()
        ? ` — ${flatText(raw.text)}`
        : "";
    const aboutTag =
      typeof raw.about === "string" && raw.about.trim()
        ? t(`（补充：${nameOf(raw.about)}）`, ` (about ${nameOf(raw.about)})`)
        : "";

    if (rawType === "place") {
      lines.push(`${t("地点：", "Place: ")}${displayName}${secretTag}${desc}`);
    } else if (rawType === "character") {
      const tags: string[] = [];
      if (typeof raw.at === "string" && raw.at.trim()) {
        tags.push(t(`在${nameOf(raw.at)}`, `at ${nameOf(raw.at)}`));
      }
      if (raw.playable === true) tags.push(t("可选主角", "playable"));
      const tagStr =
        tags.length > 0
          ? t(`（${tags.join("，")}）`, ` (${tags.join(", ")})`)
          : "";
      lines.push(
        `${t("人物：", "Character: ")}${displayName}${tagStr}${secretTag}${desc}`,
      );
    } else if (rawType === "thing") {
      const stockParts = isRecord(raw.stock)
        ? Object.entries(raw.stock).map(([h, count]) =>
            t(
              `${nameOf(h)} ×${String(count)}`,
              `${nameOf(h)} x${String(count)}`,
            ),
          )
        : [];
      const details: string[] = [];
      if (stockParts.length > 0) details.push(stockParts.join(t("，", ", ")));
      if (raw.by === "owner")
        details.push(t("只有规则能让它换手", "only rules can transfer it"));
      const detailStr =
        details.length > 0
          ? t(`（${details.join("，")}）`, ` (${details.join("; ")})`)
          : "";
      lines.push(
        `${t("物品：", "Thing: ")}${displayName}${detailStr}${secretTag}${desc}`,
      );
    } else if (rawType === "state") {
      const details: string[] = [];
      if (raw.value !== undefined && raw.value !== null) {
        details.push(
          t(`开局：${plainVal(raw.value)}`, `starts: ${plainVal(raw.value)}`),
        );
      }
      if (typeof raw.min === "number" || typeof raw.max === "number") {
        details.push(
          t(
            `范围 ${typeof raw.min === "number" ? raw.min : ""}..${typeof raw.max === "number" ? raw.max : ""}`,
            `range ${typeof raw.min === "number" ? raw.min : ""}..${typeof raw.max === "number" ? raw.max : ""}`,
          ),
        );
      }
      if (Array.isArray(raw.options) && raw.options.length > 0) {
        details.push(
          t(
            `可选 ${raw.options.map(plainVal).join("、")}`,
            `options: ${raw.options.map(plainVal).join(", ")}`,
          ),
        );
      }
      if (raw.each === "character")
        details.push(t("每人各一份", "per character"));
      if (raw.by === "owner")
        details.push(t("只有规则能改", "only rules can change it"));
      if (typeof raw.rule === "string" && raw.rule.trim())
        details.push(flatText(raw.rule));
      const detailStr =
        details.length > 0
          ? t(`（${details.join("，")}）`, ` (${details.join("; ")})`)
          : "";
      lines.push(
        `${t("状态：", "State: ")}${displayName}${detailStr}${secretTag}`,
      );
    } else if (rawType === "note") {
      lines.push(
        `${t("资料：", "Note: ")}${displayName}${aboutTag}${secretTag}${desc}`,
      );
    } else {
      const found = findType(types, rawType, MINE);
      const typeItem = found.ok ? found.type : undefined;
      const typeLabel = typeItem ? flatText(typeItem.name) : flatText(rawType);
      const skip = new Set([
        "type",
        "id",
        "name",
        "text",
        "secret",
        "about",
        "keys",
      ]);
      const parts: string[] = [];
      if (typeof raw.text === "string" && raw.text.trim()) {
        parts.push(flatText(raw.text));
      }
      for (const [k, v] of Object.entries(raw)) {
        if (skip.has(k)) continue;
        const fSpec = typeItem?.fields[k];
        if (fSpec?.means === "event") {
          if (Array.isArray(v)) {
            parts.push(
              t(
                `依次要发生：${v.map(plainVal).join(" → ")}`,
                `In order: ${v.map(plainVal).join(" -> ")}`,
              ),
            );
          } else {
            parts.push(
              t(`要发生：${plainVal(v)}`, `Must happen: ${plainVal(v)}`),
            );
          }
        } else if (fSpec?.means === "effect") {
          parts.push(
            t(`做到以后：${plainVal(v)}`, `Once done: ${plainVal(v)}`),
          );
        } else {
          parts.push(`${k}${t("：", ": ")}${plainVal(v)}`);
        }
      }
      const detail = parts.length > 0 ? ` — ${parts.join(t("；", "; "))}` : "";
      lines.push(
        `${typeLabel}${t("：", ": ")}${displayName}${aboutTag}${secretTag}${detail}`,
      );
    }
  }
  return lines;
}

// ------------------------------------------------ blank-game export check

function remapRef(
  ref: string | undefined,
  fromPkg: string,
  toPkg: string,
): string | undefined {
  if (ref === undefined) return undefined;
  const parsed = parseRef(ref);
  if (!parsed) {
    return ref.startsWith(`${fromPkg}#`)
      ? `${toPkg}#${ref.slice(fromPkg.length + 1)}`
      : ref;
  }
  let key = parsed.key;
  if (key && key !== "*") {
    const kp = parseRef(key);
    if (kp?.package === fromPkg && !kp.key && kp.path.length === 0) {
      key = `${toPkg}#${kp.id}`;
    }
  }
  const owner = parsed.package === fromPkg ? toPkg : parsed.package;
  return formatRef({
    ...(owner !== undefined ? { package: owner } : {}),
    id: parsed.id,
    ...(key !== undefined ? { key } : {}),
    path: parsed.path,
  });
}

function canonicalRemappedCondition(
  cond: Condition,
  fromPkg: string,
  toPkg: string,
): Json {
  if ("all" in cond) {
    return {
      all: cond.all.map((c) => canonicalRemappedCondition(c, fromPkg, toPkg)),
    };
  }
  if ("any" in cond) {
    return {
      any: cond.any.map((c) => canonicalRemappedCondition(c, fromPkg, toPkg)),
    };
  }
  if ("not" in cond) {
    return { not: canonicalRemappedCondition(cond.not, fromPkg, toPkg) };
  }
  if ("has" in cond) {
    return {
      has: {
        who: remapRef(cond.has.who, fromPkg, toPkg)!,
        thing: remapRef(cond.has.thing, fromPkg, toPkg)!,
        ...(cond.has.min !== undefined ? { min: cond.has.min } : {}),
        ...(cond.has.max !== undefined ? { max: cond.has.max } : {}),
      },
    };
  }
  if ("at" in cond) {
    return {
      at: {
        who: remapRef(cond.at.who, fromPkg, toPkg)!,
        place: remapRef(cond.at.place, fromPkg, toPkg)!,
      },
    };
  }
  return {
    state: remapRef(cond.state, fromPkg, toPkg)!,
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

function canonicalRemappedAction(
  a: TriggerAction,
  fromPkg: string,
  toPkg: string,
): Json {
  switch (a.kind) {
    case "set":
      return {
        kind: "set",
        state: remapRef(a.state, fromPkg, toPkg)!,
        value: a.value,
      };
    case "add":
      return {
        kind: "add",
        state: remapRef(a.state, fromPkg, toPkg)!,
        value: a.value,
      };
    case "give":
      return {
        kind: "give",
        thing: remapRef(a.thing, fromPkg, toPkg)!,
        from: remapRef(a.from, fromPkg, toPkg)!,
        to: remapRef(a.to, fromPkg, toPkg)!,
        count: a.count,
      };
    case "tell":
      return { kind: "tell", text: a.text };
    case "reveal":
      return { kind: "reveal", item: remapRef(a.item, fromPkg, toPkg)! };
    case "end":
      return { kind: "end", text: a.text };
    case "notice":
      return { kind: "notice", text: a.text };
    case "apply":
      return { kind: "apply", effect: a.effect };
  }
}

function canonicalRemappedEffect(
  eff: Effect,
  fromPkg: string,
  toPkg: string,
): Json {
  return {
    ...(eff.when !== undefined
      ? { when: canonicalRemappedCondition(eff.when, fromPkg, toPkg) }
      : {}),
    repeat: eff.repeat,
    do: eff.do.map((a) => canonicalRemappedAction(a, fromPkg, toPkg)),
  };
}

function canonicalRemappedTrigger(
  tr: TriggerItem,
  fromPkg: string,
  toPkg: string,
): Json {
  return {
    ref: remapRef(tr.ref, fromPkg, toPkg)!,
    ...(tr.replaces !== undefined ? { replaces: tr.replaces } : {}),
    ...(tr.event !== undefined ? { event: tr.event } : {}),
    ...(tr.when !== undefined
      ? { when: canonicalRemappedCondition(tr.when, fromPkg, toPkg) }
      : {}),
    ...(tr.whenPackage !== undefined
      ? {
          whenPackage: tr.whenPackage === fromPkg ? toPkg : tr.whenPackage,
        }
      : {}),
    ...(tr.repeat !== undefined ? { repeat: tr.repeat } : {}),
    ...(tr.chance !== undefined ? { chance: tr.chance } : {}),
    ...(tr.forbid !== undefined ? { forbid: tr.forbid } : {}),
    outcomes: tr.outcomes.map((o) => ({
      ...(o.if !== undefined ? { if: o.if } : {}),
      do: o.do.map((a) => canonicalRemappedAction(a, fromPkg, toPkg)),
    })),
  };
}

function remapStock(
  stock: Readonly<Record<string, number>>,
  fromPkg: string,
  toPkg: string,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(stock)
      .map(([h, n]) => [remapRef(h, fromPkg, toPkg)!, n] as const)
      .sort(([a], [b]) => cmpRef(a, b)),
  );
}

/**
 * Loads the exported package in a blank game alongside the current world and
 * active non-`mine` packages (without `brought`) and verifies that all items'
 * starting places, stock holders, `about` targets, rules, and effects match
 * the live game.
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
  const { exportId, exportedFiles, liveLibrary, liveMinePkg } = opts;
  const exportedPkg = loadPackage(exportedFiles);
  if (!exportedPkg.info) {
    const first = exportedPkg.problems.find((p) => p.level === "error");
    return {
      ok: false,
      error: first?.message ?? "exported package.yaml could not be read",
    };
  }
  const pkgErr = exportedPkg.problems.find((p) => p.level === "error");
  if (pkgErr) {
    return {
      ok: false,
      error: `exported package has error: ${pkgErr.message}`,
    };
  }

  const blankReplacing: Record<string, string> = {};
  for (const [target, winner] of Object.entries(opts.liveReplacing)) {
    blankReplacing[target] = winner === MINE ? exportId : winner;
  }
  const blank = assembleLibrary([...opts.otherActivePackages, exportedPkg], {
    ...(opts.preparedCode
      ? { preparedCode: opts.preparedCode }
      : { code: "unchecked" }),
    keepWorldOnIdCollision: true,
    replacing: blankReplacing,
  });
  const blankLib = blank.library;

  if (!blankLib.packages.some((p) => p.id === exportId)) {
    const err = blankLib.problems.find(
      (p) => p.level === "error" && p.package === exportId,
    );
    return {
      ok: false,
      error: `exported package "${exportId}" did not activate in a blank game${err ? `: ${err.message}` : ""}`,
    };
  }
  const exportErrors = blankLib.problems.filter(
    (p) => p.level === "error" && p.package === exportId,
  );
  if (exportErrors.length > 0) {
    return {
      ok: false,
      error: `exported package failed blank-game check: ${exportErrors.map((e) => e.message).join("; ")}`,
    };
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
    const expRef = remapRef(liveItem.ref, MINE, exportId)!;
    const blankItem = blankLib.items.get(expRef);
    if (!blankItem || blankItem.type !== liveItem.type) {
      return {
        ok: false,
        error: `exported item "${liveItem.id}" did not load identically in a blank game`,
      };
    }
    if (remapRef(liveItem.about, MINE, exportId) !== blankItem.about) {
      return {
        ok: false,
        error: `exported item "${liveItem.id}" has a different "about" target in a blank game`,
      };
    }
    if (liveItem.type === "character" && blankItem.type === "character") {
      if (remapRef(liveItem.at, MINE, exportId) !== blankItem.at) {
        return {
          ok: false,
          error: `exported character "${liveItem.id}" has a different starting place in a blank game`,
        };
      }
    }
    if (liveItem.type === "thing" && blankItem.type === "thing") {
      const liveStock = remapStock(liveItem.stock, MINE, exportId);
      const blankStock = remapStock(blankItem.stock, exportId, exportId);
      if (!sameJson(liveStock, blankStock)) {
        return {
          ok: false,
          error: `exported thing "${liveItem.id}" has different starting holders in a blank game`,
        };
      }
    }
    if (liveItem.type === "other" && blankItem.type === "other") {
      const liveO: OtherItem = liveItem;
      const blankO: OtherItem = blankItem;
      if (liveO.definedBy !== blankO.definedBy) {
        return {
          ok: false,
          error: `exported item "${liveItem.id}" did not match its plugin type in a blank game`,
        };
      }
      const liveEffs = liveO.effects ?? {};
      const blankEffs = blankO.effects ?? {};
      const liveKeys = Object.keys(liveEffs).sort(cmpRef);
      const blankKeys = Object.keys(blankEffs).sort(cmpRef);
      if (!sameJson(liveKeys, blankKeys)) {
        return {
          ok: false,
          error: `exported item "${liveItem.id}" has different active effects in a blank game`,
        };
      }
      for (const k of liveKeys) {
        const a = canonicalRemappedEffect(liveEffs[k]!, MINE, exportId);
        const b = canonicalRemappedEffect(blankEffs[k]!, exportId, exportId);
        if (!sameJson(a, b)) {
          return {
            ok: false,
            error: `exported effect "${liveItem.id}.${k}" differs in a blank game`,
          };
        }
      }
    }
  }

  // Compare all triggers owned by `MINE` (ordinary, `replaces`, and derived step triggers).
  const liveTriggers = [...liveLibrary.triggers.values()]
    .filter((tr) => tr.package === MINE)
    .sort((a, b) => cmpRef(a.ref, b.ref));
  const blankTriggers = [...blankLib.triggers.values()]
    .filter((tr) => tr.package === exportId)
    .sort((a, b) => cmpRef(a.ref, b.ref));
  if (liveTriggers.length !== blankTriggers.length) {
    return {
      ok: false,
      error: `exported package has ${blankTriggers.length} active trigger(s) in a blank game, expected ${liveTriggers.length}`,
    };
  }
  for (const liveTr of liveTriggers) {
    const expRef = remapRef(liveTr.ref, MINE, exportId)!;
    const blankTr = blankLib.triggers.get(expRef);
    if (!blankTr || blankTr.package !== exportId) {
      return {
        ok: false,
        error: `exported rule "${liveTr.name}" did not load in a blank game`,
      };
    }
    const a = canonicalRemappedTrigger(liveTr, MINE, exportId);
    const b = canonicalRemappedTrigger(blankTr, exportId, exportId);
    if (!sameJson(a, b)) {
      return {
        ok: false,
        error: `exported rule "${liveTr.name}" behaves differently in a blank game`,
      };
    }
  }

  return { ok: true };
}
