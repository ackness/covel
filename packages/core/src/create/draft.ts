/**
 * The draft of one organize run: it starts from what the last run took and
 * still stands in the document, and every `draft` call changes it.
 */
import { KERNEL_TYPES } from "../items/index.js";
import { hintOf, nearest } from "../items/near.js";
import { parseRef } from "../refs.js";
import { pickPlainLanguage } from "../rules/index.js";
import type { Json, LoadedPackage, PackageFiles, TypeItem } from "../types.js";
import { isRecord, parsePositiveInt, sameJson } from "../values.js";
import {
  cleanSingleLine,
  isAnswered,
  isStated,
  normalizeChoiceKey,
  say,
  unsettledParagraphHashes,
} from "./choices.js";
import type { ParsedDraftCall } from "./draft-call.js";
import {
  checkDraft,
  collectAuthorOwned,
  type AuthorOwned,
  type DraftIssue,
} from "./draft-check.js";
import {
  citedQuotes,
  PROMPTS,
  readItemEntry,
  readPrompt,
  readStart,
  type PromptList,
} from "./draft-parts.js";
import { sha256Hex } from "./hash.js";
import {
  parseExamples,
  validatePluginCode,
  type AuthorExample,
} from "./example-schema.js";
import type { PackageData } from "./merge.js";
import { buildOrganizeUserPrompt } from "./prompt.js";
import {
  computePluginHashes,
  computeSuggests,
  parseOwnTypes,
  readPackageFields,
  samePluginHashes,
  validateDraftItem,
} from "./record.js";
import type { IdeaParagraph } from "./split.js";
import {
  manifestKindOf,
  type AuthorKind,
  type AvailablePlugin,
  type CreateRecord,
  type OpenQuestion,
  type OpenSuggestion,
  type OrganizeResult,
  type PackageMeta,
  type RecordedItem,
  type RecordedStart,
} from "./types.js";
import { Unsettled } from "./unsettled.js";

/** Dropping one item can break another, so the leftovers are dropped in rounds. */
const MAX_DROP_ROUNDS = 4;

export interface DraftOptions {
  readonly idea: string;
  readonly paragraphs: readonly IdeaParagraph[];
  readonly plugins: readonly LoadedPackage[];
  readonly targetWorld?: LoadedPackage;
  readonly pluginTypes: readonly TypeItem[];
  readonly officialPlugins?: readonly AvailablePlugin[];
  readonly allowCode?: boolean;
  readonly hasCode?: boolean;
  /** The last run, without what the document has settled since. */
  readonly last?: CreateRecord;
  /** Current parsed `package.yaml` on disk (omitted on first run or `--overwrite`). */
  readonly disk?: PackageData;
  /** Other package files in the folder (never modified by `covel create`). */
  readonly extraFiles?: PackageFiles;
}

/** An item the last run took whose quotes are all still in the document. */
interface Kept {
  /** How it was last taken. Without a new source it stays that way. */
  recorded: RecordedItem;
  untouched: boolean;
  /** Why it does not fit its plugin table any more. */
  misfit?: string;
}

/** What one `draft` call did, for the reply to the model. */
interface CallReport {
  /** Mistakes that belong to no entry. */
  readonly errors: string[];
  /** One line for each entry that went to the unsettled ones. */
  readonly rejected: Set<string>;
  readonly notes: string[];
  accepted: number;
  removed: number;
}

export class Draft {
  /** The author wrote nothing since the last run but choices: no new suggestions. */
  readonly followUp: boolean;
  readonly unsettled: Unsettled;
  readonly questions: OpenQuestion[];
  readonly suggestions: OpenSuggestion[];
  private readonly items = new Map<string, RecordedItem>();
  private readonly kept = new Map<string, Kept>();
  /** `kept` before this run touched any of it. */
  private readonly standing: ReadonlyMap<string, Kept>;
  private readonly pkg: { -readonly [K in keyof PackageMeta]?: PackageMeta[K] };
  private start: RecordedStart | undefined;
  private code: string | undefined;
  private examples: readonly AuthorExample[] | undefined;
  private nextNumber: number;
  private readonly reminded = new Set<string>();

