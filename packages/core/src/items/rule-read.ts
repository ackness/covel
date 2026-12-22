/**
 * Reading of `type: rule` sentences (Markdown and structured YAML/JSON) and
 * `covel.lock.yaml`. Confirmed lock items feed directly into `readItem` so they
 * share the exact same load-time and library-time checks as authored items.
 */
import { stringify } from "yaml";
import { isItemId } from "../refs.js";
import type {
  Item,
  Json,
  LoadedPackage,
  LoadedRule,
  LockEffectEntry,
  LockRuleEntry,
  PackageFiles,
  PackageInfo,
  Problem,
  RuleItem,
  RuleLock,
  Source,
} from "../types.js";
import { isRecord, toJson } from "../values.js";
import { readItem } from "./read-item.js";
import { createReporter, lineAt, reader, reportAt } from "./report.js";
import { parseDocs } from "./yaml.js";

export const LOCK_FILE = "covel.lock.yaml";
export const RULE_HINTS = {
  untranslated: 'run "covel rules <dir> --with <plugin-dir> --model <slot>"',
  missing:
    'fix the package or sentence, then run "covel rules <dir> --with <plugin-dir> --model <slot>"',
  pending:
    'run "covel rules <dir> --with <plugin-dir>" to review, then "--confirm all" or "--confirm <n>"',
} as const;
const LOCK_HEADER =
  '# Written by "covel rules". Change the sentence, not this file.\n';
const MAX_RULE_SENTENCE = 300;
const MAX_RULES_PER_PACKAGE = 200;

const RULE_ITEM_TYPES = new Set(["trigger", "state"]);
const LOCK_ROOT_KEYS = new Set(["rules", "effects"]);
const LOCK_ENTRY_KEYS = new Set(["sentence", "confirmed", "items", "missing"]);
const LOCK_EFFECT_ENTRY_KEYS = new Set([
  "item",
  "field",
  "sentence",
  "after",
  "confirmed",
  "effect",
  "missing",
]);
const LOCK_EFFECT_BODY_KEYS = new Set(["when", "repeat", "do"]);
const ATX_HEADING = /^[ \t]{0,3}#{1,6}(?:[ \t]|$)/;
const SETEXT_UNDERLINE = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/;
const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;
// Half-width `1.` and `1)` require following whitespace so "1.5 km" is preserved.
const LIST_PREFIX =
  /^(?:[-*+][ \t]+|•[ \t]*|\d+[.)][ \t]+|[\d０-９]+[、．][ \t]*|（[\d０-９]+）[ \t]*)/;

export interface AuthoredRule {
  readonly sentence: string;
  readonly file: string;
  readonly line: number;
  readonly secret: boolean;
}

export interface ParsedLockEntry extends LockRuleEntry {
  readonly line: number;
}

export interface ParsedLockEffectEntry extends LockEffectEntry {
  readonly line: number;
}

export type ParsedRuleLock =
  | {
      readonly ok: true;
      readonly entries: readonly ParsedLockEntry[];
      readonly effects: readonly ParsedLockEffectEntry[];
    }
  | { readonly ok: false };

