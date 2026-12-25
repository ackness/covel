export type Heading = { level: number; text: string; id: string };

export type RenderOptions = {
  resolveHref: (href: string) => string;
};

export type RenderedDoc = {
  title: string;
  html: string;
  headings: Heading[];
  anchors: Set<string>;
};

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** GitHub-compatible heading slug that preserves letters/digits in any script. */
export function slugify(text: string, seen: Map<string, number>): string {
  const plain = text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_~]/g, "")
    .trim()
    .toLowerCase();
  const base = plain
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function renderInline(raw: string, resolveHref: (href: string) => string): string {
  const tokens: string[] = [];
  const hold = (html: string) => {
    const idx = tokens.push(html) - 1;
    return `\u0000${idx}\u0000`;
  };

  // Protect inline code spans first so markers inside code stay literal.
  let text = raw.replace(/`([^`\n]+)`/g, (_, code: string) => hold(`<code>${escapeHtml(code)}</code>`));

  // Images before links.
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt: string, src: string) =>
    hold(`<img src="${escapeHtml(resolveHref(src))}" alt="${escapeHtml(alt)}" loading="lazy" />`),
  );

  // Links (labels may contain inline code tokens or emphasis).
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, href: string) => {
    const resolved = resolveHref(href);
    const external = /^https?:\/\//.test(resolved);
    const attrs = external ? ' target="_blank" rel="noopener noreferrer"' : "";
    const inner = formatText(label).replace(/\u0000(\d+)\u0000/g, (__, i: string) => tokens[Number(i)]!);
    return hold(`<a href="${escapeHtml(resolved)}"${attrs}>${inner}</a>`);
  });

  text = formatText(text);
  return text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => tokens[Number(i)]!);
}

function formatText(raw: string): string {
  let escaped = escapeHtml(raw);
  escaped = escaped.replace(/\*\*([^\s*](?:[^\n]*?[^\s*])?)\*\*/g, "<strong>$1</strong>");
  escaped = escaped.replace(/(?<!\*)\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g, "<em>$1</em>");
  return escaped;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "`") inCode = !inCode;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i++;
    } else if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

const TABLE_SEP = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^```([\w+-]*)\s*$/;
const UL = /^[-*]\s+(.*)$/;
const OL = /^\d+\.\s+(.*)$/;
const HR = /^\s*-{3,}\s*$/;

export function renderMarkdown(source: string, options: RenderOptions): RenderedDoc {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  const headings: Heading[] = [];
  const anchors = new Set<string>();
  const slugCounts = new Map<string, number>();
  let title = "";
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const lang = fence[1] ?? "";
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        body.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
      out.push(`<pre><code${cls}>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const rawText = heading[2]!;
      const id = slugify(rawText, slugCounts);
      anchors.add(id);
      const plainText = rawText.replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
      if (level === 1 && !title) title = plainText;
      if (level >= 2 && level <= 3) headings.push({ level, text: plainText, id });
      out.push(`<h${level} id="${escapeHtml(id)}">${renderInline(rawText, options.resolveHref)}<a class="anchor" href="#${escapeHtml(id)}" aria-hidden="true">#</a></h${level}>`);
      i++;
      continue;
    }

    if (HR.test(line)) {
      out.push("<hr />");
      i++;
      continue;
    }

    if (line.trimStart().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trimStart().startsWith(">")) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i++;
      }
      const inner = quoteLines
        .join("\n")
        .split(/\n\s*\n/)
        .map((para) => `<p>${renderInline(para.replace(/\n/g, " "), options.resolveHref)}</p>`)
        .join("");
      out.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!.trim())) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      const thead = `<thead><tr>${headers.map((cell) => `<th>${renderInline(cell, options.resolveHref)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${renderInline(cell, options.resolveHref)}</td>`).join("")}</tr>`).join("")}</tbody>`;
      out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    if (UL.test(line) || OL.test(line)) {
      const ordered = OL.test(line);
      const matcher = ordered ? OL : UL;
      const items: string[] = [];
      while (i < lines.length) {
        const match = matcher.exec(lines[i]!);
        if (!match) break;
        items.push(`<li>${renderInline(match[1]!, options.resolveHref)}</li>`);
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !FENCE.test(lines[i]!) &&
      !HEADING.test(lines[i]!) &&
      !HR.test(lines[i]!) &&
      !lines[i]!.trimStart().startsWith(">") &&
      !UL.test(lines[i]!) &&
      !OL.test(lines[i]!) &&
      !(lines[i]!.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!.trim()))
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    out.push(`<p>${renderInline(paraLines.join(" "), options.resolveHref)}</p>`);
  }

  return { title: title || "Covel V3", html: out.join("\n"), headings, anchors };
}
