/**
 * Type-specific item builders (`state`, `playbook`, `trigger`, `type`) shared
 * by loadPackage and parseCreated.
 */
import {
  SESSION,
  type FieldSpec,
  type Item,
  type Json,
  type ValueSpec,
} from "../types.js";
import { isRecord, kindOf, misfit } from "../values.js";
import { readFields, readValueSpec } from "./fields.js";
import { parseDo, parseWhen } from "./trigger-parse.js";

const BASE_FIELD_SET = new Set([
  "type",
  "id",
  "name",
  "text",
  "secret",
  "about",
  "keys",
]);
const RESERVED_STATE_IDS = new Set(["turn", "all", "any", "not"]);
const SPEC_FIELD_NAMES = ["kind", "min", "max", "options", "fields"] as const;

export type ItemProblemSink = (
  level: "error" | "notice",
  code: string,
  message: string,
  field?: string,
  hint?: string,
) => void;

export type ItemBaseFields = Omit<
  Extract<Item, { type: "note" }>,
  "type" | "always"
>;

export function readBool(
  raw: Readonly<Record<string, Json>>,
  field: "secret" | "always" | "playable" | "once",
  push: ItemProblemSink,
): boolean {
  if (!Object.hasOwn(raw, field)) return false;
  if (typeof raw[field] !== "boolean") {
    push(
      "error",
      `invalid-${field}`,
      `"${field}" must be true or false`,
      field,
    );
    return false;
  }
  return raw[field];
}

export function buildState(
  raw: Readonly<Record<string, Json>>,
  base: ItemBaseFields,
  push: ItemProblemSink,
): Item | undefined {
  if (base.id && RESERVED_STATE_IDS.has(base.id)) {
    push(
      "error",
      "reserved-state-id",
      `state id "${base.id}" is reserved`,
      "id",
    );
  }

  const initial: Json = Object.hasOwn(raw, "value") ? raw.value! : null;
  const valueKind = initial !== null ? kindOf(initial) : undefined;

  const specEntries: [string, Json][] = [];
  for (const key of SPEC_FIELD_NAMES) {
    if (!Object.hasOwn(raw, key)) continue;
    let val = raw[key]!;
    if (key === "fields" && isRecord(val) && isRecord(initial)) {
      val = fillKindsFromInitial(val, initial);
    }
    specEntries.push([key, val]);
  }

  const specRes = readValueSpec(Object.fromEntries(specEntries), {
    fallbackKind: valueKind,
  });
  let spec: ValueSpec | undefined;
  if (!specRes.ok) {
    const missingBoth =
      specRes.field === "kind" &&
      !Object.hasOwn(raw, "kind") &&
      initial === null;
    push(
      "error",
      "invalid-state-spec",
      missingBoth ? 'state needs "value" or "kind"' : specRes.reason,
      specRes.field,
    );
  } else {
    spec = specRes.spec;
  }

  // Merge record keys present in initial value that `fields` did not constrain.
  if (spec && spec.kind === "record" && spec.fields && isRecord(initial)) {
    const merged: [string, FieldSpec][] = Object.entries(spec.fields);
    for (const [k, v] of Object.entries(initial)) {
      if (Object.hasOwn(spec.fields, k)) continue;
      const kKind = kindOf(v);
      if (kKind) merged.push([k, { spec: { kind: kKind }, optional: false }]);
    }
    spec = { kind: "record", fields: Object.fromEntries(merged) };
  }

  if (spec && initial !== null) {
    const reason = misfit(spec, initial);
    if (reason)
      push(
        "error",
        "invalid-initial-value",
        `initial value ${reason}`,
        "value",
      );
  }

  let each: "character" | undefined;
  if (Object.hasOwn(raw, "each")) {
    if (raw.each !== "character")
      push("error", "invalid-each", '"each" must be "character"', "each");
    else each = "character";
  }

  let rule: string | undefined;
  if (Object.hasOwn(raw, "rule")) {
    if (typeof raw.rule !== "string")
      push("error", "invalid-rule", '"rule" must be text', "rule");
    else rule = raw.rule;
  }

  let byCode = false;
  if (Object.hasOwn(raw, "by")) {
    if (raw.by !== "code")
      push("error", "invalid-by", '"by" must be "code"', "by");
    else if (base.package === SESSION)
      push(
        "error",
        "disallowed-by-code",
        'created states cannot use "by: code"',
        "by",
      );
    else byCode = true;
  }

  if (!spec) return undefined;
  return {
    ...base,
    type: "state",
    spec,
    initial,
    ...(each ? { each } : {}),
    ...(rule !== undefined ? { rule } : {}),
    byCode,
  };
}

