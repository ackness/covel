/**
 * Merge seam for the functions implemented in src/items/ and src/search.ts.
 * Once those modules are merged, defaultDeps becomes a direct re-export.
 */
import { idFromName, isItemId } from "./refs.js";
import {
  SESSION,
  type FieldSpec,
  type FieldSpecs,
  type Item,
  type Json,
  type ValueSpec,
} from "./types.js";
import { isRecord, kindOf, misfit } from "./values.js";

export type ParseCreatedFn = (
  input: Json,
  taken: (ref: string) => boolean,
) =>
  | { readonly ok: true; readonly item: Item }
  | { readonly ok: false; readonly reason: string };

export type ReadFieldsFn = (
  value: Json,
) =>
  | { readonly ok: true; readonly fields: FieldSpecs }
  | { readonly ok: false; readonly reason: string; readonly field?: string };

export type FieldsToJsonSchemaFn = (
  fields: FieldSpecs,
) => Readonly<Record<string, Json>>;

export interface SearchDoc {
  readonly ref: string;
  readonly title: string;
  readonly text: string;
  readonly keys?: readonly string[];
}

export type CreateSearchFn = (
  docs: readonly SearchDoc[],
) => (
  query: string,
  limit: number,
) => { readonly ref: string; readonly score: number }[];

export interface CoreDeps {
  readonly parseCreated: ParseCreatedFn;
  readonly readFields: ReadFieldsFn;
  readonly fieldsToJsonSchema: FieldsToJsonSchemaFn;
  readonly createSearch: CreateSearchFn;
}

const KINDS = new Set<ValueSpec["kind"]>([
  "number",
  "text",
  "flag",
  "list",
  "record",
]);

function readValueSpec(
  raw: Json,
):
  | { readonly ok: true; readonly spec: ValueSpec; readonly optional: boolean }
  | { readonly ok: false; readonly reason: string } {
  if (typeof raw === "string") {
    if (!KINDS.has(raw as ValueSpec["kind"]))
      return { ok: false, reason: `unknown kind "${raw}"` };
    return { ok: true, spec: { kind: raw as ValueSpec["kind"] }, optional: false };
  }
  if (!isRecord(raw)) return { ok: false, reason: "must be a kind or object" };
  const kind = raw.kind;
  if (typeof kind !== "string" || !KINDS.has(kind as ValueSpec["kind"]))
    return { ok: false, reason: "needs a valid kind" };
  const optional = raw.optional === true;
  switch (kind as ValueSpec["kind"]) {
    case "number": {
      if (raw.min !== undefined && typeof raw.min !== "number")
        return { ok: false, reason: "min must be a number" };
      if (raw.max !== undefined && typeof raw.max !== "number")
        return { ok: false, reason: "max must be a number" };
      if (
        typeof raw.min === "number" &&
        typeof raw.max === "number" &&
        raw.min > raw.max
      )
        return { ok: false, reason: "min must not exceed max" };
      return {
        ok: true,
        spec: {
          kind: "number",
          ...(typeof raw.min === "number" ? { min: raw.min } : {}),
          ...(typeof raw.max === "number" ? { max: raw.max } : {}),
        },
        optional,
      };
    }
    case "text": {
      if (
        raw.options !== undefined &&
        (!Array.isArray(raw.options) ||
          !raw.options.every((o): o is string => typeof o === "string"))
      )
        return { ok: false, reason: "options must be a list of text" };
      return {
        ok: true,
        spec: {
          kind: "text",
          ...(Array.isArray(raw.options)
            ? { options: raw.options as readonly string[] }
            : {}),
        },
        optional,
      };
    }
    case "flag":
      return { ok: true, spec: { kind: "flag" }, optional };
    case "list": {
      if (raw.max !== undefined && typeof raw.max !== "number")
        return { ok: false, reason: "max must be a number" };
      return {
        ok: true,
        spec: {
          kind: "list",
          ...(typeof raw.max === "number" ? { max: raw.max } : {}),
        },
        optional,
      };
    }
    case "record": {
      if (raw.fields === undefined)
        return { ok: true, spec: { kind: "record" }, optional };
      const inner = fallbackReadFields(raw.fields);
      if (!inner.ok) return { ok: false, reason: inner.reason };
      return {
        ok: true,
        spec: { kind: "record", fields: inner.fields },
        optional,
      };
    }
  }
}

