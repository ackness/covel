import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { Place, ReadableBlock } from "#kernel";
import type { Packs } from "./packs.ts";

export type RenderedView = { plugin: string; place: Place; block: ReadableBlock };

// Strips any remaining ESC, C0/C1 controls, DEL, bare CR, and BiDi override/isolate controls
// after VT removal so split or malformed escape sequences cannot spoof or hijack a terminal.
const UNSAFE_TERMINAL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MAX_DISPLAY_PACK_BYTES = 64 * 1024;
const MAX_DISPLAY_RULES = 64;

export function sanitizeTerminalText(raw: string): string {
  return stripVTControlCharacters(raw).replace(/\r\n?/g, "\n").replace(UNSAFE_TERMINAL_CHARS, "");
}

/**
 * Stateful stream sanitizer that holds back incomplete trailing ESC/CSI/OSC sequences
 * across preview chunks so split terminal injection sequences are stripped cleanly.
 */
export function createStreamSanitizer(): { push(chunk: string): string; flush(): string } {
  let carry = "";
  const isPendingEscape = (tail: string): boolean => {
    if (tail === "\x1b") return true;
    // CSI: ESC [ ... (unfinished until final byte 0x40-0x7E)
    if (tail.startsWith("\x1b[")) return !/^[\x1b]\[[0-?]*[ -/]*[@-~]/.test(tail);
    // OSC / DCS / APC / PM / SOS: ESC ] / P / _ / ^ / X ... (unfinished until BEL or ST)
    if (/^\x1b[\]P_^X]/.test(tail)) return !/(?:\x07|\x1b\\)/.test(tail);
    return false;
  };
  return {
    push(chunk: string): string {
      const combined = carry + chunk;
      carry = "";
      const lastEsc = combined.lastIndexOf("\x1b");
      if (lastEsc >= 0) {
        const tail = combined.slice(lastEsc);
        if (tail.length <= 256 && isPendingEscape(tail)) {
          carry = tail;
          return sanitizeTerminalText(combined.slice(0, lastEsc));
        }
      }
      return sanitizeTerminalText(combined);
    },
    flush(): string {
      if (!carry) return "";
      const out = sanitizeTerminalText(carry);
      carry = "";
      return out;
    },
  };
}

export function writeSanitized(text: string): void {
  process.stdout.write(sanitizeTerminalText(text));
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const safeMarker = z
  .string()
  .min(1)
  .max(4)
  .transform((s) => sanitizeTerminalText(s).replace(/\s+/g, ""))
  .refine((s) => s.length >= 1 && s.length <= 4, "Invalid marker");

export const displayStyleSchema = z.strictObject({
  density: z.enum(["compact", "normal", "expanded"]).optional(),
  border: z.enum(["none", "line", "box"]).optional(),
  numberStyle: z.enum(["dot", "bracket", "paren"]).optional(),
  currentMarker: safeMarker.optional(),
  mapStyle: z.enum(["inline", "list", "graph"]).optional(),
  showShareBar: z.boolean().optional(),
  collapseChars: z.int().min(0).max(20_000).optional(),
  hideMedia: z.boolean().optional(),
  hideSound: z.boolean().optional(),
});
export type DisplayStyle = z.infer<typeof displayStyleSchema>;

export const displayRuleSchema = z.strictObject({
  match: z.strictObject({
    plugin: z.string().min(1).max(100).optional(),
    place: z.enum(["status", "panel", "focus", "ideas", "scene"]).optional(),
    type: z.enum(["text", "card", "choices", "form", "sound"]).optional(),
    layout: z.enum(["grid", "hand", "spatial"]).optional(),
  }).optional(),
  display: displayStyleSchema,
});
export type DisplayRule = z.infer<typeof displayRuleSchema>;

export const displayPackSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  title: z.string().max(120).optional(),
  summary: z.string().max(300).optional(),
  rules: z.array(displayRuleSchema).max(MAX_DISPLAY_RULES),
});
export type DisplayPack = z.infer<typeof displayPackSchema>;

export function parseDisplayPack(raw: unknown): DisplayPack {
  return displayPackSchema.parse(raw);
}

