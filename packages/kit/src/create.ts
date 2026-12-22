/**
 * `covel create` command: orchestrates `idea.md` organization, interactive
 * terminal Q&A or CLI choice flags, crash-safe append and 3-step package write
 * under the shared package lock, and rule/effect translation + confirmation.
 */
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  applyChoices,
  commitPendingAppend,
  confirmRules,
  derivePackageFiles,
  formatCreateListing,
  formatCreateRecord,
  formatRuleListing,
  GENERATED_ITEMS_FILE,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  organize,
  parseCreateRecord,
  pickPlainLanguage,
  RECORD_FILE,
  sha256Hex,
  stripLockConfirmations,
  translateRules,
  utf8Bytes,
  type CreateChoices,
  type CreateRecord,
  type DroppedItem,
  type LoadedPackage,
  type Model,
  type PackageFiles,
  type PendingAppend,
  type PlainLanguage,
  type RuleLockInspection,
} from "@covel/core";
import { formatProblem, quoteArg } from "./check.js";
import { acquirePackageLock, type FileLock } from "./lock.js";
import { modelFromSlot } from "./model.js";
import { MAX_PACKAGE_FILE_BYTES, readPackageDir } from "./read-dir.js";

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

const UTF8 = new TextDecoder("utf-8", { fatal: true });
const MAX_DIR_FILES = 2_000;
const ALLOWED_ROOT_FILES = new Set([
  IDEA_FILE.toLowerCase(),
  RECORD_FILE.toLowerCase(),
  GENERATED_PACKAGE_FILE.toLowerCase(),
  GENERATED_ITEMS_FILE.toLowerCase(),
  LOCK_FILE.toLowerCase(),
  "readme.md",
  "setup.md",
]);

let tmpSeq = 0;

