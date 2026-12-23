/**
 * The folder of one world: the author's `idea.md`, the record of what was made
 * of it, the generated `package.yaml` (which may be hand-edited), and any extra
 * author-written files that are read and checked alongside it but never modified.
 *
 * Every file is replaced whole. Before updating `package.yaml`, the record saves
 * `was` (what `package.yaml` was last written from) so a cut at any point never
 * mistakes an outdated package for hand edits.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  CODE_FILE,
  formatCreateRecord,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  isRecordReady,
  LOCK_FILE,
  manifestKindOf,
  parseCreateRecord,
  parsePackageYaml,
  pickPlainLanguage,
  planPackage,
  RECORD_FILE,
  say,
  stripLockConfirmations,
  type CreateRecord,
  type LoadedPackage,
  type PackageData,
  type PackageFiles,
  type ParsePackageYamlResult,
  type PlainLanguage,
} from "@covel/core";
import { errorText } from "./authoring.js";
import { writeFileAtomic } from "./lock.js";
import {
  checkPackageFileLimit,
  MAX_PACKAGE_FILE_BYTES,
  readFileChecked,
  readPackageDirStats,
  type PackageDirSnapshot,
} from "./read-dir.js";

/** Lets tests act, or cut the run off, right before and after a file is replaced. */
export interface CreateFsHooks {
  beforeSwap?(filePath: string): void;
  afterSwap?(filePath: string): void;
}

/** One consistent reading of the folder and its `package.yaml`. */
export interface FolderState {
  readonly snapshot: PackageDirSnapshot;
  readonly files: PackageFiles;
  readonly extraFiles: PackageFiles;
  /** Raw bytes of `package.yaml` (preserving BOM for atomic-swap checks). */
  readonly diskText: string | undefined;
  /** Raw text of `code/index.js`, if present. */
  readonly diskCode: string | undefined;
  readonly parsed: ParsePackageYamlResult | undefined;
}

const OWN_FILES = [GENERATED_PACKAGE_FILE, LOCK_FILE, CODE_FILE];

/** Whether the record has all that a package needs. Until then an earlier package stays. */
export const isReady = isRecordReady;

export class WorldFolder {
  /** What the author writes in, as far as `idea.md` tells. */
  readonly lang: PlainLanguage;

  constructor(
    private readonly dir: string,
    private readonly hooks: CreateFsHooks = {},
  ) {
    this.lang = pickPlainLanguage(undefined, this.readIdea());
  }

  inspect(): FolderState {
    const snapshot = readPackageDirStats(this.dir);
    const extraFiles = new Map(
      [...snapshot.files].filter(([rel]) => !OWN_FILES.includes(rel)),
    );
    const diskText = this.read(GENERATED_PACKAGE_FILE);
    const diskCode = this.read(CODE_FILE);
    const parsed =
      diskText !== undefined ? parsePackageYaml(diskText) : undefined;
    return {
      snapshot,
      files: snapshot.files,
      extraFiles,
      diskText,
      diskCode,
      parsed,
    };
  }

  readRecord(): CreateRecord | undefined {
    const text = this.read(RECORD_FILE);
    if (text === undefined) return undefined;
    const parsed = parseCreateRecord(text);
    if (parsed.ok) return parsed.record;
    throw new Error(
      `${parsed.error}. Nothing was changed; fix or remove ${RECORD_FILE} before retrying.`,
    );
  }

  readIdea(): string {
    const text = this.read(IDEA_FILE);
    if (text === undefined)
      throw new Error(`Missing ${IDEA_FILE} in ${this.dir}`);
    return text;
  }

  /** Puts `text` after what the author wrote. */
  addToIdea(text: string): void {
    try {
      const before = this.readIdea();
      this.replace(IDEA_FILE, before + text, before);
    } catch (err) {
      throw this.error(
        `没能写进 ${IDEA_FILE}（${errorText(err)}）。没写进去的内容：\n${text}`,
        `Could not write to ${IDEA_FILE} (${errorText(err)}). This was not written:\n${text}`,
      );
    }
  }

