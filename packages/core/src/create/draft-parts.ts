/** Reads the parts of a `draft` call: start, items, questions and suggestions. */
import { isItemId } from "../refs.js";
import type { Json, PackageInfo, TypeItem } from "../types.js";
import { isRecord, parsePositiveInt } from "../values.js";
import { cleanSingleLine } from "./choices.js";
import { checkKeys, readBecause, validateDraftItem } from "./record.js";
import type { IdeaParagraph } from "./split.js";
import type { AvailablePlugin, RecordedItem, RecordedStart } from "./types.js";

type Read<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly errors: readonly string[] };

/** What sets questions and suggestions apart. `title` names an entry, `key` tells whether two are the same. */
export const PROMPTS = {
  questions: {
    kind: "question",
    fields: ["question", "why", "suggest"],
    title: "question",
    key: "question",
    max: 8,
  },
  suggestions: {
    kind: "suggestion",
    fields: ["title", "text", "why"],
    title: "title",
    key: "text",
    max: 8,
  },
} as const;
export type PromptList = keyof typeof PROMPTS;

function readText(
  obj: Readonly<Record<string, Json>>,
  key: string,
  label: string,
  errors: string[],
): string | undefined {
  const clean = typeof obj[key] === "string" ? cleanSingleLine(obj[key]) : "";
  if (!clean) errors.push(`${label}.${key}: must be non-empty text`);
  return clean || undefined;
}

/** The quotes behind the paragraph numbers that exist, for an entry that is rejected anyway. */
export function citedQuotes(
  raw: Json | undefined,
  paragraphs: readonly IdeaParagraph[],
): string[] {
  return (Array.isArray(raw) ? raw : [raw]).flatMap((entry) => {
    const n = parsePositiveInt(entry);
    return paragraphs[(n ?? 0) - 1]?.text ?? [];
  });
}

function readFrom(
  raw: Json | undefined,
  paragraphs: readonly IdeaParagraph[],
  label: string,
  errors: string[],
): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(
      `${label}: must be a non-empty list of 1-based paragraph numbers (1..${paragraphs.length})`,
    );
    return [];
  }
  const quotes = new Set<string>();
  for (const entry of raw) {
    const text = paragraphs[(parsePositiveInt(entry) ?? 0) - 1]?.text;
    if (text === undefined) {
      errors.push(
        `${label}: paragraph number ${JSON.stringify(entry)} does not exist (valid range: 1..${paragraphs.length})`,
      );
      return [];
    }
    quotes.add(text);
  }
  return [...quotes];
}

export function readStart(
  raw: Json,
  paragraphs: readonly IdeaParagraph[],
): Read<{ readonly start: RecordedStart }> {
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: ['"start" must be an object with "item" and "from"'],
    };
  }
  const errors: string[] = [];
  checkKeys(raw, ["item", "from"], "start", errors);
  const item = typeof raw.item === "string" ? raw.item.trim() : "";
  if (!isItemId(item))
    errors.push('start.item must be a valid bare item id (e.g. "courtyard")');
  const cited =
    parsePositiveInt(raw.from) !== undefined ? [raw.from!] : raw.from;
  const from = readFrom(cited, paragraphs, "start.from", errors);
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, start: { item, from } };
}

export function readItemEntry(
  entry: Json,
  label: string,
  paragraphs: readonly IdeaParagraph[],
  pluginTypes: readonly TypeItem[],
  pkgId: string,
  opts?: {
    readonly pkgKind?: PackageInfo["kind"];
    readonly officialPlugins?: readonly AvailablePlugin[];
    readonly allowCode?: boolean;
  },
): Read<{ readonly id: string; readonly recorded: RecordedItem }> {
  if (!isRecord(entry)) {
    return {
      ok: false,
      errors: [`${label}: must be an object with "from" and "item"`],
    };
  }
  const errors: string[] = [];
  checkKeys(
    entry,
    ["from", "because", "item"],
    label,
    errors,
    "wrap item fields inside { from: [...], item: { ... } }",
  );
  const from = readFrom(entry.from, paragraphs, `${label}.from`, errors);
  if (!isRecord(entry.item)) {
    errors.push(`${label}.item must be an object with "type" and "id"`);
    return { ok: false, errors };
  }
  const rawType =
    typeof entry.item.type === "string" ? entry.item.type.trim() : "";
  const because = readBecause(
    rawType,
    entry.because,
    label,
    errors,
    cleanSingleLine,
  );
  const read = validateDraftItem(entry.item, label, pkgId, pluginTypes, opts);
  if (!read.ok) errors.push(...read.errors);
  return errors.length > 0 || !read.ok
    ? { ok: false, errors }
    : {
        ok: true,
        id: read.id,
        recorded: {
          from,
          ...(because !== undefined ? { because } : {}),
          item: read.item,
        },
      };
}

/** The texts of a question or suggestion, by field name. */
export function readPrompt(
  raw: Json,
  label: string,
  list: PromptList,
): Read<{
  readonly text: Readonly<Record<string, string>>;
  readonly blocking: boolean;
}> {
  const { fields } = PROMPTS[list];
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [`${label}: must be an object with ${fields.join(", ")}`],
    };
  }
  const canBlock = list === "questions";
  const errors: string[] = [];
  checkKeys(raw, canBlock ? [...fields, "blocking"] : fields, label, errors);
  const text: Record<string, string> = {};
  for (const field of fields) {
    text[field] = readText(raw, field, label, errors) ?? "";
  }
  if (
    canBlock &&
    raw.blocking !== undefined &&
    typeof raw.blocking !== "boolean"
  ) {
    errors.push(`${label}.blocking: must be true or false`);
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, text, blocking: raw.blocking === true };
}
