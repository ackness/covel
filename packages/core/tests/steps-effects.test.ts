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
  type LoadedPackage,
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
    const pkgsWith = [world, quests];
    const libWith = buildLibrary(pkgsWith);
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
      packages: pkgsWith,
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
    const pkgs = [world, quests];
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
      packages: pkgs,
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
      packages: pkgs,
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
    const pkgs = [world, quests];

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
      packages: pkgs,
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
      packages: pkgs,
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
    const pkgs = [world, quests];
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
      packages: pkgs,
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
    const questsWithButton = loadPackage(
      files({
        "package.yaml": `${QUEST_PLUGIN_YAML}  - type: view
    id: board
    list: quest
    show: [name, reward]
    button: { text: 领取, apply: reward }
`,
      }),
    );
    // Only a button can pay it later, so without one the host promises nothing.
    for (const [plugin, claim] of [
      [
        questsWithButton,
        "(can still be claimed later; do not grant it yourself)",
      ],
      [quests, "short 3 of 铜币 (harbor#coin) (do not grant it yourself)"],
    ] as const) {
      const poorPkgs = [poorWorld, plugin];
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
        packages: poorPkgs,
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
      expect(poorReply).toContain(claim);
    }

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
      packages: [unconfWorld, quests],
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
    const pkgsTwo = [manyWorld, quests, pluginB];
    const gameTwo = await openGame({
      id: "two-each",
      packages: pkgsTwo,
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
    expect(await gameTwo.agree(gameTwo.pending())).toEqual({ ok: true });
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
    const pkgsUninstalled = [manyWorld];
    const gameOff = await openGame({
      id: "two-each",
      packages: pkgsUninstalled,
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
      packages: pkgsTwo,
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

    // Plugin `each` trigger without `harbor` in `needs` cannot touch world items;
    // with `needs: [harbor]`, it CAN target public locked items (gated by consent in openGame).
    const greedyPluginNoNeed = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: greedy",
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
    const greedyLib = buildLibrary([okWorld, greedyPluginNoNeed]);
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
    const goodPkgs = [
      lockedEffWorld,
      loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML })),
    ];
    const goodLib = buildLibrary(goodPkgs);
    expect(goodLib.problems.filter((p) => p.level === "error")).toEqual([]);
    const g = await openGame({
      id: "world-locked-eff",
      packages: goodPkgs,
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
        "package.yaml": `${QUEST_PLUGIN_YAML}  - { type: runtime, id: watch, at: after, function: watch, read: [quest] }
`,
        "code/index.js": "",
      }),
    );

    const seenByPluginCode: string[] = [];
    const code = new Map<string, PackageCode>([
      [
        "quests",
        {
          watch(
            _input: unknown,
            ctx: import("../src/types.js").RuntimeContext,
          ) {
            for (const it of ctx.items("quest")) seenByPluginCode.push(it.ref);
            if (ctx.item("harbor#hidden-q"))
              seenByPluginCode.push("direct:harbor#hidden-q");
          },
        },
      ],
    ]);
    const pkgs = [world, quests];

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
      packages: pkgs,
      code,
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

  it("lists exactly the items of a type for plugin code, whatever else has the type's name", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: note, id: quest, name: 任务说明 }
  - { type: quest, id: short, name: 短名, steps: [玩家敲钟] }
  - { type: quests#quest, id: full, name: 全名, steps: [玩家点灯] }
  - { type: note, id: character, name: 人物说明 }
  - { type: profile, id: calm, name: 平静, mood: 平静 }
`,
    });
    const quests = loadPackage(
      files({
        "package.yaml": `${QUEST_PLUGIN_YAML}  - { type: type, id: profile, name: Character, fields: { mood: text } }
  - { type: runtime, id: scan, at: after, function: scan, read: [quest, character, profile] }
`,
        "code/index.js": "",
      }),
    );
    const seen: Record<string, string[]> = {};
    const game = await openGame({
      id: "type-name",
      packages: [world, quests],
      code: new Map<string, PackageCode>([
        [
          "quests",
          {
            scan(
              _input: unknown,
              ctx: import("../src/types.js").RuntimeContext,
            ) {
              for (const type of ["quest", "character", "quests#profile"])
                seen[type] = ctx
                  .items(type)
                  .map((i) => i.ref)
                  .sort();
            },
          },
        ],
      ]),

      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("开场")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;
    expect(seen).toEqual({
      quest: ["harbor#full", "harbor#short"],
      character: ["harbor#mara"],
      "quests#profile": ["harbor#calm"],
    });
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
      const pkgs = [
        world,
        loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML })),
      ];
      const store = memoryStore();
      const game = await openGame({
        id: `spoil-${kind}`,
        packages: pkgs,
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
    const pkgs = [world, quests, shop];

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
      packages: pkgs,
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
    expect(repliesA[0]).toMatch(/Refused:.*裂开的镜片.*buttons?/i);
    expect(repliesA[1]).toMatch(/Refused:.*买绳子/);
    expect(repliesA[2]).toMatch(/^Gave:/);
    expect(repliesA[3]).toMatch(/^Gave:/);
    // 2 (different count) + 5 (apart) = 7 badges; quest steps untouched!
    expect(thingsOf(gameA).badge).toBe(7);

    // B: Keeper tries recording 5 badges at 0/2 (skipped, NOT held), at 1/2 (skipped AND last step held!),
    // shop offer rope (skipped, NOT held), and different count (recorded!).
    const storeB = memoryStore();
    const keeperB = scriptedModel([
      // Unrelated transfers belong in separate record calls so the tip is not bundled with deferred rewards.
      {
        toolCalls: [
          {
            name: "record",
            input: {
              summary: "开场",
              gives: [
                {
                  thing: "badge",
                  from: "mara",
                  to: "player",
                  count: 5,
                  why: "reward",
                },
              ],
            },
          },
          {
            name: "record",
            input: {
              summary: "开场",
              gives: [
                {
                  thing: "rope",
                  from: "mara",
                  to: "player",
                  count: 1,
                  why: "shop",
                },
              ],
            },
          },
          {
            name: "record",
            input: {
              summary: "开场",
              gives: [
                {
                  thing: "badge",
                  from: "mara",
                  to: "player",
                  count: 2,
                  why: "tip",
                },
              ],
            },
          },
        ],
      },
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
      packages: pkgs,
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

    // C: Catch-up keeper on an older story (failed initial + ensureSettled retry so Turn 1 stays in unkeptTurns)
    // skips effect give WITHOUT marking `held`, even after Turn 2 advances lens to 1/2.
    const storeC = memoryStore();
    const gameC = await openGame({
      id: "catchup-no-double",
      packages: pkgs,
      store: storeC,
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "lens.steps.1", because: "saw crack" }]),
          "第二回合。",
        ]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1 initial");
          },
          () => {
            throw new Error("keeper down T1 retry");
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
    const entriesC = (await storeC.read("catchup-no-double")).entries;
    expect(
      entriesC.some(
        (e) =>
          e.turn === 2 &&
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.summary === "补记 T1",
      ),
    ).toBe(true);
    const stC = foldLog(entriesC);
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
      packages: pkgs,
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
    const shortPkgs = [shortBadgeWorld, quests];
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
      packages: shortPkgs,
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
      packages: [deedWorld, eachOwnGivePlugin],
      store: memoryStore(),
      models: {
        host: hostEachGive,
        keeper: scriptedModel([keep("开场")]),
        judge: silentJudge,
      },
    });
    expect(await gameEachGive.agree(gameEachGive.pending())).toEqual({
      ok: true,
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
      packages: [shopOnlyWorld, shop],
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
    const emptyPkgs = [plainWorld, quests];
    const emptyHost = scriptedModel(["开场。", "二。"]);
    const emptyGame = await openGame({
      id: "empty-each",
      packages: emptyPkgs,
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
      packages: [chainWorld, chainPlugin],
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "j1.step.1", because: "done" }]),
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
    const retryPkgs = [retryWorld, quests];
    const retryLib = buildLibrary(retryPkgs);
    const retryStore = memoryStore();
    const retryHost = scriptedModel(["你完成了任务。", "下回合。"]);
    const retryGame = await openGame({
      id: "refused-then-ok",
      packages: retryPkgs,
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
      packages: retryPkgs,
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
    const stPkgs = [
      stateOnlyWorld,
      loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML })),
    ];
    const stHost = scriptedModel(["开场帮助了玛拉并吹响了号角。", "下回合。"]);
    const stGame = await openGame({
      id: "state-only-and-ended",
      packages: stPkgs,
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

  it("settles an unsettled story with only the packages active in that turn, then enables new packages next turn", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: thing
    id: badge
    name: 徽章
    stock: { mara: 10 }
  - type: quest
    id: greet
    name: 打招呼
    steps: [向玛拉打招呼]
    reward: 玛拉给玩家 5 枚徽章
`,
      effects: [
        {
          item: "greet",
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
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));

    // Direction A: Turn 1 without quests plugin -> host gives 5 badges, keeper fails;
    // reopen WITH quests plugin -> Turn 1 recovery must NOT judge with quests plugin (still 5 badges),
    // and Turn 2 uses quests plugin normally.
    const storeA = memoryStore();
    const gameA1 = await openGame({
      id: "unsettled-add-plugin",
      packages: [world],
      store: storeA,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "badge", from: "mara", to: "player", count: 5 },
                  ],
                  why: "打招呼给的奖励",
                },
              },
            ],
          },
          "第一回合：你向玛拉打招呼。",
        ]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
        ]),
        judge: silentJudge,
      },
    });
    const sA1 = await (await gameA1.start()).settled;
    expect(sA1.ok).toBe(false);
    expect(thingsOf(gameA1).badge).toBe(5);

    const judgedStories: string[] = [];
    const judgeA2: DecisionModel = {
      async decide(req) {
        judgedStories.push(req.state.story_of_this_turn ?? "");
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
    const gameA2 = await openGame({
      id: "unsettled-add-plugin",
      packages: [world, quests],
      store: storeA,
      models: {
        host: scriptedModel([settleCall(), "第二回合：你再次向玛拉打招呼。"]),
        keeper: scriptedModel([keep("补记第一回合"), keep("第二回合")]),
        judge: judgeA2,
      },
    });
    await (
      await gameA2.play([{ text: "继续" }])
    ).settled;

    // Judge must only have seen Turn 2's story, never Turn 1's!
    expect(judgedStories).toEqual(["第二回合：你再次向玛拉打招呼。"]);
    const entriesA = (await storeA.read("unsettled-add-plugin")).entries;
    // Turn 1 has only the host's give and its own settled marker; reward fires on Turn 2!
    const t1Gives = entriesA.filter(
      (e) => e.turn === 1 && e.event.type === "give",
    );
    expect(t1Gives).toHaveLength(1);
    expect(
      entriesA.some((e) => e.turn === 1 && e.event.type === "settled"),
    ).toBe(true);
    expect(
      entriesA.some(
        (e) =>
          e.turn === 2 &&
          e.event.type === "trigger" &&
          e.event.trigger === "harbor#greet.reward" &&
          e.event.status === "fired",
      ),
    ).toBe(true);
    expect(thingsOf(gameA2).badge).toBe(10);

    // Direction B: Turn 1 WITH quests plugin -> keeper fails; reopen WITHOUT quests plugin ->
    // settles Turn 1 under turn 1 as summary-only with `kept.without: ["quests"]` and no duplicate problem notice.
    const storeB = memoryStore();
    const gameB1 = await openGame({
      id: "unsettled-remove-plugin",
      packages: [world, quests],
      store: storeB,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gameB1.start()
    ).settled;

    const gameB2 = await openGame({
      id: "unsettled-remove-plugin",
      packages: [world],
      store: storeB,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([keep("补记第一回合"), keep("第二回合")]),
        judge: silentJudge,
      },
    });
    const sB2 = await (await gameB2.play([{ text: "继续" }])).settled;
    expect(sB2.problems.some((p) => p.package === "quests")).toBe(false);
    const entriesB = (await storeB.read("unsettled-remove-plugin")).entries;
    expect(
      entriesB.some(
        (e) =>
          e.turn === 1 &&
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.without?.join(",") === "quests",
      ),
    ).toBe(true);
    expect(
      entriesB.some((e) => e.turn === 1 && e.event.type === "settled"),
    ).toBe(true);
  });

  it("blocks standalone host and keeper gives after an each trigger's own exchange is refused this turn", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: thing
    id: token
    name: 代币
    stock: { mara: 20, player: 10 }
  - type: thing
    id: pass
    name: 通行卡
    stock: { mara: 1 }
  - type: deal
    id: d1
    name: 换货
    steps: [提出交换]
`,
    });
    const broker = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: broker",
          "needs: [harbor]",
          "items:",
          "  - { type: type, id: deal, fields: { steps: [event] } }",
          "  - type: trigger",
          "    id: swap",
          "    each: deal",
          "    event: steps",
          "    do:",
          '      - { give: { thing: "harbor#token", from: "harbor#mara", to: player, count: 5 } }',
          '      - { give: { thing: "harbor#pass", from: player, to: "harbor#mara", count: 1 } }',
        ].join("\n"),
      }),
    );
    const pkgs = [world, broker];

    // Path A: host settles step -> each exchange refused (no pass); same-turn standalone give refused, apart succeeds.
    const hostA = scriptedModel([
      "开场。",
      settleCall([{ event: "d1.steps.1", because: "提出交换" }]),
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "token", from: "mara", to: "player", count: 5 }],
              why: "单边给",
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "token", from: "mara", to: "player", count: 5 }],
              why: "另一笔",
              apart: true,
            },
          },
        ],
      },
      "没有通行卡。",
    ]);
    const gameA = await openGame({
      id: "each-refused-host",
      packages: pkgs,
      store: memoryStore(),
      models: {
        host: hostA,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });
    expect(await gameA.agree(gameA.pending())).toEqual({ ok: true });
    await (
      await gameA.start()
    ).settled;
    await (
      await gameA.play([{ text: "换货" }])
    ).settled;
    expect(toolTexts(hostA.requests[3]!)[1]).toMatch(/Refused:.*broker#swap/);
    expect(toolTexts(hostA.requests[4]!)[2]).toMatch(/^Gave:/);
    expect(thingsOf(gameA).token).toBe(15);

    // Path B: judge settles step -> each refused; same-turn keeper give skipped (token stays 10);
    // next-turn standalone host give succeeds (token becomes 15).
    const storeB = memoryStore();
    const hostB = scriptedModel([
      "开场提出交换。",
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "token", from: "mara", to: "player", count: 5 }],
              why: "下回合单独给",
            },
          },
        ],
      },
      "下回合另给。",
    ]);
    const gameB = await openGame({
      id: "each-refused-keeper",
      packages: pkgs,
      store: storeB,
      models: {
        host: hostB,
        keeper: scriptedModel([
          keep("一", {
            gives: [
              {
                thing: "token",
                from: "mara",
                to: "player",
                count: 5,
                why: "补发",
              },
            ],
          }),
          keep("二"),
        ]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    expect(await gameB.agree(gameB.pending())).toEqual({ ok: true });
    await (
      await gameB.start()
    ).settled;
    expect(thingsOf(gameB).token).toBe(10);
    const entriesB1 = (await storeB.read("each-refused-keeper")).entries;
    expect(entriesB1.some((e) => e.event.type === "give")).toBe(false);
    expect(
      foldLog(entriesB1).triggers.get("harbor#d1.steps.1")?.firedEver,
    ).toBe(true);

    // Next turn: standalone give is allowed again because `each` was refused on Turn 1, not Turn 2.
    await (
      await gameB.play([{ text: "下回合" }])
    ).settled;
    expect(thingsOf(gameB).token).toBe(15);
  });

  it("keeps single-sentence step refs distinct from effect refs across plugin swaps", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: quest
    id: q
    name: 问候
    steps: [向玛拉问好]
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
    const eventOnReward = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: alt",
          "items:",
          "  - { type: type, id: quest, fields: { steps: list, reward: event } }",
        ].join("\n"),
      }),
    );
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));

    const pkgs1 = [world, eventOnReward];
    const lib1 = buildLibrary(pkgs1);
    expect(lib1.triggers.has("harbor#q.reward.1")).toBe(true);
    expect(lib1.triggers.has("harbor#q.reward")).toBe(false);

    const store = memoryStore();
    const g1 = await openGame({
      id: "swap-single-step",
      packages: pkgs1,
      store,
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "q.reward.1", because: "triggered alt event" }]),
          "触发旧插件事件。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await g1.start()
    ).settled;
    await (
      await g1.play([{ text: "触发" }])
    ).settled;
    expect(thingsOf(g1).coin).toBeUndefined();

    // Swap back to quests plugin (steps: [event], reward: effect) -> reward has NEVER fired and MUST grant 5 coins!
    const g2 = await openGame({
      id: "swap-single-step",
      packages: [world, quests],
      store,
      models: {
        host: scriptedModel([
          settleCall([{ event: "q.steps.1", because: "问好了" }]),
          "完成真正任务。",
        ]),
        keeper: scriptedModel([keep("三")]),
        judge: silentJudge,
      },
    });
    await (
      await g2.play([{ text: "问好" }])
    ).settled;
    expect(thingsOf(g2).coin).toBe(5);
  });

  it("ignores Object.prototype field names (constructor, toString, __proto__) when unconfirmed instead of crashing", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: quest
    id: proto-q
    name: 原型测试
    steps: [完成测试]
    constructor: 未确认的构造函数字段
    toString: 未确认的转字符串字段
    __proto__: 未确认的原型字段
    reward: 玛拉给玩家 5 枚铜币
`,
      effects: [
        {
          item: "proto-q",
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
    const protoPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: protop",
          "items:",
          "  - type: type",
          "    id: quest",
          "    fields:",
          "      steps: [event]",
          "      constructor: { kind: effect, optional: true }",
          "      toString: { kind: effect, optional: true }",
          "      __proto__: { kind: effect, optional: true }",
          "      reward: { kind: effect, optional: true }",
          "  - type: trigger",
          "    id: finish",
          "    each: quest",
          "    event: steps",
          "    do:",
          "      - { apply: constructor }",
          "      - { apply: toString }",
          "      - { apply: __proto__ }",
          "      - { apply: reward }",
        ].join("\n"),
      }),
    );
    const protoPkgs = [world, protoPlugin];

    // Host path
    const storeHost = memoryStore();
    const gHost = await openGame({
      id: "proto-host",
      packages: protoPkgs,
      store: storeHost,
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "proto-q.steps.1", because: "完成" }]),
          "完成。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await gHost.start()
    ).settled;
    const sHost = await (await gHost.play([{ text: "做" }])).settled;
    expect(sHost.ok).toBe(true);
    expect(thingsOf(gHost).coin).toBe(5);
    const hostEntries = (await storeHost.read("proto-host")).entries;
    for (const field of ["constructor", "toString", "__proto__"]) {
      expect(
        hostEntries.some(
          (e) =>
            e.event.type === "trigger" &&
            e.event.trigger === `harbor#proto-q.${field}` &&
            e.event.status === "refused",
        ),
        field,
      ).toBe(true);
    }

    // Judge path
    const gJudge = await openGame({
      id: "proto-judge",
      packages: protoPkgs,
      store: memoryStore(),
      models: {
        host: scriptedModel(["你完成了测试。"]),
        keeper: scriptedModel([keep("一")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    const sJudge = await (await gJudge.start()).settled;
    expect(sJudge.ok).toBe(true);
    expect(thingsOf(gJudge).coin).toBe(5);
  });

  it("keeper still checks effects and events after another actor gave a different count, and handles event + effect hits together", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: thing
    id: badge
    name: 徽章
    stock: { mara: 20 }
  - type: trigger
    id: side-gift
    event: 玛拉送出徽章
    do: [{ give: { thing: badge, from: mara, to: player, count: 5 } }]
  - type: quest
    id: lens
    name: 裂开的镜片
    steps: [看到裂痕, 告诉玛拉]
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
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));

    // A: Host gives 1-badge tip (apart: true); keeper reports 5-badge reward ->
    // balance stays 1, last step IS marked held, author notice emitted!
    const worldNoSide = makeHarborWorld({
      extraItems: `
  - type: thing
    id: badge
    name: 徽章
    stock: { mara: 20 }
  - type: quest
    id: lens
    name: 裂开的镜片
    steps: [看到裂痕, 告诉玛拉]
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
    const storeA = memoryStore();
    const gA = await openGame({
      id: "keeper-tip-then-reward",
      packages: [worldNoSide, quests],
      store: storeA,
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "lens.steps.1", because: "看到" }]),
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "badge", from: "mara", to: "player", count: 1 },
                  ],
                  why: "小费",
                  apart: true,
                },
              },
            ],
          },
          "玛拉给了小费，后来又给了 5 枚徽章。",
        ]),
        keeper: scriptedModel([
          keep("一"),
          keep("二", {
            gives: [
              {
                thing: "badge",
                from: "mara",
                to: "player",
                count: 5,
                why: "任务奖",
              },
            ],
          }),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gA.start()
    ).settled;
    const sA2 = await (await gA.play([{ text: "交谈" }])).settled;
    expect(thingsOf(gA).badge).toBe(1);
    expect(
      sA2.problems.some(
        (p) => p.level === "notice" && p.message.includes("harbor#lens.reward"),
      ),
    ).toBe(true);
    const stA = foldLog((await storeA.read("keeper-tip-then-reward")).entries);
    expect(stA.triggers.get("harbor#lens.steps.2")?.held?.turn).toBe(2);

    // B: Both an ordinary event AND a quest reward match keeper's 5-badge give -> BOTH are held and notice emitted!
    const storeB = memoryStore();
    const gB = await openGame({
      id: "keeper-event-and-effect",
      packages: [world, quests],
      store: storeB,
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([{ event: "lens.steps.1", because: "看到" }]),
          "玛拉递来 5 枚徽章。",
        ]),
        keeper: scriptedModel([
          keep("一"),
          keep("二", {
            gives: [
              {
                thing: "badge",
                from: "mara",
                to: "player",
                count: 5,
                why: "五枚徽章",
              },
            ],
          }),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gB.start()
    ).settled;
    const sB2 = await (await gB.play([{ text: "拿徽章" }])).settled;
    expect(thingsOf(gB).badge).toBeUndefined();
    expect(
      sB2.problems.some(
        (p) => p.level === "notice" && p.message.includes("harbor#lens.reward"),
      ),
    ).toBe(true);
    const stB = foldLog((await storeB.read("keeper-event-and-effect")).entries);
    expect(stB.triggers.get("harbor#side-gift")?.held?.turn).toBe(2);
    expect(stB.triggers.get("harbor#lens.steps.2")?.held?.turn).toBe(2);

    // C: Reward already gave 5 badges; keeper miscounts as 2 badges -> dismissed (balance stays 5).
    const gC = await openGame({
      id: "keeper-miscount-after-reward",
      packages: [worldNoSide, quests],
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "开场。",
          settleCall([
            { event: "lens.steps.1", because: "a" },
            { event: "lens.steps.2", because: "b" },
          ]),
          "任务完成了。",
        ]),
        keeper: scriptedModel([
          keep("一"),
          keep("二", {
            gives: [
              {
                thing: "badge",
                from: "mara",
                to: "player",
                count: 2,
                why: "数错了",
              },
            ],
          }),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gC.start()
    ).settled;
    await (
      await gC.play([{ text: "完成" }])
    ).settled;
    expect(thingsOf(gC).badge).toBe(5);
  });

  it("lets host confirm unlocked follow-up steps from an earlier turn under held without leaking same-turn order to the next judge", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: quest
    id: chain
    name: 四步链
    steps: [步骤A, 步骤B, 步骤C, 步骤D]
`,
    });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const pkgs = [world, quests];

    // Subcase 1 (DecisionModel): Turn 1 fires A and holds B (budget=5).
    // Turn 2 confirms B via held, gets hint telling host to report C under "held", then confirms C under "held".
    // Turn 2 story has D only -> DecisionModel question for D must NOT require "AFTER 步骤C"!
    const decReqs: DecisionRequest[] = [];
    const decJudge: DecisionModel = {
      async decide(req) {
        decReqs.push(req);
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
    const hostDec = scriptedModel([
      "第一回合：完成了 A、B、C。",
      settleCall([], [{ event: "chain.steps.2", happened: true }]),
      settleCall([], [{ event: "chain.steps.3", happened: true }]),
      "第二回合：只发生了 D。",
    ]);
    const storeDec = memoryStore();
    const gDec = await openGame({
      id: "held-followup-dec",
      packages: pkgs,
      store: storeDec,
      limits: { settleCalls: 5 },
      models: {
        host: hostDec,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: decJudge,
      },
    });
    await (
      await gDec.start()
    ).settled;
    await (
      await gDec.play([{ text: "做 D" }])
    ).settled;

    const hintReply = toolTexts(hostDec.requests[2]!)[0]!;
    expect(hintReply).toContain('under "held"');
    expect(hintReply).toContain("harbor#chain.steps.3");
    const t2JudgeReq = decReqs.at(-1)!;
    expect(t2JudgeReq.questions.e0!.text).toContain("步骤D");
    expect(t2JudgeReq.questions.e0!.text).not.toContain("AFTER");
    expect(t2JudgeReq.questions.e0!.text).not.toContain("步骤C");
    const decEntries = (await storeDec.read("held-followup-dec")).entries;
    expect(
      decEntries.some(
        (e) =>
          e.turn === 2 &&
          e.event.type === "trigger" &&
          e.event.trigger === "harbor#chain.steps.3" &&
          e.event.status === "fired" &&
          e.event.basis?.by === "host" &&
          e.event.basis.turn === 1,
      ),
    ).toBe(true);
    expect(
      foldLog(decEntries).triggers.get("harbor#chain.steps.4")?.firedEver,
    ).toBe(true);

    // Subcase 2 (LLM judge): Same-call confirmation of B and C under `held`, plus denying D under `held`
    // keeps D open for Turn 2's LLM judge without `AFTER "步骤C"`.
    const llmJudge = scriptedModel([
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
            input: { verdicts: [{ event: 1, answer: "yes", paragraph: 1 }] },
          },
        ],
      },
    ]);
    const gLlm = await openGame({
      id: "held-followup-llm",
      packages: pkgs,
      store: memoryStore(),
      limits: { settleCalls: 5 },
      models: {
        host: scriptedModel([
          "第一回合：完成了 A、B、C。",
          settleCall(
            [],
            [
              { event: "chain.steps.2", happened: true },
              { event: "chain.steps.3", happened: true },
              { event: "chain.steps.4", happened: false },
            ],
          ),
          "第二回合：完成了 D。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: llmJudge,
      },
    });
    await (
      await gLlm.start()
    ).settled;
    await (
      await gLlm.play([{ text: "做 D" }])
    ).settled;
    expect(llmJudge.requests).toHaveLength(2);
    const llmT2User = llmJudge.requests[1]!.messages.find(
      (m) => m.role === "user",
    )!.text;
    expect(llmT2User).toContain("1. 步骤D");
    expect(llmT2User).not.toContain("AFTER");
    expect(llmT2User).not.toContain("步骤C");

    // Subcase 3 (both judges): When host reports C under `events` (meaning it happened in Turn 2!),
    // Turn 2's judge MUST require D to happen AFTER "步骤C".
    const decReqs3: DecisionRequest[] = [];
    const gEventsDec = await openGame({
      id: "events-followup-dec",
      packages: pkgs,
      store: memoryStore(),
      limits: { settleCalls: 5 },
      models: {
        host: scriptedModel([
          "第一回合：完成了 A、B。",
          settleCall(
            [{ event: "chain.steps.3", because: "本回合刚做了 C" }],
            [{ event: "chain.steps.2", happened: true }],
          ),
          "第二回合：做了 C 然后做了 D。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: {
          async decide(req) {
            decReqs3.push(req);
            return {
              answers: Object.fromEntries(
                Object.keys(req.questions).map((k) => [
                  k,
                  { kind: "boolean" as const, probability: 0.99 },
                ]),
              ),
            };
          },
        },
      },
    });
    await (
      await gEventsDec.start()
    ).settled;
    await (
      await gEventsDec.play([{ text: "做 C 和 D" }])
    ).settled;
    expect(decReqs3.at(-1)!.questions.e0!.text).toContain('AFTER "步骤C"');

    const llmJudge3 = scriptedModel([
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
            input: { verdicts: [{ event: 1, answer: "yes", paragraph: 1 }] },
          },
        ],
      },
    ]);
    const gEventsLlm = await openGame({
      id: "events-followup-llm",
      packages: pkgs,
      store: memoryStore(),
      limits: { settleCalls: 5 },
      models: {
        host: scriptedModel([
          "第一回合：完成了 A、B。",
          settleCall(
            [{ event: "chain.steps.3", because: "本回合刚做了 C" }],
            [{ event: "chain.steps.2", happened: true }],
          ),
          "第二回合：做了 C 然后做了 D。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: llmJudge3,
      },
    });
    await (
      await gEventsLlm.start()
    ).settled;
    await (
      await gEventsLlm.play([{ text: "做 C 和 D" }])
    ).settled;
    const llmT2User3 = llmJudge3.requests[1]!.messages.find(
      (m) => m.role === "user",
    )!.text;
    expect(llmT2User3).toContain('AFTER "步骤C"');
  });

  it("includes same-story sequence wording in host # Settle first when judge stops on budget", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: quest
    id: knock
    name: 敲两次门
    steps: [敲门, 敲门]
`,
    });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const host = scriptedModel([
      "你轻轻敲了一下门。",
      settleCall([], [{ event: "knock.steps.2", happened: false }]),
      "没有再敲。",
    ]);
    const g = await openGame({
      id: "held-same-turn-order",
      packages: [world, quests],
      store: memoryStore(),
      limits: { settleCalls: 5 },
      models: {
        host,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
          { answers: { e0: { kind: "boolean", probability: 0.05 } } },
        ]),
      },
    });
    await (
      await g.start()
    ).settled;
    await (
      await g.play([{ text: "等待" }])
    ).settled;
    const turn2User = host.requests[1]!.messages.filter(
      (m) => m.role === "user",
    ).at(-1)!.text;
    expect(turn2User).toContain("# Settle first");
    expect(turn2User).toContain("harbor#knock.steps.2");
    expect(turn2User).toContain('AFTER "敲门"');
    expect(turn2User).toContain("separate event");
  });

  it("does not defer a public quest completion when an each trigger with end is already doomed by an existing ending", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: first-end, when: { turn: 1 }, do: [{ end: 先到的结局。 }] }
  - type: quest
    id: after-end
    name: 终局后的任务
    steps: [拉响警报]
    reward: 玛拉交出密信
`,
      effects: [
        {
          item: "after-end",
          field: "reward",
          sentence: "玛拉交出密信",
          after: "steps",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              {
                give: { thing: "relic", from: "mara", to: "player", count: 1 },
              },
            ],
          },
        },
      ],
    });
    const doomedPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: doomed",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          "  - type: trigger",
          "    id: finish",
          "    each: quest",
          "    event: steps",
          '    do: [{ end: "第二个结局。" }, { apply: reward }]',
        ].join("\n"),
      }),
    );

    const store1 = memoryStore();
    const g1 = await openGame({
      id: "doomed-each-end",
      packages: [world, doomedPlugin],
      store: store1,
      models: {
        host: scriptedModel(["警报拉响了。"]),
        keeper: scriptedModel([keep("一")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    await (
      await g1.start()
    ).settled;
    const entries1 = (await store1.read("doomed-each-end")).entries;
    const st1 = foldLog(entries1);
    // Step finished immediately (NOT held!), doomed each refused, ending unchanged, secret relic not given.
    expect(st1.triggers.get("harbor#after-end.steps.1")?.held).toBeUndefined();
    expect(st1.triggers.get("harbor#after-end.steps.1")?.firedEver).toBe(true);
    expect(
      entries1.some(
        (e) =>
          e.event.type === "trigger" &&
          e.event.trigger === "doomed#finish[harbor#after-end]" &&
          e.event.status === "refused",
      ),
    ).toBe(true);
    expect(g1.view().ending?.text).toBe("先到的结局。");
    expect(thingsOf(g1).relic).toBeUndefined();

    // Independent second plugin WITHOUT `end` applying the spoiling secret-relic reward MUST still hold the step!
    const independentPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: other",
          "needs: [doomed]",
          "items:",
          "  - type: trigger",
          "    id: also",
          "    each: quest",
          "    event: steps",
          "    do: [{ apply: reward }]",
        ].join("\n"),
      }),
    );
    const store2 = memoryStore();
    const g2 = await openGame({
      id: "doomed-plus-spoiling",
      packages: [world, doomedPlugin, independentPlugin],
      store: store2,
      models: {
        host: scriptedModel(["警报拉响了。"]),
        keeper: scriptedModel([keep("一")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    expect(await g2.agree(g2.pending())).toEqual({ ok: true });
    await (
      await g2.start()
    ).settled;
    const st2 = foldLog((await store2.read("doomed-plus-spoiling")).entries);
    expect(st2.triggers.get("harbor#after-end.steps.1")?.held?.turn).toBe(1);
  });

  it("preserves up to 300-char effect sentences for host and keeps dollar signs literal in notice {name}", async () => {
    const prefix = "在雾港最南端的旧灯塔地下室里整理账本并核对航运记录".repeat(
      9,
    ); // > 210 chars
    const longSentenceA = `${prefix}：获得稀有徽章`;
    const longSentenceB = `${prefix}：声望加三`;
    expect(longSentenceA.length).toBeGreaterThan(220);
    expect(longSentenceA.length).toBeLessThanOrEqual(300);

    const world = makeHarborWorld({
      coinStock: "mara: 2",
      extraItems: `
  - type: quest
    id: dollar-q
    name: "A$$B $&"
    steps: [整理完账本]
    reward: "${longSentenceA}"
  - type: quest
    id: long-ok
    name: 长句任务
    steps: [核对完记录]
    reward: "${longSentenceB}"
`,
      effects: [
        {
          item: "dollar-q",
          field: "reward",
          sentence: longSentenceA,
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
          item: "long-ok",
          field: "reward",
          sentence: longSentenceB,
          after: "steps",
          confirmed: true,
          effect: { repeat: "once", do: [{ add: { score: 3 } }] },
        },
      ],
    });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const host = scriptedModel(["开场完成了两个任务。", "下回合。"]);
    const g = await openGame({
      id: "long-sentence-and-dollar",
      packages: [world, quests],
      store: memoryStore(),
      models: {
        host,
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
      await g.start()
    ).settled;
    expect(g.view().notices.map((n) => n.text)).toContain("完成「A$$B $&」");

    await (
      await g.play([{ text: "继续" }])
    ).settled;
    const t2User = host.requests[1]!.messages.filter(
      (m) => m.role === "user",
    ).at(-1)!.text;
    // Both 230+ char sentences appear in full (not truncated at 160 or 200 chars)!
    expect(t2User).toContain("获得稀有徽章");
    expect(t2User).toContain("声望加三");
  });

  it("rebuilds the earlier turn's library when a later-installed plugin causes a type-name collision", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: thing
    id: badge
    name: 徽章
    stock: { mara: 10 }
  - type: quest
    id: greet
    name: 打招呼
    steps: [向玛拉打招呼]
    reward: 玛拉给玩家 5 枚徽章
`,
      effects: [
        {
          item: "greet",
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
    const p2 = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: p2",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          "  - type: trigger",
          "    id: finish",
          "    each: quest",
          "    event: steps",
          "    do: [{ apply: reward }]",
        ].join("\n"),
      }),
    );
    const p1 = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: p1",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        ].join("\n"),
      }),
    );

    // Control: judge questions when built directly with [world, p2].
    const controlQuestions: DecisionRequest["questions"][] = [];
    const controlGame = await openGame({
      id: "collision-control",
      packages: [world, p2],
      store: memoryStore(),
      models: {
        host: scriptedModel(["第一回合：你向玛拉打招呼。"]),
        keeper: scriptedModel([keep("一")]),
        judge: {
          async decide(req) {
            controlQuestions.push(req.questions);
            return {
              answers: Object.fromEntries(
                Object.keys(req.questions).map((k) => [
                  k,
                  { kind: "boolean" as const, probability: 0.99 },
                ]),
              ),
            };
          },
        },
      },
    });
    await (
      await controlGame.start()
    ).settled;
    expect(thingsOf(controlGame).badge).toBe(5);
    expect(controlQuestions).toHaveLength(1);

    // Actual: Turn 1 ran with [world, p2] and keeper threw; reopen with [world, p1, p2] (ambiguous `quest`).
    const store = memoryStore();
    const g1 = await openGame({
      id: "collision-reopen",
      packages: [world, p2],
      store,
      models: {
        host: scriptedModel(["第一回合：你向玛拉打招呼。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
        ]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    await (
      await g1.start()
    ).settled;
    expect(thingsOf(g1).badge).toBeUndefined();

    const reopenedPkgs = [world, p1, p2];
    const reopenedLib = buildLibrary(reopenedPkgs);
    // In the full reopened library, bare `quest` is ambiguous so `definedBy` is gone.
    expect(
      (reopenedLib.items.get("harbor#greet") as OtherItem).definedBy,
    ).toBeUndefined();

    const reopenedJudgeReqs: DecisionRequest[] = [];
    const g2 = await openGame({
      id: "collision-reopen",
      packages: reopenedPkgs,
      store,
      models: {
        host: scriptedModel(["第二回合：你在码头散步。"]),
        keeper: scriptedModel([keep("补记一"), keep("二")]),
        judge: {
          async decide(req) {
            reopenedJudgeReqs.push(req);
            return {
              answers: Object.fromEntries(
                Object.keys(req.questions).map((k) => [
                  k,
                  { kind: "boolean" as const, probability: 0.99 },
                ]),
              ),
            };
          },
        },
      },
    });
    await (
      await g2.play([{ text: "散步" }])
    ).settled;

    // Turn 1 recovery rebuilt [world, p2]: judge received the exact same question as control,
    // paid 5 badges under Turn 1, and Turn 2 saw no quest triggers due to ambiguity!
    expect(reopenedJudgeReqs).toHaveLength(1);
    expect(reopenedJudgeReqs[0]!.state.story_of_this_turn).toBe(
      "第一回合：你向玛拉打招呼。",
    );
    expect(reopenedJudgeReqs[0]!.questions).toEqual(controlQuestions[0]);
    expect(thingsOf(g2).badge).toBe(5);
    const entries = (await store.read("collision-reopen")).entries;
    expect(
      entries.some(
        (e) =>
          e.turn === 1 &&
          e.event.type === "trigger" &&
          e.event.trigger === "harbor#greet.reward" &&
          e.event.status === "fired",
      ),
    ).toBe(true);
  });

  it("uses each older story's own active packages when catching up an unkept turn after a failed retry", async () => {
    const world = makeHarborWorld();
    const scorePlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: scorer",
          "items:",
          "  - { type: state, id: pscore, name: 插件分, value: 0, rule: 每次打招呼加 5 }",
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    const g1 = await openGame({
      id: "catchup-old-packages",
      packages: [world],
      store,
      models: {
        host: scriptedModel(["第一回合：你向玛拉热情打招呼。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1 initial");
          },
        ]),
        judge: silentJudge,
      },
    });
    await (
      await g1.start()
    ).settled;

    // Reopen WITH scorer plugin. First retry (ensureSettled) fails again so Turn 1 stays in unkeptTurns;
    // Turn 2 catch-up keeper runs on Turn 1's story and must NOT see or mutate `scorer#pscore`,
    // while Turn 2's own keeper CAN record `scorer#pscore`.
    const keeper2 = scriptedModel([
      () => {
        throw new Error("keeper down T1 retry");
      },
      keep("补记第一回合", {
        changes: [{ state: "scorer#pscore", add: 5, why: "第一回合打招呼" }],
      }),
      keep("第二回合", {
        changes: [{ state: "scorer#pscore", add: 3, why: "第二回合记分" }],
      }),
    ]);
    const g2 = await openGame({
      id: "catchup-old-packages",
      packages: [world, scorePlugin],
      store,
      models: {
        host: scriptedModel(["第二回合：你在码头看海。"]),
        keeper: keeper2,
        judge: silentJudge,
      },
    });
    await (
      await g2.play([{ text: "看海" }])
    ).settled;

    // keeper2.requests[1] is Turn 1 catch-up during Turn 2 settle; prompt must NOT expose `scorer#pscore`.
    const catchUpPrompt = JSON.stringify(keeper2.requests[1]!.messages);
    expect(catchUpPrompt).not.toContain("scorer#pscore");
    expect(catchUpPrompt).not.toContain("插件分");
    // Turn 2's own keeper prompt DOES expose `scorer#pscore`.
    const turn2Prompt = JSON.stringify(keeper2.requests[2]!.messages);
    expect(turn2Prompt).toContain("scorer#pscore");
    // Only Turn 2's +3 took effect (Turn 1 catch-up attempt to add 5 was rejected).
    expect(g2.view().values["scorer#pscore"]).toBe(3);
    const entries = (await store.read("catchup-old-packages")).entries;
    expect(
      entries.some(
        (e) =>
          e.turn === 2 &&
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.summary === "补记第一回合",
      ),
    ).toBe(true);
  });

  it("remembers denied earlier-turn follow-up steps within the host turn and rejects already-fired steps before checking happened", async () => {
    const world = makeHarborWorld({
      coinStock: "mara: 20, player: 10",
      extraItems: `
  - type: quest
    id: chain
    name: 三步链
    steps: [步骤A, 步骤B, 步骤C]
    reward: 玛拉给玩家 5 枚铜币
`,
      effects: [
        {
          item: "chain",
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
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const pkgs = [world, quests];

    const alwaysYes: DecisionModel = {
      async decide(req) {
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

    // Order 1: confirm B and deny C in the same call -> no unlock hint for C;
    // later trying held(C, true) in the same turn is refused as not held, no reward paid.
    const store1 = memoryStore();
    const host1 = scriptedModel([
      "第一回合：完成了 A 和 B。",
      settleCall(
        [],
        [
          { event: "chain.steps.2", happened: true },
          { event: "chain.steps.3", happened: false },
        ],
      ),
      settleCall([], [{ event: "chain.steps.3", happened: true }]),
      "第二回合：没有完成 C。",
    ]);
    const g1 = await openGame({
      id: "deny-then-confirm-held",
      packages: pkgs,
      store: store1,
      limits: { settleCalls: 5 },
      models: {
        host: host1,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
          { answers: { e0: { kind: "boolean", probability: 0.05 } } },
        ]),
      },
    });
    await (
      await g1.start()
    ).settled;
    await (
      await g1.play([{ text: "休息" }])
    ).settled;

    const reply1a = toolTexts(host1.requests[2]!)[0]!;
    expect(reply1a).toContain("did not happen in turn 1");
    expect(reply1a).not.toContain("is now unlocked");
    const reply1b = toolTexts(host1.requests[3]!)[1]!;
    expect(reply1b).toContain(
      "Refused held harbor#chain.steps.3: this event is not held.",
    );
    expect(thingsOf(g1).coin).toBe(10);
    expect(g1.view().notices).toEqual([]);
    const entries1 = (await store1.read("deny-then-confirm-held")).entries;
    expect(
      entries1.some(
        (e) =>
          e.event.type === "trigger" &&
          e.event.trigger === "harbor#chain.steps.3" &&
          e.event.status === "fired",
      ),
    ).toBe(false);

    // Order 2: confirm B and C first -> reward pays once; later held(C, false) is refused as not held.
    const store2 = memoryStore();
    const host2 = scriptedModel([
      "第一回合：完成了 A、B、C。",
      settleCall(
        [],
        [
          { event: "chain.steps.2", happened: true },
          { event: "chain.steps.3", happened: true },
        ],
      ),
      settleCall([], [{ event: "chain.steps.3", happened: false }]),
      "第二回合：已经领奖。",
    ]);
    const g2 = await openGame({
      id: "confirm-then-deny-held",
      packages: pkgs,
      store: store2,
      limits: { settleCalls: 5 },
      models: {
        host: host2,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: alwaysYes,
      },
    });
    await (
      await g2.start()
    ).settled;
    await (
      await g2.play([{ text: "继续" }])
    ).settled;

    const reply2b = toolTexts(host2.requests[3]!)[1]!;
    expect(reply2b).toContain(
      "Refused held harbor#chain.steps.3: this event is not held.",
    );
    expect(reply2b).not.toContain("stays open");
    expect(thingsOf(g2).coin).toBe(15);
    expect(g2.view().notices).toEqual([{ turn: 2, text: "完成「三步链」" }]);

    // Order 3: deny C under held (did not happen in turn 1), then report C under `events` in turn 2 -> succeeds!
    const store3 = memoryStore();
    const host3 = scriptedModel([
      "第一回合：完成了 A 和 B。",
      settleCall(
        [],
        [
          { event: "chain.steps.2", happened: true },
          { event: "chain.steps.3", happened: false },
        ],
      ),
      settleCall([{ event: "chain.steps.3", because: "本回合刚完成 C" }]),
      "第二回合：完成了 C。",
    ]);
    const g3 = await openGame({
      id: "deny-held-then-events",
      packages: pkgs,
      store: store3,
      limits: { settleCalls: 5 },
      models: {
        host: host3,
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: alwaysYes,
      },
    });
    await (
      await g3.start()
    ).settled;
    await (
      await g3.play([{ text: "完成 C" }])
    ).settled;

    expect(thingsOf(g3).coin).toBe(15);
    const entries3 = (await store3.read("deny-held-then-events")).entries;
    expect(
      entries3.some(
        (e) =>
          e.turn === 2 &&
          e.event.type === "trigger" &&
          e.event.trigger === "harbor#chain.steps.3" &&
          e.event.status === "fired" &&
          e.event.basis?.by === "host" &&
          e.event.basis.turn === undefined,
      ),
    ).toBe(true);
  });

  it("preserves recovery problems when the next host turn throws, delivering them on the next successful play only once", async () => {
    const world = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [LENS_EFFECT],
    });
    const lore = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: lore",
          "items:",
          "  - { type: note, id: intro, name: 港口风物, text: 雾港历史悠久。 }",
        ].join("\n"),
      }),
    );
    const store = memoryStore();

    const g1 = await openGame({
      id: "recovery-problems-survive-host-error",
      packages: [world, lore],
      store,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
        ]),
        judge: silentJudge,
      },
    });
    await (
      await g1.start()
    ).settled;

    // Reopen without pure-material `lore`. First play settles Turn 1 (producing missing-material notice), then host throws;
    // second play succeeds and delivers the notice; third play no longer includes it.
    const g2 = await openGame({
      id: "recovery-problems-survive-host-error",
      packages: [world],
      store,
      models: {
        host: scriptedModel([
          () => {
            throw new Error("host crashed");
          },
          "第二回合成功。",
          "第三回合成功。",
        ]),
        keeper: scriptedModel([keep("补记一"), keep("二"), keep("三")]),
        judge: silentJudge,
      },
    });

    await expect(g2.play([{ text: "首次尝试" }])).rejects.toThrow(
      "host crashed",
    );

    const s2 = await (await g2.play([{ text: "再次尝试" }])).settled;
    expect(
      s2.problems.some(
        (p) =>
          p.level === "notice" &&
          p.package === "lore" &&
          p.message.includes("lore"),
      ),
    ).toBe(true);

    const s3 = await (await g2.play([{ text: "第三回合" }])).settled;
    expect(
      s3.problems.some((p) => p.level === "notice" && p.package === "lore"),
    ).toBe(false);
  });

  it.each([
    ["drops recovery problems of a turn that undo takes back", 0, false],
    ["keeps recovery problems of a turn that undo leaves", 1, true],
  ])("%s", async (_title, toTurn, kept) => {
    const world = makeHarborWorld({
      extraItems: LENS_QUEST_ITEM,
      effects: [LENS_EFFECT],
    });
    const lore = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: lore",
          "items:",
          "  - { type: note, id: intro, name: 港口风物, text: 雾港历史悠久。 }",
        ].join("\n"),
      }),
    );
    const store = memoryStore();
    const down = () => {
      throw new Error("down");
    };
    const open = (
      packages: LoadedPackage[],
      host: Parameters<typeof scriptedModel>[0],
      keeper: Parameters<typeof scriptedModel>[0],
    ) =>
      openGame({
        id: "recovery-problems-and-undo",
        packages: packages,
        store,
        models: {
          host: scriptedModel(host),
          keeper: scriptedModel(keeper),
          judge: silentJudge,
        },
      });
    const g1 = await open([world, lore], ["开场。"], [down]);
    await (
      await g1.start()
    ).settled;

    const g2 = await open(
      [world],
      [down, "接下来。"],
      [keep("补记一"), keep("接下来")],
    );
    await expect(g2.play([{ text: "走" }])).rejects.toThrow("down");
    await g2.undo(toTurn);
    const next = await (toTurn === 0 ? g2.start() : g2.play([{ text: "走" }]));
    const { problems } = await next.settled;
    expect(problems.some((p) => p.package === "lore")).toBe(kept);
  });

  it("summarizes an unsettled turn without judging rules or recording changes when a rule package is missing (give, state, ambiguous type)", async () => {
    // Subcase 1: Extension defines a 3-coin-for-1-rope exchange; uninstalled after Turn 1 keeper failure.
    // Reopened recovery must be summary-only so keeper cannot hand over a free rope!
    const world1 = makeHarborWorld({
      extraItems: `
  - { type: thing, id: token, name: 代币, stock: { mara: 10, player: 10 } }
  - { type: state, id: has-ticket, name: 已购票, value: false }
`,
    });
    const tradeExt = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: trade-ext",
          "needs: [harbor]",
          "items:",
          "  - type: trigger",
          "    id: buy-rope",
          "    event: 玩家向玛拉买绳子",
          "    do:",
          '      - { give: { thing: "harbor#token", from: player, to: "harbor#mara", count: 3 } }',
          '      - { give: { thing: "harbor#rope", from: "harbor#mara", to: player, count: 1 } }',
        ].join("\n"),
      }),
    );

    const pkgs1a = [world1, tradeExt];
    const lib1a = buildLibrary(pkgs1a);
    expect(lib1a.problems.filter((p) => p.level === "error")).toEqual([]);
    const store1 = memoryStore();
    const g1a = await openGame({
      id: "missing-rule-give",
      packages: pkgs1a,
      store: store1,
      models: {
        host: scriptedModel(["你付了 3 枚铜币向玛拉买了一捆绳子。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
        ]),
        judge: silentJudge,
      },
    });
    expect(await g1a.agree(g1a.pending())).toEqual({ ok: true });
    await (
      await g1a.start()
    ).settled;

    const keeper1b = scriptedModel([
      // Recovery keeper tries sneaking in a free rope alongside summary -> must be refused!
      keep("第一回合买了绳子", {
        gives: [
          {
            thing: "rope",
            from: "mara",
            to: "player",
            count: 1,
            why: "玛拉交绳",
          },
        ],
      }),
      keep("第二回合"),
    ]);
    let judge1bCalls = 0;
    const g1b = await openGame({
      id: "missing-rule-give",
      packages: [world1],
      store: store1,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: keeper1b,
        judge: {
          async decide(req) {
            judge1bCalls++;
            return {
              answers: Object.fromEntries(
                Object.keys(req.questions).map((k) => [
                  k,
                  { kind: "boolean" as const, probability: 0.99 },
                ]),
              ),
            };
          },
        },
      },
    });
    const s1b = await (await g1b.play([{ text: "继续" }])).settled;
    // Summary-only tool has ONLY `summary`; prompt omits states/holdings!
    const recTool1 = keeper1b.requests[0]!.tools.find(
      (t) => t.name === "record",
    )!;
    expect(
      Object.keys(
        (recTool1.input as { properties: Record<string, unknown> }).properties,
      ),
    ).toEqual(["summary"]);
    expect(JSON.stringify(keeper1b.requests[0]!.messages)).not.toContain(
      "# Who has what",
    );
    expect(judge1bCalls).toBe(0);
    expect(thingsOf(g1b)).toEqual({ token: 10 });
    expect(s1b.problems.some((p) => p.message.includes("trade-ext"))).toBe(
      false,
    );
    const kept1 = (await store1.read("missing-rule-give")).entries.find(
      (e) => e.event.type === "kept" && e.event.turn === 1,
    );
    expect(kept1?.event).toMatchObject({
      type: "kept",
      turn: 1,
      without: ["trade-ext"],
    });

    // Subcase 2: Extension sets public state `has-ticket: true` while deducting 3 tokens;
    // uninstalled after Turn 1 keeper failure -> keeper forcing `has-ticket: true` is refused!
    const gateExt = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: gate-ext",
          "needs: [harbor]",
          "items:",
          "  - type: trigger",
          "    id: buy-ticket",
          "    event: 玩家购买船票",
          "    do:",
          '      - { give: { thing: "harbor#token", from: player, to: "harbor#mara", count: 3 } }',
          '      - { set: { "harbor#has-ticket": true } }',
        ].join("\n"),
      }),
    );
    const pkgs2a = [world1, gateExt];
    const lib2a = buildLibrary(pkgs2a);
    expect(lib2a.problems.filter((p) => p.level === "error")).toEqual([]);
    const store2 = memoryStore();
    const g2a = await openGame({
      id: "missing-rule-state",
      packages: pkgs2a,
      store: store2,
      models: {
        host: scriptedModel(["你买了一张船票。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
        ]),
        judge: silentJudge,
      },
    });
    expect(await g2a.agree(g2a.pending())).toEqual({ ok: true });
    await (
      await g2a.start()
    ).settled;

    const g2b = await openGame({
      id: "missing-rule-state",
      packages: [world1],
      store: store2,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([
          keep("买票", {
            changes: [{ state: "has-ticket", set: true, why: "已购票" }],
          }),
          keep("二"),
        ]),
        judge: silentJudge,
      },
    });
    const s2b = await (await g2b.play([{ text: "继续" }])).settled;
    expect(g2b.view().values["harbor#has-ticket"]).toBe(false);
    expect(thingsOf(g2b)).toEqual({ token: 10 });
    expect(s2b.problems.some((p) => p.message.includes("gate-ext"))).toBe(
      false,
    );
    const kept2 = (await store2.read("missing-rule-state")).entries.find(
      (e) => e.event.type === "kept" && e.event.turn === 1,
    );
    expect(kept2?.event).toMatchObject({
      type: "kept",
      turn: 1,
      without: ["gate-ext"],
    });

    // Subcase 3: Two plugins both defined `quest` on Turn 1 (so quest was unbound);
    // uninstall one (`p1`) -> Turn 1 is summary-only and MUST NOT retroactively grant the reward!
    const questWorld = makeHarborWorld({
      extraItems: `
  - type: thing
    id: badge
    name: 徽章
    stock: { mara: 10 }
  - type: quest
    id: greet
    name: 打招呼
    steps: [向玛拉打招呼]
    reward: 玛拉给玩家 5 枚徽章
`,
      effects: [
        {
          item: "greet",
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
    const p1 = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: p1",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        ].join("\n"),
      }),
    );
    const p2 = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: p2",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
          "  - type: trigger",
          "    id: finish",
          "    each: quest",
          "    event: steps",
          "    do: [{ apply: reward }]",
        ].join("\n"),
      }),
    );
    const store3 = memoryStore();
    const g3a = await openGame({
      id: "missing-ambiguous-type",
      packages: [questWorld, p1, p2],
      store: store3,
      models: {
        host: scriptedModel(["第一回合：你向玛拉打招呼。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
        ]),
        judge: silentJudge,
      },
    });
    await (
      await g3a.start()
    ).settled;

    const judged3: string[] = [];
    const g3b = await openGame({
      id: "missing-ambiguous-type",
      packages: [questWorld, p2],
      store: store3,
      models: {
        host: scriptedModel([settleCall(), "第二回合：安静散步。"]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: {
          async decide(req) {
            judged3.push(req.state.story_of_this_turn ?? "");
            return {
              answers: Object.fromEntries(
                Object.keys(req.questions).map((k) => [
                  k,
                  { kind: "boolean" as const, probability: 0.05 },
                ]),
              ),
            };
          },
        },
      },
    });
    const s3b = await (await g3b.play([{ text: "散步" }])).settled;
    // Judge must NOT have judged Turn 1!
    expect(judged3).toEqual(["第二回合：安静散步。"]);
    expect(thingsOf(g3b).badge).toBeUndefined();
    expect(s3b.problems.some((p) => p.message.includes("p1"))).toBe(false);
    const kept3 = (await store3.read("missing-ambiguous-type")).entries.find(
      (e) => e.event.type === "kept" && e.event.turn === 1,
    );
    expect(kept3?.event).toMatchObject({
      type: "kept",
      turn: 1,
      without: ["p1"],
    });
  });

  it("runs normal settle and world every-turn when only a pure-material package is removed, and handles mixed unkeptTurns catch-up", async () => {
    // Part A: pure-material plugin removed -> world's own every-turn & keeper changes STILL run!
    const everyWorld = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: tick, when: { turn: { min: 1 } }, repeat: every-turn, do: [{ add: { score: 1 } }] }
  - { type: trigger, id: bonus, when: { flag: 1 }, do: [{ add: { score: 10 } }] }
`,
    });
    const lorePlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: lore",
          "items:",
          "  - { type: note, id: intro, name: 港口风物, text: 雾港历史悠久。 }",
        ].join("\n"),
      }),
    );

    const storeA = memoryStore();
    const gAa = await openGame({
      id: "pure-material-removed",
      packages: [everyWorld, lorePlugin],
      store: storeA,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down T1");
          },
        ]),
      },
    });
    await (
      await gAa.start()
    ).settled;

    const gAb = await openGame({
      id: "pure-material-removed",
      packages: [everyWorld],
      store: storeA,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([
          keep("补记一", {
            changes: [{ state: "flag", set: 1, why: "第一回合触发" }],
          }),
          keep("二"),
        ]),
      },
    });
    await (
      await gAb.play([{ text: "继续" }])
    ).settled;
    // Turn 1 ran every-turn (+1) + condition trigger from flag=1 (+10) + Turn 2 every-turn (+1) = 12!
    expect(gAb.view().values["harbor#flag"]).toBe(1);
    expect(gAb.view().values["harbor#score"]).toBe(12);

    // Part B: Mixed catch-up in unkeptTurns: Turn 1 (missing rule plugin `rulep`) is summary-only
    // with no condition triggers, while Turn 2 (complete rules) records normally and fires condition triggers!
    const rulePlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: rulep",
          "items:",
          "  - { type: trigger, id: dummy, when: { turn: 99 }, do: [{ tell: hi }] }",
        ].join("\n"),
      }),
    );
    const storeB = memoryStore();
    const gBa = await openGame({
      id: "mixed-unkept-catchup",
      packages: [everyWorld, rulePlugin],
      store: storeB,
      models: {
        host: scriptedModel(["第一回合。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 initial fail");
          },
        ]),
      },
    });
    await (
      await gBa.start()
    ).settled;

    const keeperBb = scriptedModel([
      () => {
        throw new Error("T1 retry fail");
      },
      () => {
        throw new Error("T1 catchup fail during T2");
      },
      // During Turn 3's ensureSettled for Turn 2:
      // 1) catchUp Turn 1 (summary-only): tries setting flag=1 -> MUST be rejected, bonus does NOT fire!
      keep("补记第一回合", {
        changes: [{ state: "flag", set: 1, why: "想偷改第一回合" }],
      }),
      // 2) keep Turn 2 (complete rules): sets flag=1 -> SUCCEEDS, bonus (+10) fires!
      keep("补记第二回合", {
        changes: [{ state: "flag", set: 1, why: "第二回合正常记" }],
      }),
      // 3) keep Turn 3
      keep("第三回合"),
    ]);
    const gBb = await openGame({
      id: "mixed-unkept-catchup",
      packages: [everyWorld],
      store: storeB,
      models: {
        host: scriptedModel(["第二回合。", "第三回合。"]),
        keeper: keeperBb,
      },
    });
    const s2 = await (await gBb.play([{ text: "二" }])).settled;
    const s3 = await (await gBb.play([{ text: "三" }])).settled;

    // keeperBb.requests[2] is Turn 1 catch-up -> summary-only tool!
    const t1Tool = keeperBb.requests[2]!.tools.find(
      (t) => t.name === "record",
    )!;
    expect(
      Object.keys(
        (t1Tool.input as { properties: Record<string, unknown> }).properties,
      ),
    ).toEqual(["summary"]);
    // keeperBb.requests[3] is Turn 2 keep -> full tool with `changes`!
    const t2Tool = keeperBb.requests[3]!.tools.find(
      (t) => t.name === "record",
    )!;
    expect(
      Object.keys(
        (t2Tool.input as { properties: Record<string, unknown> }).properties,
      ),
    ).toContain("changes");

    const entriesB = (await storeB.read("mixed-unkept-catchup")).entries;
    const flagChanges = entriesB.filter(
      (e) =>
        e.event.type === "change" && e.event.change.state === "harbor#flag",
    );
    expect(flagChanges).toHaveLength(1);
    expect(flagChanges[0]!.turn).toBe(2);
    expect(gBb.view().values["harbor#flag"]).toBe(1);
    expect(gBb.view().values["harbor#score"]).toBe(12); // Turn 2 tick (+1) + bonus (+10) + Turn 3 tick (+1); Turn 1 skipped every-turn!
    // Turn 1's missing rule package is logged on `kept.without` once, with no duplicate problem notices.
    expect(
      [...s2.problems, ...s3.problems].some((p) => p.message.includes("rulep")),
    ).toBe(false);
    expect(
      entriesB
        .filter((e) => e.event.type === "kept")
        .map((e) =>
          e.event.type === "kept"
            ? { turn: e.event.turn, without: e.event.without }
            : undefined,
        ),
    ).toEqual([
      { turn: 1, without: ["rulep"] },
      { turn: 2, without: undefined },
      { turn: 3, without: undefined },
    ]);

    // Part C: Older unkept Turn 1 settled WHILE rulep & rulep2 were still active, then reopened without them ->
    // each older turn records `kept.without` listing all missing rule packages sorted together.
    const rulePlugin2 = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: rulep2",
          "items:",
          "  - { type: trigger, id: dummy2, when: { turn: 99 }, do: [{ tell: hi2 }] }",
        ].join("\n"),
      }),
    );
    const storeC = memoryStore();
    const gCa = await openGame({
      id: "older-unkept-reopen-missing",
      packages: [everyWorld, rulePlugin, rulePlugin2],
      store: storeC,
      models: {
        host: scriptedModel(["第一回合。", "第二回合。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 fail 1");
          },
          () => {
            throw new Error("T1 fail 2 (settled unkept)");
          },
          () => {
            throw new Error("T1 catchup fail during T2");
          },
        ]),
      },
    });
    await (
      await gCa.start()
    ).settled;
    await (
      await gCa.play([{ text: "二" }])
    ).settled;
    const gCb = await openGame({
      id: "older-unkept-reopen-missing",
      packages: [everyWorld],
      store: storeC,
      models: {
        host: scriptedModel(["第三回合。"]),
        keeper: scriptedModel([
          keep("补记一", {
            changes: [{ state: "flag", set: 1, why: "不可改" }],
          }),
          keep("补记二", {
            changes: [{ state: "flag", set: 1, why: "也不可改" }],
          }),
          keep("三"),
        ]),
      },
    });
    const sC3 = await (await gCb.play([{ text: "三" }])).settled;
    expect(gCb.view().values["harbor#flag"]).toBe(0);
    expect(sC3.problems.filter((p) => p.level === "notice")).toEqual([]);
    const entriesC = (await storeC.read("older-unkept-reopen-missing")).entries;
    expect(
      entriesC
        .filter((e) => e.event.type === "kept")
        .map((e) =>
          e.event.type === "kept"
            ? { turn: e.event.turn, without: e.event.without }
            : undefined,
        ),
    ).toEqual([
      { turn: 1, without: ["rulep", "rulep2"] },
      { turn: 2, without: ["rulep", "rulep2"] },
      { turn: 3, without: undefined },
    ]);
  });

  it("does not run a later-installed plugin's each trigger when confirming an earlier turn's held last step, while active or current-turn plugins still run", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: quest
    id: secret-lens
    name: 隐秘镜片
    secret: true
    steps: [看到裂痕]
    reward: 玛拉给玩家 5 枚铜币
`,
      effects: [
        {
          item: "secret-lens",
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
    const qtype = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: qtype",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        ].join("\n"),
      }),
    );
    const qpayer = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: qpayer",
          "needs: [qtype]",
          "items:",
          "  - type: trigger",
          "    id: finish",
          "    each: quest",
          "    event: steps",
          '    do: [{ notice: "完成「{name}」" }, { apply: reward }]',
        ].join("\n"),
      }),
    );

    // Case A: Turn 1 without `qpayer` holds last step; Turn 2 installs `qpayer` and confirms held step for Turn 1 ->
    // `qpayer`'s `each` MUST NOT run!
    const storeA = memoryStore();
    const gA1 = await openGame({
      id: "held-step-new-plugin",
      packages: [world, qtype],
      store: storeA,
      models: {
        host: scriptedModel(["第一回合：你看到了裂痕。"]),
        keeper: scriptedModel([keep("一")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    await (
      await gA1.start()
    ).settled;

    const gA2 = await openGame({
      id: "held-step-new-plugin",
      packages: [world, qtype, qpayer],
      store: storeA,
      models: {
        host: scriptedModel([
          settleCall([], [{ event: "secret-lens.steps.1", happened: true }]),
          "第二回合确认了旧步骤。",
        ]),
        keeper: scriptedModel([keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await gA2.play([{ text: "继续" }])
    ).settled;
    expect(gA2.view().revealed.map((r) => r.id)).toContain("secret-lens");
    expect(thingsOf(gA2).coin).toBeUndefined();
    expect(gA2.view().notices).toEqual([]);

    // Case B: `qpayer` WAS active in Turn 1 -> confirming held step on Turn 2 pays once as normal!
    const storeB = memoryStore();
    const gB1 = await openGame({
      id: "held-step-existing-plugin",
      packages: [world, qtype, qpayer],
      store: storeB,
      models: {
        host: scriptedModel(["第一回合：你看到了裂痕。"]),
        keeper: scriptedModel([keep("一")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    expect(await gB1.agree(gB1.pending())).toEqual({ ok: true });
    await (
      await gB1.start()
    ).settled;
    const gB2 = await openGame({
      id: "held-step-existing-plugin",
      packages: [world, qtype, qpayer],
      store: storeB,
      models: {
        host: scriptedModel([
          settleCall([], [{ event: "secret-lens.steps.1", happened: true }]),
          "第二回合确认并领奖。",
        ]),
        keeper: scriptedModel([keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await gB2.play([{ text: "继续" }])
    ).settled;
    expect(thingsOf(gB2).coin).toBe(5);
    expect(gB2.view().notices).toEqual([{ turn: 2, text: "完成「隐秘镜片」" }]);

    // Case C: `qpayer` installed on Turn 2, host denies Turn 1 held step and settles it under `events` (Turn 2) ->
    // `qpayer` DOES run normally!
    const storeC = memoryStore();
    const gC1 = await openGame({
      id: "held-step-denied-then-current-turn",
      packages: [world, qtype],
      store: storeC,
      models: {
        host: scriptedModel(["第一回合：只是错觉。"]),
        keeper: scriptedModel([keep("一")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    await (
      await gC1.start()
    ).settled;
    const gC2 = await openGame({
      id: "held-step-denied-then-current-turn",
      packages: [world, qtype, qpayer],
      store: storeC,
      models: {
        host: scriptedModel([
          settleCall(
            [{ event: "secret-lens.steps.1", because: "第二回合才真正看到" }],
            [{ event: "secret-lens.steps.1", happened: false }],
          ),
          "第二回合真正看到了裂痕。",
        ]),
        keeper: scriptedModel([keep("二")]),
        judge: silentJudge,
      },
    });
    expect(await gC2.agree(gC2.pending())).toEqual({ ok: true });
    await (
      await gC2.play([{ text: "细看" }])
    ).settled;
    expect(thingsOf(gC2).coin).toBe(5);
    expect(gC2.view().notices).toEqual([{ turn: 2, text: "完成「隐秘镜片」" }]);
  });

  it("marks packages with item-derived steps or active effects as rule-bearing while keeping pure material unmarked", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: thing, id: token, name: 代币, stock: { mara: 10, player: 10 } }
  - { type: trigger, id: tick, when: { turn: { min: 1 } }, repeat: every-turn, do: [{ add: { score: 1 } }] }
`,
    });
    const offerPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: offerp",
          "items:",
          "  - { type: type, id: offer, fields: { deal: effect } }",
          "  - { type: type, id: trade, fields: { steps: [event], deal: effect } }",
          "  - { type: trigger, id: settle-trade, each: trade, event: steps, do: [{ apply: deal }] }",
        ].join("\n"),
      }),
    );

    // 1. Stepless offer in plugin `ext-offer`: only has an active effect (no explicit trigger/type/code).
    const extOffer = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext-offer",
          "needs: [harbor, offerp]",
          "items:",
          "  - { type: offer, id: buy-rope, name: 买绳子, deal: 付 3 枚代币换 1 捆绳子 }",
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "buy-rope",
              field: "deal",
              sentence: "付 3 枚代币换 1 捆绳子",
              confirmed: true,
              effect: {
                repeat: "once",
                do: [
                  {
                    give: {
                      thing: "harbor#token",
                      from: "player",
                      to: "harbor#mara",
                      count: 3,
                    },
                  },
                  {
                    give: {
                      thing: "harbor#rope",
                      from: "harbor#mara",
                      to: "player",
                      count: 1,
                    },
                  },
                ],
              },
            },
          ],
        }),
      }),
    );
    const pkgsExt1 = [world, offerPlugin, extOffer];
    const lib1 = buildLibrary(pkgsExt1);
    expect(lib1.problems.filter((p) => p.level === "error")).toEqual([]);
    const store1 = memoryStore();
    const g1a = await openGame({
      id: "data-only-offer-ext",
      packages: pkgsExt1,
      store: store1,
      models: {
        host: scriptedModel(["第一回合买了绳子。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 down");
          },
        ]),
        judge: silentJudge,
      },
    });
    expect(await g1a.agree(g1a.pending())).toEqual({ ok: true });
    await (
      await g1a.start()
    ).settled;

    const keeper1b = scriptedModel([
      keep("一", {
        gives: [
          { thing: "rope", from: "mara", to: "player", count: 1, why: "给绳" },
        ],
      }),
      keep("二"),
    ]);
    const g1b = await openGame({
      id: "data-only-offer-ext",
      packages: [world, offerPlugin],
      store: store1,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: keeper1b,
        judge: silentJudge,
      },
    });
    await (
      await g1b.play([{ text: "继续" }])
    ).settled;
    // Must be summary-only -> no free rope!
    expect(thingsOf(g1b)).toEqual({ token: 10 });
    const entries1 = (await store1.read("data-only-offer-ext")).entries;
    expect(
      entries1.some(
        (e) =>
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.without?.includes("ext-offer"),
      ),
    ).toBe(true);

    // 2. Stepped trade in plugin `ext-step` (derived step in lib.triggers).
    const extStep = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext-step",
          "needs: [harbor, offerp]",
          "items:",
          "  - { type: trade, id: t1, name: 换绳, steps: [谈妥价格], deal: 付 3 枚代币换 1 捆绳子 }",
        ].join("\n"),
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "t1",
              field: "deal",
              sentence: "付 3 枚代币换 1 捆绳子",
              after: "steps",
              confirmed: true,
              effect: {
                repeat: "once",
                do: [
                  {
                    give: {
                      thing: "harbor#token",
                      from: "player",
                      to: "harbor#mara",
                      count: 3,
                    },
                  },
                  {
                    give: {
                      thing: "harbor#rope",
                      from: "harbor#mara",
                      to: "player",
                      count: 1,
                    },
                  },
                ],
              },
            },
          ],
        }),
      }),
    );
    const pkgsExt2 = [world, offerPlugin, extStep];
    const lib2 = buildLibrary(pkgsExt2);
    expect(lib2.problems.filter((p) => p.level === "error")).toEqual([]);
    const store2 = memoryStore();
    const g2a = await openGame({
      id: "data-only-step-ext",
      packages: pkgsExt2,
      store: store2,
      models: {
        host: scriptedModel(["第一回合谈妥价格。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 down");
          },
        ]),
        judge: silentJudge,
      },
    });
    expect(await g2a.agree(g2a.pending())).toEqual({ ok: true });
    await (
      await g2a.start()
    ).settled;
    const g2b = await openGame({
      id: "data-only-step-ext",
      packages: [world, offerPlugin],
      store: store2,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([
          keep("一", {
            gives: [
              {
                thing: "rope",
                from: "mara",
                to: "player",
                count: 1,
                why: "给绳",
              },
            ],
          }),
          keep("二"),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await g2b.play([{ text: "继续" }])
    ).settled;
    expect(thingsOf(g2b)).toEqual({ token: 10 });
    expect(
      (await store2.read("data-only-step-ext")).entries.some(
        (e) =>
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.without?.includes("ext-step"),
      ),
    ).toBe(true);

    // 3. Pure material plugin `lore` is NOT marked `rules: true`: normal settle + world every-turn run!
    const lore = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: lore",
          "items:",
          "  - { type: note, id: n1, name: 风物, text: 海风。 }",
        ].join("\n"),
      }),
    );
    const store3 = memoryStore();
    const g3a = await openGame({
      id: "pure-material-control",
      packages: [world, lore],
      store: store3,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 down");
          },
        ]),
      },
    });
    await (
      await g3a.start()
    ).settled;
    const g3b = await openGame({
      id: "pure-material-control",
      packages: [world],
      store: store3,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([keep("一"), keep("二")]),
      },
    });
    await (
      await g3b.play([{ text: "继续" }])
    ).settled;
    expect(g3b.view().values["harbor#score"]).toBe(2); // every-turn ran on T1 AND T2
    expect(
      (await store3.read("pure-material-control")).entries.some(
        (e) => e.event.type === "kept" && e.event.without !== undefined,
      ),
    ).toBe(false);
  });

  it("skips catch-up condition triggers when the outer settling turn itself is missing a rule package", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: tick, when: { turn: { min: 1 } }, repeat: every-turn, do: [{ add: { score: 1 } }] }
  - { type: trigger, id: bonus-t2, when: { all: [{ turn: 2 }, { flag: 1 }] }, do: [{ add: { score: 10 } }] }
`,
    });
    const rule = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: rule",
          "items:",
          "  - { type: trigger, id: noop, when: { turn: 99 }, do: [{ tell: x }] }",
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    // Turn 1 with [world] only: keeper fails #1.
    const g1 = await openGame({
      id: "outer-missing-rules",
      packages: [world],
      store,
      models: {
        host: scriptedModel(["第一回合。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 fail 1");
          },
        ]),
      },
    });
    await (
      await g1.start()
    ).settled;

    // Turn 2 adds `rule`: Turn 1 retry fails #2 (Turn 1 settled + tick +1, unkeptTurns=[1]);
    // Turn 2's catch-up of Turn 1 fails #3 -> Turn 2 stays unsettled!
    const g2 = await openGame({
      id: "outer-missing-rules",
      packages: [world, rule],
      store,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 retry fail");
          },
          () => {
            throw new Error("T1 catchup fail in T2");
          },
        ]),
      },
    });
    await (
      await g2.play([{ text: "二" }])
    ).settled;

    // Reopen Turn 3 WITHOUT `rule`: Turn 1 is complete (in unkeptTurns), Turn 2 is unsettled & missing `rule`!
    // Catch-up Turn 1 legally sets flag=1, but Turn 2's `bonus-t2` (when: turn=2 & flag=1) MUST NOT run!
    const g3 = await openGame({
      id: "outer-missing-rules",
      packages: [world],
      store,
      models: {
        host: scriptedModel(["第三回合。"]),
        keeper: scriptedModel([
          // Catch-up Turn 1 (complete rules): sets flag=1 legally!
          keep("补记一", {
            changes: [{ state: "flag", set: 1, why: "第一回合置位" }],
          }),
          // Turn 2 (missing `rule`): summary-only!
          keep("补记二"),
          // Turn 3 (complete rules)
          keep("三"),
        ]),
      },
    });
    await (
      await g3.play([{ text: "三" }])
    ).settled;

    expect(g3.view().values["harbor#flag"]).toBe(1);
    // Score: Turn 1 tick (+1) + Turn 3 tick (+1) = 2 (NO Turn 2 bonus +10, NO Turn 2 tick +1)!
    expect(g3.view().values["harbor#score"]).toBe(2);
    const entries = (await store.read("outer-missing-rules")).entries;
    expect(
      entries.some(
        (e) =>
          e.event.type === "trigger" && e.event.trigger === "harbor#bonus-t2",
      ),
    ).toBe(false);
    expect(
      entries.some(
        (e) =>
          e.event.type === "kept" &&
          e.event.turn === 2 &&
          e.event.without?.includes("rule"),
      ),
    ).toBe(true);
  });

  it("persists kept.without across append failure and partial undo without emitting duplicate problems", async () => {
    const world = makeHarborWorld();
    const rulep = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: rulep",
          "items:",
          "  - { type: trigger, id: dummy, when: { turn: 99 }, do: [{ tell: x }] }",
        ].join("\n"),
      }),
    );

    // A: store.append fails on first recovery write -> retry succeeds and persists `kept.without` cleanly!
    const rawA = memoryStore();
    let failNextAppend = false;
    const flakyStore = {
      read: (id: string) => rawA.read(id),
      truncate: (id: string, rev: string, seq: number) =>
        rawA.truncate(id, rev, seq),
      async append(
        id: string,
        rev: string,
        entries: Parameters<typeof rawA.append>[2],
      ) {
        if (failNextAppend) {
          failNextAppend = false;
          throw new Error("disk full");
        }
        return rawA.append(id, rev, entries);
      },
    };
    const gA1 = await openGame({
      id: "without-append-fail",
      packages: [world, rulep],
      store: flakyStore,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 keeper fail");
          },
        ]),
      },
    });
    await (
      await gA1.start()
    ).settled;

    const gA2 = await openGame({
      id: "without-append-fail",
      packages: [world],
      store: flakyStore,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([keep("一失败"), keep("一成功"), keep("二")]),
      },
    });
    failNextAppend = true;
    await expect(gA2.play([{ text: "第一次" }])).rejects.toThrow("disk full");
    const sA2 = await (await gA2.play([{ text: "第二次" }])).settled;
    // `kept.without` is in the log, and NO problem notice was emitted for missing rule packages!
    expect(
      (await rawA.read("without-append-fail")).entries.some(
        (e) =>
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.without?.includes("rulep"),
      ),
    ).toBe(true);
    expect(sA2.problems.some((p) => p.message.includes("rulep"))).toBe(false);

    // B: Undo past a Turn 2 catch-up that wrote kept(1, without) -> replaying Turn 2 writes kept(1, without) again!
    const storeB = memoryStore();
    const gB1 = await openGame({
      id: "without-undo-replay",
      packages: [world, rulep],
      store: storeB,
      models: {
        host: scriptedModel(["一。", "二。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 fail 1");
          },
          () => {
            throw new Error("T1 fail 2");
          },
          () => {
            throw new Error("T1 catchup fail in T2");
          },
        ]),
      },
    });
    await (
      await gB1.start()
    ).settled;
    await (
      await gB1.play([{ text: "二" }])
    ).settled;

    const gB2 = await openGame({
      id: "without-undo-replay",
      packages: [world],
      store: storeB,
      models: {
        host: scriptedModel([
          () => {
            throw new Error("T3 host boom");
          },
          "新二。",
        ]),
        keeper: scriptedModel([
          keep("补一"),
          keep("补二"),
          keep("重补一"),
          keep("新二"),
        ]),
      },
    });
    // First play settles T2 (writing kept(1, without) and kept(2, without) under turn 2), then T3 host throws!
    await expect(gB2.play([{ text: "三" }])).rejects.toThrow("T3 host boom");
    // Undo to Turn 1 drops outer turn 2 (including kept(1))!
    await gB2.undo(1);
    await (
      await gB2.play([{ text: "重来二" }])
    ).settled;
    const entriesB = (await storeB.read("without-undo-replay")).entries;
    expect(
      entriesB.filter(
        (e) =>
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.without?.includes("rulep"),
      ),
    ).toHaveLength(1);
  });

  it("keeps secret transfer counterparties out of host # Must happen while preserving the full transfer privately", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: character, id: spy, name: 蒙面线人, at: pier, secret: true }
  - { type: thing, id: map, name: 海图, stock: { spy: 3 } }
  - { type: thing, id: token, name: 代币, stock: { player: 5 } }
  - { type: trigger, id: from-spy, event: 神秘包裹送达, do: [{ give: { thing: map, from: spy, to: player, count: 1 } }] }
  - { type: trigger, id: to-spy, event: 留下暗款, do: [{ give: { thing: token, from: player, to: spy, count: 1 } }] }
  - { type: trigger, id: spy-internal, event: 暗中移交, do: [{ give: { thing: map, from: spy, to: none, count: 1 } }] }
  - { type: trigger, id: post-drop, when: { flag: 1 }, repeat: once, do: [{ give: { thing: map, from: spy, to: player, count: 1 } }] }
