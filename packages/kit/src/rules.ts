/**
 * `covel rules` command: list rules and item effects with status, plain-language
 * summaries and per-entry errors; translate with `--model` (re-reading the
 * directory before merging under a package lock); or confirm pending entries
 * with `--confirm` after checking them. Writes only `covel.lock.yaml`,
 * atomically via temp file + rename and within the package file size limit.
 */
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  confirmRules,
  describeEffect,
  describeRule,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  pickPlainLanguage,
  translateRules,
  type ConfirmFailure,
  type LoadedPackage,
  type Model,
  type PackageFiles,
  type PlainLanguage,
  type Problem,
  type RuleLockInspection,
  type RuleStatus,
} from "@covel/core";
import { formatProblem, quoteArg } from "./check.js";
import { lockFile, type FileLock } from "./lock.js";
import { modelFromSlot } from "./model.js";
import { MAX_PACKAGE_FILE_BYTES, readPackageDir } from "./read-dir.js";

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

const LOCK_RETRY_MS = 100;
const LOCK_WAIT_MS = 5_000;
let tmpSeq = 0;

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

    // Validate the package directory before creating any lock file inside it.
    try {
      readPackageDir(options.dir);
    } catch (err) {
      return { exitCode: 1, stdout: "", stderr: errorText(err) };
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
          ? formatConfirmFailures(confirmed.failures, cmdBase, lang)
          : confirmed.error;
        return { exitCode: 1, stdout: "", stderr };
      }
      if (confirmed.changed) {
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
        lang === "zh"
          ? `已确认第 ${confirmedNums.join("、")} 条，已更新 ${LOCK_FILE}。`
          : hasEffects
            ? `Confirmed #${confirmedNums.join(", #")} and updated ${LOCK_FILE}.`
            : `Confirmed rule(s) ${confirmedNums.join(", ")} and updated ${LOCK_FILE}.`,
      );
    } else {
      out.push(formatSentencesListing(inspection));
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

    // Re-read, merge, and atomically write inside the package lock so concurrent confirmations cannot be lost.
    let finalFiles = targetFiles;
    let finalWithPkgs = withPkgs;

    if (translated.translations.size > 0 || translated.errors.length === 0) {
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
      footer.push(
        lang === "zh"
          ? `确认请运行：${cmdBase} --confirm all（或指定编号，如 --confirm 1,3）`
          : `To confirm, run: ${cmdBase} --confirm all (or specific numbers, e.g. --confirm 1,3)`,
      );
    }
    const unloaded = formatInactiveHint(inspection, lang);
    if (unloaded) footer.push(unloaded);
    const listing = formatSentencesListing(inspection);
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
  const listing = formatSentencesListing(inspection);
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
      readonly targetFiles: PackageFiles;
      readonly targetPkg: LoadedPackage;
      readonly withPkgs: LoadedPackage[];
    }
  | { readonly ok: false; readonly error: string } {
  let targetFiles: PackageFiles;
  let withPkgs: LoadedPackage[];
  try {
    targetFiles = readPackageDir(dir);
    withPkgs = withDirs.map((d) => loadPackage(readPackageDir(d)));
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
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
  return { ok: true, targetFiles, targetPkg, withPkgs };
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

async function acquirePackageLock(
  dir: string,
  signal?: AbortSignal,
): Promise<FileLock> {
  // Dot-prefixed inside the package so readPackageDir ignores it.
  const lockTarget = path.join(path.resolve(dir), ".covel-rules");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Aborted");
    }
    try {
      return lockFile(lockTarget);
    } catch (err) {
      const msg = errorText(err);
      const busy =
        msg.includes("Already locked by running process") ||
        msg.includes("Could not acquire lock");
      if (!busy) throw err;
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(
          `Timed out waiting for package lock (${lockTarget}.lock): ${msg}`,
        );
      }
      await new Promise((r) => setTimeout(r, Math.min(LOCK_RETRY_MS, left)));
    }
  }
}

function formatRulesCommand(dir: string, withDirs?: readonly string[]): string {
  const withFlags = (withDirs ?? [])
    .map((d) => ` --with ${quoteArg(d)}`)
    .join("");
  return `covel rules ${quoteArg(dir)}${withFlags}`;
}

