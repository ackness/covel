import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  foldLog,
  loadPackage,
  LOCK_FILE,
  openGame,
  type Game,
  type GameStore,
  type LockEffectEntry,
  type OtherItem,
  type PackageCode,
} from "../src/index.js";
import { formatRuleLock } from "../src/items/index.js";
import {
  memoryStore,
  scriptedDecisionModel,
  scriptedModel,
  silentJudge,
  type ScriptedReply,
} from "../src/testing.js";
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
      tag: { kind: text, optional: true }
  - type: trigger
    id: finish
    each: quest
    event: steps
    do:
      - notice: "完成「{name}」"
      - apply: reward
  - type: view
    id: board
    name: 任务板
    list: quest
    show: [name, text, tag, steps, reward]
    button: { text: 领取, apply: reward }
`;

const SHOP_PLUGIN_YAML = `
kind: plugin
id: shop
items:
  - type: type
    id: offer
    fields:
      price: { kind: number, optional: true }
      deal: effect
  - type: view
    id: counter
    name: 交易台
    list: offer
    show: [name, text, price, deal]
    button: { text: 成交, apply: deal }
`;

const makeHarborWorld = (opts?: {
  readonly extraItems?: string;
  readonly effects?: readonly LockEffectEntry[];
  readonly coinStock?: string;
  readonly badgeStock?: string;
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
        "  - { type: character, id: phantom, name: 暗影船长, at: pier, secret: true }",
        `  - { type: thing, id: coin, name: 铜币, stock: { ${opts?.coinStock ?? "mara: 20, player: 10"} }, by: owner }`,
        `  - { type: thing, id: badge, name: 徽章, stock: { ${opts?.badgeStock ?? "mara: 10, player: 6"} } }`,
        "  - { type: thing, id: rope, name: 绳子, stock: { mara: 5 } }",
        "  - { type: thing, id: relic, name: 密信, stock: { mara: 1, phantom: 1 }, secret: true }",
        "  - { type: note, id: secret-note, name: 密室日记, text: 守塔人藏了账本。, secret: true }",
        "  - { type: state, id: score, name: 声望, value: 0, by: owner }",
        "  - { type: state, id: flag, name: 标记, value: 0 }",
        opts?.extraItems ?? "",
      ].join("\n"),
      ...(opts?.effects
        ? { [LOCK_FILE]: formatRuleLock({ rules: [], effects: opts.effects }) }
        : {}),
    }),
  );

const settleCall = (
  events: readonly Record<string, unknown>[] = [],
  held: readonly Record<string, unknown>[] = [],
): ScriptedReply => ({
  toolCalls: [{ name: "settle", input: { held, events } }],
});

const thingsOf = (g: Game) =>
  Object.fromEntries(g.view().things.map((t) => [t.thing.id, t.count]));

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("Step 3 panels and buttons (GameView.panels, GameView.revealed, Game.press)", () => {
  it("builds panels with values, steps (0/half/done), effects, omits unfilled optional fields, hides secrets until revealed, supports two views for one type, and returns empty panels without plugins", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: open-secret, when: { flag: 1 }, do: [{ reveal: hidden-q }] }
  - type: quest
    id: minimal-q
    name: 简短委托
    steps: [随便看看]
  - type: quest
    id: lens
    name: 裂开的镜片
    text: 查明灯塔镜片。
    tag: 主线
    steps: [看到裂痕, 告知玛拉, 换上新镜]
    reward: 玛拉给玩家 5 枚铜币
  - type: quest
    id: hidden-q
    name: 暗藏的线索
    secret: true
    steps: [潜入地下室, 打开铁盒, 取出密函]
    reward: 声望加 3
`,
      effects: [
        {
          item: "lens",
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
          item: "hidden-q",
          field: "reward",
          sentence: "声望加 3",
          after: "steps",
          confirmed: true,
          effect: { repeat: "once", do: [{ add: { score: 3 } }] },
        },
      ],
    });

    // Without the plugin defining `quest`, no panels exist.
    const noPluginGame = await openGame({
      id: "no-panels",
      library: buildLibrary([world]),
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("一")]),
      },
    });
    await (
      await noPluginGame.start()
    ).settled;
    expect(noPluginGame.view().panels).toEqual([]);

    // With quests plugin + a second plugin adding another view for the SAME `quest` type.
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const tracker = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: tracker",
          "needs: [quests]",
          "items:",
          "  - type: view",
          "    id: summary",
          "    name: 进度一览",
          "    list: quest",
          "    show: [name, steps]",
        ].join("\n"),
      }),
    );

    const game = await openGame({
      id: "panels-view",
      library: buildLibrary([world, quests, tracker]),
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "开场。",
          // Turn 2: advance lens step 1, reveal hidden-q early via flag=1 (0/3 steps done!)
          settleCall([{ event: "lens.steps.1", because: "saw crack" }]),
          {
            toolCalls: [
              {
                name: "change",
                input: { changes: [{ state: "flag", set: 1, why: "clue" }] },
              },
            ],
          },
          "发现了线索。",
          // Turn 3: finish lens steps 2 & 3
          settleCall([
            { event: "lens.steps.2", because: "told mara" },
            { event: "lens.steps.3", because: "replaced" },
          ]),
          "镜片修好了。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二"), keep("三")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;

    // Turn 1: two panels in package order; hidden-q absent from panels and entire GameView JSON!
    const v1 = game.view();
    expect(v1.panels.map((p) => p.view)).toEqual([
      "quests#board",
      "tracker#summary",
    ]);
    const board1 = v1.panels[0]!;
    expect(board1.rows.map((r) => r.item)).toEqual([
      "harbor#minimal-q",
      "harbor#lens",
    ]);
    // Unfilled optional fields (`text`, `tag`, `reward`) are omitted; minimal-q has no button!
    expect(board1.rows[0]!).toEqual({
      item: "harbor#minimal-q",
      name: "简短委托",
      cells: [
        { field: "name", kind: "value", value: "简短委托" },
        {
          field: "steps",
          kind: "steps",
          done: [],
          current: "随便看看",
          left: 0,
        },
      ],
    });
    expect(board1.rows[1]!).toEqual({
      item: "harbor#lens",
      name: "裂开的镜片",
      cells: [
        { field: "name", kind: "value", value: "裂开的镜片" },
        { field: "text", kind: "value", value: "查明灯塔镜片。" },
        { field: "tag", kind: "value", value: "主线" },
        {
          field: "steps",
          kind: "steps",
          done: [],
          current: "看到裂痕",
          left: 2,
        },
        { field: "reward", kind: "effect", sentence: "玛拉给玩家 5 枚铜币" },
      ],
      button: { text: "领取", refusal: "unfinished" },
    });
    // Second view for same type shows only name + steps and has no button.
    expect(v1.panels[1]!.rows[1]).toEqual({
      item: "harbor#lens",
      name: "裂开的镜片",
      cells: [
        { field: "name", kind: "value", value: "裂开的镜片" },
        {
          field: "steps",
          kind: "steps",
          done: [],
          current: "看到裂痕",
          left: 2,
        },
      ],
    });
    const json1 = JSON.stringify(v1);
    expect(json1).not.toContain("暗藏的线索");
    expect(json1).not.toContain("告知玛拉");
    expect(json1).not.toContain("换上新镜");
    expect(json1).not.toContain("潜入地下室");

    // Turn 2: lens is halfway (1/3); hidden-q is revealed early (0/3) -> appears in BOTH panels & revealed,
    // with future steps redacted everywhere in GameView!
    await (
      await game.play([{ text: "调查" }])
    ).settled;
    const v2 = game.view();
    expect(v2.panels[0]!.rows.map((r) => r.item)).toEqual([
      "harbor#minimal-q",
      "harbor#lens",
      "harbor#hidden-q",
    ]);
    expect(
      v2.panels[0]!.rows[1]!.cells.find((c) => c.field === "steps"),
    ).toEqual({
      field: "steps",
      kind: "steps",
      done: ["看到裂痕"],
      current: "告知玛拉",
      left: 1,
    });
    expect(
      v2.panels[0]!.rows[2]!.cells.find((c) => c.field === "steps"),
    ).toEqual({
      field: "steps",
      kind: "steps",
      done: [],
      current: "潜入地下室",
      left: 2,
    });
    const revealedHidden = v2.revealed.find(
      (i) => i.ref === "harbor#hidden-q",
    ) as OtherItem;
    expect(revealedHidden.data.steps).toEqual(["潜入地下室"]);
    const json2 = JSON.stringify(v2);
    expect(json2).not.toContain("换上新镜");
    expect(json2).not.toContain("打开铁盒");
    expect(json2).not.toContain("取出密函");

    // Turn 3: lens is finished (3/3) -> current omitted, left=0, auto-reward used!
    await (
      await game.play([{ text: "完成" }])
    ).settled;
    const v3 = game.view();
    expect(
      v3.panels[0]!.rows[1]!.cells.find((c) => c.field === "steps"),
    ).toEqual({
      field: "steps",
      kind: "steps",
      done: ["看到裂痕", "告知玛拉", "换上新镜"],
      left: 0,
    });
    expect(v3.panels[0]!.rows[1]!.button).toEqual({
      text: "领取",
      refusal: "used",
    });
  });

  it("executes button presses atomically under the current turn, persists across reopen, rolls back on undo, and supports once/many & retry after refused reward", async () => {
    const world = makeHarborWorld({
      coinStock: "mara: 2, player: 10",
      badgeStock: "mara: 10, player: 6",
      extraItems: `
  - type: offer
    id: buy-rope
    name: 买绳子
    price: 3
    deal: 玩家给玛拉 3 枚徽章，得到 1 捆绳子
  - type: offer
    id: pay-mara
    name: 预付货款
    deal: 玩家给玛拉 5 枚铜币
  - type: quest
    id: lens
    name: 裂开的镜片
    steps: [发现裂痕]
    reward: 玛拉给玩家 5 枚铜币
`,
      effects: [
        {
          item: "buy-rope",
          field: "deal",
          sentence: "玩家给玛拉 3 枚徽章，得到 1 捆绳子",
          confirmed: true,
          effect: {
            repeat: "many",
            do: [
              {
                give: { thing: "badge", from: "player", to: "mara", count: 3 },
              },
              { give: { thing: "rope", from: "mara", to: "player", count: 1 } },
            ],
          },
        },
        {
          item: "pay-mara",
          field: "deal",
          sentence: "玩家给玛拉 5 枚铜币",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              { give: { thing: "coin", from: "player", to: "mara", count: 5 } },
            ],
          },
        },
        {
          item: "lens",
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
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const library = buildLibrary([world, quests, shop]);

    // Wrap memoryStore to verify each press uses ONE atomic append.
    const inner = memoryStore();
    let appendCalls = 0;
    const store: GameStore = {
      read: (id) => inner.read(id),
      truncate: (id, rev, seq) => inner.truncate(id, rev, seq),
      async append(id, rev, entries) {
        appendCalls++;
        return inner.append(id, rev, entries);
      },
    };

    const host = scriptedModel([
      "开场：你发现了镜片裂痕。",
      "第二回合：玛拉终于凑齐了铜币并把 5 枚铜币递给你。",
    ]);
    const keeper = scriptedModel([
      keep("开场发现裂痕"),
      // Turn 2 keeper tries recording the 5-coin reward that player already claimed by button after Turn 1 -> must NOT double-record!
      keep("第二回合", {
        gives: [
          {
            thing: "coin",
            from: "mara",
            to: "player",
            count: 5,
            why: "奖励",
          },
        ],
      }),
    ]);

    const game = await openGame({
      id: "press-atomic",
      library,
      store,
      models: {
        host,
        keeper,
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
    });
    await (
      await game.start()
    ).settled;

    // After Turn 1: lens step finished, auto reward REFUSED (mara only has 2 coins -> short 3).
    expect(thingsOf(game)).toEqual({ badge: 6, coin: 10 });
    const questRow1 = game
      .view()
      .panels.find((p) => p.view === "quests#board")!
      .rows.find((r) => r.item === "harbor#lens")!;
    expect(questRow1.button).toEqual({
      text: "领取",
      refusal: "lacking",
      lacking: [{ who: "harbor#mara", thing: "harbor#coin", missing: 3 }],
    });

    // Pressing `many` offer TWICE in the same turn works both times, each in 1 atomic append under Turn 1!
    const appendsBefore = appendCalls;
    expect(
      await game.press({ view: "shop#counter", item: "harbor#buy-rope" }),
    ).toEqual({ ok: true });
    expect(appendCalls).toBe(appendsBefore + 1);
    expect(
      await game.press({ view: "shop#counter", item: "harbor#buy-rope" }),
    ).toEqual({ ok: true });
    expect(appendCalls).toBe(appendsBefore + 2);
    expect(thingsOf(game)).toEqual({ coin: 10, rope: 2 });

    // Third press lacks 3 badges -> fails with zero extra log entries!
    const lenBeforeFail = (await inner.read("press-atomic")).entries.length;
    expect(
      await game.press({ view: "shop#counter", item: "harbor#buy-rope" }),
    ).toEqual({
      ok: false,
      refusal: "lacking",
      lacking: [{ who: "player", thing: "harbor#badge", missing: 3 }],
    });
    expect((await inner.read("press-atomic")).entries).toHaveLength(
      lenBeforeFail,
    );

    // Give Mara 5 coins (`once` offer), then repeat press -> `used`!
    expect(
      await game.press({ view: "shop#counter", item: "harbor#pay-mara" }),
    ).toEqual({ ok: true });
    expect(
      await game.press({ view: "shop#counter", item: "harbor#pay-mara" }),
    ).toEqual({ ok: false, refusal: "used" });
    expect(thingsOf(game)).toEqual({ coin: 5, rope: 2 });

    // Now Mara has 7 coins -> claim the previously refused quest reward via button!
    expect(
      await game.press({ view: "quests#board", item: "harbor#lens" }),
    ).toEqual({ ok: true });
    expect(thingsOf(game)).toEqual({ coin: 10, rope: 2 });

    // All button writes live under Turn 1.
    const t1Entries = (await inner.read("press-atomic")).entries;
    expect(t1Entries.every((e) => e.turn === 1)).toBe(true);

    // Reopen save -> button results persist!
    const reopened = await openGame({
      id: "press-atomic",
      library,
      store: inner,
      models: { host, keeper, judge: silentJudge },
    });
    expect(thingsOf(reopened)).toEqual({ coin: 10, rope: 2 });

    // Turn 2: host sees ONLY `# Must happen` (NOT `# Did not take effect` for the superseded refusal!),
    // and keeper trying to record the same 5 coins does NOT double-give!
    await (
      await reopened.play([{ text: "继续" }])
    ).settled;
    const t2User = host.requests[1]!.messages.filter(
      (m) => m.role === "user",
    ).at(-1)!.text;
    expect(t2User).toContain("# Must happen");
    expect(t2User).toContain("裂开的镜片");
    expect(t2User).not.toContain("# Did not take effect");
    expect(thingsOf(reopened)).toEqual({ coin: 10, rope: 2 });

    // Undo to Turn 0 rolls back Turn 1 AND all button presses made in Turn 1!
    await reopened.undo(0);
    expect(reopened.view().turn).toBe(0);
    expect(thingsOf(reopened)).toEqual({ badge: 6, coin: 10 });
  });

  it("covers every refusal code without appending log entries, hides secret shortfalls and guard messages, and handles post-ending end effects", async () => {
    const world = makeHarborWorld({
      coinStock: "mara: 20, player: 10",
      extraItems: `
  - { type: state, id: guarded, name: 受保护值, value: 0 }
  - type: offer
    id: unconf
    name: 未确认商品
    deal: 声望加 1
  - type: offer
    id: cond-only
    name: 条件商品
    deal: 标记为 1 时声望加 1
  - type: offer
    id: guard-blocked
    name: 守卫拒绝商品
    deal: 修改受保护值
  - type: offer
    id: secret-thing-short
    name: 神秘交易甲
    deal: 交付隐藏凭据
  - type: offer
    id: secret-npc-short
    name: 神秘交易乙
    deal: 幕后人支付铜币
  - type: offer
    id: finish-game
    name: 结局一
    deal: 到达结局一
  - type: offer
    id: second-end
    name: 结局二
    deal: 到达结局二
`,
      effects: [
        {
          item: "unconf",
          field: "deal",
          sentence: "声望加 1",
          confirmed: false,
          effect: { repeat: "once", do: [{ add: { score: 1 } }] },
        },
        {
          item: "cond-only",
          field: "deal",
          sentence: "标记为 1 时声望加 1",
          confirmed: true,
          effect: {
            when: { flag: 1 },
            repeat: "once",
            do: [{ add: { score: 1 } }],
          },
        },
        {
          item: "guard-blocked",
          field: "deal",
          sentence: "修改受保护值",
          confirmed: true,
          effect: { repeat: "once", do: [{ set: { guarded: 99 } }] },
        },
        {
          item: "secret-thing-short",
          field: "deal",
          sentence: "交付隐藏凭据",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              {
                give: { thing: "relic", from: "player", to: "mara", count: 2 },
              },
            ],
          },
        },
        {
          item: "secret-npc-short",
          field: "deal",
          sentence: "幕后人支付铜币",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              {
                give: {
                  thing: "coin",
                  from: "phantom",
                  to: "player",
                  count: 5,
                },
              },
            ],
          },
        },
        {
          item: "finish-game",
          field: "deal",
          sentence: "到达结局一",
          confirmed: true,
          effect: { repeat: "once", do: [{ end: "你买下了整座港湾。" }] },
        },
        {
          item: "second-end",
          field: "deal",
          sentence: "到达结局二",
          confirmed: true,
          effect: { repeat: "once", do: [{ end: "第二个结局。" }] },
        },
      ],
    });

    // Guard on a plugin state to test guard refusal text is NEVER leaked to players.
    const guardedPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: gshop",
          "items:",
          "  - { type: state, id: vault, name: 金库, value: 0 }",
          "  - { type: type, id: gitem, fields: { act: effect } }",
          "  - { type: view, id: gv, name: 守卫台, list: gitem, show: [name, act], button: { text: 执行, apply: act } }",
          "  - { type: gitem, id: locked-act, name: 开金库, act: 把金库设为 5 }",
        ].join("\n"),
        "code/index.js": "export default {}",
        [LOCK_FILE]: formatRuleLock({
          rules: [],
          effects: [
            {
              item: "locked-act",
              field: "act",
              sentence: "把金库设为 5",
              confirmed: true,
              effect: { repeat: "once", do: [{ set: { vault: 5 } }] },
            },
          ],
        }),
      }),
    );
    const code = new Map<string, PackageCode>([
      [
        "gshop",
        {
          guard: () => "INTERNAL_SECRET_GUARD_REASON_42",
        },
      ],
    ]);
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const store = memoryStore();
    const game = await openGame({
      id: "refusals",
      library: buildLibrary([world, shop, guardedPlugin], { code }),
      store,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("一")]),
      },
    });
    await (
      await game.start()
    ).settled;

    const seqBefore = (await store.read("refusals")).entries.length;

    expect(
      await game.press({ view: "shop#counter", item: "harbor#unconf" }),
    ).toEqual({ ok: false, refusal: "unconfirmed" });
    expect(
      await game.press({ view: "shop#counter", item: "harbor#cond-only" }),
    ).toEqual({ ok: false, refusal: "condition" });

    // Secret thing shortfall -> plain `refused` with NO `lacking`!
    const secretThingRes = await game.press({
      view: "shop#counter",
      item: "harbor#secret-thing-short",
    });
    expect(secretThingRes).toEqual({ ok: false, refusal: "refused" });
    expect("lacking" in secretThingRes).toBe(false);

    // Secret character shortfall -> plain `refused` with NO `lacking`!
    const secretNpcRes = await game.press({
      view: "shop#counter",
      item: "harbor#secret-npc-short",
    });
    expect(secretNpcRes).toEqual({ ok: false, refusal: "refused" });
    expect("lacking" in secretNpcRes).toBe(false);

    // Guard refusal -> plain `refused`, guard text NEVER leaked in press result or GameView!
    const guardRes = await game.press({
      view: "gshop#gv",
      item: "gshop#locked-act",
    });
    expect(guardRes).toEqual({ ok: false, refusal: "refused" });
    expect(JSON.stringify(guardRes)).not.toContain(
      "INTERNAL_SECRET_GUARD_REASON_42",
    );
    expect(JSON.stringify(game.view())).not.toContain(
      "INTERNAL_SECRET_GUARD_REASON_42",
    );
    expect(JSON.stringify(game.view())).not.toContain("暗影船长");
    expect(JSON.stringify(game.view())).not.toContain("密信");

    // Failed presses appended ZERO entries!
    expect((await store.read("refusals")).entries).toHaveLength(seqBefore);

    // Button `end` takes effect immediately; afterward a second `end` button shows & returns `refused`.
    expect(
      await game.press({ view: "shop#counter", item: "harbor#finish-game" }),
    ).toEqual({ ok: true });
    expect(game.view().ending).toEqual({ turn: 1, text: "你买下了整座港湾。" });
    const secondRow = game
      .view()
      .panels.find((p) => p.view === "shop#counter")!
      .rows.find((r) => r.item === "harbor#second-end")!;
    expect(secondRow.button).toEqual({ text: "成交", refusal: "refused" });
    expect(
      await game.press({ view: "shop#counter", item: "harbor#second-end" }),
    ).toEqual({ ok: false, refusal: "refused" });
  });

  it("enforces queue ordering: waits for in-flight settle, returns unsettled after keeper failure until next play settles, and returns stale when play or undo runs ahead", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: offer
    id: buy-rope
    name: 买绳子
    deal: 玩家给玛拉 3 枚徽章，得到 1 捆绳子
`,
      effects: [
        {
          item: "buy-rope",
          field: "deal",
          sentence: "玩家给玛拉 3 枚徽章，得到 1 捆绳子",
          confirmed: true,
          effect: {
            repeat: "many",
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
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const library = buildLibrary([world, shop]);

    // 1. In-flight settle: view() shows `unsettled`, press() waits for settle to finish then succeeds!
    const gate = deferred<void>();
    const gameWait = await openGame({
      id: "wait-settle",
      library,
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: async () => {
          await gate.promise;
          return {
            text: "",
            toolCalls: [{ id: "k1", name: "record", input: { summary: "一" } }],
          };
        },
      },
    });
    const t1 = await gameWait.start();
    // While Turn 1 settle is still waiting on `gate`, view() reports `unsettled` on the button!
    expect(gameWait.view().panels[0]!.rows[0]!.button).toEqual({
      text: "成交",
      refusal: "unsettled",
    });
    const pressPromise = gameWait.press({
      view: "shop#counter",
      item: "harbor#buy-rope",
    });
    gate.resolve();
    expect(await pressPromise).toEqual({ ok: true });
    await t1.settled;
    expect(thingsOf(gameWait).rope).toBe(1);

    // 2. Keeper fails -> unsettled, balance unchanged; next play settles Turn 1 & Turn 2 -> press works!
    const gameUnsettled = await openGame({
      id: "unsettled-press",
      library,
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。", "第二回合。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down");
          },
          keep("补记一"),
          keep("二"),
        ]),
      },
    });
    const s1 = await (await gameUnsettled.start()).settled;
    expect(s1.ok).toBe(false);
    expect(gameUnsettled.view().panels[0]!.rows[0]!.button).toEqual({
      text: "成交",
      refusal: "unsettled",
    });
    expect(
      await gameUnsettled.press({
        view: "shop#counter",
        item: "harbor#buy-rope",
      }),
    ).toEqual({ ok: false, refusal: "unsettled" });
    expect(thingsOf(gameUnsettled).badge).toBe(6);

    await (
      await gameUnsettled.play([{ text: "继续" }])
    ).settled;
    expect(
      await gameUnsettled.press({
        view: "shop#counter",
        item: "harbor#buy-rope",
      }),
    ).toEqual({ ok: true });
    expect(thingsOf(gameUnsettled).rope).toBe(1);

    // 3. `play` queued ahead of `press` -> `stale`!
    const playGate = deferred<void>();
    let hostCalls = 0;
    const gameStalePlay = await openGame({
      id: "stale-play",
      library,
      store: memoryStore(),
      models: {
        host: async () => {
          hostCalls++;
          if (hostCalls === 2) await playGate.promise;
          return { text: `第 ${hostCalls} 回合。`, toolCalls: [] };
        },
        keeper: scriptedModel([keep("一"), keep("二")]),
      },
    });
    await (
      await gameStalePlay.start()
    ).settled;
    const playP = gameStalePlay.play([{ text: "前进" }]);
    const stalePlayPress = gameStalePlay.press({
      view: "shop#counter",
      item: "harbor#buy-rope",
    });
    playGate.resolve();
    await (
      await playP
    ).settled;
    expect(await stalePlayPress).toEqual({ ok: false, refusal: "stale" });
    expect(thingsOf(gameStalePlay).rope).toBeUndefined();

    // 4. `undo` queued ahead of `press` -> `stale`!
    const undoGate = deferred<void>();
    const rawStore = memoryStore();
    const slowUndoStore: GameStore = {
      read: (id) => rawStore.read(id),
      append: (id, rev, entries) => rawStore.append(id, rev, entries),
      async truncate(id, rev, seq) {
        await undoGate.promise;
        return rawStore.truncate(id, rev, seq);
      },
    };
    const gameStaleUndo = await openGame({
      id: "stale-undo",
      library,
      store: slowUndoStore,
      models: {
        host: scriptedModel(["开场。", "第二回合。"]),
        keeper: scriptedModel([keep("一"), keep("二")]),
      },
    });
    await (
      await gameStaleUndo.start()
    ).settled;
    await (
      await gameStaleUndo.play([{ text: "继续" }])
    ).settled;
    const undoP = gameStaleUndo.undo(1);
    const staleUndoPress = gameStaleUndo.press({
      view: "shop#counter",
      item: "harbor#buy-rope",
    });
    undoGate.resolve();
    await undoP;
    expect(await staleUndoPress).toEqual({ ok: false, refusal: "stale" });
    expect(thingsOf(gameStaleUndo).rope).toBeUndefined();

    // 5. `undo` + `play` queued ahead of `press` (returns to the same turn number!) -> STILL `stale`!
    const abaGate = deferred<void>();
    const rawAba = memoryStore();
    const slowAbaStore: GameStore = {
      read: (id) => rawAba.read(id),
      append: (id, rev, entries) => rawAba.append(id, rev, entries),
      async truncate(id, rev, seq) {
        await abaGate.promise;
        return rawAba.truncate(id, rev, seq);
      },
    };
    const gameAba = await openGame({
      id: "stale-aba",
      library,
      store: slowAbaStore,
      models: {
        host: scriptedModel(["开场。", "旧第二回合。", "新第二回合。"]),
        keeper: scriptedModel([keep("一"), keep("旧二"), keep("新二")]),
      },
    });
    await (
      await gameAba.start()
    ).settled;
    await (
      await gameAba.play([{ text: "旧二" }])
    ).settled;
    const abaUndo = gameAba.undo(1);
    const abaPlay = gameAba.play([{ text: "新二" }]);
    const abaPress = gameAba.press({
      view: "shop#counter",
      item: "harbor#buy-rope",
    });
    abaGate.resolve();
    await abaUndo;
    await (
      await abaPlay
    ).settled;
    expect(gameAba.view().turn).toBe(2);
    expect(await abaPress).toEqual({ ok: false, refusal: "stale" });
    expect(thingsOf(gameAba).rope).toBeUndefined();
  });

  it("chains non-spoiling condition triggers immediately, holds spoiling condition triggers for next turn, and applies button reveal/end directly for next turn host", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: chain-score, when: { flag: 1 }, do: [{ add: { score: 4 } }] }
  - { type: trigger, id: chain-spoil, when: { flag: 1 }, do: [{ reveal: secret-note }] }
  - type: offer
    id: trip-chain
    name: 启动机关
    deal: 把标记设为 1
  - type: offer
    id: direct-reveal-end
    name: 直接揭秘并终局
    deal: 公开密室日记并结束故事
`,
      effects: [
        {
          item: "trip-chain",
          field: "deal",
          sentence: "把标记设为 1",
          confirmed: true,
          effect: { repeat: "once", do: [{ set: { flag: 1 } }] },
        },
        {
          item: "direct-reveal-end",
          field: "deal",
          sentence: "公开密室日记并结束故事",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [{ reveal: "secret-note" }, { end: "真相大白，冒险落幕。" }],
          },
        },
      ],
    });
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const library = buildLibrary([world, shop]);

    // A: Non-spoiling condition trigger fires immediately; spoiling condition trigger is held until Turn 2 start!
    const storeA = memoryStore();
    const hostA = scriptedModel(["开场。", "第二回合：揭晓秘密。"]);
    const gA = await openGame({
      id: "chain-and-spoil",
      library,
      store: storeA,
      models: {
        host: hostA,
        keeper: scriptedModel([keep("一"), keep("二")]),
      },
    });
    await (
      await gA.start()
    ).settled;
    expect(
      await gA.press({ view: "shop#counter", item: "harbor#trip-chain" }),
    ).toEqual({ ok: true });
    expect(gA.view().values["harbor#flag"]).toBe(1);
    expect(gA.view().values["harbor#score"]).toBe(4);
    // Spoiling condition trigger `chain-spoil` is held, NOT revealed yet!
    expect(gA.view().revealed).toEqual([]);
    const stA1 = foldLog((await storeA.read("chain-and-spoil")).entries);
    expect(stA1.triggers.get("harbor#chain-spoil")?.held?.turn).toBe(1);

    // Turn 2 start executes held `chain-spoil` and feeds it into host `# Must happen`!
    await (
      await gA.play([{ text: "继续" }])
    ).settled;
    expect(gA.view().revealed.map((r) => r.ref)).toEqual([
      "harbor#secret-note",
    ]);
    const t2UserA = hostA.requests[1]!.messages.filter(
      (m) => m.role === "user",
    ).at(-1)!.text;
    expect(t2UserA).toContain("# Must happen");
    expect(t2UserA).toContain("密室日记");

    // B: Button's OWN `reveal` and `end` take effect immediately and appear in next turn's host prompt!
    const hostB = scriptedModel(["开场。", "尾声。"]);
    const gB = await openGame({
      id: "direct-reveal-end",
      library,
      store: memoryStore(),
      models: {
        host: hostB,
        keeper: scriptedModel([keep("一"), keep("二")]),
      },
    });
    await (
      await gB.start()
    ).settled;
    expect(
      await gB.press({
        view: "shop#counter",
        item: "harbor#direct-reveal-end",
      }),
    ).toEqual({ ok: true });
    expect(gB.view().revealed.map((r) => r.ref)).toEqual([
      "harbor#secret-note",
    ]);
    expect(gB.view().ending).toEqual({
      turn: 1,
      text: "真相大白，冒险落幕。",
    });
    await (
      await gB.play([{ text: "告别" }])
    ).settled;
    const t2UserB = hostB.requests[1]!.messages.filter(
      (m) => m.role === "user",
    ).at(-1)!.text;
    expect(t2UserB).toContain("# Must happen");
    expect(t2UserB).toContain("密室日记");
    expect(t2UserB).toContain("真相大白，冒险落幕。");
  });

  it("throws on invalid UI press calls (not started, unknown view/item, wrong type, secret item, missing button)", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: quest
    id: no-reward
    name: 无奖任务
    steps: [打招呼]
  - type: quest
    id: secret-q
    name: 隐秘任务
    secret: true
    steps: [打招呼]
    reward: 声望加 1
  - type: offer
    id: buy-rope
    name: 买绳子
    deal: 玩家给玛拉 3 枚徽章，得到 1 捆绳子
`,
      effects: [
        {
          item: "secret-q",
          field: "reward",
          sentence: "声望加 1",
          after: "steps",
          confirmed: true,
          effect: { repeat: "once", do: [{ add: { score: 1 } }] },
        },
        {
          item: "buy-rope",
          field: "deal",
          sentence: "玩家给玛拉 3 枚徽章，得到 1 捆绳子",
          confirmed: true,
          effect: {
            repeat: "many",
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
    const noBtnPlugin = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: readonly",
          "needs: [shop]",
          "items:",
          "  - { type: view, id: list, name: 只读, list: offer, show: [name] }",
        ].join("\n"),
      }),
    );

    const game = await openGame({
      id: "ui-errors",
      library: buildLibrary([world, quests, shop, noBtnPlugin]),
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("一")]),
        judge: silentJudge,
      },
    });

    // Before start (turn 0) -> throws!
    await expect(
      game.press({ view: "shop#counter", item: "harbor#buy-rope" }),
    ).rejects.toThrow(/not started/i);

    await (
      await game.start()
    ).settled;

    // Unknown view
    await expect(
      game.press({ view: "shop#missing", item: "harbor#buy-rope" }),
    ).rejects.toThrow(/Unknown panel view/);

    // View without button
    await expect(
      game.press({ view: "readonly#list", item: "harbor#buy-rope" }),
    ).rejects.toThrow(/has no button/);

    // Unknown item
    await expect(
      game.press({ view: "shop#counter", item: "harbor#nope" }),
    ).rejects.toThrow(/Unknown item/);

    // Secret item
    await expect(
      game.press({ view: "quests#board", item: "harbor#secret-q" }),
    ).rejects.toThrow(/secret/i);

    // Item of wrong type for view
    await expect(
      game.press({ view: "shop#counter", item: "harbor#no-reward" }),
    ).rejects.toThrow(/does not belong/);

    // Item missing optional effect field (no button on that row)
    await expect(
      game.press({ view: "quests#board", item: "harbor#no-reward" }),
    ).rejects.toThrow(/has no "reward" button/);
  });

  it("scopes panel display, press execution, and trigger chaining to the current turn's active packages", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: offer
    id: flip
    name: 翻牌
    deal: 把标记设为 1
`,
      effects: [
        {
          item: "flip",
          field: "deal",
          sentence: "把标记设为 1",
          confirmed: true,
          effect: { repeat: "once", do: [{ set: { flag: 1 } }] },
        },
      ],
    });
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const addon = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: addon",
          "needs: [harbor]",
          "items:",
          "  - { type: state, id: bonus, name: 加分, value: 0 }",
          "  - { type: trigger, id: opening, when: { turn: 1 }, repeat: once, do: [{ add: { bonus: 100 } }] }",
          "  - { type: type, id: card, fields: { act: effect } }",
          "  - { type: view, id: cards, name: 新面板, list: card, show: [name] }",
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    const g1 = await openGame({
      id: "press-current-turn-pkgs",
      library: buildLibrary([world, shop]),
      store,
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("一")]),
      },
    });
    await (
      await g1.start()
    ).settled;

    // Reopen WITH `addon` before Turn 2: Turn 1's view & press MUST stay on `[world, shop]`!
    const g2 = await openGame({
      id: "press-current-turn-pkgs",
      library: buildLibrary([world, shop, addon]),
      store,
      models: {
        host: scriptedModel(["第二回合。"]),
        keeper: scriptedModel([keep("二")]),
      },
    });
    expect(g2.view().panels.map((p) => p.view)).toEqual(["shop#counter"]);
    expect(
      await g2.press({ view: "shop#counter", item: "harbor#flip" }),
    ).toEqual({ ok: true });
    expect(g2.view().values["harbor#flag"]).toBe(1);
    // `addon#opening` (when: turn 1) MUST NOT have fired!
    const entriesAfterPress = (await store.read("press-current-turn-pkgs"))
      .entries;
    expect(
      entriesAfterPress.some(
        (e) =>
          e.event.type === "trigger" && e.event.trigger === "addon#opening",
      ),
    ).toBe(false);

    // Starting Turn 2 enables `addon`: its panel now appears, and bonus stays 0!
    await (
      await g2.play([{ text: "继续" }])
    ).settled;
    expect(g2.view().panels.map((p) => p.view)).toEqual([
      "shop#counter",
      "addon#cards",
    ]);
    expect(g2.view().values["addon#bonus"]).toBe(0);
  });

  it("withholds custom data on unbound revealed OtherItems when the defining type is missing or ambiguous", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: open-q, when: { flag: 1 }, do: [{ reveal: secret-q }] }
  - type: quest
    id: secret-q
    name: 暗藏步骤
    text: 公开描述。
    secret: true
    steps: [步骤甲, 步骤乙, 步骤丙]
    reward: 声望加 1
