/** Safe wrapping of untrusted text, budget truncation, and shared formatters. */
import type { SearchDoc } from "../search.js";
import { cmpRef, type Draft } from "../state/index.js";
import type {
  CharacterItem,
  Item,
  Json,
  Library,
  StateItem,
  TriggerItem,
  ValueSpec,
} from "../types.js";
import { sameJson } from "../values.js";

/** Room for the values of all states: agents can only keep what they see. */
export const STATES_BUDGET = 12_000;
const DEFAULT_OMIT_NOTICE = "... (more omitted; use look to find it)";

/** Neutralises XML-like tags so untrusted text cannot close wrapper blocks. */
export const neutralizeTags = (text: string): string =>
  text.replace(/<(\s*\/|[a-zA-Z][\w:-]*)/g, "&lt;$1");

/** Single-line neutralized name capped for headings (default 100 chars). */
export function capName(name: string, max = 100): string {
  const clean = neutralizeTags(name).replace(/\s+/g, " ").trim();
  return clean.length <= max
    ? clean
    : `${clean.slice(0, max - 3).trimEnd()}...`;
}

export interface PackageBlockOpts {
  readonly isWorld?: boolean;
  readonly name?: string;
  readonly showId?: boolean;
}

export function wrapPackageBlock(
  packageId: string,
  body: string,
  opts: PackageBlockOpts = {},
): string {
  const label = opts.name
    ? opts.showId
      ? `${capName(opts.name)} (${packageId})`
      : capName(opts.name)
    : "";
  const head = [opts.isWorld ? "[world]" : "", label].filter(Boolean).join(" ");
  return `<package id="${packageId}">\n${head ? `${head}\n` : ""}${body}\n</package>`;
}

function fitWrapped(
  body: string,
  wrap: (inner: string) => string,
  maxChars: number,
  notice = DEFAULT_OMIT_NOTICE,
): string {
  const full = wrap(body);
  if (full.length <= maxChars) return full;
  const bodyBudget = maxChars - (full.length - body.length);
  if (bodyBudget <= 0) return notice.slice(0, Math.max(0, maxChars));
  const trimmed =
    bodyBudget < notice.length
      ? notice.slice(0, bodyBudget)
      : truncateText(body, bodyBudget, notice);
  return wrap(trimmed);
}

/** Cuts body before wrapping so `<package>...</package>` is never broken and fits `maxChars`. */
export const fitPackageBlock = (
  packageId: string,
  body: string,
  opts: PackageBlockOpts,
  maxChars: number,
  notice = DEFAULT_OMIT_NOTICE,
): string =>
  fitWrapped(
    body,
    (inner) => wrapPackageBlock(packageId, inner, opts),
    maxChars,
    notice,
  );

/** Shares `totalBudget` fairly across blocks from short to long, preserving order. */
export function fitFairShare<T>(
  items: readonly T[],
  fullLength: (item: T) => number,
  render: (item: T, maxChars: number) => string,
  totalBudget: number,
): string[] {
  if (items.length === 0) return [];
  const lengths = items.map(fullLength);
  let remaining = Math.max(0, totalBudget - (items.length - 1) * 2);
  let left = items.length;
  const order = items
    .map((_, i) => i)
    .sort((a, b) => lengths[a]! - lengths[b]! || a - b);
  const fitted: string[] = Array.from({ length: items.length }, () => "");

  for (const idx of order) {
    const share = Math.floor(Math.max(0, remaining) / left);
    const text = render(items[idx]!, share);
    fitted[idx] = text;
    remaining -= text.length;
    left--;
  }
  return fitted;
}

/** Shares `totalBudget` fairly across package blocks from short to long, preserving order. */
export const fitPackageBlocks = (
  entries: readonly {
    readonly id: string;
    readonly body: string;
    readonly opts: PackageBlockOpts;
  }[],
  totalBudget: number,
): string[] =>
  fitFairShare(
    entries,
    (e) => wrapPackageBlock(e.id, e.body, e.opts).length,
    (e, share) => fitPackageBlock(e.id, e.body, e.opts, share),
    totalBudget,
  );

