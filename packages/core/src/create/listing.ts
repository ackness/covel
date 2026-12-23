/** The checklist `covel create` prints: what the package has, what is open, what to do next. */
import {
  flatText,
  formatRuleListing,
  pickPlainLanguage,
  type PlainLanguage,
  type RuleLockInspection,
} from "../rules/index.js";
import type { Json, LoadedPackage, PackageFiles, TypeItem } from "../types.js";
import { isRecord } from "../values.js";
import { say } from "./choices.js";
import { isRecordReady, loadExtraPackage } from "./draft-check.js";
import { CODE_FILE } from "./example-schema.js";
import { formatExampleReports, type ExampleReport } from "./examples.js";
import { labelItems } from "./item-label.js";
import { itemSummarizer, plainValue } from "./item-summary.js";
import {
  conflictKey,
  handEdits,
  mergeCode,
  mergePackageData,
  partKey,
  RULE_PREFIX,
  toPackageMap,
  type PackageData,
  type PackageItem,
} from "./merge.js";
import { formatNextSteps, type CommandOptions } from "./next-steps.js";
import { assessReadiness } from "./readiness.js";
import { derivePackageData, parseOwnTypes } from "./record.js";
import { paragraphNumbers, splitIdea } from "./split.js";
import type { AuthorKind, CreateRecord, RecordedItem } from "./types.js";

const KIND_LABELS: Readonly<
  Record<AuthorKind, readonly [zh: string, en: string]>
> = {
  world: ["世界", "World"],
  extension: ["扩展", "Extension"],
  plugin: ["插件", "Plugin"],
};

export interface CreateListingOptions {
  readonly idea: string;
  readonly record: CreateRecord;
  /** The package on disk; absent before the first one is made. */
  readonly inspection?: RuleLockInspection;
  /** Current parsed `package.yaml` on disk, for marking hand edits and live conflicts. */
  readonly disk?: PackageData;
  /** Current `code/index.js` on disk, for code badge, hand-edit marker, and conflicts. */
  readonly diskCode?: string;
  /** Live results from running `record.examples` against the current package. */
  readonly exampleReports?: readonly ExampleReport[];
  /** True when the package has code and `--allow-code` was not passed, so examples were not run. */
  readonly examplesSkippedForCode?: boolean;
  /** Extra author-written files in the folder, for resolving display names in listing/conflicts. */
  readonly extraFiles?: PackageFiles;
  /** The `--with` packages loaded alongside the world. */
  readonly withPackages?: readonly LoadedPackage[];
  /** An earlier package was replaced in this run, so saved games may not fit it. */
  readonly packageChanged?: boolean;
  /** Only what the world has so far: the open questions are asked one by one right after. */
  readonly beforeAsking?: boolean;
  readonly commands: CommandOptions;
}

export function formatCreateListing(options: CreateListingOptions): string {
  const { idea, record, inspection, withPackages } = options;
  const lang = pickPlainLanguage(record.package.language, idea);
  const { kind } = record.package;
  const readiness = assessReadiness(
    { inspection, withPackages, record, idea },
    lang,
  );
  const nextSteps = formatNextSteps(readiness, options.commands, lang, "all");
  const [kindZh, kindEn] = KIND_LABELS[kind];
  if (options.packageChanged) {
    nextSteps.push(
      say(
        lang,
        kind === "world"
          ? "提示：这个世界改过了。以前没玩完的存档还想接着玩，就先把旧目录复制一份；新的要从头开一局。"
          : `提示：这个${kindZh}改过了。以前没玩完的存档还想接着玩，请保留旧版本，或重新开一局。`,
        kind === "world"
          ? "Note: This world changed. To finish an older save, copy the old folder first; start a new game for the updated world."
          : `Note: This ${kind} changed. Keep the older version to finish an existing save, or start a new game.`,
      ),
    );
  }
  const title = flatText(
    String(shownPackage(options).data.name ?? record.package.name),
  );
  const contents: Section[] = [
    [
      `${kindZh}内容（${title}）`,
      `${kindEn} contents (${title})`,
      listContents(options, lang),
    ],
    ["没用到的段落", "Unused paragraphs", listUnused(idea, record, lang)],
  ];
  const hasCode = Boolean(
    options.diskCode !== undefined ||
    record.code !== undefined ||
    inspection?.package.hasCode,
  );
  const bannerLines = [
    formatKindBanner(record, withPackages, lang, hasCode),
    ...(hasCode
      ? [
          say(
            lang,
            "注意：这个包含代码，会在你的电脑上运行模型写的代码，没有沙箱。",
            "Warning: This package contains code and will run model-written JavaScript on this computer without a sandbox.",
          ),
        ]
      : []),
  ];
  const banner = bannerLines.join("\n");
  if (options.beforeAsking) return `${banner}\n${joinSections(contents, lang)}`;
  const exampleLines = options.exampleReports?.length
    ? formatExampleReports(options.exampleReports, lang)
    : options.examplesSkippedForCode
      ? [
          say(
            lang,
            "（这个包含代码，加上 --allow-code 才会在这台电脑上无沙箱运行示例）",
            "(This package contains code; pass --allow-code to run its examples on this computer without a sandbox.)",
          ),
        ]
      : undefined;
  const sections: Section[] = [
    [
      kind === "world" ? "还差什么才能玩" : "还差什么才能用",
      kind === "world"
        ? "What is still needed to play"
        : "What is still needed to use",
      readiness.statusLines,
    ],
    ...contents,
    ...(exampleLines
      ? ([["试跑例子", "Examples", exampleLines]] as Section[])
      : []),
    ["问题与补充", "Questions & suggestions", listOpen(options, lang)],
    [
      "规则与效果译文",
      "Translated rules & effects",
      listRules(record, inspection, lang),
    ],
    ["下一步", "Next steps", nextSteps],
  ];
  return `${banner}\n${joinSections(sections, lang)}`;
}

