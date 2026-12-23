/* oxlint-disable unicorn/no-thenable -- ExampleStep schema field is named "then". */
import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  computePluginHashes,
  confirmRules,
  derivePackageFiles,
  findSecretNameLeaks,
  foldLog,
  formatCreateListing,
  formatCreateRecord,
  formatNextSteps,
  hashPluginDefinitions,
  inspectRuleLock,
  loadPackage,
  mergeRuleLock,
  openConflicts,
  organize,
  parseCreateRecord,
  planPackage,
  secretLeakProblems,
  sha256Hex,
  translateRules,
  type CreateRecord,
  type Json,
  type LoadedPackage,
  type PackageMeta,
  type RecordedItem,
} from "../src/index.js";
import { extendGame } from "../src/create/extend.js";
import { scriptedModel } from "../src/testing.js";

const HARBOR_YAML = `kind: world
id: harbor
name: 雾港
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 码头, text: 雾气很重。 }
  - { type: character, id: mara, name: 玛拉, at: pier, text: 守灯人。 }
  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 }, by: owner }
  - { type: state, id: oil, name: 灯油, value: 40, min: 0, max: 100 }
  - { type: note, id: cellar-secret, name: 走私密账, secret: true, text: 玛拉藏着旧账本。 }
  - { type: trigger, id: fog-bell, name: 雾钟自鸣, when: { oil: 0 }, do: [{ tell: 雾钟响了。 }] }
  - { type: trigger, id: hush, name: 密账现形, secret: true, when: { oil: 1 }, do: [{ reveal: cellar-secret }] }
  - { type: rule, text: 玩家还灯时，玛拉给玩家 1 枚铜币，只一次。 }
`;

const HARBOR_LOCK = `rules:
  - sentence: 玩家还灯时，玛拉给玩家 1 枚铜币，只一次。
    confirmed: true
    items:
      - type: trigger
        id: lamp-coin
        name: 还灯给钱
        event: 玩家还灯
        repeat: once
        do:
          - give: { thing: coin, from: mara, to: player, count: 1 }
`;

const makeWorld = (yaml = HARBOR_YAML): LoadedPackage =>
  loadPackage(
    new Map([
      ["package.yaml", yaml],
      ["covel.lock.yaml", HARBOR_LOCK],
    ]),
  );

const questsPlugin = (): LoadedPackage =>
  loadPackage(
    new Map([
      [
        "package.yaml",
        `kind: plugin
id: covel/quests
name: 任务
language: zh-CN
description: 多步骤任务插件。
items:
  - type: type
    id: quest
    name: 任务
    text: 写步骤和奖励。
    fields:
      steps: [event]
      reward: { kind: effect, optional: true }
`,
      ],
    ]),
  );

const draft = (input: Record<string, Json>) => ({
  toolCalls: [{ name: "draft", input }],
});

const makeRecord = (
  paragraphs: readonly string[],
  pkg: PackageMeta,
  items: readonly RecordedItem[],
  extra: Partial<CreateRecord> = {},
): CreateRecord => ({
  ideaHash: sha256Hex(paragraphs.join("\n\n")),
  paragraphHashes: paragraphs.map(sha256Hex),
  plugins: {},
  package: pkg,
  suggests: [],
  items,
  nextNumber: 1,
  questions: [],
  suggestions: [],
  rejected: [],
  ...extra,
});

const BOUNTY_PARAS = ["悬赏表：写要做的事和报酬。", "看板列出所有悬赏。"];
const basePluginRecord = (): CreateRecord =>
  makeRecord(
    BOUNTY_PARAS,
    {
      id: "bounties",
      name: "悬赏",
      language: "zh-CN",
      kind: "plugin",
      why: "没提任何具体世界，适合所有世界",
      description: "通用悬赏表与看板。",
    },
    [
      {
        from: [BOUNTY_PARAS[0]!],
        because: "现有插件没有单步固定报酬的悬赏表。",
        item: {
          type: "type",
          id: "bounty",
          name: "悬赏",
          text: "每行一条悬赏，写要做的事和报酬。",
          fields: { deed: "event", pay: "effect" },
        },
      },
      {
        from: [BOUNTY_PARAS[1]!],
        because: "玩家要能看见未完成的悬赏。",
        item: {
          type: "view",
          id: "board",
          name: "悬赏榜",
          list: "bounty",
          show: ["name", "deed", "pay"],
        },
      },
      {
        from: [BOUNTY_PARAS[0]!],
        item: {
          type: "rule",
          id: "paid",
          text: "每个悬赏的事做成后，给出它的报酬，只一次。",
        },
      },
    ],
  );

