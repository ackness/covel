/**
 * `covel rules` command: list rules and item effects with status, plain-language
 * summaries and per-entry errors; translate with `--model` (re-reading the
 * directory before merging under a package lock); or confirm pending entries
 * with `--confirm` after checking them. Writes only `covel.lock.yaml`,
 * atomically via temp file + rename and within the package file size limit.
 */
import path from "node:path";
import {
  confirmRules,
  formatDuplicateGiveHints,
  formatRuleListing,
  formatRuleSentenceBlock,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  modelSlotNote,
  parseCreateRecord,
  pickPlainLanguage,
  quoteShellArg,
  RECORD_FILE,
  translateRules,
  validateRecordPluginTypes,
  type ConfirmFailure,
  type LoadedPackage,
  type Model,
  type PackageFiles,
  type PlainLanguage,
  type Problem,
  type RuleLockInspection,
} from "@covel/core";
import { formatProblem } from "./check.js";
import { formatPostConfirmMessage, resolveOrigPlugins } from "./create.js";
import { acquirePackageLock, writeFileAtomic, type FileLock } from "./lock.js";
import { modelFromSlot } from "./model.js";
import {
  checkPackageFileLimit,
  MAX_PACKAGE_FILE_BYTES,
  readFileChecked,
  readPackageDir,
  readPackageDirStats,
  type PackageDirSnapshot,
} from "./read-dir.js";

export interface RulesOptions {
  readonly dir: string;
  readonly withDirs?: readonly string[];
  readonly modelSlot?: string;
  readonly configPath?: string;
  readonly confirm?: string;
  /** Injected model for tests (skips llm.toml loading). */
  readonly model?: Model;
  readonly signal?: AbortSignal;
}

export interface RulesResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
  readonly requests?: number;
}

/**
 * Refuses writes/confirmations when `idea.record.yaml` is broken or marks an
 * interrupted `covel create` package write. Missing record is fine (hand-authored worlds).
 */
function checkCreateRecordWritable(
  dir: string,
  withPkgs?: readonly LoadedPackage[],
): string | undefined {
  const recPath = path.join(path.resolve(dir), RECORD_FILE);
  const bad = (msg: string) =>
    `${msg}. Refusing to modify ${LOCK_FILE}; fix or remove ${RECORD_FILE} first.`;
  let text: string;
  try {
    text = readFileChecked(recPath, RECORD_FILE).text;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return bad(errorText(err));
  }
  const parsed = parseCreateRecord(text);
  if (!parsed.ok) return bad(parsed.error);
  if (parsed.record.writing) {
    return `Package write is in progress or was interrupted; run \`covel create ${quoteShellArg(dir)}\` first before running \`covel rules\`.`;
  }
  if (withPkgs !== undefined && Object.keys(parsed.record.plugins).length > 0) {
    const { missing, origTypes, changedPlugins } = resolveOrigPlugins(
      parsed.record,
      withPkgs,
    );
    if (missing.length > 0) {
      return `Missing plugin(s) ${missing.join(", ")} recorded in ${RECORD_FILE}; pass them with --with <dir>.`;
    }
    const typeErr = validateRecordPluginTypes(
      parsed.record,
      origTypes,
      changedPlugins,
    );
    if (typeErr) return bad(typeErr);
  }
  return undefined;
}