export async function runCreate(options: CreateOptions): Promise<CreateResult> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const io = options.io;
  const emitOut = (text: string) => {
    outLines.push(text);
    io?.write(text);
  };
  const emitErr = (text: string) => {
    errLines.push(text);
    io?.error(text);
  };
  const finish = (exitCode: 0 | 1, requests = 0): CreateResult => ({
    exitCode,
    stdout: outLines.join("\n"),
    stderr: errLines.join("\n"),
    requests,
  });

  const hasChoiceFlags = Boolean(
    options.keep?.length ||
    options.drop?.length ||
    options.answer?.length ||
    options.defaults,
  );
  const parsedChoices = hasChoiceFlags
    ? parseChoiceFlags(options)
    : ({ ok: true, choices: undefined } as const);
  if (!parsedChoices.ok) {
    emitErr(parsedChoices.error);
    return finish(1);
  }

  const root = path.resolve(options.dir);
  const withDirs = options.withDirs ?? [];
  const wantsModel =
    options.modelSlot !== undefined || options.model !== undefined;
  const writers = makeWriters(options.fsHooks);

  let requests = 0;
  try {
    // 1. Validate directory structure, unexpected files, idea.md, and existing record (no lock yet).
    const scan = scanCreateDir(root, options.dir);
    if (!scan.ok) {
      emitErr(scan.error);
      return finish(1);
    }

    let record = scan.record;
    let followUp = false;

    // 2. Resume any interrupted append or package write before doing new work.
    if (record?.pendingAppend) {
      const resumed = await resumePendingAppendLocked(
        root,
        options.dir,
        writers,
        options.signal,
      );
      if (!resumed.ok) {
        emitErr(resumed.error);
        return finish(1);
      }
      record = resumed.record;
      if (resumed.appendedText.length > 0) followUp = true;
    }

    if (record?.writing) {
      const resumedWrite = await resumePackageWriteLocked(
        root,
        options.dir,
        writers,
        options.signal,
      );
      if (!resumedWrite.ok) {
        emitErr(resumedWrite.error);
        return finish(1);
      }
      record = resumedWrite.record;
    }

    // 3. Load and validate --with plugins and verify previously used plugins are present.
    const pluginsRes = loadWithPlugins(withDirs);
    if (!pluginsRes.ok) {
      emitErr(pluginsRes.error);
      return finish(1);
    }
    const { withPkgs, withIds } = pluginsRes;

    const currentIdea = readUtf8FileChecked(
      path.join(root, IDEA_FILE),
      IDEA_FILE,
    );
    const uiLang = pickPlainLanguage(record?.world.language, currentIdea);

    if (record && record.plugins.length > 0) {
      const missingPlugins = record.plugins.filter((id) => !withIds.has(id));
      if (missingPlugins.length > 0) {
        emitErr(formatMissingPluginsError(missingPlugins, options.dir, uiLang));
        return finish(1);
      }
    }

    const cmdInfo = {
      dir: options.dir,
      withDirs,
      modelSlot: options.modelSlot,
    };

    // 4. View-only mode (no --model, no choice flags): takes no lock, writes nothing.
    if (!wantsModel && !hasChoiceFlags) {
      if (!record) {
        emitErr(
          uiLang === "zh"
            ? `尚未整理 ${IDEA_FILE}。请先运行：covel create ${quoteArg(options.dir)} --model <slot>`
            : `${IDEA_FILE} has not been organized yet. Run: covel create ${quoteArg(options.dir)} --model <slot>`,
        );
        return finish(1);
      }
      const inspection = inspectDiskPackage(root, withPkgs);
      const listing = formatCreateListing({
        idea: currentIdea,
        record,
        ruleInspection: inspection,
        ideaModified: sha256Hex(currentIdea) !== record.ideaHash,
        commands: cmdInfo,
      });
      emitOut(listing);
      return finish(0);
    }

    // 5. Hand-edit guard before calling model (or overwriting package files).
    if (wantsModel) {
      const handErr = checkHandEditedFiles(
        root,
        record,
        options.overwrite === true,
        uiLang,
      );
      if (handErr) {
        emitErr(handErr);
        return finish(1);
      }
    }

    // 6. Apply CLI choices (--keep / --drop / --answer / --defaults) under lock.
    if (hasChoiceFlags && parsedChoices.choices) {
      if (!record) {
        emitErr(
          uiLang === "zh"
            ? `还没有整理记录，不能使用选择参数。请先运行：covel create ${quoteArg(options.dir)} --model <slot>`
            : `No ${RECORD_FILE} yet; organize first with: covel create ${quoteArg(options.dir)} --model <slot>`,
        );
        return finish(1);
      }
      const appended = await appendChoicesLocked({
        root,
        dir: options.dir,
        choices: parsedChoices.choices,
        writers,
        signal: options.signal,
      });
      if (!appended.ok) {
        emitErr(appended.error);
        return finish(1);
      }
      record = appended.record;
      followUp = appended.appendedText.length > 0;

      if (!wantsModel) {
        const afterIdea = readUtf8FileChecked(
          path.join(root, IDEA_FILE),
          IDEA_FILE,
        );
        const inspection = inspectDiskPackage(root, withPkgs);
        emitOut(
          formatCreateListing({
            idea: afterIdea,
            record,
            ruleInspection: inspection,
            ideaModified: sha256Hex(afterIdea) !== record.ideaHash,
            commands: cmdInfo,
          }),
        );
        return finish(0);
      }
    }

    // 7. Build model (counted requests, outside any lock).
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
      emitErr(errorText(err));
      return finish(1, requests);
    }

    // 8. Organize (+ interactive terminal Q&A loop).
    let droppedItems: readonly DroppedItem[] = [];
    let packageChanged = false;
    const interactive = Boolean(io?.interactive && io.readLine);

    for (;;) {
      const ideaBeforeModel = readUtf8FileChecked(
        path.join(root, IDEA_FILE),
        IDEA_FILE,
      );
      const org = await organize({
        idea: ideaBeforeModel,
        record,
        plugins: withPkgs,
        model,
        followUp,
        signal: options.signal,
      });
      if (!org.ok) {
        emitErr(org.error);
        return finish(1, requests);
      }

      droppedItems = org.dropped;
      const writeRes = await persistOrganizedLocked({
        root,
        dir: options.dir,
        nextRecord: org.record,
        overwrite: options.overwrite === true,
        writers,
        signal: options.signal,
      });
      if (!writeRes.ok) {
        emitErr(writeRes.error);
        return finish(1, requests);
      }
      record = writeRes.record;
      if (writeRes.packageChanged) packageChanged = true;

      const ideaNow = readUtf8FileChecked(
        path.join(root, IDEA_FILE),
        IDEA_FILE,
      );
      const ideaModified = sha256Hex(ideaNow) !== record.ideaHash;

      if (
        interactive &&
        !ideaModified &&
        (record.questions.length > 0 || record.suggestions.length > 0)
      ) {
        const preview = formatCreateListing({
          idea: ideaNow,
          record,
          ruleInspection: inspectDiskPackage(root, withPkgs),
          dropped: droppedItems,
          packageChanged,
          ideaModified: false,
          commands: cmdInfo,
        });
        emitOut(preview);

        const lang = pickPlainLanguage(record.world.language, ideaNow);
        const qa = await promptChoicesInteractive(record, io!, emitOut, lang);
        if (!qa.hasAny) break;

        const appended = await appendChoicesLocked({
          root,
          dir: options.dir,
          choices: qa.choices,
          writers,
          signal: options.signal,
        });
        if (!appended.ok) {
          emitErr(appended.error);
          return finish(1, requests);
        }
        record = appended.record;
        if (appended.appendedText.length > 0) {
          followUp = true;
          continue;
        }
        break;
      }

      break;
    }

    // 9. Translate rules & effects (if package is playable and on disk) + optional interactive confirm.
    const finalIdea = readUtf8FileChecked(
      path.join(root, IDEA_FILE),
      IDEA_FILE,
    );
    const finalLang = pickPlainLanguage(record!.world.language, finalIdea);
    const hasBlocking = record!.questions.some((q) => q.blocking === true);
    const packageReady = !hasBlocking && record!.start !== undefined;
    let translationErrors: readonly string[] = [];

    if (packageReady && existsSync(path.join(root, GENERATED_PACKAGE_FILE))) {
      const diskFiles = readPackageDir(root);
      const preInspection = inspectRuleLock(diskFiles, withPkgs);
      if (preInspection.sentences.length > 0) {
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
        const needsLockWrite = dryMerge
          ? !dryMerge.ok || dryMerge.changed
          : false;

        if (needsLockWrite) {
          const lock = await acquirePackageLock(options.dir, options.signal);
          try {
            const latestRec = readRecordIfPresent(root);
            if (latestRec?.ok && latestRec.record?.writing) {
              emitErr(
                `Package write is in progress in ${options.dir}; run \`covel create ${quoteArg(options.dir)}\` first.`,
              );
              return finish(1, requests);
            }
            const freshFiles = readPackageDir(root);
            const merged = mergeRuleLock({
              files: freshFiles,
              withPackages: withPkgs,
              translations: translated.translations,
            });
            if (!merged.ok) {
              emitErr(merged.error);
              return finish(1, requests);
            }
            if (merged.changed) {
              writers.writeAtomic(path.join(root, LOCK_FILE), merged.lockYaml);
            }
          } finally {
            lock.release();
          }
        }
      }
    }

    const finalFiles = existsSync(path.join(root, GENERATED_PACKAGE_FILE))
      ? readPackageDir(root)
      : undefined;
    let finalInspection = finalFiles
      ? inspectRuleLock(finalFiles, withPkgs)
      : undefined;

    const finalListing = formatCreateListing({
      idea: finalIdea,
      record: record!,
      ruleInspection: finalInspection,
      dropped: droppedItems,
      packageChanged,
      ideaModified: sha256Hex(finalIdea) !== record!.ideaHash,
      commands: cmdInfo,
    });
    emitOut(finalListing);

    // Interactive confirmation of pending rules & effects (re-verified under lock).
    if (
      interactive &&
      packageReady &&
      finalInspection &&
      finalInspection.sentences.some((s) => s.status === "pending")
    ) {
      const confErr = await promptConfirmRulesInteractive({
        root,
        dir: options.dir,
        withPkgs,
        io: io!,
        lang: finalLang,
        writers,
        emitOut,
        signal: options.signal,
      });
      if (confErr) {
        emitErr(confErr);
        return finish(1, requests);
      }
      finalInspection = inspectDiskPackage(root, withPkgs);
    }

    if (translationErrors.length > 0) {
      for (const e of translationErrors) {
        emitErr(`Translation batch failed: ${e}`);
      }
      return finish(1, requests);
    }

    return finish(0, requests);
  } catch (err) {
    if (options.signal?.aborted) {
      emitErr(errorText(err));
      return finish(1, requests);
    }
    emitErr(errorText(err));
    return finish(1, requests);
  }
}

