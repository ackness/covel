/**
 * Author-facing plain-language checklist for `covel create` (Chinese and
 * English, zero raw YAML). Reuses `formatRuleListing` for section 5 so rule
 * and effect translations share the exact same wording and numbering as
 * `covel rules`.
 */
import {
  flatText,
  formatRuleListing,
  pickPlainLanguage,
  type PlainLanguage,
  type RuleLockInspection,
} from "../rules/index.js";
import { PLAYER, type Json } from "../types.js";
import { isRecord } from "../values.js";
import { splitIdea } from "./split.js";
import type { CreateRecord, DroppedItem, RecordedItem } from "./types.js";

export interface CreateListingOptions {
  readonly idea: string;
  readonly record: CreateRecord;
  /** Rule/effect inspection when the package is on disk or derived. */
  readonly ruleInspection?: RuleLockInspection;
  /** Broken items dropped after 3 done retries, if any. */
  readonly dropped?: readonly DroppedItem[];
  /** True when the generated package changed in this run (shows save warning). */
  readonly packageChanged?: boolean;
  /** True when `idea.md` has been edited since `record.ideaHash`. */
  readonly ideaModified?: boolean;
  /** Command prefix details for section 6 next-step hints. */
  readonly commands?: {
    readonly dir: string;
    readonly withDirs?: readonly string[];
    readonly modelSlot?: string;
  };
}

