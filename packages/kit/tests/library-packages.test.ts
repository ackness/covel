import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  loadPackage,
  openGame,
  type Game,
  type LoadedPackage,
  type Model,
  type OtherItem,
  type PackageCode,
  type Panel,
  type PanelRow,
  type RuntimeContext,
  type RuntimeFn,
  type TriggerItem,
  type TypeItem,
  type ViewItem,
} from "@covel/core";
import {
  memoryStore,
  scriptedModel,
  silentJudge,
  type ScriptedStep,
} from "@covel/core/testing";
import { checkPackages } from "../src/check.js";
import { runCli } from "../src/cli.js";
import { runPlay, type PlayIO } from "../src/play.js";
import { readPackageDir } from "../src/read-dir.js";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const libDir = (name: string) => path.join(root, "library", name);

// Inline second world so tests work in clean checkouts without gitignored playtest files.
const SECOND_WORLD_FILES = new Map<string, string>([
  [
    "package.yaml",
    `kind: world
id: night-ferry
name: 末班渡轮
language: zh-CN
start: pier
suggests: [covel/quests, covel/shop]
items:
  - { type: place, id: pier, name: 渡口 }
  - { type: place, id: waiting-room, name: 候船室 }
  - { type: character, id: attendant, name: 小满, at: waiting-room }
  - { type: thing, id: money, name: 零钱, stock: { player: 50 }, by: owner }
  - { type: thing, id: ginger-tea, name: 姜茶 }
  - { type: thing, id: ticket-stub, name: 旧票根, stock: { attendant: 1 }, secret: true }
  - type: quest
    id: greet-attendant
    name: 问候售票员
    text: 进候船室跟小满打个招呼。
    steps: [玩家向小满打招呼]
  - type: quest
    id: lost-stub
    name: 旧票根的来历
    secret: true
    steps: [玩家向小满打听停摆挂钟的旧事]
    reward: 小满把旧票根交给玩家
  - type: offer
    id: buy-ginger-tea
    name: 姜茶
    deal: 玩家在候船室时，付给小满 5 块钱，得到一杯姜茶，可以买多次。
`,
  ],
  [
    "covel.lock.yaml",
    `# Written by "covel rules". Change the sentence, not this file.
rules: []
effects:
  - item: lost-stub
    field: reward
    sentence: 小满把旧票根交给玩家
    after: steps
    confirmed: true
    effect:
      repeat: once
      do:
        - give:
            thing: ticket-stub
            from: attendant
            to: player
            count: 1
  - item: buy-ginger-tea
    field: deal
    sentence: 玩家在候船室时，付给小满 5 块钱，得到一杯姜茶，可以买多次。
    confirmed: true
    effect:
      when:
        at:
          who: player
          place: waiting-room
      repeat: many
      do:
        - give:
            thing: money
            from: player
            to: attendant
            count: 5
        - give:
            thing: ginger-tea
            from: none
            to: player
            count: 1
`,
  ],
]);

const call = (name: string, input: unknown): ScriptedStep => ({
  toolCalls: [{ name, input }],
});
const rec = (extra: Record<string, unknown> = {}): ScriptedStep =>
  call("record", { summary: "记下了", ...extra });
const settleStep = (
  events: readonly Record<string, unknown>[] = [],
  held: readonly Record<string, unknown>[] = [],
): ScriptedStep => call("settle", { events, held });

const thingCounts = (game: Game): Record<string, number> =>
  Object.fromEntries(
    game.view().things.map((entry) => [entry.thing.id, entry.count]),
  );

const maraTrust = (game: Game): number =>
  (game.view().values["mist-harbor#trust"] as Record<string, number>)[
    "mist-harbor#mara"
  ]!;

const panelNamed = (game: Game, name: string): Panel => {
  const panel = game.view().panels.find((p) => p.name === name);
  if (!panel) throw new Error(`Panel "${name}" not found`);
  return panel;
};

const rowInPanel = (
  game: Game,
  panelName: string,
  itemRef: string,
): PanelRow => {
  const row = panelNamed(game, panelName).rows.find((r) => r.item === itemRef);
  if (!row) throw new Error(`Row "${itemRef}" not found in "${panelName}"`);
  return row;
};

const pressRow = (game: Game, panelName: string, itemRef: string) =>
  game.press({ view: panelNamed(game, panelName).view, item: itemRef });

async function openPkgs(
  pkgs: readonly LoadedPackage[],
  hostSteps: readonly ScriptedStep[],
  keeperSteps: readonly ScriptedStep[],
  opts: { readonly judge?: Model } = {},
) {
  const library = buildLibrary(pkgs, { code: new Map() });
  expect(library.problems.filter((p) => p.level === "error")).toEqual([]);
  const host = scriptedModel(hostSteps);
  const keeper = scriptedModel(keeperSteps);
  const store = memoryStore();
  const game = await openGame({
    id: "g",
    packages: pkgs,
    code: new Map(),
    store,
    models: { host, keeper, judge: opts.judge ?? silentJudge },
    random: () => 0.5,
  });
  return { game, host, keeper, store, library };
}

