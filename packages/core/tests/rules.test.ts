import { describe, expect, it } from "vitest";
import {
  buildEffectSystemPrompt,
  buildTranslateSystemPrompt,
} from "../src/rules/prompt.js";
import {
  buildLibrary,
  confirmRules,
  describeRule,
  describeRuleItems,
  formatDuplicateGiveHints,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  openGame,
  pickPlainLanguage,
  translateRules,
  type LoadedPackage,
  type PackageFiles,
  type StateItem,
  type TriggerItem,
} from "../src/index.js";
import { formatRuleLock } from "../src/items/index.js";
import { openRuleLock } from "../src/rules/lock.js";
import { memoryStore, scriptedModel, silentJudge } from "../src/testing.js";
import { keep } from "./helpers.js";

function files(entries: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(entries));
}

function harborFiles(extra: Record<string, string> = {}): Map<string, string> {
  return files({
    "package.yaml": [
      "kind: world",
      "id: mist-harbor",
      "name: 雾港",
      "language: zh-CN",
      "start: pier",
    ].join("\n"),
    "places.yaml": [
      "type: place",
      "items:",
      "  - { id: pier, name: 码头, text: 雾气漫过石阶。 }",
      "  - { id: lighthouse, name: 灯塔, text: 岬角上的旧灯塔。 }",
    ].join("\n"),
    "characters.yaml": [
      "type: character",
      "items:",
      "  - { id: mara, name: 玛拉, at: pier, text: 守灯人。 }",
      "  - { id: lin-cheng, name: 林澄, at: pier, text: 渡船船长。 }",
    ].join("\n"),
    "things.yaml": [
      "type: thing",
      "items:",
      "  - { id: lamp, name: 航标灯, stock: { player: 1 }, by: owner }",
      "  - { id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }",
      "  - { id: coin, name: 铜币, stock: { mara: 10 } }",
    ].join("\n"),
    "states.yaml": [
      "type: state",
      "items:",
      "  - { id: tide, name: 潮水, value: 落, options: [落, 涨] }",
      "  - { id: sky, name: 天色, value: 晴, options: [晴, 雨, 雾] }",
      "  - { id: lamp-oil, name: 灯油, value: 40, min: 0, max: 100 }",
      "  - { id: harbor-open, name: 航道开放, value: true }",
      "  - { id: trust, name: 信任, each: character, value: 0, min: -5, max: 5 }",
    ].join("\n"),
    "secret-note.md":
      "---\nid: clock-truth\nname: 钟楼真相\nsecret: true\n---\n钟表停在三点。",
    ...extra,
  });
}

async function translateAndMerge(
  pkgFiles: PackageFiles,
  model: Parameters<typeof translateRules>[0]["model"],
  withPackages?: readonly LoadedPackage[],
) {
  const tr = await translateRules({ files: pkgFiles, withPackages, model });
  const merged = mergeRuleLock({
    files: pkgFiles,
    withPackages,
    translations: tr.translations,
  });
  expect(merged.ok).toBe(true);
  if (!merged.ok) throw new Error(merged.error);
  return { ...tr, ...merged };
}

describe("rule reading (Markdown, YAML, limits, deduplication)", () => {
  it("keeps loading unchanged for packages without rules", () => {
    const pkg = loadPackage(harborFiles());
    expect(pkg.problems).toEqual([]);
    expect(pkg.rules).toEqual([]);
    expect(pkg.items.map((i) => i.id)).toContain("pier");
    expect(pkg.items.map((i) => i.id)).toContain("lamp");
  });

  it("reads Markdown rules with deeper-indented sub-bullets, extra prefixes, setext headings, dividers, and notices extra fields", () => {
    const pkg = loadPackage(
      harborFiles({
        "rules.md": [
          "---",
          "type: rule",
          "id: ignored-id",
          "author: someone",
          "---",
          "",
          "港口规则",
          "======",
          "",
          "- 玩家请求林澄开船时：",
          "  - 说得诚恳，信任加一",
          "  - 出言威胁，信任减二",
          "+ 1.5 公里外起雾时不能开船。",
          "• 每次涨潮有三成概率出事。",
          "1) 半角右括号编号。",
          "1、顿号编号。",
          "1．全角点编号。",
          "（1）中文括号编号。",
          "---",
          "===",
          "  * 同样缩进一",
          "  * 同样缩进二",
        ].join("\n"),
        // Rules do not occupy IDs, so items named "rules" or "ignored-id" are allowed.
        "extra.yaml":
          "items:\n  - { id: rules, text: ok }\n  - { id: ignored-id, text: ok }\n",
      }),
    );

    expect(pkg.rules.map((r) => [r.line, r.sentence])).toEqual([
      [10, "玩家请求林澄开船时： 说得诚恳，信任加一 出言威胁，信任减二"],
      [13, "1.5 公里外起雾时不能开船。"],
      [14, "每次涨潮有三成概率出事。"],
      [15, "半角右括号编号。"],
      [16, "顿号编号。"],
      [17, "全角点编号。"],
      [18, "中文括号编号。"],
      [21, "同样缩进一"],
      [22, "同样缩进二"],
    ]);
    expect(pkg.items.some((i) => i.id === "rules")).toBe(true);
    expect(pkg.items.some((i) => i.id === "ignored-id")).toBe(true);
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "rules.md",
        line: 3,
        field: "id",
      }),
    );
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "rules.md",
        line: 4,
        field: "author",
      }),
    );
    expect(pkg.problems.filter((p) => p.level === "error")).toEqual([]);
  });

  it("reads YAML rules, collapses multiline whitespace, deduplicates, enforces 300-char and 200-rule limits, and loads rules atomically", () => {
    const pkg = loadPackage(
      harborFiles({
        "rules.yaml": [
          "type: rule",
          "secret: true",
          "items:",
          "  - text: |\n      玩家撒谎时\n      记一次。",
          "    note: extra-field",
          "  - text: '  玩家撒谎时  记一次。  '",
          `  - text: "${"长".repeat(301)}"`,
          "  - text: 公开的规则。",
          "    secret: false",
          "  - secret: true",
        ].join("\n"),
        // Rule 2 has one valid trigger AND one invalid `type: note` item -> NEITHER should load!
        [LOCK_FILE]: formatRuleLock({
          rules: [
            {
              sentence: "公开的规则。",
              confirmed: true,
              items: [
                {
                  type: "trigger",
                  id: "good-t",
                  when: { sky: "雾" },
                  forbid: "开船",
                },
                { type: "note", id: "bad-note", text: "not allowed" },
              ],
            },
          ],
          effects: [],
        }),
      }),
    );

    expect(pkg.rules.map((r) => [r.sentence, r.secret])).toEqual([
      ["玩家撒谎时 记一次。", true],
      ["公开的规则。", false],
    ]);
    // Atomic per-rule loading: because `bad-note` failed readItem, `good-t` is NOT loaded either.
    expect(pkg.items.some((i) => i.id === "good-t")).toBe(false);
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "rules.yaml",
        field: "note",
      }),
    );
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "rules.yaml",
        message: expect.stringContaining("duplicate rule sentence"),
      }),
    );
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        file: "rules.yaml",
        message: expect.stringContaining("300 characters"),
      }),
    );
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        file: "rules.yaml",
        field: "text",
      }),
    );

    // 200-rule cap per package.
    const many = Array.from(
      { length: 205 },
      (_, i) => `- 规则第 ${i + 1} 条。`,
    );
    const capped = loadPackage(
      harborFiles({
        "many.md": `---\ntype: rule\n---\n${many.join("\n")}\n`,
      }),
    );
    expect(capped.rules).toHaveLength(200);
    expect(capped.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        file: "many.md",
        line: 204,
        message: expect.stringContaining("200 rules"),
      }),
    );
  });

  it("reports an error and disables all rules on a broken covel.lock.yaml while refusing --model and --confirm", async () => {
    const base = {
      "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
    };
    const brokenCases: readonly [string, string][] = [
      ["bad YAML syntax", "rules: [unclosed\n"],
      ["not a mapping", "- just a list\n"],
      ["missing rules key", "other: []\n"],
      [
        "both items and missing",
        "rules:\n  - sentence: 雾大时不能开船。\n    missing: nope\n    items:\n      - { type: trigger, id: t, when: { sky: 雾 }, forbid: 开船 }\n",
      ],
      [
        "missing confirmed: true",
        "rules:\n  - sentence: 雾大时不能开船。\n    confirmed: true\n    missing: nope\n",
      ],
      [
        "empty items",
        "rules:\n  - sentence: 雾大时不能开船。\n    confirmed: true\n    items: []\n",
      ],
    ];

    for (const [label, lockText] of brokenCases) {
      const brokenFiles = harborFiles({ ...base, [LOCK_FILE]: lockText });
      const pkg = loadPackage(brokenFiles);
      expect(
        pkg.problems.some((p) => p.level === "error" && p.file === LOCK_FILE),
        label,
      ).toBe(true);
      expect(pkg.rules, label).toHaveLength(1);
      expect(pkg.rules[0]?.status, label).toBe("untranslated");
      expect(
        pkg.items.some((i) => i.id === "pier"),
        label,
      ).toBe(true);
      expect(
        pkg.items.some((i) => i.type === "trigger"),
        label,
      ).toBe(false);

      // Broken lock refuses translateRules BEFORE calling model and refuses confirmRules.
      const unusedModel = scriptedModel([]);
      await expect(
        translateRules({ files: brokenFiles, model: unusedModel }),
        label,
      ).rejects.toThrow(/Fix or delete covel\.lock\.yaml/);
      expect(unusedModel.requests).toHaveLength(0);
      expect(confirmRules(brokenFiles, "all").ok, label).toBe(false);
    }
  });
});