export const fallbackReadFields: ReadFieldsFn = (value) => {
  if (!isRecord(value)) return { ok: false, reason: "fields must be a record" };
  const entries: [string, FieldSpec][] = [];
  for (const [key, raw] of Object.entries(value)) {
    const parsed = readValueSpec(raw);
    if (!parsed.ok)
      return { ok: false, reason: parsed.reason, field: key };
    entries.push([key, { spec: parsed.spec, optional: parsed.optional }]);
  }
  return { ok: true, fields: Object.fromEntries(entries) };
};

function valueSpecToJsonSchema(spec: ValueSpec): Readonly<Record<string, Json>> {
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
        ? fallbackFieldsToJsonSchema(spec.fields)
        : { type: "object" };
  }
}

export const fallbackFieldsToJsonSchema: FieldsToJsonSchemaFn = (fields) => {
  const props: [string, Json][] = [];
  const required: string[] = [];
  for (const [key, field] of Object.entries(fields)) {
    props.push([key, valueSpecToJsonSchema(field.spec)]);
    if (!field.optional) required.push(key);
  }
  return {
    type: "object",
    properties: Object.fromEntries(props),
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
};

const KNOWN_BASE_KEYS = new Set([
  "type",
  "id",
  "name",
  "text",
  "secret",
  "about",
  "keys",
  "always",
  "playable",
]);

function uniqueSessionId(base: string, taken: (ref: string) => boolean): string {
  if (!taken(`${SESSION}#${base}`)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!taken(`${SESSION}#${candidate}`)) return candidate;
  }
}

export const fallbackParseCreated: ParseCreatedFn = (input, taken) => {
  if (!isRecord(input)) return { ok: false, reason: "item must be an object" };
  const type = input.type;
  if (type !== "note" && type !== "character" && type !== "state")
    return {
      ok: false,
      reason: 'type must be "note", "character", or "state"',
    };

  const rawName = typeof input.name === "string" ? input.name.trim() : "";
  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  const baseId = rawId || (rawName ? idFromName(rawName) : "");
  if (!baseId || !isItemId(baseId))
    return { ok: false, reason: "needs a valid id or name" };

  const id = uniqueSessionId(baseId, taken);
  const name = rawName || id;
  const text = typeof input.text === "string" ? input.text : "";
  const secret = input.secret === true;
  const about =
    typeof input.about === "string" && input.about.trim()
      ? input.about.trim()
      : undefined;
  const keys = Array.isArray(input.keys)
    ? input.keys.filter((k): k is string => typeof k === "string")
    : [];

  const base = {
    ref: `${SESSION}#${id}`,
    package: SESSION,
    id,
    name,
    text,
    secret,
    ...(about ? { about } : {}),
    keys,
  };

  if (type === "note") {
    const data = Object.fromEntries(
      Object.entries(input).filter(([k]) => !KNOWN_BASE_KEYS.has(k)),
    );
    return {
      ok: true,
      item: { ...base, type: "note", always: input.always === true, data },
    };
  }
  if (type === "character") {
    const data = Object.fromEntries(
      Object.entries(input).filter(([k]) => !KNOWN_BASE_KEYS.has(k)),
    );
    return {
      ok: true,
      item: {
        ...base,
        type: "character",
        playable: input.playable === true,
        data,
      },
    };
  }

  // State item
  const hasValue = input.value !== undefined && input.value !== null;
  const derivedKind =
    typeof input.kind === "string"
      ? input.kind
      : hasValue
        ? kindOf(input.value!)
        : undefined;
  if (!derivedKind)
    return { ok: false, reason: "state needs a value or a kind" };
  const specObj: Record<string, Json> = {
    kind: derivedKind,
    ...(input.min !== undefined ? { min: input.min } : {}),
    ...(input.max !== undefined ? { max: input.max } : {}),
    ...(input.options !== undefined ? { options: input.options } : {}),
    ...(input.fields !== undefined ? { fields: input.fields } : {}),
  };
  const parsedSpec = readValueSpec(specObj);
  if (!parsedSpec.ok) return { ok: false, reason: parsedSpec.reason };
  const initial: Json = hasValue ? input.value! : null;
  if (initial !== null) {
    const bad = misfit(parsedSpec.spec, initial);
    if (bad) return { ok: false, reason: `initial value ${bad}` };
  }
  if (input.each !== undefined && input.each !== "character")
    return { ok: false, reason: 'each must be "character"' };
  const rule =
    typeof input.rule === "string" && input.rule.trim()
      ? input.rule.trim()
      : undefined;
  return {
    ok: true,
    item: {
      ...base,
      type: "state",
      spec: parsedSpec.spec,
      initial,
      ...(input.each === "character" ? { each: "character" as const } : {}),
      ...(rule ? { rule } : {}),
      byCode: false,
      data: {},
    },
  };
};

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.normalize("NFKC").toLowerCase();
  let word = "";
  let cjkRun = "";

  const flushWord = () => {
    if (word) {
      tokens.push(word);
      word = "";
    }
  };
  const flushCjk = () => {
    if (cjkRun.length === 1) {
      tokens.push(cjkRun);
    } else if (cjkRun.length > 1) {
      for (let i = 0; i < cjkRun.length - 1; i++)
        tokens.push(cjkRun.slice(i, i + 2));
    }
    cjkRun = "";
  };

  for (const ch of lower) {
    if (CJK_RE.test(ch)) {
      flushWord();
      cjkRun += ch;
    } else if (/[\p{L}\p{N}_-]/u.test(ch)) {
      flushCjk();
      word += ch;
    } else {
      flushWord();
      flushCjk();
    }
  }
  flushWord();
  flushCjk();
  return tokens;
}

