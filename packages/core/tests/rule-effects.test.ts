import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  confirmRules,
  describeEffect,
  describeRule,
  formatRuleListing,
  inspectRuleLock,
  loadPackage,
  LOCK_FILE,
  mergeRuleLock,
  openGame,
  translateRules,
  type LoadedPackage,
  type OtherItem,
  type PackageFiles,
} from "../src/index.js";
import { formatRuleLock } from "../src/items/index.js";
import { memoryStore, scriptedModel, silentJudge } from "../src/testing.js";
import { keep } from "./helpers.js";

const files = (entries: Record<string, string>) =>
  new Map(Object.entries(entries));

const QUESTS_PLUGIN_ZH = loadPackage(
  files({
    "package.yaml": [
      "kind: plugin",
      "id: quests",
      "name: 任务",
      "language: zh-CN",
      "items:",
      "  - { type: note, id: plugin-secret, name: 插件密档, secret: true, text: 只有任务插件自己知道。 }",
      "  - type: type",
      "    id: quest",
      "    fields:",
      "      steps: [event]",
      "      reward: { kind: effect, optional: true }",
      "      bonus: { kind: effect, optional: true }",
      "  - type: trigger",
      "    id: finish",
      "    each: quest",
      "    event: steps",
      '    do: [{ notice: "完成「{name}」" }, { apply: reward }, { apply: bonus }]',
      "  - type: view",
      "    id: board",
      "    name: 任务",
      "    list: quest",
      "    show: [name, text, steps, reward]",
      "    button: { text: 领取, apply: reward }",
    ].join("\n"),
  }),
);

const SHOP_PLUGIN_ZH = loadPackage(
  files({
    "package.yaml": [
      "kind: plugin",
      "id: shop",
      "name: 交易",
      "language: zh-CN",
      "items:",
      "  - { type: type, id: offer, fields: { deal: effect } }",
      "  - { type: view, id: counter, name: 交易, list: offer, show: [name, deal], button: { text: 成交, apply: deal } }",
    ].join("\n"),
  }),
);