function formatConfirmFailures(
  failures: readonly ConfirmFailure[],
  cmdBase: string,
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
  const next = zh
    ? needsWith
      ? `请用 --with <目录> 提供缺少的依赖包，或修正后重译：${cmdBase} --model <slot>`
      : `请修正包内容或重新翻译后再确认：${cmdBase} --model <slot>`
    : needsWith
      ? `Pass missing dependencies with --with <dir>, or fix and re-translate: ${cmdBase} --model <slot>`
      : `Fix the package or re-translate before confirming: ${cmdBase} --model <slot>`;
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

function statusLabel(status: RuleStatus, lang: PlainLanguage): string {
  if (lang === "zh") {
    switch (status) {
      case "untranslated":
        return "未翻译";
      case "pending":
        return "待确认";
      case "confirmed":
        return "已确认";
      case "missing":
        return "缺东西";
    }
  }
  return status;
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

function formatEffectTitle(
  itemId: string,
  itemName: string,
  inspection: RuleLockInspection,
  lang: PlainLanguage,
): string {
  const name = flat(itemName);
  const duplicate = inspection.package.items.some(
    (other) =>
      other.type === "other" &&
      other.id !== itemId &&
      flat(other.name) === name,
  );
  if (!duplicate) return name;
  return lang === "zh" ? `${name}（${itemId}）` : `${name} (${itemId})`;
}

function formatSentenceBlock(
  index: number,
  inspection: RuleLockInspection,
): string {
  const pkg = inspection.package;
  const lib = inspection.library;
  const info = pkg.info!;
  const sentence = inspection.sentences[index]!;
  const findings = inspection.findings.get(index);
  const lang = pickPlainLanguage(info.language, sentence.sentence);

  const head =
    sentence.kind === "rule"
      ? `${index + 1}. [${statusLabel(sentence.status, lang)}] ${sentence.sentence}`
      : (() => {
          const title = formatEffectTitle(
            sentence.effect.itemId,
            sentence.effect.itemName,
            inspection,
            lang,
          );
          return lang === "zh"
            ? `${index + 1}. [${statusLabel(sentence.status, lang)}] ${title} · ${sentence.effect.field}：${sentence.sentence}`
            : `${index + 1}. [${statusLabel(sentence.status, lang)}] ${title} · ${sentence.effect.field}: ${sentence.sentence}`;
        })();
  const lines = [head];

  if (sentence.status === "missing" && sentence.missing) {
    const cleanMissing = flat(sentence.missing);
    lines.push(
      lang === "zh"
        ? `   缺少：${cleanMissing}`
        : `   Missing: ${cleanMissing}`,
    );
  } else {
    const describeCtx = {
      library: lib,
      package: pkg,
      packageId: info.id,
      language: info.language,
      stuck: findings?.stuck,
    };
    const plain =
      sentence.kind === "rule"
        ? describeRule(sentence.rule, describeCtx)
        : describeEffect(sentence.effect, describeCtx);
    if (plain) {
      for (const line of plain.split("\n")) lines.push(`   ${line}`);
    }
  }

  for (const err of findings?.errors ?? []) {
    lines.push(lang === "zh" ? `   错误：${err}` : `   Error: ${err}`);
  }
  return lines.join("\n");
}

function formatSentencesListing(inspection: RuleLockInspection): string {
  const info = inspection.package.info!;
  const uiLang = packageUiLanguage(inspection);
  if (inspection.sentences.length === 0) {
    return uiLang === "zh"
      ? `${info.id} 中没有规则。`
      : `No rules in ${info.id}.`;
  }
  return inspection.sentences
    .map((_, i) => formatSentenceBlock(i, inspection))
    .join("\n");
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
    formatSentenceBlock(num - 1, inspection),
  );
  const others: string[] = [];
  for (let i = 0; i < inspection.sentences.length; i++) {
    if (!confirmedSet.has(i + 1)) {
      others.push(formatSentenceBlock(i, inspection));
    }
  }
  const activeHead =
    uiLang === "zh"
      ? hasEffects
        ? "刚生效的："
        : "刚生效的规则："
      : "Now in force:";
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
  const bytes = Buffer.byteLength(content, "utf-8");
  if (bytes > MAX_PACKAGE_FILE_BYTES) {
    return `Failed to write ${LOCK_FILE}: result is ${bytes} bytes, exceeding the 1 MB limit (${MAX_PACKAGE_FILE_BYTES} bytes).`;
  }
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`,
  );
  try {
    writeFileSync(tmp, content, "utf-8");
    renameSync(tmp, filePath);
    return undefined;
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort cleanup of temp file.
    }
    return `Failed to write ${LOCK_FILE}: ${errorText(err)}`;
  }
}

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