function quoteShellArg(arg: string): string {
  return /^[\w./:@%+=,-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

/** Renders the complete 6-part author checklist in the author's language. */
export function formatCreateListing(options: CreateListingOptions): string {
  const { idea, record, ruleInspection, dropped = [] } = options;
  const lang = pickPlainLanguage(record.world.language, idea);
  const zh = lang === "zh";
  const paragraphs = splitIdea(idea);

  const paraNumByText = new Map<string, number>();
  for (const p of paragraphs) {
    if (!paraNumByText.has(p.text)) paraNumByText.set(p.text, p.index);
  }

  const labeler = createItemLabeler(record.items, paraNumByText, lang);
  const formatQuote = (from: readonly string[]): string => {
    const parts = from.map((q) => {
      const n = paraNumByText.get(q);
      const snippet = flatText(q);
      return n !== undefined ? `[${n}] ${snippet}` : snippet;
    });
    return zh ? `原话：${parts.join("；")}` : `Source: ${parts.join("; ")}`;
  };

  const sections: string[] = [];

  // 1. What is still needed to play
  const missingLines = buildMissingSection(
    record,
    ruleInspection,
    dropped,
    options.ideaModified === true,
    zh,
  );
  sections.push(
    [
      zh ? "1. 还差什么才能玩" : "1. What is still needed to play",
      ...missingLines,
    ].join("\n"),
  );

  // 2. World overview (every item followed by its original quote)
  const worldLines = buildWorldSection(record, labeler, formatQuote, lang);
  sections.push(
    [
      zh
        ? `2. 世界内容（${flatText(record.world.name)}）`
        : `2. World contents (${flatText(record.world.name)})`,
      ...worldLines,
    ].join("\n"),
  );

  // 3. Unused paragraphs
  const usedQuotes = new Set<string>();
  for (const entry of record.items) {
    for (const q of entry.from) usedQuotes.add(q);
  }
  if (record.start) {
    for (const q of record.start.from) usedQuotes.add(q);
  }
  const unused = paragraphs.filter(
    (p) => !p.heading && !usedQuotes.has(p.text),
  );
  const unusedLines =
    unused.length === 0
      ? [zh ? "  （无）" : "  (none)"]
      : unused.map((p) => `  [${p.index}] ${flatText(p.text)}`);
  sections.push(
    [zh ? "3. 没用到的段落" : "3. Unused paragraphs", ...unusedLines].join(
      "\n",
    ),
  );

  // 4. Open questions and suggestions
  const qsLines = buildQuestionsAndSuggestions(record, zh);
  sections.push(
    [zh ? "4. 问题与补充" : "4. Questions & suggestions", ...qsLines].join(
      "\n",
    ),
  );

  // 5. Translated rules and effects (exact same listing & numbering as covel rules)
  const ruleSectionLines = buildRulesSection(record, ruleInspection, lang);
  sections.push(
    [
      zh ? "5. 规则与效果译文" : "5. Translated rules & effects",
      ...ruleSectionLines,
    ].join("\n"),
  );

  // 6. Next step commands (+ save warning when package changed)
  const nextLines = buildNextSteps(
    record,
    ruleInspection,
    options.commands,
    options.packageChanged === true,
    options.ideaModified === true,
    zh,
  );
  sections.push([zh ? "6. 下一步" : "6. Next steps", ...nextLines].join("\n"));

  return sections.join("\n\n");
}

interface ItemLabeler {
  readonly labelById: (id: string) => string;
  readonly labelItem: (entry: RecordedItem) => string;
  readonly holderLabel: (holder: string) => string;
}

/** Disambiguates same-name items using their place (`at`) or source paragraph rather than raw IDs. */
function createItemLabeler(
  items: readonly RecordedItem[],
  paraNumByText: ReadonlyMap<string, number>,
  lang: PlainLanguage,
): ItemLabeler {
  const zh = lang === "zh";
  const byId = new Map<string, RecordedItem>();
  const nameCounts = new Map<string, number>();

  const rawName = (entry: RecordedItem): string => {
    const n = entry.item.name;
    if (typeof n === "string" && n.trim()) return flatText(n);
    const id = entry.item.id;
    return typeof id === "string" ? id : "";
  };

  for (const entry of items) {
    if (typeof entry.item.id === "string") {
      byId.set(entry.item.id, entry);
    }
    if (entry.item.type === "rule") continue;
    const name = rawName(entry);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  const placeNameOf = (placeId: string): string | undefined => {
    const place = byId.get(placeId);
    return place ? rawName(place) : undefined;
  };

  const labelItem = (entry: RecordedItem): string => {
    const name = rawName(entry);
    if ((nameCounts.get(name) ?? 0) <= 1) return name;

    // Prefer place name for characters or things held at a place/character.
    let tag: string | undefined;
    if (entry.item.type === "character" && typeof entry.item.at === "string") {
      tag = placeNameOf(entry.item.at);
    } else if (entry.item.type === "thing" && isRecord(entry.item.stock)) {
      const holders = Object.keys(entry.item.stock);
      if (holders.length > 0) {
        const first = holders[0]!;
        tag = first === PLAYER ? (zh ? "玩家" : "player") : placeNameOf(first);
      }
    }
    if (!tag) {
      const firstQuote = entry.from[0];
      const paraNum = firstQuote ? paraNumByText.get(firstQuote) : undefined;
      if (paraNum !== undefined) {
        tag = zh ? `第 ${paraNum} 段` : `paragraph ${paraNum}`;
      } else if (firstQuote) {
        const snippet = flatText(firstQuote).slice(0, 16);
        tag = zh ? `来源「${snippet}」` : `from "${snippet}"`;
      }
    }
    if (!tag) return name;
    return zh ? `${name}（${tag}）` : `${name} (${tag})`;
  };

  const labelById = (id: string): string => {
    const found = byId.get(id);
    return found ? labelItem(found) : id;
  };

  const holderLabel = (holder: string): string => {
    if (holder === PLAYER) return zh ? "玩家" : "player";
    return labelById(holder);
  };

  return { labelById, labelItem, holderLabel };
}

function buildMissingSection(
  record: CreateRecord,
  inspection: RuleLockInspection | undefined,
  dropped: readonly DroppedItem[],
  ideaModified: boolean,
  zh: boolean,
): string[] {
  const lines: string[] = [];
  const blocking = record.questions.filter((q) => q.blocking === true);
  if (blocking.length > 0) {
    for (const q of blocking) {
      lines.push(
        zh
          ? `  - 必答问题 #${q.number}：${flatText(q.question)}`
          : `  - Required question #${q.number}: ${flatText(q.question)}`,
      );
    }
  } else if (!record.start) {
    lines.push(
      zh ? "  - 还没有确定开局起点。" : "  - Starting point is not set yet.",
    );
  }
  if (dropped.length > 0) {
    for (const d of dropped) {
      const label = d.name ? flatText(d.name) : d.id;
      lines.push(
        zh
          ? `  - 已跳过有问题的条目「${label}」：${flatText(d.reason)}`
          : `  - Skipped broken item "${label}": ${flatText(d.reason)}`,
      );
    }
  }
  if (ideaModified) {
    lines.push(
      zh
        ? "  - idea.md 在上次整理之后被修改过，需要重新整理。"
        : "  - idea.md was edited since the last organize and needs to be re-organized.",
    );
  }
  if (inspection && blocking.length === 0) {
    const untranslated = inspection.sentences.filter(
      (s) => s.status === "untranslated",
    ).length;
    const pending = inspection.sentences.filter(
      (s) => s.status === "pending",
    ).length;
    const missing = inspection.sentences.filter(
      (s) => s.status === "missing",
    ).length;
    if (untranslated > 0) {
      lines.push(
        zh
          ? `  - 还有 ${untranslated} 条规则或效果尚未翻译。`
          : `  - ${untranslated} rule(s)/effect(s) are not translated yet.`,
      );
    }
    if (pending > 0) {
      lines.push(
        zh
          ? `  - 还有 ${pending} 条规则或效果待确认。`
          : `  - ${pending} rule(s)/effect(s) are waiting for confirmation.`,
      );
    }
    if (missing > 0) {
      lines.push(
        zh
          ? `  - 有 ${missing} 条规则或效果缺东西未能译成。`
          : `  - ${missing} rule(s)/effect(s) could not be translated (missing details).`,
      );
    }
  }
  if (lines.length === 0) {
    lines.push(
      zh
        ? "  - 已具备游玩条件，没有必须补充的内容。"
        : "  - Ready to play; nothing required is missing.",
    );
  }
  return lines;
}

function buildWorldSection(
  record: CreateRecord,
  labeler: ItemLabeler,
  formatQuote: (from: readonly string[]) => string,
  lang: PlainLanguage,
): string[] {
  const zh = lang === "zh";
  const lines: string[] = [];

  if (record.start) {
    lines.push(
      zh
        ? `  起点：${labeler.labelById(record.start.item)}（${formatQuote(record.start.from)}）`
        : `  Start: ${labeler.labelById(record.start.item)} (${formatQuote(record.start.from)})`,
    );
  } else {
    lines.push(zh ? "  起点：未定" : "  Start: not set yet");
  }

  const publicItems = record.items.filter((e) => e.item.secret !== true);
  const secretItems = record.items.filter((e) => e.item.secret === true);

  const places = publicItems.filter((e) => e.item.type === "place");
  const chars = publicItems.filter((e) => e.item.type === "character");
  const notes = publicItems.filter((e) => e.item.type === "note");
  const states = publicItems.filter((e) => e.item.type === "state");
  const things = publicItems.filter((e) => e.item.type === "thing");
  const rules = publicItems.filter((e) => e.item.type === "rule");
  const goals = publicItems.filter(
    (e) =>
      typeof e.item.type === "string" &&
      !["place", "character", "note", "state", "thing", "rule"].includes(
        e.item.type,
      ),
  );

  if (places.length > 0) {
    lines.push(zh ? "  地点：" : "  Places:");
    for (const entry of places) {
      const desc =
        typeof entry.item.text === "string" && entry.item.text.trim()
          ? ` — ${flatText(entry.item.text)}`
          : "";
      lines.push(
        `    - ${labeler.labelItem(entry)}${desc} | ${formatQuote(entry.from)}`,
      );
    }
  }

  if (chars.length > 0) {
    lines.push(zh ? "  人物：" : "  Characters:");
    for (const entry of chars) {
      const tags: string[] = [];
      if (typeof entry.item.at === "string" && entry.item.at.trim()) {
        const atName = labeler.labelById(entry.item.at.trim());
        tags.push(zh ? `在 ${atName}` : `at ${atName}`);
      }
      if (entry.item.playable === true) {
        tags.push(zh ? "可选主角" : "playable");
      }
      const tagText =
        tags.length > 0 ? ` [${tags.join(zh ? "，" : ", ")}]` : "";
      const desc =
        typeof entry.item.text === "string" && entry.item.text.trim()
          ? ` — ${flatText(entry.item.text)}`
          : "";
      lines.push(
        `    - ${labeler.labelItem(entry)}${tagText}${desc} | ${formatQuote(entry.from)}`,
      );
    }
  }

  if (notes.length > 0) {
    lines.push(zh ? "  资料：" : "  Notes:");
    for (const entry of notes) {
      const desc =
        typeof entry.item.text === "string" && entry.item.text.trim()
          ? ` — ${flatText(entry.item.text)}`
          : "";
      lines.push(
        `    - ${labeler.labelItem(entry)}${desc} | ${formatQuote(entry.from)}`,
      );
    }
  }

  if (states.length > 0) {
    lines.push(zh ? "  会变的东西：" : "  States:");
    for (const entry of states) {
      lines.push(
        `    - ${formatStateSummary(entry, labeler, lang)} | ${formatQuote(entry.from)}`,
      );
    }
  }

  if (things.length > 0) {
    lines.push(zh ? "  开局物品：" : "  Starting things:");
    for (const entry of things) {
      lines.push(
        `    - ${formatThingSummary(entry, labeler, lang)} | ${formatQuote(entry.from)}`,
      );
    }
  }

  if (goals.length > 0) {
    lines.push(zh ? "  玩家要做什么：" : "  Player goals & tables:");
    for (const entry of goals) {
      lines.push(
        `    - ${formatTableItemSummary(entry, labeler, lang)} | ${formatQuote(entry.from)}`,
      );
    }
  }

  if (secretItems.length > 0) {
    lines.push(zh ? "  秘密：" : "  Secrets:");
    for (const entry of secretItems) {
      lines.push(
        `    - ${formatSecretSummary(entry, labeler, lang)} | ${formatQuote(entry.from)}`,
      );
    }
  }

  if (rules.length > 0) {
    lines.push(zh ? "  规则句子：" : "  Rules:");
    for (const entry of rules) {
      const sentence =
        typeof entry.item.text === "string" ? flatText(entry.item.text) : "";
      lines.push(`    - ${sentence} | ${formatQuote(entry.from)}`);
    }
  }

  return lines;
}

function formatStateSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const it = entry.item;
  const parts: string[] = [];
  if (it.value !== undefined && it.value !== null) {
    parts.push(
      zh
        ? `初始 ${plainVal(it.value, lang)}`
        : `starts at ${plainVal(it.value, lang)}`,
    );
  }
  if (typeof it.min === "number" || typeof it.max === "number") {
    const lo = typeof it.min === "number" ? String(it.min) : "";
    const hi = typeof it.max === "number" ? String(it.max) : "";
    parts.push(zh ? `范围 ${lo}..${hi}` : `range ${lo}..${hi}`);
  }
  if (Array.isArray(it.options) && it.options.length > 0) {
    const opts = it.options
      .map((v) => plainVal(v, lang))
      .join(zh ? "、" : ", ");
    parts.push(zh ? `可选 ${opts}` : `options: ${opts}`);
  }
  if (it.each === "character") {
    parts.push(zh ? "每人各一份" : "per character");
  }
  if (it.by === "owner") {
    parts.push(zh ? "锁住" : "locked");
  }
  if (typeof it.rule === "string" && it.rule.trim()) {
    parts.push(flatText(it.rule));
  }
  const detail = parts.length > 0 ? `（${parts.join(zh ? "，" : "; ")}）` : "";
  return `${labeler.labelItem(entry)}${detail}`;
}

function formatThingSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const it = entry.item;
  const stockParts: string[] = [];
  if (isRecord(it.stock)) {
    for (const [holder, count] of Object.entries(it.stock)) {
      stockParts.push(
        zh
          ? `${labeler.holderLabel(holder)} ×${String(count)}`
          : `${labeler.holderLabel(holder)} x${String(count)}`,
      );
    }
  }
  const stockText =
    stockParts.length > 0
      ? stockParts.join(zh ? "，" : ", ")
      : zh
        ? "开局无人持有"
        : "unheld at start";
  const lockText = it.by === "owner" ? (zh ? "，锁住" : ", locked") : "";
  const desc =
    typeof it.text === "string" && it.text.trim()
      ? ` — ${flatText(it.text)}`
      : "";
  return zh
    ? `${labeler.labelItem(entry)}（${stockText}${lockText}）${desc}`
    : `${labeler.labelItem(entry)} (${stockText}${lockText})${desc}`;
}

function formatTableItemSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const it = entry.item;
  const ignore = new Set([
    "type",
    "id",
    "name",
    "text",
    "secret",
    "about",
    "keys",
  ]);
  const details: string[] = [];
  if (typeof it.text === "string" && it.text.trim()) {
    details.push(flatText(it.text));
  }
  for (const [k, v] of Object.entries(it)) {
    if (ignore.has(k)) continue;
    if (Array.isArray(v)) {
      const joined = v.map((x) => plainVal(x, lang)).join(zh ? " → " : " -> ");
      details.push(`${k}: ${joined}`);
    } else {
      details.push(`${k}: ${plainVal(v, lang)}`);
    }
  }
  const extra =
    details.length > 0 ? ` — ${details.join(zh ? "；" : "; ")}` : "";
  return `${labeler.labelItem(entry)}${extra}`;
}