const loadDir = (dir: string): LoadedPackage =>
  loadPackage(readPackageDir(dir));

async function settled<T extends { readonly settled: Promise<unknown> }>(
  turnPromise: Promise<T>,
) {
  const turn = await turnPromise;
  expect(await turn.settled).toMatchObject({ ok: true });
  return turn;
}

function makeBufferIO(): { io: PlayIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      interactive: false,
      write: (text) => out.push(text),
      error: (text) => err.push(text),
    },
  };
}

describe("library/ packages", () => {
  it("passes check for mist-harbor alone with zero errors and expected structure", () => {
    const res = checkPackages([libDir("mist-harbor")]);
    expect(res.exitCode).toBe(0);
    expect(res.problems.filter((p) => p.level === "error")).toEqual([]);
    expect(res.problems).toHaveLength(1);
    expect(res.problems[0]?.level).toBe("notice");
    expect(res.problems[0]?.hint).toContain("covel/quests, covel/shop");
    expect(res.library.start).toBe("mist-harbor#arrival");

    const items = [...res.library.items.values()];
    const notes = items.filter((i) => i.type === "note");
    const places = items.filter((i) => i.type === "place");
    const things = items.filter((i) => i.type === "thing");
    const chars = items.filter((i) => i.type === "character");
    const states = items.filter((i) => i.type === "state");
    const triggers = items.filter((i) => i.type === "trigger");
    const others = items.filter((i): i is OtherItem => i.type === "other");

    expect(notes).toHaveLength(4);
    expect(notes.filter((n) => n.secret)).toHaveLength(1);
    expect(places).toHaveLength(3);
    expect(things).toHaveLength(6);
    expect(chars).toHaveLength(3);
    expect(chars.every((c) => c.at !== undefined)).toBe(true);
    expect(states).toHaveLength(3);
    expect(triggers).toHaveLength(2);
    expect(others).toHaveLength(3);
    expect(others.every((o) => o.definedBy === undefined && !o.effects)).toBe(
      true,
    );
    expect(res.library.triggers.size).toBe(2);
    expect(res.output).toContain(
      `mist-harbor: ${items.length} items, 1 notice`,
    );
  });

  it("passes check for covel/weather alone and binds all four weather items", () => {
    const res = checkPackages([libDir("weather")]);
    expect(res.exitCode).toBe(0);
    expect(res.problems).toEqual([]);

    const weathers = [...res.library.items.values()].filter(
      (i) => i.type === "other" && i.definedBy === "covel/weather#weather",
    );
    expect(weathers).toHaveLength(4);
    expect(res.library.items.get("covel/weather#sky")?.type).toBe("state");
    expect(
      [...res.library.items.values()].some((i) => i.type === "playbook"),
    ).toBe(true);
  });

  it("passes check for covel/dice without running code/ and notes that code was not checked", () => {
    const res = checkPackages([libDir("dice")]);
    expect(res.exitCode).toBe(0);
    expect(res.problems).toEqual([]);
    expect(res.output).toContain("covel/dice: 2 items, no problems");
    expect(res.output).toContain("code/ was not run or checked");
  });

  it("checks the verbatim first Code example from packages/core/SPEC.md with covel check --allow-code", async () => {
    const spec = readFileSync(path.join(root, "packages/core/SPEC.md"), "utf8");
    const codeSection = spec.split("## Code\n")[1]!;
    const yamlBlock = codeSection.split("```yaml\n")[1]!.split("```")[0]!;
    const jsBlock = codeSection.split("```js\n")[1]!.split("```")[0]!;
    const tmp = mkdtempSync(path.join(os.tmpdir(), "covel-spec-code-"));
    try {
      mkdirSync(path.join(tmp, "code"));
      writeFileSync(
        path.join(tmp, "package.yaml"),
        "kind: plugin\nid: spec-demo\n",
      );
      writeFileSync(path.join(tmp, "runtimes.yaml"), yamlBlock);
      writeFileSync(path.join(tmp, "code/index.js"), jsBlock);
      const res = await runCli(["check", tmp, "--allow-code"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("spec-demo: 2 items, no problems");
      expect(res.stdout).toContain("runtimes: spec-demo#check");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("loads and runs covel/dice code/index.js check runtime across all four outcomes and records rolls state", async () => {
    const mod = (await import(
      pathToFileURL(path.join(libDir("dice"), "code/index.js")).href
    )) as PackageCode;
    const dicePkg = loadDir(libDir("dice"));
    const lib = buildLibrary([dicePkg], {
      code: new Map([["covel/dice", mod]]),
    });
    expect(lib.problems).toEqual([]);
    const check = lib.runtimes.get("covel/dice#check")!;
    expect(check).toBeDefined();
    expect(lib.items.get("covel/dice#rolls")).toMatchObject({
      type: "state",
      byOwner: true,
      secret: false,
      initial: { turn: 0, points: [], total: 0 },
    });

    let rollsState: Record<string, unknown> = { turn: 0, points: [], total: 0 };
    const rollWith = (
      turn: number,
      roll: number,
      input: Record<string, string | number>,
    ) => {
      const ctx = {
        turn,
        signal: new AbortController().signal,
        random: () => roll,
        get: (name: string) => (name === "rolls" ? rollsState : undefined),
        change: (req: { set?: Record<string, unknown> }) => {
          rollsState = req.set!;
          return rollsState;
        },
      } as unknown as RuntimeContext;
      return (check.fn as RuntimeFn)(input, ctx);
    };

    expect(rollWith(1, 20, { action: "爬塔" })).toEqual({
      roll: 20,
      total: 20,
      target: 12,
      outcome: "great success",
    });
    expect(rollsState).toEqual({ turn: 1, points: [20], total: 1 });
    expect(
      rollWith(1, 12, { action: "稳住船舵", difficulty: "normal" }),
    ).toEqual({
      roll: 12,
      total: 12,
      target: 12,
      outcome: "success",
    });
    expect(rollsState).toEqual({ turn: 1, points: [20, 12], total: 2 });
    expect(
      rollWith(2, 10, { action: "攀上湿阶", difficulty: "normal" }),
    ).toEqual({
      roll: 10,
      total: 10,
      target: 12,
      outcome: "success at a cost",
    });
    expect(rollsState).toEqual({ turn: 2, points: [10], total: 3 });
    expect(
      rollWith(2, 5, { action: "撬开锁扣", difficulty: "hard", bonus: 2 }),
    ).toEqual({
      roll: 5,
      total: 7,
      target: 16,
      outcome: "failure",
    });
    expect(rollsState).toEqual({ turn: 2, points: [10, 5], total: 4 });
  });

  it("plays covel/dice end-to-end: tracks rolls per turn, blocks host edits, exposes rolls to dependent after runtimes, and rewinds on undo", async () => {
    const diceMod = (await import(
      pathToFileURL(path.join(libDir("dice"), "code/index.js")).href
    )) as PackageCode;
    const observerPkg = loadPackage(
      new Map([
        [
          "package.yaml",
          [
            "kind: plugin",
            "id: test/dice-observer",
            "needs: [covel/dice]",
            "items:",
            "  - type: runtime",
            "    id: watch",
            "    at: after",
            "    function: watch",
            "    read: [covel/dice#rolls]",
          ].join("\n"),
        ],
        ["code/index.js", ""],
      ]),
    );
    const observed: unknown[] = [];
    const rollsQueue = [0.95, 0.25, 0.5]; // -> d20 rolls: 20, 6, 11
    let rollIdx = 0;

    const host = scriptedModel([
      "冷雾漫过码头。",
      {
        toolCalls: [
          { name: "check", input: { action: "翻墙" } },
          { name: "check", input: { action: "稳住脚步" } },
          // Host must be refused when trying to edit covel/dice#rolls (by: owner).
          {
            name: "change",
            input: {
              state: "covel/dice#rolls",
              set: { turn: 99, points: [1], total: 99 },
              why: "试图篡改",
            },
          },
        ],
      },
      "你翻过湿墙又稳住脚步。",
      call("check", { action: "撬锁" }),
      "锁舌咔哒一声弹开。",
    ]);
    const keeper = scriptedModel([rec(), rec(), rec()]);
    const game = await openGame({
      id: "dice-e2e",
      packages: [
        loadDir(libDir("mist-harbor")),
        loadDir(libDir("dice")),
        observerPkg,
      ],
      code: new Map<string, PackageCode>([
        ["covel/dice", diceMod],
        [
          "test/dice-observer",
          {
            watch(_input: unknown, ctx: RuntimeContext) {
              observed.push(ctx.get("covel/dice#rolls"));
              return {};
            },
          },
        ],
      ]),
      store: memoryStore(),
      models: { host, keeper, judge: silentJudge },
      random: () => rollsQueue[rollIdx++] ?? 0.5,
    });

    await settled(game.start());
    expect(game.view().values["covel/dice#rolls"]).toEqual({
      turn: 0,
      points: [],
      total: 0,
    });

    await settled(game.play([{ text: "翻墙进灯塔" }]));
    expect(game.view().values["covel/dice#rolls"]).toEqual({
      turn: 2,
      points: [20, 6],
      total: 2,
    });

    await settled(game.play([{ text: "撬开铁盒" }]));
    expect(game.view().values["covel/dice#rolls"]).toEqual({
      turn: 3,
      points: [11],
      total: 3,
    });
    expect(observed).toEqual([
      { turn: 0, points: [], total: 0 },
      { turn: 2, points: [20, 6], total: 2 },
      { turn: 3, points: [11], total: 3 },
    ]);

    await game.undo(2);
    expect(game.view().values["covel/dice#rolls"]).toEqual({
      turn: 2,
      points: [20, 6],
      total: 2,
    });
    host.assertDone();
    keeper.assertDone();
  });

  it("passes check for mist-harbor-weather with --with mist-harbor and weather, and all packages together", async () => {
    const cli = await runCli([
      "check",
      libDir("mist-harbor-weather"),
      "--with",
      libDir("mist-harbor"),
      "--with",
      libDir("weather"),
    ]);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout.split("\n")[0]).toBe(
      "mist-harbor-weather: 3 items, no problems",
    );

    // Without --with, the inactive package still reports its loaded item count
    // and hints to add the missing needs with --with <dir>.
    const alone = checkPackages([libDir("mist-harbor-weather")]);
    expect(alone.exitCode).toBe(1);
    expect(alone.output.split("\n")[0]).toBe(
      "mist-harbor-weather: 3 items, 1 error",
    );
    expect(alone.output).toContain("add it with --with <dir>");
    expect(alone.output).toContain(
      `  ${libDir("mist-harbor-weather")}/package.yaml:6 needs`,
    );

    const four = checkPackages([
      libDir("mist-harbor"),
      libDir("weather"),
      libDir("dice"),
      libDir("mist-harbor-weather"),
    ]);
    expect(four.exitCode).toBe(0);
    expect(four.problems.filter((p) => p.level === "error")).toEqual([]);
    expect(four.library.about("mist-harbor#mara")).toHaveLength(1);
    expect(four.library.about("mist-harbor#pier")).toHaveLength(1);

    const six = checkPackages([
      libDir("mist-harbor"),
      libDir("weather"),
      libDir("dice"),
      libDir("mist-harbor-weather"),
      libDir("quests"),
      libDir("shop"),
      libDir("harbor-fog"),
    ]);
    expect(six.exitCode).toBe(0);
    expect(six.problems).toEqual([]);

    const fogCheck = checkPackages(
      [libDir("harbor-fog")],
      [libDir("mist-harbor")],
    );
    expect(fogCheck.exitCode).toBe(0);
    expect(fogCheck.problems.filter((p) => p.package === "harbor-fog")).toEqual(
      [],
    );
    expect(fogCheck.output.split("\n")[0]).toBe(
      "harbor-fog: 4 items, no problems",
    );
  });

  it("passes check for covel/quests and covel/shop alone with no code and no world names", () => {
    const questsCheck = checkPackages([libDir("quests")]);
    expect(questsCheck.exitCode).toBe(0);
    expect(questsCheck.problems).toEqual([]);
    expect(questsCheck.output).toBe("covel/quests: 3 items, no problems");

    const questType = questsCheck.library.items.get("covel/quests#quest") as
      TypeItem | undefined;
    expect(questType?.type).toBe("type");
    expect(questType?.text.trim().length).toBeGreaterThan(0);
    expect(questType?.fields.steps?.means).toBe("event");
    expect(questType?.fields.steps?.spec.kind).toBe("list");
    expect(questType?.fields.reward?.means).toBe("effect");
    expect(questType?.fields.reward?.optional).toBe(true);

    const finish = questsCheck.library.items.get("covel/quests#finish") as
      TriggerItem | undefined;
    expect(finish?.each).toEqual({
      type: "covel/quests#quest",
      event: "steps",
    });

    const board = questsCheck.library.items.get("covel/quests#board") as
      ViewItem | undefined;
    expect(board?.name).toBe("任务");
    expect(board?.show).toEqual(["name", "text", "steps", "reward"]);
    expect(board?.button).toEqual({ text: "领取", apply: "reward" });

    const shopCheck = checkPackages([libDir("shop")]);
    expect(shopCheck.exitCode).toBe(0);
    expect(shopCheck.problems).toEqual([]);
    expect(shopCheck.output).toBe("covel/shop: 2 items, no problems");

    const offerType = shopCheck.library.items.get("covel/shop#offer") as
      TypeItem | undefined;
    expect(offerType?.type).toBe("type");
    expect(offerType?.text.trim().length).toBeGreaterThan(0);
    expect(offerType?.fields.deal?.means).toBe("effect");

    const counter = shopCheck.library.items.get("covel/shop#counter") as
      ViewItem | undefined;
    expect(counter?.name).toBe("交易");
    expect(counter?.show).toEqual(["name", "text", "deal"]);
    expect(counter?.button).toEqual({ text: "成交", apply: "deal" });

    // Neither plugin carries code/ nor mentions any world, character, place, or item from worlds.
    const worldTokens = [
      "mist-harbor",
      "mist",
      "harbor",
      "雾港",
      "玛拉",
      "林澄",
      "阿七",
      "灯塔",
      "码头",
      "铜币",
      "货单",
      "折射镜",
      "精炼灯油",
      "浸油麻绳",
      "last-ferry",
      "night-ferry",
      "ferry",
      "渡轮",
      "白鹭",
      "候船",
      "老葛",
      "小满",
      "何峻",
      "姜茶",
      "船笛",
    ];
    for (const dir of [libDir("quests"), libDir("shop")]) {
      const files = readPackageDir(dir);
      expect(loadPackage(files).hasCode).toBe(false);
      expect([...files.keys()].some((f) => f.startsWith("code/"))).toBe(false);
      const source = [...files.values()].join("\n").toLowerCase();
      for (const token of worldTokens) {
        expect(source, `${dir} must not mention "${token}"`).not.toContain(
          token,
        );
      }
    }
  });

  it("plays both worlds without plugins with zero errors and unchanged behavior", async () => {
    const harbor = await openPkgs(
      [loadDir(libDir("mist-harbor"))],
      [
        "冷雾漫过码头的湿石阶。",
        settleStep([{ event: "mist-harbor#alone-upstairs" }]),
        "你独自登上三层，头顶传来铜箍轻响。",
      ],
      [rec(), rec()],
    );
    await settled(harbor.game.start());
    await settled(harbor.game.play([{ text: "独自登上灯塔顶层" }]));

    expect(harbor.game.view().panels).toEqual([]);
    expect(harbor.game.view().notices).toEqual([]);
    expect(harbor.game.view().values["mist-harbor#lamp-oil"]).toBe(40);
    expect(thingCounts(harbor.game)).toEqual({ "copper-coin": 5 });
    const harborTriggers = (await harbor.store.read("g")).entries
      .filter((e) => e.event.type === "trigger")
      .map((e) => (e.event.type === "trigger" ? e.event.trigger : ""));
    expect(harborTriggers).toEqual(["mist-harbor#alone-upstairs"]);
    harbor.host.assertDone();
    harbor.keeper.assertDone();

    const ferryPkg = loadPackage(SECOND_WORLD_FILES);
    const ferryAloneLib = buildLibrary([ferryPkg], { code: new Map() });
    expect(ferryAloneLib.problems.filter((p) => p.level === "error")).toEqual(
      [],
    );
    const teaItem = ferryAloneLib.items.get("night-ferry#buy-ginger-tea") as
      OtherItem | undefined;
    expect(teaItem?.definedBy).toBeUndefined();
    expect(teaItem?.effects).toBeUndefined();

    const ferry = await openPkgs(
      [ferryPkg],
      [
        "江雾很重，末班渡轮还停在渡口边。",
        call("move", { who: "player", to: "waiting-room" }),
        "你走进候船室，看见墙上的挂钟停在九点四十。",
      ],
      [rec(), rec()],
    );
    await settled(ferry.game.start());
    await settled(ferry.game.play([{ text: "走进候船室" }]));
    expect(ferry.game.view().panels).toEqual([]);
    expect(ferry.game.view().notices).toEqual([]);
    expect(ferry.game.view().place?.id).toBe("waiting-room");
    expect(thingCounts(ferry.game)).toEqual({ money: 50 });
    ferry.host.assertDone();
    ferry.keeper.assertDone();
  });

  it("runs mist-harbor with covel/quests and covel/shop: completes 2-step quest for reward, hides secret quest from all player outputs until done, and rewinds on undo", async () => {
    const check = checkPackages(
      [libDir("mist-harbor")],
      [libDir("quests"), libDir("shop")],
    );
    expect(check.exitCode).toBe(0);
    expect(check.problems).toEqual([]);

    const secretTokens = [
      "礁窝旧账",
      "back-cliff-ledger",
      "半本旧货单",
      "half-manifest",
      "引灯痕迹",
    ];
    const judge: Model = async (req) => {
      const text = req.messages.at(-1)?.text ?? "";
      const eventsBlock = text.split("# Events")[1] ?? "";
      const lines = eventsBlock
        .split("\n")
        .filter((line) => /^\d+\. /.test(line));
      const sawCliff = text.includes("你拿着盐仓后崖的痕迹当面质问了林澄。");
      return {
        text: "",
        toolCalls: [
          {
            id: "j1",
            name: "verdict",
            input: {
              verdicts: lines.map((line, i) => ({
                event: i + 1,
                answer:
                  sawCliff && line.startsWith(`${i + 1}. 玩家查出盐仓后崖`)
                    ? "yes"
                    : "no",
                paragraph: 1,
              })),
            },
          },
        ],
      };
    };

    const { game, host, keeper } = await openPkgs(
      [
        loadDir(libDir("mist-harbor")),
        loadDir(libDir("quests")),
        loadDir(libDir("shop")),
      ],
      [
        "冷雾漫过码头的湿石阶。",
        settleStep([{ event: "mist-harbor#cracked-lens.steps.1" }]),
        "你借着风灯看见折射镜西南角有道斜裂。",
        settleStep([{ event: "mist-harbor#cracked-lens.steps.2" }]),
        "你把斜裂的事告诉了玛拉。",
        settleStep(),
        "你拿着盐仓后崖的痕迹当面质问了林澄。",
        settleStep(
          [],
          [{ event: "mist-harbor#back-cliff-ledger.steps.1", happened: true }],
        ),
        "林澄沉默片刻，从袖袋里摸出了旧纸册。",
      ],
      [rec(), rec(), rec(), rec(), rec()],
      { judge },
    );

    await settled(game.start());
    expect(panelNamed(game, "任务").rows.map((r) => r.item)).toEqual([
      "mist-harbor#cracked-lens",
    ]);
    const initialRow = rowInPanel(game, "任务", "mist-harbor#cracked-lens");
    expect(initialRow.button?.refusal).toBe("unfinished");
    expect(initialRow.cells.find((c) => c.kind === "steps")).toMatchObject({
      done: [],
      current: "玩家亲眼看到灯塔顶层折射镜上的裂痕",
      left: 1,
    });
    expect(
      rowInPanel(game, "交易", "mist-harbor#buy-hemp-rope").button?.refusal,
    ).toBe("condition");

    // Secret quest must not appear in any player-facing view or keeper context before completion.
    const beforeComplete =
      JSON.stringify(game.view()) + JSON.stringify(keeper.requests);
    for (const token of secretTokens) {
      expect(beforeComplete).not.toContain(token);
    }

    // Step 1 advances progress without granting reward yet.
    await settled(game.play([{ text: "查看顶层折射镜" }]));
    expect(
      rowInPanel(game, "任务", "mist-harbor#cracked-lens").cells.find(
        (c) => c.kind === "steps",
      ),
    ).toMatchObject({
      done: ["玩家亲眼看到灯塔顶层折射镜上的裂痕"],
      current: "玩家把折射镜裂痕的事告诉玛拉",
      left: 0,
    });
    expect(thingCounts(game)).toEqual({ "copper-coin": 5 });

    // Step 2 completes the quest, emits notice, and automatically grants Mara's reward.
    await settled(game.play([{ text: "把裂痕告诉玛拉" }]));
    expect(game.view().notices.map((n) => n.text)).toEqual([
      "完成「裂开的折射镜」",
    ]);
    expect(thingCounts(game)).toEqual({
      "copper-coin": 5,
      "refined-oil": 1,
    });
    expect(maraTrust(game)).toBe(1);
    expect(
      rowInPanel(game, "任务", "mist-harbor#cracked-lens").button?.refusal,
    ).toBe("used");

    // Turn 4: judge catches the secret quest after the story -> held; still invisible to player and keeper!
    await settled(game.play([{ text: "去后崖查问林澄" }]));
    const whileHeld =
      JSON.stringify(game.view()) + JSON.stringify(keeper.requests);
    for (const token of secretTokens) {
      expect(whileHeld).not.toContain(token);
    }

    // Turn 5: host confirms the held secret quest -> revealed, noticed, listed, and rewarded.
    await settled(game.play([{ text: "等林澄回应" }]));
    expect(game.view().revealed.map((i) => i.id)).toContain(
      "back-cliff-ledger",
    );
    expect(game.view().notices.map((n) => n.text)).toContain(
      "完成「礁窝旧账」",
    );
    expect(panelNamed(game, "任务").rows.map((r) => r.item)).toEqual([
      "mist-harbor#cracked-lens",
      "mist-harbor#back-cliff-ledger",
    ]);
    expect(thingCounts(game)).toEqual({
      "copper-coin": 5,
      "refined-oil": 1,
      "half-manifest": 1,
    });

    // Reverse-order undo restores secret secrecy, quest progress, trust, notices, and inventory.
    await game.undo(4);
    expect(thingCounts(game)).toEqual({
      "copper-coin": 5,
      "refined-oil": 1,
    });
    expect(game.view().revealed).toEqual([]);
    expect(panelNamed(game, "任务").rows.map((r) => r.item)).toEqual([
      "mist-harbor#cracked-lens",
    ]);

    await game.undo(2);
    expect(thingCounts(game)).toEqual({ "copper-coin": 5 });
    expect(maraTrust(game)).toBe(0);
    expect(game.view().notices).toEqual([]);
    expect(
      rowInPanel(game, "任务", "mist-harbor#cracked-lens").button?.refusal,
    ).toBe("unfinished");

    await game.undo(1);
    expect(
      rowInPanel(game, "任务", "mist-harbor#cracked-lens").cells.find(
        (c) => c.kind === "steps",
      ),
    ).toMatchObject({ done: [], left: 1 });
    host.assertDone();
    keeper.assertDone();

    // Terminal UI (/panels, /state, /log) also never leaks the secret quest before completion.
    const buf = makeBufferIO();
    const playRes = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("quests"), libDir("shop")],
      say: ["/panels", "/state", "/log", "/quit"],
      models: {
        host: scriptedModel(["冷雾漫过码头的湿石阶。"]),
        keeper: scriptedModel([rec()]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(playRes.exitCode).toBe(0);
    const terminalOut = buf.out.join("\n");
    expect(terminalOut).toContain("任务");
    expect(terminalOut).toContain("裂开的折射镜");
    expect(terminalOut).toContain("交易");
    // The player reads the price and the reward before pressing anything.
    expect(terminalOut).toContain("付给林澄 3 枚铜币，得到一捆浸油麻绳");
    expect(terminalOut).toContain("玛拉给玩家一壶精炼灯油");
    for (const token of secretTokens) {
      expect(terminalOut).not.toContain(token);
    }
  });

  it("handles reward shortfall, manual claim once, shop buying with insufficient funds, and reverse-order undo in mist-harbor", async () => {
    const maraOilShortfall = [
      {
        who: "mist-harbor#mara",
        thing: "mist-harbor#refined-oil",
        missing: 1,
      },
    ];
    const playerCoinShortfall = [
      { who: "player", thing: "mist-harbor#copper-coin", missing: 1 },
    ];

    const { game, host, keeper } = await openPkgs(
      [
        loadDir(libDir("mist-harbor")),
        loadDir(libDir("quests")),
        loadDir(libDir("shop")),
      ],
      [
        "冷雾漫过码头的湿石阶。",
        // Turn 2: Mara temporarily puts refined-oil aside in the lighthouse before quest completion.
        settleStep(),
        call("give", {
          gives: [
            {
              thing: "refined-oil",
              from: "mara",
              to: "lighthouse",
              count: 1,
            },
          ],
          why: "玛拉把油壶暂放在塔室架上",
        }),
        settleStep([
          { event: "mist-harbor#cracked-lens.steps.1" },
          { event: "mist-harbor#cracked-lens.steps.2" },
        ]),
        "玛拉听完你的汇报，摸了摸架子才想起油壶放在楼上。",
        // Turn 3: Mara takes refined-oil back, and player walks to the pier to shop.
        settleStep(),
        call("give", {
          gives: [
            {
              thing: "refined-oil",
              from: "lighthouse",
              to: "mara",
              count: 1,
            },
          ],
          why: "玛拉取回精炼灯油",
        }),
        call("move", { who: "player", to: "pier" }),
        "玛拉拿回了油壶；你下塔走到湿木码头与盐仓。",
      ],
      [rec(), rec(), rec()],
    );

    await settled(game.start());
    // Buying before arriving at the pier is refused with "condition" and changes nothing.
    expect(await pressRow(game, "交易", "mist-harbor#buy-hemp-rope")).toEqual({
      ok: false,
      refusal: "condition",
    });
    expect(thingCounts(game)).toEqual({ "copper-coin": 5 });

    // Turn 2: Mara lacks refined-oil -> quest finishes & notices anyway, reward waits intact (all-or-nothing).
    await settled(game.play([{ text: "查清裂镜并告诉玛拉" }]));
    expect(game.view().notices.map((n) => n.text)).toEqual([
      "完成「裂开的折射镜」",
    ]);
    expect(
      rowInPanel(game, "任务", "mist-harbor#cracked-lens").cells.find(
        (c) => c.kind === "steps",
      ),
    ).toMatchObject({
      done: [
        "玩家亲眼看到灯塔顶层折射镜上的裂痕",
        "玩家把折射镜裂痕的事告诉玛拉",
      ],
      left: 0,
    });
    expect(thingCounts(game)).toEqual({ "copper-coin": 5 });
    expect(maraTrust(game)).toBe(0);
    expect(rowInPanel(game, "任务", "mist-harbor#cracked-lens").button).toEqual(
      {
        text: "领取",
        refusal: "lacking",
        lacking: maraOilShortfall,
      },
    );
    expect(await pressRow(game, "任务", "mist-harbor#cracked-lens")).toEqual({
      ok: false,
      refusal: "lacking",
      lacking: maraOilShortfall,
    });

    // Turn 3: Mara regains refined-oil -> player claims once via button; then buys rope at pier until short of coins.
    await settled(game.play([{ text: "等玛拉取回油壶，再去码头" }]));
    expect(rowInPanel(game, "任务", "mist-harbor#cracked-lens").button).toEqual(
      { text: "领取" },
    );
    expect(await pressRow(game, "任务", "mist-harbor#cracked-lens")).toEqual({
      ok: true,
    });
    expect(thingCounts(game)).toEqual({
      "copper-coin": 5,
      "refined-oil": 1,
    });
    expect(maraTrust(game)).toBe(1);
    // Pressing "领取" a second time is refused as "used" and does not pay twice.
    expect(await pressRow(game, "任务", "mist-harbor#cracked-lens")).toEqual({
      ok: false,
      refusal: "used",
    });
    expect(thingCounts(game)).toEqual({
      "copper-coin": 5,
      "refined-oil": 1,
    });

    // Buy hemp-rope once (5 -> 2 coins), then second attempt is refused for lacking 1 coin and changes nothing.
    expect(
      rowInPanel(game, "交易", "mist-harbor#buy-hemp-rope").button,
    ).toEqual({ text: "成交" });
    expect(await pressRow(game, "交易", "mist-harbor#buy-hemp-rope")).toEqual({
      ok: true,
    });
    expect(thingCounts(game)).toEqual({
      "copper-coin": 2,
      "refined-oil": 1,
      "hemp-rope": 1,
    });
    expect(
      rowInPanel(game, "交易", "mist-harbor#buy-hemp-rope").button,
    ).toEqual({
      text: "成交",
      refusal: "lacking",
      lacking: playerCoinShortfall,
    });
    expect(await pressRow(game, "交易", "mist-harbor#buy-hemp-rope")).toEqual({
      ok: false,
      refusal: "lacking",
      lacking: playerCoinShortfall,
    });
    expect(thingCounts(game)).toEqual({
      "copper-coin": 2,
      "refined-oil": 1,
      "hemp-rope": 1,
    });

    // Reverse-order undo rewinds Turn 3's claim and purchase, then Turn 2's quest completion.
    await game.undo(2);
    expect(thingCounts(game)).toEqual({ "copper-coin": 5 });
    expect(maraTrust(game)).toBe(0);
    expect(
      rowInPanel(game, "任务", "mist-harbor#cracked-lens").button?.refusal,
    ).toBe("lacking");
    expect(
      rowInPanel(game, "交易", "mist-harbor#buy-hemp-rope").button?.refusal,
    ).toBe("condition");

    await game.undo(1);
    expect(game.view().notices).toEqual([]);
    expect(
      rowInPanel(game, "任务", "mist-harbor#cracked-lens").button?.refusal,
    ).toBe("unfinished");
    expect(thingCounts(game)).toEqual({ "copper-coin": 5 });
    host.assertDone();
    keeper.assertDone();
  });

  it("runs a second independent world with covel/quests and covel/shop: optional-reward quest, hidden secret quest, repeatable trade until broke, and undo", async () => {
    const ferryPkg = loadPackage(SECOND_WORLD_FILES);
    const moneyShortfall = [
      { who: "player", thing: "night-ferry#money", missing: 5 },
    ];
    const { game, host, keeper } = await openPkgs(
      [ferryPkg, loadDir(libDir("quests")), loadDir(libDir("shop"))],
      [
        "江雾很重，你站在渡口边。",
        call("move", { who: "player", to: "waiting-room" }),
        settleStep([{ event: "night-ferry#greet-attendant.steps.1" }]),
        "你推门走进候船室跟小满打招呼，她正在炉边温着姜茶。",
        settleStep([{ event: "night-ferry#lost-stub.steps.1" }]),
        "小满听你提起挂钟，低头把一张旧票根递了过来。",
      ],
      [rec(), rec(), rec()],
    );

    await settled(game.start());
    // Optional-reward quest appears with no claim button; secret quest stays completely hidden.
    expect(panelNamed(game, "任务").rows.map((r) => r.item)).toEqual([
      "night-ferry#greet-attendant",
    ]);
    expect(
      rowInPanel(game, "任务", "night-ferry#greet-attendant").button,
    ).toBeUndefined();
    const beforeSecret =
      JSON.stringify(game.view()) + JSON.stringify(keeper.requests);
    for (const token of ["旧票根", "lost-stub", "ticket-stub"]) {
      expect(beforeSecret).not.toContain(token);
    }

    // Buying outside waiting-room is refused with "condition" and changes nothing.
    expect(
      rowInPanel(game, "交易", "night-ferry#buy-ginger-tea").button,
    ).toEqual({ text: "成交", refusal: "condition" });
    expect(await pressRow(game, "交易", "night-ferry#buy-ginger-tea")).toEqual({
      ok: false,
      refusal: "condition",
    });
    expect(thingCounts(game)).toEqual({ money: 50 });

    // Turn 2: move to waiting-room, complete no-reward quest, and buy 10 ginger teas until money runs out.
    await settled(game.play([{ text: "进候船室跟小满打招呼" }]));
    expect(game.view().notices.map((n) => n.text)).toEqual([
      "完成「问候售票员」",
    ]);
    expect(
      rowInPanel(game, "交易", "night-ferry#buy-ginger-tea").button,
    ).toEqual({ text: "成交" });
    for (let i = 1; i <= 10; i++) {
      expect(
        await pressRow(game, "交易", "night-ferry#buy-ginger-tea"),
      ).toEqual({ ok: true });
      const expected: Record<string, number> = { "ginger-tea": i };
      if (50 - i * 5 > 0) expected.money = 50 - i * 5;
      expect(thingCounts(game)).toEqual(expected);
    }
    expect(
      rowInPanel(game, "交易", "night-ferry#buy-ginger-tea").button,
    ).toEqual({
      text: "成交",
      refusal: "lacking",
      lacking: moneyShortfall,
    });
    expect(await pressRow(game, "交易", "night-ferry#buy-ginger-tea")).toEqual({
      ok: false,
      refusal: "lacking",
      lacking: moneyShortfall,
    });
    expect(thingCounts(game)).toEqual({ "ginger-tea": 10 });

    // Turn 3: secret quest completes -> revealed, noticed, and grants secret ticket-stub.
    await settled(game.play([{ text: "向小满打听挂钟的旧事" }]));
    expect(game.view().notices.map((n) => n.text)).toEqual([
      "完成「问候售票员」",
      "完成「旧票根的来历」",
    ]);
    expect(thingCounts(game)).toEqual({ "ginger-tea": 10, "ticket-stub": 1 });
    expect(panelNamed(game, "任务").rows.map((r) => r.item)).toEqual([
      "night-ferry#greet-attendant",
      "night-ferry#lost-stub",
    ]);

    // Reverse-order undo rewinds secret quest, then purchases and quest progress.
    await game.undo(2);
    expect(thingCounts(game)).toEqual({ "ginger-tea": 10 });
    expect(panelNamed(game, "任务").rows.map((r) => r.item)).toEqual([
      "night-ferry#greet-attendant",
    ]);

    await game.undo(1);
    expect(game.view().place?.id).toBe("pier");
    expect(thingCounts(game)).toEqual({ money: 50 });
    expect(game.view().notices).toEqual([]);
    expect(
      rowInPanel(game, "交易", "night-ferry#buy-ginger-tea").button?.refusal,
    ).toBe("condition");
    host.assertDone();
    keeper.assertDone();
  });
});