// ---------------------------------------------------------------- directory & file checks

interface DirScanOk {
  readonly ok: true;
  readonly idea: string;
  readonly record?: CreateRecord;
}

function scanCreateDir(
  root: string,
  displayDir: string,
): DirScanOk | { readonly ok: false; readonly error: string } {
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    return {
      ok: false,
      error: `Directory does not exist: ${displayDir}`,
    };
  }
  if (rootStat.isSymbolicLink()) {
    return { ok: false, error: `Symlinks are not allowed: ${displayDir}` };
  }
  if (!rootStat.isDirectory()) {
    return { ok: false, error: `Not a directory: ${displayDir}` };
  }

  const unexpected: string[] = [];
  let fileCount = 0;

  const walk = (absDir: string, relDir: string): string | undefined => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = path.join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) return `Symlink is not allowed: ${rel}`;
      if (entry.name.startsWith(".")) continue;
      if (st.isDirectory()) {
        const subErr = walk(full, rel);
        if (subErr) return subErr;
        continue;
      }
      if (!st.isFile()) return `Unsupported file type is not allowed: ${rel}`;
      fileCount++;
      if (fileCount > MAX_DIR_FILES) {
        return `Directory exceeds the limit of ${MAX_DIR_FILES} files`;
      }
      const top = rel.split("/", 1)[0]!;
      if (top === "assets") continue;
      if (!relDir && ALLOWED_ROOT_FILES.has(entry.name.toLowerCase())) {
        continue;
      }
      unexpected.push(rel);
    }
    return undefined;
  };

  const walkErr = walk(root, "");
  if (walkErr) return { ok: false, error: walkErr };
  if (unexpected.length > 0) {
    return {
      ok: false,
      error: `Refusing to write: directory contains other package files (${unexpected.join(", ")}). Remove or move them first.`,
    };
  }

  const ideaPath = path.join(root, IDEA_FILE);
  if (!existsSync(ideaPath)) {
    return {
      ok: false,
      error: `Missing ${IDEA_FILE} in ${displayDir}`,
    };
  }
  let idea: string;
  try {
    idea = readUtf8FileChecked(ideaPath, IDEA_FILE);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }

  const recRes = readRecordIfPresent(root);
  if (recRes && !recRes.ok) return recRes;

  return { ok: true, idea, record: recRes?.record };
}

