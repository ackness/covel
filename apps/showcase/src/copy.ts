/**
 * Every visible string of the film, per language. Plugin and runtime IDs
 * (memory, narrator, …) stay as they are in code. Chinese text has no spaces
 * between words; `stream` lists the units it is revealed in.
 */
import type { Inline } from "./dom";

export type Lang = "en" | "zh";

export interface Copy {
  /** Joins caption and prose units: a space in English, nothing in Chinese. */
  sep: string;
  pill: [read: string, stage: string];
  intro: { tag: Inline[] };
  worlds: {
    cards: { name: string; sub: string; tags: string[] }[];
    heroTitle: string;
    heroSub: string;
    pack: string[];
    kicker: string;
    title: string;
  };
  turn: {
    title: string;
    turnLabel: string;
    stages: string[];
    previous: string;
    action: string;
    prose: string[];
    diceMeta: Inline[];
    rolling: string;
    ability: string;
    success: string;
    streaming: string;
    reviewed: string;
    placeholder: string;
    quests: string;
    questsActive: string;
    questDone: string;
    questNew: string;
    newTag: string;
    bag: string;
    bagCount: (n: number) => string;
    items: string[];
    newItem: string;
    affinity: string;
    companion: string;
    companionNote: string;
    toast: string;
    toastNote: string;
    kickerA: string;
    titleA: string;
    kickerB: string;
    titleB: string;
  };
  stage: {
    line: string;
    choices: string[];
    speaker: string;
    kicker: string;
    title: string;
  };
  compose: {
    kernel: string;
    kernelNote: string;
    community: string;
    swapNote: string;
    kicker: string;
    title: string;
  };
  outro: { tag: string; fine: string };
}

const en: Copy = {
  sep: " ",
  pill: ["Read", "Stage"],
  intro: {
    tag: [
      "An AI RPG studio, built from ",
      ["b", "plugins"],
      " and ",
      ["b", "world packs"],
      ".",
    ],
  },
  worlds: {
    cards: [
      {
        name: "Lantern Barrow",
        sub: "Tabletop dungeon crawl",
        tags: ["d20", "quests", "bag"],
      },
      {
        name: "Harukaze Academy",
        sub: "Visual-novel romance",
        tags: ["stage", "sprites"],
      },
      {
        name: "Mistport",
        sub: "Dark-fantasy mystery",
        tags: ["clues", "almanac"],
      },
      {
        name: "Last Train Under Calder",
        sub: "Urban survival",
        tags: ["panels", "en-US"],
      },
    ],
    heroTitle: "Lantern Barrow",
    heroSub: "Elegy of Greyreed \u00a0·\u00a0 one portable world pack",
    pack: [
      "WORLD.md lore",
      "7 characters",
      "d20 rules",
      "seeded quests",
      "starting gear",
      "portraits",
      "scene art",
    ],
    kicker: "World packs",
    title: "Pick a world. Each one is a *portable pack.*",
  },
  turn: {
    title: "Lantern Barrow",
    turnLabel: "· Turn 7",
    stages: ["Context", "Check", "Narrate", "Extract", "Commit"],
    previous:
      "Rain needles the reeds. Behind you, Sister Wren murmurs the old lamp-prayer; ahead, the barrow's bronze doors sweat in the dark.",
    action: "Raise the lantern and force the bronze doors.",
    prose:
      "The lantern flares white. Old bronze groans, then gives — the doors swing inward on a hall where a hundred cold lamps wake, one by one, as if they had been waiting for you.".split(
        " ",
      ),
    diceMeta: [
      "action-check \u00a0·\u00a0 rolled ",
      ["em", "before"],
      " the narrator writes",
    ],
    rolling: "Rolling d20 for Might…",
    ability: "Might",
    success: "Success",
    streaming: "narrator · streaming",
    reviewed: "✓ narrator · reviewed",
    placeholder: "What do you do?",
    quests: "Quests",
    questsActive: "2 active",
    questDone: "Open the bronze doors",
    questNew: "Light the Hall of Lamps",
    newTag: "new",
    bag: "Bag",
    bagCount: (n) => `${n} items`,
    items: ["Iron lantern", "Rope, 30 ft", "Tallow ×3", "Waterskin"],
    newItem: "Bronze tomb key",
    affinity: "Affinity",
    companion: "Sister Wren",
    companionNote: "companion · impressed",
    toast: "Turn 7 committed",
    toastNote: "9 runtimes · 1 roll",
    kickerA: "One turn",
    titleA: "The dice roll *before* the story is written.",
    kickerB: "Every turn",
    titleB: "Quests, items and bonds *carry forward.*",
  },
  stage: {
    line: "You came back to the seawall… I was hoping you would.",
    choices: [
      "Sit beside her on the wall",
      "Ask about the unsent letter",
      "Offer to walk her home",
    ],
    speaker: "Mio Kamishiro",
    kicker: "Stage mode",
    title: "Same engine. Now a *visual novel.*",
  },
  compose: {
    kernel: "Kernel",
    kernelNote: "schedule · validate · commit",
    community: "community",
    swapNote: "↻ swapped in — no kernel change",
    kicker: "Plugins carry gameplay",
    title: "Swap any piece. The kernel never asks *which one.*",
  },
  outro: {
    tag: "Plugins carry gameplay. Worlds carry settings.",
    fine: "Open source · MIT · Bring your own model",
  },
};

