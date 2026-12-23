import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLibrary,
  foldLog,
  formatCreateRecord,
  GENERATED_ITEMS_FILE,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  loadPackage,
  LOCK_FILE,
  openGame,
  parseCreateRecord,
  RECORD_FILE,
  sha256Hex,
  thingCount,
} from "@covel/core";
import { memoryStore, scriptedModel, silentJudge } from "@covel/core/testing";
import { checkPackages } from "../src/check.js";
import { runCli } from "../src/cli.js";
import { runCreate, type CreateFsHooks, type CreateIO } from "../src/create.js";
import {
  acquirePackageLock,
  LockBusyError,
  lockFile,
  packageLockTarget,
} from "../src/lock.js";
import { readPackageDir } from "../src/read-dir.js";
import { runRules } from "../src/rules.js";

const tempDirs: string[] = [];
function makeTempDir(prefix = "covel-create-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeQuestsPlugin(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "package.yaml"),
    [
      "kind: plugin",
      "id: covel/quests",
      "name: 任务",
      "language: zh-CN",
      "items:",
      "  - type: type",
      "    id: quest",
      "    fields:",
      "      steps: [event]",
      "      reward: { kind: effect, optional: true }",
      "  - type: trigger",
      "    id: finish",
      "    each: quest",
      "    event: steps",
      '    do: [{ notice: "完成「{name}」" }, { apply: reward }]',
      "  - type: view",
      "    id: board",
      "    name: 任务",
      "    list: quest",
      "    show: [name, text, steps, reward]",
      "    button: { text: 领取, apply: reward }",
    ].join("\n"),
    "utf-8",
  );
  return dir;
}

const SALT_POST_IDEA =
  [
    "# 盐井驿",
    "",
    "一座古盐道旁的小驿站，起点我还没想好（从院子还是盐库开始）。",
    "",
    "院子里有口老井，盐库在东侧，门口挂着铁锁。",
    "",
    "- 掌柜苏晚平时待在院子里。前面说她从不出门，后面又说她每天去盐库巡查（前后矛盾）。",
    "- 伙计阿木在盐库门口打杂，身上带着 3 枚银币。",
    "- 有一只老茶壶，还没写归谁和数量。",
    "- 秘密：苏晚私藏了一枚铜印在院子井砖后，铜印表面刻着半枚盐字，其实是失踪盐官的官印。",
    "- 任务「清点盐袋」：先检查盐库里的破盐袋，再把结果告诉苏晚；完成后阿木给玩家 2 枚银币。",
    "- 规则：玩家把老茶壶递给苏晚时，苏晚把铜印交给玩家，只给一次（秘密）。",
    "- 规则：起风沙时不能离开驿站。",
  ].join("\n") + "\n";

function snapshotDir(dir: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (abs: string, rel: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort(
      (a, b) => (a.name < b.name ? -1 : 1),
    )) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(abs, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, r);
      else out[r] = readFileSync(full);
    }
  };
  walk(dir, "");
  return out;
}

function makeInteractiveIO(answers: readonly (string | null)[]): {
  readonly io: CreateIO;
  readonly transcript: string[];
} {
  let cursor = 0;
  const transcript: string[] = [];
  return {
    transcript,
    io: {
      interactive: true,
      write: (text) => transcript.push(text),
      error: (text) => transcript.push(`[stderr] ${text}`),
      async readLine(prompt) {
        const reply = cursor < answers.length ? answers[cursor++]! : null;
        transcript.push(
          `${prompt}${reply === null ? "<EOF>" : reply === "" ? "<Enter>" : reply}`,
        );
        return reply;
      },
    },
  };
}

/** Standard round-1 organize reply for SALT_POST_IDEA (missing start -> blocking question). */
const SALT_ROUND_1 = {
  toolCalls: [
    {
      name: "draft",
      input: {
        world: { id: "salt-post", name: "盐井驿", language: "zh-CN" },
        items: [
          {
            from: [3],
            item: {
              type: "place",
              id: "yard",
              name: "驿站院子",
              text: "院子里有一口老井。",
            },
          },
          {
            from: [3],
            item: {
              type: "place",
              id: "salt-store",
              name: "盐库",
              text: "东侧的盐库，门口挂着铁锁。",
            },
          },
          {
            from: [4],
            item: {
              type: "character",
              id: "su-wan",
              name: "苏晚",
              at: "yard",
              text: "驿站掌柜。",
            },
          },
          {
            from: [5],
            item: {
              type: "character",
              id: "a-mu",
              name: "阿木",
              at: "salt-store",
              text: "盐库门口打杂的伙计。",
            },
          },
          {
            from: [5],
            item: {
              type: "thing",
              id: "silver-coin",
              name: "银币",
              stock: { "a-mu": 3 },
              by: "owner",
            },
          },
          {
            from: [6],
            item: {
              type: "thing",
              id: "teapot",
              name: "老茶壶",
              stock: {},
              by: "owner",
            },
          },
          {
            from: [7],
            item: {
              type: "thing",
              id: "bronze-seal",
              name: "铜印",
              secret: true,
              stock: { "su-wan": 1 },
              by: "owner",
              text: "铜印表面刻着半枚盐字。",
            },
          },
          {
            from: [7],
            item: {
              type: "note",
              id: "seal-truth",
              name: "铜印真相",
              secret: true,
              text: "这是失踪盐官的官印，由苏晚藏在井砖后。",
            },
          },
          {
            from: [7],
            item: {
              type: "state",
              id: "envoy-suspicion",
              name: "盐官疑心",
              value: 0,
              secret: true,
            },
          },
          {
            from: [7],
            item: {
              type: "character",
              id: "shadow-spy",
              name: "暗探",
              at: "yard",
              secret: true,
              text: "潜伏在院子屋檐下的盐官耳目。",
            },
          },
          {
            from: [8],
            item: {
              type: "quest",
              id: "check-bags",
              name: "清点盐袋",
              text: "查清盐库里的破盐袋再告诉苏晚。",
              steps: ["玩家检查盐库里的破盐袋", "玩家把结果告诉苏晚"],
              reward: "阿木给玩家 2 枚银币",
            },
          },
          {
            from: [9],
            item: {
              type: "rule",
              id: "teapot-seal",
              secret: true,
              text: "玩家把老茶壶递给苏晚时，苏晚把铜印交给玩家，只给一次。",
            },
          },
          {
            from: [10],
            item: {
              type: "rule",
              id: "sandstorm-stop",
              text: "起风沙时不能离开驿站。",
            },
          },
          {
            from: [10],
            item: {
              type: "state",
              id: "weather",
              name: "天气",
              value: "晴",
              options: ["晴", "风沙"],
            },
          },
        ],
        questions: [
          {
            question: "游戏从哪里开始？",
            why: "文档写起点还没想好。",
            suggest: "游戏从驿站院子开始。",
            blocking: true,
          },
          {
            question: "老茶壶归谁、有几只？",
            why: "未写归属和数量。",
            suggest: "玩家开局持有 1 只老茶壶。",
          },
          {
            question: "苏晚是否会去盐库巡查？",
            why: "文档前后矛盾。",
            suggest: "苏晚平时留在院子里，傍晚去盐库巡查一次。",
          },
        ],
        suggestions: [
          {
            title: "增加井台石碑",
            text: "在驿站院子增加一块刻着旧盐道年份的石碑资料。",
            why: "增加世界细节。",
          },
          {
            title: "增加配乐清单",
            text: "准备一段风沙背景音乐清单（仅列资源需求）。",
            why: "方便后续配音。",
          },
        ],
        done: true,
      },
    },
  ],
};

/** Round-2 organize reply after answering Q1, Q2 (default), Q3 (default), keeping S4, dropping S5. */
const SALT_ROUND_2 = {
  toolCalls: [
    {
      name: "draft",
      input: {
        start: { item: "yard", from: [12] },
        items: [
          {
            from: [6, 13],
            item: {
              type: "thing",
              id: "teapot",
              name: "老茶壶",
              stock: { player: 1 },
              by: "owner",
            },
          },
          {
            from: [4, 14],
            item: {
              type: "character",
              id: "su-wan",
              name: "苏晚",
              at: "yard",
              text: "驿站掌柜，平时留在院子里，傍晚去盐库巡查一次。",
            },
          },
          {
            from: [15],
            item: {
              type: "note",
              id: "well-stele",
              name: "井台石碑",
              text: "刻着旧盐道年份的石碑。",
            },
          },
        ],
        // Model tries to re-ask an already-answered question -> must be dropped automatically!
        questions: [
          {
            question: "老茶壶归谁、有几只？",
            why: "重复发问测试",
            suggest: "玩家开局持有 1 只老茶壶。",
          },
        ],
        done: true,
      },
    },
  ],
};

const SALT_TRANSLATE_RULES = {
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
                id: "hand-teapot",
                name: "交出老茶壶",
                event: "玩家把老茶壶递给苏晚",
                repeat: "once",
                do: [
                  { give: { thing: "teapot", from: "player", to: "su-wan" } },
                  {
                    give: {
                      thing: "bronze-seal",
                      from: "su-wan",
                      to: "player",
                    },
                  },
                ],
              },
            ],
          },
          {
            rule: 2,
            items: [
              {
                type: "trigger",
                id: "sandstorm-ban",
                name: "风沙禁行",
                when: { weather: "风沙" },
                forbid: "离开驿站",
              },
            ],
          },
        ],
      },
    },
  ],
};

