/**
 * The folder of one world: the author's `idea.md`, the record of what was made
 * of it, and the package that follows from the record.
 *
 * Nothing here needs repair after a run that was cut off. `idea.md` is only
 * appended to, and says by itself which questions it answers. The package can
 * always be made again from the record, which is written first.
 */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  truncateSync,
} from "node:fs";
import path from "node:path";
import {
  derivePackageFiles,
  formatCreateRecord,
  GENERATED_ITEMS_FILE,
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
  MAX_PACKAGE_FILE_BYTES,
  readFileChecked,
  readPackageDir,
} from "./read-dir.js";

/** Injectable low-level file writers for deterministic crash testing. */
export interface CreateFsHooks {
  writeAtomic?(filePath: string, content: string): void;
  appendFile?(filePath: string, text: string): void;
}

const GENERATED_FILES = [GENERATED_PACKAGE_FILE, GENERATED_ITEMS_FILE];
const ALLOWED_DOC_FILES = new Set(["readme.md", "setup.md"]);

/** Whether the record has all that a package needs. Until then an earlier package stays. */
export const isReady = (record: CreateRecord): boolean =>
  record.start !== undefined &&
  !record.questions.some((q) => q.blocking === true);

export class WorldFolder {
  constructor(
    private readonly dir: string,
    private readonly hooks: CreateFsHooks = {},
  ) {}

  /** Reads what is there and refuses files that writing a package could spoil. */
  open(): { readonly files: PackageFiles; readonly record?: CreateRecord } {
    const files = this.readPackage();
    const idea = this.readIdea();
    const foreign = [...files.keys()].filter(
      (rel) =>
        ![...GENERATED_FILES, LOCK_FILE].includes(rel) &&
        (rel.includes("/") || !ALLOWED_DOC_FILES.has(rel.toLowerCase())),
    );
    if (foreign.length > 0) {
      throw new Error(
        say(
          pickPlainLanguage(undefined, idea),
          `目录里有别的文件（${foreign.join("、")}），未写入任何内容。请先移走或删掉它们。`,
          `Refusing to write: directory contains other package files (${foreign.join(", ")}). Remove or move them first.`,
        ),
      );
    }
    const text = this.read(RECORD_FILE);
    if (text === undefined) return { files };
    const parsed = parseCreateRecord(text);
    if (!parsed.ok) {
      throw new Error(
        `${parsed.error}. Nothing was changed; fix or remove ${RECORD_FILE} before retrying.`,
      );
    }
    return { files, record: parsed.record };
  }

  readPackage(): PackageFiles {
    return readPackageDir(this.dir);
  }

  readIdea(): string {
    const text = this.read(IDEA_FILE);
    if (text === undefined)
      throw new Error(`Missing ${IDEA_FILE} in ${this.dir}`);
    return text;
  }

  /** Appended, never rewritten: the author may have saved the file just now. */
  appendToIdea(text: string, lang: PlainLanguage): void {
    const file = this.path(IDEA_FILE);
    const before = this.readIdea();
    checkSize(IDEA_FILE, before + text);
    try {
      (this.hooks.appendFile ?? appendFileSync)(file, text);
    } catch (err) {
      removePartialAppend(file, Buffer.byteLength(before), text);
      throw new Error(
        say(
          lang,
          `没能写进 ${IDEA_FILE}（${errorText(err)}）。没写进去的内容：\n${text}`,
          `Could not write to ${IDEA_FILE} (${errorText(err)}). This was not written:\n${text}`,
        ),
      );
    }
  }

  /** Throws when a generated file was edited, or was not made from this record. */
  refuseHandEdits(record: CreateRecord | undefined, lang: PlainLanguage): void {
    const edited = GENERATED_FILES.filter((name) => {
      const text = this.read(name);
      return text !== undefined && !(record && isUneditedGeneratedFile(text));
    });
    if (edited.length === 0) return;
    throw new Error(
      say(
        lang,
        `检测到生成文件被手改过或并非由当前记录生成（${edited.join("、")}），未覆盖任何文件。如确认要覆盖，请加上 --overwrite。`,
        `Refusing to overwrite hand-edited or untracked generated file(s) (${edited.join(", ")}). Re-run with --overwrite to replace them.`,
      ),
    );
  }

  /** Without the package: choices only get into it once they are organized. */
  saveRecord(record: CreateRecord): void {
    this.write([[RECORD_FILE, formatCreateRecord(record)]]);
  }

  /** Writes the record and the package that follows from it. Returns whether package files changed. */
  save(record: CreateRecord): boolean {
    const outdated = isReady(record)
      ? [...derivePackageFiles(record)].filter(
          ([name, text]) => this.read(name) !== text,
        )
      : [];
    const writes: [string, string][] = [
      [RECORD_FILE, formatCreateRecord(record)],
    ];
    const lock = outdated.length > 0 ? this.read(LOCK_FILE) : undefined;
    if (lock !== undefined) {
      // Before the package: nobody confirmed what its rules will do from now on.
      const stripped = stripLockConfirmations(lock, record.world.id);
      if (!stripped.ok) throw new Error(stripped.error);
      if (stripped.changed) writes.push([LOCK_FILE, stripped.lockYaml]);
    }
    this.write([...writes, ...outdated]);
    return outdated.length > 0;
  }

  /** Writes files in this order, each one whole, or none when one is too large. */
  write(files: Iterable<readonly [name: string, text: string]>): void {
    const all = [...files];
    for (const [name, text] of all) checkSize(name, text);
    for (const [name, text] of all) {
      if (this.hooks.writeAtomic) this.hooks.writeAtomic(this.path(name), text);
      else writeFileAtomic(this.path(name), text, MAX_PACKAGE_FILE_BYTES);
    }
  }

  private path(name: string): string {
    return path.join(path.resolve(this.dir), name);
  }

  private read(name: string): string | undefined {
    return existsSync(this.path(name))
      ? readFileChecked(this.path(name), name)
      : undefined;
  }
}

/** A full disk may leave half a sentence, even half a letter, which would make the file unreadable. */
function removePartialAppend(file: string, size: number, text: string): void {
  try {
    const rest = readFileSync(file).subarray(size);
    if (Buffer.from(text).subarray(0, rest.length).equals(rest))
      truncateSync(file, size);
  } catch {
    // The author still gets the text back from the error about the append.
  }
}

function checkSize(name: string, text: string): void {
  const bytes = Buffer.byteLength(text, "utf-8");
  if (bytes <= MAX_PACKAGE_FILE_BYTES) return;
  throw new Error(
    `${name} is ${bytes} bytes, exceeding the 1 MB limit (${MAX_PACKAGE_FILE_BYTES} bytes).`,
  );
}
