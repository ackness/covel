import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  applyChoices,
  buildLibrary,
  commitPendingAppend,
  derivePackageFiles,
  findDuplicateGiveOverlaps,
  findSecretNameLeaks,
  formatCreateListing,
  formatCreateRecord,
  formatDuplicateGiveHints,
  formatRuleListing,
  IDEA_FILE,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  parseCreateRecord,
  RECORD_FILE,
  secretLeakProblems,
  sha256Hex,
  splitIdea,
  stripLockConfirmations,
  type CreateRecord,
} from "../src/index.js";
import { formatRuleLock } from "../src/items/index.js";

function nodeSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("sha256Hex", () => {
  it("matches Node crypto SHA-256 across empty, ASCII, CJK, and multi-block inputs", () => {
    const samples = [
      "",
      "abc",
      "盐井驿与旧茶壶",
      "x".repeat(55),
      "x".repeat(56),
      "x".repeat(64),
      "盐".repeat(200),
    ];
    for (const s of samples) {
      expect(sha256Hex(s)).toBe(nodeSha256(s));
    }
  });
});

describe("splitIdea", () => {
  it("splits blank lines, headings, setext headings, list items, continuations, and fenced blocks with 1-based numbering", () => {
    const doc = [
      "\uFEFF# 盐井驿",
      "",
      "一座建在古盐道旁的驿站。",
      "夜里风很大。",
      "",
      "人物设定",
      "========",
      "- 老板娘苏晚：茶房掌柜，",
      "  平时爱擦一只老茶壶。",
      "- 账房老周：守在账房里。",
      "1. 第一条规则：天黑后锁大门。",
      "1、中文编号条目。",
      "---",
      "```",
      "code line 1",
      "",
      "code line 2",
      "```",
    ].join("\r\n");

    const parts = splitIdea(doc);
    expect(parts).toEqual([
      { index: 1, text: "# 盐井驿", heading: true },
      {
        index: 2,
        text: "一座建在古盐道旁的驿站。\n夜里风很大。",
        heading: false,
      },
      { index: 3, text: "人物设定", heading: true },
      {
        index: 4,
        text: "- 老板娘苏晚：茶房掌柜，\n平时爱擦一只老茶壶。",
        heading: false,
      },
      { index: 5, text: "- 账房老周：守在账房里。", heading: false },
      { index: 6, text: "1. 第一条规则：天黑后锁大门。", heading: false },
      { index: 7, text: "1、中文编号条目。", heading: false },
      {
        index: 8,
        text: "```\ncode line 1\n\ncode line 2\n```",
        heading: false,
      },
    ]);
  });
});

describe("loadPackage root ignore for idea files", () => {
  it("skips root idea.md and idea.record.yaml while still reading identically named files in subdirectories", () => {
    const pkg = loadPackage(
      new Map([
        [
          "package.yaml",
          "kind: world\nid: salt-post\nname: 盐井驿\nstart: yard\n",
        ],
        [
          "items.yaml",
          "items:\n  - { type: place, id: yard, name: 驿站院子 }\n",
        ],
        [IDEA_FILE, "# 随便写的构思\nnot valid frontmatter\n---\nbroken"],
        [RECORD_FILE, "invalid: [yaml: here"],
        [
          "notes/idea.md",
          "---\nid: sub-idea\nname: 子目录笔记\n---\n子目录里的文件照常读。",
        ],
        [
          "sub/idea.record.yaml",
          "items:\n  - { type: note, id: sub-rec, text: 子目录记录照常读 }\n",
        ],
      ]),
    );

    expect(pkg.problems).toEqual([]);
    expect(pkg.items.map((i) => i.id).sort()).toEqual([
      "sub-idea",
      "sub-rec",
      "yard",
    ]);
  });
});