function readRecordIfPresent(
  root: string,
):
  | { readonly ok: true; readonly record: CreateRecord | undefined }
  | { readonly ok: false; readonly error: string } {
  const recPath = path.join(root, RECORD_FILE);
  if (!existsSync(recPath)) return { ok: true, record: undefined };
  let text: string;
  try {
    text = readUtf8FileChecked(recPath, RECORD_FILE);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
  const parsed = parseCreateRecord(text);
  if (!parsed.ok) {
    return {
      ok: false,
      error: `${parsed.error}. Nothing was changed; fix or remove ${RECORD_FILE} before retrying.`,
    };
  }
  return { ok: true, record: parsed.record };
}

function readUtf8FileChecked(absPath: string, relLabel: string): string {
  const st = lstatSync(absPath);
  if (st.isSymbolicLink())
    throw new Error(`Symlink is not allowed: ${relLabel}`);
  if (!st.isFile()) throw new Error(`Not a file: ${relLabel}`);
  if (st.size > MAX_PACKAGE_FILE_BYTES) {
    throw new Error(`File exceeds 1 MB (${st.size} bytes): ${relLabel}`);
  }
  const buf = readFileSync(absPath);
  if (buf.includes(0))
    throw new Error(`Non-text file is not allowed: ${relLabel}`);
  try {
    return UTF8.decode(buf);
  } catch {
    throw new Error(`Non-UTF-8 file is not allowed: ${relLabel}`);
  }
}

function checkHandEditedFiles(
  root: string,
  record: CreateRecord | undefined,
  overwrite: boolean,
  lang: PlainLanguage,
): string | undefined {
  if (overwrite || record?.writing) return undefined;
  const changed: string[] = [];
  for (const name of [GENERATED_PACKAGE_FILE, GENERATED_ITEMS_FILE] as const) {
    const filePath = path.join(root, name);
    if (!existsSync(filePath)) continue;
    const text = readUtf8FileChecked(filePath, name);
    const hash = sha256Hex(text);
    const expected = record?.files?.[name];
    if (!expected || hash !== expected) {
      changed.push(name);
    }
  }
  if (changed.length === 0) return undefined;
  return lang === "zh"
    ? `检测到生成文件被手改过或并非由当前记录生成（${changed.join("、")}），未覆盖任何文件。如确认要覆盖，请加上 --overwrite。`
    : `Refusing to overwrite hand-edited or untracked generated file(s) (${changed.join(", ")}). Re-run with --overwrite to replace them.`;
}

function loadWithPlugins(withDirs: readonly string[]):
  | {
      readonly ok: true;
      readonly withPkgs: readonly LoadedPackage[];
      readonly withIds: ReadonlySet<string>;
    }
  | { readonly ok: false; readonly error: string } {
  const withPkgs: LoadedPackage[] = [];
  const withIds = new Set<string>();
  for (const dir of withDirs) {
    let files: PackageFiles;
    try {
      files = readPackageDir(dir);
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
    const pkg = loadPackage(files);
    if (!pkg.info) {
      const errs = pkg.problems
        .filter((p) => p.level === "error")
        .map((p) => formatProblem(p, dir));
      return {
        ok: false,
        error: errs.join("\n") || `Invalid plugin package in ${dir}`,
      };
    }
    if (pkg.info.kind !== "plugin") {
      return {
        ok: false,
        error: `--with ${dir} is a world package ("${pkg.info.id}"), not a plugin`,
      };
    }
    const err = pkg.problems.find((p) => p.level === "error");
    if (err) {
      return { ok: false, error: formatProblem(err, dir) };
    }
    withPkgs.push(pkg);
    withIds.add(pkg.info.id);
  }
  return { ok: true, withPkgs, withIds };
}

function formatMissingPluginsError(
  missing: readonly string[],
  dir: string,
  lang: PlainLanguage,
): string {
  const list = missing.join(lang === "zh" ? "、" : ", ");
  if (lang === "zh") {
    return [
      `上次整理使用了插件 ${list}，这次没有通过 --with 提供，已停下。`,
      `如果还要用这些插件，请补上 --with <插件目录>；如果确实不要了，请把 ${IDEA_FILE} 单独复制到一个空目录重新整理（未处理的问题和确认不会带过去）。`,
      `目录：${dir}`,
    ].join("\n");
  }
  return [
    `Previously used plugin(s) ${list} were not passed with --with; stopped.`,
    `Pass them with --with <plugin-dir>, or if you no longer want them, copy ${IDEA_FILE} alone into an empty folder and organize again (open questions and confirmations will not carry over).`,
  ].join("\n");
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

// ---------------------------------------------------------------- locked writes & recovery

interface Writers {
  writeAtomic(filePath: string, content: string): void;
  appendFile(filePath: string, bytes: Uint8Array): void;
}

function makeWriters(hooks?: CreateFsHooks): Writers {
  const defaultAtomic = (filePath: string, content: string) => {
    const dir = path.dirname(filePath);
    const tmp = path.join(
      dir,
      `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`,
    );
    try {
      writeFileSync(tmp, content, "utf-8");
      renameSync(tmp, filePath);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // Best-effort temp cleanup.
      }
      throw err;
    }
  };
  const defaultAppend = (filePath: string, bytes: Uint8Array) => {
    const fd = openSync(filePath, "a");
    try {
      writeSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
  };

  return {
    writeAtomic(filePath, content) {
      const size = Buffer.byteLength(content, "utf-8");
      if (size > MAX_PACKAGE_FILE_BYTES) {
        throw new Error(
          `Refusing to write ${path.basename(filePath)}: ${size} bytes exceeds the 1 MB limit (${MAX_PACKAGE_FILE_BYTES} bytes).`,
        );
      }
      if (hooks?.writeAtomic) hooks.writeAtomic(filePath, content);
      else defaultAtomic(filePath, content);
    },
    appendFile(filePath, bytes) {
      if (hooks?.appendFile) hooks.appendFile(filePath, bytes);
      else defaultAppend(filePath, bytes);
    },
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function endsWithBytes(buf: Uint8Array, suffix: Uint8Array): boolean {
  if (suffix.length > buf.length) return false;
  const start = buf.length - suffix.length;
  for (let i = 0; i < suffix.length; i++) {
    if (buf[start + i] !== suffix[i]) return false;
  }
  return true;
}

async function resumePendingAppendLocked(
  root: string,
  dir: string,
  writers: Writers,
  signal?: AbortSignal,
): Promise<
  | {
      readonly ok: true;
      readonly record: CreateRecord;
      readonly appendedText: string;
    }
  | { readonly ok: false; readonly error: string }
> {
  const lock = await acquirePackageLock(dir, signal);
  try {
    const recRes = readRecordIfPresent(root);
    if (!recRes.ok || !recRes.record) {
      return {
        ok: false,
        error: recRes.ok ? `Missing ${RECORD_FILE}` : recRes.error,
      };
    }
    const record = recRes.record;
    const pending = record.pendingAppend;
    if (!pending) return { ok: true, record, appendedText: "" };

    const ideaPath = path.join(root, IDEA_FILE);
    const recPath = path.join(root, RECORD_FILE);
    const currentBytes = new Uint8Array(readFileSync(ideaPath));
    const wantBytes = utf8Bytes(pending.text);

    const prefixMatches =
      currentBytes.length >= pending.beforeSize &&
      sha256Hex(currentBytes.subarray(0, pending.beforeSize)) ===
        pending.beforeHash;

    if (!prefixMatches) {
      const lang = pickPlainLanguage(record.world.language, pending.text);
      const { pendingAppend: _drop, ...cleared } = record;
      writers.writeAtomic(recPath, formatCreateRecord(cleared));
      return {
        ok: false,
        error:
          lang === "zh"
            ? `上次追加 ${IDEA_FILE} 中断后文档又被修改过，未自动写入。以下内容未自动追加，请自行决定是否粘贴到 ${IDEA_FILE}：\n\n${pending.text}`
            : `${IDEA_FILE} was modified after an interrupted append; nothing was auto-written. Unwritten text:\n\n${pending.text}`,
      };
    }

    const tail = currentBytes.subarray(pending.beforeSize);
    if (bytesEqual(tail, wantBytes)) {
      const doneRec = commitPendingAppend(
        record,
        pending,
        sha256Hex(currentBytes),
      );
      writers.writeAtomic(recPath, formatCreateRecord(doneRec));
      return { ok: true, record: doneRec, appendedText: pending.text };
    }

    if (
      tail.length < wantBytes.length &&
      bytesEqual(tail, wantBytes.subarray(0, tail.length))
    ) {
      const remaining = wantBytes.subarray(tail.length);
      if (currentBytes.length + remaining.length > MAX_PACKAGE_FILE_BYTES) {
        return {
          ok: false,
          error: `Appending to ${IDEA_FILE} would exceed the 1 MB limit (${MAX_PACKAGE_FILE_BYTES} bytes).`,
        };
      }
      writers.appendFile(ideaPath, remaining);
      const afterBytes = new Uint8Array(readFileSync(ideaPath));
      const cleanAfter =
        afterBytes.length === pending.beforeSize + wantBytes.length &&
        sha256Hex(afterBytes.subarray(0, pending.beforeSize)) ===
          pending.beforeHash &&
        bytesEqual(afterBytes.subarray(pending.beforeSize), wantBytes);
      const nextHash = cleanAfter ? sha256Hex(afterBytes) : pending.beforeHash;
      const doneRec = commitPendingAppend(record, pending, nextHash);
      writers.writeAtomic(recPath, formatCreateRecord(doneRec));
      return { ok: true, record: doneRec, appendedText: pending.text };
    }

    // Tail diverged from what we meant to append -> document was edited after the crash.
    const lang = pickPlainLanguage(record.world.language, pending.text);
    const { pendingAppend: _drop, ...cleared } = record;
    writers.writeAtomic(recPath, formatCreateRecord(cleared));
    return {
      ok: false,
      error:
        lang === "zh"
          ? `上次追加 ${IDEA_FILE} 中断后文档末尾被修改过，未自动写入。以下内容未自动追加：\n\n${pending.text}`
          : `${IDEA_FILE} was edited after an interrupted append; nothing was auto-written. Unwritten text:\n\n${pending.text}`,
    };
  } finally {
    lock.release();
  }
}

async function appendChoicesLocked(opts: {
  readonly root: string;
  readonly dir: string;
  readonly choices: CreateChoices;
  readonly writers: Writers;
  readonly signal?: AbortSignal;
}): Promise<
  | {
      readonly ok: true;
      readonly record: CreateRecord;
      readonly appendedText: string;
    }
  | { readonly ok: false; readonly error: string }
> {
  const { root, dir, choices, writers, signal } = opts;
  const lock = await acquirePackageLock(dir, signal);
  try {
    const recRes = readRecordIfPresent(root);
    if (!recRes.ok || !recRes.record) {
      return {
        ok: false,
        error: recRes.ok ? `Missing ${RECORD_FILE}` : recRes.error,
      };
    }
    const record = recRes.record;
    const ideaPath = path.join(root, IDEA_FILE);
    const recPath = path.join(root, RECORD_FILE);
    const beforeBytes = new Uint8Array(readFileSync(ideaPath));
    const beforeIdea = readUtf8FileChecked(ideaPath, IDEA_FILE);

    const applied = applyChoices({ idea: beforeIdea, record, choices });
    if (!applied.ok) return applied;

    // Only drops (nothing to append to idea.md): update record atomically.
    if (applied.appendText.length === 0) {
      writers.writeAtomic(recPath, formatCreateRecord(applied.nextRecord));
      return { ok: true, record: applied.nextRecord, appendedText: "" };
    }

    const appendBytes = utf8Bytes(applied.appendText);
    if (beforeBytes.length + appendBytes.length > MAX_PACKAGE_FILE_BYTES) {
      return {
        ok: false,
        error: `Appending to ${IDEA_FILE} would exceed the 1 MB limit (${MAX_PACKAGE_FILE_BYTES} bytes).`,
      };
    }

    const pending: PendingAppend = {
      beforeHash: sha256Hex(beforeBytes),
      beforeSize: beforeBytes.length,
      text: applied.appendText,
      processedNumbers: applied.processedNumbers,
      rejected: applied.rejected,
    };
    const recordWithPending: CreateRecord = {
      ...record,
      pendingAppend: pending,
    };

    // 1. Persist pendingAppend in record first.
    writers.writeAtomic(recPath, formatCreateRecord(recordWithPending));
    // 2. Append in O_APPEND mode so concurrent editor saves are preserved.
    writers.appendFile(ideaPath, appendBytes);
    // 3. Verify result on disk and finalize record.
    const afterBytes = new Uint8Array(readFileSync(ideaPath));
    const exactMatch =
      afterBytes.length === beforeBytes.length + appendBytes.length &&
      sha256Hex(afterBytes.subarray(0, beforeBytes.length)) ===
        pending.beforeHash &&
      bytesEqual(afterBytes.subarray(beforeBytes.length), appendBytes);

    if (!exactMatch && !endsWithBytes(afterBytes, appendBytes)) {
      return {
        ok: false,
        error: `Appended text could not be verified in ${IDEA_FILE}.`,
      };
    }

    // If an editor saved concurrently before O_APPEND, keep the old ideaHash so the edit triggers re-organize.
    const nextHash = exactMatch ? sha256Hex(afterBytes) : pending.beforeHash;
    const finalRecord = commitPendingAppend(
      recordWithPending,
      pending,
      nextHash,
    );
    writers.writeAtomic(recPath, formatCreateRecord(finalRecord));
    return {
      ok: true,
      record: finalRecord,
      appendedText: applied.appendText,
    };
  } finally {
    lock.release();
  }
}

async function resumePackageWriteLocked(
  root: string,
  dir: string,
  writers: Writers,
  signal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly record: CreateRecord }
  | { readonly ok: false; readonly error: string }
> {
  const lock = await acquirePackageLock(dir, signal);
  try {
    const recRes = readRecordIfPresent(root);
    if (!recRes.ok || !recRes.record) {
      return {
        ok: false,
        error: recRes.ok ? `Missing ${RECORD_FILE}` : recRes.error,
      };
    }
    const record = recRes.record;
    if (!record.writing) return { ok: true, record };
    return runPackageWriteFromStep2(root, record, writers);
  } finally {
    lock.release();
  }
}

async function persistOrganizedLocked(opts: {
  readonly root: string;
  readonly dir: string;
  readonly nextRecord: CreateRecord;
  readonly overwrite: boolean;
  readonly writers: Writers;
  readonly signal?: AbortSignal;
}): Promise<
  | {
      readonly ok: true;
      readonly record: CreateRecord;
      readonly packageChanged: boolean;
    }
  | { readonly ok: false; readonly error: string }
> {
  const { root, dir, nextRecord, overwrite, writers, signal } = opts;
  const lock = await acquirePackageLock(dir, signal);
  try {
    const scan = scanCreateDir(root, dir);
    if (!scan.ok) return scan;
    const prevRecord = scan.record;
    const lang = pickPlainLanguage(nextRecord.world.language, scan.idea);
    const handErr = checkHandEditedFiles(root, prevRecord, overwrite, lang);
    if (handErr) return { ok: false, error: handErr };

    const recPath = path.join(root, RECORD_FILE);
    const hasBlocking = nextRecord.questions.some((q) => q.blocking === true);
    const canWritePkg = !hasBlocking && nextRecord.start !== undefined;

    // Blocking question remains: write only record, leaving the previous playable package untouched.
    if (!canWritePkg) {
      const recordOnly: CreateRecord = {
        ...nextRecord,
        ...(prevRecord?.files !== undefined ? { files: prevRecord.files } : {}),
      };
      writers.writeAtomic(recPath, formatCreateRecord(recordOnly));
      return { ok: true, record: recordOnly, packageChanged: false };
    }

    const derived = derivePackageFiles(nextRecord);
    const pkgPath = path.join(root, GENERATED_PACKAGE_FILE);
    const itemsPath = path.join(root, GENERATED_ITEMS_FILE);
    const onDiskPkg = existsSync(pkgPath)
      ? sha256Hex(readUtf8FileChecked(pkgPath, GENERATED_PACKAGE_FILE))
      : undefined;
    const onDiskItems = existsSync(itemsPath)
      ? sha256Hex(readUtf8FileChecked(itemsPath, GENERATED_ITEMS_FILE))
      : undefined;
    const pkgChanged =
      onDiskPkg !== derived.hashes[GENERATED_PACKAGE_FILE] ||
      onDiskItems !== derived.hashes[GENERATED_ITEMS_FILE];

    if (!pkgChanged) {
      const cleanRec: CreateRecord = { ...nextRecord, files: derived.hashes };
      writers.writeAtomic(recPath, formatCreateRecord(cleanRec));
      return { ok: true, record: cleanRec, packageChanged: false };
    }

    // Pre-check lock validity and generated file sizes before Step 1 so failures leave disk untouched.
    const lockPath = path.join(root, LOCK_FILE);
    if (existsSync(lockPath)) {
      const lockText = readUtf8FileChecked(lockPath, LOCK_FILE);
      const probe = stripLockConfirmations(lockText, nextRecord.world.id);
      if (!probe.ok) return probe;
      if (Buffer.byteLength(probe.lockYaml, "utf-8") > MAX_PACKAGE_FILE_BYTES) {
        return {
          ok: false,
          error: `${LOCK_FILE} exceeds the 1 MB limit (${MAX_PACKAGE_FILE_BYTES} bytes).`,
        };
      }
    }
    for (const [name, text] of [
      [GENERATED_PACKAGE_FILE, derived.packageYaml],
      [GENERATED_ITEMS_FILE, derived.itemsYaml],
    ] as const) {
      const size = Buffer.byteLength(text, "utf-8");
      if (size > MAX_PACKAGE_FILE_BYTES) {
        return {
          ok: false,
          error: `Generated ${name} is ${size} bytes, exceeding the 1 MB limit (${MAX_PACKAGE_FILE_BYTES} bytes).`,
        };
      }
    }

    // Step 1: persist record with new result, target file hashes, and `writing` flag.
    const writingRec: CreateRecord = {
      ...nextRecord,
      files: derived.hashes,
      writing: { packageChanged: true },
    };
    writers.writeAtomic(recPath, formatCreateRecord(writingRec));

    // Steps 2 & 3.
    const finished = runPackageWriteFromStep2(root, writingRec, writers);
    if (!finished.ok) return finished;
    return { ok: true, record: finished.record, packageChanged: true };
  } finally {
    lock.release();
  }
}

/** Executes Steps 2 (strip lock confirmations if changed) and 3 (write package files, clear `writing`). */
function runPackageWriteFromStep2(
  root: string,
  record: CreateRecord,
  writers: Writers,
):
  | { readonly ok: true; readonly record: CreateRecord }
  | { readonly ok: false; readonly error: string } {
  const derived = derivePackageFiles(record);
  const lockPath = path.join(root, LOCK_FILE);

  // Step 2: if package content changed, strip all confirmations in covel.lock.yaml (keep translations).
  if (record.writing?.packageChanged && existsSync(lockPath)) {
    const lockText = readUtf8FileChecked(lockPath, LOCK_FILE);
    const stripped = stripLockConfirmations(lockText, record.world.id);
    if (!stripped.ok) return stripped;
    if (stripped.changed) {
      writers.writeAtomic(lockPath, stripped.lockYaml);
    }
  }

  // Step 3: write package.yaml and items.yaml, then clear `writing` in record.
  writers.writeAtomic(
    path.join(root, GENERATED_PACKAGE_FILE),
    derived.packageYaml,
  );
  writers.writeAtomic(path.join(root, GENERATED_ITEMS_FILE), derived.itemsYaml);
  const { writing: _cleared, ...finalRec } = record;
  const completed: CreateRecord = { ...finalRec, files: derived.hashes };
  writers.writeAtomic(
    path.join(root, RECORD_FILE),
    formatCreateRecord(completed),
  );
  return { ok: true, record: completed };
}

// ---------------------------------------------------------------- CLI flag parsing & interactive I/O

function parseChoiceFlags(
  options: CreateOptions,
):
  | { readonly ok: true; readonly choices: CreateChoices }
  | { readonly ok: false; readonly error: string } {
  const parseNumList = (
    rawList: readonly string[] | undefined,
    flag: string,
  ):
    | { readonly ok: true; readonly nums: number[] }
    | { readonly ok: false; readonly error: string } => {
    const nums: number[] = [];
    for (const raw of rawList ?? []) {
      const trimmed = raw.trim();
      if (!trimmed) {
        return {
          ok: false,
          error: `${flag} needs positive numbers like "1,3"`,
        };
      }
      for (const part of trimmed.split(",")) {
        const p = part.trim();
        if (p.toLowerCase() === "all") {
          return {
            ok: false,
            error: `${flag} does not accept "all"; specify numbers like "${flag} 1,3"`,
          };
        }
        if (!/^\d+$/.test(p) || Number(p) < 1) {
          return {
            ok: false,
            error: `Invalid number "${p}" in ${flag} (use positive numbers like "1,3")`,
          };
        }
        nums.push(Number(p));
      }
    }
    return { ok: true, nums };
  };

  const keep = parseNumList(options.keep, "--keep");
  if (!keep.ok) return keep;
  const drop = parseNumList(options.drop, "--drop");
  if (!drop.ok) return drop;

  const answers = new Map<number, string>();
  for (const raw of options.answer ?? []) {
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      return {
        ok: false,
        error: `Invalid --answer "${raw}": expected "<number>=<text>"`,
      };
    }
    const numStr = raw.slice(0, eq).trim();
    const text = raw.slice(eq + 1).trim();
    if (!/^\d+$/.test(numStr) || Number(numStr) < 1) {
      return {
        ok: false,
        error: `Invalid number "${numStr}" in --answer "${raw}"`,
      };
    }
    if (!text) {
      return {
        ok: false,
        error: `Answer text cannot be empty in --answer "${raw}"`,
      };
    }
    const num = Number(numStr);
    if (answers.has(num)) {
      return {
        ok: false,
        error: `Duplicate --answer for #${num}`,
      };
    }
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
  const zh = lang === "zh";
  const keep: number[] = [];
  const drop: number[] = [];
  const answers = new Map<number, string>();

  const orderedQuestions = [...record.questions].sort(
    (a, b) =>
      Number(Boolean(b.blocking)) - Number(Boolean(a.blocking)) ||
      a.number - b.number,
  );

  for (const q of orderedQuestions) {
    const tag = q.blocking ? (zh ? "[必答] " : "[required] ") : "";
    emitOut(
      [
        "",
        zh
          ? `${tag}问题 #${q.number}：${q.question}`
          : `${tag}Question #${q.number}: ${q.question}`,
        zh ? `  原因：${q.why}` : `  Why: ${q.why}`,
        zh ? `  建议：${q.suggest}` : `  Suggested: ${q.suggest}`,
      ].join("\n"),
    );
    const reply = await io.readLine!(
      zh
        ? "你的回答（直接回车采用建议）："
        : "Your answer (press Enter for suggestion): ",
    );
    if (reply === null) {
      return {
        hasAny: keep.length > 0 || drop.length > 0 || answers.size > 0,
        choices: { keep, drop, answers },
      };
    }
    const trimmed = reply.trim();
    answers.set(q.number, trimmed || q.suggest);
  }

  for (const s of record.suggestions) {
    emitOut(
      [
        "",
        zh
          ? `补充 #${s.number}：${s.title}`
          : `Suggestion #${s.number}: ${s.title}`,
        zh ? `  内容：${s.text}` : `  Addition: ${s.text}`,
        zh ? `  原因：${s.why}` : `  Why: ${s.why}`,
      ].join("\n"),
    );
    const reply = await io.readLine!(
      zh
        ? "是否保留？（y=保留 / 直接回车=不留 / 输入改写内容）："
        : "Keep? (y=keep / Enter=drop / type modified text): ",
    );
    if (reply === null) {
      return {
        hasAny: keep.length > 0 || drop.length > 0 || answers.size > 0,
        choices: { keep, drop, answers },
      };
    }
    const trimmed = reply.trim();
    if (!trimmed || /^(?:n|no|不|不留|删|否)$/i.test(trimmed)) {
      drop.push(s.number);
    } else if (/^(?:y|yes|是|留|保留)$/i.test(trimmed)) {
      keep.push(s.number);
    } else {
      answers.set(s.number, trimmed);
    }
  }

  return {
    hasAny: keep.length > 0 || drop.length > 0 || answers.size > 0,
    choices: { keep, drop, answers },
  };
}

async function promptConfirmRulesInteractive(opts: {
  readonly root: string;
  readonly dir: string;
  readonly withPkgs: readonly LoadedPackage[];
  readonly io: CreateIO;
  readonly lang: PlainLanguage;
  readonly writers: Writers;
  readonly emitOut: (text: string) => void;
  readonly signal?: AbortSignal;
}): Promise<string | undefined> {
  const { root, dir, withPkgs, io, lang, writers, emitOut, signal } = opts;
  const zh = lang === "zh";
  const lockPath = path.join(root, LOCK_FILE);

  for (;;) {
    const shownLock = existsSync(lockPath)
      ? readUtf8FileChecked(lockPath, LOCK_FILE)
      : "";
    const preFiles = readPackageDir(root);
    const preInsp = inspectRuleLock(preFiles, withPkgs);
    const pendingNums = preInsp.sentences.flatMap((s, i) =>
      s.status === "pending" ? [i + 1] : [],
    );
    if (pendingNums.length === 0) return undefined;

    const reply = await io.readLine!(
      zh
        ? "\n以上待确认的规则和效果都生效吗？（输入 y 或 是 确认，其他取消）："
        : "\nPut all pending rules and effects above into force? (type y or yes to confirm): ",
    );
    if (reply === null || !/^(?:y|yes|是|确认)$/i.test(reply.trim())) {
      return undefined;
    }

    let lock: FileLock;
    try {
      lock = await acquirePackageLock(dir, signal);
    } catch (err) {
      return errorText(err);
    }

    let changedWhileWaiting = false;
    try {
      const latestRec = readRecordIfPresent(root);
      if (latestRec?.ok && latestRec.record?.writing) {
        return `Package write is in progress in ${dir}; run \`covel create ${quoteArg(dir)}\` first.`;
      }
      const currentLock = existsSync(lockPath)
        ? readUtf8FileChecked(lockPath, LOCK_FILE)
        : "";
      if (currentLock !== shownLock) {
        changedWhileWaiting = true;
      } else {
        const freshFiles = readPackageDir(root);
        const confirmed = confirmRules(freshFiles, pendingNums, withPkgs);
        if (!confirmed.ok) return confirmed.error;
        if (confirmed.changed) {
          writers.writeAtomic(lockPath, confirmed.lockYaml);
        }
        emitOut(
          zh
            ? `已确认第 ${confirmed.confirmed.join("、")} 条，已更新 ${LOCK_FILE}。`
            : `Confirmed #${confirmed.confirmed.join(", #")} and updated ${LOCK_FILE}.`,
        );
        return undefined;
      }
    } finally {
      lock.release();
    }

    if (changedWhileWaiting) {
      const updatedInsp = inspectRuleLock(readPackageDir(root), withPkgs);
      emitOut(
        [
          zh
            ? "译文在等待期间有变化，请重新核对："
            : "Translations changed while waiting; review the updated list:",
          formatRuleListing(updatedInsp, lang),
        ].join("\n"),
      );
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
      write: (text) => console.log(text),
      error: (text) => console.error(text),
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