const SALT_TRANSLATE_EFFECTS = {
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
                    thing: "silver-coin",
                    from: "a-mu",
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

describe("covel create end-to-end acceptance (items 1-9)", () => {
  it("1 & 9: organizes, asks interactively (keep/drop/default/custom), re-organizes (same teapot id), translates, confirms, and plays two turns with and without plugin", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "salt-post");
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));
    mkdirSync(worldDir, { recursive: true });
    writeFileSync(path.join(worldDir, IDEA_FILE), SALT_POST_IDEA, "utf-8");

    // Interactive replies:
    // Q1 (blocking): custom answer -> "游戏从驿站院子开始。"
    // Q2 (teapot): Enter -> accepts default ("玩家开局持有 1 只老茶壶。")
    // Q3 (contradiction): Enter -> accepts default
    // S4 (stele): "y" -> keep
    // S5 (music): "" (Enter) -> drop
    // Confirm rules: "y" -> confirm all
    const term = makeInteractiveIO([
      "游戏从驿站院子开始。",
      "",
      "",
      "y",
      "",
      "y",
    ]);

    const model = scriptedModel([
      SALT_ROUND_1,
      SALT_ROUND_2,
      SALT_TRANSLATE_RULES,
      SALT_TRANSLATE_EFFECTS,
    ]);

    const res = await runCreate({
      dir: worldDir,
      withDirs: [questsDir],
      model,
      io: term.io,
    });
    model.assertDone();
    expect(res.exitCode, res.stderr).toBe(0);

    // Check acceptance #9: teapot kept its exact ID `teapot`, count 1 for player, and question is gone!
    const parsedRec = parseCreateRecord(
      readFileSync(path.join(worldDir, RECORD_FILE), "utf-8"),
    );
    expect(parsedRec.ok).toBe(true);
    if (!parsedRec.ok) return;
    expect(parsedRec.record.questions).toEqual([]);
    expect(parsedRec.record.suggestions).toEqual([]);
    expect(parsedRec.record.rejected).toEqual([
      {
        kind: "suggestion",
        text: "准备一段风沙背景音乐清单（仅列资源需求）。",
      },
    ]);
    const teapot = parsedRec.record.items.find((i) => i.item.id === "teapot");
    expect(teapot?.item.stock).toEqual({ player: 1 });
    expect(
      parsedRec.record.items.filter((i) => i.item.name === "老茶壶"),
    ).toHaveLength(1);

    // Verify covel check passes with ZERO errors and ZERO notices!
    const chk = checkPackages([worldDir], [questsDir]);
    expect(chk.exitCode).toBe(0);
    expect(chk.problems).toEqual([]);

    // Play TWO turns with quests plugin!
    const worldPkg = loadPackage(readPackageDir(worldDir));
    const questsPkg = loadPackage(readPackageDir(questsDir));
    const lib = buildLibrary([worldPkg, questsPkg], { code: new Map() });
    expect(lib.problems).toEqual([]);

    const rec = { toolCalls: [{ name: "record", input: { summary: "记下" } }] };
    const host = scriptedModel([
      "你站在盐井驿的院子里，手里拎着老茶壶。",
      // Turn 1: finish step 1 of check-bags
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              events: [
                {
                  event: "salt-post#check-bags.steps.1",
                  because: "检查了破盐袋",
                },
              ],
            },
          },
        ],
      },
      "你在盐库清点了破盐袋。",
      // Turn 2: finish step 2 of check-bags (triggers reward: +2 silver-coin!)
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              events: [
                {
                  event: "salt-post#check-bags.steps.2",
                  because: "告诉了苏晚",
                },
              ],
            },
          },
        ],
      },
      "你把结果告诉苏晚，阿木递给你两枚银币。",
    ]);
    const keeper = scriptedModel([rec, rec, rec]);

    const store = memoryStore();
    const game = await openGame({
      id: "salt-game",
      packages: [worldPkg, questsPkg],
      code: new Map(),
      store,
      models: { host, keeper, judge: silentJudge },
    });

    await (
      await game.start()
    ).settled;
    // Before finding the bronze seal, ZERO secrets (including secret state & secret character at yard) appear in player view!
    const openingViewJson = JSON.stringify(game.view());
    expect(openingViewJson).not.toContain("铜印");
    expect(openingViewJson).not.toContain("官印");
    expect(openingViewJson).not.toContain("seal-truth");
    expect(openingViewJson).not.toContain("bronze-seal");
    expect(openingViewJson).not.toContain("盐官疑心");
    expect(openingViewJson).not.toContain("envoy-suspicion");
    expect(openingViewJson).not.toContain("暗探");
    expect(openingViewJson).not.toContain("shadow-spy");
    expect(game.view().things.map((t) => `${t.thing.id}x${t.count}`)).toEqual([
      "teapotx1",
    ]);

    await (
      await game.play([{ text: "去盐库检查破盐袋" }])
    ).settled;
    const panelAfterT1 = game.view().panels[0]!;
    const stepsAfterT1 = panelAfterT1.rows[0]!.cells.find(
      (c) => c.kind === "steps",
    )!;
    expect(stepsAfterT1.kind === "steps" && stepsAfterT1.done).toEqual([
      "玩家检查盐库里的破盐袋",
    ]);

    await (
      await game.play([{ text: "回来把结果告诉苏晚" }])
    ).settled;
    // Quest completed (both steps done!), notice emitted, reward transferred 2 silver coins from a-mu (3 -> 1)!
    const stepsAfterT2 = game
      .view()
      .panels[0]!.rows[0]!.cells.find((c) => c.kind === "steps")!;
    expect(stepsAfterT2.kind === "steps" && stepsAfterT2.done).toEqual([
      "玩家检查盐库里的破盐袋",
      "玩家把结果告诉苏晚",
    ]);
    expect(game.view().notices.some((n) => n.text.includes("清点盐袋"))).toBe(
      true,
    );
    expect(
      Object.fromEntries(game.view().things.map((t) => [t.thing.id, t.count])),
    ).toEqual({ teapot: 1, "silver-coin": 2 });
    const finalState = foldLog((await store.read("salt-game")).entries);
    const coinItem = lib.items.get("salt-post#silver-coin");
    expect(
      coinItem?.type === "thing"
        ? thingCount(coinItem, "salt-post#a-mu", finalState)
        : -1,
    ).toBe(1);
    // Secrets STILL hidden from player view!
    const afterT2Json = JSON.stringify(game.view());
    expect(afterT2Json).not.toContain("铜印");
    expect(afterT2Json).not.toContain("官印");
    expect(afterT2Json).not.toContain("盐官疑心");
    expect(afterT2Json).not.toContain("暗探");
    host.assertDone();
    keeper.assertDone();

    // Also plays cleanly WITHOUT the quests plugin!
    const aloneLib = buildLibrary([worldPkg], { code: new Map() });
    expect(aloneLib.problems.filter((p) => p.level === "error")).toEqual([]);
    const aloneGame = await openGame({
      id: "salt-alone",
      packages: [worldPkg],
      code: new Map(),
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "开场。",
          { toolCalls: [{ name: "settle", input: {} }] },
          "你四处看看。",
        ]),
        keeper: scriptedModel([rec, rec]),
        judge: silentJudge,
      },
    });
    await (
      await aloneGame.start()
    ).settled;
    await (
      await aloneGame.play([{ text: "四处看看" }])
    ).settled;
    expect(aloneGame.view().panels).toEqual([]);
    expect(
      aloneGame.view().things.map((t) => `${t.thing.id}x${t.count}`),
    ).toEqual(["teapotx1"]);
  });

  it("2: model failure / text-only / never-done writes zero bytes to disk", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, IDEA_FILE), SALT_POST_IDEA, "utf-8");
    const before = snapshotDir(dir);

    const textOnly = await runCreate({
      dir,
      model: scriptedModel(["纯文字回答", "还是纯文字"]),
    });
    expect(textOnly.exitCode).toBe(1);
    expect(snapshotDir(dir)).toEqual(before);

    const badDone = { name: "draft", input: { done: true } };
    const alwaysBad = await runCreate({
      dir,
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                world: { id: "bad", name: "坏世界", language: "zh-CN" },
                items: [
                  {
                    from: [3],
                    item: { type: "place", id: "yard", name: "院子" },
                  },
                ],
                done: true,
              },
            },
          ],
        },
        { toolCalls: [badDone] },
        { toolCalls: [badDone] },
        { toolCalls: [badDone] },
      ]),
    });
    expect(alwaysBad.exitCode).toBe(1);
    expect(snapshotDir(dir)).toEqual(before);
  });

  it("3: does not write package while start is undecided, writes once answered, and preserves earlier playable package if start becomes undecided again", async () => {
    const tmp = makeTempDir();
    const dir = path.join(tmp, "world");
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, IDEA_FILE), SALT_POST_IDEA, "utf-8");

    // Round 1: blocking question on start -> writes ONLY idea.record.yaml, NOT package.yaml / items.yaml!
    const r1 = await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    expect(r1.exitCode, r1.stderr).toBe(0);
    expect(existsSync(path.join(dir, RECORD_FILE))).toBe(true);
    expect(existsSync(path.join(dir, GENERATED_PACKAGE_FILE))).toBe(false);
    expect(existsSync(path.join(dir, GENERATED_ITEMS_FILE))).toBe(false);

    // Round 2: answer via CLI flags + --model -> now writes package.yaml & items.yaml!
    const r2 = await runCreate({
      dir,
      withDirs: [questsDir],
      answer: ["1=游戏从驿站院子开始。"],
      defaults: true,
      keep: ["4"],
      drop: ["5"],
      model: scriptedModel([
        SALT_ROUND_2,
        SALT_TRANSLATE_RULES,
        SALT_TRANSLATE_EFFECTS,
      ]),
    });
    expect(r2.exitCode, r2.stderr).toBe(0);
    expect(existsSync(path.join(dir, GENERATED_PACKAGE_FILE))).toBe(true);
    expect(existsSync(path.join(dir, GENERATED_ITEMS_FILE))).toBe(true);
    const v1PkgBytes = readFileSync(path.join(dir, GENERATED_PACKAGE_FILE));
    const v1ItemsBytes = readFileSync(path.join(dir, GENERATED_ITEMS_FILE));

    // Confirm rules so v1 is playable.
    expect(
      (await runRules({ dir, withDirs: [questsDir], confirm: "all" })).exitCode,
    ).toBe(0);

    // Round 3: edit idea.md so start is undecided again -> re-organize returns a blocking question.
    // Previous playable package.yaml and items.yaml MUST stay byte-for-byte intact and playable!
    const edited = readFileSync(path.join(dir, IDEA_FILE), "utf-8").replace(
      "- 问：游戏从哪里开始？ 答：游戏从驿站院子开始。",
      "- 起点我现在又没想好了。",
    );
    writeFileSync(path.join(dir, IDEA_FILE), edited, "utf-8");
    const r3 = await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                items: [
                  {
                    from: [12],
                    item: {
                      type: "note",
                      id: "open-thought",
                      name: "待定说明",
                      text: "起点待重新决定。",
                    },
                  },
                ],
                questions: [
                  {
                    question: "新的起点在哪里？",
                    why: "作者改主意了。",
                    suggest: "还是从驿站院子开始。",
                    blocking: true,
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(r3.exitCode, r3.stderr).toBe(0);
    expect(readFileSync(path.join(dir, GENERATED_PACKAGE_FILE))).toEqual(
      v1PkgBytes,
    );
    expect(readFileSync(path.join(dir, GENERATED_ITEMS_FILE))).toEqual(
      v1ItemsBytes,
    );
    const stillPlayable = buildLibrary(
      [
        loadPackage(readPackageDir(dir)),
        loadPackage(readPackageDir(questsDir)),
      ],
      { code: new Map() },
    );
    expect(stillPlayable.start).toBe("salt-post#yard");
    expect(stillPlayable.problems).toEqual([]);
  });

  it("4: rejects old numbers, contradictory flags, missing plugins, and edited idea.md with zero bytes changed; keeps author edits made while model thinks", async () => {
    const tmp = makeTempDir();
    const dir = path.join(tmp, "world");
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, IDEA_FILE), SALT_POST_IDEA, "utf-8");

    expect(
      (
        await runCreate({
          dir,
          withDirs: [questsDir],
          model: scriptedModel([SALT_ROUND_1]),
        })
      ).exitCode,
    ).toBe(0);

    // Drop #5 first so #5 becomes an old processed number.
    expect(
      (await runCreate({ dir, withDirs: [questsDir], drop: ["5"] })).exitCode,
    ).toBe(0);

    const snap = snapshotDir(dir);

    // 1. Old number (#5), unknown number (#99), "all", contradictory flags (--keep 4 --drop 4), missing --with plugin.
    const rejections = [
      runCreate({ dir, withDirs: [questsDir], keep: ["5"] }),
      runCreate({ dir, withDirs: [questsDir], keep: ["99"] }),
      runCreate({ dir, withDirs: [questsDir], keep: ["all"] }),
      runCreate({ dir, withDirs: [questsDir], keep: ["4"], drop: ["4"] }),
      runCreate({
        dir,
        withDirs: [questsDir],
        keep: ["4"],
        answer: ["4=改写"],
      }),
      runCreate({ dir, withDirs: [questsDir], drop: ["1"] }), // blocking question cannot be dropped
      runCreate({ dir, keep: ["4"] }), // previously used plugin `covel/quests` missing!
    ];
    for (const p of rejections) {
      const r = await p;
      expect(r.exitCode).toBe(1);
      expect(snapshotDir(dir)).toEqual(snap);
    }

    // Missing plugin error includes copy-to-empty-folder instruction.
    const missingPlug = await runCreate({ dir });
    expect(missingPlug.exitCode).toBe(1);
    expect(missingPlug.stderr).toContain("covel/quests");
    expect(missingPlug.stderr).toContain("空目录");
    expect(snapshotDir(dir)).toEqual(snap);

    // 2. Editing idea.md after last organize rejects choices with ZERO bytes written!
    const editedIdea = `${SALT_POST_IDEA}\n作者手改的一句补充。\n`;
    writeFileSync(path.join(dir, IDEA_FILE), editedIdea, "utf-8");
    const afterEditSnap = snapshotDir(dir);
    const staleChoice = await runCreate({
      dir,
      withDirs: [questsDir],
      keep: ["4"],
    });
    expect(staleChoice.exitCode).toBe(1);
    expect(snapshotDir(dir)).toEqual(afterEditSnap);

    // 3. Author edits idea.md WHILE model is thinking -> author's edit stays intact!
    const midEditText = `${editedIdea}\n模型思考期间作者写下的新设定。\n`;
    const thinkingModel = scriptedModel([
      async () => {
        writeFileSync(path.join(dir, IDEA_FILE), midEditText, "utf-8");
        return {
          toolCalls: [
            {
              name: "draft",
              input: {
                items: [
                  {
                    from: [11],
                    item: {
                      type: "note",
                      id: "extra-note",
                      name: "补充设定",
                      text: "作者手改的一句补充。",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      },
    ]);
    const resMid = await runCreate({
      dir,
      withDirs: [questsDir],
      model: thinkingModel,
    });
    expect(resMid.exitCode).toBe(0);
    expect(readFileSync(path.join(dir, IDEA_FILE), "utf-8")).toBe(midEditText);

    // 4. Concurrent record mutation by another covel create (both existing record and first-time race) -> refuses to write!
    const raceDir = path.join(makeTempDir(), "rec-race");
    mkdirSync(raceDir, { recursive: true });
    writeFileSync(path.join(raceDir, IDEA_FILE), SALT_POST_IDEA, "utf-8");
    expect(
      (
        await runCreate({
          dir: raceDir,
          withDirs: [questsDir],
          model: scriptedModel([SALT_ROUND_1]),
        })
      ).exitCode,
    ).toBe(0);
    const slowA = await runCreate({
      dir: raceDir,
      withDirs: [questsDir],
      model: scriptedModel([
        async () => {
          // Process B drops #5 while Process A is waiting on the model!
          expect(
            (
              await runCreate({
                dir: raceDir,
                withDirs: [questsDir],
                drop: ["5"],
              })
            ).exitCode,
          ).toBe(0);
          return { toolCalls: [{ name: "draft", input: { done: true } }] };
        },
      ]),
    });
    expect(slowA.exitCode).toBe(1);
    expect(slowA.stderr).toContain("另一个 covel create");
    // B's drop of #5 stayed intact (was NOT resurrected by A!).
    const recAfterRace = parseCreateRecord(
      readFileSync(path.join(raceDir, RECORD_FILE), "utf-8"),
    );
    expect(recAfterRace.ok).toBe(true);
    if (recAfterRace.ok) {
      expect(recAfterRace.record.suggestions.map((s) => s.number)).toEqual([4]);
    }

    // Two concurrent first-time organizes: B finishes first -> A refuses to overwrite!
    const firstRaceDir = path.join(makeTempDir(), "first-race");
    mkdirSync(firstRaceDir, { recursive: true });
    writeFileSync(path.join(firstRaceDir, IDEA_FILE), SALT_POST_IDEA, "utf-8");
    const firstA = await runCreate({
      dir: firstRaceDir,
      withDirs: [questsDir],
      model: scriptedModel([
        async () => {
          expect(
            (
              await runCreate({
                dir: firstRaceDir,
                withDirs: [questsDir],
                model: scriptedModel([SALT_ROUND_1]),
              })
            ).exitCode,
          ).toBe(0);
          return SALT_ROUND_1;
        },
      ]),
    });
    expect(firstA.exitCode).toBe(1);
    expect(firstA.stderr).toContain("另一个 covel create");

    // 5. Unorganized appended choices show "有 N 段还没整理进去" & --model, and persist followUp across restarts; drop-only also sets followUp!
    const fuDir = path.join(makeTempDir(), "followup");
    mkdirSync(fuDir, { recursive: true });
    writeFileSync(path.join(fuDir, IDEA_FILE), SALT_POST_IDEA, "utf-8");
    expect(
      (
        await runCreate({
          dir: fuDir,
          withDirs: [questsDir],
          model: scriptedModel([SALT_ROUND_1]),
        })
      ).exitCode,
    ).toBe(0);
    // Drop-only with --model -> followUp = true, so new suggestion is ignored!
    const dropOnlyRes = await runCreate({
      dir: fuDir,
      withDirs: [questsDir],
      drop: ["5"],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                suggestions: [
                  { title: "不该收", text: "不该收的新补充。", why: "测试" },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(dropOnlyRes.exitCode, dropOnlyRes.stderr).toBe(0);
    const afterDropRec = parseCreateRecord(
      readFileSync(path.join(fuDir, RECORD_FILE), "utf-8"),
    );
    expect(
      afterDropRec.ok && afterDropRec.record.suggestions.map((s) => s.number),
    ).toEqual([4]);

    // Apply --keep 4 WITHOUT --model -> view shows "有 1 段还没整理进去" and next --model keeps followUp = true!
    const keepOnly = await runCreate({
      dir: fuDir,
      withDirs: [questsDir],
      keep: ["4"],
    });
    expect(keepOnly.exitCode, keepOnly.stderr).toBe(0);
    expect(keepOnly.stdout).toContain("有 1 段还没整理进去");
    expect(keepOnly.stdout).toContain("--model");
    expect(keepOnly.stdout).not.toContain("开始试玩");

    const laterOrg = await runCreate({
      dir: fuDir,
      withDirs: [questsDir],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                items: [
                  {
                    from: [12],
                    item: {
                      type: "note",
                      id: "stele",
                      name: "井台石碑",
                      text: "刻着旧盐道年份的石碑。",
                    },
                  },
                ],
                suggestions: [
                  { title: "重启后也不该收", text: "新补充。", why: "测试" },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(laterOrg.exitCode, laterOrg.stderr).toBe(0);
    const afterLaterRec = parseCreateRecord(
      readFileSync(path.join(fuDir, RECORD_FILE), "utf-8"),
    );
    expect(afterLaterRec.ok && afterLaterRec.record.suggestions).toEqual([]);
  });

  it("5: survives crash at EVERY write point (including half-append and every package swap step) without activating old translations or duplicating text, and preserves concurrent editor saves", async () => {
    const tmp = makeTempDir();
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));

    // --- Part A: Append crashes (3 write points: after pendingAppend record, mid-append half bytes, after full append) ---
    const makeAppendFixture = () => {
      const dir = path.join(makeTempDir(), "append");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, IDEA_FILE), SALT_POST_IDEA, "utf-8");
      return dir;
    };

    // Baseline clean append for exact comparison.
    const baseDir = makeAppendFixture();
    expect(
      (
        await runCreate({
          dir: baseDir,
          withDirs: [questsDir],
          model: scriptedModel([SALT_ROUND_1]),
        })
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await runCreate({
          dir: baseDir,
          withDirs: [questsDir],
          answer: ["1=游戏从驿站院子开始。"],
          defaults: true,
          keep: ["4"],
          drop: ["5"],
        })
      ).exitCode,
    ).toBe(0);
    const expectedIdeaAfterAppend = readFileSync(
      path.join(baseDir, IDEA_FILE),
      "utf-8",
    );
    const expectedRecAfterAppend = readFileSync(
      path.join(baseDir, RECORD_FILE),
      "utf-8",
    );

    for (const mode of [
      "after-pending-record",
      "half-append",
      "after-full-append",
    ] as const) {
      const dir = makeAppendFixture();
      expect(
        (
          await runCreate({
            dir,
            withDirs: [questsDir],
            model: scriptedModel([SALT_ROUND_1]),
          })
        ).exitCode,
      ).toBe(0);

      let recWrites = 0;
      const hooks: CreateFsHooks = {
        writeAtomic(filePath, content) {
          writeFileSync(filePath, content, "utf-8");
          if (filePath.endsWith(RECORD_FILE)) {
            recWrites++;
            if (mode === "after-pending-record" && recWrites === 1) {
              throw new Error("simulated crash after pendingAppend");
            }
          }
        },
        appendFile(filePath, bytes) {
          const fd = openSync(filePath, "a");
          try {
            if (mode === "half-append") {
              writeSync(fd, bytes.subarray(0, Math.floor(bytes.length / 2)));
              throw new Error("simulated crash mid-append");
            }
            writeSync(fd, bytes);
          } finally {
            closeSync(fd);
          }
          if (mode === "after-full-append") {
            throw new Error("simulated crash after full append");
          }
        },
      };

      const crashed = await runCreate({
        dir,
        withDirs: [questsDir],
        answer: ["1=游戏从驿站院子开始。"],
        defaults: true,
        keep: ["4"],
        drop: ["5"],
        fsHooks: hooks,
      });
      expect(crashed.exitCode, mode).toBe(1);

      // Re-run covel create (view mode) -> automatically recovers pendingAppend cleanly without duplicating!
      const recovered = await runCreate({ dir, withDirs: [questsDir] });
      expect(recovered.exitCode, `${mode}: ${recovered.stderr}`).toBe(0);
      expect(recovered.stdout, mode).toContain("已接着写完上次的选择：");
      expect(readFileSync(path.join(dir, IDEA_FILE), "utf-8"), mode).toBe(
        expectedIdeaAfterAppend,
      );
      expect(readFileSync(path.join(dir, RECORD_FILE), "utf-8"), mode).toBe(
        expectedRecAfterAppend,
      );
    }

    // Half-append cut RIGHT IN THE MIDDLE of a 3-byte Chinese UTF-8 character (`已` in `## 已确认的补充`)
    // when idea.md has no trailing newline -> raw bytes are invalid UTF-8, yet recovery MUST succeed!
    const midCharDir = makeAppendFixture();
    writeFileSync(
      path.join(midCharDir, IDEA_FILE),
      SALT_POST_IDEA.trimEnd(),
      "utf-8",
    );
    await runCreate({
      dir: midCharDir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    const midCharCrash = await runCreate({
      dir: midCharDir,
      withDirs: [questsDir],
      keep: ["4"],
      fsHooks: {
        appendFile(filePath, bytes) {
          // `\n\n## ` is 5 bytes; byte 6 is the first byte of 3-byte `已` -> invalid UTF-8!
          const fd = openSync(filePath, "a");
          try {
            writeSync(fd, bytes.subarray(0, 6));
          } finally {
            closeSync(fd);
          }
          throw new Error("crash mid-utf8-char");
        },
      },
    });
    expect(midCharCrash.exitCode).toBe(1);
    const midCharRec = await runCreate({
      dir: midCharDir,
      withDirs: [questsDir],
    });
    expect(midCharRec.exitCode, midCharRec.stderr).toBe(0);
    expect(midCharRec.stdout).toContain("已接着写完上次的选择：#4");
    expect(readFileSync(path.join(midCharDir, IDEA_FILE), "utf-8")).toContain(
      "## 已确认的补充\n\n- 在驿站院子增加一块刻着旧盐道年份的石碑资料。",
    );

    // Short-write during resume (only 2 bytes written) AND editor overwrite wiping append before verify:
    // MUST return exitCode 1 and KEEP pendingAppend so next run finishes cleanly!
    for (const badWrite of ["short-write", "wiped-before-verify"] as const) {
      const swDir = makeAppendFixture();
      await runCreate({
        dir: swDir,
        withDirs: [questsDir],
        model: scriptedModel([SALT_ROUND_1]),
      });
      await runCreate({
        dir: swDir,
        withDirs: [questsDir],
        keep: ["4"],
        fsHooks: {
          writeAtomic(filePath, content) {
            writeFileSync(filePath, content, "utf-8");
            throw new Error("crash after pending");
          },
        },
      });
      const failedResume = await runCreate({
        dir: swDir,
        withDirs: [questsDir],
        fsHooks: {
          appendFile(filePath, bytes) {
            if (badWrite === "short-write") {
              const fd = openSync(filePath, "a");
              try {
                writeSync(fd, bytes.subarray(0, 2));
              } finally {
                closeSync(fd);
              }
            } else {
              // Simulate editor overwriting file right before verify, erasing the append.
              writeFileSync(filePath, SALT_POST_IDEA, "utf-8");
            }
          },
        },
      });
      expect(failedResume.exitCode, badWrite).toBe(1);
      const stillPending = parseCreateRecord(
        readFileSync(path.join(swDir, RECORD_FILE), "utf-8"),
      );
      expect(
        stillPending.ok && stillPending.record.pendingAppend !== undefined,
        badWrite,
      ).toBe(true);
      // Next clean run finishes recovery cleanly!
      const cleanFinish = await runCreate({
        dir: swDir,
        withDirs: [questsDir],
      });
      expect(cleanFinish.exitCode, `${badWrite}: ${cleanFinish.stderr}`).toBe(
        0,
      );
      expect(readFileSync(path.join(swDir, IDEA_FILE), "utf-8")).toContain(
        "在驿站院子增加一块刻着旧盐道年份的石碑资料",
      );
    }

    // Crash during pendingAppend + author edits idea.md before recovery:
    // MUST display unwritten text BEFORE clearing pendingAppend, and leave suggestion #4 open!
    const editedAfterCrashDir = makeAppendFixture();
    await runCreate({
      dir: editedAfterCrashDir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    const crashBeforeAppend = await runCreate({
      dir: editedAfterCrashDir,
      withDirs: [questsDir],
      keep: ["4"],
      fsHooks: {
        writeAtomic(filePath, content) {
          writeFileSync(filePath, content, "utf-8");
          throw new Error("crash before append");
        },
      },
    });
    expect(crashBeforeAppend.exitCode).toBe(1);
    const manualAfterCrash = `${SALT_POST_IDEA}\n作者崩溃后自己改了文档。\n`;
    writeFileSync(
      path.join(editedAfterCrashDir, IDEA_FILE),
      manualAfterCrash,
      "utf-8",
    );
    const eventOrder: string[] = [];
    const noAutoWrite = await runCreate({
      dir: editedAfterCrashDir,
      withDirs: [questsDir],
      io: {
        write: () => {},
        error: (msg) => {
          if (msg.includes("石碑资料")) eventOrder.push("emit-unwritten");
        },
      },
      fsHooks: {
        writeAtomic(filePath, content) {
          if (filePath.endsWith(RECORD_FILE)) eventOrder.push("clear-pending");
          writeFileSync(filePath, content, "utf-8");
        },
      },
    });
    expect(noAutoWrite.exitCode).toBe(1);
    expect(eventOrder).toEqual(["emit-unwritten", "clear-pending"]);
    expect(noAutoWrite.stderr).toContain(
      "在驿站院子增加一块刻着旧盐道年份的石碑资料",
    );
    expect(
      readFileSync(path.join(editedAfterCrashDir, IDEA_FILE), "utf-8"),
    ).toBe(manualAfterCrash);
    const reopenedRec = parseCreateRecord(
      readFileSync(path.join(editedAfterCrashDir, RECORD_FILE), "utf-8"),
    );
    expect(
      reopenedRec.ok &&
        reopenedRec.record.pendingAppend === undefined &&
        reopenedRec.record.suggestions.some((s) => s.number === 4),
    ).toBe(true);

    // Author manually pastes pending text after editing doc -> settles cleanly without duplicating!
    const manualPasteDir = makeAppendFixture();
    await runCreate({
      dir: manualPasteDir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    await runCreate({
      dir: manualPasteDir,
      withDirs: [questsDir],
      keep: ["4"],
      fsHooks: {
        writeAtomic(filePath, content) {
          writeFileSync(filePath, content, "utf-8");
          throw new Error("crash before append");
        },
      },
    });
    writeFileSync(
      path.join(manualPasteDir, IDEA_FILE),
      `${SALT_POST_IDEA.replace("老井", "古井")}\n## 已确认的补充\n\n- 在驿站院子增加一块刻着旧盐道年份的石碑资料。\n`,
      "utf-8",
    );
    const pastedRec = await runCreate({
      dir: manualPasteDir,
      withDirs: [questsDir],
    });
    expect(pastedRec.exitCode, pastedRec.stderr).toBe(0);
    expect(
      readFileSync(path.join(manualPasteDir, IDEA_FILE), "utf-8").match(
        /石碑资料/g,
      ),
    ).toHaveLength(1);

    // NUL in suggestion & UTF-8 BOM idea.md survive two consecutive appends and remain readable!
    const bomDir = makeAppendFixture();
    writeFileSync(
      path.join(bomDir, IDEA_FILE),
      `\uFEFF${SALT_POST_IDEA}`,
      "utf-8",
    );
    const bomRound1 = structuredClone(SALT_ROUND_1);
    bomRound1.toolCalls[0]!.input.suggestions[0]!.text =
      "增加\x00石碑\x07资料。";
    expect(
      (
        await runCreate({
          dir: bomDir,
          withDirs: [questsDir],
          model: scriptedModel([bomRound1]),
        })
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await runCreate({
          dir: bomDir,
          withDirs: [questsDir],
          answer: ["1=从院子\x00开始。"],
        })
      ).exitCode,
    ).toBe(0);
    // Second consecutive choice append on UTF-8 BOM idea.md MUST succeed (hash matches BOM bytes)!
    const bomSecond = await runCreate({
      dir: bomDir,
      withDirs: [questsDir],
      keep: ["4"],
    });
    expect(bomSecond.exitCode, bomSecond.stderr).toBe(0);
    const bomBytes = readFileSync(path.join(bomDir, IDEA_FILE));
    expect(bomBytes.includes(0)).toBe(false);
    expect(bomBytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));

    // --- Part B: Concurrent editor save between last read and O_APPEND preserves BOTH sides ---
    const editorDir = makeAppendFixture();
    expect(
      (
        await runCreate({
          dir: editorDir,
          withDirs: [questsDir],
          model: scriptedModel([SALT_ROUND_1]),
        })
      ).exitCode,
    ).toBe(0);
    const editorExtra = "\n编辑器同时保存的新段落：南门外有座破亭子。\n";
    const editorRes = await runCreate({
      dir: editorDir,
      withDirs: [questsDir],
      keep: ["4"],
      fsHooks: {
        appendFile(filePath, bytes) {
          // Simulate external editor saving right before our O_APPEND runs.
          const current = readFileSync(filePath, "utf-8");
          writeFileSync(filePath, `${current}${editorExtra}`, "utf-8");
          const fd = openSync(filePath, "a");
          try {
            writeSync(fd, bytes);
          } finally {
            closeSync(fd);
          }
        },
      },
    });
    expect(editorRes.exitCode, editorRes.stderr).toBe(0);
    const mergedIdea = readFileSync(path.join(editorDir, IDEA_FILE), "utf-8");
    expect(mergedIdea).toContain("南门外有座破亭子");
    expect(mergedIdea).toContain("在驿站院子增加一块刻着旧盐道年份的石碑资料");

    // --- Part C: Package swap crashes at EVERY write point (Step 1, Step 2, Step 3a, Step 3b) ---
    const buildV1ConfirmedDir = async () => {
      const dir = makeAppendFixture();
      await runCreate({
        dir,
        withDirs: [questsDir],
        model: scriptedModel([SALT_ROUND_1]),
      });
      await runCreate({
        dir,
        withDirs: [questsDir],
        answer: ["1=游戏从驿站院子开始。"],
        defaults: true,
        keep: ["4"],
        drop: ["5"],
        model: scriptedModel([
          SALT_ROUND_2,
          SALT_TRANSLATE_RULES,
          SALT_TRANSLATE_EFFECTS,
        ]),
      });
      expect(
        (await runRules({ dir, withDirs: [questsDir], confirm: "all" }))
          .exitCode,
      ).toBe(0);
      // Edit one line so v2 changes items.yaml and triggers full 3-step swap!
      const v1Idea = readFileSync(path.join(dir, IDEA_FILE), "utf-8");
      writeFileSync(
        path.join(dir, IDEA_FILE),
        v1Idea
          .replace("井台石碑", "古盐井石碑")
          .replace(
            "增加一块刻着旧盐道年份的石碑资料",
            "增加一块刻着古盐道年份的石碑资料",
          ),
        "utf-8",
      );
      return dir;
    };

    const v2Model = () =>
      scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                items: [
                  {
                    from: [15],
                    item: {
                      type: "note",
                      id: "well-stele",
                      name: "古盐道石碑",
                      text: "刻着古盐道年份的石碑。",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]);

    // Baseline uninterrupted v2.
    const cleanV2 = await buildV1ConfirmedDir();
    expect(
      (
        await runCreate({
          dir: cleanV2,
          withDirs: [questsDir],
          model: v2Model(),
        })
      ).exitCode,
    ).toBe(0);
    const expectedV2Pkg = readFileSync(
      path.join(cleanV2, GENERATED_PACKAGE_FILE),
      "utf-8",
    );
    const expectedV2Items = readFileSync(
      path.join(cleanV2, GENERATED_ITEMS_FILE),
      "utf-8",
    );
    const expectedV2Lock = readFileSync(path.join(cleanV2, LOCK_FILE), "utf-8");
    const expectedV2Rec = readFileSync(
      path.join(cleanV2, RECORD_FILE),
      "utf-8",
    );

    for (const crashTarget of [
      RECORD_FILE, // Step 1 (writing: true)
      LOCK_FILE, // Step 2 (confirmations stripped)
      GENERATED_PACKAGE_FILE, // Step 3a
      GENERATED_ITEMS_FILE, // Step 3b
    ] as const) {
      const dir = await buildV1ConfirmedDir();
      let crashedOnce = false;
      const resCrash = await runCreate({
        dir,
        withDirs: [questsDir],
        model: v2Model(),
        fsHooks: {
          writeAtomic(filePath, content) {
            writeFileSync(filePath, content, "utf-8");
            if (!crashedOnce && path.basename(filePath) === crashTarget) {
              crashedOnce = true;
              throw new Error(`simulated crash after writing ${crashTarget}`);
            }
          },
        },
      });
      expect(resCrash.exitCode, crashTarget).toBe(1);

      // Immediately after crash: `covel rules --confirm` AND `covel rules --model` MUST refuse!
      const rulesBlocked = await runRules({
        dir,
        withDirs: [questsDir],
        confirm: "all",
      });
      expect(rulesBlocked.exitCode, crashTarget).toBe(1);
      expect(rulesBlocked.stderr, crashTarget).toContain("covel create");

      const rulesModelBlocked = await runRules({
        dir,
        withDirs: [questsDir],
        model: scriptedModel([]),
      });
      expect(rulesModelBlocked.exitCode, crashTarget).toBe(1);
      expect(rulesModelBlocked.requests, crashTarget).toBe(0);
      expect(rulesModelBlocked.stderr, crashTarget).toContain("covel create");

      // After Step 2 / Step 3a / Step 3b, immediately loading the package activates ZERO confirmed rules/effects!
      if (crashTarget !== RECORD_FILE) {
        const midPkg = loadPackage(readPackageDir(dir));
        expect(
          midPkg.rules.some((r) => r.status === "confirmed"),
          crashTarget,
        ).toBe(false);
        expect(
          midPkg.effects.some((e) => e.confirmed === true),
          crashTarget,
        ).toBe(false);
      } else {
        // After Step 1, v2 items have NOT been written yet (still v1 on disk).
        expect(
          readFileSync(path.join(dir, GENERATED_ITEMS_FILE), "utf-8"),
        ).not.toContain("古盐道石碑");
      }

      // Re-run `covel create <dir>` (no --model needed!) -> resumes from Step 2 and reaches exact clean v2 state!
      const resumed = await runCreate({ dir, withDirs: [questsDir] });
      expect(resumed.exitCode, `${crashTarget}: ${resumed.stderr}`).toBe(0);
      expect(
        readFileSync(path.join(dir, GENERATED_PACKAGE_FILE), "utf-8"),
        crashTarget,
      ).toBe(expectedV2Pkg);
      expect(
        readFileSync(path.join(dir, GENERATED_ITEMS_FILE), "utf-8"),
        crashTarget,
      ).toBe(expectedV2Items);
      expect(
        readFileSync(path.join(dir, LOCK_FILE), "utf-8"),
        crashTarget,
      ).toBe(expectedV2Lock);
      expect(
        readFileSync(path.join(dir, RECORD_FILE), "utf-8"),
        crashTarget,
      ).toBe(expectedV2Rec);
    }
  });

  it("6: editing one sentence updates only its item and clears all confirmations; editing nothing leaves covel.lock.yaml byte-identical", async () => {
    const tmp = makeTempDir();
    const dir = path.join(tmp, "world");
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, IDEA_FILE), SALT_POST_IDEA, "utf-8");

    await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    await runCreate({
      dir,
      withDirs: [questsDir],
      answer: ["1=游戏从驿站院子开始。"],
      defaults: true,
      keep: ["4"],
      drop: ["5"],
      model: scriptedModel([
        SALT_ROUND_2,
        SALT_TRANSLATE_RULES,
        SALT_TRANSLATE_EFFECTS,
      ]),
    });
    expect(
      (await runRules({ dir, withDirs: [questsDir], confirm: "all" })).exitCode,
    ).toBe(0);

    const lockBeforeNoop = readFileSync(path.join(dir, LOCK_FILE));

    // Re-run with NOTHING changed -> covel.lock.yaml is 100% byte-identical!
    const noopRes = await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([
        { toolCalls: [{ name: "draft", input: { done: true } }] },
      ]),
    });
    expect(noopRes.exitCode, noopRes.stderr).toBe(0);
    expect(readFileSync(path.join(dir, LOCK_FILE))).toEqual(lockBeforeNoop);

    // Edit ONE sentence (the stele paragraph) -> only `well-stele` changes; EVERY other item stays identical (even if model tries to rename `yard` without citing a new paragraph!); ALL lock confirmations cleared!
    const pkgBeforeEdit = loadPackage(readPackageDir(dir));
    const untouchedBefore = pkgBeforeEdit.items
      .filter((i) => i.type !== "trigger" && i.id !== "well-stele")
      .map(({ source: _src, ...rest }) => rest);
    expect(untouchedBefore.length).toBeGreaterThan(5);

    const ideaNow = readFileSync(path.join(dir, IDEA_FILE), "utf-8");
    writeFileSync(
      path.join(dir, IDEA_FILE),
      ideaNow.replace(
        "刻着旧盐道年份的石碑资料",
        "刻着百年盐道年份的青石碑资料",
      ),
      "utf-8",
    );
    const editRes = await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                items: [
                  {
                    from: [15],
                    item: {
                      type: "note",
                      id: "well-stele",
                      name: "青石碑",
                      text: "刻着百年盐道年份的青石碑。",
                    },
                  },
                  // Model tries gratuitous rewrite of untouched `yard` -> protected!
                  {
                    from: [3],
                    item: {
                      type: "place",
                      id: "yard",
                      name: "被篡改的院子",
                      text: "篡改正文。",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(editRes.exitCode, editRes.stderr).toBe(0);

    const pkg = loadPackage(readPackageDir(dir));
    const untouchedAfter = pkg.items
      .filter((i) => i.type !== "trigger" && i.id !== "well-stele")
      .map(({ source: _src, ...rest }) => rest);
    expect(untouchedAfter).toEqual(untouchedBefore);
    expect(pkg.items.find((i) => i.id === "well-stele")?.name).toBe("青石碑");
    // Assert non-empty rules & effects BEFORE checking every status = pending!
    expect(pkg.rules.length).toBeGreaterThan(0);
    expect(pkg.effects.length).toBeGreaterThan(0);
    expect(pkg.rules.every((r) => r.status === "pending")).toBe(true);
    expect(pkg.effects.every((e) => e.confirmed === false)).toBe(true);
  });

  it("7: refuses hand-edited generated files, unexpected package files, and broken record without touching a single byte; --overwrite replaces hand-edited files", async () => {
    const tmp = makeTempDir();
    const dir = path.join(tmp, "world");
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, IDEA_FILE), SALT_POST_IDEA, "utf-8");

    // 1. Pre-existing package.yaml without record -> refused!
    writeFileSync(
      path.join(dir, GENERATED_PACKAGE_FILE),
      "kind: world\nid: manual\nstart: x\n",
      "utf-8",
    );
    const snap1 = snapshotDir(dir);
    const unusedModel = scriptedModel([]);
    const preExist = await runCreate({
      dir,
      withDirs: [questsDir],
      model: unusedModel,
    });
    expect(preExist.exitCode).toBe(1);
    expect(preExist.stderr).toContain("--overwrite");
    expect(unusedModel.requests).toHaveLength(0);
    expect(snapshotDir(dir)).toEqual(snap1);

    // Clean up manual package.yaml, organize normally.
    rmSync(path.join(dir, GENERATED_PACKAGE_FILE));
    await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    await runCreate({
      dir,
      withDirs: [questsDir],
      answer: ["1=游戏从驿站院子开始。"],
      defaults: true,
      keep: ["4"],
      drop: ["5"],
      model: scriptedModel([
        SALT_ROUND_2,
        SALT_TRANSLATE_RULES,
        SALT_TRANSLATE_EFFECTS,
      ]),
    });

    // 2. Unexpected extra package files (`old.yaml`, uppercase `ITEMS.YAML`, >1 MB `assets/big.bin`) -> refused, 0 bytes changed!
    for (const [rel, data] of [
      ["old.yaml", Buffer.from("items: []\n")],
      ["ITEMS.YAML", Buffer.from("items: []\n")],
      ["assets/big.bin", Buffer.alloc(1_048_577, 1)],
    ] as const) {
      const target = path.join(dir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, data);
      const snapExtra = snapshotDir(dir);
      const extraRes = await runCreate({
        dir,
        withDirs: [questsDir],
        model: unusedModel,
      });
      expect(extraRes.exitCode, rel).toBe(1);
      expect(snapshotDir(dir), rel).toEqual(snapExtra);
      rmSync(target);
    }

    // 3. Hand-edited `items.yaml` -> refused for BOTH `--model` AND `--keep` alone (0 bytes changed)!
    //    AND when confirmed, hand-editing items.yaml to match target + `--overwrite` MUST still strip confirmations (#6)!
    expect(
      (await runRules({ dir, withDirs: [questsDir], confirm: "all" })).exitCode,
    ).toBe(0);
    const origItems = readFileSync(
      path.join(dir, GENERATED_ITEMS_FILE),
      "utf-8",
    );
    writeFileSync(
      path.join(dir, GENERATED_ITEMS_FILE),
      `${origItems}# hand edit\n`,
      "utf-8",
    );
    const snap3 = snapshotDir(dir);
    expect(
      (await runCreate({ dir, withDirs: [questsDir], model: unusedModel }))
        .exitCode,
    ).toBe(1);
    expect(
      (await runCreate({ dir, withDirs: [questsDir], keep: ["4"] })).exitCode,
    ).toBe(1);
    expect(snapshotDir(dir)).toEqual(snap3);

    // Hand-edit items.yaml to the EXACT content the next model output will derive, with lock still confirmed!
    const exactNewItems = origItems.replace(
      "刻着旧盐道年份的石碑。",
      "刻着新盐道年份的石碑。",
    );
    writeFileSync(path.join(dir, GENERATED_ITEMS_FILE), exactNewItems, "utf-8");
    const editedForMatch = readFileSync(
      path.join(dir, IDEA_FILE),
      "utf-8",
    ).replace("旧盐道年份", "新盐道年份");
    writeFileSync(path.join(dir, IDEA_FILE), editedForMatch, "utf-8");
    const overwriteRes = await runCreate({
      dir,
      withDirs: [questsDir],
      overwrite: true,
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                items: [
                  {
                    from: [15],
                    item: {
                      type: "note",
                      id: "well-stele",
                      name: "井台石碑",
                      text: "刻着新盐道年份的石碑。",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(overwriteRes.exitCode, overwriteRes.stderr).toBe(0);
    const afterOverwritePkg = loadPackage(readPackageDir(dir));
    expect(afterOverwritePkg.rules.length).toBeGreaterThan(0);
    expect(afterOverwritePkg.rules.every((r) => r.status === "pending")).toBe(
      true,
    );
    expect(afterOverwritePkg.effects.every((e) => e.confirmed === false)).toBe(
      true,
    );

    // 4. Broken `idea.record.yaml` (bad YAML, unknown field, writing: false, type: trigger) ->
    //    refused by BOTH `covel create` AND `covel rules --confirm` / `--model` with 0 bytes changed!
    const validRecText = readFileSync(path.join(dir, RECORD_FILE), "utf-8");
    for (const [label, brokenText] of [
      ["bad-yaml", "world: [broken\n"],
      ["unknown-field", `${validRecText}unexpectedKey: true\n`],
      ["writing-false", `${validRecText}writing: false\n`],
    ] as const) {
      writeFileSync(path.join(dir, RECORD_FILE), brokenText, "utf-8");
      const snapBroken = snapshotDir(dir);
      expect(
        (await runCreate({ dir, withDirs: [questsDir], model: unusedModel }))
          .exitCode,
        label,
      ).toBe(1);
      expect(
        (await runRules({ dir, withDirs: [questsDir], confirm: "all" }))
          .exitCode,
        label,
      ).toBe(1);
      expect(
        (await runRules({ dir, withDirs: [questsDir], model: unusedModel }))
          .exitCode,
        label,
      ).toBe(1);
      expect(snapshotDir(dir), label).toEqual(snapBroken);
    }
    writeFileSync(path.join(dir, RECORD_FILE), validRecText, "utf-8");

    // 5. `covel rules --model` lock-inner check: if record flips to `writing: true` while rules model runs, refuses lock write!
    const lockBeforeInner = readFileSync(path.join(dir, LOCK_FILE), "utf-8");
    // Strip effects so rules --model wants to write lock.
    writeFileSync(
      path.join(dir, LOCK_FILE),
      lockBeforeInner.split("\neffects:")[0] + "\n",
      "utf-8",
    );
    const lockStripped = readFileSync(path.join(dir, LOCK_FILE), "utf-8");
    const recObj = parseCreateRecord(validRecText);
    expect(recObj.ok).toBe(true);
    const innerBlocked = await runRules({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([
        async () => {
          if (recObj.ok) {
            writeFileSync(
              path.join(dir, RECORD_FILE),
              formatCreateRecord({ ...recObj.record, writing: true }),
              "utf-8",
            );
          }
          return SALT_TRANSLATE_EFFECTS;
        },
      ]),
    });
    expect(innerBlocked.exitCode).toBe(1);
    expect(readFileSync(path.join(dir, LOCK_FILE), "utf-8")).toBe(lockStripped);

    // 6. Resuming an interrupted pendingAppend runs BEFORE validating new CLI args and tells the author what resumed!
    const resOrderDir = path.join(makeTempDir(), "resume-before-args");
    mkdirSync(resOrderDir, { recursive: true });
    writeFileSync(path.join(resOrderDir, IDEA_FILE), SALT_POST_IDEA, "utf-8");
    await runCreate({
      dir: resOrderDir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    await runCreate({
      dir: resOrderDir,
      withDirs: [questsDir],
      keep: ["4"],
      fsHooks: {
        writeAtomic(filePath, content) {
          writeFileSync(filePath, content, "utf-8");
          throw new Error("crash after pending");
        },
      },
    });
    // Now author runs with an invalid choice number `--keep 999`: prior #4 finishes first & prints notice, then #999 fails!
    const resumeThenBadFlag = await runCreate({
      dir: resOrderDir,
      withDirs: [questsDir],
      keep: ["999"],
    });
    expect(resumeThenBadFlag.exitCode).toBe(1);
    expect(resumeThenBadFlag.stdout).toContain("已接着写完上次的选择：#4");
    expect(readFileSync(path.join(resOrderDir, IDEA_FILE), "utf-8")).toContain(
      "石碑资料",
    );
  });

  it("8: preserves concurrent covel rules --confirm during create translation, enforces atomic cross-process lock, treats empty lock as busy, explains deletion on timeout, and skips locking on read-only views", async () => {
    const tmp = makeTempDir();
    const dir = path.join(tmp, "world");
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, IDEA_FILE), SALT_POST_IDEA, "utf-8");

    // First build world with rules translated (pending).
    await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    await runCreate({
      dir,
      withDirs: [questsDir],
      answer: ["1=游戏从驿站院子开始。"],
      defaults: true,
      keep: ["4"],
      drop: ["5"],
      model: scriptedModel([
        SALT_ROUND_2,
        SALT_TRANSLATE_RULES,
        SALT_TRANSLATE_EFFECTS,
      ]),
    });

    // Clear effect from lock so next create needs to translate the effect while rules 1 & 2 are pending.
    const lockText = readFileSync(path.join(dir, LOCK_FILE), "utf-8");
    const rulesOnlyLock = lockText.split("\neffects:")[0] + "\n";
    writeFileSync(path.join(dir, LOCK_FILE), rulesOnlyLock, "utf-8");

    // While `covel create` is translating the effect, concurrently run `covel rules --confirm 1`!
    const concurrentModel = scriptedModel([
      { toolCalls: [{ name: "draft", input: { done: true } }] },
      async () => {
        const conf = await runRules({
          dir,
          withDirs: [questsDir],
          confirm: "1",
        });
        expect(conf.exitCode, conf.stderr).toBe(0);
        return SALT_TRANSLATE_EFFECTS;
      },
    ]);
    const mergedRes = await runCreate({
      dir,
      withDirs: [questsDir],
      model: concurrentModel,
    });
    expect(mergedRes.exitCode, mergedRes.stderr).toBe(0);

    // Rule #1 stayed confirmed AND the newly translated effect was merged — neither write was lost!
    const afterPkg = loadPackage(readPackageDir(dir));
    expect(afterPkg.rules[0]!.status).toBe("confirmed");
    expect(afterPkg.effects).toHaveLength(1);

    // View-only `covel create <dir>` takes NO lock (succeeds immediately even while lock is held!).
    const held = lockFile(packageLockTarget(dir));
    try {
      const viewWhileLocked = await runCreate({ dir, withDirs: [questsDir] });
      expect(viewWhileLocked.exitCode, viewWhileLocked.stderr).toBe(0);

      // Timeout error throws LockBusyError underneath and explains deleting both `.lock` and `.lock.takeover`!
      await expect(
        acquirePackageLock(dir, undefined, { waitMs: 120, retryMs: 30 }),
      ).rejects.toThrow(
        /delete.*\.covel-rules\.lock.*\.covel-rules\.lock\.takeover/i,
      );
    } finally {
      held.release();
    }

    // An empty (0-byte) lock file is treated as LockBusyError, NEVER stolen!
    const emptyTarget = path.join(makeTempDir(), "empty-test");
    writeFileSync(`${emptyTarget}.lock`, "", "utf-8");
    expect(() => lockFile(emptyTarget)).toThrow(LockBusyError);

    // Real TWO-PROCESS dead-PID takeover race:
    // Child A sees dead PID and pauses BEFORE claiming `.takeover`; Child B takes over dead PID and holds lock;
    // Child A resumes and MUST get LockBusyError without deleting Child B's live lock!
    const deadDir = makeTempDir();
    const deadTarget = path.join(deadDir, "dead-race");
    const aPausedFlag = path.join(deadDir, "a-paused");
    const bHeldFlag = path.join(deadDir, "b-held");
    const aDoneFlag = path.join(deadDir, "a-done");
    // Use a definitely-dead PID obtained from an exited child process.
    const deadPid = await new Promise<number>((resolve, reject) => {
      const p = spawn(process.execPath, ["-e", "process.exit(0)"]);
      const pid = p.pid!;
      p.on("close", () => resolve(pid));
      p.on("error", reject);
    });
    writeFileSync(`${deadTarget}.lock`, `${deadPid}\n`, "utf-8");

    const lockMod = JSON.stringify(
      path.resolve(import.meta.dirname, "../src/lock.ts"),
    );
    const scriptA = `
      import { existsSync, writeFileSync } from "node:fs";
      import { lockFile, LockBusyError } from ${lockMod};
      const [target, pausedFlag, bHeld, aDone] = process.argv.slice(1);
      const waitFor = (f) => {
        const end = Date.now() + 5000;
        while (!existsSync(f) && Date.now() < end) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      };
      try {
        const lock = lockFile(target, {
          onBeforeTakeover() {
            writeFileSync(pausedFlag, "1");
            waitFor(bHeld);
          },
        });
        lock.release();
        writeFileSync(aDone, "STOLE");
        console.log("STOLE");
      } catch (err) {
        if (err instanceof LockBusyError) {
          writeFileSync(aDone, "BUSY");
          console.log("BUSY");
          process.exit(0);
        }
        console.error(err);
        process.exit(2);
      }
    `;
    const scriptB = `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      import { lockFile } from ${lockMod};
      const [target, pausedFlag, bHeld, aDone] = process.argv.slice(1);
      const waitFor = (f) => {
        const end = Date.now() + 5000;
        while (!existsSync(f) && Date.now() < end) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      };
      waitFor(pausedFlag);
      const lock = lockFile(target);
      writeFileSync(bHeld, String(process.pid));
      waitFor(aDone);
      const onDisk = readFileSync(target + ".lock", "utf-8").trim();
      lock.release();
      console.log(onDisk === String(process.pid) ? "INTACT" : "CORRUPTED:" + onDisk);
    `;
    const spawnWorker = (code: string, args: readonly string[]) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", code, ...args],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        child.stdout.on("data", (d) => (out += String(d)));
        child.stderr.on("data", (d) => (out += String(d)));
        child.on("close", (c) => resolve({ code: c, out: out.trim() }));
      });
    const [resA, resB] = await Promise.all([
      spawnWorker(scriptA, [deadTarget, aPausedFlag, bHeldFlag, aDoneFlag]),
      spawnWorker(scriptB, [deadTarget, aPausedFlag, bHeldFlag, aDoneFlag]),
    ]);
    expect([resA.code, resB.code]).toEqual([0, 0]);
    expect(resA.out).toBe("BUSY");
    expect(resB.out).toBe("INTACT");

    // Two real child processes racing on an unlocked file -> strictly ONE wins!
    const raceTarget = path.join(makeTempDir(), "race");
    const workerScript = `
      import { lockFile, LockBusyError } from ${JSON.stringify(
        path.resolve(import.meta.dirname, "../src/lock.ts"),
      )};
      const target = process.argv[1];
      try {
        const lock = lockFile(target);
        console.log("WON");
        setTimeout(() => { lock.release(); process.exit(0); }, 250);
      } catch (err) {
        if (err instanceof LockBusyError) {
          console.log("BUSY");
          process.exit(0);
        }
        console.error(err);
        process.exit(2);
      }
    `;
    const runChild = () =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            "--input-type=module",
            "-e",
            workerScript,
            raceTarget,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        child.stdout.on("data", (d) => (out += String(d)));
        child.stderr.on("data", (d) => (out += String(d)));
        child.on("close", (code) => resolve({ code, out: out.trim() }));
      });

    const [c1, c2] = await Promise.all([runChild(), runChild()]);
    expect([c1.code, c2.code]).toEqual([0, 0]);
    expect([c1.out, c2.out].sort()).toEqual(["BUSY", "WON"]);
  });

  it("skips >1 MB root idea.md/idea.record.yaml in readPackageDir, reports secret leaks in covel check, warns duplicate rule/effect rewards in covel rules, and re-prompts interactive confirm when lock changes", async () => {
    const tmp = makeTempDir();
    const dir = path.join(tmp, "pkg");
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));
    mkdirSync(path.join(dir, "notes"), { recursive: true });
    writeFileSync(
      path.join(dir, GENERATED_PACKAGE_FILE),
      "kind: world\nid: kiln\nname: 红窑\nlanguage: zh-CN\nstart: yard\nsuggests: [covel/quests]\n",
      "utf-8",
    );
    writeFileSync(
      path.join(dir, GENERATED_ITEMS_FILE),
      [
        "items:",
        "  - { type: place, id: yard, name: 窑场 }",
        "  - { type: character, id: han, name: 老韩, at: yard, text: 老韩藏了铜笛。 }",
        "  - { type: thing, id: whistle, name: 铜笛, stock: { han: 1 }, secret: true, text: 旧铜笛。 }",
        "  - { type: thing, id: coin, name: 银币, stock: { han: 5 }, by: owner }",
        "  - { type: quest, id: q1, name: 巡窑, steps: [检查烟囱], reward: 老韩给玩家 2 枚银币 }",
        "  - { type: rule, text: 玩家检查烟囱时，老韩给玩家 2 枚银币。 }",
      ].join("\n"),
      "utf-8",
    );
    // Root idea.md & idea.record.yaml > 1 MB are skipped by readPackageDir!
    writeFileSync(path.join(dir, IDEA_FILE), "a".repeat(1_200_000), "utf-8");
    writeFileSync(path.join(dir, RECORD_FILE), "b".repeat(1_200_000), "utf-8");
    // Subdir notes/idea.md IS still read!
    writeFileSync(
      path.join(dir, "notes/idea.md"),
      "---\nid: sub-note\nname: 窑场笔记\n---\n正常内容。",
      "utf-8",
    );

    const files = readPackageDir(dir);
    expect(files.has(IDEA_FILE)).toBe(false);
    expect(files.has(RECORD_FILE)).toBe(false);
    expect(files.has("notes/idea.md")).toBe(true);

    // `covel check` emits secret-leak notice (exitCode still 0).
    const check = checkPackages([dir], [questsDir]);
    expect(check.exitCode).toBe(0);
    expect(check.output).toContain('mentions secret item "铜笛"');

    // While the >1 MB broken idea.record.yaml exists, `covel rules --model` MUST refuse!
    const blockedByBigRec = await runRules({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([]),
    });
    expect(blockedByBigRec.exitCode).toBe(1);
    expect(blockedByBigRec.stderr).toContain(RECORD_FILE);
    rmSync(path.join(dir, RECORD_FILE));

    // `covel rules` prints duplicate reward hint when rule #1 and effect #2 give the exact same transfer!
    const trRes = await runRules({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([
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
                        id: "pay-1",
                        event: "玩家检查烟囱",
                        repeat: "once",
                        do: [
                          {
                            give: {
                              thing: "coin",
                              from: "han",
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
                        {
                          give: {
                            thing: "coin",
                            from: "han",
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
      ]),
    });
    expect(trRes.exitCode, trRes.stderr).toBe(0);
    expect(trRes.stdout).toContain("可能会给两次");

    // Interactive confirm captures the exact displayed package+lock snapshot:
    // even if `covel.lock.yaml` OR `items.yaml` changes INSIDE `io.write` (before readLine),
    // the first "y" MUST NOT confirm the unshown version and must re-display & re-prompt!
    for (const mutateTarget of [LOCK_FILE, GENERATED_ITEMS_FILE] as const) {
      const confDir = path.join(makeTempDir(), `reconfirm-${mutateTarget}`);
      mkdirSync(confDir, { recursive: true });
      writeFileSync(
        path.join(confDir, IDEA_FILE),
        "# 小院\n\n故事从院子开始。天黑关门。\n",
        "utf-8",
      );
      let mutated = false;
      let askCount = 0;
      const outLog: string[] = [];
      const changingIO: CreateIO = {
        interactive: true,
        write: (t) => {
          outLog.push(t);
          if (!mutated && t.includes("5. 规则与效果译文")) {
            mutated = true;
            if (mutateTarget === LOCK_FILE) {
              const cur = readFileSync(path.join(confDir, LOCK_FILE), "utf-8");
              writeFileSync(
                path.join(confDir, LOCK_FILE),
                cur.replace("大门关上了。", "铁门轰然关上了。"),
                "utf-8",
              );
            } else {
              const cur = readFileSync(
                path.join(confDir, GENERATED_ITEMS_FILE),
                "utf-8",
              );
              writeFileSync(
                path.join(confDir, GENERATED_ITEMS_FILE),
                cur.replace("院子", "古院子"),
                "utf-8",
              );
            }
          }
        },
        error: (t) => outLog.push(t),
        async readLine() {
          askCount++;
          return "y";
        },
      };
      const reconf = await runCreate({
        dir: confDir,
        io: changingIO,
        model: scriptedModel([
          {
            toolCalls: [
              {
                name: "draft",
                input: {
                  world: { id: "courtyard", name: "小院", language: "zh-CN" },
                  start: { item: "yard", from: [2] },
                  items: [
                    {
                      from: [2],
                      item: { type: "place", id: "yard", name: "院子" },
                    },
                    {
                      from: [2],
                      item: { type: "rule", id: "r1", text: "天黑关门。" },
                    },
                  ],
                  done: true,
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
                          id: "close-door",
                          event: "天黑",
                          do: [{ tell: "大门关上了。" }],
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ]),
      });
      expect(reconf.exitCode, `${mutateTarget}: ${reconf.stderr}`).toBe(0);
      expect(askCount, mutateTarget).toBe(2);
      if (mutateTarget === LOCK_FILE) {
        expect(outLog.join("\n")).toContain("铁门轰然关上了");
      }
      expect(readFileSync(path.join(confDir, LOCK_FILE), "utf-8")).toContain(
        "confirmed: true",
      );
    }

    // CLI help and usage wiring check.
    const cliHelp = await runCli(["create", "--help"]);
    expect(cliHelp.exitCode).toBe(0);
    expect(cliHelp.stdout).toContain("covel create <dir>");
  });

  it("fix-2: streams CLI conflict before clearing pending, handles every byte-cut offset and 甲 vs 甲乙, enforces 2000-file limit in resume & rules, and auto-qualifies ambiguous plugin tables", async () => {
    const tmp = makeTempDir();

    // 1. Item 2: cut at EVERY single byte offset (0..wantBytes.length-1, including missing only trailing \n!)
    //    AND verify `"甲"` vs `"甲乙"` is NOT treated as already pasted!
    const baseIdea = "院子是起点。"; // intentionally NO trailing newline
    const makeSmallWorld = async () => {
      const dir = path.join(makeTempDir(), "cut-every-byte");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, IDEA_FILE), baseIdea, "utf-8");
      const r = await runCreate({
        dir,
        model: scriptedModel([
          {
            toolCalls: [
              {
                name: "draft",
                input: {
                  world: { id: "tiny", name: "小院", language: "zh-CN" },
                  start: { item: "yard", from: [1] },
                  items: [
                    {
                      from: [1],
                      item: { type: "place", id: "yard", name: "院子" },
                    },
                  ],
                  questions: [
                    {
                      question: "茶壶归谁？",
                      why: "未定",
                      suggest: "甲",
                    },
                  ],
                  suggestions: [
                    {
                      title: "加花盆",
                      text: "院子里放一只花盆。",
                      why: "好看",
                    },
                  ],
                  done: true,
                },
              },
            ],
          },
        ]),
      });
      expect(r.exitCode, r.stderr).toBe(0);
      return dir;
    };

    // Baseline clean append for byte-exact comparison.
    const cleanDir = await makeSmallWorld();
    expect(
      (await runCreate({ dir: cleanDir, answer: ["1=甲"] })).exitCode,
    ).toBe(0);
    const fullAfter = readFileSync(path.join(cleanDir, IDEA_FILE));
    const wantLen = fullAfter.length - Buffer.byteLength(baseIdea, "utf-8");
    expect(wantLen).toBeGreaterThan(20);

    // Cut at EVERY single byte offset k = 0..wantLen-1!
    const templateDir = await makeSmallWorld();
    const templateRec = readFileSync(path.join(templateDir, RECORD_FILE));
    const templatePkg = readFileSync(
      path.join(templateDir, GENERATED_PACKAGE_FILE),
    );
    const templateItems = readFileSync(
      path.join(templateDir, GENERATED_ITEMS_FILE),
    );
    const workDir = path.join(makeTempDir(), "every-byte-loop");
    mkdirSync(workDir, { recursive: true });

    for (let k = 0; k < wantLen; k++) {
      writeFileSync(path.join(workDir, IDEA_FILE), baseIdea, "utf-8");
      writeFileSync(path.join(workDir, RECORD_FILE), templateRec);
      writeFileSync(path.join(workDir, GENERATED_PACKAGE_FILE), templatePkg);
      writeFileSync(path.join(workDir, GENERATED_ITEMS_FILE), templateItems);

      const cutRes = await runCreate({
        dir: workDir,
        answer: ["1=甲"],
        fsHooks: {
          appendFile(filePath, bytes) {
            if (k > 0) {
              const fd = openSync(filePath, "a");
              try {
                writeSync(fd, bytes.subarray(0, k));
              } finally {
                closeSync(fd);
              }
            }
            throw new Error(`cut at byte ${k}`);
          },
        },
      });
      expect(cutRes.exitCode, `cut at ${k}`).toBe(1);

      // Recovery + immediate subsequent `--keep 2` MUST BOTH succeed (proving trailing \n AND ideaHash are exact)!
      const recRes = await runCreate({ dir: workDir, keep: ["2"] });
      expect(recRes.exitCode, `recover+${k}: ${recRes.stderr}`).toBe(0);
      expect(
        readFileSync(path.join(workDir, IDEA_FILE), "utf-8"),
        `byte ${k}`,
      ).toContain("- 问：茶壶归谁？ 答：甲\n- 院子里放一只花盆。\n");
    }

    // `"甲"` vs `"甲乙"`: editing the pending line to `"甲乙"` MUST NOT settle `"甲"`!
    const abDir = await makeSmallWorld();
    await runCreate({
      dir: abDir,
      answer: ["1=甲"],
      fsHooks: {
        writeAtomic(filePath, content) {
          writeFileSync(filePath, content, "utf-8");
          throw new Error("crash after pending");
        },
      },
    });
    writeFileSync(
      path.join(abDir, IDEA_FILE),
      `${baseIdea}\n\n## 已确认的补充\n\n- 问：茶壶归谁？ 答：甲乙\n`,
      "utf-8",
    );
    const abRes = await runCreate({ dir: abDir });
    expect(abRes.exitCode).toBe(1);
    expect(abRes.stderr).toContain("答：甲");
    const abRec = parseCreateRecord(
      readFileSync(path.join(abDir, RECORD_FILE), "utf-8"),
    );
    expect(abRec.ok && abRec.record.questions.some((q) => q.number === 1)).toBe(
      true,
    );

    // 2. Item 1: Non-TTY piped CLI MUST write unwritten conflict answer to stderr BEFORE clearing pendingAppend!
    const pipeDir = await makeSmallWorld();
    await runCreate({
      dir: pipeDir,
      answer: ["1=自填的唯一答案"],
      fsHooks: {
        writeAtomic(filePath, content) {
          writeFileSync(filePath, content, "utf-8");
          throw new Error("crash before append");
        },
      },
    });
    writeFileSync(
      path.join(pipeDir, IDEA_FILE),
      `${baseIdea}\n作者后来改了文档。\n`,
      "utf-8",
    );
    // Run real piped child process executing cli.ts, killing itself IMMEDIATELY after renameSync clears idea.record.yaml!
    const cliMod = JSON.stringify(
      path.resolve(import.meta.dirname, "../src/cli.ts"),
    );
    const pipeScript = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const origRename = fs.renameSync;
      fs.renameSync = (...args) => {
        const out = origRename(...args);
        if (String(args[1]).endsWith("idea.record.yaml")) process.exit(99);
        return out;
      };
      syncBuiltinESMExports();
      const { runCli } = await import(${cliMod});
      const res = await runCli(["create", process.argv[1]]);
      if (res.stderr) console.error(res.stderr);
      process.exit(res.exitCode);
    `;
    const pipeOut = await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((resolve) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", pipeScript, pipeDir],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += String(d)));
      child.stderr.on("data", (d) => (stderr += String(d)));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    expect(pipeOut.code).toBe(99);
    // Even though process died right after renameSync, piped stderr ALREADY received the unwritten answer!
    expect(pipeOut.stderr).toContain("自填的唯一答案");

    // 3. Item 7: 2000-file limit enforced on BOTH create resume (writing: true) AND covel rules adding covel.lock.yaml!
    const limDir = path.join(makeTempDir(), "file-limit-resume");
    mkdirSync(limDir, { recursive: true });
    writeFileSync(path.join(limDir, IDEA_FILE), baseIdea, "utf-8");
    const crashStep1 = await runCreate({
      dir: limDir,
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                world: { id: "lim", name: "限数", language: "zh-CN" },
                start: { item: "yard", from: [1] },
                items: [
                  {
                    from: [1],
                    item: { type: "place", id: "yard", name: "院子" },
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
      fsHooks: {
        writeAtomic(filePath, content) {
          writeFileSync(filePath, content, "utf-8");
          if (filePath.endsWith(RECORD_FILE))
            throw new Error("cut after step1");
        },
      },
    });
    expect(crashStep1.exitCode).toBe(1);
    expect(existsSync(path.join(limDir, GENERATED_PACKAGE_FILE))).toBe(false);
    // Add 1,999 small files in assets/ -> resuming would create 2,001 files (> 2,000), MUST refuse!
    mkdirSync(path.join(limDir, "assets"), { recursive: true });
    for (let i = 0; i < 1999; i++) {
      writeFileSync(path.join(limDir, "assets", `a${i}.bin`), "x");
    }
    const resumeOver = await runCreate({ dir: limDir });
    expect(resumeOver.exitCode).toBe(1);
    expect(resumeOver.stderr).toContain("2000");
    expect(existsSync(path.join(limDir, GENERATED_PACKAGE_FILE))).toBe(false);

    // `covel rules --model` adding covel.lock.yaml to a 2,000-file package (1,998 assets + package.yaml + items.yaml) MUST refuse!
    const rulesLimDir = path.join(makeTempDir(), "rules-file-limit");
    mkdirSync(path.join(rulesLimDir, "assets"), { recursive: true });
    writeFileSync(
      path.join(rulesLimDir, GENERATED_PACKAGE_FILE),
      "kind: world\nid: rlim\nname: 限数\nlanguage: zh-CN\nstart: yard\n",
    );
    writeFileSync(
      path.join(rulesLimDir, GENERATED_ITEMS_FILE),
      [
        "items:",
        "  - { type: place, id: yard, name: 院子 }",
        "  - { type: rule, text: 天黑关门。 }",
      ].join("\n"),
    );
    for (let i = 0; i < 1998; i++) {
      writeFileSync(path.join(rulesLimDir, "assets", `b${i}.bin`), "x");
    }
    const rulesOver = await runRules({
      dir: rulesLimDir,
      model: scriptedModel([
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
                        id: "close",
                        event: "天黑",
                        do: [{ tell: "关门。" }],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ]),
    });
    expect(rulesOver.exitCode).toBe(1);
    expect(rulesOver.stderr).toContain("2000");
    expect(existsSync(path.join(rulesLimDir, LOCK_FILE))).toBe(false);

    // 4. Item 8: Adding a 2nd plugin that ALSO defines table `task` auto-qualifies old bare `task` -> `plug-a#task`,
    //    AND `covel rules` missing `plug-a` says which plugin is missing (NOT that idea.record.yaml is broken)!
    const plugADir = path.join(tmp, "plug-a");
    const plugBDir = path.join(tmp, "plug-b");
    mkdirSync(plugADir, { recursive: true });
    mkdirSync(plugBDir, { recursive: true });
    writeFileSync(
      path.join(plugADir, GENERATED_PACKAGE_FILE),
      "kind: plugin\nid: plug-a\nname: 插件甲\nlanguage: zh-CN\nitems:\n  - { type: type, id: task, fields: { note: text } }\n",
    );
    writeFileSync(
      path.join(plugBDir, GENERATED_PACKAGE_FILE),
      "kind: plugin\nid: plug-b\nname: 插件乙\nlanguage: zh-CN\nitems:\n  - { type: type, id: task, fields: { goal: text } }\n",
    );
    const ambDir = path.join(tmp, "amb-world");
    mkdirSync(ambDir, { recursive: true });
    writeFileSync(path.join(ambDir, IDEA_FILE), "院子是起点。有一个任务。\n");
    const rPlugA = await runCreate({
      dir: ambDir,
      withDirs: [plugADir],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                world: { id: "amb", name: "同名表", language: "zh-CN" },
                start: { item: "yard", from: [1] },
                items: [
                  {
                    from: [1],
                    item: { type: "place", id: "yard", name: "院子" },
                  },
                  {
                    from: [1],
                    item: {
                      type: "task",
                      id: "t1",
                      name: "甲任务",
                      note: "说明",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(rPlugA.exitCode, rPlugA.stderr).toBe(0);

    // `covel rules --confirm all` WITHOUT plug-a says missing `plug-a`, NOT broken record!
    const rulesMissingPlug = await runRules({ dir: ambDir, confirm: "all" });
    expect(rulesMissingPlug.exitCode).toBe(1);
    expect(rulesMissingPlug.stderr).toContain("plug-a");
    expect(rulesMissingPlug.stderr).toContain("--with");
    expect(rulesMissingPlug.stderr).not.toContain("fix or remove");

    // Adding plug-b (which also defines `task`) auto-qualifies `t1` to `plug-a#task` cleanly!
    const rBothPlugs = await runCreate({
      dir: ambDir,
      withDirs: [plugADir, plugBDir],
      model: scriptedModel([
        { toolCalls: [{ name: "draft", input: { done: true } }] },
      ]),
    });
    expect(rBothPlugs.exitCode, rBothPlugs.stderr).toBe(0);
    const itemsAfterQual = readFileSync(
      path.join(ambDir, GENERATED_ITEMS_FILE),
      "utf-8",
    );
    expect(itemsAfterQual).toContain("type: plug-a#task");
  });

  it("fix-3: rejects missing plugin on locked re-read (preserving startup resume), keeps pendingAppend on write EIO, and qualifies bare types after interactive wait", async () => {
    const plugA = makeTempDir();
    writeFileSync(
      path.join(plugA, "package.yaml"),
      [
        "kind: plugin",
        "id: plug-a",
        "items:",
        "  - type: type",
        "    id: task",
        "    fields:",
        "      goal: text",
      ].join("\n"),
    );
    const plugB = makeTempDir();
    writeFileSync(
      path.join(plugB, "package.yaml"),
      [
        "kind: plugin",
        "id: plug-b",
        "items:",
        "  - type: type",
        "    id: task",
        "    fields:",
        "      detail: text",
      ].join("\n"),
    );

    // 1. Item 2: Window A waits without plugins; Window B adds plug-a + task `mission` (keeping #1 open).
    // When Window A answers #1, locked re-read MUST reject immediately (missing plug-a) and write NOTHING!
    const dir2 = makeTempDir();
    writeFileSync(
      path.join(dir2, IDEA_FILE),
      "旧码头在雾里。\n\n还有个找信的委托，细节未定。\n",
    );
    const baseDraft = {
      world: { id: "dock-race", name: "旧码头", language: "zh-CN" },
      start: { item: "dock", from: [1] },
      items: [{ from: [1], item: { type: "place", id: "dock", name: "码头" } }],
      questions: [
        {
          question: "委托交给谁？",
          why: "需要明确接委托的人",
          suggest: "交给老船夫。",
        },
      ],
      done: true,
    };
    const modelB = scriptedModel([
      {
        toolCalls: [
          {
            name: "draft",
            input: {
              ...baseDraft,
              items: [
                ...baseDraft.items,
                {
                  from: [2],
                  item: {
                    type: "task",
                    id: "mission",
                    name: "找信",
                    goal: "找到丢失的信",
                  },
                },
              ],
            },
          },
        ],
      },
    ]);
    let snapshotAfterB = { idea: "", record: "", items: "" };
    const winAModel = scriptedModel([
      { toolCalls: [{ name: "draft", input: baseDraft }] },
      { toolCalls: [{ name: "draft", input: { done: true } }] },
    ]);
    const winA = await runCreate({
      dir: dir2,
      model: winAModel,
      io: {
        interactive: true,
        write() {},
        error() {},
        async readLine() {
          const winB = await runCreate({
            dir: dir2,
            withDirs: [plugA],
            model: modelB,
          });
          expect(winB.exitCode, winB.stderr).toBe(0);
          snapshotAfterB = {
            idea: readFileSync(path.join(dir2, IDEA_FILE), "utf-8"),
            record: readFileSync(path.join(dir2, RECORD_FILE), "utf-8"),
            items: readFileSync(path.join(dir2, GENERATED_ITEMS_FILE), "utf-8"),
          };
          return "交给老船夫。";
        },
      },
    });
    expect(winA.exitCode).toBe(1);
    expect(winA.stderr).toContain("plug-a");
    expect(winA.stderr).toContain("--with");
    expect(winAModel.requests).toHaveLength(1);
    expect(readFileSync(path.join(dir2, IDEA_FILE), "utf-8")).toBe(
      snapshotAfterB.idea,
    );
    expect(readFileSync(path.join(dir2, RECORD_FILE), "utf-8")).toBe(
      snapshotAfterB.record,
    );
    expect(readFileSync(path.join(dir2, GENERATED_ITEMS_FILE), "utf-8")).toBe(
      snapshotAfterB.items,
    );

    // Startup resume order preserved: interrupted pendingAppend with `plugins: ["plug-a"]` still finishes resuming first even without `--with plug-a`.
    const recB = parseCreateRecord(snapshotAfterB.record);
    expect(recB.ok).toBe(true);
    if (!recB.ok) return;
    const beforeBuf = readFileSync(path.join(dir2, IDEA_FILE));
    const pendingText =
      "\n## 已确认的补充\n\n- 问：委托交给谁？ 答：老船夫。\n";
    writeFileSync(
      path.join(dir2, RECORD_FILE),
      formatCreateRecord({
        ...recB.record,
        pendingAppend: {
          beforeHash: sha256Hex(beforeBuf),
          beforeSize: beforeBuf.length,
          text: pendingText,
          processedNumbers: [1],
          rejected: [],
        },
      }),
    );
    const resumedWithoutWith = await runCreate({ dir: dir2 });
    expect(resumedWithoutWith.stdout).toContain("#1");
    expect(readFileSync(path.join(dir2, IDEA_FILE), "utf-8")).toContain(
      "问：委托交给谁？ 答：老船夫。",
    );
    expect(resumedWithoutWith.exitCode).toBe(1);
    expect(resumedWithoutWith.stderr).toContain("plug-a");

    // 2. Same-class check: existing record has `plugins: ["plug-a"]` + bare `task` `mission` + open #1;
    // passing `--with plug-a --with plug-b --answer 1=... --model` re-qualifies `task` -> `plug-a#task` after appendChoicesLocked!
    const dirQual = makeTempDir();
    writeFileSync(
      path.join(dirQual, IDEA_FILE),
      "旧码头在雾里。\n\n还有个找信的委托，细节未定。\n",
    );
    const initQual = await runCreate({
      dir: dirQual,
      withDirs: [plugA],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                ...baseDraft,
                items: [
                  ...baseDraft.items,
                  {
                    from: [2],
                    item: {
                      type: "task",
                      id: "mission",
                      name: "找信",
                      goal: "找到丢失的信",
                    },
                  },
                ],
              },
            },
          ],
        },
      ]),
    });
    expect(initQual.exitCode, initQual.stderr).toBe(0);
    const winAQual = await runCreate({
      dir: dirQual,
      withDirs: [plugA, plugB],
      answer: ["1=交给老船夫。"],
      model: scriptedModel([
        { toolCalls: [{ name: "draft", input: { done: true } }] },
        { toolCalls: [{ name: "draft", input: { done: true } }] },
      ]),
    });
    expect(winAQual.exitCode, winAQual.stderr).toBe(0);
    expect(
      readFileSync(path.join(dirQual, GENERATED_ITEMS_FILE), "utf-8"),
    ).toContain("plug-a#task");

    // 3. Item 4: Case 3 complete-line commit write failure (EIO) must NOT be caught as decode error or clear pendingAppend!
    const dir4 = makeTempDir();
    const ideaOrig = "盐井村在山脚。\n";
    writeFileSync(path.join(dir4, IDEA_FILE), ideaOrig);
    const setup4 = await runCreate({
      dir: dir4,
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                world: { id: "salt-eio", name: "盐井村", language: "zh-CN" },
                start: { item: "village", from: [1] },
                items: [
                  {
                    from: [1],
                    item: { type: "place", id: "village", name: "盐井村" },
                  },
                ],
                questions: [
                  {
                    question: "井水咸吗？",
                    why: "需要设定",
                    suggest: "很咸。",
                  },
                ],
                suggestions: [
                  {
                    title: "添一口古钟",
                    text: "村口添一口古钟。",
                    why: "丰富场景",
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(setup4.exitCode, setup4.stderr).toBe(0);
    const rec4 = parseCreateRecord(
      readFileSync(path.join(dir4, RECORD_FILE), "utf-8"),
    );
    expect(rec4.ok).toBe(true);
    if (!rec4.ok) return;
    const origBuf4 = readFileSync(path.join(dir4, IDEA_FILE));
    const pending4 = "\n## 已确认的补充\n\n- 问：井水咸吗？ 答：很咸。\n";
    writeFileSync(
      path.join(dir4, IDEA_FILE),
      `${ideaOrig}${pending4}\n作者自己又补了一句。\n`,
    );
    writeFileSync(
      path.join(dir4, RECORD_FILE),
      formatCreateRecord({
        ...rec4.record,
        pendingAppend: {
          beforeHash: sha256Hex(origBuf4),
          beforeSize: origBuf4.length,
          text: pending4,
          processedNumbers: [1, 2],
          rejected: [{ kind: "suggestion", text: "村口添一口古钟。" }],
        },
      }),
    );

    let writeCalls = 0;
    const eioRes = await runCreate({
      dir: dir4,
      fsHooks: {
        writeAtomic(filePath, content) {
          writeCalls++;
          if (writeCalls === 1) throw new Error("EIO: disk write failed");
          writeFileSync(filePath, content);
        },
      },
    });
    expect(eioRes.exitCode).toBe(1);
    expect(eioRes.stderr).toContain("EIO: disk write failed");
    expect(eioRes.stderr).not.toContain("未自动追加");
    expect(writeCalls).toBe(1);
    const recAfterEio = parseCreateRecord(
      readFileSync(path.join(dir4, RECORD_FILE), "utf-8"),
    );
    expect(recAfterEio.ok).toBe(true);
    if (!recAfterEio.ok) return;
    expect(recAfterEio.record.pendingAppend?.rejected).toEqual([
      { kind: "suggestion", text: "村口添一口古钟。" },
    ]);
  });

  it("fix-4: omits world-changed hint on first build (A.11), skips organize on noop to translate (B.2), shows playability+next cmd after confirm without lock filename (A.9), allows step 2+ secrets in covel check (B.11), and qualifies interactive same-name snapshot (D.2)", async () => {
    const tmp = makeTempDir();
    const questsDir = writeQuestsPlugin(path.join(tmp, "quests"));
    const dir = path.join(tmp, "world");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, IDEA_FILE),
      [
        "戏园前厅在正中。",
        "",
        "小徒弟在前厅。",
        "",
        "真收据藏在库房。",
        "",
        "任务：打听线索后找到真收据。",
        "",
        "规则：天黑不能出门。",
      ].join("\n"),
    );

    // 1. A.11: first build writes package -> MUST NOT show "这个世界改过了"; also B.11 public quest passes!
    // Intentionally fail translation on round 1 so rule stays untranslated for B.2 test!
    let translateFailOnce = true;
    const round1Draft = {
      text: "",
      toolCalls: [
        {
          id: "c1",
          name: "draft",
          input: {
            world: { id: "hall-w", name: "戏园", language: "zh-CN" },
            start: { item: "hall", from: [1] },
            items: [
              { from: [1], item: { type: "place", id: "hall", name: "前厅" } },
              {
                from: [2],
                item: {
                  type: "character",
                  id: "apprentice",
                  name: "小徒弟",
                  playable: true,
                  at: "hall",
                },
              },
              {
                from: [3],
                item: {
                  type: "thing",
                  id: "receipt",
                  name: "真收据",
                  secret: true,
                  stock: { hall: 1 },
                },
              },
              {
                from: [4],
                item: {
                  type: "quest",
                  id: "main-q",
                  name: "保住戏园",
                  steps: ["在前厅打听线索", "找到真收据"],
                },
              },
              {
                from: [5],
                item: { type: "rule", id: "r-night", text: "天黑时不能出门。" },
              },
            ],
            done: true,
          },
        },
      ],
    };
    const rFirst = await runCreate({
      dir,
      withDirs: [questsDir],
      model: async (req) => {
        if (req.tools?.some((t) => t.name === "draft")) return round1Draft;
        if (translateFailOnce) {
          translateFailOnce = false;
          throw new Error("temporary network blip");
        }
        return {
          text: "",
          toolCalls: [
            {
              id: "c2",
              name: "translate",
              input: {
                results: [
                  {
                    rule: 1,
                    items: [
                      {
                        type: "trigger",
                        id: "no-leave",
                        name: "天黑禁出",
                        when: { turn: { min: 1 } },
                        forbid: "出门",
                      },
                    ],
                  },
                ],
              },
            },
          ],
        };
      },
    });
    expect(rFirst.exitCode).toBe(1); // translation failed
    expect(rFirst.stdout).not.toContain("这个世界改过了");
    expect(rFirst.stdout).not.toContain("世界包已更新");

    // 2. B.11: `covel check` with quests plugin reports 0 secret-leak notices for step 2 secret!
    const chk = checkPackages([dir], [questsDir]);
    expect(chk.exitCode).toBe(0);
    expect(chk.problems.filter((p) => p.message.includes("secret"))).toEqual(
      [],
    );

    // 3. B.2 + A.9 (interactive confirm): re-running with unchanged idea.md SKIPS organize model (0 draft calls)
    // and goes straight to translate (1 request), then interactive confirm says 已记下 + 现在可以玩了 + covel play (NO covel.lock.yaml)!
    let sawDraftCall = false;
    const rSkipOrg = await runCreate({
      dir,
      withDirs: [questsDir],
      model: async (req) => {
        if (req.tools?.some((t) => t.name === "draft")) {
          sawDraftCall = true;
          throw new Error("organize model should not be called on noop");
        }
        return {
          text: "",
          toolCalls: [
            {
              id: "c2",
              name: "translate",
              input: {
                results: [
                  {
                    rule: 1,
                    items: [
                      {
                        type: "trigger",
                        id: "no-leave",
                        name: "天黑禁出",
                        when: { turn: { min: 1 } },
                        forbid: "出门",
                      },
                    ],
                  },
                ],
              },
            },
          ],
        };
      },
      io: {
        interactive: true,
        write() {},
        error() {},
        async readLine() {
          return "y";
        },
      },
    });
    expect(rSkipOrg.exitCode, rSkipOrg.stderr).toBe(0);
    expect(sawDraftCall).toBe(false);
    expect(rSkipOrg.requests).toBe(1);
    expect(rSkipOrg.stdout).toContain("已记下");
    expect(rSkipOrg.stdout).toContain("现在可以玩了");
    expect(rSkipOrg.stdout).toContain(`covel play ${dir} --with ${questsDir}`);
    expect(rSkipOrg.stdout).not.toContain("covel.lock.yaml");

    // 4. A.11 (second update shows new world-changed wording) + A.9 (`covel rules --confirm` partial vs complete):
    writeFileSync(
      path.join(dir, IDEA_FILE),
      `${readFileSync(path.join(dir, IDEA_FILE), "utf-8")}\n\n规则：起雾不能开窗。\n`,
    );
    const rUpdate = await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                items: [
                  {
                    from: [6],
                    item: {
                      type: "rule",
                      id: "r-fog",
                      text: "起雾时不能开窗。",
                    },
                  },
                ],
                done: true,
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
                        id: "no-window",
                        name: "起雾关窗",
                        when: { turn: { min: 1 } },
                        forbid: "开窗",
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ]),
    });
    expect(rUpdate.exitCode, rUpdate.stderr).toBe(0);
    expect(rUpdate.stdout).toContain(
      "这个世界改过了。以前没玩完的存档还想接着玩，就先把旧目录复制一份；新的要从头开一局。",
    );

    const confPart = await runRules({
      dir,
      withDirs: [questsDir],
      confirm: "1",
    });
    expect(confPart.exitCode).toBe(0);
    expect(confPart.stdout).toContain("已记下");
    expect(confPart.stdout).not.toContain("covel.lock.yaml");
    expect(confPart.stdout).toContain("可以开局");
    expect(confPart.stdout).toContain("还有 1 条没确认，玩的时候不会生效");
    expect(confPart.stdout).toContain(
      `covel rules ${dir} --with ${questsDir} --confirm all`,
    );
    expect(confPart.stdout).toContain(`covel play ${dir} --with ${questsDir}`);

    const confAll = await runRules({
      dir,
      withDirs: [questsDir],
      confirm: "all",
    });
    expect(confAll.exitCode).toBe(0);
    expect(confAll.stdout).toContain("已记下");
    expect(confAll.stdout).not.toContain("covel.lock.yaml");
    expect(confAll.stdout).toContain("现在可以玩了");
    expect(confAll.stdout).toContain(`covel play ${dir} --with ${questsDir}`);

    // 5. D.2: interactive same-name plugin snapshot swap inside `readLine` -> next round (with plugA + plugB)
    // shows `plug-a#task` in prompt AND final items.yaml, and `mission` is NOT dropped!
    const plugA = makeTempDir();
    writeFileSync(
      path.join(plugA, "package.yaml"),
      [
        "kind: plugin",
        "id: plug-a",
        "items:",
        "  - type: type",
        "    id: task",
        "    fields:",
        "      goal: text",
      ].join("\n"),
    );
    const plugB = makeTempDir();
    writeFileSync(
      path.join(plugB, "package.yaml"),
      [
        "kind: plugin",
        "id: plug-b",
        "items:",
        "  - type: type",
        "    id: task",
        "    fields:",
        "      detail: text",
      ].join("\n"),
    );
    const ideaD2 = "旧码头在雾里。\n\n还有个找信的委托，细节未定。\n";
    const baseDraftD2 = {
      world: { id: "dock-d2", name: "旧码头", language: "zh-CN" },
      start: { item: "dock", from: [1] },
      items: [{ from: [1], item: { type: "place", id: "dock", name: "码头" } }],
      questions: [
        {
          question: "委托交给谁？",
          why: "需要明确接委托的人",
          suggest: "交给老船夫。",
        },
      ],
      done: true,
    };
    // Prepare a valid plug-a-only snapshot in a scratch dir so readLine can swap it onto disk cleanly.
    const snapDir = makeTempDir();
    writeFileSync(path.join(snapDir, IDEA_FILE), ideaD2);
    const rSnap = await runCreate({
      dir: snapDir,
      withDirs: [plugA],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                ...baseDraftD2,
                items: [
                  ...baseDraftD2.items,
                  {
                    from: [2],
                    item: {
                      type: "task",
                      id: "mission",
                      name: "找信",
                      goal: "找到丢失的信",
                    },
                  },
                ],
              },
            },
          ],
        },
      ]),
    });
    expect(rSnap.exitCode, rSnap.stderr).toBe(0);
    const snapRec = readFileSync(path.join(snapDir, RECORD_FILE), "utf-8");
    const snapPkg = readFileSync(
      path.join(snapDir, GENERATED_PACKAGE_FILE),
      "utf-8",
    );
    const snapItems = readFileSync(
      path.join(snapDir, GENERATED_ITEMS_FILE),
      "utf-8",
    );

    const dirD2 = makeTempDir();
    writeFileSync(path.join(dirD2, IDEA_FILE), ideaD2);
    const mD2 = scriptedModel([
      { toolCalls: [{ name: "draft", input: baseDraftD2 }] },
      { toolCalls: [{ name: "draft", input: { done: true } }] },
      { toolCalls: [{ name: "draft", input: { done: true } }] },
    ]);
    const rD2 = await runCreate({
      dir: dirD2,
      withDirs: [plugA, plugB],
      model: mD2,
      io: {
        interactive: true,
        write() {},
        error() {},
        async readLine() {
          // Swap in the valid plug-a-only snapshot (bare `type: task` `mission`) while waiting for answer!
          writeFileSync(path.join(dirD2, RECORD_FILE), snapRec);
          writeFileSync(path.join(dirD2, GENERATED_PACKAGE_FILE), snapPkg);
          writeFileSync(path.join(dirD2, GENERATED_ITEMS_FILE), snapItems);
          return "交给老船夫。";
        },
      },
    });
    expect(rD2.exitCode, rD2.stderr).toBe(0);
    // Round 2 user prompt MUST already show `plug-a#task`!
    const d2Round2Prompt = mD2.requests[1]!.messages[1]!.text;
    expect(d2Round2Prompt).toContain('"type":"plug-a#task"');
    expect(d2Round2Prompt).toContain('"id":"mission"');
    // Final items.yaml MUST contain `plug-a#task` and `mission` (not dropped)!
    const d2FinalItems = readFileSync(
      path.join(dirD2, GENERATED_ITEMS_FILE),
      "utf-8",
    );
    expect(d2FinalItems).toContain("type: plug-a#task");
    expect(d2FinalItems).toContain("id: mission");
  });

  it("fix-5 #2 & #3: matches covel play playability in confirm/listing, distinguishes plugin consent notice, uses single-quoted paths, preserves --config, and separates <模型> note onto its own line", async () => {
    // 1. Hand-written world with invalid start (`start: gone`) + 1 valid event rule:
    //    `covel rules --confirm all` MUST report cannot open (`还不能开局`) instead of "现在可以玩了"!
    const brokenDir = makeTempDir("covel-fix5-broken-");
    writeFileSync(
      path.join(brokenDir, "package.yaml"),
      [
        "kind: world",
        "id: broken-w",
        "name: 坏起点世界",
        "language: zh-CN",
        "start: gone",
        "items:",
        "  - { type: place, id: yard, name: 院子 }",
        "  - { type: rule, text: 玩家敲门时，院子回响。 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(brokenDir, LOCK_FILE),
      [
        "rules:",
        "  - sentence: 玩家敲门时，院子回响。",
        "    confirmed: false",
        "    items:",
        "      - type: trigger",
        "        id: knock",
        "        name: 敲门回响",
        "        event: 玩家敲门",
        "        do: [{ tell: 院子回响。 }]",
      ].join("\n"),
    );
    const confBroken = await runRules({ dir: brokenDir, confirm: "all" });
    expect(confBroken.exitCode, confBroken.stderr).toBe(0);
    expect(confBroken.stdout).toContain("还不能开局");
    expect(confBroken.stdout).toContain("gone");
    expect(confBroken.stdout).not.toContain("现在可以玩了");

    // 2. Valid playable world with 2 rules: confirming #1 only says "可以开局" + "还有 1 条没确认，玩的时候不会生效"
    //    AND prints BOTH `covel rules ... --confirm all` AND `covel play ...`!
    //    Also test `$cash` in dir path and explicit `--config`!
    const baseTmp = makeTempDir("covel-fix5-dollar-");
    const dollarDir = path.join(baseTmp, "world-$cash");
    mkdirSync(dollarDir);
    const customConfig = path.join(baseTmp, "my $cfg.toml");
    writeFileSync(
      path.join(dollarDir, "package.yaml"),
      [
        "kind: world",
        "id: dollar-w",
        "name: 现金镇",
        "language: zh-CN",
        "start: yard",
        "items:",
        "  - { type: place, id: yard, name: 院子 }",
        "  - { type: rule, text: 玩家敲门时，门吱呀响。 }",
        "  - { type: rule, text: 玩家喊人时，狗叫两声。 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(dollarDir, LOCK_FILE),
      [
        "rules:",
        "  - sentence: 玩家敲门时，门吱呀响。",
        "    confirmed: false",
        "    items:",
        "      - type: trigger",
        "        id: knock",
        "        name: 敲门",
        "        event: 玩家敲门",
        "        do: [{ tell: 门吱呀响。 }]",
        "  - sentence: 玩家喊人时，狗叫两声。",
        "    confirmed: false",
        "    items:",
        "      - type: trigger",
        "        id: shout",
        "        name: 喊人",
        "        event: 玩家喊人",
        "        do: [{ tell: 狗叫两声。 }]",
      ].join("\n"),
    );
    const conf1 = await runRules({
      dir: dollarDir,
      configPath: customConfig,
      confirm: "1",
    });
    expect(conf1.exitCode, conf1.stderr).toBe(0);
    expect(conf1.stdout).toContain("可以开局");
    expect(conf1.stdout).toContain("还有 1 条没确认，玩的时候不会生效");
    expect(conf1.stdout).toContain(`'${dollarDir}'`);
    expect(conf1.stdout).not.toContain(`"${dollarDir}"`);
    expect(conf1.stdout).toContain(`--config '${customConfig}'`);
    expect(conf1.stdout).toContain("covel play ");

    // Confirm #2 -> all ready: "现在可以玩了。" + `covel play '...' --config '...'`
    const conf2 = await runRules({
      dir: dollarDir,
      configPath: customConfig,
      confirm: "2",
    });
    expect(conf2.exitCode, conf2.stderr).toBe(0);
    expect(conf2.stdout).toContain("现在可以玩了");
    expect(conf2.stdout).toContain(
      `covel play '${dollarDir}' --config '${customConfig}'`,
    );

    // 3. View-only create on `$cash` dir without record: single-quoted path + `--config` + `<模型>` note on separate line!
    const noRecDir = path.join(baseTmp, "idea-$cash");
    mkdirSync(noRecDir);
    writeFileSync(path.join(noRecDir, IDEA_FILE), "一个关于小镇的故事。\n");
    const noRecRes = await runCreate({
      dir: noRecDir,
      configPath: customConfig,
    });
    expect(noRecRes.exitCode).toBe(1);
    expect(noRecRes.stderr).toContain(
      `covel create '${noRecDir}' --model <模型> --config '${customConfig}'`,
    );
    // `<模型>` explanation must be on its own line, NOT glued onto the command line!
    const cmdLine = noRecRes.stderr
      .split("\n")
      .find((l) => l.includes("covel create "));
    expect(cmdLine).toBeDefined();
    expect(cmdLine).not.toContain("llm.toml");
    expect(noRecRes.stderr).toContain("llm.toml");

    // 4. Plugin confirm wording: cross-package plugin mentions player consent; self-contained plugin does not!
    const selfPlugDir = path.join(baseTmp, "self-plug");
    mkdirSync(selfPlugDir);
    writeFileSync(
      path.join(selfPlugDir, "package.yaml"),
      [
        "kind: plugin",
        "id: self-plug",
        "name: 自管插件",
        "language: zh-CN",
        "items:",
        "  - { type: state, id: mood, name: 心情, value: 0, by: owner }",
        "  - { type: rule, text: 玩家吹哨时，心情加一。 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(selfPlugDir, LOCK_FILE),
      [
        "rules:",
        "  - sentence: 玩家吹哨时，心情加一。",
        "    confirmed: false",
        "    items:",
        "      - type: trigger",
        "        id: whistle",
        "        name: 吹哨",
        "        event: 玩家吹哨",
        "        do: [{ add: { mood: 1 } }]",
      ].join("\n"),
    );
    const confSelf = await runRules({ dir: selfPlugDir, confirm: "all" });
    expect(confSelf.exitCode, confSelf.stderr).toBe(0);
    expect(confSelf.stdout).toContain("这个插件的规则都确认了");
    expect(confSelf.stdout).not.toContain("还要问玩家同不同意");

    const crossPlugDir = path.join(baseTmp, "cross-plug");
    mkdirSync(crossPlugDir);
    writeFileSync(
      path.join(crossPlugDir, "package.yaml"),
      [
        "kind: plugin",
        "id: cross-plug",
        "name: 改世界插件",
        "language: zh-CN",
        "needs: [dollar-w]",
        "items:",
        "  - { type: rule, text: 玩家吹哨时，给玩家一块石头。 }",
      ].join("\n"),
    );
    // Add a thing to dollarDir so cross-plug writes a foreign world thing!
    writeFileSync(
      path.join(dollarDir, "package.yaml"),
      [
        "kind: world",
        "id: dollar-w",
        "name: 现金镇",
        "language: zh-CN",
        "start: yard",
        "items:",
        "  - { type: place, id: yard, name: 院子 }",
        "  - { type: thing, id: stone, name: 石头, stock: { yard: 3 }, by: owner }",
        "  - { type: rule, text: 玩家敲门时，门吱呀响。 }",
        "  - { type: rule, text: 玩家喊人时，狗叫两声。 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(crossPlugDir, LOCK_FILE),
      [
        "rules:",
        "  - sentence: 玩家吹哨时，给玩家一块石头。",
        "    confirmed: false",
        "    items:",
        "      - type: trigger",
        "        id: give-stone",
        "        name: 送石头",
        "        event: 玩家吹哨",
        "        do: [{ give: { thing: 'dollar-w#stone', from: 'dollar-w#yard', to: player } }]",
      ].join("\n"),
    );
    const confCross = await runRules({
      dir: crossPlugDir,
      withDirs: [dollarDir],
      confirm: "all",
    });
    expect(confCross.exitCode, confCross.stderr).toBe(0);
    expect(confCross.stdout).toContain(
      "这个插件的规则都确认了；会改世界的那几条，开局时还要问玩家同不同意",
    );

    // 5. Fix-5 #8: first interactive run builds package on round 1, answers non-blocking Q on round 2 ->
    //    still NO "这个世界改过了" hint because no package existed when the command started!
    //    Then a SECOND invocation that modifies the existing package DOES show "这个世界改过了".
    const firstInterDir = path.join(baseTmp, "first-interactive");
    mkdirSync(firstInterDir);
    writeFileSync(
      path.join(firstInterDir, IDEA_FILE),
      "开局在港口。还没想好是否有一只猫。\n",
    );
    const mInter = scriptedModel([
      {
        toolCalls: [
          {
            name: "draft",
            input: {
              world: { id: "port-cat", name: "猫港", language: "zh-CN" },
              start: { item: "port", from: [1] },
              items: [
                {
                  from: [1],
                  item: { type: "place", id: "port", name: "港口" },
                },
              ],
              questions: [
                {
                  question: "港口要不要放一只猫？",
                  why: "文档说还没想好。",
                  suggest: "港口有一只橘猫。",
                },
              ],
              done: true,
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "draft",
            input: {
              items: [
                {
                  from: [3],
                  item: {
                    type: "character",
                    id: "cat",
                    name: "橘猫",
                    at: "port",
                  },
                },
              ],
              done: true,
            },
          },
        ],
      },
    ]);
    const rInter1 = await runCreate({
      dir: firstInterDir,
      model: mInter,
      io: {
        interactive: true,
        write() {},
        error() {},
        async readLine() {
          return "港口有一只橘猫。";
        },
      },
    });
    expect(rInter1.exitCode, rInter1.stderr).toBe(0);
    expect(rInter1.stdout).not.toContain("这个世界改过了");

    // Second invocation edits idea.md on an ALREADY-existing package -> MUST show "这个世界改过了"
    writeFileSync(
      path.join(firstInterDir, IDEA_FILE),
      `${readFileSync(path.join(firstInterDir, IDEA_FILE), "utf-8")}\n港口多了一盏灯笼。\n`,
    );
    const mInter2 = scriptedModel([
      {
        toolCalls: [
          {
            name: "draft",
            input: {
              items: [
                {
                  from: [4],
                  item: {
                    type: "thing",
                    id: "lamp",
                    name: "灯笼",
                    stock: { port: 1 },
                  },
                },
              ],
              done: true,
            },
          },
        ],
      },
    ]);
    const rInter2 = await runCreate({ dir: firstInterDir, model: mInter2 });
    expect(rInter2.exitCode, rInter2.stderr).toBe(0);
    expect(rInter2.stdout).toContain("这个世界改过了");

    // 6. Fix-5 #2 / Fix-6 #8 (edited idea.md without re-organizing): listing says "可以开局" + "现在玩的内容里还没有这些" + both commands!
    writeFileSync(
      path.join(firstInterDir, IDEA_FILE),
      `${readFileSync(path.join(firstInterDir, IDEA_FILE), "utf-8")}\n码头边新增一条旧木船。\n`,
    );
    const viewEdited = await runCreate({ dir: firstInterDir });
    expect(viewEdited.exitCode, viewEdited.stderr).toBe(0);
    expect(viewEdited.stdout).toContain("可以开局，但还有没生效的内容");
    expect(viewEdited.stdout).toContain("现在玩的内容里还没有这些");
    expect(viewEdited.stdout).not.toContain("上一版");
    expect(viewEdited.stdout).toContain(
      `covel create ${firstInterDir} --model <模型>`,
    );
    expect(viewEdited.stdout).toContain(`covel play ${firstInterDir}`);

    // 7. Fix-5 "不改" (Report 1): same world paired with event-list plugin has NO leak notice;
    //    paired with plain-list plugin, `covel check` DOES report the secret name leak!
    const leakWorldDir = path.join(baseTmp, "leak-world");
    const eventPlugDir = path.join(baseTmp, "event-plug");
    const plainPlugDir = path.join(baseTmp, "plain-plug");
    mkdirSync(leakWorldDir);
    mkdirSync(eventPlugDir);
    mkdirSync(plainPlugDir);
    writeFileSync(
      path.join(leakWorldDir, "package.yaml"),
      [
        "kind: world",
        "id: leak-w",
        "name: 井村",
        "language: zh-CN",
        "start: well",
        "items:",
        "  - { type: place, id: well, name: 井边 }",
        "  - { type: note, id: box, name: 金匣, secret: true, text: 藏在井底。 }",
        "  - type: quest",
        "    id: q1",
        "    name: 查案",
        "    steps: [去井边, 找到金匣]",
      ].join("\n"),
    );
    writeFileSync(
      path.join(eventPlugDir, "package.yaml"),
      [
        "kind: plugin",
        "id: q-event",
        "name: 事件任务插件",
        "items:",
        "  - type: type",
        "    id: quest",
        "    name: 任务",
        "    fields:",
        "      steps: [event]",
      ].join("\n"),
    );
    writeFileSync(
      path.join(plainPlugDir, "package.yaml"),
      [
        "kind: plugin",
        "id: q-plain",
        "name: 普通列表任务插件",
        "items:",
        "  - type: type",
        "    id: quest",
        "    name: 任务",
        "    fields:",
        "      steps: { kind: list }",
      ].join("\n"),
    );
    const chkEvent = checkPackages([leakWorldDir], [eventPlugDir]);
    expect(chkEvent.exitCode).toBe(0);
    expect(chkEvent.problems.filter((p) => p.message.includes("金匣"))).toEqual(
      [],
    );
    const chkPlain = checkPackages([leakWorldDir], [plainPlugDir]);
    expect(chkPlain.exitCode).toBe(0);
    expect(
      chkPlain.problems.some(
        (p) => p.level === "notice" && p.message.includes("金匣"),
      ),
    ).toBe(true);
  });

  it("allows re-organizing when an upgraded plugin adds required fields while still rejecting broken record shape", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "world");
    const plugDir = path.join(tmp, "plug-p");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(plugDir, { recursive: true });

    writeFileSync(
      path.join(plugDir, "package.yaml"),
      [
        "kind: plugin",
        "id: p",
        "name: 任务插件",
        "language: zh-CN",
        "items:",
        "  - type: type",
        "    id: quest",
        "    name: 任务",
        "    fields:",
        "      steps: [event]",
      ].join("\n"),
    );
    writeFileSync(
      path.join(worldDir, IDEA_FILE),
      "开局在广场。\n\n任务是找到银钥匙。\n\n广场中央有座石碑。\n",
    );

    const r1 = await runCreate({
      dir: worldDir,
      withDirs: [plugDir],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                world: { id: "sq-w", name: "广场世界", language: "zh-CN" },
                start: { item: "yard", from: [1] },
                items: [
                  {
                    from: [1],
                    item: { type: "place", id: "yard", name: "广场" },
                  },
                  {
                    from: [2],
                    item: {
                      type: "quest",
                      id: "find-key",
                      name: "找钥匙",
                      steps: ["找到银钥匙"],
                    },
                  },
                  {
                    from: [3],
                    item: {
                      type: "note",
                      id: "stele",
                      name: "石碑",
                      text: "广场中央有座石碑。",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(r1.exitCode, r1.stderr).toBe(0);

    // Upgrade plugin `p` (same ID) to require `goal: text`
    writeFileSync(
      path.join(plugDir, "package.yaml"),
      [
        "kind: plugin",
        "id: p",
        "name: 任务插件",
        "language: zh-CN",
        "items:",
        "  - type: type",
        "    id: quest",
        "    name: 任务",
        "    fields:",
        "      steps: [event]",
        "      goal: text",
      ].join("\n"),
    );

    // View-only must NOT claim idea.record.yaml is broken!
    const viewUpgraded = await runCreate({
      dir: worldDir,
      withDirs: [plugDir],
    });
    expect(viewUpgraded.exitCode, viewUpgraded.stderr).toBe(0);
    expect(viewUpgraded.stderr).not.toContain("idea.record.yaml is invalid");

    // Re-organizing fixes `find-key` in 1 call, showing old JSON to model and preserving id & middle order!
    const mUpgrade = scriptedModel([
      {
        toolCalls: [
          {
            name: "draft",
            input: {
              items: [
                {
                  from: [2],
                  item: {
                    type: "quest",
                    id: "find-key",
                    name: "找钥匙",
                    steps: ["找到银钥匙"],
                    goal: "拿到银钥匙",
                  },
                },
              ],
              done: true,
            },
          },
        ],
      },
    ]);
    const r2 = await runCreate({
      dir: worldDir,
      withDirs: [plugDir],
      model: mUpgrade,
    });
    expect(r2.exitCode, r2.stderr).toBe(0);
    expect(r2.requests).toBe(1);
    const userPrompt = mUpgrade.requests[0]!.messages[1]!.text;
    expect(userPrompt).toContain("find-key");
    expect(userPrompt).toContain("找到银钥匙");
    const parsedRec = parseCreateRecord(
      readFileSync(path.join(worldDir, RECORD_FILE), "utf-8"),
    );
    expect(parsedRec.ok).toBe(true);
    if (parsedRec.ok) {
      expect(parsedRec.record.items.map((e) => e.item.id)).toEqual([
        "yard",
        "find-key",
        "stele",
      ]);
    }

    // Breaking record shape itself (e.g. disallowed kernel type `trigger` in record) MUST still fail strictly!
    const recPath = path.join(worldDir, RECORD_FILE);
    const tampered = readFileSync(recPath, "utf-8").replace(
      "type: p#quest",
      "type: trigger",
    );
    writeFileSync(recPath, tampered, "utf-8");
    const rTampered = await runCreate({
      dir: worldDir,
      withDirs: [plugDir],
      model: scriptedModel([]),
    });
    expect(rTampered.exitCode).toBe(1);
    expect(rTampered.requests).toBe(0);
    expect(rTampered.stderr).toContain("idea.record.yaml is invalid");
  });

  it("stores full plugin type refs, allows rules confirm with mistyped record type, and tracks mistyped record rows on organize ledger", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "world");
    const plugA = path.join(tmp, "plug-a");
    const plugA2 = path.join(tmp, "plug-a2");
    const plugB = path.join(tmp, "plug-b");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(plugA, { recursive: true });
    mkdirSync(plugA2, { recursive: true });
    mkdirSync(plugB, { recursive: true });

    writeFileSync(
      path.join(plugA, "package.yaml"),
      [
        "kind: plugin",
        "id: a",
        "name: 插件甲",
        "items:",
        "  - { type: type, id: quest, name: 任务, fields: { steps: [event] } }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(plugA2, "package.yaml"),
      [
        "kind: plugin",
        "id: a2",
        "name: 插件甲二",
        "items:",
        "  - { type: type, id: quest, name: 任务二, fields: { goal: text } }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(plugB, "package.yaml"),
      "kind: plugin\nid: b\nname: 插件乙\ndescription: 第一版说明\n",
    );
    writeFileSync(
      path.join(worldDir, IDEA_FILE),
      "开局在广场，任务是找到银钥匙。玩家吹哨时，提醒主持人回应。\n",
    );

    const r1 = await runCreate({
      dir: worldDir,
      withDirs: [plugA, plugB],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                world: { id: "sq-w", name: "广场", language: "zh-CN" },
                start: { item: "yard", from: [1] },
                items: [
                  {
                    from: [1],
                    item: { type: "place", id: "yard", name: "广场" },
                  },
                  {
                    from: [1],
                    item: {
                      type: "quest",
                      id: "find-key",
                      name: "找钥匙",
                      steps: ["找到银钥匙"],
                    },
                  },
                  {
                    from: [1],
                    item: {
                      type: "rule",
                      id: "r1",
                      text: "玩家吹哨时，提醒主持人回应。",
                    },
                  },
                ],
                done: true,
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
                        id: "whistle",
                        event: "玩家吹哨",
                        do: [{ tell: "回应" }],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ]),
    });
    expect(r1.exitCode, r1.stderr).toBe(0);
    // Both record and items.yaml store qualified `a#quest`!
    expect(readFileSync(path.join(worldDir, RECORD_FILE), "utf-8")).toContain(
      "type: a#quest",
    );
    expect(
      readFileSync(path.join(worldDir, GENERATED_ITEMS_FILE), "utf-8"),
    ).toContain("type: a#quest");

    // Adding a second plugin defining `quest` leaves the existing `a#quest` row valid and unchanged!
    const viewWithA2 = await runCreate({
      dir: worldDir,
      withDirs: [plugA, plugB, plugA2],
    });
    expect(viewWithA2.exitCode, viewWithA2.stderr).toBe(0);
    expect(viewWithA2.stdout).not.toContain("对不上");

    // Hand-edit record to mistype `a#quest` -> `a#qest` AND change unrelated plugin `b`'s description:
    const recPath = path.join(worldDir, RECORD_FILE);
    writeFileSync(
      recPath,
      readFileSync(recPath, "utf-8").replace("type: a#quest", "type: a#qest"),
    );
    writeFileSync(
      path.join(plugB, "package.yaml"),
      "kind: plugin\nid: b\nname: 插件乙\ndescription: 第二版说明\n",
    );

    // `covel rules --confirm all` is NOT refused because record shape itself is valid!
    const conf = await runRules({
      dir: worldDir,
      withDirs: [plugA, plugB],
      confirm: "all",
    });
    expect(conf.exitCode, conf.stderr).toBe(0);

    // `covel create --model` rejects 3 times for mistyped `find-key`, then keeps it in items and reports mismatch!
    const rMismatch = await runCreate({
      dir: worldDir,
      withDirs: [plugA, plugB],
      model: scriptedModel([
        { toolCalls: [{ name: "draft", input: { done: true } }] },
        { toolCalls: [{ name: "draft", input: { done: true } }] },
        { toolCalls: [{ name: "draft", input: { done: true } }] },
        { toolCalls: [{ name: "draft", input: { done: true } }] },
      ]),
    });
    expect(rMismatch.exitCode, rMismatch.stderr).toBe(0);
    expect(rMismatch.stdout).toContain("「找钥匙」");
    expect(rMismatch.stdout).toContain("插件的表对不上");
    expect(rMismatch.stdout).not.toContain("现在可以玩了");
  });

  it("preserves mismatched quest across crash/resume and restores quest and confirmed reward when switching back, keeps unsettled across runs without triggering followUp, and uses one plugin snapshot for final listing", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "world");
    const plugDir = path.join(tmp, "quests");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(plugDir, { recursive: true });

    const questsV1 = [
      "kind: plugin",
      "id: quests",
      "name: 任务插件",
      "items:",
      "  - type: type",
      "    id: quest",
      "    name: 任务",
      "    fields:",
      "      steps: [event]",
      "      reward: { kind: effect, optional: true }",
      "  - type: trigger",
      "    id: finish",
      "    each: quest",
      "    event: steps",
      "    do: [{ apply: reward }]",
    ].join("\n");
    const questsV2 = questsV1.replace(
      "      steps: [event]",
      "      steps: [event]\n      goal: text",
    );
    writeFileSync(path.join(plugDir, "package.yaml"), questsV1);
    writeFileSync(
      path.join(worldDir, IDEA_FILE),
      "开局在码头，声望为 0，任务是点灯，点灯后声望加 5。\n",
    );

    // 1. Build world with quest + reward, then confirm reward.
    const build1 = await runCreate({
      dir: worldDir,
      withDirs: [plugDir],
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                world: { id: "isle", name: "岛", language: "zh-CN" },
                start: { item: "dock", from: [1] },
                items: [
                  {
                    from: [1],
                    item: { type: "place", id: "dock", name: "码头" },
                  },
                  {
                    from: [1],
                    item: { type: "state", id: "fame", name: "声望", value: 0 },
                  },
                  {
                    from: [1],
                    item: {
                      type: "quest",
                      id: "q",
                      name: "灯火",
                      steps: ["点灯"],
                      reward: "声望加 5",
                    },
                  },
                ],
                done: true,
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
                    effect: { repeat: "once", do: [{ add: { fame: 5 } }] },
                  },
                ],
              },
            },
          ],
        },
      ]),
    });
    expect(build1.exitCode, build1.stderr).toBe(0);
    const conf1 = await runRules({
      dir: worldDir,
      withDirs: [plugDir],
      confirm: "all",
    });
    expect(conf1.exitCode, conf1.stderr).toBe(0);

    // 2. Upgrade plugin to require `goal: text`; bare done x4 crashes right after 1st writeAtomic!
    writeFileSync(path.join(plugDir, "package.yaml"), questsV2);
    const bareDone = async () => ({
      text: "",
      toolCalls: [{ id: "d", name: "draft", input: { done: true } }],
    });
    const cut = await runCreate({
      dir: worldDir,
      withDirs: [plugDir],
      model: bareDone,
      fsHooks: {
        writeAtomic(file, content) {
          writeFileSync(file, content);
          throw new Error("power cut");
        },
      },
    });
    expect(cut.exitCode).toBe(1);
    expect(cut.stderr).toContain("power cut");
    expect(cut.requests).toBe(4);

    // 3. Resume with bare done -> 0 model requests, quest STILL in items & listing reports mismatch (not ready)!
    const resumed = await runCreate({
      dir: worldDir,
      withDirs: [plugDir],
      model: bareDone,
    });
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect(resumed.requests).toBe(0);
    expect(resumed.stdout).toContain("灯火");
    expect(resumed.stdout).toContain("插件的表对不上");
    expect(resumed.stdout).not.toContain("现在可以玩了");
    expect(
      readFileSync(path.join(worldDir, GENERATED_ITEMS_FILE), "utf-8"),
    ).toContain("id: q");

    // 4. Third bare-done run with unchanged table -> still 0 requests!
    const third = await runCreate({
      dir: worldDir,
      withDirs: [plugDir],
      model: bareDone,
    });
    expect(third.exitCode, third.stderr).toBe(0);
    expect(third.requests).toBe(0);

    // 5. Switch plugin back to questsV1 -> quest AND confirmed reward automatically work again!
    writeFileSync(path.join(plugDir, "package.yaml"), questsV1);
    const restoredLib = buildLibrary(
      [
        loadPackage(readPackageDir(worldDir)),
        loadPackage(readPackageDir(plugDir)),
      ],
      { code: "unchecked" },
    );
    const qRestored = restoredLib.items.get("isle#q");
    expect(qRestored?.type).toBe("other");
    expect(qRestored?.type === "other" && qRestored.definedBy).toBe(
      "quests#quest",
    );
    expect(
      qRestored?.type === "other" && qRestored.effects?.reward,
    ).toBeDefined();

    // 6. Unsettled item persists across runs AND does NOT mark next run as followUp (suggestion accepted)!
    const w2 = path.join(tmp, "world-unsettled");
    mkdirSync(w2, { recursive: true });
    writeFileSync(path.join(w2, IDEA_FILE), "开局在广场，地上有个口袋。\n");
    const u1 = await runCreate({
      dir: w2,
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                world: { id: "sq", name: "广场", language: "zh-CN" },
                start: { item: "sq", from: [1] },
                items: [
                  {
                    from: [1],
                    item: { type: "place", id: "sq", name: "广场" },
                  },
                  {
                    from: [1],
                    item: {
                      type: "thing",
                      id: "bag",
                      name: "口袋",
                      stock: { sq: -1 },
                    },
                  },
                ],
              },
            },
          ],
        },
        { toolCalls: [{ name: "draft", input: { done: true } }] },
        { toolCalls: [{ name: "draft", input: { done: true } }] },
        { toolCalls: [{ name: "draft", input: { done: true } }] },
        { toolCalls: [{ name: "draft", input: { done: true } }] },
      ]),
    });
    expect(u1.exitCode, u1.stderr).toBe(0);
    expect(u1.stdout).toContain("没有收下「口袋」");

    // View-only listing ALSO shows unsettled item!
    const uView = await runCreate({ dir: w2 });
    expect(uView.exitCode, uView.stderr).toBe(0);
    expect(uView.stdout).toContain("没有收下「口袋」");

    // Next run fixes bag AND proposes a new suggestion -> MUST NOT ignore suggestion as followUp!
    const uFix = await runCreate({
      dir: w2,
      model: scriptedModel([
        {
          toolCalls: [
            {
              name: "draft",
              input: {
                items: [
                  {
                    from: [1],
                    item: {
                      type: "thing",
                      id: "bag",
                      name: "口袋",
                      stock: { sq: 1 },
                    },
                  },
                ],
                suggestions: [
                  {
                    title: "夏季有雨",
                    text: "广场每逢夏季会下阵雨。",
                    why: "增加氛围。",
                  },
                ],
                done: true,
              },
            },
          ],
        },
      ]),
    });
    expect(uFix.exitCode, uFix.stderr).toBe(0);
    expect(uFix.stdout).toContain("夏季有雨");
    expect(uFix.stdout).not.toContain("没有收下「口袋」");

    // 7. Suggestion 8: if plugin table upgrades on disk during model call, final listing uses the same
    //    plugin snapshot for inspection, plugin hash, and next-step command (`继续整理`).
    const w3 = path.join(tmp, "world-snap");
    const p3 = path.join(tmp, "plug-snap");
    mkdirSync(w3, { recursive: true });
    mkdirSync(p3, { recursive: true });
    writeFileSync(path.join(p3, "package.yaml"), questsV1);
    writeFileSync(path.join(w3, IDEA_FILE), "开局在码头，任务是点灯。\n");
    const snapRes = await runCreate({
      dir: w3,
      withDirs: [p3],
      model: async () => {
        // Mutate plugin table on disk during model call!
        writeFileSync(path.join(p3, "package.yaml"), questsV2);
        return {
          text: "",
          toolCalls: [
            {
              id: "c1",
              name: "draft",
              input: {
                world: { id: "isle3", name: "岛", language: "zh-CN" },
                start: { item: "dock", from: [1] },
                items: [
                  {
                    from: [1],
                    item: { type: "place", id: "dock", name: "码头" },
                  },
                  {
                    from: [1],
                    item: {
                      type: "quest",
                      id: "q",
                      name: "灯火",
                      steps: ["点灯"],
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      },
    });
    expect(snapRes.exitCode, snapRes.stderr).toBe(0);
    expect(snapRes.stdout).toContain("插件的表对不上");
    expect(snapRes.stdout).toContain("继续整理");
  });

  it("stops immediately with exit 1 when any --with plugin cannot activate (missing needs), in both view-only and --model modes and with or without package.yaml (fix-9 #7)", async () => {
    const tmp = makeTempDir();
    const helperDir = path.join(tmp, "helper");
    const plugDir = path.join(tmp, "quests");
    mkdirSync(helperDir, { recursive: true });
    mkdirSync(plugDir, { recursive: true });
    writeFileSync(
      path.join(helperDir, "package.yaml"),
      "kind: plugin\nid: helper\nname: 助手\n",
    );
    const questsBase = [
      "kind: plugin",
      "id: quests",
      "name: 任务插件",
      "items:",
      "  - type: type",
      "    id: quest",
      "    name: 任务",
      "    fields: { steps: [event] }",
    ].join("\n");
    writeFileSync(path.join(plugDir, "package.yaml"), questsBase);

    for (const blocking of [false, true]) {
      const worldDir = path.join(tmp, `w-${blocking}`);
      mkdirSync(worldDir, { recursive: true });
      writeFileSync(
        path.join(worldDir, IDEA_FILE),
        blocking ? "点灯，开局还没定。" : "码头开局，点灯，住处还没定。",
      );
      writeFileSync(path.join(plugDir, "package.yaml"), questsBase);

      const first = await runCreate({
        dir: worldDir,
        withDirs: [plugDir],
        model: scriptedModel([
          {
            toolCalls: [
              {
                name: "draft",
                input: {
                  world: { id: "isle", name: "岛", language: "zh-CN" },
                  ...(blocking ? {} : { start: { item: "dock", from: [1] } }),
                  items: [
                    {
                      from: [1],
                      item: { type: "place", id: "dock", name: "码头" },
                    },
                    {
                      from: [1],
                      item: {
                        type: "quest",
                        id: "q",
                        name: "灯火",
                        steps: ["点灯"],
                      },
                    },
                  ],
                  questions: [
                    blocking
                      ? {
                          question: "从哪开局？",
                          why: "还没定。",
                          suggest: "在码头开局。",
                          blocking: true,
                        }
                      : {
                          question: "住在哪里？",
                          why: "还没定。",
                          suggest: "住在海边。",
                        },
                  ],
                  done: true,
                },
              },
            ],
          },
        ]),
      });
      expect(first.exitCode, first.stderr).toBe(0);

      // Upgrade plugin to require `helper` (missing from --with):
      writeFileSync(
        path.join(plugDir, "package.yaml"),
        `${questsBase}\nneeds: [helper]\n`,
      );
      const recBefore = readFileSync(path.join(worldDir, RECORD_FILE), "utf-8");

      // View-only exits 1 immediately, explains missing helper & --with, writes nothing!
      const viewFail = await runCreate({ dir: worldDir, withDirs: [plugDir] });
      expect(viewFail.exitCode).toBe(1);
      expect(viewFail.stderr).toContain("任务插件");
      expect(viewFail.stderr).toContain("helper");
      expect(viewFail.stderr).toContain("--with");
      expect(readFileSync(path.join(worldDir, RECORD_FILE), "utf-8")).toBe(
        recBefore,
      );

      // Model mode ALSO exits 1 immediately with 0 requests and writes nothing!
      const modelFail = await runCreate({
        dir: worldDir,
        withDirs: [plugDir],
        model: scriptedModel([]),
      });
      expect(modelFail.exitCode).toBe(1);
      expect(modelFail.requests).toBe(0);
      expect(modelFail.stderr).toContain("helper");
      expect(modelFail.stderr).toContain("--with");
      expect(readFileSync(path.join(worldDir, RECORD_FILE), "utf-8")).toBe(
        recBefore,
      );

      // Adding `--with helper` succeeds cleanly!
      const fixedView = await runCreate({
        dir: worldDir,
        withDirs: [plugDir, helperDir],
      });
      expect(fixedView.exitCode, fixedView.stderr).toBe(0);
    }
  });
});

describe("covel create with a --with package that stops being active", () => {
  const plugin = (needs = "") =>
    `kind: plugin\nid: tide\nname: 潮汐\nlanguage: zh-CN\n${needs}`;
  const idea = "码头开局，掌柜叫什么还没定。";
  const input = {
    world: { id: "isle", name: "岛", language: "zh-CN" },
    start: { item: "dock", from: [1] },
    items: [{ from: [1], item: { type: "place", id: "dock", name: "码头" } }],
    questions: [
      { question: "掌柜叫什么？", why: "没写。", suggest: "掌柜叫老陈。" },
    ],
    done: true,
  };
  const draft = { toolCalls: [{ name: "draft", input }] };
  const setUp = () => {
    const root = makeTempDir();
    const [dir, plug] = [path.join(root, "isle"), path.join(root, "tide")];
    for (const d of [dir, plug]) mkdirSync(d);
    writeFileSync(path.join(dir, IDEA_FILE), idea);
    writeFileSync(path.join(plug, "package.yaml"), plugin());
    const needHelper = () =>
      writeFileSync(
        path.join(plug, "package.yaml"),
        plugin("needs: [helper]\n"),
      );
    return { opts: { dir, withDirs: [plug] }, dir, needHelper };
  };
  const cutAfterFirstWrite: CreateFsHooks = {
    writeAtomic(file, content) {
      writeFileSync(file, content);
      throw new Error("cut");
    },
  };

  it.each(["pendingAppend", "writing"] as const)(
    "stops before finishing an interrupted write (%s)",
    async (left) => {
      const { opts, dir, needHelper } = setUp();
      if (left === "pendingAppend") {
        const made = await runCreate({
          ...opts,
          model: scriptedModel([draft]),
        });
        expect(made.exitCode, made.stderr).toBe(0);
      }
      const cut = await runCreate({
        ...opts,
        ...(left === "writing"
          ? { model: scriptedModel([draft]) }
          : { defaults: true }),
        fsHooks: cutAfterFirstWrite,
      });
      expect(cut.exitCode).toBe(1);
      const files = () =>
        readdirSync(dir).map((f) => [
          f,
          readFileSync(path.join(dir, f), "utf-8"),
        ]);
      const before = files();
      expect(JSON.stringify(before)).toContain(`${left}:`);

      needHelper();
      const res = await runCreate(opts);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("helper");
      expect(files()).toEqual(before);
    },
  );

  it("says so when the package changed while the model worked", async () => {
    const { opts, dir, needHelper } = setUp();
    const reply = scriptedModel([draft]);
    const res = await runCreate({
      ...opts,
      model: async (req) => {
        needHelper();
        return reply(req);
      },
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("helper");
    expect(res.stdout).not.toContain("covel create");
    expect(existsSync(path.join(dir, RECORD_FILE))).toBe(true);
  });
});
