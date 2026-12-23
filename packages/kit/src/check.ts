/**
 * Loads target and context (`--with`) package directories together, without
 * running code/ unless its loaded modules are given, prints one block per package with clickable paths and loaded
 * item counts, and appends any package-unassigned library problems at the end.
 */
import path from "node:path";
import {
  buildLibrary,
  CODE_FILE,
  loadPackage,
  quoteShellArg,
  secretLeakProblems,
  type Library,
  type LoadedPackage,
  type PackageCode,
  type Problem,
  type TypeItem,
} from "@covel/core";
import { readFileChecked, readPackageDir } from "./read-dir.js";

export interface CheckResult {
  readonly exitCode: 0 | 1;
  readonly output: string;
  readonly library: Library;
  readonly problems: readonly Problem[];
}

interface Entry {
  readonly dir: string;
  readonly label: string;
  readonly pkg?: LoadedPackage;
  readonly code?: string;
  readonly readError?: Problem;
}

export function checkPackages(
  targetDirs: readonly string[],
  withDirs: readonly string[] = [],
  code?: ReadonlyMap<string, PackageCode>,
): CheckResult {
  const targets = targetDirs.map(loadOne);
  const extras = withDirs.map(loadOne);
  const all = [...targets, ...extras];
  const pkgs = all.flatMap((e) => (e.pkg ? [e.pkg] : []));
  const library = buildLibrary(pkgs, { code: code ?? "unchecked" });
  const allTypes = [...library.items.values()].filter(
    (i): i is TypeItem => i.type === "type",
  );
  // An extension is written by who knows the secrets of its world.
  const leakProblems = all.flatMap(({ pkg, code }) =>
    pkg
      ? secretLeakProblems(
          pkg,
          allTypes,
          pkgs.filter(({ info }) => info && pkg.info?.needs.includes(info.id)),
          code,
        )
      : [],
  );
  const allLibraryProblems = [...library.problems, ...leakProblems];
  const problems = [
    ...all.flatMap((e) => (e.readError ? [e.readError] : [])),
    ...allLibraryProblems,
  ];

  const allDirs = [...targetDirs, ...withDirs];
  const otherDirsFor = (dir: string): string[] => {
    const seen = new Set<string>([path.resolve(dir)]);
    const out: string[] = [];
    for (const d of allDirs) {
      const abs = path.resolve(d);
      if (seen.has(abs)) continue;
      seen.add(abs);
      out.push(d);
    }
    return out;
  };

  const claimed = new Set<Problem>();
  const lines: string[] = [];

  const renderEntry = (entry: Entry, alwaysShow: boolean): void => {
    const own = entryProblems(entry, allLibraryProblems, claimed);
    if (!alwaysShow && own.length === 0) return;
    const id = entry.pkg?.info?.id;
    const count = entry.pkg?.items.length ?? 0;
    const otherDirs = otherDirsFor(entry.dir);
    lines.push(formatSummary(id ?? entry.label, count, own));
    for (const p of sortProblems(own)) {
      lines.push(`  ${formatProblem(p, entry.dir, otherDirs)}`);
    }
  };

  for (const entry of targets) renderEntry(entry, true);
  for (const entry of extras) renderEntry(entry, false);

  const rest = allLibraryProblems.filter((p) => !claimed.has(p));
  for (const p of sortProblems(rest)) lines.push(formatProblem(p));

  if (!code && pkgs.some((p) => p.hasCode))
    lines.push("note: code/ was not run or checked; --allow-code does both");
  if (code) {
    const bound = [...library.runtimes.values()]
      .filter((r) => r.fn !== undefined)
      .map((r) => r.ref);
    if (bound.length > 0) lines.push(`runtimes: ${bound.join(", ")}`);
  }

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
    const files = readPackageDir(dir);
    let code: string | undefined;
    if (files.has(CODE_FILE)) {
      try {
        code = readFileChecked(
          path.join(path.resolve(dir), CODE_FILE),
          CODE_FILE,
        );
      } catch {
        // Non-UTF-8 or binary code/index.js is skipped for text secret scanning.
      }
    }
    return { dir, label, pkg: loadPackage(files), code };
  } catch (err) {
    return {
      dir,
      label,
      readError: {
        level: "error",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function entryProblems(
  entry: Entry,
  libraryProblems: readonly Problem[],
  claimed: Set<Problem>,
): Problem[] {
  if (entry.readError) {
    claimed.add(entry.readError);
    return [entry.readError];
  }
  const pkg = entry.pkg;
  if (!pkg) return [];
  const ownSet = new Set(pkg.problems);
  const id = pkg.info?.id;
  const out: Problem[] = [];
  for (const p of libraryProblems) {
    if (claimed.has(p)) continue;
    if (ownSet.has(p) || (id !== undefined && p.package === id)) {
      claimed.add(p);
      out.push(p);
    }
  }
  return out;
}

function sortProblems(list: readonly Problem[]): Problem[] {
  return [...list].sort((a, b) => {
    const fa = a.file ?? "";
    const fb = b.file ?? "";
    if (fa !== fb) return fa < fb ? -1 : 1;
    return (a.line ?? 0) - (b.line ?? 0);
  });
}

/** Formats one problem with a clickable `<dir>/<file>:<line>` prefix when dir is given. */
export function formatProblem(
  p: Problem,
  dir?: string,
  otherDirs?: readonly string[],
): string {
  const base = dir?.replace(/[\\/]+$/, "");
  const filePath =
    base && p.file
      ? `${base}/${p.file}`
      : (p.file ?? base ?? p.package ?? "<package>");
  const loc =
    p.file && p.line !== undefined ? `${filePath}:${p.line}` : filePath;
  const target =
    p.item && p.field ? `${p.item}.${p.field}` : (p.item ?? p.field);
  const hint = problemHint(p, dir, otherDirs);
  const msg = hint ? `${p.message} (${hint})` : p.message;
  return target ? `${loc} ${target} ${msg}` : `${loc} ${msg}`;
}

function problemHint(
  p: Problem,
  dir?: string,
  otherDirs?: readonly string[],
): string | undefined {
  // Not for a "needs" that is written wrong.
  if (p.message.includes("stays inactive without")) {
    return p.hint
      ? `${p.hint}; add it with --with <dir>`
      : "add it with --with <dir>";
  }
  let hint = p.hint;
  if (!hint) return undefined;
  if (
    otherDirs !== undefined &&
    hint.includes("<plugin-dir>") &&
    !p.message.includes("only read as material")
  ) {
    if (otherDirs.length > 0) {
      const flags = otherDirs
        .map((d) => `--with ${quoteShellArg(d)}`)
        .join(" ");
      hint = hint.replaceAll("--with <plugin-dir>", () => flags);
    } else {
      hint = hint.replaceAll(" --with <plugin-dir>", () => "");
    }
  }
  if (dir && hint.includes("<dir>")) {
    hint = hint.replaceAll("<dir>", () => quoteShellArg(dir));
  }
  return hint;
}

function formatSummary(
  label: string,
  items: number,
  problems: readonly Problem[],
): string {
  const errors = problems.filter((p) => p.level === "error").length;
  const notices = problems.filter((p) => p.level === "notice").length;
  const parts = [`${items} ${items === 1 ? "item" : "items"}`];
  if (errors === 0 && notices === 0) parts.push("no problems");
  if (errors > 0) parts.push(`${errors} ${errors === 1 ? "error" : "errors"}`);
  if (notices > 0)
    parts.push(`${notices} ${notices === 1 ? "notice" : "notices"}`);
  return `${label}: ${parts.join(", ")}`;
}
