/**
 * Reads a single package's files into a LoadedPackage without ever throwing.
 */
import { isMap } from "yaml";
import type {
  Item,
  Json,
  LoadedPackage,
  PackageFiles,
  Problem,
} from "../types.js";
import {
  fileError,
  readItemsSequence,
  readStructuredFile,
} from "./load-structured.js";
import { readManifest } from "./manifest.js";
import { readItem } from "./read-item.js";
import {
  extractRecord,
  fieldLine,
  nodeLine,
  parseYamlDocuments,
  splitFrontmatter,
  type LineMap,
} from "./yaml-doc.js";

const IGNORED_DIRS = new Set(["code", "assets", "locales"]);
const IGNORED_ROOT_FILES = new Set(["readme.md", "setup.md"]);

export function loadPackage(files: PackageFiles): LoadedPackage {
  const paths = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hasCode = paths.some(isCodeFile);

  const manifestText = files.get("package.yaml");
  if (manifestText === undefined) {
    return {
      items: [],
      hasCode,
      problems: [
        {
          level: "error",
          code: "missing-manifest",
          file: "package.yaml",
          message: "package.yaml is missing",
        },
      ],
    };
  }

  const manifest = readManifest(manifestText);
  if (!manifest.ok) {
    return { items: [], hasCode, problems: manifest.problems };
  }

  const { info } = manifest;
  const problems: Problem[] = [...manifest.problems];
  const items: Item[] = [];
  const seenIds = new Map<
    string,
    { readonly file: string; readonly line?: number }
  >();

  const addItem = (item: Item): void => {
    const existing = seenIds.get(item.id);
    if (existing) {
      const firstLoc = formatLoc(existing.file, existing.line);
      const secondLine = fieldLine(item, "id", item.source?.line);
      const secondFile = item.source?.file ?? "";
      problems.push({
        level: "error",
        code: "duplicate-id",
        package: info.id,
        ...(secondFile ? { file: secondFile } : {}),
        ...(secondLine !== undefined ? { line: secondLine } : {}),
        item: item.id,
        field: "id",
        message: `duplicate item id "${item.id}" at ${formatLoc(secondFile, secondLine)} (first defined at ${firstLoc})`,
      });
      return;
    }
    seenIds.set(item.id, {
      file: item.source?.file ?? "",
      line: item.source?.line,
    });
    items.push(item);
  };

  if (manifest.inlineItems) {
    readItemsSequence(
      info.id,
      "package.yaml",
      manifest.inlineItems.seq,
      manifest.inlineItems.doc,
      manifest.inlineItems.lineCounter,
      [],
      new Map(),
      addItem,
      problems,
    );
  }

  for (const filePath of paths) {
    if (filePath === "package.yaml" || isIgnoredPath(filePath)) continue;
    const content = files.get(filePath) ?? "";
    const lower = filePath.toLowerCase();

    if (lower.endsWith(".md")) {
      readMarkdownFile(info.id, filePath, content, addItem, problems);
    } else if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
      readStructuredFile(info.id, filePath, content, "yaml", addItem, problems);
    } else if (lower.endsWith(".json")) {
      readStructuredFile(info.id, filePath, content, "json", addItem, problems);
    } else {
      problems.push({
        level: "notice",
        code: "ignored-file",
        package: info.id,
        file: filePath,
        message: `file "${filePath}" is not read`,
        hint: "items belong in .md, .yaml, .yml or .json files",
      });
    }
  }

  return { info, items, hasCode, problems };
}

function isCodeFile(filePath: string): boolean {
  const parts = filePath.split("/");
  return (
    parts[0] === "code" &&
    parts.length > 1 &&
    !parts.some((p) => p.startsWith("."))
  );
}

function isIgnoredPath(filePath: string): boolean {
  const parts = filePath.split("/");
  if (parts.some((part) => part.startsWith("."))) return true;
  if (parts.length > 1 && IGNORED_DIRS.has(parts[0]!)) return true;
  return parts.length === 1 && IGNORED_ROOT_FILES.has(parts[0]!.toLowerCase());
}

function readMarkdownFile(
  pkgId: string,
  filePath: string,
  content: string,
  addItem: (item: Item) => void,
  problems: Problem[],
): void {
  const split = splitFrontmatter(content);
  if (!split.ok) {
    problems.push(
      fileError(
        pkgId,
        filePath,
        "yaml-syntax",
        split.error.message,
        split.error.line,
      ),
    );
    return;
  }

  let data: Readonly<Record<string, Json>> = {};
  let lines: LineMap = new Map();
  if (split.frontmatter !== undefined && split.frontmatter.trim().length > 0) {
    const parsed = parseYamlDocuments(split.frontmatter, split.lineOffset);
    if (!parsed.ok) {
      for (const err of parsed.errors)
        problems.push(
          fileError(pkgId, filePath, "yaml-syntax", err.message, err.line),
        );
      return;
    }
    const first = parsed.docs[0];
    if (first && first.doc.contents !== null) {
      if (!isMap(first.doc.contents)) {
        problems.push(
          fileError(
            pkgId,
            filePath,
            "invalid-frontmatter",
            "frontmatter must be a mapping",
            nodeLine(first.doc.contents, first.lineCounter, split.lineOffset),
          ),
        );
        return;
      }
      const recRes = extractRecord(
        first.doc.contents,
        first.doc,
        first.lineCounter,
        split.lineOffset,
      );
      if (!recRes.ok) {
        problems.push(
          fileError(
            pkgId,
            filePath,
            "yaml-syntax",
            recRes.error.message,
            recRes.error.line,
          ),
        );
        return;
      }
      data = recRes.record.data;
      lines = recRes.record.lines;
    }
  }

  const res = readItem(data, {
    pkg: pkgId,
    file: filePath,
    line: 1,
    lines,
    fallbackId: markdownStem(filePath),
    markdownBody: split.body,
  });
  problems.push(...res.problems);
  if (res.ok) addItem(res.item);
}

function markdownStem(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  return base.slice(0, -3);
}

function formatLoc(file: string, line?: number): string {
  return line !== undefined ? `${file}:${line}` : file;
}
