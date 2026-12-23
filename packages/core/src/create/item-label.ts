/** Names items for the author, telling apart those that share a name. */
import { flatText, type PlainLanguage } from "../rules/index.js";
import { PLAYER } from "../types.js";
import { isRecord } from "../values.js";
import { say } from "./choices.js";
import type { RecordedItem } from "./types.js";

export interface ItemLabels {
  of(entry: RecordedItem): string;
  /** The label of an item, "player" for the player, or the ID itself when nothing has it. */
  byId(id: string): string;
}

/** Adds the place or paragraph to a name used twice, then both, then a number. */
export function labelItems(
  items: readonly RecordedItem[],
  paragraphs: ReadonlyMap<string, number>,
  lang: PlainLanguage,
  foreignNames?: ReadonlyMap<string, string>,
): ItemLabels {
  const byId = new Map(
    items.flatMap((entry) =>
      typeof entry.item.id === "string" && entry.item.type !== "rule"
        ? [[entry.item.id, entry]]
        : [],
    ),
  );
  const player = say(lang, "玩家", "player");
  const placeOf = ({ item }: RecordedItem): string | undefined => {
    const id =
      item.type === "character"
        ? item.at
        : item.type === "thing" && isRecord(item.stock)
          ? Object.keys(item.stock)[0]
          : undefined;
    if (id === PLAYER) return player;
    if (typeof id !== "string") return undefined;
    const place = byId.get(id);
    return place ? nameOf(place) : foreignNames?.get(id);
  };
  const sourceOf = ({ from: [quote] }: RecordedItem): string | undefined => {
    if (!quote) return undefined;
    const number = paragraphs.get(quote);
    if (number !== undefined)
      return say(lang, `第 ${number} 段`, `paragraph ${number}`);
    const start = flatText(quote).slice(0, 16);
    return say(lang, `来源「${start}」`, `from "${start}"`);
  };

  const labels = new Map<RecordedItem, string>();
  const named = items.filter((entry) => entry.item.type !== "rule");
  for (const name of new Set(named.map(nameOf))) {
    const group = named.filter((entry) => nameOf(entry) === name);
    const known = group.map((entry) =>
      [placeOf(entry), sourceOf(entry)].filter((tag) => tag !== undefined),
    );
    let tags = group.map((): readonly string[] => []);
    tags = tellApart(tags, (i) => known[i]!.slice(0, 1));
    tags = tellApart(tags, (i) => known[i]!);
    tags = tellApart(tags, (i, nth) => [...tags[i]!, `#${nth}`]);
    group.forEach((entry, i) => {
      const own = tags[i]!;
      labels.set(
        entry,
        own.length === 0
          ? name
          : say(
              lang,
              `${name}（${own.join("，")}）`,
              `${name} (${own.join(", ")})`,
            ),
      );
    });
  }

  const of = (entry: RecordedItem) => labels.get(entry) ?? nameOf(entry);
  return {
    of,
    byId(id) {
      const entry = byId.get(id);
      return entry
        ? of(entry)
        : id === PLAYER
          ? player
          : (foreignNames?.get(id) ?? id);
    },
  };
}

function nameOf({ item }: RecordedItem): string {
  const name = typeof item.name === "string" ? flatText(item.name) : "";
  return name || (typeof item.id === "string" ? item.id : "");
}

/** Gives other tags to those that have the same ones as another. */
function tellApart(
  tags: readonly (readonly string[])[],
  change: (index: number, nth: number) => readonly string[],
): (readonly string[])[] {
  const keys = tags.map((own) => own.join("\0"));
  return tags.map((own, i) => {
    const same = (key: string) => key === keys[i];
    return keys.filter(same).length === 1
      ? own
      : change(i, keys.slice(0, i + 1).filter(same).length);
  });
}
