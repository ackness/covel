/**
 * Loads target and context (`--with`) package directories together without
 * running code/, formats problems grouped by file, and summarizes each target.
 */
import path from "node:path";
import {
  buildLibrary,
  loadPackage,
  type Library,
  type LoadedPackage,
  type Problem,
} from "@covel/core";
import { readPackageDir } from "./read-dir.js";

export interface CheckResult {
  readonly exitCode: 0 | 1;
  readonly output: string;
  readonly library: Library;
  readonly problems: readonly Problem[];
}

interface Entry {
  readonly label: string;
  readonly pkg?: LoadedPackage;
  readonly readError?: Problem;
}

export function checkPackages(
  targetDirs: readonly string[],
  withDirs: readonly string[] = [],
): CheckResult {
  const targets = targetDirs.map(loadOne);
  const all = [...targets, ...withDirs.map(loadOne)];
  const pkgs = all.flatMap((e) => (e.pkg ? [e.pkg] : []));
  const library = buildLibrary(pkgs, { code: "unchecked" });
  const problems = [
    ...all.flatMap((e) => (e.readError ? [e.readError] : [])),
    ...library.problems,
  ];

  const unloadedProblems = new Set<Problem>(
    all.flatMap((e) => (!e.pkg?.info ? (e.pkg?.problems ?? []) : [])),
  );
  const lines = formatProblems(problems);
  for (const entry of targets) {
    const id = entry.pkg?.info?.id;
    const items = id
      ? [...library.items.values()].filter((i) => i.package === id).length
      : 0;
    const own = entry.readError
      ? [entry.readError]
      : id
        ? problems.filter((p) => p.package === id)
        : (entry.pkg?.problems ?? []);
    lines.push(formatSummary(id ?? entry.label, items, own));
  }

  const unassigned = library.problems.filter(
    (p) => p.package === undefined && !unloadedProblems.has(p),
  );
  if (unassigned.length > 0)
    lines.push(formatSummary("library", undefined, unassigned));
  if (pkgs.some((p) => p.hasCode))
    lines.push("note: code/ was not run or checked");

  return {
    exitCode: problems.some((p) => p.level === "error") ? 1 : 0,
    output: lines.join("\n"),
    library,
    problems,
  };
}

function loadOne(dir: string): Entry {
  const label = path.basename(path.resolve(dir));
  try {
    return { label, pkg: loadPackage(readPackageDir(dir)) };
  } catch (err) {
    return {
      label,
      readError: {
        level: "error",
        file: dir,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/** Formats problems grouped by file as `file:line item.field message (hint)`. */
export function formatProblems(problems: readonly Problem[]): string[] {
  const byFile = new Map<string, Problem[]>();
  for (const p of problems) {
    const key = `${p.package ?? ""}\0${p.file ?? ""}`;
    const group = byFile.get(key);
    if (group) group.push(p);
    else byFile.set(key, [p]);
  }
  const lines: string[] = [];
  for (const group of byFile.values()) {
    group.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    for (const p of group) lines.push(formatProblem(p));
  }
  return lines;
}

export function formatProblem(p: Problem): string {
  const loc = p.file
    ? p.line !== undefined
      ? `${p.file}:${p.line}`
      : p.file
    : (p.package ?? "<package>");
  const target =
    p.item && p.field ? `${p.item}.${p.field}` : (p.item ?? p.field);
  const msg = p.hint ? `${p.message} (${p.hint})` : p.message;
  return target ? `${loc} ${target} ${msg}` : `${loc} ${msg}`;
}

function formatSummary(
  label: string,
  items: number | undefined,
  problems: readonly Problem[],
): string {
  const errors = problems.filter((p) => p.level === "error").length;
  const notices = problems.filter((p) => p.level === "notice").length;
  const parts: string[] = [];
  if (items !== undefined)
    parts.push(`${items} ${items === 1 ? "item" : "items"}`);
  if (errors === 0 && notices === 0) parts.push("no problems");
  if (errors > 0) parts.push(`${errors} ${errors === 1 ? "error" : "errors"}`);
  if (notices > 0)
    parts.push(`${notices} ${notices === 1 ? "notice" : "notices"}`);
  return `${label}: ${parts.join(", ")}`;
}
