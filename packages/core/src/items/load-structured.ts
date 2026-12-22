/**
 * Reads structured YAML/JSON item documents and `items:` sequences.
 */
import {
  isMap,
  isScalar,
  isSeq,
  type Document,
  type LineCounter,
  type Node,
  type YAMLSeq,
} from "yaml";
import type { Item, Json, Problem } from "../types.js";
import { didYouMean } from "./near.js";
import { readItem } from "./read-item.js";
import {
  extractRecord,
  nodeLine,
  nodeToJson,
  parseJsonDocument,
  parseYamlDocuments,
} from "./yaml-doc.js";

export function fileError(
  pkgId: string,
  file: string,
  code: string,
  message: string,
  line?: number,
  extra?: { readonly field?: string; readonly hint?: string },
): Problem {
  return {
    level: "error",
    code,
    package: pkgId,
    file,
    ...(line !== undefined ? { line } : {}),
    ...(extra?.field ? { field: extra.field } : {}),
    ...(extra?.hint ? { hint: extra.hint } : {}),
    message,
  };
}

export function readStructuredFile(
  pkgId: string,
  filePath: string,
  content: string,
  format: "yaml" | "json",
  addItem: (item: Item) => void,
  problems: Problem[],
): void {
  const parsed =
    format === "json"
      ? parseJsonDocument(content)
      : parseYamlDocuments(content);
  if (!parsed.ok) {
    const code = format === "json" ? "json-syntax" : "yaml-syntax";
    for (const err of parsed.errors)
      problems.push(fileError(pkgId, filePath, code, err.message, err.line));
    return;
  }

  for (const { doc, lineCounter } of parsed.docs) {
    readDocumentItems(pkgId, filePath, doc, lineCounter, addItem, problems);
  }
}

function readDocumentItems(
  pkgId: string,
  filePath: string,
  doc: Document,
  lineCounter: LineCounter,
  addItem: (item: Item) => void,
  problems: Problem[],
): void {
  if (doc.contents === null) return;
  if (!isMap(doc.contents)) {
    problems.push(
      fileError(
        pkgId,
        filePath,
        "invalid-file",
        'item file must be a mapping with an "items" list',
        nodeLine(doc.contents, lineCounter),
      ),
    );
    return;
  }

  let itemsNode: Node | null | undefined;
  let itemsLine = nodeLine(doc.contents, lineCounter);
  const defaultEntries: [string, Json][] = [];
  const defaultLines = new Map<string, number>();
  const rootKeys: string[] = [];

  for (const pair of doc.contents.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
      problems.push(
        fileError(
          pkgId,
          filePath,
          "yaml-syntax",
          "mapping keys must be text",
          nodeLine(pair, lineCounter),
        ),
      );
      return;
    }
    const key = pair.key.value;
    const keyLine = nodeLine(pair, lineCounter);
    if (key === "items") {
      itemsNode = pair.value as Node | null;
      itemsLine = keyLine;
      continue;
    }
    rootKeys.push(key);
    const valRes = nodeToJson(pair.value as Node | null, doc, lineCounter);
    if (!valRes.ok) {
      problems.push(
        fileError(
          pkgId,
          filePath,
          "yaml-syntax",
          valRes.error.message,
          valRes.error.line,
          { field: key },
        ),
      );
      return;
    }
    defaultEntries.push([key, valRes.value]);
    defaultLines.set(key, keyLine);
  }

  if (itemsNode === undefined) {
    const nearItems = rootKeys.find(
      (k) => didYouMean(k, ["items"]) !== undefined,
    );
    problems.push(
      fileError(
        pkgId,
        filePath,
        "missing-items",
        'missing "items" list',
        itemsLine,
        {
          field: "items",
          ...(nearItems
            ? { hint: `did you mean "items" instead of "${nearItems}"?` }
            : {}),
        },
      ),
    );
    return;
  }

  if (!isSeq(itemsNode)) {
    problems.push(
      fileError(
        pkgId,
        filePath,
        "invalid-items",
        '"items" must be a list',
        itemsLine,
        { field: "items" },
      ),
    );
    return;
  }

  readItemsSequence(
    pkgId,
    filePath,
    itemsNode,
    doc,
    lineCounter,
    defaultEntries,
    defaultLines,
    addItem,
    problems,
  );
}

export function readItemsSequence(
  pkgId: string,
  filePath: string,
  seq: YAMLSeq,
  doc: Document,
  lineCounter: LineCounter,
  defaultEntries: readonly [string, Json][],
  defaultLines: ReadonlyMap<string, number>,
  addItem: (item: Item) => void,
  problems: Problem[],
): void {
  for (const child of seq.items) {
    const childNode = child as Node | null;
    if (!isMap(childNode)) {
      problems.push(
        fileError(
          pkgId,
          filePath,
          "invalid-item",
          'each entry in "items" must be a mapping',
          nodeLine(childNode, lineCounter),
        ),
      );
      continue;
    }
    const recRes = extractRecord(childNode, doc, lineCounter);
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
      continue;
    }

    const merged = Object.fromEntries([
      ...defaultEntries,
      ...Object.entries(recRes.record.data),
    ]);
    const mergedLines = new Map<string, number>([
      ...defaultLines,
      ...recRes.record.lines,
    ]);
    const res = readItem(merged, {
      pkg: pkgId,
      file: filePath,
      line: recRes.record.line,
      lines: mergedLines,
    });
    problems.push(...res.problems);
    if (res.ok) addItem(res.item);
  }
}
