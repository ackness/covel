/**
 * YAML and Markdown frontmatter parsing with exact 1-based line tracking and
 * safe conversion to plain Json (never mutating prototypes or throwing).
 */
import {
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseAllDocuments,
  parseDocument,
  type Document,
  type Node,
  type Pair,
  type YAMLMap,
} from "yaml";
import type { Json } from "../types.js";
import { toJson } from "../values.js";

const MAX_NODES = 50_000;
const MAX_DEPTH = 32;

/** Maps dotted field paths (e.g. "when", "fields.hp") to 1-based file lines. */
export type LineMap = ReadonlyMap<string, number>;

export interface ParsedRecord {
  readonly data: Readonly<Record<string, Json>>;
  readonly line: number;
  readonly lines: LineMap;
}

export interface SyntaxErrorInfo {
  readonly message: string;
  readonly line: number;
}

export type ParseDocsResult =
  | {
      readonly ok: true;
      readonly docs: readonly {
        readonly doc: Document;
        readonly lineCounter: LineCounter;
      }[];
    }
  | { readonly ok: false; readonly errors: readonly SyntaxErrorInfo[] };

const FIELD_LINES = new WeakMap<object, LineMap>();

export function rememberLines(target: object, lines: LineMap): void {
  FIELD_LINES.set(target, lines);
}

export function storedLines(target: object): LineMap | undefined {
  return FIELD_LINES.get(target);
}

/** Looks up the most specific 1-based line number for a field path in a LineMap. */
export function lookupLine(
  lines: LineMap | undefined,
  field?: string,
): number | undefined {
  if (!lines || field === undefined) return undefined;
  let cur = field;
  while (cur.length > 0) {
    const exact = lines.get(cur);
    if (exact !== undefined) return exact;
    const cut = Math.max(cur.lastIndexOf("."), cur.lastIndexOf("["));
    if (cut <= 0) break;
    cur = cur.slice(0, cut);
  }
  return undefined;
}

/** Looks up the most specific 1-based line number for a field path on a tracked object. */
export function fieldLine(
  target: object | undefined,
  field?: string,
  fallback?: number,
): number | undefined {
  const lines = target ? FIELD_LINES.get(target) : undefined;
  return lookupLine(lines, field) ?? fallback;
}

export function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function parseYamlDocuments(
  text: string,
  lineOffset = 0,
): ParseDocsResult {
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(stripBom(text), {
    lineCounter,
    uniqueKeys: true,
  });
  const errors: SyntaxErrorInfo[] = [];
  for (const doc of docs) {
    for (const err of doc.errors) {
      errors.push({
        message: firstLine(err.message),
        line: (err.linePos?.[0]?.line ?? 1) + lineOffset,
      });
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, docs: docs.map((doc) => ({ doc, lineCounter })) };
}

export function parseJsonDocument(text: string): ParseDocsResult {
  const clean = stripBom(text);
  // Strict JSON check first: YAML's json schema accepts trailing commas.
  try {
    JSON.parse(clean);
  } catch (err) {
    const lineCounter = new LineCounter();
    const doc = parseDocument(clean, { lineCounter, schema: "json" });
    const line =
      doc.errors[0]?.linePos?.[0]?.line ?? lineFromJsonError(clean, err);
    const message =
      err instanceof Error ? firstLine(err.message) : "invalid JSON";
    return { ok: false, errors: [{ message, line }] };
  }

  const lineCounter = new LineCounter();
  const doc = parseDocument(clean, {
    lineCounter,
    schema: "json",
    uniqueKeys: true,
  });
  if (doc.errors.length > 0) {
    return {
      ok: false,
      errors: doc.errors.map((err) => ({
        message: firstLine(err.message),
        line: err.linePos?.[0]?.line ?? 1,
      })),
    };
  }
  return { ok: true, docs: [{ doc, lineCounter }] };
}

export type FrontmatterResult =
  | {
      readonly ok: true;
      readonly frontmatter?: string;
      readonly lineOffset: number;
      readonly body: string;
    }
  | { readonly ok: false; readonly error: SyntaxErrorInfo };

/** Splits optional leading YAML frontmatter (`---`) from a Markdown body. */
export function splitFrontmatter(raw: string): FrontmatterResult {
  const text = stripBom(raw);
  const open = /^---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!open) return { ok: true, lineOffset: 0, body: text };

  const afterOpen = text.slice(open[0].length);
  const immediateClose = /^---[ \t]*(?:\r?\n|$)/.exec(afterOpen);
  if (immediateClose) {
    return {
      ok: true,
      frontmatter: "",
      lineOffset: 1,
      body: afterOpen.slice(immediateClose[0].length),
    };
  }

  const close = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(afterOpen);
  if (!close) {
    return {
      ok: false,
      error: {
        message: 'unclosed frontmatter (missing closing "---")',
        line: 1,
      },
    };
  }
  return {
    ok: true,
    frontmatter: afterOpen.slice(0, close.index),
    lineOffset: 1,
    body: afterOpen.slice(close.index + close[0].length),
  };
}

export function nodeLine(
  node: Node | Pair | null | undefined,
  lineCounter: LineCounter,
  lineOffset = 0,
): number {
  if (!node) return 1 + lineOffset;
  const offset = isPair(node)
    ? (node.key as Node | null)?.range?.[0]
    : node.range?.[0];
  return offset === undefined
    ? 1 + lineOffset
    : lineCounter.linePos(offset).line + lineOffset;
}

export type NodeJsonResult =
  | { readonly ok: true; readonly value: Json }
  | { readonly ok: false; readonly error: SyntaxErrorInfo };

