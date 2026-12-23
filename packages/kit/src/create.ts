/**
 * `covel create`: a model organizes `idea.md` into a world package, the author
 * answers what it left open, and rules are translated for them to confirm.
 */
import {
  applyChoices,
  confirmRules,
  formatCreateListing,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  modelSlotNote,
  organize,
  pickPlainLanguage,
  quoteShellArg,
  say,
  sha256Hex,
  translateRules,
  type CreateChoices,
  type CreateRecord,
  type LoadedPackage,
  type Model,
  type PackageFiles,
  type PlainLanguage,
  type TypeItem,
} from "@covel/core";
import {
  checkWithPackagesActive,
  errorText,
  formatPostConfirmMessage,
  missingRecordPlugins,
} from "./authoring.js";
import {
  askChoices,
  hasChoiceFlags,
  isYes,
  parseChoiceFlags,
  type ChoiceFlags,
  type CreateIO,
} from "./create-ask.js";
import { isReady, WorldFolder, type CreateFsHooks } from "./create-folder.js";
import { acquirePackageLock } from "./lock.js";
import { modelFromSlot } from "./model.js";
import { readPackageDir } from "./read-dir.js";

export type { CreateFsHooks, CreateIO };

export interface CreateOptions extends ChoiceFlags {
  readonly dir: string;
  readonly withDirs?: readonly string[];
  readonly modelSlot?: string;
  readonly configPath?: string;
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

const wantsModel = (options: CreateOptions): boolean =>
  options.modelSlot !== undefined || options.model !== undefined;

export async function runCreate(options: CreateOptions): Promise<CreateResult> {
  const { dir, io, signal } = options;
  const out: string[] = [];
  const errors: string[] = [];
  const print = (text: string) => (out.push(text), io?.write(text));
  const complain = (text: string) => (errors.push(text), io?.error(text));
  let requests = 0;

  const folder = new WorldFolder(dir, options.fsHooks);
  try {
    // Looking takes no lock. Any other run holds it to the end, so what it reads stays true.
    const writes = wantsModel(options) || hasChoiceFlags(options);
    const idea = folder.readIdea();
    const lock = writes
      ? await acquirePackageLock(dir, signal, {
          lang: pickPlainLanguage(undefined, idea),
        })
      : undefined;
    try {
      const run = new CreateRun(options, folder, print, () => requests++);
      for (const message of await run.run()) complain(message);
    } finally {
      lock?.release();
    }
  } catch (err) {
    complain(errorText(err));
  }
  return {
    exitCode: errors.length > 0 ? 1 : 0,
    stdout: out.join("\n"),
    stderr: errors.join("\n"),
    requests,
  };
}

class CreateRun {
  private readonly plugins: readonly LoadedPackage[];
  private readonly hadPackage: boolean;
  private packageChanged = false;
  private record: CreateRecord | undefined;

  constructor(
    private readonly options: CreateOptions,
    private readonly folder: WorldFolder,
    private readonly print: (text: string) => void,
    private readonly countRequest: () => void,
  ) {
    const { files, record } = folder.open();
    this.record = record;
    this.hadPackage = files.has(GENERATED_PACKAGE_FILE);
    const withDirs = options.withDirs ?? [];
    this.plugins = withDirs.map((d) => loadPackage(readPackageDir(d)));
    const inactive = checkWithPackagesActive({
      target: this.hadPackage ? loadPackage(files) : undefined,
      withPkgs: this.plugins,
      withDirs,
      lang: this.lang,
    });
    if (inactive) throw new Error(inactive);
    this.requireRecordedPlugins();
  }

  /** Returns what went wrong without stopping the run; anything worse is thrown. */
  async run(): Promise<readonly string[]> {
    const { options } = this;
    const choices = hasChoiceFlags(options)
      ? parseChoiceFlags(options, this.lang)
      : undefined;
    if (!this.record && !wantsModel(options)) throw this.notOrganizedYet();
    if (choices || wantsModel(options)) this.refuseHandEdits();
    if (choices) this.apply(choices);
    if (!wantsModel(options)) {
      this.show();
      return [];
    }
    const model = this.countedModel();
    await this.organize(model);
    const failures = await this.translate(model);
    const shown = this.show();
    await this.confirm(shown);
    return failures.map((e) => `Translation batch failed: ${e}`);
  }

