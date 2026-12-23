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
  openConflicts,
  organize,
  pickPlainLanguage,
  quoteShellArg,
  runExamples,
  say,
  sha256Hex,
  translateRules,
  withoutSettled,
  type CreateChoices,
  type CreateRecord,
  type LoadedPackage,
  type Model,
  type PackageCode,
  type PackageFiles,
  type PlainLanguage,
  type RuleLockInspection,
} from "@covel/core";
import {
  checkWithPackagesActive,
  commandsWithWorld,
  errorText,
  formatPostConfirmMessage,
  loadOfficialCodedPlugins,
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
import {
  isReady,
  WorldFolder,
  type CreateFsHooks,
  type FolderState,
} from "./create-folder.js";
import { acquirePackageLock } from "./lock.js";
import { loadCodeSource, loadPackageCode } from "./load-code.js";
import { countedModel, type ModelChoice } from "./model.js";
import { readPackageDir } from "./read-dir.js";

export type { CreateFsHooks, CreateIO };

export interface CreateOptions extends ChoiceFlags, ModelChoice {
  readonly dir: string;
  readonly withDirs?: readonly string[];
  readonly overwrite?: boolean;
  readonly allowCode?: boolean;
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

/** What the author has just read, and may confirm. */
interface Shown {
  readonly state: FolderState;
  readonly inspection: RuleLockInspection | undefined;
}

const wantsModel = (options: CreateOptions): boolean =>
  options.modelSlot !== undefined || options.model !== undefined;

const diskOf = (state: FolderState, overwrite = false) =>
  !overwrite && state.parsed?.ok
    ? state.diskCode !== undefined
      ? { ...state.parsed.data, code: state.diskCode }
      : state.parsed.data
    : undefined;

export async function runCreate(options: CreateOptions): Promise<CreateResult> {
  const { dir, io, signal } = options;
  const out: string[] = [];
  const errors: string[] = [];
  const print = (text: string) => (out.push(text), io?.write(text));
  const complain = (text: string) => (errors.push(text), io?.error(text));
  let requests = 0;

  try {
    const folder = new WorldFolder(dir, options.fsHooks);
    // Looking takes no lock. Any other run holds it to the end, so what it reads stays true.
    const writes = wantsModel(options) || hasChoiceFlags(options);
    const lock = writes
      ? await acquirePackageLock(dir, signal, { lang: folder.lang })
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
  /** The `--with` packages, read once: a run works with what it started with. */
  private readonly pluginFiles: readonly PackageFiles[];
  private readonly plugins: readonly LoadedPackage[];
  private readonly hadPackage: boolean;
  /** The record still says that the package is behind, but it is not. */
  private readonly caughtUp: boolean;
  private packageChanged = false;
  private record: CreateRecord | undefined;
  private withCodeCache: ReadonlyMap<string, PackageCode> | undefined;

  constructor(
    private readonly options: CreateOptions,
    private readonly folder: WorldFolder,
    private readonly print: (text: string) => void,
    private readonly countRequest: () => void,
  ) {
    const state = folder.inspect();
    const record = folder.readRecord();
    this.record =
      record &&
      withoutSettled(
        record,
        folder.readIdea(),
        diskOf(state, options.overwrite),
      );
    this.caughtUp = record?.was !== undefined && !this.record?.was;
    this.hadPackage = state.files.has(GENERATED_PACKAGE_FILE);
    this.pluginFiles = this.readPlugins();
    this.plugins = this.pluginFiles.map((plugin) => loadPackage(plugin));
    const targetPkg =
      !options.overwrite && this.hadPackage
        ? loadPackage(state.files)
        : undefined;
    // A package that was a world may become an extension of one, or has in the record already.
    const mayBeNoWorld =
      wantsModel(options) ||
      (this.record !== undefined && this.record.package.kind !== "world");
    const isOldWorld =
      mayBeNoWorld &&
      targetPkg?.info?.kind === "world" &&
      this.plugins.some((p) => p.info?.kind === "world");
    const inactive = checkWithPackagesActive({
      target: isOldWorld ? undefined : targetPkg,
      withPkgs: this.plugins,
      withDirs: options.withDirs ?? [],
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
    if (choices || wantsModel(options))
      this.folder.checkWritable(this.record, options.overwrite === true);
    const defer =
      wantsModel(options) &&
      !options.allowCode &&
      (this.record?.code !== undefined ||
        this.folder.inspect().diskCode !== undefined);
    if (defer && choices) {
      const checked = this.checkChoices(choices);
      if (checked.appendText) throw this.needsAllowCode();
    }
    if (!defer) {
      if (this.caughtUp && (choices || wantsModel(options)))
        this.folder.unconfirm(this.record!.package.id);
      const chosen = choices && this.apply(choices);
      if (!wantsModel(options)) {
        // An answer only gets into the package once it is organized.
        if (chosen?.settledConflict) this.save(this.record!, this.record);
        await this.show();
        return [];
      }
    }
    const model = countedModel(options, this.countRequest);
    await this.organize(model, defer, defer ? choices : undefined);
    const failures = await this.translate(model);
    await this.confirm(await this.show());
    return failures.map((e) => `Translation batch failed: ${e}`);
  }

  /** Organizes, and in a terminal asks and organizes again until nothing is chosen. */
  private async organize(
    model: Model,
    defer = false,
    pendingChoices?: CreateChoices,
  ): Promise<void> {
    const { io, signal, overwrite = false } = this.options;
    const officialPlugins = loadOfficialCodedPlugins();
    for (;;) {
      const idea = this.folder.readIdea();
      const state = this.folder.inspect();
      const record = pendingChoices
        ? this.checkChoices(pendingChoices).nextRecord
        : this.record;
      const disk = this.folder.checkWritable(record, overwrite, state);
      const result = await organize({
        idea,
        record,
        plugins: this.plugins,
        disk,
        hasCode: state.diskCode !== undefined,
        lockYaml: state.files.get(LOCK_FILE),
        extraFiles: state.extraFiles,
        officialPlugins,
        allowCode: this.options.allowCode,
        loadCode: this.options.allowCode ? loadCodeSource : undefined,
        withCode: await this.loadWithCode(),
        model,
        signal,
      });
      if (!result.ok) {
        if (result.needsAllowCode) throw this.needsAllowCode();
        throw this.error(
          `整理没有完成：${result.error}\n这次整理的结果没有保存。`,
          `Organize failed: ${result.error}\nThe result of this run was not saved.`,
        );
      }
      if (defer) {
        if (this.caughtUp) this.folder.unconfirm(this.record!.package.id);
        if (pendingChoices) this.apply(pendingChoices);
        defer = false;
        pendingChoices = undefined;
      }
      this.save(result.record, this.record);
      if (
        result.translations?.size &&
        isReady(this.record!) &&
        !this.record!.was
      ) {
        const merged = mergeRuleLock({
          files: this.folder.inspect().files,
          withPackages: this.plugins,
          translations: result.translations,
        });
        if (!merged.ok) throw new Error(merged.error);
        if (merged.changed) this.folder.saveLock(merged.lockYaml);
      }

      const { questions, suggestions, conflicts = [] } = this.record!;
      if (!io?.interactive || !io.readLine) return;
      if (questions.length + suggestions.length + conflicts.length === 0)
        return;
      // Choices are about the text that was organized, not about what replaced it.
      if (this.folder.readIdea() !== idea) return;
      const { state: now } = await this.show(true);
      const liveConflicts = openConflicts({
        record: this.record!,
        disk: diskOf(now),
        extraFiles: now.extraFiles,
        withPackages: this.plugins,
        idea,
        lang: this.lang,
      });
      const choices = askChoices(
        this.record!,
        liveConflicts,
        io.readLine.bind(io),
        this.print,
        this.lang,
      );
      let progressed = false;
      for await (const choice of choices) {
        // What was just typed counts, even if the document was saved in the meantime.
        const ideaHash = sha256Hex(this.folder.readIdea());
        this.record = { ...this.record!, ideaHash };
        const { addedText, settledConflict } = this.apply(choice);
        progressed ||= addedText || settledConflict;
      }
      if (!progressed && this.folder.readIdea() === idea) return;
    }
  }

  private save(record: CreateRecord, last: CreateRecord | undefined): void {
    const saved = this.folder.save({
      record,
      last,
      plugins: this.plugins,
      overwrite: this.options.overwrite === true,
      warn: this.print,
    });
    this.record = saved.record;
    this.packageChanged ||= saved.changed && this.hadPackage;
  }

  private checkChoices(choices: CreateChoices) {
    if (!this.record) throw this.notOrganizedYet();
    const applied = applyChoices({
      idea: this.folder.readIdea(),
      record: this.record,
      choices,
      disk: diskOf(this.folder.inspect(), this.options.overwrite),
    });
    if (!applied.ok) throw new Error(applied.error);
    return applied;
  }

  /** Writes choices down in `idea.md` and the record. */
  private apply(choices: CreateChoices) {
    const { appendText, nextRecord } = this.checkChoices(choices);
    const settledConflict =
      (nextRecord.conflicts?.length ?? 0) <
      (this.record!.conflicts?.length ?? 0);
    // First the document: a question it answers is closed whatever the record says.
    if (appendText) this.folder.addToIdea(appendText);
    this.folder.saveRecord(nextRecord);
    this.record = nextRecord;
    return { addedText: appendText !== "", settledConflict };
  }

  /** Translates what is new. Returns the errors; what did come back is kept. */
  private async translate(model: Model): Promise<readonly string[]> {
    if (!isReady(this.record!) || this.record!.was !== undefined) return [];
    const { files } = this.folder.inspect();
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
      if (merged.changed) this.folder.saveLock(merged.lockYaml);
    }
    return errors;
  }

  /** Prints the checklist and returns the package it is about. */
  private async show(beforeAsking = false): Promise<Shown> {
    const record = this.record!;
    const state = this.folder.inspect();
    const inspection = state.files.has(GENERATED_PACKAGE_FILE)
      ? inspectRuleLock(state.files, this.plugins)
      : undefined;
    const { hasCode, exampleReports, examplesSkippedForCode } =
      await this.checkExamples(state, inspection, beforeAsking);
    const baseCommands = commandsWithWorld(this.options, this.plugins);
    this.print(
      formatCreateListing({
        idea: this.folder.readIdea(),
        record,
        inspection,
        disk: diskOf(state),
        extraFiles: state.extraFiles,
        withPackages: this.plugins,
        packageChanged: this.packageChanged,
        beforeAsking,
        exampleReports,
        examplesSkippedForCode,
        commands: hasCode ? { ...baseCommands, hasCode: true } : baseCommands,
      }),
    );
    return { state, inspection };
  }

  private async checkExamples(
    state: FolderState,
    inspection: RuleLockInspection | undefined,
    beforeAsking: boolean,
  ) {
    const hasCode =
      state.diskCode !== undefined ||
      Boolean(inspection?.package.hasCode) ||
      this.plugins.some((p) => p.hasCode);
    const examples = this.record!.examples;
    if (
      beforeAsking ||
      !examples?.length ||
      !state.files.has(GENERATED_PACKAGE_FILE)
    )
      return { hasCode, examplesSkippedForCode: false };
    if (hasCode && !this.options.allowCode)
      return { hasCode, examplesSkippedForCode: true };
    const ex = await runExamples({
      packageFiles: state.files,
      withPackages: this.plugins,
      code: state.diskCode,
      loadCode: this.options.allowCode ? loadCodeSource : undefined,
      withCode: await this.loadWithCode(),
      examples,
      lang: this.lang,
    });
    return {
      hasCode,
      exampleReports: ex.reports,
      examplesSkippedForCode: false,
    };
  }

  private async loadWithCode(): Promise<ReadonlyMap<string, PackageCode>> {
    if (this.withCodeCache) return this.withCodeCache;
    this.withCodeCache =
      this.options.allowCode && this.plugins.some((p) => p.hasCode)
        ? await loadPackageCode(
            this.plugins.map((pkg, i) => ({
              dir: this.options.withDirs![i]!,
              pkg,
            })),
            { allowCode: true },
          )
        : new Map();
    return this.withCodeCache;
  }

  /** In a terminal, puts what was shown and waits for it into force once the author says yes. */
  private async confirm({
    state: { files },
    inspection,
  }: Shown): Promise<void> {
    const { io } = this.options;
    if (!io?.interactive || !io.readLine) return;
    if (
      !inspection ||
      !isReady(this.record!) ||
      this.record!.was !== undefined
    ) {
      return;
    }
    const pending = inspection.sentences.flatMap((s, i) =>
      s.status === "pending" ? [i + 1] : [],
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
    const confirmed = confirmRules(files, pending, this.plugins);
    if (!confirmed.ok) throw new Error(confirmed.error);
    // A plugin has a say in what a rule does, too.
    const now = [this.folder.inspect().files, ...this.readPlugins()];
    if (![files, ...this.pluginFiles].every((f, i) => sameFiles(f, now[i]!))) {
      throw this.error(
        "等你回答的时候，世界包或插件被改过，所以没有确认。请再运行一次。",
        "The world or a plugin was changed while waiting for your answer, so nothing was confirmed. Run it again.",
      );
    }
    this.folder.saveLock(confirmed.lockYaml);
    this.print(
      formatPostConfirmMessage({
        commands: this.options,
        withPackages: this.plugins,
        inspection: inspectRuleLock(this.folder.inspect().files, this.plugins),
        confirmed: confirmed.confirmed,
        lang: this.lang,
      }),
    );
  }

  private readPlugins(): PackageFiles[] {
    return (this.options.withDirs ?? []).map((dir) => readPackageDir(dir));
  }

  private get lang(): PlainLanguage {
    return this.record
      ? pickPlainLanguage(this.record.package.language, "")
      : this.folder.lang;
  }

  private error(zh: string, en: string): Error {
    return new Error(say(this.lang, zh, en));
  }

  private createCommand(extra = ""): string {
    const { dir, withDirs = [], modelSlot, configPath } = this.options;
    const slot =
      modelSlot === undefined
        ? say(this.lang, "<模型>", "<model>")
        : quoteShellArg(modelSlot, false);
    const flags = [
      ...withDirs.map((d) => ` --with ${quoteShellArg(d)}`),
      ` --model ${slot}`,
      ...(configPath ? [` --config ${quoteShellArg(configPath)}`] : []),
      extra,
    ].join("");
    return `covel create ${quoteShellArg(dir)}${flags}${modelSlot === undefined ? `\n${modelSlotNote(this.lang)}` : ""}`;
  }

  private needsAllowCode(): Error {
    const extra = `${this.options.overwrite ? " --overwrite" : ""} --allow-code`;
    const command = this.createCommand(extra);
    return this.error(
      `这个包含代码，重新整理请加上 --allow-code（未修改任何文件）：\n${command}`,
      `This package contains code; re-organize it with --allow-code (nothing was changed):\n${command}`,
    );
  }

  private notOrganizedYet(): Error {
    const command = this.createCommand();
    return this.error(
      `尚未整理 ${IDEA_FILE}。请先运行：${command}`,
      `${IDEA_FILE} has not been organized yet. Run: ${command}`,
    );
  }

  private requireRecordedPlugins(): void {
    if (!this.record) return;
    // What extended a world may be something else by now; organizing finds out.
    const optional = wantsModel(this.options) ? this.record.needs : undefined;
    const missing = missingRecordPlugins(this.record, this.plugins).filter(
      (id) => !optional?.includes(id),
    );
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
