import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { samePackageData } from "../src/create/merge.js";
import { derivePackageData } from "../src/create/record.js";
import {
  applyChoices,
  assessReadiness,
  buildLibrary,
  computePluginHashes,
  countUnorganizedParagraphs,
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
  parsePackageYaml,
  RECORD_FILE,
  secretLeakProblems,
  sha256Hex,
  splitIdea,
  stripLockConfirmations,
  type CreateRecord,
  type TypeItem,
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
    plugins: { "covel/quests": sha256Hex("quests") },
    package: {
      id: "salt-post",
      name: "盐井驿",
      language: "zh-CN",
      kind: "world",
      why: "独立世界",
    },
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
      [
        "disallowed kernel type trigger",
        formatCreateRecord({
          ...sampleRecord,
          items: [
            ...sampleRecord.items,
            {
              from: ["院子里有老井。"],
              item: { type: "trigger", id: "t1", event: "x" },
            },
          ],
        }),
      ],
      [
        "disallowed kernel type playbook",
        formatCreateRecord({
          ...sampleRecord,
          items: [
            ...sampleRecord.items,
            {
              from: ["院子里有老井。"],
              item: { type: "playbook", id: "pb1", summary: "x" },
            },
          ],
        }),
      ],
      [
        "plugin item type when plugins empty",
        formatCreateRecord({
          ...sampleRecord,
          plugins: {},
          items: [
            ...sampleRecord.items,
            {
              from: ["院子里有老井。"],
              item: { type: "quest", id: "q1", name: "x" },
            },
          ],
        }),
      ],
      [
        "rule secret string true instead of boolean",
        formatCreateRecord({
          ...sampleRecord,
          items: [
            ...sampleRecord.items.slice(0, 2),
            {
              from: ["院子里有老井。"],
              item: {
                type: "rule",
                id: "lock-gate",
                text: "天黑时锁上大门。",
                secret: "true",
              },
            },
          ],
        }),
      ],
      [
        "place secret string true instead of boolean",
        formatCreateRecord({
          ...sampleRecord,
          items: [
            {
              from: ["院子里有老井。"],
              item: { type: "place", id: "yard", name: "院子", secret: "true" },
            },
          ],
        }),
      ],
      [
        "kernel item invalid shape (stock non-object)",
        formatCreateRecord({
          ...sampleRecord,
          items: [
            {
              from: ["院子里有老井。"],
              item: { type: "thing", id: "cup", name: "茶杯", stock: "player" },
            },
          ],
        }),
      ],
    ];
    for (const [label, text] of badCases) {
      const res = parseCreateRecord(text);
      expect(res.ok, label).toBe(false);
    }

    // Record shape checks reject unrecorded plugin refs while accepting mistyped rows of recorded plugins.
    const unknownPluginRec = formatCreateRecord({
      ...sampleRecord,
      items: [
        ...sampleRecord.items,
        {
          from: ["院子里有老井。"],
          item: { type: "ghost#table", id: "g1", name: "幽灵" },
        },
      ],
    });
    expect(parseCreateRecord(unknownPluginRec).ok).toBe(false);
    const mistypedRecordedPlugRec = formatCreateRecord({
      ...sampleRecord,
      items: [
        ...sampleRecord.items,
        {
          from: ["院子里有老井。"],
          item: { type: "covel/quests#qest", id: "g2", name: "错表行" },
        },
      ],
    });
    expect(parseCreateRecord(mistypedRecordedPlugRec).ok).toBe(true);
  });

  it("derives one byte-deterministic package.yaml, stripping rule ids", () => {
    const files = derivePackageFiles(sampleRecord);
    expect([...derivePackageFiles(sampleRecord)]).toEqual([...files]);
    expect([...files.keys()]).toEqual(["package.yaml"]);
    const text = files.get("package.yaml")!;
    expect(text).not.toContain("lock-gate");
    expect(text).toContain("type: rule");
    expect(text).toContain("secret: true");
    expect(text).toContain("suggests:");
    expect(text).toContain("covel/quests");

    // Generated package.yaml invites hand edits and has no author comments.
    expect(text).toContain("edit this file by hand");
    const parsedPkg = parsePackageYaml(text);
    expect(parsedPkg.ok).toBe(true);
    if (parsedPkg.ok) {
      expect(parsedPkg.hasAuthorComments).toBe(false);
      expect(
        samePackageData(parsedPkg.data, derivePackageData(sampleRecord)),
      ).toBe(true);
    }
    const edited = parsePackageYaml(`${text}# mine\n`);
    expect(edited.ok && edited.hasAuthorComments).toBe(true);

    // Record round-trips `was` and `conflicts` and validates their invariants.
    const withWas: CreateRecord = {
      ...sampleRecord,
      nextNumber: 5,
      was: derivePackageData(sampleRecord),
      conflicts: [{ number: 4, part: "yard", field: "name" }],
    };
    const parsedWas = parseCreateRecord(formatCreateRecord(withWas));
    expect(parsedWas.ok).toBe(true);
    if (parsedWas.ok) {
      expect(parsedWas.record.conflicts).toEqual(withWas.conflicts);
      expect(samePackageData(parsedWas.record.was!, withWas.was!)).toBe(true);
    }
    expect(
      parseCreateRecord(formatCreateRecord({ ...withWas, was: undefined })).ok,
    ).toBe(false);
    expect(
      parseCreateRecord(formatCreateRecord({ ...withWas, nextNumber: 4 })).ok,
    ).toBe(false);

    const pkg = loadPackage(files);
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
    plugins: {},
    package: {
      id: "salt-post",
      name: "盐井驿",
      language: "zh-CN",
      kind: "world",
      why: "独立世界",
    },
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
    expect(res.nextRecord.rejected).toEqual([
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
      package: {
        id: "mill-town",
        name: "Mill Town",
        language: "en",
        kind: "world",
        why: "standalone world",
      },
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
  });

  it("strips NUL and control characters from choices and preserves UTF-8 BOM across repeated appends", () => {
    const bomIdea = `\uFEFF${ideaZh}`;
    const rec: CreateRecord = {
      ...baseRecord,
      ideaHash: sha256Hex(bomIdea),
      paragraphHashes: splitIdea(bomIdea).map((p) => sha256Hex(p.text)),
      questions: [
        {
          number: 1,
          question: "茶壶\x00归谁？",
          why: "需要归属",
          suggest: "苏晚\x00拿\x07着\n1 只。",
        },
      ],
      suggestions: [
        {
          number: 2,
          title: "盐库",
          text: "增加\x00盐库\x1b。",
          why: "补地图",
        },
      ],
    };

    const r1 = applyChoices({
      idea: bomIdea,
      record: rec,
      choices: { defaults: true },
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.appendText).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/);
    expect(r1.appendText).toContain("- 问：茶壶归谁？ 答：苏晚拿着 1 只。");

    const ideaAfter1 = `${bomIdea}${r1.appendText}`;
    expect(countUnorganizedParagraphs(ideaAfter1, r1.nextRecord)).toBe(1);

    const r2 = applyChoices({
      idea: ideaAfter1,
      record: r1.nextRecord,
      choices: { keep: [2] },
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.appendText).toBe("- 增加盐库。\n");
    expect(
      `${ideaAfter1}${r2.appendText}`.match(/## 已确认的补充/g),
    ).toHaveLength(1);
    expect(
      countUnorganizedParagraphs(
        `${ideaAfter1}${r2.appendText}`,
        r2.nextRecord,
      ),
    ).toBe(2);
  });

  it("handles conflict choices: --keep, --drop, rejects --answer, and ignores conflicts on --defaults", () => {
    const basePkg = derivePackageData(baseRecord);
    const was = {
      ...basePkg,
      items: [{ type: "thing", id: "pot", name: "茶壶", stock: { inn: 1 } }],
    };
    const disk = {
      ...basePkg,
      items: [{ type: "thing", id: "pot", name: "茶壶", stock: { yard: 1 } }],
    };
    const rec: CreateRecord = {
      ...baseRecord,
      items: [
        {
          from: ["院子里有茶壶，还没定归谁。"],
          item: { type: "thing", id: "pot", name: "茶壶", stock: { shop: 1 } },
        },
      ],
      nextNumber: 5,
      was,
      conflicts: [{ number: 4, part: "pot", field: "stock" }],
    };

    const badAnswer = applyChoices({
      idea: ideaZh,
      record: rec,
      disk,
      choices: { answers: new Map([[4, "院子"]]) },
    });
    expect(badAnswer.ok).toBe(false);
    if (!badAnswer.ok) {
      expect(badAnswer.error).toContain("--keep 4");
      expect(badAnswer.error).toContain("--drop 4");
    }

    // --defaults answers questions only and leaves conflict #4 open.
    const defs = applyChoices({
      idea: ideaZh,
      record: rec,
      disk,
      choices: { defaults: true },
    });
    expect(defs.ok).toBe(true);
    if (defs.ok) {
      expect(defs.nextRecord.questions).toHaveLength(0);
      expect(defs.nextRecord.conflicts).toEqual(rec.conflicts);
    }

    const kept = applyChoices({
      idea: ideaZh,
      record: rec,
      disk,
      choices: { keep: [4] },
    });
    expect(kept.ok).toBe(true);
    if (kept.ok) {
      expect(kept.appendText).toBe("");
      expect(kept.nextRecord.conflicts).toBeUndefined();
      const keptItems = kept.nextRecord.was?.items as
        readonly Record<string, unknown>[] | undefined;
      expect(keptItems?.[0]?.stock).toEqual({ shop: 1 });
    }

    const dropped = applyChoices({
      idea: ideaZh,
      record: rec,
      disk,
      choices: { drop: [4] },
    });
    expect(dropped.ok).toBe(true);
    if (dropped.ok) {
      expect(dropped.appendText).toBe("");
      expect(dropped.nextRecord.conflicts).toBeUndefined();
      const droppedItems = dropped.nextRecord.was?.items as
        readonly Record<string, unknown>[] | undefined;
      expect(droppedItems?.[0]?.stock).toEqual({ yard: 1 });
    }
  });
});

describe("secret leak detection, lock stripping, duplicate reward hints, and author listing", () => {
  it("detects CJK, single-character, and word-bounded ASCII secret names across public text, keys, state values/options, nested data, and rules", () => {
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
            "  - { type: character, id: han, name: 老韩, at: yard, keys: [铜笛藏家], text: 老韩平时很安静，提到玺字就变色。, noteMeta: { nested: [含铜笛] }, 铜笛: 藏在暗格里 }",
            "  - { type: state, id: mood, name: 传闻, value: 都在找铜笛, options: [安静, 都在找铜笛] }",
            "  - { type: thing, id: whistle, name: 铜笛, stock: { han: 1 }, secret: true, text: 铜笛表面发暗。 }",
            "  - { type: thing, id: seal, name: 玺, stock: { han: 1 }, secret: true, text: 古旧玉印。 }",
            "  - { type: thing, id: key, name: key, stock: { han: 1 }, secret: true, text: Rusty key. }",
            "  - { type: note, id: truth, name: 密账真相, secret: true, text: 铜笛里藏着密账真相。 }",
            "  - { type: rule, text: 玩家拿到铜笛时公开密账真相。 }",
            "  - { type: rule, secret: true, text: 玩家吹响铜笛时公开密账真相。 }",
          ].join("\n"),
        ],
      ]),
    );

    const leaks = findSecretNameLeaks(pkg);
    // Single-char secret "玺", character keys, nested data, state value/options, and public rules are all caught!
    expect(
      leaks.some(
        (l) =>
          l.itemId === "han" && l.field === "text" && l.secretName === "玺",
      ),
    ).toBe(true);
    expect(
      leaks.some(
        (l) =>
          l.itemId === "han" && l.field === "keys" && l.secretName === "铜笛",
      ),
    ).toBe(true);
    expect(
      leaks.some(
        (l) =>
          l.itemId === "han" &&
          l.field === "noteMeta" &&
          l.secretName === "铜笛",
      ),
    ).toBe(true);
    // Top-level custom field key on public character also checked!
    expect(
      leaks.some(
        (l) =>
          l.itemId === "han" && l.field === "铜笛" && l.secretName === "铜笛",
      ),
    ).toBe(true);
    expect(
      leaks.some(
        (l) =>
          l.itemId === "mood" && l.field === "value" && l.secretName === "铜笛",
      ),
    ).toBe(true);
    expect(
      leaks.some(
        (l) =>
          l.itemId === "mood" &&
          l.field === "options" &&
          l.secretName === "铜笛",
      ),
    ).toBe(true);
    expect(
      leaks.some((l) => l.field === "rule" && l.secretName === "铜笛"),
    ).toBe(true);
    expect(
      leaks.some((l) => l.field === "rule" && l.secretName === "密账真相"),
    ).toBe(true);
    // Word boundary still protects "monkey" from matching ASCII secret "key".
    expect(
      leaks.some((l) => l.itemId === "yard" && l.secretName === "key"),
    ).toBe(false);
    expect(leaks.some((l) => l.itemId === "truth")).toBe(false);

    const notices = secretLeakProblems(pkg);
    expect(notices.every((n) => n.level === "notice")).toBe(true);
    expect(notices.some((n) => n.hint?.includes("longer name"))).toBe(true);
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
      plugins: computePluginHashes([questsPlugin]),
      package: {
        id: "salt-post",
        name: "盐井驿",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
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
    const pkgFiles = new Map([...derived, [LOCK_FILE, lockYaml]]);
    const inspection = inspectRuleLock(pkgFiles, [questsPlugin]);

    const overlaps = findDuplicateGiveOverlaps(inspection);
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]!.numbers).toEqual([1, 2]);

    const hints = formatDuplicateGiveHints(inspection, "zh");
    expect(hints[0]).toContain("可能会给两次");

    const rulesList = formatRuleListing(inspection, "zh");
    expect(rulesList).toContain("可能会给两次");

    const listing = formatCreateListing({
      idea,
      record,
      inspection,
      withPackages: [questsPlugin],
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
    expect(listing).toContain("只有规则能让它换手");
    expect(listing).toContain("未使用的风土人情描写");
    expect(listing).toContain("可能会给两次");
    expect(listing).toContain("先把旧目录复制一份");
    expect(listing).toContain(
      "covel rules worlds/salt --with plugins/quests --confirm all",
    );
    expect(listing).not.toContain("type: place");
    expect(listing).not.toContain("items:");

    // Also verify the derived world loads without plugins with zero errors.
    const alone = buildLibrary([loadPackage(derived)]);
    expect(alone.problems.filter((p) => p.level === "error")).toEqual([]);
  });

  it("disambiguates same-place same-name items by paragraph and ordinal, safely quotes commands, flags unorganized paragraphs and missing rules", () => {
    const idea = [
      "# 盐井驿",
      "",
      "院子东侧有守卫甲。",
      "",
      "院子西侧有两名守卫。",
    ].join("\n");
    const baseRec: CreateRecord = {
      ideaHash: sha256Hex(idea),
      paragraphHashes: splitIdea(idea).map((p) => sha256Hex(p.text)),
      plugins: {},
      package: {
        id: "salt-post",
        name: "盐井驿",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: "yard", from: ["院子东侧有守卫甲。"] },
      suggests: [],
      items: [
        {
          from: ["院子东侧有守卫甲。"],
          item: { type: "place", id: "yard", name: "院子" },
        },
        {
          from: ["院子东侧有守卫甲。"],
          item: { type: "character", id: "g1", name: "守卫", at: "yard" },
        },
        {
          from: ["院子西侧有两名守卫。"],
          item: { type: "character", id: "g2", name: "守卫", at: "yard" },
        },
        {
          from: ["院子西侧有两名守卫。"],
          item: { type: "character", id: "g3", name: "守卫", at: "yard" },
        },
        {
          from: ["院子东侧有守卫甲。"],
          item: { type: "rule", id: "r1", text: "做一些说不清的事。" },
        },
      ],
      nextNumber: 2,
      questions: [
        {
          number: 1,
          question: "赏金多少？",
          why: "未写金额",
          suggest: "奖励 $50 和 `backticks`",
        },
      ],
      suggestions: [],
      rejected: [],
    };

    const derived = derivePackageFiles(baseRec);
    const missingLock = formatRuleLock({
      rules: [{ sentence: "做一些说不清的事。", missing: "条件不明" }],
      effects: [],
    });
    const missingInsp = inspectRuleLock(
      new Map([...derived, [LOCK_FILE, missingLock]]),
      [],
    );

    // 1. Same-place disambiguation + safe command quoting + --defaults (no raw $50 in command) + missing rule guidance!
    const list1 = formatCreateListing({
      idea,
      record: { ...baseRec, questions: [] },
      inspection: missingInsp,
      commands: { dir: "my world/$50", modelSlot: "main" },
    });
    expect(list1).toContain("守卫（院子，第 2 段）");
    expect(list1).toContain("守卫（院子，第 3 段，#1）");
    expect(list1).toContain("守卫（院子，第 3 段，#2）");
    expect(list1).toContain("没看懂");
    expect(list1).toContain("covel create 'my world/$50' --model main");
    expect(list1).not.toContain("开始试玩");

    const listQ = formatCreateListing({
      idea,
      record: baseRec,
      inspection: missingInsp,
      commands: { dir: "my world/$50", modelSlot: "main" },
    });
    expect(listQ).toContain("--defaults");
    expect(listQ).toContain('--answer "编号=回答"');
    expect(listQ.split("6. 下一步")[1]).not.toContain("奖励 $50");

    // 2. Unorganized appended paragraphs -> first line says "有 1 段还没整理进去", gives --model command, never playable!
    const ideaWithAppended = `${idea}\n\n## 已确认的补充\n\n- 问：赏金多少？ 答：5 枚银币。\n`;
    const listUnorg = formatCreateListing({
      idea: ideaWithAppended,
      record: {
        ...baseRec,
        questions: [],
        ideaHash: sha256Hex(ideaWithAppended),
      },
      inspection: undefined,
      commands: { dir: "world", modelSlot: "main" },
    });
    expect(listUnorg).toContain("有 1 段还没整理进去");
    expect(listUnorg).toContain("covel create world --model main");
    expect(listUnorg).not.toContain("开始试玩");
    expect(listUnorg).not.toContain("已具备游玩条件");

    // 3. No package on disk (ruleInspection undefined) -> never claims ready to play!
    const listNoPkg = formatCreateListing({
      idea,
      record: { ...baseRec, questions: [] },
      inspection: undefined,
      commands: { dir: "world", modelSlot: "main" },
    });
    expect(listNoPkg).not.toContain("已具备游玩条件");
    expect(listNoPkg).not.toContain("开始试玩");
    expect(listNoPkg).toContain("covel create world --model main");
  });

  it("prints each shared source paragraph in full once in section 2 and abbreviates repeats with [n] in both zh and en", () => {
    const longZh = `院子与后巷的漫长描写：${"风沙吹过古盐道石阶。".repeat(20)}`;
    const ideaZh = `# 盐井驿\n\n${longZh}\n`;
    const recZh: CreateRecord = {
      ideaHash: sha256Hex(ideaZh),
      paragraphHashes: splitIdea(ideaZh).map((p) => sha256Hex(p.text)),
      plugins: {},
      package: {
        id: "salt",
        name: "盐井驿",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: "yard", from: [longZh] },
      suggests: [],
      items: [
        { from: [longZh], item: { type: "place", id: "yard", name: "院子" } },
        { from: [longZh], item: { type: "place", id: "alley", name: "后巷" } },
        {
          from: [longZh],
          item: { type: "character", id: "a", name: "甲", at: "yard" },
        },
        {
          from: [longZh],
          item: { type: "character", id: "b", name: "乙", at: "alley" },
        },
      ],
      nextNumber: 1,
      questions: [],
      suggestions: [],
      rejected: [],
    };
    const outZh = formatCreateListing({
      idea: ideaZh,
      record: recZh,
      commands: { dir: "salt" },
    });
    const sec2Zh = outZh.split("2. 世界内容")[1]!.split("3. 没用到的段落")[0]!;
    expect(sec2Zh.split(longZh).length - 1).toBe(1);
    expect(sec2Zh).toContain("[2]（见上）");
    expect(sec2Zh.match(/\[2\]/g)?.length).toBe(5); // start + 4 items

    const longEn =
      `A long paragraph about the observatory: ${"waves hit the mossy stones. ".repeat(10)}`.trim();
    const ideaEn = `# Lake\n\n${longEn}\n`;
    const recEn: CreateRecord = {
      ...recZh,
      ideaHash: sha256Hex(ideaEn),
      paragraphHashes: splitIdea(ideaEn).map((p) => sha256Hex(p.text)),
      package: {
        id: "lake",
        name: "Lake",
        language: "en",
        kind: "world",
        why: "standalone world",
      },
      start: { item: "yard", from: [longEn] },
      items: [
        { from: [longEn], item: { type: "place", id: "yard", name: "Jetty" } },
        {
          from: [longEn],
          item: { type: "character", id: "a", name: "Ines", at: "yard" },
        },
      ],
    };
    const outEn = formatCreateListing({
      idea: ideaEn,
      record: recEn,
      commands: { dir: "lake" },
    });
    const sec2En = outEn
      .split("2. World contents")[1]!
      .split("3. Unused paragraphs")[0]!;
    expect(sec2En.split(longEn).length - 1).toBe(1);
    expect(sec2En).toContain("[2] (see above)");
    expect(sec2En.match(/\[2\]/g)?.length).toBe(3); // start + 2 items
  });

  it("enforces fix-4 Part A plain-language listing (zh & en) and B.11 event-list step 2+ secret tolerance", () => {
    const questsNamed = (name: string) =>
      loadPackage(
        new Map([
          [
            "package.yaml",
            [
              "kind: plugin",
              "id: covel/quests",
              "name: Quests",
              "items:",
              "  - type: type",
              "    id: quest",
              `    name: ${name}`,
              "    fields: { stages: [event], outcome: { kind: effect, optional: true } }",
            ].join("\n"),
          ],
        ]),
      );
    const quests = questsNamed("任务");
    const questType = quests.items.filter(
      (i): i is TypeItem => i.type === "type",
    );

    const ideaZh = "院子西边是道具库房。\n\n小徒弟在院子。\n\n密室里有真收据。";
    const recZh: CreateRecord = {
      ideaHash: sha256Hex(ideaZh),
      paragraphHashes: splitIdea(ideaZh).map((p) => sha256Hex(p.text)),
      plugins: computePluginHashes([quests]),
      package: {
        id: "tea-yard",
        name: "戏园",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: undefined,
      suggests: ["covel/quests"],
      items: [
        {
          from: ["院子西边是道具库房。"],
          item: { type: "place", id: "yard", name: "院子" },
        },
        {
          from: ["小徒弟在院子。"],
          item: {
            type: "character",
            id: "apprentice",
            name: "小徒弟",
            playable: true,
            at: "yard",
          },
        },
        {
          from: ["院子西边是道具库房。"],
          item: {
            type: "state",
            id: "locked-door",
            name: "道具库房已上锁",
            value: false,
            by: "owner",
          },
        },
        {
          from: ["密室里有真收据。"],
          item: {
            type: "thing",
            id: "receipt",
            name: "真收据",
            secret: true,
            stock: { yard: 1 },
            by: "owner",
          },
        },
        {
          from: ["院子西边是道具库房。"],
          item: {
            type: "quest",
            id: "main-q",
            name: "保住戏园",
            text: "查清来龙去脉。",
            stages: ["去院子打听线索", "找到真收据"],
            outcome: "戏园保住了",
          },
        },
      ],
      nextNumber: 9,
      questions: [
        {
          number: 1,
          question: "开局在哪？",
          why: "需要起点",
          suggest: "在院子。",
          blocking: true,
        },
      ],
      suggestions: [
        { number: 5, title: "热茶", text: "加 3 碗热茶。", why: "方便互动" },
        { number: 6, title: "账本", text: "加旧账本。", why: "多一条线索" },
        { number: 7, title: "阁楼", text: "加二楼阁楼。", why: "交代去向" },
        { number: 8, title: "音效", text: "自备雨声音效。", why: "增添氛围" },
      ],
      rejected: [],
    };

    const listZh = formatCreateListing({
      idea: ideaZh,
      record: recZh,
      withPackages: [quests],
      packageChanged: false,
      commands: { dir: "worlds/tea", withDirs: ["library/quests"] },
    });
    expect(listZh).not.toContain("锁住");
    expect(listZh).toContain("只有规则能改");
    expect(listZh).toContain("只有规则能让它换手");
    expect(listZh).toContain("开局：不成立");
    expect(listZh.replaceAll("真收据", "收据")).not.toMatch(
      /\b(?:true|false)\b|[真假]/,
    );
    expect(listZh).toContain("任务：保住戏园");
    expect(listZh).toContain("依次要发生：去院子打听线索 → 找到真收据");
    expect(listZh).toContain("做到以后：戏园保住了");
    expect(listZh).not.toContain("[quest]");
    expect(listZh).not.toContain("stages:");
    expect(listZh).not.toContain("outcome:");
    expect(listZh).toContain("[在 院子，主角]");
    expect(listZh).not.toContain("可选主角");
    expect(listZh).not.toContain("--keep 5");
    expect(listZh).toContain(
      '直接运行会在终端逐条问；也可以在后面加参数：--answer "编号=回答"、--keep 编号、--drop 编号、--defaults（问题都按建议）。',
    );
    expect(listZh).toContain("--model <模型>");
    expect(listZh).toContain("llm.toml");
    expect(listZh).not.toContain("这个世界改过了");

    const listZhChanged = formatCreateListing({
      idea: ideaZh,
      record: recZh,
      withPackages: [quests],
      packageChanged: true,
      commands: { dir: "worlds/tea", modelSlot: "fast" },
    });
    expect(listZhChanged).toContain(
      "这个世界改过了。以前没玩完的存档还想接着玩，就先把旧目录复制一份；新的要从头开一局。",
    );

    const listTwo = formatCreateListing({
      idea: ideaZh,
      record: {
        ...recZh,
        items: [
          ...recZh.items,
          {
            from: ["小徒弟在院子。"],
            item: {
              type: "character",
              id: "partner",
              name: "师姐",
              playable: true,
              at: "yard",
            },
          },
        ],
      },
      withPackages: [quests],
      commands: { dir: "worlds/tea" },
    });
    expect(listTwo).toContain("可选主角");

    const listEn = formatCreateListing({
      idea: "Yard.",
      record: {
        ...recZh,
        ideaHash: sha256Hex("Yard."),
        paragraphHashes: [sha256Hex("Yard.")],
        plugins: computePluginHashes([questsNamed("Quest")]),
        package: {
          id: "tea-yard",
          name: "Tea Yard",
          language: "en",
          kind: "world",
          why: "standalone world",
        },
        start: { item: "yard", from: ["Yard."] },
        items: [
          {
            from: ["Yard."],
            item: { type: "place", id: "yard", name: "Yard" },
          },
          {
            from: ["Yard."],
            item: {
              type: "character",
              id: "hero",
              name: "Apprentice",
              playable: true,
              at: "yard",
            },
          },
          {
            from: ["Yard."],
            item: {
              type: "state",
              id: "door",
              name: "Door Locked",
              value: false,
              by: "owner",
            },
          },
          {
            from: ["Yard."],
            item: {
              type: "thing",
              id: "key",
              name: "Key",
              stock: { yard: 1 },
              by: "owner",
            },
          },
          {
            from: ["Yard."],
            item: {
              type: "quest",
              id: "q1",
              name: "Save Hall",
              stages: ["Ask around", "Find proof"],
              outcome: "Hall is saved",
            },
          },
        ],
      },
      withPackages: [questsNamed("Quest")],
      packageChanged: true,
      commands: { dir: "worlds/tea" },
    });
    expect(listEn).toContain("only rules can change it");
    expect(listEn).toContain("only rules can transfer it");
    expect(listEn).toContain("starts: no");
    expect(listEn).not.toMatch(/\b(?:true|false)\b/);
    expect(listEn).toContain("Quest: Save Hall");
    expect(listEn).toContain("In order: Ask around -> Find proof");
    expect(listEn).toContain("Once done: Hall is saved");
    expect(listEn).toContain("main character");
    expect(listEn).not.toContain("--keep 5");
    expect(listEn).toContain(
      '--answer "<n>=<answer>", --keep <n>, --drop <n>, --defaults',
    );
    expect(listEn).toContain("--model <model>");
    expect(listEn).toContain("llm.toml");
    expect(listEn).toContain("This world changed.");

    // B.11: step 2+ mentioning secret name is NOT a leak; step 1 & effect DO leak!
    const pkgB11Clean = loadPackage(
      new Map([
        [
          "package.yaml",
          "kind: world\nid: tea-yard\nname: 戏园\nlanguage: zh-CN\nstart: yard\n",
        ],
        [
          "items.yaml",
          [
            "items:",
            "  - { type: place, id: yard, name: 院子 }",
            "  - { type: thing, id: receipt, name: 真收据, secret: true, stock: { yard: 1 } }",
            "  - type: quest",
            "    id: main-q",
            "    name: 保住戏园",
            "    text: 查清真相。",
            "    stages: [去院子打听线索, 在库房找到真收据]",
            "    outcome: 保住戏园",
          ].join("\n"),
        ],
      ]),
    );
    expect(findSecretNameLeaks(pkgB11Clean, questType)).toEqual([]);

    const pkgB11Step1 = loadPackage(
      new Map([
        [
          "package.yaml",
          "kind: world\nid: tea-yard\nname: 戏园\nlanguage: zh-CN\nstart: yard\n",
        ],
        [
          "items.yaml",
          [
            "items:",
            "  - { type: place, id: yard, name: 院子 }",
            "  - { type: thing, id: receipt, name: 真收据, secret: true, stock: { yard: 1 } }",
            "  - type: quest",
            "    id: main-q",
            "    name: 保住戏园",
            "    stages: [直接寻找真收据, 拆穿房东]",
            "    outcome: 亮出真收据保住戏园",
          ].join("\n"),
        ],
      ]),
    );
    expect(
      findSecretNameLeaks(pkgB11Step1, questType)
        .map((l) => l.field)
        .sort(),
    ).toEqual(["outcome", "stages"]);

    // Fix-5 #9: secret playable character must NOT turn the sole public playable character into "可选主角" / "playable character"!
    const recWithSecretPlayable: CreateRecord = {
      ...recZh,
      items: [
        ...recZh.items,
        {
          from: ["密室里有真收据。"],
          item: {
            type: "character",
            id: "shadow-hero",
            name: "暗影替身",
            playable: true,
            secret: true,
            at: "yard",
          },
        },
      ],
    };
    const listSecretPlayZh = formatCreateListing({
      idea: ideaZh,
      record: recWithSecretPlayable,
      withPackages: [quests],
      commands: { dir: "tea-yard" },
    });
    expect(listSecretPlayZh).toContain("[在 院子，主角]");
    expect(listSecretPlayZh).not.toContain("可选主角");
    const listSecretPlayEn = formatCreateListing({
      idea: ideaZh,
      record: {
        ...recWithSecretPlayable,
        package: {
          id: "tea-yard",
          name: "Tea Theater",
          language: "en",
          kind: "world",
          why: "standalone world",
        },
      },
      withPackages: [questsNamed("Quest")],
      commands: { dir: "tea-yard" },
    });
    expect(listSecretPlayEn).toContain("[at 院子, main character]");
    expect(listSecretPlayEn).not.toContain("playable character");
  });

  it("emits neutral interactive command with placeholder hint, accurate not-included wording, and inactiveEffects notice", () => {
    const idea = "# 茶馆\n\n院子在城南。\n";
    const baseRecord: CreateRecord = {
      ideaHash: sha256Hex(idea),
      paragraphHashes: [sha256Hex("# 茶馆"), sha256Hex("院子在城南。")],
      plugins: {},
      package: {
        id: "tea",
        name: "茶馆",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: "yard", from: ["院子在城南。"] },
      suggests: [],
      items: [
        {
          from: ["院子在城南。"],
          item: { type: "place", id: "yard", name: "院子" },
        },
      ],
      nextNumber: 5,
      questions: [
        {
          number: 1,
          question: "起点在哪？",
          why: "未写",
          suggest: "在院子。",
          blocking: true,
        },
      ],
      suggestions: [
        { number: 2, title: "猫", text: "院子里有一只猫。", why: "生动" },
        { number: 3, title: "鸟", text: "檐下有一只鸟。", why: "有趣" },
      ],
      rejected: [],
    };

    // Item 5: neutral command without --defaults / --keep / --drop, plus placeholder hint line!
    const listZh = formatCreateListing({
      idea,
      record: baseRecord,
      commands: { dir: "worlds/tea", modelSlot: "main", configPath: "my.toml" },
    });
    const nextZh = listZh.split("6. 下一步")[1]!;
    expect(nextZh).toContain(
      "处理问题或补充并继续整理：covel create worlds/tea --model main --config my.toml",
    );
    expect(nextZh).not.toMatch(/--model main --config my\.toml\s+--/);
    expect(nextZh).not.toContain("--keep 2");
    expect(nextZh).not.toContain("--drop 3");
    expect(nextZh).toContain('--answer "编号=回答"');
    expect(nextZh).toContain("--keep 编号");
    expect(nextZh).toContain("--drop 编号");
    expect(nextZh).toContain("--defaults");

    const listEn = formatCreateListing({
      idea: "# Tea\n\nYard.\n",
      record: {
        ...baseRecord,
        ideaHash: sha256Hex("# Tea\n\nYard.\n"),
        paragraphHashes: [sha256Hex("# Tea"), sha256Hex("Yard.")],
        package: {
          id: "tea",
          name: "Tea",
          language: "en",
          kind: "world",
          why: "standalone world",
        },
      },
      commands: { dir: "worlds/tea", modelSlot: "main" },
    });
    const nextEn = listEn.split("6. Next steps")[1]!;
    expect(nextEn).toContain("covel create worlds/tea --model main\n");
    expect(nextEn).not.toContain("--keep 2");
    expect(nextEn).toContain('--answer "<n>=<answer>"');
    expect(nextEn).toContain("--keep <n>");
    expect(nextEn).toContain("--drop <n>");
    expect(nextEn).toContain("--defaults");

    // Item 8: playable world with unorganized paragraph, blocking question, and inactiveEffects!
    const pkgFiles = new Map([
      [
        "package.yaml",
        "kind: world\nid: tea\nname: 茶馆\nlanguage: zh-CN\nstart: yard\nsuggests: [quests]\n",
      ],
      [
        "items.yaml",
        [
          "items:",
          "  - { type: place, id: yard, name: 院子 }",
          "  - { type: quest, id: q1, name: 任务, steps: [去院子], reward: 给玩家铜币 }",
        ].join("\n"),
      ],
      [
        "covel.lock.yaml",
        [
          "effects:",
          "  - item: q1",
          "    field: reward",
          "    sentence: 给玩家铜币",
          "    confirmed: true",
          "    effect:",
          "      repeat: once",
          '      do: [{ tell: "ok" }]',
        ].join("\n"),
      ],
    ]);
    const textRewardPlugin = loadPackage(
      new Map([
        [
          "package.yaml",
          [
            "kind: plugin",
            "id: quests",
            "name: 任务",
            "items:",
            "  - type: type",
            "    id: quest",
            "    fields:",
            "      steps: [event]",
            "      reward: text",
          ].join("\n"),
        ],
      ]),
    );
    const insp = inspectRuleLock(pkgFiles, [textRewardPlugin]);
    expect(insp.inactiveEffects).toBe(1);

    const list8Zh = formatCreateListing({
      idea: `${idea}\n新加一段茶客。\n`,
      record: baseRecord,
      inspection: insp,
      commands: { dir: "worlds/tea", modelSlot: "main" },
    });
    expect(list8Zh).toContain("现在玩的内容里还没有这些");
    expect(list8Zh).toContain("答了才会写进去");
    expect(list8Zh).not.toContain("上一版");
    expect(list8Zh).toContain("1 条已译效果现在用不上");

    const readyInactive = assessReadiness(
      {
        inspection: insp,
        withPackages: [textRewardPlugin],
        record: { ...baseRecord, questions: [], suggestions: [] },
      },
      "zh",
    );
    expect(readyInactive.steps).toEqual(["organize"]);
    expect(readyInactive.statusLines.join("\n")).toContain("1 条已译效果");

    const readyEn = assessReadiness(
      {
        inspection: insp,
        record: baseRecord,
        idea: `${idea}\n新加一段茶客。\n`,
      },
      "en",
    );
    const enText = readyEn.statusLines.join("\n");
    expect(enText).toContain("what you play now does not include them yet");
    expect(enText).toContain(
      "what depends on them is written once they are answered",
    );
    expect(enText).not.toContain("previous version");
    expect(enText).toContain("1 translated effect");
  });

  it("lists unmatched plugin table items as material-only, separates inactive effects from rule confirm commands, ignores missing-only inactive effects, and prefixes dash paths with ./", () => {
    const plugV2 = loadPackage(
      new Map([
        [
          "package.yaml",
          [
            "kind: plugin",
            "id: p",
            "name: 任务",
            "items:",
            "  - type: type",
            "    id: quest",
            "    name: 任务",
            "    fields:",
            "      steps: [event]",
            "      goal: text",
          ].join("\n"),
        ],
      ]),
    );
    const idea = "开局在广场，任务是找到银钥匙。\n";
    const worldFiles = new Map([
      [
        "package.yaml",
        "kind: world\nid: sq\nname: 广场\nlanguage: zh-CN\nstart: yard\nsuggests: [p]\n",
      ],
      [
        "items.yaml",
        [
          "items:",
          "  - { type: place, id: yard, name: 广场 }",
          "  - { type: p#quest, id: find-key, name: 找钥匙, steps: [找到银钥匙] }",
        ].join("\n"),
      ],
    ]);
    const inspUnmatched = inspectRuleLock(worldFiles, [plugV2]);
    const recOldHash: CreateRecord = {
      ideaHash: sha256Hex(idea),
      paragraphHashes: [sha256Hex("开局在广场，任务是找到银钥匙。")],
      plugins: { p: "0".repeat(64) },
      package: {
        id: "sq",
        name: "广场",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: "yard", from: ["开局在广场，任务是找到银钥匙。"] },
      suggests: ["p"],
      items: [
        {
          from: ["开局在广场，任务是找到银钥匙。"],
          item: { type: "place", id: "yard", name: "广场" },
        },
        {
          from: ["开局在广场，任务是找到银钥匙。"],
          item: {
            type: "p#quest",
            id: "find-key",
            name: "找钥匙",
            steps: ["找到银钥匙"],
          },
        },
      ],
      nextNumber: 1,
      questions: [],
      suggestions: [],
      rejected: [],
    };
    const readyUnmatched = assessReadiness(
      { inspection: inspUnmatched, withPackages: [plugV2], record: recOldHash },
      "zh",
    );
    expect(readyUnmatched.canOpen).toBe(true);
    expect(readyUnmatched.steps).toEqual(["organize"]);
    const unmatchedText = readyUnmatched.statusLines.join("\n");
    expect(unmatchedText).toContain("「找钥匙」");
    expect(unmatchedText).toContain("只当资料");
    expect(unmatchedText).not.toContain("现在可以玩了");

    // Report #9: reward changed to text, record ALREADY synced with new plugin hash, ordinary rule still pending ->
    // needsOrganize is FALSE, wording says rewrite/switch back, and next steps give confirm command!
    const textRewardPlug = loadPackage(
      new Map([
        [
          "package.yaml",
          [
            "kind: plugin",
            "id: quests",
            "name: 任务",
            "items:",
            "  - type: type",
            "    id: quest",
            "    fields:",
            "      steps: [event]",
            "      reward: text",
          ].join("\n"),
        ],
      ]),
    );
    const syncedHash = computePluginHashes([textRewardPlug]);
    const filesPendingAndInactive = new Map([
      [
        "package.yaml",
        "kind: world\nid: sq\nname: 广场\nlanguage: zh-CN\nstart: yard\nsuggests: [quests]\n",
      ],
      [
        "items.yaml",
        [
          "items:",
          "  - { type: place, id: yard, name: 广场 }",
          "  - { type: quests#quest, id: q1, name: 找钥匙, steps: [找到钥匙], reward: 给玩家铜币 }",
          "  - { type: quests#quest, id: q2, name: 缺译任务, steps: [进屋], reward: 模糊的奖励 }",
          "  - { type: rule, text: 玩家敲钟时，提醒主持人回应。 }",
        ].join("\n"),
      ],
      [
        "covel.lock.yaml",
        [
          "rules:",
          "  - sentence: 玩家敲钟时，提醒主持人回应。",
          "    confirmed: false",
          "    items:",
          "      - { type: trigger, id: bell, event: 玩家敲钟, do: [{ tell: 回应 }] }",
          "effects:",
          "  - item: q1",
          "    field: reward",
          "    sentence: 给玩家铜币",
          "    confirmed: true",
          "    effect: { repeat: once, do: [{ tell: ok }] }",
          "  - item: q2",
          "    field: reward",
          "    sentence: 模糊的奖励",
          "    missing: 没写给多少",
        ].join("\n"),
      ],
    ]);
    const inspSynced = inspectRuleLock(filesPendingAndInactive, [
      textRewardPlug,
    ]);
    // Only q1 has an actual translation; q2 is missing-only and must NOT be counted as translated!
    expect(inspSynced.inactiveEffects).toBe(1);

    const syncedRecord: CreateRecord = {
      ...recOldHash,
      plugins: syncedHash,
      suggests: ["quests"],
    };
    const listingSynced = formatCreateListing({
      idea,
      record: syncedRecord,
      withPackages: [textRewardPlug],
      inspection: inspSynced,
      commands: {
        dir: "-my-world",
        withDirs: ["-plug"],
        modelSlot: "main",
        configPath: "-offline.toml",
      },
    });
    expect(listingSynced).toContain("1 条已译效果现在用不上");
    expect(listingSynced).not.toContain("请重新整理");
    // Pending ordinary rule gets its confirm command AND dash paths get `./` prefix!
    expect(listingSynced).toContain(
      "covel rules ./-my-world --with ./-plug --confirm all --config ./-offline.toml",
    );
    expect(listingSynced).toContain(
      "covel play ./-my-world --with ./-plug --config ./-offline.toml",
    );
  });

  it("detects secret name leaks across whitespace variants in both directions without substring false positives", () => {
    const pkg1 = loadPackage(
      new Map([
        [
          "package.yaml",
          [
            "kind: world",
            "id: w",
            "name: 岛",
            "language: zh-CN",
            "start: dock",
            "items:",
            "  - { type: place, id: dock, name: 码头 }",
            '  - { type: note, id: box, name: "Gold  Box", secret: true, text: 隐秘 }',
            '  - { type: state, id: hint, name: 线索, value: "Gold Box" }',
            '  - { type: state, id: ok1, name: 正常, value: "GoldBox Gold Boxes" }',
          ].join("\n"),
        ],
      ]),
    );
    const leaks1 = findSecretNameLeaks(pkg1);
    expect(leaks1.map((l) => l.itemId)).toEqual(["hint"]);

    const pkg2 = loadPackage(
      new Map([
        [
          "package.yaml",
          [
            "kind: world",
            "id: w",
            "name: 岛",
            "language: zh-CN",
            "start: dock",
            "items:",
            "  - { type: place, id: dock, name: 码头 }",
            '  - { type: note, id: box, name: "Gold Box", secret: true, text: 隐秘 }',
            '  - { type: state, id: hint, name: 线索, value: "Gold\\n\\t  Box" }',
          ].join("\n"),
        ],
      ]),
    );
    const leaks2 = findSecretNameLeaks(pkg2);
    expect(leaks2.map((l) => l.itemId)).toEqual(["hint"]);
  });

  it("uses disk row names (id-disambiguated on duplicates), gives one combined advice sentence for unusable rows with or without rewards, and tags unsettled lines with paragraph numbers or keys (fix-9 #9, #10, #11)", () => {
    const strictPlug = loadPackage(
      new Map([
        [
          "package.yaml",
          [
            "kind: plugin",
            "id: quests",
            "name: 任务插件",
            "items:",
            "  - { type: type, id: quest, name: 任务, fields: { steps: [event], goal: text } }",
          ].join("\n"),
        ],
      ]),
    );

    // #9: disk package still has "灯火" while newer blocked record renamed `q` to "守夜" ->
    //     listing names disk's "灯火", never "守夜"! Same when new record deleted `q`.
    const diskFiles = new Map([
      [
        "package.yaml",
        "kind: world\nid: isle\nname: 岛\nlanguage: zh-CN\nstart: dock\nsuggests: [quests]\n",
      ],
      [
        "items.yaml",
        [
          "items:",
          "  - { type: place, id: dock, name: 码头 }",
          "  - { type: quests#quest, id: q, name: 灯火, steps: [点灯] }",
        ].join("\n"),
      ],
    ]);
    const inspDisk = inspectRuleLock(diskFiles, [strictPlug]);
    const pNew = "守夜到天亮。";
    const pStart = "还没想好从哪开局。";
    const recRenamed: CreateRecord = {
      ideaHash: sha256Hex(`${pNew}\n\n${pStart}`),
      paragraphHashes: [sha256Hex(pNew), sha256Hex(pStart)],
      plugins: computePluginHashes([strictPlug]),
      package: {
        id: "isle",
        name: "岛",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      suggests: ["quests"],
      items: [
        {
          from: [pNew],
          item: {
            type: "quests#quest",
            id: "q",
            name: "守夜",
            steps: ["等到天亮"],
            goal: "守夜",
          },
        },
      ],
      nextNumber: 2,
      questions: [
        {
          number: 1,
          question: "从哪开局？",
          why: "还没定。",
          suggest: "在码头开局。",
          blocking: true,
        },
      ],
      suggestions: [],
      rejected: [],
    };
    const listRenamed = formatCreateListing({
      idea: `${pNew}\n\n${pStart}`,
      record: recRenamed,
      withPackages: [strictPlug],
      inspection: inspDisk,
      commands: { dir: "./isle", withDirs: ["./quests"] },
    });
    const sec1Renamed = listRenamed.split("\n\n")[0]!;
    expect(sec1Renamed).toContain("「灯火」");
    expect(sec1Renamed).not.toContain("「守夜」");
    // #10: even with NO reward, unusable row gets full fix advice in one sentence!
    expect(sec1Renamed).toContain("和插件的表对不上");
    expect(sec1Renamed).toContain("改写那句话");
    expect(sec1Renamed).toContain("换回原来的插件");

    // Deleted from new record -> still names disk's "灯火", not raw "q"!
    const recDeleted: CreateRecord = { ...recRenamed, items: [] };
    const listDeleted = formatCreateListing({
      idea: `${pNew}\n\n${pStart}`,
      record: recDeleted,
      withPackages: [strictPlug],
      inspection: inspDisk,
      commands: { dir: "isle" },
    });
    expect(listDeleted.split("\n\n")[0]).toContain("「灯火」");
    expect(listDeleted.split("\n\n")[0]).not.toContain("「q」");

    // Duplicate disk names ("灯火" on q1 valid + q2 mismatched) -> disambiguates using disk `id` (`灯火（q2）`)!
    const dupDiskFiles = new Map([
      [
        "package.yaml",
        "kind: world\nid: isle\nname: 岛\nlanguage: zh-CN\nstart: dock\nsuggests: [quests]\n",
      ],
      [
        "items.yaml",
        [
          "items:",
          "  - { type: place, id: dock, name: 码头 }",
          "  - { type: quests#quest, id: q1, name: 灯火, steps: [点灯], goal: 守塔 }",
          "  - { type: quests#quest, id: q2, name: 灯火, steps: [再点灯] }",
        ].join("\n"),
      ],
    ]);
    const inspDup = inspectRuleLock(dupDiskFiles, [strictPlug]);
    const readyDup = assessReadiness(
      { inspection: inspDup, withPackages: [strictPlug] },
      "zh",
    );
    const dupText = readyDup.statusLines.join("\n");
    expect(dupText).toContain("「灯火（q2）」");
    expect(dupText).not.toContain("「灯火（q1）」");

    // #11: same-name unsettled entries include paragraph numbers (or key when quoteless / same-paragraph duplicate).
    const uIdea = "码头开局。\n\n堤边有灯。\n\n山上也有灯。";
    const recUnsettled: CreateRecord = {
      ideaHash: sha256Hex(uIdea),
      paragraphHashes: [
        sha256Hex("码头开局。"),
        sha256Hex("堤边有灯。"),
        sha256Hex("山上也有灯。"),
      ],
      unsettled: [
        {
          key: "!1",
          type: "thing",
          name: "灯",
          reason: 'items[0]: requires a valid "id"',
          from: ["堤边有灯。"],
        },
        {
          key: "!2",
          type: "thing",
          name: "灯",
          reason: 'items[0]: requires a valid "id"',
          from: ["山上也有灯。"],
        },
        {
          key: "!3",
          type: "thing",
          name: "灯",
          reason: "bad shape",
          from: [],
        },
      ],
      nextUnsettled: 4,
      plugins: {},
      package: {
        id: "isle",
        name: "岛",
        language: "zh-CN",
        kind: "world",
        why: "独立世界",
      },
      start: { item: "dock", from: ["码头开局。"] },
      suggests: [],
      items: [
        {
          from: ["码头开局。"],
          item: { type: "place", id: "dock", name: "码头" },
        },
      ],
      nextNumber: 1,
      questions: [],
      suggestions: [],
      rejected: [],
    };
    const uList = formatCreateListing({
      idea: uIdea,
      record: recUnsettled,
      inspection: inspectRuleLock(derivePackageFiles(recUnsettled)),
      commands: { dir: "isle" },
    });
    const uSec1 = uList.split("\n\n")[0]!;
    expect(uSec1).toContain("没有收下「灯」（第 2 段）：");
    expect(uSec1).toContain("没有收下「灯」（第 3 段）：");
    expect(uSec1).toContain("没有收下「灯」（!3）：");
  });
});
