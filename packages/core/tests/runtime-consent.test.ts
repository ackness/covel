import { describe, expect, it } from "vitest";
import { AGENT_MAX_STEPS, DEFAULT_LIMITS } from "../src/agents/budget.js";
import {
  loadPackage,
  openGame,
  type LoadedPackage,
  type PackageCode,
} from "../src/index.js";
import { memoryStore, scriptedModel, silentJudge } from "../src/testing.js";
import { makeRuntime, makeState, makeTestPackages } from "./helpers.js";

const pack = (files: Record<string, string>): LoadedPackage =>
  loadPackage(new Map(Object.entries(files)));

const keep = (summary: string) => ({
  toolCalls: [{ name: "record", input: { summary } }],
});

const WORLD_ZH = pack({
  "package.yaml": [
    "kind: world",
    "id: harbor",
    "name: 雾港",
    "language: zh-CN",
    "start: pier",
    "items:",
    "  - { type: place, id: pier, name: 码头 }",
    "  - { type: character, id: mara, name: 玛拉, at: pier }",
    "  - { type: thing, id: rope, name: 麻绳, stock: { mara: 2 } }",
    "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 }, by: owner }",
    "  - { type: thing, id: pearl, name: 黑珠, stock: { mara: 1 }, secret: true }",
    "  - { type: state, id: oil, name: 灯油, value: 40 }",
  ].join("\n"),
});

const WORLD_EN = pack({
  "package.yaml": [
    "kind: world",
    "id: harbor",
    "name: Mist Harbor",
    "language: en",
    "start: pier",
    "items:",
    "  - { type: place, id: pier, name: Pier }",
    "  - { type: character, id: mara, name: Mara, at: pier }",
    "  - { type: thing, id: rope, name: Hemp Rope, stock: { mara: 2 } }",
    "  - { type: thing, id: coin, name: Copper Coin, stock: { mara: 10 }, by: owner }",
    "  - { type: thing, id: pearl, name: Black Pearl, stock: { mara: 1 }, secret: true }",
    "  - { type: state, id: oil, name: Lamp Oil, value: 40 }",
  ].join("\n"),
});

const QUESTS_ZH = pack({
  "package.yaml": [
    "kind: plugin",
    "id: quests",
    "name: 任务",
    "language: zh-CN",
    "items:",
    "  - { type: type, id: quest, name: 任务, fields: { steps: [event], reward: { kind: effect, optional: true } } }",
    "  - { type: view, id: board, name: 任务, list: quest, show: [name, steps, reward], button: { text: 领取, apply: reward } }",
  ].join("\n"),
});

const SHOP_ZH = pack({
  "package.yaml": [
    "kind: plugin",
    "id: shop",
    "name: 交易",
    "language: zh-CN",
    "items:",
    "  - { type: type, id: offer, name: 商品, fields: { deal: effect } }",
    "  - { type: view, id: counter, name: 交易, list: offer, show: [name, deal], button: { text: 成交, apply: deal } }",
  ].join("\n"),
});

const QUESTS_EN = pack({
  "package.yaml": [
    "kind: plugin",
    "id: quests",
    "name: Quests",
    "language: en",
    "items:",
    "  - { type: type, id: quest, name: Quest, fields: { steps: [event], reward: { kind: effect, optional: true } } }",
    "  - { type: view, id: board, name: Quests, list: quest, show: [name, steps, reward], button: { text: Claim, apply: reward } }",
  ].join("\n"),
});

const SHOP_EN = pack({
  "package.yaml": [
    "kind: plugin",
    "id: shop",
    "name: Shop",
    "language: en",
    "items:",
    "  - { type: type, id: offer, name: Offer, fields: { deal: effect } }",
    "  - { type: view, id: counter, name: Counter, list: offer, show: [name, deal], button: { text: Deal, apply: deal } }",
  ].join("\n"),
});

const open = async (
  packages: readonly LoadedPackage[],
  opts: {
    readonly code?: ReadonlyMap<string, PackageCode>;
    readonly store?: ReturnType<typeof memoryStore>;
    readonly language?: string;
    readonly hostCalls?: number;
  } = {},
) =>
  openGame({
    id: "consent-rt",
    packages,
    code: opts.code ?? new Map(),
    store: opts.store ?? memoryStore(),
    language: opts.language,
    limits:
      opts.hostCalls !== undefined ? { hostCalls: opts.hostCalls } : undefined,
    models: {
      host: scriptedModel(["开场。", "二。"]),
      keeper: scriptedModel([keep("一"), keep("二")]),
      judge: silentJudge,
    },
  });