function harborWithEffects(
  extra: Record<string, string> = {},
): Map<string, string> {
  return files({
    "package.yaml": [
      "kind: world",
      "id: harbor",
      "name: 雾港",
      "language: zh-CN",
      "start: pier",
      "suggests: [quests, shop]",
    ].join("\n"),
    "places.yaml": [
      "type: place",
      "items:",
      "  - { id: pier, name: 码头 }",
      "  - { id: lighthouse, name: 灯塔 }",
    ].join("\n"),
    "characters.yaml": [
      "type: character",
      "items:",
      "  - { id: mara, name: 玛拉, at: pier }",
      "  - { id: lin, name: 林澄, at: pier }",
    ].join("\n"),
    "things.yaml": [
      "type: thing",
      "items:",
      "  - { id: coin, name: 铜币, stock: { mara: 20, player: 10 }, by: owner }",
      "  - { id: rope, name: 绳子, stock: { mara: 5 } }",
      "  - { id: lamp, name: 航标灯, stock: { player: 1 }, by: owner }",
    ].join("\n"),
    "states.yaml": [
      "type: state",
      "items:",
      "  - { id: sky, name: 天色, value: 晴, options: [晴, 雾] }",
      "  - { id: trust, name: 信任, each: character, value: 0, min: -5, max: 5 }",
      "  - { id: dead-flag, name: 死锁标记, value: false, by: owner }",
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

describe("effect translation, confirmation, ordering and live execution", () => {
  it("numbers rules before effects (item order then type field order), translates in separate batches, confirms selectively and all, and activates OtherItem.effects", async () => {
    const pkgFiles = harborWithEffects({
      "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
      "a-quests.yaml": [
        "type: quest",
        "items:",
        "  - id: lens",
        "    name: 裂开的镜片",
        "    text: 灯塔的镜片不对劲，查清楚再告诉玛拉。",
        "    steps: [玩家亲眼看到镜片上的裂痕, 玩家把裂痕的事告诉玛拉]",
        "    bonus: 玛拉的信任加 1",
        "    reward: 玛拉给玩家 5 枚铜币",
      ].join("\n"),
      "b-shop.yaml": [
        "type: offer",
        "items:",
        "  - id: buy-rope",
        "    name: 一捆绳子",
        "    text: 玛拉在码头卖绳子。",
        "    deal: 在码头付给玛拉 3 枚铜币，得到一捆绳子，可以买多次",
      ].join("\n"),
    });
    const plugins = [QUESTS_PLUGIN_ZH, SHOP_PLUGIN_ZH];

    const initial = inspectRuleLock(pkgFiles, plugins);
    expect(initial.sentences.map((s) => s.kind)).toEqual([
      "rule",
      "effect",
      "effect",
      "effect",
    ]);
    // Item order (a-quests before b-shop), then type field order (reward before bonus even though YAML wrote bonus first!).
    expect(
      initial.sentences.map((s) =>
        s.kind === "rule" ? s.sentence : `${s.effect.itemId}.${s.effect.field}`,
      ),
    ).toEqual([
      "雾大时不能开船。",
      "lens.reward",
      "lens.bonus",
      "buy-rope.deal",
    ]);

    const model = scriptedModel([
      // Batch 1: rules only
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
              ],
            },
          },
        ],
      },
      // Batch 2: effects only (same tool name "translate", separate batch)
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: {
                    repeat: "once",
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 5,
                        },
                      },
                    ],
                  },
                },
                {
                  rule: 2,
                  effect: {
                    repeat: "once",
                    do: [{ add: { "trust[mara]": 1 } }],
                  },
                },
                {
                  rule: 3,
                  effect: {
                    when: { at: { who: "player", place: "pier" } },
                    repeat: "many",
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "player",
                          to: "mara",
                          count: 3,
                        },
                      },
                      { give: { thing: "rope", from: "mara", to: "player" } },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);

    const translated = await translateAndMerge(pkgFiles, model, plugins);
    model.assertDone();
    expect(translated.attempted).toBe(4);
    expect(model.requests).toHaveLength(2);

    const pendingFiles = new Map([
      ...pkgFiles,
      [LOCK_FILE, translated.lockYaml],
    ]);
    // Confirm only #2 (lens.reward): rule #1 and effects #3, #4 stay pending.
    const confOne = confirmRules(pendingFiles, [2], plugins);
    expect(confOne.ok).toBe(true);
    if (!confOne.ok) return;
    expect(confOne.confirmed).toEqual([2]);

    const afterOneFiles = new Map([...pkgFiles, [LOCK_FILE, confOne.lockYaml]]);
    expect(
      inspectRuleLock(afterOneFiles, plugins).sentences.map((s) => s.status),
    ).toEqual(["pending", "confirmed", "pending", "pending"]);

    const libOne = buildLibrary([confOne.package, ...plugins]);
    const lensOne = libOne.items.get("harbor#lens") as OtherItem;
    expect(lensOne.effects?.reward).toEqual({
      repeat: "once",
      do: [
        {
          kind: "give",
          thing: "harbor#coin",
          from: "harbor#mara",
          to: "player",
          count: 5,
        },
      ],
    });
    expect(lensOne.effects?.bonus).toBeUndefined();

    // Confirm remaining with "all".
    const confAll = confirmRules(afterOneFiles, "all", plugins);
    expect(confAll.ok).toBe(true);
    if (!confAll.ok) return;
    expect(confAll.confirmed).toEqual([1, 3, 4]);

    const libAll = buildLibrary([confAll.package, ...plugins]);
    expect(libAll.problems).toEqual([]);
    const lensAll = libAll.items.get("harbor#lens") as OtherItem;
    expect(lensAll.effects?.reward?.repeat).toBe("once");
    expect(lensAll.effects?.bonus?.repeat).toBe("once");
    const offer = libAll.items.get("harbor#buy-rope") as OtherItem;
    expect(offer.effects?.deal?.repeat).toBe("many");
    expect(offer.effects?.deal?.when).toEqual({
      at: { who: "player", place: "harbor#pier" },
    });

    // Confirmed effect actually executes in a live game!
    const host = scriptedModel([
      "开场。",
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              events: [
                { event: "harbor#lens.steps.1" },
                { event: "harbor#lens.steps.2" },
              ],
            },
          },
        ],
      },
      "玛拉递给你五枚铜币。",
    ]);
    const game = await openGame({
      id: "eff-live",
      packages: [confAll.package, ...plugins],
      store: memoryStore(),
      models: {
        host,
        keeper: scriptedModel([keep("开场"), keep("完成任务")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "把裂痕告诉玛拉" }])
    ).settled;
    expect(game.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      15,
    );
    expect(
      (game.view().values["harbor#trust"] as Record<string, number>)[
        "harbor#mara"
      ],
    ).toBe(1);
  });

  it("handles effects-only packages with no rules cleanly", async () => {
    const pkgFiles = harborWithEffects({
      "offers.yaml": [
        "type: offer",
        "items:",
        "  - id: rope-deal",
        "    name: 绳子",
        "    deal: 付给玛拉 3 枚铜币，得到一捆绳子",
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
                  effect: {
                    repeat: "once",
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "player",
                          to: "mara",
                          count: 3,
                        },
                      },
                      { give: { thing: "rope", from: "mara", to: "player" } },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);

    const tr = await translateAndMerge(pkgFiles, model, [SHOP_PLUGIN_ZH]);
    model.assertDone();
    expect(tr.attempted).toBe(1);
    expect(model.requests).toHaveLength(1);
    expect(tr.lockYaml).toContain("rules: []");
    expect(tr.lockYaml).toContain("effects:");

    const pendingFiles = new Map([...pkgFiles, [LOCK_FILE, tr.lockYaml]]);
    const conf = confirmRules(pendingFiles, "all", [SHOP_PLUGIN_ZH]);
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;
    expect(conf.confirmed).toEqual([1]);

    const lib = buildLibrary([conf.package, SHOP_PLUGIN_ZH]);
    expect(lib.problems).toEqual([]);
    expect(
      (lib.items.get("harbor#rope-deal") as OtherItem).effects?.deal?.repeat,
    ).toBe("once");
  });

  it("handles missing, missing/invalid repeat retry success and persistent failure, duplicate sentences across items, stuck when, and prompt/secret boundaries", async () => {
    const pkgFiles = harborWithEffects({
      "quests.yaml": [
        "type: quest",
        "items:",
        "  - id: q-retry-ok",
        "    name: 漏写次数后修好",
        "    text: 把航标灯还给玛拉之后领铜币。",
        "    steps: [看到裂痕]",
        "    reward: 玛拉给玩家 5 枚铜币",
        "  - id: q-same-text",
        "    name: 同句另一条目",
        "    text: 秘密支线说明文字。",
        "    secret: true",
        "    steps: [偷听对话]",
        "    reward: 玛拉给玩家 5 枚铜币",
        "  - id: q-retry-bad",
        "    name: 重试仍错",
        "    steps: [一步]",
        "    reward: 玛拉给玩家 2 枚铜币",
        "  - id: q-missing",
        "    name: 缺物品",
        "    steps: [一步]",
        "    reward: 玛拉给玩家一张船票",
        "  - id: q-stuck",
        "    name: 卡死前提",
        "    steps: [一步]",
        "    reward: 死锁标记为真时公开钟楼真相",
      ].join("\n"),
    });

    const model = scriptedModel([
      // Attempt 1:
      // 1: omits `repeat` (retry fixes!)
      // 2: valid (same sentence as #1, separate item!)
      // 3: bad `repeat: "every-turn"` AND forbidden `event` field
      // 4: missing
      // 5: stuck `when: { dead-flag: true }` (retried once!)
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: {
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 5,
                        },
                      },
                    ],
                  },
                },
                {
                  rule: 2,
                  effect: {
                    repeat: "once",
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 5,
                        },
                      },
                    ],
                  },
                },
                {
                  rule: 3,
                  effect: {
                    event: "不能写事件",
                    repeat: "every-turn",
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 2,
                        },
                      },
                    ],
                  },
                },
                { rule: 4, missing: "没有叫“船票”的物品。" },
                {
                  rule: 5,
                  effect: {
                    when: { "dead-flag": true },
                    repeat: "once",
                    do: [{ reveal: "clock-truth" }],
                  },
                },
              ],
            },
          },
        ],
      },
      // Attempt 2:
      // 1: fixed with repeat: "once"
      // 3: still omits `repeat` -> recorded as missing!
      // 5: insists on stuck `when` -> kept as pending with stuck notice!
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: {
                    repeat: "once",
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 5,
                        },
                      },
                    ],
                  },
                },
                {
                  rule: 3,
                  effect: {
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 2,
                        },
                      },
                    ],
                  },
                },
                {
                  rule: 5,
                  effect: {
                    when: { "dead-flag": true },
                    repeat: "once",
                    do: [{ reveal: "clock-truth" }],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);

    const res = await translateAndMerge(pkgFiles, model, [QUESTS_PLUGIN_ZH]);
    model.assertDone();

    // Prompt checks:
    const sysPrompt = model.requests[0]!.messages[0]!.text;
    const userPrompt = model.requests[0]!.messages[1]!.text;
    // System prompt covers key instructions and excludes foreign plugin secrets.
    expect(sysPrompt).toContain('"once"');
    expect(sysPrompt).toContain('"many"');
    expect(sysPrompt).toContain("automatic");
    expect(sysPrompt).not.toContain("plugin-secret");
    expect(sysPrompt).not.toContain("插件密档");
    // User prompt includes item names, descriptions, event sentences, and [secret] tag on secret items.
    expect(userPrompt).toContain("1. 漏写次数后修好 (q-retry-ok) · reward");
    expect(userPrompt).toContain("Description: 把航标灯还给玛拉之后领铜币。");
    expect(userPrompt).toContain(
      "Events (steps, automatic prerequisite): 1) 看到裂痕",
    );
    expect(userPrompt).toContain(
      "2. [secret] 同句另一条目 (q-same-text) · reward",
    );
    expect(userPrompt).toContain("Description: 秘密支线说明文字。");
    expect(userPrompt).not.toContain("plugin-secret");

    // Retry message reported missing repeat, forbidden event, and stuck state.
    const retryToolText = model.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(retryToolText).toContain('effect requires "repeat"');
    expect(retryToolText).toContain('unknown field "event"');
    expect(retryToolText).toContain("harbor#dead-flag");

    const lockFiles = new Map([...pkgFiles, [LOCK_FILE, res.lockYaml]]);
    const inspected = inspectRuleLock(lockFiles, [QUESTS_PLUGIN_ZH]);
    expect(inspected.sentences.map((s) => s.status)).toEqual([
      "pending",
      "pending",
      "missing",
      "missing",
      "pending",
    ]);
    expect(inspected.sentences[2]!.missing).toContain(
      'effect requires "repeat"',
    );
    expect(inspected.sentences[3]!.missing).toBe("没有叫“船票”的物品。");
    expect(inspected.findings.get(4)?.stuck?.states).toEqual([
      "harbor#dead-flag",
    ]);

    // Confirming #1 does NOT confirm #2 even though both have the exact same sentence!
    const conf1 = confirmRules(lockFiles, [1], [QUESTS_PLUGIN_ZH]);
    expect(conf1.ok).toBe(true);
    if (!conf1.ok) return;
    const afterConf1 = inspectRuleLock(
      new Map([...pkgFiles, [LOCK_FILE, conf1.lockYaml]]),
      [QUESTS_PLUGIN_ZH],
    );
    expect(afterConf1.sentences.map((s) => s.status)).toEqual([
      "confirmed",
      "pending",
      "missing",
      "missing",
      "pending",
    ]);

    // Foreign secrets in a `needs` world also stay out of a plugin's effect prompt.
    const extFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: ext",
        "needs: [harbor, quests]",
        "language: zh-CN",
        "items:",
        "  - type: quest",
        "    id: side",
        "    name: 扩展任务",
        "    steps: [完成]",
        "    reward: 给玩家一根绳子",
      ].join("\n"),
    });
    const harborPkg = loadPackage(harborWithEffects());
    const extModel = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: {
                    repeat: "once",
                    do: [
                      {
                        give: {
                          thing: "harbor#rope",
                          from: "harbor#mara",
                          to: "player",
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);
    const extTr = await translateAndMerge(extFiles, extModel, [
      harborPkg,
      QUESTS_PLUGIN_ZH,
    ]);
    extModel.assertDone();
    expect(extTr.attempted).toBe(1);
    const extAllPrompt = extModel.requests[0]!.messages.map((m) => m.text).join(
      "\n",
    );
    expect(extAllPrompt).not.toContain("clock-truth");
    expect(extAllPrompt).not.toContain("钟楼真相");
    expect(extAllPrompt).not.toContain("plugin-secret");
    expect(extAllPrompt).not.toContain("插件密档");
  });

  it("merges cleanly across edited sentence, deleted item, after mismatch, concurrent confirmation, missing plugin, and unreadable file", async () => {
    const baseQuests = [
      "type: quest",
      "items:",
      "  - { id: q1, name: 任务一, steps: [第一步], reward: 玛拉给玩家 5 枚铜币 }",
      "  - { id: q2, name: 任务二, steps: [第二步], reward: 玛拉给玩家一根绳子 }",
    ].join("\n");
    const initialLock = formatRuleLock({
      rules: [],
      effects: [
        {
          item: "q1",
          field: "reward",
          sentence: "玛拉给玩家 5 枚铜币",
          after: "steps",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              { give: { thing: "coin", from: "mara", to: "player", count: 5 } },
            ],
          },
        },
        {
          item: "q2",
          field: "reward",
          sentence: "玛拉给玩家一根绳子",
          after: "steps",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [{ give: { thing: "rope", from: "mara", to: "player" } }],
          },
        },
      ],
    });

    // 1. Sentence changed (q1) and item deleted (q2) -> stale lock entries removed on merge.
    const editedFiles = harborWithEffects({
      "quests.yaml": [
        "type: quest",
        "items:",
        "  - { id: q1, name: 任务一, steps: [第一步], reward: 玛拉给玩家 6 枚铜币 }",
      ].join("\n"),
      [LOCK_FILE]: initialLock,
    });
    const pruned = mergeRuleLock({
      files: editedFiles,
      withPackages: [QUESTS_PLUGIN_ZH],
      translations: new Map(),
    });
    expect(pruned.ok).toBe(true);
    if (!pruned.ok) return;
    expect(pruned.changed).toBe(true);
    expect(pruned.package.effects).toEqual([]);

    // 2. Without the plugin, existing effects stay untouched in lock and are counted as unloaded.
    const fullFiles = harborWithEffects({
      "quests.yaml": baseQuests,
      [LOCK_FILE]: initialLock,
    });
    const noPluginInspect = inspectRuleLock(fullFiles, []);
    expect(noPluginInspect.sentences).toEqual([]);
    expect(noPluginInspect.inactiveEffects).toBe(2);
    expect(noPluginInspect.missingSuggests).toEqual(["quests", "shop"]);
    const noPluginMerge = mergeRuleLock({
      files: fullFiles,
      withPackages: [],
      translations: new Map(),
    });
    expect(noPluginMerge.ok).toBe(true);
    if (!noPluginMerge.ok) return;
    expect(noPluginMerge.changed).toBe(false);
    expect(noPluginMerge.package.effects).toHaveLength(2);

    // 3. Unreadable file in package refuses both translateRules and mergeRuleLock without touching lock.
    const brokenFilePkg = harborWithEffects({
      "quests.yaml": "items: [",
      [LOCK_FILE]: initialLock,
    });
    await expect(
      translateRules({
        files: brokenFilePkg,
        withPackages: [QUESTS_PLUGIN_ZH],
        model: scriptedModel([]),
      }),
    ).rejects.toThrow(/quests\.yaml/);
    const refusedOnBroken = mergeRuleLock({
      files: brokenFilePkg,
      withPackages: [QUESTS_PLUGIN_ZH],
      translations: new Map(),
    });
    expect(refusedOnBroken.ok).toBe(false);
    if (!refusedOnBroken.ok) {
      expect(refusedOnBroken.error).toContain("quests.yaml");
    }

    // 4. `after` changed (plugin changed `steps` from [event] to plain list) -> pending, then re-confirmed!
    const noEventQuests = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: quests",
          "name: 任务",
          "items:",
          "  - { type: type, id: quest, fields: { steps: list, reward: effect } }",
          "  - { type: view, id: board, name: 任务, list: quest, show: [name, reward], button: { text: 领取, apply: reward } }",
        ].join("\n"),
      }),
    );
    const mismatchInspect = inspectRuleLock(fullFiles, [noEventQuests]);
    expect(mismatchInspect.sentences.map((s) => s.status)).toEqual([
      "pending",
      "pending",
    ]);
    const eff0 = mismatchInspect.sentences[0]!;
    expect(eff0.kind === "effect" && eff0.effect.afterMismatch).toEqual({
      was: "steps",
    });
    expect(
      (
        buildLibrary([loadPackage(fullFiles), noEventQuests]).items.get(
          "harbor#q1",
        ) as OtherItem
      ).effects,
    ).toBeUndefined();

    const reconfirmed = confirmRules(fullFiles, "all", [noEventQuests]);
    expect(reconfirmed.ok).toBe(true);
    if (!reconfirmed.ok) return;
    expect(reconfirmed.confirmed).toEqual([1, 2]);
    expect(reconfirmed.package.effects[0]?.after).toBeUndefined();
    expect(
      (
        buildLibrary([reconfirmed.package, noEventQuests]).items.get(
          "harbor#q1",
        ) as OtherItem
      ).effects?.reward?.repeat,
    ).toBe("once");

    // 5. Concurrent confirmation during translation is not overwritten.
    const untranslated = harborWithEffects({ "quests.yaml": baseQuests });
    const tr = await translateRules({
      files: untranslated,
      withPackages: [QUESTS_PLUGIN_ZH],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "translate",
              input: {
                results: [
                  {
                    rule: 1,
                    effect: {
                      repeat: "many",
                      do: [
                        {
                          give: {
                            thing: "coin",
                            from: "mara",
                            to: "player",
                            count: 1,
                          },
                        },
                      ],
                    },
                  },
                  {
                    rule: 2,
                    effect: {
                      repeat: "once",
                      do: [
                        { give: { thing: "rope", from: "mara", to: "player" } },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      ]),
    });
    // Meanwhile q1 was confirmed with count: 5, repeat: "once" on disk!
    const concurrentFiles = new Map([
      ...untranslated,
      [
        LOCK_FILE,
        formatRuleLock({
          rules: [],
          effects: [
            {
              item: "q1",
              field: "reward",
              sentence: "玛拉给玩家 5 枚铜币",
              after: "steps",
              confirmed: true,
              effect: {
                repeat: "once",
                do: [
                  {
                    give: {
                      thing: "coin",
                      from: "mara",
                      to: "player",
                      count: 5,
                    },
                  },
                ],
              },
            },
          ],
        }),
      ],
    ]);
    const merged = mergeRuleLock({
      files: concurrentFiles,
      withPackages: [QUESTS_PLUGIN_ZH],
      translations: tr.translations,
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    // q1 kept the concurrent confirmation (count 5, confirmed: true); q2 took the fresh translation (pending).
    expect(merged.package.effects[0]).toMatchObject({
      item: "q1",
      confirmed: true,
      effect: {
        repeat: "once",
        do: [{ give: { thing: "coin", from: "mara", to: "player", count: 5 } }],
      },
    });
    expect(merged.package.effects[1]).toMatchObject({
      item: "q2",
      confirmed: false,
    });
  });
});

describe("plain-language effect rendering (complete zh & en snapshots)", () => {
  it("matches exact Chinese plain-language snapshots covering when, many, no event, single event, end, reveal, tell, afterMismatch, and stuck", () => {
    const singleEventPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: vows",
          "name: 誓言",
          "items:",
          "  - { type: type, id: vow, fields: { oath: event, outcome: effect } }",
          "  - { type: trigger, id: keep, each: vow, event: oath, do: [{ apply: outcome }] }",
        ].join("\n"),
      }),
    );

    const worldFiles = harborWithEffects({
      "items.yaml": [
        "items:",
        "  - type: quest",
        "    id: lens",
        "    name: 裂开的镜片",
        "    steps: [看到裂痕, 告诉玛拉]",
        "    reward: 玛拉给玩家 5 枚铜币",
        "  - type: offer",
        "    id: buy-rope",
        "    name: 一捆绳子",
        "    deal: 在码头付给玛拉 3 枚铜币，买一捆绳子，可以买多次",
        "  - type: vow",
        "    id: final-vow",
        "    name: 钟楼之誓",
        "    secret: true",
        "    oath: 敲响钟楼",
        "    outcome: 死锁标记为真时公开真相并结束故事",
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "lens",
            field: "reward",
            sentence: "玛拉给玩家 5 枚铜币",
            after: "steps",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [
                {
                  give: { thing: "coin", from: "mara", to: "player", count: 5 },
                },
              ],
            },
          },
          {
            item: "buy-rope",
            field: "deal",
            sentence: "在码头付给玛拉 3 枚铜币，买一捆绳子，可以买多次",
            confirmed: false,
            effect: {
              when: { at: { who: "player", place: "pier" } },
              repeat: "many",
              do: [
                {
                  give: { thing: "coin", from: "player", to: "mara", count: 3 },
                },
                { give: { thing: "rope", from: "mara", to: "player" } },
              ],
            },
          },
          {
            item: "final-vow",
            field: "outcome",
            sentence: "死锁标记为真时公开真相并结束故事",
            after: "old-oath",
            confirmed: true,
            effect: {
              when: { "dead-flag": true },
              repeat: "once",
              do: [
                { tell: "钟声在雾里回荡。" },
                { reveal: "clock-truth" },
                { end: "渡轮靠岸，你平安到达。" },
              ],
            },
          },
        ],
      }),
    });

    const plugins = [QUESTS_PLUGIN_ZH, SHOP_PLUGIN_ZH, singleEventPlugin];
    const inspected = inspectRuleLock(worldFiles, plugins);
    const render = (i: number) => {
      const s = inspected.sentences[i]!;
      if (s.kind !== "effect") throw new Error("expected effect");
      return describeEffect(s.effect, {
        library: inspected.library,
        package: inspected.package,
        packageId: "harbor",
        language: "zh-CN",
        stuck: inspected.findings.get(i)?.stuck,
      });
    };

    expect(render(0)).toBe(
      [
        "上面几步都发生以后自动执行；也可以由玩家在‘任务’面板上点按钮，只一次：",
        "  玛拉 → 玩家  铜币 ×5",
        "  这一步玩家不用交出东西",
      ].join("\n"),
    );

    expect(render(1)).toBe(
      [
        "由玩家在‘交易’面板上点按钮执行，可以多次（前提：玩家 在 码头）：",
        "  玩家 → 玛拉  铜币 ×3",
        "  玛拉 → 玩家  绳子 ×1",
      ].join("\n"),
    );

    expect(render(2)).toBe(
      [
        "前面这件事发生以后自动执行，只在还没有结局时能执行，最多成功一次（前提：‘死锁标记’成立，秘密）：",
        "  告诉主持人：钟声在雾里回荡。",
        "  公开秘密：钟楼真相",
        "  达成结局：渡轮靠岸，你平安到达。",
        "注意：之前确认时等待的事件字段是 「old-oath」，现在类型要求 「oath」，请重新确认。",
        "注意：这条效果不会发生。它在等「死锁标记」变成要求的样子，但没有哪条能发生的规则或效果会这样改。",
      ].join("\n"),
    );
  });

  it("matches exact English plain-language snapshots covering when, many, no event, single event, end, reveal, tell, afterMismatch, and stuck", () => {
    const questsEn = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: quests",
          "name: Quests",
          "language: en-US",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          "  - { type: trigger, id: finish, each: quest, event: steps, do: [{ apply: reward }] }",
          "  - { type: view, id: board, name: Quests, list: quest, show: [name, reward], button: { text: Claim, apply: reward } }",
        ].join("\n"),
      }),
    );
    const shopEn = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: shop",
          "name: Shop",
          "language: en-US",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          "  - { type: view, id: counter, name: Shop, list: offer, show: [name, deal], button: { text: Buy, apply: deal } }",
        ].join("\n"),
      }),
    );
    const vowsEn = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: vows",
          "name: Vows",
          "language: en-US",
          "items:",
          "  - { type: type, id: vow, fields: { oath: event, outcome: effect } }",
          "  - { type: trigger, id: keep, each: vow, event: oath, do: [{ apply: outcome }] }",
        ].join("\n"),
      }),
    );

    const worldEn = files({
      "package.yaml": [
        "kind: world",
        "id: harbor",
        "name: Harbor",
        "language: en-US",
        "start: pier",
      ].join("\n"),
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: thing, id: coin, name: Copper Coin, stock: { mara: 20, player: 10 }, by: owner }",
        "  - { type: thing, id: rope, name: Rope, stock: { mara: 5 } }",
        "  - { type: state, id: dead-flag, name: Dead Flag, value: false, by: owner }",
        "  - { type: note, id: clock-truth, name: Clocktower Truth, secret: true, text: Stopped at three. }",
        "  - type: quest",
        "    id: lens",
        "    name: Cracked Lens",
        "    steps: [See the crack, Tell Mara]",
        "    reward: Mara gives the player 5 copper coins",
        "  - type: offer",
        "    id: buy-rope",
        "    name: Coil of Rope",
        "    deal: At the pier, pay Mara 3 coins for a rope, repeatable",
        "  - type: vow",
        "    id: final-vow",
        "    name: Bell Vow",
        "    secret: true",
        "    oath: Ring the bell",
        "    outcome: When Dead Flag is true, reveal the truth and end the game",
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "lens",
            field: "reward",
            sentence: "Mara gives the player 5 copper coins",
            after: "steps",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [
                {
                  give: { thing: "coin", from: "mara", to: "player", count: 5 },
                },
              ],
            },
          },
          {
            item: "buy-rope",
            field: "deal",
            sentence: "At the pier, pay Mara 3 coins for a rope, repeatable",
            confirmed: false,
            effect: {
              when: { at: { who: "player", place: "pier" } },
              repeat: "many",
              do: [
                {
                  give: { thing: "coin", from: "player", to: "mara", count: 3 },
                },
                { give: { thing: "rope", from: "mara", to: "player" } },
              ],
            },
          },
          {
            item: "final-vow",
            field: "outcome",
            sentence:
              "When Dead Flag is true, reveal the truth and end the game",
            after: "old-oath",
            confirmed: true,
            effect: {
              when: { "dead-flag": true },
              repeat: "once",
              do: [
                { tell: "The bell echoes through the fog." },
                { reveal: "clock-truth" },
                { end: "The ferry docks safely." },
              ],
            },
          },
        ],
      }),
    });

    const plugins = [questsEn, shopEn, vowsEn];
    const inspected = inspectRuleLock(worldEn, plugins);
    const render = (i: number) => {
      const s = inspected.sentences[i]!;
      if (s.kind !== "effect") throw new Error("expected effect");
      return describeEffect(s.effect, {
        library: inspected.library,
        package: inspected.package,
        packageId: "harbor",
        language: "en-US",
        stuck: inspected.findings.get(i)?.stuck,
      });
    };

    expect(render(0)).toBe(
      [
        'After all steps above happen, runs automatically; can also be run by the player clicking the button on the "Quests" panel, once:',
        "  Mara -> player: Copper Coin x5",
        "  the player gives up nothing in this step",
      ].join("\n"),
    );

    expect(render(1)).toBe(
      [
        'Run by the player clicking the button on the "Shop" panel, multiple times (requires: player is at Pier):',
        "  player -> Mara: Copper Coin x3",
        "  Mara -> player: Rope x1",
      ].join("\n"),
    );

    expect(render(2)).toBe(
      [
        'After that event happens, runs automatically, only while there is no ending yet, at most once (requires: "Dead Flag" holds; secret):',
        "  Tell host: The bell echoes through the fog.",
        "  reveal secret: Clocktower Truth",
        "  reach ending: The ferry docks safely.",
        'Note: previously confirmed for event field "old-oath", now the type uses "oath"; confirm again.',
        'Note: this effect can never happen. It waits for "Dead Flag", and no rule or effect that can happen ever sets that.',
      ].join("\n"),
    );
  });
});