function readDisplayJsonFile(file: string): DisplayPack {
  const st = lstatSync(file);
  if (!st.isFile()) throw new Error(`Expected regular file: ${file}`);
  if (st.size > MAX_DISPLAY_PACK_BYTES) throw new Error(`Display pack exceeds ${MAX_DISPLAY_PACK_BYTES} bytes: ${file}`);
  return parseDisplayPack(JSON.parse(readFileSync(file, "utf8")));
}

/** Discovers declarative CLI display packs (`display.json`) in packs/worlds/plugins without running any code. */
export function listDisplayPacks(packs: Packs, extraRoot?: string): { pack: DisplayPack; path: string }[] {
  const found: { pack: DisplayPack; path: string }[] = [];
  const seen = new Set<string>();
  const tryFile = (file: string) => {
    const abs = resolve(file);
    if (seen.has(abs) || !existsSync(abs)) return;
    seen.add(abs);
    try {
      found.push({ pack: readDisplayJsonFile(abs), path: abs });
    } catch {
      // Invalid display rules never break pack discovery; explicit load reports details.
    }
  };
  for (const w of packs.worlds.values()) tryFile(join(w.folder, "display.json"));
  for (const p of packs.plugins.values()) tryFile(join(p.folder, "display.json"));
  if (extraRoot && existsSync(extraRoot)) {
    try {
      for (const entry of readdirSync(extraRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) tryFile(join(extraRoot, entry.name, "display.json"));
      }
    } catch {}
  }
  return found.sort((a, b) => a.pack.id.localeCompare(b.pack.id));
}