  /**
   * Validates that `package.yaml` can be written: refuses an untracked package,
   * broken YAML, or a package belonging to a different ID unless `--overwrite`.
   */
  checkWritable(
    record: CreateRecord | undefined,
    overwrite: boolean,
    state: FolderState = this.inspect(),
  ): PackageData | undefined {
    let disk: PackageData | undefined;
    if (state.diskText !== undefined && !overwrite) {
      if (record === undefined) {
        throw this.error(
          `目录里已经有 ${GENERATED_PACKAGE_FILE}，但没有 ${RECORD_FILE} 记录，未覆盖任何文件。如确认要覆盖，请加上 --overwrite。`,
          `Refusing to overwrite existing ${GENERATED_PACKAGE_FILE} without ${RECORD_FILE}. Re-run with --overwrite to replace it.`,
        );
      }
      if (!state.parsed?.ok) {
        throw this.error(
          `无法读取 ${GENERATED_PACKAGE_FILE}（${state.parsed?.error ?? "invalid"}），未修改任何文件。请先修好它，或加上 --overwrite 重新生成。`,
          `Cannot read ${GENERATED_PACKAGE_FILE} (${state.parsed?.error ?? "invalid"}); nothing was changed. Fix it first, or re-run with --overwrite to regenerate.`,
        );
      }
      const data = state.parsed.data;
      const expectedKind = manifestKindOf(record.package.kind);
      const wasKind =
        typeof record.was?.kind === "string" ? record.was.kind : undefined;
      if (
        (data.kind !== expectedKind && data.kind !== wasKind) ||
        data.id !== record.package.id
      ) {
        const found = typeof data.id === "string" ? data.id : "(none)";
        if (found === record.package.id)
          throw this.error(
            `${GENERATED_PACKAGE_FILE} 的 kind 被改成了 ${String(data.kind)}，和记录的 ${expectedKind} 对不上，未修改任何文件。种类由 ${IDEA_FILE} 决定：请改回来，或加上 --overwrite 重新生成。`,
            `The kind in ${GENERATED_PACKAGE_FILE} was changed to ${String(data.kind)}, but the record says ${expectedKind}; nothing was changed. The kind follows from ${IDEA_FILE}: change it back, or re-run with --overwrite to regenerate.`,
          );
        throw this.error(
          `${GENERATED_PACKAGE_FILE} 属于另一个包（${found}），不是当前记录的包（${record.package.id}），未修改任何文件。如确认要覆盖，请加上 --overwrite。`,
          `${GENERATED_PACKAGE_FILE} belongs to another package (${found}), not this record's package (${record.package.id}); nothing was changed. Re-run with --overwrite to replace it.`,
        );
      }
      disk =
        state.diskCode !== undefined ? { ...data, code: state.diskCode } : data;
    }
    if (
      state.diskText === undefined &&
      state.diskCode !== undefined &&
      !overwrite
    ) {
      throw this.error(
        `目录里有 ${CODE_FILE}，但没有 ${GENERATED_PACKAGE_FILE}，未覆盖任何文件。请把 ${GENERATED_PACKAGE_FILE} 放回来；如确认要重新生成，请加上 --overwrite。`,
        `Found ${CODE_FILE} without ${GENERATED_PACKAGE_FILE}; nothing was changed. Restore ${GENERATED_PACKAGE_FILE}, or re-run with --overwrite to regenerate.`,
      );
    }
    const tooMany = checkPackageFileLimit(state.snapshot, OWN_FILES);
    if (tooMany) throw new Error(tooMany);
    return disk;
  }

  /** Writes `idea.record.yaml` only when its bytes actually change. */
  saveRecord(record: CreateRecord): void {
    const text = formatCreateRecord(record);
    const before = this.read(RECORD_FILE);
    if (before !== text) this.replace(RECORD_FILE, text, before);
  }

