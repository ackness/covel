/**
 * Reads a single item record according to SPEC.md. Shared by loadPackage and
 * parseCreated so authored and runtime-created items follow identical rules.
 */
import { formatRef, idFromName, isItemId, parseRef } from "../refs.js";
import { SESSION, type Item, type Json, type Problem } from "../types.js";
import { isRecord, toJson } from "../values.js";
import { didYouMean } from "./near.js";
import {
  buildState,
  buildTrigger,
  buildTypeItem,
  readBool,
  readSummary,
  type ItemProblemSink,
} from "./read-types.js";
import { lookupLine, rememberLines, type LineMap } from "./yaml-doc.js";

const BASE_FIELDS = [
  "type",
  "id",
  "name",
  "text",
  "secret",
  "about",
  "keys",
] as const;

const KNOWN_BY_TYPE: Readonly<Record<string, readonly string[]>> = {
  note: [...BASE_FIELDS, "always"],
  character: [...BASE_FIELDS, "playable"],
  state: [
    ...BASE_FIELDS,
    "value",
    "kind",
    "min",
    "max",
    "options",
    "fields",
    "each",
    "rule",
    "by",
  ],
  playbook: [...BASE_FIELDS, "summary"],
  trigger: [...BASE_FIELDS, "when", "once", "do"],
  type: [...BASE_FIELDS, "fields"],
  view: [...BASE_FIELDS],
};

const OPEN_DATA_TYPES = new Set(["note", "character", "view"]);
const CREATED_TYPES = new Set(["note", "character", "state"]);

export interface ReadItemContext {
  readonly pkg: string;
  readonly file?: string;
  readonly line?: number;
  readonly lines?: LineMap;
  readonly fallbackId?: string;
  readonly markdownBody?: string;
  readonly allowedTypes?: ReadonlySet<string>;
  readonly dedupeId?: (baseId: string) => string;
}

export type ReadItemResult =
  | {
      readonly ok: true;
      readonly item: Item;
      readonly problems: readonly Problem[];
    }
  | { readonly ok: false; readonly problems: readonly Problem[] };

export type ParseCreatedResult =
  | { readonly ok: true; readonly item: Item }
  | { readonly ok: false; readonly reason: string };

export function parseCreated(
  input: Json,
  taken: (ref: string) => boolean,
): ParseCreatedResult {
  const clean = toJson(input);
  if (!clean.ok) return { ok: false, reason: clean.reason };
  if (!isRecord(clean.value))
    return { ok: false, reason: "created item must be an object" };
  const result = readItem(clean.value, {
    pkg: SESSION,
    allowedTypes: CREATED_TYPES,
    dedupeId(baseId) {
      let id = baseId;
      let n = 2;
      while (taken(formatRef({ package: SESSION, id, path: [] }))) {
        id = `${baseId}-${n}`;
        n += 1;
      }
      return id;
    },
  });
  if (!result.ok) {
    const first = result.problems.find((p) => p.level === "error");
    return { ok: false, reason: first?.message ?? "invalid item" };
  }
  return { ok: true, item: result.item };
}