describe("translateRules, mergeRuleLock, confirmRules and live play", () => {
  const SPEC_RULES_MD = [
    "---",
    "type: rule",
    "---",
    "",
    "- 玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。",
    "- 每次涨潮有三成概率，一条没人的渡船撞上木桩。",
    "- 雾大时不能开船。",
  ].join("\n");

  const specTranslationReply = {
    toolCalls: [
      {
        name: "translate",
        input: {
          results: [
            {
              rule: 1,
              items: [
                {
                  type: "trigger",
                  id: "exchange",
                  name: "还灯换钥匙",
                  event: "玩家把航标灯还给玛拉",
                  repeat: "once",
                  do: [
                    { give: { thing: "lamp", from: "player", to: "mara" } },
                    { give: { thing: "key", from: "mara", to: "player" } },
                  ],
                },
              ],
            },
            {
              rule: 2,
              items: [
                {
                  type: "trigger",
                  id: "drifting-boat",
                  when: { tide: "涨" },
                  chance: 0.3,
                  do: [{ tell: "一条没人的渡船撞上木桩。" }],
                },
              ],
            },
            {
              rule: 3,
              items: [
                {
                  type: "trigger",
                  id: "fog-stops-boats",
                  when: { sky: "雾" },
                  forbid: "开船出港",
                },
              ],
            },
          ],
        },
      },
    ],
  };

  it("runs the three SPEC sentences from translation through confirmation into live gameplay without exposing original sentences to the host", async () => {
    const pkgFiles = harborFiles({ "rules.md": SPEC_RULES_MD });
    const model = scriptedModel([specTranslationReply]);

    const translated = await translateAndMerge(pkgFiles, model);
    model.assertDone();
    expect(translated.attempted).toBe(3);
    expect(translated.package.rules.map((r) => r.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);

    // Prompt carries the package inventory (ids, display names, stock, locations, state values).
    const systemPrompt = model.requests[0]!.messages[0]!.text;
    expect(systemPrompt).toContain("lamp (航标灯)");
    expect(systemPrompt).toContain("opening stock: player: 1");
    expect(systemPrompt).toContain("mara (玛拉)");
    expect(systemPrompt).toContain("at: pier (码头)");
    expect(systemPrompt).toContain("tide (潮水)");
    expect(systemPrompt).toContain("clock-truth (钟楼真相)");

    // Unconfirmed rules do NOT enter the library and do NOT take effect.
    const pendingFiles = new Map([
      ...pkgFiles,
      [LOCK_FILE, translated.lockYaml],
    ]);
    const pendingLib = buildLibrary([loadPackage(pendingFiles)]);
    expect(
      [...pendingLib.items.values()].filter((i) => i.type === "trigger"),
    ).toHaveLength(0);

    // Confirm all three rules.
    const confirmed = confirmRules(pendingFiles, "all");
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.confirmed).toEqual([1, 2, 3]);
    expect(confirmed.package.rules.map((r) => r.status)).toEqual([
      "confirmed",
      "confirmed",
      "confirmed",
    ]);

    const confirmedFiles = new Map([
      ...pkgFiles,
      [LOCK_FILE, confirmed.lockYaml],
    ]);
    const confirmedPkg = loadPackage(confirmedFiles);
    expect(confirmedPkg.problems).toEqual([]);
    const lib = buildLibrary([confirmedPkg]);
    expect(lib.problems).toEqual([]);

    // Generated triggers do NOT carry the author's original sentence in `text`.
    const ex = lib.items.get("mist-harbor#exchange") as TriggerItem;
    expect(ex.text).toBe("");
    expect(ex.source).toEqual({ file: "rules.md", line: 5 });

    const host = scriptedModel([
      {
        toolCalls: [
          {
            name: "change",
            input: { changes: [{ state: "sky", set: "雾", why: "起雾" }] },
          },
        ],
      },
      "浓雾笼罩了码头。",
      {
        toolCalls: [
          { name: "settle", input: { events: [{ event: "exchange" }] } },
        ],
      },
      {
        toolCalls: [
          {
            name: "change",
            input: {
              changes: [{ state: "tide", set: "涨", why: "潮水上涨" }],
            },
          },
        ],
      },
      "玛拉收下航标灯，把铜钥匙递给你。",
      "木桩边漂来一条空船。",
    ]);
    const keeper = scriptedModel([
      keep("开场起雾"),
      keep("还灯换钥匙并涨潮"),
      keep("空渡船撞桩"),
    ]);

    const game = await openGame({
      id: "spec-rules-game",
      packages: [confirmedPkg],
      store: memoryStore(),
      models: { host, keeper, judge: silentJudge },
      random: () => 0.2,
    });

    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "把航标灯还给玛拉" }])
    ).settled;

    // Host never receives the original author sentences ("只给一次" / "有三成概率"), only the translated triggers.
    const allHostText = host.requests
      .flatMap((r) => r.messages.map((m) => m.text))
      .join("\n");
    expect(allHostText).not.toContain("只给一次");
    expect(allHostText).not.toContain("有三成概率");

    const turn2User = host.requests[2]!.messages.at(-1)!.text;
    expect(turn2User).toContain("# Not now");
    expect(turn2User).toContain("开船出港");
    expect(turn2User).toContain("玩家把航标灯还给玛拉");

    expect(game.view().things.map((t) => `${t.thing.id}x${t.count}`)).toEqual([
      "keyx1",
    ]);

    const turn2ToolReply = host.requests[4]!.messages.filter(
      (m) => m.role === "tool",
    )
      .map((m) => m.text)
      .join("\n");
    expect(turn2ToolReply).toContain("一条没人的渡船撞上木桩。");

    await (
      await game.play([{ text: "看看码头" }])
    ).settled;
    const turn3User = host.requests[5]!.messages.at(-1)!.text;
    expect(turn3User).not.toContain("玩家把航标灯还给玛拉");
    host.assertDone();
    keeper.assertDone();
  });

  it("invalidates only a modified sentence, preserves stale lock entries on package read errors, and re-translates confirmed rules broken by world changes", async () => {
    const pkgFiles = harborFiles({ "rules.md": SPEC_RULES_MD });
    const first = await translateAndMerge(
      pkgFiles,
      scriptedModel([specTranslationReply]),
    );
    const conf = confirmRules(
      new Map([...pkgFiles, [LOCK_FILE, first.lockYaml]]),
      "all",
    );
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;

    // 1. Source file error (`secret: wrong` fails loading rules.md): merge/confirm refuse without touching lock!
    const badSourceFiles = harborFiles({
      "rules.md": "---\ntype: rule\nsecret: wrong\n---\n- 雾大时不能开船。\n",
      [LOCK_FILE]: conf.lockYaml,
    });
    const refused = mergeRuleLock({
      files: badSourceFiles,
      translations: new Map(),
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toContain("rules.md");
    }

    // 2. Change one character in rule 1 -> rule 1 becomes untranslated, rules 2 & 3 remain confirmed.
    const editedMd = SPEC_RULES_MD.replace("铜钥匙", "铜币");
    const editedFiles = harborFiles({
      "rules.md": editedMd,
      [LOCK_FILE]: conf.lockYaml,
    });
    const loaded = loadPackage(editedFiles);
    expect(loaded.rules.map((r) => r.status)).toEqual([
      "untranslated",
      "confirmed",
      "confirmed",
    ]);
    expect(loaded.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: LOCK_FILE,
        message: expect.stringContaining("no longer matches"),
      }),
    );

    const reModel = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "trigger",
                      id: "exchange-coin",
                      event: "玩家把航标灯还给玛拉",
                      repeat: "once",
                      do: [
                        { give: { thing: "lamp", from: "player", to: "mara" } },
                        { give: { thing: "coin", from: "mara", to: "player" } },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);
    const retranslated = await translateAndMerge(editedFiles, reModel);
    reModel.assertDone();
    expect(retranslated.attempted).toBe(1);
    expect(retranslated.lockYaml.match(/sentence:/g)).toHaveLength(3);
    expect(retranslated.package.rules.map((r) => r.status)).toEqual([
      "pending",
      "confirmed",
      "confirmed",
    ]);

    // 3. Delete `lamp` from things.yaml -> error points at rules.md:5, confirmRules refuses broken pending rule,
    //    and translateRules automatically re-translates the broken confirmed/pending rule!
    const brokenWorld = harborFiles({
      "things.yaml": [
        "type: thing",
        "items:",
        "  - { id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }",
        "  - { id: beacon, name: 航标灯, stock: { player: 1 }, by: owner }",
      ].join("\n"),
      "rules.md": SPEC_RULES_MD,
      [LOCK_FILE]: conf.lockYaml,
    });
    const lib = buildLibrary([loadPackage(brokenWorld)]);
    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        file: "rules.md",
        line: 5,
        item: "exchange",
        message: expect.stringContaining('"lamp"'),
      }),
    );
    expect(
      lib.problems.some((p) => p.level === "error" && p.file === LOCK_FILE),
    ).toBe(false);

    // Re-translating picks up the broken confirmed rule 1 (and skips valid confirmed rules 2 & 3) and returns it to pending.
    const fixModel = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "trigger",
                      id: "exchange",
                      event: "玩家把航标灯还给玛拉",
                      repeat: "once",
                      do: [
                        {
                          give: { thing: "beacon", from: "player", to: "mara" },
                        },
                        { give: { thing: "key", from: "mara", to: "player" } },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);
    const fixed = await translateAndMerge(brokenWorld, fixModel);
    fixModel.assertDone();
    expect(fixed.attempted).toBe(1);
    expect(fixed.package.rules.map((r) => r.status)).toEqual([
      "pending",
      "confirmed",
      "confirmed",
    ]);
  });

  it("sends back a counter that repeats a state of the package", async () => {
    const oilRule = (...items: object[]) => ({
      toolCalls: [
        { name: "translate", input: { results: [{ rule: 1, items }] } },
      ],
    });
    const trigger = {
      type: "trigger",
      id: "refill",
      event: "玩家添了灯油",
      do: [{ add: { "lamp-oil": 5 } }],
    };
    const model = scriptedModel([
      oilRule({ type: "state", id: "oil", name: "灯油", value: 0 }, trigger),
      oilRule(trigger),
    ]);
    const res = await translateAndMerge(
      harborFiles({
        "rules.yaml": "type: rule\nitems:\n  - text: 玩家添灯油时，灯油加 5。",
      }),
      model,
    );
    model.assertDone();
    expect(model.requests[1]!.messages.at(-1)!.text).toContain(
      'there already is a state "lamp-oil"',
    );
    expect(res.package.rules.map((r) => r.items.length)).toEqual([1]);
  });

  it("notes when two rules hand over the same thing", () => {
    const giveKey = (id: string, event: string) => ({
      sentence: `${event}时，玛拉把铜钥匙交给玩家。`,
      confirmed: false,
      items: [
        {
          type: "trigger",
          id,
          event,
          repeat: "once",
          do: [{ give: { thing: "key", from: "mara", to: "player" } }],
        },
      ],
    });
    const rules = [
      giveKey("by-lamp", "玩家还了航标灯"),
      giveKey("by-tale", "玩家讲完故事"),
    ];
    const inspection = inspectRuleLock(
      harborFiles({
        "rules.yaml": JSON.stringify({
          type: "rule",
          items: rules.map((r) => ({ text: r.sentence })),
        }),
        [LOCK_FILE]: formatRuleLock({ rules, effects: [] }),
      }),
    );
    expect(formatDuplicateGiveHints(inspection, "zh")).toEqual([
      expect.stringMatching(/第 1 条和第 2 条.*铜钥匙 ×1/),
    ]);
  });

  it("checks each rule in isolation (rejects cross-rule counters, missing state value, self-reveal, << YAML merge, and per-item non-JSON) and retries once", async () => {
    // Two rules on the same line of a JSON file, plus a third rule on another line.
    const pkgFiles = harborFiles({
      "rules.json": JSON.stringify({
        type: "rule",
        items: [
          { text: "雾大时不能开船。" },
          { text: "船票丢了就不能上船。" },
          { text: "敲门三次后公开钟楼真相。" },
        ],
      }),
    });

    // Build a 35-level nested object to exceed toJson's depth limit on rule 2 ONLY.
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 35; i++) deep = { nested: deep };

    const model = scriptedModel([
      // Attempt 1:
      // - Rule 1 has `"<<": "oops"` (covel.lock.yaml error) -> caught by the check!
      // - Rule 2 has 35-level deep object -> per-item toJson fails ONLY rule 2, NOT rules 1 & 3!
      // - Rule 3 creates counter without `value` AND reveals its own counter -> BOTH caught by the check!
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "trigger",
                      id: "fog-ban",
                      when: { sky: "雾" },
                      forbid: "开船",
                      "<<": "oops",
                    },
                  ],
                },
                {
                  rule: 2,
                  items: [{ type: "trigger", id: "deep-t", deep }],
                },
                {
                  rule: 3,
                  items: [
                    {
                      type: "state",
                      id: "knocks",
                      name: "敲门次数",
                      kind: "number",
                    },
                    {
                      type: "trigger",
                      id: "knock-3",
                      when: { knocks: { min: 3 } },
                      do: [{ reveal: "knocks" }],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      // Attempt 2:
      // - Rule 1 fixed cleanly!
      // - Rule 2 still broken (`unknown thing "ticket"`) -> recorded as missing with author-language prefix!
      // - Rule 3 fixed with value: 0 and revealing `clock-truth` (author secret note)!
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "trigger",
                      id: "fog-ban",
                      when: { sky: "雾" },
                      forbid: "开船",
                    },
                  ],
                },
                {
                  rule: 2,
                  items: [
                    {
                      type: "trigger",
                      id: "no-ticket",
                      when: { has: { who: "player", thing: "ticket", max: 0 } },
                      forbid: "上船",
                    },
                  ],
                },
                {
                  rule: 3,
                  items: [
                    {
                      type: "state",
                      id: "knocks",
                      name: "敲门次数",
                      value: 0,
                      min: 0,
                    },
                    {
                      type: "trigger",
                      id: "count-knock",
                      event: "玩家敲门",
                      do: [{ add: { knocks: 1 } }],
                    },
                    {
                      type: "trigger",
                      id: "knock-3",
                      when: { knocks: { min: 3 } },
                      repeat: "once",
                      do: [{ reveal: "clock-truth" }],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);

    const res = await translateAndMerge(pkgFiles, model);
    model.assertDone();
    const retryMsg = model.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(retryMsg).toContain("YAML merging with << is not supported");
    expect(retryMsg).toContain("nested too deeply");
    expect(retryMsg).toContain('needs a "value" to start with');
    expect(retryMsg).toContain('cannot "reveal" the hidden state');

    expect(res.package.rules.map((r) => r.status)).toEqual([
      "pending",
      "missing",
      "pending",
    ]);
    expect(res.package.rules[1]?.missing).toContain(
      "没译成。把这句话写得更具体，或者拆成两句，再试一次。",
    );
    expect(res.package.rules[1]?.missing).toContain("ticket");

    // Cross-rule counter isolation: another rule cannot refer to `knocks`.
    const lock = openRuleLock(
      new Map([...pkgFiles, [LOCK_FILE, res.lockYaml]]),
    );
    if (!lock.ok) throw new Error(lock.error);
    const crossErrs = lock.check(lock.sentences[0]!, {
      kind: "rule",
      items: [
        {
          type: "trigger",
          id: "peek-knocks",
          when: { knocks: { min: 1 } },
          do: [{ tell: "偷看" }],
        },
      ],
    });
    expect(crossErrs.some((e) => e.includes('"knocks"'))).toBe(true);
  });

  it("asks once more about a rule that waits for something no rule ever sets, keeps it when nothing better comes, and says so", async () => {
    const pkgFiles = harborFiles({
      "letter.yaml":
        "type: state\nitems: [{ id: letter-read, name: 看过信, value: false, by: owner }]\n",
      "rules.md":
        "---\ntype: rule\n---\n- 玩家看过信时，知道钟停的原因。\n- 玩家看过信之后告诉玛拉时，玛拉打开航道。\n",
    });
    const waits = {
      rule: 1,
      items: [
        {
          type: "trigger",
          id: "read",
          when: { "letter-read": true },
          do: [{ reveal: "clock-truth" }],
        },
      ],
    };
    const tells = {
      rule: 2,
      items: [
        {
          type: "trigger",
          id: "told",
          event: "玩家把信的事告诉玛拉",
          when: { "letter-read": true },
          do: [{ set: { "harbor-open": true } }],
        },
      ],
    };
    const happens = {
      rule: 1,
      items: [
        {
          type: "trigger",
          id: "read",
          event: "玩家看了信",
          do: [{ set: { "letter-read": true } }, { reveal: "clock-truth" }],
        },
      ],
    };
    const translate = (...results: unknown[]) => ({
      toolCalls: [{ name: "translate", input: { results } }],
    });

    const helped = scriptedModel([
      translate(waits, tells),
      translate(happens, tells),
    ]);
    const good = await translateAndMerge(pkgFiles, helped);
    helped.assertDone();
    expect(
      helped.requests[1]!.messages.find((m) => m.role === "tool")!.text,
    ).toContain('waits for "mist-harbor#letter-read"');
    const goodFiles = new Map([...pkgFiles, [LOCK_FILE, good.lockYaml]]);
    expect(good.package.rules.map((r) => r.status)).toEqual([
      "pending",
      "pending",
    ]);
    expect(inspectRuleLock(goodFiles).findings.size).toBe(0);

    const stubborn = scriptedModel([
      translate(waits, tells),
      translate(waits, tells),
    ]);
    const bad = await translateAndMerge(pkgFiles, stubborn);
    stubborn.assertDone();
    expect(bad.package.rules.map((r) => r.status)).toEqual([
      "pending",
      "pending",
    ]);
    const found = inspectRuleLock(
      new Map([...pkgFiles, [LOCK_FILE, bad.lockYaml]]),
    ).findings;
    expect([...found.values()].map((f) => f.errors)).toEqual([[], []]);
    expect(
      describeRule(bad.package.rules[0]!, {
        library: buildLibrary([bad.package]),
        packageId: "mist-harbor",
        stuck: found.get(0)?.stuck,
      }).split("\n"),
    ).toContain(
      "注意：这条规则不会发生。它在等「看过信」变成要求的样子，但没有哪条能发生的规则会这样改。",
    );
  });

  it("renames colliding IDs once in sentence order without rewriting reveal, avoiding author/lock/referenced/self names", async () => {
    const sentences = [
      "玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。",
      "敲门三次后公开钟楼真相。",
      ...Array.from({ length: 10 }, (_, i) => `第 ${i + 3} 条雾天规则。`),
    ];
    const pkgFiles = harborFiles({
      "extra.yaml": [
        "items:",
        "  - { id: exchange, text: existing note named exchange }",
        "  - { id: lies, text: existing note named lies }",
      ].join("\n"),
      "rules.md": `---\ntype: rule\n---\n${sentences.map((s) => `- ${s}`).join("\n")}\n`,
    });

    const model = scriptedModel([
      // Batch 1 (10 rules):
      // - Rule 1 collides with author `exchange`
      // - Rule 2 names its counter `clock-truth` (colliding with secret note!) AND has `reveal: clock-truth`!
      //   `renameRuleItems` must rename counter -> `clock-truth-2`, update `when`/`add` -> `clock-truth-2`,
      //   and NEVER rewrite `reveal: clock-truth`!
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "trigger",
                      id: "exchange",
                      event: "玩家把航标灯还给玛拉",
                      repeat: "once",
                      do: [
                        { give: { thing: "lamp", from: "player", to: "mara" } },
                        { give: { thing: "key", from: "mara", to: "player" } },
                      ],
                    },
                  ],
                },
                {
                  rule: 2,
                  items: [
                    {
                      type: "state",
                      id: "clock-truth",
                      name: "敲门次数",
                      value: 0,
                      min: 0,
                    },
                    {
                      type: "trigger",
                      id: "count-knock",
                      event: "玩家敲门",
                      do: [{ add: { "clock-truth": 1 } }],
                    },
                    {
                      type: "trigger",
                      id: "third-knock",
                      when: { "clock-truth": { min: 3 } },
                      repeat: "once",
                      do: [{ reveal: "clock-truth" }],
                    },
                  ],
                },
                ...Array.from({ length: 8 }, (_, i) => ({
                  rule: i + 3,
                  items: [
                    {
                      type: "trigger",
                      id: "fog-rule",
                      when: { sky: "雾" },
                      forbid: `禁止行为 ${i + 3}`,
                    },
                  ],
                })),
              ],
            },
          },
        ],
      },
      // Batch 2 (2 rules): ALSO uses `fog-rule` and counter `lies` (cross-batch collision).
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "trigger",
                      id: "fog-rule",
                      when: { sky: "雾" },
                      forbid: "禁止行为 11",
                    },
                  ],
                },
                {
                  rule: 2,
                  items: [
                    {
                      type: "state",
                      id: "lies",
                      name: "林澄撒谎次数",
                      value: 0,
                      min: 0,
                    },
                    {
                      type: "trigger",
                      id: "count-lie",
                      event: "玩家对林澄撒谎",
                      do: [{ add: { lies: 1 } }],
                    },
                    {
                      type: "trigger",
                      id: "third-lie",
                      when: { lies: { min: 3 } },
                      repeat: "once",
                      do: [{ tell: "林澄不再载你。" }],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);

    const res = await translateAndMerge(pkgFiles, model);
    model.assertDone();
    expect(res.package.rules.every((r) => r.status === "pending")).toBe(true);

    const conf = confirmRules(
      new Map([...pkgFiles, [LOCK_FILE, res.lockYaml]]),
      "all",
    );
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;
    const lib = buildLibrary([conf.package]);
    expect(lib.problems).toEqual([]);

    expect(conf.package.rules[0]!.items[0]!.id).toBe("exchange-2");

    // Rule 2: counter renamed `clock-truth-2`, `add` & `when` updated to `clock-truth-2`, `reveal` STILL `clock-truth`!
    const r2 = conf.package.rules[1]!.items;
    expect(r2[0]!.id).toBe("clock-truth-2");
    expect((r2[1] as TriggerItem).outcomes[0]!.do[0]).toMatchObject({
      kind: "add",
      state: "clock-truth-2",
    });
    expect((r2[2] as TriggerItem).when).toEqual({
      state: "clock-truth-2",
      test: { min: 3 },
      field: "when.clock-truth-2",
    });
    expect((r2[2] as TriggerItem).outcomes[0]!.do[0]).toMatchObject({
      kind: "reveal",
      item: "clock-truth",
    });

    // Rule 12: counter `lies` -> `lies-2` (no double suffix).
    const r12 = conf.package.rules[11]!.items;
    expect(r12[0]!.id).toBe("lies-2");
    expect((r12[1] as TriggerItem).outcomes[0]!.do[0]).toMatchObject({
      kind: "add",
      state: "lies-2",
    });
  });

  it("supports counting 3 times in a live game and keeps secret rules out of keeper prompts and player views", async () => {
    const pkgFiles = harborFiles({
      "secret-rules.md": [
        "---",
        "type: rule",
        "secret: true",
        "---",
        "- 玩家对玛拉撒谎三次时，暗中关闭航道，只发生一次。",
      ].join("\n"),
    });
    const model = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "state",
                      id: "lie-count",
                      name: "暗线撒谎计数",
                      value: 0,
                      min: 0,
                    },
                    {
                      type: "trigger",
                      id: "count-lie",
                      name: "暗线记撒谎",
                      event: "玩家对玛拉撒谎",
                      do: [{ add: { "lie-count": 1 } }],
                    },
                    {
                      type: "trigger",
                      id: "third-lie",
                      name: "第三次撒谎暗线",
                      when: { "lie-count": { min: 3 } },
                      repeat: "once",
                      do: [{ set: { "harbor-open": false } }],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);

    const tr = await translateAndMerge(pkgFiles, model);
    const conf = confirmRules(
      new Map([...pkgFiles, [LOCK_FILE, tr.lockYaml]]),
      "all",
    );
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;

    const lib = buildLibrary([conf.package]);
    expect(lib.problems).toEqual([]);
    const counter = lib.items.get("mist-harbor#lie-count") as StateItem;
    expect(counter.secret).toBe(true);
    expect(counter.byOwner).toBe(true);
    expect(lib.items.get("mist-harbor#count-lie")?.secret).toBe(true);

    const host = scriptedModel([
      "你踏上码头。",
      {
        toolCalls: [
          { name: "settle", input: { events: [{ event: "count-lie" }] } },
        ],
      },
      "第一次撒谎。",
      {
        toolCalls: [
          { name: "settle", input: { events: [{ event: "count-lie" }] } },
        ],
      },
      "第二次撒谎。",
      {
        toolCalls: [
          { name: "settle", input: { events: [{ event: "count-lie" }] } },
        ],
      },
      "第三次撒谎。",
    ]);
    const keeper = scriptedModel([
      keep("开场"),
      keep("第一次"),
      keep("第二次"),
      keep("第三次"),
    ]);
    const store = memoryStore();
    const game = await openGame({
      id: "secret-counter-game",
      packages: [conf.package],
      store,
      models: { host, keeper, judge: silentJudge },
    });

    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "撒谎 1" }])
    ).settled;
    expect(game.view().values["mist-harbor#harbor-open"]).toBe(true);
    await (
      await game.play([{ text: "撒谎 2" }])
    ).settled;
    expect(game.view().values["mist-harbor#harbor-open"]).toBe(true);
    await (
      await game.play([{ text: "撒谎 3" }])
    ).settled;
    expect(game.view().values["mist-harbor#harbor-open"]).toBe(false);

    expect(game.view().values["mist-harbor#lie-count"]).toBeUndefined();
    const keeperText = keeper.requests
      .flatMap((r) => r.messages.map((m) => m.text))
      .join("\n");
    expect(keeperText).not.toContain("lie-count");
    expect(keeperText).not.toContain("暗线撒谎计数");
    expect(keeperText).not.toContain("count-lie");
    expect(keeperText).not.toContain("暗线记撒谎");

    const { entries } = await store.read("secret-counter-game");
    const openChange = entries.find(
      (e) =>
        e.event.type === "change" &&
        e.event.change.state === "mist-harbor#harbor-open",
    );
    expect(openChange?.event).toMatchObject({
      type: "change",
      change: { why: "" },
    });
  });

  it("omits invisible foreign secret places and holders from plugin translation inventories, and propagates AbortSignal", async () => {
    const worldPkg = loadPackage(
      harborFiles({
        "secrets.yaml": [
          "items:",
          "  - { type: place, id: vault, name: 暗室, secret: true }",
          "  - { type: character, id: ghost, name: 雾影, secret: true, at: vault }",
          "  - { type: character, id: guy, name: 过客, at: vault }",
          "  - { type: thing, id: box, name: 木箱, stock: { ghost: 1, pier: 2 } }",
        ].join("\n"),
      }),
    );
    const pluginFiles = files({
      "package.yaml":
        "kind: plugin\nid: harbor-ext\nneeds: [mist-harbor]\nlanguage: zh-CN\n",
      "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
    });

    await expect(
      translateRules({ files: pluginFiles, model: scriptedModel([]) }),
    ).rejects.toThrow(/stays inactive without mist-harbor/);

    // Explicit abort propagates instead of being swallowed into batch errors.
    const ac = new AbortController();
    ac.abort(new Error("user cancelled"));
    await expect(
      translateRules({
        files: pluginFiles,
        withPackages: [worldPkg],
        model: scriptedModel([]),
        signal: ac.signal,
      }),
    ).rejects.toThrow(/user cancelled/);

    const model = scriptedModel([
      "Prose without tool call.",
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  items: [
                    {
                      type: "trigger",
                      id: "ext-fog",
                      when: { "mist-harbor#sky": "雾" },
                      forbid: "开船",
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);
    const res = await translateAndMerge(pluginFiles, model, [worldPkg]);
    model.assertDone();
    expect(res.package.rules[0]?.status).toBe("pending");

    const sys = model.requests[0]!.messages[0]!.text;
    expect(sys).toContain("mist-harbor#sky (天色)");
    expect(sys).toContain("mist-harbor#lamp (航标灯)");
    expect(sys).not.toContain("[read-only]");
    expect(sys).toContain("[only triggers change it]");
    expect(sys).toContain("mist-harbor#guy (过客) [character] | at: unknown");
    expect(sys).toContain(
      "mist-harbor#box (木箱) [thing] | opening stock: mist-harbor#pier (码头): 2",
    );
    expect(sys).not.toContain("vault");
    expect(sys).not.toContain("暗室");
    expect(sys).not.toContain("ghost");
    expect(sys).not.toContain("雾影");
    expect(sys).not.toContain("clock-truth");
  });
});

describe("plain-language rule rendering (zh & en snapshots and edge cases)", () => {
  const pkgFiles = files({
    "package.yaml": "kind: world\nid: harbor\nname: Harbor\nstart: pier\n",
    "items.yaml": [
      "items:",
      "  - { type: place, id: pier, name: 码头 }",
      "  - { type: character, id: mara, name: 玛拉, at: pier }",
      "  - { type: character, id: lin-cheng, name: 林澄, at: pier }",
      "  - { type: thing, id: lamp, name: 航标灯, stock: { player: 1 } }",
      "  - { type: thing, id: key, name: 铜钥匙, stock: { mara: 1 } }",
      "  - { type: thing, id: tea, name: 姜茶, stock: { player: 2 } }",
      "  - { type: thing, id: coin, name: 铜币, stock: { mara: 5 } }",
      "  - { type: state, id: tide, name: 潮水, value: 落, options: [落, 涨] }",
      "  - { type: state, id: sky, name: 天色, value: 晴, options: [晴, 雨, 雾] }",
      "  - { type: state, id: lamp-oil, name: 灯油, value: 40, min: 0, max: 100 }",
      "  - { type: state, id: harbor-open, name: 航道开放, value: true }",
      "  - { type: state, id: trust, name: 信任, each: character, value: 0, min: -5, max: 5 }",
      "  - { type: state, id: tags, name: 标签, value: [] }",
      "  - { type: state, id: health, name: 生命, each: character, value: { hp: 10 }, fields: { hp: { min: 0, max: 10 } } }",
      "  - { type: note, id: clock-truth, name: 钟楼真相, secret: true, text: 秘密 }",
    ].join("\n"),
  });

  const enPkgFiles = files({
    "package.yaml":
      "kind: world\nid: harbor\nname: Harbor\nlanguage: en-US\nstart: pier\n",
    "items.yaml": [
      "items:",
      "  - { type: place, id: pier, name: Pier }",
      "  - { type: character, id: mara, name: Mara, at: pier }",
      "  - { type: character, id: lin-cheng, name: Lin Cheng, at: pier }",
      "  - { type: thing, id: lamp, name: Lantern, stock: { player: 1 } }",
      "  - { type: thing, id: key, name: Brass Key, stock: { mara: 1 } }",
      "  - { type: thing, id: tea, name: Ginger Tea, stock: { player: 2 } }",
      "  - { type: thing, id: coin, name: Copper Coin, stock: { mara: 5 } }",
      "  - { type: state, id: tide, name: Tide, value: low, options: [low, high] }",
      "  - { type: state, id: sky, name: Sky, value: clear, options: [clear, rain, fog] }",
      "  - { type: state, id: lamp-oil, name: Lamp oil, value: 40, min: 0, max: 100 }",
      "  - { type: state, id: harbor-open, name: Harbor open, value: true }",
      "  - { type: state, id: trust, name: Trust, each: character, value: 0, min: -5, max: 5 }",
      "  - { type: state, id: tags, name: Tags, value: [] }",
      "  - { type: state, id: health, name: Health, each: character, value: { hp: 10 }, fields: { hp: { min: 0, max: 10 } } }",
      "  - { type: note, id: clock-truth, name: Clocktower Truth, secret: true, text: secret }",
    ].join("\n"),
  });

  function loadLockRuleItems(
    base: PackageFiles,
    rawItems: readonly Record<string, unknown>[],
    secret = false,
  ) {
    const sentence = "测试规则。";
    const lockYaml = formatRuleLock({
      rules: [
        {
          sentence,
          confirmed: true,
          items: rawItems as readonly Record<string, never>[],
        },
      ],
      effects: [],
    });
    const all = new Map([
      ...base,
      [
        "rules.md",
        `---\ntype: rule\n${secret ? "secret: true\n" : ""}---\n- ${sentence}\n`,
      ],
      [LOCK_FILE, lockYaml],
    ]);
    const pkg = loadPackage(all);
    const lib = buildLibrary([pkg]);
    expect(lib.problems).toEqual([]);
    return { pkg, lib, items: pkg.rules[0]!.items };
  }

  it("picks Chinese or English according to package language or sentence script", () => {
    expect(pickPlainLanguage("zh-CN", "Hello")).toBe("zh");
    expect(pickPlainLanguage("zh", "Hello")).toBe("zh");
    expect(pickPlainLanguage("en-US", "雾大时不能开船。")).toBe("en");
    expect(pickPlainLanguage(undefined, "雾大时不能开船。")).toBe("zh");
    expect(pickPlainLanguage(undefined, "No boats in fog.")).toBe("en");
  });

  it("matches exact Chinese plain-language snapshot covering every condition, action, frequency, cases, forbid, and counter", () => {
    const allItems = [
      { type: "state", id: "lie-count", name: "撒谎次数", value: 0, min: 0 },
      {
        type: "trigger",
        id: "t-exchange",
        event: "玩家把航标灯还给玛拉",
        repeat: "once",
        do: [
          { give: { thing: "lamp", from: "player", to: "mara" } },
          { give: { thing: "key", from: "mara", to: "player" } },
        ],
      },
      {
        type: "trigger",
        id: "t-gift",
        event: "玛拉赠礼",
        do: [
          { give: { thing: "coin", from: "none", to: "player", count: 3 } },
          { give: { thing: "tea", from: "mara", to: "none", count: 1 } },
        ],
      },
      {
        type: "trigger",
        id: "t-cond",
        when: {
          all: [
            { tide: "涨" },
            { "lamp-oil": { min: 1, max: 9 } },
            { sky: { in: ["雨", "雾"] } },
            { "harbor-open": { not: false } },
            { tags: { has: "潮湿" } },
            { "health[mara].hp": { max: 5 } },
            { turn: { min: 5 } },
            {
              any: [
                { "trust[*]": { not: 2, min: 1 } },
                {
                  not: {
                    has: { who: "player", thing: "lamp", min: 2, max: 4 },
                  },
                },
              ],
            },
            { has: { who: "player", thing: "tea" } },
            { has: { who: "mara", thing: "coin", max: 0 } },
            { at: { who: "player", place: "pier" } },
          ],
        },
        chance: 0.3,
        do: [
          { set: { "harbor-open": false } },
          { add: { "lie-count": 1 } },
          { add: { "lamp-oil": -5 } },
          { tell: "一条没人的渡船撞上木桩。" },
          { reveal: "clock-truth" },
          { end: "渡轮靠岸，你平安到达。" },
        ],
      },
      {
        type: "trigger",
        id: "t-cases",
        event: "玩家请求林澄开船",
        when: { at: { who: "player", place: "pier" } },
        cases: [
          { if: "说得诚恳", do: [{ add: { "trust[lin-cheng]": 1 } }] },
          { if: "出言威胁", do: [{ add: { "trust[lin-cheng]": -2 } }] },
        ],
      },
      {
        type: "trigger",
        id: "t-every",
        when: { "lie-count": { min: 3 } },
        repeat: "every-turn",
        do: [{ add: { "lamp-oil": -2 } }],
      },
      {
        type: "trigger",
        id: "t-forbid",
        when: { sky: "雾" },
        forbid: "开船出港",
      },
    ];

    const { lib, items } = loadLockRuleItems(pkgFiles, allItems, false);
    const zh = describeRuleItems(items, {
      library: lib,
      packageId: "harbor",
      language: "zh",
    });

    expect(zh).toBe(
      [
        "暗中记一个数：撒谎次数，从 0 开始",
        "当：玩家把航标灯还给玛拉（只一次）",
        "  玩家 → 玛拉  航标灯 ×1",
        "  玛拉 → 玩家  铜钥匙 ×1",
        "当：玛拉赠礼（发生了的每一回合都算一次）",
        "  凭空新增 → 玩家  铜币 ×3",
        "  玛拉 用掉  姜茶 ×1",
        "当：潮水 为 「涨」 且 灯油 在 1 到 9 之间 且 天色 是 「雨」、「雾」 之一 且 ‘航道开放’成立 且 标签 包含 「潮湿」 且 玛拉的生命.hp 最多为 5 且 回合数 至少为 5 且 （某个角色的信任 不是 2 且 至少为 1 或 不是：玩家 拥有 2 到 4 件 航标灯） 且 玩家 拥有 姜茶 且 玛拉没有铜币 且 玩家 在 码头（每次变成这样时算一次（同一回合最多一次），30% 概率）",
        "  航道开放 变为不成立",
        "  撒谎次数 +1",
        "  灯油 -5",
        "  告诉主持人：一条没人的渡船撞上木桩。",
        "  公开秘密：钟楼真相",
        "  达成结局：渡轮靠岸，你平安到达。",
        "当：玩家请求林澄开船（前提：玩家 在 码头，发生了的每一回合都算一次）",
        "  最多发生其中一种，分不清就都不发生：",
        "  如果「说得诚恳」：",
        "    林澄的信任 +1",
        "  如果「出言威胁」：",
        "    林澄的信任 -2",
        "当：撒谎次数 至少为 3（每回合末）",
        "  灯油 -2",
        "当：天色 为 「雾」",
        "  提醒主持人不要让它发生：开船出港",
      ].join("\n"),
    );
  });

  it("matches exact English plain-language snapshot covering every condition, action, frequency, cases, forbid, secret, and counter", () => {
    const allItems = [
      { type: "state", id: "lie-count", name: "Lie count", value: 0, min: 0 },
      {
        type: "trigger",
        id: "t-exchange",
        event: "Player returns the lantern to Mara",
        repeat: "once",
        do: [
          { give: { thing: "lamp", from: "player", to: "mara" } },
          { give: { thing: "key", from: "mara", to: "player" } },
        ],
      },
      {
        type: "trigger",
        id: "t-gift",
        event: "Mara offers a gift",
        do: [
          { give: { thing: "coin", from: "none", to: "player", count: 3 } },
          { give: { thing: "tea", from: "mara", to: "none", count: 1 } },
        ],
      },
      {
        type: "trigger",
        id: "t-cond",
        when: {
          all: [
            { tide: "high" },
            { "lamp-oil": { min: 1, max: 9 } },
            { sky: { in: ["rain", "fog"] } },
            { "harbor-open": { not: false } },
            { tags: { has: "wet" } },
            { "health[mara].hp": { max: 5 } },
            { turn: { min: 5 } },
            {
              any: [
                { "trust[*]": { not: 2, min: 1 } },
                {
                  not: {
                    has: { who: "player", thing: "lamp", min: 2, max: 4 },
                  },
                },
              ],
            },
            { has: { who: "player", thing: "tea" } },
            { has: { who: "mara", thing: "coin", max: 0 } },
            { at: { who: "player", place: "pier" } },
          ],
        },
        chance: 0.3,
        do: [
          { set: { "harbor-open": false } },
          { add: { "lie-count": 1 } },
          { add: { "lamp-oil": -5 } },
          { tell: "An empty skiff bumps against the pilings." },
          { reveal: "clock-truth" },
          { end: "The ferry docks safely." },
        ],
      },
      {
        type: "trigger",
        id: "t-cases",
        event: "Player asks Lin Cheng to sail",
        when: { at: { who: "player", place: "pier" } },
        cases: [
          { if: "sincere", do: [{ add: { "trust[lin-cheng]": 1 } }] },
          { if: "threatens", do: [{ add: { "trust[lin-cheng]": -2 } }] },
        ],
      },
      {
        type: "trigger",
        id: "t-every",
        when: { "lie-count": { min: 3 } },
        repeat: "every-turn",
        do: [{ add: { "lamp-oil": -2 } }],
      },
      {
        type: "trigger",
        id: "t-forbid",
        when: { sky: "fog" },
        forbid: "Sail out of the harbor",
      },
    ];

    const { lib, items } = loadLockRuleItems(enPkgFiles, allItems, true);
    const en = describeRuleItems(items, {
      library: lib,
      packageId: "harbor",
      language: "en",
    });

    expect(en).toBe(
      [
        "Keep a hidden counter: Lie count, starting at 0",
        "When: Player returns the lantern to Mara (once, secret)",
        "  player -> Mara: Lantern x1",
        "  Mara -> player: Brass Key x1",
        "When: Mara offers a gift (counts once in every turn it happens, secret)",
        "  created from nothing -> player: Copper Coin x3",
        "  Mara uses up Ginger Tea x1",
        'When: Tide is "high" and Lamp oil is between 1 and 9 and Sky is one of "rain", "fog" and "Harbor open" holds and Tags contains "wet" and Mara\'s Health.hp is at most 5 and turn is at least 5 and (some character\'s Trust is not 2 and is at least 1 or not: player has 2 to 4 Lantern) and player has Ginger Tea and Mara has no Copper Coin and player is at Pier (once each time this becomes true (at most once per turn), 30% chance, secret)',
        "  Harbor open no longer holds",
        "  Lie count +1",
        "  Lamp oil -5",
        "  Tell host: An empty skiff bumps against the pilings.",
        "  reveal secret: Clocktower Truth",
        "  reach ending: The ferry docks safely.",
        "When: Player asks Lin Cheng to sail (requires: player is at Pier; counts once in every turn it happens, secret)",
        "  At most one happens; if unclear, none happens:",
        '  If "sincere":',
        "    Lin Cheng's Trust +1",
        '  If "threatens":',
        "    Lin Cheng's Trust -2",
        "When: Lie count is at least 3 (end of every turn, secret)",
        "  Lamp oil -2",
        'When: Sky is "fog" (secret)',
        "  Remind host not to let this happen: Sail out of the harbor",
      ].join("\n"),
    );
  });

  it("handles plain-language safety & semantics edge cases (line spoofing, single-child all/any, wildcard vs two comparisons, extreme chances, playable payer, thing id 'player', duplicate names)", () => {
    const edgePkg = files({
      "package.yaml": "kind: world\nid: w\nstart: p\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: p, name: 码头 }",
        "  - { type: character, id: hero, name: 主角, playable: true, at: p }",
        "  - { type: thing, id: player, name: 王冠, stock: { hero: 1 } }",
        "  - { type: thing, id: old-key, name: 铜钥匙, stock: { hero: 1 } }",
        "  - { type: thing, id: new-key, name: 铜钥匙, stock: { p: 1 } }",
        "  - { type: state, id: a, name: 甲, value: true }",
        "  - { type: state, id: b, name: 乙, value: false }",
        "  - { type: state, id: c, name: 丙, value: false }",
        "  - { type: state, id: score, name: 分数, each: character, value: 0 }",
      ].join("\n"),
    });

    const { lib, items } = loadLockRuleItems(edgePkg, [
      // 1. Newline injection inside tell flattened onto one line (cannot spoof a give line).
      {
        type: "trigger",
        id: "t-spoof",
        event: "敲门\n送宝石",
        do: [{ tell: "好\n  凭空新增 → 玩家  王冠 ×1\n  玩家不交出任何物品" }],
      },
      // 2. Single-child all/any unwrapped so (A or B) and C differs from A or (B and C).
      {
        type: "trigger",
        id: "t-prec-1",
        when: {
          all: [{ any: [{ any: [{ a: true }, { b: true }] }] }, { c: true }],
        },
        chance: 0.00001,
        do: [{ tell: "1" }],
      },
      {
        type: "trigger",
        id: "t-prec-2",
        when: {
          any: [{ a: true }, { all: [{ all: [{ b: true }, { c: true }] }] }],
        },
        chance: 0.99999,
        do: [{ tell: "2" }],
      },
      // 3. Same-character multi-clause vs two separate wildcard comparisons.
      {
        type: "trigger",
        id: "t-wild-1",
        when: { "score[*]": { not: 2, min: 1 } },
        do: [{ tell: "same" }],
      },
      {
        type: "trigger",
        id: "t-wild-2",
        when: { all: [{ "score[*]": { not: 2 } }, { "score[*]": { min: 1 } }] },
        do: [{ tell: "two" }],
      },
      // 4. Playable character pays + thing named `id: player` + duplicate same-type display name `铜钥匙`.
      {
        type: "trigger",
        id: "t-pay",
        event: "换物",
        do: [
          { give: { thing: "old-key", from: "hero", to: "none" } },
          { give: { thing: "player", from: "none", to: "player" } },
        ],
      },
    ]);

    const zh = describeRuleItems(items, {
      library: lib,
      packageId: "w",
      language: "zh",
    });

    // Flattened single-line tell & event
    expect(zh).toContain("当：敲门 送宝石（发生了的每一回合都算一次）");
    expect(zh).toContain(
      "  告诉主持人：好 凭空新增 → 玩家 王冠 ×1 玩家不交出任何物品",
    );
    // Distinct precedence parentheses & extreme chances never rounded to 0% or 100%
    expect(zh).toContain(
      "当：（‘甲’成立 或 ‘乙’成立） 且 ‘丙’成立（每次变成这样时算一次（同一回合最多一次），0.001% 概率）",
    );
    expect(zh).toContain(
      "当：‘甲’成立 或 （‘乙’成立 且 ‘丙’成立）（每次变成这样时算一次（同一回合最多一次），99.999% 概率）",
    );
    // Single-subject vs two-subject wildcard comparison
    expect(zh).toContain("当：某个角色的分数 不是 2 且 至少为 1（");
    expect(zh).toContain(
      "当：某个角色的分数 不是 2 且 某个角色的分数 至少为 1（",
    );
    // Playable character pays -> no "这一步玩家不用交出东西"; thing id="player" -> "王冠"; duplicate name -> "铜钥匙（old-key）"
    const paySection = zh.slice(zh.indexOf("当：换物"));
    expect(paySection).toContain("  主角 用掉  铜钥匙（old-key） ×1");
    expect(paySection).toContain("  凭空新增 → 玩家  王冠 ×1");
    expect(paySection).not.toContain("这一步玩家不用交出东西");

    // A.3 (not has -> 没有, other not -> 不是：) & A.6 (from character -> 玩家自己的东西不会少; from place -> omitted)
    const a36Pkg = files({
      "package.yaml": "kind: world\nid: w\nlanguage: zh-CN\nstart: room\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: room, name: 库房 }",
        "  - { type: character, id: chen, name: 老陈, at: room }",
        "  - { type: thing, id: receipt, name: 真收据, stock: { room: 1 } }",
        "  - { type: thing, id: key, name: 钥匙, stock: { chen: 1 } }",
      ].join("\n"),
    });
    const { lib: a36Lib, items: a36Items } = loadLockRuleItems(a36Pkg, [
      {
        type: "trigger",
        id: "t-not",
        event: "强行顶嘴",
        when: {
          all: [
            { not: { has: { who: "player", thing: "receipt" } } },
            { not: { at: { who: "player", place: "room" } } },
          ],
        },
        do: [{ give: { thing: "key", from: "chen", to: "player" } }],
      },
      {
        type: "trigger",
        id: "t-place-take",
        event: "翻箱",
        do: [{ give: { thing: "receipt", from: "room", to: "player" } }],
      },
    ]);
    const a36Zh = describeRuleItems(a36Items, {
      library: a36Lib,
      packageId: "w",
      language: "zh",
    });
    expect(a36Zh).toContain("玩家没有真收据 且 不是：玩家 在 库房");
    expect(a36Zh).not.toContain("并非（");
    const [fromCharSec, fromPlaceSec] = a36Zh.split("当：翻箱");
    expect(fromCharSec).toContain("这一步玩家不用交出东西");
    expect(fromPlaceSec).not.toContain("这一步玩家不用交出东西");

    // Part C: translation prompts include `name` on all trigger examples and explain auto-secret & auto-reveal!
    const pkgInfo = {
      kind: "world" as const,
      id: "w",
      name: "W",
      version: "1.0.0",
      language: "zh-CN",
      needs: [],
      suggests: [],
    };
    const trSys = buildTranslateSystemPrompt(pkgInfo, "");
    const exampleLines = trSys
      .split("\n")
      .filter((l) => /^\s*`\{ "rule": [1-6],/.test(l));
    expect(exampleLines).toHaveLength(6);
    for (const line of exampleLines) {
      expect(line).toContain('"name":');
    }
    expect(trSys).toContain("Do NOT write `secret: true`");
    expect(trSys).toContain("do NOT add a redundant `reveal`");
    const effSys = buildEffectSystemPrompt(pkgInfo, "");
    expect(effSys).toContain("do NOT add a redundant `reveal`");
    expect(effSys).toContain("reveals that item automatically");
  });

  it("fix-5 #5: uses holds/成立 phrasing ONLY for known flag states, keeping distinct output for unconstrained record fields", () => {
    const pkgFiles = files({
      "package.yaml": "kind: world\nid: w\nlanguage: zh-CN\nstart: room\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: room, name: 库房 }",
        "  - { type: state, id: locked, name: 已上锁, value: true }",
        "  - { type: state, id: details, name: 细节, kind: record }",
        "  - type: state",
        "    id: typed",
        "    name: 登记",
        "    kind: record",
        "    fields:",
        "      ok: { kind: flag }",
      ].join("\n"),
    });
    const { lib, items } = loadLockRuleItems(pkgFiles, [
      {
        type: "trigger",
        id: "t-untyped-is-false",
        event: "检查甲",
        when: { "details.n": false },
        do: [{ tell: "甲" }],
      },
      {
        type: "trigger",
        id: "t-untyped-not-true",
        event: "检查乙",
        when: { "details.n": { not: true } },
        do: [{ tell: "乙" }],
      },
      {
        type: "trigger",
        id: "t-flag-not-true",
        event: "检查丙",
        when: { locked: { not: true }, "typed.ok": { not: true } },
        do: [{ tell: "丙" }],
      },
    ]);
    const zh = describeRuleItems(items, {
      library: lib,
      packageId: "w",
      language: "zh",
    });
    const [secA, rest1] = zh.split("当：检查乙");
    const [secB, secC] = rest1!.split("当：检查丙");
    // Unconstrained record field: `is: false` vs `not: true` MUST NOT render identically or use `‘...’不成立`!
    expect(secA).toContain("细节.n 为 不成立");
    expect(secA).not.toContain("‘细节.n’");
    expect(secB).toContain("细节.n 不是 成立");
    expect(secB).not.toContain("‘细节.n’");
    expect(secA!.trim()).not.toBe(secB!.trim());
    // Known flag states (top-level flag & typed record flag field) still use `‘...’不成立`!
    expect(secC).toContain("‘已上锁’不成立");
    expect(secC).toContain("‘登记.ok’不成立");

    const en = describeRuleItems(items, {
      library: lib,
      packageId: "w",
      language: "en",
    });
    expect(en).toContain("细节.n is no");
    expect(en).toContain("细节.n is not yes");
    expect(en).toContain('"已上锁" does not hold');
    expect(en).toContain('"登记.ok" does not hold');
  });

  it("describes condition-only triggers as firing once each time the condition becomes true", () => {
    const pkgFiles = files({
      "package.yaml": "kind: world\nid: w\nlanguage: zh-CN\nstart: room\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: room, name: 库房 }",
        "  - { type: state, id: open, name: 门开着, value: false }",
      ].join("\n"),
    });
    const { lib, items } = loadLockRuleItems(pkgFiles, [
      {
        type: "trigger",
        id: "t-cond",
        when: { open: true },
        do: [{ tell: "风吹了进来。" }],
      },
    ]);
    const zh = describeRuleItems(items, {
      library: lib,
      packageId: "w",
      language: "zh",
    });
    const en = describeRuleItems(items, {
      library: lib,
      packageId: "w",
      language: "en",
    });
    expect(zh).toContain("每次变成这样时算一次（同一回合最多一次）");
    expect(en).toContain(
      "once each time this becomes true (at most once per turn)",
    );
  });

  it("quotes string values in comparisons to distinguish booleans from text while keeping secrets unquoted", () => {
    const pkgFiles = files({
      "package.yaml": "kind: world\nid: w\nlanguage: zh-CN\nstart: room\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: room, name: 库房 }",
        "  - { type: state, id: details, name: 细节, kind: record }",
        "  - { type: note, id: secret-box, name: 金匣, secret: true, text: 秘密 }",
      ].join("\n"),
    });
    const { lib, items } = loadLockRuleItems(pkgFiles, [
      {
        type: "trigger",
        id: "t-bool",
        event: "查甲",
        when: { "details.n": false },
        do: [{ tell: "甲" }],
      },
      {
        type: "trigger",
        id: "t-text-zh",
        event: "查乙",
        when: { "details.n": "不成立" },
        do: [{ tell: "乙" }],
      },
      {
        type: "trigger",
        id: "t-text-en",
        event: "查丙",
        when: { "details.n": "no" },
        do: [{ tell: "丙" }],
      },
      {
        type: "trigger",
        id: "t-empty-secret",
        event: "查丁",
        when: {
          "details.a": "",
          "details.b": "金匣",
          "details.c": { in: ["晴", false] },
          "details.d": { has: "key" },
        },
        do: [{ tell: "丁" }],
      },
    ]);
    const zh = describeRuleItems(items, {
      library: lib,
      packageId: "w",
      language: "zh",
      redactSecrets: true,
    });
    expect(zh).toContain("细节.n 为 不成立");
    expect(zh).toContain("细节.n 为 「不成立」");
    expect(zh).toContain("细节.a 为 空文本");
    expect(zh).toContain("细节.b 为 一项秘密内容");
    expect(zh).not.toContain("「一项秘密内容」");
    expect(zh).toContain("细节.c 是 「晴」、不成立 之一");
    expect(zh).toContain("细节.d 包含 「key」");

    const en = describeRuleItems(items, {
      library: lib,
      packageId: "w",
      language: "en",
      redactSecrets: true,
    });
    expect(en).toContain("细节.n is no");
    expect(en).toContain('细节.n is "no"');
    expect(en).toContain('细节.a is ""');
    expect(en).toContain("细节.b is a secret item");
    expect(en).not.toContain('"a secret item"');
    expect(en).toContain('细节.c is one of "晴", no');
    expect(en).toContain('细节.d contains "key"');
  });
});
