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
const LEADING_DECORATION =
  /^(?:[-*•–—]\s+|\(?\d+[.):、]\s*)/;

function parseChoiceLines(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line.trim().replace(LEADING_DECORATION, "").trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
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