export const fallbackCreateSearch: CreateSearchFn = (docs) => {
  const indexed = docs.map((doc) => {
    const titleTerms = new Set(tokenize(doc.title));
    const keyTerms = new Set((doc.keys ?? []).flatMap(tokenize));
    const bodyCounts = new Map<string, number>();
    const bodyTokens = tokenize(doc.text);
    for (const token of bodyTokens)
      bodyCounts.set(token, (bodyCounts.get(token) ?? 0) + 1);
    return { ref: doc.ref, titleTerms, keyTerms, bodyCounts, len: bodyTokens.length };
  });

  const df = new Map<string, number>();
  for (const doc of indexed) {
    const seen = new Set([
      ...doc.titleTerms,
      ...doc.keyTerms,
      ...doc.bodyCounts.keys(),
    ]);
    for (const term of seen) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const avgLen =
    indexed.length > 0
      ? indexed.reduce((sum, d) => sum + d.len, 0) / indexed.length
      : 1;

  return (query, limit) => {
    if (limit <= 0) return [];
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];
    const results: { ref: string; score: number }[] = [];
    for (const doc of indexed) {
      let score = 0;
      for (const term of terms) {
        const docFreq = df.get(term);
        if (!docFreq) continue;
        const idf = Math.log(1 + (indexed.length - docFreq + 0.5) / (docFreq + 0.5));
        const tf = doc.bodyCounts.get(term) ?? 0;
        const bodyScore =
          tf > 0 ? (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (doc.len / Math.max(avgLen, 1)))) : 0;
        const boost =
          (doc.titleTerms.has(term) ? 3 : 0) + (doc.keyTerms.has(term) ? 2.5 : 0);
        if (bodyScore > 0 || boost > 0) score += idf * (bodyScore + boost);
      }
      if (score > 0) results.push({ ref: doc.ref, score });
    }
    results.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref));
    return results.slice(0, limit);
  };
};

export const defaultDeps: CoreDeps = {
  parseCreated: fallbackParseCreated,
  readFields: fallbackReadFields,
  fieldsToJsonSchema: fallbackFieldsToJsonSchema,
  createSearch: fallbackCreateSearch,
};
