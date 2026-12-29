import { createReadStream, statSync } from "node:fs";
import { basename, extname, join, posix } from "node:path";
import { canonicalLanguage, fail, translate, type Values } from "#kernel";
import { clipText } from "#contracts/agent";
import { slugifyWorld, type WorldPackData } from "../plugins/world-author/index.ts";
import { readBodyBuffer, safeDecode } from "./host-io.ts";
import { readTexts } from "./texts.ts";
import { assertRealPacksDir, ensureSlug, pickFreeSlug, saveWorldPackData } from "./world-author.ts";
import { normalizeArchivePath, parseZip, ZIP_LIMITS } from "./zip.ts";

type Options = { language?: string; maxChapters?: number };
type Section = { title: string; text: string; opening?: boolean };
type Source = { title?: string; author?: string; language?: string; summary?: string; sections: Section[] };
const tooLarge = () => fail("pack_too_large", "Book exceeds 20 MiB");
const utf8 = new TextDecoder("utf-8", { fatal: true });
function decode(bytes: Buffer) {
  try { return utf8.decode(bytes).replace(/\r\n?/g, "\n"); }
  catch { throw fail("invalid_input", "Expected a UTF-8 book"); }
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function unescapeXml(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#[xX][\da-fA-F]+);/g, (_, key: string) => {
    if (entities[key]) return entities[key];
    const n = Number(key.slice(1).replace(/^x/i, "0x"));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "\ufffd";
  });
}