`,
      effects: [
        {
          item: "secret-q",
          field: "reward",
          sentence: "声望加 1",
          after: "steps",
          confirmed: true,
          effect: { repeat: "once", do: [{ add: { score: 1 } }] },
        },
      ],
    });
    const quests = loadPackage(files({ "package.yaml": QUEST_PLUGIN_YAML }));
    const dupQuests = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: dupq",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event] } }",
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    const g1 = await openGame({
      id: "unbound-revealed-redact",
      library: buildLibrary([world, quests]),
      store,
      models: {
        host: scriptedModel([
          "开场。",
          {
            toolCalls: [
              {
                name: "change",
                input: { changes: [{ state: "flag", set: 1, why: "reveal" }] },
              },
            ],
          },
          settleCall([{ event: "secret-q.steps.1", because: "done A" }]),
          "公开了任务并完成第一步。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await g1.start()
    ).settled;
    await (
      await g1.play([{ text: "行动" }])
    ).settled;
    expect(JSON.stringify(g1.view())).toContain("步骤甲");
    expect(JSON.stringify(g1.view())).toContain("步骤乙");
    expect(JSON.stringify(g1.view())).not.toContain("步骤丙");

    // Reopen WITHOUT type plugin -> custom data withheld (no `步骤丙`), name/text kept!
    const gNoType = await openGame({
      id: "unbound-revealed-redact",
      library: buildLibrary([world]),
      store,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    const noTypeView = gNoType.view();
    expect(JSON.stringify(noTypeView)).not.toContain("步骤丙");
    const revNoType = noTypeView.revealed.find(
      (i) => i.ref === "harbor#secret-q",
    ) as OtherItem;
    expect(revNoType.name).toBe("暗藏步骤");
    expect(revNoType.text).toBe("公开描述。");
    expect(revNoType.data).toEqual({});

    // Reopen WITH ambiguous second type plugin -> still withheld after Turn 3 (where both plugins are active)!
    const gAmb = await openGame({
      id: "unbound-revealed-redact",
      library: buildLibrary([world, quests, dupQuests]),
      store,
      models: {
        host: scriptedModel(["第三回合。"]),
        keeper: scriptedModel([keep("三")]),
      },
    });
    await (
      await gAmb.play([{ text: "继续" }])
    ).settled;
    expect(JSON.stringify(gAmb.view())).not.toContain("步骤丙");
  });

  it("snapshots target view and item before enqueueing press so mutating the request object hits the original items", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: offer
    id: add-score
    name: 加分
    deal: 声望加 1
  - type: offer
    id: buy-rope
    name: 买绳子
    deal: 付 3 枚徽章换 1 捆绳子
`,
      effects: [
        {
          item: "add-score",
          field: "deal",
          sentence: "声望加 1",
          confirmed: true,
          effect: { repeat: "once", do: [{ add: { score: 1 } }] },
        },
        {
          item: "buy-rope",
          field: "deal",
          sentence: "付 3 枚徽章换 1 捆绳子",
          confirmed: true,
          effect: {
            repeat: "many",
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
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const game = await openGame({
      id: "press-snapshot-target",
      library: buildLibrary([world, shop]),
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("一")]),
      },
    });
    await (
      await game.start()
    ).settled;

    const req = { view: "shop#counter", item: "harbor#add-score" };
    const first = game.press(req);
    req.item = "harbor#buy-rope";
    const second = game.press(req);
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });

    expect(game.view().values["harbor#score"]).toBe(1);
    expect(thingsOf(game).badge).toBe(3);
    expect(thingsOf(game).rope).toBe(1);
  });

  it("prevents host and keeper from double-recording an unlocked, well-stocked button transfer on the next turn", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: thing, id: token, name: 代币, stock: { mara: 20, player: 10 } }
  - type: offer
    id: gift
    name: 领代币
    deal: 玛拉给玩家 5 枚代币
