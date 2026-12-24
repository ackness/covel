import type { Json } from "#kernel";
import type { Proposal } from "#contracts/propose";
import type { Start, ViewBlock } from "../messages.ts";

/** Draw the same entries both clients will send, including nested fields and lists. */
export function proposalCards(add: Proposal["add"], plugins: Start["plugins"], language: string) {
  const words = new Intl.ListFormat(language);
  return Object.entries(add).flatMap(([id, lists]) => {
    const plugin = plugins.find((p) => p.id === id);
    return Object.entries(lists).flatMap(([list, entries]) => {
      function rows(value: Json, name = ""): { name: string; value: string }[] {
        if (value === false || (Array.isArray(value) && !value.length)) return [];
        if (Array.isArray(value) && value.every((v) => typeof v === "string")) value = words.format(value);
        if (!value || typeof value !== "object") return [{ name, value: value === true ? "\u2713" : String(value) }];
        return Object.entries(value).flatMap(([key, item]) => {
          const label = plugin?.labels[`settings.${list}.${key}`] ?? key;
          return key === "id" ? [] : rows(item, name ? `${name} / ${label}` : label);
        });
      }
      return entries.map((entry) => ({ type: "card" as const, title: plugin?.title ?? id, rows: rows(entry) }));
    });
  });
}

export type Inline = string | { type: "br" } | { type: "strong" | "em"; text: string };
export type ProseBlock = { type: "p"; children: Inline[] } | { type: "quote"; paragraphs: Inline[][] } | { type: "hr" };

const INLINE = /\n|\*\*([^\s*](?:[^\n]*?[^\s*])?)\*\*|(?<!\*)\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g;
const OPEN = /(\*{1,2})([^\s*][^*]*?)\*?$/;

export function parseInline(text: string, streaming = false): Inline[] {
  const nodes: Inline[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) nodes.push(text.slice(at, m.index));
    nodes.push(m[0] === "\n" ? { type: "br" } : { type: m[1] !== undefined ? "strong" : "em", text: (m[1] ?? m[2])! });
    at = m.index + m[0].length;
  }
  let tail = text.slice(at);
  if (streaming && tail) {
    const open = OPEN.exec(tail);
    if (open) {
      if (open.index > 0) nodes.push(tail.slice(0, open.index));
      nodes.push({ type: open[1] === "**" ? "strong" : "em", text: open[2]! });
      return nodes;
    }
    tail = tail.replace(/\*{1,2}$/, "");
  }
  if (tail) nodes.push(tail);
  return nodes;
}

/** Splits story text into paragraphs, blockquotes and rules, with safe inline emphasis. */
export function parseProse(text: string, streaming = false): ProseBlock[] {
  const clean = text.replace(/\r\n?/g, "\n");
  const raw: ({ type: "hr" } | { type: "p" | "quote"; lines: string[] })[] = [];
  for (const line of clean.split("\n")) {
    if (/^\s*$/.test(line)) raw.push({ type: "p", lines: [] });
    else if (/^\s*-{3,}\s*$/.test(line)) raw.push({ type: "hr" });
    else {
      const q = /^\s*> ?(.*)$/.exec(line);
      const type = q ? "quote" : "p";
      const last = raw.at(-1);
      if (last?.type === type) last.lines.push(q ? q[1]! : line);
      else raw.push({ type, lines: [q ? q[1]! : line] });
    }
  }
  const kept = raw.filter((b) => b.type === "hr" || b.lines.length > 0);
  const tailLive = streaming && !/\n\s*\n\s*$/.test(clean);
  return kept.map((b, i): ProseBlock => {
    const live = tailLive && i === kept.length - 1;
    if (b.type === "hr") return { type: "hr" };
    const body = b.lines.join("\n");
    if (b.type === "p") return { type: "p", children: parseInline(body, live) };
    const parts = body.split(/\n\s*\n/).filter((p) => p.trim());
    return { type: "quote", paragraphs: parts.length ? parts.map((p, j) => parseInline(p, live && j === parts.length - 1)) : [[]] };
  });
}

/** Orders single row-only cards (bars first, then lists) to the top; groups multi-card plugins. */
export function groupPanel(items: ViewBlock[]): ViewBlock[][] {
  const rank = (list: ViewBlock[]) => {
    const b = list.length === 1 ? list[0]!.block : undefined;
    if (b?.type !== "card" || b.rows.length === 0 || b.text !== undefined || b.image !== undefined) return 2;
    return b.rows.some((r) => r.share !== undefined) ? 0 : 1;
  };
  return [...Map.groupBy(items, (item) => item.plugin).values()].sort((a, b) => rank(a) - rank(b));
}

/** Picks the world for the start page: current selection, else the world played last, else the first. */
export function initialWorld(info: Pick<Start, "worlds" | "games">, selected?: string) {
  const byId = (id?: string | null) => info.worlds.find((w) => w.id === id);
  return byId(selected) ?? info.games.map((g) => byId(g.world)).find(Boolean) ?? info.worlds[0];
}
