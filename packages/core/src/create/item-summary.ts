/** Describes one item of the record to the author in a line of plain text, without any YAML. */
import { findType } from "../items/index.js";
import { flatText, type PlainLanguage } from "../rules/index.js";
import type { Json, TypeItem } from "../types.js";
import { isRecord } from "../values.js";
import { say } from "./choices.js";
import type { ItemLabels } from "./item-label.js";
import type { CreateRecord, RecordedItem } from "./types.js";

const KINDS_ZH: Readonly<Record<string, string>> = {
  note: "资料",
  character: "人物",
  place: "地点",
  thing: "物品",
  state: "状态",
  rule: "规则",
};
/** Shown by the label or the text, or nothing the author has to know. */
const NOT_LISTED = new Set([
  "type",
  "id",
  "name",
  "text",
  "secret",
  "about",
  "keys",
]);

export function itemSummarizer(
  { world, items }: Pick<CreateRecord, "world" | "items">,
  labels: ItemLabels,
  types: readonly TypeItem[],
  lang: PlainLanguage,
): (entry: RecordedItem) => string {
  const t = (zh: string, en: string) => say(lang, zh, en);
  const plain = (value: Json) => plainValue(value, lang);
  const playable = items.filter(
    ({ item }) =>
      item.type === "character" &&
      item.playable === true &&
      item.secret !== true,
  );
  const tableOf = ({ item }: RecordedItem): TypeItem | undefined => {
    const found = findType(types, String(item.type), world.id);
    return found.ok ? found.type : undefined;
  };
  /** The label, what is in brackets, and the text of the item. */
  const line = (entry: RecordedItem, detail = ""): string => {
    const text = textOf(entry.item.text);
    return labels.of(entry) + detail + (text && ` — ${text}`);
  };

  const character = (entry: RecordedItem): string => {
    const { item } = entry;
    if (item.secret === true) return line(entry);
    const tags: string[] = [];
    const at = textOf(item.at);
    if (at) tags.push(t(`在 ${labels.byId(at)}`, `at ${labels.byId(at)}`));
    if (item.playable === true) {
      tags.push(
        playable.length === 1
          ? t("主角", "main character")
          : t("可选主角", "playable character"),
      );
    }
    return line(entry, tags.length > 0 ? ` [${tags.join(t("，", ", "))}]` : "");
  };

  const state = (entry: RecordedItem): string => {
    const { item } = entry;
    const parts: string[] = [];
    if (item.value !== undefined && item.value !== null)
      parts.push(t("开局：", "starts: ") + plain(item.value));
    const [min, max] = [item.min, item.max].map((n) =>
      typeof n === "number" ? String(n) : "",
    );
    if (min || max) parts.push(t("范围 ", "range ") + `${min}..${max}`);
    if (Array.isArray(item.options) && item.options.length > 0)
      parts.push(
        t("可选 ", "options: ") + item.options.map(plain).join(t("、", ", ")),
      );
    if (item.each === "character") parts.push(t("每人各一份", "per character"));
    if (item.by === "owner")
      parts.push(t("只有规则能改", "only rules can change it"));
    const rule = textOf(item.rule);
    if (rule) parts.push(rule);
    if (parts.length === 0) return labels.of(entry);
    return (
      labels.of(entry) + t(`（${parts.join("，")}）`, ` (${parts.join("; ")})`)
    );
  };

  const thing = (entry: RecordedItem): string => {
    const { item } = entry;
    const parts = Object.entries(isRecord(item.stock) ? item.stock : {}).map(
      ([holder, count]) =>
        t(
          `${labels.byId(holder)} ×${String(count)}`,
          `${labels.byId(holder)} x${String(count)}`,
        ),
    );
    if (parts.length === 0) parts.push(t("开局无人持有", "unheld at start"));
    if (item.by === "owner")
      parts.push(t("只有规则能让它换手", "only rules can transfer it"));
    return line(entry, t(`（${parts.join("，")}）`, ` (${parts.join(", ")})`));
  };

  /** A row of a plugin's table: first what must happen and what follows, then the rest. */
  const row = (entry: RecordedItem): string => {
    const fields = tableOf(entry)?.fields ?? {};
    const events: string[] = [];
    const effects: string[] = [];
    const others: string[] = [];
    for (const [name, value] of Object.entries(entry.item)) {
      if (NOT_LISTED.has(name)) continue;
      const steps = Array.isArray(value)
        ? value.map(plain).join(t(" → ", " -> "))
        : undefined;
      const means = fields[name]?.means;
      if (means === "event") {
        events.push(
          steps === undefined
            ? t("要发生：", "Must happen: ") + plain(value)
            : t("依次要发生：", "In order: ") + steps,
        );
      } else if (means === "effect") {
        effects.push(t("做到以后：", "Once done: ") + plain(value));
      } else {
        others.push(name + t("：", ": ") + (steps ?? plain(value)));
      }
    }
    const details = joinSentences(
      [textOf(entry.item.text), ...events, ...effects, ...others],
      lang,
    );
    return labels.of(entry) + (details && ` — ${details}`);
  };

  const summaries: Readonly<Record<string, (entry: RecordedItem) => string>> = {
    place: line,
    note: line,
    character,
    state,
    thing,
    rule: (entry) => textOf(entry.item.text),
  };
  return (entry) => {
    const type = String(entry.item.type);
    const table = tableOf(entry);
    const name = table && flatText(table.name);
    const kind = name ?? say(lang, KINDS_ZH[type] ?? type, type);
    const summary = Object.hasOwn(summaries, type) ? summaries[type]! : row;
    if (entry.item.secret === true) return `[${kind}] ${summary(entry)}`;
    return (
      (name && summary === row ? name + t("：", ": ") : "") + summary(entry)
    );
  };
}

const textOf = (value: Json | undefined): string =>
  typeof value === "string" ? flatText(value) : "";

function joinSentences(parts: readonly string[], lang: PlainLanguage): string {
  return parts.filter(Boolean).reduce((text, part) => {
    if (text === "") return part;
    const ended = /[。！？.!?]$/.test(text);
    return text + (ended ? say(lang, "", " ") : say(lang, "；", "; ")) + part;
  }, "");
}

export function plainValue(value: Json, lang: PlainLanguage): string {
  const plain = (v: Json) => plainValue(v, lang);
  if (value === null) return say(lang, "空", "empty");
  if (typeof value === "boolean")
    return value ? say(lang, "成立", "yes") : say(lang, "不成立", "no");
  if (typeof value === "string") return flatText(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value))
    return `[${value.map(plain).join(say(lang, "、", ", "))}]`;
  return `{${Object.entries(value)
    .map(([key, v]) => `${key}: ${plain(v)}`)
    .join(say(lang, "，", ", "))}}`;
}
