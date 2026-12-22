import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  foldLog,
  loadPackage,
  LOCK_FILE,
  openGame,
  type DecisionModel,
  type DecisionRequest,
  type Game,
  type Library,
  type LockEffectEntry,
  type OtherItem,
  type PackageCode,
} from "../src/index.js";
import { formatRuleLock } from "../src/items/index.js";
import { Draft } from "../src/state/index.js";
import {
  memoryStore,
  scriptedDecisionModel,
  scriptedModel,
  silentJudge,
  type ScriptedReply,
} from "../src/testing.js";
import { checkEffect, runEffect } from "../src/triggers/index.js";
import { keep } from "./helpers.js";

const files = (map: Record<string, string>) => new Map(Object.entries(map));

const QUEST_PLUGIN_YAML = `
kind: plugin
id: quests
items:
  - type: type
    id: quest
    fields:
      steps: [event]
      reward: { kind: effect, optional: true }
  - type: trigger
    id: finish
    each: quest
    event: steps
    do:
      - notice: "完成「{name}」"
      - apply: reward
`;

const SHOP_PLUGIN_YAML = `
kind: plugin
id: shop
items:
  - type: type
    id: offer
    fields:
      deal: effect
  - type: view
    id: counter
    name: 交易
    list: offer
    show: [name, deal]
    button: { text: 成交, apply: deal }
`;

const makeHarborWorld = (opts?: {
  readonly extraItems?: string;
  readonly effects?: readonly LockEffectEntry[];
  readonly coinStock?: string;
}) =>
  loadPackage(
    files({
      "package.yaml": [
        "kind: world",
        "id: harbor",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: place, id: tower, name: 灯塔 }",
        "  - { type: character, id: mara, name: 玛拉, at: pier }",
        `  - { type: thing, id: coin, name: 铜币, stock: { ${opts?.coinStock ?? "mara: 20"} }, by: owner }`,
        "  - { type: thing, id: rope, name: 绳子, stock: { mara: 5 } }",
        "  - { type: thing, id: relic, name: 密信, stock: { mara: 1 }, secret: true }",
        "  - { type: state, id: score, name: 声望, value: 0, by: owner }",
        "  - { type: state, id: flag, name: 标记, value: 0 }",
        opts?.extraItems ?? "",
      ].join("\n"),
      ...(opts?.effects
        ? { [LOCK_FILE]: formatRuleLock({ rules: [], effects: opts.effects }) }
        : {}),
    }),
  );

const LENS_QUEST_ITEM = `
  - type: quest
    id: lens
    name: 裂开的镜片
    text: 查清楚镜片的问题再告诉玛拉。
    steps: [玩家亲眼看到镜片上的裂痕, 玩家把裂痕的事告诉玛拉]
    reward: 玛拉给玩家 5 枚铜币
`;

const LENS_EFFECT: LockEffectEntry = {
  item: "lens",
  field: "reward",
  sentence: "玛拉给玩家 5 枚铜币",
  after: "steps",
  confirmed: true,
  effect: {
    repeat: "once",
    do: [{ give: { thing: "coin", from: "mara", to: "player", count: 5 } }],
  },
};

const settleCall = (
  events: readonly Record<string, unknown>[] = [],
  held: readonly Record<string, unknown>[] = [],
): ScriptedReply => ({
  toolCalls: [{ name: "settle", input: { held, events } }],
});

const thingsOf = (g: Game) =>
  Object.fromEntries(g.view().things.map((t) => [t.thing.id, t.count]));

const toolTexts = (req: {
  readonly messages: readonly {
    readonly role: string;
    readonly text: string;
  }[];
}) => req.messages.filter((m) => m.role === "tool").map((m) => m.text);

