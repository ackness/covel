/**
 * What one save does to the folder: the new record and the hand edits on disk
 * become one package. Nothing is written here.
 */
import type { PlainLanguage } from "../rules/index.js";
import type { LoadedPackage, PackageFiles, TypeItem } from "../types.js";
import { say } from "./choices.js";
import {
  exposedSecretThings,
  isRecordReady,
  loadPackageLibs,
  problemIssue,
  worldProblems,
} from "./draft-check.js";
import {
  mergeCode,
  mergePackageData,
  samePackageData,
  syncConflicts,
  type PackageData,
} from "./merge.js";
import { derivePackageData, formatPackageYaml } from "./record.js";
import { secretLeakProblems } from "./secret-leak.js";
import { GENERATED_PACKAGE_FILE, type CreateRecord } from "./types.js";

export interface PackagePlan {
  /** Confirmations were about another package, so they go before anything else. */
  readonly unconfirm: boolean;
  readonly write?: {
    /** Saved first, so that a run cut off in between is not taken for hand edits. */
    readonly before: CreateRecord;
    readonly packageYaml?: string;
    /** New `code/index.js` text to write, or `null` to delete an obsolete file. */
    readonly code?: string | null;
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
  /** Current `code/index.js` on disk; absent on `--overwrite` or when no file exists. */
  readonly diskCode?: string;
  /** Raw `code/index.js` existence/text even on `--overwrite`, to detect actual changes. */
  readonly rawDiskCode?: string;
  readonly extraFiles: PackageFiles;
  readonly plugins: readonly LoadedPackage[];
  readonly lang: PlainLanguage;
}): PackagePlan {
  const { last, disk, diskText, diskCode, extraFiles, plugins, lang } = opts;
  const rawDiskCode = opts.rawDiskCode ?? diskCode;
  const { was, wasCode, conflicts: _conflicts, ...record } = opts.record;
  const base = was ?? last?.was ?? (last && derivePackageData(last));
  const baseCode =
    was !== undefined
      ? wasCode
      : last?.was !== undefined
        ? last.wasCode
        : last?.code;
  const withWas = (r: CreateRecord): CreateRecord => ({
    ...r,
    was: base ?? { items: [] },
    ...(baseCode !== undefined ? { wasCode: baseCode } : {}),
  });
  // Of a package that no record made, everything counts as written by hand.
  const behind: CreateRecord =
    diskText === undefined && rawDiskCode === undefined
      ? record
      : withWas(record);
  if (!isRecordReady(record)) return { unconfirm: false, record: behind };

  const next = derivePackageData(record);
  const merged =
    disk && base
      ? mergePackageData(base, disk, next)
      : { data: next, conflicts: [] };
  const codeMerge =
    (disk !== undefined || diskCode !== undefined) &&
    (base !== undefined || diskCode !== undefined)
      ? mergeCode(baseCode, diskCode, record.code)
      : { code: record.code };
  const allConflicts = [
    ...merged.conflicts,
    ...(codeMerge.conflict ? [codeMerge.conflict] : []),
  ];
  if (allConflicts.length > 0) {
    const open = syncConflicts(
      last?.conflicts,
      allConflicts,
      record.nextNumber,
    );
    return { unconfirm: false, record: { ...behind, ...open } };
  }

  const packageYaml = formatPackageYaml(merged.data);
  const pkgChanged = !(disk
    ? samePackageData(merged.data, disk)
    : packageYaml === diskText);
  const codeChanged = codeMerge.code !== rawDiskCode;
  if (!pkgChanged && !codeChanged)
    return {
      unconfirm:
        base === undefined ||
        !samePackageData(base, next) ||
        baseCode !== record.code,
      record,
    };
  const problems = mergedProblems(
    merged.data,
    disk,
    extraFiles,
    plugins,
    codeMerge.code !== undefined,
    diskCode !== undefined,
  );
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
  const before = codeChanged && pkgChanged ? withWas(record) : behind;
  return {
    unconfirm: true,
    write: {
      before,
      ...(pkgChanged ? { packageYaml } : {}),
      ...(codeChanged ? { code: codeMerge.code ?? null } : {}),
    },
    record,
  };
}

/**
 * What is wrong with the merged package. Each side may be fine alone: one gives
 * a thing to the player, the other makes it a secret. A secret that the package
 * on disk gives away already is the author's own doing.
 */
function mergedProblems(
  merged: PackageData,
  disk: PackageData | undefined,
  extraFiles: PackageFiles,
  plugins: readonly LoadedPackage[],
  mergedHasCode: boolean,
  diskHasCode: boolean,
): string[] {
  const types = plugins.flatMap((p) =>
    p.items.filter((i): i is TypeItem => i.type === "type"),
  );
  const read = (data: PackageData, hasCode: boolean) => {
    const { loaded, alone, libraries, extraSecrets } = loadPackageLibs(
      data,
      extraFiles,
      plugins,
      hasCode,
    );
    const id = loaded.info?.id ?? "";
    const describe = (issue: { file?: string; message: string }) =>
      `- ${issue.file && issue.file !== GENERATED_PACKAGE_FILE ? `[${issue.file}] ` : ""}${issue.message}`;
    return {
      errors: worldProblems(libraries, loaded, id).map((p) =>
        describe(problemIssue(p, p.item)),
      ),
      exposed: [
        ...exposedSecretThings(loaded, alone, id),
        ...secretLeakProblems(loaded, types, extraSecrets).map((p) =>
          problemIssue(p, p.item),
        ),
      ].map(describe),
    };
  };
  const { errors, exposed } = read(merged, mergedHasCode);
  const known = new Set(
    disk && exposed.length > 0 ? read(disk, diskHasCode).exposed : [],
  );
  return [...new Set([...errors, ...exposed.filter((e) => !known.has(e))])];
}