/** Normalizes a rule sentence: trims ends and collapses all whitespace runs to one space. */
export function normalizeSentence(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** True when `item` is a non-kernel item whose field still holds this exact normalized sentence. */
export function effectSentenceInItem(
  entry: Pick<LockEffectEntry, "field" | "sentence">,
  item: Item | undefined,
): boolean {
  if (item?.type !== "other" || !Object.hasOwn(item.data, entry.field)) {
    return false;
  }
  const rawVal = item.data[entry.field];
  return (
    typeof rawVal === "string" &&
    normalizeSentence(rawVal) === normalizeSentence(entry.sentence)
  );
}

export interface RuleCollector {
  readonly rules: readonly AuthoredRule[];
  add(rule: AuthoredRule): void;
}

export function createRuleCollector(
  pkg: string,
  problems: Problem[],
): RuleCollector {
  const seen = new Map<
    string,
    { readonly file: string; readonly line: number }
  >();
  const rules: AuthoredRule[] = [];
  let overflowReported = false;

  return {
    rules,
    add(rule) {
      const sentence = normalizeSentence(rule.sentence);
      if (!sentence || !HAS_WORD_CHAR.test(sentence)) return;
      if (sentence.length > MAX_RULE_SENTENCE) {
        reportAt(
          problems,
          { package: pkg, source: { file: rule.file, line: rule.line } },
          `rule sentence must be at most ${MAX_RULE_SENTENCE} characters`,
        );
        return;
      }
      const first = seen.get(sentence);
      if (first) {
        reportAt(
          problems,
          { package: pkg, source: { file: rule.file, line: rule.line } },
          `duplicate rule sentence (first written at ${first.file}:${first.line}); keeping the first`,
          { notice: true },
        );
        return;
      }
      if (rules.length >= MAX_RULES_PER_PACKAGE) {
        if (!overflowReported) {
          overflowReported = true;
          reportAt(
            problems,
            { package: pkg, source: { file: rule.file, line: rule.line } },
            `package has more than ${MAX_RULES_PER_PACKAGE} rules; extra rules are ignored`,
          );
        }
        return;
      }
      seen.set(sentence, { file: rule.file, line: rule.line });
      rules.push({ ...rule, sentence });
    },
  };
}

function indentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

function stripListPrefix(trimmed: string): {
  readonly text: string;
  readonly hadMarker: boolean;
} {
  const m = LIST_PREFIX.exec(trimmed);
  if (!m) return { text: trimmed, hadMarker: false };
  return { text: trimmed.slice(m[0].length).trim(), hadMarker: true };
}

/**
 * Reads a `type: rule` Markdown file. Each non-empty, non-heading line with
 * letters or digits starts a rule; any line indented deeper than the current
 * rule (with or without a list marker) merges into it.
 */
export function readMarkdownRules(
  pkg: string,
  file: string,
  data: Readonly<Record<string, Json>>,
  fields: Readonly<Record<string, number>> | undefined,
  body: string,
  bodyLine: number,
  collector: RuleCollector,
  problems: Problem[],
): void {
  const rep = createReporter(problems, {
    package: pkg,
    source: { file, line: 1, fields },
  });
  const r = reader(data, rep.report);
  r.raw("type");
  const secret = r.flag("secret") ?? false;
  r.unknown("all");
  // Drop the whole file if `secret` failed validation so secrets are never exposed.
  if (rep.failed()) return;

  const lines = body.split(/\r?\n/);
  let current:
    | {
        sentence: string;
        readonly line: number;
        readonly indent: number;
        readonly hadMarker: boolean;
        lineCount: number;
      }
    | undefined;

  const flush = () => {
    if (!current) return;
    collector.add({
      sentence: current.sentence,
      file,
      line: current.line,
      secret,
    });
    current = undefined;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || ATX_HEADING.test(raw)) {
      flush();
      continue;
    }
    if (!HAS_WORD_CHAR.test(trimmed)) {
      // A setext underline right under a single unmarked line turns that line into a heading.
      if (
        SETEXT_UNDERLINE.test(raw) &&
        current &&
        !current.hadMarker &&
        current.lineCount === 1
      ) {
        current = undefined;
      } else {
        flush();
      }
      continue;
    }

    const indent = indentWidth(raw);
    const { text, hadMarker } = stripListPrefix(trimmed);
    if (current && indent > current.indent) {
      if (text && HAS_WORD_CHAR.test(text)) {
        current.sentence = `${current.sentence} ${text}`;
        current.lineCount += 1;
      }
      continue;
    }

    flush();
    if (text && HAS_WORD_CHAR.test(text)) {
      current = {
        sentence: text,
        line: bodyLine + i,
        indent,
        hadMarker,
        lineCount: 1,
      };
    }
  }
  flush();
}

/** Reads one `type: rule` entry from a structured YAML/JSON `items` list. */
export function readStructuredRuleEntry(
  pkg: string,
  raw: Readonly<Record<string, Json>>,
  source: Source,
  collector: RuleCollector,
  problems: Problem[],
): void {
  const rep = createReporter(problems, { package: pkg, source });
  const r = reader(raw, rep.report);
  r.raw("type");
  const secret = r.flag("secret") ?? false;
  const text = r.text("text");
  if (r.raw("text") === undefined) {
    rep.report('rule needs "text"', { field: "text" });
  }
  r.unknown("all");
  if (rep.failed() || text === undefined) return;
  const line = lineAt(source, "text") ?? source.line ?? 1;
  collector.add({ sentence: text, file: source.file, line, secret });
}