describe("buildLibrary notices for undefined types with suggests and unused effect fields", () => {
  it("notices undefined-type items only when suggests has unloaded packages", () => {
    const withSuggests = loadPackage(
      harborWithEffects({
        "quests.yaml":
          "type: quest\nitems:\n  - { id: lens, name: 裂开的镜片, steps: [一], reward: 给 5 币 }\n",
      }),
    );
    const alone = buildLibrary([withSuggests]);
    const suggestNotices = alone.problems.filter(
      (p) => p.level === "notice" && p.field === "suggests",
    );
    expect(suggestNotices).toHaveLength(1);
    expect(suggestNotices[0]!.message).toContain("only read as material");
    expect(suggestNotices[0]!.hint).toContain("quests");
    expect(suggestNotices[0]!.hint).toContain("--with");

    // Once quests is loaded, no undefined-type items remain (even though shop is unloaded) -> no notice.
    const withPlugin = buildLibrary([withSuggests, QUESTS_PLUGIN_ZH]);
    expect(withPlugin.problems.some((p) => p.field === "suggests")).toBe(false);

    // Without suggests, undefined-type items are allowed with no notice.
    const noSuggests = loadPackage(
      files({
        "package.yaml":
          "kind: world\nid: plain\nstart: p\nitems:\n  - { type: place, id: p }\n  - { type: quest, id: lens, name: Lens }\n",
      }),
    );
    expect(buildLibrary([noSuggests]).problems).toEqual([]);
  });

  it("notices effect fields on a type when no trigger applies them and no view button runs them", () => {
    const orphanPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: orphan",
          "items:",
          "  - type: type",
          "    id: deed",
          "    fields:",
          "      steps: [event]",
          "      reward: effect",
          "      bonus: effect",
          "  - type: trigger",
          "    id: finish",
          "    each: deed",
          "    event: steps",
          "    do: [{ apply: reward }]",
        ].join("\n"),
      }),
    );
    const lib = buildLibrary([orphanPlugin]);
    const unused = lib.problems.filter(
      (p) => p.level === "notice" && p.message.includes("will never run"),
    );
    expect(unused).toHaveLength(1);
    expect(unused[0]).toMatchObject({
      level: "notice",
      package: "orphan",
      item: "deed",
      field: "fields.bonus",
    });

    // Adding a view button for `bonus` clears the notice.
    const wiredPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: wired",
          "needs: [orphan]",
          "items:",
          "  - { type: view, id: v, name: V, list: deed, show: [name, bonus], button: { text: Claim, apply: bonus } }",
        ].join("\n"),
      }),
    );
    const libWired = buildLibrary([orphanPlugin, wiredPlugin]);
    expect(
      libWired.problems.some((p) => p.message.includes("will never run")),
    ).toBe(false);
  });

  it("checks lock rules and effects together via inspectRuleLock", () => {
    const pkgFiles = harborWithEffects({
      "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
      "quests.yaml":
        "type: quest\nitems:\n  - { id: lens, name: 裂开的镜片, steps: [看到裂痕], reward: 给不存在的金币 }\n",
      [LOCK_FILE]: formatRuleLock({
        rules: [
          {
            sentence: "雾大时不能开船。",
            confirmed: false,
            items: [
              {
                type: "trigger",
                id: "fog-ban",
                when: { sky: "雾" },
                forbid: "开船",
              },
            ],
          },
        ],
        effects: [
          {
            item: "lens",
            field: "reward",
            sentence: "给不存在的金币",
            after: "steps",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "gold", from: "mara", to: "player" } }],
            },
          },
        ],
      }),
    });
    const findings = inspectRuleLock(pkgFiles, [QUESTS_PLUGIN_ZH]).findings;
    expect(findings.has(0)).toBe(false);
    expect(findings.get(1)?.errors.some((e) => e.includes('"gold"'))).toBe(
      true,
    );
  });
});

