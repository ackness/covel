/** Reads a single package's files into a LoadedPackage without ever throwing. */
import { isPackageId } from "../refs.js";
import {
  SESSION,
  type Item,
  type Json,
  type LoadedPackage,
  type PackageFiles,
  type PackageInfo,
  type Problem,
  type Source,
} from "../types.js";
import { isRecord } from "../values.js";
import { nearest } from "./near.js";
import { readItem } from "./read-item.js";
import {
  createReporter,
  lineAt,
  reader,
  reportAt,
  type Report,
} from "./report.js";
import { parseDocs, splitFrontmatter, type ParsedDoc } from "./yaml.js";

const IGNORED_DIRS = new Set(["code", "assets", "locales"]);
const IGNORED_ROOT = new Set(["readme.md", "setup.md"]);

export function loadPackage(files: PackageFiles): LoadedPackage {
  const paths = [...files.keys()].sort((a, b) => (a < b ? -1 : 1));
  const hasCode = paths.some((p) => {
    const s = p.split("/");
    return s[0] === "code" && s.length > 1 && !s.some((x) => x.startsWith("."));
  });
  const problems: Problem[] = [];

  const manifestText = files.get("package.yaml");
  if (manifestText === undefined) {
    reportAt(
      problems,
      { source: { file: "package.yaml" } },
      "package.yaml is missing",
    );
    return { items: [], hasCode, problems };
  }
  const manifest = readManifest(manifestText, problems);
  if (!manifest) return { items: [], hasCode, problems };

  const { info, inlineItems, doc } = manifest;
  const items: Item[] = [];
  const seen = new Map<string, Source | undefined>();
  const add = (item: Item) => {
    if (seen.has(item.id)) {
      const first = seen.get(item.id);
      const secondLine = lineAt(item.source, "id");
      const secondFile = item.source?.file ?? "";
      reportAt(
        problems,
        { package: info.id, item: item.id, source: item.source },
        `duplicate item id "${item.id}" at ${loc(secondFile, secondLine)} (first defined at ${loc(first?.file ?? "", first?.line)})`,
        { field: "id" },
      );
      return;
    }
    seen.set(item.id, item.source);
    items.push(item);
  };

  if (inlineItems)
    readItemList(
      inlineItems,
      doc,
      { pkg: info.id, file: "package.yaml", inheritRoot: false },
      add,
      problems,
    );
  for (const file of paths) {
    if (file === "package.yaml" || isIgnoredPath(file)) continue;
    const content = files.get(file) ?? "";
    const lower = file.toLowerCase();
    if (lower.endsWith(".md"))
      readMarkdown(info.id, file, content, add, problems);
    else if (lower.endsWith(".yaml") || lower.endsWith(".yml"))
      readStructured(info.id, file, content, "yaml", add, problems);
    else if (lower.endsWith(".json"))
      readStructured(info.id, file, content, "json", add, problems);
    else
      reportAt(
        problems,
        { package: info.id, source: { file } },
        `file "${file}" is not read`,
        {
          notice: true,
          hint: "items belong in .md, .yaml, .yml or .json files",
        },
      );
  }
  return { info, items, hasCode, problems };
}

function readManifest(text: string, problems: Problem[]) {
  const fileRep = createReporter(problems, {
    source: { file: "package.yaml" },
  });
  const docs = parseDocs(text, "yaml", fileRep.report);
  if (!docs) return undefined;
  const doc = docs[0];
  if (!doc || !isRecord(doc.value))
    return fileRep.report("package.yaml must be a mapping", {
      line: doc?.line ?? 1,
    });

  const source: Source = {
    file: "package.yaml",
    line: doc.line,
    fields: doc.fields,
  };
  const rep = createReporter(problems, { source });
  // Only `id` is fatal; any other bad manifest field is a notice and ignored.
  const r = reader(doc.value, rep.report, true);
  const rawId = r.raw("id");
  if (rawId === undefined)
    return rep.report('package.yaml needs "id"', { field: "id" });
  if (typeof rawId !== "string" || !isPackageId(rawId))
    return rep.report(
      'package "id" must be lowercase letters, digits and "-", optionally "owner/name"',
      { field: "id" },
    );
  if (rawId === SESSION)
    return rep.report(`package id "${SESSION}" is reserved`, { field: "id" });

  rep.setPackage(rawId);
  const rawRep = r.raw("replaces");
  const replaces =
    typeof rawRep === "string" && isPackageId(rawRep) && rawRep !== SESSION
      ? rawRep
      : rawRep !== undefined
        ? rep.report('"replaces" must be a valid package id', {
            field: "replaces",
            notice: true,
          })
        : undefined;
  const rawItems = r.raw("items");
  const inlineItems = Array.isArray(rawItems)
    ? rawItems
    : rawItems !== undefined
      ? rep.report('"items" must be a list', { field: "items", notice: true })
      : undefined;

  const info: PackageInfo = {
    id: rawId,
    name: r.text("name") ?? rawId,
    version: r.text("version") ?? "0.0.0",
    description: r.text("description", true),
    language: r.text("language"),
    start: r.ref("start"),
    needs: readPkgIds(r.raw("needs"), "needs", rep.report),
    suggests: readPkgIds(r.raw("suggests"), "suggests", rep.report),
    replaces,
    source,
  };
  r.unknown("all");
  return { info, inlineItems, doc };
}