function formatSecretSummary(
  entry: RecordedItem,
  labeler: ItemLabeler,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const type = typeof entry.item.type === "string" ? entry.item.type : "note";
  const kindLabel = secretKindLabel(type, zh);
  if (type === "rule") {
    const sentence =
      typeof entry.item.text === "string" ? flatText(entry.item.text) : "";
    return `[${kindLabel}] ${sentence}`;
  }
  if (type === "thing") {
    return `[${kindLabel}] ${formatThingSummary(entry, labeler, lang)}`;
  }
  if (type === "state") {
    return `[${kindLabel}] ${formatStateSummary(entry, labeler, lang)}`;
  }
  if (type !== "note" && type !== "character" && type !== "place") {
    return `[${kindLabel}] ${formatTableItemSummary(entry, labeler, lang)}`;
  }
  const desc =
    typeof entry.item.text === "string" && entry.item.text.trim()
      ? ` — ${flatText(entry.item.text)}`
      : "";
  return `[${kindLabel}] ${labeler.labelItem(entry)}${desc}`;
}

function secretKindLabel(type: string, zh: boolean): string {
  if (!zh) return type;
  switch (type) {
    case "note":
      return "资料";
    case "character":
      return "人物";
    case "place":
      return "地点";
    case "thing":
      return "物品";
    case "state":
      return "状态";
    case "rule":
      return "规则";
    default:
      return type;
  }
}

