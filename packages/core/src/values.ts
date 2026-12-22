/**
 * What a state may hold and how a change is applied. Every write goes through
 * applyChange, whoever asks for it.
 */
import type { ChangeRequest, FieldSpecs, Json, ValueSpec } from "./types.js";

const MAX_TEXT = 4_000;
const MAX_LIST = 200;
const MAX_KEYS = 200;
const MAX_DEPTH = 6;

type JsonRecord = Readonly<Record<string, Json>>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

export function misfitFields(
  fields: FieldSpecs,
  value: JsonRecord,
): string | undefined {
  for (const key of Object.keys(value))
    if (!Object.hasOwn(fields, key))
      return `has no field "${key}"; it has: ${Object.keys(fields).join(", ")}`;
  for (const [key, field] of Object.entries(fields)) {
    if (value[key] === undefined && field.optional) continue;
    const reason = misfit(field.spec, value[key]);
    if (reason) return `field "${key}" ${reason}`;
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
 * mistake and is refused.
 */
export function applyChange(
  spec: ValueSpec,
  current: Json,
  path: readonly string[],
  operation: Operation,
): ChangeResult {
  const [head, ...rest] = path;
  if (head === undefined) return applyHere(spec, current, operation);

  if (spec.kind !== "record")
    return { ok: false, reason: `is not a record, so it has no "${head}"` };
  if (spec.fields && !Object.hasOwn(spec.fields, head))
    return {
      ok: false,
      reason: `has no field "${head}"; it has: ${Object.keys(spec.fields).join(", ")}`,
    };
  const record = isRecord(current) ? current : {};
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
  const reason = spec.fields ? undefined : tooLarge(value);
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
  const index = list.findIndex((item) => isNamed(item, operation.remove!));
  return index < 0
    ? { ok: false, reason: `does not hold ${JSON.stringify(operation.remove)}` }
    : { ok: true, value: list.filter((_, i) => i !== index) };
}

function checked(spec: ValueSpec, value: Json): ChangeResult {
  const reason = misfit(spec, value);
  return reason ? { ok: false, reason } : { ok: true, value };
}

/** An entry is found by its value, or by its id or name when it is a record. */
function isNamed(item: Json, wanted: Json): boolean {
  if (sameJson(item, wanted)) return true;
  return (
    typeof wanted === "string" &&
    isRecord(item) &&
    (item.id === wanted || item.name === wanted)
  );
}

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