describe("Step 3 execution: steps, each, effects, judge follow-up, double-give, notices", () => {
  it("treats quest as plain material without plugin, and hides steps from look, search, and Index when plugin is active", async () => {
    const world = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [LENS_EFFECT],
    });
    const libWithout = buildLibrary([world]);
    expect(libWithout.problems.filter((p) => p.level === "error")).toEqual([]);
    expect(libWithout.triggers.size).toBe(0);
    expect(
      (libWithout.items.get("harbor#lens") as OtherItem).definedBy,
    ).toBeUndefined();

    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const libWith = buildLibrary([world, quests]);
    expect(libWith.problems.filter((p) => p.level === "error")).toEqual([]);
    expect([...libWith.triggers.keys()]).toEqual([
      "harbor#lens.steps.1",
      "harbor#lens.steps.2",
      "quests#finish",
    ]);
    expect(libWith.items.has("harbor#lens.steps.1")).toBe(false);

    const host = scriptedModel([
      {
        toolCalls: [
          { name: "look", input: { ref: "harbor#lens.steps.1" } },
          { name: "look", input: { query: "裂痕" } },
        ],
      },
      "开场。",
    ]);
    const game = await openGame({
      id: "no-steps-in-look",
      library: libWith,
      store: memoryStore(),
      models: {
        host,
        keeper: scriptedModel([keep("开场")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;

    const sys = host.requests[0]!.messages[0]!.text;
    expect(sys).not.toContain("lens.steps");
    // Host system prompt includes the effect-field instruction.
    expect(sys).toMatch(/rewards or prices|buttons the player clicks/);

    const lookReplies = toolTexts(host.requests[1]!);
    expect(lookReplies[0]).not.toContain("玩家亲眼看到镜片上的裂痕");
    expect(lookReplies[0]).toMatch(/not a state|unknown item/i);
    expect(lookReplies[1]).not.toContain("lens.steps");
  });

  it("enforces step order, allows settling two steps in one settle, rolls back on undo, and persists across reopen", async () => {
    const world = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [LENS_EFFECT],
    });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const library = buildLibrary([world, quests]);
    const store = memoryStore();

    const host = scriptedModel([
      "开场。",
      // Step 2 before step 1 -> refused; then step 1 + step 2 in order -> both succeed!
      settleCall([{ event: "lens.steps.2", because: "skip" }]),
      settleCall([
        { event: "lens.steps.1", because: "saw crack" },
        { event: "lens.steps.2", because: "told mara" },
      ]),
      "你告诉了玛拉，她把铜币递给你。",
    ]);
    const game = await openGame({
      id: "order-test",
      library,
      store,
      models: {
        host,
        keeper: scriptedModel([keep("开场"), keep("完成任务")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;
    // Host prompt on Turn 2 shows ONLY step 1 with item name and step 1/2.
    await (
      await game.play([{ text: "查镜片并告诉玛拉" }])
    ).settled;

    const turn2Prompt = host.requests[1]!.messages.filter(
      (m) => m.role === "user",
    ).at(-1)!.text;
    expect(turn2Prompt).toContain("harbor#lens.steps.1 [裂开的镜片, step 1/2]");
    expect(turn2Prompt).not.toContain("harbor#lens.steps.2");

    const replies = toolTexts(host.requests[3]!);
    expect(replies[0]).toMatch(
      /Refused harbor#lens\.steps\.2:.*previous step/i,
    );
    expect(replies[1]).toContain("裂开的镜片 — completed");
    expect(replies[1]).toContain("铜币");
    // Host NEVER sees notice!
    expect(replies[1]).not.toContain("完成「裂开的镜片」");

    expect(thingsOf(game)).toEqual({ coin: 5 });
    expect(game.view().notices).toEqual([
      { turn: 2, text: "完成「裂开的镜片」" },
    ]);

    // Reopen save -> identical state & notices!
    const reopened = await openGame({
      id: "order-test",
      library,
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(thingsOf(reopened)).toEqual({ coin: 5 });
    expect(reopened.view().notices).toEqual([
      { turn: 2, text: "完成「裂开的镜片」" },
    ]);

    // Undo to turn 1 -> rolls back progress, reward, and notices!
    await reopened.undo(1);
    expect(thingsOf(reopened)).toEqual({});
    expect(reopened.view().notices).toEqual([]);
    const state = foldLog((await store.read("order-test")).entries);
    expect(state.triggers.get("harbor#lens.steps.1")?.firedEver).toBeFalsy();
  });

  it("runs multi-round judge follow-up with sequence wording on both LLM and DecisionModel, and only calls judge once when no step unlocks", async () => {
    const world = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [LENS_EFFECT],
    });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const library = buildLibrary([world, quests]);

    // Case A: DecisionModel — Turn 1 nothing happens (1 call); Turn 2 both steps happen (2 calls, 2nd has AFTER + separate).
    const decisionRequests: DecisionRequest[] = [];
    const decider: DecisionModel = {
      async decide(req) {
        decisionRequests.push(req);
        const yes =
          req.state.story_of_this_turn?.includes("告诉了玛拉") ?? false;
        return {
          answers: Object.fromEntries(
            Object.keys(req.questions).map((k) => [
              k,
              { kind: "boolean" as const, probability: yes ? 0.95 : 0.05 },
            ]),
          ),
        };
      },
    };
    const gameD = await openGame({
      id: "judge-dec",
      library,
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "开场。",
          settleCall(),
          "先看到裂痕，然后下楼告诉了玛拉。",
        ]),
        keeper: scriptedModel([keep("开场"), keep("两步完成")]),
        judge: decider,
      },
    });
    await (
      await gameD.start()
    ).settled;
    expect(decisionRequests).toHaveLength(1);
    await (
      await gameD.play([{ text: "行动" }])
    ).settled;
    expect(decisionRequests).toHaveLength(3); // 1 on T1 + 2 on T2
    expect(Object.keys(decisionRequests[2]!.questions)).toEqual(["e0"]);
    const q2 = decisionRequests[2]!.questions.e0!;
    expect(q2.text).toContain("AFTER");
    expect(q2.text).toContain("玩家亲眼看到镜片上的裂痕");
    expect(q2.text).toContain("separate event");
    expect(thingsOf(gameD)).toEqual({ coin: 5 });

    // Case B: LLM judge — both steps in one story -> 2 calls, 2nd asks ONLY step 2 with AFTER + separate.
    const llmJudge = scriptedModel([
      {
        toolCalls: [
          {
            name: "verdict",
            input: { verdicts: [{ event: 1, answer: "no" }] },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "verdict",
            input: { verdicts: [{ event: 1, answer: "yes", paragraph: 1 }] },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "verdict",
            input: { verdicts: [{ event: 1, answer: "yes", paragraph: 2 }] },
          },
        ],
      },
    ]);
    const gameL = await openGame({
      id: "judge-llm",
      library,
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "开场。",
          settleCall(),
          "第一段：你亲眼看到镜片上的裂痕。\n\n第二段：你把裂痕告诉了玛拉。",
        ]),
        keeper: scriptedModel([keep("开场"), keep("两步完成")]),
        judge: llmJudge,
      },
    });
    await (
      await gameL.start()
    ).settled;
    await (
      await gameL.play([{ text: "行动" }])
    ).settled;
    expect(llmJudge.requests).toHaveLength(3);
    const round2User = llmJudge.requests[2]!.messages.find(
      (m) => m.role === "user",
    )!.text;
    expect(round2User).toContain("1. 玩家把裂痕的事告诉玛拉");
    expect(round2User).toContain('AFTER "玩家亲眼看到镜片上的裂痕"');
    expect(round2User).toContain("separate event");
    expect(round2User).not.toContain("2.");
    expect(thingsOf(gameL)).toEqual({ coin: 5 });
  });

  it("stops judge follow-up when 4 settleCalls remain, holds remaining steps, and lets keeper finish", async () => {
    const fourSteps = `
  - type: quest
    id: chain
    name: 四步链
    steps: [步骤一, 步骤二, 步骤三, 步骤四]
`;
    const world = makeHarborWorld({ extraItems: fourSteps });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const library = buildLibrary([world, quests]);
    const store = memoryStore();

    let judgeCalls = 0;
    const alwaysYes: DecisionModel = {
      async decide(req) {
        judgeCalls++;
        return {
          answers: Object.fromEntries(
            Object.keys(req.questions).map((k) => [
              k,
              { kind: "boolean" as const, probability: 0.99 },
            ]),
          ),
        };
      },
    };

    const host = scriptedModel([
      "开场。",
      settleCall([], [{ event: "chain.steps.3", happened: true }]),
      "继续。",
    ]);
    const game = await openGame({
      id: "budget-reserve",
      library,
      store,
      limits: { settleCalls: 6 },
      models: {
        host,
        keeper: scriptedModel([keep("开场四步"), keep("核实第三步")]),
        judge: alwaysYes,
      },
    });
    // With settleCalls=6: round 1 spends 1 (rem 5) -> step 1 fired; round 2 spends 1 (rem 4 <= 4) ->
    // step 2 fired, step 3 marked held without a 3rd judge call, keeper finishes with 4 calls left!
    const t1 = await game.start();
    const s1 = await t1.settled;
    expect(s1.ok).toBe(true);
    expect(judgeCalls).toBe(2);
    const st1 = foldLog((await store.read("budget-reserve")).entries);
    expect(st1.triggers.get("harbor#chain.steps.1")?.firedEver).toBe(true);
    expect(st1.triggers.get("harbor#chain.steps.2")?.firedEver).toBe(true);
    expect(st1.triggers.get("harbor#chain.steps.3")?.held?.turn).toBe(1);
    expect(st1.summaries.get(1)).toBe("开场四步");

    // On Turn 2, host confirms held step 3 -> settle tells host step 4 is now unlocked from turn 1!
    await (
      await game.play([{ text: "继续" }])
    ).settled;
    const settleReply = toolTexts(host.requests[2]!)[0]!;
    expect(settleReply).toContain("harbor#chain.steps.4");
    expect(settleReply).toContain("turn 1");
  });

  it("handles refused reward, unconfirmed reward, two each plugins (once & many), and uninstall/reinstall without double reward", async () => {
    // 1. Refused reward (Mara only has 2 coins, reward asks for 5): step completes, notice fires, host sees reason.
    const poorWorld = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [LENS_EFFECT],
      coinStock: "mara: 2",
    });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const poorLib = buildLibrary([poorWorld, quests]);
    const hostPoor = scriptedModel([
      "开场。",
      settleCall([
        { event: "lens.steps.1", because: "a" },
        { event: "lens.steps.2", because: "b" },
      ]),
      "没钱发奖。",
    ]);
    const gamePoor = await openGame({
      id: "poor",
      library: poorLib,
      store: memoryStore(),
      models: {
        host: hostPoor,
        keeper: scriptedModel([keep("开场"), keep("完成但缺币")]),
        judge: silentJudge,
      },
    });
    await (
      await gamePoor.start()
    ).settled;
    await (
      await gamePoor.play([{ text: "完成" }])
    ).settled;
    expect(thingsOf(gamePoor)).toEqual({});
    expect(gamePoor.view().notices).toEqual([
      { turn: 2, text: "完成「裂开的镜片」" },
    ]);
    const poorReply = toolTexts(hostPoor.requests[2]!)[0]!;
    expect(poorReply).toContain("short 3 of 铜币");
    expect(poorReply).toContain("can still be claimed later");

    // 2. Unconfirmed reward: step completes, notice fires, host sees unconfirmed reason.
    const unconfWorld = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [{ ...LENS_EFFECT, confirmed: false }],
    });
    const hostUnconf = scriptedModel([
      "开场。",
      settleCall([
        { event: "lens.steps.1", because: "a" },
        { event: "lens.steps.2", because: "b" },
      ]),
      "未确认。",
    ]);
    const gameUnconf = await openGame({
      id: "unconf",
      library: buildLibrary([unconfWorld, quests]),
      store: memoryStore(),
      models: {
        host: hostUnconf,
        keeper: scriptedModel([keep("开场"), keep("未确认")]),
        judge: silentJudge,
      },
    });
    await (
      await gameUnconf.start()
    ).settled;
    await (
      await gameUnconf.play([{ text: "完成" }])
    ).settled;
    expect(thingsOf(gameUnconf)).toEqual({});
    expect(gameUnconf.view().notices).toEqual([
      { turn: 2, text: "完成「裂开的镜片」" },
    ]);
    expect(toolTexts(hostUnconf.requests[2]!)[0]).toContain(
      "not been confirmed",
    );

    // 3. Two `each` plugins both applying the SAME `many` effect on one completion -> granted ONLY ONCE!
    const manyWorld = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [
        {
          ...LENS_EFFECT,
          effect: {
            repeat: "many",
            do: [
              { give: { thing: "coin", from: "mara", to: "player", count: 5 } },
            ],
          },
        },
      ],
    });
    const pluginB = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: bonus",
          "needs: [quests]",
          "items:",
          "  - type: trigger",
          "    id: also-finish",
          "    each: quest",
          "    event: steps",
          '    do: [{ notice: "额外提示 {name}" }, { apply: reward }]',
        ].join("\n"),
      }),
    );
    const storeTwo = memoryStore();
    const libTwo = buildLibrary([manyWorld, quests, pluginB]);
    const gameTwo = await openGame({
      id: "two-each",
      library: libTwo,
      store: storeTwo,
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([
            { event: "lens.steps.1", because: "a" },
            { event: "lens.steps.2", because: "b" },
          ]),
          "完成。",
        ]),
        keeper: scriptedModel([keep("开场"), keep("领一次奖")]),
        judge: silentJudge,
      },
    });
    await (
      await gameTwo.start()
    ).settled;
    await (
      await gameTwo.play([{ text: "完成" }])
    ).settled;
    expect(thingsOf(gameTwo)).toEqual({ coin: 5 });
    expect(gameTwo.view().notices.map((n) => n.text)).toEqual([
      "额外提示 裂开的镜片",
      "完成「裂开的镜片」",
    ]);

    // 4. Uninstall plugin, play a turn, reinstall plugin -> never re-fires or re-grants!
    const libUninstalled = buildLibrary([manyWorld]);
    const gameOff = await openGame({
      id: "two-each",
      library: libUninstalled,
      store: storeTwo,
      models: {
        host: scriptedModel(["无插件回合。"]),
        keeper: scriptedModel([keep("无插件")]),
      },
    });
    await (
      await gameOff.play([{ text: "闲逛" }])
    ).settled;
    expect(thingsOf(gameOff)).toEqual({ coin: 5 });

    const gameBack = await openGame({
      id: "two-each",
      library: libTwo,
      store: storeTwo,
      models: {
        host: scriptedModel(["装回插件。"]),
        keeper: scriptedModel([keep("装回")]),
        judge: silentJudge,
      },
    });
    await (
      await gameBack.play([{ text: "继续" }])
    ).settled;
    expect(thingsOf(gameBack)).toEqual({ coin: 5 });
  });

  it("enforces permissions: plugin each cannot touch world locked items, world effect can, world effect cannot touch plugin items", async () => {
    // World effect referencing plugin state is rejected at buildLibrary.
    const pluginWithState = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: quests",
          "items:",
          "  - { type: state, id: pscore, value: 0 }",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          '  - { type: trigger, id: finish, each: quest, event: steps, do: [{ notice: "完成 {name}" }, { apply: reward }] }',
        ].join("\n"),
      }),
    );
    const badWorldEff = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [
        {
          ...LENS_EFFECT,
          effect: { repeat: "once", do: [{ set: { "quests#pscore": 1 } }] },
        },
      ],
    });
    const badLib = buildLibrary([badWorldEff, pluginWithState]);
    expect(
      badLib.problems.some((p) => p.level === "error" && p.item === "lens"),
    ).toBe(true);
    expect(
      (badLib.items.get("harbor#lens") as OtherItem).effects,
    ).toBeUndefined();

    // Plugin `each` trigger trying to touch world's locked state is rejected at buildLibrary.
    const greedyPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: greedy",
          "needs: [harbor]",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          '  - { type: trigger, id: steal, each: quest, event: steps, do: [{ set: { "harbor#score": 99 } }, { apply: reward }] }',
        ].join("\n"),
      }),
    );
    const okWorld = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [LENS_EFFECT],
    });
    const greedyLib = buildLibrary([okWorld, greedyPlugin]);
    expect(greedyLib.items.has("greedy#steal")).toBe(false);
    expect(
      greedyLib.problems.some((p) => p.level === "error" && p.item === "steal"),
    ).toBe(true);

    // World's own effect CAN touch its own locked state (`score`, by: owner) and locked thing (`coin`, by: owner)!
    const lockedEffWorld = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [
        {
          ...LENS_EFFECT,
          effect: {
            repeat: "once",
            do: [
              { add: { score: 10 } },
              { give: { thing: "coin", from: "mara", to: "player", count: 5 } },
            ],
          },
        },
      ],
    });
    const goodLib = buildLibrary([
      lockedEffWorld,
      loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML })),
    ]);
    expect(goodLib.problems.filter((p) => p.level === "error")).toEqual([]);
    const g = await openGame({
      id: "world-locked-eff",
      library: goodLib,
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([
            { event: "lens.steps.1", because: "a" },
            { event: "lens.steps.2", because: "b" },
          ]),
          "完成。",
        ]),
        keeper: scriptedModel([keep("开场"), keep("完成")]),
        judge: silentJudge,
      },
    });
    await (
      await g.start()
    ).settled;
    await (
      await g.play([{ text: "完成" }])
    ).settled;
    expect(g.view().values["harbor#score"]).toBe(10);
    expect(thingsOf(g)).toEqual({ coin: 5 });
  });

  it("hides secret quest from plugin code, keeper, and GameView; holds post-story completion until host confirms or denies", async () => {
    const secretQuest = `
  - type: quest
    id: hidden-q
    name: 秘密任务
    text: 真相藏在钟楼下。
    secret: true
    steps: [发现密道]
    reward: 玛拉给玩家 5 枚铜币
`;
    const secretEffect: LockEffectEntry = {
      item: "hidden-q",
      field: "reward",
      sentence: "玛拉给玩家 5 枚铜币",
      after: "steps",
      confirmed: true,
      effect: {
        repeat: "once",
        do: [{ give: { thing: "coin", from: "mara", to: "player", count: 5 } }],
      },
    };
    const world = makeHarborWorld({
      extraItems: secretQuest,
      effects: [secretEffect],
    });
    const quests = loadPackage(
      files({
        "package.yaml": QUEST_PLUGIN_YAML,
        "code/index.js": "export default {}",
      }),
    );

    const seenByPluginCode: string[] = [];
    const code = new Map<string, PackageCode>([
      [
        "quests",
        {
          onTurnEnd(ctx) {
            for (const it of ctx.items("quest")) seenByPluginCode.push(it.ref);
            if (ctx.item("harbor#hidden-q"))
              seenByPluginCode.push("direct:harbor#hidden-q");
          },
        },
      ],
    ]);
    const library = buildLibrary([world, quests], { code });

    const judgeHitsHidden = scriptedDecisionModel([
      { answers: { e0: { kind: "boolean", probability: 0.96 } } },
      { answers: { e0: { kind: "boolean", probability: 0.96 } } },
    ]);

    const keeper = scriptedModel([
      keep("开场发现密道"),
      keep("否认"),
      keep("确认"),
    ]);
    const host = scriptedModel([
      "你似乎看到了密道。",
      // Turn 2: host DENIES held secret quest -> stays unrevealed, back at step 1!
      settleCall([], [{ event: "hidden-q.steps.1", happened: false }]),
      "其实只是阴影，但你又发现了真正的密道。",
      // Turn 3: host CONFIRMS held secret quest -> revealed, noticed, rewarded!
      settleCall([], [{ event: "hidden-q.steps.1", happened: true }]),
      "秘密任务公开并领奖。",
    ]);

    const game = await openGame({
      id: "secret-quest",
      library,
      store: memoryStore(),
      models: { host, keeper, judge: judgeHitsHidden },
    });

    // Turn 1: judge says yes -> held (spoiler because item is secret)!
    await (
      await game.start()
    ).settled;
    expect(seenByPluginCode).toEqual([]);
    expect(JSON.stringify(game.view())).not.toContain("秘密任务");
    expect(JSON.stringify(keeper.requests[0]!.messages)).not.toContain(
      "秘密任务",
    );
    expect(thingsOf(game)).toEqual({});
    expect(game.view().notices).toEqual([]);

    // Turn 2: host denies -> still hidden, still no reward/notice; judge catches it again -> held again.
    await (
      await game.play([{ text: "再找" }])
    ).settled;
    expect(seenByPluginCode).toEqual([]);
    expect(JSON.stringify(game.view())).not.toContain("秘密任务");
    expect(thingsOf(game)).toEqual({});

    // Turn 3: host confirms -> revealed, plugin code sees it, reward given, notice shown!
    await (
      await game.play([{ text: "确认" }])
    ).settled;
    expect(game.view().revealed.map((r) => r.id)).toContain("hidden-q");
    expect(thingsOf(game)).toEqual({ coin: 5 });
    expect(game.view().notices).toEqual([
      { turn: 3, text: "完成「秘密任务」" },
    ]);
    expect(seenByPluginCode).toContain("harbor#hidden-q");
  });

  it("defers post-story step completion when reward contains end or a secret thing to player", async () => {
    for (const [kind, effectDo] of [
      ["end", [{ end: "你安全离开了雾港。" }]],
      [
        "secret-thing",
        [{ give: { thing: "relic", from: "mara", to: "player", count: 1 } }],
      ],
    ] as const) {
      const world = makeHarborWorld({
        extraItems: `
  - type: quest
    id: finale
    name: 终章
    steps: [拉响汽笛]
    reward: 触发终章奖励
`,
        effects: [
          {
            item: "finale",
            field: "reward",
            sentence: "触发终章奖励",
            after: "steps",
            confirmed: true,
            effect: { repeat: "once", do: effectDo },
          },
        ],
      });
      const library = buildLibrary([
        world,
        loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML })),
      ]);
      const store = memoryStore();
      const game = await openGame({
        id: `spoil-${kind}`,
        library,
        store,
        models: {
          host: scriptedModel([
            "汽笛响了。",
            settleCall([], [{ event: "finale.steps.1", happened: true }]),
            "尘埃落定。",
          ]),
          keeper: scriptedModel([keep("响笛"), keep("完结")]),
          judge: scriptedDecisionModel([
            { answers: { e0: { kind: "boolean", probability: 0.99 } } },
          ]),
        },
      });
      await (
        await game.start()
      ).settled;
      const st1 = foldLog((await store.read(`spoil-${kind}`)).entries);
      expect(
        st1.triggers.get("harbor#finale.steps.1")?.held,
        kind,
      ).toBeDefined();
      expect(game.view().ending, kind).toBeUndefined();
      expect(thingsOf(game).relic, kind).toBeUndefined();

      await (
        await game.play([{ text: "继续" }])
      ).settled;
      if (kind === "end") {
        expect(game.view().ending?.text).toBe("你安全离开了雾港。");
      } else {
        expect(thingsOf(game).relic).toBe(1);
      }
    }
  });

  it("prevents double-giving across host, keeper, catch-up keeper, shop offers, apart, and allows different counts", async () => {
    const world = makeHarborWorld({
      coinStock: "mara: 20, player: 10",
      extraItems: `
  - type: thing
    id: badge
    name: 徽章
    stock: { mara: 10 }
  - type: quest
    id: lens
    name: 裂开的镜片
    steps: [看到裂痕, 告诉玛拉]
    reward: 玛拉给玩家 5 枚徽章
  - type: offer
    id: buy-rope
    name: 买绳子
    deal: 玩家给玛拉 3 枚徽章，得到 1 捆绳子
`,
      effects: [
        {
          item: "lens",
          field: "reward",
          sentence: "玛拉给玩家 5 枚徽章",
          after: "steps",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              {
                give: { thing: "badge", from: "mara", to: "player", count: 5 },
              },
            ],
          },
        },
        {
          item: "buy-rope",
          field: "deal",
          sentence: "玩家给玛拉 3 枚徽章，得到 1 捆绳子",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              {
                give: { thing: "badge", from: "player", to: "mara", count: 3 },
              },
              { give: { thing: "rope", from: "mara", to: "player", count: 1 } },
            ],
          },
        },
      ],
    });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const library = buildLibrary([world, quests, shop]);

    // A: Host tries standalone give for unfinished quest reward (5 badges), shop offer (1 rope),
    // different count (2 badges -> allowed!), and apart: true (allowed without consuming quest/offer!).
    const hostA = scriptedModel([
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "badge", from: "mara", to: "player", count: 5 }],
              why: "reward",
            },
          },
          {
            name: "give",
            input: {
              gives: [{ thing: "rope", from: "mara", to: "player", count: 1 }],
              why: "bought rope",
            },
          },
          {
            name: "give",
            input: {
              gives: [{ thing: "badge", from: "mara", to: "player", count: 2 }],
              why: "tip",
            },
          },
          {
            name: "give",
            input: {
              gives: [{ thing: "badge", from: "mara", to: "player", count: 5 }],
              why: "separate loan",
              apart: true,
            },
          },
        ],
      },
      "开场。",
    ]);
    const gameA = await openGame({
      id: "host-no-double",
      library,
      store: memoryStore(),
      models: {
        host: hostA,
        keeper: scriptedModel([keep("开场")]),
        judge: silentJudge,
      },
    });
    await (
      await gameA.start()
    ).settled;
    const repliesA = toolTexts(hostA.requests[1]!);
    expect(repliesA[0]).toMatch(/Refused:.*裂开的镜片.*buttons|button/i);
    expect(repliesA[1]).toMatch(/Refused:.*买绳子/);
    expect(repliesA[2]).toMatch(/^Gave:/);
    expect(repliesA[3]).toMatch(/^Gave:/);
    // 2 (different count) + 5 (apart) = 7 badges; quest steps untouched!
    expect(thingsOf(gameA).badge).toBe(7);

    // B: Keeper tries recording 5 badges at 0/2 (skipped, NOT held), at 1/2 (skipped AND last step held!),
    // shop offer rope (skipped, NOT held), and different count (recorded!).
    const storeB = memoryStore();
    const keeperB = scriptedModel([
      keep("开场", {
        gives: [
          {
            thing: "badge",
            from: "mara",
            to: "player",
            count: 5,
            why: "reward",
          },
          { thing: "rope", from: "mara", to: "player", count: 1, why: "shop" },
          { thing: "badge", from: "mara", to: "player", count: 2, why: "tip" },
        ],
      }),
      keep("步一后给奖", {
        gives: [
          {
            thing: "badge",
            from: "mara",
            to: "player",
            count: 5,
            why: "reward",
          },
        ],
      }),
    ]);
    const gameB = await openGame({
      id: "keeper-no-double",
      library,
      store: storeB,
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "lens.steps.1", because: "saw crack" }]),
          "玛拉把 5 枚徽章递给你。",
        ]),
        keeper: keeperB,
        judge: silentJudge,
      },
    });
    const sB1 = await (await gameB.start()).settled;
    expect(thingsOf(gameB)).toEqual({ badge: 2, coin: 10 });
    expect(
      sB1.problems.some(
        (p) => p.level === "notice" && p.message.includes("harbor#lens.reward"),
      ),
    ).toBe(true);
    const stB1 = foldLog((await storeB.read("keeper-no-double")).entries);
    expect(stB1.triggers.get("harbor#lens.steps.2")?.held).toBeUndefined();

    // Now step 1 is done (only last step left) -> keeper seeing 5 badges marks step 2 `held` without leaking!
    await (
      await gameB.play([{ text: "告诉玛拉" }])
    ).settled;
    expect(thingsOf(gameB)).toEqual({ badge: 2, coin: 10 });
    const stB2 = foldLog((await storeB.read("keeper-no-double")).entries);
    expect(stB2.triggers.get("harbor#lens.steps.2")?.held?.turn).toBe(2);
    expect(JSON.stringify(keeperB.requests)).not.toContain("裂开的镜片");

    // C: Catch-up keeper on an older story skips effect give WITHOUT marking `held`.
    const storeC = memoryStore();
    const gameC = await openGame({
      id: "catchup-no-double",
      library,
      store: storeC,
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "lens.steps.1", because: "saw crack" }]),
          "第二回合。",
        ]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
          keep("补记 T1", {
            gives: [
              {
                thing: "badge",
                from: "mara",
                to: "player",
                count: 5,
                why: "old",
              },
            ],
          }),
          keep("T2"),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gameC.start()
    ).settled;
    const sC2 = await (await gameC.play([{ text: "继续" }])).settled;
    expect(thingsOf(gameC)).toEqual({ coin: 10 });
    expect(
      sC2.problems.some(
        (p) => p.level === "notice" && p.message.includes("harbor#lens.reward"),
      ),
    ).toBe(true);
    const stC = foldLog((await storeC.read("catchup-no-double")).entries);
    expect(stC.triggers.get("harbor#lens.steps.2")?.held).toBeUndefined();

    // E: Host and keeper are ALSO blocked after reward fired this turn AND while reward is refused (pending claim).
    const hostAfterFired = scriptedModel([
      "开场。",
      settleCall([
        { event: "lens.steps.1", because: "a" },
        { event: "lens.steps.2", because: "b" },
      ]),
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "badge", from: "mara", to: "player", count: 5 }],
              why: "again",
            },
          },
        ],
      },
      "发过了。",
    ]);
    const gameAfterFired = await openGame({
      id: "after-fired",
      library,
      store: memoryStore(),
      models: {
        host: hostAfterFired,
        keeper: scriptedModel([
          keep("开场"),
          keep("完成", {
            gives: [
              {
                thing: "badge",
                from: "mara",
                to: "player",
                count: 5,
                why: "dup",
              },
            ],
          }),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gameAfterFired.start()
    ).settled;
    await (
      await gameAfterFired.play([{ text: "完成" }])
    ).settled;
    expect(toolTexts(hostAfterFired.requests[3]!)[1]).toMatch(
      /Refused:.*裂开的镜片/,
    );
    expect(thingsOf(gameAfterFired).badge).toBe(5);

    // Pending-claim (refused reward because Mara only has 2 badges -> short 3): host give still blocked, keeper skipped without held!
    const shortBadgeWorld = makeHarborWorld({
      extraItems: `
  - { type: thing, id: badge, name: 徽章, stock: { mara: 2 } }
  - type: quest
    id: lens
    name: 裂开的镜片
    steps: [看到裂痕]
    reward: 玛拉给玩家 5 枚徽章
`,
      effects: [
        {
          item: "lens",
          field: "reward",
          sentence: "玛拉给玩家 5 枚徽章",
          after: "steps",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              {
                give: { thing: "badge", from: "mara", to: "player", count: 5 },
              },
            ],
          },
        },
      ],
    });
    const shortLib = buildLibrary([shortBadgeWorld, quests]);
    const hostPending = scriptedModel([
      "开场。",
      settleCall([{ event: "lens.steps.1", because: "a" }]),
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "badge", from: "mara", to: "player", count: 5 }],
              why: "manual",
            },
          },
        ],
      },
      "以后再领。",
    ]);
    const storePending = memoryStore();
    const gamePending = await openGame({
      id: "pending-claim",
      library: shortLib,
      store: storePending,
      models: {
        host: hostPending,
        keeper: scriptedModel([
          keep("开场"),
          keep("待领", {
            gives: [
              {
                thing: "badge",
                from: "mara",
                to: "player",
                count: 5,
                why: "manual",
              },
            ],
          }),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gamePending.start()
    ).settled;
    await (
      await gamePending.play([{ text: "完成" }])
    ).settled;
    expect(toolTexts(hostPending.requests[3]!)[1]).toMatch(
      /Refused:.*裂开的镜片/,
    );
    const stPending = foldLog(
      (await storePending.read("pending-claim")).entries,
    );
    expect(stPending.triggers.get("harbor#lens.steps.1")?.held).toBeUndefined();

    // F: `each` trigger's own `give` is also protected against double-give.
    const eachOwnGivePlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: gifter",
          "needs: [harbor]",
          "items:",
          "  - { type: type, id: deed, fields: { step: event } }",
          "  - type: trigger",
          "    id: award",
          "    each: deed",
          "    event: step",
          '    do: [{ give: { thing: "harbor#rope", from: "harbor#mara", to: player, count: 2 } }]',
        ].join("\n"),
      }),
    );
    const deedWorld = makeHarborWorld({
      extraItems: `
  - { type: deed, id: d1, name: 帮手, step: 帮玛拉系缆绳 }
`,
    });
    const hostEachGive = scriptedModel([
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "rope", from: "mara", to: "player", count: 2 }],
              why: "premature",
            },
          },
        ],
      },
      "开场。",
    ]);
    const gameEachGive = await openGame({
      id: "each-give-protect",
      library: buildLibrary([deedWorld, eachOwnGivePlugin]),
      store: memoryStore(),
      models: {
        host: hostEachGive,
        keeper: scriptedModel([keep("开场")]),
        judge: silentJudge,
      },
    });
    await (
      await gameEachGive.start()
    ).settled;
    expect(toolTexts(hostEachGive.requests[1]!)[0]).toMatch(
      /Refused:.*帮手.*gifter#award/,
    );
    expect(thingsOf(gameEachGive).rope).toBeUndefined();

    // D: Host tries standalone give for a step-less shop world (NO events at all) -> give tool STILL exposes `apart`!
    const shopOnlyWorld = makeHarborWorld({
      extraItems: `
  - type: offer
    id: buy-rope
    name: 买绳子
    deal: 得到 1 捆绳子
`,
      effects: [
        {
          item: "buy-rope",
          field: "deal",
          sentence: "得到 1 捆绳子",
          confirmed: true,
          effect: {
            repeat: "many",
            do: [
              { give: { thing: "rope", from: "mara", to: "player", count: 1 } },
            ],
          },
        },
      ],
    });
    const hostShop = scriptedModel(["开场。"]);
    const gameShop = await openGame({
      id: "shop-only",
      library: buildLibrary([shopOnlyWorld, shop]),
      store: memoryStore(),
      models: { host: hostShop, keeper: scriptedModel([keep("开场")]) },
    });
    await (
      await gameShop.start()
    ).settled;
    const giveTool = hostShop.requests[0]!.tools.find((t) => t.name === "give");
    expect(giveTool).toBeDefined();
    expect(
      Object.keys(
        (giveTool!.input as { properties: Record<string, unknown> }).properties,
      ),
    ).toContain("apart");
  });

  it("chains condition triggers immediately after each group, runs empty each plugin safely, and supersedes refused effect on later success", async () => {
    // 1. Empty each plugin (no items of its type) never fires and causes zero errors.
    const plainWorld = makeHarborWorld();
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const emptyLib = buildLibrary([plainWorld, quests]);
    const emptyHost = scriptedModel(["开场。", "二。"]);
    const emptyGame = await openGame({
      id: "empty-each",
      library: emptyLib,
      store: memoryStore(),
      models: {
        host: emptyHost,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });
    expect((await (await emptyGame.start()).settled).ok).toBe(true);
    expect((await (await emptyGame.play([{ text: "走" }])).settled).ok).toBe(
      true,
    );
    expect(emptyGame.view().notices).toEqual([]);
    expect(emptyHost.requests[0]!.tools.some((t) => t.name === "settle")).toBe(
      false,
    );

    // 2. Immediate chaining between groups: apply #1 sets flag=1, apply #2 sets flag=0;
    // condition trigger waiting on flag=1 MUST fire between apply #1 and apply #2!
    const chainPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: chainp",
          "items:",
          "  - type: type",
          "    id: job",
          "    fields: { step: event, first: effect, second: effect }",
          "  - type: trigger",
          "    id: run-job",
          "    each: job",
          "    event: step",
          "    do: [{ apply: first }, { apply: second }]",
        ].join("\n"),
      }),
    );
    const chainWorld = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: catch-flag, when: { flag: 1 }, do: [{ add: { score: 7 } }] }
  - type: job
    id: j1
    name: 连锁测试
    step: 完成动作
    first: 把标记设为 1
    second: 把标记设为 0
