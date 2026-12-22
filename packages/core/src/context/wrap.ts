/**
 * Safe wrapping of untrusted package and story text, plus character-budget
 * truncation with notices telling the host that `look` can find omitted material.
 */
import type { Json, ValueSpec } from "../types.js";

/** Neutralises XML-like tags in untrusted text so it cannot close wrapper blocks. */
export function neutralizeTags(text: string): string {
  return text.replace(/<(\s*\/|[a-zA-Z][\w:-]*)/g, "&lt;$1");
}

export function wrapPackageBlock(
  packageId: string,
  body: string,
  options: { readonly isWorld?: boolean; readonly name?: string } = {},
): string {
  const headerParts: string[] = [];
  if (options.isWorld) headerParts.push("[world]");
  if (options.name) headerParts.push(neutralizeTags(options.name));
  const header = headerParts.length > 0 ? `${headerParts.join(" ")}\n` : "";
  return `<package id="${packageId}">\n${header}${body}\n</package>`;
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
  const keep = Math.max(0, maxChars - notice.length - 1);
  return `${text.slice(0, keep).trimEnd()}\n${notice}`;
}

export function joinWithinBudget(
  lines: readonly string[],
  maxChars: number,
  omittedNotice: (omitted: number) => string = (n) =>
    `... (${n} more omitted; use look to find them)`,
): string {
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const extra = kept.length > 0 ? line.length + 1 : line.length;
    const remaining = lines.length - i;
    // Reserve space for the omission notice if more entries follow.
    const reserve = remaining > 1 ? 64 : 0;
    if (used + extra + reserve > maxChars) {
      if (kept.length === 0) {
        return truncateText(line, maxChars, omittedNotice(remaining));
      }
      kept.push(omittedNotice(remaining));
      return kept.join("\n");
    }
    kept.push(line);
    used += extra;
  }
  return kept.join("\n");
}

export function formatSpecSummary(spec: ValueSpec): string {
  switch (spec.kind) {
    case "number": {
      const bounds =
        spec.min !== undefined || spec.max !== undefined
          ? ` ${spec.min ?? "-inf"}..${spec.max ?? "inf"}`
          : "";
      return `number${bounds}`;
    }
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

export function formatValue(value: Json): string {
  return neutralizeTags(JSON.stringify(value));
}
