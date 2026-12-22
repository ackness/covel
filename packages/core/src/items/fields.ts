/**
 * Single implementation of SPEC.md's field shorthand, shared by type items,
 * state specs/fields and ability inputs, plus JSON Schema conversion for tools.
 */
import { isItemId } from "../refs.js";
import type { FieldSpec, FieldSpecs, Json, ValueSpec } from "../types.js";
import { isRecord, toJson } from "../values.js";
import { didYouMean } from "./near.js";

const MAX_SPEC_DEPTH = 6;
const KINDS = new Set<ValueSpec["kind"]>([
  "number",
  "text",
  "flag",
  "list",
  "record",
]);
const SPEC_KEYS = ["kind", "min", "max", "options", "fields"] as const;
const FIELD_KEYS = [...SPEC_KEYS, "optional"] as const;
const SPEC_KEY_SET = new Set<string>(SPEC_KEYS);
const FIELD_KEY_SET = new Set<string>(FIELD_KEYS);

export type ReadFieldsResult =
  | { readonly ok: true; readonly fields: FieldSpecs }
  | { readonly ok: false; readonly reason: string; readonly field?: string };

export type ReadValueSpecResult =
  | { readonly ok: true; readonly spec: ValueSpec }
  | { readonly ok: false; readonly reason: string; readonly field?: string };

export function readFields(value: Json): ReadFieldsResult {
  const clean = toJson(value);
  if (!clean.ok) return { ok: false, reason: clean.reason };
  return readFieldsAt(clean.value, 1);
}

function readFieldsAt(value: Json, depth: number): ReadFieldsResult {
  if (!isRecord(value)) return { ok: false, reason: "fields must be a record" };
  if (depth > MAX_SPEC_DEPTH)
    return {
      ok: false,
      reason: `fields nested deeper than ${MAX_SPEC_DEPTH} levels`,
    };

  const entries: [string, FieldSpec][] = [];
  for (const [name, raw] of Object.entries(value)) {
    if (!isItemId(name))
      return {
        ok: false,
        reason: `invalid field name "${name}"`,
        field: name,
      };
    const parsed = readFieldEntry(raw, depth);
    if (!parsed.ok) {
      const nested = parsed.field ? `${name}.${parsed.field}` : name;
      return { ok: false, reason: parsed.reason, field: nested };
    }
    entries.push([name, parsed.field]);
  }
  return { ok: true, fields: Object.fromEntries(entries) };
}

function readFieldEntry(
  raw: Json,
  depth: number,
):
  | { readonly ok: true; readonly field: FieldSpec }
  | { readonly ok: false; readonly reason: string; readonly field?: string } {
  if (typeof raw === "string") {
    if (!isKind(raw)) {
      const hint = didYouMean(raw, KINDS);
      const suffix = hint ? ` (${hint})` : "";
      return {
        ok: false,
        reason: `unknown kind "${raw}"; expected number, text, flag, list or record${suffix}`,
      };
    }
    return { ok: true, field: { spec: { kind: raw }, optional: false } };
  }

  if (!isRecord(raw))
    return {
      ok: false,
      reason: "field must be a kind name or a spec object",
    };

  for (const key of Object.keys(raw)) {
    if (!FIELD_KEY_SET.has(key)) {
      const hint = didYouMean(key, FIELD_KEYS);
      const suffix = hint ? ` (${hint})` : "";
      return { ok: false, reason: `unknown field option "${key}"${suffix}` };
    }
  }

  let optional = false;
  if (Object.hasOwn(raw, "optional")) {
    if (typeof raw.optional !== "boolean")
      return { ok: false, reason: '"optional" must be true or false' };
    optional = raw.optional;
  }

  const specResult = readValueSpec(raw, { depth, allowOptional: true });
  if (!specResult.ok) return specResult;
  return { ok: true, field: { spec: specResult.spec, optional } };
}

