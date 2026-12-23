/**
 * Splits an idea.md document into 1-based numbered paragraphs: blank lines,
 * Markdown headings, and list items each start their own paragraph.
 */

export interface IdeaParagraph {
  /** 1-based paragraph number shown to the model and author. */
  readonly index: number;
  /** Exact trimmed text of the paragraph (LF line endings). */
  readonly text: string;
  /** True for Markdown headings; excluded from unused-paragraph warnings. */
  readonly heading: boolean;
}

const ATX_HEADING = /^[ \t]{0,3}#{1,6}(?:[ \t]|$)/;
const SETEXT_UNDERLINE = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/;
const HORIZONTAL_RULE = /^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/;
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;
// Half-width `1.` / `1)` require whitespace so decimals like "1.5 km" stay prose.
const LIST_ITEM =
  /^[ \t]*(?:[-*+][ \t]+|•[ \t]*|\d+[.)][ \t]+|[\d０-９]+[、．][ \t]*|（[\d０-９]+）[ \t]*)/;

/** The number of each paragraph by its text; a repeated one keeps its first number. */
export function paragraphNumbers(idea: string): ReadonlyMap<string, number> {
  return new Map(
    splitIdea(idea)
      .reverse()
      .map((p) => [p.text, p.index]),
  );
}

export function splitIdea(raw: string): IdeaParagraph[] {
  const clean = (raw.startsWith("\uFEFF") ? raw.slice(1) : raw).replace(
    /\r\n?/g,
    "\n",
  );
  const lines = clean.split("\n");
  const out: IdeaParagraph[] = [];

  let buf: string[] = [];
  let inList = false;

  const push = (text: string, heading: boolean) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    out.push({ index: out.length + 1, text: trimmed, heading });
  };

  const flush = () => {
    if (buf.length > 0) {
      push(buf.join("\n"), false);
      buf = [];
      inList = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      flush();
      continue;
    }

    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      flush();
      const marker = fence[1]!;
      const closeRe = new RegExp(
        `^[ \\t]{0,3}${marker[0]}{${marker.length},}[ \\t]*$`,
      );
      const block = [line.trimEnd()];
      for (i++; i < lines.length; i++) {
        const inner = lines[i]!;
        block.push(inner.trimEnd());
        if (closeRe.test(inner)) break;
      }
      push(block.join("\n"), false);
      continue;
    }

    if (ATX_HEADING.test(line)) {
      flush();
      push(trimmed, true);
      continue;
    }

    // Setext underline right after a single non-list line turns that line into a heading.
    if (SETEXT_UNDERLINE.test(line) && buf.length === 1 && !inList) {
      const headingText = buf[0]!;
      buf = [];
      push(headingText, true);
      continue;
    }

    if (HORIZONTAL_RULE.test(line)) {
      flush();
      continue;
    }

    if (LIST_ITEM.test(line)) {
      flush();
      buf = [trimmed];
      inList = true;
      continue;
    }

    buf.push(trimmed);
  }

  flush();
  return out;
}
