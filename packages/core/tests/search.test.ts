import { describe, expect, it } from "vitest";
import { createSearch } from "../src/search.js";

describe("createSearch", () => {
  const search = createSearch([
    {
      ref: "w#lighthouse",
      title: "Old Lighthouse",
      text: "A tall stone tower watching over the harbor channel.",
      keys: ["beacon", "lamp"],
    },
    {
      ref: "w#tavern",
      title: "Salt Tavern",
      text: "Sailors gossip about the lighthouse keeper and drink sour wine.",
    },
    {
      ref: "w#fog-zh",
      title: "雾港迷雾",
      text: "海面起雾时，船只在礁石间很容易迷失方向。",
      keys: ["fog", "海雾"],
    },
    {
      ref: "w#mara-zh",
      title: "玛拉",
      text: "灯塔守望者，每晚检查灯油，在浓雾里敲响雾钟。",
      keys: ["守灯人", "灯塔"],
    },
    {
      ref: "w#jp",
      title: "霧の灯台",
      text: "古い灯台の光が港を照らす。",
    },
    {
      ref: "w#kr",
      title: "안개 항구",
      text: "짙은 안개가 부두를 감싼다.",
    },
  ]);

  it("ranks title and key matches ahead of body-only matches", () => {
    const en = search("lighthouse", 5);
    expect(en[0]?.ref).toBe("w#lighthouse");
    expect(en[1]?.ref).toBe("w#tavern");
    expect(en[0]!.score).toBeGreaterThan(en[1]!.score);

    const byKey = search("beacon", 5);
    expect(byKey.map((h) => h.ref)).toEqual(["w#lighthouse"]);

    const zhKey = search("灯塔", 5);
    expect(zhKey[0]?.ref).toBe("w#mara-zh");
  });

  it("matches Chinese, Japanese and Korean by bigrams and single characters", () => {
    expect(search("迷失方向", 3)[0]?.ref).toBe("w#fog-zh");
    expect(search("雾", 5).map((h) => h.ref)).toContain("w#fog-zh");
    expect(search("灯台", 3)[0]?.ref).toBe("w#jp");
    expect(search("안개", 3)[0]?.ref).toBe("w#kr");
  });

  it("respects limit and handles empty queries or corpora", () => {
    expect(search("fog", 1)).toHaveLength(1);
    expect(search("fog", 0)).toEqual([]);
    expect(search("   !!!  ", 5)).toEqual([]);
    expect(createSearch([])("anything", 5)).toEqual([]);
  });

  it("returns positive scores even when every document matches", () => {
    const tiny = createSearch([
      { ref: "a#1", title: "fog", text: "fog" },
      { ref: "a#2", title: "harbor", text: "fog" },
    ]);
    const hits = tiny("fog", 5);
    expect(hits.map((h) => h.ref)).toEqual(["a#1", "a#2"]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits[1]!.score).toBeGreaterThan(0);
  });
});
