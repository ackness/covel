/** SPEC.md field shorthand (types, state fields, ability inputs) and JSON Schema. */
import { isItemId } from "../refs.js";
import type {
  FieldSpec,
  FieldSpecs,
  Json,
  Problem,
  ValueSpec,
} from "../types.js";
import { isRecord, kindOf, toJson } from "../values.js";
import { hintOf, nearest } from "./near.js";
import {
  createReporter,
  reader,
  subReport,
  type RecordReader,
  type Report,
} from "./report.js";

const KINDS = ["number", "text", "flag", "list", "record"] as const;
const TYPE_ONLY_KINDS = ["event", "effect"] as const;
const SPEC_OPTS = ["min", "max", "options", "fields"] as const;
const ALLOWED: Record<ValueSpec["kind"], readonly string[]> = {
  number: ["min", "max"],
  text: ["options"],
  flag: [],
  list: ["max"],
  record: ["fields"],
};

export type ReadFieldsResult =
  | { readonly ok: true; readonly fields: FieldSpecs }
  | { readonly ok: false; readonly reason: string; readonly field?: string };

export function readFields(value: Json): ReadFieldsResult {
  const clean = toJson(value);
  if (!clean.ok) return { ok: false, reason: clean.reason };
  const problems: Problem[] = [];
  const rep = createReporter(problems);
  const fields = parseFields(clean.value, rep.report);
  if (fields && !rep.failed()) return { ok: true, fields };
  const err = problems.find((p) => p.level === "error");
  const reason = err
    ? err.hint
      ? `${err.message} (${err.hint})`
      : err.message
    : "invalid fields";
  return { ok: false, reason, field: err?.field };
}

export function parseFields(
  value: Json,
  report: Report,
  depth = 1,
  allowMeans = false,
): FieldSpecs | undefined {
  if (!isRecord(value)) return report("fields must be a record");
  if (depth > 6) return report("fields nested deeper than 6 levels");
  const validStrings = allowMeans
    ? ([...KINDS, ...TYPE_ONLY_KINDS] as readonly string[])
    : (KINDS as readonly string[]);
  const entries: [string, FieldSpec][] = [];
  let ok = true;
  for (const [name, raw] of Object.entries(value)) {
    const sub = subReport(report, name);
    if (!isItemId(name)) {
      sub(`invalid field name "${name}"`);
      ok = false;
      continue;
    }
    let spec: FieldSpec | undefined;
    if (typeof raw === "string") {
      if ((KINDS as readonly string[]).includes(raw)) {
        spec = { spec: { kind: raw as ValueSpec["kind"] }, optional: false };
      } else if (raw === "event" || raw === "effect") {
        if (!allowMeans) {
          sub(
            `"${raw}" can only be used as a top-level field of a "type" item`,
          );
        } else {
          spec = { spec: { kind: "text" }, optional: false, means: raw };
        }
      } else {
        sub(`unknown kind "${raw}"`, {
          hint: hintOf(nearest(raw, validStrings, 1)),
        });
      }
    } else if (Array.isArray(raw)) {
      if (raw.length === 1 && raw[0] === "event") {
        if (!allowMeans) {
          sub(
            '"[event]" can only be used as a top-level field of a "type" item',
          );
        } else {
          spec = { spec: { kind: "list" }, optional: false, means: "event" };
        }
      } else if (raw.length === 1 && raw[0] === "effect") {
        sub(
          'only "[event]" can use list shorthand; write "effect" for a single effect sentence',
        );
      } else {
        sub('only "[event]" is allowed as a list shorthand in fields');
      }
    } else if (!isRecord(raw)) {
      sub("field must be a kind name or spec object");
    } else if (raw.kind === "event") {
      if (!allowMeans) {
        sub('"event" can only be used as a top-level field of a "type" item', {
          field: "kind",
        });
      } else {
        sub(
          '"event" has no object form and cannot be optional; write "event" or "[event]"',
          { field: "kind" },
        );
      }
    } else if (raw.kind === "effect") {
      if (!allowMeans) {
        sub('"effect" can only be used as a top-level field of a "type" item', {
          field: "kind",
        });
      } else {
        const r = reader(raw, sub);
        r.raw("kind");
        const optional = r.flag("optional") ?? false;
        let bad = false;
        for (const k of SPEC_OPTS) {
          if (r.raw(k) !== undefined) {
            sub(`"${k}" cannot be used with kind "effect"`, { field: k });
            bad = true;
          }
        }
        r.unknown("all", true);
        if (!bad) spec = { spec: { kind: "text" }, optional, means: "effect" };
      }
    } else {
      const r = reader(raw, sub);
      const optional = r.flag("optional") ?? false;
      const vs = readValueSpec(r, sub, depth);
      r.unknown("all", true);
      if (vs) spec = { spec: vs, optional };
    }
    if (spec) entries.push([name, spec]);
    else ok = false;
  }
  return ok ? Object.fromEntries(entries) : undefined;
}

