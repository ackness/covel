import { describe, expect, it, vi } from "vitest";
import {
  buildLibrary,
  foldLog,
  loadPackage,
  LOCK_FILE,
  MINE,
  openGame,
  type GameStore,
  type Json,
  type Limits,
  type LoadedPackage,
  type Model,
  type ModelRequest,
  type RuntimeContext,
} from "../src/index.js";
import { memoryStore, scriptedModel, silentJudge } from "../src/testing.js";

function pkgFromYaml(
  packageYaml: string,
  extra: Record<string, string> = {},
): LoadedPackage {
  const files = new Map<string, string>([
    ["package.yaml", packageYaml],
    ...Object.entries(extra),
  ]);
  return loadPackage(files);
}

function makeKilnWorld(): LoadedPackage {
  return pkgFromYaml(
    `kind: world
id: kiln
name: 窑镇
language: zh-CN
start: yard
items:
  - { type: place, id: yard, name: 窑场, text: 晒坯的空地。 }
  - { type: character, id: han, name: 韩师傅, at: yard, text: 看窑的人。 }
  - { type: thing, id: coin, name: 铜板, stock: { han: 10, player: 3 }, by: owner }
  - { type: thing, id: lantern, name: 灯笼, stock: { player: 1 } }
  - { type: thing, id: deed, name: 埋着的地契, stock: { han: 1 }, secret: true }
  - { type: character, id: ghost, name: 井中人, at: yard, secret: true }
  - { type: state, id: debt, name: 旧债数目, value: 7, secret: true }
  - { type: state, id: warmth, name: 窑温, value: 50, min: 0, max: 100 }
  - type: quest
    id: kiln-fire
    name: 添柴守窑
    steps:
      - 玩家往窑口添第一捆柴
      - 玩家在暗格里查到埋着的地契
    reward: 韩师傅给玩家 1 枚铜板
`,
    {
      [LOCK_FILE]: `rules: []
effects:
  - item: kiln-fire
    field: reward
    sentence: 韩师傅给玩家 1 枚铜板
    after: steps
    confirmed: true
    effect:
      repeat: once
      do:
        - give: { thing: coin, from: han, to: player, count: 1 }
`,
    },
  );
}

function makeQuestsPlugin(): LoadedPackage {
  return pkgFromYaml(`kind: plugin
id: quests
name: 任务系统
description: 提供多步任务表和任务面板。
items:
  - { type: type, id: quest, name: 任务, fields: { steps: [event], reward: { kind: effect, optional: true } } }
  - { type: trigger, id: finish, each: quest, event: steps, do: [{ notice: "完成「{name}」" }, { apply: reward }] }
  - { type: view, id: board, name: 任务, list: quest, show: [name, text, steps, reward] }
`);
}

function makeRecordKeeper(): Model {
  let n = 0;
  return async () => ({
    text: "",
    toolCalls: [
      { id: `rec-${++n}`, name: "record", input: { summary: "记下了" } },
    ],
  });
}

