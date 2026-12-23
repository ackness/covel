/** YAML, JSON and frontmatter parsing, with the line of every field. */
import {
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseAllDocuments,
  parseDocument,
  visit,
  type Node,
  type Pair,
  type YAMLMap,
} from "yaml";
import type { Report } from "./report.js";

const stripBom = (s: string) => (s.startsWith("\uFEFF") ? s.slice(1) : s);
const firstLine = (s: string) => s.split("\n", 1)[0]!.trim();

export interface ParsedDoc {
  /** Not yet checked: aliases can build circular values, numbers can be infinite. */
  readonly value: unknown;
  readonly line: number;
  readonly fields: Readonly<Record<string, number>>;
}

/** One entry per document; undefined stands for one that is broken. */
export function parseDocs(
  text: string,
  format: "yaml" | "json",
  report: Report,
  offset = 0,
  onDrop?: (rawText: string) => void,
): readonly (ParsedDoc | undefined)[] {
  const clean = stripBom(text);
  const lc = new LineCounter();
  if (format === "json") {
    // Strict JSON check first: YAML's json schema accepts trailing commas.
    try {
      JSON.parse(clean);
    } catch (err) {
      const probe = parseDocument(clean, { lineCounter: lc, schema: "json" });
      const msg =
        err instanceof Error ? firstLine(err.message) : "invalid JSON";
      const pos = /position (\d+)/i.exec(msg);
      const line =
        probe.errors[0]?.linePos?.[0]?.line ??
        (pos ? clean.slice(0, Number(pos[1])).split("\n").length : 1);
      report(msg, { line });
      onDrop?.(clean);
      return [];
    }
  }
  const out: (ParsedDoc | undefined)[] = [];
  // Each document stands for itself: one that is broken costs only itself.
  for (const doc of parseAllDocuments(clean, {
    lineCounter: lc,
    // Checked below, where aliases count as well.
    uniqueKeys: false,
  })) {
    if (doc.contents === null && !doc.errors.length) continue;
    const docText = clean.slice(doc.range[0], doc.range[2]);
    let bad = doc.errors.length > 0;
    for (const err of doc.errors)
      report(firstLine(err.message), {
        line: (err.linePos?.[0]?.line ?? 1) + offset,
      });
    // The same for the entries of "items": a mistake inside costs one of them.
    const items = isMap(doc.contents) ? doc.contents.get("items") : undefined;
    const badEntries = new Set<unknown>();
    const check = (node: Node, path: readonly unknown[]) => {
      const fail = (message: string, at: Node | Pair) => {
        report(message, { line: nodeLine(at, lc, offset) });
        // path: document, its mapping, the pair "items", the list, the entry
        if (path[3] === items && isSeq(items)) badEntries.add(path[4] ?? node);
        else bad = true;
      };
      // Tags such as !!omap make something other than plain data.
      if (node.tag) fail(`the YAML tag ${node.tag} is not supported`, node);
      if (!isMap(node)) return;
      const seen = new Set<string>();
      for (const pair of node.items) {
        // An alias as a key could replace another field unseen.
        if (!isScalar(pair.key) || pair.key.value === null) {
          fail("a field name must be plain text", pair);
          continue;
        }
        const name = String(pair.key.value);
        // Would otherwise be a field of that name, with nothing merged.
        if (name === "<<") fail("YAML merging with << is not supported", pair);
        if (seen.has(name)) fail(`"${name}" is written twice`, pair);
        seen.add(name);
      }
    };
    visit(doc, { Value: (_, node, path) => check(node, path) });
    if (bad) {
      onDrop?.(docText);
      out.push(undefined);
      continue;
    }
    if (isSeq(items)) {
      // With the file's defaults around the list, which apply to every entry.
      const [listStart = 0, , listEnd = 0] = items.range ?? [];
      const around =
        clean.slice(doc.range[0], listStart) +
        clean.slice(listEnd, doc.range[2]);
      for (const entry of badEntries) {
        const [start = 0, , end = 0] = (entry as Node).range ?? [];
        onDrop?.(`${around}\n${clean.slice(start, end)}`);
      }
      items.items = items.items.filter((entry) => !badEntries.has(entry));
    }
    const line = nodeLine(doc.contents, lc, offset);
    try {
      out.push({
        value: doc.toJS({ maxAliasCount: 100 }),
        line,
        fields: isMap(doc.contents)
          ? collectLines(doc.contents, lc, offset)
          : {},
      });
    } catch (err) {
      report(err instanceof Error ? firstLine(err.message) : "invalid YAML", {
        line,
      });
      onDrop?.(docText);
      out.push(undefined);
    }
  }
  return out;
}

const countNewlines = (text: string): number => {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
};

export function splitFrontmatter(raw: string, report: Report) {
  const text = stripBom(raw);
  const open = /^---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!open) return { lineOffset: 0, bodyLine: 1, body: text };
  const after = text.slice(open[0].length);
  const empty = /^---[ \t]*(?:\r?\n|$)/.exec(after);
  if (empty) {
    const consumed = open[0].length + empty[0].length;
    return {
      frontmatter: "",
      lineOffset: 1,
      bodyLine: countNewlines(text.slice(0, consumed)) + 1,
      body: after.slice(empty[0].length),
    };
  }
  const close = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(after);
  if (!close)
    return report('unclosed frontmatter (missing closing "---")', { line: 1 });
  const consumed = open[0].length + close.index + close[0].length;
  return {
    frontmatter: after.slice(0, close.index),
    lineOffset: 1,
    bodyLine: countNewlines(text.slice(0, consumed)) + 1,
    body: after.slice(close.index + close[0].length),
  };
}

const nodeLine = (
  node: Node | Pair | null | undefined,
  lc: LineCounter,
  offset = 0,
) => {
  const pos = !node
    ? undefined
    : isPair(node)
      ? (node.key as Node | null)?.range?.[0]
      : node.range?.[0];
  return pos === undefined ? 1 + offset : lc.linePos(pos).line + offset;
};

function collectLines(
  map: YAMLMap,
  lc: LineCounter,
  offset: number,
): Record<string, number> {
  const out: [string, number][] = [];
  const walk = (m: YAMLMap, prefix: string, depth: number) => {
    if (depth > 8) return;
    for (const pair of m.items) {
      if (!isScalar(pair.key)) continue;
      const path = prefix
        ? `${prefix}.${String(pair.key.value)}`
        : String(pair.key.value);
      out.push([path, nodeLine(pair, lc, offset)]);
      if (isMap(pair.value)) walk(pair.value, path, depth + 1);
      else if (isSeq(pair.value))
        pair.value.items.forEach((child, i) => {
          out.push([
            `${path}[${i}]`,
            nodeLine(child as Node | null, lc, offset),
          ]);
          if (isMap(child)) walk(child, `${path}[${i}]`, depth + 1);
        });
    }
  };
  walk(map, "", 0);
  return Object.fromEntries(out);
}