function buildQuestionsAndSuggestions(
  record: CreateRecord,
  zh: boolean,
): string[] {
  const lines: string[] = [];
  const sortedQuestions = [...record.questions].sort(
    (a, b) =>
      Number(Boolean(b.blocking)) - Number(Boolean(a.blocking)) ||
      a.number - b.number,
  );
  if (sortedQuestions.length > 0) {
    lines.push(zh ? "  问题：" : "  Questions:");
    for (const q of sortedQuestions) {
      const req = q.blocking ? (zh ? " [必答]" : " [required]") : "";
      lines.push(`    #${q.number}${req} ${flatText(q.question)}`);
      lines.push(
        zh ? `      原因：${flatText(q.why)}` : `      Why: ${flatText(q.why)}`,
      );
      lines.push(
        zh
          ? `      建议：${flatText(q.suggest)}`
          : `      Suggested: ${flatText(q.suggest)}`,
      );
    }
  }
  if (record.suggestions.length > 0) {
    lines.push(zh ? "  补充：" : "  Suggestions:");
    for (const s of record.suggestions) {
      lines.push(`    #${s.number} ${flatText(s.title)}`);
      lines.push(
        zh
          ? `      内容：${flatText(s.text)}`
          : `      Addition: ${flatText(s.text)}`,
      );
      lines.push(
        zh ? `      原因：${flatText(s.why)}` : `      Why: ${flatText(s.why)}`,
      );
    }
  }
  if (lines.length === 0) {
    lines.push(
      zh
        ? "  （无待处理的问题或补充）"
        : "  (no open questions or suggestions)",
    );
  }
  return lines;
}