function formatKindBanner(
  record: CreateRecord,
  withPackages: readonly LoadedPackage[] | undefined,
  lang: PlainLanguage,
  hasCode: boolean,
): string {
  const { kind, why: rawWhy } = record.package;
  const why = flatText(rawWhy);
  const world = withPackages?.find(
    (p) =>
      p.info?.kind === "world" &&
      (!record.needs?.length || record.needs.includes(p.info.id)),
  );
  const worldName = flatText(world?.info?.name ?? record.needs?.[0] ?? "");
  const leads: Record<AuthorKind, readonly [string, string]> = {
    world: ["这会是世界，因为", "This will be a world, because "],
    plugin: ["这会是通用插件，因为", "This will be a general plugin, because "],
    extension: [
      `这会是给${worldName}用的扩展，因为`,
      `This will be an extension for ${worldName}, because `,
    ],
  };
  const end = /[。！？.!?]$/.test(why) ? "" : say(lang, "。", ".");
  const codeMark = hasCode ? say(lang, "（含代码）", " (contains code)") : "";
  return `${say(lang, ...leads[kind])}${why}${end}${codeMark}`;
}

type Section = [zh: string, en: string, lines: readonly string[]];

const joinSections = (
  sections: readonly Section[],
  lang: PlainLanguage,
): string =>
  sections
    .map(([zh, en, lines], i) =>
      [
        `${i + 1}. ${say(lang, zh, en)}`,
        ...lines.map((line) => `  ${line}`),
      ].join("\n"),
    )
    .join("\n\n");

/** What the package holds, or will once it is written. */
function shownPackage({
  record,
  disk,
}: Pick<CreateListingOptions, "record" | "disk">): {
  readonly base: PackageData;
  readonly data: PackageData;
} {
  const next = derivePackageData(record);
  const base = record.was ?? next;
  return { base, data: disk ? mergePackageData(base, disk, next).data : next };
}

