/**
 * Tolerant parser for <choices>...</choices> at the end of a host story.
 * Handles missing end tags, bullets and numbering, and leaves no markup in
 * the story text.
 */

export interface ParsedStory {
  readonly story: string;
  readonly choices: readonly string[];
}

const CHOICES_BLOCK = /<\s*choices\s*>([\s\S]*?)(?:<\s*\/\s*choices\s*>|$)/gi;
const STRAY_TAGS = /<\s*\/?\s*choices\s*>/gi;
const LEADING_DECORATION = /^(?:[-*•–—]\s+|\(?\d+[.):、]\s*)/;

function parseChoiceLines(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line.trim().replace(LEADING_DECORATION, "").trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/** What can be shown of a story still being written: it stops where a choices tag is, or may be, coming. */
export function storySoFar(raw: string): string {
  for (const tag of raw.matchAll(/<\s*\/?\s*([a-z]*)/gi)) {
    const word = tag[1]!.toLowerCase();
    const unfinished = tag.index + tag[0].length === raw.length;
    if (word === "choices" || (unfinished && "choices".startsWith(word)))
      return raw.slice(0, tag.index).trim();
  }
  return raw.trim();
}

export function parseChoices(raw: string): ParsedStory {
  let choices: string[] = [];
  const withoutBlocks = raw.replace(CHOICES_BLOCK, (_, body: string) => {
    const parsed = parseChoiceLines(body);
    if (parsed.length > 0) choices = parsed;
    return "";
  });
  const story = withoutBlocks.replace(STRAY_TAGS, "").trim();
  return { story, choices };
}