export async function runRules(options: RulesOptions): Promise<RulesResult> {
  const wantsTranslate =
    options.modelSlot !== undefined || options.model !== undefined;
  const wantsConfirm = options.confirm !== undefined;
  if (wantsTranslate && wantsConfirm) {
    return {
      exitCode: 1,
      stdout: "",
      stderr:
        "Cannot combine --confirm with --model: review the translated rules first, then run --confirm.",
    };
  }

  const withDirs = options.withDirs ?? [];
  const lockPath = path.join(path.resolve(options.dir), LOCK_FILE);
  const cmdBase = formatRulesCommand(options.dir, withDirs);

  if (wantsConfirm) {
    const parsed = parseConfirmSelector(options.confirm!);
    if (!parsed.ok) return { exitCode: 1, stdout: "", stderr: parsed.error };

    // Validate the package directory and unfinished create writes before taking any lock.
    try {
      readPackageDir(options.dir);
    } catch (err) {
      return { exitCode: 1, stdout: "", stderr: errorText(err) };
    }
    const midWriteBefore = checkCreateRecordWritable(options.dir);
    if (midWriteBefore) {
      return { exitCode: 1, stdout: "", stderr: midWriteBefore };
    }

    let fileLock: FileLock;
    try {
      fileLock = await acquirePackageLock(options.dir, options.signal);
    } catch (err) {
      if (options.signal?.aborted) throw err;
      return { exitCode: 1, stdout: "", stderr: errorText(err) };
    }

    let updatedFiles: PackageFiles;
    let withPkgs: LoadedPackage[];
    let confirmedNums: readonly number[];
    try {
      const inputs = readPackageInputs(options.dir, withDirs);
      if (!inputs.ok) return { exitCode: 1, stdout: "", stderr: inputs.error };
      const { targetFiles } = inputs;
      withPkgs = inputs.withPkgs;
      const midWriteLocked = checkCreateRecordWritable(options.dir, withPkgs);
      if (midWriteLocked) {
        return { exitCode: 1, stdout: "", stderr: midWriteLocked };
      }

      const confirmed = confirmRules(targetFiles, parsed.selector, withPkgs);
      if (!confirmed.ok) {
        if (confirmed.loadErrors) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: formatDirLoadErrors(
              confirmed.loadErrors,
              options.dir,
              inputs.targetPkg,
              withDirs,
              withPkgs,
            ).join("\n"),
          };
        }
        const pre = inspectRuleLock(targetFiles, withPkgs);
        const lang = packageUiLanguage(pre);
        const stderr = confirmed.failures
          ? formatConfirmFailures(
              confirmed.failures,
              cmdBase,
              options.configPath,
              lang,
            )
          : confirmed.error;
        return { exitCode: 1, stdout: "", stderr };
      }
      if (confirmed.changed) {
        const limitErr = checkPackageFileLimit(inputs.targetSnap, [LOCK_FILE]);
        if (limitErr) return { exitCode: 1, stdout: "", stderr: limitErr };
        const writeErr = tryWriteAtomic(lockPath, confirmed.lockYaml);
        if (writeErr) return { exitCode: 1, stdout: "", stderr: writeErr };
      }
      updatedFiles = confirmed.changed
        ? new Map([...targetFiles, [LOCK_FILE, confirmed.lockYaml]])
        : targetFiles;
      confirmedNums = confirmed.confirmed;
    } finally {
      fileLock.release();
    }

    const inspection = inspectRuleLock(updatedFiles, withPkgs);
    const lang = packageUiLanguage(inspection);
    const hasEffects = inspection.sentences.some((s) => s.kind === "effect");
    const out: string[] = [];

    if (confirmedNums.length > 0) {
      out.push(formatConfirmedListing(inspection, confirmedNums));
      out.push(
        formatPostConfirmMessage({
          dir: options.dir,
          withDirs,
          withPkgs,
          inspection,
          confirmedNums,
          lang,
          configPath: options.configPath,
        }),
      );
    } else {
      out.push(formatRuleListing(inspection));
      out.push(
        lang === "zh"
          ? hasEffects
            ? "没有待确认的规则或效果。"
            : "没有待确认的规则。"
          : hasEffects
            ? "No pending rules or effects to confirm."
            : "No pending rules to confirm.",
      );
    }
    const unloaded = formatInactiveHint(inspection, lang);
    if (unloaded) out.push(unloaded);
    return {
      exitCode: 0,
      stdout: out.filter(Boolean).join("\n\n"),
      stderr: "",
    };
  }

  const initial = readPackageInputs(options.dir, withDirs);
  if (!initial.ok) return { exitCode: 1, stdout: "", stderr: initial.error };
  const { targetFiles, targetPkg, withPkgs } = initial;

  if (wantsTranslate) {
    const midWriteBefore = checkCreateRecordWritable(options.dir, withPkgs);
    if (midWriteBefore) {
      return { exitCode: 1, stdout: "", stderr: midWriteBefore, requests: 0 };
    }
    const pre = inspectRuleLock(targetFiles, withPkgs);
    if (pre.loadErrors.length > 0) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: formatDirLoadErrors(
          pre.loadErrors,
          options.dir,
          targetPkg,
          withDirs,
          withPkgs,
        ).join("\n"),
        requests: 0,
      };
    }

    let requests = 0;
    let model: Model;
    try {
      if (options.model) {
        const base = options.model;
        model = (req) => {
          requests++;
          return base(req);
        };
      } else {
        model = modelFromSlot(options.modelSlot!, options.configPath, {
          onRequest: () => {
            requests++;
          },
        });
      }
    } catch (err) {
      return { exitCode: 1, stdout: "", stderr: errorText(err) };
    }

    let translated;
    try {
      translated = await translateRules({
        files: targetFiles,
        withPackages: withPkgs,
        model,
        signal: options.signal,
      });
    } catch (err) {
      if (options.signal?.aborted) throw err;
      return { exitCode: 1, stdout: "", stderr: errorText(err), requests };
    }

    // Re-read, merge, and atomically write inside the package lock only when there is something to write.
    let finalFiles = targetFiles;
    let finalWithPkgs = withPkgs;

    const dryMerge =
      translated.translations.size > 0 || translated.errors.length === 0
        ? mergeRuleLock({
            files: targetFiles,
            withPackages: withPkgs,
            translations: translated.translations,
          })
        : undefined;
    const needsWrite = dryMerge ? !dryMerge.ok || dryMerge.changed : false;

    if (needsWrite) {
      let fileLock: FileLock;
      try {
        fileLock = await acquirePackageLock(options.dir, options.signal);
      } catch (err) {
        if (options.signal?.aborted) throw err;
        return { exitCode: 1, stdout: "", stderr: errorText(err), requests };
      }

      try {
        const reread = readPackageInputs(options.dir, withDirs);
        if (!reread.ok) {
          return { exitCode: 1, stdout: "", stderr: reread.error, requests };
        }
        finalFiles = reread.targetFiles;
        finalWithPkgs = reread.withPkgs;
        const midWriteLocked = checkCreateRecordWritable(
          options.dir,
          finalWithPkgs,
        );
        if (midWriteLocked) {
          return { exitCode: 1, stdout: "", stderr: midWriteLocked, requests };
        }

        const merged = mergeRuleLock({
          files: finalFiles,
          withPackages: finalWithPkgs,
          translations: translated.translations,
        });
        if (!merged.ok) {
          const stderr = merged.loadErrors
            ? formatDirLoadErrors(
                merged.loadErrors,
                options.dir,
                reread.targetPkg,
                withDirs,
                finalWithPkgs,
              ).join("\n")
            : merged.error;
          return { exitCode: 1, stdout: "", stderr, requests };
        }
        if (merged.changed) {
          const limitErr = checkPackageFileLimit(reread.targetSnap, [
            LOCK_FILE,
          ]);
          if (limitErr) {
            return { exitCode: 1, stdout: "", stderr: limitErr, requests };
          }
          const writeErr = tryWriteAtomic(lockPath, merged.lockYaml);
          if (writeErr)
            return { exitCode: 1, stdout: "", stderr: writeErr, requests };
          finalFiles = new Map([...finalFiles, [LOCK_FILE, merged.lockYaml]]);
        }
      } finally {
        fileLock.release();
      }
    }

    const inspection = inspectRuleLock(finalFiles, finalWithPkgs);
    const lang = packageUiLanguage(inspection);
    const footer: string[] = [
      lang === "zh"
        ? `已使用 ${requests} 次请求。`
        : `Used ${requests} ${requests === 1 ? "request" : "requests"}.`,
    ];
    if (inspection.sentences.some((s) => s.status === "pending")) {
      const configFlag = options.configPath
        ? ` --config ${quoteShellArg(options.configPath)}`
        : "";
      const confirmCmd = `${cmdBase} --confirm all${configFlag}`;
      footer.push(
        lang === "zh"
          ? `确认请运行：${confirmCmd}\n也可以只确认几条，把 all 换成编号，例如 --confirm 1,3`
          : `To confirm, run: ${confirmCmd}\nOr confirm specific entries by replacing all with numbers, e.g. --confirm 1,3`,
      );
    }
    const unloaded = formatInactiveHint(inspection, lang);
    if (unloaded) footer.push(unloaded);
    const listing = formatRuleListing(inspection);
    const stdout = [listing, footer.join("\n")].filter(Boolean).join("\n\n");
    const stderr =
      translated.errors.length > 0
        ? translated.errors
            .map((e) => `Translation batch failed: ${e}`)
            .join("\n")
        : "";
    return {
      exitCode: translated.errors.length > 0 ? 1 : 0,
      stdout,
      stderr,
      requests,
    };
  }

  // List-only mode: no network, no file writes; surface lock or source load errors on stderr.
  const lockErrors = targetPkg.problems
    .filter((p) => p.level === "error" && p.file === LOCK_FILE)
    .map((p) => formatProblem(p, options.dir));
  const inspection = inspectRuleLock(targetFiles, withPkgs);
  const loadErrors = formatDirLoadErrors(
    inspection.loadErrors,
    options.dir,
    targetPkg,
    withDirs,
    withPkgs,
  );
  const lang = packageUiLanguage(inspection);
  const listing = formatRuleListing(inspection);
  const unloaded = formatInactiveHint(inspection, lang);
  const stdout = [listing, unloaded].filter(Boolean).join("\n\n");
  const stderrLines = [...lockErrors, ...loadErrors];
  if (stderrLines.length > 0) {
    return { exitCode: 1, stdout, stderr: stderrLines.join("\n") };
  }
  return { exitCode: 0, stdout, stderr: "" };
}