/**
 * Reads kind/min/max/options/fields from an existing RecordReader. A state's
 * first value stands in for the kinds that are not written out.
 */
export function readValueSpec(
  r: RecordReader,
  report: Report,
  depth = 1,
  initial?: Json,
): ValueSpec | undefined {
  const rawKind = r.raw("kind");
  if (rawKind === "event" || rawKind === "effect") {
    return report(
      `"${rawKind}" can only be used as a top-level field of a "type" item`,
      { field: "kind" },
    );
  }
  const explicit = r.oneOf("kind", KINDS);
  const present = SPEC_OPTS.filter((k) => r.raw(k) !== undefined);
  if (rawKind !== undefined && !explicit) return undefined;

  const kind =
    explicit ??
    kindOf(initial ?? null) ??
    (present.includes("options")
      ? "text"
      : present.includes("fields")
        ? "record"
        : present.includes("min")
          ? "number"
          : undefined);
  if (!kind)
    return report(
      present.includes("max")
        ? 'needs "kind" (number or list)'
        : initial === undefined
          ? 'needs "kind"'
          : 'needs a "value" to start with, or a "kind"',
      { field: "kind" },
    );
  for (const k of present)
    if (!ALLOWED[kind].includes(k))
      return report(`"${k}" cannot be used with kind "${kind}"`, { field: k });

  if (kind === "number") {
    const [min, max] = [r.number("min"), r.number("max")];
    if (min !== undefined && max !== undefined && min > max)
      return report(`min (${min}) cannot exceed max (${max})`, {
        field: "min",
      });
    return { kind: "number", min, max };
  }
  if (kind === "text")
    return { kind: "text", options: r.texts("options", true) };
  if (kind === "flag") return { kind: "flag" };
  if (kind === "list") return { kind: "list", max: r.number("max", true, 0) };

  const rawFields = r.raw("fields");
  if (rawFields === undefined) return { kind: "record" };
  const fields = parseFields(
    isRecord(initial) ? withKindsOf(initial, rawFields) : rawFields,
    subReport(report, "fields"),
    depth + 1,
  );
  return fields ? { kind: "record", fields } : undefined;
}

/** Field shorthand completed with the kinds that a first value shows. */
function withKindsOf(
  initial: Readonly<Record<string, Json>>,
  fields: Json,
): Json {
  if (!isRecord(fields)) return fields;
  const shown = Object.entries(initial).flatMap(([name, value]) => {
    const kind = kindOf(value);
    return kind ? [[name, { kind }] as const] : [];
  });
  const kinds = new Map(shown);
  const written = Object.entries(fields).map(([name, spec]): [string, Json] => {
    if (!isRecord(spec)) return [name, spec];
    const full = { ...kinds.get(name), ...spec };
    const value = Object.hasOwn(initial, name) ? initial[name] : undefined;
    return [
      name,
      isRecord(value) && spec.fields !== undefined
        ? { ...full, fields: withKindsOf(value, spec.fields) }
        : full,
    ];
  });
  return Object.fromEntries([
    ...written,
    ...shown.filter(([name]) => !Object.hasOwn(fields, name)),
  ]);
}

/** Converts FieldSpecs to a JSON Schema object for model tool definitions. */
export function fieldsToJsonSchema(
  fields: FieldSpecs,
): Readonly<Record<string, Json>> {
  const properties = Object.fromEntries(
    Object.entries(fields).map(([n, f]) => [n, specToSchema(f.spec)]),
  );
  const required = Object.entries(fields)
    .filter(([, f]) => !f.optional)
    .map(([n]) => n);
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

export function specToSchema(spec: ValueSpec): Readonly<Record<string, Json>> {
  if (spec.kind === "number")
    return {
      type: "number",
      ...(spec.min !== undefined ? { minimum: spec.min } : {}),
      ...(spec.max !== undefined ? { maximum: spec.max } : {}),
    };
  if (spec.kind === "text")
    return {
      type: "string",
      ...(spec.options ? { enum: [...spec.options] } : {}),
    };
  if (spec.kind === "flag") return { type: "boolean" };
  if (spec.kind === "list")
    return {
      type: "array",
      ...(spec.max !== undefined ? { maxItems: spec.max } : {}),
    };
  return spec.fields
    ? fieldsToJsonSchema(spec.fields)
    : { type: "object", additionalProperties: true };
}
