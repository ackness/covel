/** The checklist `covel create` prints: what the world has, what is open, what to do next. */
import {
  flatText,
  formatRuleListing,
  pickPlainLanguage,
  type PlainLanguage,
  type RuleLockInspection,
} from "../rules/index.js";
import type { LoadedPackage, TypeItem } from "../types.js";
import { say } from "./choices.js";
import { labelItems } from "./item-label.js";
import { itemSummarizer } from "./item-summary.js";
import { formatNextSteps, type CommandOptions } from "./next-steps.js";
import { assessReadiness } from "./readiness.js";
import { paragraphNumbers, splitIdea } from "./split.js";
import type { CreateRecord, RecordedItem } from "./types.js";

export interface CreateListingOptions {
  readonly idea: string;
  readonly record: CreateRecord;
  /** The package on disk; absent before the first one is made. */
  readonly inspection?: RuleLockInspection;
  /** That package is not the one the record makes: the last run was cut off in between. */
  readonly outdated?: boolean;
  /** The `--with` packages loaded alongside the world. */
  readonly withPackages?: readonly LoadedPackage[];
  /** An earlier package was replaced in this run, so saved games may not fit it. */
  readonly packageChanged?: boolean;
  /** Only what the world has so far: the open questions are asked one by one right after. */
  readonly beforeAsking?: boolean;
  readonly commands: CommandOptions;
}

export function formatCreateListing(options: CreateListingOptions): string {
  const { idea, record, inspection, outdated, withPackages } = options;
  const lang = pickPlainLanguage(record.world.language, idea);
  const readiness = assessReadiness(
    { inspection, outdated, withPackages, record, idea },
    lang,
  );
  const nextSteps = formatNextSteps(readiness, options.commands, lang, "all");
  if (options.packageChanged) {
    nextSteps.push(
      say(
        lang,
        "提示：这个世界改过了。以前没玩完的存档还想接着玩，就先把旧目录复制一份；新的要从头开一局。",
        "Note: This world changed. To finish an older save, copy the old folder first; start a new game for the updated world.",
      ),
    );
  }
  const world = flatText(record.world.name);
  const contents: Section[] = [
    [
      `世界内容（${world}）`,
      `World contents (${world})`,
      listContents(options, lang),
    ],
    ["没用到的段落", "Unused paragraphs", listUnused(idea, record, lang)],
  ];
  if (options.beforeAsking) return joinSections(contents, lang);
  const sections: Section[] = [
    ["还差什么才能玩", "What is still needed to play", readiness.statusLines],
    ...contents,
    ["问题与补充", "Questions & suggestions", listOpen(record, lang)],
    [
      "规则与效果译文",
      "Translated rules & effects",
      listRules(record, inspection, lang),
    ],
    ["下一步", "Next steps", nextSteps],
  ];
  return joinSections(sections, lang);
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

function listContents(
  { idea, record, withPackages = [] }: CreateListingOptions,
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const numbers = paragraphNumbers(idea);
  const labels = labelItems(record.items, numbers, lang);
  const tables = withPackages.flatMap((p) =>
    p.items.filter((i): i is TypeItem => i.type === "type"),
  );
  const summarize = itemSummarizer(record, labels, tables, lang);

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

  const lines = [t("起点：未定", "Start: not set yet")];
  if (record.start) {
    const start = labels.byId(record.start.item);
    const source = quote(record.start.from);
    lines[0] = t(`起点：${start}（${source}）`, `Start: ${start} (${source})`);
  }
  const titles: Readonly<Record<string, string>> = {
    place: t("地点：", "Places:"),
    character: t("人物：", "Characters:"),
    note: t("资料：", "Notes:"),
    state: t("会变的东西：", "States:"),
    thing: t("开局物品：", "Starting things:"),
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
    const entries = record.items.filter((entry) => groupOf(entry) === group);
    if (entries.length === 0) continue;
    lines.push(title);
    for (const entry of entries)
      lines.push(`  - ${summarize(entry)} | ${quote(entry.from)}`);
  }
  return lines;
}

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

function listOpen(record: CreateRecord, lang: PlainLanguage): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const why = (text: string) => `    ${t("原因：", "Why: ")}${flatText(text)}`;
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
  if (questions.length + suggestions.length === 0)
    return [
      t("（无待处理的问题或补充）", "(no open questions or suggestions)"),
    ];
  return [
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
  if (!record.start || record.questions.some((q) => q.blocking === true)) {
    return [
      say(
        lang,
        "（先答完必答问题把世界整理出来，再翻译规则与效果）",
        "(answer required questions first; rules and effects are translated once the world is ready)",
      ),
    ];
  }
  return inspection
    ? formatRuleListing(inspection, lang).split("\n")
    : [say(lang, "（尚无规则或效果）", "(no rules or effects)")];
}
