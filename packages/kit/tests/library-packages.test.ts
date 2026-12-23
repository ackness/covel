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
  type DecisionModel,
  type Game,
  type GameStore,
  type LoadedPackage,
  type Model,
  type ModelRequest,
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

const loadCode = async (dir: string): Promise<PackageCode> => ({
  ...((await import(
    pathToFileURL(path.join(dir, "code/index.js")).href
  )) as PackageCode),
});

const diceRollCalls = (count: number, prefix: string): ScriptedStep => ({
  toolCalls: Array.from({ length: count }, (_, i) => ({
    name: "check",
    input: { action: `${prefix}-${i + 1}` },
  })),
});

const d20Random = (faces: readonly number[]): (() => number) => {
  let i = 0;
  return () => {
    const face = faces[i++];
    if (face === undefined) throw new Error("unexpected extra random call");
    return (face - 0.5) / 20;
  };
};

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

  it("checks the verbatim function and agent examples from packages/core/SPEC.md Runtimes section", async () => {
    const spec = readFileSync(path.join(root, "packages/core/SPEC.md"), "utf8");
    const runtimesSection = spec.split("## Runtimes\n")[1]!;
    const yamlBlocks = [...runtimesSection.matchAll(/```yaml\n([\s\S]*?)```/g)];
    const fnYaml = yamlBlocks[0]![1]!;
    // The second agent goes next to the first one
    const agentYaml =
      yamlBlocks[1]![1]! + yamlBlocks[2]![1]!.replace(/^(?=.)/gm, "  ");
    const jsBlock = runtimesSection.split("```js\n")[1]!.split("```")[0]!;
    const tmp = mkdtempSync(path.join(os.tmpdir(), "covel-spec-runtimes-"));
    try {
      const fnDir = path.join(tmp, "fn-demo");
      mkdirSync(path.join(fnDir, "code"), { recursive: true });
      writeFileSync(
        path.join(fnDir, "package.yaml"),
        "kind: plugin\nid: spec-demo\n",
      );
      writeFileSync(path.join(fnDir, "runtimes.yaml"), fnYaml);
      writeFileSync(path.join(fnDir, "code/index.js"), jsBlock);
      const fnRes = await runCli(["check", fnDir, "--allow-code"]);
      expect(fnRes.exitCode).toBe(0);
      expect(fnRes.stdout).toContain("spec-demo: 2 items, no problems");
      expect(fnRes.stdout).toContain("runtimes: spec-demo#check");

      const agentDir = path.join(tmp, "agent-demo");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(path.join(agentDir, "package.yaml"), agentYaml);
      const agentRes = await runCli([
        "check",
        agentDir,
        "--with",
        libDir("quests"),
      ]);
      expect(agentRes.exitCode).toBe(0);
      expect(agentRes.stdout).toContain(
        "covel/personal-story: 5 items, no problems",
      );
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
          { name: "settle", input: {} },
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
      {
        toolCalls: [
          { name: "settle", input: {} },
          { name: "check", input: { action: "撬锁" } },
        ],
      },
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

    const allDirs = [
      libDir("mist-harbor"),
      libDir("weather"),
      libDir("dice"),
      libDir("mist-harbor-weather"),
      libDir("quests"),
      libDir("shop"),
      libDir("harbor-fog"),
      libDir("light-bag"),
      libDir("personal-story"),
      libDir("six-streak"),
      libDir("rival"),
    ];
    const allStatic = checkPackages(allDirs);
    expect(allStatic.exitCode).toBe(0);
    expect(allStatic.problems).toEqual([]);

    const allWithCode = await runCli(["check", ...allDirs, "--allow-code"]);
    expect(allWithCode.exitCode).toBe(0);
    expect(allWithCode.stdout).toContain(
      "covel/light-bag: 2 items, no problems",
    );
    expect(allWithCode.stdout).toContain(
      "covel/personal-story: 4 items, no problems",
    );
    expect(allWithCode.stdout).toContain(
      "covel/six-streak: 2 items, no problems",
    );
    expect(allWithCode.stdout).toContain("covel/rival: 1 item, no problems");
    expect(allWithCode.stdout).toContain("covel/light-bag#limit");
    expect(allWithCode.stdout).toContain("covel/light-bag#weigh");
    expect(allWithCode.stdout).toContain("covel/six-streak#track");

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
        settleStep([{ event: "night-ferry#greet-attendant.steps.1" }]),
        call("move", { who: "player", to: "waiting-room" }),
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

  it("checks light-bag, personal-story, and six-streak individually with no world names", async () => {
    const bagRes = await runCli(["check", libDir("light-bag"), "--allow-code"]);
    expect(bagRes.exitCode).toBe(0);
    expect(bagRes.stdout).toContain("covel/light-bag: 2 items, no problems");

    const storyRes = await runCli([
      "check",
      libDir("personal-story"),
      "--with",
      libDir("quests"),
    ]);
    expect(storyRes.exitCode).toBe(0);
    expect(storyRes.stdout).toBe("covel/personal-story: 4 items, no problems");
    expect(loadDir(libDir("personal-story")).hasCode).toBe(false);

    const streakRes = await runCli([
      "check",
      libDir("six-streak"),
      "--with",
      libDir("dice"),
      "--allow-code",
    ]);
    expect(streakRes.exitCode).toBe(0);
    expect(streakRes.stdout).toContain(
      "covel/six-streak: 2 items, no problems",
    );
    expect(streakRes.stdout).toContain("covel/six-streak#track");

    const worldTokens = [
      "mist-harbor",
      "雾港",
      "玛拉",
      "林澄",
      "阿七",
      "灯塔",
      "码头",
      "铜币",
      "信号箭",
      "night-ferry",
      "渡轮",
    ];
    for (const dir of [
      libDir("light-bag"),
      libDir("personal-story"),
      libDir("six-streak"),
    ]) {
      const source = [...readPackageDir(dir).values()].join("\n").toLowerCase();
      for (const token of worldTokens) {
        expect(source, `${dir} must not mention "${token}"`).not.toContain(
          token,
        );
      }
    }
  });

  it("runs library/light-bag in the real harbor and on acceptance #1/#10 (1025g refused, 975g once, atomic swap, secret recipient redacted)", async () => {
    const bagCode = await loadCode(libDir("light-bag"));
    const bagPkg = loadDir(libDir("light-bag"));

    // Part A: the real harbor. The lantern has to be put down before the reward fits;
    // Lin Cheng's stock is over the limit from the start and he can still be handed things.
    const harborHost = scriptedModel([
      call("weigh", {}),
      "雾港码头上微风湿冷。",
      settleStep([{ event: "mist-harbor#cracked-lens.steps.1" }]),
      call("give", {
        gives: [{ thing: "brass-lantern", from: "pier", to: "player" }],
        why: "提上风灯",
      }),
      call("give", {
        gives: [{ thing: "arrow", from: "player", to: "lin-cheng" }],
        why: "分给林澄一支",
      }),
      "你提着风灯上了塔，看见折射镜上的裂痕。",
      settleStep([{ event: "mist-harbor#cracked-lens.steps.2" }]),
      "玛拉听完，转身去取那壶灯油。",
      settleStep(),
      call("give", {
        gives: [{ thing: "brass-lantern", from: "player", to: "pier" }],
        why: "放下风灯",
      }),
      "你把风灯搁回栈桥边。",
    ]);
    const harborKeeper = scriptedModel([rec(), rec(), rec(), rec()]);
    const harborGame = await openGame({
      id: "bag-real-harbor",
      packages: [
        loadDir(libDir("mist-harbor")),
        loadDir(libDir("quests")),
        loadDir(libDir("harbor-fog")),
        bagPkg,
      ],
      code: new Map([["covel/light-bag", bagCode]]),
      store: memoryStore(),
      models: { host: harborHost, keeper: harborKeeper, judge: silentJudge },
      random: () => 0.5,
    });
    // Without consent, covel/light-bag stays completely inactive (neither limit nor weigh runs).
    expect(harborGame.library.packages.map((p) => p.id)).not.toContain(
      "covel/light-bag",
    );
    expect(harborGame.library.runtimes.has("covel/light-bag#limit")).toBe(
      false,
    );
    expect(harborGame.library.runtimes.has("covel/light-bag#weigh")).toBe(
      false,
    );
    const bagPending = harborGame
      .pending()
      .packages.find((p) => p.id === "covel/light-bag");
    expect(bagPending).toMatchObject({
      id: "covel/light-bag",
      name: "轻便背包",
      hasCode: true,
      targets: [],
      notes: [],
    });
    expect(bagPending!.items.map((i) => i.text)).toEqual([
      "每次有人拿到或交出东西之前检查，可能会拦下这次转移。",
    ]);
    // Playing without agreeing leaves the weight check off and hides weigh from the host:
    // completing cracked-lens while carrying the lantern (1225 g) grants refined-oil right away.
    const unagreedBagHost = scriptedModel([
      "开场。",
      settleStep([{ event: "mist-harbor#cracked-lens.steps.1" }]),
      call("give", {
        gives: [{ thing: "brass-lantern", from: "pier", to: "player" }],
        why: "提上风灯",
      }),
      "你提着风灯看见了裂痕。",
      settleStep([{ event: "mist-harbor#cracked-lens.steps.2" }]),
      "玛拉把精炼灯油交给了你。",
    ]);
    const unagreedBagGame = await openGame({
      id: "bag-unagreed",
      packages: [
        loadDir(libDir("mist-harbor")),
        loadDir(libDir("quests")),
        loadDir(libDir("harbor-fog")),
        bagPkg,
      ],
      code: new Map([["covel/light-bag", bagCode]]),
      store: memoryStore(),
      models: {
        host: unagreedBagHost,
        keeper: scriptedModel([rec(), rec(), rec()]),
        judge: silentJudge,
      },
      random: () => 0.5,
    });
    await settled(unagreedBagGame.start());
    expect(unagreedBagHost.requests[0]!.tools.map((t) => t.name)).not.toContain(
      "weigh",
    );
    await settled(unagreedBagGame.play([{ text: "提灯上塔" }]));
    await settled(unagreedBagGame.play([{ text: "告诉玛拉裂痕的事" }]));
    expect(thingCounts(unagreedBagGame)).toMatchObject({
      "brass-lantern": 1,
      "refined-oil": 1,
    });

    expect(await harborGame.agree(harborGame.pending())).toEqual({ ok: true });
    expect(harborGame.library.packages.map((p) => p.id)).toContain(
      "covel/light-bag",
    );

    await settled(harborGame.start());
    expect(
      harborHost.requests[1]!.messages.find((m) => m.role === "tool")?.text,
    ).toBe('{"grams":175,"limit":1000,"unknown":[]}');

    await settled(harborGame.play([{ text: "提灯上塔" }]));
    expect(thingCounts(harborGame)).toMatchObject({
      "brass-lantern": 1,
      arrow: 2,
    });
    await settled(harborGame.play([{ text: "告诉玛拉裂痕的事" }]));
    const tooHeavy = {
      refusal: "refused",
      reason: "最多背 1000 克（将达 1225 克），请先放下些东西。",
    };
    const lens = "mist-harbor#cracked-lens";
    expect(rowInPanel(harborGame, "任务", lens).button).toEqual({
      text: "领取",
      ...tooHeavy,
    });
    expect(await pressRow(harborGame, "任务", lens)).toEqual({
      ok: false,
      ...tooHeavy,
    });
    await settled(harborGame.play([{ text: "放下风灯" }]));
    expect(await pressRow(harborGame, "任务", lens)).toEqual({ ok: true });
    expect(thingCounts(harborGame)["refined-oil"]).toBe(1);
    expect(await pressRow(harborGame, "任务", lens)).toEqual({
      ok: false,
      refusal: "used",
    });
    harborHost.assertDone();
    harborKeeper.assertDone();

    // Part B: contract #1 & #10 exact weights with real library/light-bag + library/quests.
    const weightedWorld = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: world
id: harbor-weights
name: 雾港称重
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 码头 }
  - { type: character, id: mara, name: 玛拉, at: pier }
  - { type: character, id: lin, name: 林澄, at: pier }
  - { type: character, id: porter, name: 搬运工, at: pier }
  - { type: character, id: spy, name: 密探, at: pier, secret: true }
  - { type: thing, id: lamp, name: 航标灯, weight: 200, stock: { player: 1 }, by: owner }
  - { type: thing, id: arrow, name: 信号箭, weight: 50, stock: { player: 16 } }
  - { type: thing, id: charm, name: 旧护符, stock: { player: 1 } }
  - { type: thing, id: coin, name: 铜币, weight: 5, stock: { mara: 20 }, by: owner }
  - { type: thing, id: token, name: 筹码, weight: 0, stock: { player: 4 } }
  - { type: thing, id: key, name: 铜钥匙, weight: 220, stock: { mara: 1 }, by: owner }
  - { type: thing, id: crate, name: 货箱, weight: 300, stock: { lin: 1 } }
  - { type: thing, id: parcel, name: 盐包, weight: 600, stock: { porter: 2 } }
  - { type: thing, id: lead, name: 铅块, weight: 980, stock: { spy: 1 } }
  - type: quest
    id: cracked-lens
    name: 裂开的镜片
    steps: [玩家把裂痕的事告诉玛拉]
    reward: 玛拉给玩家 5 枚铜币
  - type: trigger
    id: return-lamp
    event: 玩家把航标灯还给玛拉换铜钥匙
    repeat: once
    do:
      - give: { thing: lamp, from: player, to: mara }
      - give: { thing: key, from: mara, to: player }
`,
        ],
        [
          "covel.lock.yaml",
          `rules: []
effects:
  - item: cracked-lens
    field: reward
    sentence: 玛拉给玩家 5 枚铜币
    after: steps
    confirmed: true
    effect:
      repeat: once
      do:
        - give: { thing: coin, from: mara, to: player, count: 5 }
`,
        ],
      ]),
    );

    // Turn 1: weigh returns 1000g (lamp 200 + 16*50 arrows; weight:0 token is known; charm is unknown).
    const host = scriptedModel([
      call("weigh", {}),
      "你背着航标灯、十六支信号箭和一枚旧护符站在码头。",
      settleStep([{ event: "harbor-weights#cracked-lens.steps.1" }]),
      "你把裂痕的事告诉了玛拉，但她递来的铜币太沉了。",
      settleStep(),
      call("give", {
        gives: [
          { thing: "arrow", from: "player", to: "pier", count: 1 },
          { thing: "parcel", from: "porter", to: "pier", count: 1 },
        ],
        why: "放下信号箭和盐包",
      }),
      "你放下一支信号箭，搬运工也卸下一袋盐包。",
      settleStep([{ event: "harbor-weights#return-lamp" }]),
      "你把航标灯还给玛拉，换来铜钥匙。",
      // Turn 5 (Contract #10): host tries giving an arrow to secret spy (980 -> 1030g) -> refused & redacted;
      // keeper tries atomic pay-Mara + take-heavy-crate-from-Lin -> crate refused, so payment is NOT recorded either.
      settleStep(),
      call("give", {
        gives: [{ thing: "arrow", from: "player", to: "spy", count: 1 }],
        why: "递给暗角的人",
      }),
      "暗角里的身影背不动信号箭；你又付给玛拉筹码、想从林澄那里抱走沉重货箱。",
      settleStep(),
      "林澄笑着摇摇头，你也没掏出筹码。",
    ]);
    const keeper = scriptedModel([
      rec(),
      rec(),
      rec(),
      rec(),
      rec({
        gives: [
          {
            thing: "harbor-weights#token",
            from: "player",
            to: "harbor-weights#mara",
            count: 2,
            why: "付给玛拉",
          },
          {
            thing: "harbor-weights#crate",
            from: "harbor-weights#lin",
            to: "player",
            count: 1,
            why: "从林澄处拿货箱",
          },
        ],
      }),
      rec(),
    ]);

    const game = await openGame({
      id: "bag-acc-1",
      packages: [weightedWorld, loadDir(libDir("quests")), bagPkg],
      code: new Map([["covel/light-bag", bagCode]]),
      store: memoryStore(),
      models: { host, keeper, judge: silentJudge },
      random: () => 0.5,
    });
    expect(await game.agree(game.pending())).toEqual({ ok: true });

    await settled(game.start());
    expect(
      host.requests[1]!.messages.find((m) => m.role === "tool")?.text,
    ).toBe('{"grams":1000,"limit":1000,"unknown":["旧护符"]}');

    // Turn 2: 1025g refused; reason shown to player; reward kept intact.
    await settled(game.play([{ text: "告诉玛拉裂痕的事" }]));
    expect(
      rowInPanel(game, "任务", "harbor-weights#cracked-lens").button,
    ).toEqual({
      text: "领取",
      refusal: "refused",
      reason: "最多背 1000 克（将达 1025 克），请先放下些东西。",
    });
    expect(await pressRow(game, "任务", "harbor-weights#cracked-lens")).toEqual(
      {
        ok: false,
        refusal: "refused",
        reason: "最多背 1000 克（将达 1025 克），请先放下些东西。",
      },
    );
    expect(thingCounts(game).coin).toBeUndefined();

    // Turn 3: drop 1 arrow (950g) and overweight porter drops 1 parcel (1200 -> 600g, allowed).
    await settled(game.play([{ text: "放下一支信号箭" }]));
    expect(
      rowInPanel(game, "任务", "harbor-weights#cracked-lens").button,
    ).toEqual({
      text: "领取",
    });
    expect(await pressRow(game, "任务", "harbor-weights#cracked-lens")).toEqual(
      {
        ok: true,
      },
    );
    expect(thingCounts(game)).toMatchObject({ lamp: 1, arrow: 15, coin: 5 });
    // Claiming a second time is refused as "used".
    expect(await pressRow(game, "任务", "harbor-weights#cracked-lens")).toEqual(
      {
        ok: false,
        refusal: "used",
      },
    );

    // Turn 4: atomic swap (975 - 200 + 220 = 995g <= 1000g) succeeds as one batch.
    await settled(game.play([{ text: "还灯换铜钥匙" }]));
    expect(thingCounts(game)).toMatchObject({
      arrow: 15,
      charm: 1,
      coin: 5,
      key: 1,
    });
    expect(thingCounts(game).lamp).toBeUndefined();

    // Turn 5 (Contract #10): secret recipient refusal is redacted; keeper's overweight batch records neither payment nor crate.
    await settled(game.play([{ text: "递箭给暗角的人，并向林澄买货箱" }]));
    expect(thingCounts(game)).toMatchObject({ arrow: 15, token: 4 });
    expect(thingCounts(game).crate).toBeUndefined();
    const giveToolReply = host.requests
      .at(-1)!
      .messages.filter((m) => m.role === "tool")
      .map((m) => m.text)
      .find((t) => t.startsWith("Refused:"));
    expect(giveToolReply).toBe("Refused: change was refused");

    await settled(game.play([{ text: "四处看看" }]));
    const lastHostUser = [...host.requests.at(-1)!.messages]
      .reverse()
      .find((m) => m.role === "user")!.text;
    expect(lastHostUser).toContain("最多背 1000 克");
    host.assertDone();
    keeper.assertDone();
  });

  it("runs library/six-streak with library/dice across acceptance #4 (multi-roll, break after 10th, no-roll turn, mid-game install, summary-only catch-up, zero model calls, hidden before unlock, undo)", async () => {
    const dicePkg = loadDir(libDir("dice"));
    const streakPkg = loadDir(libDir("six-streak"));
    const harborPkg = loadDir(libDir("mist-harbor"));
    const fogPkg = loadDir(libDir("harbor-fog"));
    const diceCode = await loadCode(libDir("dice"));
    const streakCode = await loadCode(libDir("six-streak"));
    const codeMap = new Map<string, PackageCode>([
      ["covel/dice", diceCode],
      ["covel/six-streak", streakCode],
    ]);
    // Wrap silentJudge to verify six-streak itself never invokes judge (only mist-harbor's own event does).
    let judgeCalls = 0;
    const spyJudge: DecisionModel = {
      async decide(req) {
        judgeCalls++;
        return silentJudge.decide(req);
      },
    };

    // 4a: multi-roll per turn, no-roll turn, break after 10th, only notifies once, hidden before unlock, undo.
    const storeA = memoryStore();
    const hostA = scriptedModel([
      "冷雾漫过码头。",
      // Fire mist-harbor's only once-event on turn 2 so later turns have zero judge calls at all.
      settleStep([{ event: "mist-harbor#alone-upstairs" }]),
      diceRollCalls(3, "t2"),
      "连掷三回都是顺手。",
      "这一回合风平浪静，没有检定。",
      diceRollCalls(8, "t4"),
      "一连串掷骰在最后一刻失手。",
      diceRollCalls(10, "t5"),
      "又一轮连掷六点。",
      // After undo(3): replay turn 4 (broken before 10) then turn 5 (reaches 10).
      diceRollCalls(8, "r4"),
      "中途失手一次，末尾又转运。",
      diceRollCalls(9, "r5"),
      "这次终于连着十次六点。",
    ]);
    const keeperA = scriptedModel([
      rec(),
      rec(),
      rec(),
      rec(),
      rec(),
      rec(),
      rec(),
    ]);
    const gameA = await openGame({
      id: "streak-main",
      packages: [harborPkg, dicePkg, streakPkg],
      code: codeMap,
      store: storeA,
      models: { host: hostA, keeper: keeperA, judge: spyJudge },
      random: d20Random([
        6,
        6,
        6, // turn 2: 3
        6,
        6,
        6,
        6,
        6,
        6,
        6,
        2, // turn 4: hits 10 then breaks
        6,
        6,
        6,
        6,
        6,
        6,
        6,
        6,
        6,
        6, // turn 5: 10 more -> still only 1 notice
        6,
        6,
        6,
        6,
        6,
        6,
        1,
        6, // replay turn 4: 3+6=9, breaks on 1, ends at 1
        6,
        6,
        6,
        6,
        6,
        6,
        6,
        6,
        6, // replay turn 5: 1+9=10 -> unlocks!
      ]),
    });
    expect(await gameA.agree(gameA.pending())).toEqual({ ok: true });

    await settled(gameA.start());
    await settled(gameA.play([{ text: "连掷三次" }]));
    const judgeCallsAfterT2 = judgeCalls;
    // Hidden before unlocking: invisible in view(), notices, panels, and keeper prompts.
    expect(gameA.view().values["covel/six-streak#progress"]).toBeUndefined();
    expect(gameA.view().notices).toEqual([]);
    expect(gameA.view().panels).toEqual([]);
    const beforeUnlockDump =
      JSON.stringify(gameA.view()) + JSON.stringify(keeperA.requests);
    for (const token of ["six-streak", "隐藏计数", "隐藏成就", "progress"]) {
      expect(beforeUnlockDump).not.toContain(token);
    }

    await settled(gameA.play([{ text: "休息一回合" }]));
    expect(gameA.view().notices).toEqual([]);

    await settled(gameA.play([{ text: "连掷八次" }]));
    expect(gameA.view().notices.map((n) => n.text)).toEqual([
      "隐藏成就：连续十次掷出 6！",
    ]);

    await settled(gameA.play([{ text: "再掷十次" }]));
    expect(gameA.view().notices.map((n) => n.text)).toEqual([
      "隐藏成就：连续十次掷出 6！",
    ]);
    // Zero judge/ask calls across turns 3..5 (and zero `asked` log entries).
    expect(judgeCalls).toBe(judgeCallsAfterT2);
    expect(
      (await storeA.read("streak-main")).entries.filter(
        (e) => e.event.type === "asked",
      ),
    ).toEqual([]);

    // Undo rewinds awarded state and recounts accurately on replay.
    await gameA.undo(3);
    expect(gameA.view().notices).toEqual([]);
    await settled(gameA.play([{ text: "重来第四回合" }]));
    expect(gameA.view().notices).toEqual([]);
    await settled(gameA.play([{ text: "重来第五回合" }]));
    expect(gameA.view().notices.map((n) => n.text)).toEqual([
      "隐藏成就：连续十次掷出 6！",
    ]);
    expect(judgeCalls).toBe(judgeCallsAfterT2);
    hostA.assertDone();
    keeperA.assertDone();

    // 4b: mid-game install does not bridge prior rolls and recounts from the new segment.
    const storeMid = memoryStore();
    const hostMid1 = scriptedModel([
      "开场。",
      settleStep(),
      diceRollCalls(5, "m2"),
      "安装前掷了五次 6。",
    ]);
    const keeperMid1 = scriptedModel([rec(), rec()]);
    const gameMid1 = await openGame({
      id: "streak-mid",
      packages: [harborPkg, dicePkg],
      code: new Map([["covel/dice", diceCode]]),
      store: storeMid,
      models: { host: hostMid1, keeper: keeperMid1, judge: silentJudge },
      random: d20Random([6, 6, 6, 6, 6]),
    });
    expect(await gameMid1.agree(gameMid1.pending())).toEqual({ ok: true });
    await settled(gameMid1.start());
    await settled(gameMid1.play([{ text: "五次检定" }]));

    const hostMid2 = scriptedModel([
      settleStep(),
      "装上后这回合没掷骰。",
      settleStep(),
      diceRollCalls(5, "m4"),
      "装上后先掷五次 6。",
      settleStep(),
      diceRollCalls(5, "m5"),
      "再掷五次 6。",
    ]);
    const keeperMid2 = scriptedModel([rec(), rec(), rec()]);
    const gameMid2 = await openGame({
      id: "streak-mid",
      packages: [harborPkg, dicePkg, streakPkg],
      code: codeMap,
      store: storeMid,
      models: { host: hostMid2, keeper: keeperMid2, judge: silentJudge },
      random: d20Random([6, 6, 6, 6, 6, 6, 6, 6, 6, 6]),
    });
    expect(await gameMid2.agree(gameMid2.pending())).toEqual({ ok: true });
    await settled(gameMid2.play([{ text: "先不掷" }]));
    expect(gameMid2.view().notices).toEqual([]);
    await settled(gameMid2.play([{ text: "掷五次" }]));
    expect(gameMid2.view().notices).toEqual([]);
    await settled(gameMid2.play([{ text: "再掷五次" }]));
    expect(gameMid2.view().notices.map((n) => n.text)).toEqual([
      "隐藏成就：连续十次掷出 6！",
    ]);
    hostMid1.assertDone();
    hostMid2.assertDone();

    // 4c: a summary-only catch-up turn in the middle breaks the chain and recounts from the current segment.
    const storeCatchUp = memoryStore();
    const hostC1 = scriptedModel([
      "开场。",
      settleStep(),
      diceRollCalls(5, "c2"),
      "第二回合掷了五次 6。",
      settleStep(),
      diceRollCalls(3, "c3"),
      "第三回合又掷了三次 6，但记录员断了。",
    ]);
    let c1KeepCalls = 0;
    const keeperC1Base = scriptedModel([rec(), rec()]);
    const keeperC1: Model = async (req) => {
      c1KeepCalls++;
      if (c1KeepCalls === 3) throw new Error("keeper unavailable on turn 3");
      return keeperC1Base(req);
    };
    const gameC1 = await openGame({
      id: "streak-catchup",
      packages: [harborPkg, dicePkg, streakPkg, fogPkg],
      code: codeMap,
      store: storeCatchUp,
      models: { host: hostC1, keeper: keeperC1, judge: silentJudge },
      random: d20Random([6, 6, 6, 6, 6, 6, 6, 6]),
    });
    expect(await gameC1.agree(gameC1.pending())).toEqual({ ok: true });
    await settled(gameC1.start());
    await settled(gameC1.play([{ text: "掷五次" }]));
    const t3 = await gameC1.play([{ text: "再掷三次" }]);
    expect((await t3.settled).ok).toBe(false);

    // Reopen without harbor-fog: turn 3 settles as summary-only (skips after), then turn 4 recounts from its 2 sixes.
    const hostC2 = scriptedModel([
      settleStep(),
      diceRollCalls(2, "c4"),
      "第四回合掷两次 6。",
      settleStep(),
      diceRollCalls(8, "c5"),
      "第五回合掷八次 6。",
    ]);
    const keeperC2 = scriptedModel([rec(), rec(), rec()]);
    const gameC2 = await openGame({
      id: "streak-catchup",
      packages: [harborPkg, dicePkg, streakPkg],
      code: codeMap,
      store: storeCatchUp,
      models: { host: hostC2, keeper: keeperC2, judge: silentJudge },
      random: d20Random([6, 6, 6, 6, 6, 6, 6, 6, 6, 6]),
    });
    expect(gameC2.pending().packages).toEqual([]);
    await settled(gameC2.play([{ text: "掷两次" }]));
    const keptTurn3 = (await storeCatchUp.read("streak-catchup")).entries.find(
      (e) => e.event.type === "kept" && e.event.turn === 3,
    );
    expect(keptTurn3?.event).toMatchObject({
      type: "kept",
      turn: 3,
      without: ["harbor-fog"],
    });
    expect(gameC2.view().notices).toEqual([]);
    await settled(gameC2.play([{ text: "掷八次" }]));
    expect(gameC2.view().notices.map((n) => n.text)).toEqual([
      "隐藏成就：连续十次掷出 6！",
    ]);
    hostC1.assertDone();
    hostC2.assertDone();
    keeperC2.assertDone();

    // 4d: covel play (/state, /panels, /log) shows nothing about six-streak before unlock.
    const buf = makeBufferIO();
    const playRes = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("dice"), libDir("six-streak")],
      allowCode: true,
      say: ["翻墙", "/state", "/panels", "/log", "/quit"],
      models: {
        host: scriptedModel([
          "雾气漫过码头。",
          settleStep(),
          diceRollCalls(2, "p2"),
          "你顺利翻过湿墙。",
        ]),
        keeper: scriptedModel([rec(), rec()]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(playRes.exitCode).toBe(0);
    const termOut = buf.out.join("\n");
    for (const token of ["six-streak", "隐藏计数", "隐藏成就", "progress"]) {
      expect(termOut).not.toContain(token);
    }
  });

  it("runs library/personal-story with library/quests across acceptance #6 (no prefilled quests, locked reward refused, no secrets in prompts, uninstall/reinstall freeze & resume, no double claim, undo)", async () => {
    const emptyQuestWorld = loadPackage(
      new Map([
        [
          "package.yaml",
          `kind: world
id: harbor-blank
name: 空任务港
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 码头, text: 湿滑的石阶。 }
  - { type: place, id: cellar, name: 密室, text: 地下暗室。, secret: true }
  - { type: character, id: mara, name: 玛拉, at: pier, text: 守灯人。 }
  - { type: character, id: smuggler, name: 暗桩, at: cellar, text: 走私头目。, secret: true }
  - { type: thing, id: copper-coin, name: 铜币, stock: { mara: 20 }, by: owner }
  - { type: thing, id: hemp-rope, name: 浸油麻绳, stock: { mara: 3 } }
  - { type: thing, id: pearl, name: 黑珠, stock: { mara: 1 }, secret: true }
  - { type: note, id: truth, name: 真相, text: 绝密走私计划。, secret: true }
  - { type: state, id: tide, name: 潮水, value: 落 }
  - { type: state, id: secret-clock, name: 暗线计时, value: 7, secret: true }
`,
        ],
      ]),
    );
    const questsPkg = loadDir(libDir("quests"));
    const storyPkg = loadDir(libDir("personal-story"));
    const store: GameStore = memoryStore();

    const openPersonal = async (
      pkgs: readonly LoadedPackage[],
      hostSteps: readonly ScriptedStep[],
      keeperSteps: readonly ScriptedStep[],
      judge: Model | DecisionModel = silentJudge,
    ) => {
      const scripted = scriptedModel(hostSteps);
      const keeper = scriptedModel(keeperSteps);
      const game = await openGame({
        id: "personal-acc-6",
        packages: pkgs,
        code: new Map(),
        store,
        models: { host: scripted, keeper, judge },
        random: () => 0.5,
      });
      expect(await game.agree(game.pending())).toEqual({ ok: true });
      return { game, scripted, keeper };
    };

    // Without consent, covel/personal-story stays inactive (quests activates without asking) and weave is unavailable.
    const unagreedStoryHost = scriptedModel(["码头上弥漫着薄雾。"]);
    const unagreedStoryGame = await openGame({
      id: "personal-unagreed",
      packages: [emptyQuestWorld, questsPkg, storyPkg],
      code: new Map(),
      store: memoryStore(),
      models: {
        host: unagreedStoryHost,
        keeper: scriptedModel([rec()]),
        judge: silentJudge,
      },
      random: () => 0.5,
    });
    expect(unagreedStoryGame.library.packages.map((p) => p.id)).toEqual([
      "harbor-blank",
      "covel/quests",
    ]);
    expect(
      unagreedStoryGame.library.runtimes.has("covel/personal-story#weave"),
    ).toBe(false);
    expect(unagreedStoryGame.pending().packages.map((p) => p.id)).toEqual([
      "covel/personal-story",
    ]);
    expect(
      unagreedStoryGame.pending().packages[0]!.items.map((i) => i.text),
    ).toEqual([
      "故事讲完后，条件满足时运行：可新建「任务」，并在新建内容中安排未上锁物品的转移。会读取故事，以及人物、地点、物品、公开状态、「任务」；每回合最多多调用 6 次模型。",
    ]);
    await settled(unagreedStoryGame.start());
    expect(
      unagreedStoryHost.requests[0]!.tools.map((t) => t.name),
    ).not.toContain("weave");

    const judge: DecisionModel = {
      async decide(req) {
        const story = String(req.state.story_of_this_turn ?? "");
        return {
          answers: Object.fromEntries(
            Object.entries(req.questions).map(([k, q]) => [
              k,
              {
                kind: "boolean" as const,
                probability:
                  (story.includes("系牢了缆绳") &&
                    q.text.includes("把麻绳系牢")) ||
                  (story.includes("你答应玛拉") &&
                    q.text.includes("玩家许下承诺"))
                    ? 0.95
                    : 0.01,
              },
            ]),
          ),
        };
      },
    };

    // The host misses the promise. The judge finds it in the finished story.
    const tell = "玛拉指了指栈桥边露出的一截绳头。";
    const s1 = await openPersonal(
      [emptyQuestWorld, questsPkg, storyPkg],
      [
        "码头上弥漫着薄雾，玛拉正在检查缆绳。",
        settleStep(),
        "你答应玛拉帮她找到断缆。",
        // Agent attempt 1: locked copper-coin reward -> refused!
        call("create", {
          type: "covel/quests#quest",
          id: "bad-coin",
          name: "索要铜币",
          text: "拿走锁住的铜币。",
          steps: ["玩家帮玛拉收缆绳"],
          reward: {
            do: [
              {
                give: {
                  thing: "harbor-blank#copper-coin",
                  from: "harbor-blank#mara",
                  to: "player",
                  count: 2,
                },
              },
            ],
          },
        }),
        // Agent attempt 2: unlocked hemp-rope reward -> accepted!
        call("create", {
          type: "covel/quests#quest",
          id: "mend-rope",
          name: "修补断缆",
          text: "帮玛拉找到断绳并系牢。",
          steps: ["玩家在码头找到断开的麻绳", "玩家帮玛拉把麻绳系牢"],
          reward: {
            do: [
              {
                give: {
                  thing: "harbor-blank#hemp-rope",
                  from: "harbor-blank#mara",
                  to: "player",
                  count: 1,
                },
              },
            ],
          },
        }),
        call("answer", { tell }),
        settleStep([{ event: "session#mend-rope.steps.1" }]),
        "你在栈桥边找到了断开的麻绳。",
      ],
      [rec(), rec(), rec()],
      judge,
    );

    await settled(s1.game.start());
    expect(s1.scripted.requests).toHaveLength(1);
    expect(panelNamed(s1.game, "任务").rows).toEqual([]);

    await settled(s1.game.play([{ text: "在码头帮玛拉找断缆绳" }]));
    expect(panelNamed(s1.game, "任务").rows.map((r) => r.item)).toEqual([
      "session#mend-rope",
    ]);
    expect(
      s1.scripted.requests.flatMap((r) => r.tools.map((t) => t.name)),
    ).not.toContain("weave");
    expect(
      (await store.read("personal-acc-6")).entries.flatMap(({ event }) =>
        event.type === "change" &&
        event.change.state === "covel/personal-story#pending"
          ? [event.change.after]
          : [],
      ),
    ).toEqual([true, false]);
    const next = s1.scripted.requests.length;
    await settled(s1.game.play([{ text: "查看栈桥" }]));
    expect(s1.scripted.requests[next]!.messages.at(-1)!.text).toContain(tell);
    expect(
      rowInPanel(s1.game, "任务", "session#mend-rope").cells.find(
        (c) => c.kind === "steps",
      ),
    ).toMatchObject({
      done: ["玩家在码头找到断开的麻绳"],
      current: "玩家帮玛拉把麻绳系牢",
      left: 0,
    });
    expect(thingCounts(s1.game)).toEqual({});

    // Locked coin was refused and zero secrets leaked into the agent prompts.
    const agentRequests = s1.scripted.requests.filter((r) =>
      r.messages[0]?.text.startsWith("You are a plugin agent"),
    );
    expect(agentRequests).toHaveLength(3);
    expect(agentRequests[0]!.messages.at(-1)!.text).toContain(
      "你答应玛拉帮她找到断缆。",
    );
    expect(agentRequests[0]!.messages.at(-1)!.text).toContain(
      "在码头帮玛拉找断缆绳",
    );
    const agentToolReplies = agentRequests[2]!.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.text);
    expect(agentToolReplies[0]).toMatch(/Refused:.*locked/);
    expect(agentToolReplies[1]).toBe("Created session#mend-rope.");
    const agentDump = JSON.stringify(agentRequests);
    for (const secretWord of [
      "密室",
      "cellar",
      "暗桩",
      "smuggler",
      "黑珠",
      "pearl",
      "真相",
      "绝密走私计划",
      "暗线计时",
      "secret-clock",
      "待写的个人任务",
      "covel/personal-story#pending",
    ]) {
      expect(agentDump, `agent prompt leaked "${secretWord}"`).not.toContain(
        secretWord,
      );
    }
    s1.scripted.assertDone();
    s1.keeper.assertDone();

    // Uninstall personal-story only -> quest freezes (hidden from panel).
    const noCreator = await openPersonal([emptyQuestWorld, questsPkg], [], []);
    expect(panelNamed(noCreator.game, "任务").rows).toEqual([]);

    // Uninstall quests only -> no quest panel.
    const noQuests = await openPersonal([emptyQuestWorld, storyPkg], [], []);
    expect(noQuests.game.view().panels).toEqual([]);

    // Uninstall both -> world keeps playing cleanly.
    const neither = await openPersonal(
      [emptyQuestWorld],
      ["海风吹过空荡的栈桥。"],
      [rec()],
    );
    expect(neither.game.view().panels).toEqual([]);
    await settled(neither.game.play([{ text: "在码头吹风" }]));
    neither.scripted.assertDone();

    // Reinstall both -> next turn activates both plugins again; half-done quest resumes at step 1 done / step 2 current, then judge catches step 2 and pays once.
    const restored = await openPersonal(
      [emptyQuestWorld, questsPkg, storyPkg],
      [
        settleStep(),
        "你回到码头看了一眼断缆。",
        settleStep(),
        "你替玛拉把麻绳重新系牢了缆绳。",
      ],
      [rec(), rec()],
      judge,
    );
    await settled(restored.game.play([{ text: "查看断缆进度" }]));
    expect(
      rowInPanel(restored.game, "任务", "session#mend-rope").cells.find(
        (c) => c.kind === "steps",
      ),
    ).toMatchObject({
      done: ["玩家在码头找到断开的麻绳"],
      current: "玩家帮玛拉把麻绳系牢",
      left: 0,
    });
    await settled(restored.game.play([{ text: "帮玛拉把麻绳系牢" }]));
    expect(restored.game.view().notices.map((n) => n.text)).toEqual([
      "完成「修补断缆」",
    ]);
    expect(thingCounts(restored.game)).toEqual({ "hemp-rope": 1 });
    expect(
      rowInPanel(restored.game, "任务", "session#mend-rope").button?.refusal,
    ).toBe("used");
    restored.scripted.assertDone();

    // Uninstall both and play a turn, then reinstall both and play a turn -> claimed reward stays used and never pays twice.
    const uninstalledAgain = await openPersonal(
      [emptyQuestWorld],
      ["雾色渐浓。"],
      [rec()],
    );
    await settled(uninstalledAgain.game.play([{ text: "等雾散" }]));
    expect(uninstalledAgain.game.view().panels).toEqual([]);

    const restoredAgain = await openPersonal(
      [emptyQuestWorld, questsPkg, storyPkg],
      [settleStep(), "雾散后回到码头。"],
      [rec()],
    );
    await settled(restoredAgain.game.play([{ text: "回到码头" }]));
    expect(thingCounts(restoredAgain.game)).toEqual({ "hemp-rope": 1 });
    expect(
      await pressRow(restoredAgain.game, "任务", "session#mend-rope"),
    ).toEqual({ ok: false, refusal: "used" });

    // Undo back to turn 1 removes the created quest, reward, and notices.
    await restoredAgain.game.undo(1);
    expect(panelNamed(restoredAgain.game, "任务").rows).toEqual([]);
    expect(thingCounts(restoredAgain.game)).toEqual({});
    expect(restoredAgain.game.view().notices).toEqual([]);

    // One promise, one attempt: a failed one is not repeated in a quiet turn.
    const failing = await openPersonal(
      [emptyQuestWorld, questsPkg, storyPkg],
      [
        settleStep([{ event: "covel/personal-story#worth-following" }]),
        "你答应玛拉帮她找到断缆。",
        () => {
          throw new Error("offline");
        },
        settleStep(),
        "潮水慢慢退去。",
      ],
      [rec(), rec()],
    );
    const promised = await failing.game.play([{ text: "答应玛拉" }]);
    expect((await promised.settled).problems).toEqual([
      expect.objectContaining({ message: expect.stringContaining("offline") }),
    ]);
    await settled(failing.game.play([{ text: "等潮水退去" }]));
    expect(panelNamed(failing.game, "任务").rows).toEqual([]);
    failing.scripted.assertDone();
  });

  it("plays mist-harbor cleanly after uninstalling all plugins including light-bag, personal-story, and six-streak (acceptance #13)", async () => {
    const store = memoryStore();
    const code = new Map<string, PackageCode>([
      ["covel/dice", await loadCode(libDir("dice"))],
      ["covel/light-bag", await loadCode(libDir("light-bag"))],
      ["covel/six-streak", await loadCode(libDir("six-streak"))],
    ]);

    const hostWithAll = scriptedModel([
      "冷雾漫过雾港码头。",
      settleStep([{ event: "covel/personal-story#worth-following" }]),
      call("weigh", {}),
      call("check", { action: "爬上湿石阶" }),
      "你答应帮忙巡灯，掂了掂行囊，稳步走上湿石阶。",
      call("create", {
        type: "covel/quests#quest",
        id: "fog-watch",
        name: "雾夜巡灯",
        text: "沿堤岸看一眼雾灯。",
        steps: ["玩家沿堤岸查看雾灯"],
      }),
      call("answer", { tell: "雾灯在堤岸上忽明忽暗。" }),
    ]);
    const keeperWithAll = scriptedModel([rec(), rec()]);
    const withAll = await openGame({
      id: "all-plugins-uninstall",
      packages: [
        loadDir(libDir("mist-harbor")),
        loadDir(libDir("weather")),
        loadDir(libDir("dice")),
        loadDir(libDir("mist-harbor-weather")),
        loadDir(libDir("quests")),
        loadDir(libDir("shop")),
        loadDir(libDir("harbor-fog")),
        loadDir(libDir("light-bag")),
        loadDir(libDir("personal-story")),
        loadDir(libDir("six-streak")),
      ],
      code,
      store,
      models: { host: hostWithAll, keeper: keeperWithAll, judge: silentJudge },
      random: d20Random([6]),
    });
    expect(await withAll.agree(withAll.pending())).toEqual({ ok: true });
    await settled(withAll.start());
    await settled(withAll.play([{ text: "答应帮忙巡灯，检查背包并登上石阶" }]));
    expect(
      hostWithAll.requests.flatMap((r) => r.tools.map((t) => t.name)),
    ).not.toContain("weave");
    expect(panelNamed(withAll, "任务").rows.map((r) => r.item)).toContain(
      "session#fog-watch",
    );
    hostWithAll.assertDone();
    keeperWithAll.assertDone();

    // Uninstall ALL plugins and keep playing mist-harbor alone.
    const hostAlone = scriptedModel([
      settleStep([{ event: "mist-harbor#alone-upstairs" }]),
      "你独自登上灯塔三层，铜箍轻响一声。",
    ]);
    const keeperAlone = scriptedModel([rec()]);
    const alone = await openGame({
      id: "all-plugins-uninstall",
      packages: [loadDir(libDir("mist-harbor"))],
      code: new Map(),
      store,
      models: { host: hostAlone, keeper: keeperAlone, judge: silentJudge },
      random: () => 0.5,
    });
    expect(await alone.agree(alone.pending())).toEqual({ ok: true });
    await settled(alone.play([{ text: "独自登上灯塔三层" }]));
    expect(alone.view().panels).toEqual([]);
    const fired = (await store.read("all-plugins-uninstall")).entries
      .filter((e) => e.event.type === "trigger" && e.event.status === "fired")
      .map((e) => (e.event.type === "trigger" ? e.event.trigger : ""));
    expect(fired).toContain("mist-harbor#alone-upstairs");
    hostAlone.assertDone();
    keeperAlone.assertDone();
  });

  it("checks covel/rival alone and plays it with mist-harbor (consent, isolation, uninstall -> brought, reinstall)", async () => {
    const alone = checkPackages([libDir("rival")]);
    expect(alone.exitCode).toBe(0);
    expect(alone.problems).toEqual([]);
    expect(alone.output).toBe("covel/rival: 1 item, no problems");
    const files = readPackageDir(libDir("rival"));
    expect(loadPackage(files).hasCode).toBe(false);
    expect([...files.keys()].some((f) => f.startsWith("code/"))).toBe(false);
    const source = [...files.values()].join("\n");
    for (const token of ["mist-harbor", "雾港", "玛拉", "林澄", "灯塔"]) {
      expect(source).not.toContain(token);
    }

    const store = memoryStore();
    const mindReqs: ModelRequest[] = [];
    const makeModel = (hostSteps: ScriptedStep[]): Model => {
      const q = [...hostSteps];
      return async (req) => {
        if (req.tools.length === 0) {
          mindReqs.push(req);
          return { text: "（眯起眼）你说是海风吹掉的？", toolCalls: [] };
        }
        const next = q.shift() ?? "故事。";
        return scriptedModel([next])(req);
      };
    };

    const g1 = await openGame({
      id: "rival-e2e",
      packages: [loadDir(libDir("mist-harbor")), loadDir(libDir("rival"))],
      code: new Map(),
      store,
      models: {
        host: makeModel([
          "驳船靠岸，岑舟站在石阶边。",
          call("settle", {
            events: [],
            held: [],
            speech: [{ words: 1, to: "covel/rival#zhou" }],
          }),
          "岑舟盯着你空着的手。",
        ]),
        keeper: scriptedModel([rec(), rec()]),
        judge: silentJudge,
      },
      random: () => 0.5,
    });
    expect(g1.pending().packages.map((p) => p.id)).toEqual(["covel/rival"]);
    expect(await g1.agree(g1.pending())).toEqual({ ok: true });
    await settled(g1.start());
    await settled(g1.play([{ text: "我骗他「灯掉海里了」" }]));

    expect(mindReqs).toHaveLength(1);
    const prompt1 = mindReqs[0]!.messages.map((m) => m.text).join("\n");
    expect(prompt1).toContain("灯掉海里了");
    expect(prompt1).not.toContain("骗");
    expect(prompt1).not.toContain("玛拉");
    expect(prompt1).not.toContain("灯油");

    // Uninstall rival: Cen Zhou stays via brought without acts; 0 mind calls.
    mindReqs.length = 0;
    const g2 = await openGame({
      id: "rival-e2e",
      packages: [loadDir(libDir("mist-harbor"))],
      code: new Map(),
      store,
      models: {
        host: makeModel([settleStep(), "岑舟只是点了点头。"]),
        keeper: scriptedModel([rec()]),
        judge: silentJudge,
      },
      random: () => 0.5,
    });
    expect(g2.view().characters.some((c) => c.ref === "covel/rival#zhou")).toBe(
      true,
    );
    await settled(g2.play([{ text: "我对岑舟说「明天见」" }]));
    expect(mindReqs).toHaveLength(0);

    // Reinstall rival: no re-consent needed, remembers earlier conversation.
    const g3 = await openGame({
      id: "rival-e2e",
      packages: [loadDir(libDir("mist-harbor")), loadDir(libDir("rival"))],
      code: new Map(),
      store,
      models: {
        host: makeModel([
          call("settle", {
            events: [],
            held: [],
            speech: [{ words: 1, to: "covel/rival#zhou" }],
          }),
          "岑舟翻出旧记录。",
        ]),
        keeper: scriptedModel([rec()]),
        judge: silentJudge,
      },
      random: () => 0.5,
    });
    expect(g3.pending().packages).toHaveLength(0);
    await settled(g3.play([{ text: "我问岑舟「查得怎么样」" }]));
    expect(mindReqs).toHaveLength(1);
    const prompt3 = mindReqs[0]!.messages.map((m) => m.text).join("\n");
    expect(prompt3).toContain("灯掉海里了");
    expect(prompt3).toContain("你说是海风吹掉的");
  });
});