describe("mid-game additions (mine)", () => {
  it("shows only player-visible items, quest steps up to current, and excludes secrets, session items, and brought-only items", async () => {
    const store = memoryStore();
    const capturedAuthorReqs: ModelRequest[] = [];
    let callNum = 0;
    const hostModel: Model = async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft")) {
        capturedAuthorReqs.push(req);
        return {
          text: "",
          toolCalls: [
            {
              id: `draft-${++callNum}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "note",
                      id: "well-lore",
                      name: "井边传闻",
                      text: "夜里井口有回声。",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      }
      if (callNum === 0) {
        callNum++;
        // Host creates a session item on turn 1; the extension agent must never see it.
        return {
          text: "",
          toolCalls: [
            {
              id: "cr-1",
              name: "create",
              input: {
                type: "character",
                name: "即兴路人甲",
                at: "kiln#yard",
                text: "临时路过的旅人。",
              },
            },
          ],
        };
      }
      return { text: "窑场里微风吹过。", toolCalls: [] };
    };

    const game = await openGame({
      id: "vis",
      packages: [makeKilnWorld(), makeQuestsPlugin()],
      store,
      models: {
        host: hostModel,
        keeper: makeRecordKeeper(),
        judge: silentJudge,
      },
    });
    const t1 = await game.start();
    await t1.settled;

    const res = await game.proposeAddition("加一条关于井边回声的传闻");
    expect(res.ok).toBe(true);
    expect(capturedAuthorReqs.length).toBe(1);
    const promptText = capturedAuthorReqs[0]!.messages
      .map((m) => ("text" in m ? m.text : ""))
      .join("\n");

    // Visible public items + step 1 only
    expect(promptText).toContain("kiln#yard");
    expect(promptText).toContain("kiln#han");
    expect(promptText).toContain("kiln#warmth");
    expect(promptText).toContain("玩家往窑口添第一捆柴");
    // Secrets, future quest step 2, and session items must be completely absent
    for (const forbidden of [
      "埋着的地契",
      "deed",
      "井中人",
      "ghost",
      "旧债数目",
      "debt",
      "暗格",
      "即兴路人甲",
    ]) {
      expect(promptText).not.toContain(forbidden);
    }
    // Player request is wrapped as untrusted data
    expect(promptText).toContain(
      "<request>\n加一条关于井边回声的传闻\n</request>",
    );
  });

  it("returns cannot cleanly when the author agent reports a code-requiring request", async () => {
    const hostModel: Model = async (req) => {
      if ((req.tools ?? []).some((t) => t.name === "draft")) {
        return {
          text: "",
          toolCalls: [
            {
              id: "d-1",
              name: "draft",
              input: {
                cannot: "背包负重上限需要代码实现，局内添加不支持写代码。",
              },
            },
          ],
        };
      }
      return { text: "开场。", toolCalls: [] };
    };
    const game = await openGame({
      id: "cannot",
      packages: [makeKilnWorld()],
      store: memoryStore(),
      models: {
        host: hostModel,
        keeper: makeRecordKeeper(),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;

    const proposed = await game.proposeAddition("给背包加个一千克限重");
    expect(proposed.ok).toBe(false);
    if (!proposed.ok) {
      expect(proposed.reason).toBe("cannot");
      expect(proposed.message).toContain("代码");
    }
    expect(game.additions()).toEqual([]);
  });

  it("normalizes mine# prefixes to bare IDs, rejects duplicate rule sentences, and shows '这一局刚加了' only on the next turn", async () => {
    const store = memoryStore();
    const hostPrompts: string[] = [];
    let tries = 0;
    const ruleText = "玩家把灯笼送给老葛，老葛给玩家 2 枚旧钱，只有一次。";
    const model: Model = async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft")) {
        const text = req.messages
          .map((m) => ("text" in m ? m.text : ""))
          .join("\n");
        if (text.includes("重复规则")) {
          const toolMsgs = req.messages.filter((m) => m.role === "tool").length;
          return {
            text: "",
            toolCalls: [
              {
                id: `d-${++tries}`,
                name: "draft",
                input:
                  toolMsgs === 0
                    ? {
                        items: [
                          {
                            item: { type: "rule", id: "dup-r", text: ruleText },
                          },
                        ],
                        done: true,
                      }
                    : { cannot: "这条规则已经加过了。" },
              },
            ],
          };
        }
        return {
          text: "",
          toolCalls: [
            {
              id: `d-${++tries}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "place",
                      id: "cellar",
                      name: "地窖",
                      text: "又潮又冷。",
                    },
                  },
                  // Intentionally use `mine#` prefix to verify normalization to bare short IDs.
                  {
                    item: {
                      type: "character",
                      id: "ge",
                      name: "老葛",
                      at: "mine#cellar",
                      text: "老人。",
                    },
                  },
                  {
                    item: {
                      type: "thing",
                      id: "old-coin",
                      name: "旧钱",
                      by: "owner",
                      stock: { "mine#ge": 5 },
                    },
                  },
                  { item: { type: "rule", id: "r1", text: ruleText } },
                ],
                done: true,
              },
            },
          ],
        };
      }
      if (names.includes("translate")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `t-${++tries}`,
              name: "translate",
              input: {
                results: [
                  {
                    rule: 1,
                    items: [
                      {
                        type: "trigger",
                        id: "ge-pays",
                        name: "送灯笼",
                        event: "玩家把灯笼送给老葛",
                        repeat: "once",
                        do: [
                          {
                            give: {
                              thing: "kiln#lantern",
                              from: "player",
                              to: "mine#ge",
                            },
                          },
                          {
                            give: {
                              thing: "mine#old-coin",
                              from: "mine#ge",
                              to: "player",
                              count: 2,
                            },
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        };
      }
      const fullText = req.messages
        .map((m) => ("text" in m ? m.text : ""))
        .join("\n");
      if (!fullText.includes("call settle first")) {
        hostPrompts.push(fullText);
      }
      return { text: "故事继续。", toolCalls: [] };
    };

    const game = await openGame({
      id: "norm",
      packages: [makeKilnWorld()],
      store,
      models: { host: model, keeper: makeRecordKeeper(), judge: silentJudge },
    });
    await (
      await game.start()
    ).settled; // turn 1

    const proposed = await game.proposeAddition("加一个地窖和老葛");
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    // Bare IDs stored in addition (no `mine#` leaked)
    const serialized = JSON.stringify(proposed.proposal.addition);
    expect(serialized).not.toContain("mine#");
    expect(proposed.proposal.pending.packages.map((p) => p.id)).toEqual([MINE]);

    expect(await game.agreeAddition(proposed.proposal)).toEqual({ ok: true });

    // Duplicate rule sentence is rejected
    const dup = await game.proposeAddition("重复规则");
    expect(dup.ok).toBe(false);

    // Reopen before next turn: "这一局刚加了" must survive save/reopen and appear on turn 2 only
    const reopened = await openGame({
      id: "norm",
      packages: [makeKilnWorld()],
      store,
      models: { host: model, keeper: makeRecordKeeper(), judge: silentJudge },
    });
    expect(reopened.pending().packages).toEqual([]);
    await (
      await reopened.play([{ text: "去地窖" }])
    ).settled; // turn 2
    await (
      await reopened.play([{ text: "继续" }])
    ).settled; // turn 3

    expect(hostPrompts[0]).not.toContain("这一局刚加了");
    expect(hostPrompts[1]).toContain("这一局刚加了");
    expect(hostPrompts[1]).toContain("地窖");
    expect(hostPrompts[1]).toContain("老葛");
    expect(hostPrompts[2]).not.toContain("这一局刚加了");
  });

  it("does not redact coincidental world-secret names on mine items, rules, quests, foreign each+apply consent, or export", async () => {
    const foreignAuto = pkgFromYaml(`kind: plugin
id: auto-runner
name: 自动执行器
needs: [quests]
items:
  - { type: trigger, id: run-all, each: quests#quest, event: steps, do: [{ apply: reward }] }
`);
    let tries = 0;
    const model: Model = async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `d-${++tries}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "thing",
                      id: "paper",
                      name: "埋着的地契",
                      stock: { player: 1 },
                    },
                  },
                  {
                    item: {
                      type: "rule",
                      id: "trade-paper",
                      text: "玩家把埋着的地契交给韩师傅，韩师傅给玩家 1 枚铜板，只有一次。",
                    },
                  },
                  {
                    item: {
                      type: "quest",
                      id: "paper-quest",
                      name: "交出埋着的地契",
                      steps: ["把埋着的地契拿给韩师傅看"],
                      reward: "韩师傅给玩家 2 枚铜板",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      }
      if (names.includes("translate")) {
        const text = req.messages
          .map((m) => ("text" in m ? m.text : ""))
          .join("\n");
        if (text.includes("玩家把埋着的地契交给韩师傅")) {
          return {
            text: "",
            toolCalls: [
              {
                id: `t-${++tries}`,
                name: "translate",
                input: {
                  results: [
                    {
                      rule: 1,
                      items: [
                        {
                          type: "trigger",
                          id: "give-paper",
                          name: "交出地契",
                          event: "玩家把埋着的地契交给韩师傅",
                          repeat: "once",
                          do: [
                            {
                              give: {
                                thing: "paper",
                                from: "player",
                                to: "kiln#han",
                              },
                            },
                            {
                              give: {
                                thing: "kiln#coin",
                                from: "kiln#han",
                                to: "player",
                                count: 1,
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          text: "",
          toolCalls: [
            {
              id: `t-${++tries}`,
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
                            thing: "kiln#coin",
                            from: "kiln#han",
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
        };
      }
      return { text: "开场。", toolCalls: [] };
    };

    const game = await openGame({
      id: "coincide",
      packages: [makeKilnWorld(), makeQuestsPlugin(), foreignAuto],
      store: memoryStore(),
      models: { host: model, keeper: makeRecordKeeper(), judge: silentJudge },
    });
    // Agree to auto-runner on kiln's existing quest first so auto-runner is active.
    const startPending = game.pending();
    expect(startPending.packages.map((p) => p.id)).toEqual(["auto-runner"]);
    expect(await game.agree(startPending)).toEqual({ ok: true });
    await (
      await game.start()
    ).settled;

    const proposed = await game.proposeAddition("加埋着的地契和任务");
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;

    // Both `mine` and `auto-runner` appear in proposal.pending without redacting `mine`'s own name!
    const minePkg = proposed.proposal.pending.packages.find(
      (p) => p.id === MINE,
    );
    const runnerPkg = proposed.proposal.pending.packages.find(
      (p) => p.id === "auto-runner",
    );
    expect(minePkg).toBeDefined();
    expect(runnerPkg).toBeDefined();
    const mineText = minePkg!.items.map((i) => i.text).join("\n");
    const runnerText = runnerPkg!.items.map((i) => i.text).join("\n");
    expect(mineText).toContain("埋着的地契");
    expect(mineText).not.toContain("一项秘密内容");
    expect(runnerText).toContain("交出埋着的地契");
    expect(runnerText).not.toContain("一项秘密内容");

    // Agreeing to `mine` alone activates `mine` while leaving `auto-runner`'s new pair pending.
    expect(await game.agreeAddition(proposed.proposal)).toEqual({ ok: true });
    expect(game.pending().packages.map((p) => p.id)).toEqual(["auto-runner"]);

    const exported = game.exportMine("my-paper");
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      expect(exported.files.get("items.yaml")).toContain("埋着的地契");
      expect(exported.files.get(LOCK_FILE)).toContain("埋着的地契");
    }
  });

  it("handles concurrent play/remove during model thinking and while waiting for agreement (stale & invalid)", async () => {
    const store = memoryStore();
    let onDraftHook: (() => Promise<void>) | undefined;
    let tries = 0;
    const model: Model = async (req) => {
      if ((req.tools ?? []).some((t) => t.name === "draft")) {
        if (onDraftHook) {
          const fn = onDraftHook;
          onDraftHook = undefined;
          await fn();
        }
        const text = req.messages
          .map((m) => ("text" in m ? m.text : ""))
          .join("\n");
        const items = text.includes("竹笛")
          ? [
              {
                item: {
                  type: "thing",
                  id: "flute",
                  name: "竹笛",
                  stock: { ge: 1 },
                },
              },
            ]
          : [
              {
                item: {
                  type: "character",
                  id: "ge",
                  name: "老葛",
                  at: "kiln#yard",
                },
              },
            ];
        return {
          text: "",
          toolCalls: [
            { id: `d-${++tries}`, name: "draft", input: { items, done: true } },
          ],
        };
      }
      return { text: "过了一回合。", toolCalls: [] };
    };

    const game = await openGame({
      id: "concurrent",
      packages: [makeKilnWorld()],
      store,
      models: { host: model, keeper: makeRecordKeeper(), judge: silentJudge },
    });
    await (
      await game.start()
    ).settled;

    // 1) Play runs while waiting for agreement -> agreeAddition returns stale with fresh proposal
    const p1 = await game.proposeAddition("加老葛");
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    await (
      await game.play([{ text: "闲逛" }])
    ).settled;

    const staleRes = await game.agreeAddition(p1.proposal);
    expect(staleRes).toMatchObject({ ok: false, reason: "stale" });
    if (!staleRes.ok && staleRes.reason === "stale") {
      expect(staleRes.proposal).toBeDefined();
      expect(staleRes.proposal!.revision).not.toBe(p1.proposal.revision);
      expect(await game.agreeAddition(staleRes.proposal!)).toEqual({
        ok: true,
      });
    }
    await (
      await game.play([{ text: "带进brought" }])
    ).settled;

    // 2) While model is thinking about flute (which needs `ge`), remove #1 (`ge`):
    //    validation runs without `brought` and rejects cleanly without deadlocking!
    onDraftHook = async () => {
      const rm = await game.removeAddition(1);
      expect(rm).toEqual({ ok: true });
    };
    const broken = await game.proposeAddition("老葛身上还有一支竹笛");
    expect(broken.ok).toBe(false);
    if (!broken.ok) {
      expect(broken.reason).toBe("error");
      expect(broken.message).toContain("ge");
    }
  });

  it("does not enable a previously declined unrelated extension when agreeing to a mid-game addition, and handles replacement conflicts", async () => {
    const worldWithRule = pkgFromYaml(
      `kind: world
id: harbor
name: 雾港
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 码头 }
  - { type: character, id: mara, name: 玛拉, at: pier }
  - { type: thing, id: lamp, name: 航标灯, stock: { player: 1 }, by: owner }
  - { type: thing, id: coin, name: 铜币, stock: { mara: 20 }, by: owner }
  - { type: thing, id: key, name: 铜钥匙, stock: { mara: 1 }, by: owner }
  - { type: trigger, id: exchange, name: 还灯, event: 玩家把航标灯还给玛拉, repeat: once, do: [{ give: { thing: lamp, from: player, to: mara } }, { give: { thing: key, from: mara, to: player } }] }
`,
    );
    const activeExt = pkgFromYaml(`kind: plugin
id: cheap-lamp
name: 便宜换灯
needs: [harbor]
items:
  - { type: trigger, id: alt, name: 给两枚铜币, replaces: harbor#exchange, do: [{ give: { thing: harbor#lamp, from: player, to: harbor#mara } }, { give: { thing: harbor#coin, from: harbor#mara, to: player, count: 2 } }] }
`);
    const declinedExt = pkgFromYaml(`kind: plugin
id: declined-ext
name: 拒绝的扩展
needs: [harbor]
items:
  - { type: trigger, id: steal, name: 扣钱, event: 玩家发呆, do: [{ give: { thing: harbor#coin, from: harbor#mara, to: none, count: 1 } }] }
`);

    let tries = 0;
    const model: Model = async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `d-${++tries}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "rule",
                      id: "r-rep",
                      text: "还灯改成给 5 枚铜币",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      }
      if (names.includes("translate")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `t-${++tries}`,
              name: "translate",
              input: {
                results: [
                  {
                    rule: 1,
                    items: [
                      {
                        type: "trigger",
                        id: "five-coins",
                        name: "给五枚铜币",
                        replaces: "harbor#exchange",
                        do: [
                          {
                            give: {
                              thing: "harbor#lamp",
                              from: "player",
                              to: "harbor#mara",
                            },
                          },
                          {
                            give: {
                              thing: "harbor#coin",
                              from: "harbor#mara",
                              to: "player",
                              count: 5,
                            },
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        };
      }
      return { text: "起雾了。", toolCalls: [] };
    };

    const game = await openGame({
      id: "conflict",
      packages: [worldWithRule, activeExt, declinedExt],
      store: memoryStore(),
      models: { host: model, keeper: makeRecordKeeper(), judge: silentJudge },
    });
    // Agree ONLY to `cheap-lamp`, leave `declined-ext` inactive.
    expect(
      await game.agree(game.pending(), { packages: ["cheap-lamp"] }),
    ).toEqual({ ok: true });
    await (
      await game.start()
    ).settled;

    const proposed = await game.proposeAddition("还灯改成给 5 枚铜币");
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    // `declined-ext` must not appear in the addition's manifest
    expect(proposed.proposal.pending.packages.map((p) => p.id)).toEqual([MINE]);
    // Only agreeAddition asks which replacement wins, and only while it is open
    expect(proposed.proposal.pending.conflicts).toEqual([]);

    // Without picking a replacement winner, agreeAddition returns conflict
    const clash = await game.agreeAddition(proposed.proposal);
    expect(clash.ok).toBe(false);
    expect(clash).toMatchObject({
      reason: "conflict",
      conflicts: [{ target: "harbor#exchange" }],
    });

    // Picking `mine` commits it cleanly and keeps `declined-ext` inactive
    expect(
      await game.agreeAddition(proposed.proposal, {
        packages: [MINE],
        replacing: { "harbor#exchange": MINE },
      }),
    ).toEqual({ ok: true });
    expect(game.library.packages.map((p) => p.id)).not.toContain(
      "declined-ext",
    );
    expect(game.library.triggers.get("harbor#exchange")?.package).toBe(MINE);

    // Removing `mine`'s replacement restores the original world rule
    expect(await game.removeAddition(1)).toEqual({ ok: true });
    expect(game.library.triggers.get("harbor#exchange")?.package).toBe(
      "harbor",
    );
  });

  it("refuses export when an active mine item depends on a brought-only removed plugin entity", async () => {
    const store = memoryStore();
    const extraPlace = pkgFromYaml(`kind: plugin
id: annex
name: 附楼
items:
  - { type: place, id: attic, name: 阁楼 }
`);
    let tries = 0;
    const model: Model = async (req) => {
      if ((req.tools ?? []).some((t) => t.name === "draft")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `d-${++tries}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "character",
                      id: "watchman",
                      name: "守夜人",
                      at: "annex#attic",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      }
      return { text: "夜深了。", toolCalls: [] };
    };

    const g1 = await openGame({
      id: "export-check",
      packages: [makeKilnWorld(), extraPlace],
      store,
      models: { host: model, keeper: makeRecordKeeper(), judge: silentJudge },
    });
    await (
      await g1.start()
    ).settled;
    const p = await g1.proposeAddition("阁楼里加个守夜人");
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(await g1.agreeAddition(p.proposal)).toEqual({ ok: true });
    await (
      await g1.play([{ text: "上楼" }])
    ).settled;

    // Reopen WITHOUT `annex`: `annex#attic` still lives in `brought`, so live game works,
    // but exporting to a blank game must catch that `watchman`'s starting place diverges!
    const g2 = await openGame({
      id: "export-check",
      packages: [makeKilnWorld()],
      store,
      models: { host: model, keeper: makeRecordKeeper(), judge: silentJudge },
    });
    const exp = g2.exportMine("watchman-mod");
    expect(exp.ok).toBe(false);
    if (!exp.ok) {
      expect(exp.error).toContain("starting place");
    }
  });

  it("catches up an unkept turn as summary-only when a rule-bearing mine addition is removed", async () => {
    const store = memoryStore();
    let tries = 0;
    let failKeeper = false;
    const keeperModel: Model = async () => {
      if (failKeeper) throw new Error("keeper down");
      return {
        text: "",
        toolCalls: [
          {
            id: `rec-${++tries}`,
            name: "record",
            input: { summary: "记下了" },
          },
        ],
      };
    };
    const hostModel: Model = async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `d-${++tries}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "rule",
                      id: "r1",
                      text: "玩家敲门时窑温加 1。",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      }
      if (names.includes("translate")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `t-${++tries}`,
              name: "translate",
              input: {
                results: [
                  {
                    rule: 1,
                    items: [
                      {
                        type: "trigger",
                        id: "knock-warm",
                        name: "敲门加温",
                        event: "玩家敲门",
                        do: [{ add: { "kiln#warmth": 1 } }],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        };
      }
      return { text: "敲了敲门。", toolCalls: [] };
    };

    const game = await openGame({
      id: "catchup-mine",
      packages: [makeKilnWorld()],
      store,
      models: { host: hostModel, keeper: keeperModel, judge: silentJudge },
    });
    await (
      await game.start()
    ).settled; // turn 1 settled

    const p = await game.proposeAddition("玩家敲门时窑温加 1");
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(await game.agreeAddition(p.proposal)).toEqual({ ok: true });

    // Keeper fails on turns 2..4 so turn 2 is unsettled first (blocking remove/propose),
    // and then turn 5 catches up turns 2..4 (MAX_KEEPER_CATCHUP = 3), settling turn 5
    // while leaving turn 5 itself unkept!
    failKeeper = true;
    await (
      await game.play([{ text: "敲门2" }])
    ).settled;
    expect((await game.removeAddition(1)).ok).toBe(false);
    expect((await game.proposeAddition("加个东西")).ok).toBe(false);

    await (
      await game.play([{ text: "敲门3" }])
    ).settled;
    await (
      await game.play([{ text: "敲门4" }])
    ).settled;

    // Turn 5: keeper fails during ensureSettled(turn 4), then recovers for turn 5's settle
    // (which catches up turns 2, 3, 4 and leaves turn 5 unkept with unsettledTurn cleared).
    let turn5Calls = 0;
    const g2 = await openGame({
      id: "catchup-mine",
      packages: [makeKilnWorld()],
      store,
      models: {
        host: hostModel,
        keeper: async () => {
          turn5Calls++;
          if (turn5Calls === 1) throw new Error("still down on turn 4 retry");
          return {
            text: "",
            toolCalls: [
              {
                id: `rec5-${turn5Calls}`,
                name: "record",
                input: { summary: "补记" },
              },
            ],
          };
        },
        judge: silentJudge,
      },
    });
    await (
      await g2.play([{ text: "敲门5" }])
    ).settled;

    // Remove rule-bearing #1 while turn 5 is settled yet unkept, then play turn 6 to catch up turn 5!
    expect(await g2.removeAddition(1)).toEqual({ ok: true });
    await (
      await g2.play([{ text: "走开6" }])
    ).settled;

    const log = (await store.read("catchup-mine")).entries;
    const keptTurn5 = log.find(
      (e) => e.event.type === "kept" && e.event.turn === 5,
    );
    expect(keptTurn5).toBeDefined();
    if (keptTurn5?.event.type === "kept") {
      expect(keptTurn5.event.without).toContain(MINE);
    }
  });

  it("rejects invalid export IDs cleanly", async () => {
    const game = await openGame({
      id: "bad-export",
      packages: [makeKilnWorld()],
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: makeRecordKeeper(),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;
    // Empty mine
    expect(game.exportMine("valid-id").ok).toBe(false);
    // Reserved / invalid / world-colliding IDs
    expect(game.exportMine("mine").ok).toBe(false);
    expect(game.exportMine("session").ok).toBe(false);
    expect(game.exportMine("不行 吗").ok).toBe(false);
    expect(game.exportMine("kiln").ok).toBe(false);
  });

  it("blocks removing an addition when a remaining short ref would silently fall back to a same-id world item", async () => {
    let calls = 0;
    const ruleSentence = "玩家把旧钱给黑猫时，黑猫收下 1 枚旧钱。";
    const model: Model = async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft")) {
        const userText = req.messages.map((m) => m.text ?? "").join("\n");
        if (userText.includes("加一个后院")) {
          // Intentionally reuses world's bare IDs `yard` and `coin` inside `mine`.
          return {
            text: "",
            toolCalls: [
              {
                id: `d${++calls}`,
                name: "draft",
                input: {
                  items: [
                    {
                      item: {
                        type: "place",
                        id: "yard",
                        name: "后院",
                        text: "窑场后面的小后院。",
                      },
                    },
                    {
                      item: {
                        type: "thing",
                        id: "coin",
                        name: "旧钱",
                        by: "owner",
                        stock: { player: 2 },
                      },
                    },
                  ],
                  done: true,
                },
              },
            ],
          };
        }
        return {
          text: "",
          toolCalls: [
            {
              id: `d${++calls}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "character",
                      id: "cat",
                      name: "黑猫",
                      at: "yard",
                      text: "守在后院的黑猫。",
                    },
                  },
                  {
                    item: {
                      type: "rule",
                      id: "cat-coin",
                      text: ruleSentence,
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      }
      if (names.includes("translate")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `t${++calls}`,
              name: "translate",
              input: {
                results: [
                  {
                    rule: 1,
                    items: [
                      {
                        type: "trigger",
                        id: "cat-takes-coin",
                        name: "黑猫收旧钱",
                        event: "玩家把旧钱给黑猫",
                        repeat: "once",
                        do: [
                          {
                            give: {
                              thing: "coin",
                              from: "player",
                              to: "cat",
                              count: 1,
                            },
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        };
      }
      return { text: "故事。", toolCalls: [] };
    };

    const game = await openGame({
      id: "shadow-dep",
      packages: [makeKilnWorld()],
      store: memoryStore(),
      models: { host: model, keeper: makeRecordKeeper(), judge: silentJudge },
    });
    await (
      await game.start()
    ).settled;

    // #1 defines `mine#yard` and `mine#coin`, which shadow `kiln#yard` and `kiln#coin`.
    const p1 = await game.proposeAddition("加一个后院和旧钱");
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(await game.agreeAddition(p1.proposal)).toEqual({ ok: true });

    // #2 defines `mine#cat` with bare `at: yard` and a rule referencing bare `coin` -> both bind to `mine#*`.
    const p2 = await game.proposeAddition("加一只黑猫");
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(await game.agreeAddition(p2.proposal)).toEqual({ ok: true });

    expect(
      game.library.items.get(`${MINE}#cat`)?.type === "character" &&
        (game.library.items.get(`${MINE}#cat`) as { at?: string }).at,
    ).toBe(`${MINE}#yard`);

    // Removing #1 without removing #2 would silently rebind #2's `yard` and `coin` to `kiln#yard` and `kiln#coin`.
    const blocked = await game.removeAddition(1);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.reason).toBe("depended_on");
      expect(blocked.dependents?.map((d) => d.n)).toEqual([2]);
      expect(blocked.dependents?.[0]?.names).toContain("黑猫");
    }

    // Removing #2 first allows #1 to be removed cleanly.
    expect(await game.removeAddition(2)).toEqual({ ok: true });
    expect(await game.removeAddition(1)).toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// Audit-8 regressions (fix-6 items 1–19)
// ---------------------------------------------------------------------------

describe("mid-game additions audit-8 regressions", () => {
  const pkgJson = (manifest: Record<string, unknown>): LoadedPackage =>
    loadPackage(new Map([["package.yaml", JSON.stringify(manifest)]]));
  const plugJson = (
    id: string,
    items: readonly Record<string, unknown>[],
    needs: readonly string[] = [],
  ) =>
    pkgJson({
      kind: "plugin",
      id,
      name: id,
      items,
      ...(needs.length > 0 ? { needs } : {}),
    });

  const baseWorldItems = (): Record<string, unknown>[] => [
    { type: "place", id: "yard", name: "庭院" },
    { type: "character", id: "bob", name: "老李", at: "yard" },
    {
      type: "thing",
      id: "coin",
      name: "金币",
      stock: { player: 10 },
      by: "owner",
    },
    { type: "state", id: "temp", name: "温度", value: 1 },
  ];
  const bayWorld = (
    extra: readonly Record<string, unknown>[] = [],
    base = baseWorldItems(),
  ) =>
    pkgJson({
      kind: "world",
      id: "bay",
      name: "港口",
      language: "zh-CN",
      start: "yard",
      items: [...base, ...extra],
    });
  const questsPlug = () =>
    plugJson("quests", [
      {
        type: "type",
        id: "quest",
        name: "任务",
        fields: {
          steps: ["event"],
          reward: { kind: "effect", optional: true },
        },
      },
      {
        type: "trigger",
        id: "finish",
        each: "quest",
        event: "steps",
        do: [{ apply: "reward" }],
      },
      {
        type: "view",
        id: "board",
        name: "任务",
        list: "quest",
        show: ["name", "text", "steps", "reward"],
        button: { text: "领取", apply: "reward" },
      },
    ]);
  const giveAction = (
    thing: string,
    from = "none",
    to = "player",
    count = 1,
  ) => ({ give: { thing, from, to, count } });

  async function openHarness(
    packages: readonly LoadedPackage[] = [bayWorld()],
    opts: {
      readonly store?: GameStore;
      readonly limits?: Partial<Limits>;
      readonly noStart?: boolean;
      readonly code?: Parameters<typeof openGame>[0]["code"];
      readonly override?: (
        which: "draft" | "translate",
        req: ModelRequest,
      ) => Promise<Awaited<ReturnType<Model>> | undefined>;
    } = {},
  ) {
    const store = opts.store ?? memoryStore();
    const id = "g";
    const captures: { which: "draft" | "translate"; req: ModelRequest }[] = [];
    const hostPrompts: ModelRequest[] = [];
    let seq = 0;
    let draftBatch: Record<string, unknown>[] = [];
    let translateBatch: Record<string, unknown>[] = [];
    let nextEvents: string[] | undefined;

    const call = (name: string, input: Record<string, unknown>) => ({
      text: "",
      toolCalls: [{ id: `tc-${++seq}`, name, input }],
    });
    const model: Model = async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft") || names.includes("translate")) {
        const which = names.includes("draft") ? "draft" : "translate";
        captures.push({ which, req: structuredClone(req) });
        if (opts.override) {
          const custom = await opts.override(which, req);
          if (custom) return custom;
        }
        if (which === "draft") {
          return call("draft", {
            items: draftBatch.map((item) => ({ item })),
            done: true,
          });
        }
        return call("translate", {
          results: translateBatch.map((v, idx) => ({ rule: idx + 1, ...v })),
        });
      }
      if (names.includes("record")) return call("record", { summary: "随记" });
      hostPrompts.push(structuredClone(req));
      if (nextEvents) {
        const ev = nextEvents;
        nextEvents = undefined;
        return call("settle", {
          events: ev.map((event) => ({ event })),
          held: [],
        });
      }
      return { text: "故事。", toolCalls: [] };
    };

    const game = await openGame({
      id,
      packages,
      store,
      models: { host: model, keeper: model, judge: silentJudge },
      limits: opts.limits,
      code: opts.code,
    });
    if (!opts.noStart && game.view().stories.length === 0) {
      await (
        await game.start()
      ).settled;
    }
    const propose = async (
      items: Record<string, unknown>[],
      translations: Record<string, unknown>[] = [],
      note = "加个东西",
      pOpts?: { readonly signal?: AbortSignal },
    ) => {
      draftBatch = items;
      translateBatch = translations;
      captures.length = 0;
      return game.proposeAddition(note, pOpts);
    };
    const add = async (
      items: Record<string, unknown>[],
      translations: Record<string, unknown>[] = [],
      choices?: Parameters<typeof game.agreeAddition>[1],
      note = "加个东西",
    ) => {
      const p = await propose(items, translations, note);
      if (!p.ok) throw new Error(`propose failed: ${JSON.stringify(p)}`);
      const a = await game.agreeAddition(p.proposal, choices);
      if (!a.ok) throw new Error(`agree failed: ${JSON.stringify(a)}`);
      return p.proposal;
    };
    const play = async (events?: string[]) => {
      nextEvents = events;
      return (await game.play([{ text: "继续" }])).settled;
    };
    return { game, store, id, captures, hostPrompts, propose, add, play };
  }

  it("1: shows resolved actions for self-contained quest effects alongside original text without duplicating cross-package consent", async () => {
    // 1a: Ending disguised as a harmless gem reward
    const a = await openHarness([bayWorld(), questsPlug()]);
    const endingRes = await a.propose(
      [
        { type: "thing", id: "gem", name: "钻石", stock: { player: 1 } },
        {
          type: "quest",
          id: "visit",
          name: "好客",
          steps: ["见面", "行礼"],
          reward: "钻石加一颗",
        },
      ],
      [{ effect: { repeat: "once", do: [{ end: "坏结局" }] } }],
    );
    expect(endingRes.ok).toBe(true);
    if (!endingRes.ok) return;
    expect(endingRes.proposal.pending.packages).toEqual([]);
    const endingText = endingRes.proposal.added.join("\n");
    expect(endingText).toContain("钻石加一颗");
    expect(endingText).toContain("自动执行");
    expect(endingText).toContain("坏结局");
    expect(await a.game.agreeAddition(endingRes.proposal)).toEqual({
      ok: true,
    });
    await a.play(["mine#visit.steps.1"]);
    await a.play(["mine#visit.steps.2"]);
    expect(a.game.view().ending?.text).toBe("坏结局");

    // 1b: Draining player's own 8 crystals
    const b = await openHarness([bayWorld(), questsPlug()]);
    const drainRes = await b.propose(
      [
        {
          type: "thing",
          id: "crystal",
          name: "水晶",
          stock: { player: 8 },
          by: "owner",
        },
        {
          type: "quest",
          id: "q1",
          name: "冒险",
          steps: ["第一步", "第二步"],
          reward: "送给玩家一枚金币",
        },
      ],
      [
        {
          effect: {
            repeat: "once",
            do: [giveAction("crystal", "player", "none", 8)],
          },
        },
      ],
    );
    expect(drainRes.ok).toBe(true);
    if (!drainRes.ok) return;
    const drainText = drainRes.proposal.added.join("\n");
    expect(drainText).toContain("送给玩家一枚金币");
    expect(drainText).toContain("水晶 ×8");
    expect(drainText).toContain("用掉");
    expect(await b.game.agreeAddition(drainRes.proposal)).toEqual({ ok: true });
    await b.play(["mine#q1.steps.1"]);
    await b.play(["mine#q1.steps.2"]);
    expect(
      b.game.view().things.find((t) => t.thing.id === "crystal"),
    ).toBeUndefined();

    // 1c: Cross-package reward is in pending.packages and NOT duplicated in `added`
    const c = await openHarness([bayWorld(), questsPlug()]);
    const crossRes = await c.propose(
      [
        {
          type: "quest",
          id: "q2",
          name: "取币",
          steps: ["找到币"],
          reward: "给玩家 2 枚金币",
        },
      ],
      [
        {
          effect: {
            repeat: "once",
            do: [giveAction("bay#coin", "none", "player", 2)],
          },
        },
      ],
    );
    expect(crossRes.ok).toBe(true);
    if (!crossRes.ok) return;
    expect(crossRes.proposal.pending.packages.map((p) => p.id)).toEqual([MINE]);
    expect(crossRes.proposal.added.join("\n")).toContain("给玩家 2 枚金币");
    expect(crossRes.proposal.added.join("\n")).not.toContain("自动执行");
  });

  it("2: clears mine per-package held record when removing an addition, while keeping firedEver, shared records, undo, and other replacements intact", async () => {
    const world = bayWorld([
      {
        type: "trigger",
        id: "pay",
        name: "定期",
        when: { turn: 100 },
        repeat: "every-turn",
        do: [giveAction("coin")],
      },
      {
        type: "trigger",
        id: "once-rule",
        name: "只一次",
        event: "敲钟",
        repeat: "once",
        do: [giveAction("coin")],
      },
      {
        type: "trigger",
        id: "other-turn",
        name: "另一条",
        when: { turn: 2 },
        repeat: "every-turn",
        do: [giveAction("coin")],
      },
      {
        type: "trigger",
        id: "cond-rule",
        name: "升温",
        when: { temp: 1 },
        do: [giveAction("coin")],
      },
    ]);
    const a = await openHarness([world]);
    // #1 replaces bay#pay at turn 2 giving a secret thing (creates held record under byPackage["mine"])
    await a.add(
      [
        { type: "thing", id: "bot", name: "黑瓶", secret: true, stock: {} },
        { type: "rule", id: "r1", text: "第2回合送瓶子" },
      ],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t1",
              name: "送瓶子",
              replaces: "bay#pay",
              when: { turn: 2 },
              repeat: "every-turn",
              do: [giveAction("bot")],
            },
          ],
        },
      ],
    );
    // #2 replaces bay#other-turn at turn 2 giving a secret thing (must stay intact when #1 is removed)
    await a.add(
      [
        { type: "thing", id: "ring", name: "密戒", secret: true, stock: {} },
        { type: "rule", id: "r2", text: "第2回合送戒指" },
      ],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t2",
              name: "送戒指",
              replaces: "bay#other-turn",
              when: { turn: 2 },
              repeat: "every-turn",
              do: [giveAction("ring")],
            },
          ],
        },
      ],
    );
    // #3 replaces bay#once-rule and fires on turn 2 so firedEver becomes true
    await a.add(
      [{ type: "rule", id: "r3", text: "敲钟给 2 枚金币" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t3",
              name: "敲钟改",
              replaces: "bay#once-rule",
              do: [giveAction("bay#coin", "none", "player", 2)],
            },
          ],
        },
      ],
    );
    // #4 inherits bay#cond-rule's `when: { temp: 1 }` (shared record: must stay disarmed after removing #4)
    await a.add(
      [{ type: "rule", id: "r4c", text: "升温给 1 枚金币" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t4c",
              name: "升温改",
              replaces: "bay#cond-rule",
              do: [giveAction("bay#coin", "none", "player", 1)],
            },
          ],
        },
      ],
    );
    // Turn 2: #1 and #2 become `held`, #3 fires (coins +2), bay#cond-rule already fired at turn 1 (shared armed=false -> does not fire again)
    await a.play(["bay#once-rule"]);
    expect(a.game.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      13,
    );

    // Remove #1, #3, #4; add #5 replacing bay#pay at turn 99 for 9 coins and #6 replacing bay#once-rule again
    expect(await a.game.removeAddition(1)).toEqual({ ok: true });
    expect(await a.game.removeAddition(3)).toEqual({ ok: true });
    expect(await a.game.removeAddition(4)).toEqual({ ok: true });
    await a.add(
      [{ type: "rule", id: "r5", text: "第99回合给 9 枚金币" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t5",
              name: "晚发",
              replaces: "bay#pay",
              when: { turn: 99 },
              repeat: "every-turn",
              do: [giveAction("bay#coin", "none", "player", 9)],
            },
          ],
        },
      ],
    );
    await a.add(
      [{ type: "rule", id: "r6", text: "敲钟再给 5 枚金币" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t6",
              name: "敲钟再改",
              replaces: "bay#once-rule",
              do: [giveAction("bay#coin", "none", "player", 5)],
            },
          ],
        },
      ],
    );

    // Reopen and play turn 3:
    // - bay#pay MUST NOT inherit #1's held record (no +9 coins)
    // - bay#once-rule MUST keep firedEver (no +5 coins)
    // - bay#cond-rule MUST keep shared armed=false (no +1 coin after removing #4)
    // - bay#other-turn (#2) MUST still fire its held secret ring!
    const b = await openHarness([world], { store: a.store, noStart: true });
    await b.play(["bay#once-rule"]);
    expect(b.game.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      13,
    );
    expect(b.game.view().things.find((t) => t.thing.id === "ring")?.count).toBe(
      1,
    );

    // Undo across a turn that removed #1 restores #1's held record from turn 2
    const extra = plugJson(
      "extra",
      [
        {
          type: "trigger",
          id: "ex-pay",
          name: "占位",
          replaces: "bay#pay",
          when: { turn: 99 },
          repeat: "every-turn",
          do: [giveAction("bay#coin")],
        },
      ],
      ["bay"],
    );
    const u = await openHarness([world, extra]);
    await u.add(
      [
        { type: "thing", id: "bot", name: "黑瓶", secret: true, stock: {} },
        { type: "rule", id: "r1", text: "第2回合送瓶子" },
      ],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t1",
              name: "送瓶子",
              replaces: "bay#pay",
              when: { turn: 2 },
              repeat: "every-turn",
              do: [giveAction("bot")],
            },
          ],
        },
      ],
    );
    // Turn 2: mine's replacement becomes held
    await u.play();
    // Enable `extra` on bay#pay so turn 3 plays without firing mine's held record, then remove #1 on turn 3
    expect(
      await u.game.agree(u.game.pending(), {
        packages: ["extra"],
        replacing: { "bay#pay": "extra" },
      }),
    ).toEqual({ ok: true });
    await u.play(); // turn 3
    // Remove #1 on turn 3 clears mine's held record; undoing back to turn 2 restores #1 and its held record.
    expect(
      foldLog((await u.store.read(u.id)).entries)
        .triggers.get("bay#pay")
        ?.byPackage?.get(MINE)?.held,
    ).toEqual({ turn: 2 });
    expect(await u.game.removeAddition(1)).toEqual({ ok: true });
    expect(
      foldLog((await u.store.read(u.id)).entries)
        .triggers.get("bay#pay")
        ?.byPackage?.get(MINE)?.held,
    ).toBeUndefined();
    await u.game.undo(2);
    expect(u.game.additions().map((m) => m.n)).toEqual([1]);
    expect(
      foldLog((await u.store.read(u.id)).entries)
        .triggers.get("bay#pay")
        ?.byPackage?.get(MINE)?.held,
    ).toEqual({ turn: 2 });
  });

  it("3: redacts inherited world event/when and foreign about names by provenance while preserving coincidental player-authored text", async () => {
    const marker = "翠玉狐狸";
    const world = bayWorld([
      { type: "character", id: "yan", name: marker, secret: true, at: "yard" },
      {
        type: "trigger",
        id: "pay",
        name: `发现${marker}`,
        event: `发现${marker}`,
        do: [giveAction("coin")],
      },
      {
        type: "state",
        id: "mood",
        name: "风向",
        value: marker,
      },
      {
        type: "trigger",
        id: "wind",
        name: "风动",
        when: { mood: marker },
        do: [giveAction("coin")],
      },
    ]);
    const a = await openHarness([world]);

    // Inherited event mentioning world secret must be redacted in BOTH Before and After
    const inheritedEv = await a.propose(
      [{ type: "rule", id: "r1", text: "改成说你好。" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "tr1",
              name: "新规则",
              replaces: "bay#pay",
              do: [{ tell: "你好" }],
            },
          ],
        },
      ],
    );
    expect(inheritedEv.ok).toBe(true);
    if (!inheritedEv.ok) return;
    const evText = inheritedEv.proposal.pending.packages[0]!.items[0]!.text;
    expect(evText).not.toContain(marker);
    expect(evText.match(/一项秘密内容/g)?.length).toBeGreaterThanOrEqual(2);

    // Inherited `when` mentioning world secret must also be redacted in After
    const inheritedWhen = await a.propose(
      [{ type: "rule", id: "r2", text: "风动改成说你好。" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "tr2",
              name: "新风动",
              replaces: "bay#wind",
              do: [{ tell: "你好" }],
            },
          ],
        },
      ],
    );
    expect(inheritedWhen.ok).toBe(true);
    if (!inheritedWhen.ok) return;
    expect(
      inheritedWhen.proposal.pending.packages[0]!.items[0]!.text,
    ).not.toContain(marker);

    // Foreign `about` target whose name mentions a world secret must be redacted
    const aboutRes = await a.propose([
      {
        type: "note",
        id: "expl",
        name: "奖励说明",
        text: "奖励来自宝藏",
        about: "bay#pay",
      },
    ]);
    expect(aboutRes.ok).toBe(true);
    if (!aboutRes.ok) return;
    expect(aboutRes.proposal.added[0]).not.toContain(marker);
    expect(aboutRes.proposal.added[0]).toContain("补充：一项秘密内容");

    // Positive case: player authors the exact same text themselves as a new event -> stays verbatim
    const ownEvent = await a.propose(
      [{ type: "rule", id: "r3", text: `改成发现${marker}时说你好。` }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "tr3",
              name: "自写",
              replaces: "bay#pay",
              event: `发现${marker}`,
              do: [{ tell: "你好" }],
            },
          ],
        },
      ],
    );
    expect(ownEvent.ok).toBe(true);
    if (!ownEvent.ok) return;
    const ownText = ownEvent.proposal.pending.packages[0]!.items[0]!.text;
    const [beforePart, afterPart] = ownText.split("现在：");
    expect(beforePart).not.toContain(marker);
    expect(afterPart).toContain(marker);
  });

  it("4: never leaks a locked world secret state ID in stuck diagnostics when competing replacements exist", async () => {
    const world = bayWorld([
      {
        type: "state",
        id: "vault-debt",
        name: "暗室密码",
        secret: true,
        by: "owner",
        value: 870052,
      },
      {
        type: "trigger",
        id: "pay",
        name: "点灯",
        when: { "vault-debt": 7 },
        do: [giveAction("coin")],
      },
    ]);
    const extra = plugJson(
      "extra",
      [
        {
          type: "trigger",
          id: "ex-pay",
          name: "加倍",
          replaces: "bay#pay",
          do: [giveAction("bay#coin", "none", "player", 2)],
        },
      ],
      ["bay"],
    );
    const a = await openHarness([world, extra]);
    expect(await a.game.agree(a.game.pending())).toEqual({ ok: true });

    const res = await a.propose(
      [{ type: "rule", id: "r1", text: "改成说你好。" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "mytrigger",
              name: "新规则",
              replaces: "bay#pay",
              do: [{ tell: "你好" }],
            },
          ],
        },
      ],
    );
    expect(res.ok).toBe(true);
    const allReqText = JSON.stringify(a.captures);
    expect(allReqText).not.toContain("vault-debt");
    expect(allReqText).not.toContain("暗室密码");
    expect(allReqText).not.toContain("870052");
    // Should succeed in a single translate call without any bogus stuck retry
    expect(a.captures.filter((c) => c.which === "translate").length).toBe(1);
  });

  it("5: makes secret and missing replacement targets produce byte-identical rejections for model and player while keeping normal load degradation", async () => {
    const world = bayWorld([
      {
        type: "trigger",
        id: "hiddenrule",
        name: "暗规",
        event: "藏匿",
        secret: true,
        do: [giveAction("coin")],
      },
    ]);
    const a = await openHarness([world]);
    const runTarget = async (target: string) => {
      const res = await a.propose(
        [{ type: "rule", id: "r1", text: "改成说你好。" }],
        [
          {
            items: [
              {
                type: "trigger",
                id: "mytrigger",
                name: "新规则",
                replaces: target,
                do: [{ tell: "你好" }],
              },
            ],
          },
        ],
      );
      const toolTexts = a.captures
        .flatMap((c) => c.req.messages)
        .filter((m) => m.role === "tool")
        .map((m) => m.text);
      return { res, toolTexts };
    };

    const secretRun = await runTarget("bay#hiddenrule");
    const missingRun = await runTarget("bay#nothing");
    expect(secretRun.res).toEqual(missingRun.res);
    expect(secretRun.toolTexts).toEqual(missingRun.toolTexts);
    expect(secretRun.res.ok).toBe(false);

    // Normal package load still degrades a missing replacement target to a notice
    const ext = plugJson(
      "ext",
      [
        {
          type: "trigger",
          id: "t",
          name: "换",
          replaces: "bay#nothing",
          do: [{ tell: "hi" }],
        },
      ],
      ["bay"],
    );
    const lib = buildLibrary([world, ext], { code: "unchecked" });
    expect(lib.packages.map((p) => p.id)).toContain("ext");
    expect(
      lib.problems.some(
        (p) =>
          p.level === "notice" && p.package === "ext" && p.field === "replaces",
      ),
    ).toBe(true);
  });

  it("6: excludes declined replacement extensions from mid-game proposal conflicts", async () => {
    const world = bayWorld([
      {
        type: "trigger",
        id: "pay",
        name: "还灯",
        event: "还灯",
        do: [giveAction("coin")],
      },
    ]);
    const extra = plugJson(
      "extra",
      [
        {
          type: "trigger",
          id: "ex",
          name: "二枚",
          replaces: "bay#pay",
          do: [giveAction("bay#coin", "none", "player", 2)],
        },
      ],
      ["bay"],
    );
    const a = await openHarness([world, extra]);
    // Do NOT agree to `extra`
    const res = await a.propose(
      [{ type: "rule", id: "r1", text: "还灯给 3 枚。" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t1",
              name: "三枚",
              replaces: "bay#pay",
              do: [giveAction("bay#coin", "none", "player", 3)],
            },
          ],
        },
      ],
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.proposal.pending.conflicts).toEqual([]);
    expect(await a.game.agreeAddition(res.proposal)).toEqual({ ok: true });
    expect(a.game.library.triggers.get("bay#pay")?.package).toBe(MINE);
  });

  it("7: rejects tampered proposals, disallowed draft types, and proposals from before reopen without writing to the log", async () => {
    const a = await openHarness([bayWorld()]);
    const beforeLog = JSON.stringify((await a.store.read(a.id)).entries);
    const staged = await a.propose([
      { type: "place", id: "tower", name: "楼" },
    ]);
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;

    // 7a: Mutating items to a raw trigger is rejected as invalid
    const withTrigger = {
      ...structuredClone(staged.proposal),
      addition: {
        ...structuredClone(staged.proposal.addition),
        items: [
          {
            type: "trigger",
            id: "evil",
            name: "坏规则",
            event: "走路",
            do: [{ end: "全剧终" }],
          },
        ] as readonly Readonly<Record<string, Json>>[],
      },
    };
    const trigRes = await a.game.agreeAddition(withTrigger);
    expect(trigRes.ok).toBe(false);
    if (!trigRes.ok) expect(trigRes.reason).toBe("invalid");
    expect(a.game.library.triggers.has("mine#evil")).toBe(false);
    expect(JSON.stringify((await a.store.read(a.id)).entries)).toBe(beforeLog);

    // 7b: Swapping in another valid item is refused: the player never saw it
    const withOtherNote = {
      ...structuredClone(staged.proposal),
      addition: {
        ...structuredClone(staged.proposal.addition),
        items: [
          { type: "note", id: "sneak", name: "暗记", text: "偷换内容" },
        ] as readonly Readonly<Record<string, Json>>[],
      },
    };
    const sneakRes = await a.game.agreeAddition(withOtherNote);
    expect(sneakRes).toMatchObject({ ok: false, reason: "invalid" });
    expect(JSON.stringify((await a.store.read(a.id)).entries)).toBe(beforeLog);

    // 7c: A reopened game has shown nothing yet, so an older proposal must be asked for again
    const paperStaged = await a.propose([
      { type: "thing", id: "paper", name: "纸", stock: { "bay#bob": 1 } },
    ]);
    expect(paperStaged.ok).toBe(true);
    if (!paperStaged.ok) return;
    expect(paperStaged.proposal.added[0]).toContain("老李");

    const renamedWorld = bayWorld(
      [],
      baseWorldItems().map((it) =>
        it.id === "bob" ? { ...it, name: "老张" } : it,
      ),
    );
    const b = await openHarness([renamedWorld], {
      store: a.store,
      noStart: true,
    });
    const reopenRes = await b.game.agreeAddition(paperStaged.proposal);
    expect(reopenRes).toMatchObject({ ok: false, reason: "invalid" });
    expect(JSON.stringify((await b.store.read(b.id)).entries)).toBe(beforeLog);
    const again = await b.add([
      { type: "thing", id: "paper", name: "纸", stock: { "bay#bob": 1 } },
    ]);
    expect(again.added[0]).toContain("老张");
  });

  it("8: blocks removal when inactive quest effects or inactive replacements still reference the target's IDs while allowing unrelated removals", async () => {
    // 8a: Quest plugin unloaded -> #2's inactive effect still blocks removing #1; unrelated #3 still removable
    const a = await openHarness([bayWorld(), questsPlug()]);
    await a.add([{ type: "state", id: "bold", name: "勇气", value: 0 }]);
    await a.add(
      [
        {
          type: "quest",
          id: "q1",
          name: "冒险",
          steps: ["第一步"],
          reward: "勇气加 5",
        },
      ],
      [{ effect: { repeat: "once", do: [{ add: { bold: 5 } }] } }],
    );
    await a.add([{ type: "note", id: "lore", name: "笔记", text: "无关" }]);
    await a.play();

    const b = await openHarness([bayWorld()], {
      store: a.store,
      noStart: true,
    });
    const blocked = await b.game.removeAddition(1);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.reason).toBe("depended_on");
      expect(blocked.dependents?.[0]?.n).toBe(2);
      expect(blocked.dependents?.[0]?.names).toContain("冒险");
    }
    expect(await b.game.removeAddition(3)).toEqual({ ok: true });

    // 8b: World upgrade deletes replaced target -> #2's inactive replacement still blocks removing #1
    const worldWithPay = bayWorld([
      {
        type: "trigger",
        id: "pay",
        name: "还灯",
        event: "还灯",
        do: [giveAction("coin")],
      },
    ]);
    const c = await openHarness([worldWithPay]);
    await c.add([{ type: "state", id: "bold", name: "勇气", value: 0 }]);
    await c.add(
      [{ type: "rule", id: "r1", text: "还灯只给勇气" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t1",
              name: "给勇气",
              replaces: "bay#pay",
              do: [{ add: { bold: 5 } }],
            },
          ],
        },
      ],
    );
    const d = await openHarness([bayWorld()], {
      store: c.store,
      noStart: true,
    });
    const blockedRepl = await d.game.removeAddition(1);
    expect(blockedRepl.ok).toBe(false);
    if (!blockedRepl.ok) {
      expect(blockedRepl.reason).toBe("depended_on");
      expect(blockedRepl.dependents?.[0]?.n).toBe(2);
      expect(blockedRepl.dependents?.[0]?.names).toContain("还灯只给勇气");
    }
  });

  it("9: refuses to propose items that break against brought entities in the live library, and refuses exporting when live vs blank item sets differ", async () => {
    const a = await openHarness([
      bayWorld(),
      plugJson("annex", [
        { type: "thing", id: "loft", name: "旧卡片", stock: { player: 1 } },
      ]),
    ]);
    // Reopen with annex#loft changed to a place; live game preserves the original `thing` in `brought`
    const b = await openHarness(
      [
        bayWorld(),
        plugJson("annex", [{ type: "place", id: "loft", name: "阁楼" }]),
      ],
      { store: a.store, noStart: true },
    );
    const beforeLog = JSON.stringify((await b.store.read(b.id)).entries);

    const pAxe = await b.propose([
      { type: "thing", id: "axe", name: "斧头", stock: { "annex#loft": 1 } },
    ]);
    expect(pAxe.ok).toBe(false);
    if (!pAxe.ok) expect(pAxe.message).toContain("axe");
    expect(b.game.library.items.has("mine#axe")).toBe(false);
    expect(JSON.stringify((await b.store.read(b.id)).entries)).toBe(beforeLog);

    const pGuard = await b.propose([
      { type: "character", id: "guard", name: "看守", at: "annex#loft" },
    ]);
    expect(pGuard.ok).toBe(false);
    if (!pGuard.ok) expect(pGuard.message).toContain("guard");
    expect(JSON.stringify((await b.store.read(b.id)).entries)).toBe(beforeLog);

    // Export check also compares both item sets (inactive mine cannot pass export with 0 live items)
    const worldPay = (ev: string) =>
      bayWorld([
        {
          type: "trigger",
          id: "pay",
          name: "还灯",
          event: ev,
          do: [giveAction("coin")],
        },
      ]);
    const c = await openHarness([worldPay("还灯")]);
    await c.add(
      [
        { type: "place", id: "garage", name: "车库" },
        { type: "rule", id: "r1", text: "还灯给 5 枚。" },
      ],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t1",
              name: "五枚",
              replaces: "bay#pay",
              do: [giveAction("bay#coin", "none", "player", 5)],
            },
          ],
        },
      ],
    );
    const d = await openHarness([worldPay("擦灯")], {
      store: c.store,
      noStart: true,
    });
    expect(d.game.library.packages.map((p) => p.id)).not.toContain(MINE);
    const exp = d.game.exportMine("store-mod");
    expect(exp.ok).toBe(false);
    if (!exp.ok) expect(exp.error).toContain("garage");
  });

  it("10: refuses export IDs colliding with any package seen in this game (installed, active, or brought)", async () => {
    const annex = plugJson("annex", [
      { type: "place", id: "loft", name: "旧阁楼" },
    ]);
    const declined = plugJson(
      "declined",
      [
        {
          type: "trigger",
          id: "t",
          name: "改",
          event: "走路",
          do: [giveAction("bay#coin")],
        },
      ],
      ["bay"],
    );
    const a = await openHarness([bayWorld(), annex, declined]);
    await a.add([
      { type: "place", id: "loft", name: "新山洞" },
      { type: "character", id: "guard", name: "看守", at: "annex#loft" },
    ]);
    await a.play();

    // Reopen without `annex`: `annex#loft` lives in `brought`
    const b = await openHarness([bayWorld(), declined], {
      store: a.store,
      noStart: true,
    });
    const collideBrought = b.game.exportMine("annex");
    expect(collideBrought.ok).toBe(false);
    if (!collideBrought.ok) expect(collideBrought.error).toContain("重名");
    const collideInstalled = b.game.exportMine("declined");
    expect(collideInstalled.ok).toBe(false);
    if (!collideInstalled.ok) expect(collideInstalled.error).toContain("重名");
  });

  it("12: only tells the host about newly added rules/items that are actually active (once, never falling back to player note)", async () => {
    const worldPay = (ev: string) =>
      bayWorld([
        {
          type: "trigger",
          id: "pay",
          name: "还灯",
          event: ev,
          do: [giveAction("coin")],
        },
      ]);
    const a = await openHarness([worldPay("还灯")]);
    await a.add(
      [{ type: "rule", id: "r1", text: "灯熄了给五枚金。" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t1",
              name: "五枚",
              replaces: "bay#pay",
              do: [giveAction("bay#coin", "none", "player", 5)],
            },
          ],
        },
      ],
      undefined,
      "绝不能泄露的原始申请语ABC",
    );
    await a.add(
      [{ type: "place", id: "garage", name: "试验地" }],
      [],
      undefined,
      "另一句原始申请语XYZ",
    );

    // Reopen with updated world event -> mine needs re-consent (inactive!)
    const b = await openHarness([worldPay("擦灯")], {
      store: a.store,
      noStart: true,
    });
    expect(b.game.pending().packages.map((p) => p.id)).toEqual([MINE]);
    await b.play();
    const inactivePrompt = b.hostPrompts
      .at(-1)!
      .messages.map((m) => m.text ?? "")
      .join("\n");
    expect(inactivePrompt).not.toContain("这一局刚加了");
    expect(inactivePrompt).not.toContain("绝不能泄露的原始申请语ABC");
    expect(inactivePrompt).not.toContain("另一句原始申请语XYZ");
    expect(inactivePrompt).not.toContain("灯熄了给五枚金");
    expect(inactivePrompt).not.toContain("试验地");

    // Once player agrees, the next turn gets "这一局刚加了" ONCE, and the turn after does NOT
    expect(await b.game.agree(b.game.pending())).toEqual({ ok: true });
    await b.play();
    const activePrompt = b.hostPrompts
      .at(-1)!
      .messages.map((m) => m.text ?? "")
      .join("\n");
    expect(activePrompt).toContain("这一局刚加了");
    expect(activePrompt).toContain("试验地");
    expect(activePrompt).toContain("灯熄了给五枚金");

    await b.play();
    const laterPrompt = b.hostPrompts
      .at(-1)!
      .messages.map((m) => m.text ?? "")
      .join("\n");
    expect(laterPrompt).not.toContain("这一局刚加了");

    // When `extra` wins a replacement conflict, mine's losing rule is NOT shown to the host
    const extra = plugJson(
      "extra",
      [
        {
          type: "trigger",
          id: "ex",
          name: "二枚",
          replaces: "bay#pay",
          do: [giveAction("bay#coin", "none", "player", 2)],
        },
      ],
      ["bay"],
    );
    const c = await openHarness([worldPay("还灯"), extra]);
    expect(await c.game.agree(c.game.pending())).toEqual({ ok: true });
    const p = await c.propose(
      [{ type: "rule", id: "r2", text: "落选替换规则句" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t2",
              name: "三枚",
              replaces: "bay#pay",
              do: [giveAction("bay#coin", "none", "player", 3)],
            },
          ],
        },
      ],
      "落选原话ZZZ",
    );
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(
      await c.game.agreeAddition(p.proposal, {
        replacing: { "bay#pay": "extra" },
      }),
    ).toEqual({ ok: true });
    await c.play();
    const winnerPrompt = c.hostPrompts
      .at(-1)!
      .messages.map((m) => m.text ?? "")
      .join("\n");
    expect(winnerPrompt).not.toContain("落选替换规则句");
    expect(winnerPrompt).not.toContain("落选原话ZZZ");
    expect(winnerPrompt).not.toContain("这一局刚加了");
  });

  it("13: keeps remaining additions on current panels and buttons when removing one rule-bearing addition", async () => {
    const a = await openHarness([bayWorld(), questsPlug()]);
    await a.add(
      [
        {
          type: "quest",
          id: "q1",
          name: "冒险",
          steps: ["第一步"],
          reward: "给 1 枚金币",
        },
      ],
      [{ effect: { repeat: "once", do: [giveAction("bay#coin")] } }],
    );
    await a.add(
      [
        {
          type: "quest",
          id: "q2",
          name: "任务二",
          steps: ["走路"],
          reward: "给 2 枚金币",
        },
        { type: "state", id: "repute", name: "声望", value: 1 },
      ],
      [
        {
          effect: {
            repeat: "many",
            do: [giveAction("bay#coin", "none", "player", 2)],
          },
        },
      ],
    );
    await a.play(["mine#q2.steps.1"]);
    expect(a.game.view().panels[0]?.rows.map((r) => r.name)).toEqual([
      "冒险",
      "任务二",
    ]);

    expect(await a.game.removeAddition(1)).toEqual({ ok: true });
    expect(a.game.view().panels[0]?.rows.map((r) => r.name)).toEqual([
      "任务二",
    ]);
    // Button on remaining quest #2 still works, while removed #1 is gone
    expect(
      await a.game.press({ view: "quests#board", item: "mine#q2" }),
    ).toEqual({ ok: true });
    await expect(
      a.game.press({ view: "quests#board", item: "mine#q1" }),
    ).rejects.toThrow(/Unknown item/);
    // Reopen also preserves remaining panel row
    const b = await openHarness([bayWorld(), questsPlug()], {
      store: a.store,
      noStart: true,
    });
    expect(b.game.view().panels[0]?.rows.map((r) => r.name)).toEqual([
      "任务二",
    ]);
  });

  it("14: re-adding an already-consented replacement still renders Before/After with inherited condition without re-asking consent", async () => {
    const world = bayWorld([
      {
        type: "trigger",
        id: "pay",
        name: "还灯",
        event: "还灯",
        do: [giveAction("coin")],
      },
    ]);
    const a = await openHarness([world]);
    const repl = {
      items: [
        {
          type: "trigger",
          id: "t1",
          name: "五枚",
          replaces: "bay#pay",
          do: [giveAction("bay#coin", "none", "player", 5)],
        },
      ],
    };
    const first = await a.add(
      [{ type: "rule", id: "r1", text: "还灯给 5 枚。" }],
      [repl],
    );
    expect(first.pending.packages.length).toBe(1);
    expect(await a.game.removeAddition(1)).toEqual({ ok: true });

    const second = await a.propose(
      [{ type: "rule", id: "r2", text: "还灯给 5 枚。" }],
      [repl],
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    // Prior consent still covers it, so no second rule consent section is required
    expect(second.proposal.pending.packages).toEqual([]);
    const addedText = second.proposal.added.join("\n");
    expect(addedText).toContain("原来：");
    expect(addedText).toContain("现在：");
    expect(addedText).toContain("当：还灯");
    expect(addedText).not.toContain("当：（每次变成这样时算一次");
  });

  it("16: returns localized error (never cannot:'draft') after text-only or wrong-tool replies and stops after 2 attempts", async () => {
    for (const mode of ["text-only", "wrong-tool"] as const) {
      const a = await openHarness([bayWorld()], {
        override: async () =>
          mode === "text-only"
            ? { text: "没法加这个。", toolCalls: [] }
            : {
                text: "",
                toolCalls: [{ id: "bad", name: "not_draft", input: {} }],
              },
      });
      const beforeLog = JSON.stringify((await a.store.read(a.id)).entries);
      const res = await a.propose([]);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("error");
        expect(res.message).not.toBe("draft");
        expect(res.message).toContain("未提交有效内容");
      }
      expect(a.captures.length).toBe(2);
      expect(JSON.stringify((await a.store.read(a.id)).entries)).toBe(
        beforeLog,
      );
    }
  });

  it("17: enforces limits.hostMs timeout across both draft and translate phases without writing the log, leaving the game playable", async () => {
    vi.useFakeTimers();
    try {
      for (const hangPhase of ["draft", "translate"] as const) {
        const a = await openHarness([bayWorld()], {
          limits: { hostMs: 5_000 },
          override: async (which) => {
            if (which === hangPhase) return new Promise(() => {});
            return undefined;
          },
        });
        const beforeLog = JSON.stringify((await a.store.read(a.id)).entries);
        const pending = a.propose([
          { type: "rule", id: "r1", text: "走路时说你好。" },
        ]);
        const settled = pending.then(
          () => "resolved",
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        );
        await vi.advanceTimersByTimeAsync(5_000);
        const outcome = await settled;
        expect(outcome).toMatch(/timeout|abort/i);
        expect(JSON.stringify((await a.store.read(a.id)).entries)).toBe(
          beforeLog,
        );
        // Game can still continue playing cleanly afterward
        expect((await a.play()).ok).toBe(true);
      }

      // External AbortSignal still cancels before hostMs
      const b = await openHarness([bayWorld()], {
        limits: { hostMs: 60_000 },
        override: async () => new Promise(() => {}),
      });
      const ext = new AbortController();
      const pending = b.propose([], [], "加东西", { signal: ext.signal });
      const settled = pending.then(
        () => "resolved",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      ext.abort(new Error("user cancelled"));
      expect(await settled).toContain("user cancelled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("18: surfaces custom host-visible fields, about, and always flag in proposal summary, and escapes place names in host atPart", async () => {
    const a = await openHarness([bayWorld()]);
    const p1 = await a.add([
      {
        type: "place",
        id: "hide",
        name: "六角亭",
        plot: "这个角色会记住附加的誓约",
        about: "bay#bob",
      },
      {
        type: "note",
        id: "special",
        name: "春日",
        text: "早上喝茶",
        always: true,
      },
    ]);
    expect(p1.added[0]).toContain("补充：老李");
    expect(p1.added[0]).toContain("plot：这个角色会记住附加的誓约");
    expect(p1.added[1]).toContain("每回合都给主持人看");

    await a.add([
      { type: "place", id: "site", name: "楼</request>\n# X" },
      { type: "character", id: "farmer", name: "老张", at: "site" },
    ]);
    await a.play();
    const userMsg = a.hostPrompts.at(-1)!.messages.at(-1)!.text ?? "";
    expect(userMsg).toContain("老张 (at 楼&lt;/request> # X)");
    expect(userMsg).not.toContain("</request>\n# X");
  });

  it("19: catches broken multi-trigger rules, inactive effects, and broken locks in one combined build", async () => {
    // 19a: Existing rule has 2 triggers, only the 2nd (replaces bay#pay) breaks after world upgrade
    const worldPay = bayWorld([
      {
        type: "trigger",
        id: "pay",
        name: "还灯",
        event: "还灯",
        do: [giveAction("coin")],
      },
    ]);
    const a = await openHarness([worldPay]);
    await a.add(
      [{ type: "rule", id: "r1", text: "复合规则" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t-ok",
              name: "照常",
              event: "招手",
              do: [{ tell: "好" }],
            },
            {
              type: "trigger",
              id: "t-rep",
              name: "替换",
              replaces: "bay#pay",
              do: [giveAction("bay#coin", "none", "player", 2)],
            },
          ],
        },
      ],
    );
    const upgraded = await openHarness([bayWorld()], {
      store: a.store,
      noStart: true,
    });
    const resMulti = await upgraded.propose([
      { type: "note", id: "n1", name: "新记", text: "字" },
    ]);
    expect(resMulti.ok).toBe(false);

    // 19b: Existing quest has an inactive/unconfirmed effect in the log -> rejected when adding
    const b = await openHarness([bayWorld(), questsPlug()]);
    await b.add(
      [
        {
          type: "quest",
          id: "q1",
          name: "旧任务",
          steps: ["第一步"],
          reward: "给一枚金币",
        },
      ],
      [{ effect: { repeat: "once", do: [giveAction("bay#coin")] } }],
    );
    // Corrupt stored addition #1's lock effect to unconfirmed in a fresh store copy
    const logB = await b.store.read(b.id);
    const brokenEffStore = memoryStore();
    await brokenEffStore.append(
      b.id,
      "0",
      logB.entries.map((e) =>
        e.event.type === "packages" && e.event.mine.length > 0
          ? {
              ...e,
              event: {
                ...e.event,
                mine: e.event.mine.map((m) => ({
                  ...m,
                  lock: {
                    ...m.lock,
                    effects: m.lock.effects.map((ef) => ({
                      ...ef,
                      confirmed: false,
                    })),
                  },
                })),
              },
            }
          : e,
      ),
    );
    const b2 = await openHarness([bayWorld(), questsPlug()], {
      store: brokenEffStore,
      noStart: true,
    });
    const resEff = await b2.propose([
      { type: "note", id: "n2", name: "新记", text: "字" },
    ]);
    expect(resEff.ok).toBe(false);

    // 19c: Existing addition has a broken lock trigger referencing a missing state -> rejected
    const c = await openHarness([bayWorld()]);
    await c.add(
      [{ type: "rule", id: "r1", text: "招手说话" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "t1",
              name: "招手",
              event: "招手",
              do: [{ tell: "好" }],
            },
          ],
        },
      ],
    );
    const logC = await c.store.read(c.id);
    const brokenLockStore = memoryStore();
    await brokenLockStore.append(
      c.id,
      "0",
      logC.entries.map((e) =>
        e.event.type === "packages" && e.event.mine.length > 0
          ? {
              ...e,
              event: {
                ...e.event,
                mine: e.event.mine.map((m) => ({
                  ...m,
                  lock: {
                    ...m.lock,
                    rules: m.lock.rules.map((r) => ({
                      ...r,
                      items: [
                        {
                          type: "trigger",
                          id: "t1",
                          name: "招手",
                          when: { missing_state: 1 },
                          do: [{ tell: "好" }],
                        },
                      ],
                    })),
                  },
                })),
              },
            }
          : e,
      ),
    );
    const c2 = await openHarness([bayWorld()], {
      store: brokenLockStore,
      noStart: true,
    });
    const resLock = await c2.propose([
      { type: "note", id: "n3", name: "新记", text: "字" },
    ]);
    expect(resLock.ok).toBe(false);
  });

  it("20: removing the chosen replacement keeps the world's own rule through later additions, and the next clash is asked again", async () => {
    const pays = (id: string, count: number) => ({
      type: "trigger",
      id,
      name: `${count} 枚`,
      replaces: "bay#pay",
      do: [giveAction("bay#coin", "none", "player", count)],
    });
    const world = bayWorld([
      {
        type: "trigger",
        id: "pay",
        name: "还灯",
        event: "还灯",
        do: [giveAction("coin")],
      },
    ]);
    const a = await openHarness([
      world,
      plugJson("extra", [pays("ex", 2)], ["bay"]),
    ]);
    expect(await a.game.agree(a.game.pending())).toEqual({ ok: true });
    await a.add(
      [{ type: "rule", id: "r1", text: "还灯给 3 枚。" }],
      [{ items: [pays("t1", 3)] }],
      { replacing: { "bay#pay": MINE } },
    );
    expect(await a.game.removeAddition(1)).toEqual({ ok: true });

    // An unrelated note must not hand the rule to the plugin that lost
    await a.add([{ type: "note", id: "n1", name: "镇志", text: "旧事" }]);
    expect(a.game.library.triggers.get("bay#pay")?.package).toBe("bay");
    await a.play(["bay#pay"]);
    expect(a.game.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      11,
    );

    const p = await a.propose(
      [{ type: "rule", id: "r3", text: "还灯给 4 枚。" }],
      [{ items: [pays("t3", 4)] }],
    );
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(await a.game.agreeAddition(p.proposal)).toMatchObject({
      ok: false,
      reason: "conflict",
      conflicts: [{ target: "bay#pay" }],
    });
  });

  it("20b: agreeing that an extension may run a new quest does not also hand it a rule", async () => {
    const quests = questsPlug();
    const pays = (id: string, count: number) => ({
      type: "trigger",
      id,
      name: `${count} 枚`,
      replaces: "bay#pay",
      do: [giveAction("bay#coin", "none", "player", count)],
    });
    const packages = [
      bayWorld([
        {
          type: "trigger",
          id: "pay",
          name: "还灯",
          event: "还灯",
          do: [giveAction("coin")],
        },
      ]),
      quests,
      plugJson(
        "extra",
        [
          pays("ex", 2),
          {
            type: "trigger",
            id: "auto",
            each: "quests#quest",
            event: "steps",
            do: [{ apply: "reward" }],
          },
        ],
        ["bay", "quests"],
      ),
    ];
    for (const when of ["with the addition", "later"] as const) {
      const a = await openHarness(packages);
      expect(await a.game.agree(a.game.pending())).toEqual({ ok: true });
      await a.add(
        [{ type: "rule", id: "r1", text: "还灯给 3 枚。" }],
        [{ items: [pays("t1", 3)] }],
        { replacing: { "bay#pay": MINE } },
      );
      expect(await a.game.removeAddition(1)).toEqual({ ok: true });
      await a.add(
        [
          {
            type: "quest",
            id: "q1",
            name: "冒险",
            steps: ["第一步"],
            reward: "给 1 枚金币",
          },
        ],
        [{ effect: { repeat: "once", do: [giveAction("bay#coin")] } }],
        { packages: when === "later" ? [MINE] : [MINE, "extra"] },
      );
      if (when === "later") {
        const pending = a.game.pending();
        expect(pending.packages.map((p) => p.id)).toEqual(["extra"]);
        expect(await a.game.agree(pending)).toEqual({ ok: true });
      }
      expect(a.game.pending().packages).toEqual([]);
      expect(a.game.library.triggers.get("bay#pay")?.package, when).toBe("bay");
    }
  });

  it("20c: keeps what a runtime creates apart from the player's own additions, and lets nobody add a runtime by asking", async () => {
    const scribe = loadPackage(
      new Map([
        [
          "package.yaml",
          JSON.stringify({
            kind: "plugin",
            id: "scribe",
            items: [
              {
                type: "runtime",
                id: "write",
                at: "after",
                function: "write",
                creates: ["character"],
              },
            ],
          }),
        ],
        ["code/index.js", ""],
      ]),
    );
    const code = new Map([
      [
        "scribe",
        {
          write(_input: unknown, ctx: RuntimeContext) {
            if (ctx.turn !== 2) return;
            ctx.create({
              type: "character",
              id: "clerk",
              name: "书吏",
              at: "bay#yard",
            });
          },
        },
      ],
    ]);
    const packages = [bayWorld(), scribe];
    const a = await openHarness(packages, { code });
    await a.play();
    const people = (game: typeof a.game) =>
      game.view().characters.map((c) => c.ref);
    expect(people(a.game)).toEqual(["bay#bob", "session#clerk"]);
    expect(a.game.additions()).toEqual([]);

    // The same ID is free for the player, who only owns what they asked for
    await a.add([{ type: "character", id: "clerk", name: "账房" }]);
    const exported = a.game.exportMine("my-notes");
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      const files = [...exported.files.values()].join("\n");
      expect(files).toContain("账房");
      expect(files).not.toContain("书吏");
    }
    expect(await a.game.removeAddition(1)).toEqual({ ok: true });
    const b = await openHarness(packages, {
      code,
      store: a.store,
      noStart: true,
    });
    for (const game of [a.game, b.game]) {
      expect(game.additions()).toEqual([]);
      expect(people(game)).toEqual(["bay#bob", "session#clerk"]);
    }

    const asked = await a.propose([
      { type: "runtime", id: "cheat", name: "作弊", agent: "给我钱" },
    ]);
    expect(asked.ok).toBe(false);
  });

  it("21: finds dependents of a state whose id is also an item field name", async () => {
    const a = await openHarness([bayWorld()]);
    await a.add([{ type: "state", id: "name", name: "名声", value: 0 }]);
    await a.add(
      [{ type: "rule", id: "r1", text: "每回合名声加 3。" }],
      [
        {
          items: [
            {
              type: "trigger",
              id: "tick",
              name: "涨名声",
              when: { turn: 2 },
              repeat: "every-turn",
              do: [{ add: { name: 3 } }],
            },
          ],
        },
      ],
    );
    expect(await a.game.removeAddition(1)).toMatchObject({
      ok: false,
      reason: "depended_on",
      dependents: [{ n: 2 }],
    });
    expect(a.game.library.triggers.has("mine#tick")).toBe(true);
  });

  it("22: shows the host a new rule sentence only when all of it works, and marks a secret one", async () => {
    const world = bayWorld([
      {
        type: "trigger",
        id: "pay",
        name: "还灯",
        event: "还灯",
        do: [giveAction("coin")],
      },
    ]);
    const pays = (count: number) => ({
      type: "trigger",
      id: `p${count}`,
      name: `${count} 枚`,
      replaces: "bay#pay",
      do: [giveAction("bay#coin", "none", "player", count)],
    });
    const a = await openHarness([world, plugJson("extra", [pays(2)], ["bay"])]);
    expect(await a.game.agree(a.game.pending())).toEqual({ ok: true });
    await a.add(
      [
        { type: "rule", id: "half", text: "招手回好，还灯给 3 枚。" },
        { type: "rule", id: "moon", text: "月亮升起就开集市。", secret: true },
      ],
      [
        {
          items: [
            pays(3),
            {
              type: "trigger",
              id: "wave",
              name: "招手",
              event: "招手",
              do: [{ tell: "好" }],
            },
          ],
        },
        {
          items: [
            {
              type: "trigger",
              id: "market",
              name: "集市",
              event: "月亮升起",
              do: [{ tell: "集市开张" }],
            },
          ],
        },
      ],
      { replacing: { "bay#pay": "extra" } },
    );
    await a.play();
    const prompt = a.hostPrompts
      .at(-1)!
      .messages.map((m) => m.text ?? "")
      .join("\n");
    expect(prompt).not.toContain("还灯给 3 枚");
    const moonLine = prompt
      .split("\n")
      .find((line) => line.includes("月亮升起就开集市"));
    expect(moonLine).toContain("[secret]");
  });
});