`,
    });
    const host = scriptedModel([
      "开场。",
      settleCall([
        { event: "from-spy", because: "收到包裹" },
        { event: "to-spy", because: "放下暗款" },
        { event: "spy-internal", because: "烧掉副本" },
      ]),
      "继续。",
      settleCall(),
      "第三回合。",
    ]);
    const game = await openGame({
      id: "secret-counterparty-must-happen",
      packages: [world],
      store: memoryStore(),
      models: {
        host,
        keeper: scriptedModel([
          keep("一"),
          keep("二", {
            changes: [{ state: "flag", set: 1, why: "触发暗中投递" }],
          }),
          keep("三"),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "行动" }])
    ).settled;
    await (
      await game.play([{ text: "继续" }])
    ).settled;

    // 1. In same-turn tool reply: `Must happen in the story:` omits secret counterparty,
    //    while `Triggered:` preserves the full transfer privately for the host.
    const toolReply = toolTexts(host.requests[2]!)[0]!;
    const mustIdx = toolReply.indexOf("Must happen in the story:");
    expect(mustIdx).toBeGreaterThan(-1);
    const mustPart = toolReply.slice(mustIdx);
    const triggeredPart = toolReply.slice(0, mustIdx);

    expect(mustPart).toContain("player received 海图 (harbor#map) x1.");
    expect(mustPart).toContain("player gave away 代币 (harbor#token) x1.");
    expect(mustPart).not.toContain("蒙面线人");
    expect(mustPart).not.toContain("harbor#spy");
    expect(triggeredPart).toContain("蒙面线人 (harbor#spy) [secret]");

    // 2. In next-turn host prompt (`# Must happen` from post-story `post-drop`):
    //    `# Must happen` names only the public side (`player received 海图`), never `蒙面线人` / `harbor#spy`!
    const t3UserPrompt = host.requests[3]!.messages.at(-1)!.text;
    const headingIdx = t3UserPrompt.indexOf("# Must happen\n");
    expect(headingIdx).toBeGreaterThan(-1);
    const nextHeading = t3UserPrompt.indexOf("\n# ", headingIdx + 1);
    const mustSection =
      nextHeading === -1
        ? t3UserPrompt.slice(headingIdx)
        : t3UserPrompt.slice(headingIdx, nextHeading);
    expect(mustSection).toContain("player received 海图 (harbor#map) x1.");
    expect(mustSection).not.toContain("蒙面线人");
    expect(mustSection).not.toContain("harbor#spy");
  });

  it("keeps missing-rule turns summary-only across reinstall when settled without kept (keeper failure and catch-up quota)", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: thing, id: token, name: 代币, stock: { mara: 10, player: 10 } }
