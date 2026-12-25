import type { ReadableBlock } from "#kernel";
import type { ShownStep } from "../messages.ts";

const cleanLine = (raw: string): string => raw.replace(/\r?\n+/g, " ").trim();

function formatBlock(block: ReadableBlock, story: boolean): string | null {
  if (block.type === "text") {
    const text = block.text.trim();
    if (!text) return null;
    if (story) return text;
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return lines.length > 0 ? lines.map((line) => `- ${line}`).join("\n") : null;
  }
  if (block.type === "card") {
    const parts: string[] = [];
    const heading = cleanLine(block.title);
    if (heading) parts.push(`### ${heading}`);
    const body = block.text?.trim();
    if (body) parts.push(body);
    const rows = block.rows
      .map((row) => {
        const name = cleanLine(row.name);
        const value = cleanLine(row.value);
        if (!name && !value) return "";
        return name ? `- **${name}**: ${value}` : `- ${value}`;
      })
      .filter(Boolean);
    if (rows.length > 0) parts.push(rows.join("\n"));
    return parts.length > 0 ? parts.join("\n\n") : null;
  }
  return null;
}

/** Formats visible story steps into clean, secret-free, HTML-free Markdown prose. */
export function formatStoryMarkdown(title: string, steps: readonly ShownStep[]): string {
  const heading = `# ${cleanLine(title) || "Story"}`;
  const sections: string[] = [];
  for (const step of steps) {
    const parts: string[] = [];
    const said = step.said?.trim();
    if (said) {
      parts.push(said.split(/\r?\n/).map((line) => `> ${line}`).join("\n"));
    }
    for (const item of step.shows) {
      const rendered = formatBlock(item.block, item.story);
      if (rendered) parts.push(rendered);
    }
    if (parts.length > 0) sections.push(parts.join("\n\n"));
  }
  return sections.length > 0 ? `${heading}\n\n${sections.join("\n\n---\n\n")}\n` : `${heading}\n`;
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);

/** Produces a filesystem-safe .md filename from a story title or fallback game ID. */
export function markdownFilename(title: string, fallbackId?: string): string {
  return `${slugify(title) || slugify(fallbackId ?? "") || "story"}.md`;
}
