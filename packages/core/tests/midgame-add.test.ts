import { describe, expect, it } from "vitest";
import {
  loadPackage,
  LOCK_FILE,
  MINE,
  openGame,
  type LoadedPackage,
  type Model,
  type ModelRequest,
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
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) {
      expect(staleRes.reason).toBe("stale");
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
    expect(proposed.proposal.pending.conflicts.length).toBe(1);

    // Without picking a replacement winner, agreeAddition returns conflict
    const clash = await game.agreeAddition(proposed.proposal);
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.reason).toBe("conflict");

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