/** Converts a YAML AST node to plain Json through toJson without throwing. */
export function nodeToJson(
  node: Node | null | undefined,
  doc: Document,
  lineCounter: LineCounter,
  lineOffset = 0,
): NodeJsonResult {
  const raw = convertNode(node, doc, lineCounter, lineOffset, 0, {
    count: 0,
    active: new Set<Node>(),
  });
  if (!raw.ok) return raw;
  const checked = toJson(raw.value);
  return checked.ok
    ? { ok: true, value: checked.value }
    : {
        ok: false,
        error: {
          message: checked.reason,
          line: nodeLine(node, lineCounter, lineOffset),
        },
      };
}

function convertNode(
  node: Node | null | undefined,
  doc: Document,
  lineCounter: LineCounter,
  lineOffset: number,
  depth: number,
  state: { count: number; active: Set<Node> },
): NodeJsonResult {
  if (node === null || node === undefined) return { ok: true, value: null };
  const fail = (message: string, at: Node | Pair = node): NodeJsonResult => ({
    ok: false,
    error: { message, line: nodeLine(at, lineCounter, lineOffset) },
  });

  state.count += 1;
  if (state.count > MAX_NODES) return fail("YAML structure is too large");
  if (depth > MAX_DEPTH)
    return fail(`YAML nested deeper than ${MAX_DEPTH} levels`);

  if (isAlias(node)) {
    const target = node.resolve(doc);
    if (!target) return fail(`unresolved YAML alias "*${node.source}"`);
    if (state.active.has(target))
      return fail(`cyclic YAML alias "*${node.source}"`);
    state.active.add(target);
    const resolved = convertNode(
      target,
      doc,
      lineCounter,
      lineOffset,
      depth + 1,
      state,
    );
    state.active.delete(target);
    return resolved;
  }

  if (isScalar(node)) {
    const v = node.value;
    if (v === null || v === undefined) return { ok: true, value: null };
    if (typeof v === "boolean" || typeof v === "string")
      return { ok: true, value: v };
    if (typeof v === "number")
      return Number.isFinite(v)
        ? { ok: true, value: v }
        : fail("non-finite numbers are not allowed");
    return fail("unsupported YAML value type");
  }

  if (isSeq(node)) {
    const items: Json[] = [];
    for (const child of node.items) {
      const res = convertNode(
        child as Node | null,
        doc,
        lineCounter,
        lineOffset,
        depth + 1,
        state,
      );
      if (!res.ok) return res;
      items.push(res.value);
    }
    return { ok: true, value: items };
  }

  if (isMap(node)) {
    const entries: [string, Json][] = [];
    for (const pair of node.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string")
        return fail("mapping keys must be text", pair);
      const res = convertNode(
        pair.value as Node | null,
        doc,
        lineCounter,
        lineOffset,
        depth + 1,
        state,
      );
      if (!res.ok) return res;
      entries.push([pair.key.value, res.value]);
    }
    return { ok: true, value: Object.fromEntries(entries) };
  }

  return fail("unsupported YAML node");
}

/** Collects 1-based line numbers for every mapping key path inside a YAMLMap. */
export function mapLineNumbers(
  map: YAMLMap,
  lineCounter: LineCounter,
  lineOffset = 0,
): Map<string, number> {
  const lines = new Map<string, number>();
  collectMapLines(map, "", lineCounter, lineOffset, lines, 0);
  return lines;
}

function collectMapLines(
  map: YAMLMap,
  prefix: string,
  lineCounter: LineCounter,
  lineOffset: number,
  out: Map<string, number>,
  depth: number,
): void {
  if (depth > 8) return;
  for (const pair of map.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
    const path = prefix ? `${prefix}.${pair.key.value}` : pair.key.value;
    out.set(path, nodeLine(pair, lineCounter, lineOffset));
    if (isMap(pair.value)) {
      collectMapLines(
        pair.value,
        path,
        lineCounter,
        lineOffset,
        out,
        depth + 1,
      );
    } else if (isSeq(pair.value)) {
      pair.value.items.forEach((child, idx) => {
        const entryPath = `${path}[${idx}]`;
        out.set(
          entryPath,
          nodeLine(child as Node | null, lineCounter, lineOffset),
        );
        if (isMap(child))
          collectMapLines(
            child,
            entryPath,
            lineCounter,
            lineOffset,
            out,
            depth + 1,
          );
      });
    }
  }
}

export function extractRecord(
  map: YAMLMap,
  doc: Document,
  lineCounter: LineCounter,
  lineOffset = 0,
):
  | { readonly ok: true; readonly record: ParsedRecord }
  | { readonly ok: false; readonly error: SyntaxErrorInfo } {
  const converted = nodeToJson(map, doc, lineCounter, lineOffset);
  if (!converted.ok) return converted;
  return {
    ok: true,
    record: {
      data: converted.value as Readonly<Record<string, Json>>,
      line: nodeLine(map, lineCounter, lineOffset),
      lines: mapLineNumbers(map, lineCounter, lineOffset),
    },
  };
}

function firstLine(message: string): string {
  const idx = message.indexOf("\n");
  return (idx < 0 ? message : message.slice(0, idx)).trim();
}

function lineFromJsonError(text: string, err: unknown): number {
  if (!(err instanceof Error)) return 1;
  const match = /line (\d+)/i.exec(err.message);
  if (match) return Number(match[1]);
  const pos = /position (\d+)/i.exec(err.message);
  if (!pos) return 1;
  const offset = Math.min(Number(pos[1]), text.length);
  let line = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}