/** Parses and strictly validates `covel.lock.yaml`. Any error marks the whole lock broken. */
function parseRuleLock(
  text: string,
  pkg: string,
  problems: Problem[],
): ParsedRuleLock {
  const local: Problem[] = [];
  const rep = createReporter(local, {
    package: pkg,
    source: { file: LOCK_FILE },
  });
  const docs = parseDocs(text, "yaml", rep.report);
  if (rep.failed()) {
    problems.push(...local);
    return { ok: false };
  }
  if (docs.length === 0) {
    rep.report(`${LOCK_FILE} is empty; expected a mapping with "rules"`, {
      line: 1,
    });
    problems.push(...local);
    return { ok: false };
  }
  const [doc, ...others] = docs;
  if (others.length > 0) {
    rep.report(`${LOCK_FILE} must hold a single YAML document`, {
      line: others[0]?.line ?? 1,
    });
  }
  if (!doc || !isRecord(doc.value)) {
    rep.report(`${LOCK_FILE} must be a mapping with "rules"`, {
      line: doc?.line ?? 1,
    });
    problems.push(...local);
    return { ok: false };
  }

  const rootPlain = toJson(doc.value);
  if (!rootPlain.ok || !isRecord(rootPlain.value)) {
    rep.report(
      `${LOCK_FILE} ${rootPlain.ok ? "must be a mapping" : rootPlain.reason}`,
      { line: doc.line },
    );
    problems.push(...local);
    return { ok: false };
  }

  const root = rootPlain.value;
  for (const key of Object.keys(root)) {
    if (!LOCK_ROOT_KEYS.has(key)) {
      rep.report(`unknown field "${key}" in ${LOCK_FILE}`, {
        field: key,
        line: doc.fields[key] ?? doc.line,
      });
    }
  }
  const hasRules = Object.hasOwn(root, "rules") && root.rules !== undefined;
  const hasEffects =
    Object.hasOwn(root, "effects") && root.effects !== undefined;
  if (!hasRules && !hasEffects) {
    rep.report(`${LOCK_FILE} needs a "rules" list`, {
      field: "rules",
      line: doc.fields.rules ?? doc.line,
    });
    problems.push(...local);
    return { ok: false };
  }
  if (hasRules && !Array.isArray(root.rules)) {
    rep.report(`${LOCK_FILE} needs a "rules" list`, {
      field: "rules",
      line: doc.fields.rules ?? doc.line,
    });
    problems.push(...local);
    return { ok: false };
  }
  if (hasEffects && !Array.isArray(root.effects)) {
    rep.report(`"effects" in ${LOCK_FILE} must be a list`, {
      field: "effects",
      line: doc.fields.effects ?? doc.line,
    });
    problems.push(...local);
    return { ok: false };
  }

  const rawRules = Array.isArray(root.rules) ? root.rules : [];
  const entries: ParsedLockEntry[] = [];
  const seenNorm = new Set<string>();

  for (let i = 0; i < rawRules.length; i++) {
    const rawEntry = rawRules[i];
    const prefix = `rules[${i}]`;
    const entryLine = doc.fields[prefix] ?? doc.line;
    if (!isRecord(rawEntry)) {
      rep.report(`each entry in "rules" must be a mapping`, {
        field: prefix,
        line: entryLine,
      });
      continue;
    }
    for (const key of Object.keys(rawEntry)) {
      if (!LOCK_ENTRY_KEYS.has(key)) {
        rep.report(`unknown field "${key}" in ${LOCK_FILE} entry`, {
          field: `${prefix}.${key}`,
          line: doc.fields[`${prefix}.${key}`] ?? entryLine,
        });
      }
    }

    const rawSentence = rawEntry.sentence;
    if (typeof rawSentence !== "string" || !rawSentence.trim()) {
      rep.report(`rule entry needs non-empty "sentence"`, {
        field: `${prefix}.sentence`,
        line: doc.fields[`${prefix}.sentence`] ?? entryLine,
      });
      continue;
    }
    const norm = normalizeSentence(rawSentence);
    if (seenNorm.has(norm)) {
      rep.report(`duplicate sentence in ${LOCK_FILE}`, {
        field: `${prefix}.sentence`,
        line: doc.fields[`${prefix}.sentence`] ?? entryLine,
      });
      continue;
    }
    seenNorm.add(norm);

    const hasItems =
      Object.hasOwn(rawEntry, "items") && rawEntry.items !== undefined;
    const hasMissing =
      Object.hasOwn(rawEntry, "missing") && rawEntry.missing !== undefined;
    const hasConfirmed =
      Object.hasOwn(rawEntry, "confirmed") && rawEntry.confirmed !== undefined;

    if (hasConfirmed && typeof rawEntry.confirmed !== "boolean") {
      rep.report(`"confirmed" must be true or false`, {
        field: `${prefix}.confirmed`,
        line: doc.fields[`${prefix}.confirmed`] ?? entryLine,
      });
      continue;
    }
    if (hasItems && hasMissing) {
      rep.report(`rule entry cannot have both "items" and "missing"`, {
        field: prefix,
        line: entryLine,
      });
      continue;
    }
    if (!hasItems && !hasMissing) {
      rep.report(`rule entry needs either "items" or "missing"`, {
        field: prefix,
        line: entryLine,
      });
      continue;
    }

    if (hasMissing) {
      if (typeof rawEntry.missing !== "string" || !rawEntry.missing.trim()) {
        rep.report(`"missing" must be non-empty text`, {
          field: `${prefix}.missing`,
          line: doc.fields[`${prefix}.missing`] ?? entryLine,
        });
        continue;
      }
      if (rawEntry.confirmed === true) {
        rep.report(`a rule with "missing" cannot be confirmed`, {
          field: `${prefix}.confirmed`,
          line: doc.fields[`${prefix}.confirmed`] ?? entryLine,
        });
        continue;
      }
      entries.push({
        sentence: norm,
        missing: normalizeSentence(rawEntry.missing),
        line: entryLine,
      });
      continue;
    }

    if (
      !Array.isArray(rawEntry.items) ||
      rawEntry.items.length === 0 ||
      !rawEntry.items.every((it) => isRecord(it))
    ) {
      rep.report(`"items" must be a non-empty list of item mappings`, {
        field: `${prefix}.items`,
        line: doc.fields[`${prefix}.items`] ?? entryLine,
      });
      continue;
    }
    entries.push({
      sentence: norm,
      confirmed: rawEntry.confirmed === true,
      items: rawEntry.items as readonly Readonly<Record<string, Json>>[],
      line: entryLine,
    });
  }

  const rawEffects = Array.isArray(root.effects) ? root.effects : [];
  const effects: ParsedLockEffectEntry[] = [];
  const seenEffect = new Set<string>();

  for (let i = 0; i < rawEffects.length; i++) {
    const rawEntry = rawEffects[i];
    const prefix = `effects[${i}]`;
    const entryLine = doc.fields[prefix] ?? doc.line;
    if (!isRecord(rawEntry)) {
      rep.report(`each entry in "effects" must be a mapping`, {
        field: prefix,
        line: entryLine,
      });
      continue;
    }
    for (const key of Object.keys(rawEntry)) {
      if (!LOCK_EFFECT_ENTRY_KEYS.has(key)) {
        rep.report(`unknown field "${key}" in ${LOCK_FILE} effect entry`, {
          field: `${prefix}.${key}`,
          line: doc.fields[`${prefix}.${key}`] ?? entryLine,
        });
      }
    }

    const rawItem = rawEntry.item;
    if (typeof rawItem !== "string" || !isItemId(rawItem.trim())) {
      rep.report(`effect entry needs a valid "item" id`, {
        field: `${prefix}.item`,
        line: doc.fields[`${prefix}.item`] ?? entryLine,
      });
      continue;
    }
    const item = rawItem.trim();

    const rawField = rawEntry.field;
    if (typeof rawField !== "string" || !isItemId(rawField.trim())) {
      rep.report(`effect entry needs a valid "field" name`, {
        field: `${prefix}.field`,
        line: doc.fields[`${prefix}.field`] ?? entryLine,
      });
      continue;
    }
    const field = rawField.trim();

    const rawSentence = rawEntry.sentence;
    if (typeof rawSentence !== "string" || !rawSentence.trim()) {
      rep.report(`effect entry needs non-empty "sentence"`, {
        field: `${prefix}.sentence`,
        line: doc.fields[`${prefix}.sentence`] ?? entryLine,
      });
      continue;
    }
    const norm = normalizeSentence(rawSentence);
    const dedupeKey = `${item}\0${field}\0${norm}`;
    if (seenEffect.has(dedupeKey)) {
      rep.report(`duplicate effect entry in ${LOCK_FILE}`, {
        field: prefix,
        line: entryLine,
      });
      continue;
    }
    seenEffect.add(dedupeKey);

    let after: string | undefined;
    if (Object.hasOwn(rawEntry, "after") && rawEntry.after !== undefined) {
      if (
        typeof rawEntry.after !== "string" ||
        !isItemId(rawEntry.after.trim())
      ) {
        rep.report(`"after" must be a valid field name`, {
          field: `${prefix}.after`,
          line: doc.fields[`${prefix}.after`] ?? entryLine,
        });
        continue;
      }
      after = rawEntry.after.trim();
    }

    const hasEffect =
      Object.hasOwn(rawEntry, "effect") && rawEntry.effect !== undefined;
    const hasMissing =
      Object.hasOwn(rawEntry, "missing") && rawEntry.missing !== undefined;
    const hasConfirmed =
      Object.hasOwn(rawEntry, "confirmed") && rawEntry.confirmed !== undefined;

    if (hasConfirmed && typeof rawEntry.confirmed !== "boolean") {
      rep.report(`"confirmed" must be true or false`, {
        field: `${prefix}.confirmed`,
        line: doc.fields[`${prefix}.confirmed`] ?? entryLine,
      });
      continue;
    }
    if (hasEffect && hasMissing) {
      rep.report(`effect entry cannot have both "effect" and "missing"`, {
        field: prefix,
        line: entryLine,
      });
      continue;
    }
    if (!hasEffect && !hasMissing) {
      rep.report(`effect entry needs either "effect" or "missing"`, {
        field: prefix,
        line: entryLine,
      });
      continue;
    }

    if (hasMissing) {
      if (typeof rawEntry.missing !== "string" || !rawEntry.missing.trim()) {
        rep.report(`"missing" must be non-empty text`, {
          field: `${prefix}.missing`,
          line: doc.fields[`${prefix}.missing`] ?? entryLine,
        });
        continue;
      }
      if (rawEntry.confirmed === true) {
        rep.report(`an effect with "missing" cannot be confirmed`, {
          field: `${prefix}.confirmed`,
          line: doc.fields[`${prefix}.confirmed`] ?? entryLine,
        });
        continue;
      }
      effects.push({
        item,
        field,
        sentence: norm,
        ...(after !== undefined ? { after } : {}),
        missing: normalizeSentence(rawEntry.missing),
        line: entryLine,
      });
      continue;
    }

    const rawEff = rawEntry.effect;
    if (!isRecord(rawEff)) {
      rep.report(`"effect" must be a mapping with "repeat" and "do"`, {
        field: `${prefix}.effect`,
        line: doc.fields[`${prefix}.effect`] ?? entryLine,
      });
      continue;
    }
    let effBad = false;
    for (const key of Object.keys(rawEff)) {
      if (!LOCK_EFFECT_BODY_KEYS.has(key)) {
        rep.report(`unknown field "${key}" in ${LOCK_FILE} effect`, {
          field: `${prefix}.effect.${key}`,
          line: doc.fields[`${prefix}.effect.${key}`] ?? entryLine,
        });
        effBad = true;
      }
    }
    if (
      Object.hasOwn(rawEff, "when") &&
      rawEff.when !== undefined &&
      !isRecord(rawEff.when)
    ) {
      rep.report(`"when" in effect must be a condition mapping`, {
        field: `${prefix}.effect.when`,
        line: doc.fields[`${prefix}.effect.when`] ?? entryLine,
      });
      effBad = true;
    }
    if (rawEff.repeat !== "once" && rawEff.repeat !== "many") {
      rep.report(`effect requires "repeat" to be "once" or "many"`, {
        field: `${prefix}.effect.repeat`,
        line: doc.fields[`${prefix}.effect.repeat`] ?? entryLine,
      });
      effBad = true;
    }
    if (
      !Array.isArray(rawEff.do) ||
      rawEff.do.length === 0 ||
      !rawEff.do.every((a) => isRecord(a))
    ) {
      rep.report(`"do" in effect must be a non-empty list of action mappings`, {
        field: `${prefix}.effect.do`,
        line: doc.fields[`${prefix}.effect.do`] ?? entryLine,
      });
      effBad = true;
    }
    if (effBad) continue;

    effects.push({
      item,
      field,
      sentence: norm,
      ...(after !== undefined ? { after } : {}),
      confirmed: rawEntry.confirmed === true,
      effect: rawEff,
      line: entryLine,
    });
  }

  if (rep.failed()) {
    problems.push(...local);
    return { ok: false };
  }
  return { ok: true, entries, effects };
}