  /** Organizes, and in a terminal asks and organizes again until nothing is chosen. */
  private async organize(model: Model): Promise<void> {
    const { io, signal } = this.options;
    for (;;) {
      const idea = this.folder.readIdea();
      const result = await organize({
        idea,
        record: this.record,
        plugins: this.plugins,
        model,
        signal,
      });
      if (!result.ok) {
        throw this.error(
          `整理没有完成：${result.error}\n这次整理的结果没有保存。`,
          `Organize failed: ${result.error}\nThe result of this run was not saved.`,
        );
      }
      this.refuseHandEdits();
      this.record = result.record;
      const changed = this.folder.save(result.record);
      this.packageChanged ||= changed && this.hadPackage;

      const { questions, suggestions } = result.record;
      if (!io?.interactive || !io.readLine) return;
      if (questions.length + suggestions.length === 0) return;
      // Choices are about the text that was organized, not about what replaced it.
      if (this.folder.readIdea() !== idea) return;
      this.show();
      const choices = await askChoices(
        result.record,
        io.readLine.bind(io),
        this.print,
        this.lang,
      );
      if (!choices) return;
      // What was just typed counts, even if the document was saved in the meantime.
      const ideaHash = sha256Hex(this.folder.readIdea());
      this.record = { ...result.record, ideaHash };
      if (!this.apply(choices)) return;
    }
  }

  /** Writes choices down. Returns whether `idea.md` says something new. */
  private apply(choices: CreateChoices): boolean {
    if (!this.record) throw this.notOrganizedYet();
    const idea = this.folder.readIdea();
    const applied = applyChoices({ idea, record: this.record, choices });
    if (!applied.ok) throw new Error(applied.error);
    const { appendText, nextRecord } = applied;
    // First the document: a question it answers is closed whatever the record says.
    if (appendText) this.folder.appendToIdea(appendText, this.lang);
    this.folder.saveRecord(nextRecord);
    this.record = nextRecord;
    return appendText !== "";
  }

  /** Translates what is new. Returns the errors; what did come back is kept. */
  private async translate(model: Model): Promise<readonly string[]> {
    if (!isReady(this.record!)) return [];
    const files = this.folder.readPackage();
    const withPackages = this.plugins;
    if (inspectRuleLock(files, withPackages).sentences.length === 0) return [];
    const { translations, errors } = await translateRules({
      files,
      withPackages,
      model,
      signal: this.options.signal,
    });
    if (translations.size > 0 || errors.length === 0) {
      const merged = mergeRuleLock({ files, withPackages, translations });
      if (!merged.ok) throw new Error(merged.error);
      if (merged.changed) this.folder.write([[LOCK_FILE, merged.lockYaml]]);
    }
    return errors;
  }

  /** Prints the checklist and returns the package it is about. */
  private show(): PackageFiles {
    const record = this.record!;
    const idea = this.folder.readIdea();
    const files = this.folder.readPackage();
    this.print(
      formatCreateListing({
        idea,
        record,
        withPackages: this.plugins,
        pluginTypes: this.plugins.flatMap((p) =>
          p.items.filter((i): i is TypeItem => i.type === "type"),
        ),
        ruleInspection: files.has(GENERATED_PACKAGE_FILE)
          ? inspectRuleLock(files, this.plugins)
          : undefined,
        packageChanged: this.packageChanged,
        ideaModified: sha256Hex(idea) !== record.ideaHash,
        commands: this.options,
      }),
    );
    return files;
  }

