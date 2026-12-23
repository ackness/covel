/**
 * What a state may hold and how a change is applied. Every write goes through
 * applyChange, whoever asks for it.
 */
import type {
  ChangeRequest,
  Comparison,
  Condition,
  FieldSpecs,
  Json,
  ValueSpec,
} from "./types.js";

const MAX_TEXT = 4_000;
const MAX_SENTENCE = 300;
const MAX_EVENT_STEPS = 20;
const MAX_LIST = 200;
const MAX_KEYS = 200;
const MAX_DEPTH = 6;
/** Maximum count for one opening stock entry, created thing, or give entry. */
export const MAX_THING_COUNT = 1_000_000_000;

type JsonRecord = Readonly<Record<string, Json>>;

/**
 * A plain copy of a value from outside: package files, model input, results
 * of package code. Everything else in the core relies on values that survive
 * being stored, and on nobody outside holding a reference to them.
 */
export function toJson(
  value: unknown,
  depth = 0,
): { ok: true; value: Json } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value === "string" || typeof value === "boolean")
    return { ok: true, value };
  if (typeof value === "number")
    return Number.isFinite(value)
      ? { ok: true, value }
      : {
          ok: false,
          reason: "holds a number that is too large or not a number",
        };
  // Also ends circular values, which YAML aliases can build.
  if (depth > 32) return { ok: false, reason: "is nested too deeply" };
  if (Array.isArray(value)) {
    const list: Json[] = [];
    for (const item of value) {
      const copy = toJson(item, depth + 1);
      if (!copy.ok) return copy;
      list.push(copy.value);
    }
    return { ok: true, value: list };
  }
  const prototype =
    typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== null && prototype !== Object.prototype)
    return { ok: false, reason: "holds something other than plain data" };
  const entries: [string, Json][] = [];
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    const copy = toJson(item, depth + 1);
    if (!copy.ok) return copy;
    entries.push([key, copy.value]);
  }
  return { ok: true, value: Object.fromEntries(entries) };
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a 1-based positive integer from a number or digit-only string. */
export function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
  }
  return undefined;
}

export function sameJson(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
  );
}

/** Undefined while there is no value: then the test is neither met nor missed. */
export function compareValue(
  value: Json | undefined,
  test: Comparison,
): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (test.is !== undefined && !sameJson(value, test.is)) return false;
  if (test.not !== undefined && sameJson(value, test.not)) return false;
  if (test.min !== undefined && (typeof value !== "number" || value < test.min))
    return false;
  if (test.max !== undefined && (typeof value !== "number" || value > test.max))
    return false;
  if (test.in !== undefined && !test.in.some((c) => sameJson(value, c)))
    return false;
  if (test.has !== undefined) {
    if (Array.isArray(value)) {
      return value.some(
        (e) =>
          sameJson(e, test.has) ||
          (typeof test.has === "string" &&
            isRecord(e) &&
            (e.id === test.has || e.name === test.has)),
      );
    }
    return (
      isRecord(value) &&
      typeof test.has === "string" &&
      Object.hasOwn(value, test.has)
    );
  }
  return true;
}

/** Why a value does not fit, as a phrase after the value's name; undefined when it fits. */
export function misfit(
  spec: ValueSpec,
  value: Json | undefined,
): string | undefined {
  if (value === undefined) return "is missing";
  switch (spec.kind) {
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value))
        return "must be a number";
      if (spec.min !== undefined && value < spec.min)
        return `must be at least ${spec.min}`;
      if (spec.max !== undefined && value > spec.max)
        return `must be at most ${spec.max}`;
      return undefined;
    case "text":
      if (typeof value !== "string") return "must be text";
      if (spec.options && !spec.options.includes(value))
        return `must be one of: ${spec.options.join(", ")}`;
      return value.length > MAX_TEXT
        ? `must be at most ${MAX_TEXT} characters`
        : undefined;
    case "flag":
      return typeof value === "boolean" ? undefined : "must be true or false";
    case "list": {
      if (!Array.isArray(value)) return "must be a list";
      const max = Math.min(spec.max ?? MAX_LIST, MAX_LIST);
      return value.length > max
        ? `must have at most ${max} entries`
        : tooLarge(value);
    }
    case "record":
      if (!isRecord(value)) return "must be a record";
      return spec.fields ? misfitFields(spec.fields, value) : tooLarge(value);
  }
}

/** The first reason a record does not fit its fields, for whoever wrote it in play. */
export function misfitFields(
  fields: FieldSpecs,
  value: JsonRecord,
): string | undefined {
  return allMisfits(fields, value)[0]?.reason;
}

