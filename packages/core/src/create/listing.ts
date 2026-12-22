/**
 * Author-facing plain-language checklist for `covel create` (Chinese and
 * English, zero raw YAML). Reuses `formatRuleListing` for section 5 so rule
 * and effect translations share the exact same wording and numbering as
 * `covel rules`.
 */
import { findType } from "../items/index.js";
import {
  flatText,
  formatRuleListing,
  pickPlainLanguage,
  type PlainLanguage,
  type RuleLockInspection,
} from "../rules/index.js";
import { PLAYER, type Json, type TypeItem } from "../types.js";
import { isRecord } from "../values.js";
import { countUnorganizedParagraphs, say } from "./choices.js";
import { splitIdea } from "./split.js";
import type { CreateRecord, DroppedItem, RecordedItem } from "./types.js";

export interface CreateListingOptions {
  readonly idea: string;
  readonly record: CreateRecord;
  readonly ruleInspection?: RuleLockInspection;
  /** Active plugin type definitions for rendering table names and event/effect field meanings. */
  readonly pluginTypes?: readonly TypeItem[];
  /** Broken items or invalid draft entries skipped after 3 done retries. */
  readonly dropped?: readonly DroppedItem[];
  /** True when the generated package changed in this run (shows save warning). */
  readonly packageChanged?: boolean;
  /** True when `idea.md` has been edited since `record.ideaHash`. */
  readonly ideaModified?: boolean;
  readonly commands?: {
    readonly dir: string;
    readonly withDirs?: readonly string[];
    readonly modelSlot?: string;
  };
}