  private readonly ideaHash: string;
  private readonly hashes: readonly string[];
  private readonly newParagraphs: readonly IdeaParagraph[];
  /** Those that were not in the document last time, as opposed to being tried again. */
  private readonly added: ReadonlySet<string>;
  /** The quotes of what the last run could not take, by its key. */
  private readonly retried: ReadonlyMap<string, readonly string[]>;
  /** Items of the last run whose quotes are gone. */
  private readonly stale: readonly RecordedItem[];
  private readonly goneParagraphs: number;
  /** The document has the paragraphs it had last time. */
  readonly sameOrder: boolean;
  private readonly pluginsChanged: boolean;
  private readonly author: AuthorOwned;

  constructor(private readonly options: DraftOptions) {
    const { last, paragraphs, pluginTypes } = options;
    const texts = new Set(paragraphs.map((p) => p.text));
    const stands = (from: readonly string[]) => from.every((q) => texts.has(q));

    this.ideaHash = sha256Hex(options.idea);
    this.pluginsChanged =
      last !== undefined &&
      !samePluginHashes(
        last.plugins,
        computePluginHashes(options.plugins, last.package.kind),
      );
    this.followUp = last?.ideaHash === this.ideaHash && !this.pluginsChanged;
    this.unsettled = new Unsettled(last, texts, this.followUp);
    this.pkg = { ...last?.package };
    this.start =
      last?.start && stands(last.start.from) ? last.start : undefined;
    this.code = last?.code;
    this.examples = last?.examples;
    this.nextNumber = last?.nextNumber ?? 1;
    this.questions = [...(last?.questions ?? [])];
    this.suggestions = [...(last?.suggestions ?? [])];

    this.stale = (last?.items ?? []).filter((entry) => !stands(entry.from));
    const allTypes = last
      ? [...pluginTypes, ...parseOwnTypes(last.items, last.package.id)]
      : pluginTypes;
    for (const entry of last?.items ?? []) {
      if (!stands(entry.from)) continue;
      const id = String(entry.item.id);
      const kept: Kept = { recorded: entry, untouched: true };
      if (!KERNEL_TYPES.includes(String(entry.item.type).trim())) {
        const fit = validateDraftItem(
          entry.item,
          id,
          last!.package.id,
          allTypes,
          {
            pkgKind: manifestKindOf(last!.package.kind),
            allowCode: last!.code !== undefined || options.allowCode === true,
          },
        );
        if (fit.ok) kept.recorded = { ...entry, item: fit.item };
        else kept.misfit = fit.errors.join("; ");
      }
      this.kept.set(id, kept);
      this.items.set(id, kept.recorded);
    }
    this.standing = new Map(this.kept);

    this.hashes = paragraphs.map((p) => sha256Hex(p.text));
    const before = last?.paragraphHashes ?? [];
    const known = new Set(before);
    const now = new Set(this.hashes);
    const retry = unsettledParagraphHashes(this.unsettled.list());
    this.retried = new Map(this.unsettled.list().map((u) => [u.key, u.from]));
    this.newParagraphs = last
      ? paragraphs.filter((_, i) => {
          const hash = this.hashes[i]!;
          return !known.has(hash) || retry.has(hash);
        })
      : [];
    this.added = new Set(
      paragraphs
        .map((p) => p.text)
        .filter((_, i) => !known.has(this.hashes[i]!)),
    );
    this.goneParagraphs = before.filter((hash) => !now.has(hash)).length;
    this.sameOrder = sameJson([...before], [...this.hashes]);
    this.author = collectAuthorOwned(
      this.pkgId,
      last,
      options.disk,
      options.extraFiles,
    );
  }

  get hasOpenPrompts(): boolean {
    return this.questions.length > 0 || this.suggestions.length > 0;
  }

  userPrompt(): string {
    const { last, paragraphs, targetWorld } = this.options;
    return buildOrganizeUserPrompt({
      paragraphs,
      previous: last,
      survivingItems: [...this.items.values()],
      survivingStart: this.start,
      newParagraphIndices: this.newParagraphs.map((p) => p.index),
      removedParagraphCount: this.goneParagraphs,
      reorderedParagraphs:
        last !== undefined &&
        !this.sameOrder &&
        this.goneParagraphs === 0 &&
        this.newParagraphs.length === 0,
      droppedStaleItems: this.stale,
      mismatchedTableItems: [...this.kept].flatMap(([id, { misfit }]) =>
        misfit === undefined ? [] : [{ id, reason: misfit }],
      ),
      unsettledItems: this.unsettled.list(),
      author: this.author,
      targetWorld,
      followUp: this.followUp,
    });
  }