describe("covel create: package kinds, because, acts, runtimes, and each rules", () => {
  it("round-trips plugin and extension records, strips because from package.yaml, and keeps world hash stable across blank lines/comments", () => {
    const rec = basePluginRecord();
    const parsed = parseCreateRecord(formatCreateRecord(rec));
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
    if (parsed.ok) expect(parsed.record).toEqual(rec);

    const pkgYaml = derivePackageFiles(rec).get("package.yaml")!;
    expect(pkgYaml).toContain("kind: plugin");
    expect(pkgYaml).toContain("description: 通用悬赏表与看板。");
    for (const absent of ["start:", "needs:", "because"]) {
      expect(pkgYaml).not.toContain(absent);
    }

    const extRec = makeRecord(
      [BOUNTY_PARAS[0]!],
      { ...rec.package, id: "harbor-mod", kind: "extension", why: "改雾港" },
      [
        {
          from: [BOUNTY_PARAS[0]!],
          item: { type: "note", id: "n1", name: "说明", text: "给雾港用。" },
        },
      ],
      { needs: ["harbor"] },
    );
    expect(parseCreateRecord(formatCreateRecord(extRec)).ok).toBe(true);
    expect(derivePackageFiles(extRec).get("package.yaml")).toContain("harbor");

    // Moving blank lines and adding comments must not change a world's definition hash.
    const commented = `# author comment\n\n${HARBOR_YAML.replace("items:\n", "\n# items below\nitems:\n\n")}`;
    expect(hashPluginDefinitions(makeWorld(commented))).toBe(
      hashPluginDefinitions(makeWorld()),
    );
    // A field of the author's own may have any name.
    const sourced = (from: string) =>
      makeWorld(HARBOR_YAML.replace("text: 守灯人。", `source: ${from}`));
    expect(hashPluginDefinitions(sourced("灯塔"))).not.toBe(
      hashPluginDefinitions(sourced("海上")),
    );
  });

  it.each([
    [
      "legacy world key",
      () =>
        formatCreateRecord(basePluginRecord()).replace("package:", "world:"),
    ],
    [
      "missing because on type",
      () =>
        formatCreateRecord({
          ...basePluginRecord(),
          items: [{ ...basePluginRecord().items[0]!, because: undefined }],
        }),
    ],
    [
      "extra because on rule",
      () =>
        formatCreateRecord({
          ...basePluginRecord(),
          items: [{ ...basePluginRecord().items[2]!, because: "不需要" }],
        }),
    ],
    [
      "extension without needs",
      () =>
        formatCreateRecord({
          ...basePluginRecord(),
          package: { ...basePluginRecord().package, kind: "extension" },
          items: [],
        }),
    ],
    [
      "plugin without description",
      () =>
        formatCreateRecord({
          ...basePluginRecord(),
          package: { ...basePluginRecord().package, description: undefined },
          items: [],
        }),
    ],
  ])("rejects invalid record: %s", (_label, buildYaml) => {
    expect(parseCreateRecord(buildYaml()).ok).toBe(false);
  });

  it.each([
    [
      "with official plugin list",
      [{ id: "covel/dice", description: "1d20 检定。" }],
      "covel/dice",
    ],
    ["without official plugin list", undefined, "look for an existing plugin"],
  ])(
    "rejects function runtimes (%s), accepts agent runtimes with because, and blocks type in worlds and mid-game extend",
    async (_label, officialPlugins, expectedHint) => {
      const idea =
        "通用助手插件：掷骰检定并点评。\n\n从第二回合起，每回合末写一句旁白。";
      const pkg = {
        id: "helper",
        name: "助手",
        language: "zh-CN",
        kind: "plugin",
        why: "不依赖特定世界",
        description: "提供点评与旁白。",
      };
      const model = scriptedModel([
        draft({
          package: pkg,
          items: [
            {
              from: [1],
              because: "要算公式。",
              item: {
                type: "runtime",
                id: "roll",
                description: "掷骰",
                function: "roll",
              },
            },
            {
              from: [1],
              because: "多余的理由。",
              item: { type: "note", id: "n1", name: "提示", text: "说明。" },
            },
          ],
          done: true,
        }),
        draft({
          remove: ["roll"],
          items: [
            {
              from: [1],
              item: { type: "note", id: "n1", name: "提示", text: "说明。" },
            },
            {
              from: [2],
              because: "每回合末根据剧情即兴写一句旁白。",
              item: {
                type: "runtime",
                id: "echo",
                at: "after",
                when: { turn: { min: 2 } },
                agent: "根据本回合剧情写一句简短旁白。",
                read: ["story"],
                output: { notice: { kind: "text", optional: true } },
              },
            },
          ],
          done: true,
        }),
      ]);
      const res = await organize({ idea, officialPlugins, model });
      expect(res.ok, res.ok ? "" : res.error).toBe(true);
      const fb = model.requests[1]!.messages.find(
        (m) => m.role === "tool",
      )!.text;
      expect(fb).toContain(expectedHint);
      expect(fb).toContain("because");
      expect(model.requests[0]!.messages[0]!.text).toContain(
        'Only `at: "after"` accepts `when`',
      );
      if (res.ok) {
        expect(res.record.items.map((i) => i.item.id)).toEqual(["n1", "echo"]);
        expect(
          formatCreateListing({
            idea,
            record: res.record,
            commands: { dir: "./helper" },
          }),
        ).toContain("故事讲完后，条件满足时运行");
        const echo = res.record.items[1]!.item;
        const conflict = openConflicts({
          record: {
            ...res.record,
            was: { items: [{ ...echo, when: { turn: 1 } }] },
            conflicts: [{ number: 1, part: "echo", field: "when" }],
          },
          disk: { items: [{ ...echo, when: { turn: 3 } }] },
          lang: "zh",
        });
        expect(conflict[0]?.text).toContain("运行条件");
      }

      if (!officialPlugins) return;
      const wModel = scriptedModel([
        draft({
          package: {
            id: "w1",
            name: "测试世界",
            language: "zh-CN",
            kind: "world",
            why: "独立世界",
          },
          start: { item: "p1", from: [1] },
          items: [
            { from: [1], item: { type: "place", id: "p1", name: "院子" } },
            {
              from: [2],
              because: "想建表",
              item: {
                type: "type",
                id: "t1",
                name: "表",
                fields: { a: "text" },
              },
            },
          ],
          done: true,
        }),
        draft({ remove: ["t1"], done: true }),
      ]);
      const rWorld = await organize({
        idea: "院子开局。\n\n还有一张表。",
        model: wModel,
      });
      expect(rWorld.ok, rWorld.ok ? "" : rWorld.error).toBe(true);
      expect(
        wModel.requests[1]!.messages.find((m) => m.role === "tool")!.text,
      ).toContain('type "type" is not allowed');

      const harbor = makeWorld();
      const harborLib = buildLibrary([harbor], { code: "unchecked" });
      const midModel = scriptedModel([
        draft({
          items: [
            {
              item: {
                type: "type",
                id: "bounty",
                name: "悬赏",
                fields: { deed: "event" },
              },
            },
          ],
          done: true,
        }),
        draft({ cannot: "中途不能新增表。", done: true }),
      ]);
      const extMid = await extendGame({
        note: "加一张悬赏表",
        worldId: "harbor",
        worldName: "雾港",
        language: "zh-CN",
        lang: "zh",
        activeLibrary: harborLib,
        fullLibrary: harborLib,
        state: foldLog([]),
        otherActivePackages: [harbor],
        existingMine: [],
        usedMineIds: new Set(),
        model: midModel,
      });
      expect(extMid).toMatchObject({ ok: false, kind: "cannot" });
      expect(
        midModel.requests[1]!.messages.find((m) => m.role === "tool")!.text,
      ).toContain('type "type" is not allowed');
    },
  );

  it.each([
    [
      "extension without --with world",
      [],
      {
        package: {
          id: "harbor-cat",
          name: "雾港黑猫",
          language: "zh-CN",
          kind: "extension",
          why: "你写了“在雾港里”",
          description: "加黑猫。",
        },
        items: [],
        done: true,
      },
      ["--with", "你写了“在雾港里”"],
    ],
    [
      "world with another --with world",
      [makeWorld()],
      {
        package: {
          id: "new-town",
          name: "新镇",
          language: "zh-CN",
          kind: "world",
          why: "独立的新世界",
        },
        start: { item: "m", from: [1] },
        items: [{ from: [1], item: { type: "place", id: "m", name: "集市" } }],
        done: true,
      },
      ["雾港", "--with"],
    ],
  ])("stops immediately on %s", async (_label, plugins, input, tokens) => {
    const res = await organize({
      idea: "测试文档。",
      plugins,
      model: scriptedModel([draft(input)]),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      for (const tok of tokens) expect(res.error).toContain(tok);
    }
  });

  it("handles --with world context, secret leak rejection in extensions, and kernel-backed foreign world ref blocking in plugins", async () => {
    const harbor = makeWorld();
    const extPkg = {
      id: "harbor-cat",
      name: "雾港黑猫",
      language: "zh-CN",
      kind: "extension",
      why: "你写了“在雾港里”",
      description: "给雾港加黑猫。",
    };
    const extModel = scriptedModel([
      draft({
        package: extPkg,
        items: [
          {
            from: [1],
            item: {
              type: "character",
              id: "cat",
              name: "黑猫",
              at: "harbor#pier",
              text: "它知道走私密账的下落。",
            },
          },
        ],
        done: true,
      }),
      draft({
        items: [
          {
            from: [1],
            item: {
              type: "character",
              id: "cat",
              name: "黑猫",
              at: "harbor#pier",
              text: "蹲在码头的黑猫。",
            },
          },
          {
            from: [1],
            item: {
              type: "note",
              id: "cat-clue",
              name: "猫衔纸条",
              secret: true,
              text: "纸条指向走私密账。",
            },
          },
        ],
        done: true,
      }),
    ]);
    const extRes = await organize({
      idea: "在雾港里：码头多了一只黑猫，还藏着走私密账的线索。",
      plugins: [harbor],
      model: extModel,
    });
    expect(extRes.ok, extRes.ok ? "" : extRes.error).toBe(true);
    const userMsg = extModel.requests[0]!.messages[1]!.text;
    for (const token of [
      "harbor#pier",
      "harbor#mara",
      "harbor#coin",
      "harbor#cellar-secret",
      "[secret]",
      "玩家还灯时，玛拉给玩家 1 枚铜币，只一次。",
      "harbor#fog-bell",
      "`harbor#oil` [state] (灯油) | number 0..100 | starts: 40",
    ]) {
      expect(userMsg).toContain(token);
    }
    // Nobody else can replace a secret rule, so it is not offered.
    expect(userMsg).not.toContain("harbor#hush");
    expect(
      extModel.requests[1]!.messages.find((m) => m.role === "tool")!.text,
    ).toContain("走私密账");
    if (extRes.ok) expect(extRes.record.needs).toEqual(["harbor"]);

    // Generic plugin blocks foreign world refs via kernel + hint, ignores world hash, and computes suggests.
    const plugModel = scriptedModel([
      draft({
        package: {
          id: "generic-pack",
          name: "通用包",
          language: "zh-CN",
          kind: "plugin",
          why: "通用玩法",
          description: "通用示例。",
        },
        items: [
          {
            from: [1],
            item: {
              type: "character",
              id: "c1",
              name: "猫",
              at: "harbor#pier",
            },
          },
          {
            from: [1],
            item: {
              type: "thing",
              id: "t1",
              name: "牌",
              stock: { "harbor#mara": 1 },
            },
          },
          {
            from: [1],
            item: {
              type: "note",
              id: "n1",
              name: "注",
              about: "harbor#mara",
              text: "看她。",
            },
          },
          {
            from: [1],
            item: {
              type: "quest",
              id: "q1",
              name: "寻物",
              steps: ["玩家找到丢失的包裹"],
            },
          },
        ],
        done: true,
      }),
      draft({ remove: ["c1", "t1", "n1"], done: true }),
    ]);
    const plugRes = await organize({
      idea: "通用玩法：寻物任务，玩家找到丢失的包裹。",
      plugins: [harbor, questsPlugin()],
      model: plugModel,
    });
    expect(plugRes.ok, plugRes.ok ? "" : plugRes.error).toBe(true);
    const refFb = plugModel.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    for (const expected of [
      "harbor#pier",
      "harbor#mara",
      'set package.kind to "extension"',
    ]) {
      expect(refFb).toContain(expected);
    }
    if (plugRes.ok) {
      expect(plugRes.record.suggests).toEqual(["covel/quests"]);
      expect(Object.keys(plugRes.record.plugins)).toEqual(["covel/quests"]);
    }
  });

  it.each([
    [
      "a button",
      {
        because: "看得见。",
        item: {
          type: "view",
          id: "board",
          name: "线索板",
          list: "clue",
          show: ["name"],
          button: { text: "领走走私密账", apply: "pay" },
        },
      },
    ],
    [
      "a column of a table",
      {
        because: "记线索。",
        item: {
          type: "type",
          id: "trace",
          name: "痕迹",
          fields: { 走私密账: "text" },
        },
      },
    ],
    [
      "the prompt of an agent",
      {
        because: "每回合提醒。",
        item: {
          type: "runtime",
          id: "whisper",
          at: "after",
          agent: "提醒玩家去找走私密账。",
          read: ["story"],
        },
      },
    ],
    [
      "the description of a runtime",
      {
        because: "查线索。",
        item: {
          type: "runtime",
          id: "inspect",
          at: "call",
          description: "查看走私密账。",
          agent: "整理线索。",
          read: ["story"],
        },
      },
    ],
    [
      "the input of a runtime",
      {
        because: "查线索。",
        item: {
          type: "runtime",
          id: "inspect-in",
          at: "call",
          description: "整理线索。",
          agent: "整理线索。",
          input: { 走私密账: "text" },
          read: ["story"],
        },
      },
    ],
    [
      "the output of a runtime",
      {
        because: "每回合提醒。",
        item: {
          type: "runtime",
          id: "whisper-out",
          at: "after",
          agent: "整理线索。",
          output: { clue: { kind: "text", options: ["走私密账", "其他"] } },
          read: ["story"],
        },
      },
    ],
    [
      "the columns of a list-state view",
      {
        because: "看得见。",
        item: {
          type: "view",
          id: "log-board",
          name: "记录板",
          list: "log",
          show: ["走私密账"],
        },
      },
    ],
  ])(
    "keeps a secret of the extended world out of %s",
    async (_label, leaking) => {
      const model = scriptedModel([
        draft({
          package: {
            id: "clues",
            name: "线索",
            language: "zh-CN",
            kind: "extension",
            why: "你写了雾港",
            description: "给雾港加线索。",
          },
          items: [
            {
              from: [1],
              because: "记线索。",
              item: {
                type: "type",
                id: "clue",
                name: "线索",
                fields: { deed: "event", pay: "effect" },
              },
            },
            {
              from: [1],
              item: { type: "state", id: "log", name: "记录", kind: "list" },
            },
            { from: [1], ...leaking },
          ],
          examples: [
            { title: "没有线索", steps: [{ wait: 1 }] },
            {
              title: "不会白给钱",
              steps: [
                {
                  wait: 1,
                  then: {
                    not: { has: { who: "player", thing: "coin", min: 999 } },
                  },
                },
              ],
            },
          ],
          done: true,
        }),
        draft({ remove: [leaking.item.id], done: true }),
      ]);
      const res = await organize({
        idea: "给雾港加一张线索表。",
        plugins: [makeWorld()],
        model,
      });
      expect(res.ok, res.ok ? "" : res.error).toBe(true);
      expect(
        model.requests[1]!.messages.find((m) => m.role === "tool")!.text,
      ).toContain('mentions secret item "走私密账" (harbor#cellar-secret)');
    },
  );

  it("lets an agent hear of a secret of its own package only through read", () => {
    const leaksOf = (read: string) =>
      findSecretNameLeaks(
        loadPackage(
          new Map([
            [
              "package.yaml",
              `kind: plugin
id: ciphers
items:
  - { type: note, id: cipher, name: Silver Cipher, secret: true, text: Hidden. }
  - { type: runtime, id: hint, at: after, agent: Hint at the Silver Cipher., read: [${read}] }
`,
            ],
          ]),
        ),
      ).map((l) => [l.itemId, l.field, l.secretId]);
    expect(leaksOf("story")).toEqual([["hint", "agent", "cipher"]]);
    expect(leaksOf("story, note")).toHaveLength(1);
    expect(leaksOf("story, cipher")).toEqual([]);
    expect(leaksOf('"ciphers#cipher"')).toEqual([]);

    // Bare READ_KINDS in `read` and "thing" in `writes` mean whole kinds, never same-named items.
    const kindCollisionPkg = (read: string, writes = "thing") =>
      loadPackage(
        new Map([
          [
            "package.yaml",
            `kind: plugin
id: ciphers
items:
  - { type: note, id: story, name: Dark Origin, secret: true, text: Hidden origin. }
  - { type: note, id: thing, name: Forbidden Relic, secret: true, text: Hidden relic. }
  - { type: runtime, id: hint, at: after, agent: Tell about Dark Origin and Forbidden Relic., read: [${read}], writes: [${writes}] }
`,
          ],
        ]),
      );
    expect(
      findSecretNameLeaks(kindCollisionPkg("story")).map((l) => l.secretId),
    ).toEqual(["story", "thing"]);
    expect(
      secretLeakProblems(kindCollisionPkg("story")).map((p) => p.hint),
    ).toEqual([
      expect.stringContaining('add "ciphers#story" to "read"'),
      expect.stringContaining('add "ciphers#thing" to "read"'),
    ]);
    expect(
      findSecretNameLeaks(kindCollisionPkg('"ciphers#story", "ciphers#thing"')),
    ).toEqual([]);

    // Runtime secret-copy intentionally leaves secret state display names unblocked, so `maySay` must not exempt them.
    const statePkg = (agent: string, extra = "writes: [curse]") =>
      loadPackage(
        new Map([
          [
            "package.yaml",
            `kind: plugin
id: curses
items:
  - { type: state, id: curse, name: Blood Pact, secret: true, value: 0, text: Drains your vitality whenever the moon rises. }
  - { type: runtime, id: omen, at: after, agent: "${agent}", read: [story], ${extra} }
`,
          ],
        ]),
      );
    const stateNamePkg = statePkg("Warn the player about the Blood Pact!");
    expect(
      findSecretNameLeaks(stateNamePkg).map((l) => [
        l.itemId,
        l.field,
        l.secretId,
      ]),
    ).toEqual([["omen", "agent", "curse"]]);
    expect(secretLeakProblems(stateNamePkg)[0]!.hint).not.toContain(
      'to "read"',
    );
    // Copied text of a secret state IS blocked by secret-copy when the agent reads/writes it.
    expect(
      findSecretNameLeaks(
        statePkg("Drains your vitality whenever the moon rises."),
      ),
    ).toEqual([]);
    expect(
      secretLeakProblems(
        statePkg("Drains your vitality whenever the moon rises.", "writes: []"),
      )[0]!.hint,
    ).toContain('add "curse" to "read"');
  });

  it("matches hyphenated secret names without double-reporting type views", () => {
    const world = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: world
id: harbor
name: Mist Harbor
language: en
start: pier
items:
  - { type: place, id: pier, name: Old Pier }
  - { type: note, id: ledger, name: Ember Ledger, secret: true, text: Hidden ledger. }
`,
        ],
      ]),
    );
    // Hyphenated column leaks once on `type`, not again on `view.show` or on the row's defined key.
    const board = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: plugin
id: harbor-board
needs: [harbor]
items:
  - { type: type, id: clue, name: Clue, fields: { ember-ledger: text } }
  - { type: view, id: board, name: Board, list: clue, show: [name, ember-ledger] }
  - { type: clue, id: c1, name: Scrap, ember-ledger: Torn paper. }
`,
        ],
      ]),
    );
    expect(
      findSecretNameLeaks(board, undefined, [world]).map((l) => [
        l.itemId,
        l.field,
        l.secretId,
      ]),
    ).toEqual([["clue", "fields.ember-ledger", "harbor#ledger"]]);
  });

  it("ignores defined table column names on rows while still checking free keys and values", async () => {
    const world = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: world
id: harbor
name: Mist Harbor
language: en
start: pier
items:
  - { type: place, id: pier, name: Old Pier }
  - { type: note, id: ledger, name: Ember Ledger, secret: true, text: Hidden ledger. }
  - { type: state, id: price, name: Price, secret: true, value: 0 }
`,
        ],
      ]),
    );
    // A row filling a --with plugin's table keeps its required column name even when the world has a same-named secret.
    const shop = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: plugin
id: covel/shop
name: Shop
language: en
description: Shop offers.
items:
  - { type: type, id: offer, name: Offer, fields: { price: number, item: text } }
`,
        ],
      ]),
    );
    const model = scriptedModel([
      draft({
        package: {
          id: "harbor-shop",
          name: "Harbor Shop",
          language: "en",
          kind: "extension",
          why: "adds a shop to Mist Harbor",
          description: "Adds a shop to Mist Harbor.",
        },
        items: [
          {
            from: [1],
            item: {
              type: "offer",
              id: "lantern-offer",
              name: "Lantern Offer",
              price: 5,
              item: "Lantern",
            },
          },
        ],
        done: true,
      }),
    ]);
    const res = await organize({
      idea: "In Mist Harbor, sell a lantern for 5 coins.",
      plugins: [world, shop],
      model,
    });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    expect(model.requests).toHaveLength(1);

    // Undefined free keys and leaking values on a row are still checked.
    const shopTypes = shop.items.filter((i) => i.type === "type");
    const freeKey = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: plugin