/** POSIX-literal quoting so `$`, backticks, or spaces never expand in shells. */
function quoteShellArg(arg: string): string {
  if (/^[\w./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Renders the complete 6-part author checklist in the author's language. */
export function formatCreateListing(options: CreateListingOptions): string {
  const { idea, record, ruleInspection, dropped = [] } = options;
  const lang = pickPlainLanguage(record.world.language, idea);
  const t = (zh: string, en: string) => say(lang, zh, en);
  const paragraphs = splitIdea(idea);
  const unorganized = countUnorganizedParagraphs(paragraphs, record);

  const paraNumByText = new Map<string, number>();
  for (const p of paragraphs) {
    if (!paraNumByText.has(p.text)) paraNumByText.set(p.text, p.index);
  }
  const labeler = createItemLabeler(record.items, paraNumByText, lang);
  const shownQuotes = new Set<string>();
  const formatQuote = (from: readonly string[]): string => {
    const parts = from.map((q) => {
      const n = paraNumByText.get(q);
      if (n !== undefined && shownQuotes.has(q)) {
        return t(`[${n}]（见上）`, `[${n}] (see above)`);
      }
      shownQuotes.add(q);
      return n !== undefined ? `[${n}] ${flatText(q)}` : flatText(q);
    });
    return t(`原话：${parts.join("；")}`, `Source: ${parts.join("; ")}`);
  };

  const usedQuotes = new Set<string>([
    ...record.items.flatMap((e) => e.from),
    ...(record.start?.from ?? []),
  ]);
  const unused = paragraphs.filter(
    (p) => !p.heading && !usedQuotes.has(p.text),
  );

  const pluginTypes: readonly TypeItem[] = options.pluginTypes
    ? options.pluginTypes
    : ruleInspection
      ? [...ruleInspection.library.items.values()].filter(
          (i): i is TypeItem => i.type === "type",
        )
      : [];

  const section = (zh: string, en: string, body: readonly string[]) =>
    [t(zh, en), ...body].join("\n");

  return [
    section(
      "1. 还差什么才能玩",
      "1. What is still needed to play",
      buildMissingSection(
        record,
        ruleInspection,
        dropped,
        unorganized,
        options.ideaModified === true,
        lang,
      ),
    ),
    section(
      `2. 世界内容（${flatText(record.world.name)}）`,
      `2. World contents (${flatText(record.world.name)})`,
      buildWorldSection(record, labeler, formatQuote, pluginTypes, lang),
    ),
    section(
      "3. 没用到的段落",
      "3. Unused paragraphs",
      unused.length === 0
        ? [t("  （无）", "  (none)")]
        : unused.map((p) => `  [${p.index}] ${flatText(p.text)}`),
    ),
    section(
      "4. 问题与补充",
      "4. Questions & suggestions",
      buildQuestionsAndSuggestions(record, lang),
    ),
    section(
      "5. 规则与效果译文",
      "5. Translated rules & effects",
      buildRulesSection(record, ruleInspection, lang),
    ),
    section(
      "6. 下一步",
      "6. Next steps",
      buildNextSteps(
        record,
        ruleInspection,
        options.commands,
        options.packageChanged === true,
        options.ideaModified === true,
        unorganized,
        lang,
      ),
    ),
  ].join("\n\n");
}

interface ItemLabeler {
  readonly labelById: (id: string) => string;
  readonly labelItem: (entry: RecordedItem) => string;
  readonly holderLabel: (holder: string) => string;
}

/** Disambiguates same-name items progressively by place, then source paragraph, then ordinal. */
function createItemLabeler(
  items: readonly RecordedItem[],
  paraNumByText: ReadonlyMap<string, number>,
  lang: PlainLanguage,
): ItemLabeler {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const byId = new Map<string, RecordedItem>();
  const rawName = (entry: RecordedItem): string =>
    typeof entry.item.name === "string" && entry.item.name.trim()
      ? flatText(entry.item.name)
      : typeof entry.item.id === "string"
        ? entry.item.id
        : "";
  for (const entry of items) {
    if (typeof entry.item.id === "string") byId.set(entry.item.id, entry);
  }
  const placeNameOf = (id: string): string | undefined => {
    const found = byId.get(id);
    return found ? rawName(found) : undefined;
  };
  const placeTagOf = (entry: RecordedItem): string | undefined => {
    if (entry.item.type === "character" && typeof entry.item.at === "string") {
      return placeNameOf(entry.item.at);
    }
    if (entry.item.type === "thing" && isRecord(entry.item.stock)) {
      const first = Object.keys(entry.item.stock)[0];
      return !first
        ? undefined
        : first === PLAYER
          ? t("玩家", "player")
          : placeNameOf(first);
    }
    return undefined;
  };
  const sourceTagOf = (entry: RecordedItem): string | undefined => {
    const first = entry.from[0];
    if (!first) return undefined;
    const paraNum = paraNumByText.get(first);
    return paraNum !== undefined
      ? t(`第 ${paraNum} 段`, `paragraph ${paraNum}`)
      : t(
          `来源「${flatText(first).slice(0, 16)}」`,
          `from "${flatText(first).slice(0, 16)}"`,
        );
  };
  const formatTagged = (name: string, tags: readonly string[]): string =>
    tags.length === 0
      ? name
      : t(`${name}（${tags.join("，")}）`, `${name} (${tags.join(", ")})`);

  const labelMap = new Map<RecordedItem, string>();
  const nonRules = items.filter((e) => e.item.type !== "rule");
  for (const [name, group] of groupBy(nonRules, rawName)) {
    if (group.length === 1) {
      labelMap.set(group[0]!, name);
      continue;
    }
    const step1 = group.map((entry) => {
      const place = placeTagOf(entry);
      const src = sourceTagOf(entry);
      return { entry, place, src, tags: place ? [place] : src ? [src] : [] };
    });
    const by1 = groupBy(step1, (x) => formatTagged(name, x.tags));
    const step2 = step1.map((x) =>
      (by1.get(formatTagged(name, x.tags))?.length ?? 0) > 1 && x.place && x.src
        ? { ...x, tags: [x.place, x.src] }
        : x,
    );
    const by2 = groupBy(step2, (x) => formatTagged(name, x.tags));
    const ordinals = new Map<string, number>();
    for (const x of step2) {
      const key = formatTagged(name, x.tags);
      if ((by2.get(key)?.length ?? 0) <= 1) {
        labelMap.set(x.entry, key);
      } else {
        const ord = (ordinals.get(key) ?? 0) + 1;
        ordinals.set(key, ord);
        labelMap.set(x.entry, formatTagged(name, [...x.tags, `#${ord}`]));
      }
    }
  }

  const labelItem = (e: RecordedItem): string => labelMap.get(e) ?? rawName(e);
  const labelById = (id: string): string => {
    const found = byId.get(id);
    return found ? labelItem(found) : id;
  };
  const holderLabel = (holder: string): string =>
    holder === PLAYER ? t("玩家", "player") : labelById(holder);
  return { labelById, labelItem, holderLabel };
}

function groupBy<T>(
  list: readonly T[],
  keyOf: (item: T) => string,
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of list) {
    const k = keyOf(item);
    const group = map.get(k);
    if (group) group.push(item);
    else map.set(k, [item]);
  }
  return map;
}

function buildMissingSection(
  record: CreateRecord,
  inspection: RuleLockInspection | undefined,
  dropped: readonly DroppedItem[],
  unorganized: number,
  ideaModified: boolean,
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const lines: string[] = [];
  if (unorganized > 0) {
    lines.push(
      t(
        `  - 有 ${unorganized} 段还没整理进去。`,
        `  - ${unorganized} paragraph(s) have not been organized yet.`,
      ),
    );
  }
  if (ideaModified) {
    lines.push(
      t(
        "  - idea.md 在上次整理之后被修改过，需要重新整理。",
        "  - idea.md was edited since the last organize and needs to be re-organized.",
      ),
    );
  }
  const blocking = record.questions.filter((q) => q.blocking === true);
  if (blocking.length > 0) {
    for (const q of blocking) {
      lines.push(
        t(
          `  - 必答问题 #${q.number}：${flatText(q.question)}`,
          `  - Required question #${q.number}: ${flatText(q.question)}`,
        ),
      );
    }
  } else if (!record.start) {
    lines.push(
      t("  - 还没有确定开局起点。", "  - Starting point is not set yet."),
    );
  }
  for (const d of dropped) {
    const label = d.name ? flatText(d.name) : d.id;
    lines.push(
      t(
        `  - 没有收下「${label}」：${flatText(d.reason)}`,
        `  - Not accepted "${label}": ${flatText(d.reason)}`,
      ),
    );
  }
  if (blocking.length === 0 && record.start) {
    if (!inspection) {
      lines.push(
        t(
          "  - 这个世界还没生成好，需要重新整理后才能玩。",
          "  - The world has not been generated yet; re-organize first to play.",
        ),
      );
    } else {
      const countOf = (st: string) =>
        inspection.sentences.filter((s) => s.status === st).length;
      const nUntr = countOf("untranslated");
      const nPend = countOf("pending");
      const nMiss = countOf("missing");
      if (nUntr > 0)
        lines.push(
          t(
            `  - 还有 ${nUntr} 条规则或效果尚未翻译。`,
            `  - ${nUntr} rule(s)/effect(s) are not translated yet.`,
          ),
        );
      if (nPend > 0)
        lines.push(
          t(
            `  - 还有 ${nPend} 条规则或效果待确认。`,
            `  - ${nPend} rule(s)/effect(s) are waiting for confirmation.`,
          ),
        );
      if (nMiss > 0)
        lines.push(
          t(
            `  - 有 ${nMiss} 句规则或效果没看懂，需要把文档写明白再整理。`,
            `  - ${nMiss} rule(s)/effect(s) could not be understood; clarify them in idea.md and re-organize.`,
          ),
        );
    }
  }
  if (lines.length === 0) {
    lines.push(
      t(
        "  - 已具备游玩条件，没有必须补充的内容。",
        "  - Ready to play; nothing required is missing.",
      ),
    );
  }
  return lines;
}

function buildWorldSection(
  record: CreateRecord,
  labeler: ItemLabeler,
  formatQuote: (from: readonly string[]) => string,
  pluginTypes: readonly TypeItem[],
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const startQuote = record.start ? formatQuote(record.start.from) : "";
  const lines: string[] = [
    record.start
      ? t(
          `  起点：${labeler.labelById(record.start.item)}（${startQuote}）`,
          `  Start: ${labeler.labelById(record.start.item)} (${startQuote})`,
        )
      : t("  起点：未定", "  Start: not set yet"),
  ];

  const grouped = groupBy(record.items, (e) => {
    if (e.item.secret === true) return "secret";
    const type = String(e.item.type);
    return type === "place" ||
      type === "character" ||
      type === "note" ||
      type === "state" ||
      type === "thing" ||
      type === "rule"
      ? type
      : "goal";
  });
  const bucket = (k: string) => grouped.get(k) ?? [];

  const descOf = (e: RecordedItem) =>
    typeof e.item.text === "string" && e.item.text.trim()
      ? ` — ${flatText(e.item.text)}`
      : "";
  const pushGroup = (
    zh: string,
    en: string,
    entries: readonly RecordedItem[],
    fmt: (e: RecordedItem) => string,
  ) => {
    if (entries.length === 0) return;
    lines.push(t(`  ${zh}`, `  ${en}`));
    for (const e of entries) {
      lines.push(`    - ${fmt(e)} | ${formatQuote(e.from)}`);
    }
  };
  const prose = (e: RecordedItem, tag = "") =>
    `${labeler.labelItem(e)}${tag}${descOf(e)}`;

  const resolvePluginType = (rawType: string): TypeItem | undefined => {
    const found = findType(pluginTypes, rawType, record.world.id);
    return found.ok ? found.type : undefined;
  };
  const playableCount = record.items.filter(
    (e) => e.item.type === "character" && e.item.playable === true,
  ).length;
  const playableTag =
    playableCount === 1
      ? t("主角", "main character")
      : t("可选主角", "playable character");

  pushGroup("地点：", "Places:", bucket("place"), (e) => prose(e));
  pushGroup("人物：", "Characters:", bucket("character"), (e) => {
    const tags: string[] = [];
    if (typeof e.item.at === "string" && e.item.at.trim()) {
      const atName = labeler.labelById(e.item.at.trim());
      tags.push(t(`在 ${atName}`, `at ${atName}`));
    }
    if (e.item.playable === true) tags.push(playableTag);
    return prose(e, tags.length > 0 ? ` [${tags.join(t("，", ", "))}]` : "");
  });
  pushGroup("资料：", "Notes:", bucket("note"), (e) => prose(e));
  pushGroup("会变的东西：", "States:", bucket("state"), (e) =>
    formatStateSummary(e, labeler, lang),
  );
  pushGroup("开局物品：", "Starting things:", bucket("thing"), (e) =>
    formatThingSummary(e, labeler, lang),
  );
  pushGroup("玩家要做什么：", "Player goals & tables:", bucket("goal"), (e) =>
    formatTableItemSummary(e, labeler, resolvePluginType, lang, true),
  );
  pushGroup("秘密：", "Secrets:", bucket("secret"), (e) =>
    formatSecretSummary(e, labeler, resolvePluginType, lang),
  );
  pushGroup("规则句子：", "Rules:", bucket("rule"), (e) =>
    typeof e.item.text === "string" ? flatText(e.item.text) : "",
  );
  return lines;
}

function formatStateSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  lang: PlainLanguage,
): string {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const it = entry.item;
  const parts: string[] = [];
  if (it.value !== undefined && it.value !== null) {
    parts.push(
      t(
        `开局：${plainVal(it.value, lang)}`,
        `starts: ${plainVal(it.value, lang)}`,
      ),
    );
  }
  if (typeof it.min === "number" || typeof it.max === "number") {
    const range = `${typeof it.min === "number" ? it.min : ""}..${typeof it.max === "number" ? it.max : ""}`;
    parts.push(t(`范围 ${range}`, `range ${range}`));
  }
  if (Array.isArray(it.options) && it.options.length > 0) {
    const opts = it.options.map((v) => plainVal(v, lang)).join(t("、", ", "));
    parts.push(t(`可选 ${opts}`, `options: ${opts}`));
  }
  if (it.each === "character") parts.push(t("每人各一份", "per character"));
  if (it.by === "owner")
    parts.push(t("只有规则能改", "only rules can change it"));
  if (typeof it.rule === "string" && it.rule.trim())
    parts.push(flatText(it.rule));
  return parts.length > 0
    ? `${labeler.labelItem(entry)}${t(`（${parts.join("，")}）`, ` (${parts.join("; ")})`)}`
    : labeler.labelItem(entry);
}

function formatThingSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  lang: PlainLanguage,
): string {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const it = entry.item;
  const stockParts = isRecord(it.stock)
    ? Object.entries(it.stock).map(([holder, count]) =>
        t(
          `${labeler.holderLabel(holder)} ×${String(count)}`,
          `${labeler.holderLabel(holder)} x${String(count)}`,
        ),
      )
    : [];
  const stockText =
    stockParts.length > 0
      ? stockParts.join(t("，", ", "))
      : t("开局无人持有", "unheld at start");
  const lockText =
    it.by === "owner"
      ? t("，只有规则能让它换手", ", only rules can transfer it")
      : "";
  const desc =
    typeof it.text === "string" && it.text.trim()
      ? ` — ${flatText(it.text)}`
      : "";
  return t(
    `${labeler.labelItem(entry)}（${stockText}${lockText}）${desc}`,
    `${labeler.labelItem(entry)} (${stockText}${lockText})${desc}`,
  );
}