`,
    });
    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "needs: [harbor]",
          "items:",
          "  - type: trigger",
          "    id: buy-ticket",
          "    event: 玩家购票",
          "    do:",
          '      - { give: { thing: "harbor#token", from: player, to: "harbor#mara", count: 3 } }',
          '      - { set: { "harbor#flag": 1 } }',
        ].join("\n"),
      }),
    );

    // Subcase A: Turn 1 settles without `ext` AND its last-try keeper fails -> `settled.without: ["ext"]`.
    // Reinstalling `ext` later MUST still catch up Turn 1 as summary-only (no free `flag=1` without paying 3 tokens)!
    const storeA = memoryStore();
    const gA1 = await openGame({
      id: "settled-without-keeper-fail",
      packages: [world, ext],
      store: storeA,
      models: {
        host: scriptedModel(["你买了票。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 keeper down 1");
          },
        ]),
        judge: {
          async decide(req) {
            return {
              answers: Object.fromEntries(
                Object.keys(req.questions).map((k) => [
                  k,
                  { kind: "boolean" as const, probability: 0.99 },
                ]),
              ),
            };
          },
        },
      },
    });
    expect(await gA1.agree(gA1.pending())).toEqual({ ok: true });
    await (
      await gA1.start()
    ).settled;

    // Reopen WITHOUT `ext`, play Turn 2 where BOTH Turn 1 retry keeper and Turn 2's catch-up keeper fail!
    const gA2 = await openGame({
      id: "settled-without-keeper-fail",
      packages: [world],
      store: storeA,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 lastTry keeper fail");
          },
          () => {
            throw new Error("T1 catchup fail in T2");
          },
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gA2.play([{ text: "继续" }])
    ).settled;
    const midEntriesA = (await storeA.read("settled-without-keeper-fail"))
      .entries;
    expect(
      midEntriesA.some(
        (e) =>
          e.turn === 1 &&
          e.event.type === "settled" &&
          e.event.without?.join(",") === "ext",
      ),
    ).toBe(true);

    // Reopen WITH `ext` reinstalled -> catching up Turn 1 MUST remain summary-only!
    const keeperA3 = scriptedModel([
      keep("补记一", {
        changes: [{ state: "flag", set: 1, why: "只出票不扣币" }],
      }),
      keep("补记二"),
      keep("三"),
    ]);
    const gA3 = await openGame({
      id: "settled-without-keeper-fail",
      packages: [world, ext],
      store: storeA,
      models: {
        host: scriptedModel([settleCall(), "第三回合。"]),
        keeper: keeperA3,
        judge: silentJudge,
      },
    });
    await (
      await gA3.play([{ text: "再继续" }])
    ).settled;

    const t1Tool = keeperA3.requests[0]!.tools.find(
      (t) => t.name === "record",
    )!;
    expect(
      Object.keys(
        (t1Tool.input as { properties: Record<string, unknown> }).properties,
      ),
    ).toEqual(["summary"]);
    expect(gA3.view().values["harbor#flag"]).toBe(0);
    expect(thingsOf(gA3)).toEqual({ token: 10 });
    const finalEntriesA = (await storeA.read("settled-without-keeper-fail"))
      .entries;
    expect(
      finalEntriesA.some(
        (e) =>
          e.event.type === "kept" &&
          e.event.turn === 1 &&
          e.event.without?.join(",") === "ext",
      ),
    ).toBe(true);

    // Undoing to Turn 0 clears the restriction so replaying Turn 1 with `ext` works normally.
    await gA3.undo(0);
    expect(
      foldLog((await storeA.read("settled-without-keeper-fail")).entries)
        .summaryOnlyTurns.size,
    ).toBe(0);

    // Subcase B: Catch-up quota (3) exhausted by Turns 1..3 -> Turn 4 settles without `ext` and without getting keeper!
    // Reinstalling `ext` later MUST still catch up Turn 4 as summary-only with `kept.without: ["ext"]`!
    const storeB = memoryStore();
    const failKeeper = () => {
      throw new Error("keeper down");
    };
    const gB0 = await openGame({
      id: "settled-without-quota",
      packages: [world, ext],
      store: storeB,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    expect(await gB0.agree(gB0.pending())).toEqual({ ok: true });
    const gB1 = await openGame({
      id: "settled-without-quota",
      packages: [world],
      store: storeB,
      models: {
        host: scriptedModel(["一。", "二。", "三。"]),
        keeper: scriptedModel([
          failKeeper,
          failKeeper,
          failKeeper,
          failKeeper,
          failKeeper,
          failKeeper,
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gB1.start()
    ).settled;
    await (
      await gB1.play([{ text: "二" }])
    ).settled;
    await (
      await gB1.play([{ text: "三" }])
    ).settled;

    // Turn 4 with `ext` active: Turn 3 settles unkept (unkeptTurns=[1,2,3]), Turn 4 fails initial settle (unkeptTurns=[1,2,3,4]).
    const gB4 = await openGame({
      id: "settled-without-quota",
      packages: [world, ext],
      store: storeB,
      models: {
        host: scriptedModel([settleCall(), "四：买票。"]),
        keeper: scriptedModel([failKeeper, failKeeper]),
        judge: silentJudge,
      },
    });
    await (
      await gB4.play([{ text: "四" }])
    ).settled;

    // Turn 5 WITHOUT `ext`: ensureSettled settles Turn 4 while catching up Turns 1..3 (quota full, Turn 4 gets NO keeper!),
    // then Turn 5 itself catches up Turn 4... so fail Turn 5's host right after Turn 4 settles to leave Turn 4 unkept!
    const gB5 = await openGame({
      id: "settled-without-quota",
      packages: [world],
      store: storeB,
      models: {
        host: scriptedModel([
          () => {
            throw new Error("T5 host down after T4 settled");
          },
        ]),
        keeper: scriptedModel([keep("一"), keep("二"), keep("三")]),
        judge: silentJudge,
      },
    });
    await expect(gB5.play([{ text: "五" }])).rejects.toThrow(
      "T5 host down after T4 settled",
    );
    const midEntriesB = (await storeB.read("settled-without-quota")).entries;
    expect(
      midEntriesB.some(
        (e) =>
          e.turn === 4 &&
          e.event.type === "settled" &&
          e.event.without?.join(",") === "ext",
      ),
    ).toBe(true);
    expect(
      midEntriesB.some((e) => e.event.type === "kept" && e.event.turn === 4),
    ).toBe(false);

    // Reopen WITH `ext` reinstalled, play Turn 5 -> Turn 4 catch-up MUST still be summary-only!
    const gB6 = await openGame({
      id: "settled-without-quota",
      packages: [world, ext],
      store: storeB,
      models: {
        host: scriptedModel([settleCall(), "五。"]),
        keeper: scriptedModel([
          keep("补四", {
            changes: [{ state: "flag", set: 1, why: "想偷改第四回合" }],
          }),
          keep("五"),
        ]),
        judge: silentJudge,
      },
    });
    await (
      await gB6.play([{ text: "五" }])
    ).settled;
    expect(gB6.view().values["harbor#flag"]).toBe(0);
    expect(thingsOf(gB6)).toEqual({ token: 10 });
    expect(
      (await storeB.read("settled-without-quota")).entries.some(
        (e) =>
          e.event.type === "kept" &&
          e.event.turn === 4 &&
          e.event.without?.join(",") === "ext",
      ),
    ).toBe(true);
  });

  it("treats missing holders and missing things as non-public in host # Must happen after package removal", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: thing, id: token, name: 代币, stock: { player: 5 } }
`,
    });
    const ext = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: ext",
          "needs: [harbor]",
          "items:",
          "  - { type: character, id: secret-villain, name: 幕后黑手, at: harbor#pier, secret: true }",
          "  - { type: thing, id: buried-journal, name: 密记, secret: true, stock: { secret-villain: 1 } }",
          "  - type: trigger",
          "    id: donate",
          '    when: { "harbor#flag": 1 }',
          "    repeat: once",
          "    do:",
          '      - { give: { thing: "harbor#token", from: player, to: secret-villain, count: 1 } }',
          "      - { give: { thing: buried-journal, from: secret-villain, to: none, count: 1 } }",
          '      - { give: { thing: "harbor#token", from: secret-villain, to: player, count: 1 } }',
        ].join("\n"),
      }),
    );

    const pkgsExt3 = [world, ext];
    const lib1 = buildLibrary(pkgsExt3);
    expect(lib1.problems.filter((p) => p.level === "error")).toEqual([]);
    const store = memoryStore();
    const g1 = await openGame({
      id: "missing-counterparty-must-happen",
      packages: pkgsExt3,
      store,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          keep("一", {
            changes: [{ state: "flag", set: 1, why: "触发暗线" }],
          }),
        ]),
        judge: silentJudge,
      },
    });
    expect(await g1.agree(g1.pending())).toEqual({ ok: true });
    await (
      await g1.start()
    ).settled;

    // Confirm `ext#donate` actually fired in Turn 1.
    const entriesAfter1 = (await store.read("missing-counterparty-must-happen"))
      .entries;
    expect(
      entriesAfter1.some(
        (e) =>
          e.event.type === "trigger" &&
          e.event.trigger === "ext#donate" &&
          e.event.status === "fired",
      ),
    ).toBe(true);

    // Direct check on `describeLogEventsForHost` with `ext` removed:
    // private `effects` keeps the full transfer lines, while `mustHappen` hides missing refs!
    const worldOnlyPkgs = [world];
    const worldOnlyLib = buildLibrary(worldOnlyPkgs);
    const stAfter1 = foldLog(entriesAfter1);
    const { describeLogEventsForHost } = await import("../src/context/wrap.js");
    const desc = describeLogEventsForHost(
      stAfter1.pendingForHost,
      worldOnlyLib,
      stAfter1,
    );
    expect(desc.effects.join("\n")).toContain("ext#secret-villain");
    expect(desc.effects.join("\n")).toContain("ext#buried-journal");
    expect(desc.mustHappen.join("\n")).toContain(
      "player gave away 代币 (harbor#token) x1.",
    );
    expect(desc.mustHappen.join("\n")).toContain(
      "player received 代币 (harbor#token) x1.",
    );
    expect(desc.mustHappen.join("\n")).not.toContain("ext#secret-villain");
    expect(desc.mustHappen.join("\n")).not.toContain("ext#buried-journal");

    // End-to-end: remove `ext` before Turn 2 -> host prompt `# Must happen` never leaks missing refs!
    const host2 = scriptedModel(["第二回合。"]);
    const g2 = await openGame({
      id: "missing-counterparty-must-happen",
      packages: worldOnlyPkgs,
      store,
      models: {
        host: host2,
        keeper: scriptedModel([keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await g2.play([{ text: "继续" }])
    ).settled;

    const t2Prompt = host2.requests[0]!.messages.at(-1)!.text;
    const mustIdx = t2Prompt.indexOf("# Must happen\n");
    expect(mustIdx).toBeGreaterThan(-1);
    const nextHeading = t2Prompt.indexOf("\n# ", mustIdx + 1);
    const mustSection =
      nextHeading === -1
        ? t2Prompt.slice(mustIdx)
        : t2Prompt.slice(mustIdx, nextHeading);

    expect(mustSection).toContain("player gave away 代币 (harbor#token) x1.");
    expect(mustSection).toContain("player received 代币 (harbor#token) x1.");
    expect(mustSection).not.toContain("ext#secret-villain");
    expect(mustSection).not.toContain("ext#buried-journal");
  });
});
