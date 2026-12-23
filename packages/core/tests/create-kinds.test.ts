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
  organize,
  parseCreateRecord,
  planPackage,
  sha256Hex,
  translateRules,
  type CreateRecord,
  type Json,
  type LoadedPackage,
  type PackageMeta,
  type RecordedItem,
} from "../src/index.js";
import { extendGame } from "../src/create/extend.js";
import {
  buildTranslateSystemPrompt,
  buildTriggerInventory,
} from "../src/rules/prompt.js";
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
      const idea = "通用助手插件：掷骰检定并点评。\n\n每回合末写一句旁白。";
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
      if (res.ok)
        expect(res.record.items.map((i) => i.item.id)).toEqual(["n1", "echo"]);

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
        model: scriptedModel([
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
        ]),
      });
      expect(extMid.ok).toBe(false);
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
    ]) {
      expect(userMsg).toContain(token);
    }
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

  it("keeps translate prompt byte-identical without own event tables, and enables each + once-only missing when one exists", async () => {
    const plainWorld = makeWorld();
    const inv = buildTriggerInventory(
      plainWorld,
      buildLibrary([plainWorld], { code: "unchecked" }),
    );
    const pWithout = buildTranslateSystemPrompt(
      plainWorld.info!,
      inv,
      "",
      false,
    );
    expect(
      buildTranslateSystemPrompt(plainWorld.info!, inv, "", false, []),
    ).toBe(pWithout);
    expect(pWithout).not.toContain("Own tables with event fields");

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