function joinDetails(parts: readonly string[], lang: PlainLanguage): string {
  let out = "";
  for (const part of parts) {
    if (!part) continue;
    if (!out) {
      out = part;
    } else if (/[。！？.!?]$/.test(out)) {
      out += lang === "zh" ? part : ` ${part}`;
    } else {
      out += say(lang, "；", "; ") + part;
    }
  }
  return out;
}

function formatTableItemSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  resolvePluginType: (rawType: string) => TypeItem | undefined,
  lang: PlainLanguage,
  includeTypePrefix = false,
): string {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const it = entry.item;
  const rawType = typeof it.type === "string" ? it.type.trim() : "";
  const typeItem = resolvePluginType(rawType);
  const ignore = new Set([
    "type",
    "id",
    "name",
    "text",
    "secret",
    "about",
    "keys",
  ]);
  const descParts: string[] = [];
  const eventParts: string[] = [];
  const effectParts: string[] = [];
  const otherParts: string[] = [];
  if (typeof it.text === "string" && it.text.trim())
    descParts.push(flatText(it.text));
  for (const [k, v] of Object.entries(it)) {
    if (ignore.has(k)) continue;
    const spec = typeItem?.fields[k];
    if (spec?.means === "event") {
      if (Array.isArray(v)) {
        eventParts.push(
          t(
            `依次要发生：${v.map((x) => plainVal(x, lang)).join(" → ")}`,
            `In order: ${v.map((x) => plainVal(x, lang)).join(" -> ")}`,
          ),
        );
      } else {
        eventParts.push(
          t(
            `要发生：${plainVal(v, lang)}`,
            `Must happen: ${plainVal(v, lang)}`,
          ),
        );
      }
    } else if (spec?.means === "effect") {
      effectParts.push(
        t(`做到以后：${plainVal(v, lang)}`, `Once done: ${plainVal(v, lang)}`),
      );
    } else {
      otherParts.push(
        Array.isArray(v)
          ? `${k}${t("：", ": ")}${v.map((x) => plainVal(x, lang)).join(t(" → ", " -> "))}`
          : `${k}${t("：", ": ")}${plainVal(v, lang)}`,
      );
    }
  }
  const details = [...descParts, ...eventParts, ...effectParts, ...otherParts];
  const prefix =
    includeTypePrefix && typeItem
      ? `${flatText(typeItem.name)}${t("：", ": ")}`
      : "";
  const title = `${prefix}${labeler.labelItem(entry)}`;
  return details.length > 0
    ? `${title} — ${joinDetails(details, lang)}`
    : title;
}

function formatSecretSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  resolvePluginType: (rawType: string) => TypeItem | undefined,
  lang: PlainLanguage,
): string {
  const type = typeof entry.item.type === "string" ? entry.item.type : "note";
  const kindZh: Record<string, string> = {
    note: "资料",
    character: "人物",
    place: "地点",
    thing: "物品",
    state: "状态",
    rule: "规则",
  };
  const typeItem = resolvePluginType(type);
  const typeLabel = typeItem
    ? flatText(typeItem.name)
    : lang === "zh"
      ? (kindZh[type] ?? type)
      : type;
  const label = `[${typeLabel}] `;
  if (type === "rule") {
    return `${label}${typeof entry.item.text === "string" ? flatText(entry.item.text) : ""}`;
  }
  if (type === "thing")
    return `${label}${formatThingSummary(entry, labeler, lang)}`;
  if (type === "state")
    return `${label}${formatStateSummary(entry, labeler, lang)}`;
  if (type !== "note" && type !== "character" && type !== "place") {
    return `${label}${formatTableItemSummary(entry, labeler, resolvePluginType, lang)}`;
  }
  const desc =
    typeof entry.item.text === "string" && entry.item.text.trim()
      ? ` — ${flatText(entry.item.text)}`
      : "";
  return `${label}${labeler.labelItem(entry)}${desc}`;
}