export function readValueSpec(
  raw: Readonly<Record<string, Json>>,
  options?: {
    readonly fallbackKind?: ValueSpec["kind"];
    readonly depth?: number;
    readonly allowOptional?: boolean;
  },
): ReadValueSpecResult {
  const depth = options?.depth ?? 1;
  const allowed = options?.allowOptional ? FIELD_KEY_SET : SPEC_KEY_SET;
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      const hint = didYouMean(
        key,
        options?.allowOptional ? FIELD_KEYS : SPEC_KEYS,
      );
      const suffix = hint ? ` (${hint})` : "";
      return { ok: false, reason: `unknown spec option "${key}"${suffix}` };
    }
  }

  const kindResult = resolveKind(raw, options?.fallbackKind);
  if (!kindResult.ok) return kindResult;
  const kind = kindResult.kind;

  switch (kind) {
    case "number": {
      const bad = rejectKeys(raw, ["options", "fields"], "number");
      if (bad) return bad;
      const min = readFiniteNumber(raw, "min");
      if (!min.ok) return min;
      const max = readFiniteNumber(raw, "max");
      if (!max.ok) return max;
      if (
        min.value !== undefined &&
        max.value !== undefined &&
        min.value > max.value
      )
        return {
          ok: false,
          reason: `min (${min.value}) cannot exceed max (${max.value})`,
          field: "min",
        };
      return {
        ok: true,
        spec: {
          kind: "number",
          ...(min.value !== undefined ? { min: min.value } : {}),
          ...(max.value !== undefined ? { max: max.value } : {}),
        },
      };
    }

    case "text": {
      const bad = rejectKeys(raw, ["min", "max", "fields"], "text");
      if (bad) return bad;
      if (!Object.hasOwn(raw, "options"))
        return { ok: true, spec: { kind: "text" } };
      const opts = raw.options;
      if (
        !Array.isArray(opts) ||
        opts.length === 0 ||
        !opts.every((entry): entry is string => typeof entry === "string")
      )
        return {
          ok: false,
          reason: '"options" must be a non-empty list of text values',
          field: "options",
        };
      return { ok: true, spec: { kind: "text", options: [...opts] } };
    }

    case "flag": {
      const bad = rejectKeys(raw, ["min", "max", "options", "fields"], "flag");
      if (bad) return bad;
      return { ok: true, spec: { kind: "flag" } };
    }

    case "list": {
      const bad = rejectKeys(raw, ["min", "options", "fields"], "list");
      if (bad) return bad;
      const max = readFiniteNumber(raw, "max");
      if (!max.ok) return max;
      if (
        max.value !== undefined &&
        (!Number.isInteger(max.value) || max.value < 0)
      )
        return {
          ok: false,
          reason: '"max" on a list must be a whole number of at least 0',
          field: "max",
        };
      return {
        ok: true,
        spec: {
          kind: "list",
          ...(max.value !== undefined ? { max: max.value } : {}),
        },
      };
    }

    case "record": {
      const bad = rejectKeys(raw, ["min", "max", "options"], "record");
      if (bad) return bad;
      if (!Object.hasOwn(raw, "fields"))
        return { ok: true, spec: { kind: "record" } };
      const nested = readFieldsAt(raw.fields!, depth + 1);
      if (!nested.ok)
        return {
          ok: false,
          reason: nested.reason,
          field: nested.field ? `fields.${nested.field}` : "fields",
        };
      return { ok: true, spec: { kind: "record", fields: nested.fields } };
    }
  }
}

function resolveKind(
  raw: Readonly<Record<string, Json>>,
  fallbackKind?: ValueSpec["kind"],
):
  | { readonly ok: true; readonly kind: ValueSpec["kind"] }
  | { readonly ok: false; readonly reason: string; readonly field?: string } {
  if (Object.hasOwn(raw, "kind")) {
    const k = raw.kind;
    if (typeof k !== "string" || !isKind(k)) {
      const hint = typeof k === "string" ? didYouMean(k, KINDS) : undefined;
      const suffix = hint ? ` (${hint})` : "";
      return {
        ok: false,
        reason: `kind must be number, text, flag, list or record${suffix}`,
        field: "kind",
      };
    }
    return { ok: true, kind: k };
  }
  if (fallbackKind) return { ok: true, kind: fallbackKind };
  if (Object.hasOwn(raw, "options")) return { ok: true, kind: "text" };
  if (Object.hasOwn(raw, "fields")) return { ok: true, kind: "record" };
  if (Object.hasOwn(raw, "min")) return { ok: true, kind: "number" };
  if (Object.hasOwn(raw, "max"))
    return {
      ok: false,
      reason: 'needs "kind" (number or list) when only "max" is given',
      field: "kind",
    };
  return { ok: false, reason: 'needs "kind"', field: "kind" };
}

function rejectKeys(
  raw: Readonly<Record<string, Json>>,
  forbidden: readonly string[],
  kind: ValueSpec["kind"],
):
  | { readonly ok: false; readonly reason: string; readonly field: string }
  | undefined {
  for (const key of forbidden) {
    if (Object.hasOwn(raw, key))
      return {
        ok: false,
        reason: `"${key}" cannot be used with kind "${kind}"`,
        field: key,
      };
  }
  return undefined;
}

function readFiniteNumber(
  raw: Readonly<Record<string, Json>>,
  key: "min" | "max",
):
  | { readonly ok: true; readonly value: number | undefined }
  | { readonly ok: false; readonly reason: string; readonly field: string } {
  if (!Object.hasOwn(raw, key)) return { ok: true, value: undefined };
  const value = raw[key];
  if (typeof value !== "number" || !Number.isFinite(value))
    return { ok: false, reason: `"${key}" must be a number`, field: key };
  return { ok: true, value };
}

function isKind(value: string): value is ValueSpec["kind"] {
  return KINDS.has(value as ValueSpec["kind"]);
}

/** Converts FieldSpecs to a JSON Schema object for model tool definitions. */
export function fieldsToJsonSchema(
  fields: FieldSpecs,
): Readonly<Record<string, Json>> {
  const properties = Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [
      name,
      valueSpecToJsonSchema(field.spec),
    ]),
  );
  const required = Object.entries(fields)
    .filter(([, field]) => !field.optional)
    .map(([name]) => name);

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function valueSpecToJsonSchema(
  spec: ValueSpec,
): Readonly<Record<string, Json>> {
  switch (spec.kind) {
    case "number":
      return {
        type: "number",
        ...(spec.min !== undefined ? { minimum: spec.min } : {}),
        ...(spec.max !== undefined ? { maximum: spec.max } : {}),
      };
    case "text":
      return {
        type: "string",
        ...(spec.options ? { enum: [...spec.options] } : {}),
      };
    case "flag":
      return { type: "boolean" };
    case "list":
      return {
        type: "array",
        ...(spec.max !== undefined ? { maxItems: spec.max } : {}),
      };
    case "record":
      return spec.fields
        ? fieldsToJsonSchema(spec.fields)
        : { type: "object", additionalProperties: true };
  }
}