/** Loads a declarative CLI display pack by file path, folder path, or pack id. Never throws on `--safe`. */
export function loadDisplayPack(spec: string, packs: Packs, extraRoot?: string): { pack?: DisplayPack; error?: string } {
  const direct = resolve(spec);
  const directFile = existsSync(direct) && lstatSync(direct).isDirectory() ? join(direct, "display.json") : direct;
  if (existsSync(directFile) && lstatSync(directFile).isFile()) {
    try {
      return { pack: readDisplayJsonFile(directFile) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  const hit = listDisplayPacks(packs, extraRoot).find((item) => item.pack.id === spec);
  if (hit) return { pack: hit.pack };
  return { error: `Display pack "${spec}" not found` };
}

export function resolveBlockStyle(view: { plugin?: string; place?: Place; block: ReadableBlock }, pack?: DisplayPack): DisplayStyle {
  if (!pack) return {};
  const layoutKind = view.block.type === "choices" ? view.block.layout?.kind : undefined;
  let merged: DisplayStyle = {};
  for (const rule of pack.rules) {
    const m = rule.match;
    if (m?.plugin && m.plugin !== view.plugin) continue;
    if (m?.place && m.place !== view.place) continue;
    if (m?.type && m.type !== view.block.type) continue;
    if (m?.layout && m.layout !== layoutKind) continue;
    merged = { ...merged, ...rule.display };
  }
  return merged;
}

/** Returns true when a focus plugin currently owns player interaction with choices or a form. */
export function hasActiveFocus(views: readonly RenderedView[]): boolean {
  return views.some((v) => v.place === "focus" && (v.block.type === "choices" || v.block.type === "form"));
}

/** Panel choices/forms are locked while a focus plugin owns the turn (e.g. character creation). */
export function isFocusLockedPanel(view: RenderedView, focusActive: boolean): boolean {
  return focusActive && view.place === "panel" && (view.block.type === "choices" || view.block.type === "form");
}

/**
 * Orders views cleanly for terminal display and consistent choice numbering across REPL and one-shot commands:
 * non-interactive context (`status` -> `panel` -> `scene` -> `focus` -> `ideas`) first,
 * followed by interactive `choices`/`form` blocks prioritizing `focus` -> `ideas` -> `scene` -> `panel`.
 */
export function orderViewsForTerminal(views: readonly RenderedView[]): RenderedView[] {
  const staticRank: Record<Place, number> = { status: 0, panel: 1, scene: 2, focus: 3, ideas: 4 };
  const activeRank: Record<Place, number> = { focus: 0, ideas: 1, scene: 2, panel: 3, status: 4 };
  const isInteractive = (v: RenderedView) => v.block.type === "choices" || v.block.type === "form";
  return [...views].sort((a, b) => {
    const ia = isInteractive(a) ? 1 : 0;
    const ib = isInteractive(b) ? 1 : 0;
    if (ia !== ib) return ia - ib;
    return ia ? activeRank[a.place] - activeRank[b.place] : staticRank[a.place] - staticRank[b.place];
  });
}

/** Returns ordered, currently pickable choices matching terminal numbering (excluding focus-locked panel actions). */
export function pickableChoicesForTerminal(
  views: readonly RenderedView[],
): Extract<ReadableBlock, { type: "choices" }>["options"] {
  const focusActive = hasActiveFocus(views);
  return orderViewsForTerminal(views)
    .filter((v) => !isFocusLockedPanel(v, focusActive))
    .flatMap((v) => (v.block.type === "choices" ? v.block.options : []));
}

/** Picks concise post-action views shown in human mode: all focus blocks (cards + choices/forms) or ideas. */
export function focusedActionViews(views: readonly RenderedView[]): RenderedView[] {
  const ordered = orderViewsForTerminal(views);
  const hasFocus = ordered.some((v) => v.place === "focus" && v.block.type !== "sound");
  if (hasFocus) return ordered.filter((v) => v.place === "focus" && v.block.type !== "sound");
  return ordered.filter((v) => v.place === "ideas" && v.block.type !== "sound");
}

/** Formats budget/cost/base annotations consistently for both one-shot CLI and REPL forms. */
export function formatFormBudget(block: Extract<ReadableBlock, { type: "form" }>): {
  budget: string;
  perFieldBase: boolean;
} {
  if (!block.budget) return { budget: "", perFieldBase: false };
  const numFields = block.fields.filter((f): f is Extract<typeof f, { kind: "number" }> => f.kind === "number");
  const mode = block.budget.exact ? " exact" : " max";
  if (block.budget.costs?.length) {
    const base = numFields[0] ? (numFields[0].base ?? numFields[0].min) : 0;
    const isLinear = block.budget.costs.every((c, i) => c === i);
    if (!isLinear) {
      return {
        budget: `[budget ${block.budget.total}${mode}] [costs(${base}..${base + block.budget.costs.length - 1})=${block.budget.costs.join(",")}] `,
        perFieldBase: false,
      };
    }
  }
  const bases = numFields.map((f) => f.base ?? f.min);
  const uniqueBases = [...new Set(bases)];
  if (uniqueBases.length === 1 && uniqueBases[0]! !== 0) {
    return { budget: `[budget ${block.budget.total}${mode} above base=${uniqueBases[0]}] `, perFieldBase: false };
  }
  return { budget: `[budget ${block.budget.total}${mode}] `, perFieldBase: uniqueBases.length > 1 };
}

function formatNumber(n: number, style: DisplayStyle["numberStyle"]): string {
  if (style === "bracket") return `[${n}]`;
  if (style === "paren") return `(${n})`;
  return `${n}.`;
}

function shareBar(share: number): string {
  const filled = Math.max(0, Math.min(8, Math.round(share * 8)));
  return `[${"#".repeat(filled)}${"-".repeat(8 - filled)}] ${Math.round(share * 100)}%`;
}

function formatCardBlock(
  block: Extract<ReadableBlock, { type: "card" }>,
  opts: { collapseLong?: boolean; collapseLabel?: (count: number) => string; style: DisplayStyle },
): string[] {
  const { style } = opts;
  const m = style.hideMedia ? undefined : block.media;
  const webHref = m?.kind === "web" && (m.title || m.alt) ? ` (${sanitizeTerminalText(m.src)})` : "";
  const mediaNote = m ? `[${m.kind}: ${sanitizeTerminalText(m.title ?? m.alt ?? m.src)}${webHref}]` : "";
  const rows = block.rows.map((r) => {
    const name = sanitizeTerminalText(r.name);
    const val = sanitizeTerminalText(r.value);
    const pct = r.share !== undefined ? ` ${style.showShareBar ? shareBar(r.share) : `(${Math.round(r.share * 100)}%)`}` : "";
    return val || pct ? `${name}:${val ? ` ${val}` : ""}${pct}` : name;
  });
  const title = sanitizeTerminalText(block.title);
  const text = block.text !== undefined ? sanitizeTerminalText(block.text) : undefined;
  const collapseLimit = style.collapseChars ?? (opts.collapseLong ? 280 : 0);
  if (collapseLimit > 0 && text && text.length > collapseLimit) {
    const note = opts.collapseLabel
      ? sanitizeTerminalText(opts.collapseLabel(text.length))
      : `${text.length} chars; use "covel view --json" to read full`;
    const summary = [...(mediaNote ? [mediaNote] : []), ...rows, `(${note})`];
    return [`[${title}] ${summary.join(" | ")}`];
  }
  const displayWidth = (s: string) => s.replace(/[^\x00-\x7F]/g, "xx").length;
  const multiRow =
    style.density !== "compact" &&
    (style.density === "expanded" || (block.rows.length > 1 && (displayWidth(rows.join(" | ")) > 100 || rows.some((r) => displayWidth(r) > 70 || r.includes("\n")))));
  const multiText = style.density !== "compact" && Boolean(text && (text.includes("\n") || displayWidth(text) > 120));
  let lines: string[];
  if (multiRow || multiText) {
    const header = [...(mediaNote ? [mediaNote] : []), ...(multiRow ? [] : rows)];
    lines = [`[${title}]${header.length ? ` ${header.join(" | ")}` : ""}`];
    if (text) for (const l of text.split("\n")) lines.push(l ? `  ${l}` : "");
    if (multiRow) for (const r of rows) lines.push(`  - ${r}`);
  } else {
    const parts = [...(text ? [text] : []), ...(mediaNote ? [mediaNote] : []), ...rows];
    lines = [`[${title}]${parts.length ? ` ${parts.join(" | ")}` : ""}`];
  }
  if (style.border === "line") return ["---", ...lines, "---"];
  if (style.border === "box") {
    const width = Math.min(80, Math.max(12, ...lines.map((l) => l.length)));
    const rule = `+${"-".repeat(width + 2)}+`;
    return [rule, ...lines.map((l) => `| ${l}`), rule];
  }
  return lines;
}

function formatChoicesBlock(
  block: Extract<ReadableBlock, { type: "choices" }>,
  choiceOffset: number,
  style: DisplayStyle,
): { lines: string[]; choiceCount: number } {
  const lines: string[] = [];
  const marker = style.currentMarker ?? "*";
  if (block.layout?.kind === "spatial") {
    const { nodes, edges = [] } = block.layout;
    const mapStyle = style.mapStyle ?? (style.density === "compact" ? "inline" : "list");
    if (mapStyle === "inline") {
      const items = nodes.map((n) => {
        const mark = n.current ? marker : "";
        const opt = n.option !== undefined ? ` ${formatNumber(choiceOffset + n.option + 1, "bracket")}` : "";
        return `${mark}${sanitizeTerminalText(n.label)}${opt}`;
      });
      lines.push(`[map] ${items.join(" | ")}`);
    } else {
      const adj = new Map<number, string[]>();
      for (const [a, b] of edges) {
        const la = sanitizeTerminalText(nodes[a]!.label);
        const lb = sanitizeTerminalText(nodes[b]!.label);
        (adj.get(a) ?? adj.set(a, []).get(a)!).push(lb);
        (adj.get(b) ?? adj.set(b, []).get(b)!).push(la);
      }
      lines.push("[map]");
      nodes.forEach((n, idx) => {
        const mark = n.current ? `${marker} ` : "  ";
        const opt = n.option !== undefined ? ` ${formatNumber(choiceOffset + n.option + 1, style.numberStyle ?? "bracket")}` : "";
        const links = mapStyle === "graph" && adj.get(idx)?.length ? ` -> ${adj.get(idx)!.join(", ")}` : "";
        lines.push(`  ${mark}${sanitizeTerminalText(n.label)}${opt}${links}`);
      });
    }
  }
  block.options.forEach((opt, i) => {
    const prefix = formatNumber(choiceOffset + i + 1, style.numberStyle);
    const label = sanitizeTerminalText(opt.label);
    const desc = opt.description && style.density !== "compact" ? ` - ${sanitizeTerminalText(opt.description)}` : "";
    lines.push(`${prefix} ${label}${desc}`);
  });
  return { lines, choiceCount: block.options.length };
}

function formatFormBlock(block: Extract<ReadableBlock, { type: "form" }>): string {
  const { budget, perFieldBase } = formatFormBudget(block);
  const fields = block.fields.map((f) => {
    const name = sanitizeTerminalText(f.name);
    const lbl = sanitizeTerminalText(f.label);
    const head = lbl && lbl.toLowerCase() !== name.toLowerCase() ? `${name}(${lbl})` : name;
    if (f.kind === "number") {
      const baseNote = perFieldBase || (f.base !== undefined && f.base !== f.min && !block.budget) ? `,base=${f.base ?? f.min}` : "";
      return `${head}=${f.value}[${f.min}..${f.max}${f.step > 1 ? ` step ${f.step}` : ""}${baseNote}]`;
    }
    if (f.kind === "select") {
      const optsText = f.options
        .map((o) => {
          const optLbl = sanitizeTerminalText(o.label);
          return optLbl && optLbl !== o.value ? `${o.value}(${optLbl})` : o.value;
        })
        .join("|");
      return `${head}=${f.value}{${optsText}}`;
    }
    return `${head}=${JSON.stringify(sanitizeTerminalText(f.value))}`;
  });
  const meta = [block.call, ...(block.nest ? [`nest=${block.nest}`, `json={"${block.nest}":{...}}`] : [])];
  if (Object.keys(block.input).length > 0) meta.push(`input=${JSON.stringify(block.input)}`);
  const title = block.title ? `[${sanitizeTerminalText(block.title)}] ` : "";
  return `[form] ${title}${budget}${fields.join(" ")} -> ${sanitizeTerminalText(block.submit)} (${meta.join(", ")})`;
}

export function formatBlockForTerminal(
  block: ReadableBlock,
  choiceOffset = 0,
  opts?: { collapseLong?: boolean; collapseLabel?: (count: number) => string; style?: DisplayStyle },
): { lines: string[]; choiceCount: number } {
  const style = opts?.style ?? {};
  if (block.type === "text") return { lines: [sanitizeTerminalText(block.text)], choiceCount: 0 };
  if (block.type === "sound") {
    return style.hideSound ? { lines: [], choiceCount: 0 } : { lines: [`[sound] ${sanitizeTerminalText(block.asset)}${block.loop ? " (loop)" : ""}`], choiceCount: 0 };
  }
  if (block.type === "card") return { lines: formatCardBlock(block, { collapseLong: opts?.collapseLong, collapseLabel: opts?.collapseLabel, style }), choiceCount: 0 };
  if (block.type === "choices") return formatChoicesBlock(block, choiceOffset, style);
  return { lines: [formatFormBlock(block)], choiceCount: 0 };
}

export function printTerminalViews(
  views: readonly RenderedView[],
  opts?: {
    showHeaders?: boolean;
    collapseLong?: boolean;
    collapseLabel?: (count: number) => string;
    display?: DisplayPack;
    filter?: (view: RenderedView) => boolean;
  },
): void {
  let offset = 0;
  const focusActive = hasActiveFocus(views);
  for (const v of orderViewsForTerminal(views)) {
    if (isFocusLockedPanel(v, focusActive)) continue;
    const choiceCount = v.block.type === "choices" ? v.block.options.length : 0;
    if (opts?.filter && !opts.filter(v)) {
      offset += choiceCount;
      continue;
    }
    let style: DisplayStyle = {};
    try {
      style = resolveBlockStyle(v, opts?.display);
    } catch {
      style = {};
    }
    const collapseLong = Boolean(opts?.collapseLong && (v.place === "panel" || v.place === "status"));
    let formatted: { lines: string[]; choiceCount: number };
    try {
      formatted = formatBlockForTerminal(v.block, offset, { collapseLong, collapseLabel: opts?.collapseLabel, style });
    } catch {
      formatted = formatBlockForTerminal(v.block, offset, { collapseLong, collapseLabel: opts?.collapseLabel });
    }
    offset += formatted.choiceCount;
    if (!formatted.lines.length) continue;
    if (opts?.showHeaders) writeSanitized(`[${v.place}:${v.plugin}]\n${formatted.lines.join("\n")}\n\n`);
    else writeSanitized(`\n${formatted.lines.join("\n")}\n`);
  }
}