function buildQuestionsAndSuggestions(
  record: CreateRecord,
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const lines: string[] = [];
  const sortedQ = [...record.questions].sort(
    (a, b) =>
      Number(Boolean(b.blocking)) - Number(Boolean(a.blocking)) ||
      a.number - b.number,
  );
  if (sortedQ.length > 0) {
    lines.push(t("  问题：", "  Questions:"));
    for (const q of sortedQ) {
      const req = q.blocking ? t(" [必答]", " [required]") : "";
      lines.push(`    #${q.number}${req} ${flatText(q.question)}`);
      lines.push(
        t(`      原因：${flatText(q.why)}`, `      Why: ${flatText(q.why)}`),
      );
      lines.push(
        t(
          `      建议：${flatText(q.suggest)}`,
          `      Suggested: ${flatText(q.suggest)}`,
        ),
      );
    }
  }
  if (record.suggestions.length > 0) {
    lines.push(t("  补充：", "  Suggestions:"));
    for (const s of record.suggestions) {
      lines.push(`    #${s.number} ${flatText(s.title)}`);
      lines.push(
        t(
          `      内容：${flatText(s.text)}`,
          `      Addition: ${flatText(s.text)}`,
        ),
      );
      lines.push(
        t(`      原因：${flatText(s.why)}`, `      Why: ${flatText(s.why)}`),
      );
    }
  }
  return lines.length > 0
    ? lines
    : [t("  （无待处理的问题或补充）", "  (no open questions or suggestions)")];
}