describe("audit fixes: counter isolation from effects (4) and plain-language each triggers (8)", () => {
  it("avoids names referenced in existing lock effects when renaming rule counters, and blocks effects from binding to pre-existing rule counters", async () => {
    // 1. Existing confirmed effect has a dangling `reveal: rumors` (secret note was deleted).
    const existingLock = formatRuleLock({
      rules: [],
      effects: [
        {
          item: "lens",
          field: "reward",
          sentence: "公开传闻",
          after: "steps",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [{ reveal: "rumors" }],
          },
        },
      ],
    });
    const pkgFiles = harborWithEffects({
      "quests.yaml":
        "type: quest\nitems:\n  - { id: lens, name: 裂开的镜片, steps: [看到裂痕], reward: 公开传闻 }\n",
      "rules.md": "---\ntype: rule\n---\n- 玩家打听三次后玛拉说话。\n",
      [LOCK_FILE]: existingLock,
    });

    // Translate WITHOUT quests plugin so existing effect stays preserved untouched while rule translates!
    const modelRuleOnly = scriptedModel([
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
                      id: "rumors",
                      name: "传闻计数",
                      value: 0,
                      min: 0,
                    },
                    {
                      type: "trigger",
                      id: "count-rumor",
                      event: "玩家打听传闻",
                      do: [{ add: { rumors: 1 } }],
                    },
                    {
                      type: "trigger",
                      id: "third-rumor",
                      when: { rumors: { min: 3 } },
                      repeat: "once",
                      do: [{ tell: "玛拉压低声音。" }],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]);
    const tr = await translateAndMerge(pkgFiles, modelRuleOnly, []);
    modelRuleOnly.assertDone();
    const conf = confirmRules(
      new Map([...pkgFiles, [LOCK_FILE, tr.lockYaml]]),
      "all",
      [],
    );
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;

    // Counter was renamed to `rumors-2`, NOT `rumors`!
    expect(conf.package.rules[0]!.items[0]!.id).toBe("rumors-2");
    expect(conf.lockYaml).toContain("rumors-2: 1");
    // Now buildLibrary WITH quests plugin: dangling `reveal: rumors` STILL errors, rule still works!
    const lib = buildLibrary([conf.package, QUESTS_PLUGIN_ZH]);
    expect(
      lib.problems.some(
        (p) =>
          p.level === "error" &&
          p.item === "lens" &&
          p.message.includes('"rumors"'),
      ),
    ).toBe(true);
    expect((lib.items.get("harbor#lens") as OtherItem).effects).toBeUndefined();
    expect(lib.items.has("harbor#third-rumor")).toBe(true);

    // 2. Even if a lock ALREADY contains a colliding counter `id: rumors` alongside `reveal: rumors`,
    //    buildLibrary excludes rule counter states when resolving effects!
    const collidingLock = formatRuleLock({
      rules: [
        {
          sentence: "玩家打听三次后玛拉说话。",
          confirmed: true,
          items: [
            {
              type: "state",
              id: "rumors",
              name: "传闻计数",
              value: 0,
              min: 0,
            },
            {
              type: "trigger",
              id: "count-rumor",
              event: "玩家打听传闻",
              do: [{ add: { rumors: 1 } }],
            },
            {
              type: "trigger",
              id: "third-rumor",
              when: { rumors: { min: 3 } },
              repeat: "once",
              do: [{ tell: "玛拉压低声音。" }],
            },
          ],
        },
      ],
      effects: [
        {
          item: "lens",
          field: "reward",
          sentence: "公开传闻",
          after: "steps",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [{ reveal: "rumors" }],
          },
        },
      ],
    });
    const collidingLib = buildLibrary([
      loadPackage(
        harborWithEffects({
          "quests.yaml":
            "type: quest\nitems:\n  - { id: lens, name: 裂开的镜片, steps: [看到裂痕], reward: 公开传闻 }\n",
          "rules.md": "---\ntype: rule\n---\n- 玩家打听三次后玛拉说话。\n",
          [LOCK_FILE]: collidingLock,
        }),
      ),
      QUESTS_PLUGIN_ZH,
    ]);
    expect(
      collidingLib.problems.some(
        (p) =>
          p.level === "error" &&
          p.item === "lens" &&
          p.message.includes('"rumors"'),
      ),
    ).toBe(true);
    expect(
      (collidingLib.items.get("harbor#lens") as OtherItem).effects,
    ).toBeUndefined();
    // Rule itself remains intact and error-free.
    expect(collidingLib.items.has("harbor#count-rumor")).toBe(true);
    expect(collidingLib.items.has("harbor#third-rumor")).toBe(true);
  });

  it("renders each triggers in plain-language rule previews with per-item once semantics and separate apply group note (zh & en)", () => {
    const pluginZhFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "name: 任务",
        "language: zh-CN",
        "items:",
        "  - { type: type, id: quest, name: 任务, fields: { steps: [event], reward: effect } }",
        "  - { type: type, id: vow, name: 誓言, fields: { oath: event, outcome: effect, price: effect } }",
      ].join("\n"),
      "rules.md":
        "---\ntype: rule\n---\n- 每个任务做完后发提示并给奖励。\n- 每个誓言实现后执行结果。\n",
      [LOCK_FILE]: formatRuleLock({
        rules: [
          {
            sentence: "每个任务做完后发提示并给奖励。",
            confirmed: false,
            items: [
              {
                type: "trigger",
                id: "finish-q",
                each: "quest",
                event: "steps",
                do: [{ notice: "完成「{name}」" }, { apply: "reward" }],
              },
            ],
          },
          {
            sentence: "每个誓言实现后执行结果。",
            confirmed: false,
            items: [
              {
                type: "trigger",
                id: "finish-v",
                each: "vow",
                event: "oath",
                do: [{ apply: "outcome" }],
              },
            ],
          },
        ],
        effects: [],
      }),
    });
    const inspectedZh = inspectRuleLock(pluginZhFiles);
    expect(inspectedZh.findings.size).toBe(0);
    const zh0 = inspectedZh.sentences[0]!;
    const zh1 = inspectedZh.sentences[1]!;
    expect(zh0.kind).toBe("rule");
    expect(zh1.kind).toBe("rule");
    if (zh0.kind === "rule" && zh1.kind === "rule") {
      expect(
        describeRule(zh0.rule, {
          library: inspectedZh.library,
          package: inspectedZh.package,
          packageId: "quests",
          language: "zh-CN",
        }),
      ).toBe(
        [
          "当每个「任务」条目完成全部步骤时（每个条目各执行一次）：",
          "  提示玩家：完成「{name}」",
          "  执行该条目的效果（单独成组，失败不影响其余）",
        ].join("\n"),
      );
      expect(
        describeRule(zh1.rule, {
          library: inspectedZh.library,
          package: inspectedZh.package,
          packageId: "quests",
          language: "zh-CN",
        }),
      ).toBe(
        [
          "当每个「誓言」条目发生对应事件时（每个条目各执行一次）：",
          "  执行该条目的效果（outcome）（单独成组，失败不影响其余）",
        ].join("\n"),
      );
    }

    const pluginEnFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "name: Quests",
        "language: en-US",
        "items:",
        "  - { type: type, id: quest, name: Quest, fields: { steps: [event], reward: effect } }",
      ].join("\n"),
      "rules.md":
        "---\ntype: rule\nsecret: true\n---\n- Finish every quest and grant its reward.\n",
      [LOCK_FILE]: formatRuleLock({
        rules: [
          {
            sentence: "Finish every quest and grant its reward.",
            confirmed: false,
            items: [
              {
                type: "trigger",
                id: "finish-q",
                each: "quest",
                event: "steps",
                do: [{ notice: "Prize {name}" }, { apply: "reward" }],
              },
            ],
          },
        ],
        effects: [],
      }),
    });
    const inspectedEn = inspectRuleLock(pluginEnFiles);
    const en0 = inspectedEn.sentences[0]!;
    if (en0.kind === "rule") {
      const rendered = describeRule(en0.rule, {
        library: inspectedEn.library,
        package: inspectedEn.package,
        packageId: "quests",
        language: "en-US",
      });
      expect(rendered).toBe(
        [
          'When each "Quest" item finishes all steps (once per item, secret):',
          "  Notice player: Prize {name}",
          "  apply this item's effect (runs separately; failure does not affect the rest)",
        ].join("\n"),
      );
      expect(rendered).not.toContain("each time this becomes true");
    }
  });
});