function listContents(
  {
    idea,
    record,
    disk,
    diskCode,
    extraFiles,
    withPackages = [],
  }: CreateListingOptions,
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const numbers = paragraphNumbers(idea);
  const { base, data: shownPkg } = shownPackage({ record, disk });
  const edits = disk ? handEdits(base, disk) : new Map();
  const recByPart = new Map(
    record.items.map((entry) => [partKey(entry.item), entry]),
  );
  const handTag = t(" [手改过]", " [edited by hand]");
  const ownTag = t(" [手写]", " [hand-written]");
  const shownItems = Array.isArray(shownPkg.items)
    ? (shownPkg.items as readonly PackageItem[])
    : [];
  const display = shownItems.map((item) => {
    const part = partKey(item);
    const edit = edits.get(part);
    const rec = recByPart.get(part);
    const tag =
      edit?.kind === "added" ? ownTag : edit?.kind === "edited" ? handTag : "";
    return {
      entry: {
        from: rec?.from ?? [],
        ...(rec?.because !== undefined ? { because: rec.because } : {}),
        item,
      },
      tag,
    };
  });

  const labels = labelItems(
    [
      ...display.map((d) => d.entry),
      ...extraRecorded(record.package.id, extraFiles),
    ],
    numbers,
    lang,
    namesIn(withPackages),
  );
  const items = display.map((d) => d.entry);
  const tables = [
    ...parseOwnTypes(items, record.package.id),
    ...withPackages.flatMap((p) =>
      p.items.filter((i): i is TypeItem => i.type === "type"),
    ),
  ];
  const summarize = itemSummarizer(
    { package: record.package, items },
    labels,
    tables,
    lang,
  );

  const shown = new Set<string>();
  const quote = (from: readonly string[]): string => {
    const parts = from.map((text) => {
      const number = numbers.get(text);
      if (number === undefined) return flatText(text);
      if (shown.has(text))
        return t(`[${number}]（见上）`, `[${number}] (see above)`);
      shown.add(text);
      return `[${number}] ${flatText(text)}`;
    });
    return t(`原话：${parts.join("；")}`, `Source: ${parts.join("; ")}`);
  };

  const lines: string[] = [];
  const startEdited = edits.get("")?.fields?.includes("start") === true;
  const startId =
    typeof shownPkg.start === "string" ? shownPkg.start : undefined;
  if (record.package.kind === "world" || startId) {
    if (startId) {
      const from = startEdited ? [] : (record.start?.from ?? []);
      const source = from.length > 0 ? quote(from) : undefined;
      const note = source
        ? t(`（${source}）`, ` (${source})`)
        : startEdited
          ? handTag
          : "";
      lines.push(`${t("起点：", "Start: ")}${labels.byId(startId)}${note}`);
    } else {
      lines.push(t("起点：未定", "Start: not set yet"));
    }
  }
  const titles: Readonly<Record<string, string>> = {
    place: t("地点：", "Places:"),
    character: t("人物：", "Characters:"),
    note: t("资料：", "Notes:"),
    state: t("会变的东西：", "States:"),
    thing: t("开局物品：", "Starting things:"),
    type: t("新表：", "New tables:"),
    view: t("面板：", "Panels:"),
    runtime: t("插件能力：", "Plugin runtimes:"),
    table: t("玩家要做什么：", "Player goals & tables:"),
    secret: t("秘密：", "Secrets:"),
    rule: t("规则句子：", "Rules:"),
  };
  const groupOf = ({ item }: RecordedItem): string => {
    if (item.secret === true) return "secret";
    const type = String(item.type);
    return Object.hasOwn(titles, type) ? type : "table";
  };
  for (const [group, title] of Object.entries(titles)) {
    const entries = display.filter((d) => groupOf(d.entry) === group);
    if (entries.length === 0) continue;
    lines.push(title);
    for (const { entry, tag } of entries) {
      lines.push(
        `  - ${summarize(entry)}${tag}${entry.from.length > 0 ? ` | ${quote(entry.from)}` : ""}`,
      );
      if (entry.because) {
        lines.push(
          `    ${t("为什么需要它：", "Why needed: ")}${flatText(entry.because)}`,
        );
      }
    }
  }
  const activeCode = diskCode ?? record.code;
  if (activeCode !== undefined) {
    const baseCode = record.was ? record.wasCode : record.code;
    const codeTag =
      diskCode !== undefined && diskCode !== baseCode
        ? baseCode === undefined
          ? ownTag
          : handTag
        : "";
    lines.push(t("代码：", "Code:"), `  - ${CODE_FILE}${codeTag}`);
  }
  return lines;
}

const namesIn = (packages: readonly LoadedPackage[] = []) =>
  new Map(
    packages.flatMap((p) => p.items.map((i) => [i.ref, flatText(i.name)])),
  );

function listUnused(
  idea: string,
  record: CreateRecord,
  lang: PlainLanguage,
): string[] {
  const used = new Set([
    ...record.items.flatMap((entry) => entry.from),
    ...(record.start?.from ?? []),
  ]);
  const unused = splitIdea(idea).filter((p) => !p.heading && !used.has(p.text));
  return unused.length === 0
    ? [say(lang, "（无）", "(none)")]
    : unused.map((p) => `[${p.index}] ${flatText(p.text)}`);
}

