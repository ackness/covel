/**
 * The folder of one world: the author's `idea.md`, the record of what was made
 * of it, and the package that follows from the record.
 *
 * Every file is replaced whole, so nothing here needs repair after a run that
 * was cut off. `idea.md` comes first and says by itself which questions it
 * answers; the package can always be made again from the record.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  derivePackageFiles,
  formatCreateRecord,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  isUneditedGeneratedFile,
  LOCK_FILE,
  parseCreateRecord,
  pickPlainLanguage,
  RECORD_FILE,
  say,
  stripLockConfirmations,
  type CreateRecord,
  type PackageFiles,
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

const OWN_FILES = [GENERATED_PACKAGE_FILE, LOCK_FILE];
const ALLOWED_DOC_FILES = ["readme.md", "setup.md"];

/** Whether the record has all that a package needs. Until then an earlier package stays. */
export const isReady = (record: CreateRecord): boolean =>
  record.start !== undefined &&
  !record.questions.some((q) => q.blocking === true);

const packageOf = (record: CreateRecord | undefined): string | undefined =>
  record && isReady(record)
    ? derivePackageFiles(record).get(GENERATED_PACKAGE_FILE)
    : undefined;

export class WorldFolder {
  /** What the author writes in, as far as `idea.md` tells. */
  readonly lang: PlainLanguage;

  constructor(
    private readonly dir: string,
    private readonly hooks: CreateFsHooks = {},
  ) {
    this.lang = pickPlainLanguage(undefined, this.readIdea());
  }

  readPackage(): PackageFiles {
    return this.readSnapshot().files;
  }

  private readSnapshot(): PackageDirSnapshot {
    const snapshot = readPackageDirStats(this.dir);
    const foreign = [...snapshot.files.keys()].filter(
      (rel) =>
        !OWN_FILES.includes(rel) &&
        !ALLOWED_DOC_FILES.includes(rel.toLowerCase()),
    );
    if (foreign.length === 0) return snapshot;
    throw this.error(
      `目录里有别的文件（${foreign.join("、")}），未写入任何内容。请先移走或删掉它们。`,
      `Refusing to write: directory contains other package files (${foreign.join(", ")}). Remove or move them first.`,
    );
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

  /** Whether the package on disk is one of ours, but not the one this record makes. */
  isOutdated(record: CreateRecord): boolean {
    const text = this.read(GENERATED_PACKAGE_FILE);
    const next = packageOf(record);
    return (
      text !== undefined &&
      next !== undefined &&
      text !== next &&
      isUneditedGeneratedFile(text)
    );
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
   * Throws when the package was edited by hand, was not made from a record, or
   * cannot be written. Returns the text of the package that may be replaced.
   */
  checkWritable(hasRecord: boolean, overwrite: boolean): string | undefined {
    const snapshot = this.readSnapshot();
    const text = this.read(GENERATED_PACKAGE_FILE);
    const isOurs =
      text === undefined || (hasRecord && isUneditedGeneratedFile(text));
    if (!isOurs && !overwrite) {
      throw this.error(
        `检测到生成文件被手改过或并非由当前记录生成（${GENERATED_PACKAGE_FILE}），未覆盖任何文件。如确认要覆盖，请加上 --overwrite。`,
        `Refusing to overwrite hand-edited or untracked generated file(s) (${GENERATED_PACKAGE_FILE}). Re-run with --overwrite to replace them.`,
      );
    }
    const tooMany = checkPackageFileLimit(snapshot, OWN_FILES);
    if (tooMany) throw new Error(tooMany);
    return text;
  }

  /** Without the package: choices only get into it once they are organized. */
  saveRecord(record: CreateRecord): void {
    const text = formatCreateRecord(record);
    this.replace(RECORD_FILE, text, this.read(RECORD_FILE));
  }

  /** Writes the record and the package that follows from it. Returns whether the package changed. */
  save(
    record: CreateRecord,
    last: CreateRecord | undefined,
    overwrite: boolean,
  ): boolean {
    const before = this.checkWritable(last !== undefined, overwrite);
    const next = packageOf(record);
    // Confirmations go first, so none is left whatever happens after. They are about the last
    // package, also if the new one is already there by other means.
    if (next && (next !== before || next !== (packageOf(last) ?? next)))
      this.unconfirm(record.world.id);
    this.saveRecord(record);
    if (next === undefined || next === before) return false;
    this.replace(GENERATED_PACKAGE_FILE, next, before);
    return true;
  }

  saveLock(yaml: string): void {
    this.replace(LOCK_FILE, yaml, this.read(LOCK_FILE));
  }

  private unconfirm(worldId: string): void {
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
    writeFileAtomic(file, text, MAX_PACKAGE_FILE_BYTES, () => {
      this.hooks.beforeSwap?.(file);
      if (this.read(name) === before) return;
      throw this.error(
        `${name} 刚好也在被别处保存，没有覆盖它，请再运行一次`,
        `${name} was being saved by something else at the same moment and was left alone; run this again`,
      );
    });
    this.hooks.afterSwap?.(file);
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