  /** The model looks at the same as last time, so what was taken then has no reason to change. */
  private get sameSource(): boolean {
    return (
      this.options.last !== undefined && this.sameOrder && !this.pluginsChanged
    );
  }

  /** Hard stop when the judged package kind clashes with `--with` (missing or forbidden world). */
  kindStopError(atDone = false): string | undefined {
    const kind = this.pkg.kind;
    const why = this.pkg.why?.trim() ?? "";
    const last = this.options.last?.package.kind;
    // Until `done` the model may still say another kind than last time, or why.
    if (!kind || (!atDone && (!why || kind === last))) return undefined;
    const lang = pickPlainLanguage(this.pkg.language, this.options.idea);
    if (kind === "extension" && !this.options.targetWorld) {
      return say(
        lang,
        `这份文档是给已有世界用的扩展${why ? `（${why}）` : ""}，但没有通过 --with 传入那个世界。请加上 --with <那个世界的目录> 再运行；这次没有写入任何文件。`,
        `This document is an extension for an existing world${why ? ` (${why})` : ""}, but no world was passed with --with. Re-run with --with <world-dir>; nothing was written.`,
      );
    }
    const w = this.options.targetWorld?.info;
    if (kind === "world" && w) {
      return say(
        lang,
        `这份文档是独立的世界${why ? `（${why}）` : ""}，不能同时通过 --with 传入另一个世界「${w.name}」（${w.id}）。请去掉那个世界的 --with 参数再运行；这次没有写入任何文件。`,
        `This document is a standalone world${why ? ` (${why})` : ""} and cannot be organized with another world "${w.name}" (${w.id}) in --with. Remove that world's --with flag and run again; nothing was written.`,
      );
    }
    return undefined;
  }

  /** Nothing to organize: same document, same plugins, nothing left over, nothing wrong. */
  isUpToDate(): boolean {
    const { last } = this.options;
    return (
      last !== undefined &&
      this.sameSource &&
      this.unsettled.size === 0 &&
      this.stale.length === 0 &&
      (last.package.kind !== "world" ||
        last.start === undefined ||
        this.start !== undefined) &&
      this.uncited(this.options.paragraphs).length === 0 &&
      this.check(true).length === 0
    );
  }

  toRecord(): CreateRecord {
    const { last, idea, plugins, targetWorld, pluginTypes } = this.options;
    const kind: AuthorKind = this.pkg.kind ?? "world";
    const id = this.pkgId;
    // Items keep the places they had; rules are numbered by them.
    const places = new Map(
      (last?.items ?? []).map(({ item }, i) => [String(item.id), i]),
    );
    const placeOf = (itemId: string) => places.get(itemId) ?? places.size;
    const items = [...this.items]
      .sort(([a], [b]) => placeOf(a) - placeOf(b))
      .map(([, entry]) => entry);
    const needs =
      kind === "extension" && targetWorld?.info
        ? [targetWorld.info.id]
        : undefined;
    return {
      ideaHash: this.ideaHash,
      paragraphHashes: this.hashes,
      ...this.unsettled.toRecord(),
      plugins: computePluginHashes(plugins, kind),
      package: {
        id,
        name: this.pkg.name?.trim() || id,
        language:
          this.pkg.language ?? (/\p{Script=Han}/u.test(idea) ? "zh-CN" : "en"),
        kind,
        why: this.pkg.why?.trim() || "",
        ...(this.pkg.description !== undefined
          ? { description: this.pkg.description }
          : {}),
      },
      ...(kind === "world" && this.start !== undefined
        ? { start: this.start }
        : {}),
      ...(needs ? { needs } : {}),
      suggests: computeSuggests(items, pluginTypes, id),
      items,
      ...(this.code !== undefined &&
      kind !== "world" &&
      items.some(
        ({ item }) => item.type === "runtime" && item.function !== undefined,
      )
        ? { code: this.code }
        : {}),
      ...(this.examples && this.examples.length > 0
        ? { examples: this.examples }
        : {}),
      nextNumber: this.nextNumber,
      questions: [...this.questions],
      suggestions: [...this.suggestions],
      rejected: [...(last?.rejected ?? [])],
    };
  }

