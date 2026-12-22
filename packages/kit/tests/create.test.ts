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
  GENERATED_ITEMS_FILE,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  loadPackage,
  LOCK_FILE,
  openGame,
  parseCreateRecord,
  RECORD_FILE,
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

    const game = await openGame({
      id: "salt-game",
      library: lib,
      store: memoryStore(),
      models: { host, keeper, judge: silentJudge },
    });

    await (
      await game.start()
    ).settled;
    // Before finding the bronze seal, ZERO secrets appear in player view!
    const openingViewJson = JSON.stringify(game.view());
    expect(openingViewJson).not.toContain("铜印");
    expect(openingViewJson).not.toContain("官印");
    expect(openingViewJson).not.toContain("seal-truth");
    expect(openingViewJson).not.toContain("bronze-seal");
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
    // Quest completed, notice emitted, reward gave 2 silver coins!
    expect(game.view().notices.some((n) => n.text.includes("清点盐袋"))).toBe(
      true,
    );
    expect(
      Object.fromEntries(game.view().things.map((t) => [t.thing.id, t.count])),
    ).toEqual({ teapot: 1, "silver-coin": 2 });
    // Secrets STILL hidden from player view!
    const afterT2Json = JSON.stringify(game.view());
    expect(afterT2Json).not.toContain("铜印");
    expect(afterT2Json).not.toContain("官印");
    host.assertDone();
    keeper.assertDone();

    // Also plays cleanly WITHOUT the quests plugin!
    const aloneLib = buildLibrary([worldPkg], { code: new Map() });
    expect(aloneLib.problems.filter((p) => p.level === "error")).toEqual([]);
    const aloneGame = await openGame({
      id: "salt-alone",
      library: aloneLib,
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
      expect(readFileSync(path.join(dir, IDEA_FILE), "utf-8"), mode).toBe(
        expectedIdeaAfterAppend,
      );
      expect(readFileSync(path.join(dir, RECORD_FILE), "utf-8"), mode).toBe(
        expectedRecAfterAppend,
      );
    }

    // Crash during pendingAppend + author edits idea.md before recovery -> does NOT auto-write, shows unwritten text!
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
    const noAutoWrite = await runCreate({
      dir: editedAfterCrashDir,
      withDirs: [questsDir],
    });
    expect(noAutoWrite.exitCode).toBe(1);
    expect(noAutoWrite.stderr).toContain(
      "在驿站院子增加一块刻着旧盐道年份的石碑资料",
    );
    // idea.md was NOT auto-modified!
    expect(
      readFileSync(path.join(editedAfterCrashDir, IDEA_FILE), "utf-8"),
    ).toBe(manualAfterCrash);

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

      // Immediately after crash: `covel rules --confirm` and `--model` MUST refuse!
      const rulesBlocked = await runRules({
        dir,
        withDirs: [questsDir],
        confirm: "all",
      });
      expect(rulesBlocked.exitCode, crashTarget).toBe(1);
      expect(rulesBlocked.stderr, crashTarget).toContain("covel create");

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

    // Edit ONE sentence (the stele paragraph) -> only `well-stele` changes; all other items keep identical IDs/content; ALL lock confirmations cleared!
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
    expect(pkg.items.find((i) => i.id === "yard")?.name).toBe("驿站院子");
    expect(pkg.items.find((i) => i.id === "teapot")?.name).toBe("老茶壶");
    expect(pkg.items.find((i) => i.id === "well-stele")?.name).toBe("青石碑");
    // Every rule and effect now needs re-confirmation (status = pending, translations preserved).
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

    // 2. Unexpected extra package file (`old.yaml`) -> listed and refused, 0 bytes changed!
    writeFileSync(path.join(dir, "old.yaml"), "items: []\n", "utf-8");
    const snap2 = snapshotDir(dir);
    const extraRes = await runCreate({
      dir,
      withDirs: [questsDir],
      model: unusedModel,
    });
    expect(extraRes.exitCode).toBe(1);
    expect(extraRes.stderr).toContain("old.yaml");
    expect(snapshotDir(dir)).toEqual(snap2);
    rmSync(path.join(dir, "old.yaml"));

    // 3. Hand-edited `items.yaml` -> refused, 0 bytes changed; works with `--overwrite`!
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
    const handRes = await runCreate({
      dir,
      withDirs: [questsDir],
      model: unusedModel,
    });
    expect(handRes.exitCode).toBe(1);
    expect(handRes.stderr).toContain("--overwrite");
    expect(snapshotDir(dir)).toEqual(snap3);

    const overwriteRes = await runCreate({
      dir,
      withDirs: [questsDir],
      overwrite: true,
      model: scriptedModel([
        { toolCalls: [{ name: "draft", input: { done: true } }] },
      ]),
    });
    expect(overwriteRes.exitCode, overwriteRes.stderr).toBe(0);
    expect(
      readFileSync(path.join(dir, GENERATED_ITEMS_FILE), "utf-8"),
    ).not.toContain("# hand edit");

    // 4. Broken `idea.record.yaml` -> refused, 0 bytes changed!
    writeFileSync(path.join(dir, RECORD_FILE), "world: [broken\n", "utf-8");
    const snap4 = snapshotDir(dir);
    const brokenRec = await runCreate({
      dir,
      withDirs: [questsDir],
      model: unusedModel,
    });
    expect(brokenRec.exitCode).toBe(1);
    expect(brokenRec.stderr).toContain(RECORD_FILE);
    expect(snapshotDir(dir)).toEqual(snap4);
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

      // Timeout error throws LockBusyError underneath and explains deleting the lock file!
      await expect(
        acquirePackageLock(dir, undefined, { waitMs: 120, retryMs: 30 }),
      ).rejects.toThrow(/delete.*\.covel-rules\.lock/i);
    } finally {
      held.release();
    }

    // An empty (0-byte) lock file is treated as LockBusyError, NEVER stolen!
    const emptyTarget = path.join(makeTempDir(), "empty-test");
    writeFileSync(`${emptyTarget}.lock`, "", "utf-8");
    expect(() => lockFile(emptyTarget)).toThrow(LockBusyError);

    // Two real child processes racing on the exact same lock file -> strictly ONE wins!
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

    // Interactive confirm re-checks lock under lock: if lock changes while waiting for "y", re-displays list!
    const confDir = path.join(makeTempDir(), "reconfirm");
    mkdirSync(confDir, { recursive: true });
    writeFileSync(
      path.join(confDir, IDEA_FILE),
      "# 小院\n\n故事从院子开始。天黑关门。\n",
      "utf-8",
    );
    let askCount = 0;
    const outLog: string[] = [];
    const changingIO: CreateIO = {
      interactive: true,
      write: (t) => outLog.push(t),
      error: (t) => outLog.push(t),
      async readLine() {
        askCount++;
        if (askCount === 1) {
          // Mutate covel.lock.yaml while waiting for the author's confirmation!
          const cur = readFileSync(path.join(confDir, LOCK_FILE), "utf-8");
          writeFileSync(
            path.join(confDir, LOCK_FILE),
            cur.replace("大门关上了。", "铁门轰然关上了。"),
            "utf-8",
          );
          return "y";
        }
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
    expect(reconf.exitCode, reconf.stderr).toBe(0);
    expect(askCount).toBe(2);
    expect(outLog.join("\n")).toContain("铁门轰然关上了");
    expect(readFileSync(path.join(confDir, LOCK_FILE), "utf-8")).toContain(
      "confirmed: true",
    );

    // CLI help and usage wiring check.
    const cliHelp = await runCli(["create", "--help"]);
    expect(cliHelp.exitCode).toBe(0);
    expect(cliHelp.stdout).toContain("covel create <dir>");
  });
});
