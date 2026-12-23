/**
 * What one save does to the folder: the new record and the hand edits on disk
 * become one package. Nothing is written here.
 */
import type { PlainLanguage } from "../rules/index.js";
import type { LoadedPackage, PackageFiles } from "../types.js";
import { say } from "./choices.js";
import {
  loadWorldLibs,
  problemIssue,
  waitsForAnswer,
  worldProblems,
} from "./draft-check.js";
import {
  mergePackageData,
  samePackageData,
  syncConflicts,
  type PackageData,
} from "./merge.js";
import { derivePackageData, formatPackageYaml } from "./record.js";
import { GENERATED_PACKAGE_FILE, type CreateRecord } from "./types.js";

export interface PackagePlan {
  /** Confirmations were about another package, so they go before anything else. */
  readonly unconfirm: boolean;
  readonly write?: {
    /** Saved first, so that a run cut off in between is not taken for hand edits. */
    readonly before: CreateRecord;
    readonly packageYaml: string;
  };
  /** Saved last. */
  readonly record: CreateRecord;
  /** Why the package stays as it is, although there is something new for it. */
  readonly error?: string;
}

export function planPackage(opts: {
  readonly record: CreateRecord;
  readonly last: CreateRecord | undefined;
  /** The package on disk; absent when its hand edits do not count (`--overwrite`). */
  readonly disk?: PackageData;
  readonly diskText?: string;
  readonly extraFiles: PackageFiles;
  readonly plugins: readonly LoadedPackage[];
  readonly lang: PlainLanguage;
}): PackagePlan {
  const { last, disk, diskText, extraFiles, plugins, lang } = opts;
  const { was, conflicts: _conflicts, ...record } = opts.record;
  const base = was ?? last?.was ?? (last && derivePackageData(last));
  // Of a package that no record made, everything counts as written by hand.
  const behind: CreateRecord =
    diskText === undefined ? record : { ...record, was: base ?? { items: [] } };
  if (record.start === undefined || waitsForAnswer(record))
    return { unconfirm: false, record: behind };

  const next = derivePackageData(record);
  const merged =
    disk && base
      ? mergePackageData(base, disk, next)
      : { data: next, conflicts: [] };
  if (merged.conflicts.length > 0) {
    const open = syncConflicts(
      last?.conflicts,
      merged.conflicts,
      record.nextNumber,
    );
    return { unconfirm: false, record: { ...behind, ...open } };
  }

  const packageYaml = formatPackageYaml(merged.data);
  const isWritten = disk
    ? samePackageData(merged.data, disk)
    : packageYaml === diskText;
  if (isWritten)
    return {
      unconfirm: base === undefined || !samePackageData(base, next),
      record,
    };
  const problems = mergedProblems(merged.data, extraFiles, plugins);
  if (problems.length > 0) {
    const list = problems.join("\n");
    return {
      unconfirm: false,
      record: behind,
      error: say(
        lang,
        `整理好的内容和手写的放在一起有错误，没有写入 ${GENERATED_PACKAGE_FILE}：\n${list}\n修好手写的部分再运行一次，不会重新整理。`,
        `What was organized does not fit together with what is written by hand; ${GENERATED_PACKAGE_FILE} was not written:\n${list}\nFix the part written by hand and run this again; nothing is organized twice.`,
      ),
    };
  }
  return { unconfirm: true, write: { before: behind, packageYaml }, record };
}

function mergedProblems(
  data: PackageData,
  extraFiles: PackageFiles,
  plugins: readonly LoadedPackage[],
): string[] {
  const { loaded, libraries } = loadWorldLibs(data, extraFiles, plugins);
  const lines = worldProblems(libraries, loaded, loaded.info?.id).map((p) => {
    const file =
      p.file && p.file !== GENERATED_PACKAGE_FILE ? `[${p.file}] ` : "";
    return `- ${file}${problemIssue(p, p.item).message}`;
  });
  return [...new Set(lines)];
}