  /** What is wrong with the draft now. `allowMaterial`: see `DraftCheckOptions`. */
  check(allowMaterial = false): DraftIssue[] {
    const record = this.toRecord();
    // Preserve explicit start submitted on a non-world so missingBasics rejects it clearly.
    const checked =
      this.start !== undefined && record.package.kind !== "world"
        ? { ...record, start: this.start }
        : record;
    return checkDraft({
      record: checked,
      last: this.options.last,
      pkg: this.pkg,
      plugins: this.options.plugins,
      pluginTypes: this.effectivePluginTypes(),
      author: this.author,
      hasCode: this.options.hasCode,
      isUntouched: (id) => this.kept.get(id)?.untouched === true,
      misfitOf: (id) => this.kept.get(id)?.misfit,
      allowMaterial,
    });
  }

  /** Things worth a second look, each said only once: calling `done` again confirms them. */
  reminders(): string[] {
    const out: string[] = [];
    const remind = (about: string, needed: boolean, text: () => string) => {
      if (!needed || this.reminded.has(about)) return;
      this.reminded.add(about);
      out.push(text());
    };
    const unused = this.uncited(this.newParagraphs);
    remind(
      "unused",
      unused.length > 0,
      () =>
        `new or changed paragraph(s) ${unused.map((p) => `[${p.index}]`).join(", ")} were not cited by any item or start; incorporate them (re-submitting affected items with combined "from" or updating "start"), or call done again if they intentionally produce no item`,
    );
    const old = this.questions.filter((q) =>
      this.options.last?.questions.some((o) => o.number === q.number),
    );
    remind(
      "questions",
      this.goneParagraphs > 0 && old.length > 0,
      () =>
        `earlier paragraph(s) were edited or removed, and older open question(s) remain: ${old.map((q) => `#${q.number} ("${cleanSingleLine(q.question)}")`).join(", ")}; use "withdraw" for any whose reason is no longer in <idea>, or call done again to keep those that still need an answer`,
    );
    return out;
  }

  apply(call: ParsedDraftCall): CallReport {
    const { raw } = call;
    const report: CallReport = {
      errors: [...call.errors],
      rejected: new Set(),
      notes: [],
      accepted: 0,
      removed: 0,
    };
    if (raw.package !== undefined && !this.sameSource) {
      const { pkgId, pkg } = this;
      const before = { ...pkg };
      readPackageFields(raw.package, pkg, report.errors, {
        idIsFixed: this.options.last !== undefined,
        notes: report.notes,
        clean: cleanSingleLine,
      });
      this.renameOwnTables(pkgId);
      // What a plugin says it does is no description of a world.
      if (
        pkg.kind === "world" &&
        before.kind !== "world" &&
        pkg.description === before.description
      )
        delete pkg.description;
      if (before.kind && before.kind !== pkg.kind) {
        // Written for a package of the old kind.
        if (raw.examples === undefined) this.examples = undefined;
      }
    }
    // Left out as asked, so it does not come back with a later call.
    if (this.pkg.kind && this.pkg.kind !== "world" && raw.start === undefined)
      this.start = undefined;
    this.remove(call, report);
    this.takeItems(call, report);
    if (raw.code !== undefined && this.options.allowCode === true) {
      if (typeof raw.code !== "string") {
        report.errors.push('"code" must be a JavaScript string');
      } else {
        const err = validatePluginCode(raw.code);
        if (err) report.errors.push(err);
        else this.code = raw.code;
      }
    }
    if (raw.examples !== undefined) {
      const before = report.errors.length;
      const parsed = parseExamples(
        raw.examples,
        "examples",
        report.errors,
        cleanSingleLine,
      );
      if (parsed !== undefined && report.errors.length === before) {
        this.examples = parsed.length > 0 ? parsed : undefined;
      }
    }
    if (raw.start !== undefined && !(this.sameSource && this.start)) {
      const read = readStart(raw.start, this.options.paragraphs);
      if (read.ok) this.start = read.start;
      else report.errors.push(...read.errors);
    }
    if (raw.withdraw !== undefined) this.withdraw(raw.withdraw, report);
    if (raw.questions !== undefined)
      this.takePrompts("questions", raw.questions, report);
    if (raw.suggestions !== undefined && !this.followUp) {
      this.takePrompts("suggestions", raw.suggestions, report);
    } else if (Array.isArray(raw.suggestions) && raw.suggestions.length > 0) {
      report.notes.push(
        "Ignored new suggestions: the author wrote nothing new to suggest something about.",
      );
    }
    return report;
  }