`,
      effects: [
        {
          item: "j1",
          field: "first",
          sentence: "把标记设为 1",
          after: "step",
          confirmed: true,
          effect: { repeat: "once", do: [{ set: { flag: 1 } }] },
        },
        {
          item: "j1",
          field: "second",
          sentence: "把标记设为 0",
          after: "step",
          confirmed: true,
          effect: { repeat: "once", do: [{ set: { flag: 0 } }] },
        },
      ],
    });
    const chainGame = await openGame({
      id: "chain-between",
      library: buildLibrary([chainWorld, chainPlugin]),
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "j1.step", because: "done" }]),
          "完成。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await chainGame.start()
    ).settled;
    await (
      await chainGame.play([{ text: "做" }])
    ).settled;
    expect(chainGame.view().values["harbor#flag"]).toBe(0);
    expect(chainGame.view().values["harbor#score"]).toBe(7);

    // 3. Auto reward refused after story, then succeeds before next turn -> next turn host sees ONLY success!
    const retryWorld = makeHarborWorld({
      coinStock: "mara: 2",
      extraItems: `
  - type: quest
    id: q
    name: 声望任务
    steps: [完成任务]
    reward: 玛拉给玩家 5 枚铜币
`,
      effects: [
        {
          item: "q",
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
      ],
    });
    const retryLib: Library = buildLibrary([retryWorld, quests]);
    const retryStore = memoryStore();
    const retryHost = scriptedModel(["你完成了任务。", "下回合。"]);
    const retryGame = await openGame({
      id: "refused-then-ok",
      library: retryLib,
      store: retryStore,
      models: {
        host: retryHost,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    await (
      await retryGame.start()
    ).settled;

    // Simulate Mara gaining coins and player claiming the reward via runEffect (by: "player") before turn 2!
    const snap = await retryStore.read("refused-then-ok");
    const st = foldLog(snap.entries);
    expect(
      st.pendingForHost.some(
        (e) => e.type === "trigger" && e.status === "refused",
      ),
    ).toBe(true);
    const d = new Draft(retryLib, st, 1);
    d.push({
      type: "give",
      by: { kind: "trigger", ref: "harbor#restock" },
      gives: [
        { thing: "harbor#coin", from: "none", to: "harbor#mara", count: 5 },
      ],
      why: "",
    });
    const qItem = d.library.items.get("harbor#q") as OtherItem;
    const claim = runEffect(qItem, "reward", d, { basis: { by: "player" } });
    expect(claim.ok).toBe(true);
    await retryStore.append(
      "refused-then-ok",
      snap.revision,
      d.events.map((event, i) => ({ seq: st.seq + i + 1, turn: 1, event })),
    );

    const retryGame2 = await openGame({
      id: "refused-then-ok",
      library: retryLib,
      store: retryStore,
      models: {
        host: retryHost,
        keeper: scriptedModel([keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await retryGame2.play([{ text: "继续" }])
    ).settled;
    const nextUser = retryHost.requests[1]!.messages.filter(
      (m) => m.role === "user",
    ).at(-1)!.text;
    expect(nextUser).toContain("# Must happen");
    expect(nextUser).toContain("声望任务");
    expect(nextUser).not.toContain("# Did not take effect");
  });

  it("checks effect failure codes in contract order with structured lacking data", async () => {
    const world = makeHarborWorld({
      coinStock: "mara: 2",
      extraItems: `
  - type: quest
    id: q1
    name: 测试
    steps: [第一步]
    reward: 条件满足时给 5 枚铜币