/** Cuts story body before wrapping so `<story>...</story>` is never broken and fits `maxChars`. */
export const fitStoryBlock = (
  turn: number,
  text: string,
  maxChars: number,
  notice = DEFAULT_OMIT_NOTICE,
): string =>
  fitWrapped(
    neutralizeTags(text),
    (inner) => `<story turn="${turn}">\n${inner}\n</story>`,
    maxChars,
    notice,
  );

export function truncateText(
  text: string,
  maxChars: number,
  notice = DEFAULT_OMIT_NOTICE,
): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, Math.max(0, maxChars - notice.length - 1)).trimEnd()}\n${notice}`;
}

function packLines(
  lines: readonly string[],
  maxChars: number,
  omitted: (n: number) => string = (n) =>
    `... (${n} more omitted; use look to find them)`,
): { readonly text: string; readonly count: number } {
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const rem = lines.length - i;
    const extra = line.length + (kept.length > 0 ? 1 : 0);
    if (used + extra + (rem > 1 ? 64 : 0) > maxChars) {
      return {
        text:
          kept.length === 0
            ? truncateText(line, maxChars, omitted(rem))
            : [...kept, omitted(rem)].join("\n"),
        count: kept.length,
      };
    }
    kept.push(line);
    used += extra;
  }
  return { text: kept.join("\n"), count: kept.length };
}

export const section = (
  heading: string,
  lines: readonly string[],
  maxChars: number,
  omitted?: (n: number) => string,
): string | undefined => countedSection(heading, lines, maxChars, omitted).text;

/** A section and how many of its lines are in it. */
export function countedSection(
  heading: string,
  lines: readonly string[],
  maxChars: number,
  omitted?: (n: number) => string,
): { readonly text?: string; readonly count: number } {
  if (lines.length === 0) return { count: 0 };
  const { text, count } = packLines(lines, maxChars, omitted);
  return { text: `${heading}\n${text}`, count };
}

/** Renders sentence triggers within `maxChars`, returning only the triggers shown in full. */
export function renderTriggerSection(
  heading: string,
  triggers: readonly TriggerItem[],
  maxChars: number,
  omitted?: (n: number) => string,
): { readonly text?: string; readonly watched: readonly TriggerItem[] } {
  const { text, count } = countedSection(
    heading,
    triggers.map((t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`),
    maxChars,
    omitted,
  );
  return { text, watched: triggers.slice(0, count) };
}

export function formatSpecSummary(spec: ValueSpec): string {
  if (spec.kind === "number")
    return spec.min !== undefined || spec.max !== undefined
      ? `number ${spec.min ?? "-inf"}..${spec.max ?? "inf"}`
      : "number";
  if (spec.kind === "text")
    return spec.options
      ? `text (${spec.options.map(neutralizeTags).join(" | ")})`
      : "text";
  if (spec.kind === "list")
    return spec.max !== undefined ? `list (max ${spec.max})` : "list";
  if (spec.kind === "record")
    return spec.fields
      ? `record { ${Object.keys(spec.fields).join(", ")} }`
      : "record";
  return "flag";
}

export const formatValue = (value: Json): string =>
  neutralizeTags(JSON.stringify(value));

/** A state of every character names only those who no longer have its first value. */
export function formatStateValues(
  st: StateItem,
  draft: Draft,
  chars: readonly CharacterItem[],
): string {
  if (st.each !== "character") return formatValue(draft.read(st));
  const changed = chars.filter(
    (c) => !sameJson(draft.read(st, c.ref), st.initial),
  );
  return [
    ...changed.map(
      (c) =>
        `${capName(c.name)} (${c.ref}): ${formatValue(draft.read(st, c.ref))}`,
    ),
    `everyone${changed.length > 0 ? " else" : ""}: ${formatValue(st.initial)}`,
  ].join(", ");
}

export const itemSearchDoc = (item: Item): SearchDoc => ({
  ref: item.ref,
  title: item.name,
  text: [
    item.text,
    item.type === "state" ? item.rule : undefined,
    item.type === "playbook" ? item.summary : undefined,
  ]
    .filter(Boolean)
    .join("\n"),
  keys: item.keys,
});

export const watchableSentenceTriggers = (
  library: Library,
  draft: Draft,
  secret: boolean,
): TriggerItem[] =>
  [...library.items.values()]
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" &&
        i.secret === secret &&
        typeof i.when === "string" &&
        !(i.once && draft.triggerStatus(i.ref).firedEver),
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));
