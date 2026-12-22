/**
 * `covel rules` command: list rules with status, plain-language summaries and
 * per-rule errors; translate with `--model` (re-reading the directory before
 * merging); or confirm pending rules with `--confirm` after checking them.
 * Writes only `covel.lock.yaml`, atomically via temp file + rename.
 */
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  buildLibrary,
  checkLockRules,
  confirmRules,
  describeRule,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  pickPlainLanguage,
  translateRules,
  type ConfirmFailure,
  type Library,
  type LoadedPackage,
  type Model,
  type PackageFiles,
  type PlainLanguage,
  type RuleFindings,
  type RuleStatus,
} from "@covel/core";
import { formatProblem } from "./check.js";
import { modelFromSlot } from "./model.js";
import { readPackageDir } from "./read-dir.js";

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

  let targetFiles: PackageFiles;
  let withPkgs: LoadedPackage[];
  try {
    targetFiles = readPackageDir(options.dir);
    withPkgs = (options.withDirs ?? []).map((dir) =>
      loadPackage(readPackageDir(dir)),
    );
  } catch (err) {
    return { exitCode: 1, stdout: "", stderr: errorText(err) };
  }

  const targetPkg = loadPackage(targetFiles);
  if (!targetPkg.info) {
    const errs = targetPkg.problems
      .filter((p) => p.level === "error")
      .map((p) => formatProblem(p, options.dir));
    return {
      exitCode: 1,
      stdout: "",
      stderr: errs.join("\n") || "package.yaml is missing or invalid",
    };
  }

  const lockPath = path.join(path.resolve(options.dir), LOCK_FILE);
  const cmdBase = formatRulesCommand(options.dir, options.withDirs);

  if (wantsConfirm) {
    const parsed = parseConfirmSelector(options.confirm!);
    if (!parsed.ok) return { exitCode: 1, stdout: "", stderr: parsed.error };

    const confirmed = confirmRules(targetFiles, parsed.selector, withPkgs);
    if (!confirmed.ok) {
      const lang = packageUiLanguage(targetPkg);
      const stderr = confirmed.failures
        ? formatConfirmFailures(confirmed.failures, cmdBase, lang)
        : confirmed.error;
      return { exitCode: 1, stdout: "", stderr };
    }
    if (confirmed.changed) {
      const writeErr = tryWriteAtomic(lockPath, confirmed.lockYaml);
      if (writeErr) return { exitCode: 1, stdout: "", stderr: writeErr };
    }

    const updatedFiles = confirmed.changed
      ? new Map([...targetFiles, [LOCK_FILE, confirmed.lockYaml]])
      : targetFiles;
    const lib = buildLibrary([confirmed.package, ...withPkgs], {
      code: "unchecked",
    });
    const found = checkLockRules(updatedFiles, withPkgs);
    const lang = packageUiLanguage(confirmed.package);
    const out: string[] = [];

    if (confirmed.confirmed.length > 0) {
      out.push(
        formatConfirmedListing(
          confirmed.package,
          lib,
          found,
          confirmed.confirmed,
        ),
      );
      out.push(
        lang === "zh"
          ? `已确认第 ${confirmed.confirmed.join("、")} 条，已更新 ${LOCK_FILE}。`
          : `Confirmed rule(s) ${confirmed.confirmed.join(", ")} and updated ${LOCK_FILE}.`,
      );
    } else {
      out.push(formatRulesListing(confirmed.package, lib, found));
      out.push(
        lang === "zh" ? "没有待确认的规则。" : "No pending rules to confirm.",
      );
    }
    return {
      exitCode: 0,
      stdout: out.filter(Boolean).join("\n\n"),
      stderr: "",
    };
  }

  if (wantsTranslate) {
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

    // Re-read the directory before merging so concurrent confirmations/edits are respected.
    let finalFiles = targetFiles;
    let finalPkg = targetPkg;
    let finalWithPkgs = withPkgs;

    if (translated.translations.size > 0 || translated.errors.length === 0) {
      try {
        finalFiles = readPackageDir(options.dir);
        finalWithPkgs = (options.withDirs ?? []).map((dir) =>
          loadPackage(readPackageDir(dir)),
        );
      } catch (err) {
        return { exitCode: 1, stdout: "", stderr: errorText(err), requests };
      }

      const merged = mergeRuleLock({
        files: finalFiles,
        withPackages: finalWithPkgs,
        translations: translated.translations,
      });
      if (!merged.ok) {
        return { exitCode: 1, stdout: "", stderr: merged.error, requests };
      }
      if (merged.changed) {
        const writeErr = tryWriteAtomic(lockPath, merged.lockYaml);
        if (writeErr)
          return { exitCode: 1, stdout: "", stderr: writeErr, requests };
        finalFiles = new Map([...finalFiles, [LOCK_FILE, merged.lockYaml]]);
      }
      finalPkg = merged.package;
    }

    const lib = buildLibrary([finalPkg, ...finalWithPkgs], {
      code: "unchecked",
    });
    const found = checkLockRules(finalFiles, finalWithPkgs);
    const lang = packageUiLanguage(finalPkg);
    const footer: string[] = [
      lang === "zh"
        ? `已使用 ${requests} 次请求。`
        : `Used ${requests} ${requests === 1 ? "request" : "requests"}.`,
    ];
    if (finalPkg.rules.some((r) => r.status === "pending")) {
      footer.push(
        lang === "zh"
          ? `确认请运行：${cmdBase} --confirm all（或指定编号，如 --confirm 1,3）`
          : `To confirm, run: ${cmdBase} --confirm all (or specific numbers, e.g. --confirm 1,3)`,
      );
    }
    const listing = formatRulesListing(finalPkg, lib, found);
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

  // List-only mode: no network, no file writes.
  const lockErrors = targetPkg.problems.filter(
    (p) => p.level === "error" && p.file === LOCK_FILE,
  );
  const lib = buildLibrary([targetPkg, ...withPkgs], { code: "unchecked" });
  const found = checkLockRules(targetFiles, withPkgs);
  const stdout = formatRulesListing(targetPkg, lib, found);
  if (lockErrors.length > 0) {
    return {
      exitCode: 1,
      stdout,
      stderr: lockErrors.map((p) => formatProblem(p, options.dir)).join("\n"),
    };
  }
  return { exitCode: 0, stdout, stderr: "" };
}