/** Reads `covel.lock.yaml` from PackageFiles if present; absent means empty valid lock. */
export function readRawRuleLock(
  files: PackageFiles,
  pkg: string,
  problems: Problem[] = [],
): ParsedRuleLock {
  const lockText = files.get(LOCK_FILE);
  if (lockText === undefined) return { ok: true, entries: [], effects: [] };
  return parseRuleLock(lockText, pkg, problems);
}

/**
 * Strips `text` (games never read the author's sentence), forces counter states
 * to be secret and owner-locked, and ties trigger secrecy to the rule file.
 */
function prepareRuleRawItem(
  raw: Readonly<Record<string, Json>>,
  rule: AuthoredRule,
): Readonly<Record<string, Json>> {
  const rest = Object.fromEntries(
    Object.entries(raw).filter(([k]) => k !== "text"),
  ) as Record<string, Json>;
  const type = typeof rest.type === "string" ? rest.type.trim() : undefined;
  if (type === "state") {
    rest.secret = true;
    rest.by = "owner";
  } else if (type === "trigger") {
    rest.secret = rule.secret;
  }
  return rest;
}

/**
 * Parses all items of one rule atomically: if any item in the sentence fails to
 * read, none of that sentence's items are loaded.
 */
function parseLockItemsForRule(
  rawItems: readonly Readonly<Record<string, Json>>[],
  rule: AuthoredRule,
  pkg: string,
  pkgKind: PackageInfo["kind"],
  problems: Problem[],
): RuleItem[] {
  const out: RuleItem[] = [];
  const source: Source = { file: rule.file, line: rule.line };
  let failed = false;
  for (const raw of rawItems) {
    const item = readItem(prepareRuleRawItem(raw, rule), problems, {
      pkg,
      pkgKind,
      source,
      allowedTypes: RULE_ITEM_TYPES,
    });
    if (item && (item.type === "trigger" || item.type === "state")) {
      out.push(item);
    } else {
      failed = true;
    }
  }
  return failed ? [] : out;
}