`,
      effects: [
        {
          item: "q1",
          field: "reward",
          sentence: "条件满足时给 5 枚铜币",
          after: "steps",
          confirmed: true,
          effect: {
            when: { flag: 1 },
            repeat: "once",
            do: [
              { give: { thing: "coin", from: "mara", to: "player", count: 5 } },
            ],
          },
        },
      ],
    });
    const lib = buildLibrary([
      world,
      loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML })),
    ]);
    const d = new Draft(lib, foldLog([]), 1);
    const item = d.library.items.get("harbor#q1") as OtherItem;

    // 1. unconfirmed (for an unknown/unconfirmed field)
    expect(checkEffect(item, "other", d)).toMatchObject({
      ok: false,
      code: "unconfirmed",
    });
    // 2. unfinished (step 1 not done)
    expect(checkEffect(item, "reward", d)).toMatchObject({
      ok: false,
      code: "unfinished",
    });
    // Mark step 1 done -> 3. condition (flag is 0 != 1)
    d.push({ type: "trigger", trigger: "harbor#q1.steps.1", status: "fired" });
    expect(checkEffect(item, "reward", d)).toMatchObject({
      ok: false,
      code: "condition",
    });
    // Satisfy condition -> 4. lacking (mara short 3 of harbor#coin)
    d.change({ kind: "host" }, { state: "flag", set: 1, why: "open" });
    expect(checkEffect(item, "reward", d)).toMatchObject({
      ok: false,
      code: "lacking",
      lacking: [{ who: "harbor#mara", thing: "harbor#coin", missing: 3 }],
    });
    // Run via player basis when failing -> writes nothing!
    const eventsBefore = d.events.length;
    const playerFail = runEffect(item, "reward", d, {
      basis: { by: "player" },
    });
    expect(playerFail.ok).toBe(false);
    expect(d.events.length).toBe(eventsBefore);

    // Give Mara enough coins -> succeeds, then 5. used!
    d.push({
      type: "give",
      by: { kind: "trigger", ref: "harbor#restock" },
      gives: [
        { thing: "harbor#coin", from: "none", to: "harbor#mara", count: 3 },
      ],
      why: "",
    });
    expect(
      runEffect(item, "reward", d, { basis: { by: "player" } }),
    ).toMatchObject({
      ok: true,
    });
    expect(checkEffect(item, "reward", d)).toMatchObject({
      ok: false,
      code: "used",
    });

    // 6. State-only effect fired after story surfaces item name & sentence in host `# Must happen` next turn,
    // and an effect with `end` neither spoils nor runs once the game already has an ending.
    const stateOnlyWorld = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: first-end, when: { turn: 1 }, do: [{ end: 先到的结局。 }] }
  - type: quest
    id: rep
    name: 名望
    steps: [帮助玛拉]
    reward: 声望增加 3
  - type: quest
    id: late-end
    name: 第二个结局
    steps: [吹响号角]
    reward: 到达第二个结局