function buildRulesSection(
  record: CreateRecord,
  inspection: RuleLockInspection | undefined,
  lang: PlainLanguage,
): string[] {
  const hasBlocking = record.questions.some((q) => q.blocking === true);
  if (hasBlocking || !record.start) {
    return [
      say(
        lang,
        "  （先答完必答问题把世界整理出来，再翻译规则与效果）",
        "  (answer required questions first; rules and effects are translated once the world is ready)",
      ),
    ];
  }
  if (!inspection) {
    return [say(lang, "  （尚无规则或效果）", "  (no rules or effects)")];
  }
  return formatRuleListing(inspection, lang)
    .split("\n")
    .map((line) => `  ${line}`);
}

function buildNextSteps(
  record: CreateRecord,
  inspection: RuleLockInspection | undefined,
  commands: CreateListingOptions["commands"],
  packageChanged: boolean,
  ideaModified: boolean,
  unorganized: number,
  lang: PlainLanguage,
): string[] {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const lines: string[] = [];
  const dir = quoteShellArg(commands?.dir ?? "<dir>");
  const withFlags = (commands?.withDirs ?? [])
    .map((d) => ` --with ${quoteShellArg(d)}`)
    .join("");
  const unknownModel = commands?.modelSlot === undefined;
  const modelFlag = ` --model ${unknownModel ? t("<模型>", "<model>") : quoteShellArg(commands!.modelSlot!)}`;
  const createCmd = `covel create ${dir}${withFlags}${modelFlag}`;
  const hasBlocking = record.questions.some((q) => q.blocking === true);
  let usedModelFlag = false;

  if (
    ideaModified ||
    unorganized > 0 ||
    (!hasBlocking && record.start && !inspection)
  ) {
    usedModelFlag = true;
    lines.push(t(`  继续整理：${createCmd}`, `  Organize now: ${createCmd}`));
  } else if (record.questions.length > 0 || record.suggestions.length > 0) {
    usedModelFlag = true;
    const flags: string[] = [];
    const firstQ = record.questions[0];
    if (firstQ) flags.push("--defaults");
    const keepNums = record.suggestions
      .filter((_, i) => i % 2 === 0)
      .map((s) => s.number);
    const dropNums = record.suggestions
      .filter((_, i) => i % 2 === 1)
      .map((s) => s.number);
    if (keepNums.length > 0) flags.push(`--keep ${keepNums.join(",")}`);
    if (dropNums.length > 0) flags.push(`--drop ${dropNums.join(",")}`);
    lines.push(
      t(
        `  处理问题或补充并继续整理：${createCmd} ${flags.join(" ")}`,
        `  Apply choices and re-organize: ${createCmd} ${flags.join(" ")}`,
      ),
    );
    if (firstQ) {
      lines.push(
        t(
          `  想自己答：加上 --answer "${firstQ.number}=你的回答"`,
          `  To answer yourself: add --answer "${firstQ.number}=your answer"`,
        ),
      );
    }
    lines.push(
      t(
        "  编号用逗号隔开，这几样可以写在同一行，--answer 可以写多次；在终端里直接运行会逐条问你。",
        "  Separate numbers with commas; these options can be combined on one line, and --answer can be passed multiple times. Running directly in a terminal asks you one by one.",
      ),
    );
  }

  if (
    !hasBlocking &&
    record.start &&
    inspection &&
    unorganized === 0 &&
    !ideaModified
  ) {
    const hasPending = inspection.sentences.some((s) => s.status === "pending");
    const hasUntranslated = inspection.sentences.some(
      (s) => s.status === "untranslated",
    );
    const hasMissing = inspection.sentences.some((s) => s.status === "missing");
    if (hasPending) {
      lines.push(
        t(
          `  确认规则与效果：covel rules ${dir}${withFlags} --confirm all`,
          `  Confirm rules and effects: covel rules ${dir}${withFlags} --confirm all`,
        ),
      );
      lines.push(
        t(
          "  如果某条译得不对，请把 idea.md 里那句话写得更明白（写出名字，不用“他”），再整理一次。",
          '  If a translation looks wrong, clarify that sentence in idea.md (use exact names instead of pronouns like "he/she") and re-organize.',
        ),
      );
    } else if (hasUntranslated) {
      usedModelFlag = true;
      lines.push(
        t(
          `  翻译规则与效果：covel rules ${dir}${withFlags}${modelFlag}`,
          `  Translate rules and effects: covel rules ${dir}${withFlags}${modelFlag}`,
        ),
      );
    }
    if (hasMissing) {
      usedModelFlag = true;
      lines.push(
        t(
          `  有句子没看懂，请改写 idea.md 中对应的句子后再整理：${createCmd}`,
          `  Some sentences could not be understood; clarify them in idea.md and re-organize: ${createCmd}`,
        ),
      );
    } else if (
      !hasPending &&
      !hasUntranslated &&
      record.questions.length === 0 &&
      record.suggestions.length === 0
    ) {
      lines.push(
        t(
          `  开始试玩：covel play ${dir}${withFlags}`,
          `  Play now: covel play ${dir}${withFlags}`,
        ),
      );
    }
  }

  if (unknownModel && usedModelFlag) {
    lines.push(
      t(
        "  其中 <模型> 填你在 llm.toml 里起的名字。",
        "  Replace <model> with a slot name from your llm.toml.",
      ),
    );
  }

  if (packageChanged) {
    lines.push(
      t(
        "  提示：这个世界改过了。以前没玩完的存档还想接着玩，就先把旧目录复制一份；新的要从头开一局。",
        "  Note: This world changed. To finish an older save, copy the old folder first; start a new game for the updated world.",
      ),
    );
  }
  return lines.length > 0
    ? lines
    : [
        t(
          `  再次查看：covel create ${dir}${withFlags}`,
          `  Review again: covel create ${dir}${withFlags}`,
        ),
      ];
}

function plainVal(value: Json, lang: PlainLanguage): string {
  if (value === null) return say(lang, "空", "empty");
  if (typeof value === "boolean")
    return say(lang, value ? "成立" : "不成立", value ? "yes" : "no");
  if (typeof value === "string") return flatText(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => plainVal(v, lang)).join(say(lang, "、", ", "))}]`;
  }
  return `{${Object.entries(value)
    .map(([k, v]) => `${k}: ${plainVal(v, lang)}`)
    .join(say(lang, "，", ", "))}}`;
}