  describe({ accepted, removed }: CallReport): string {
    return [
      accepted > 0 ? `accepted ${accepted} item(s)` : "",
      removed > 0 ? `removed ${removed} item(s)` : "",
      `total items in draft: ${this.items.size}`,
    ]
      .filter(Boolean)
      .join(", ");
  }

  /**
   * The model did not get it right: new items and edits that are still wrong
   * become unsettled, and an edited item is what it was before. An error on an
   * untouched item means that this run conflicts with it. Then the run fails and
   * the package stays as it was, rather than losing the item or writing something
   * broken.
   */
  finishWithoutBroken(): OrganizeResult {
    for (let round = 0; ; round++) {
      const issues = this.check(true);
      if (issues.length === 0) return { ok: true, record: this.toRecord() };
      const reasons = new Map<string, string[]>();
      for (const { itemId, message } of issues) {
        if (!itemId || !this.items.has(itemId)) continue;
        if (this.kept.get(itemId)?.untouched) continue;
        reasons.set(itemId, [...(reasons.get(itemId) ?? []), message]);
      }
      if (round === MAX_DROP_ROUNDS || reasons.size === 0) {
        return { ok: false, error: issues.map((i) => i.message).join("; ") };
      }
      for (const [id, messages] of reasons) {
        const { item, from } = this.items.get(id)!;
        const before = this.standing.get(id);
        if (before) {
          this.kept.set(id, before);
          this.items.set(id, before.recorded);
        } else {
          this.items.delete(id);
        }
        this.unsettled.reject({
          ...labelsOf(item),
          reason: messages.join("; "),
          from,
        });
      }
    }
  }

  private get pkgId(): string {
    return (
      this.pkg.id ??
      fallbackPackageId(this.options.idea, this.pkg.kind ?? "world")
    );
  }

  /** Rows name their table in full, and the package may get its ID only after them. */
  private renameOwnTables(before: string): void {
    if (this.pkgId === before) return;
    for (const [id, entry] of this.items) {
      const table = parseRef(String(entry.item.type));
      if (table?.package !== before) continue;
      if (this.options.pluginTypes.some((t) => t.ref === entry.item.type))
        continue;
      const item = { ...entry.item, type: `${this.pkgId}#${table.id}` };
      this.items.set(id, { ...entry, item });
    }
  }

  private effectivePluginTypes(): readonly TypeItem[] {
    return [
      ...this.options.pluginTypes,
      ...parseOwnTypes(this.items.values(), this.pkgId),
    ];
  }

  /** Paragraphs other than headings that neither an item nor the start cites. */
  private uncited(paragraphs: readonly IdeaParagraph[]): IdeaParagraph[] {
    const cited = new Set([
      ...[...this.items.values()].flatMap((entry) => entry.from),
      ...(this.start?.from ?? []),
    ]);
    return paragraphs.filter((p) => !p.heading && !cited.has(p.text));
  }

  private remove(call: ParsedDraftCall, report: CallReport): void {
    for (const id of call.removeSet) {
      if (call.conflictedReasons.has(id) || call.removeDupes.has(id)) continue;
      if (this.sameSource && this.kept.has(id)) {
        report.notes.push(
          `Kept item "${id}": the document says the same as when it was taken.`,
        );
        continue;
      }
      const wasUnsettled = this.unsettled.drop(id);
      const wasInDraft = this.items.delete(id);
      if (wasInDraft) this.touch(id);
      if (wasInDraft || wasUnsettled) {
        report.removed++;
      } else if (!this.unsettled.isSpentKey(id)) {
        const known = [
          ...this.items.keys(),
          ...this.unsettled.list().map((u) => u.key),
        ];
        const hint = hintOf(nearest(id, known, 1));
        report.errors.push(
          `remove: item "${id}" does not exist in draft${hint ? ` (${hint})` : ""}`,
        );
      }
    }
  }

