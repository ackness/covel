import type { Json } from "#kernel";
import type { Proposal } from "#contracts/propose";
import type { Start } from "../messages.ts";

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

/** Picks the world for the start page: current selection, else the world played last, else the first. */
export function initialWorld(info: Pick<Start, "worlds" | "games">, selected?: string) {
  const byId = (id?: string | null) => info.worlds.find((w) => w.id === id);
  return byId(selected) ?? info.games.map((g) => byId(g.world)).find(Boolean) ?? info.worlds[0];
}

function baseLanguage(code: string): string {
  return code.trim().toLowerCase().split(/[-_]/)[0] ?? "";
}

/** True when a world already has a title in `uiLanguage` (exact or base-language match), or when languages are unknown. */
export function worldHasLanguage(worldLanguages: readonly string[] | undefined, uiLanguage: string): boolean {
  if (!worldLanguages?.length) return true;
  const target = uiLanguage.trim().toLowerCase();
  const targetBase = baseLanguage(target);
  if (!targetBase) return true;
  return worldLanguages.some((code) => {
    const norm = code.trim().toLowerCase();
    return norm === target || baseLanguage(norm) === targetBase;
  });
}

/** Picks the default translation target: UI language if missing from the world, else first missing available language. */
export function defaultTranslateTarget(
  worldLanguages: readonly string[] | undefined,
  uiLanguage: string,
  available: readonly string[],
): string {
  const baseLang = available.includes(uiLanguage) ? uiLanguage : baseLanguage(uiLanguage);
  if (!worldHasLanguage(worldLanguages, baseLang) && available.includes(baseLang)) return baseLang;
  return available.find((code) => !worldHasLanguage(worldLanguages, code))
    ?? available.find((code) => code !== baseLang)
    ?? "zh";
}
