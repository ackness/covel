/**
 * `covel create` command: orchestrates `idea.md` organization, interactive
 * terminal Q&A or CLI choice flags, crash-safe append and 3-step package write
 * under the shared package lock, and rule/effect translation + confirmation.
 */
import { appendFileSync, existsSync, writeSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  applyChoices,
  assessWorldReadiness,
  buildLibrary,
  cleanSingleLine,
  commitPendingAppend,
  confirmRules,
  countUnorganizedParagraphs,
  derivePackageFiles,
  formatCreateListing,
  formatCreateRecord,
  formatNextStepLines,
  formatRuleListing,
  GENERATED_ITEMS_FILE,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  modelSlotNote,
  organize,
  packageNeedsConsent,
  parseCreateRecord,
  pickPlainLanguage,
  quoteShellArg,
  RECORD_FILE,
  say,
  sha256Hex,
  splitIdea,
  stripLockConfirmations,
  translateRules,
  type CreateChoices,
  type CreateRecord,
  type DerivedPackage,
  type LoadedPackage,
  type Problem,
  type Model,
  type PackageFiles,
  type PlainLanguage,
  type RuleLockInspection,
  type TypeItem,
} from "@covel/core";
import { formatProblem } from "./check.js";
import { acquirePackageLock, writeFileAtomic } from "./lock.js";
import { modelFromSlot } from "./model.js";
import {
  checkPackageFileLimit,
  MAX_PACKAGE_FILE_BYTES,
  readFileChecked,
  readPackageDir,
  readPackageDirStats,
  readRawFileChecked,
  UTF8_KEEP_BOM,
  type PackageDirSnapshot,
} from "./read-dir.js";

export interface CreateIO {
  write(text: string): void;
  error(text: string): void;
  readLine?(prompt: string): Promise<string | null>;
  readonly interactive?: boolean;
}

/** Injectable low-level file writers for deterministic crash/race testing. */
export interface CreateFsHooks {
  writeAtomic?(filePath: string, content: string): void;
  appendFile?(filePath: string, bytes: Uint8Array): void;
}

export interface CreateOptions {
  readonly dir: string;
  readonly withDirs?: readonly string[];
  readonly modelSlot?: string;
  readonly configPath?: string;
  readonly keep?: readonly string[];
  readonly drop?: readonly string[];
  readonly answer?: readonly string[];
  readonly defaults?: boolean;
  readonly overwrite?: boolean;
  /** Injected model for tests (skips llm.toml loading). */
  readonly model?: Model;
  readonly io?: CreateIO;
  readonly fsHooks?: CreateFsHooks;
  readonly signal?: AbortSignal;
}

export interface CreateResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
  readonly requests: number;
}

const EXACT_GENERATED_FILES = new Set<string>([
  GENERATED_PACKAGE_FILE,
  GENERATED_ITEMS_FILE,
  LOCK_FILE,
]);
const ALLOWED_DOC_FILES = new Set(["readme.md", "setup.md"]);