  private takeItems(call: ParsedDraftCall, report: CallReport): void {
    const { paragraphs, officialPlugins } = this.options;
    const pkgKind = this.pkg.kind ? manifestKindOf(this.pkg.kind) : "plugin";
    const unfounded = new Map<string, RecordedItem>();
    // Process `type` definitions first so rows of a newly defined type in the same call validate.
    const isType = (raw: Json) =>
      isRecord(raw) && isRecord(raw.item) && raw.item.type === "type";
    const ordered = (call.rawItems ?? [])
      .map((raw, i) => ({ raw, i }))
      .sort((a, b) => Number(isType(b.raw)) - Number(isType(a.raw)));
    for (const { raw, i } of ordered) {
      const read = readItemEntry(
        raw,
        `items[${i}]`,
        paragraphs,
        this.effectivePluginTypes(),
        this.pkgId,
        {
          pkgKind,
          officialPlugins,
          allowCode: this.options.allowCode === true,
        },
      );
      const labels = labelsOf(isRecord(raw) ? (raw.item ?? null) : undefined);
      const conflict = call.conflictedReasons.get(labels.id ?? "");
      if (conflict !== undefined || !read.ok) {
        const cited = isRecord(raw) ? citedQuotes(raw.from, paragraphs) : [];
        const removed = call.removeSet.has(labels.id ?? "")
          ? (this.items.get(labels.id!)?.from ?? [])
          : [];
        const line = this.unsettled.reject({
          ...labels,
          reason: conflict ?? (read.ok ? "" : read.errors.join("; ")),
          from: [...cited, ...removed],
        });
        report.rejected.add(line);
        continue;
      }
      if (this.author.ids.has(read.id)) {
        const where = this.author.ids.get(read.id);
        if (this.kept.has(read.id)) {
          report.notes.push(
            `Left out item "${read.id}": the author has written it in ${where}, and that is the one that counts.`,
          );
          continue;
        }
        report.errors.push(
          `item "${read.id}" collides with an author-owned item${where ? ` in ${where}` : ""}; author-owned items must not be rewritten and their IDs cannot be reused — choose a different id or omit it`,
        );
        continue;
      }
      const last = this.kept.get(read.id)?.recorded;
      const isSame =
        last !== undefined &&
        sameJson([...last.from], [...read.recorded.from]) &&
        last.because === read.recorded.because &&
        sameJson(last.item, read.recorded.item);
      if (isSame) {
        // Nothing changes, so it stays an item that this run has not touched.
        this.unsettled.settle(read.id);
        this.items.set(read.id, last);
        report.accepted++;
      } else if (last && !this.mayReplace(read.id, last, read.recorded)) {
        this.items.set(read.id, last);
        unfounded.set(read.id, read.recorded);
      } else {
        this.accept(read.id, read.recorded, report);
      }
    }
    if (unfounded.size === 0) return;

    // Without a new source a kept item may change only to mend an error it has right now.
    const broken = new Set(this.check().map((issue) => issue.itemId));
    for (const [id, recorded] of unfounded) {
      if (broken.has(id)) this.accept(id, recorded, report);
      else
        report.notes.push(
          `Restored last accepted item "${id}" unchanged because the resubmission had no new source basis (cite all new paragraphs already supporting it).`,
        );
    }
  }

  /** What stands changes only for something new in the document, or to settle what was rejected. */
  private mayReplace(
    id: string,
    last: RecordedItem,
    next: RecordedItem,
  ): boolean {
    if (this.pluginsChanged) return true;
    const own = this.retried.get(id) ?? [];
    // What was rejected without an ID may have been meant for any item that does not cite it yet.
    const isUnclaimed = (quote: string) =>
      !last.from.includes(quote) &&
      [...this.retried].some(
        ([key, from]) => key.startsWith("!") && from.includes(quote),
      );
    const isNew = (quote: string) =>
      this.added.has(quote) || own.includes(quote) || isUnclaimed(quote);
    return (
      next.from.some(isNew) &&
      last.from.every((q) => !isNew(q) || next.from.includes(q))
    );
  }

