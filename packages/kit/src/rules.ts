/**
 * `covel rules` command: list rules and item effects with status, plain-language
 * summaries and per-entry errors; translate with `--model`; or confirm pending
 * entries with `--confirm` after checking them. Writes only `covel.lock.yaml`,
 * holding the package lock from before it reads until it has written.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  confirmRules,
  formatDuplicateGiveHints,
  formatRuleListing,
  formatRuleSentenceBlock,
  formatRulesInactiveNotes,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  modelSlotNote,
  parseCreateRecord,
  pickPlainLanguage,
  quoteShellArg,
  RECORD_FILE,
  say,
  translateRules,
  type ConfirmFailure,
  type LoadedPackage,
  type PackageFiles,
  type PlainLanguage,
  type Problem,
  type RuleLockInspection,
} from "@covel/core";
import { formatProblem } from "./check.js";
import {
  checkWithPackagesActive,
  errorText,
  formatPostConfirmMessage,
  missingRecordPlugins,
  readOrigin,
} from "./authoring.js";
import {
  acquirePackageLock,
  writeFileAtomic,
  type PackageLockOptions,
} from "./lock.js";
import { countedModel, type ModelChoice } from "./model.js";
import {
  checkPackageFileLimit,
  MAX_PACKAGE_FILE_BYTES,
  readFileChecked,
  readPackageDir,
  readPackageDirStats,
  type PackageDirSnapshot,
} from "./read-dir.js";

export interface RulesOptions extends ModelChoice {
  readonly dir: string;
  readonly withDirs?: readonly string[];
  readonly confirm?: string;
  readonly signal?: AbortSignal;
}

export interface RulesResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
  readonly requests?: number;
}

/** One reading of the folder and its `--with` packages. */
interface Inputs {
  readonly snapshot: PackageDirSnapshot;
  readonly files: PackageFiles;
  readonly pkg: LoadedPackage;
  readonly withPkgs: readonly LoadedPackage[];
  readonly lang: PlainLanguage;
}

export async function runRules(options: RulesOptions): Promise<RulesResult> {
  const { confirm, model, modelSlot, signal } = options;
  const wantsModel = modelSlot !== undefined || model !== undefined;
  const used = { requests: 0 };
  try {
    if (wantsModel && confirm !== undefined) {
      throw new Error(
        "Cannot combine --confirm with --model: review the translated rules first, then run --confirm.",
      );
    }
    if (confirm !== undefined) return await confirmPending(options, confirm);
    if (!wantsModel) return list(options);
    return { ...(await translate(options, used)), ...used };
  } catch (err) {
    if (signal?.aborted) throw err;
    const failed = { exitCode: 1, stdout: "", stderr: errorText(err) } as const;
    return wantsModel ? { ...failed, ...used } : failed;
  }
}

/** Offline; writes nothing. */
function list(options: RulesOptions): RulesResult {
  const inputs = readInputs(options);
  const inspection = inspectRuleLock(inputs.files, inputs.withPkgs);
  const errors = [
    ...inputs.pkg.problems
      .filter((p) => p.level === "error" && p.file === LOCK_FILE)
      .map((p) => formatProblem(p, options.dir)),
    ...formatDirLoadErrors(inspection.loadErrors, options, inputs),
  ];
  return {
    exitCode: errors.length > 0 ? 1 : 0,
    stdout: joinSections(
      formatRuleListing(inspection),
      rulesInactiveNotes(options.dir, inspection),
    ),
    stderr: errors.join("\n"),
  };
}

async function translate(
  options: RulesOptions,
  used: { requests: number },
): Promise<RulesResult> {
  const { inputs, errors } = await locked(options, async () => {
    const before = readWritableInputs(options);
    const { loadErrors } = inspectRuleLock(before.files, before.withPkgs);
    if (loadErrors.length > 0) {
      throw new Error(
        formatDirLoadErrors(loadErrors, options, before).join("\n"),
      );
    }
    const { translations, errors } = await translateRules({
      files: before.files,
      withPackages: before.withPkgs,
      model: countedModel(options, () => used.requests++),
      signal: options.signal,
    });
    if (translations.size === 0 && errors.length > 0)
      return { inputs: before, errors };

    // The author may have edited the package while the model was working.
    const now = readWritableInputs(options);
    const merged = mergeRuleLock({
      files: now.files,
      withPackages: now.withPkgs,
      translations,
    });
    if (!merged.ok) {
      throw new Error(
        merged.loadErrors
          ? formatDirLoadErrors(merged.loadErrors, options, now).join("\n")
          : merged.error,
      );
    }
    return {
      inputs: merged.changed ? saveLock(options, now, merged.lockYaml) : now,
      errors,
    };
  });

  const inspection = inspectRuleLock(inputs.files, inputs.withPkgs);
  const lang = packageUiLanguage(inspection);
  const { requests } = used;
  const footer = [
    say(
      lang,
      `已使用 ${requests} 次请求。`,
      `Used ${requests} ${requests === 1 ? "request" : "requests"}.`,
    ),
  ];
  const confirmCommand = `${rulesCommand(options)} --confirm all${configFlag(options)}`;
  if (inspection.sentences.some((s) => s.status === "pending")) {
    footer.push(
      say(
        lang,
        `确认请运行：${confirmCommand}\n也可以只确认几条，把 all 换成编号，例如 --confirm 1,3`,
        `To confirm, run: ${confirmCommand}\nOr confirm specific entries by replacing all with numbers, e.g. --confirm 1,3`,
      ),
    );
  }
  const notes = rulesInactiveNotes(options.dir, inspection);
  if (notes) footer.push(notes);
  return {
    exitCode: errors.length > 0 ? 1 : 0,
    stdout: joinSections(formatRuleListing(inspection), footer.join("\n")),
    stderr: errors.map((e) => `Translation batch failed: ${e}`).join("\n"),
  };
}