/** Matches authored rules against `covel.lock.yaml`, loads confirmed items, and reports notices. */
export function applyRuleLock(params: {
  readonly pkg: string;
  readonly pkgKind: PackageInfo["kind"];
  readonly lockText: string | undefined;
  readonly authoredRules: readonly AuthoredRule[];
  readonly addItem: (item: Item) => void;
  readonly problems: Problem[];
}): {
  readonly rules: LoadedRule[];
  readonly effects: LockEffectEntry[];
} {
  const { pkg, pkgKind, lockText, authoredRules, addItem, problems } = params;

  const lock: ParsedRuleLock =
    lockText === undefined
      ? { ok: true, entries: [], effects: [] }
      : parseRuleLock(lockText, pkg, problems);

  const byNorm = new Map<string, ParsedLockEntry>();
  if (lock.ok) {
    for (const entry of lock.entries) {
      byNorm.set(normalizeSentence(entry.sentence), entry);
    }
  }

  const matchedNorms = new Set<string>();
  const loadedRules: LoadedRule[] = authoredRules.map((rule): LoadedRule => {
    // When the lock file is broken, its error already explains why no rule is active.
    if (!lock.ok) {
      return { ...rule, status: "untranslated", items: [] };
    }
    const norm = normalizeSentence(rule.sentence);
    const entry = byNorm.get(norm);
    if (!entry) {
      reportAt(
        problems,
        { package: pkg, source: { file: rule.file, line: rule.line } },
        "rule is not translated yet",
        {
          notice: true,
          hint: RULE_HINTS.untranslated,
        },
      );
      return { ...rule, status: "untranslated", items: [] };
    }
    matchedNorms.add(norm);

    if (entry.missing !== undefined) {
      reportAt(
        problems,
        { package: pkg, source: { file: rule.file, line: rule.line } },
        `rule could not be translated: ${entry.missing}`,
        {
          notice: true,
          hint: RULE_HINTS.missing,
        },
      );
      return {
        ...rule,
        status: "missing",
        items: [],
        missing: entry.missing,
      };
    }

    if (entry.confirmed === true) {
      const parsed = parseLockItemsForRule(
        entry.items ?? [],
        rule,
        pkg,
        pkgKind,
        problems,
      );
      for (const item of parsed) addItem(item);
      return { ...rule, status: "confirmed", items: parsed };
    }

    // Pending rules do not enter package items or emit item errors, but we still
    // parse them silently so plain-language previews can render them.
    const parsed = parseLockItemsForRule(
      entry.items ?? [],
      rule,
      pkg,
      pkgKind,
      [],
    );
    reportAt(
      problems,
      { package: pkg, source: { file: rule.file, line: rule.line } },
      "rule is not confirmed yet",
      {
        notice: true,
        hint: RULE_HINTS.pending,
      },
    );
    return { ...rule, status: "pending", items: parsed };
  });

  if (lock.ok) {
    for (const entry of lock.entries) {
      const norm = normalizeSentence(entry.sentence);
      if (matchedNorms.has(norm)) continue;
      reportAt(
        problems,
        { package: pkg, source: { file: LOCK_FILE, line: entry.line } },
        `rule in ${LOCK_FILE} no longer matches any sentence and has no effect`,
        {
          notice: true,
          hint: 'it will be removed the next time "covel rules --model" updates the lock file',
        },
      );
    }
  }

  const effects: LockEffectEntry[] = lock.ok
    ? lock.effects.map(({ line: _line, ...entry }) => entry)
    : [];
  return { rules: loadedRules, effects };
}