  private accept(id: string, recorded: RecordedItem, report: CallReport): void {
    this.unsettled.settle(id);
    this.items.set(id, recorded);
    this.touch(id, recorded);
    report.accepted++;
  }

  private touch(id: string, recorded?: RecordedItem): void {
    const kept = this.kept.get(id);
    if (!kept) return;
    this.kept.set(id, {
      recorded: recorded ?? kept.recorded,
      untouched: false,
    });
  }

  private withdraw(raw: Json, report: CallReport): void {
    if (!Array.isArray(raw)) {
      report.errors.push(
        '"withdraw" must be a list of positive integer numbers',
      );
      return;
    }
    raw.forEach((entry, i) => {
      const number = parsePositiveInt(entry);
      if (number === undefined) {
        report.errors.push(`withdraw[${i}]: must be a positive integer`);
        return;
      }
      for (const list of [this.questions, this.suggestions]) {
        const at = list.findIndex((open) => open.number === number);
        if (at < 0) continue;
        list.splice(at, 1);
        return;
      }
      report.errors.push(
        `withdraw: #${number} is not an open question or suggestion`,
      );
    });
  }

  private takePrompts(list: PromptList, raw: Json, report: CallReport): void {
    const { kind, title, key, max } = PROMPTS[list];
    if (!Array.isArray(raw)) {
      report.errors.push(`"${list}" must be a list of ${kind} objects`);
      return;
    }
    const open: { readonly number: number }[] = this[list];
    const seen = new Set([
      ...(this.options.last?.rejected ?? [])
        .filter((r) => r.kind === kind)
        .map((r) => normalizeChoiceKey(r.text)),
      ...(list === "questions"
        ? this.questions.map((q) => normalizeChoiceKey(q.question))
        : this.suggestions.map((s) => normalizeChoiceKey(s.text))),
    ]);
    raw.forEach((entry, i) => {
      const label = `${list}[${i}]`;
      const name =
        isRecord(entry) && typeof entry[title] === "string"
          ? cleanSingleLine(entry[title]) || undefined
          : undefined;
      // Resubmitting under the same name replaces the rejected entry.
      const earlier = this.unsettled
        .list()
        .find((u) => u.list === list && u.name && u.name === name);
      const reject = (reason: string) => {
        const line = this.unsettled.reject({
          replaces: earlier?.key,
          list,
          type: kind,
          name,
          reason,
          from: [],
        });
        report.rejected.add(line);
      };
      const read = readPrompt(entry, label, list);
      if (!read.ok) return reject(read.errors.join("; "));
      const { text, blocking } = read;
      const same = normalizeChoiceKey(text[key]!);
      const isSettled = list === "questions" ? isAnswered : isStated;
      const isKnown =
        seen.has(same) || isSettled(this.options.idea, text[key]!);
      if (!isKnown && open.length >= max)
        return reject(`${label}: at most ${max} open ${list} are allowed`);
      if (earlier) this.unsettled.drop(earlier.key);
      if (isKnown) return;
      seen.add(same);
      open.push({
        number: this.nextNumber++,
        ...text,
        ...(blocking ? { blocking } : {}),
      });
    });
  }
}

/** What the ledger says about an item, however broken it is. */
function labelsOf(item: Json | undefined): {
  readonly id?: string;
  readonly type: string;
  readonly name?: string;
} {
  if (item === undefined) return { type: "item" };
  const text = (key: string) => {
    const value = isRecord(item) ? item[key] : undefined;
    return typeof value === "string" ? value.trim() || undefined : undefined;
  };
  return {
    id: text("id"),
    type: text("type") ?? "unknown",
    name: text("name"),
  };
}

function fallbackPackageId(idea: string, kind: AuthorKind): string {
  const letters = sha256Hex(idea)
    .slice(0, 12)
    .replace(/../g, (hex) =>
      String.fromCharCode(97 + (parseInt(hex, 16) % 26)),
    );
  return `${kind}-${letters}`;
}