export async function runCreate(options: CreateOptions): Promise<CreateResult> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const io = options.io;
  const emitOut = (text: string) => (outLines.push(text), io?.write(text));
  const emitErr = (text: string) => (errLines.push(text), io?.error(text));
  let requests = 0;
  const finish = (exitCode: 0 | 1): CreateResult => ({
    exitCode,
    stdout: outLines.join("\n"),
    stderr: errLines.join("\n"),
    requests,
  });
  const fail = (msg: string, alreadyEmitted?: boolean): CreateResult => {
    if (!alreadyEmitted) emitErr(msg);
    return finish(1);
  };

  const root = path.resolve(options.dir);
  const readIdea = () => readFileChecked(path.join(root, IDEA_FILE), IDEA_FILE);
  const withDirs = options.withDirs ?? [];
  const wantsModel =
    options.modelSlot !== undefined || options.model !== undefined;
  const hasChoiceFlags = Boolean(
    options.keep?.length ||
    options.drop?.length ||
    options.answer?.length ||
    options.defaults,
  );
  const writers = makeWriters(options.fsHooks);
  const cmdInfo = {
    dir: options.dir,
    withDirs,
    modelSlot: options.modelSlot,
    configPath: options.configPath,
  };
  const hadPackageAtStart =
    existsSync(path.join(root, GENERATED_PACKAGE_FILE)) ||
    existsSync(path.join(root, GENERATED_ITEMS_FILE));

  try {
    // 1. Validate directory via readPackageDir (symlinks, size, count) and raw idea/record.
    const scan = validateCreateDir(root, options.dir);
    if (!scan.ok) return fail(scan.error);

    let record = scan.record;
    let recordRaw = scan.recordRaw;
    let followUp = false;

    // Stop on a --with package that cannot be active before recovery writes anything. idea.md may
    // still be cut mid-character here, so a record decides the language.
    const uiLang = record
      ? pickPlainLanguage(record.world.language, record.world.name)
      : pickPlainLanguage(undefined, readIdea().text);
    const t = (zh: string, en: string) => say(uiLang, zh, en);
    const pluginsRes = loadWithPlugins(
      withDirs,
      scan.snapshot.files.has(GENERATED_PACKAGE_FILE)
        ? loadPackage(scan.snapshot.files)
        : undefined,
      uiLang,
    );
    if (!pluginsRes.ok) return fail(pluginsRes.error);
    const { withPkgs, pluginTypes } = pluginsRes;

    // 2. Resume any interrupted append on raw bytes BEFORE decoding idea.md or checking new CLI flags.
    if (record?.pendingAppend) {
      const resumed = await withPackageLock<AppendOutcome>(
        options.dir,
        options.signal,
        () => {
          const cur = readRecordIfPresent(root);
          if (!cur.ok || !cur.record) {
            return errResult(cur.ok ? `Missing ${RECORD_FILE}` : cur.error);
          }
          return finishPendingAppendInLock(root, cur.record, writers, emitErr);
        },
      );
      if (!resumed.ok) return fail(resumed.error, resumed.alreadyEmitted);
      record = resumed.record;
      recordRaw = resumed.recordRaw;
      if (resumed.processedNumbers.length > 0) {
        const rl = pickPlainLanguage(
          record.world.language,
          resumed.appendedText,
        );
        const nums = resumed.processedNumbers
          .map((n) => `#${n}`)
          .join(say(rl, "、", ", "));
        emitOut(
          say(
            rl,
            `已接着写完上次的选择：${nums}`,
            `Finished resuming earlier choices: ${nums}`,
          ),
        );
      }
      if (resumed.appendedText.length > 0) followUp = true;
    }

    const currentIdea = readIdea();

    // 3. Resume any interrupted package write (always strips confirmations on resume).
    if (record?.writing) {
      const resumedWrite = await withPackageLock(
        options.dir,
        options.signal,
        () => {
          const cur = validateCreateDir(root, options.dir);
          if (!cur.ok) return cur;
          if (!cur.record) return errResult(`Missing ${RECORD_FILE}`);
          return cur.record.writing
            ? runPackageWriteFromStep2(root, cur.snapshot, cur.record, writers)
            : {
                ok: true as const,
                record: cur.record,
                recordRaw: cur.recordRaw!,
              };
        },
      );
      if (!resumedWrite.ok) return fail(resumedWrite.error);
      record = resumedWrite.record;
      recordRaw = resumedWrite.recordRaw;
    }

    // 4. Parse new choice flags after recovery so resumed choices are never blocked by bad new flags.
    const parsedChoices = hasChoiceFlags
      ? parseChoiceFlags(options, uiLang)
      : ({ ok: true, choices: undefined } as const);
    if (!parsedChoices.ok) return fail(parsedChoices.error);

    // 5. Every plugin the record was organized with must be passed again.
    const checkMissing = (rec: CreateRecord) => {
      const missing = missingRecordPlugins(rec, withPkgs);
      return missing.length > 0
        ? formatMissingPluginsError(missing, options.dir, uiLang)
        : undefined;
    };
    if (record) {
      const missErr = checkMissing(record);
      if (missErr) return fail(missErr);
    }

    const emitListing = (
      ideaFile: { readonly buf: Buffer; readonly text: string },
      rec: CreateRecord,
      extra?: {
        readonly inspection?: RuleLockInspection;
        readonly withPackages?: readonly LoadedPackage[];
        readonly pluginTypes?: readonly TypeItem[];
        readonly packageChanged?: boolean;
      },
    ) => {
      const shownWith = extra?.withPackages ?? withPkgs;
      const shownTypes = extra?.pluginTypes ?? pluginTypes;
      emitOut(
        formatCreateListing({
          idea: ideaFile.text,
          record: rec,
          withPackages: shownWith,
          pluginTypes: shownTypes,
          ruleInspection:
            extra && "inspection" in extra
              ? extra.inspection
              : inspectDiskPackage(root, shownWith),
          packageChanged: extra?.packageChanged,
          ideaModified: sha256Hex(ideaFile.buf) !== rec.ideaHash,
          commands: cmdInfo,
        }),
      );
    };

    const configFlag = options.configPath
      ? ` --config ${quoteShellArg(options.configPath)}`
      : "";
    const withFlags = withDirs
      .map((d) => ` --with ${quoteShellArg(d)}`)
      .join("");
    const firstCreateCmd = `covel create ${quoteShellArg(options.dir)}${withFlags} --model ${t("<模型>", "<model>")}${configFlag}`;

    // 6. View-only mode (no --model, no choice flags): takes no lock, writes nothing.
    if (!wantsModel && !hasChoiceFlags) {
      if (!record) {
        return fail(
          t(
            `尚未整理 ${IDEA_FILE}。请先运行：${firstCreateCmd}\n${modelSlotNote(uiLang)}`,
            `${IDEA_FILE} has not been organized yet. Run: ${firstCreateCmd}\n${modelSlotNote(uiLang)}`,
          ),
        );
      }
      emitListing(currentIdea, record);
      return finish(0);
    }

    // 7. Hand-edit guard before ANY write (choices or model).
    const handErr = checkHandEditedFiles(
      root,
      record,
      options.overwrite === true,
      uiLang,
    );
    if (handErr) return fail(handErr);

    const writeCtx: LockedWriteCtx = {
      root,
      dir: options.dir,
      overwrite: options.overwrite === true,
      withPkgs,
      writers,
      emitErr,
      signal: options.signal,
    };

    // 8. Apply CLI choices (--keep / --drop / --answer / --defaults) under lock.
    if (hasChoiceFlags && parsedChoices.choices) {
      if (!record) {
        return fail(
          t(
            `还没有整理记录，不能使用选择参数。请先运行：${firstCreateCmd}\n${modelSlotNote(uiLang)}`,
            `No ${RECORD_FILE} yet; organize first with: ${firstCreateCmd}\n${modelSlotNote(uiLang)}`,
          ),
        );
      }
      const appended = await appendChoicesLocked(
        writeCtx,
        parsedChoices.choices,
      );
      if (!appended.ok) return fail(appended.error, appended.alreadyEmitted);
      record = appended.record;
      recordRaw = appended.recordRaw;
      followUp = true;

      if (!wantsModel) {
        emitListing(readIdea(), record);
        return finish(0);
      }
    }

    // 9. Build model (counted requests, outside any lock).
    const model: Model = options.model
      ? (req) => {
          requests++;
          return options.model!(req);
        }
      : modelFromSlot(options.modelSlot!, options.configPath, {
          onRequest: () => {
            requests++;
          },
        });

    // 10. Organize (+ interactive terminal Q&A loop).
    let packageChanged = false;
    const interactive = Boolean(io?.interactive && io.readLine);

    for (;;) {
      if (record) {
        const missErr = checkMissing(record);
        if (missErr) return fail(missErr);
      }
      const ideaBeforeModel = readIdea();
      const unseenChoicesOnly =
        record !== undefined &&
        countUnorganizedParagraphs(ideaBeforeModel.text, {
          paragraphHashes: record.paragraphHashes,
        }) > 0 &&
        sha256Hex(ideaBeforeModel.buf) === record.ideaHash;

      const org = await organize({
        idea: ideaBeforeModel.text,
        record,
        plugins: withPkgs,
        model,
        followUp: followUp || unseenChoicesOnly,
        signal: options.signal,
      });
      if (!org.ok) {
        const lang = pickPlainLanguage(
          record?.world.language,
          ideaBeforeModel.text,
        );
        return fail(
          say(
            lang,
            `整理没有完成：${org.error}\n这次整理的结果没有保存。`,
            `Organize failed: ${org.error}\nThe result of this run was not saved.`,
          ),
        );
      }

      const writeRes = await persistOrganizedLocked(
        writeCtx,
        recordRaw,
        org.record,
      );
      if (!writeRes.ok) return fail(writeRes.error);
      record = writeRes.record;
      recordRaw = writeRes.recordRaw;
      if (writeRes.packageChanged && hadPackageAtStart) packageChanged = true;

      const ideaNow = readIdea();
      if (
        interactive &&
        sha256Hex(ideaNow.buf) === record.ideaHash &&
        (record.questions.length > 0 || record.suggestions.length > 0)
      ) {
        emitListing(ideaNow, record, { packageChanged });
        const lang = pickPlainLanguage(record.world.language, ideaNow.text);
        const qa = await promptChoicesInteractive(record, io!, emitOut, lang);
        if (!qa.hasAny) break;

        const appended = await appendChoicesLocked(writeCtx, qa.choices);
        if (!appended.ok) return fail(appended.error, appended.alreadyEmitted);
        record = appended.record;
        recordRaw = appended.recordRaw;
        if (appended.appendedText.length > 0) {
          followUp = true;
          continue;
        }
      }
      break;
    }

    // 11. Translate rules & effects (when playable package exists on disk).
    const finalIdea = readIdea();
    const finalLang = pickPlainLanguage(record!.world.language, finalIdea.text);
    const packageReady =
      !record!.questions.some((q) => q.blocking === true) &&
      record!.start !== undefined;
    let translationErrors: readonly string[] = [];

    if (packageReady && existsSync(path.join(root, GENERATED_PACKAGE_FILE))) {
      const diskFiles = readPackageDir(root);
      if (inspectRuleLock(diskFiles, withPkgs).sentences.length > 0) {
        const translated = await translateRules({
          files: diskFiles,
          withPackages: withPkgs,
          model,
          signal: options.signal,
        });
        translationErrors = translated.errors;

        const dryMerge =
          translated.translations.size > 0 || translated.errors.length === 0
            ? mergeRuleLock({
                files: diskFiles,
                withPackages: withPkgs,
                translations: translated.translations,
              })
            : undefined;
        if (dryMerge && (!dryMerge.ok || dryMerge.changed)) {
          const lockErr = await withPackageLock(
            options.dir,
            options.signal,
            () => {
              const latestRec = readRecordIfPresent(
                root,
                withPkgs,
                options.dir,
              );
              if (!latestRec.ok) return latestRec.error;
              if (latestRec.record?.writing) return midWriteError(options.dir);
              const snap = readPackageDirStats(root);
              const merged = mergeRuleLock({
                files: snap.files,
                withPackages: withPkgs,
                translations: translated.translations,
              });
              if (!merged.ok) return merged.error;
              if (merged.changed) {
                const limitErr = checkPackageFileLimit(snap, [LOCK_FILE]);
                if (limitErr) return limitErr;
                writers.writeAtomic(
                  path.join(root, LOCK_FILE),
                  merged.lockYaml,
                );
              }
              return undefined;
            },
          );
          if (lockErr) return fail(lockErr);
        }
      }
    }

    // Snapshot the exact world & plugin files used for the displayed listing so inspection,
    // plugin hashes, table summaries, next commands, and interactive confirm all agree.
    const shownFiles = existsSync(path.join(root, GENERATED_PACKAGE_FILE))
      ? readPackageDir(root)
      : undefined;
    const shownPluginFiles = withDirs.map((d) => readPackageDir(d));
    const shownPlugins = shownPluginFiles.map((f) => loadPackage(f));
    // They may have changed while the model worked.
    const shownErr = checkWithPackagesActive({
      target: shownFiles && loadPackage(shownFiles),
      withPkgs: shownPlugins,
      withDirs,
      lang: finalLang,
    });
    if (shownErr) {
      return fail(
        say(
          finalLang,
          `整理结果已经写好，但 --with 的包刚才变了：\n${shownErr}`,
          `The result is saved, but a --with package changed meanwhile:\n${shownErr}`,
        ),
      );
    }
    const shownPluginTypes = extractPluginTypes(shownPlugins).sort((a, b) =>
      a.ref < b.ref ? -1 : 1,
    );
    const finalInspection = shownFiles
      ? inspectRuleLock(shownFiles, shownPlugins)
      : undefined;
    emitListing(finalIdea, record!, {
      inspection: finalInspection,
      withPackages: shownPlugins,
      pluginTypes: shownPluginTypes,
      packageChanged,
    });

    // 12. Interactive confirmation of pending rules & effects against the exact displayed snapshot.
    if (
      interactive &&
      packageReady &&
      shownFiles &&
      finalInspection?.sentences.some((s) => s.status === "pending")
    ) {
      const confErr = await promptConfirmRulesInteractive({
        root,
        dir: options.dir,
        withDirs,
        modelSlot: options.modelSlot,
        configPath: options.configPath,
        shownFiles,
        shownPluginFiles,
        shownInspection: finalInspection,
        io: io!,
        lang: finalLang,
        writers,
        emitOut,
        signal: options.signal,
      });
      if (confErr) return fail(confErr);
    }

    if (translationErrors.length > 0) {
      for (const e of translationErrors)
        emitErr(`Translation batch failed: ${e}`);
      return finish(1);
    }
    return finish(0);
  } catch (err) {
    return fail(errorText(err));
  }
}