function readPackageInputs(
  dir: string,
  withDirs: readonly string[],
):
  | {
      readonly ok: true;
      readonly targetSnap: PackageDirSnapshot;
      readonly targetFiles: PackageFiles;
      readonly targetPkg: LoadedPackage;
      readonly withPkgs: LoadedPackage[];
    }
  | { readonly ok: false; readonly error: string } {
  let targetSnap: PackageDirSnapshot;
  let withPkgs: LoadedPackage[];
  try {
    targetSnap = readPackageDirStats(dir);
    withPkgs = withDirs.map((d) => loadPackage(readPackageDir(d)));
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
  const targetFiles = targetSnap.files;
  const targetPkg = loadPackage(targetFiles);
  if (!targetPkg.info) {
    const errs = targetPkg.problems
      .filter((p) => p.level === "error")
      .map((p) => formatProblem(p, dir));
    return {
      ok: false,
      error: errs.join("\n") || "package.yaml is missing or invalid",
    };
  }
  return { ok: true, targetSnap, targetFiles, targetPkg, withPkgs };
}

function formatDirLoadErrors(
  errors: readonly Problem[],
  dir: string,
  targetPkg: LoadedPackage,
  withDirs: readonly string[],
  withPkgs: readonly LoadedPackage[],
): string[] {
  const tagOf = (pkg: LoadedPackage, pkgDir: string) =>
    pkg.info?.id ?? path.basename(path.resolve(pkgDir));
  // Match `--with` problems by object identity so even broken-manifest packages get their directory path.
  const byProblem = new Map<Problem, { dir: string; tag: string }>();
  for (let i = 0; i < withPkgs.length; i++) {
    const wp = withPkgs[i]!;
    const owner = { dir: withDirs[i]!, tag: tagOf(wp, withDirs[i]!) };
    for (const p of wp.problems) byProblem.set(p, owner);
  }
  const targetOwner = { dir, tag: tagOf(targetPkg, dir) };
  return errors.map((p) => {
    const owner = byProblem.get(p) ?? targetOwner;
    return `[${owner.tag}] ${formatProblem(p, owner.dir)}`;
  });
}

function formatRulesCommand(dir: string, withDirs?: readonly string[]): string {
  const withFlags = (withDirs ?? [])
    .map((d) => ` --with ${quoteShellArg(d)}`)
    .join("");
  return `covel rules ${quoteShellArg(dir)}${withFlags}`;
}

function formatConfirmFailures(
  failures: readonly ConfirmFailure[],
  cmdBase: string,
  configPath: string | undefined,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const blocks = failures.map((f) => {
    const label = f.kind === "effect" ? "Effect" : "Rule";
    const head = zh
      ? `第 ${f.number} 条不能确认（${f.sentence}）：`
      : `${label} #${f.number} cannot be confirmed (${f.sentence}):`;
    return [head, ...f.errors.map((e) => `  - ${e}`)].join("\n");
  });
  const needsWith = failures.some((f) =>
    f.errors.some((e) => e.includes("stays inactive")),
  );
  const configFlag = configPath ? ` --config ${quoteShellArg(configPath)}` : "";
  const modelCmd = `${cmdBase} --model ${zh ? "<模型>" : "<model>"}${configFlag}`;
  const next = zh
    ? needsWith
      ? `请用 --with <目录> 提供缺少的依赖包，或修正后重译：${modelCmd}\n${modelSlotNote(lang)}`
      : `请修正包内容或重新翻译后再确认：${modelCmd}\n${modelSlotNote(lang)}`
    : needsWith
      ? `Pass missing dependencies with --with <dir>, or fix and re-translate: ${modelCmd}\n${modelSlotNote(lang)}`
      : `Fix the package or re-translate before confirming: ${modelCmd}\n${modelSlotNote(lang)}`;
  return [...blocks, next].join("\n");
}

function parseConfirmSelector(
  raw: string,
):
  | { readonly ok: true; readonly selector: "all" | readonly number[] }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: '--confirm needs "all" or rule numbers like "1,3"',
    };
  }
  if (trimmed.toLowerCase() === "all") {
    return { ok: true, selector: "all" };
  }
  const nums: number[] = [];
  for (const part of trimmed.split(",")) {
    const p = part.trim();
    if (!/^\d+$/.test(p) || Number(p) < 1) {
      return {
        ok: false,
        error: `invalid rule number "${p}" in --confirm (use "all" or positive numbers like "1,3")`,
      };
    }
    nums.push(Number(p));
  }
  return { ok: true, selector: nums };
}