function listOpen(
  {
    idea,
    record,
    disk,
    diskCode,
    extraFiles,
    withPackages,
  }: CreateListingOptions,
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const why = (text: string) => `    ${t("原因：", "Why: ")}${flatText(text)}`;
  const conflicts = openConflicts({
    record,
    disk,
    diskCode,
    extraFiles,
    withPackages,
    idea,
    lang,
  }).flatMap(({ number, text }) => [
    `  #${number} ${text}`,
    `    ${t(`--keep ${number} 留手改的；--drop ${number} 用文档的`, `--keep ${number} to keep hand edit; --drop ${number} to use document`)}`,
  ]);
  const questions = [...record.questions]
    .sort(
      (a, b) =>
        Number(b.blocking === true) - Number(a.blocking === true) ||
        a.number - b.number,
    )
    .flatMap((q) => [
      `  #${q.number}${q.blocking ? t(" [必答]", " [required]") : ""} ${flatText(q.question)}`,
      why(q.why),
      `    ${t("建议：", "Suggested: ")}${flatText(q.suggest)}`,
    ]);
  const suggestions = record.suggestions.flatMap((s) => [
    `  #${s.number} ${flatText(s.title)}`,
    `    ${t("内容：", "Addition: ")}${flatText(s.text)}`,
    why(s.why),
  ]);
  if (conflicts.length + questions.length + suggestions.length === 0)
    return [
      t("（无待处理的问题或补充）", "(no open questions or suggestions)"),
    ];
  return [
    ...(conflicts.length > 0
      ? [
          t(
            "冲突（文档和包里手改的不一致，选定之前包不更新）：",
            "Conflicts (document and hand edits disagree; package waits until chosen):",
          ),
          ...conflicts,
        ]
      : []),
    ...(questions.length > 0 ? [t("问题：", "Questions:"), ...questions] : []),
    ...(suggestions.length > 0
      ? [t("补充：", "Suggestions:"), ...suggestions]
      : []),
  ];
}

function listRules(
  record: CreateRecord,
  inspection: RuleLockInspection | undefined,
  lang: PlainLanguage,
): string[] {
  if (!isRecordReady(record)) {
    return [
      say(
        lang,
        "（先答完必答问题把包整理出来，再翻译规则与效果）",
        "(answer required questions first; rules and effects are translated once the package is ready)",
      ),
    ];
  }
  return inspection
    ? formatRuleListing(inspection, lang).split("\n")
    : [say(lang, "（尚无规则或效果）", "(no rules or effects)")];
}

const extraRecorded = (
  pkgId: string,
  extraFiles?: PackageFiles,
): RecordedItem[] =>
  (loadExtraPackage(pkgId, extraFiles)?.items ?? []).map((i) => ({
    from: [],
    item: { type: i.type, id: i.id, name: i.name },
  }));

const FIELD_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  kind: ["种类", "kind"],
  type: ["种类", "type"],
  name: ["名字", "name"],
  description: ["简介", "description"],
  text: ["介绍", "description"],
  stock: ["位置", "location"],
  at: ["位置", "location"],
  acts: ["角色扮演提示", "character agent prompt"],
  value: ["开局数值", "starting value"],
  by: ["谁能改", "who can change it"],
  secret: ["秘密", "secret"],
  playable: ["能不能扮演", "playable"],
  rule: ["变化规则", "change rule"],
  start: ["开局地点", "start"],
  needs: ["依赖", "needs"],
  language: ["语言", "language"],
  about: ["所属条目", "about"],
  suggests: ["推荐插件", "suggested plugins"],
  always: ["总是展示", "always shown"],
  fields: ["字段", "fields"],
  list: ["列表", "list"],
  show: ["显示字段", "shown fields"],
  button: ["按钮", "button"],
  agent: ["agent 提示", "agent prompt"],
};