`,
      effects: [
        {
          item: "rep",
          field: "reward",
          sentence: "声望增加 3",
          after: "steps",
          confirmed: true,
          effect: { repeat: "once", do: [{ add: { score: 3 } }] },
        },
        {
          item: "late-end",
          field: "reward",
          sentence: "到达第二个结局",
          after: "steps",
          confirmed: true,
          effect: { repeat: "once", do: [{ end: "后到的结局。" }] },
        },
      ],
    });
    const stLib = buildLibrary([
      stateOnlyWorld,
      loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML })),
    ]);
    const stHost = scriptedModel(["开场帮助了玛拉并吹响了号角。", "下回合。"]);
    const stGame = await openGame({
      id: "state-only-and-ended",
      library: stLib,
      store: memoryStore(),
      models: {
        host: stHost,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: scriptedDecisionModel([
          {
            answers: {
              e0: { kind: "boolean", probability: 0.99 },
              e1: { kind: "boolean", probability: 0.99 },
            },
          },
        ]),
      },
    });
    await (
      await stGame.start()
    ).settled;
    // Ending already existed from Turn 1 -> late-end was NOT held and did NOT override ending!
    expect(stGame.view().ending?.text).toBe("先到的结局。");
    expect(stGame.view().values["harbor#score"]).toBe(3);

    await (
      await stGame.play([{ text: "继续" }])
    ).settled;
    const t2User = stHost.requests[1]!.messages.filter(
      (m) => m.role === "user",
    ).at(-1)!.text;
    expect(t2User).toContain("# Must happen");
    expect(t2User).toContain("名望");
    expect(t2User).toContain("声望增加 3");
    // Already-ended `late-end` is skipped quietly, NOT reported as claimable later!
    expect(t2User).not.toContain("# Did not take effect");
    expect(t2User).not.toContain("# Settle first");
  });
});