function buildRulesSection(
  record: CreateRecord,
  inspection: RuleLockInspection | undefined,
  lang: PlainLanguage,
): string[] {
  const zh = lang === "zh";
  const hasBlocking = record.questions.some((q) => q.blocking === true);
  if (hasBlocking || !record.start) {
    return [
      zh
        ? "  （先答完必答问题并生成世界包后，再翻译规则与效果）"
        : "  (answer required questions first; rules and effects are translated once the package is written)",
    ];
  }
  if (!inspection) {
    return [zh ? "  （尚无规则或效果）" : "  (no rules or effects)"];
  }
  const listing = formatRuleListing(inspection, lang);
  return listing.split("\n").map((line) => `  ${line}`);
}

function buildNextSteps(
  record: CreateRecord,
  inspection: RuleLockInspection | undefined,
  commands: CreateListingOptions["commands"],
  packageChanged: boolean,
  ideaModified: boolean,
  zh: boolean,
): string[] {
  const lines: string[] = [];
  const dir = quoteShellArg(commands?.dir ?? "<dir>");
  const withFlags = (commands?.withDirs ?? [])
    .map((d) => ` --with ${quoteShellArg(d)}`)
    .join("");
  const modelFlag = ` --model ${quoteShellArg(commands?.modelSlot ?? "<slot>")}`;

  if (ideaModified) {
    lines.push(
      zh
        ? `  重新整理：covel create ${dir}${withFlags}${modelFlag}`
        : `  Re-organize: covel create ${dir}${withFlags}${modelFlag}`,
    );
  } else if (record.questions.length > 0 || record.suggestions.length > 0) {
    const sampleFlags: string[] = [];
    const firstQ = record.questions[0];
    if (firstQ) {
      sampleFlags.push(
        `--answer ${JSON.stringify(`${firstQ.number}=${firstQ.suggest}`)}`,
      );
      if (record.questions.length > 1) sampleFlags.push("--defaults");
    }
    const firstS = record.suggestions[0];
    if (firstS) sampleFlags.push(`--keep ${firstS.number}`);
    const secondS = record.suggestions[1];
    if (secondS) sampleFlags.push(`--drop ${secondS.number}`);
    lines.push(
      zh
        ? `  处理问题或补充并继续整理：covel create ${dir}${withFlags}${modelFlag} ${sampleFlags.join(" ")}`
        : `  Apply choices and re-organize: covel create ${dir}${withFlags}${modelFlag} ${sampleFlags.join(" ")}`,
    );
  }

  const hasBlocking = record.questions.some((q) => q.blocking === true);
  if (!hasBlocking && record.start && inspection) {
    const hasPending = inspection.sentences.some((s) => s.status === "pending");
    const hasUntranslated = inspection.sentences.some(
      (s) => s.status === "untranslated",
    );
    if (hasPending) {
      lines.push(
        zh
          ? `  确认规则与效果：covel rules ${dir}${withFlags} --confirm all`
          : `  Confirm rules and effects: covel rules ${dir}${withFlags} --confirm all`,
      );
      lines.push(
        zh
          ? "  如果某条译得不对，请把 idea.md 里那句话写得更明白（写出名字，不用“他”），再整理一次。"
          : '  If a translation looks wrong, clarify that sentence in idea.md (use exact names instead of pronouns like "he/she") and re-organize.',
      );
    } else if (hasUntranslated) {
      lines.push(
        zh
          ? `  翻译规则与效果：covel rules ${dir}${withFlags}${modelFlag}`
          : `  Translate rules and effects: covel rules ${dir}${withFlags}${modelFlag}`,
      );
    } else if (
      record.questions.length === 0 &&
      record.suggestions.length === 0
    ) {
      lines.push(
        zh
          ? `  开始试玩：covel play ${dir}${withFlags}`
          : `  Play now: covel play ${dir}${withFlags}`,
      );
    }
  }

  if (packageChanged) {
    lines.push(
      zh
        ? "  提示：世界包已更新。如果有没玩完的存档，先把旧的目录复制一份，新包开新局。"
        : "  Note: The package changed. If you have an unfinished save, copy the old world folder first and start a new game with the updated package.",
    );
  }

  if (lines.length === 0) {
    lines.push(
      zh
        ? `  再次查看：covel create ${dir}${withFlags}`
        : `  Review again: covel create ${dir}${withFlags}`,
    );
  }
  return lines;
}

function plainVal(value: Json, lang: PlainLanguage): string {
  const zh = lang === "zh";
  if (value === null) return zh ? "空" : "empty";
  if (typeof value === "boolean")
    return zh ? (value ? "真" : "假") : value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return flatText(value);
  return flatText(JSON.stringify(value));
}