export function readItem(
  raw: Readonly<Record<string, Json>>,
  ctx: ReadItemContext,
): ReadItemResult {
  const errors: Problem[] = [];
  const notices: Problem[] = [];
  let itemLabel = initialLabel(raw, ctx.fallbackId);

  const push: ItemProblemSink = (level, code, message, field, hint) => {
    const line = lookupLine(ctx.lines, field) ?? ctx.line;
    const problem: Problem = {
      level,
      code,
      message,
      ...(hint ? { hint } : {}),
      package: ctx.pkg,
      ...(ctx.file ? { file: ctx.file } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(itemLabel ? { item: itemLabel } : {}),
      ...(field ? { field } : {}),
    };
    if (level === "error") errors.push(problem);
    else notices.push(problem);
  };

  const rawType = readTypeName(raw, ctx.allowedTypes, push);
  const { id: finalId, name: finalName } = readIdentity(raw, ctx, push);
  if (finalId) itemLabel = finalId;

  const about = readAbout(raw, push);
  const base = {
    ref: finalId ? formatRef({ package: ctx.pkg, id: finalId, path: [] }) : "",
    package: ctx.pkg,
    id: finalId,
    name: finalName,
    text: readText(raw, rawType, itemLabel, ctx.markdownBody, push),
    secret: readBool(raw, "secret", push),
    ...(about !== undefined ? { about } : {}),
    keys: readKeys(raw, push),
    data: collectExtraData(raw, rawType, push),
    ...(ctx.file
      ? {
          source: {
            file: ctx.file,
            ...(ctx.line !== undefined ? { line: ctx.line } : {}),
          },
        }
      : {}),
  };

  let item: Item | undefined;
  switch (rawType) {
    case "note":
      item = { ...base, type: "note", always: readBool(raw, "always", push) };
      break;
    case "character":
      item = {
        ...base,
        type: "character",
        playable: readBool(raw, "playable", push),
      };
      break;
    case "state":
      item = buildState(raw, base, push);
      break;
    case "playbook":
      item = {
        ...base,
        type: "playbook",
        summary: readSummary(raw, finalName, push),
      };
      break;
    case "trigger":
      item = buildTrigger(raw, base, push);
      break;
    case "type":
      item = buildTypeItem(raw, base, push);
      break;
    case "view":
      item = { ...base, type: "view" };
      break;
    default:
      item = { ...base, type: "other", typeName: rawType };
      break;
  }

  if (errors.length > 0 || !item) return { ok: false, problems: errors };
  if (ctx.lines) rememberLines(item, ctx.lines);
  return { ok: true, item, problems: notices };
}

function initialLabel(
  raw: Readonly<Record<string, Json>>,
  fallbackId?: string,
): string | undefined {
  if (typeof raw.id === "string" && raw.id.trim().length > 0)
    return raw.id.trim();
  if (typeof raw.name === "string" && raw.name.trim().length > 0)
    return idFromName(raw.name) || raw.name.trim();
  return fallbackId ? idFromName(fallbackId) || fallbackId : undefined;
}

function readTypeName(
  raw: Readonly<Record<string, Json>>,
  allowedTypes: ReadonlySet<string> | undefined,
  push: ItemProblemSink,
): string {
  let rawType = "note";
  if (Object.hasOwn(raw, "type")) {
    const t = raw.type;
    const parsed = typeof t === "string" ? parseRef(t) : undefined;
    if (
      typeof t !== "string" ||
      !parsed ||
      parsed.key !== undefined ||
      parsed.path.length > 0
    ) {
      push("error", "invalid-type", '"type" must be a valid type name', "type");
    } else {
      rawType = t.trim();
    }
  }
  if (allowedTypes && !allowedTypes.has(rawType)) {
    push(
      "error",
      "disallowed-type",
      `type "${rawType}" is not allowed; use ${[...allowedTypes].join(", ")}`,
      "type",
    );
  }
  return rawType;
}

function readIdentity(
  raw: Readonly<Record<string, Json>>,
  ctx: ReadItemContext,
  push: ItemProblemSink,
): { readonly id: string; readonly name: string } {
  let validName: string | undefined;
  if (Object.hasOwn(raw, "name")) {
    if (typeof raw.name !== "string" || raw.name.trim().length === 0)
      push("error", "invalid-name", '"name" must be non-empty text', "name");
    else validName = raw.name;
  }

  let baseId: string | undefined;
  if (Object.hasOwn(raw, "id")) {
    if (typeof raw.id !== "string" || !isItemId(raw.id))
      push(
        "error",
        "invalid-id",
        '"id" must contain only letters, digits, "-" and "_"',
        "id",
      );
    else baseId = raw.id;
  } else if (validName !== undefined) {
    const derived = idFromName(validName);
    if (!derived)
      push(
        "error",
        "invalid-id",
        `cannot derive an id from name "${validName}"; give an explicit "id"`,
        "id",
        'add an "id" using letters, digits, "-" or "_"',
      );
    else baseId = derived;
  } else if (ctx.fallbackId !== undefined) {
    const derived = idFromName(ctx.fallbackId);
    if (!derived)
      push(
        "error",
        "invalid-id",
        `cannot derive an id from file name "${ctx.fallbackId}"; give an explicit "id"`,
        "id",
        'add an "id" using letters, digits, "-" or "_"',
      );
    else baseId = derived;
  } else {
    push("error", "missing-id", 'item needs "id" or "name"', "id");
  }

  const id = baseId ? (ctx.dedupeId ? ctx.dedupeId(baseId) : baseId) : "";
  return { id, name: validName ?? baseId ?? "" };
}

function readText(
  raw: Readonly<Record<string, Json>>,
  rawType: string,
  itemLabel: string | undefined,
  markdownBody: string | undefined,
  push: ItemProblemSink,
): string {
  if (Object.hasOwn(raw, "text") && typeof raw.text !== "string") {
    push("error", "invalid-text", '"text" must be text', "text");
    return "";
  }
  if (markdownBody !== undefined) {
    const body = markdownBody.trim();
    if (body.length > 0) {
      if (typeof raw.text === "string" && raw.text.trim().length > 0) {
        push(
          "notice",
          "overridden-text",
          'Markdown body overrides "text" in frontmatter',
          "text",
        );
      }
      return body;
    }
    if (rawType === "note") {
      push(
        "notice",
        "empty-body",
        `Markdown note "${itemLabel ?? ""}" has an empty body`,
      );
    }
  }
  return typeof raw.text === "string" ? raw.text : "";
}

function readAbout(
  raw: Readonly<Record<string, Json>>,
  push: ItemProblemSink,
): string | undefined {
  if (!Object.hasOwn(raw, "about")) return undefined;
  const parsed =
    typeof raw.about === "string" ? parseRef(raw.about) : undefined;
  if (
    typeof raw.about !== "string" ||
    !parsed ||
    parsed.key !== undefined ||
    parsed.path.length > 0
  ) {
    push(
      "error",
      "invalid-about",
      '"about" must be an item reference without key or path',
      "about",
    );
    return undefined;
  }
  return raw.about.trim();
}

function readKeys(
  raw: Readonly<Record<string, Json>>,
  push: ItemProblemSink,
): readonly string[] {
  if (!Object.hasOwn(raw, "keys")) return [];
  if (
    !Array.isArray(raw.keys) ||
    !raw.keys.every((k): k is string => typeof k === "string")
  ) {
    push("error", "invalid-keys", '"keys" must be a list of text', "keys");
    return [];
  }
  return [...raw.keys];
}

function collectExtraData(
  raw: Readonly<Record<string, Json>>,
  rawType: string,
  push: ItemProblemSink,
): Readonly<Record<string, Json>> {
  const knownFields = Object.hasOwn(KNOWN_BY_TYPE, rawType)
    ? KNOWN_BY_TYPE[rawType]!
    : undefined;
  const knownSet = new Set<string>(knownFields ?? BASE_FIELDS);
  const dataEntries: [string, Json][] = [];
  for (const [key, val] of Object.entries(raw)) {
    if (knownSet.has(key)) continue;
    dataEntries.push([key, val]);
    if (!knownFields) continue;
    const hint = didYouMean(key, knownFields);
    if (OPEN_DATA_TYPES.has(rawType)) {
      if (hint)
        push(
          "notice",
          "unknown-field",
          `field "${key}" looks like a typo on ${rawType}`,
          key,
          hint,
        );
    } else {
      push(
        "notice",
        "unknown-field",
        `unknown field "${key}" on ${rawType}`,
        key,
        hint,
      );
    }
  }
  return Object.fromEntries(dataEntries);
}