async function confirmPending(
  options: RulesOptions,
  raw: string,
): Promise<RulesResult> {
  const selector = parseConfirmSelector(raw);
  const { inputs, confirmed } = await locked(
    options,
    () => {
      const now = readWritableInputs(options);
      const result = confirmRules(now.files, selector, now.withPkgs);
      if (!result.ok) throw new Error(confirmError(result, options, now));
      return {
        inputs: result.changed ? saveLock(options, now, result.lockYaml) : now,
        confirmed: result.confirmed,
      };
    },
    // The other command may be changing what the numbers stand for.
    { waitMs: 0, thenList: rulesCommand(options) },
  );

  const inspection = inspectRuleLock(inputs.files, inputs.withPkgs);
  const lang = packageUiLanguage(inspection);
  if (confirmed.length > 0) {
    const message = formatPostConfirmMessage({
      commands: options,
      withPackages: inputs.withPkgs,
      inspection,
      confirmed,
      lang,
    });
    return {
      exitCode: 0,
      stdout: joinSections(
        formatConfirmedListing(inspection, confirmed),
        message,
      ),
      stderr: "",
    };
  }
  const hasEffects = inspection.sentences.some((s) => s.kind === "effect");
  return {
    exitCode: 0,
    stdout: joinSections(
      formatRuleListing(inspection),
      say(
        lang,
        `没有待确认的规则${hasEffects ? "或效果" : ""}。`,
        `No pending rules${hasEffects ? " or effects" : ""} to confirm.`,
      ),
      rulesInactiveNotes(options.dir, inspection),
    ),
    stderr: "",
  };
}

const joinSections = (
  ...sections: readonly (string | false | undefined)[]
): string => sections.filter(Boolean).join("\n\n");

/** Does `work` while no other command touches the folder. */
async function locked<T>(
  options: RulesOptions,
  work: () => T | Promise<T>,
  wait: Pick<PackageLockOptions, "waitMs" | "thenList"> = {},
): Promise<T> {
  // Reading first keeps the lock from creating a folder that is not there.
  const { lang } = readInputs(options);
  const lock = await acquirePackageLock(options.dir, options.signal, {
    lang,
    ...wait,
  });
  try {
    return await work();
  } finally {
    lock.release();
  }
}

function readInputs({ dir, withDirs = [] }: RulesOptions): Inputs {
  const snapshot = readPackageDirStats(dir);
  const withPkgs = withDirs.map((d) => loadPackage(readPackageDir(d)));
  const pkg = loadPackage(snapshot.files);
  if (!pkg.info) {
    const errors = pkg.problems
      .filter((p) => p.level === "error")
      .map((p) => formatProblem(p, dir));
    throw new Error(errors.join("\n") || "package.yaml is missing or invalid");
  }
  const lang = pickPlainLanguage(
    pkg.info.language,
    `${pkg.info.name} ${pkg.rules.map((r) => r.sentence).join(" ")}`,
  );
  const inactive = checkWithPackagesActive({
    target: pkg,
    withPkgs,
    withDirs,
    lang,
  });
  if (inactive) throw new Error(inactive);
  return { snapshot, files: snapshot.files, pkg, withPkgs, lang };
}