  /** In a terminal, puts what `shown` waits for into force once the author says yes. */
  private async confirm(shown: PackageFiles): Promise<void> {
    const { dir, withDirs = [], modelSlot, configPath, io } = this.options;
    if (!io?.interactive || !io.readLine || !isReady(this.record!)) return;
    const pending = inspectRuleLock(shown, this.plugins).sentences.flatMap(
      (s, i) => (s.status === "pending" ? [i + 1] : []),
    );
    if (pending.length === 0) return;
    const reply = await io.readLine(
      say(
        this.lang,
        "\n以上待确认的规则和效果都生效吗？（输入 y 或 是 确认，其他取消）：",
        "\nPut all pending rules and effects above into force? (type y or yes to confirm): ",
      ),
    );
    if (!isYes(reply)) return;
    const confirmed = confirmRules(shown, pending, this.plugins);
    if (!confirmed.ok) throw new Error(confirmed.error);
    if (!sameFiles(shown, this.folder.readPackage())) {
      throw this.error(
        "等你回答的时候，世界包被改过，所以没有确认。请再运行一次。",
        "The package was changed while waiting for your answer, so nothing was confirmed. Run it again.",
      );
    }
    const lock = [LOCK_FILE, confirmed.lockYaml] as const;
    this.folder.write([lock]);
    this.print(
      formatPostConfirmMessage({
        dir,
        withDirs,
        withPkgs: this.plugins,
        inspection: inspectRuleLock(new Map([...shown, lock]), this.plugins),
        confirmedNums: confirmed.confirmed,
        lang: this.lang,
        modelSlot,
        configPath,
      }),
    );
  }

  private get lang(): PlainLanguage {
    return this.record
      ? pickPlainLanguage(this.record.world.language, "")
      : pickPlainLanguage(undefined, this.folder.readIdea());
  }

  private error(zh: string, en: string): Error {
    return new Error(say(this.lang, zh, en));
  }

  private countedModel(): Model {
    const { model, modelSlot, configPath } = this.options;
    if (model) return (req) => (this.countRequest(), model(req));
    return modelFromSlot(modelSlot!, configPath, {
      onRequest: this.countRequest,
    });
  }

  private refuseHandEdits(): void {
    if (this.options.overwrite) return;
    this.folder.refuseHandEdits(this.record, this.lang);
  }

  private notOrganizedYet(): Error {
    const { dir, withDirs = [], configPath } = this.options;
    const flags = [
      ...withDirs.map((d) => ` --with ${quoteShellArg(d)}`),
      ` --model ${say(this.lang, "<模型>", "<model>")}`,
      ...(configPath ? [` --config ${quoteShellArg(configPath)}`] : []),
    ].join("");
    const command = `covel create ${quoteShellArg(dir)}${flags}\n${modelSlotNote(this.lang)}`;
    return this.error(
      `尚未整理 ${IDEA_FILE}。请先运行：${command}`,
      `${IDEA_FILE} has not been organized yet. Run: ${command}`,
    );
  }

  private requireRecordedPlugins(): void {
    if (!this.record) return;
    const missing = missingRecordPlugins(this.record, this.plugins);
    if (missing.length === 0) return;
    const { dir } = this.options;
    throw this.error(
      [
        `上次整理使用了插件 ${missing.join("、")}，这次没有通过 --with 提供，已停下。`,
        `如果还要用这些插件，请补上 --with <插件目录>；如果确实不要了，请把 ${IDEA_FILE} 单独复制到一个空目录重新整理（未处理的问题和确认不会带过去）。`,
        `目录：${dir}`,
      ].join("\n"),
      [
        `Previously used plugin(s) ${missing.join(", ")} were not passed with --with; stopped.`,
        `Pass them with --with <plugin-dir>, or if you no longer want them, copy ${IDEA_FILE} alone into an empty folder and organize again (open questions and confirmations will not carry over).`,
      ].join("\n"),
    );
  }
}

const sameFiles = (a: PackageFiles, b: PackageFiles): boolean =>
  a.size === b.size && [...a].every(([name, text]) => b.get(name) === text);