/** Every field that does not fit, so that an author sees all mistakes at once. */
export function allMisfits(
  fields: FieldSpecs,
  value: JsonRecord,
): {
  readonly field: string;
  readonly reason: string;
  readonly hint?: string;
}[] {
  const found: { field: string; reason: string; hint?: string }[] = [];
  for (const key of Object.keys(value))
    if (!Object.hasOwn(fields, key))
      found.push({
        field: key,
        reason: `has no field "${key}"; it has: ${Object.keys(fields).join(", ")}`,
      });
  for (const [key, field] of Object.entries(fields)) {
    // Not value[key] alone: "constructor" exists on every object.
    const own = Object.hasOwn(value, key) ? value[key] : undefined;
    if (own === undefined && field.optional) continue;
    if (field.means) {
      const sentenceErr = misfitSentenceField(key, field.spec.kind, own);
      if (sentenceErr) found.push(sentenceErr);
      continue;
    }
    const reason = misfit(field.spec, own);
    if (reason) found.push({ field: key, reason: `field "${key}" ${reason}` });
  }
  return found;
}

function misfitSentenceField(
  key: string,
  kind: ValueSpec["kind"],
  value: Json | undefined,
): { field: string; reason: string; hint?: string } | undefined {
  if (value === undefined)
    return { field: key, reason: `field "${key}" is missing` };
  if (kind === "list") {
    if (typeof value === "string") {
      return {
        field: key,
        reason: `field "${key}" must be a list of sentences`,
        hint: `write "${key}" as a list: [${JSON.stringify(value.trim())}]`,
      };
    }
    if (!Array.isArray(value)) {
      return {
        field: key,
        reason: `field "${key}" must be a list of sentences`,
      };
    }
    if (value.length === 0) {
      return {
        field: key,
        reason: `field "${key}" must have at least 1 sentence`,
      };
    }
    if (value.length > MAX_EVENT_STEPS) {
      return {
        field: key,
        reason: `field "${key}" must have at most ${MAX_EVENT_STEPS} sentences`,
      };
    }
    for (let i = 0; i < value.length; i++) {
      const entry = value[i];
      if (typeof entry !== "string" || !entry.trim()) {
        return {
          field: key,
          reason: `field "${key}" entry ${i + 1} must be non-empty text`,
        };
      }
      if (entry.trim().length > MAX_SENTENCE) {
        return {
          field: key,
          reason: `field "${key}" entry ${i + 1} must be at most ${MAX_SENTENCE} characters`,
        };
      }
    }
    return undefined;
  }
  if (typeof value !== "string" || !value.trim()) {
    return { field: key, reason: `field "${key}" must be non-empty text` };
  }
  if (value.trim().length > MAX_SENTENCE) {
    return {
      field: key,
      reason: `field "${key}" must be at most ${MAX_SENTENCE} characters`,
    };
  }
  return undefined;
}

/** Limits of values whose inside no spec describes. */
function tooLarge(value: Json, depth = 1): string | undefined {
  if (typeof value === "string")
    return value.length > MAX_TEXT
      ? `holds text longer than ${MAX_TEXT} characters`
      : undefined;
  if (typeof value !== "object" || value === null) return undefined;
  if (depth > MAX_DEPTH) return `is nested deeper than ${MAX_DEPTH} levels`;
  const inside = Array.isArray(value) ? value : Object.values(value);
  if (inside.length > MAX_KEYS) return `holds more than ${MAX_KEYS} entries`;
  for (const item of inside) {
    const reason = tooLarge(item, depth + 1);
    if (reason) return reason;
  }
  return undefined;
}

export type ChangeResult =
  /** note: the value was adjusted, in words for whoever asked. */
  | { readonly ok: true; readonly value: Json; readonly note?: string }
  | { readonly ok: false; readonly reason: string };

type Operation = Pick<ChangeRequest, "set" | "add" | "push" | "remove">;

/**
 * The whole new value after one operation at a path. Adding past a limit stops
 * at the limit: "use 5 oil" with 3 left leaves 0. Setting past a limit is a
 * mistake and is refused. Values must have gone through toJson.
 */
export function applyChange(
  spec: ValueSpec,
  current: Json,
  path: readonly string[],
  operation: Operation,
): ChangeResult {
  if (path.length > MAX_DEPTH)
    return { ok: false, reason: `is nested deeper than ${MAX_DEPTH} levels` };
  const [head, ...rest] = path;
  if (head === undefined) return applyHere(spec, current, operation);

  if (spec.kind !== "record" || (current !== null && !isRecord(current)))
    return { ok: false, reason: `is not a record, so it has no "${head}"` };
  if (spec.fields && !Object.hasOwn(spec.fields, head))
    return {
      ok: false,
      reason: `has no field "${head}"; it has: ${Object.keys(spec.fields).join(", ")}`,
    };
  const record = current ?? {};
  const child = Object.hasOwn(record, head) ? record[head]! : null;
  const result = applyChange(
    spec.fields?.[head]?.spec ?? specOf(child, operation, rest.length > 0),
    child,
    rest,
    operation,
  );
  if (!result.ok)
    return { ok: false, reason: `field "${head}" ${result.reason}` };
  // Built from entries so that a key such as "__proto__" stays plain data.
  const value = Object.fromEntries([
    ...Object.entries(record).filter(([key]) => key !== head),
    [head, result.value],
  ]);
  // The whole record: a first field does not make up for the missing others.
  const reason = misfit(spec, value);
  return reason ? { ok: false, reason } : { ...result, value };
}