function readPkgIds(
  raw: Json | undefined,
  field: "needs" | "suggests",
  report: Report,
): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    report(`"${field}" must be a list of package ids`, { field, notice: true });
    return [];
  }
  const ids: string[] = [];
  for (const entry of raw)
    if (typeof entry === "string" && isPackageId(entry) && entry !== SESSION)
      ids.push(entry);
    else
      report(
        `entry ${JSON.stringify(entry)} in "${field}" is not a valid package id`,
        { field, notice: true },
      );
  return ids;
}

function readMarkdown(
  pkg: string,
  file: string,
  content: string,
  add: (item: Item) => void,
  problems: Problem[],
) {
  const rep = createReporter(problems, { package: pkg, source: { file } });
  const split = splitFrontmatter(content, rep.report);
  if (!split) return;
  let data: Readonly<Record<string, Json>> = {};
  let fields: Readonly<Record<string, number>> | undefined;
  if (split.frontmatter?.trim()) {
    const docs = parseDocs(
      split.frontmatter,
      "yaml",
      rep.report,
      split.lineOffset,
    );
    if (!docs) return;
    if (docs[0]) {
      if (!isRecord(docs[0].value))
        return void rep.report("frontmatter must be a mapping", {
          line: docs[0].line,
        });
      [data, fields] = [docs[0].value, docs[0].fields];
    }
  }
  const item = readItem(data, problems, {
    pkg,
    source: { file, line: 1, fields },
    fallbackId: file.slice(file.lastIndexOf("/") + 1, -3),
    markdownBody: split.body,
  });
  if (item) add(item);
}

function readStructured(
  pkg: string,
  file: string,
  content: string,
  format: "yaml" | "json",
  add: (item: Item) => void,
  problems: Problem[],
) {
  const rep = createReporter(problems, { package: pkg, source: { file } });
  const docs = parseDocs(content, format, rep.report);
  if (!docs) return;
  for (const doc of docs) {
    if (!isRecord(doc.value)) {
      rep.report('item file must be a mapping with an "items" list', {
        line: doc.line,
      });
      continue;
    }
    if (!Object.hasOwn(doc.value, "items")) {
      const near = Object.keys(doc.value).find(
        (k) => nearest(k, ["items"], 1).length > 0,
      );
      rep.report('missing "items" list', {
        field: "items",
        line: doc.line,
        hint: near ? `did you mean "items" instead of "${near}"?` : undefined,
      });
      continue;
    }
    if (!Array.isArray(doc.value.items)) {
      rep.report('"items" must be a list', {
        field: "items",
        line: doc.fields.items ?? doc.line,
      });
      continue;
    }
    readItemList(
      doc.value.items,
      doc,
      { pkg, file, inheritRoot: true },
      add,
      problems,
    );
  }
}

function readItemList(
  list: readonly Json[],
  doc: ParsedDoc,
  ctx: { pkg: string; file: string; inheritRoot: boolean },
  add: (item: Item) => void,
  problems: Problem[],
) {
  const defaults =
    ctx.inheritRoot && isRecord(doc.value)
      ? Object.entries(doc.value).filter(([k]) => k !== "items")
      : [];
  const rootLines = ctx.inheritRoot
    ? Object.entries(doc.fields).filter(
        ([k]) => k !== "items" && !k.startsWith("items["),
      )
    : [];
  list.forEach((entry, i) => {
    const prefix = `items[${i}]`;
    const line = doc.fields[prefix] ?? doc.line;
    if (!isRecord(entry))
      return void reportAt(
        problems,
        { package: ctx.pkg, source: { file: ctx.file } },
        'each entry in "items" must be a mapping',
        { line },
      );
    const ownLines = Object.entries(doc.fields)
      .filter(([k]) => k.startsWith(`${prefix}.`))
      .map(([k, v]) => [k.slice(prefix.length + 1), v] as const);
    const item = readItem(
      Object.fromEntries([...defaults, ...Object.entries(entry)]),
      problems,
      {
        pkg: ctx.pkg,
        source: {
          file: ctx.file,
          line,
          fields: Object.fromEntries([...rootLines, ...ownLines]),
        },
      },
    );
    if (item) add(item);
  });
}

const isIgnoredPath = (p: string) => {
  const s = p.split("/");
  return (
    s.some((x) => x.startsWith(".")) ||
    (s.length > 1 && IGNORED_DIRS.has(s[0]!)) ||
    (s.length === 1 && IGNORED_ROOT.has(s[0]!.toLowerCase()))
  );
};
const loc = (file: string, line?: number) =>
  line !== undefined ? `${file}:${line}` : file;
