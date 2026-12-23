/** Reads a single package's files into a LoadedPackage without ever throwing. */
import { isItemId, isPackageId, parseRef } from "../refs.js";
import {
  MINE,
  SESSION,
  type Item,
  type Json,
  type LoadedPackage,
  type PackageFiles,
  type PackageInfo,
  type Problem,
  type Source,
} from "../types.js";
import { isRecord, toJson } from "../values.js";
import { hintOf, nearest } from "./near.js";
import { readItem } from "./read-item.js";
import {
  applyRuleLock,
  createRuleCollector,
  LOCK_FILE,
  readMarkdownRules,
  readStructuredRuleEntry,
  type RuleCollector,
} from "./rule-read.js";
import {
  createReporter,
  lineAt,
  reader,
  reportAt,
  type Report,
} from "./report.js";
import { parseDocs, splitFrontmatter, type ParsedDoc } from "./yaml.js";

const IGNORED_DIRS = new Set(["code", "assets", "locales"]);
const IGNORED_ROOT = new Set([
  "readme.md",
  "setup.md",
  "idea.md",
  "idea.record.yaml",
]);
const VALID_LANGUAGE = /^[\p{L}\p{M}\p{N} _()-]{1,40}$/u;

/** One line of at most 40 letters, marks, digits, spaces, "-", "_", "(" or ")". */
export function isValidLanguage(value: string): boolean {
  return value.trim().length > 0 && VALID_LANGUAGE.test(value);
}