  /** Plans the save in core and writes files along the single crash-safe `was` sequence. */
  save(opts: {
    readonly record: CreateRecord;
    readonly last: CreateRecord | undefined;
    readonly plugins: readonly LoadedPackage[];
    readonly overwrite: boolean;
    readonly warn?: (text: string) => void;
  }): { readonly record: CreateRecord; readonly changed: boolean } {
    const { record, last, plugins, overwrite, warn } = opts;
    const state = this.inspect();
    const disk = this.checkWritable(last, overwrite, state);
    const plan = planPackage({
      record,
      last,
      disk,
      diskText: state.diskText,
      diskCode: state.diskCode,
      extraFiles: state.extraFiles,
      plugins,
      lang: this.lang,
    });
    // Confirmations go first, so none is left whatever happens after.
    if (plan.unconfirm) this.unconfirm(plan.record.package.id);
    if (plan.write) {
      this.saveRecord(plan.write.before);
      if (
        plan.write.packageYaml !== undefined &&
        state.parsed?.ok &&
        state.parsed.hasAuthorComments
      ) {
        warn?.(
          say(
            this.lang,
            `提示：${GENERATED_PACKAGE_FILE} 里有注释，重新写出时不会保留。`,
            `Note: ${GENERATED_PACKAGE_FILE} contains comments that will not be kept when it is rewritten.`,
          ),
        );
      }
      if (plan.write.packageYaml !== undefined) {
        this.replace(
          GENERATED_PACKAGE_FILE,
          plan.write.packageYaml,
          state.diskText,
        );
      }
      if (plan.write.code !== undefined) {
        if (plan.write.code === null) {
          this.removeFile(CODE_FILE, state.diskCode);
        } else {
          mkdirSync(path.dirname(this.path(CODE_FILE)), { recursive: true });
          this.replace(CODE_FILE, plan.write.code, state.diskCode);
        }
      }
    }
    this.saveRecord(plan.record);
    if (plan.error) throw new Error(plan.error);
    return { record: plan.record, changed: plan.write !== undefined };
  }

  saveLock(yaml: string): void {
    this.replace(LOCK_FILE, yaml, this.read(LOCK_FILE));
  }

  unconfirm(worldId: string): void {
    const lock = this.read(LOCK_FILE);
    if (lock === undefined) return;
    const stripped = stripLockConfirmations(lock, worldId);
    if (!stripped.ok) throw new Error(stripped.error);
    if (stripped.changed) this.saveLock(stripped.lockYaml);
  }

  /** Replaces `before`. If the file is something else by then, somebody is saving it right now. */
  private replace(
    name: string,
    text: string,
    before: string | undefined,
  ): void {
    const file = this.path(name);
    writeFileAtomic(file, text, MAX_PACKAGE_FILE_BYTES, () =>
      this.assertUnchanged(file, name, before),
    );
    this.hooks.afterSwap?.(file);
  }

  private removeFile(name: string, before: string | undefined): void {
    const file = this.path(name);
    this.assertUnchanged(file, name, before);
    rmSync(file, { force: true });
    this.hooks.afterSwap?.(file);
  }

  private assertUnchanged(
    file: string,
    name: string,
    before: string | undefined,
  ): void {
    this.hooks.beforeSwap?.(file);
    if (this.read(name) === before) return;
    throw this.error(
      `${name} 刚好也在被别处保存，没有覆盖它，请再运行一次`,
      `${name} was being saved by something else at the same moment and was left alone; run this again`,
    );
  }

  private path(name: string): string {
    return path.join(path.resolve(this.dir), name);
  }

  private read(name: string): string | undefined {
    return existsSync(this.path(name))
      ? readFileChecked(this.path(name), name)
      : undefined;
  }

  private error(zh: string, en: string): Error {
    return new Error(say(this.lang, zh, en));
  }
}