function quoteArg(arg: string): string {
  return /^[\w./:@%+=,-]+$/.test(arg) ? arg : JSON.stringify(arg);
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
    const head = zh
      ? `第 ${f.number} 条不能确认（${f.sentence}）：`
      : `Rule #${f.number} cannot be confirmed (${f.sentence}):`;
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

function packageUiLanguage(pkg: LoadedPackage): PlainLanguage {
  const sample = pkg.rules.map((r) => r.sentence).join(" ");
  return pickPlainLanguage(pkg.info?.language, sample);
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

function formatRuleBlock(
  index: number,
  pkg: LoadedPackage,
  lib: Library,
  found: ReadonlyMap<number, RuleFindings>,
): string {
  const info = pkg.info!;
  const rule = pkg.rules[index]!;
  const findings = found.get(index);
  const lang = pickPlainLanguage(info.language, rule.sentence);
  const lines = [
    `${index + 1}. [${statusLabel(rule.status, lang)}] ${rule.sentence}`,
  ];

  if (rule.status === "missing" && rule.missing) {
    const cleanMissing = rule.missing.replace(/\s+/g, " ").trim();
    lines.push(
      lang === "zh"
        ? `   缺少：${cleanMissing}`
        : `   Missing: ${cleanMissing}`,
    );
  } else if (rule.items.length > 0) {
    const plain = describeRule(rule, {
      library: lib,
      package: pkg,
      packageId: info.id,
      language: info.language,
      stuck: findings?.stuck,
    });
    if (plain) {
      for (const line of plain.split("\n")) lines.push(`   ${line}`);
    }
  }

  for (const err of findings?.errors ?? []) {
    lines.push(lang === "zh" ? `   错误：${err}` : `   Error: ${err}`);
  }
  return lines.join("\n");
}

function formatRulesListing(
  pkg: LoadedPackage,
  lib: Library,
  found: ReadonlyMap<number, RuleFindings>,
): string {
  const info = pkg.info!;
  const uiLang = packageUiLanguage(pkg);
  if (pkg.rules.length === 0) {
    return uiLang === "zh"
      ? `${info.id} 中没有规则。`
      : `No rules in ${info.id}.`;
  }
  return pkg.rules
    .map((_, i) => formatRuleBlock(i, pkg, lib, found))
    .join("\n");
}

/** Shows newly confirmed rules first, followed by any remaining rules. */
function formatConfirmedListing(
  pkg: LoadedPackage,
  lib: Library,
  found: ReadonlyMap<number, RuleFindings>,
  confirmedNums: readonly number[],
): string {
  const uiLang = packageUiLanguage(pkg);
  const confirmedSet = new Set(confirmedNums);
  const newlyActive = confirmedNums.map((num) =>
    formatRuleBlock(num - 1, pkg, lib, found),
  );
  const others: string[] = [];
  for (let i = 0; i < pkg.rules.length; i++) {
    if (!confirmedSet.has(i + 1)) {
      others.push(formatRuleBlock(i, pkg, lib, found));
    }
  }
  const sections = [
    `${uiLang === "zh" ? "刚生效的规则：" : "Now in force:"}\n${newlyActive.join("\n")}`,
  ];
  if (others.length > 0) {
    sections.push(
      `${uiLang === "zh" ? "其余规则：" : "Other rules:"}\n${others.join("\n")}`,
    );
  }
  return sections.join("\n\n");
}

/** Writes to a hidden temp file in the same directory, then renames into place. */
function tryWriteAtomic(filePath: string, content: string): string | undefined {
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
