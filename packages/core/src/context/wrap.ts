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

/** Neutralises XML-like tags so untrusted text cannot close wrapper blocks. */
export const neutralizeTags = (text: string): string =>
  text.replace(/<(\s*\/|[a-zA-Z][\w:-]*)/g, "&lt;$1");

export function wrapPackageBlock(
  packageId: string,
  body: string,
  opts: { isWorld?: boolean; name?: string } = {},
): string {
  const head = [
    opts.isWorld ? "[world]" : "",
    opts.name ? neutralizeTags(opts.name) : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<package id="${packageId}">\n${head ? `${head}\n` : ""}${body}\n</package>`;
}

/** Wraps a package block while fitting within `maxChars`, keeping `</package>` intact. */
export function fitPackageBlock(
  packageId: string,
  body: string,
  opts: { isWorld?: boolean; name?: string },
  maxChars: number,
): string {
  const full = wrapPackageBlock(packageId, body, opts);
  if (full.length <= maxChars) return full;
  const overhead = full.length - body.length;
  const trimmed = truncateText(body, Math.max(0, maxChars - overhead));
  return wrapPackageBlock(packageId, trimmed, opts);
}

export const wrapStoryBlock = (turn: number, text: string): string =>
  `<story turn="${turn}">\n${neutralizeTags(text)}\n</story>`;

export function truncateText(
  text: string,
  maxChars: number,
  notice = "... (more omitted; use look to find it)",
): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, Math.max(0, maxChars - notice.length - 1)).trimEnd()}\n${notice}`;
}

export function joinWithinBudget(
  lines: readonly string[],
  maxChars: number,
  omitted: (n: number) => string = (n) =>
    `... (${n} more omitted; use look to find them)`,
): string {
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const rem = lines.length - i;
    const extra = line.length + (kept.length > 0 ? 1 : 0);
    if (used + extra + (rem > 1 ? 64 : 0) > maxChars) {
      return kept.length === 0
        ? truncateText(line, maxChars, omitted(rem))
        : [...kept, omitted(rem)].join("\n");
    }
    kept.push(line);
    used += extra;
  }
  return kept.join("\n");
}

export const section = (
  heading: string,
  lines: readonly string[],
  maxChars: number,
  omitted?: (n: number) => string,
): string | undefined =>
  lines.length > 0
    ? `${heading}\n${joinWithinBudget(lines, maxChars, omitted)}`
    : undefined;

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

export function formatStateValues(
  st: StateItem,
  draft: Draft,
  chars: readonly CharacterItem[],
): string {
  if (st.each !== "character") return formatValue(draft.getWhole(st));
  if (chars.length === 0) return `default ${formatValue(st.initial)}`;
  return chars
    .map(
      (c) =>
        `${neutralizeTags(c.name)} (${c.ref}): ${formatValue(draft.getWhole(st, c.ref))}`,
    )
    .join(", ");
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