export function readSummary(
  raw: Readonly<Record<string, Json>>,
  fallback: string,
  push: ItemProblemSink,
): string {
  if (!Object.hasOwn(raw, "summary")) {
    push(
      "notice",
      "missing-summary",
      'playbook has no "summary"; using its name',
      "summary",
    );
    return fallback;
  }
  if (typeof raw.summary !== "string") {
    push("error", "invalid-summary", '"summary" must be text', "summary");
    return fallback;
  }
  if (raw.summary.trim().length === 0) {
    push("notice", "empty-summary", 'playbook "summary" is empty', "summary");
    return "";
  }
  return raw.summary;
}

export function buildTrigger(
  raw: Readonly<Record<string, Json>>,
  base: ItemBaseFields,
  push: ItemProblemSink,
): Item | undefined {
  const once = readBool(raw, "once", push);
  let when: ReturnType<typeof parseWhen> | undefined;
  if (!Object.hasOwn(raw, "when")) {
    push("error", "missing-when", 'trigger needs "when"', "when");
  } else {
    when = parseWhen(raw.when!);
    if (!when.ok)
      push(
        "error",
        "invalid-when",
        when.error.message,
        when.error.field,
        when.error.hint,
      );
  }
  let actions: ReturnType<typeof parseDo> | undefined;
  if (!Object.hasOwn(raw, "do")) {
    push("error", "missing-do", 'trigger needs "do"', "do");
  } else {
    actions = parseDo(raw.do!);
    if (!actions.ok)
      push(
        "error",
        "invalid-do",
        actions.error.message,
        actions.error.field,
        actions.error.hint,
      );
  }
  return when?.ok && actions?.ok
    ? { ...base, type: "trigger", when: when.when, once, do: actions.actions }
    : undefined;
}

export function buildTypeItem(
  raw: Readonly<Record<string, Json>>,
  base: ItemBaseFields,
  push: ItemProblemSink,
): Item | undefined {
  if (!Object.hasOwn(raw, "fields")) {
    push("error", "missing-fields", 'type item needs "fields"', "fields");
    return undefined;
  }
  const parsed = readFields(raw.fields!);
  if (!parsed.ok) {
    push(
      "error",
      "invalid-fields",
      parsed.reason,
      parsed.field ? `fields.${parsed.field}` : "fields",
    );
    return undefined;
  }
  for (const key of Object.keys(parsed.fields)) {
    if (BASE_FIELD_SET.has(key)) {
      push(
        "error",
        "reserved-type-field",
        `type field "${key}" repeats a common item field`,
        `fields.${key}`,
      );
    }
  }
  return { ...base, type: "type", fields: parsed.fields };
}

function fillKindsFromInitial(
  rawFields: Readonly<Record<string, Json>>,
  initial: Readonly<Record<string, Json>>,
): Readonly<Record<string, Json>> {
  const entries: [string, Json][] = [];
  for (const [k, fieldVal] of Object.entries(rawFields)) {
    if (
      isRecord(fieldVal) &&
      !Object.hasOwn(fieldVal, "kind") &&
      !Object.hasOwn(fieldVal, "min") &&
      !Object.hasOwn(fieldVal, "options") &&
      !Object.hasOwn(fieldVal, "fields") &&
      Object.hasOwn(initial, k)
    ) {
      const kKind = kindOf(initial[k]!);
      if (kKind) {
        entries.push([
          k,
          Object.fromEntries([...Object.entries(fieldVal), ["kind", kKind]]),
        ]);
        continue;
      }
    }
    entries.push([k, fieldVal]);
  }
  return Object.fromEntries(entries);
}