id: harbor-shop
needs: [harbor, covel/shop]
items:
  - { type: offer, id: bad, name: Bad, price: 5, item: Price, ember-ledger: ok }
`,
        ],
      ]),
    );
    expect(
      findSecretNameLeaks(freeKey, shopTypes, [world]).map((l) => [
        l.field,
        l.secretId,
      ]),
    ).toEqual([
      ["item", "harbor#price"],
      ["ember-ledger", "harbor#ledger"],
    ]);
  });

  it("keeps a secret of an unrelated --with world out of a plugin, but leaves alone what the plugin already said", async () => {
    const pkg = {
      id: "books",
      name: "账本",
      language: "zh-CN",
      kind: "plugin",
      why: "哪个世界都能用",
      description: "记账。",
    };
    const note = {
      type: "note",
      id: "n1",
      name: "说明",
      text: "翻翻走私密账。",
    };
    const idea = "一条通用资料。";
    const said = (
      more: Record<string, Json>,
      pkgMore: Record<string, Json> = {},
    ) =>
      draft({
        package: { ...pkg, ...pkgMore },
        items: [{ from: [1], item: { ...note, ...more } }],
        done: true,
      });
    const model = scriptedModel([said({}), said({ text: "翻翻账本。" })]);
    const res = await organize({ idea, plugins: [makeWorld()], model });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    expect(model.requests).toHaveLength(2);

    const alone = await organize({ idea, model: scriptedModel([said({})]) });
    expect(alone.ok, alone.ok ? "" : alone.error).toBe(true);
    if (!alone.ok) return;
    const again = await organize({
      idea,
      record: alone.record,
      plugins: [makeWorld()],
      model: scriptedModel([]),
    });
    expect(again.ok, again.ok ? "" : again.error).toBe(true);

    // On a later run, a changed package name/description or a new public rule is checked against the unrelated world's secrets.
    const editedModel = scriptedModel([
      draft({
        package: { ...pkg, name: "走私密账本", description: "查走私密账。" },
        items: [
          { from: [1, 2], item: { ...note, text: "新说明。" } },
          {
            from: [2],
            item: { type: "rule", id: "r1", text: "每回合检查走私密账。" },
          },
        ],
        done: true,
      }),
      draft({
        package: { ...pkg, name: "通用账本", description: "普通记账。" },
        remove: ["r1"],
        done: true,
      }),
    ]);
    const edited = await organize({
      idea: `${idea}\n\n换个更顺口的名字。`,
      record: alone.record,
      plugins: [makeWorld()],
      model: editedModel,
    });
    expect(edited.ok, edited.ok ? "" : edited.error).toBe(true);
    expect(editedModel.requests).toHaveLength(2);
    const headerFb = editedModel.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(headerFb).toContain("package.name");
    expect(headerFb).toContain("package.description");
    expect(headerFb).toContain('public rule "r1"');

    // Unchanged header fields that already named the word on an earlier run stay allowed.
    const preNamed = await organize({
      idea,
      model: scriptedModel([
        said(
          { text: "普通说明。" },
          { name: "走私密账本", description: "查走私密账。" },
        ),
      ]),
    });
    expect(preNamed.ok, preNamed.ok ? "" : preNamed.error).toBe(true);
    if (!preNamed.ok) return;
    const keepHeader = await organize({
      idea: `${idea}\n\n补一句说明。`,
      record: preNamed.record,
      plugins: [makeWorld()],
      model: scriptedModel([
        draft({
          items: [
            { from: [1, 2], item: { ...note, text: "补一句普通说明。" } },
          ],
          done: true,
        }),
      ]),
    });
    expect(keepHeader.ok, keepHeader.ok ? "" : keepHeader.error).toBe(true);
  });

  it("keeps rows of its own table when the package gets its ID later, and forgets a start as soon as it is left out", async () => {
    const pkg = {
      name: "Sights",
      language: "en",
      kind: "plugin",
      why: "it names no world",
      description: "Sights to see.",
    };
    const items: Json = [
      {
        from: [1],
        because: "No table for it.",
        item: { type: "type", id: "sight", fields: { look: "text" } },
      },
      {
        from: [1],
        item: { type: "sight", id: "pond", name: "Pond", look: "Green." },
      },
    ];
    const early: Record<string, Json>[] = [
      {},
      { package: { ...pkg, id: "draft-a" } },
    ];
    for (const first of early) {
      const model = scriptedModel([
        draft({ ...first, items }),
        draft({
          package: { ...pkg, id: "sights" },
          start: { item: "pond", from: [1] },
          done: true,
        }),
        draft({ done: true }),
      ]);
      const res = await organize({ idea: "Sights, like the pond.", model });
      expect(res.ok, res.ok ? "" : res.error).toBe(true);
      if (!res.ok) continue;
      expect(model.requests).toHaveLength(3);
      expect(res.record.unsettled ?? []).toEqual([]);
      expect(res.record.items.map(({ item }) => item.type)).toEqual([
        "type",
        "sights#sight",
      ]);
    }
  });

  it("explains each only to a package with an event table of its own, and enables each + once-only missing there", async () => {
    const plain = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: { results: [{ rule: 1, missing: "看不懂。" }] },
          },
        ],
      },
    ]);
    const colors = `kind: plugin