/** Refs of rule counter states that actually entered `pkg.items` (by object identity). */
export function ruleCounterRefs(pkg: LoadedPackage): Set<string> {
  const loaded = new Set<Item>(pkg.items);
  const refs = new Set<string>();
  for (const rule of pkg.rules) {
    for (const item of rule.items) {
      if (item.type === "state" && loaded.has(item)) refs.add(item.ref);
    }
  }
  return refs;
}

/** Serializes a RuleLock to canonical `covel.lock.yaml` text. */
export function formatRuleLock(lock: RuleLock): string {
  const rules = lock.rules.map((entry) =>
    entry.missing !== undefined
      ? { sentence: entry.sentence, missing: entry.missing }
      : {
          sentence: entry.sentence,
          confirmed: entry.confirmed === true,
          items: entry.items ?? [],
        },
  );
  if (lock.effects.length === 0) {
    const body = stringify(
      { rules },
      { aliasDuplicateObjects: false, lineWidth: 0 },
    );
    return `${LOCK_HEADER}${body}`;
  }
  const effects = lock.effects.map((entry) =>
    entry.missing !== undefined
      ? {
          item: entry.item,
          field: entry.field,
          sentence: entry.sentence,
          ...(entry.after !== undefined ? { after: entry.after } : {}),
          missing: entry.missing,
        }
      : {
          item: entry.item,
          field: entry.field,
          sentence: entry.sentence,
          ...(entry.after !== undefined ? { after: entry.after } : {}),
          confirmed: entry.confirmed === true,
          effect: entry.effect ?? {},
        },
  );
  const body = stringify(
    { rules, effects },
    { aliasDuplicateObjects: false, lineWidth: 0 },
  );
  return `${LOCK_HEADER}${body}`;
}
