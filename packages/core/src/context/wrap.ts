/** Safe wrapping of untrusted text, budget truncation, and shared prompt formatters. */
import type { SearchDoc } from "../deps.js";
import type { Draft } from "../state/index.js";
import type {
  CharacterItem,
  Item,
  Json,
  StateItem,
  TriggerItem,
  ValueSpec,
} from "../types.js";

/** Neutralises XML-like tags in untrusted text so it cannot close wrapper blocks. */
export function neutralizeTags(text: string): string {
  return text.replace(/<(\s*\/|[a-zA-Z][\w:-]*)/g, "&lt;$1");
}

export function wrapPackageBlock(
  packageId: string,
  body: string,
  options: { readonly isWorld?: boolean; readonly name?: string } = {},
): string {
  const head = [
    options.isWorld ? "[world]" : "",
    options.name ? neutralizeTags(options.name) : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<package id="${packageId}">\n${head ? `${head}\n` : ""}${body}\n</package>`;
}

export function wrapStoryBlock(turn: number, text: string): string {
  return `<story turn="${turn}">\n${neutralizeTags(text)}\n</story>`;
}

export function truncateText(
  text: string,
  maxChars: number,
  notice = "... (more omitted; use look to find it)",
): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - notice.length - 1)).trimEnd()}\n${notice}`;
}

export function joinWithinBudget(
  lines: readonly string[],
  maxChars: number,
  omittedNotice: (n: number) => string = (n) =>
    `... (${n} more omitted; use look to find them)`,
): string {
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const extra = kept.length > 0 ? line.length + 1 : line.length;
    const rem = lines.length - i;
    if (used + extra + (rem > 1 ? 64 : 0) > maxChars) {
      if (kept.length === 0)
        return truncateText(line, maxChars, omittedNotice(rem));
      return [...kept, omittedNotice(rem)].join("\n");
    }
    kept.push(line);
    used += extra;
  }
  return kept.join("\n");
}

export function formatSpecSummary(spec: ValueSpec): string {
  switch (spec.kind) {
    case "number":
      return spec.min !== undefined || spec.max !== undefined
        ? `number ${spec.min ?? "-inf"}..${spec.max ?? "inf"}`
        : "number";
    case "text":
      return spec.options
        ? `text (${spec.options.map(neutralizeTags).join(" | ")})`
        : "text";
    case "flag":
      return "flag";
    case "list":
      return spec.max !== undefined ? `list (max ${spec.max})` : "list";
    case "record":
      return spec.fields
        ? `record { ${Object.keys(spec.fields).join(", ")} }`
        : "record";
  }
}

export const formatValue = (value: Json): string =>
  neutralizeTags(JSON.stringify(value));

export function formatStateValues(
  state: StateItem,
  draft: Draft,
  chars: readonly CharacterItem[],
): string {
  if (state.each !== "character") return formatValue(draft.getWhole(state));
  if (chars.length === 0) return `default ${formatValue(state.initial)}`;
  return chars
    .map(
      (c) =>
        `${neutralizeTags(c.name)} (${c.ref}): ${formatValue(draft.getWhole(state, c.ref))}`,
    )
    .join(", ");
}

export function itemSearchDoc(item: Item): SearchDoc {
  const text = [
    item.text,
    item.type === "state" ? item.rule : undefined,
    item.type === "playbook" ? item.summary : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  return { ref: item.ref, title: item.name, text, keys: item.keys };
}

export function watchableSentenceTriggers(
  draft: Draft,
  secret: boolean,
): TriggerItem[] {
  return draft
    .allItems()
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" &&
        i.secret === secret &&
        typeof i.when === "string" &&
        !(i.once && draft.triggerStatus(i.ref).firedEver),
    )
    .sort((a, b) => a.ref.localeCompare(b.ref));
}