describe("audit-3 fixes (core)", () => {
  it("refuses translate, merge and confirm when target or any --with package has loadPackage errors (items 1 & 2)", async () => {
    const depBad = loadPackage(
      files({
        "package.yaml": "kind: plugin\nid: dep\n",
        "states.yaml": "items: [",
      }),
    );
    const plugFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: plug",
        "needs: [dep]",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: v, name: V, list: offer, show: [name, deal], button: { text: Go, apply: deal } }",
        "  - { type: offer, id: x, name: X, deal: 加一点 }",
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "x",
            field: "deal",
            sentence: "加一点",
            confirmed: true,
            effect: { repeat: "once", do: [{ add: { "dep#points": 1 } }] },
          },
        ],
      }),
    });

    const unusedModel = scriptedModel([]);
    await expect(
      translateRules({
        files: plugFiles,
        withPackages: [depBad],
        model: unusedModel,
      }),
    ).rejects.toThrow(/dep[\s\S]*states\.yaml/);
    expect(unusedModel.requests).toHaveLength(0);

    const mergeRes = mergeRuleLock({
      files: plugFiles,
      withPackages: [depBad],
      translations: new Map(),
    });
    expect(mergeRes.ok).toBe(false);
    if (!mergeRes.ok) {
      expect(mergeRes.error).toContain("states.yaml");
    }

    // Broken target file refuses confirmRules (prevents index shift to another effect).
    const brokenTarget = harborWithEffects({
      "a.yaml": "items: [",
      "b.yaml": "type: offer\nitems:\n  - { id: y, name: Y, deal: 给绳子 }\n",
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "x",
            field: "deal",
            sentence: "给铜币",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "coin", from: "mara", to: "player" } }],
            },
          },
          {
            item: "y",
            field: "deal",
            sentence: "给绳子",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "rope", from: "mara", to: "player" } }],
            },
          },
        ],
      }),
    });
    const confBadTarget = confirmRules(brokenTarget, [1], [SHOP_PLUGIN_ZH]);
    expect(confBadTarget.ok).toBe(false);
    if (!confBadTarget.ok) {
      expect(confBadTarget.error).toContain("a.yaml");
    }

    // Broken --with plugin package.yaml also refuses confirmRules.
    const brokenPlugin = loadPackage(files({ "package.yaml": "kind: [" }));
    const twoPlugWorld = harborWithEffects({
      "offers.yaml":
        "type: offer\nitems:\n  - { id: y, name: Y, deal: 给绳子 }\n",
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "y",
            field: "deal",
            sentence: "给绳子",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "rope", from: "mara", to: "player" } }],
            },
          },
        ],
      }),
    });
    const confBadPlugin = confirmRules(
      twoPlugWorld,
      [1],
      [brokenPlugin, SHOP_PLUGIN_ZH],
    );
    expect(confBadPlugin.ok).toBe(false);
    if (!confBadPlugin.ok) {
      expect(confBadPlugin.error).toContain("package.yaml");
    }
  });

  it("excludes only rule counters that actually entered pkg.items, never hiding authored states (item 4)", async () => {
    const pkgFiles = harborWithEffects({
      "states.yaml": [
        "type: state",
        "items:",
        "  - { id: sky, name: 天色, value: 晴, options: [晴, 雾] }",
        "  - { id: coins, name: 钱袋, value: 0 }",
      ].join("\n"),
      "rules.md": "---\ntype: rule\n---\n- 玩家捡钱时记一次。\n",
      "offers.yaml":
        "type: offer\nitems:\n  - { id: gain, name: 挣钱, deal: 钱袋加 1 }\n",
      [LOCK_FILE]: formatRuleLock({
        rules: [
          {
            sentence: "玩家捡钱时记一次。",
            confirmed: false,
            items: [
              { type: "state", id: "coins", name: "计数", value: 0, min: 0 },
              {
                type: "trigger",
                id: "count-pick",
                event: "玩家捡钱",
                do: [{ add: { coins: 1 } }],
              },
            ],
          },
        ],
        effects: [
          {
            item: "gain",
            field: "deal",
            sentence: "钱袋加 1",
            confirmed: false,
            effect: { repeat: "once", do: [{ add: { coins: 1 } }] },
          },
        ],
      }),
    });

    // Confirm ONLY the effect (#2), leaving the pending rule with counter `id: coins` unconfirmed.
    const conf = confirmRules(pkgFiles, [2], [SHOP_PLUGIN_ZH]);
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;

    const lib = buildLibrary([conf.package, SHOP_PLUGIN_ZH]);
    expect(lib.problems.filter((p) => p.level === "error")).toEqual([]);
    expect((lib.items.get("harbor#gain") as OtherItem).effects?.deal).toEqual({
      repeat: "once",
      do: [{ kind: "add", state: "harbor#coins", value: 1 }],
    });

    // Prompt inventory also still exposes the author's real `coins` state while the rule is pending.
    const newOfferFiles = new Map([
      ...pkgFiles,
      [
        "offers.yaml",
        "type: offer\nitems:\n  - { id: gain, name: 挣钱, deal: 钱袋加 2 }\n",
      ],
    ]);
    const probeModel = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: { repeat: "once", do: [{ add: { coins: 2 } }] },
                },
              ],
            },
          },
        ],
      },
    ]);
    await translateRules({
      files: newOfferFiles,
      withPackages: [SHOP_PLUGIN_ZH],
      model: probeModel,
    });
    expect(probeModel.requests[0]!.messages[0]!.text).toContain("coins (钱袋)");
  });

  it("honestly renders no-entrypoint, trigger-only, and button+ending effects in zh and en (item 5)", () => {
    const deadZh = loadPackage(
      files({
        "package.yaml":
          "kind: plugin\nid: dead\nname: 空插件\nitems:\n  - { type: type, id: deed, fields: { deal: effect } }\n",
      }),
    );
    const autoZh = loadPackage(
      files({
        "package.yaml":
          "kind: plugin\nid: auto\nname: 自动\nitems:\n  - { type: type, id: task, fields: { steps: [event], reward: effect } }\n  - { type: trigger, id: fin, each: task, event: steps, do: [{ apply: reward }] }\n",
      }),
    );
    const deadEn = loadPackage(
      files({
        "package.yaml":
          "kind: plugin\nid: dead\nname: Empty\nitems:\n  - { type: type, id: deed, fields: { deal: effect } }\n",
      }),
    );
    const autoEn = loadPackage(
      files({
        "package.yaml":
          "kind: plugin\nid: auto\nname: Auto\nitems:\n  - { type: type, id: task, fields: { steps: [event], reward: effect } }\n  - { type: trigger, id: fin, each: task, event: steps, do: [{ apply: reward }] }\n",
      }),
    );
    const shopEn = loadPackage(
      files({
        "package.yaml":
          "kind: plugin\nid: shop\nname: Shop\nitems:\n  - { type: type, id: offer, fields: { deal: effect } }\n  - { type: view, id: v, name: Shop, list: offer, show: [name, deal], button: { text: Buy, apply: deal } }\n",
      }),
    );

    const zhFiles = harborWithEffects({
      "items.yaml": [
        "items:",
        "  - { type: deed, id: d1, name: 无人问津, deal: 给一枚铜币 }",
        "  - { type: task, id: t1, name: 自动可重, steps: [一步], reward: 给一枚铜币 }",
        "  - { type: offer, id: o1, name: 结局按钮, deal: 结束一切 }",
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "d1",
            field: "deal",
            sentence: "给一枚铜币",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "coin", from: "mara", to: "player" } }],
            },
          },
          {
            item: "t1",
            field: "reward",
            sentence: "给一枚铜币",
            after: "steps",
            confirmed: false,
            effect: {
              repeat: "many",
              do: [{ give: { thing: "coin", from: "mara", to: "player" } }],
            },
          },
          {
            item: "o1",
            field: "deal",
            sentence: "结束一切",
            confirmed: false,
            effect: { repeat: "many", do: [{ end: "故事落幕。" }] },
          },
        ],
      }),
    });
    const zhIns = inspectRuleLock(zhFiles, [deadZh, autoZh, SHOP_PLUGIN_ZH]);
    const zhOut = zhIns.sentences.map((s) =>
      s.kind === "effect"
        ? describeEffect(s.effect, {
            library: zhIns.library,
            package: zhIns.package,
            packageId: "harbor",
            language: "zh-CN",
          })
        : "",
    );
    expect(zhOut[0]).toBe(
      [
        "现在没有东西会执行它，只一次：",
        "  玛拉 → 玩家  铜币 ×1",
        "  这一步玩家不用交出东西",
      ].join("\n"),
    );
    expect(zhOut[1]).toBe(
      [
        "前面这件事发生以后自动执行，允许重复（当前无按钮，自动只触发一次）：",
        "  玛拉 → 玩家  铜币 ×1",
        "  这一步玩家不用交出东西",
      ].join("\n"),
    );
    expect(zhOut[2]).toBe(
      [
        "由玩家在‘交易’面板上点按钮执行，只在还没有结局时能执行，最多成功一次：",
        "  达成结局：故事落幕。",
      ].join("\n"),
    );
    expect(zhOut[2]).not.toContain("可以多次");

    const enFiles = files({
      "package.yaml": "kind: world\nid: harbor\nlanguage: en-US\nstart: pier\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: thing, id: coin, name: Coin, stock: { mara: 5 } }",
        "  - { type: deed, id: d1, name: Unwired, deal: Give a coin }",
        "  - { type: task, id: t1, name: AutoOnly, steps: [Step one], reward: Give a coin }",
        "  - { type: offer, id: o1, name: EndBtn, deal: End it all }",
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "d1",
            field: "deal",
            sentence: "Give a coin",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "coin", from: "mara", to: "player" } }],
            },
          },
          {
            item: "t1",
            field: "reward",
            sentence: "Give a coin",
            after: "steps",
            confirmed: false,
            effect: {
              repeat: "many",
              do: [{ give: { thing: "coin", from: "mara", to: "player" } }],
            },
          },
          {
            item: "o1",
            field: "deal",
            sentence: "End it all",
            confirmed: false,
            effect: { repeat: "many", do: [{ end: "Curtain falls." }] },
          },
        ],
      }),
    });
    const enIns = inspectRuleLock(enFiles, [deadEn, autoEn, shopEn]);
    const enOut = enIns.sentences.map((s) =>
      s.kind === "effect"
        ? describeEffect(s.effect, {
            library: enIns.library,
            package: enIns.package,
            packageId: "harbor",
            language: "en-US",
          })
        : "",
    );
    expect(enOut[0]).toBe(
      [
        "Nothing runs it right now, once:",
        "  Mara -> player: Coin x1",
        "  the player gives up nothing in this step",
      ].join("\n"),
    );
    expect(enOut[1]).toBe(
      [
        "After that event happens, runs automatically, allows repeat (no button right now; automatic trigger runs once):",
        "  Mara -> player: Coin x1",
        "  the player gives up nothing in this step",
      ].join("\n"),
    );
    expect(enOut[2]).toBe(
      [
        'Run by the player clicking the button on the "Shop" panel, only while there is no ending yet, at most once:',
        "  reach ending: Curtain falls.",
      ].join("\n"),
    );
    expect(enOut[2]).not.toContain("multiple times");
  });

  it("skips stuck retry when translating more than one batch so cross-batch rule+effect dependencies are not discarded (item 6)", async () => {
    const pkgFiles = harborWithEffects({
      "states.yaml": [
        "type: state",
        "items:",
        "  - { id: pass, name: 通行许可, value: false, by: owner }",
      ].join("\n"),
      "rules.md":
        "---\ntype: rule\n---\n- 玩家向玛拉报上姓名时获得通行许可。\n",
      "offers.yaml":
        "type: offer\nitems:\n  - { id: vip, name: 贵宾绳, deal: 有通行许可时领取绳子 }\n",
    });

    // Only 2 replies total (1 rule batch + 1 effect batch, NO stuck retry!)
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
                      id: "grant-pass",
                      event: "玩家向玛拉报上姓名",
                      do: [{ set: { pass: true } }],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: {
                    when: { pass: true },
                    repeat: "once",
                    do: [
                      { give: { thing: "rope", from: "mara", to: "player" } },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);

    const res = await translateAndMerge(pkgFiles, model, [SHOP_PLUGIN_ZH]);
    model.assertDone();
    expect(model.requests).toHaveLength(2);
    const lockFiles = new Map([...pkgFiles, [LOCK_FILE, res.lockYaml]]);
    const inspected = inspectRuleLock(lockFiles, [SHOP_PLUGIN_ZH]);
    expect(inspected.sentences.map((s) => s.status)).toEqual([
      "pending",
      "pending",
    ]);
    expect(inspected.findings.size).toBe(0);
  });

  it("redacts foreign package errors from all model retry messages and written missing explanations (item 7)", async () => {
    const foreignPkg = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: foreign",
          "needs: [harbor]",
          "items:",
          "  - type: trigger",
          "    id: special-secret-id",
          "    secret: true",
          '    when: { "harbor#phantom": true }',
          "    do: [{ tell: 秘密触发 }]",
        ].join("\n"),
      }),
    );
    const pkgFiles = harborWithEffects({
      "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
    });
    const clashReply = {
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
                    id: "phantom",
                    when: { sky: "雾" },
                    forbid: "开船",
                  },
                ],
              },
            ],
          },
        },
      ],
    };
    const model = scriptedModel([clashReply, clashReply]);
    const res = await translateAndMerge(pkgFiles, model, [foreignPkg]);
    model.assertDone();

    const allModelText = model.requests
      .flatMap((r) => r.messages.map((m) => m.text))
      .join("\n");
    const retryTool = model.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    const writtenMissing = res.package.rules[0]!.missing ?? "";

    expect(retryTool).toContain('it breaks something in package "foreign"');
    expect(writtenMissing).toContain(
      'it breaks something in package "foreign"',
    );
    for (const haystack of [allModelText, writtenMissing, res.lockYaml]) {
      expect(haystack).not.toContain("special-secret-id");
      expect(haystack).not.toContain("is a trigger, not a state");
      expect(haystack).not.toContain("harbor#phantom");
    }
  });

  it("truncates model missing explanations to 300 characters (item 8)", async () => {
    const pkgFiles = harborWithEffects({
      "offers.yaml":
        "type: offer\nitems:\n  - { id: o1, name: 交易, deal: 买船票 }\n",
    });
    const longMissing = "缺少船票".repeat(200);
    const model = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: { results: [{ rule: 1, missing: longMissing }] },
          },
        ],
      },
    ]);
    const res = await translateAndMerge(pkgFiles, model, [SHOP_PLUGIN_ZH]);
    const stored = res.package.effects[0]!.missing!;
    expect([...stored].length).toBeLessThanOrEqual(300);
  });

  it("preserves effect lock order in-place, keeps unselected/stale entries on confirm, and prunes source-stale entries on merge even without plugin (item 9)", () => {
    const baseFiles = harborWithEffects({
      "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
      "items.yaml": [
        "items:",
        "  - { type: quest, id: q1, name: 任务, steps: [一], reward: 玛拉给玩家 5 枚铜币 }",
        "  - { type: offer, id: o1, name: 交易, deal: 给绳子 }",
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [
          {
            sentence: "雾大时不能开船。",
            confirmed: false,
            items: [
              {
                type: "trigger",
                id: "fog-ban",
                when: { sky: "雾" },
                forbid: "开船",
              },
            ],
          },
        ],
        effects: [
          {
            item: "q1",
            field: "reward",
            sentence: "玛拉给玩家 5 枚铜币",
            after: "steps",
            confirmed: true,
            effect: {
              repeat: "once",
              do: [
                {
                  give: { thing: "coin", from: "mara", to: "player", count: 5 },
                },
              ],
            },
          },
          {
            item: "o1",
            field: "deal",
            sentence: "给绳子",
            confirmed: true,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "rope", from: "mara", to: "player" } }],
            },
          },
        ],
      }),
    });

    // Only shop plugin loaded (q1 is unloaded, o1 is loaded): 0-translation merge MUST keep [q1, o1] order!
    const mergedPartial = mergeRuleLock({
      files: baseFiles,
      withPackages: [SHOP_PLUGIN_ZH],
      translations: new Map(),
    });
    expect(mergedPartial.ok).toBe(true);
    if (!mergedPartial.ok) return;
    expect(mergedPartial.changed).toBe(false);
    expect(mergedPartial.package.effects.map((e) => e.item)).toEqual([
      "q1",
      "o1",
    ]);

    // Edit q1's sentence in source:
    const editedFiles = new Map([
      ...baseFiles,
      [
        "items.yaml",
        [
          "items:",
          "  - { type: quest, id: q1, name: 任务, steps: [一], reward: 玛拉给玩家 9 枚铜币 }",
          "  - { type: offer, id: o1, name: 交易, deal: 给绳子 }",
        ].join("\n"),
      ],
    ]);
    // Confirming rule #1 leaves stale q1 and o1 untouched in exact order.
    const confRule = confirmRules(editedFiles, [1], [SHOP_PLUGIN_ZH]);
    expect(confRule.ok).toBe(true);
    if (!confRule.ok) return;
    expect(confRule.package.effects.map((e) => e.item)).toEqual(["q1", "o1"]);

    // Merge WITHOUT quests plugin still prunes q1 because its sentence changed in source!
    const mergePrune = mergeRuleLock({
      files: editedFiles,
      withPackages: [SHOP_PLUGIN_ZH],
      translations: new Map(),
    });
    expect(mergePrune.ok).toBe(true);
    if (!mergePrune.ok) return;
    expect(mergePrune.package.effects.map((e) => e.item)).toEqual(["o1"]);
  });

  it("disambiguates cross-package same-name things with full ref while ignoring foreign secrets (item 11)", () => {
    const bank = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: bank",
          "language: en-US",
          "items:",
          "  - { type: thing, id: coins, name: Gold, stock: { player: 5 } }",
          "  - { type: thing, id: secret-gem, name: Ruby, secret: true, stock: {} }",
        ].join("\n"),
      }),
    );
    const traderFiles = files({
      "package.yaml": [
        "kind: plugin",
        "id: a",
        "needs: [bank]",
        "language: en-US",
        "items:",
        "  - { type: thing, id: coins, name: Gold, stock: { player: 5 } }",
        "  - { type: thing, id: ruby, name: Ruby, stock: { player: 1 } }",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: v, name: Shop, list: offer, show: [name, deal], button: { text: Buy, apply: deal } }",
        "  - { type: offer, id: o1, name: Local Gold, deal: spend local gold }",
        "  - { type: offer, id: o2, name: Bank Gold, deal: spend bank gold }",
        "  - { type: offer, id: o3, name: My Ruby, deal: spend ruby }",
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "o1",
            field: "deal",
            sentence: "spend local gold",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "coins", from: "player", to: "none" } }],
            },
          },
          {
            item: "o2",
            field: "deal",
            sentence: "spend bank gold",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [
                { give: { thing: "bank#coins", from: "player", to: "none" } },
              ],
            },
          },
          {
            item: "o3",
            field: "deal",
            sentence: "spend ruby",
            confirmed: false,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "ruby", from: "player", to: "none" } }],
            },
          },
        ],
      }),
    });

    const ins = inspectRuleLock(traderFiles, [bank]);
    const lines = ins.sentences.map((s) =>
      s.kind === "effect"
        ? describeEffect(s.effect, {
            library: ins.library,
            package: ins.package,
            packageId: "a",
            language: "en-US",
          })
        : "",
    );
    expect(lines[0]).toContain("player uses up Gold (a#coins) x1");
    expect(lines[1]).toContain("player uses up Gold (bank#coins) x1");
    // Foreign secret `bank#secret-gem` (Ruby) must NOT disambiguate `a#ruby`!
    expect(lines[2]).toContain("player uses up Ruby x1");
    expect(lines[2]).not.toContain("a#ruby");
  });

  it("rejects duplicate rule numbers in one call or split across two tool calls, reports empty batch errors with batch kind, and restores rule/effect retry wording (items 12 & 13)", async () => {
    const pkgFiles = harborWithEffects({
      "offers.yaml": [
        "type: offer",
        "items:",
        "  - { id: o1, name: 一, deal: 给一枚铜币 }",
        "  - { id: o2, name: 二, deal: 给一根绳子 }",
      ].join("\n"),
    });

    // 1. Duplicate #1 inside one results array -> fails #1, accepts #2, retries with `with only those effect numbers.`
    const dupSameCall = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: { repeat: "once", do: [{ tell: "first" }] },
                },
                {
                  rule: 1,
                  effect: { repeat: "once", do: [{ tell: "second" }] },
                },
                {
                  rule: 2,
                  effect: {
                    repeat: "once",
                    do: [
                      { give: { thing: "rope", from: "mara", to: "player" } },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: {
                    repeat: "once",
                    do: [
                      { give: { thing: "coin", from: "mara", to: "player" } },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);
    const res1 = await translateAndMerge(pkgFiles, dupSameCall, [
      SHOP_PLUGIN_ZH,
    ]);
    dupSameCall.assertDone();
    const retryMsg1 = dupSameCall.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(retryMsg1).toContain("duplicate");
    expect(retryMsg1).toContain("with only those effect numbers.");
    expect(res1.package.effects[0]?.effect).toEqual({
      repeat: "once",
      do: [{ give: { thing: "coin", from: "mara", to: "player" } }],
    });
    expect(res1.package.effects[1]?.effect).toEqual({
      repeat: "once",
      do: [{ give: { thing: "rope", from: "mara", to: "player" } }],
    });

    // 2. Duplicate #1 split across two toolCalls in the same assistant reply -> fails #1, keeps #2, retries #1!
    const dupTwoCalls = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: { repeat: "once", do: [{ tell: "first" }] },
                },
                {
                  rule: 2,
                  effect: {
                    repeat: "once",
                    do: [
                      { give: { thing: "rope", from: "mara", to: "player" } },
                    ],
                  },
                },
              ],
            },
          },
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: { repeat: "once", do: [{ tell: "second" }] },
                },
              ],
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                {
                  rule: 1,
                  effect: {
                    repeat: "once",
                    do: [
                      { give: { thing: "coin", from: "mara", to: "player" } },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);
    const res2 = await translateAndMerge(pkgFiles, dupTwoCalls, [
      SHOP_PLUGIN_ZH,
    ]);
    dupTwoCalls.assertDone();
    expect(res2.package.effects[0]?.effect).toEqual({
      repeat: "once",
      do: [{ give: { thing: "coin", from: "mara", to: "player" } }],
    });

    // 3. Rule retry wording explicitly says `with only those rule numbers.`
    const ruleOnly = harborWithEffects({
      "rules.md": "---\ntype: rule\n---\n- 雾大时不能开船。\n",
    });
    const ruleRetry = scriptedModel([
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
                      id: "bad",
                      when: { nope: 1 },
                      forbid: "开船",
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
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
              ],
            },
          },
        ],
      },
    ]);
    await translateAndMerge(ruleOnly, ruleRetry);
    ruleRetry.assertDone();
    const ruleRetryMsg = ruleRetry.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(ruleRetryMsg).toContain("with only those rule numbers.");

    // 4. Empty Error message still records a non-empty failure attributed to the effect batch!
    const emptyErrRes = await translateRules({
      files: pkgFiles,
      withPackages: [SHOP_PLUGIN_ZH],
      model: async () => {
        throw new Error();
      },
    });
    expect(emptyErrRes.errors).toHaveLength(1);
    expect(emptyErrRes.errors[0]).toMatch(/effect/i);
    expect(emptyErrRes.errors[0]!.length).toBeGreaterThan(10);
  });

  it("ignores repeats of earlier-accepted numbers during retry while still failing duplicates of newly-accepted ones (audit-3b #2)", async () => {
    const pkgFiles = harborWithEffects({
      "rules.md": [
        "---",
        "type: rule",
        "---",
        "- 雾大时不能开船。",
        "- 晴天时把雾设为假。",
      ].join("\n"),
    });

    const rule1First = [
      {
        type: "trigger",
        id: "fog-ban-first",
        when: { sky: "雾" },
        forbid: "开船",
      },
    ];
    const rule1Repeat = [
      {
        type: "trigger",
        id: "fog-ban-repeat",
        when: { sky: "雾" },
        forbid: "别的",
      },
    ];
    const rule2Good = [
      {
        type: "trigger",
        id: "clear-fog",
        when: { sky: "晴" },
        do: [{ set: { sky: "晴" } }],
      },
    ];
    const rule2Bad = [
      {
        type: "trigger",
        id: "bad-r2",
        when: { nope: 1 },
        forbid: "开船",
      },
    ];

    // Case A: Retry splits duplicate rule #1 (already accepted on attempt 1) across two toolCalls!
    const retrySplitDup = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                { rule: 1, items: rule1First },
                { rule: 2, items: rule2Bad },
              ],
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                { rule: 2, items: rule2Good },
                { rule: 1, items: rule1Repeat },
              ],
            },
          },
          {
            name: "translate",
            input: {
              results: [{ rule: 1, items: rule1Repeat }],
            },
          },
        ],
      },
    ]);
    const resA = await translateAndMerge(pkgFiles, retrySplitDup);
    retrySplitDup.assertDone();
    expect(resA.package.rules[0]?.status).toBe("pending");
    expect(resA.package.rules[0]?.items[0]?.id).toBe("fog-ban-first");
    expect(resA.package.rules[1]?.status).toBe("pending");
    expect(resA.package.rules[1]?.items[0]?.id).toBe("clear-fog");

    // Case B: Retry repeats earlier-accepted rule #1 twice inside the same tool call!
    const retrySameCallDup = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                { rule: 1, items: rule1First },
                { rule: 2, items: rule2Bad },
              ],
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                { rule: 1, items: rule1Repeat },
                { rule: 1, items: rule1Repeat },
                { rule: 2, items: rule2Good },
              ],
            },
          },
        ],
      },
    ]);
    const resB = await translateAndMerge(pkgFiles, retrySameCallDup);
    retrySameCallDup.assertDone();
    expect(resB.package.rules[0]?.status).toBe("pending");
    expect(resB.package.rules[0]?.items[0]?.id).toBe("fog-ban-first");
    expect(resB.package.rules[1]?.status).toBe("pending");

    // Case C (control): Retry gives two conflicting calls for rule #2 (newly accepted on attempt 2) -> #2 fails, #1 stays!
    const rule2Alt = [
      {
        type: "trigger",
        id: "clear-fog-alt",
        when: { sky: "雾" },
        do: [{ set: { sky: "晴" } }],
      },
    ];
    const retryNewDup = scriptedModel([
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [
                { rule: 1, items: rule1First },
                { rule: 2, items: rule2Bad },
              ],
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "translate",
            input: {
              results: [{ rule: 2, items: rule2Good }],
            },
          },
          {
            name: "translate",
            input: {
              results: [{ rule: 2, items: rule2Alt }],
            },
          },
        ],
      },
    ]);
    const resC = await translateAndMerge(pkgFiles, retryNewDup);
    retryNewDup.assertDone();
    expect(resC.package.rules[0]?.status).toBe("pending");
    expect(resC.package.rules[0]?.items[0]?.id).toBe("fog-ban-first");
    expect(resC.package.rules[1]?.status).toBe("missing");
    expect(resC.package.rules[1]?.missing).toContain("duplicate");
  });

  it("replaces a re-translated middle effect in-place without moving it to the end (audit-3b #4)", async () => {
    const pkgFiles = harborWithEffects({
      "offers.yaml": [
        "type: offer",
        "items:",
        "  - { id: a, name: 甲, deal: 给一枚铜币 }",
        "  - { id: b, name: 乙, deal: 给两枚铜币 }",
        "  - { id: c, name: 丙, deal: 给一根绳子 }",
      ].join("\n"),
      [LOCK_FILE]: formatRuleLock({
        rules: [],
        effects: [
          {
            item: "a",
            field: "deal",
            sentence: "给一枚铜币",
            confirmed: true,
            effect: {
              repeat: "once",
              do: [
                {
                  give: { thing: "coin", from: "mara", to: "player", count: 1 },
                },
              ],
            },
          },
          {
            item: "b",
            field: "deal",
            sentence: "给两枚铜币",
            missing: "旧翻译失败",
          },
          {
            item: "c",
            field: "deal",
            sentence: "给一根绳子",
            confirmed: true,
            effect: {
              repeat: "once",
              do: [{ give: { thing: "rope", from: "mara", to: "player" } }],
            },
          },
        ],
      }),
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
                  effect: {
                    repeat: "once",
                    do: [
                      {
                        give: {
                          thing: "coin",
                          from: "mara",
                          to: "player",
                          count: 2,
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);

    const merged = await translateAndMerge(pkgFiles, model, [SHOP_PLUGIN_ZH]);
    model.assertDone();
    expect(merged.package.effects.map((e) => e.item)).toEqual(["a", "b", "c"]);
    expect(merged.package.effects[0]?.confirmed).toBe(true);
    expect(merged.package.effects[1]?.confirmed).toBe(false);
    expect(merged.package.effects[1]?.missing).toBeUndefined();
    expect(merged.package.effects[1]?.effect).toEqual({
      repeat: "once",
      do: [{ give: { thing: "coin", from: "mara", to: "player", count: 2 } }],
    });
    expect(merged.package.effects[2]?.confirmed).toBe(true);
    const posA = merged.lockYaml.indexOf("item: a");
    const posB = merged.lockYaml.indexOf("item: b");
    const posC = merged.lockYaml.indexOf("item: c");
    expect(posA).toBeGreaterThan(-1);
    expect(posA).toBeLessThan(posB);
    expect(posB).toBeLessThan(posC);
  });

  it("fix-5 #6: states secret button items only become clickable once revealed, and lists steps above effect bodies in formatRuleListing", () => {
    const worldFiles = files({
      "package.yaml": "kind: world\nid: harbor\nlanguage: zh-CN\nstart: pier\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: character, id: mara, name: 玛拉, at: pier }",
        "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10, player: 10 } }",
        "  - { type: thing, id: pass, name: 密令, secret: true, stock: { mara: 1 } }",
        "  - type: offer",
        "    id: secret-deal",
        "    name: 暗市密令",
        "    secret: true",
        "    deal: 付给玛拉 2 枚铜币换密令",
        "  - type: quest",
        "    id: secret-quest",
        "    name: 暗线任务",
        "    secret: true",
        "    steps: [发现暗号, 找到接头人]",
        "    reward: 玛拉给玩家 3 枚铜币",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        "  - item: secret-deal",
        "    field: deal",
        "    sentence: 付给玛拉 2 枚铜币换密令",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - give: { thing: coin, from: player, to: mara, count: 2 }",
        "        - give: { thing: pass, from: mara, to: player }",
        "  - item: secret-quest",
        "    field: reward",
        "    sentence: 玛拉给玩家 3 枚铜币",
        "    after: steps",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - give: { thing: coin, from: mara, to: player, count: 3 }",
      ].join("\n"),
    });
    const insp = inspectRuleLock(worldFiles, [
      SHOP_PLUGIN_ZH,
      QUESTS_PLUGIN_ZH,
    ]);
    const listZh = formatRuleListing(insp, "zh");
    // Secret button-only item: says "公开以后，玩家可以在‘交易’面板上点按钮"
    expect(listZh).toContain(
      "公开以后，玩家可以在‘交易’面板上点按钮，只一次（秘密）：",
    );
    // Secret auto+button quest: lists the steps directly above "上面几步都发生以后" AND marks secret button clickable only once revealed!
    expect(listZh).toContain(
      [
        "2. [已确认] quest「暗线任务」（reward）：玛拉给玩家 3 枚铜币",
        "   依次要发生：发现暗号 → 找到接头人",
        "   上面几步都发生以后自动执行；公开以后，玩家也可以在‘任务’面板上点按钮，只一次（秘密）：",
        "     玛拉 → 玩家  铜币 ×3",
        "     这一步玩家不用交出东西",
      ].join("\n"),
    );

    // English equivalent
    const enWorld = files({
      "package.yaml": "kind: world\nid: harbor\nlanguage: en-US\nstart: pier\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: thing, id: coin, name: Coin, stock: { mara: 10, player: 10 } }",
        "  - { type: thing, id: pass, name: Secret Pass, secret: true, stock: { mara: 1 } }",
        "  - type: offer",
        "    id: secret-deal",
        "    name: Black Market Pass",
        "    secret: true",
        "    deal: Pay Mara 2 coins for the pass",
        "  - type: quest",
        "    id: secret-quest",
        "    name: Shadow Trail",
        "    secret: true",
        "    steps: [Find the cipher, Meet the contact]",
        "    reward: Mara gives player 3 coins",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        "  - item: secret-deal",
        "    field: deal",
        "    sentence: Pay Mara 2 coins for the pass",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - give: { thing: coin, from: player, to: mara, count: 2 }",
        "        - give: { thing: pass, from: mara, to: player }",
        "  - item: secret-quest",
        "    field: reward",
        "    sentence: Mara gives player 3 coins",
        "    after: steps",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - give: { thing: coin, from: mara, to: player, count: 3 }",
      ].join("\n"),
    });
    const shopEn = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: shop",
          "items:",
          "  - { type: type, id: offer, name: Offer, fields: { deal: effect } }",
          "  - { type: view, id: market, name: Shop, list: offer, show: [name], button: { text: Buy, apply: deal } }",
        ].join("\n"),
      }),
    );
    const questsEn = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: quests",
          "items:",
          "  - { type: type, id: quest, name: Quest, fields: { steps: [event], reward: effect } }",
          "  - { type: trigger, id: fin, each: quest, event: steps, do: [{ apply: reward }] }",
          "  - { type: view, id: board, name: Quests, list: quest, show: [name], button: { text: Claim, apply: reward } }",
        ].join("\n"),
      }),
    );
    const listEn = formatRuleListing(
      inspectRuleLock(enWorld, [shopEn, questsEn]),
      "en",
    );
    expect(listEn).toContain(
      'Once revealed, the player can click the button on the "Shop" panel, once (secret):',
    );
    expect(listEn).toContain(
      [
        '2. [confirmed] Quest "Shadow Trail": Mara gives player 3 coins',
        "   In order: Find the cipher -> Meet the contact",
        '   After all steps above happen, runs automatically; once revealed, the player can also click the button on the "Quests" panel, once (secret):',
        "     Mara -> player: Coin x3",
        "     the player gives up nothing in this step",
      ].join("\n"),
    );
  });
});
