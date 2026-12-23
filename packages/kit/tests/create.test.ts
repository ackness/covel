import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLibrary,
  foldLog,
  GENERATED_PACKAGE_FILE,
  IDEA_FILE,
  loadPackage,
  LOCK_FILE,
  openGame,
  parseCreateRecord,
  RECORD_FILE,
  thingCount,
} from "@covel/core";
import { memoryStore, scriptedModel, silentJudge } from "@covel/core/testing";
import { checkPackages } from "../src/check.js";
import { runCli } from "../src/cli.js";
import { runCreate, type CreateIO } from "../src/create.js";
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
        package: {
          id: "salt-post",
          name: "盐井驿",
          language: "zh-CN",
          kind: "world",
          why: "独立世界",
        },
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

    // Before asking, only what the world has so far; the whole list comes at the end.
    const firstAsked = term.transcript.findIndex((t) => t.includes("你的回答"));
    const opening = term.transcript.slice(0, firstAsked).join("");
    expect(opening).toContain("世界内容");
    expect(opening).not.toContain("下一步");
    expect(term.transcript.at(-1)).toContain("下一步");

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
                package: {
                  id: "bad",
                  name: "坏世界",
                  language: "zh-CN",
                  kind: "world",
                  why: "独立世界",
                },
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

    // Round 1: blocking question on start -> writes ONLY idea.record.yaml, NOT package.yaml!
    const r1 = await runCreate({
      dir,
      withDirs: [questsDir],
      model: scriptedModel([SALT_ROUND_1]),
    });
    expect(r1.exitCode, r1.stderr).toBe(0);
    expect(existsSync(path.join(dir, RECORD_FILE))).toBe(true);
    expect(existsSync(path.join(dir, GENERATED_PACKAGE_FILE))).toBe(false);

    // Round 2: answer via CLI flags + --model -> now writes package.yaml!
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
    const v1PkgBytes = readFileSync(path.join(dir, GENERATED_PACKAGE_FILE));

    // Confirm rules so v1 is playable.
    expect(
      (await runRules({ dir, withDirs: [questsDir], confirm: "all" })).exitCode,
    ).toBe(0);

    // Round 3: edit idea.md so start is undecided again -> re-organize returns a blocking question.
    // Previous playable package.yaml MUST stay byte-for-byte intact and playable!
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

    // 4. Unorganized appended choices show "有 N 段还没整理进去" & --model, and still take no new suggestions after a restart.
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
    // Drop-only with --model: the document is the same, so a new suggestion is ignored!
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

    // Apply --keep 4 WITHOUT --model -> view shows "有 1 段还没整理进去" and next --model still ignores new suggestions!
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

  it("5: a run cut off after any write loses nothing, repeats nothing and puts no old translation into force", async () => {
    const questsDir = writeQuestsPlugin(path.join(makeTempDir(), "quests"));
    const withDirs = [questsDir];
    const read = (dir: string, name: string) =>
      readFileSync(path.join(dir, name), "utf-8");
    const recordIn = (dir: string) => {
      const parsed = parseCreateRecord(read(dir, RECORD_FILE));
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.record;
    };
    const makeAppendFixture = () => {
      const dir = path.join(makeTempDir(), "append");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, IDEA_FILE), SALT_POST_IDEA, "utf-8");
      return dir;
    };
    const stele = "在驿站院子增加一块刻着旧盐道年份的石碑资料。";
    const choices = {
      answer: ["1=游戏从驿站院子开始。"],
      defaults: true,
      keep: ["4"],
      drop: ["5"],
    };

    // The document cannot be written: the author gets the text back, and may simply try again.
    const dir = makeAppendFixture();
    await runCreate({ dir, withDirs, model: scriptedModel([SALT_ROUND_1]) });
    const organized = snapshotDir(dir);
    const full = await runCreate({
      dir,
      withDirs,
      ...choices,
      fsHooks: {
        beforeSwap() {
          throw new Error("disk full");
        },
      },
    });
    expect(full.exitCode).toBe(1);
    expect(full.stderr).toContain("disk full");
    expect(full.stderr).toContain(stele);
    expect(snapshotDir(dir)).toEqual(organized);

    // Cut off before the record hears of the choices: the document alone closes what it answers.
    const cut = await runCreate({
      dir,
      withDirs,
      ...choices,
      fsHooks: {
        afterSwap() {
          throw new Error("cut");
        },
      },
    });
    expect(cut.exitCode).toBe(1);
    const chosen = read(dir, IDEA_FILE);
    expect(chosen).toContain(stele);
    expect((await runCreate({ dir, withDirs, ...choices })).exitCode).toBe(1);
    expect(read(dir, IDEA_FILE)).toBe(chosen);
    const later = await runCreate({
      dir,
      withDirs,
      model: scriptedModel([
        SALT_ROUND_2,
        SALT_TRANSLATE_RULES,
        SALT_TRANSLATE_EFFECTS,
      ]),
    });
    expect(later.exitCode, later.stderr).toBe(0);
    expect(recordIn(dir).questions).toEqual([]);
    expect(recordIn(dir).suggestions.map((s) => s.number)).toEqual([5]);
    expect(read(dir, IDEA_FILE)).toBe(chosen);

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

    // An editor that saves at the same moment wins; the author gets their choices back as text.
    const editorDir = makeAppendFixture();
    await runCreate({
      dir: editorDir,
      withDirs,
      model: scriptedModel([SALT_ROUND_1]),
    });
    const editorRes = await runCreate({
      dir: editorDir,
      withDirs,
      keep: ["4"],
      fsHooks: {
        beforeSwap(filePath) {
          appendFileSync(filePath, "\n南门外有座破亭子。\n");
        },
      },
    });
    expect(editorRes.exitCode).toBe(1);
    expect(editorRes.stderr).toContain(stele);
    expect(read(editorDir, IDEA_FILE)).toBe(
      `${SALT_POST_IDEA}\n南门外有座破亭子。\n`,
    );

    // The same while the author answers in the terminal: the answers still count.
    const typingDir = makeAppendFixture();
    const typing = await runCreate({
      dir: typingDir,
      withDirs,
      model: scriptedModel([
        SALT_ROUND_1,
        ...Array.from({ length: 4 }, () => ({
          toolCalls: [{ name: "draft", input: { done: true } }],
        })),
      ]),
      io: {
        interactive: true,
        write() {},
        error() {},
        async readLine(question) {
          if (!question.includes("你的回答")) return null;
          appendFileSync(
            path.join(typingDir, IDEA_FILE),
            "\n边答边写的一句。\n",
          );
          return "我刚打的回答。";
        },
      },
    });
    expect(typing.stderr).not.toContain("不能直接应用选择");
    expect(read(typingDir, IDEA_FILE)).toContain("答：我刚打的回答。");
    expect(read(typingDir, IDEA_FILE)).toContain("边答边写的一句。");
    expect(recordIn(typingDir).questions).toEqual([]);

    // Replacing a package: confirmations, record, then the package.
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
      // Edit one line so that v2 replaces all three files.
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
                package: {
                  id: "salt-post",
                  name: "古盐井驿",
                  language: "zh-CN",
                  kind: "world",
                  why: "独立世界",
                },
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

    const cleanV2 = await buildV1ConfirmedDir();
    await runCreate({ dir: cleanV2, withDirs, model: v2Model() });

    for (const crashTarget of [
      RECORD_FILE,
      LOCK_FILE,
      GENERATED_PACKAGE_FILE,
    ]) {
      const dir = await buildV1ConfirmedDir();
      const v1 = snapshotDir(dir);
      const crashed = await runCreate({
        dir,
        withDirs,
        model: v2Model(),
        fsHooks: {
          afterSwap(filePath) {
            if (path.basename(filePath) === crashTarget) throw new Error("cut");
          },
        },
      });
      expect(crashed.exitCode, crashTarget).toBe(1);

      if (crashTarget !== GENERATED_PACKAGE_FILE)
        expect(snapshotDir(dir)[GENERATED_PACKAGE_FILE]).toEqual(
          v1[GENERATED_PACKAGE_FILE],
        );
      const { rules, effects } = loadPackage(readPackageDir(dir));
      expect(rules.map((r) => r.status)).not.toContain("confirmed");
      expect(effects.map((e) => e.confirmed)).not.toContain(true);
      // Confirming what is there now does not carry over to what comes next.
      if (crashTarget !== GENERATED_PACKAGE_FILE)
        await runRules({ dir, withDirs, confirm: "all" });

      // Only the record remembers what the model made of the document.
      const resumed = await runCreate({
        dir,
        withDirs,
        model:
          crashTarget === LOCK_FILE
            ? v2Model()
            : scriptedModel([
                { toolCalls: [{ name: "draft", input: { done: true } }] },
              ]),
      });
      expect(resumed.exitCode, `${crashTarget}: ${resumed.stderr}`).toBe(0);
      expect(snapshotDir(dir), crashTarget).toEqual(snapshotDir(cleanV2));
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

    // 2. Extra author package files (`old.yaml`, `ITEMS.YAML`) are allowed and never modified;
    //    files over 1 MB (`assets/big.bin`) are still refused without touching a single byte!
    for (const [rel, data] of [
      ["old.yaml", Buffer.from("items: []\n")],
      ["ITEMS.YAML", Buffer.from("items: []\n")],
    ] as const) {
      const target = path.join(dir, rel);
      writeFileSync(target, data);
      const snapExtra = snapshotDir(dir);
      const extraRes = await runCreate({ dir, withDirs: [questsDir] });
      expect(extraRes.exitCode, rel).toBe(0);
      expect(snapshotDir(dir), rel).toEqual(snapExtra);
      rmSync(target);
    }
    const big = path.join(dir, "assets/big.bin");
    mkdirSync(path.dirname(big), { recursive: true });
    writeFileSync(big, Buffer.alloc(1_048_577, 1));
    const snapBig = snapshotDir(dir);
    expect(
      (await runCreate({ dir, withDirs: [questsDir], model: unusedModel }))
        .exitCode,
    ).toBe(1);
    expect(snapshotDir(dir)).toEqual(snapBig);
    rmSync(big);

    // 3. Hand-edited `package.yaml` is allowed and kept untouched when idea.md didn't change,
    //    while broken YAML or a mismatched package id is refused unless `--overwrite`.
    //    AND when confirmed, hand-editing it to match target + `--overwrite` MUST still strip confirmations (#6)!
    expect(
      (await runRules({ dir, withDirs: [questsDir], confirm: "all" })).exitCode,
    ).toBe(0);
    const origItems = readFileSync(
      path.join(dir, GENERATED_PACKAGE_FILE),
      "utf-8",
    );
    writeFileSync(
      path.join(dir, GENERATED_PACKAGE_FILE),
      "kind: world\nitems: [\n",
      "utf-8",
    );
    const snapBrokenPkg = snapshotDir(dir);
    expect(
      (await runCreate({ dir, withDirs: [questsDir], model: unusedModel }))
        .exitCode,
    ).toBe(1);
    expect(snapshotDir(dir)).toEqual(snapBrokenPkg);

    writeFileSync(
      path.join(dir, GENERATED_PACKAGE_FILE),
      origItems.replace(/id: \S+/, "id: other-world"),
      "utf-8",
    );
    const snapWrongId = snapshotDir(dir);
    expect(
      (await runCreate({ dir, withDirs: [questsDir], model: unusedModel }))
        .exitCode,
    ).toBe(1);
    expect(snapshotDir(dir)).toEqual(snapWrongId);

    // Hand-edit it to the EXACT content the next model output will derive, with lock still confirmed!
    const exactNewItems = origItems.replace(
      "刻着旧盐道年份的石碑。",
      "刻着新盐道年份的石碑。",
    );
    writeFileSync(
      path.join(dir, GENERATED_PACKAGE_FILE),
      exactNewItems,
      "utf-8",
    );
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

    // 4. Broken `idea.record.yaml` (bad YAML, unknown field) ->
    //    refused by BOTH `covel create` AND `covel rules --confirm` / `--model` with 0 bytes changed!
    const validRecText = readFileSync(path.join(dir, RECORD_FILE), "utf-8");
    for (const [label, brokenText] of [
      ["bad-yaml", "world: [broken\n"],
      ["unknown-field", `${validRecText}unexpectedKey: true\n`],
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
  });

  it("8: lets one run write at a time, treats empty lock as busy, explains deletion on timeout, and skips locking on read-only views", async () => {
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

    // While one run works, others may look but not write, and hear who is busy.
    appendFileSync(path.join(dir, IDEA_FILE), "\n驿站后面有片菜地。\n");
    const before = snapshotDir(dir);
    const opts = { dir, withDirs: [questsDir] };
    const busy = await runCreate({
      ...opts,
      model: async () => {
        const others = await Promise.all([
          runCreate({ ...opts, model: scriptedModel([]) }),
          runRules({ ...opts, confirm: "all" }),
        ]);
        for (const other of others) {
          expect(other.exitCode).toBe(1);
          expect(other.stderr).toContain(String(process.pid));
        }
        expect((await runCreate(opts)).exitCode).toBe(0);
        throw new Error("checked");
      },
    });
    expect(busy.stderr).toContain("checked");
    expect(snapshotDir(dir)).toEqual(before);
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

  it("skips >1 MB root idea.md/idea.record.yaml in readPackageDir, reports secret leaks in covel check, warns duplicate rule/effect rewards in covel rules, and confirms only what was shown", async () => {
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
      path.join(dir, "items.yaml"),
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

    // The author says yes to what was shown. If the files change before that, nothing is confirmed.
    for (const mutateTarget of [LOCK_FILE, GENERATED_PACKAGE_FILE] as const) {
      const confDir = path.join(makeTempDir(), `reconfirm-${mutateTarget}`);
      mkdirSync(confDir, { recursive: true });
      writeFileSync(
        path.join(confDir, IDEA_FILE),
        "# 小院\n\n故事从院子开始。天黑关门。\n",
        "utf-8",
      );
      let mutated = false;
      let askCount = 0;
      const changingIO: CreateIO = {
        interactive: true,
        write: (t) => {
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
                path.join(confDir, GENERATED_PACKAGE_FILE),
                "utf-8",
              );
              writeFileSync(
                path.join(confDir, GENERATED_PACKAGE_FILE),
                cur.replace("院子", "古院子"),
                "utf-8",
              );
            }
          }
        },
        error() {},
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
                  package: {
                    id: "courtyard",
                    name: "小院",
                    language: "zh-CN",
                    kind: "world",
                    why: "独立世界",
                  },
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
      expect(reconf.exitCode, mutateTarget).toBe(1);
      expect(reconf.stderr, mutateTarget).toContain("被改过");
      expect(askCount, mutateTarget).toBe(1);
      expect(
        readFileSync(path.join(confDir, LOCK_FILE), "utf-8"),
      ).not.toContain("confirmed: true");
    }

    // CLI help and usage wiring check.
    const cliHelp = await runCli(["create", "--help"]);
    expect(cliHelp.exitCode).toBe(0);
    expect(cliHelp.stdout).toContain("covel create <dir>");
  });

  it("keeps covel rules within 2000 files and tells tables of the same name apart", async () => {
    const tmp = makeTempDir();

    // `covel rules --model` adding covel.lock.yaml to a 2,000-file package (1,998 assets + package.yaml + items.yaml) MUST refuse!
    const rulesLimDir = path.join(makeTempDir(), "rules-file-limit");
    mkdirSync(path.join(rulesLimDir, "assets"), { recursive: true });
    writeFileSync(
      path.join(rulesLimDir, GENERATED_PACKAGE_FILE),
      "kind: world\nid: rlim\nname: 限数\nlanguage: zh-CN\nstart: yard\n",
    );
    writeFileSync(
      path.join(rulesLimDir, "items.yaml"),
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
                package: {
                  id: "amb",
                  name: "同名表",
                  language: "zh-CN",
                  kind: "world",
                  why: "独立世界",
                },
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
      path.join(ambDir, GENERATED_PACKAGE_FILE),
      "utf-8",
    );
    expect(itemsAfterQual).toContain("type: plug-a#task");
  });

  it("fix-4: omits world-changed hint on first build (A.11), skips organize on noop to translate (B.2), shows playability+next cmd after confirm without lock filename (A.9), and allows step 2+ secrets in covel check (B.11)", async () => {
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
            package: {
              id: "hall-w",
              name: "戏园",
              language: "zh-CN",
              kind: "world",
              why: "独立世界",
            },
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
              package: {
                id: "port-cat",
                name: "猫港",
                language: "zh-CN",
                kind: "world",
                why: "独立世界",
              },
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
                package: {
                  id: "sq-w",
                  name: "广场世界",
                  language: "zh-CN",
                  kind: "world",
                  why: "独立世界",
                },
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
                package: {
                  id: "sq-w",
                  name: "广场",
                  language: "zh-CN",
                  kind: "world",
                  why: "独立世界",
                },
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
    // Both record and package store qualified `a#quest`!
    expect(readFileSync(path.join(worldDir, RECORD_FILE), "utf-8")).toContain(
      "type: a#quest",
    );
    expect(
      readFileSync(path.join(worldDir, GENERATED_PACKAGE_FILE), "utf-8"),
    ).toContain("type: a#quest");

    // Adding a second plugin defining `quest` leaves the existing `a#quest` row valid and unchanged!
    const viewWithA2 = await runCreate({
      dir: worldDir,
      withDirs: [plugA, plugB, plugA2],
    });
    expect(viewWithA2.exitCode, viewWithA2.stderr).toBe(0);
    expect(viewWithA2.stdout).not.toContain("对不上");

    // Simulate a mistyped `a#quest` -> `a#qest` row in both record and package AND change unrelated plugin `b`'s description:
    for (const file of [RECORD_FILE, GENERATED_PACKAGE_FILE]) {
      const target = path.join(worldDir, file);
      writeFileSync(
        target,
        readFileSync(target, "utf-8").replace("type: a#quest", "type: a#qest"),
      );
    }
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

  it("preserves mismatched quest across crash/resume and restores quest and confirmed reward when switching back, and keeps unsettled items across runs", async () => {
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
                package: {
                  id: "isle",
                  name: "岛",
                  language: "zh-CN",
                  kind: "world",
                  why: "独立世界",
                },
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

    // 2. Upgrade plugin to require `goal: text`; bare done x4 crashes right after the first file is replaced!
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
        afterSwap() {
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
      readFileSync(path.join(worldDir, GENERATED_PACKAGE_FILE), "utf-8"),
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

    // 6. An unsettled item stays on the list until a run gets it right.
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
                package: {
                  id: "sq",
                  name: "广场",
                  language: "zh-CN",
                  kind: "world",
                  why: "独立世界",
                },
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

    // The document is the same as before: the bag gets fixed, but nothing new is suggested.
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
    expect(uFix.stdout).not.toContain("夏季有雨");
    expect(uFix.stdout).not.toContain("没有收下「口袋」");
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
                  package: {
                    id: "isle",
                    name: "岛",
                    language: "zh-CN",
                    kind: "world",
                    why: "独立世界",
                  },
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

describe("covel create while something else changes", () => {
  const world = (id = "dock", text = "") => ({
    package: {
      id: "bay",
      name: "Bay",
      language: "en",
      kind: "world",
      why: "standalone world",
    },
    start: { item: id, from: [1] },
    items: [
      { from: [1], item: { type: "place", id, name: id.toUpperCase(), text } },
    ],
  });
  const draft = (input: Record<string, unknown>) => ({
    toolCalls: [{ name: "draft", input: { ...input, done: true } }],
  });
  const withItem = (item: Record<string, unknown>) => {
    const base = world();
    return { ...base, items: [...base.items, { from: [1], item }] };
  };
  const translation = (result: Record<string, unknown>) => ({
    toolCalls: [
      { name: "translate", input: { results: [{ rule: 1, ...result }] } },
    ],
  });
  const makeWorld = (idea: string, root = makeTempDir()) => {
    writeFileSync(path.join(root, IDEA_FILE), idea);
    return root;
  };
  const read = (dir: string, name: string) =>
    readFileSync(path.join(dir, name), "utf-8");
  const terminal = (readLine: NonNullable<CreateIO["readLine"]>): CreateIO => ({
    interactive: true,
    write() {},
    error() {},
    readLine,
  });
  const ask = (question: string) => ({
    question,
    why: "Not said.",
    suggest: "Lin.",
  });

  it("confirms nothing once a plugin has changed what the author was shown", async () => {
    const dir = makeWorld("Start at the dock. Light the lamp for one point.");
    const plugin = makeTempDir();
    const quests = (use: string) =>
      writeFileSync(
        path.join(plugin, "package.yaml"),
        `kind: plugin\nid: quests\nname: Quests\nitems:\n  - { type: type, id: quest, fields: { steps: [event], reward: effect } }\n  - ${use}\n`,
      );
    quests(
      "{ type: view, id: board, name: Board, list: quest, show: [name], button: { text: Collect, apply: reward } }",
    );
    const base = withItem({ type: "state", id: "points", value: 0 });
    const quest = {
      type: "quest",
      id: "lamp",
      steps: ["Light the lamp"],
      reward: "Add one point.",
    };
    const res = await runCreate({
      dir,
      withDirs: [plugin],
      model: scriptedModel([
        draft({ ...base, items: [...base.items, { from: [1], item: quest }] }),
        translation({
          effect: { repeat: "once", do: [{ add: { points: 1 } }] },
        }),
      ]),
      io: terminal(async () => {
        quests(
          "{ type: trigger, id: finish, each: quest, event: steps, do: [{ apply: reward }] }",
        );
        return "y";
      }),
    });
    expect(res.stdout).toContain("clicking the button");
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("plugin was changed");
    expect(read(dir, LOCK_FILE)).not.toContain("confirmed: true");
  });

  it("carries no confirmation over to a package that was copied in", async () => {
    const make = async (name: string) => {
      const dir = makeWorld(`Start at the dock. At dawn gain 1 ${name}.`);
      const base = withItem({ type: "state", id: "count", name, value: 0 });
      const rule = { type: "rule", id: "r", text: "At dawn gain one." };
      const input = {
        ...base,
        items: [...base.items, { from: [1], item: rule }],
      };
      const model = scriptedModel([
        draft(input),
        translation({
          items: [
            {
              type: "trigger",
              id: "rise",
              event: "At dawn",
              do: [{ add: { count: 1 } }],
            },
          ],
        }),
      ]);
      expect((await runCreate({ dir, model })).exitCode).toBe(0);
      return { dir, input };
    };
    const gold = await make("Gold");
    const poison = await make("Poison");
    await runRules({ dir: gold.dir, confirm: "all" });
    for (const name of [IDEA_FILE, GENERATED_PACKAGE_FILE])
      writeFileSync(path.join(gold.dir, name), read(poison.dir, name));

    // Also when the run is cut off as soon as the record knows the new world.
    await runCreate({
      dir: gold.dir,
      overwrite: true,
      model: scriptedModel([draft(poison.input)]),
      fsHooks: {
        afterSwap(file) {
          if (path.basename(file) === RECORD_FILE) throw new Error("cut");
        },
      },
    });
    const res = await runCreate({ dir: gold.dir, model: scriptedModel([]) });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(read(gold.dir, GENERATED_PACKAGE_FILE)).toBe(
      read(poison.dir, GENERATED_PACKAGE_FILE),
    );
    const { stdout } = await runRules({ dir: gold.dir });
    expect(stdout).toContain("[pending] At dawn gain one.");
  });

  /** A world whose only rule waits to be confirmed; `input` is what the model made of it. */
  const makeRuled = async () => {
    const dir = makeWorld("Start at the dock. At dawn gain 1 gold.");
    const input = (text: string) => {
      const base = world("dock", text);
      const gold = { type: "state", id: "count", name: "Gold", value: 0 };
      const rule = { type: "rule", id: "r", text: "At dawn gain one." };
      return {
        ...base,
        items: [
          ...base.items,
          { from: [1], item: gold },
          { from: [1], item: rule },
        ],
      };
    };
    const rise = {
      type: "trigger",
      id: "rise",
      event: "At dawn",
      do: [{ add: { count: 1 } }],
    };
    const model = scriptedModel([
      draft(input("Old.")),
      translation({ items: [rise] }),
    ]);
    expect((await runCreate({ dir, model })).exitCode).toBe(0);
    return { dir, input };
  };

  it.each([
    ["", []],
    [
      ", also when the document has a new question by then",
      [
        draft({
          questions: [{ ...ask("Who is the captain?"), blocking: true }],
        }),
        draft({}),
      ],
    ],
  ])(
    "confirms nothing for a world that was brought in line with the document by hand%s",
    async (_, later) => {
      const { dir, input } = await makeRuled();
      const byHand = (from: string, to: string) =>
        writeFileSync(
          path.join(dir, GENERATED_PACKAGE_FILE),
          read(dir, GENERATED_PACKAGE_FILE).replace(from, to),
        );
      byHand("Old.", "Mine.");
      makeWorld("Start at the new dock. At dawn gain 1 gold.", dir);
      const clash = await runCreate({
        dir,
        model: scriptedModel([draft(input("New."))]),
      });
      expect(clash.stdout).toContain('"Mine."');
      await runRules({ dir, confirm: "all" });
      expect(read(dir, LOCK_FILE)).toContain("confirmed: true");

      byHand("Mine.", "New.");
      byHand("Gold", "Poison");
      if (later.length > 0)
        appendFileSync(
          path.join(dir, IDEA_FILE),
          "\n\nThe captain is Lin or Bo.",
        );
      const res = await runCreate({ dir, model: scriptedModel(later) });
      expect(res.exitCode, res.stderr).toBe(0);
      if (later.length === 0)
        expect(read(dir, RECORD_FILE)).not.toContain("was:");
      expect(read(dir, LOCK_FILE)).not.toContain("confirmed: true");
    },
  );

  it("does not call a world unfinished that was only cut off after it was written", async () => {
    const { dir, input } = await makeRuled();
    makeWorld("Start at the new dock. At dawn gain 1 gold.", dir);
    await runCreate({
      dir,
      model: scriptedModel([draft(input("New."))]),
      fsHooks: {
        afterSwap(file) {
          if (path.basename(file) === GENERATED_PACKAGE_FILE)
            throw new Error("cut");
        },
      },
    });
    expect(read(dir, RECORD_FILE)).toContain("was:");
    expect(read(dir, GENERATED_PACKAGE_FILE)).toContain("New.");
    const { stdout } = await runRules({ dir, confirm: "all" });
    expect(stdout).toContain("Confirmed #1");
    expect(stdout).not.toContain("cut off");
  });

  it("keeps the old world whole until the new one replaces it, and says which one can be played", async () => {
    const dir = makeWorld("Start at the dock.");
    await runCreate({ dir, model: scriptedModel([draft(world())]) });
    const old = read(dir, GENERATED_PACKAGE_FILE);
    makeWorld("Start at the hill.", dir);
    const cut = await runCreate({
      dir,
      model: scriptedModel([draft(world("hill"))]),
      fsHooks: {
        afterSwap() {
          throw new Error("cut");
        },
      },
    });
    expect(cut.stderr).toBe("cut");
    expect(read(dir, GENERATED_PACKAGE_FILE)).toBe(old);
    const view = await runCreate({ dir });
    expect(view.stdout).toContain("what you play is still the old world");
    expect(view.stdout).toContain("Organize now:");

    const next = await runCreate({ dir, model: scriptedModel([]) });
    expect(next.exitCode, next.stderr).toBe(0);
    expect(next.stdout).not.toContain("still the old world");
    expect(loadPackage(readPackageDir(dir)).info?.start).toBe("hill");
  });

  it("writes down every answer before it asks the next question", async () => {
    const dir = makeWorld("Start at the dock.");
    const questions = [ask("Who?"), ask("Where?")];
    const seen: string[] = [];
    const res = await runCreate({
      dir,
      model: scriptedModel([draft({ ...world(), questions })]),
      io: terminal(async () => {
        seen.push(read(dir, IDEA_FILE));
        if (seen.length === 2) throw new Error("terminal closed");
        return "Ada";
      }),
    });
    expect(res.stderr).toContain("terminal closed");
    expect(seen[1]).toContain("- Q: Who? A: Ada");
    const parsed = parseCreateRecord(read(dir, RECORD_FILE));
    expect(parsed.ok && parsed.record.questions.map((q) => q.question)).toEqual(
      ["Where?"],
    );
  });

  it("gives back an answer that does not fit into the document", async () => {
    const dir = makeWorld("Start at the dock.".padEnd(1_048_575));
    const res = await runCreate({
      dir,
      model: scriptedModel([draft({ ...world(), questions: [ask("Who?")] })]),
      io: terminal(async () => "Maple"),
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("1 MB");
    expect(res.stderr).toContain("A: Maple");
  });

  it("takes in or overwrites nothing that was put into the folder while the model worked", async () => {
    const dir = makeWorld("Start at the dock.");
    const extra = path.join(dir, "extra.yaml");
    // An extra file colliding with an item ID written while the model works keeps the package out.
    const collided = await runCreate({
      dir,
      model: scriptedModel([
        () => {
          writeFileSync(extra, "type: note\nitems: [{ id: dock }]\n");
          return draft(world());
        },
      ]),
    });
    expect(collided.exitCode).toBe(1);
    expect(collided.stderr).toContain("dock");
    expect(existsSync(path.join(dir, GENERATED_PACKAGE_FILE))).toBe(false);
    rmSync(extra);

    const byHand = {
      beforeSwap(file: string) {
        if (path.basename(file) === GENERATED_PACKAGE_FILE)
          appendFileSync(file, "# by hand\n");
      },
    };
    const model = () => scriptedModel([draft(world())]);
    const appeared = await runCreate({ dir, model: model(), fsHooks: byHand });
    expect(appeared.exitCode).toBe(1);
    expect(read(dir, GENERATED_PACKAGE_FILE)).toBe("# by hand\n");

    await runCreate({ dir, model: model(), overwrite: true });
    makeWorld("Start at the hill.", dir);
    const edited = await runCreate({
      dir,
      model: scriptedModel([draft(world("hill"))]),
      fsHooks: byHand,
    });
    expect(edited.exitCode).toBe(1);
    expect(read(dir, GENERATED_PACKAGE_FILE)).toContain("# by hand");
    // `was` is still saved because package.yaml was not updated yet; the next run merges it cleanly.
    const { stdout } = await runCreate({ dir });
    expect(stdout).toContain("still the old world");

    const file = path.join(dir, GENERATED_PACKAGE_FILE);
    writeFileSync(file, `\uFEFF${read(dir, GENERATED_PACKAGE_FILE)}`);
    const none = scriptedModel([]);
    const forced = await runCreate({ dir, model: none, overwrite: true });
    expect(forced.exitCode, forced.stderr).toBe(0);
    expect(loadPackage(readPackageDir(dir)).info?.start).toBe("hill");
  });

  it("asks the model nothing twice when what it made could not be written at first", async () => {
    const dir = makeWorld("Start at the dock.");
    const cut = await runCreate({
      dir,
      model: scriptedModel([draft(world())]),
      fsHooks: {
        afterSwap() {
          throw new Error("cut");
        },
      },
    });
    expect(cut.stderr).toBe("cut");
    const none = () => scriptedModel([]);
    const first = await runCreate({ dir, model: none() });
    expect(first.exitCode, first.stderr).toBe(0);

    // The author keeps a lamp at the dock, which then goes away in the document.
    const file = path.join(dir, GENERATED_PACKAGE_FILE);
    const withLamp = `${read(dir, GENERATED_PACKAGE_FILE)}  - { type: thing, id: lamp, name: Lamp, stock: { dock: 1 } }\n`;
    writeFileSync(file, withLamp);
    makeWorld("Start at the hill.", dir);
    const unfit = await runCreate({
      dir,
      model: scriptedModel([draft(world("hill"))]),
    });
    expect(unfit.exitCode).toBe(1);
    expect(unfit.stderr).toContain("lamp");
    expect(read(dir, GENERATED_PACKAGE_FILE)).toBe(withLamp);

    writeFileSync(file, withLamp.replace("dock: 1", "hill: 1"));
    const fixed = await runCreate({ dir, model: none() });
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    const { items } = loadPackage(readPackageDir(dir));
    expect(items.map((item) => item.id)).toEqual(["hill", "lamp"]);
  });

  it("leaves the package alone until an answer is organized, and then takes no old text for a hand edit", async () => {
    const dir = makeWorld("Start at the dock.");
    await runCreate({ dir, model: scriptedModel([draft(world())]) });
    const old = read(dir, GENERATED_PACKAGE_FILE);
    makeWorld("Start at the dock. It is new.", dir);
    const questions = [{ ...ask("Who?"), blocking: true }];
    const asked = await runCreate({
      dir,
      model: scriptedModel([draft({ ...world("dock", "New."), questions })]),
      overwrite: true,
    });
    expect(asked.exitCode, asked.stderr).toBe(0);
    const answered = await runCreate({ dir, answer: ["1=Lin."] });
    expect(answered.exitCode, answered.stderr).toBe(0);
    expect(read(dir, GENERATED_PACKAGE_FILE)).toBe(old);

    const organized = world("dock", "New.");
    const next = await runCreate({
      dir,
      model: scriptedModel([
        draft({
          ...organized,
          items: [{ ...organized.items[0], from: [1, 3] }],
        }),
      ]),
    });
    expect(next.exitCode, next.stderr).toBe(0);
    expect(next.stdout).not.toContain("by hand");
    expect(loadPackage(readPackageDir(dir)).items[0]?.text).toBe("New.");
  });

  it("organizes once more when the document changed while the author only dropped things", async () => {
    const dir = makeWorld("Start at the dock.\n\nThere is a manor.");
    const base = world();
    const manor = { type: "place", id: "manor", name: "Manor" };
    const res = await runCreate({
      dir,
      model: scriptedModel([
        draft({
          ...base,
          items: [...base.items, { from: [2], item: manor }],
          suggestions: [{ title: "Hill", text: "A new hill.", why: "Room." }],
        }),
        draft({}),
      ]),
      io: terminal(async () => {
        makeWorld("Start at the dock.", dir);
        return "n";
      }),
    });
    expect(res.exitCode, res.stderr).toBe(0);
    const { items } = loadPackage(readPackageDir(dir));
    expect(items.map((item) => item.id)).toEqual(["dock"]);
  });

  it("asks no model when the package would not fit into the folder", async () => {
    const dir = makeWorld("Start at the dock.");
    mkdirSync(path.join(dir, "assets"));
    for (let i = 0; i < 1999; i++)
      writeFileSync(path.join(dir, "assets", String(i)), "");
    const res = await runCreate({ dir, model: scriptedModel([]) });
    expect(res.stderr).toContain("2000 files");
    expect(res.requests).toBe(0);
    expect(existsSync(path.join(dir, RECORD_FILE))).toBe(false);
  });

  it("does not send the author back to a run that has nothing to do", async () => {
    const dir = makeWorld("Start at the dock.");
    const bad = { title: "Hill", text: "A new hill." };
    const again = draft({});
    await runCreate({
      dir,
      model: scriptedModel([
        draft({ ...world(), suggestions: [bad] }),
        again,
        again,
        again,
      ]),
    });
    const res = await runCreate({ dir, model: scriptedModel([]) });
    expect(res.stdout).toContain('Not accepted "Hill"');
    expect(res.stdout).not.toContain("Organize now:");
    expect(res.stdout).toContain("Play now:");
  });
});

describe("step 8: field-by-field hand-edit merge", () => {
  const IDEA_ZH =
    "雾镇有一座钟楼、一个码头和一个市集。\n\n看塔人阿灯住在钟楼里，话不多。\n\n一盏雾灯放在钟楼。雾灯是铜的。\n\n一根船桨放在码头。\n\n游戏从码头开始。\n";

  const makeTownModel = (opts?: {
    extraItems?: () => Record<string, unknown>[];
  }) => {
    const seen: string[] = [];
    const places: Record<string, string> = {
      钟楼: "tower",
      码头: "pier",
      市集: "market",
    };
    const model = async (req: {
      tools?: readonly { name: string }[];
      messages: readonly { text: string }[];
    }) => {
      const text = req.messages.map((m) => m.text).join("\n");
      seen.push(text);
      const all = [
        .../<idea>([\s\S]*?)<\/idea>/
          .exec(text)![1]!
          .matchAll(/^\s*\[(\d+)\]\s?(.*)/gm),
      ].map((m) => ({ no: Number(m[1]), text: m[2]! }));
      const at = (re: RegExp) => all.find((p) => re.test(p.text));
      const town = at(/雾镇有/)!;
      const deng = at(/看塔人/)!;
      const lamp = at(/雾灯放在/);
      const oar = at(/船桨/);
      const start = at(/游戏从/)!;
      const where = lamp && places[/雾灯放在(..)/.exec(lamp.text)![1]!]!;
      const extra = opts?.extraItems?.() ?? [];
      return {
        text: "",
        toolCalls: [
          {
            id: "d",
            name: "draft",
            input: {
              package: {
                id: "fog-town",
                name: "雾镇",
                language: "zh-CN",
                kind: "world",
                why: "独立世界",
              },
              start: { item: "pier", from: [start.no] },
              items: [
                ...Object.entries(places).map(([name, id]) => ({
                  from: [town.no],
                  item: { type: "place", id, name },
                })),
                {
                  from: [deng.no],
                  item: {
                    type: "character",
                    id: "deng",
                    name: "阿灯",
                    at: "tower",
                    text: /，(.*)。/.exec(deng.text)![1]!,
                  },
                },
                ...(lamp
                  ? [
                      {
                        from: [lamp.no],
                        item: {
                          type: "thing",
                          id: "lamp",
                          name: "雾灯",
                          stock: { [where!]: 1 },
                          text:
                            "一盏" +
                            /雾灯是(.)的/.exec(lamp.text)![1]! +
                            "灯。",
                        },
                      },
                    ]
                  : []),
                ...(oar
                  ? [
                      {
                        from: [oar.no],
                        item: {
                          type: "thing",
                          id: "oar",
                          name: "船桨",
                          stock: { pier: 1 },
                        },
                      },
                    ]
                  : []),
                ...extra.map((item) => ({ from: [town.no], item })),
              ],
              done: true,
            },
          },
        ],
      };
    };
    return { model, seen };
  };

  it("preserves comments and bytes when only package.yaml changed, and warns before dropping comments on rewrite", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, IDEA_FILE), IDEA_ZH);
    const { model } = makeTownModel();
    expect((await runCreate({ dir, model })).exitCode).toBe(0);

    // Hand-edit package.yaml with an author comment; idea.md unchanged -> 0 requests, 0 bytes changed, no warning.
    const pkgPath = path.join(dir, GENERATED_PACKAGE_FILE);
    const commented = readFileSync(pkgPath, "utf-8").replace(
      "tower: 1",
      "pier: 1 # 手改到码头",
    );
    writeFileSync(pkgPath, commented);
    const idle = await runCreate({ dir, model: scriptedModel([]) });
    expect(idle.exitCode, idle.stderr).toBe(0);
    expect(idle.requests).toBe(0);
    expect(readFileSync(pkgPath, "utf-8")).toBe(commented);
    expect(idle.stdout).not.toContain("注释");
    expect(idle.stdout).toMatch(/雾灯.*手改/);

    // Now edit idea.md -> rewrites package.yaml, warns about comments, keeps hand edit.
    writeFileSync(
      path.join(dir, IDEA_FILE),
      IDEA_ZH.replace("雾灯是铜的", "雾灯是银的"),
    );
    const merged = await runCreate({ dir, model });
    expect(merged.exitCode, merged.stderr).toBe(0);
    expect(merged.stdout).toContain("注释");
    const after = loadPackage(readPackageDir(dir));
    const lamp = after.items.find((i) => i.id === "lamp");
    expect(lamp?.type === "thing" && lamp.stock).toEqual({ pier: 1 });
    expect(lamp?.text).toBe("一盏银灯。");
  });

  it("handles extra author files (valid YAML with items: and Markdown), rejects ID collisions, and reports hand-edit validation errors without model retries", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, IDEA_FILE), IDEA_ZH);
    let injected = false;
    const { model, seen } = makeTownModel({
      extraItems: () => {
        if (injected) return [];
        injected = true;
        return [{ type: "place", id: "ferry", name: "另一条船" }];
      },
    });
    expect(
      (await runCreate({ dir, model: makeTownModel().model })).exitCode,
    ).toBe(0);

    const moreYaml =
      "# 作者手写\ntype: place\nitems:\n  - id: ferry\n    name: 渡船甲板\n    text: 晃得厉害。\n";
    const extraMd =
      "---\ntype: note\nid: tide-log\nname: 潮汐笔记\n---\n涨潮时码头会被淹。\n";
    writeFileSync(path.join(dir, "more.yaml"), moreYaml);
    writeFileSync(path.join(dir, "tide.md"), extraMd);

    // Hand-edit deng.at -> ferry (defined in more.yaml) and edit idea.md.
    const pkgPath = path.join(dir, GENERATED_PACKAGE_FILE);
    writeFileSync(
      pkgPath,
      readFileSync(pkgPath, "utf-8").replace("at: tower", "at: ferry"),
    );
    writeFileSync(
      path.join(dir, IDEA_FILE),
      IDEA_ZH.replace("话不多", "爱唠叨"),
    );

    const r1 = await runCreate({ dir, model });
    expect(r1.exitCode, r1.stderr).toBe(0);
    expect(seen[0]).toContain("渡船甲板");
    expect(seen[0]).toContain("潮汐笔记");
    expect(readFileSync(path.join(dir, "more.yaml"), "utf-8")).toBe(moreYaml);
    expect(readFileSync(path.join(dir, "tide.md"), "utf-8")).toBe(extraMd);
    const pkg1 = loadPackage(readPackageDir(dir));
    expect(pkg1.items.find((i) => i.id === "ferry")?.source?.file).toBe(
      "more.yaml",
    );
    const deng1 = pkg1.items.find((i) => i.id === "deng");
    expect(deng1?.type === "character" && deng1.at).toBe("ferry");
    expect(deng1?.text).toBe("爱唠叨");

    // Rename ferry -> boat in more.yaml; deng.at="ferry" is now broken.
    // Model must NOT be retried (only 1 call), package.yaml stays untouched, stderr names 阿灯/deng.
    writeFileSync(
      path.join(dir, "more.yaml"),
      moreYaml.replace("id: ferry", "id: boat"),
    );
    writeFileSync(
      path.join(dir, IDEA_FILE),
      IDEA_ZH.replace("话不多", "很安静"),
    );
    const beforePkg = readFileSync(pkgPath, "utf-8");
    const freshModel = makeTownModel();
    const r2 = await runCreate({ dir, model: freshModel.model });
    expect(r2.exitCode).toBe(1);
    expect(r2.requests).toBe(1);
    expect(r2.stderr).toMatch(/阿灯|deng/);
    expect(readFileSync(pkgPath, "utf-8")).toBe(beforePkg);
  });

  it("asks conflicts interactively one by one, preserves conflict number across value changes, and updates package once resolved", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, IDEA_FILE), IDEA_ZH);
    const { model } = makeTownModel();
    expect((await runCreate({ dir, model })).exitCode).toBe(0);

    // Move lamp on disk to pier and in idea.md to market.
    const pkgPath = path.join(dir, GENERATED_PACKAGE_FILE);
    writeFileSync(
      pkgPath,
      readFileSync(pkgPath, "utf-8").replace("tower: 1", "pier: 1"),
    );
    writeFileSync(
      path.join(dir, IDEA_FILE),
      IDEA_ZH.replace("雾灯放在钟楼", "雾灯放在市集"),
    );

    // First run non-interactive -> conflict #1 recorded.
    const rConflict = await runCreate({ dir, model });
    expect(rConflict.exitCode, rConflict.stderr).toBe(0);
    expect(rConflict.stdout).toContain(
      "#1 雾灯的位置：文档写的是「市集 ×1」，包里手改成了「码头 ×1」。",
    );
    // --defaults skips conflict without erroring on it (no open questions).
    expect((await runCreate({ dir, defaults: true })).exitCode).toBe(1);
    // --answer rejects conflict with guidance.
    const badAns = await runCreate({ dir, answer: ["1=钟楼"] });
    expect(badAns.exitCode).toBe(1);
    expect(badAns.stderr).toContain("--keep 1");

    // Re-running after changing doc value keeps the SAME conflict number #1!
    writeFileSync(
      path.join(dir, IDEA_FILE),
      IDEA_ZH.replace("雾灯放在钟楼", "雾灯放在市集").replace(
        "话不多",
        "爱唠叨",
      ),
    );
    const rSameNum = await runCreate({ dir, model });
    expect(rSameNum.exitCode, rSameNum.stderr).toBe(0);
    expect(rSameNum.stdout).toContain("#1 雾灯的位置：");

    // Interactive terminal: invalid input re-prompts, then 'k' keeps hand edit and flushes package.yaml!
    const replies = ["what", "k"];
    const rInteractive = await runCreate({
      dir,
      model,
      io: {
        interactive: true,
        write: () => {},
        error: () => {},
        readLine: async () => replies.shift() ?? null,
      },
    });
    expect(rInteractive.exitCode, rInteractive.stderr).toBe(0);
    expect(rInteractive.stdout).toContain("冲突 #1");
    expect(rInteractive.stdout).toContain("请输入 k");
    const afterPkg = loadPackage(readPackageDir(dir));
    const lamp = afterPkg.items.find((i) => i.id === "lamp");
    expect(lamp?.type === "thing" && lamp.stock).toEqual({ pier: 1 });
    expect(afterPkg.items.find((i) => i.id === "deng")?.text).toBe("爱唠叨");
  });

  const generated = async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, IDEA_FILE), IDEA_ZH);
    await runCreate({ dir, model: makeTownModel().model });
    const pkgPath = path.join(dir, GENERATED_PACKAGE_FILE);
    return {
      dir,
      item: (id: string) =>
        loadPackage(readPackageDir(dir)).items.find((i) => i.id === id),
      byHand: (change: (text: string) => string) =>
        writeFileSync(pkgPath, change(readFileSync(pkgPath, "utf-8"))),
      inDocument: (from: string, to: string) =>
        writeFileSync(path.join(dir, IDEA_FILE), IDEA_ZH.replace(from, to)),
    };
  };

  it("does not blame the model for what the author took out together with everything that used it", async () => {
    const { dir, item, byHand, inDocument } = await generated();
    byHand((text) =>
      text
        .replace(/  - type: place\n    id: pier\n    name: 码头\n/, "")
        .replace("start: pier", "start: tower")
        .replace("pier: 1", "tower: 1"),
    );
    expect(item("pier")).toBeUndefined();
    inDocument("话不多", "爱唠叨");
    const res = await runCreate({ dir, model: makeTownModel().model });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.requests).toBe(1);
    expect(item("pier")).toBeUndefined();
    expect(item("deng")?.text).toBe("爱唠叨");
  });

  it("still has the model correct an item that the author has deleted", async () => {
    const { dir, item, byHand, inDocument } = await generated();
    byHand((text) =>
      text.replace(/  - type: thing\n    id: lamp\n(    .*\n)+/, ""),
    );
    expect(item("lamp")).toBeUndefined();
    inDocument("雾灯是铜的", "雾灯是银的");
    const { model } = makeTownModel();
    let calls = 0;
    const res = await runCreate({
      dir,
      model: async (req) => {
        const reply = await model(req);
        if (++calls === 1)
          for (const { item } of reply.toolCalls[0]!.input.items)
            if (item.id === "lamp")
              Object.assign(item, { stock: { attic: 1 } });
        return reply;
      },
    });
    expect(res.requests).toBe(2);
    expect(res.stdout).toContain("「雾灯」在包里手删了");
    const taken = await runCreate({ dir, drop: ["1"] });
    expect(taken.exitCode, taken.stderr).toBe(0);
    expect(item("lamp")?.text).toBe("一盏银灯。");
  });

  it("asks the model once, and keeps its work, while an entry written by hand cannot be read", async () => {
    for (const entry of [
      "  - type: note\n    text: 没有名字。\n",
      '  - type: rule\n    text: ""\n',
    ]) {
      const { dir, item, byHand, inDocument } = await generated();
      byHand((text) => text + entry);
      inDocument("话不多", "爱唠叨");
      const res = await runCreate({ dir, model: makeTownModel().model });
      expect(res.exitCode).toBe(1);
      expect(res.requests).toBe(1);
      expect(item("deng")?.text).toBe("话不多");
      byHand((text) => text.replace(entry, ""));
      const next = await runCreate({ dir, model: scriptedModel([]) });
      expect(next.exitCode, next.stderr).toBe(0);
      expect(item("deng")?.text).toBe("爱唠叨");
    }
  });

  it.each([
    ["package.yaml", (entry: string) => entry],
    ["more.yaml", (entry: string) => `items:\n${entry}`],
  ])(
    "does not send the model after a secret in %s that has the name of a public item",
    async (name, wrap) => {
      const { dir, item, inDocument } = await generated();
      appendFileSync(
        path.join(dir, name),
        wrap("  - { type: character, id: double, name: 阿灯, secret: true }\n"),
      );
      const idle = await runCreate({ dir, model: scriptedModel([]) });
      expect(idle.exitCode, idle.stderr).toBe(0);
      inDocument("雾灯是铜的", "雾灯是银的");
      const res = await runCreate({ dir, model: makeTownModel().model });
      expect(res.exitCode, res.stderr).toBe(0);
      expect(res.requests).toBe(1);
      expect(item("lamp")?.text).toBe("一盏银灯。");
    },
  );

  it("does not send the model after a place that the author turned into something else", async () => {
    const { dir, item, byHand, inDocument } = await generated();
    byHand((text) =>
      text
        .replace(/  - type: place\n    id: tower\n    name: 钟楼\n/, "")
        .replace("at: tower", "at: pier")
        .replace("tower: 1", "pier: 1"),
    );
    writeFileSync(
      path.join(dir, "more.yaml"),
      "items:\n  - { type: note, id: tower, name: 钟楼, text: 早就塌了。 }\n",
    );
    const idle = await runCreate({ dir, model: scriptedModel([]) });
    expect(idle.exitCode, idle.stderr).toBe(0);
    inDocument("话不多", "爱唠叨");
    const res = await runCreate({ dir, model: makeTownModel().model });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.requests).toBe(1);
    expect(item("deng")?.text).toBe("爱唠叨");
  });

  it.each([
    ["place", "type: place", { at: "tavern" }],
    ["state", "type: state, value: 1", { about: "tavern" }],
  ])(
    "lets the model refer to a %s that the author has yet to mend",
    async (_, head, ref) => {
      const { dir, item, byHand, inDocument } = await generated();
      byHand((text) => `${text}  - { ${head}, id: tavern, keys: 123 }\n`);
      inDocument("话不多", "爱唠叨");
      const { model } = makeTownModel();
      const res = await runCreate({
        dir,
        model: async (req) => {
          const reply = await model(req);
          for (const { item } of reply.toolCalls[0]!.input.items)
            if (item.id === "deng") Object.assign(item, ref);
          return reply;
        },
      });
      expect(res.requests).toBe(1);
      expect(res.stderr).toContain("keys");
      byHand((text) => text.replace("123", "[酒]"));
      const next = await runCreate({ dir, model: scriptedModel([]) });
      expect(next.exitCode, next.stderr).toBe(0);
      expect(item("deng")).toMatchObject({ ...ref, text: "爱唠叨" });
    },
  );

  it("has the model mark a rule secret even if the author wrote the same one as a secret", async () => {
    const rule = "找到黑印就赢了。";
    const seal = {
      type: "thing",
      id: "seal",
      name: "黑印",
      secret: true,
      stock: { tower: 1 },
    };
    const rules = [{}, { secret: true }].map((mark) => [
      seal,
      { type: "rule", id: "win", text: rule, ...mark },
    ]);
    const dir = makeTempDir();
    writeFileSync(path.join(dir, IDEA_FILE), IDEA_ZH);
    const first = makeTownModel({ extraItems: () => [seal] });
    expect((await runCreate({ dir, model: first.model })).exitCode).toBe(0);
    appendFileSync(
      path.join(dir, GENERATED_PACKAGE_FILE),
      `  - { type: rule, text: ${rule}, secret: true }\n`,
    );
    appendFileSync(path.join(dir, IDEA_FILE), `\n${rule}\n`);
    const { model, seen } = makeTownModel({
      extraItems: () => rules.shift()!,
    });
    await runCreate({
      dir,
      model: async (req) =>
        rules.length > 0 ? model(req) : { text: "", toolCalls: [] },
    });
    expect(seen[1]).toContain('mentions secret item "黑印"');
    const record = parseCreateRecord(
      readFileSync(path.join(dir, RECORD_FILE), "utf-8"),
    );
    expect(record.ok && record.record.items.at(-1)?.item).toMatchObject({
      text: rule,
      secret: true,
    });
  });
});