function applyHere(
  spec: ValueSpec,
  current: Json,
  operation: Operation,
): ChangeResult {
  const given = (["set", "add", "push", "remove"] as const).filter(
    (name) => operation[name] !== undefined,
  );
  if (given.length !== 1)
    return { ok: false, reason: "needs exactly one of set, add, push, remove" };

  if (operation.set !== undefined) return checked(spec, operation.set);

  if (operation.add !== undefined) {
    if (spec.kind !== "number")
      return { ok: false, reason: `is a ${spec.kind}; add works on numbers` };
    if (!Number.isFinite(operation.add))
      return { ok: false, reason: "add needs a number" };
    if (typeof current !== "number")
      return { ok: false, reason: "has no value yet; use set" };
    const wanted = current + operation.add;
    const value = Math.min(
      spec.max ?? Infinity,
      Math.max(spec.min ?? -Infinity, wanted),
    );
    return value === wanted
      ? checked(spec, value)
      : { ok: true, value, note: `stopped at the limit ${value}` };
  }

  if (spec.kind !== "list")
    return {
      ok: false,
      reason: `is a ${spec.kind}; push and remove work on lists`,
    };
  const list = Array.isArray(current) ? current : [];
  if (operation.push !== undefined)
    return checked(spec, [...list, operation.push]);
  const index = findEntry(list, operation.remove!);
  return index < 0
    ? { ok: false, reason: `does not hold ${JSON.stringify(operation.remove)}` }
    : { ok: true, value: list.filter((_, i) => i !== index) };
}

function checked(spec: ValueSpec, value: Json): ChangeResult {
  const reason = misfit(spec, value);
  return reason ? { ok: false, reason } : { ok: true, value };
}

/** An entry is found by its value, else by its id, else by its name. */
function findEntry(list: readonly Json[], wanted: Json): number {
  const tests: ((item: Json) => boolean)[] = [
    (item) => sameJson(item, wanted),
    (item) => isRecord(item) && item.id === wanted,
    (item) => isRecord(item) && item.name === wanted,
  ];
  for (const test of tests) {
    const index = list.findIndex(test);
    if (index >= 0) return index;
  }
  return -1;
}

/** What is known about the value at a path; nothing for a record without described fields. */
export const specAt = (
  spec: ValueSpec,
  path: readonly string[],
): ValueSpec | undefined =>
  path.reduce<ValueSpec | undefined>(
    (at, field) =>
      at?.kind === "record" && at.fields && Object.hasOwn(at.fields, field)
        ? at.fields[field]!.spec
        : undefined,
    spec,
  );

/** The kind of a value no field describes: what it holds, or what the operation needs. */
function specOf(value: Json, operation: Operation, deeper: boolean): ValueSpec {
  if (deeper) return { kind: "record" };
  const sample =
    operation.set ??
    (value !== null
      ? value
      : operation.add !== undefined
        ? 0
        : operation.push !== undefined || operation.remove !== undefined
          ? []
          : "");
  return { kind: kindOf(sample) ?? "text" };
}

export function kindOf(value: Json): ValueSpec["kind"] | undefined {
  if (typeof value === "number") return "number";
  if (typeof value === "string") return "text";
  if (typeof value === "boolean") return "flag";
  if (Array.isArray(value)) return "list";
  return value === null ? undefined : "record";
}

export function canonicalCondition(cond: Condition): Json {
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

/** Deterministic canonical JSON form of a ValueSpec for hashing and consent keys. */
export function canonicalValueSpec(spec: ValueSpec): Json {
  switch (spec.kind) {
    case "flag":
      return { kind: "flag" };
    case "text":
      return {
        kind: "text",
        ...(spec.options !== undefined ? { options: [...spec.options] } : {}),
      };
    case "number":
      return {
        kind: "number",
        ...(spec.min !== undefined ? { min: spec.min } : {}),
        ...(spec.max !== undefined ? { max: spec.max } : {}),
      };
    case "list":
      return {
        kind: "list",
        ...(spec.max !== undefined ? { max: spec.max } : {}),
      };
    case "record":
      return {
        kind: "record",
        ...(spec.fields !== undefined
          ? { fields: canonicalFieldSpecs(spec.fields) }
          : {}),
      };
  }
}

/** Deterministic canonical JSON form of FieldSpecs (sorted keys) for hashing. */
export function canonicalFieldSpecs(fields: FieldSpecs): Json {
  return Object.fromEntries(
    Object.entries(fields)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, f]) => [
        k,
        {
          spec: canonicalValueSpec(f.spec),
          ...(f.optional ? { optional: true } : {}),
          ...(f.means !== undefined ? { means: f.means } : {}),
        },
      ]),
  );
}