function packageUiLanguage(inspection: RuleLockInspection): PlainLanguage {
  const sample = inspection.sentences.map((s) => s.sentence).join(" ");
  return pickPlainLanguage(inspection.package.info?.language, sample);
}

/** Shows newly confirmed entries first, followed by any remaining entries. */
function formatConfirmedListing(
  inspection: RuleLockInspection,
  confirmedNums: readonly number[],
): string {
  const uiLang = packageUiLanguage(inspection);
  const hasEffects = inspection.sentences.some((s) => s.kind === "effect");
  const confirmedSet = new Set(confirmedNums);
  const newlyActive = confirmedNums.map((num) =>
    formatRuleSentenceBlock(num - 1, inspection),
  );
  const others: string[] = [];
  for (let i = 0; i < inspection.sentences.length; i++) {
    if (!confirmedSet.has(i + 1)) {
      others.push(formatRuleSentenceBlock(i, inspection));
    }
  }
  const activeHead = uiLang === "zh" ? "刚确认的：" : "Just confirmed:";
  const otherHead =
    uiLang === "zh"
      ? hasEffects
        ? "其余："
        : "其余规则："
      : hasEffects
        ? "Others:"
        : "Other rules:";
  const sections = [`${activeHead}\n${newlyActive.join("\n")}`];
  if (others.length > 0) {
    sections.push(`${otherHead}\n${others.join("\n")}`);
  }
  const dupHints = formatDuplicateGiveHints(inspection, uiLang);
  if (dupHints.length > 0) {
    sections.push(dupHints.join("\n"));
  }
  return sections.join("\n\n");
}

function formatInactiveHint(
  inspection: RuleLockInspection,
  lang: PlainLanguage,
): string | undefined {
  const n = inspection.inactiveEffects;
  if (n === 0) return undefined;
  const suggests = inspection.missingSuggests;
  if (lang === "zh") {
    const maybe =
      suggests.length > 0 ? `（可能是：${suggests.join("、")}）` : "";
    return `提示：有 ${n} 句效果当前用不上（类型未加载或字段不是效果），译文已保留；需要时用 --with 加上对应插件${maybe}。`;
  }
  const noun = n === 1 ? "effect is" : "effects are";
  const maybe =
    suggests.length > 0 ? ` (possibly: ${suggests.join(", ")})` : "";
  return `Note: ${n} translated ${noun} currently inactive (type not loaded or field is not an effect) and kept as-is; pass the matching plugin with --with${maybe}.`;
}

/** Writes to a hidden temp file in the same directory, then renames into place. */
function tryWriteAtomic(filePath: string, content: string): string | undefined {
  try {
    writeFileAtomic(filePath, content, MAX_PACKAGE_FILE_BYTES);
    return undefined;
  } catch (err) {
    return `Failed to write ${LOCK_FILE}: ${errorText(err)}`;
  }
}

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
