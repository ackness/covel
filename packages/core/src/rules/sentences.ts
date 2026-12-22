/**
 * Unified sentence model for rules (`type: rule`) and typed item effects
 * (`means: "effect"`), plus discovery from a built library and lock entry keys.
 */
import {
  formatRuleLock,
  normalizeSentence,
  readEffectBody,
} from "../items/index.js";
import type {
  Effect,
  Json,
  Library,
  LoadedPackage,
  LoadedRule,
  LockEffectEntry,
  LockRuleEntry,
  OtherItem,
  PackageInfo,
  RuleStatus,
} from "../types.js";
import type { RawRuleItem } from "./rename.js";

export type RawEffectBody = Readonly<Record<string, Json>>;

export interface LoadedEffect {
  readonly itemRef: string;
  readonly itemId: string;
  readonly itemName: string;
  readonly itemText: string;
  readonly secret: boolean;
  readonly field: string;
  readonly sentence: string;
  readonly typeRef: string;
  /** Event field name on the defining type, if any (e.g. "steps"). */
  readonly after?: string;
  /** Whether `after` is a list of events (`[event]`) or a single event (`event`). */
  readonly afterKind?: "list" | "single";
  /** Authored event sentence(s) on this item, for translation context. */
  readonly events: readonly string[];
  readonly status: RuleStatus;
  /** Parsed effect body (for pending and confirmed plain-language preview). */
  readonly effect?: Effect;
  /** Present when the lock entry's `after` disagrees with the type's current event field. */
  readonly afterMismatch?: { readonly was: string | undefined };
  /** Why this sentence could not be translated, when status is "missing". */
  readonly missing?: string;
}

export type RuleSentence =
  | {
      readonly kind: "rule";
      readonly key: string;
      readonly rule: LoadedRule;
      readonly sentence: string;
      readonly status: RuleStatus;
      readonly missing?: string;
    }
  | {
      readonly kind: "effect";
      readonly key: string;
      readonly effect: LoadedEffect;
      readonly sentence: string;
      readonly status: RuleStatus;
      readonly missing?: string;
    };

export type LockEntry =
  | { readonly kind: "rule"; readonly entry: LockRuleEntry }
  | { readonly kind: "effect"; readonly entry: LockEffectEntry };

export type LockCandidate =
  | {
      readonly kind: "rule";
      readonly items: readonly RawRuleItem[] | undefined;
    }
  | { readonly kind: "effect"; readonly effect: RawEffectBody | undefined };

export const ruleKey = (sentence: string): string =>
  `rule\0${normalizeSentence(sentence)}`;

export const effectKey = (
  itemId: string,
  field: string,
  sentence: string,
): string => `effect\0${itemId}\0${field}\0${normalizeSentence(sentence)}`;

/** Finds authored effect sentences in item order, then in their defining type's field order. */
export function discoverEffects(
  plainLoaded: LoadedPackage,
  plainLibrary: Library,
  lockEntries: ReadonlyMap<string, LockEffectEntry>,
  pkgKind: PackageInfo["kind"],
): LoadedEffect[] {
  const out: LoadedEffect[] = [];
  for (const rawItem of plainLoaded.items) {
    const item = plainLibrary.items.get(rawItem.ref);
    if (item?.type !== "other" || !item.definedBy) continue;
    const typeItem = plainLibrary.items.get(item.definedBy);
    if (typeItem?.type !== "type") continue;

    const eventEntry = Object.entries(typeItem.fields).find(
      ([, spec]) => spec.means === "event",
    );
    const after = eventEntry?.[0];
    const afterKind =
      eventEntry === undefined
        ? undefined
        : eventEntry[1].spec.kind === "list"
          ? "list"
          : "single";
    const events = extractItemEvents(item, after, afterKind);

    for (const [fieldName, fieldSpec] of Object.entries(typeItem.fields)) {
      if (fieldSpec.means !== "effect") continue;
      const rawSentence = Object.hasOwn(item.data, fieldName)
        ? item.data[fieldName]
        : undefined;
      if (typeof rawSentence !== "string" || !rawSentence.trim()) continue;
      const sentence = normalizeSentence(rawSentence);
      const entry = lockEntries.get(effectKey(item.id, fieldName, sentence));

      let status: RuleStatus = "untranslated";
      let effect: Effect | undefined;
      let afterMismatch: { readonly was: string | undefined } | undefined;
      let missing: string | undefined;

      if (entry) {
        if (entry.missing !== undefined) {
          status = "missing";
          missing = entry.missing;
        } else {
          const mismatch = entry.after !== after;
          if (mismatch) afterMismatch = { was: entry.after };
          status =
            entry.confirmed === true && !mismatch ? "confirmed" : "pending";
          if (entry.effect) {
            effect = readEffectBody(entry.effect, pkgKind, () => undefined);
          }
        }
      }

      out.push({
        itemRef: item.ref,
        itemId: item.id,
        itemName: item.name,
        itemText: item.text,
        secret: item.secret,
        field: fieldName,
        sentence,
        typeRef: typeItem.ref,
        ...(after !== undefined ? { after, afterKind } : {}),
        events,
        status,
        ...(effect !== undefined ? { effect } : {}),
        ...(afterMismatch !== undefined ? { afterMismatch } : {}),
        ...(missing !== undefined ? { missing } : {}),
      });
    }
  }
  return out;
}

function extractItemEvents(
  item: OtherItem,
  after: string | undefined,
  afterKind: "list" | "single" | undefined,
): string[] {
  if (!after || !Object.hasOwn(item.data, after)) return [];
  const val = item.data[after];
  if (afterKind === "list" && Array.isArray(val)) {
    return val.filter((v): v is string => typeof v === "string");
  }
  if (afterKind === "single" && typeof val === "string") {
    return [val];
  }
  return [];
}

export function ruleToSentence(rule: LoadedRule): RuleSentence {
  return {
    kind: "rule",
    key: ruleKey(rule.sentence),
    rule,
    sentence: rule.sentence,
    status: rule.status,
    ...(rule.missing !== undefined ? { missing: rule.missing } : {}),
  };
}

export function effectToSentence(effect: LoadedEffect): RuleSentence {
  return {
    kind: "effect",
    key: effectKey(effect.itemId, effect.field, effect.sentence),
    effect,
    sentence: effect.sentence,
    status: effect.status,
    ...(effect.missing !== undefined ? { missing: effect.missing } : {}),
  };
}

export function entryToCandidate(entry: LockEntry): LockCandidate | undefined {
  if (entry.kind === "rule") {
    return entry.entry.items
      ? { kind: "rule", items: entry.entry.items }
      : undefined;
  }
  return entry.entry.effect
    ? { kind: "effect", effect: entry.entry.effect }
    : undefined;
}

export function sameEntry(
  a: LockEntry | undefined,
  b: LockEntry | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined || a.kind !== b.kind) return false;
  if (a.kind === "rule" && b.kind === "rule") {
    return (
      formatRuleLock({ rules: [a.entry], effects: [] }) ===
      formatRuleLock({ rules: [b.entry], effects: [] })
    );
  }
  if (a.kind === "effect" && b.kind === "effect") {
    return (
      formatRuleLock({ rules: [], effects: [a.entry] }) ===
      formatRuleLock({ rules: [], effects: [b.entry] })
    );
  }
  return false;
}