describe("record parsing, canonical serialization, and package derivation", () => {
  const sampleIdea = "# 盐井驿\n\n院子里有老井。\n\n老板娘苏晚在院子里。\n";
  const sampleRecord: CreateRecord = {
    ideaHash: sha256Hex(sampleIdea),
    paragraphHashes: splitIdea(sampleIdea).map((p) => sha256Hex(p.text)),
    plugins: ["covel/quests"],
    world: { id: "salt-post", name: "盐井驿", language: "zh-CN" },
    start: { item: "yard", from: ["院子里有老井。"] },
    suggests: ["covel/quests"],
    items: [
      {
        from: ["院子里有老井。"],
        item: { name: "院子", type: "place", text: "老井所在。", id: "yard" },
      },
      {
        from: ["老板娘苏晚在院子里。"],
        item: {
          id: "su-wan",
          type: "character",
          name: "苏晚",
          at: "yard",
          text: "茶房掌柜。",
        },
      },
      {
        from: ["院子里有老井。"],
        item: {
          type: "rule",
          id: "lock-gate",
          text: "天黑时锁上大门。",
          secret: true,
        },
      },
    ],
    nextNumber: 3,
    questions: [
      {
        number: 1,
        question: "茶壶归谁？",
        why: "未写明归属",
        suggest: "茶壶归苏晚所有，共 1 只。",
      },
    ],
    suggestions: [
      {
        number: 2,
        title: "增加井底暗格",
        text: "在院子的老井下方增加一个秘密暗格，里面藏着 1 枚锁住的铜印。",
        why: "增加探索回报。",
      },
    ],
    rejected: [{ kind: "suggestion", text: "加一个商队" }],
  };

  it("formats deterministically regardless of key order and roundtrips strictly", () => {
    const yaml1 = formatCreateRecord(sampleRecord);
    const reordered: CreateRecord = {
      ...sampleRecord,
      items: sampleRecord.items.map((e) => ({
        from: [...e.from],
        item: Object.fromEntries(Object.entries(e.item).reverse()),
      })),
    };
    const yaml2 = formatCreateRecord(reordered);
    expect(yaml2).toBe(yaml1);

    const parsed = parseCreateRecord(yaml1);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(formatCreateRecord(parsed.record)).toBe(yaml1);
  });

  it("rejects corrupted records with specific errors instead of guessing", () => {
    const badCases: [string, string][] = [
      ["empty", ""],
      ["bad yaml", "ideaHash: [unclosed"],
      ["unknown root field", `${formatCreateRecord(sampleRecord)}extra: 1\n`],
      [
        "bad hash",
        formatCreateRecord(sampleRecord).replace(
          sampleRecord.ideaHash,
          "not-a-hash",
        ),
      ],
      [
        "number >= nextNumber",
        formatCreateRecord({ ...sampleRecord, nextNumber: 2 }),
      ],
      [
        "duplicate open number",
        formatCreateRecord({
          ...sampleRecord,
          suggestions: [{ ...sampleRecord.suggestions[0]!, number: 1 }],
        }),
      ],
    ];
    for (const [label, text] of badCases) {
      const res = parseCreateRecord(text);
      expect(res.ok, label).toBe(false);
    }
  });

  it("derives byte-deterministic package.yaml and items.yaml stripping rule ids", () => {
    const d1 = derivePackageFiles(sampleRecord);
    const d2 = derivePackageFiles(sampleRecord);
    expect(d1.packageYaml).toBe(d2.packageYaml);
    expect(d1.itemsYaml).toBe(d2.itemsYaml);
    expect(d1.hashes).toEqual(d2.hashes);
    expect(d1.itemsYaml).not.toContain("lock-gate");
    expect(d1.itemsYaml).toContain("type: rule");
    expect(d1.itemsYaml).toContain("secret: true");
    expect(d1.packageYaml).toContain("suggests:");
    expect(d1.packageYaml).toContain("covel/quests");

    const pkg = loadPackage(d1.files);
    expect(pkg.problems.filter((p) => p.level === "error")).toEqual([]);
    expect(pkg.rules).toHaveLength(1);
    expect(pkg.rules[0]!.secret).toBe(true);
  });
});