/** Live open merge conflicts formatted in plain language for both listing and terminal prompts. */
export function openConflicts(opts: {
  readonly record: CreateRecord;
  readonly disk?: PackageData;
  readonly diskCode?: string;
  readonly extraFiles?: PackageFiles;
  readonly withPackages?: readonly LoadedPackage[];
  readonly idea?: string;
  readonly lang: PlainLanguage;
}): readonly { readonly number: number; readonly text: string }[] {
  const { record, disk, diskCode, extraFiles, idea = "", lang } = opts;
  if (!record.was || !disk || !record.conflicts?.length) return [];
  const t = (zh: string, en: string) => say(lang, zh, en);
  const codeConflict = mergeCode(
    record.wasCode,
    diskCode,
    record.code,
  ).conflict;
  const byKey = new Map(
    [
      ...mergePackageData(record.was, disk, derivePackageData(record))
        .conflicts,
      ...(codeConflict ? [codeConflict] : []),
    ].map((c) => [conflictKey(c), c]),
  );
  // Feed every known item into `labelItems` so duplicate names are told apart cleanly.
  const byId = new Map<string, RecordedItem>(
    record.items.map((e) => [partKey(e.item), e]),
  );
  for (const [k, item] of [
    ...toPackageMap(record.was),
    ...toPackageMap(disk),
  ]) {
    if (k && !byId.has(k) && !k.startsWith(RULE_PREFIX) && !k.startsWith("\0"))
      byId.set(k, { from: [], item });
  }
  for (const e of extraRecorded(record.package.id, extraFiles)) {
    const k = partKey(e.item);
    if (!byId.has(k)) byId.set(k, e);
  }
  const labels = labelItems(
    [...byId.values()],
    paragraphNumbers(idea),
    lang,
    namesIn(opts.withPackages),
  );

  const fmtVal = (field: string, v: Json | undefined): string => {
    if (v === undefined) return t("没写", "not set");
    if (typeof v === "boolean" && field !== "value")
      return v ? t("是", "yes") : t("否", "no");
    if (field === "by" && v === "owner")
      return t("只有规则能改", "only rules can change it");
    if (
      (field === "at" || field === "about" || field === "start") &&
      typeof v === "string"
    )
      return labels.byId(v);
    if (field === "stock" && isRecord(v))
      return (
        Object.entries(v)
          .map(([h, c]) => `${labels.byId(h)} ${t("×", "x")}${String(c)}`)
          .join(t("、", ", ")) || t("无人持有", "unheld")
      );
    return plainValue(v, lang);
  };

  return record.conflicts.flatMap((open) => {
    const c = byKey.get(conflictKey(open));
    if (!c) return [];
    if (c.part === CODE_FILE) {
      return [
        {
          number: open.number,
          text: t(
            `${CODE_FILE} 在包里手改过，文档也改了代码。留手改的，还是用文档的？`,
            `${CODE_FILE} was edited by hand in the package and also changed by the document. Keep the hand edit, or use the document's code?`,
          ),
        },
      ];
    }
    const ruleText = c.part.startsWith(RULE_PREFIX)
      ? c.part.slice(RULE_PREFIX.length)
      : undefined;
    const [kindZh, kindEn] = KIND_LABELS[record.package.kind];
    const subject =
      c.part === ""
        ? t(kindZh, kindEn)
        : ruleText !== undefined
          ? t(`规则「${ruleText}」`, `Rule "${ruleText}"`)
          : labels.byId(c.part);
    if (c.field === undefined) {
      const which =
        ruleText !== undefined ? subject : t(`「${subject}」`, `"${subject}"`);
      const text =
        c.disk !== undefined && c.next !== undefined
          ? t(
              `${which}在包里手写了一条，文档里也新写了一条，但不是同一类东西。留手写的，还是用文档的？`,
              `${which} was added by hand to the package and is also new in the document, but as another type of item. Keep the one written by hand, or use the document's?`,
            )
          : c.disk !== undefined
            ? t(
                `${which}在包里手改过，但文档里已经删掉了。留手改的，还是按文档删掉？`,
                `${which} was edited by hand in the package, but removed from the document. Keep the hand edit, or delete it?`,
              )
            : t(
                `${which}在包里手删了，但文档里又改了它。保持删掉，还是按文档恢复？`,
                `${which} was deleted by hand in the package, but updated in the document. Keep it deleted, or restore it from the document?`,
              );
      return [{ number: open.number, text }];
    }
    const named = Object.hasOwn(FIELD_LABELS, c.field)
      ? FIELD_LABELS[c.field]
      : undefined;
    const fieldText = named
      ? say(lang, named[0], named[1])
      : t(`「${c.field}」`, `"${c.field}"`);
    const [doc, hand] = [fmtVal(c.field, c.next), fmtVal(c.field, c.disk)];
    return [
      {
        number: open.number,
        text: t(
          `${subject}的${fieldText}：文档写的是「${doc}」，包里手改成了「${hand}」。`,
          `${subject}'s ${fieldText}: document says "${doc}", package was hand-edited to "${hand}".`,
        ),
      },
    ];
  });
}