// Read only tags, quoted attributes and literal text. Never resolve a DTD or external entity.
function* xml(source: string) {
  const tokens = /<!--[\s\S]*?-->|<!DOCTYPE\b[^>\[]*\[[\s\S]*?\]\s*>|<!\[CDATA\[([\s\S]*?)\]\]>|<(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/y;
  while (tokens.lastIndex < source.length) {
    const match = tokens.exec(source);
    if (!match) throw fail("invalid_input", "Malformed EPUB markup");
    const raw = match[0], attrs: Record<string, string> = Object.create(null);
    if (!raw.startsWith("<") || match[1] !== undefined) {
      yield { tag: "", attrs, text: match[1] ?? unescapeXml(raw) };
      continue;
    }
    const name = /^<(\/?)(?:[\w-]+:)?([\w-]+)/.exec(raw);
    if (!name) continue;
    const tag = name[1] + name[2]!.toLowerCase();
    // Raw script and style bodies can contain literal angle brackets.
    if (tag === "script" || tag === "style") {
      if (raw.endsWith("/>")) continue;
      const end = new RegExp(`</(?:[\\w-]+:)?${tag}\\s*>`, "ig");
      end.lastIndex = tokens.lastIndex;
      if (!end.test(source)) throw fail("invalid_input", "Unclosed EPUB element");
      tokens.lastIndex = end.lastIndex;
      continue;
    }
    for (const [, key, value] of raw.matchAll(/\s([\w:-]+)\s*=\s*("[^"]*"|'[^']*')/g))
      attrs[key!.toLowerCase()] = unescapeXml(value!.slice(1, -1));
    yield { tag, attrs, text: "" };
    if (raw.endsWith("/>")) yield { tag: "/" + tag, attrs, text: "" };
  }
}

function relativeFile(base: string, href = "") {
  const path = safeDecode(href.trim().split(/[?#]/, 1)[0]!);
  if (!path || /^(?:\/|~|[a-z][\w+.-]*:)|[\\\x00-\x1f]/i.test(path)) throw fail("invalid_input", "Invalid EPUB file reference");
  return normalizeArchivePath(posix.join(posix.dirname(base), path)).path;
}

const isToc = (attrs: Record<string, string>) => attrs["epub:type"]?.split(/\s+/).includes("toc");
function hasToc(source: string) {
  for (const { tag, attrs } of xml(source)) if (tag === "nav" && isToc(attrs)) return true;
  return false;
}

function readLabels(source: string, base: string, ncx: boolean, labels: Map<string, string>) {
  const tocOnly = !ncx && hasToc(source);
  // NCX pairs a navLabel with a following content element. XHTML puts the URL on the link itself.
  const scope = ncx ? "navpoint" : "nav", link = ncx ? "navlabel" : "a", target = ncx ? "content" : "/a";
  let inMap = !ncx, depth = 0, label = "", href = "", capture = false;
  for (const { tag, text, attrs } of xml(source)) {
    if (ncx && (tag === "navmap" || tag === "/navmap")) inMap = tag === "navmap";
    if (!inMap) continue;
    if (tag === scope && (depth || !tocOnly || isToc(attrs))) {
      depth++;
      label = "";
    }
    if (tag === "/" + scope) depth = Math.max(0, depth - 1);
    if (!depth) continue;
    if (tag === link) {
      capture = true;
      label = "";
      href = attrs.href?.trim() ?? "";
    }
    if (capture) label += text;
    if (tag === "/" + link) capture = false;
    if (tag !== target) continue;
    if (ncx) href = attrs.src?.trim() ?? "";
    label = label.trim();
    if (!label || !href || /^[#\/]|^[a-z][\w+.-]*:/i.test(href)) continue;
    const path = relativeFile(base, href);
    if (labels.size < ZIP_LIMITS.maxEntries && !labels.has(path)) labels.set(path, label);
  }
}

function readChapter(source: string, label?: string): Section | undefined {
  let capture = "", heading = "", title = "", text = "", head = false, nav = 0, link = false, prose = false;
  for (const { tag, text: part, attrs } of xml(source)) {
    if (tag === "nav") nav++;
    if (tag === "/nav") nav = Math.max(0, nav - 1);
    if (nav) continue;
    if (tag === "body" && /\b(?:cover|toc)\b/.test(attrs["epub:type"] ?? "")) return;
    if (tag === "head" || tag === "/head") head = tag === "head";
    if (tag === "a" || tag === "/a") link = tag === "a" && !!attrs.href;
    if (tag === "title" || (!heading && /^h[1-3]$/.test(tag))) capture = tag;
    if (capture && tag === "/" + capture) { capture = ""; continue; }
    if (capture === "title") title += part;
    else if (capture) heading += part;
    else if (!head) {
      if (!link && part.trim()) prose = true;
      text += /^\/?(p|br|div|li|section|h[1-6])$/.test(tag) ? " " : part;
    }
  }
  if (prose) return { title: heading.trim() || label || title.trim(), text: text.trim() };
}

function epub(bytes: Buffer, max: number): Source {
  const files = new Map(parseZip(bytes, { stripRoot: false }).files.map(({ path, data }) => [path, data]));
  function read(path: string) {
    const file = files.get(path);
    if (!file) throw fail("invalid_input", `Missing EPUB file: ${path}`);
    return decode(file);
  }
  let opf = "";
  for (const { tag, attrs } of xml(read("META-INF/container.xml"))) {
    if (tag === "rootfile") { opf = relativeFile("", attrs["full-path"]); break; }
  }
  if (!opf) throw fail("invalid_input", "Missing EPUB rootfile");
  const book: Source = { sections: [] }, labels = new Map<string, string>();
  const manifest = new Map<string, string>(), spine = new Set<string>(), indexes = new Map<string, boolean>();
  let field = "", value = "", group = "";
  for (const { tag, attrs, text } of xml(read(opf))) {
    if (tag === "metadata" || tag === "manifest" || tag === "spine") group = tag;
    if (tag === "/" + group) group = "";
    if (group === "metadata" && /^(title|creator|language|description)$/.test(tag)) { field = tag; value = ""; }
    if (field) value += text;
    if (field && tag === "/" + field) {
      const clean = value.replace(/<[^<>]*>/g, " ").trim();
      if (field === "title") book.title ||= clean;
      if (field === "creator") book.author ||= clean;
      if (field === "language") book.language ||= clean;
      if (field === "description") book.summary ||= clean;
      field = "";
    }
    if (group === "spine" && tag === "itemref" && attrs.idref && attrs.linear !== "no") {
      spine.add(attrs.idref);
      if (spine.size > ZIP_LIMITS.maxEntries) throw fail("pack_too_large", "Too many EPUB spine items");
    }
    if (group !== "manifest" || tag !== "item" || !attrs.id || !attrs.href) continue;
    const path = relativeFile(opf, attrs.href);
    manifest.set(attrs.id, path);
    const ncx = attrs["media-type"] === "application/x-dtbncx+xml";
    if (ncx || attrs.properties?.split(/\s+/).includes("nav")) indexes.set(path, ncx);
    if (manifest.size > ZIP_LIMITS.maxEntries) throw fail("pack_too_large", "Too many EPUB manifest entries");
  }
  for (const [path, ncx] of indexes) readLabels(read(path), path, ncx, labels);
  const seen = new Set(indexes.keys());
  for (const id of spine) {
    const path = manifest.get(id);
    if (!path) throw fail("invalid_input", "Unknown EPUB spine item");
    if (seen.has(path) || /^(cover|toc|nav|contents)$/i.test(id) || /(?:^|\/)(?:cover|toc|nav|contents)\.\w+$/i.test(path)) continue;
    seen.add(path);
    const section = readChapter(read(path), labels.get(path));
    if (section) book.sections.push(section);
    if (book.sections.length === max) break;
  }
  return book;
}

const chineseHeading = /^\u7b2c\s*[\d\uff10-\uff19\u3007\u96f6\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07\u5eff\u5345]+\s*[\u7ae0\u56de\u8282\u5377\u90e8\u7bc7]/;
const chapterNumber = /^(?:\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)$/i;
const romanNumber = /^m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/i;

function isHeading(line: string) {
  if (chineseHeading.test(line) || /^(?:prologue|epilogue)(?:\s*[:\u2014-]\s*\S.*)?$/i.test(line)) return true;
  const [, num = "", rest = ""] = /^(?:chapter|part|act|book)\s+(\w+)(.*)$/i.exec(line) ?? [];
  return !!num && (chapterNumber.test(num) || (romanNumber.test(num) && /^(?:\s*$|\s*[:.\u2013\u2014-])/.test(rest)));
}

function prose(source: string, markdown: boolean, max: number): Source {
  const book: Source = { sections: [] };
  if (markdown && source.startsWith("---\n")) {
    const end = /^---[ \t]*$/m.exec(source.slice(4));
    if (end) {
      for (const [, field, raw] of source.slice(4, 4 + end.index).matchAll(/^(title|author|language|lang|summary):[ \t]*(.*)$/gm)) {
        const value = raw!.trim().replace(/^(["'])(.*)\1$/, "$2");
        if (field === "lang" || field === "language") book.language = value;
        if (field === "title" || field === "author" || field === "summary") book[field] = value;
      }
      source = source.slice(4 + end.index + end[0].length);
    }
  }
  let start = 0, title = "", fence = "";
  function add(end: number, opening = false) {
    const text = source.slice(start, end).trim();
    if (text) book.sections.push({ title, text, opening });
  }
  for (const line of source.matchAll(/[^\n]+/g)) {
    const s = line[0].trim();
    if (markdown) {
      const marker = /^(`{3,}|~{3,})/.exec(s)?.[0];
      if (fence) {
        if (marker?.startsWith(fence) && marker === s) fence = "";
        continue;
      }
      if (marker) { fence = marker; continue; }
      if (!/^#{1,2}\s+\S/.test(s)) continue;
    } else if (s.length > 200 || !isHeading(s)) continue;
    add(line.index, start === 0);
    if (book.sections.length === max) return book;
    start = line.index + line[0].length;
    title = markdown ? s.replace(/^#+\s+/, "").slice(0, 200).replace(/\s+#+$/, "") : s;
  }
  if (start) {
    add(source.length);
    return book;
  }
  while (start < source.length && book.sections.length < max) {
    let end = Math.min(start + 3500, source.length);
    if (end < source.length) {
      const chunk = source.slice(start, end);
      const paragraph = chunk.lastIndexOf("\n\n");
      const boundary = paragraph > 0 ? paragraph : chunk.lastIndexOf("\n");
      if (boundary > 0) end = start + boundary + 1;
      else if (/[\ud800-\udbff]/.test(source[end - 1]!)) end--;
    }
    add(end);
    start = end;
  }
  return book;
}

const texts = readTexts(join(import.meta.dirname, "texts"));
const compact = (s: string, max: number) => clipText(s.replace(/\s+/g, " ").trim(), max).toWellFormed();

export function parseBook(bytes: Buffer, filename: string, opts: Options = {}) {
  if (bytes.length > ZIP_LIMITS.maxArchiveBytes) throw tooLarge();
  const max = opts.maxChapters ?? 24, ext = extname(filename);
  if (!Number.isInteger(max) || max < 1 || max > 60) throw fail("invalid_input", "Expected 1 to 60 chapters");
  if (!/^\.(epub|txt|md|markdown)$/i.test(ext)) throw fail("invalid_input", "Expected an EPUB, TXT or Markdown file");
  const source = ext.toLowerCase() === ".epub" ? epub(bytes, max) : prose(decode(bytes), !/^\.txt$/i.test(ext), max);
  if (!source.sections.length) throw fail("invalid_input", "Book contains no readable chapters");
  const sample = source.sections.slice(0, 3).map((s) => s.text.slice(0, 1500)).join("").replace(/\s/g, "");
  const guess = (sample.match(/\p{Script=Han}/gu)?.length ?? 0) > sample.length * 0.2 ? "zh" : "en";
  const language = canonicalLanguage(opts.language ?? (source.language || guess));
  const title = compact(source.title || basename(filename, ext), 160) || "Book";
  const chapters = source.sections.map(({ title, text, opening }, i) => {
    const fallback = opening ? "cli.book.opening" : "cli.book.chapter";
    const name = compact(title, 160) || translate(texts, language, fallback, { n: i + 1 })!;
    const excerpt = compact(text, 1200);
    return { id: `ch-${i + 1}`, title: name, excerpt, summary: compact(excerpt, 320) };
  });
  const summary = compact(source.summary || translate(texts, language, "cli.book.pitch", { title, chapter: chapters[0]!.title })!, 320);
  return { title, author: compact(source.author ?? "", 160), language, summary, chapters };
}

function world(book: ReturnType<typeof parseBook>, withTransmigrate?: boolean): WorldPackData {
  const { title, author, summary, chapters, language } = book, first = chapters[0]!;
  const t = (key: string, values?: Values) => translate(texts, language, key, values)!;
  const files: Record<string, string> = {};
  function file(name: string, content: unknown) {
    const path = `${name}.${language}.${typeof content === "string" ? "md" : "json"}`;
    files[path] = (typeof content === "string" ? content : JSON.stringify(content, null, 2)) + "\n";
    return { file: { [language]: path } };
  }
  const main = "official.narrator", companion = "covel.book-transmigrate";
  const plugins = [main, "official.agent", "official.bookkeeper", "official.lore", "official.plot", "official.scene",
    "official.time", "official.watch", "official.journal", "official.guide"];
  const prompt = t("cli.book.world", { title, author, summary, chapter: first.title, opening: compact(first.excerpt, 560) });
  const segmenter = new Intl.Segmenter(language, { granularity: "word" });
  const entries = chapters.map(({ id, title, excerpt }) => {
    const keys = new Set<string>();
    for (const { segment, isWordLike, index } of segmenter.segment(title + " " + excerpt.slice(0, 320))) {
      if (!isWordLike || segment.length > 32 || chineseHeading.test(segment) || /^(chapter|part|act|book|prologue|epilogue)$/i.test(segment)) continue;
      if (segment.length >= (index < title.length ? 4 : 7) || /\p{Script=Han}{2}/u.test(segment)) keys.add(segment);
      if (keys.size === 4) break;
    }
    return { id, name: title, keys: keys.size ? [...keys] : [id], text: excerpt, category: "legend" };
  });
  const points = chapters.slice(0, 6).map(({ id, title, summary }, i) => ({
    id, stage: title, when: t("cli.book.turn", { chapter: title, context: compact(summary, 140) }), after: i ? [chapters[i - 1]!.id] : [],
  }));
  const settings: WorldPackData["manifest"]["settings"] = {
    [main]: { world: file("world", prompt), openings: [{ id: first.id, text: t("cli.book.open", { title, chapter: first.title, opening: first.summary }) }] },
    "official.lore": { entries: file("lore", entries) },
    "official.plot": { points: file("plot", points) },
    "official.scene": { places: file("scene-places", [{ id: "opening", name: first.title }]), start: { place: "opening" } },
    "official.time": { clock: file("time", { day: 1, start: 0 }) },
  };
  if (withTransmigrate) {
    plugins.push(companion);
    settings[companion] = { bookTitle: title, chapters: chapters.map(({ id, title, summary }) => ({ id, title, summary })) };
  }
  return { manifest: { title: { [language]: title }, summary: { [language]: summary }, main, plugins, settings }, files };
}

export async function importBookWorld(opts: Options & { file: string; packsDir: string; gamesFile?: string; slug?: string; withTransmigrate?: boolean }) {
  const stat = statSync(opts.file);
  if (!stat.isFile()) throw fail("invalid_input", "Expected a regular book file");
  if (stat.size > ZIP_LIMITS.maxArchiveBytes) throw tooLarge();
  const bytes = await readBodyBuffer(createReadStream(opts.file), ZIP_LIMITS.maxArchiveBytes, { onLimit: tooLarge });
  const book = parseBook(bytes!, opts.file, opts);
  const root = assertRealPacksDir(opts.packsDir, true);
  const slug = opts.slug === undefined ? pickFreeSlug(root, slugifyWorld(book.title, "book")) : ensureSlug(opts.slug);
  const saved = await saveWorldPackData(root, slug, world(book, opts.withTransmigrate), { mode: "create", gamesFile: opts.gamesFile });
  return { ...saved, language: book.language, chapters: book.chapters.length };
}
