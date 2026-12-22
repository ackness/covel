/**
 * Parses package.yaml into PackageInfo plus any inline `items` AST sequence.
 * Manifest fields are never used as defaults for inline items.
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
import { isPackageId, parseRef } from "../refs.js";
import {
  SESSION,
  type Json,
  type PackageInfo,
  type Problem,
} from "../types.js";
import { didYouMean } from "./near.js";
import {
  nodeLine,
  nodeToJson,
  parseYamlDocuments,
  rememberLines,
} from "./yaml-doc.js";

const MANIFEST_FIELDS = [
  "id",
  "name",
  "version",
  "description",
  "language",
  "start",
  "needs",
  "suggests",
  "replaces",
  "items",
] as const;
const MANIFEST_FIELD_SET = new Set<string>(MANIFEST_FIELDS);

export interface InlineItemsNode {
  readonly seq: YAMLSeq;
  readonly doc: Document;
  readonly lineCounter: LineCounter;
}

export type ManifestResult =
  | {
      readonly ok: true;
      readonly info: PackageInfo;
      readonly problems: readonly Problem[];
      readonly inlineItems?: InlineItemsNode;
    }
  | { readonly ok: false; readonly problems: readonly Problem[] };

export function readManifest(text: string): ManifestResult {
  const parsed = parseYamlDocuments(text);
  if (!parsed.ok) {
    return {
      ok: false,
      problems: parsed.errors.map((err) => ({
        level: "error",
        code: "yaml-syntax",
        file: "package.yaml",
        line: err.line,
        message: err.message,
      })),
    };
  }

  const first = parsed.docs[0];
  if (!first || !isMap(first.doc.contents)) {
    return {
      ok: false,
      problems: [
        {
          level: "error",
          code: "invalid-manifest",
          file: "package.yaml",
          line: first ? nodeLine(first.doc.contents, first.lineCounter) : 1,
          message: "package.yaml must be a mapping",
        },
      ],
    };
  }

  // Extract header fields separately from `items` so one bad inline item
  // does not poison package.yaml's manifest metadata.
  const entries: [string, Json][] = [];
  const lines = new Map<string, number>();
  let itemsNode: Node | null | undefined;
  let itemsLine = 1;

  for (const pair of first.doc.contents.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
      return {
        ok: false,
        problems: [
          {
            level: "error",
            code: "yaml-syntax",
            file: "package.yaml",
            line: nodeLine(pair, first.lineCounter),
            message: "mapping keys must be text",
          },
        ],
      };
    }
    const key = pair.key.value;
    const keyLine = nodeLine(pair, first.lineCounter);
    lines.set(key, keyLine);
    if (key === "items") {
      itemsNode = pair.value as Node | null;
      itemsLine = keyLine;
      continue;
    }
    const valRes = nodeToJson(
      pair.value as Node | null,
      first.doc,
      first.lineCounter,
    );
    if (!valRes.ok) {
      return {
        ok: false,
        problems: [
          {
            level: "error",
            code: "yaml-syntax",
            file: "package.yaml",
            line: valRes.error.line,
            field: key,
            message: valRes.error.message,
          },
        ],
      };
    }
    entries.push([key, valRes.value]);
  }

  const data = Object.fromEntries(entries);
  const errors: Problem[] = [];
  const notices: Problem[] = [];
  let pkgId = "";

  const push = (
    level: "error" | "notice",
    code: string,
    message: string,
    field?: string,
    hint?: string,
  ): void => {
    const problem: Problem = {
      level,
      code,
      message,
      ...(hint ? { hint } : {}),
      ...(pkgId ? { package: pkgId } : {}),
      file: "package.yaml",
      line: field ? (lines.get(field) ?? 1) : 1,
      ...(field ? { field } : {}),
    };
    if (level === "error") errors.push(problem);
    else notices.push(problem);
  };

  if (!Object.hasOwn(data, "id")) {
    push("error", "missing-id", 'package.yaml needs "id"', "id");
  } else if (typeof data.id !== "string" || !isPackageId(data.id)) {
    push(
      "error",
      "invalid-id",
      'package "id" must be lowercase letters, digits and "-", optionally "owner/name"',
      "id",
    );
  } else if (data.id === SESSION) {
    push("error", "reserved-id", `package id "${SESSION}" is reserved`, "id");
  } else {
    pkgId = data.id;
  }

  let name = pkgId;
  if (Object.hasOwn(data, "name")) {
    if (typeof data.name !== "string" || data.name.trim().length === 0)
      push("error", "invalid-name", '"name" must be non-empty text', "name");
    else name = data.name;
  }

  let version = "0.0.0";
  if (Object.hasOwn(data, "version")) {
    if (typeof data.version !== "string" || data.version.trim().length === 0)
      push(
        "error",
        "invalid-version",
        '"version" must be text',
        "version",
        'quote numeric versions, e.g. "1.0.0"',
      );
    else version = data.version;
  }

  let description: string | undefined;
  if (Object.hasOwn(data, "description")) {
    if (typeof data.description !== "string")
      push(
        "error",
        "invalid-description",
        '"description" must be text',
        "description",
      );
    else description = data.description;
  }

  let language: string | undefined;
  if (Object.hasOwn(data, "language")) {
    if (typeof data.language !== "string" || data.language.trim().length === 0)
      push(
        "error",
        "invalid-language",
        '"language" must be non-empty text',
        "language",
      );
    else language = data.language;
  }

  let start: string | undefined;
  if (Object.hasOwn(data, "start")) {
    const parsedStart =
      typeof data.start === "string" ? parseRef(data.start) : undefined;
    if (
      typeof data.start !== "string" ||
      !parsedStart ||
      parsedStart.key !== undefined ||
      parsedStart.path.length > 0
    ) {
      push("error", "invalid-start", '"start" must be an item id', "start");
    } else {
      start = data.start.trim();
    }
  }

  const needs = readPackageIdList(data, "needs", push);
  const suggests = readPackageIdList(data, "suggests", push);

  let replaces: string | undefined;
  if (Object.hasOwn(data, "replaces")) {
    if (
      typeof data.replaces !== "string" ||
      !isPackageId(data.replaces) ||
      data.replaces === SESSION
    ) {
      push(
        "error",
        "invalid-replaces",
        '"replaces" must be a valid package id',
        "replaces",
      );
    } else {
      replaces = data.replaces;
    }
  }

  let inlineItems: InlineItemsNode | undefined;
  if (itemsNode !== undefined) {
    if (!isSeq(itemsNode)) {
      errors.push({
        level: "error",
        code: "invalid-items",
        ...(pkgId ? { package: pkgId } : {}),
        file: "package.yaml",
        line: itemsLine,
        field: "items",
        message: '"items" must be a list',
      });
    } else {
      inlineItems = {
        seq: itemsNode,
        doc: first.doc,
        lineCounter: first.lineCounter,
      };
    }
  }

  for (const key of Object.keys(data)) {
    if (MANIFEST_FIELD_SET.has(key)) continue;
    push(
      "notice",
      "unknown-field",
      `unknown field "${key}" in package.yaml`,
      key,
      didYouMean(key, MANIFEST_FIELDS),
    );
  }

  if (errors.length > 0) return { ok: false, problems: errors };

  const info: PackageInfo = {
    id: pkgId,
    name,
    version,
    ...(description !== undefined ? { description } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(start !== undefined ? { start } : {}),
    needs,
    suggests,
    ...(replaces !== undefined ? { replaces } : {}),
  };
  rememberLines(info, lines);

  return {
    ok: true,
    info,
    problems: notices,
    ...(inlineItems ? { inlineItems } : {}),
  };
}

function readPackageIdList(
  data: Readonly<Record<string, Json>>,
  field: "needs" | "suggests",
  push: (
    level: "error" | "notice",
    code: string,
    message: string,
    field?: string,
    hint?: string,
  ) => void,
): readonly string[] {
  if (!Object.hasOwn(data, field)) return [];
  const raw = data[field];
  if (!Array.isArray(raw)) {
    push(
      "error",
      `invalid-${field}`,
      `"${field}" must be a list of package ids`,
      field,
    );
    return [];
  }
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !isPackageId(entry) || entry === SESSION) {
      push(
        "error",
        `invalid-${field}`,
        `entry ${JSON.stringify(entry)} in "${field}" is not a valid package id`,
        field,
      );
    } else {
      result.push(entry);
    }
  }
  return result;
}