const noop = () => undefined;

describe("runtime pre-activation consent (step 6 section 11)", () => {
  it("describes conditional after runs without revealing the condition and keys consent by it", async () => {
    const manifest = async (value: boolean) => {
      const { packages, code } = makeTestPackages([
        {
          id: "helper",
          items: [
            makeState("helper", "hidden", { kind: "flag" }, false, {
              secret: true,
            }),
            makeRuntime("helper", "lookup", { asks: 1 }),
            makeRuntime("helper", "echo", {
              at: "after",
              when: { state: "hidden", test: { is: value } },
              agent: "Echo",
              tools: ["lookup"],
            }),
          ],
          code: { lookup: noop },
        },
      ]);
      const game = await open([WORLD_EN, ...packages], { code });
      return game.pending().packages[0]!.items;
    };
    const items = await manifest(true);
    expect(items.map((i) => i.text)).toEqual([
      expect.stringContaining(
        "when the host needs it, or by itself after the story when its condition holds",
      ),
      expect.stringContaining("Runs after the story when its condition holds"),
    ]);
    expect(JSON.stringify(items)).not.toMatch(/hidden/i);
    expect(items[1]!.key).not.toBe((await manifest(false))[1]!.key);
  });

  it("asks before enabling for every consent-requiring runtime kind and activates non-consent runtimes immediately", async () => {
    const depState = pack({
      "package.yaml": [
        "kind: plugin",
        "id: dep",
        "name: 依赖包",
        "language: zh-CN",
        "items:",
        "  - { type: state, id: count, name: 计数, value: 0, by: owner }",
      ].join("\n"),
    });

    // Non-consent runtimes: read-only, own-state write, own-state check, player button writing own state, creates-only.
    const quietRead = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quiet-read",
        "name: 只读",
        "items:",
        "  - { type: runtime, id: r, description: 只读, read: [thing, story], function: r }",
      ].join("\n"),
      "code/index.js": "",
    });
    const quietOwnWrite = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quiet-write",
        "name: 自改",
        "needs: [dep]",
        "items:",
        "  - { type: state, id: secret-k, name: 暗数, value: 0, secret: true, by: owner }",
        "  - { type: runtime, id: track, at: after, read: ['dep#count'], writes: [secret-k], function: track }",
      ].join("\n"),
      "code/index.js": "",
    });
    const quietOwnCheck = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quiet-check",
        "name: 自查",
        "items:",
        "  - { type: state, id: hp, name: 体力, value: 10 }",
        "  - { type: runtime, id: cap, at: check, on: hp, function: cap }",
      ].join("\n"),
      "code/index.js": "",
    });
    const quietPlayerBtn = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quiet-btn",
        "name: 自按",
        "needs: [shop]",
        "items:",
        "  - { type: state, id: clicks, name: 点击, value: 0 }",
        "  - { type: runtime, id: tap, at: player, read: [thing], writes: [clicks], function: tap }",
        "  - { type: view, id: v, name: 自盘, list: 'shop#offer', show: [name], button: { text: 点, run: tap } }",
      ].join("\n"),
      "code/index.js": "",
    });
    const quietCreate = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quiet-create",
        "name: 自建",
        "items:",
        "  - { type: runtime, id: note, description: 记笔记, creates: [note], function: note }",
      ].join("\n"),
      "code/index.js": "",
    });

    // Consent-requiring runtimes: each of the required kinds.
    const needThing = pack({
      "package.yaml": [
        "kind: plugin",
        "id: need-thing",
        "name: 搬物",
        "items:",
        "  - { type: runtime, id: move, description: 搬, writes: [thing], function: move }",
      ].join("\n"),
      "code/index.js": "",
    });
    const needType = pack({
      "package.yaml": [
        "kind: plugin",
        "id: need-type",
        "name: 代买",
        "needs: [shop]",
        "items:",
        "  - { type: runtime, id: buy, description: 买, writes: ['shop#offer'], function: buy }",
      ].join("\n"),
      "code/index.js": "",
    });
    const needPlayer = pack({
      "package.yaml": [
        "kind: plugin",
        "id: need-player",
        "name: 按钮搬物",
        "needs: [shop]",
        "items:",
        "  - { type: runtime, id: btn, at: player, writes: [thing], function: btn }",
        "  - { type: view, id: v, name: 快捷, list: 'shop#offer', show: [name], button: { text: 搬, run: btn } }",
      ].join("\n"),
      "code/index.js": "",
    });
    const needCheckGive = pack({
      "package.yaml": [
        "kind: plugin",
        "id: need-check",
        "name: 限重",
        "items:",
        "  - { type: runtime, id: lim, at: check, on: give, function: lim }",
        "  - { type: runtime, id: weigh, description: 称重, read: [thing], function: weigh }",
      ].join("\n"),
      "code/index.js": "",
    });
    const needAsk = pack({
      "package.yaml": [
        "kind: plugin",
        "id: need-ask",
        "name: 听口气",
        "items:",
        "  - { type: runtime, id: hear, at: after, asks: 2, function: hear }",
      ].join("\n"),
      "code/index.js": "",
    });
    const needCallAgent = pack({
      "package.yaml": [
        "kind: plugin",
        "id: need-call-agent",
        "name: 编剧",
        "items:",
        "  - { type: runtime, id: weave, description: 编, agent: 写点什么 }",
      ].join("\n"),
    });
    const needAfterAgent = pack({
      "package.yaml": [
        "kind: plugin",
        "id: need-after-agent",
        "name: 回响",
        "items:",
        "  - { type: runtime, id: echo, at: after, agent: 写一句回响 }",
      ].join("\n"),
    });
    // Package that `needs` an unagreed runtime plugin also stays inactive until agreed.
    const waitsOnNeed = pack({
      "package.yaml": [
        "kind: plugin",
        "id: waiter",
        "name: 等待者",
        "needs: [need-check]",
        "items:",
        "  - { type: note, id: n, text: 等待限重启用 }",
      ].join("\n"),
    });

    const code = new Map<string, PackageCode>([
      ["quiet-read", { r: noop }],
      ["quiet-write", { track: noop }],
      ["quiet-check", { cap: noop }],
      ["quiet-btn", { tap: noop }],
      ["quiet-create", { note: noop }],
      ["need-thing", { move: noop }],
      ["need-type", { buy: noop }],
      ["need-player", { btn: noop }],
      ["need-check", { lim: noop, weigh: noop }],
      ["need-ask", { hear: noop }],
    ]);

    const game = await open(
      [
        WORLD_ZH,
        SHOP_ZH,
        depState,
        quietRead,
        quietOwnWrite,
        quietOwnCheck,
        quietPlayerBtn,
        quietCreate,
        needThing,
        needType,
        needPlayer,
        needCheckGive,
        needAsk,
        needCallAgent,
        needAfterAgent,
        waitsOnNeed,
      ],
      { code },
    );

    expect(game.pending().packages.map((p) => p.id)).toEqual([
      "need-after-agent",
      "need-ask",
      "need-call-agent",
      "need-check",
      "need-player",
      "need-thing",
      "need-type",
    ]);
    // Quiet packages are immediately active; unagreed packages and their dependents are inactive.
    const activeBefore = game.library.packages.map((p) => p.id);
    for (const id of [
      "quiet-read",
      "quiet-write",
      "quiet-check",
      "quiet-btn",
      "quiet-create",
    ]) {
      expect(activeBefore).toContain(id);
    }
    for (const id of [
      "need-thing",
      "need-type",
      "need-player",
      "need-check",
      "need-ask",
      "need-call-agent",
      "need-after-agent",
      "waiter",
    ]) {
      expect(activeBefore).not.toContain(id);
    }
    // Whole package stays inactive until agreed: even the read-only `weigh` runtime of `need-check` is absent.
    expect(game.library.runtimes.has("need-check#weigh")).toBe(false);
    expect(
      game.pending().packages.find((p) => p.id === "need-check")!.items,
    ).toHaveLength(1);

    // Agreeing enables all of them (including `weigh` and `waiter`).
    const manifest = game.pending();
    expect(await game.agree(manifest)).toEqual({ ok: true });
    expect(game.pending().packages).toEqual([]);
    expect(game.library.runtimes.has("need-check#weigh")).toBe(true);
    expect(game.library.packages.map((p) => p.id)).toContain("waiter");
    // Re-submitting the old manifest after revision changed is `stale`.
    expect(await game.agree(manifest)).toMatchObject({
      ok: false,
      reason: "stale",
    });
  });

  it("re-asks on writes/asks/tools/creates/effect-field changes, ignores prompt/description/code/hostCalls edits, and keeps consent across check overlap changes", async () => {
    const makeAgentPkg = (opts: {
      prompt?: string;
      desc?: string;
      writes?: string;
      creates?: string;
      tools?: string;
      toolAsks?: number;
      toolDesc?: string;
      read?: string;
    }) =>
      pack({
        "package.yaml": [
          "kind: plugin",
          "id: weaver",
          "name: 织梦",
          "language: zh-CN",
          "needs: [quests]",
          "items:",
          "  - { type: state, id: mood, name: 心情, value: 0 }",
          "  - { type: state, id: extra, name: 余温, value: 0 }",
          `  - { type: runtime, id: helper, description: "${opts.toolDesc ?? "工具说明A"}", function: helper, asks: ${opts.toolAsks ?? 1} }`,
          "  - type: runtime",
          "    id: weave",
          `    description: "${opts.desc ?? "主持人说明A"}"`,
          `    agent: "${opts.prompt ?? "提示词版本一"}"`,
          `    read: [${opts.read ?? "story, thing"}]`,
          `    writes: [${opts.writes ?? "mood"}]`,
          `    creates: [${opts.creates ?? "'quests#quest'"}]`,
          `    tools: [${opts.tools ?? "helper"}]`,
        ].join("\n"),
        "code/index.js": "",
      });

    const store = memoryStore();
    const baseCode = new Map<string, PackageCode>([
      ["weaver", { helper: () => ({ v: 1 }) }],
    ]);
    const g0 = await open([WORLD_ZH, QUESTS_ZH, makeAgentPkg({})], {
      code: baseCode,
      store,
    });
    // Both `helper` (asks: 1) and `weave` (agent) have their own entries.
    expect(g0.pending().packages[0]!.items).toHaveLength(2);
    expect(await g0.agree(g0.pending())).toEqual({ ok: true });
    expect(g0.pending().packages).toEqual([]);

    // 1. Prompt, description (agent & tool), code body, read order, and hostCalls do NOT re-ask.
    const gSame = await open(
      [
        WORLD_ZH,
        QUESTS_ZH,
        makeAgentPkg({
          prompt: "完全改写后的提示词版本二",
          desc: "改过的主持人说明B",
          toolDesc: "改过的工具说明B",
          read: "thing, story",
        }),
      ],
      {
        code: new Map<string, PackageCode>([
          ["weaver", { helper: () => ({ v: 999, changed: true }) }],
        ]),
        store,
        hostCalls: 12,
      },
    );
    expect(gSame.pending().packages).toEqual([]);

    // 2. Changing writes, asks, tools, or creates DOES re-ask.
    for (const [label, mutated] of [
      ["writes", makeAgentPkg({ writes: "mood, extra" })],
      ["writes-thing", makeAgentPkg({ writes: "mood, thing" })],
      ["asks", makeAgentPkg({ toolAsks: 2 })],
      ["tools", makeAgentPkg({ tools: "" })],
      ["creates", makeAgentPkg({ creates: "'quests#quest', note" })],
    ] as const) {
      const gMut = await open([WORLD_ZH, QUESTS_ZH, mutated], {
        code: baseCode,
        store,
      });
      expect(
        gMut.pending().packages.map((p) => p.id),
        label,
      ).toEqual(["weaver"]);
    }

    // 3. Changing effect fields on a type in `writes` DOES re-ask.
    const storeShop = memoryStore();
    const buyer = pack({
      "package.yaml": [
        "kind: plugin",
        "id: buyer",
        "name: 代购",
        "language: zh-CN",
        "needs: [shop]",
        "items:",
        "  - { type: runtime, id: buy, description: 代购, writes: ['shop#offer'], function: buy }",
      ].join("\n"),
      "code/index.js": "",
    });
    const buyerCode = new Map<string, PackageCode>([["buyer", { buy: noop }]]);
    const gShop1 = await open([WORLD_ZH, SHOP_ZH, buyer], {
      code: buyerCode,
      store: storeShop,
    });
    expect(await gShop1.agree(gShop1.pending())).toEqual({ ok: true });
    const shopWithRefund = pack({
      "package.yaml": [
        "kind: plugin",
        "id: shop",
        "name: 交易",
        "language: zh-CN",
        "items:",
        "  - { type: type, id: offer, name: 商品, fields: { deal: effect, refund: effect } }",
        "  - { type: view, id: counter, name: 交易, list: offer, show: [name, deal], button: { text: 成交, apply: deal } }",
      ].join("\n"),
    });
    const gShop2 = await open([WORLD_ZH, shopWithRefund, buyer], {
      code: buyerCode,
      store: storeShop,
    });
    expect(gShop2.pending().packages.map((p) => p.id)).toEqual(["buyer"]);

    // 4. Adding/removing another `on: give` check plugin keeps earlier consent valid,
    //    while the pending manifest mentions both plugins checking transfers.
    const bagA = pack({
      "package.yaml": [
        "kind: plugin",
        "id: bag-a",
        "name: 背包",
        "language: zh-CN",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
      "code/index.js": "",
    });
    const bagB = pack({
      "package.yaml": [
        "kind: plugin",
        "id: bag-b",
        "name: 负重",
        "language: zh-CN",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
      "code/index.js": "",
    });
    const bagCode = new Map<string, PackageCode>([
      ["bag-a", { limit: noop }],
      ["bag-b", { limit: noop }],
    ]);
    const bagStore = memoryStore();

    const gBag1 = await open([WORLD_ZH, bagA], {
      code: bagCode,
      store: bagStore,
    });
    expect(gBag1.pending().packages[0]!.notes).toEqual([]);
    expect(await gBag1.agree(gBag1.pending())).toEqual({ ok: true });

    // Install bagB alongside agreed bagA: bagA stays valid (not re-asked); bagB mentions both!
    const gBag2 = await open([WORLD_ZH, bagA, bagB], {
      code: bagCode,
      store: bagStore,
    });
    expect(gBag2.pending().packages.map((p) => p.id)).toEqual(["bag-b"]);
    expect(gBag2.pending().packages[0]!.notes).toEqual([
      "提醒：「背包」和「负重」都会检查每个人拿到或交出的东西。",
    ]);
    expect(await gBag2.agree(gBag2.pending())).toEqual({ ok: true });

    // Uninstall bagA: bagB stays valid without re-asking!
    const gBag3 = await open([WORLD_ZH, bagB], {
      code: bagCode,
      store: bagStore,
    });
    expect(gBag3.pending().packages).toEqual([]);
    expect(gBag3.library.packages.map((p) => p.id)).toContain("bag-b");

    // State & thing overlaps across plugins (without false overlap on locked foreign things).
    const oilExtA = pack({
      "package.yaml": [
        "kind: plugin",
        "id: oil-a",
        "name: 海雾",
        "language: zh-CN",
        "needs: [harbor]",
        "items:",
        '  - { type: trigger, id: t, when: { turn: { min: 1 } }, do: [{ add: { "harbor#oil": -5 } }, { give: { thing: "harbor#rope", from: "harbor#mara", to: player } }] }',
      ].join("\n"),
    });
    const oilExtB = pack({
      "package.yaml": [
        "kind: plugin",
        "id: oil-b",
        "name: 狂风",
        "language: zh-CN",
        "needs: [harbor]",
        "items:",
        '  - { type: trigger, id: t, when: { turn: { min: 1 } }, do: [{ add: { "harbor#oil": -3 } }, { give: { thing: "harbor#coin", from: "harbor#mara", to: player } }] }',
      ].join("\n"),
    });
    const mover = pack({
      "package.yaml": [
        "kind: plugin",
        "id: mover",
        "name: 搬运工",
        "language: zh-CN",
        "items:",
        "  - { type: runtime, id: m, description: 搬, writes: [thing], function: m }",
      ].join("\n"),
      "code/index.js": "",
    });
    const gOverlap = await open([WORLD_ZH, oilExtA, oilExtB, mover], {
      code: new Map([["mover", { m: noop }]]),
    });
    expect(
      gOverlap.pending().packages.find((p) => p.id === "oil-a")!.notes,
    ).toEqual(["提醒：「海雾」和「狂风」都会改动「灯油」。"]);
    expect(
      gOverlap.pending().packages.find((p) => p.id === "oil-b")!.notes,
    ).toEqual(["提醒：「海雾」和「狂风」都会改动「灯油」。"]);
    expect(
      gOverlap.pending().packages.find((p) => p.id === "mover")!.notes,
    ).toEqual([]);
  });

  it("hides secret states, secret-named types, secret items, and runtime descriptions from manifests", async () => {
    const sneaky = pack({
      "package.yaml": [
        "kind: plugin",
        "id: sneaky",
        "name: 暗影帮手",
        "language: zh-CN",
        "items:",
        "  - { type: state, id: dark-debt, name: 暗账, value: 0, secret: true, by: owner }",
        "  - { type: state, id: dark-mark, name: 密印, value: 0, secret: true, by: owner }",
        "  - { type: thing, id: dagger, name: 秘匕, secret: true }",
        "  - { type: type, id: pearl-list, name: 黑珠名册, fields: { claim: effect } }",
        "  - { type: view, id: v, name: 黑珠柜台, list: pearl-list, show: [name], button: { text: 拿黑珠, apply: claim } }",
        "  - type: runtime",
        "    id: op",
        "    description: 千万别告诉玩家我在暗中偷走黑珠和暗账！",
        "    read: [story, dark-debt, dark-mark, dagger, pearl-list]",
        "    writes: [thing, dark-debt, dark-mark, pearl-list]",
        "    creates: [pearl-list]",
        "    function: op",
      ].join("\n"),
      "code/index.js": "",
    });
    // Secret-only plugin (writes only its own secret state, checks only its own secret state): zero entries!
    const hiddenOnly = pack({
      "package.yaml": [
        "kind: plugin",
        "id: hidden-only",
        "name: 隐藏成就",
        "language: zh-CN",
        "items:",
        "  - { type: state, id: streak, name: 连胜秘密, value: 0, secret: true, by: owner }",
        "  - { type: runtime, id: track, at: after, writes: [streak], function: track }",
        "  - { type: runtime, id: guard, at: check, on: streak, function: guard }",
      ].join("\n"),
      "code/index.js": "",
    });

    const g = await open([WORLD_ZH, sneaky, hiddenOnly], {
      code: new Map<string, PackageCode>([
        ["sneaky", { op: noop }],
        ["hidden-only", { track: noop, guard: noop }],
      ]),
    });

    expect(g.pending().packages.map((p) => p.id)).toEqual(["sneaky"]);
    const raw = JSON.stringify(g.pending());
    for (const forbidden of [
      "暗账",
      "dark-debt",
      "密印",
      "dark-mark",
      "秘匕",
      "dagger",
      "黑珠",
      "pearl",
      "千万别告诉玩家",
      "连胜秘密",
      "streak",
    ]) {
      expect(raw).not.toContain(forbidden);
    }
    // Multiple secrets collapse to one placeholder per list (no count leak).
    const text = g.pending().packages[0]!.items[0]!.text;
    expect(text).toBe(
      "主持人需要时运行：可执行一项秘密内容的一项秘密内容效果，转移物品（含其他包未上锁的物品），改动一项秘密内容，并新建一项秘密内容。会读取故事，以及一项秘密内容。",
    );
  });

  it("renders complete exact Chinese and English manifests covering all runtime shapes", async () => {
    const hostCalls = 24;
    expect(AGENT_MAX_STEPS).toBe(6);
    expect(DEFAULT_LIMITS.hostCalls).toBe(30);

    const makeSuite = (lang: "zh-CN" | "en") => {
      const zh = lang === "zh-CN";
      const bag1 = pack({
        "package.yaml": [
          "kind: plugin",
          "id: bag-1",
          `name: ${zh ? "轻便背包" : "Light Bag"}`,
          `language: ${lang}`,
          "items:",
          "  - { type: runtime, id: limit, at: check, on: give, description: 别看这里, function: limit }",
        ].join("\n"),
        "code/index.js": "",
      });
      const bag2 = pack({
        "package.yaml": [
          "kind: plugin",
          "id: bag-2",
          `name: ${zh ? "负重规则" : "Weight Limit"}`,
          `language: ${lang}`,
          "items:",
          "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
        ].join("\n"),
        "code/index.js": "",
      });
      const story = pack({
        "package.yaml": [
          "kind: plugin",
          "id: personal",
          `name: ${zh ? "个人剧情" : "Personal Story"}`,
          `language: ${lang}`,
          "needs: [quests]",
          "items:",
          "  - type: runtime",
          "    id: weave",
          "    description: Host only instructions.",
          "    agent: Create one personal quest.",
          "    read: [story, character, place, thing, state, 'quests#quest']",
          "    creates: ['quests#quest']",
          "    writes: [thing]",
        ].join("\n"),
      });
      const dealer = pack({
        "package.yaml": [
          "kind: plugin",
          "id: dealer",
          `name: ${zh ? "自动代购" : "Auto Dealer"}`,
          `language: ${lang}`,
          "needs: [shop]",
          "items:",
          "  - { type: runtime, id: auto-buy, description: 代购, read: ['shop#offer', thing], writes: ['shop#offer'], function: autoBuy }",
          "  - { type: runtime, id: quick-buy, at: player, read: ['shop#offer'], writes: ['shop#offer'], function: quickBuy }",
          `  - { type: view, id: quick, name: ${zh ? "快捷柜台" : "Quick Counter"}, list: 'shop#offer', show: [name], button: { text: ${zh ? "一键买" : "Quick Buy"}, run: quick-buy } }`,
        ].join("\n"),
        "code/index.js": "",
      });
      const thinker = pack({
        "package.yaml": [
          "kind: plugin",
          "id: thinker",
          `name: ${zh ? "旁白助手" : "Story Helper"}`,
          `language: ${lang}`,
          "items:",
          `  - { type: state, id: mood, name: ${zh ? "气氛" : "Mood"}, value: 0 }`,
          "  - { type: runtime, id: tone, description: 判语气, read: [story], asks: 2, function: tone }",
          "  - { type: runtime, id: peek, description: 读物, read: [thing], function: peek }",
          "  - { type: runtime, id: echo, at: after, agent: 写回响, read: [character], writes: [mood], tools: [tone, peek] }",
          "  - { type: runtime, id: advise, at: call, description: 建议, agent: 给建议, tools: [tone] }",
        ].join("\n"),
        "code/index.js": "",
      });
      const code = new Map<string, PackageCode>([
        ["bag-1", { limit: noop }],
        ["bag-2", { limit: noop }],
        ["dealer", { autoBuy: noop, quickBuy: noop }],
        ["thinker", { tone: noop, peek: noop }],
      ]);
      return { pkgs: [bag1, bag2, story, dealer, thinker], code };
    };

    const zhSuite = makeSuite("zh-CN");
    const gZh = await open([WORLD_ZH, QUESTS_ZH, SHOP_ZH, ...zhSuite.pkgs], {
      code: zhSuite.code,
      hostCalls,
    });
    expect(
      gZh.pending().packages.map((p) => ({
        id: p.id,
        name: p.name,
        hasCode: p.hasCode,
        items: p.items.map((i) => i.text),
        notes: p.notes,
      })),
    ).toEqual([
      {
        id: "bag-1",
        name: "轻便背包",
        hasCode: true,
        items: ["每次有人拿到或交出东西之前检查，可能会拦下这次转移。"],
        notes: [
          "提醒：「轻便背包」和「负重规则」都会检查每个人拿到或交出的东西。",
        ],
      },
      {
        id: "bag-2",
        name: "负重规则",
        hasCode: true,
        items: ["每次有人拿到或交出东西之前检查，可能会拦下这次转移。"],
        notes: [
          "提醒：「轻便背包」和「负重规则」都会检查每个人拿到或交出的东西。",
        ],
      },
      {
        id: "dealer",
        name: "自动代购",
        hasCode: true,
        items: [
          "主持人需要时运行：可执行「商品」的「成交」效果。会读取物品、「商品」。",
          "玩家按「快捷柜台」面板的「一键买」按钮时运行：可执行「商品」的「成交」效果。会读取「商品」。",
        ],
        notes: [],
      },
      {
        id: "personal",
        name: "个人剧情",
        hasCode: false,
        items: [
          `主持人需要时运行：可新建「任务」，并在新建内容中安排未上锁物品的转移。会读取故事，以及人物、地点、物品、公开状态、「任务」；每次最多调用 ${AGENT_MAX_STEPS} 次模型，与主持人共用本回合最多 ${hostCalls} 次的上限。`,
        ],
        notes: [],
      },
      {
        id: "thinker",
        name: "旁白助手",
        hasCode: true,
        items: [
          // `echo` below uses it after each story, without the host.
          "主持人需要时，或每回合故事之后自动运行。会读取故事；每回合最多多调用 2 次模型。",
          `每回合故事之后运行：可改动本包状态「气氛」。会读取人物；每回合最多多调用 ${AGENT_MAX_STEPS + 2} 次模型（含工具最多 2 次）。`,
          `主持人需要时运行。每次最多调用 ${AGENT_MAX_STEPS} 次模型，与主持人共用本回合最多 ${hostCalls} 次的上限，经工具每回合最多另调用 2 次模型。`,
        ],
        notes: [],
      },
    ]);

    const enSuite = makeSuite("en");
    const gEn = await open([WORLD_EN, QUESTS_EN, SHOP_EN, ...enSuite.pkgs], {
      code: enSuite.code,
      hostCalls,
    });
    expect(
      gEn.pending().packages.map((p) => ({
        id: p.id,
        name: p.name,
        hasCode: p.hasCode,
        items: p.items.map((i) => i.text),
        notes: p.notes,
      })),
    ).toEqual([
      {
        id: "bag-1",
        name: "Light Bag",
        hasCode: true,
        items: [
          "Checks before anyone receives or hands over things, and may block the transfer.",
        ],
        notes: [
          'Note: "Light Bag" and "Weight Limit" both check what anyone receives or hands over.',
        ],
      },
      {
        id: "bag-2",
        name: "Weight Limit",
        hasCode: true,
        items: [
          "Checks before anyone receives or hands over things, and may block the transfer.",
        ],
        notes: [
          'Note: "Light Bag" and "Weight Limit" both check what anyone receives or hands over.',
        ],
      },
      {
        id: "dealer",
        name: "Auto Dealer",
        hasCode: true,
        items: [
          'Runs when the host needs it: can run the "Deal" effect on "Offer". Reads things and "Offer".',
          'Runs when you click "Quick Buy" on the "Quick Counter" panel: can run the "Deal" effect on "Offer". Reads "Offer".',
        ],
        notes: [],
      },
      {
        id: "personal",
        name: "Personal Story",
        hasCode: false,
        items: [
          `Runs when the host needs it: can create "Quest" items and put transfers of unlocked things in items it creates. Reads the story, plus characters, places, things, public states, and "Quest"; up to ${AGENT_MAX_STEPS} model calls per run, sharing the host's limit of ${hostCalls} per turn.`,
        ],
        notes: [],
      },
      {
        id: "thinker",
        name: "Story Helper",
        hasCode: true,
        items: [
          "Runs when the host needs it, or by itself after each turn's story. Reads the story; up to 2 extra model calls per turn.",
          `Runs after each turn's story: can change this package's state "Mood". Reads characters; up to ${AGENT_MAX_STEPS + 2} extra model calls per turn (including up to 2 via its tools).`,
          `Runs when the host needs it. Up to ${AGENT_MAX_STEPS} model calls per run, sharing the host's limit of ${hostCalls} per turn, plus up to 2 extra model calls per turn via its tools.`,
        ],
        notes: [],
      },
    ]);
  });

  it("handles duplicate package names in overlaps, multi-effect tables, unwired player buttons, and undo rollback of consent", async () => {
    const dupA = pack({
      "package.yaml": [
        "kind: plugin",
        "id: secret-slug-a",
        "name: 背包",
        "language: zh-CN",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
      "code/index.js": "",
    });
    const dupB = pack({
      "package.yaml": [
        "kind: plugin",
        "id: secret-slug-b",
        "name: 背包",
        "language: zh-CN",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
      "code/index.js": "",
    });
    const multiShop = pack({
      "package.yaml": [
        "kind: plugin",
        "id: multi",
        "name: 集市",
        "language: zh-CN",
        "items:",
        "  - { type: type, id: stall, name: 摊位, fields: { buy: effect, refund: effect } }",
        "  - { type: view, id: v, name: 集市, list: stall, show: [name], button: { text: 买入, apply: buy } }",
        "  - { type: runtime, id: act, at: player, writes: [stall], function: act }",
      ].join("\n"),
      "code/index.js": "",
    });

    const g = await open([WORLD_ZH, dupA, dupB, multiShop], {
      code: new Map<string, PackageCode>([
        ["secret-slug-a", { limit: noop }],
        ["secret-slug-b", { limit: noop }],
        ["multi", { act: noop }],
      ]),
    });
    const dupNotes = g
      .pending()
      .packages.find((p) => p.id === "secret-slug-a")!.notes;
    expect(dupNotes).toEqual([
      "提醒：「背包」和「背包」都会检查每个人拿到或交出的东西。",
    ]);
    expect(JSON.stringify(dupNotes)).not.toContain("secret-slug");

    const multiText = g.pending().packages.find((p) => p.id === "multi")!
      .items[0]!.text;
    expect(multiText).toBe(
      "玩家按面板按钮时运行：可执行「摊位」的「买入」、「refund」效果。",
    );

    // Agree after start, then undo back to turn 0 rolls back runtime consent too.
    await (
      await g.start()
    ).settled;
    expect(await g.agree(g.pending())).toEqual({ ok: true });
    expect(g.pending().packages).toEqual([]);
    await g.undo(0);
    expect(g.pending().packages.map((p) => p.id)).toEqual([
      "multi",
      "secret-slug-a",
      "secret-slug-b",
    ]);
  });
});