/** Also refuses when `idea.record.yaml` is broken. Having none is fine (hand-written packages). */
function readWritableInputs(options: RulesOptions): Inputs {
  const inputs = readInputs(options);
  const recordPath = path.join(path.resolve(options.dir), RECORD_FILE);
  if (!existsSync(recordPath)) return inputs;
  const bad = (message: string) =>
    new Error(
      `${message}. Refusing to modify ${LOCK_FILE}; fix or remove ${RECORD_FILE} first.`,
    );
  let text: string;
  try {
    text = readFileChecked(recordPath, RECORD_FILE);
  } catch (err) {
    throw bad(errorText(err));
  }
  const parsed = parseCreateRecord(text);
  if (!parsed.ok) throw bad(parsed.error);
  const missing = missingRecordPlugins(parsed.record, inputs.withPkgs);
  if (missing.length > 0) {
    throw new Error(
      `Missing plugin(s) ${missing.join(", ")} recorded in ${RECORD_FILE}; pass them with --with <dir>.`,
    );
  }
  return inputs;
}

/** Returns the inputs as they are with the new lock file. */
function saveLock(
  options: RulesOptions,
  inputs: Inputs,
  lockYaml: string,
): Inputs {
  const tooMany = checkPackageFileLimit(inputs.snapshot, [LOCK_FILE]);
  if (tooMany) throw new Error(tooMany);
  const lockPath = path.join(path.resolve(options.dir), LOCK_FILE);
  try {
    writeFileAtomic(lockPath, lockYaml, MAX_PACKAGE_FILE_BYTES);
  } catch (err) {
    throw new Error(`Failed to write ${LOCK_FILE}: ${errorText(err)}`);
  }
  return {
    ...inputs,
    files: new Map([...inputs.files, [LOCK_FILE, lockYaml]]),
  };
}

function formatDirLoadErrors(
  errors: readonly Problem[],
  { dir, withDirs = [] }: RulesOptions,
  { pkg, withPkgs }: Inputs,
): string[] {
  const tagOf = (owner: LoadedPackage, ownerDir: string) =>
    owner.info?.id ?? path.basename(path.resolve(ownerDir));
  // Match `--with` problems by object identity so even broken-manifest packages get their directory path.
  const byProblem = new Map<Problem, { dir: string; tag: string }>();
  for (let i = 0; i < withPkgs.length; i++) {
    const wp = withPkgs[i]!;
    const owner = { dir: withDirs[i]!, tag: tagOf(wp, withDirs[i]!) };
    for (const p of wp.problems) byProblem.set(p, owner);
  }
  const targetOwner = { dir, tag: tagOf(pkg, dir) };
  return errors.map((p) => {
    const owner = byProblem.get(p) ?? targetOwner;
    return `[${owner.tag}] ${formatProblem(p, owner.dir)}`;
  });
}

function rulesCommand({ dir, withDirs = [] }: RulesOptions): string {
  const withFlags = withDirs.map((d) => ` --with ${quoteShellArg(d)}`).join("");
  return `covel rules ${quoteShellArg(dir)}${withFlags}`;
}

const configFlag = ({ configPath }: RulesOptions): string =>
  configPath ? ` --config ${quoteShellArg(configPath)}` : "";

function confirmError(
  result: Extract<ReturnType<typeof confirmRules>, { ok: false }>,
  options: RulesOptions,
  inputs: Inputs,
): string {
  if (result.loadErrors)
    return formatDirLoadErrors(result.loadErrors, options, inputs).join("\n");
  if (!result.failures) return result.error;
  const inspection = inspectRuleLock(inputs.files, inputs.withPkgs);
  return formatConfirmFailures(
    result.failures,
    options,
    packageUiLanguage(inspection),
  );
}

function formatConfirmFailures(
  failures: readonly ConfirmFailure[],
  options: RulesOptions,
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
  const modelCmd = `${rulesCommand(options)} --model ${zh ? "<模型>" : "<model>"}${configFlag(options)}`;
  const next = zh
    ? needsWith
      ? `请用 --with <目录> 提供缺少的依赖包，或修正后重译：${modelCmd}\n${modelSlotNote(lang)}`
      : `请修正包内容或重新翻译后再确认：${modelCmd}\n${modelSlotNote(lang)}`
    : needsWith
      ? `Pass missing dependencies with --with <dir>, or fix and re-translate: ${modelCmd}\n${modelSlotNote(lang)}`
      : `Fix the package or re-translate before confirming: ${modelCmd}\n${modelSlotNote(lang)}`;
  return [...blocks, next].join("\n");
}

function parseConfirmSelector(raw: string): "all" | readonly number[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('--confirm needs "all" or rule numbers like "1,3"');
  }
  if (trimmed.toLowerCase() === "all") return "all";
  return trimmed.split(",").map((part) => {
    const text = part.trim();
    if (/^\d+$/.test(text) && Number(text) >= 1) return Number(text);
    throw new Error(
      `invalid rule number "${text}" in --confirm (use "all" or positive numbers like "1,3")`,
    );
  });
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

function rulesInactiveNotes(
  dir: string,
  inspection: RuleLockInspection,
): string | undefined {
  const { record } = readOrigin(dir);
  const lang = packageUiLanguage(inspection);
  return formatRulesInactiveNotes({ inspection, record, lang });
}