// ---------------------------------------------------------------- directory & file checks

async function withPackageLock<T>(
  dir: string,
  signal: AbortSignal | undefined,
  fn: () => T | Promise<T>,
): Promise<T> {
  const lock = await acquirePackageLock(dir, signal);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

interface DirScanOk {
  readonly ok: true;
  readonly snapshot: PackageDirSnapshot;
  readonly record?: CreateRecord;
  readonly recordRaw?: string;
}

/** Validates the directory via readPackageDirStats, rejecting unexpected files and broken records. */
function validateCreateDir(
  root: string,
  displayDir: string,
  withPkgs?: readonly LoadedPackage[],
): DirScanOk | { readonly ok: false; readonly error: string } {
  let snapshot: PackageDirSnapshot;
  try {
    snapshot = readPackageDirStats(root);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }

  const unexpected = [...snapshot.files.keys()].filter(
    (rel) =>
      !EXACT_GENERATED_FILES.has(rel) &&
      (rel.includes("/") || !ALLOWED_DOC_FILES.has(rel.toLowerCase())),
  );
  const ideaPath = path.join(root, IDEA_FILE);
  if (unexpected.length > 0) {
    let lang: PlainLanguage = "en";
    try {
      lang = pickPlainLanguage(
        undefined,
        readFileChecked(ideaPath, IDEA_FILE).text,
      );
    } catch {
      // Fall back to English when idea.md is absent or unreadable.
    }
    return {
      ok: false,
      error: say(
        lang,
        `目录里有别的文件（${unexpected.join("、")}），未写入任何内容。请先移走或删掉它们。`,
        `Refusing to write: directory contains other package files (${unexpected.join(", ")}). Remove or move them first.`,
      ),
    };
  }

  if (!existsSync(ideaPath)) {
    return { ok: false, error: `Missing ${IDEA_FILE} in ${displayDir}` };
  }
  try {
    readRawFileChecked(ideaPath, IDEA_FILE);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }

  const recRes = readRecordIfPresent(root, withPkgs, displayDir);
  if (!recRes.ok) return recRes;
  return {
    ok: true,
    snapshot,
    record: recRes.record,
    recordRaw: recRes.raw,
  };
}

const invalidRecordError = (msg: string) =>
  `${msg}. Nothing was changed; fix or remove ${RECORD_FILE} before retrying.`;

const sizeLimitError = (name: string, bytes: number) =>
  `${name} is ${bytes} bytes, exceeding the 1 MB limit (${MAX_PACKAGE_FILE_BYTES} bytes).`;

function readRecordIfPresent(
  root: string,
  withPkgs?: readonly LoadedPackage[],
  displayDir?: string,
):
  | {
      readonly ok: true;
      readonly record: CreateRecord | undefined;
      readonly raw: string | undefined;
    }
  | { readonly ok: false; readonly error: string } {
  const recPath = path.join(root, RECORD_FILE);
  if (!existsSync(recPath)) {
    return { ok: true, record: undefined, raw: undefined };
  }
  let raw: string;
  try {
    raw = readFileChecked(recPath, RECORD_FILE).text;
  } catch (err) {
    return errResult(errorText(err));
  }
  const parsed = parseCreateRecord(raw);
  if (!parsed.ok) return errResult(invalidRecordError(parsed.error));
  if (withPkgs) {
    const missing = missingRecordPlugins(parsed.record, withPkgs);
    if (missing.length > 0) {
      return errResult(
        formatMissingPluginsError(
          missing,
          displayDir ?? root,
          pickPlainLanguage(parsed.record.world.language, ""),
        ),
      );
    }
  }
  return { ok: true, record: parsed.record, raw };
}

/** Returns recorded plugin IDs missing from the currently provided `--with` packages. */
export function missingRecordPlugins(
  record: CreateRecord,
  withPkgs: readonly LoadedPackage[],
): string[] {
  const loaded = new Set(withPkgs.flatMap((p) => (p.info ? [p.info.id] : [])));
  return Object.keys(record.plugins)
    .sort()
    .filter((id) => !loaded.has(id));
}

const errResult = (error: string) => ({ ok: false as const, error });

function checkHandEditedFiles(
  root: string,
  record: CreateRecord | undefined,
  overwrite: boolean,
  lang: PlainLanguage,
): string | undefined {
  if (overwrite || record?.writing) return undefined;
  const changed = (
    [GENERATED_PACKAGE_FILE, GENERATED_ITEMS_FILE] as const
  ).filter((name) => {
    const p = path.join(root, name);
    if (!existsSync(p)) return false;
    const expected = record?.files?.[name];
    return !expected || sha256Hex(readFileChecked(p, name).buf) !== expected;
  });
  if (changed.length === 0) return undefined;
  return say(
    lang,
    `检测到生成文件被手改过或并非由当前记录生成（${changed.join("、")}），未覆盖任何文件。如确认要覆盖，请加上 --overwrite。`,
    `Refusing to overwrite hand-edited or untracked generated file(s) (${changed.join(", ")}). Re-run with --overwrite to replace them.`,
  );
}

const extractPluginTypes = (pkgs: readonly LoadedPackage[]): TypeItem[] =>
  pkgs.flatMap((p) => p.items.filter((i): i is TypeItem => i.type === "type"));

/** Every `--with` package must load cleanly and be active next to the target; otherwise says why not. */
export function checkWithPackagesActive(opts: {
  readonly target?: LoadedPackage;
  readonly withPkgs: readonly LoadedPackage[];
  readonly withDirs: readonly string[];
  readonly lang: PlainLanguage;
}): string | undefined {
  const { target, withPkgs, withDirs, lang } = opts;
  if (withPkgs.length === 0) return undefined;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const all = target ? [target, ...withPkgs] : withPkgs;
  const library = buildLibrary(all, { code: "unchecked" });
  const activeIds = new Set(library.packages.map((p) => p.id));
  const passedIds = new Set(all.map((p) => p.info?.id));
  // Without a target yet, `covel create` is about to make the world.
  const targetIsWorld = (target?.info?.kind ?? "world") === "world";
  const extraWorlds = withPkgs
    .filter((p) => p.info?.kind === "world")
    .slice(targetIsWorld ? 0 : 1);

  const lines = withPkgs.flatMap((pkg, i) => {
    const { info } = pkg;
    const explain = (problems: readonly Problem[]) =>
      problems
        .filter((p) => p.level === "error")
        .map((p) => formatProblem(p, withDirs[i]))
        .join(t("；", "; "));
    const inactive = info?.needs.filter((id) => !activeIds.has(id)) ?? [];
    const missing = inactive.filter((id) => !passedIds.has(id));
    let why = explain(pkg.problems);
    if (!why && extraWorlds.includes(pkg)) {
      why = t(
        "只能有一个世界，--with 请传插件目录",
        "only one world is allowed; pass plugin directories with --with",
      );
    } else if (!why && missing.length > 0) {
      why = t(
        `缺少依赖 ${missing.join("、")}，请用 --with <目录> 补上`,
        `missing ${missing.join(", ")}; add it with --with <dir>`,
      );
    } else if (!why && inactive.length > 0) {
      why = t(
        `它依赖的 ${inactive.join("、")} 没能启用`,
        `${inactive.join(", ")}, which it needs, is not active`,
      );
    } else if (!why && info && !activeIds.has(info.id)) {
      why = explain(library.problems.filter((p) => p.package === info.id));
    }
    if (!why) return [];
    const label = info
      ? `${cleanSingleLine(info.name)} (${info.id})`
      : withDirs[i]!;
    return [
      t(`${label} 启用不了：${why}。`, `${label} cannot be activated: ${why}.`),
    ];
  });
  return lines.length > 0 ? [...new Set(lines)].join("\n") : undefined;
}

function loadWithPlugins(
  withDirs: readonly string[],
  target: LoadedPackage | undefined,
  lang: PlainLanguage,
):
  | {
      readonly ok: true;
      readonly withPkgs: readonly LoadedPackage[];
      readonly pluginTypes: readonly TypeItem[];
    }
  | { readonly ok: false; readonly error: string } {
  const withPkgs: LoadedPackage[] = [];
  for (const dir of withDirs) {
    try {
      withPkgs.push(loadPackage(readPackageDir(dir)));
    } catch (err) {
      return errResult(errorText(err));
    }
  }
  const activeErr = checkWithPackagesActive({
    target,
    withPkgs,
    withDirs,
    lang,
  });
  if (activeErr) return errResult(activeErr);
  return { ok: true, withPkgs, pluginTypes: extractPluginTypes(withPkgs) };
}

function formatMissingPluginsError(
  missing: readonly string[],
  dir: string,
  lang: PlainLanguage,
): string {
  const list = missing.join(say(lang, "、", ", "));
  return say(
    lang,
    [
      `上次整理使用了插件 ${list}，这次没有通过 --with 提供，已停下。`,
      `如果还要用这些插件，请补上 --with <插件目录>；如果确实不要了，请把 ${IDEA_FILE} 单独复制到一个空目录重新整理（未处理的问题和确认不会带过去）。`,
      `目录：${dir}`,
    ].join("\n"),
    [
      `Previously used plugin(s) ${list} were not passed with --with; stopped.`,
      `Pass them with --with <plugin-dir>, or if you no longer want them, copy ${IDEA_FILE} alone into an empty folder and organize again (open questions and confirmations will not carry over).`,
    ].join("\n"),
  );
}

function inspectDiskPackage(
  root: string,
  withPkgs: readonly LoadedPackage[],
): RuleLockInspection | undefined {
  if (!existsSync(path.join(root, GENERATED_PACKAGE_FILE))) return undefined;
  try {
    return inspectRuleLock(readPackageDir(root), withPkgs);
  } catch {
    return undefined;
  }
}

function samePackageFiles(a: PackageFiles, b: PackageFiles): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

// ---------------------------------------------------------------- locked writes & recovery

interface Writers {
  writeAtomic(filePath: string, content: string): void;
  appendFile(filePath: string, bytes: Uint8Array): void;
}

function makeWriters(hooks?: CreateFsHooks): Writers {
  return {
    writeAtomic(filePath, content) {
      const size = Buffer.byteLength(content, "utf-8");
      if (size > MAX_PACKAGE_FILE_BYTES) {
        throw new Error(sizeLimitError(path.basename(filePath), size));
      }
      if (hooks?.writeAtomic) hooks.writeAtomic(filePath, content);
      else writeFileAtomic(filePath, content, MAX_PACKAGE_FILE_BYTES);
    },
    appendFile(filePath, bytes) {
      if (hooks?.appendFile) hooks.appendFile(filePath, bytes);
      else appendFileSync(filePath, bytes);
    },
  };
}

type AppendOutcome =
  | {
      readonly ok: true;
      readonly record: CreateRecord;
      readonly recordRaw: string;
      readonly appendedText: string;
      readonly processedNumbers: readonly number[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly alreadyEmitted?: true;
    };

const splitTrimmedLines = (text: string): string[] =>
  (text.startsWith("\uFEFF") ? text.slice(1) : text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim());

/**
 * Single byte-level append & crash-recovery engine used by both new choices
 * and interrupted-append recovery. Operates on raw bytes before UTF-8 decoding
 * so truncations mid-character recover cleanly.
 */
function finishPendingAppendInLock(
  root: string,
  record: CreateRecord,
  writers: Writers,
  emitErr: (text: string) => void,
): AppendOutcome {
  const pending = record.pendingAppend;
  if (!pending) {
    return {
      ok: true,
      record,
      recordRaw: formatCreateRecord(record),
      appendedText: "",
      processedNumbers: [],
    };
  }

  const ideaPath = path.join(root, IDEA_FILE);
  const recPath = path.join(root, RECORD_FILE);
  const rawBuf = readRawFileChecked(ideaPath, IDEA_FILE);
  const wantBuf = Buffer.from(pending.text, "utf-8");
  const lang = pickPlainLanguage(record.world.language, pending.text);
  const hasPrefix = (buf: Buffer) =>
    buf.length >= pending.beforeSize &&
    sha256Hex(buf.subarray(0, pending.beforeSize)) === pending.beforeHash;
  const tail = hasPrefix(rawBuf)
    ? rawBuf.subarray(pending.beforeSize)
    : undefined;

  const commit = (nextHash: string): AppendOutcome => {
    const doneRec = commitPendingAppend(record, pending, nextHash);
    const doneRaw = formatCreateRecord(doneRec);
    writers.writeAtomic(recPath, doneRaw);
    return {
      ok: true,
      record: doneRec,
      recordRaw: doneRaw,
      appendedText: pending.text,
      processedNumbers: pending.processedNumbers,
    };
  };

  // Case 1: exact complete append at expected offset.
  if (tail && tail.equals(wantBuf)) return commit(sha256Hex(rawBuf));

  // Case 2: strict prefix at expected offset (0..wantBuf.length-1, including missing final \n or mid-char).
  if (
    tail !== undefined &&
    tail.length < wantBuf.length &&
    wantBuf.subarray(0, tail.length).equals(tail)
  ) {
    const remaining = wantBuf.subarray(tail.length);
    if (rawBuf.length + remaining.length > MAX_PACKAGE_FILE_BYTES) {
      return errResult(
        sizeLimitError(IDEA_FILE, rawBuf.length + remaining.length),
      );
    }
    writers.appendFile(ideaPath, remaining);
    const afterBuf = readRawFileChecked(ideaPath, IDEA_FILE);
    const afterTail = hasPrefix(afterBuf)
      ? afterBuf.subarray(pending.beforeSize)
      : undefined;
    if (afterTail && afterTail.equals(wantBuf)) {
      return commit(sha256Hex(afterBuf));
    }
    const landedAtEnd =
      afterBuf.length >= wantBuf.length &&
      afterBuf.subarray(afterBuf.length - wantBuf.length).equals(wantBuf);
    const landedAtOffset =
      afterTail !== undefined &&
      afterTail.length >= wantBuf.length &&
      afterTail.subarray(0, wantBuf.length).equals(wantBuf);
    if (landedAtEnd || landedAtOffset) return commit(pending.beforeHash);
    return errResult(
      say(
        lang,
        `追加 ${IDEA_FILE} 未写完整，选择已保留在记录里，请再运行一次 covel create 继续。`,
        `Append to ${IDEA_FILE} did not complete; your choices were kept in ${RECORD_FILE}. Run covel create again to finish.`,
      ),
    );
  }

  // Case 3: every non-heading line of pending.text appears as a complete line in idea.md.
  const expectedLines = splitTrimmedLines(pending.text).filter(
    (l) => l.length > 0 && !/^#{1,6}(?:\s|$)/.test(l),
  );
  let decodedDoc: string | undefined;
  try {
    decodedDoc = UTF8_KEEP_BOM.decode(rawBuf);
  } catch {
    // Undecodable bytes fall through to conflict handling.
  }
  if (decodedDoc !== undefined && expectedLines.length > 0) {
    const docLines = new Set(splitTrimmedLines(decodedDoc));
    if (expectedLines.every((line) => docLines.has(line))) {
      return commit(pending.beforeHash);
    }
  }

  // Case 4: diverged without complete lines — deliver unwritten text FIRST, then clear pendingAppend.
  const conflictMsg = say(
    lang,
    `上次追加 ${IDEA_FILE} 中断后文档又被修改过，未自动写入。以下内容未自动追加，请自行决定是否粘贴到 ${IDEA_FILE}（对应问题和补充已重新开放，可重新选择）：\n\n${pending.text}`,
    `${IDEA_FILE} was modified after an interrupted append; nothing was auto-written. Unwritten text (those questions/suggestions are open again):\n\n${pending.text}`,
  );
  emitErr(conflictMsg);
  const { pendingAppend: _drop, ...cleared } = record;
  writers.writeAtomic(recPath, formatCreateRecord(cleared));
  return { ok: false, error: conflictMsg, alreadyEmitted: true };
}

interface LockedWriteCtx {
  readonly root: string;
  readonly dir: string;
  readonly overwrite: boolean;
  readonly withPkgs: readonly LoadedPackage[];
  readonly writers: Writers;
  readonly emitErr: (text: string) => void;
  readonly signal?: AbortSignal;
}

const midWriteError = (dir: string) =>
  `Package write is in progress in ${dir}; run \`covel create ${quoteShellArg(dir)}\` first.`;

async function appendChoicesLocked(
  ctx: LockedWriteCtx,
  choices: CreateChoices,
): Promise<AppendOutcome> {
  const { root, dir, overwrite, withPkgs, writers, emitErr, signal } = ctx;
  return withPackageLock(dir, signal, () => {
    const scan = validateCreateDir(root, dir, withPkgs);
    if (!scan.ok) return scan;
    if (!scan.record) return errResult(`Missing ${RECORD_FILE}`);
    let record = scan.record;
    if (record.writing) return errResult(midWriteError(dir));
    if (record.pendingAppend) {
      const done = finishPendingAppendInLock(root, record, writers, emitErr);
      if (!done.ok) return done;
      record = done.record;
    }

    const before = readFileChecked(path.join(root, IDEA_FILE), IDEA_FILE);
    const lang = pickPlainLanguage(record.world.language, before.text);
    const handErr = checkHandEditedFiles(root, record, overwrite, lang);
    if (handErr) return errResult(handErr);

    const applied = applyChoices({ idea: before.text, record, choices });
    if (!applied.ok) return applied;

    const recPath = path.join(root, RECORD_FILE);
    if (applied.appendText.length === 0) {
      const nextRaw = formatCreateRecord(applied.nextRecord);
      writers.writeAtomic(recPath, nextRaw);
      return {
        ok: true as const,
        record: applied.nextRecord,
        recordRaw: nextRaw,
        appendedText: "",
        processedNumbers: applied.processedNumbers,
      };
    }

    const nextIdeaSize =
      before.buf.length + Buffer.byteLength(applied.appendText, "utf-8");
    if (nextIdeaSize > MAX_PACKAGE_FILE_BYTES) {
      return errResult(sizeLimitError(IDEA_FILE, nextIdeaSize));
    }

    const recordWithPending: CreateRecord = {
      ...record,
      pendingAppend: {
        beforeHash: sha256Hex(before.buf),
        beforeSize: before.buf.length,
        text: applied.appendText,
        processedNumbers: applied.processedNumbers,
        rejected: applied.rejected,
      },
    };
    writers.writeAtomic(recPath, formatCreateRecord(recordWithPending));
    return finishPendingAppendInLock(root, recordWithPending, writers, emitErr);
  });
}

async function persistOrganizedLocked(
  ctx: LockedWriteCtx,
  baseRecordRaw: string | undefined,
  nextRecord: CreateRecord,
): Promise<
  | {
      readonly ok: true;
      readonly record: CreateRecord;
      readonly recordRaw: string;
      readonly packageChanged: boolean;
    }
  | { readonly ok: false; readonly error: string }
> {
  const { root, dir, overwrite, withPkgs, writers, signal } = ctx;
  return withPackageLock(dir, signal, () => {
    const scan = validateCreateDir(root, dir, withPkgs);
    if (!scan.ok) return scan;
    const idea = readFileChecked(path.join(root, IDEA_FILE), IDEA_FILE);
    const lang = pickPlainLanguage(nextRecord.world.language, idea.text);

    // Guard against any concurrent process creating, deleting, or editing idea.record.yaml.
    if (scan.recordRaw !== baseRecordRaw) {
      return errResult(
        say(
          lang,
          "另一个 covel create 刚改过整理记录，未写入任何文件，请再运行一次。",
          "Another covel create changed the organize record while waiting; nothing was written. Please run again.",
        ),
      );
    }

    const prevRecord = scan.record;
    const handErr = checkHandEditedFiles(root, prevRecord, overwrite, lang);
    if (handErr) return errResult(handErr);

    const recPath = path.join(root, RECORD_FILE);
    const canWritePkg =
      !nextRecord.questions.some((q) => q.blocking === true) &&
      nextRecord.start !== undefined;

    if (!canWritePkg) {
      const recordOnly: CreateRecord = {
        ...nextRecord,
        ...(prevRecord?.files !== undefined ? { files: prevRecord.files } : {}),
      };
      const raw = formatCreateRecord(recordOnly);
      writers.writeAtomic(recPath, raw);
      return {
        ok: true as const,
        record: recordOnly,
        recordRaw: raw,
        packageChanged: false,
      };
    }

    const derived = derivePackageFiles(nextRecord);
    const diskHash = (name: string) => {
      const p = path.join(root, name);
      return existsSync(p)
        ? sha256Hex(readFileChecked(p, name).buf)
        : undefined;
    };
    const onDiskPkg = diskHash(GENERATED_PACKAGE_FILE);
    const onDiskItems = diskHash(GENERATED_ITEMS_FILE);

    // Strip confirmations whenever disk differs from target OR from what the previous record generated.
    const unchanged =
      onDiskPkg === derived.hashes[GENERATED_PACKAGE_FILE] &&
      onDiskItems === derived.hashes[GENERATED_ITEMS_FILE] &&
      onDiskPkg === prevRecord?.files?.[GENERATED_PACKAGE_FILE] &&
      onDiskItems === prevRecord?.files?.[GENERATED_ITEMS_FILE];

    if (unchanged) {
      const cleanRec: CreateRecord = { ...nextRecord, files: derived.hashes };
      const raw = formatCreateRecord(cleanRec);
      writers.writeAtomic(recPath, raw);
      return {
        ok: true as const,
        record: cleanRec,
        recordRaw: raw,
        packageChanged: false,
      };
    }

    const limitErr = checkPackageFileLimit(scan.snapshot, [
      GENERATED_PACKAGE_FILE,
      GENERATED_ITEMS_FILE,
    ]);
    if (limitErr) return errResult(limitErr);

    // Pre-check lock validity and generated file sizes before Step 1 so failures leave disk untouched.
    const checkSize = (name: string, text: string) => {
      const size = Buffer.byteLength(text, "utf-8");
      return size > MAX_PACKAGE_FILE_BYTES
        ? sizeLimitError(name, size)
        : undefined;
    };
    const lockPath = path.join(root, LOCK_FILE);
    let sizeErr: string | undefined;
    if (existsSync(lockPath)) {
      const probe = stripLockConfirmations(
        readFileChecked(lockPath, LOCK_FILE).text,
        nextRecord.world.id,
      );
      if (!probe.ok) return probe;
      sizeErr = checkSize(LOCK_FILE, probe.lockYaml);
    }
    sizeErr ??=
      checkSize(GENERATED_PACKAGE_FILE, derived.packageYaml) ??
      checkSize(GENERATED_ITEMS_FILE, derived.itemsYaml);
    if (sizeErr) return errResult(sizeErr);

    // Step 1: persist record with target hashes and `writing: true`, then Steps 2 & 3.
    const writingRec: CreateRecord = {
      ...nextRecord,
      files: derived.hashes,
      writing: true,
    };
    writers.writeAtomic(recPath, formatCreateRecord(writingRec));
    const finished = runPackageWriteFromStep2(
      root,
      scan.snapshot,
      writingRec,
      writers,
      derived,
    );
    if (!finished.ok) return finished;
    return {
      ...finished,
      packageChanged: onDiskPkg !== undefined || onDiskItems !== undefined,
    };
  });
}

/** Executes Step 2 (always strip lock confirmations) and Step 3 (write package files, clear `writing`). */
function runPackageWriteFromStep2(
  root: string,
  snapshot: PackageDirSnapshot,
  record: CreateRecord,
  writers: Writers,
  preDerived?: DerivedPackage,
):
  | {
      readonly ok: true;
      readonly record: CreateRecord;
      readonly recordRaw: string;
    }
  | { readonly ok: false; readonly error: string } {
  const limitErr = checkPackageFileLimit(snapshot, [
    GENERATED_PACKAGE_FILE,
    GENERATED_ITEMS_FILE,
  ]);
  if (limitErr) return errResult(limitErr);
  const derived = preDerived ?? derivePackageFiles(record);
  const lockPath = path.join(root, LOCK_FILE);
  if (existsSync(lockPath)) {
    const stripped = stripLockConfirmations(
      readFileChecked(lockPath, LOCK_FILE).text,
      record.world.id,
    );
    if (!stripped.ok) return stripped;
    if (stripped.changed) writers.writeAtomic(lockPath, stripped.lockYaml);
  }
  writers.writeAtomic(
    path.join(root, GENERATED_PACKAGE_FILE),
    derived.packageYaml,
  );
  writers.writeAtomic(path.join(root, GENERATED_ITEMS_FILE), derived.itemsYaml);
  const { writing: _cleared, ...finalRec } = record;
  const completed: CreateRecord = { ...finalRec, files: derived.hashes };
  const completedRaw = formatCreateRecord(completed);
  writers.writeAtomic(path.join(root, RECORD_FILE), completedRaw);
  return { ok: true, record: completed, recordRaw: completedRaw };
}

// ---------------------------------------------------------------- CLI flag parsing & interactive I/O

function parseChoiceFlags(
  options: CreateOptions,
  lang: PlainLanguage,
):
  | { readonly ok: true; readonly choices: CreateChoices }
  | { readonly ok: false; readonly error: string } {
  const fail = (zh: string, en: string) => errResult(say(lang, zh, en));
  const posInt = (s: string) =>
    /^\d+$/.test(s) && Number(s) >= 1 ? Number(s) : undefined;

  const parseNumList = (
    rawList: readonly string[] | undefined,
    flag: string,
  ) => {
    const nums: number[] = [];
    for (const raw of rawList ?? []) {
      const trimmed = raw.trim();
      if (!trimmed) {
        return fail(
          `${flag} 需要正整数编号，例如 "1,3"`,
          `${flag} needs positive numbers like "1,3"`,
        );
      }
      for (const part of trimmed.split(",")) {
        const p = part.trim();
        if (p.toLowerCase() === "all") {
          return fail(
            `${flag} 不支持 "all"，请指定具体编号，例如 ${flag} 1,3`,
            `${flag} does not accept "all"; specify numbers like "${flag} 1,3"`,
          );
        }
        const n = posInt(p);
        if (n === undefined) {
          return fail(
            `${flag} 中的编号「${p}」无效（请用正整数，例如 "1,3"）`,
            `Invalid number "${p}" in ${flag} (use positive numbers like "1,3")`,
          );
        }
        nums.push(n);
      }
    }
    return { ok: true as const, nums };
  };

  const keep = parseNumList(options.keep, "--keep");
  if (!keep.ok) return keep;
  const drop = parseNumList(options.drop, "--drop");
  if (!drop.ok) return drop;

  const answers = new Map<number, string>();
  for (const raw of options.answer ?? []) {
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      return fail(
        `--answer "${raw}" 格式不对，应为 "<编号>=<回答>"`,
        `Invalid --answer "${raw}": expected "<number>=<text>"`,
      );
    }
    const numStr = raw.slice(0, eq).trim();
    const num = posInt(numStr);
    const text = raw.slice(eq + 1).trim();
    if (num === undefined) {
      return fail(
        `--answer "${raw}" 中的编号「${numStr}」无效`,
        `Invalid number "${numStr}" in --answer "${raw}"`,
      );
    }
    if (!text)
      return fail(
        `--answer "${raw}" 的回答不能为空`,
        `Answer text cannot be empty in --answer "${raw}"`,
      );
    if (answers.has(num))
      return fail(
        `--answer 重复指定了 #${num}`,
        `Duplicate --answer for #${num}`,
      );
    answers.set(num, text);
  }
  return {
    ok: true,
    choices: {
      ...(keep.nums.length > 0 ? { keep: keep.nums } : {}),
      ...(drop.nums.length > 0 ? { drop: drop.nums } : {}),
      ...(answers.size > 0 ? { answers } : {}),
      ...(options.defaults ? { defaults: true } : {}),
    },
  };
}

async function promptChoicesInteractive(
  record: CreateRecord,
  io: CreateIO,
  emitOut: (text: string) => void,
  lang: PlainLanguage,
): Promise<{ readonly hasAny: boolean; readonly choices: CreateChoices }> {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const keep: number[] = [];
  const drop: number[] = [];
  const answers = new Map<number, string>();
  const done = () => ({
    hasAny: keep.length > 0 || drop.length > 0 || answers.size > 0,
    choices: { keep, drop, answers },
  });

  const sortedQ = [...record.questions].sort(
    (a, b) =>
      Number(Boolean(b.blocking)) - Number(Boolean(a.blocking)) ||
      a.number - b.number,
  );
  for (const q of sortedQ) {
    const tag = q.blocking ? t("[必答] ", "[required] ") : "";
    emitOut(
      [
        "",
        t(
          `${tag}问题 #${q.number}：${q.question}`,
          `${tag}Question #${q.number}: ${q.question}`,
        ),
        t(`  原因：${q.why}`, `  Why: ${q.why}`),
        t(`  建议：${q.suggest}`, `  Suggested: ${q.suggest}`),
      ].join("\n"),
    );
    const reply = await io.readLine!(
      t(
        "你的回答（直接回车采用建议）：",
        "Your answer (press Enter for suggestion): ",
      ),
    );
    if (reply === null) return done();
    answers.set(q.number, reply.trim() || q.suggest);
  }

  for (const s of record.suggestions) {
    emitOut(
      [
        "",
        t(
          `补充 #${s.number}：${s.title}`,
          `Suggestion #${s.number}: ${s.title}`,
        ),
        t(`  内容：${s.text}`, `  Addition: ${s.text}`),
        t(`  原因：${s.why}`, `  Why: ${s.why}`),
      ].join("\n"),
    );
    const reply = await io.readLine!(
      t(
        "是否保留？（y=保留 / 直接回车=不留 / 输入改写内容）：",
        "Keep? (y=keep / Enter=drop / type modified text): ",
      ),
    );
    if (reply === null) return done();
    const trimmed = reply.trim();
    if (!trimmed || /^(?:n|no|不|不留|删|否)$/i.test(trimmed))
      drop.push(s.number);
    else if (/^(?:y|yes|是|留|保留)$/i.test(trimmed)) keep.push(s.number);
    else answers.set(s.number, trimmed);
  }
  return done();
}

/** Formats the plain-language post-confirm message (no lock filename) using the shared readiness/playability check. */
export function formatPostConfirmMessage(opts: {
  readonly dir: string;
  readonly withDirs: readonly string[];
  readonly withPkgs?: readonly LoadedPackage[];
  readonly inspection: RuleLockInspection;
  readonly confirmedNums: readonly number[];
  readonly lang: PlainLanguage;
  readonly modelSlot?: string;
  readonly configPath?: string;
}): string {
  const {
    dir,
    withDirs,
    withPkgs = [],
    inspection,
    confirmedNums,
    lang,
    modelSlot,
    configPath,
  } = opts;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const head = t(
    `已确认第 ${confirmedNums.join("、")} 条，已记下。`,
    `Confirmed #${confirmedNums.join(", #")}; saved.`,
  );

  const root = path.resolve(dir);
  const { record, paraNumByText, ideaModified, unorganizedParagraphs } =
    readOptionalRecordContext(root);

  const pkgInfo = inspection.package.info;
  const pluginNeedsConsent =
    pkgInfo?.kind === "plugin"
      ? packageNeedsConsent(pkgInfo.id, [inspection.package, ...withPkgs])
      : false;

  const readiness = assessWorldReadiness(
    {
      inspection,
      withPackages: withPkgs,
      record,
      paraNumByText,
      ideaModified,
      unorganizedParagraphs,
      pluginNeedsConsent,
    },
    lang,
  );
  const nextLines = formatNextStepLines({
    readiness,
    record,
    commands: { dir, withDirs, modelSlot, configPath },
    lang,
  });
  return [head, ...readiness.statusLines, ...nextLines].join("\n");
}

/** Reads optional `idea.record.yaml` and `idea.md` for shared `covel rules` / confirm diagnostics. */
export function readOptionalRecordContext(root: string): {
  readonly record?: CreateRecord;
  readonly paraNumByText?: ReadonlyMap<string, number>;
  readonly ideaModified: boolean;
  readonly unorganizedParagraphs: number;
} {
  let record: CreateRecord | undefined;
  let paraNumByText: Map<string, number> | undefined;
  let ideaModified = false;
  let unorganizedParagraphs = 0;
  try {
    const recPath = path.join(root, RECORD_FILE);
    if (existsSync(recPath)) {
      const parsed = parseCreateRecord(
        readFileChecked(recPath, RECORD_FILE).text,
      );
      if (parsed.ok) {
        record = parsed.record;
        const ideaPath = path.join(root, IDEA_FILE);
        if (existsSync(ideaPath)) {
          const ideaFile = readFileChecked(ideaPath, IDEA_FILE);
          ideaModified = sha256Hex(ideaFile.buf) !== record.ideaHash;
          unorganizedParagraphs = countUnorganizedParagraphs(
            ideaFile.text,
            record,
          );
          if (record.unsettled?.length) {
            // Reversed so a repeated paragraph keeps its first number.
            paraNumByText = new Map(
              splitIdea(ideaFile.text)
                .map((p): [string, number] => [p.text, p.index])
                .reverse(),
            );
          }
        }
      }
    }
  } catch {
    // Ignore unreadable optional record when rendering diagnostics.
  }
  return { record, paraNumByText, ideaModified, unorganizedParagraphs };
}

async function promptConfirmRulesInteractive(opts: {
  readonly root: string;
  readonly dir: string;
  readonly withDirs: readonly string[];
  readonly modelSlot?: string;
  readonly configPath?: string;
  readonly shownFiles: PackageFiles;
  readonly shownPluginFiles: readonly PackageFiles[];
  readonly shownInspection: RuleLockInspection;
  readonly io: CreateIO;
  readonly lang: PlainLanguage;
  readonly writers: Writers;
  readonly emitOut: (text: string) => void;
  readonly signal?: AbortSignal;
}): Promise<string | undefined> {
  const {
    root,
    dir,
    withDirs,
    modelSlot,
    configPath,
    io,
    lang,
    writers,
    emitOut,
    signal,
  } = opts;
  const t = (zh: string, en: string) => say(lang, zh, en);
  const lockPath = path.join(root, LOCK_FILE);
  let curFiles = opts.shownFiles;
  let curPluginFiles = opts.shownPluginFiles;
  let curInsp = opts.shownInspection;

  for (;;) {
    const pendingNums = curInsp.sentences.flatMap((s, i) =>
      s.status === "pending" ? [i + 1] : [],
    );
    if (pendingNums.length === 0) return undefined;

    const reply = await io.readLine!(
      t(
        "\n以上待确认的规则和效果都生效吗？（输入 y 或 是 确认，其他取消）：",
        "\nPut all pending rules and effects above into force? (type y or yes to confirm): ",
      ),
    );
    if (reply === null || !/^(?:y|yes|是|确认)$/i.test(reply.trim())) {
      return undefined;
    }

    let changedSnap:
      | { readonly files: PackageFiles; readonly pluginFiles: PackageFiles[] }
      | undefined;
    let errMsg: string | undefined;
    try {
      errMsg = await withPackageLock(dir, signal, () => {
        const freshSnap = readPackageDirStats(root);
        const freshFiles = freshSnap.files;
        const freshPluginFiles = withDirs.map((d) => readPackageDir(d));
        const freshWithPkgs = freshPluginFiles.map((f) => loadPackage(f));
        const latestRec = readRecordIfPresent(root, freshWithPkgs, dir);
        if (!latestRec.ok) return latestRec.error;
        if (latestRec.record?.writing) return midWriteError(dir);

        const sameAll =
          samePackageFiles(freshFiles, curFiles) &&
          freshPluginFiles.length === curPluginFiles.length &&
          freshPluginFiles.every((f, i) =>
            samePackageFiles(f, curPluginFiles[i]!),
          );
        if (!sameAll) {
          changedSnap = { files: freshFiles, pluginFiles: freshPluginFiles };
          return undefined;
        }

        const confirmed = confirmRules(freshFiles, pendingNums, freshWithPkgs);
        if (!confirmed.ok) return confirmed.error;
        if (confirmed.changed) {
          const limitErr = checkPackageFileLimit(freshSnap, [LOCK_FILE]);
          if (limitErr) return limitErr;
          writers.writeAtomic(lockPath, confirmed.lockYaml);
        }
        const afterFiles = confirmed.changed
          ? new Map([...freshFiles, [LOCK_FILE, confirmed.lockYaml]])
          : freshFiles;
        const afterInsp = inspectRuleLock(afterFiles, freshWithPkgs);
        emitOut(
          formatPostConfirmMessage({
            dir,
            withDirs,
            withPkgs: freshWithPkgs,
            inspection: afterInsp,
            confirmedNums: confirmed.confirmed,
            lang,
            modelSlot,
            configPath,
          }),
        );
        return undefined;
      });
    } catch (err) {
      return errorText(err);
    }

    if (errMsg) return errMsg;
    if (!changedSnap) return undefined;

    curFiles = changedSnap.files;
    curPluginFiles = changedSnap.pluginFiles;
    curInsp = inspectRuleLock(
      curFiles,
      curPluginFiles.map((f) => loadPackage(f)),
    );
    emitOut(
      [
        t(
          "包或译文在等待期间有变化，请重新核对：",
          "Package or translations changed while waiting; review the updated list:",
        ),
        formatRuleListing(curInsp, lang),
      ].join("\n"),
    );
  }
}

/** Writes all bytes synchronously to stdout/stderr fd so pipe output lands before disk mutations. */
function writeFdSync(fd: 1 | 2, text: string): void {
  const buf = Buffer.from(`${text}\n`, "utf-8");
  let offset = 0;
  while (offset < buf.length) {
    try {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EINTR" || code === "EAGAIN") continue;
      throw err;
    }
  }
}

export function createTerminalCreateIO(): {
  readonly io: CreateIO;
  close(): void;
} {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive
    ? createInterface({ input: process.stdin, output: process.stdout })
    : undefined;
  return {
    io: {
      interactive,
      write: (text) => writeFdSync(1, text),
      error: (text) => writeFdSync(2, text),
      ...(rl
        ? {
            async readLine(prompt: string): Promise<string | null> {
              try {
                return await rl.question(prompt);
              } catch {
                return null;
              }
            },
          }
        : {}),
    },
    close: () => rl?.close(),
  };
}

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