id: colors
name: 颜色
language: zh-CN
items:
  - { type: type, id: color, name: 颜色, fields: { hex: text } }
  - { type: rule, text: 每种颜色只用一次。 }
`;
    await translateRules({
      files: new Map([["package.yaml", colors]]),
      model: plain,
    });
    expect(plain.requests[0]!.messages[0]!.text).not.toContain(
      "Own tables with event fields",
    );

    const files = new Map([
      [
        "package.yaml",
        `kind: plugin
id: bounties
name: 悬赏
language: zh-CN
description: 通用悬赏。
items:
  - type: type
    id: bounty
    name: 悬赏
    fields:
      deed: event
      pay: effect
  - type: rule
    text: 每个悬赏的事做成后，给出它的报酬，只一次。
  - type: rule
    text: 每个悬赏的事做成后，可以重复领多次报酬。
`,
      ],
    ]);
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
                      type: "trigger",
                      id: "pay-bounty",
                      name: "悬赏发奖",
                      each: "bounty",
                      event: "deed",
                      do: [{ notice: "完成「{name}」" }, { apply: "pay" }],
                    },
                  ],
                },
                { rule: 2, missing: "表的规则每个条目只能生效一次。" },
              ],
            },
          },
        ],
      },
    ]);
    const tr = await translateRules({ files, model });
    const seenPrompt = model.requests[0]!.messages[0]!.text;
    expect(seenPrompt).toContain("Own tables with event fields");
    expect(seenPrompt).toContain("once per item");
    expect(tr.errors).toEqual([]);

    const merged = mergeRuleLock({ files, translations: tr.translations });
    expect(merged.ok, merged.ok ? "" : merged.error).toBe(true);
    if (!merged.ok) return;
    const updated = new Map([...files, ["covel.lock.yaml", merged.lockYaml]]);
    expect(inspectRuleLock(updated).sentences.map((s) => s.status)).toEqual([
      "pending",
      "missing",
    ]);

    const conf = confirmRules(updated, [1]);
    expect(conf.ok, conf.ok ? "" : conf.error).toBe(true);
    if (!conf.ok) return;
    const lib = buildLibrary(
      [loadPackage(new Map([...files, ["covel.lock.yaml", conf.lockYaml]]))],
      { code: "unchecked" },
    );
    expect([...lib.triggers.values()].map((x) => x.each?.type)).toEqual([
      "bounties#bounty",
    ]);
  });

  it("says when a row of the plugin's own table does not fit it any more", () => {
    const paras = ["悬赏要写做什么和给多少。", "第一条：清老鼠。"];
    const base = basePluginRecord();
    const record = makeRecord(paras, base.package, [
      { ...base.items[0]!, from: [paras[0]!] },
      {
        from: [paras[1]!],
        item: { type: "bounties#bounty", id: "rats", name: "清老鼠" },
      },
    ]);
    const listing = formatCreateListing({
      idea: paras.join("\n\n"),
      record,
      inspection: inspectRuleLock(derivePackageFiles(record)),
      commands: { dir: "./bounties" },
    });
    expect(listing).toContain("「清老鼠」的插件没加载或和插件的表对不上");
  });

  it("detects secret leaks in character acts, renders listing/next-steps, and plans kind reclassification", () => {
    const leakPkg = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: world
id: ferry
name: 夜渡
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 渡口 }
  - { type: character, id: ning, name: 阿宁, at: pier, acts: 你隐瞒着沉船真相。 }
  - { type: character, id: spy, name: 密探, at: pier, secret: true, acts: 你在查沉船真相，自己叫密探。 }
  - { type: note, id: truth, name: 沉船真相, secret: true, text: 船是故意撞沉的。 }
`,
        ],
      ]),
    );
    expect(
      findSecretNameLeaks(leakPkg).map((l) => [
        l.itemId,
        l.field,
        l.secretName,
      ]),
    ).toEqual([
      ["ning", "acts", "沉船真相"],
      ["spy", "acts", "沉船真相"],
    ]);

    const harbor = makeWorld();
    const extRec = makeRecord(
      ["在雾港加黑猫。"],
      {
        id: "harbor-cat",
        name: "雾港黑猫",
        language: "zh-CN",
        kind: "extension",
        why: "你写了“在雾港里”",
        description: "给雾港加黑猫。",
      },
      [
        {
          from: ["在雾港加黑猫。"],
          item: {
            type: "character",
            id: "cat",
            name: "阿满",
            at: "harbor#pier",
            text: "守码头的。",
            acts: "自己拿主意。",
          },
        },
        {
          from: ["在雾港加黑猫。"],
          because: "现有表放不下悬赏。",
          item: {
            type: "type",
            id: "bounty",
            name: "悬赏",
            text: "写要做的事和报酬。",
            fields: { deed: "event", pay: "effect" },
          },
        },
      ],
      {
        needs: ["harbor"],
        plugins: computePluginHashes([harbor], "extension"),
      },
    );
    const listing = formatCreateListing({
      idea: "在雾港加黑猫。",
      record: extRec,
      inspection: inspectRuleLock(derivePackageFiles(extRec), [harbor]),
      withPackages: [harbor],
      commands: {
        dir: "./harbor-cat",
        withDirs: ["./harbor"],
        worldDir: "./harbor",
      },
    });
    expect(listing.split("\n")[0]).toBe(
      "这会是给雾港用的扩展，因为你写了“在雾港里”。",
    );
    for (const part of [
      "多了一张表：悬赏 — 写要做的事和报酬。",
      "现有表放不下悬赏。",
      "阿满 [在 码头，由单独的 agent 扮演，玩家和他说话时会多用模型]",
      "covel play ./harbor --with ./harbor-cat",
    ]) {
      expect(listing).toContain(part);
    }
    expect(listing).not.toContain("起点：未定");

    for (const [lang, expected] of [
      ["zh", "covel play <世界> --with ./bounties"],
      ["en", "covel play <world> --with ./bounties"],
    ] as const) {
      expect(
        formatNextSteps(
          { statusLines: [], canOpen: false, steps: ["use"] },
          { dir: "./bounties" },
          lang,
          "all",
        )[0],
      ).toContain(expected);
    }

    const worldRec = makeRecord(
      ["院子开局。"],
      {
        id: "demo",
        name: "演示",
        language: "zh-CN",
        kind: "world",
        why: "写了地点和开局",
      },
      [
        {
          from: ["院子开局。"],
          item: { type: "place", id: "yard", name: "院子" },
        },
      ],
      { start: { item: "yard", from: ["院子开局。"] } },
    );
    const nextPlug = makeRecord(
      ["改成通用插件：一条资料。"],
      {
        ...worldRec.package,
        kind: "plugin",
        why: "改写成了通用机制",
        description: "通用资料插件。",
      },
      [
        {
          from: ["改成通用插件：一条资料。"],
          item: { type: "note", id: "n1", name: "资料", text: "通用说明。" },
        },
      ],
    );
    const plan = planPackage({
      record: nextPlug,
      last: worldRec,
      disk: {
        kind: "world",
        id: "demo",
        name: "演示",
        language: "zh-CN",
        start: "yard",
        items: [{ type: "place", id: "yard", name: "院子" }],
      },
      diskText: derivePackageFiles(worldRec).get("package.yaml"),
      extraFiles: new Map(),
      plugins: [],
      lang: "zh",
    });
    expect(plan.error).toBeUndefined();
    expect(plan.write?.packageYaml).toContain("kind: plugin");
    expect(plan.write?.packageYaml).not.toContain("start:");
  });
});