`,
      effects: [
        {
          item: "gift",
          field: "deal",
          sentence: "玛拉给玩家 5 枚代币",
          confirmed: true,
          effect: {
            repeat: "once",
            do: [
              {
                give: { thing: "token", from: "mara", to: "player", count: 5 },
              },
            ],
          },
        },
      ],
    });
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const store = memoryStore();
    const host = scriptedModel([
      "开场。",
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "token", from: "mara", to: "player", count: 5 }],
              why: "主持人重报",
            },
          },
        ],
      },
      "玛拉把 5 枚代币递给了你。",
    ]);
    const keeper = scriptedModel([
      keep("一"),
      keep("二", {
        gives: [
          {
            thing: "token",
            from: "mara",
            to: "player",
            count: 5,
            why: "记录员重报",
          },
        ],
      }),
    ]);

    const game = await openGame({
      id: "unlocked-button-no-double",
      library: buildLibrary([world, shop]),
      store,
      models: { host, keeper },
    });
    await (
      await game.start()
    ).settled;
    expect(
      await game.press({ view: "shop#counter", item: "harbor#gift" }),
    ).toEqual({ ok: true });
    expect(thingsOf(game).token).toBe(15);

    await (
      await game.play([{ text: "继续" }])
    ).settled;
    // Host's repeat give was refused; keeper saw unlocked `harbor#token` in its prompt and its repeat was dismissed!
    const hostToolReply = host.requests[2]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(hostToolReply).toMatch(/^Refused:/);
    expect(JSON.stringify(keeper.requests[1]!.messages)).toContain(
      "harbor#token",
    );
    expect(thingsOf(game).token).toBe(15);
    const tokenGives = (
      await store.read("unlocked-button-no-double")
    ).entries.filter(
      (e) =>
        e.event.type === "give" &&
        e.event.gives.some((g) => g.thing === "harbor#token"),
    );
    expect(tokenGives).toHaveLength(1);
  });

  it("redacts revealed OtherItems using the current turn's active packages before new types take effect and after undo", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - { type: trigger, id: open-q, when: { flag: 1 }, do: [{ reveal: secret-q }] }
  - type: quest
    id: secret-q
    name: 暗藏步骤
    text: 公开描述。
    secret: true
    steps: [步骤甲, 步骤乙, 步骤丙]
`,
    });
    const qs = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: qs",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event] } }",
          "  - { type: view, id: board, name: 任务板, list: quest, show: [name, steps] }",
        ].join("\n"),
      }),
    );
    const plain = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: plain",
          "items:",
          "  - { type: type, id: quest, fields: { steps: list } }",
        ].join("\n"),
      }),
    );
    const dup = loadPackage(
      files({
        "package.yaml": [
          "kind: plugin",
          "id: dup",
          "items:",
          "  - { type: type, id: quest, fields: { steps: [event] } }",
        ].join("\n"),
      }),
    );

    const store = memoryStore();
    const g1 = await openGame({
      id: "revealed-turn-pkg-scope",
      library: buildLibrary([world, qs]),
      store,
      models: {
        host: scriptedModel([
          "开场。",
          {
            toolCalls: [
              {
                name: "change",
                input: { changes: [{ state: "flag", set: 1, why: "reveal" }] },
              },
            ],
          },
          settleCall([{ event: "secret-q.steps.1", because: "done A" }]),
          "公开并完成第一步。",
        ]),
        keeper: scriptedModel([keep("一"), keep("二")]),
        judge: silentJudge,
      },
    });
    await (
      await g1.start()
    ).settled;
    await (
      await g1.play([{ text: "行动" }])
    ).settled;

    // A: Swap `qs` -> `plain` (steps: list). Still on Turn 2 (where only `[world, qs]` was active):
    // `plain#quest` MUST NOT bind early or expose `步骤丙`, neither right on reopen nor after play + undo(2)!
    const gPlain = await openGame({
      id: "revealed-turn-pkg-scope",
      library: buildLibrary([world, plain]),
      store,
      models: {
        host: scriptedModel(["第三回合。"]),
        keeper: scriptedModel([keep("三")]),
      },
    });
    const revBeforeT3 = gPlain
      .view()
      .revealed.find((i) => i.ref === "harbor#secret-q") as OtherItem;
    expect(revBeforeT3.definedBy).toBeUndefined();
    expect(revBeforeT3.data).toEqual({});
    expect(JSON.stringify(gPlain.view())).not.toContain("步骤丙");

    await (
      await gPlain.play([{ text: "继续" }])
    ).settled;
    await gPlain.undo(2);
    const revAfterUndo = gPlain
      .view()
      .revealed.find((i) => i.ref === "harbor#secret-q") as OtherItem;
    expect(revAfterUndo.definedBy).toBeUndefined();
    expect(revAfterUndo.data).toEqual({});
    expect(JSON.stringify(gPlain.view())).not.toContain("步骤丙");

    // B: Keep `qs` and add ambiguous `dup`. Still on Turn 2: `revealed` MUST match `panels`
    // (bound to `qs#quest` with `[步骤甲, 步骤乙]`, hiding `步骤丙`); on Turn 3 ambiguity clears `data`.
    const gDup = await openGame({
      id: "revealed-turn-pkg-scope",
      library: buildLibrary([world, qs, dup]),
      store,
      models: {
        host: scriptedModel(["第三回合。"]),
        keeper: scriptedModel([keep("三")]),
      },
    });
    const viewDupT2 = gDup.view();
    expect(viewDupT2.panels).toHaveLength(1);
    const revDupT2 = viewDupT2.revealed.find(
      (i) => i.ref === "harbor#secret-q",
    ) as OtherItem;
    expect(revDupT2.definedBy).toBe("qs#quest");
    expect(revDupT2.data).toEqual({ steps: ["步骤甲", "步骤乙"] });
    expect(JSON.stringify(viewDupT2)).not.toContain("步骤丙");

    await (
      await gDup.play([{ text: "继续" }])
    ).settled;
    const revDupT3 = gDup
      .view()
      .revealed.find((i) => i.ref === "harbor#secret-q") as OtherItem;
    expect(revDupT3.definedBy).toBeUndefined();
    expect(revDupT3.data).toEqual({});
    expect(JSON.stringify(gDup.view())).not.toContain("步骤丙");
  });

  it("omits clickable buttons from panels on turn 0 (before start and after undo(0))", async () => {
    const world = makeHarborWorld({
      extraItems: `
  - type: offer
    id: buy-rope
    name: 买绳子
    deal: 付 3 枚徽章换 1 捆绳子
`,
      effects: [
        {
          item: "buy-rope",
          field: "deal",
          sentence: "付 3 枚徽章换 1 捆绳子",
          confirmed: true,
          effect: {
            repeat: "many",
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
    const shop = loadPackage(files({ "package.yaml": SHOP_PLUGIN_YAML }));
    const game = await openGame({
      id: "turn-zero-no-button",
      library: buildLibrary([world, shop]),
      store: memoryStore(),
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([keep("一")]),
      },
    });

    // Before start (turn 0): panel row exists, but button is omitted!
    expect(game.view().turn).toBe(0);
    expect(game.view().panels[0]!.rows[0]!.button).toBeUndefined();

    await (
      await game.start()
    ).settled;
    expect(game.view().panels[0]!.rows[0]!.button).toEqual({ text: "成交" });

    // After undo(0): button is omitted again, and direct press still rejects!
    await game.undo(0);
    expect(game.view().turn).toBe(0);
    expect(game.view().panels[0]!.rows[0]!.button).toBeUndefined();
    await expect(
      game.press({ view: "shop#counter", item: "harbor#buy-rope" }),
    ).rejects.toThrow(/not started/);
  });
});