describe("applyChoices", () => {
  const ideaZh = "# 盐井驿\n\n院子里有茶壶，还没定归谁。\n";
  const baseRecord: CreateRecord = {
    ideaHash: sha256Hex(ideaZh),
    paragraphHashes: splitIdea(ideaZh).map((p) => sha256Hex(p.text)),
    plugins: [],
    world: { id: "salt-post", name: "盐井驿", language: "zh-CN" },
    suggests: [],
    items: [],
    nextNumber: 5,
    questions: [
      {
        number: 1,
        question: "游戏从哪里开始？",
        why: "需要起点",
        suggest: "从驿站院子开始。",
        blocking: true,
      },
      {
        number: 2,
        question: "茶壶归谁？",
        why: "未写归属",
        suggest: "茶壶归苏晚所有，共 1 只。",
      },
    ],
    suggestions: [
      {
        number: 3,
        title: "增加盐库",
        text: "增加一个盐库地点。",
        why: "丰富地图",
      },
      {
        number: 4,
        title: "增加马夫",
        text: "增加一名马夫角色。",
        why: "增加互动",
      },
    ],
    rejected: [],
  };

  it("appends Chinese additions/answers, supports editing a suggestion via --answer, and updates record", () => {
    const res = applyChoices({
      idea: ideaZh,
      record: baseRecord,
      choices: {
        keep: [3],
        drop: [4],
        answers: new Map([[1, "从正门院子开始。"]]),
        defaults: true,
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.appendText).toContain("## 已确认的补充");
    expect(res.appendText).toContain(
      "- 问：游戏从哪里开始？ 答：从正门院子开始。",
    );
    expect(res.appendText).toContain(
      "- 问：茶壶归谁？ 答：茶壶归苏晚所有，共 1 只。",
    );
    expect(res.appendText).toContain("- 增加一个盐库地点。");
    expect(res.appendText).not.toContain("马夫");
    expect(res.rejected).toEqual([
      { kind: "suggestion", text: "增加一名马夫角色。" },
    ]);
    expect(res.nextRecord.questions).toEqual([]);
    expect(res.nextRecord.suggestions).toEqual([]);
    expect(res.nextRecord.ideaHash).toBe(
      sha256Hex(`${ideaZh}${res.appendText}`),
    );

    // Re-appending under the same heading does not duplicate `## 已确认的补充`.
    const withMore: CreateRecord = {
      ...res.nextRecord,
      suggestions: [
        { number: 5, title: "二楼", text: "增加二楼客房。", why: "扩展空间" },
      ],
      nextNumber: 6,
    };
    const nextIdea = `${ideaZh}${res.appendText}`;
    const res2 = applyChoices({
      idea: nextIdea,
      record: withMore,
      choices: { answers: new Map([[5, "增加二楼三间客房。"]]) },
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.appendText).toBe("- 增加二楼三间客房。\n");
    expect(
      `${nextIdea}${res2.appendText}`.match(/## 已确认的补充/g),
    ).toHaveLength(1);
  });

  it("uses English heading and Q/A labels for English worlds", () => {
    const ideaEn = "# Mill Town\n\nA small mill by the creek.\n";
    const enRecord: CreateRecord = {
      ...baseRecord,
      ideaHash: sha256Hex(ideaEn),
      paragraphHashes: splitIdea(ideaEn).map((p) => sha256Hex(p.text)),
      world: { id: "mill-town", name: "Mill Town", language: "en" },
      questions: [
        {
          number: 1,
          question: "Where does the game start?",
          why: "Need a starting place",
          suggest: "Start at the mill yard.",
          blocking: true,
        },
      ],
      suggestions: [],
    };
    const res = applyChoices({
      idea: ideaEn,
      record: enRecord,
      choices: { defaults: true },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.appendText).toContain("## Confirmed additions");
    expect(res.appendText).toContain(
      "- Q: Where does the game start? A: Start at the mill yard.",
    );
  });

  it("rejects stale idea.md, invalid numbers, contradictions, --keep on question, and --drop on blocking question", () => {
    expect(
      applyChoices({
        idea: `${ideaZh}改了一句\n`,
        record: baseRecord,
        choices: { keep: [3] },
      }).ok,
    ).toBe(false);

    const badChoices = [
      { keep: [99] },
      { keep: [1] },
      { drop: [1] },
      { keep: [3], drop: [3] },
      { keep: [3], answers: new Map([[3, "改一下"]]) },
      { drop: [3], answers: new Map([[3, "改一下"]]) },
      { answers: new Map([[2, "   "]]) },
    ];
    for (const choices of badChoices) {
      expect(
        applyChoices({ idea: ideaZh, record: baseRecord, choices }).ok,
      ).toBe(false);
    }

    // commitPendingAppend clears pendingAppend cleanly.
    const committed = commitPendingAppend(
      {
        ...baseRecord,
        pendingAppend: {
          beforeHash: baseRecord.ideaHash,
          beforeSize: Buffer.byteLength(ideaZh, "utf8"),
          text: "",
          processedNumbers: [4],
          rejected: [{ kind: "suggestion", text: "增加一名马夫角色。" }],
        },
      },
      {
        beforeHash: baseRecord.ideaHash,
        beforeSize: Buffer.byteLength(ideaZh, "utf8"),
        text: "",
        processedNumbers: [4],
        rejected: [{ kind: "suggestion", text: "增加一名马夫角色。" }],
      },
    );
    expect(committed.pendingAppend).toBeUndefined();
    expect(committed.suggestions.map((s) => s.number)).toEqual([3]);
    expect(committed.rejected).toHaveLength(1);
  });
});

describe("secret leak detection, lock stripping, duplicate reward hints, and author listing", () => {
  it("detects CJK and word-bounded ASCII secret names in public items and public rules without false positives", () => {
    const pkg = loadPackage(
      new Map([
        [
          "package.yaml",
          "kind: world\nid: kiln\nname: 红窑\nlanguage: zh-CN\nstart: yard\n",
        ],
        [
          "items.yaml",
          [
            "items:",
            "  - { type: place, id: yard, name: 窑场, text: 院子里有只 monkey 和一把钥匙。 }",
            "  - { type: character, id: han, name: 老韩, at: yard, text: 老韩悄悄藏起了铜笛。 }",
            "  - { type: thing, id: whistle, name: 铜笛, stock: { han: 1 }, secret: true, text: 铜笛表面发暗。 }",
            "  - { type: thing, id: key, name: key, stock: { han: 1 }, secret: true, text: Rusty key. }",
            "  - { type: note, id: truth, name: 密账真相, secret: true, text: 铜笛里藏着密账真相。 }",
            "  - { type: rule, text: 玩家拿到铜笛时公开密账真相。 }",
            "  - { type: rule, secret: true, text: 玩家吹响铜笛时公开密账真相。 }",
          ].join("\n"),
        ],
      ]),
    );

    const leaks = findSecretNameLeaks(pkg);
    // han.text leaks 铜笛; public rule leaks 铜笛 and 密账真相; "monkey" does NOT match secret "key"!
    expect(
      leaks.some((l) => l.itemId === "han" && l.secretName === "铜笛"),
    ).toBe(true);
    expect(
      leaks.some((l) => l.field === "rule" && l.secretName === "铜笛"),
    ).toBe(true);
    expect(
      leaks.some((l) => l.field === "rule" && l.secretName === "密账真相"),
    ).toBe(true);
    expect(
      leaks.some((l) => l.itemId === "yard" && l.secretName === "key"),
    ).toBe(false);
    // Secret items mentioning secret names never trigger leaks.
    expect(leaks.some((l) => l.itemId === "truth")).toBe(false);

    const notices = secretLeakProblems(pkg);
    expect(notices.every((n) => n.level === "notice")).toBe(true);
  });

  it("strips confirmations from covel.lock.yaml while keeping translations intact", () => {
    const lock = formatRuleLock({
      rules: [
        {
          sentence: "天黑关门。",
          confirmed: true,
          items: [
            {
              type: "trigger",
              id: "close-gate",
              event: "天黑",
              do: [{ tell: "大门关上了。" }],
            },
          ],
        },
        { sentence: "无法翻译。", missing: "缺少物品" },
      ],
      effects: [
        {
          item: "q1",
          field: "reward",
          sentence: "老韩给玩家 2 枚银币",
          after: "steps",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              { give: { thing: "coin", from: "han", to: "player", count: 2 } },
            ],
          },
        },
      ],
    });

    const stripped = stripLockConfirmations(lock, "kiln");
    expect(stripped.ok).toBe(true);
    if (!stripped.ok) return;
    expect(stripped.changed).toBe(true);
    expect(stripped.lockYaml).not.toContain("confirmed: true");
    expect(stripped.lockYaml).toContain("close-gate");
    expect(stripped.lockYaml).toContain("老韩给玩家 2 枚银币");
    expect(stripped.lockYaml).toContain("missing: 缺少物品");

    // Second strip is a no-op.
    const again = stripLockConfirmations(stripped.lockYaml, "kiln");
    expect(again.ok && again.changed).toBe(false);
  });

  it("warns when a rule and an effect grant the same thing/from/to/count, and renders plain-language 6-part listing", () => {
    const questsPlugin = loadPackage(
      new Map([
        [
          "package.yaml",
          [
            "kind: plugin",
            "id: quests",
            "name: 任务",
            "language: zh-CN",
            "items:",
            "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
            '  - { type: trigger, id: done, each: quest, event: steps, do: [{ notice: "完成「{name}」" }, { apply: reward }] }',
          ].join("\n"),
        ],
      ]),
    );

    const idea = [
      "# 盐井驿",
      "",
      "院子和后巷各有一名守卫。",
      "",
      "未使用的风土人情描写。",
    ].join("\n");

    const record: CreateRecord = {
      ideaHash: sha256Hex(idea),
      paragraphHashes: splitIdea(idea).map((p) => sha256Hex(p.text)),
      plugins: ["quests"],
      world: { id: "salt-post", name: "盐井驿", language: "zh-CN" },
      start: { item: "yard", from: ["院子和后巷各有一名守卫。"] },
      suggests: ["quests"],
      items: [
        {
          from: ["院子和后巷各有一名守卫。"],
          item: { type: "place", id: "yard", name: "院子", text: "前院。" },
        },
        {
          from: ["院子和后巷各有一名守卫。"],
          item: { type: "place", id: "alley", name: "后巷", text: "窄巷。" },
        },
        {
          from: ["院子和后巷各有一名守卫。"],
          item: { type: "character", id: "guard-a", name: "守卫", at: "yard" },
        },
        {
          from: ["院子和后巷各有一名守卫。"],
          item: { type: "character", id: "guard-b", name: "守卫", at: "alley" },
        },
        {
          from: ["院子和后巷各有一名守卫。"],
          item: {
            type: "thing",
            id: "coin",
            name: "银币",
            stock: { "guard-a": 5 },
            by: "owner",
          },
        },
        {
          from: ["院子和后巷各有一名守卫。"],
          item: {
            type: "quest",
            id: "patrol",
            name: "巡查任务",
            steps: ["检查后巷门锁"],
            reward: "院子守卫给玩家 2 枚银币",
          },
        },
        {
          from: ["院子和后巷各有一名守卫。"],
          item: {
            type: "rule",
            id: "dup-pay",
            text: "玩家检查完后巷门锁时，院子守卫给玩家 2 枚银币。",
          },
        },
      ],
      nextNumber: 1,
      questions: [],
      suggestions: [],
      rejected: [],
    };

    const derived = derivePackageFiles(record);
    const lockYaml = formatRuleLock({
      rules: [
        {
          sentence: "玩家检查完后巷门锁时，院子守卫给玩家 2 枚银币。",
          confirmed: false,
          items: [
            {
              type: "trigger",
              id: "pay-coin",
              event: "玩家检查完后巷门锁",
              repeat: "once",
              do: [
                {
                  give: {
                    thing: "coin",
                    from: "guard-a",
                    to: "player",
                    count: 2,
                  },
                },
              ],
            },
          ],
        },
      ],
      effects: [
        {
          item: "patrol",
          field: "reward",
          sentence: "院子守卫给玩家 2 枚银币",
          after: "steps",
          confirmed: false,
          effect: {
            repeat: "once",
            do: [
              {
                give: {
                  thing: "coin",
                  from: "guard-a",
                  to: "player",
                  count: 2,
                },
              },
            ],
          },
        },
      ],
    });
    const pkgFiles = new Map([...derived.files, [LOCK_FILE, lockYaml]]);
    const inspection = inspectRuleLock(pkgFiles, [questsPlugin]);

    const overlaps = findDuplicateGiveOverlaps(inspection);
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]!.ruleNumber).toBe(1);
    expect(overlaps[0]!.effectNumber).toBe(2);

    const hints = formatDuplicateGiveHints(inspection, "zh");
    expect(hints[0]).toContain("可能会给两次");

    const rulesList = formatRuleListing(inspection, "zh");
    expect(rulesList).toContain("可能会给两次");

    const listing = formatCreateListing({
      idea,
      record,
      ruleInspection: inspection,
      packageChanged: true,
      commands: {
        dir: "worlds/salt",
        withDirs: ["plugins/quests"],
        modelSlot: "story",
      },
    });

    // Disambiguated duplicate character names by place, NOT raw IDs.
    expect(listing).toContain("守卫（院子）");
    expect(listing).toContain("守卫（后巷）");
    expect(listing).toContain("锁住");
    expect(listing).toContain("未使用的风土人情描写");
    expect(listing).toContain("可能会给两次");
    expect(listing).toContain("先把旧的目录复制一份");
    expect(listing).toContain(
      "covel rules worlds/salt --with plugins/quests --confirm all",
    );
    expect(listing).not.toContain("type: place");
    expect(listing).not.toContain("items:");

    // Also verify the derived world loads without plugins with zero errors.
    const alone = buildLibrary([loadPackage(derived.files)]);
    expect(alone.problems.filter((p) => p.level === "error")).toEqual([]);
  });
});