const zh: Copy = {
  sep: "",
  pill: ["阅读", "舞台"],
  intro: {
    tag: [
      "一座 AI 角色扮演工作室，由",
      ["b", "插件"],
      "和",
      ["b", "世界包"],
      "搭成。",
    ],
  },
  worlds: {
    cards: [
      { name: "提灯冢", sub: "桌面式地城探索", tags: ["d20", "任务", "背包"] },
      { name: "遥风学园", sub: "视觉小说恋爱", tags: ["舞台", "立绘"] },
      { name: "雾港", sub: "暗黑奇幻悬疑", tags: ["线索", "年鉴"] },
      {
        name: "Last Train Under Calder",
        sub: "都市求生",
        tags: ["面板", "en-US"],
      },
    ],
    heroTitle: "提灯冢",
    heroSub: "灰苇挽歌 \u00a0·\u00a0 一个可移植的世界包",
    pack: [
      "WORLD.md 设定",
      "7 名角色",
      "d20 规则",
      "预设任务",
      "初始装备",
      "角色立绘",
      "场景美术",
    ],
    kicker: "世界包",
    title: "选 一个 世界。 每个 都是 *可移植的 包。*",
  },
  turn: {
    title: "提灯冢",
    turnLabel: "· 第 7 回合",
    stages: ["上下文", "检定", "叙事", "提取", "提交"],
    previous:
      "雨丝扎进芦苇。身后，雷恩修女低声念着古老的灯祷；前方，古冢的青铜大门在黑暗里渗着水汽。",
    action: "举起提灯，推开青铜大门。",
    prose: [
      ..."提灯骤然亮白。古老的青铜呻吟一声，终于松动——大门向内敞开，门后的大厅里，上百盏冰冷的灯一盏接一盏地醒来，仿佛一直在等你。",
    ],
    diceMeta: [
      "action-check \u00a0·\u00a0 在叙事者落笔",
      ["em", "之前"],
      "掷骰",
    ],
    rolling: "为「力量」掷 d20…",
    ability: "力量",
    success: "成功",
    streaming: "narrator · 流式输出",
    reviewed: "✓ narrator · 已审阅",
    placeholder: "你要做什么？",
    quests: "任务",
    questsActive: "2 项进行中",
    questDone: "打开青铜大门",
    questNew: "点亮灯厅",
    newTag: "新",
    bag: "背包",
    bagCount: (n) => `${n} 件物品`,
    items: ["铁提灯", "绳索 30 尺", "牛油烛 ×3", "水囊"],
    newItem: "青铜墓钥",
    affinity: "好感",
    companion: "雷恩修女",
    companionNote: "同伴 · 刮目相看",
    toast: "第 7 回合已提交",
    toastNote: "9 个运行时 · 1 次掷骰",
    kickerA: "一个回合",
    titleA: "骰子 *先于* 故事 落定。",
    kickerB: "每个回合",
    titleB: "任务、 物品 与 羁绊 *一路延续。*",
  },
  stage: {
    line: "你又回到海堤来了……我一直盼着你会来。",
    choices: ["在她身旁的堤上坐下", "问起那封没寄出的信", "提出送她回家"],
    speaker: "神代澪",
    kicker: "舞台模式",
    title: "同一个 引擎， *换成 视觉小说。*",
  },
  compose: {
    kernel: "内核",
    kernelNote: "调度 · 校验 · 提交",
    community: "社区",
    swapNote: "↻ 已替换——内核无需改动",
    kicker: "插件承载玩法",
    title: "任意 一块 都能换， 内核 从不过问 *是哪一个。*",
  },
  outro: {
    tag: "插件承载玩法，世界承载设定。",
    fine: "开源 · MIT · 自带模型",
  },
};

export const COPY: Record<Lang, Copy> = { en, zh };