export function loadPackage(files: PackageFiles): LoadedPackage {
  const paths = [...files.keys()].sort((a, b) => (a < b ? -1 : 1));
  const codePaths = paths.filter((p) => {
    const s = p.split("/");
    return s[0] === "code" && s.length > 1 && !s.some((x) => x.startsWith("."));
  });
  let hasCode = codePaths.length > 0;
  const problems: Problem[] = [];

  const manifestText = files.get("package.yaml");
  if (manifestText === undefined) {
    reportAt(
      problems,
      { source: { file: "package.yaml" } },
      "package.yaml is missing",
    );
    return { items: [], rules: [], effects: [], hasCode, problems };
  }
  let droppedCheck = false;
  const onDrop = (raw: string) => {
    if (hasRawCheckAt(raw)) droppedCheck = true;
  };
  const manifest = readManifest(manifestText, problems, onDrop);
  if (!manifest)
    return { items: [], rules: [], effects: [], hasCode, problems };

  const { info, inlineItems, doc } = manifest;
  if (info.kind === "world" && hasCode) {
    reportAt(
      problems,
      { package: info.id, source: { file: codePaths[0]! } },
      'a world package cannot contain "code/"',
    );
    hasCode = false;
  }

  const items: Item[] = [];
  const ruleCollector = createRuleCollector(info.id, problems);
  const seen = new Map<string, Source | undefined>();
  let brokenCheck = false;
  const add: AddItem = (item, raw) => {
    if (!item) {
      if (info.kind !== "world" && raw && isRawCheckRuntime(raw))
        brokenCheck = true;
      return;
    }
    if (seen.has(item.id)) {
      if (
        info.kind !== "world" &&
        item.type === "runtime" &&
        item.at === "check"
      )
        brokenCheck = true;
      const first = seen.get(item.id);
      const secondLine = lineAt(item.source, "id");
      const secondFile = item.source?.file ?? "";
      reportAt(
        problems,
        { package: info.id, item: item.id, source: item.source },
        `duplicate item id "${item.id}" at ${loc(secondFile, secondLine)} (first defined at ${loc(first?.file ?? "", lineAt(first, "id"))})`,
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
      {
        pkg: info.id,
        pkgKind: info.kind,
        file: "package.yaml",
        doc,
        defaults: {},
      },
      add,
      ruleCollector,
      problems,
    );
  for (const file of paths) {
    if (file === "package.yaml" || file === LOCK_FILE || isIgnoredPath(file))
      continue;
    const content = files.get(file) ?? "";
    const lower = file.toLowerCase();
    if (lower.endsWith(".md"))
      readMarkdown(
        info.id,
        info.kind,
        file,
        content,
        add,
        ruleCollector,
        problems,
        onDrop,
      );
    else if (lower.endsWith(".yaml") || lower.endsWith(".yml"))
      readStructured(
        info.id,
        info.kind,
        file,
        content,
        "yaml",
        add,
        ruleCollector,
        problems,
        onDrop,
      );
    else if (lower.endsWith(".json"))
      readStructured(
        info.id,
        info.kind,
        file,
        content,
        "json",
        add,
        ruleCollector,
        problems,
        onDrop,
      );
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
  const { rules, effects } = applyRuleLock({
    pkg: info.id,
    pkgKind: info.kind,
    lockText: files.get(LOCK_FILE),
    authoredRules: ruleCollector.rules,
    addItem: add,
    problems,
  });
  const hasBrokenCheck = brokenCheck || (info.kind !== "world" && droppedCheck);
  return {
    info,
    items,
    rules,
    effects,
    hasCode,
    ...(hasBrokenCheck ? { brokenCheck: true as const } : {}),
    problems,
  };
}

function readManifest(
  text: string,
  problems: Problem[],
  onDrop?: (rawText: string) => void,
) {
  const fileRep = createReporter(problems, {
    source: { file: "package.yaml" },
  });
  const [doc, ...others] = parseDocs(text, "yaml", fileRep.report, 0, onDrop);
  if (fileRep.failed() && !doc) return undefined;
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
  if (others.length)
    rep.report('package.yaml holds one document; put its items under "items"', {
      line: others[0]?.line,
    });
  const { items: rawItems, ...head } = doc.value;
  const rawId = head.id;
  let id: string | undefined;
  if (rawId === undefined)
    rep.report('package.yaml needs "id"', { field: "id" });
  else if (typeof rawId !== "string" || !isPackageId(rawId))
    rep.report(
      'package "id" must be lowercase letters, digits and "-", optionally "owner/name"',
      { field: "id" },
    );
  else if (rawId === SESSION || rawId === MINE)
    rep.report(`package id "${rawId}" is reserved`, { field: "id" });
  else {
    id = rawId;
    rep.setPackage(id);
  }

  const rawKind = head.kind;
  let kind: "world" | "plugin" | undefined;
  if (rawKind === undefined) {
    rep.report('package.yaml needs "kind" ("world" or "plugin")', {
      field: "kind",
    });
  } else if (rawKind === "world" || rawKind === "plugin") {
    kind = rawKind;
  } else {
    rep.report('"kind" must be "world" or "plugin"', {
      field: "kind",
      hint:
        typeof rawKind === "string"
          ? hintOf(nearest(rawKind, ["world", "plugin"], 1))
          : undefined,
    });
  }
  if (!id || !kind) return undefined;

  // `id`, `kind` and plugin `needs` are fatal; disallowed manifest fields are
  // ignored with a notice so the rest of the package stays readable.
  const worldHasNeeds = kind === "world" && Object.hasOwn(head, "needs");
  const headForPlain = worldHasNeeds
    ? Object.fromEntries(Object.entries(head).filter(([k]) => k !== "needs"))
    : head;
  const plain = plainFields(headForPlain, rep.report);
  if (kind === "plugin" && "needs" in head && !("needs" in plain))
    return undefined;
  const r = reader(plain, rep.report, true);
  r.raw("id");
  r.raw("kind");

  let needs: string[];
  if (kind === "world") {
    if (worldHasNeeds && head.needs !== undefined)
      rep.report('a world package cannot have "needs"; ignored', {
        field: "needs",
        notice: true,
      });
    needs = [];
  } else {
    const parsedNeeds = readPkgIds(r.raw("needs"), "needs", rep.report);
    if (!parsedNeeds) return undefined;
    needs = parsedNeeds;
  }

  let start: string | undefined;
  const rawStart = r.raw("start");
  if (kind === "world") {
    if (rawStart === undefined) {
      rep.report('world package needs "start"', { field: "start" });
    } else {
      const p = typeof rawStart === "string" ? parseRef(rawStart) : undefined;
      if (
        typeof rawStart === "string" &&
        p &&
        p.key === undefined &&
        !p.path.length
      ) {
        if (p.package && p.package !== id)
          rep.report(
            `world "start" must be an item of "${id}", not "${p.package}"`,
            { field: "start" },
          );
        else start = rawStart.trim();
      } else
        rep.report('"start" must be an item reference', { field: "start" });
    }
  } else if (rawStart !== undefined) {
    rep.report('a plugin package cannot have "start"; ignored', {
      field: "start",
      notice: true,
    });
  }

  const inlineItems = Array.isArray(rawItems)
    ? rawItems
    : rawItems !== undefined
      ? rep.report('"items" must be a list', { field: "items", notice: true })
      : undefined;

  const rawLang = r.text("language");
  const language =
    rawLang === undefined
      ? undefined
      : isValidLanguage(rawLang)
        ? rawLang
        : rep.report(
            '"language" must be one line of at most 40 letters, marks, digits, spaces, "-", "_", "(" or ")"',
            { field: "language", notice: true },
          );

  const info: PackageInfo = {
    kind,
    id,
    name: r.text("name") ?? id,
    version: r.text("version") ?? "0.0.0",
    description: r.text("description", true),
    language,
    start,
    needs,
    suggests: readPkgIds(r.raw("suggests"), "suggests", rep.report) ?? [],
    source,
  };
  r.unknown("all");
  return { info, inlineItems, doc };
}

function readPkgIds(
  raw: Json | undefined,
  field: "needs" | "suggests",
  report: Report,
): string[] | undefined {
  if (raw === undefined || raw === null) return [];
  const notice = field === "suggests";
  if (!Array.isArray(raw))
    return report(`"${field}" must be a list of package ids`, {
      field,
      notice,
    });
  const valid = (entry: Json): entry is string =>
    typeof entry === "string" &&
    isPackageId(entry) &&
    entry !== SESSION &&
    entry !== MINE;
  const wrong = raw.filter((entry) => !valid(entry));
  for (const entry of wrong)
    report(
      `entry ${JSON.stringify(entry)} in "${field}" is not a valid package id`,
      { field, notice },
    );
  return wrong.length && !notice ? undefined : raw.filter(valid);
}

type AddItem = (
  item: Item | undefined,
  raw?: Readonly<Record<string, unknown>>,
) => void;

const RAW_CHECK_AT_RE =
  /(?:^|[\s{,])["']?at["']?\s*:\s*["']?check["']?(?=$|[\s,}\r\n#])/m;

/** Conservative check on dropped YAML/JSON/frontmatter text so a broken `check` never silently slips through. */
const hasRawCheckAt = (text: string): boolean => RAW_CHECK_AT_RE.test(text);

function isRawCheckRuntime(raw: Readonly<Record<string, unknown>>): boolean {
  return (
    typeof raw.type === "string" &&
    raw.type.trim() === "runtime" &&
    typeof raw.at === "string" &&
    raw.at.trim() === "check"
  );
}

function readMarkdown(
  pkg: string,
  pkgKind: PackageInfo["kind"],
  file: string,
  content: string,
  add: AddItem,
  rules: RuleCollector,
  problems: Problem[],
  onDrop?: (rawText: string) => void,
) {
  const rep = createReporter(problems, { package: pkg, source: { file } });
  const split = splitFrontmatter(content, rep.report);
  if (!split) {
    onDrop?.(content);
    return;
  }
  let data: Readonly<Record<string, Json>> = {};
  let fields: Readonly<Record<string, number>> | undefined;
  if (split.frontmatter?.trim()) {
    const [doc, ...others] = parseDocs(
      split.frontmatter,
      "yaml",
      rep.report,
      split.lineOffset,
      onDrop,
    );
    if (others.length)
      rep.report("frontmatter must be one YAML document", {
        line: others[0]?.line,
      });
    if (rep.failed()) {
      onDrop?.(split.frontmatter);
      return;
    }
    if (doc) {
      if (!isRecord(doc.value)) {
        rep.report("frontmatter must be a mapping", { line: doc.line });
        onDrop?.(split.frontmatter);
        return;
      }
      fields = doc.fields;
      const own = createReporter(problems, {
        package: pkg,
        item: writtenId(doc.value),
        source: { file, fields },
      });
      data = plainFields(doc.value, own.report);
      if (own.failed()) {
        add(undefined, doc.value);
        return;
      }
    }
  }
  if (typeof data.type === "string" && data.type.trim() === "rule") {
    readMarkdownRules(
      pkg,
      file,
      data,
      fields,
      split.body,
      split.bodyLine,
      rules,
      problems,
    );
    return;
  }
  add(
    readItem(data, problems, {
      pkg,
      pkgKind,
      source: { file, line: 1, fields },
      fallbackId: file.slice(file.lastIndexOf("/") + 1, -3),
      markdownBody: split.body,
    }),
    data,
  );
}

function readStructured(
  pkg: string,
  pkgKind: PackageInfo["kind"],
  file: string,
  content: string,
  format: "yaml" | "json",
  add: AddItem,
  rules: RuleCollector,
  problems: Problem[],
  onDrop?: (rawText: string) => void,
) {
  const rep = createReporter(problems, { package: pkg, source: { file } });
  for (const doc of parseDocs(content, format, rep.report, 0, onDrop)) {
    if (!doc) continue;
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
      add(undefined, doc.value);
      continue;
    }
    if (!Array.isArray(doc.value.items)) {
      rep.report('"items" must be a list', {
        field: "items",
        line: doc.fields.items ?? doc.line,
      });
      add(undefined, doc.value);
      continue;
    }
    const { items, ...head } = doc.value;
    const own = createReporter(problems, {
      package: pkg,
      source: { file, line: doc.line, fields: doc.fields },
    });
    const defaults = plainFields(head, own.report);
    // Without one of their defaults the items would mean something else.
    if (own.failed()) {
      add(undefined, head);
      for (const e of items) if (isRecord(e)) add(undefined, { ...head, ...e });
      continue;
    }
    readItemList(
      items,
      { pkg, pkgKind, file, doc, defaults },
      add,
      rules,
      problems,
    );
  }
}

/** Checks a mapping field by field, so that a report can name the bad one. */
function plainFields(raw: object, report: Report): Record<string, Json> {
  const fields: [string, Json][] = [];
  for (const [name, value] of Object.entries(raw)) {
    const plain = toJson(value);
    if (plain.ok) fields.push([name, plain.value]);
    else report(`"${name}" ${plain.reason}`, { field: name });
  }
  return Object.fromEntries(fields);
}

function readItemList(
  list: readonly unknown[],
  from: {
    readonly pkg: string;
    readonly pkgKind: PackageInfo["kind"];
    readonly file: string;
    readonly doc: ParsedDoc;
    readonly defaults: Readonly<Record<string, Json>>;
  },
  add: AddItem,
  rules: RuleCollector,
  problems: Problem[],
) {
  const { pkg, pkgKind, file, doc, defaults } = from;
  const defaultLines: [string, number][] = [];
  const entryLines = list.map((): [string, number][] => []);
  for (const [field, line] of Object.entries(doc.fields)) {
    const [, index, name] = /^items\[(\d+)\](?:\.(.*))?$/s.exec(field) ?? [];
    if (index !== undefined)
      entryLines[Number(index)]?.push([name ?? "", line]);
    else if (Object.hasOwn(defaults, lineOwner(field)))
      defaultLines.push([field, line]);
  }
  list.forEach((entry, i) => {
    const { "": line = doc.line, ...fields } = Object.fromEntries([
      ...defaultLines,
      ...entryLines[i]!,
    ]);
    const source: Source = { file, line, fields };
    const rep = createReporter(problems, {
      package: pkg,
      item: writtenId(entry),
      source,
    });
    if (!isRecord(entry))
      return void rep.report('each entry in "items" must be a mapping');
    const own = plainFields(entry, rep.report);
    if (rep.failed()) {
      add(undefined, { ...defaults, ...entry });
      return;
    }
    const merged = { ...defaults, ...own };
    if (typeof merged.type === "string" && merged.type.trim() === "rule") {
      readStructuredRuleEntry(pkg, merged, source, rules, problems);
      return;
    }
    add(readItem(merged, problems, { pkg, pkgKind, source }), merged);
  });
}

/** The ID a record gives itself, to name it in reports before it is read. */
const writtenId = (raw: unknown) =>
  isRecord(raw) && typeof raw.id === "string" && isItemId(raw.id)
    ? raw.id
    : undefined;

/** The top-level field that a line such as "fields.hp.min" belongs to. */
const lineOwner = (field: string) => field.split(/[.[]/, 1)[0]!;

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
