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

export function parseDocs(
  text: string,
  format: "yaml" | "json",
  report: Report,
  offset = 0,
): readonly ParsedDoc[] {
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
      return [];
    }
  }
  const out: ParsedDoc[] = [];
  // Each document stands for itself: one that is broken costs only itself.
  for (const doc of parseAllDocuments(clean, {
    lineCounter: lc,
    // Checked below, where aliases count as well.
    uniqueKeys: false,
  })) {
    let bad = false;
    const fail = (message: string, line: number) => {
      bad = true;
      report(message, { line: line + offset });
    };
    for (const err of doc.errors)
      fail(firstLine(err.message), err.linePos?.[0]?.line ?? 1);
    visit(doc, {
      Map(_, map) {
        const seen = new Set<string>();
        for (const pair of map.items) {
          const line = nodeLine(pair, lc);
          // An alias as a key could replace another field unseen.
          if (!isScalar(pair.key)) {
            fail("a field name must be plain text", line);
            continue;
          }
          const name = String(pair.key.value);
          if (seen.has(name)) fail(`"${name}" is written twice`, line);
          seen.add(name);
        }
      },
    });
    if (bad || doc.contents === null) continue;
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
    }
  }
  return out;
}

export function splitFrontmatter(raw: string, report: Report) {
  const text = stripBom(raw);
  const open = /^---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!open) return { lineOffset: 0, body: text };
  const after = text.slice(open[0].length);
  const empty = /^---[ \t]*(?:\r?\n|$)/.exec(after);
  if (empty)
    return {
      frontmatter: "",
      lineOffset: 1,
      body: after.slice(empty[0].length),
    };
  const close = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(after);
  return close
    ? {
        frontmatter: after.slice(0, close.index),
        lineOffset: 1,
        body: after.slice(close.index + close[0].length),
      }
    : report('unclosed frontmatter (missing closing "---")', { line: 1 });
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
