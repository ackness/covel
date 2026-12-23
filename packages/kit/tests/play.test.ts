import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  StaleGameError,
  type LogEntry,
  type Model,
  type ModelRequest,
} from "@covel/core";
import {
  scriptedDecisionModel,
  scriptedModel,
  silentJudge,
  type ScriptedStepResult,
} from "@covel/core/testing";
import { runCli } from "../src/cli.js";
import { lockFile } from "../src/lock.js";
import { runPlay, type PlayIO } from "../src/play.js";
import { jsonlStore } from "../src/store.js";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const libDir = (name: string) => path.join(root, "library", name);

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "covel-play-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeBufferIO(
  inputs: readonly string[] = [],
  interactive = false,
): { io: PlayIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const queue = [...inputs];
  return {
    out,
    err,
    io: {
      interactive,
      write: (text) => out.push(text),
      error: (text) => err.push(text),
      readLine: async (prompt) => {
        if (prompt.includes("Run this code?")) out.push(prompt);
        return queue.length > 0 ? queue.shift()! : null;
      },
    },
  };
}

describe("jsonlStore & lockFile", () => {
  it("appends one line per batch, never reuses revisions, recovers unterminated torn tail, and rejects complete invalid lines", async () => {
    const file = path.join(makeTempDir(), "save.jsonl");
    const store = jsonlStore(file);

    const e1: LogEntry = { seq: 1, turn: 1, event: { type: "settled" } };
    const e2: LogEntry = { seq: 2, turn: 2, event: { type: "settled" } };
    const e3: LogEntry = {
      seq: 2,
      turn: 2,
      event: { type: "plan", text: "new" },
    };

    expect(await store.read("g")).toEqual({ revision: "0", entries: [] });
    const rev1 = await store.append("g", "0", [e1]);
    expect(rev1).toBe("1");

    await expect(store.append("g", "0", [e2])).rejects.toBeInstanceOf(
      StaleGameError,
    );
    await expect(store.truncate("g", rev1, Number.NaN)).rejects.toThrow(
      /Invalid truncate sequence/,
    );

    const rev2 = await store.append("g", rev1, [e2]);
    const rev3 = await store.truncate("g", rev2, 1);
    expect(rev3).toBe("3");
    expect(await store.read("g")).toEqual({ revision: "3", entries: [e1] });

    // Unterminated torn last line (no trailing newline) is discarded on read and cut off on next write.
    appendFileSync(
      file,
      '{"append":[{"seq":2,"turn":2,"event":{"type":"set',
      "utf-8",
    );
    const afterCrash = await store.read("g");
    expect(afterCrash).toEqual({ revision: "3", entries: [e1] });

    const rev4 = await store.append("g", afterCrash.revision, [e3]);
    expect(rev4).toBe("4");
    expect(await store.read("g")).toEqual({ revision: "4", entries: [e1, e3] });

    // Complete invalid lines (ending with \n) or bad sequences throw naming the line number.
    const badFile = path.join(makeTempDir(), "bad.jsonl");
    writeFileSync(
      badFile,
      `${JSON.stringify({ append: [e1] })}\n{"truncate":"bad"}\n`,
      "utf-8",
    );
    await expect(jsonlStore(badFile).read("g")).rejects.toThrow(/line 2/);

    const badSeqFile = path.join(makeTempDir(), "bad-seq.jsonl");
    writeFileSync(
      badSeqFile,
      `${JSON.stringify({ append: [e1, e1] })}\n`,
      "utf-8",
    );
    await expect(jsonlStore(badSeqFile).read("g")).rejects.toThrow(
      /line 1.*expected seq 2/,
    );
  });

  it("refuses concurrent access while locked by a live PID and takes over a dead-PID lock", () => {
    const target = path.join(makeTempDir(), "save.jsonl");
    const lock = lockFile(target);
    try {
      expect(() => lockFile(target)).toThrow(
        new RegExp(`running process ${process.pid}`),
      );
    } finally {
      lock.release();
    }

    // Stale lock from a dead PID is cleanly replaced.
    writeFileSync(`${target}.lock`, "99999999\n", "utf-8");
    const taken = lockFile(target);
    expect(readFileSync(`${target}.lock`, "utf-8").trim()).toBe(
      String(process.pid),
    );
    taken.release();
  });
});

describe("covel play", () => {
  it("runs with --say and --save, shows story/choices/changes, locks --save, and resumes from the save file", async () => {
    const savePath = path.join(makeTempDir(), "harbor.jsonl");

    // Holding a live lock blocks runPlay on the same --save file.
    const held = lockFile(savePath);
    try {
      const blockedBuf = makeBufferIO();
      const blocked = await runPlay({
        dir: libDir("mist-harbor"),
        savePath,
        say: ["/quit"],
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
        io: blockedBuf.io,
      });
      expect(blocked.exitCode).toBe(1);
      expect(blockedBuf.err.join("\n")).toContain(
        `running process ${process.pid}`,
      );
    } finally {
      held.release();
    }

    const host1 = scriptedModel([
      "驳船靠岸，雾气漫过石阶。\n<choices>\n1. 去灯塔找玛拉\n2. 在码头问林澄\n</choices>",
      { toolCalls: [{ name: "settle", input: {} }] },
      "你替玛拉把灯芯拨高了一格，油槽肉眼可见地低了下去。\n<choices>\n1. 继续守夜\n</choices>",
    ]);
    const keeper1 = scriptedModel([
      { toolCalls: [{ name: "record", input: { summary: "抵港" } }] },
      {
        toolCalls: [
          {
            name: "record",
            input: {
              changes: [{ state: "lamp-oil", add: -5, why: "灯芯拨高耗油" }],
              summary: "守灯耗油",
            },
          },
        ],
      },
    ]);

    const buf1 = makeBufferIO();
    const res1 = await runPlay({
      dir: libDir("mist-harbor"),
      savePath,
      say: ["1"],
      models: { host: host1, keeper: keeper1, judge: silentJudge },
      io: buf1.io,
    });
    expect(res1.exitCode).toBe(0);
    const out1 = buf1.out.join("\n");
    expect(out1).toContain("驳船靠岸");
    expect(out1).toContain("1. 去灯塔找玛拉");
    expect(out1).toContain("> 去灯塔找玛拉");
    expect(out1).toContain("灯油: 40 -> 35 — 灯芯拨高耗油");

    const host2 = scriptedModel([]);
    const keeper2 = scriptedModel([]);
    const buf2 = makeBufferIO(
      ["/state", "/log", "/undo 1", "/state", "/quit"],
      true,
    );
    const res2 = await runPlay({
      dir: libDir("mist-harbor"),
      savePath,
      models: { host: host2, keeper: keeper2 },
      io: buf2.io,
    });
    expect(res2.exitCode).toBe(0);
    const out2 = buf2.out.join("\n");
    expect(out2).toContain("Resumed at turn 2.");
    expect(out2).toContain("灯油: 35");
    expect(out2).toContain("Turn 2: 去灯塔找玛拉");
    expect(out2).toContain("Rewound to turn 1.");
    expect(out2).toContain("灯油: 40");
    host2.assertDone();
    keeper2.assertDone();
  });

  it("attributes catch-up keeper summaries/changes to the right story in /log and hides removed states", async () => {
    const tmp = makeTempDir();
    const pkgDir = path.join(tmp, "pkg");
    const savePath = path.join(tmp, "save.jsonl");
    writeFileSync(path.join(tmp, "dummy"), "");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.yaml"),
      "kind: world\nid: w\nname: W\nstart: intro\n",
    );
    writeFileSync(path.join(pkgDir, "intro.md"), "---\nid: intro\n---\nGo.\n");
    writeFileSync(
      path.join(pkgDir, "states.yaml"),
      `type: state
items:
  - id: x
    name: X
    value: 0
  - id: hidden
    name: Hidden
    secret: true
    value: 7
`,
    );

    // Turn 1: keeper fails; Turn 2: keeper catches up Turn 1 (x -> 5, summary "caught-1") then records Turn 2 ("own-2").
    const buf1 = makeBufferIO();
    const r1 = await runPlay({
      dir: pkgDir,
      savePath,
      say: ["next"],
      models: {
        host: scriptedModel(["Story 1.", "Story 2."]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down on turn 1");
          },
          {
            toolCalls: [
              {
                name: "record",
                input: {
                  changes: [{ state: "x", set: 5, why: "from story 1" }],
                  summary: "caught-1",
                },
              },
            ],
          },
          {
            toolCalls: [{ name: "record", input: { summary: "own-2" } }],
          },
        ]),
      },
      io: buf1.io,
    });
    expect(r1.exitCode).toBe(0);

    // Append a historical change for `hidden` directly, then remove `hidden` from the package
    // to verify changes for states no active package defines are hidden in /log.
    const store = jsonlStore(savePath);
    const before = await store.read("save.jsonl");
    const nextSeq = (before.entries.at(-1)?.seq ?? 0) + 1;
    await store.append("save.jsonl", before.revision, [
      {
        seq: nextSeq,
        turn: 2,
        event: {
          type: "change",
          by: { kind: "host" },
          change: {
            state: "w#hidden",
            path: [],
            before: 7,
            after: 106,
            why: "secret reason",
          },
        },
      },
    ]);
    writeFileSync(
      path.join(pkgDir, "states.yaml"),
      `type: state\nitems:\n  - id: x\n    name: X\n    value: 0\n`,
    );

    const buf2 = makeBufferIO();
    const r2 = await runPlay({
      dir: pkgDir,
      savePath,
      say: ["/log", "/quit"],
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      io: buf2.io,
    });
    expect(r2.exitCode).toBe(0);
    const logText = buf2.out.join("\n");
    const turn1Idx = logText.indexOf("Turn 1:");
    const turn2Idx = logText.indexOf("Turn 2:");
    const turn1Part = logText.slice(turn1Idx, turn2Idx);
    const turn2Part = logText.slice(turn2Idx);
    expect(turn1Part).toContain("summary: caught-1");
    expect(turn1Part).toContain("X: 0 -> 5 — from story 1");
    expect(turn2Part).toContain("summary: own-2");
    expect(turn2Part).not.toContain("caught-1");
    expect(logText).not.toContain("w#hidden");
    expect(logText).not.toContain("106");
  });

  it("refuses code/ packages without --allow-code when non-interactive, asks when interactive, and runs with --allow-code", async () => {
    const nonInt = makeBufferIO();
    const denied = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("dice")],
      say: ["/quit"],
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      io: nonInt.io,
    });
    expect(denied.exitCode).toBe(1);
    expect(nonInt.err.join("\n")).toMatch(/your permissions/i);
    expect(nonInt.err.join("\n")).toContain("--allow-code");

    const declinedBuf = makeBufferIO(["n"], true);
    const declined = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("dice")],
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      io: declinedBuf.io,
    });
    expect(declined.exitCode).toBe(1);
    expect(declinedBuf.out.join("\n")).toMatch(/Run this code\?/);

    const okBuf = makeBufferIO();
    const okRes = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("dice")],
      allowCode: true,
      say: ["/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
        ]),
      },
      io: okBuf.io,
    });
    expect(okRes.exitCode).toBe(0);
    expect(okBuf.out.join("\n")).toContain("开场。");
  });

  it("recovers from a failed turn in interactive play and stops with exit 1 under --say", async () => {
    let failOnce = true;
    const interactiveBuf = makeBufferIO(
      ["去灯塔看灯油", "去灯塔看灯油", "/quit"],
      true,
    );
    const interactiveRes = await runPlay({
      dir: libDir("mist-harbor"),
      models: {
        host: scriptedModel([
          "驳船靠岸。",
          () => {
            if (failOnce) {
              failOnce = false;
              throw new Error("ECONNRESET");
            }
            return { toolCalls: [{ name: "settle", input: {} }] };
          },
          { toolCalls: [{ name: "settle", input: {} }] },
          "你走进了灯塔。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          { toolCalls: [{ name: "record", input: { summary: "进灯塔" } }] },
        ]),
        judge: silentJudge,
      },
      io: interactiveBuf.io,
    });
    expect(interactiveRes.exitCode).toBe(0);
    expect(interactiveBuf.err.join("\n")).toContain("ECONNRESET");
    expect(interactiveBuf.out.join("\n")).toContain("你走进了灯塔。");

    const sayBuf = makeBufferIO();
    const sayRes = await runPlay({
      dir: libDir("mist-harbor"),
      say: ["去灯塔看灯油"],
      models: {
        host: scriptedModel([
          "驳船靠岸。",
          () => {
            throw new Error("network down");
          },
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
        ]),
      },
      io: sayBuf.io,
    });
    expect(sayRes.exitCode).toBe(1);
    expect(sayBuf.err.join("\n")).toContain("network down");
  });

  it("displays public gives/moves in turns, /state and /log while hiding secret items until player owns them", async () => {
    const tmp = makeTempDir();
    const pkgDir = path.join(tmp, "world");
    const savePath = path.join(tmp, "save.jsonl");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.yaml"),
      "kind: world\nid: harbor\nname: Harbor\nstart: pier\n",
    );
    writeFileSync(
      path.join(pkgDir, "items.yaml"),
      [
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: place, id: tower, name: 灯塔 }",
        "  - { type: place, id: vault, name: 暗室, secret: true }",
        "  - { type: character, id: mara, name: 玛拉, at: tower }",
        "  - { type: character, id: lin, name: 林澄, at: pier }",
        "  - { type: thing, id: lantern, name: 风灯, stock: { pier: 1 } }",
        "  - { type: thing, id: manifest, name: 旧货单, secret: true, stock: { lin: 1 } }",
      ].join("\n"),
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: pkgDir,
      savePath,
      say: [
        "/state",
        "去灯塔",
        "/state",
        "/log",
        "拿走货单",
        "/state",
        "/log",
        "把货单还给林澄",
        "/log",
        "/quit",
      ],
      models: {
        host: scriptedModel([
          // Turn 1 (opening): secret NPC-to-NPC transfer of secret manifest -> MUST NOT be shown to player!
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "旧货单", from: "林澄", to: "玛拉", count: 1 },
                  ],
                  why: "暗中转交",
                },
              },
            ],
          },
          "你站在码头边。",
          // Turn 2: public give + public move + secret move of Lin to vault (hidden).
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "风灯", from: "码头", to: "player", count: 1 },
                  ],
                  why: "提灯照路",
                },
              },
              { name: "move", input: { who: "player", to: "灯塔" } },
              { name: "move", input: { who: "林澄", to: "暗室" } },
            ],
          },
          "你提起风灯走上灯塔。",
          // Turn 3: secret manifest given to player -> now public in turn output, /state, and /log!
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "旧货单", from: "玛拉", to: "player", count: 1 },
                  ],
                  why: "交给你查验",
                },
              },
            ],
          },
          "玛拉把半本旧货单交给了你。",
          // Turn 4: player returns manifest -> still public in /log!
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "旧货单", from: "player", to: "林澄", count: 1 },
                  ],
                  why: "归还货单",
                },
              },
            ],
          },
          "你把旧货单还给了林澄。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "抵港" } }] },
          { toolCalls: [{ name: "record", input: { summary: "登塔" } }] },
          { toolCalls: [{ name: "record", input: { summary: "接过货单" } }] },
          { toolCalls: [{ name: "record", input: { summary: "归还货单" } }] },
        ]),
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);

    const out = buf.out.join("\n");
    const beforeManifestIdx = out.indexOf("玛拉把半本旧货单交给了你。");
    const beforeManifest = out.slice(0, beforeManifestIdx);
    const afterManifest = out.slice(beforeManifestIdx);

    // Before player owns it: secret manifest and secret place are never shown in turns, /state, or /log!
    expect(beforeManifest).not.toContain("旧货单");
    expect(beforeManifest).not.toContain("暗中转交");
    expect(beforeManifest).not.toContain("暗室");
    expect(beforeManifest).toContain("Place: 码头");
    expect(beforeManifest).toContain("Carrying: (nothing)");
    expect(beforeManifest).toContain("码头 -> player: 风灯 x1 — 提灯照路");
    expect(beforeManifest).toContain("player moved to 灯塔");
    expect(beforeManifest).toContain("Place: 灯塔");
    expect(beforeManifest).toContain("Carrying: 风灯 x1");

    // Once player receives it: visible in turn output, /state, and /log, and stays visible after returning!
    expect(afterManifest).toContain("玛拉 -> player: 旧货单 x1 — 交给你查验");
    expect(afterManifest).toContain("Carrying: 风灯 x1, 旧货单 x1");
    expect(afterManifest).toContain("player -> 林澄: 旧货单 x1 — 归还货单");
    expect(afterManifest).not.toContain("暗室");
  });

  it("hides the shared why of a give batch whenever any entry in the batch is hidden", async () => {
    const tmp = makeTempDir();
    const pkgDir = path.join(tmp, "world");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.yaml"),
      "kind: world\nid: w\nname: W\nstart: s\n",
    );
    writeFileSync(
      path.join(pkgDir, "items.yaml"),
      [
        "items:",
        "  - { type: note, id: s, text: Hello }",
        "  - { type: character, id: a, name: A }",
        "  - { type: character, id: b, name: B }",
        "  - { type: thing, id: coin, name: Coin, stock: { a: 1 } }",
        "  - { type: thing, id: diary, name: BlackDiary, secret: true, stock: { a: 1 } }",
      ].join("\n"),
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: pkgDir,
      say: ["/log", "/quit"],
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "coin", from: "a", to: "player", count: 1 },
                    { thing: "diary", from: "a", to: "b", count: 1 },
                  ],
                  why: "A trades BlackDiary for one coin",
                },
              },
            ],
          },
          "Hello.",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "Open." } }] },
        ]),
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    const out = buf.out.join("\n");
    expect(out).toContain("A -> player: Coin x1");
    expect(out).not.toContain("BlackDiary");
    expect(out).not.toContain("A trades BlackDiary");
  });

  it("shows public trigger changes, revealed items, and endings per turn and in /state, and shows event judge basis while hiding secret triggers in /log", async () => {
    const tmp = makeTempDir();
    const pkgDir = path.join(tmp, "world");
    const savePath = path.join(tmp, "save.jsonl");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.yaml"),
      "kind: world\nid: harbor\nname: Harbor\nstart: intro\n",
    );
    writeFileSync(
      path.join(pkgDir, "items.yaml"),
      [
        "items:",
        "  - { type: note, id: intro, text: Fog at the pier. }",
        "  - { type: note, id: truth, name: 裂镜真相, secret: true, text: 西南角镜片裂了。 }",
        "  - { type: state, id: open, name: 航道, value: true }",
        "  - type: trigger",
        "    id: ring-bell",
        "    name: 敲钟示警",
        "    event: 玩家敲响港钟",
        "    do:",
        "      - set: { open: false }",
        "      - reveal: truth",
        "      - end: 渡轮停靠码头。",
        "  - type: trigger",
        "    id: hidden-plot",
        "    name: 暗中密谋",
        "    secret: true",
        "    event: 暗线启动",
        "    do: [{ tell: 暗中起了变化。 }]",
        "  - type: trigger",
        "    id: delayed-rule",
        "    name: 延时规则",
        "    when: { turn: 99 }",
        "    do: [{ end: 结束。 }]",
      ].join("\n"),
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: pkgDir,
      savePath,
      say: ["敲钟", "/state", "/log", "/quit"],
      models: {
        host: scriptedModel([
          "浓雾笼罩码头。",
          {
            toolCalls: [
              {
                name: "settle",
                input: {
                  events: [{ event: "ring-bell" }, { event: "hidden-plot" }],
                },
              },
            ],
          },
          "钟声响起，渡轮缓缓靠岸。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          { toolCalls: [{ name: "record", input: { summary: "敲钟靠岸" } }] },
        ]),
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);

    // Append a judge-basis refusal whose reason names a secret item, plus a non-event held trigger:
    // /log must hide both the refusal reason and non-event held triggers from players.
    const store = jsonlStore(savePath);
    const snap = await store.read("save.jsonl");
    const nextSeq = (snap.entries.at(-1)?.seq ?? 0) + 1;
    await store.append("save.jsonl", snap.revision, [
      {
        seq: nextSeq,
        turn: 2,
        event: {
          type: "trigger",
          trigger: "harbor#ring-bell",
          status: "refused",
          basis: { by: "judge", probability: 0.92, paragraph: 2 },
          reason: "harbor#secret-gem is short 1",
        },
      },
      {
        seq: nextSeq + 1,
        turn: 2,
        event: {
          type: "trigger",
          trigger: "harbor#delayed-rule",
          status: "held",
        },
      },
    ]);

    const logBuf = makeBufferIO();
    const res2 = await runPlay({
      dir: pkgDir,
      savePath,
      say: ["/log", "/quit"],
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      io: logBuf.io,
    });
    expect(res2.exitCode).toBe(0);

    const out = buf.out.join("\n");
    // Turn 2 output shows public trigger state change, revealed item + body, and ending!
    expect(out).toContain("航道: true -> false — 敲钟示警");
    expect(out).toContain("Revealed: 裂镜真相");
    expect(out).toContain("西南角镜片裂了。");
    expect(out).toContain("Ending: 渡轮停靠码头。");
    // /state shows revealed items and ending!
    expect(out).toContain("裂镜真相 — 西南角镜片裂了。");
    expect(out).toContain("Ending (turn 2): 渡轮停靠码头。");
    // /log shows who judged the public event and hides secret triggers!
    expect(out).toContain("event 敲钟示警: fired (by host)");
    expect(out).not.toContain("暗中密谋");
    expect(out).not.toContain("hidden-plot");

    const logOut = logBuf.out.join("\n");
    expect(logOut).toContain(
      "event 敲钟示警: refused (by judge, p=0.92, paragraph 2)",
    );
    expect(logOut).not.toContain("secret-gem");
    expect(logOut).not.toContain("short 1");
    expect(logOut).not.toContain("延时规则");
    expect(logOut).not.toContain("暗中密谋");
  });

  it("shows live judge-caught events alongside host-settled events in /log and documents --judge in CLI help", async () => {
    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--judge <slot>");

    const tmp = makeTempDir();
    const pkgDir = path.join(tmp, "world");
    const savePath = path.join(tmp, "save.jsonl");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.yaml"),
      "kind: world\nid: harbor\nname: Harbor\nstart: intro\n",
    );
    writeFileSync(
      path.join(pkgDir, "items.yaml"),
      [
        "items:",
        "  - { type: note, id: intro, text: Fog at the pier. }",
        "  - { type: state, id: bell, name: 钟声, value: false }",
        "  - { type: state, id: horn, name: 雾笛, value: false }",
        "  - type: trigger",
        "    id: ring-bell",
        "    name: 敲钟",
        "    event: 玩家敲响港钟",
        "    do: [{ set: { bell: true } }]",
        "  - type: trigger",
        "    id: blow-horn",
        "    name: 鸣笛",
        "    event: 远处雾笛响起",
        "    do: [{ set: { horn: true } }]",
      ].join("\n"),
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: pkgDir,
      savePath,
      say: ["敲钟", "/log", "/quit"],
      models: {
        host: scriptedModel([
          "开场浓雾。",
          // Host settles blow-horn itself, but forgets ring-bell -> judge catches ring-bell!
          {
            toolCalls: [
              { name: "settle", input: { events: [{ event: "blow-horn" }] } },
            ],
          },
          "雾笛低鸣，你拉响了港钟。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          { toolCalls: [{ name: "record", input: { summary: "鸣笛敲钟" } }] },
        ]),
        judge: scriptedDecisionModel([
          // Turn 1: neither happened
          {
            answers: {
              e0: { kind: "boolean", probability: 0.1 },
              e1: { kind: "boolean", probability: 0.1 },
            },
          },
          // Turn 2: only ring-bell is still eligible (blow-horn already settled by host); judge catches it!
          { answers: { e0: { kind: "boolean", probability: 0.95 } } },
        ]),
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    const out = buf.out.join("\n");
    expect(out).toContain("event 鸣笛: fired (by host)");
    expect(out).toContain("event 敲钟: fired (by judge, p=0.95)");
  });

  it("displays newly arrived plugin notices after settle (including undo and catch-up) and in /log", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "world");
    const pluginDir = path.join(tmp, "quests");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });

    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: harbor",
        "name: Harbor",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - type: quest",
        "    id: lens",
        "    name: 裂开的镜片",
        "    steps: [玩家看到裂痕]",
      ].join("\n"),
    );
    writeFileSync(
      path.join(pluginDir, "package.yaml"),
      [
        "kind: plugin",
        "id: quests",
        "name: Quests",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event] } }",
        "  - type: trigger",
        "    id: finish",
        "    each: quest",
        "    event: steps",
        '    do: [{ notice: "完成「{name}」" }]',
      ].join("\n"),
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: worldDir,
      withDirs: [pluginDir],
      say: ["看镜片", "继续", "/log", "/undo 1", "再看一次", "/quit"],
      models: {
        host: scriptedModel([
          "开场。",
          { toolCalls: [{ name: "settle", input: { held: [], events: [] } }] },
          "你发现了裂痕。",
          "继续前行。",
          {
            toolCalls: [
              {
                name: "settle",
                input: { events: [{ event: "lens.steps.1" }] },
              },
            ],
          },
          "你再次发现了裂痕。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          // Turn 2 keeper fails -> judge work is dropped so Turn 2 stays unsettled (no notice yet).
          () => {
            throw new Error("keeper down T2");
          },
          // Turn 3 ensureSettled retries Turn 2 -> judge completes quest under Turn 2, keeper records Turn 2!
          {
            toolCalls: [
              { name: "record", input: { summary: "补结算看到裂痕" } },
            ],
          },
          { toolCalls: [{ name: "record", input: { summary: "继续前行" } }] },
          { toolCalls: [{ name: "record", input: { summary: "再看裂痕" } }] },
        ]),
        judge: scriptedDecisionModel([
          // Turn 1: did not happen
          { answers: { e0: { kind: "boolean", probability: 0.05 } } },
          // Turn 2 initial attempt: happened (dropped because keeper throws)
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
          // Turn 2 retry inside Turn 3 play: happened -> notice recorded on Turn 2!
          { answers: { e0: { kind: "boolean", probability: 0.99 } } },
        ]),
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    const out = buf.out.join("\n");
    // Notice printed once after Turn 3 catch-up settle, once in /log under Turn 2, and once after /undo 1 + replay!
    const noticeLines = buf.out.filter((l) =>
      l.includes("Notice: 完成「裂开的镜片」"),
    );
    expect(noticeLines).toHaveLength(3);
    // Notice must NOT appear before Turn 3 ("继续前行。"), and in /log it must belong to Turn 2, not Turn 3!
    const t2StoryIdx = buf.out.findIndex((l) => l.includes("你发现了裂痕。"));
    const t3StoryIdx = buf.out.findIndex((l) => l.includes("继续前行。"));
    const firstNoticeIdx = buf.out.findIndex((l) =>
      l.includes("Notice: 完成「裂开的镜片」"),
    );
    expect(firstNoticeIdx).toBeGreaterThan(t3StoryIdx);
    expect(t3StoryIdx).toBeGreaterThan(t2StoryIdx);
    const logStart = buf.out.findIndex((l) => l.startsWith("Turn 1:"));
    const logText = buf.out.slice(logStart).join("\n");
    const t2Log = logText.slice(
      logText.indexOf("Turn 2:"),
      logText.indexOf("Turn 3:"),
    );
    const t3Log = logText.slice(
      logText.indexOf("Turn 3:"),
      logText.indexOf("Rewound to turn 1."),
    );
    expect(t2Log).toContain("Notice: 完成「裂开的镜片」");
    expect(t3Log).not.toContain("Notice: 完成「裂开的镜片」");
    expect(out).not.toContain("quests#finish");
  });

  it("does not expose secret each trigger as a public event in /log after swapping plugins", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "world");
    const secretPluginDir = path.join(tmp, "secret-quests");
    const altPluginDir = path.join(tmp, "alt-plugin");
    const savePath = path.join(tmp, "game.jsonl");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(secretPluginDir, { recursive: true });
    mkdirSync(altPluginDir, { recursive: true });

    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: harbor",
        "name: Harbor",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: character, id: mara, name: 玛拉, at: pier }",
        "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10 } }",
        "  - type: quest",
        "    id: q",
        "    name: 问候",
        "    steps: [打招呼]",
        "    reward: 玛拉给玩家 5 枚铜币",
      ].join("\n"),
    );
    writeFileSync(
      path.join(worldDir, "covel.lock.yaml"),
      [
        "effects:",
        "  - item: q",
        "    field: reward",
        "    sentence: 玛拉给玩家 5 枚铜币",
        "    after: steps",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - give: { thing: coin, from: mara, to: player, count: 5 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(secretPluginDir, "package.yaml"),
      [
        "kind: plugin",
        "id: p",
        "name: Secret Plugin",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        "  - type: trigger",
        "    id: who-is-the-killer",
        "    secret: true",
        "    each: quest",
        "    event: steps",
        "    do: [{ apply: reward }]",
      ].join("\n"),
    );
    writeFileSync(
      path.join(altPluginDir, "package.yaml"),
      [
        "kind: plugin",
        "id: alt",
        "name: Alt Plugin",
        "items:",
        "  - { type: type, id: quest, fields: { steps: list, reward: event } }",
      ].join("\n"),
    );

    const buf1 = makeBufferIO();
    const r1 = await runPlay({
      dir: worldDir,
      withDirs: [secretPluginDir],
      savePath,
      say: ["打招呼", "/quit"],
      models: {
        host: scriptedModel([
          "开场。",
          {
            toolCalls: [
              { name: "settle", input: { events: [{ event: "q.steps.1" }] } },
            ],
          },
          "玛拉笑了。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          { toolCalls: [{ name: "record", input: { summary: "打招呼" } }] },
        ]),
        judge: silentJudge,
      },
      io: buf1.io,
    });
    expect(r1.exitCode).toBe(0);

    // Reopen same save with alt plugin (where `reward` is a single-sentence event) and inspect /log!
    const buf2 = makeBufferIO();
    const r2 = await runPlay({
      dir: worldDir,
      withDirs: [altPluginDir],
      savePath,
      say: ["/log", "/quit"],
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      io: buf2.io,
    });
    expect(r2.exitCode).toBe(0);
    const logOut = buf2.out.join("\n");
    expect(logOut).not.toContain("who-is-the-killer");
    expect(logOut).not.toContain("by trigger");
  });

  it("supports /panels, /press (including --say), refusal reasons with lacking names, usage errors without exiting, and player attribution in /log", async () => {
    const tmp = makeTempDir();
    const plainWorldDir = path.join(tmp, "plain-world");
    const worldDir = path.join(tmp, "world");
    const questsDir = path.join(tmp, "quests");
    const shopDir = path.join(tmp, "shop");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(plainWorldDir, { recursive: true });
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(questsDir, { recursive: true });
    mkdirSync(shopDir, { recursive: true });

    // 1. World with no panels: /panels says "No panels.", /help lists /panels & /press <n>.
    writeFileSync(
      path.join(plainWorldDir, "package.yaml"),
      [
        "kind: world",
        "id: plain",
        "name: Plain",
        "start: s",
        "items:",
        "  - { type: note, id: s, name: Start, text: Hi. }",
      ].join("\n"),
    );
    const plainBuf = makeBufferIO();
    const plainRes = await runPlay({
      dir: plainWorldDir,
      say: ["/panels", "/press 1", "/help", "/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
        ]),
      },
      io: plainBuf.io,
    });
    expect(plainRes.exitCode).toBe(0);
    expect(plainBuf.out.join("\n")).toContain("No panels.");
    expect(plainBuf.err.join("\n")).toContain("No panels available.");
    expect(plainBuf.out.join("\n")).toContain("/panels");
    expect(plainBuf.out.join("\n")).toContain("/press <n>");

    // 2. World with two panels (quests + shop): continuous numbering across panels, steps,
    // /press success & lacking & usage errors, --say "/press <n>", and /log showing (by player)!
    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: harbor",
        "name: Harbor",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: character, id: mara, name: 玛拉, at: pier }",
        "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10, player: 3 } }",
        "  - { type: thing, id: rope, name: 绳子, stock: { mara: 5 } }",
        "  - type: quest",
        "    id: lens",
        "    name: 裂开的镜片",
        "    steps: [看到裂痕, 告诉玛拉, 修好镜片]",
        "    reward: 玛拉给玩家 5 枚铜币",
        "  - type: quest",
        "    id: note-only",
        "    name: 闲话",
        "    steps: [听听风声]",
        "  - type: offer",
        "    id: buy-rope",
        "    name: 买绳子",
        "    deal: 玩家给玛拉 3 枚铜币，得到 1 捆绳子",
      ].join("\n"),
    );
    writeFileSync(
      path.join(worldDir, "covel.lock.yaml"),
      [
        "effects:",
        "  - item: lens",
        "    field: reward",
        "    sentence: 玛拉给玩家 5 枚铜币",
        "    after: steps",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - give: { thing: coin, from: mara, to: player, count: 5 }",
        "  - item: buy-rope",
        "    field: deal",
        "    sentence: 玩家给玛拉 3 枚铜币，得到 1 捆绳子",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - give: { thing: coin, from: player, to: mara, count: 3 }",
        "        - give: { thing: rope, from: mara, to: player, count: 1 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(questsDir, "package.yaml"),
      [
        "kind: plugin",
        "id: quests",
        "name: Quests",
        "items:",
        "  - type: type",
        "    id: quest",
        "    fields: { steps: [event], reward: { kind: effect, optional: true } }",
        "  - type: view",
        "    id: board",
        "    name: 任务板",
        "    list: quest",
        "    show: [name, steps, reward]",
        "    button: { text: 领取, apply: reward }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(shopDir, "package.yaml"),
      [
        "kind: plugin",
        "id: shop",
        "name: Shop",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: trigger, id: bought-notice, when: { has: { who: player, thing: 'harbor#rope', min: 1 } }, do: [{ notice: '拿到新绳子' }] }",
        "  - { type: view, id: counter, name: 交易台, list: offer, show: [name, deal], button: { text: 成交, apply: deal } }",
        "needs: [harbor]",
      ].join("\n"),
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: worldDir,
      withDirs: [questsDir, shopDir],
      say: [
        // Press row 3 (buy-rope) directly via --say without running /panels first!
        "/press 3",
        // Press row 3 again -> lacking 3 coins (player has 0 left)!
        "/press 3",
        // Bad usage & row without button (row 2 has no reward) -> prints error, does NOT exit!
        "/press",
        "/press 99",
        "/press 2",
        // Advance step 1 of lens on Turn 2, then inspect /panels and /log!
        "查看镜片",
        "/panels",
        "/log",
        "/quit",
      ],
      models: {
        host: scriptedModel([
          "开场。",
          {
            toolCalls: [
              {
                name: "settle",
                input: { events: [{ event: "lens.steps.1" }] },
              },
            ],
          },
          "你看到了裂痕。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          { toolCalls: [{ name: "record", input: { summary: "看到裂痕" } }] },
        ]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    const out = buf.out.join("\n");
    const err = buf.err.join("\n");

    // 1st /press 3 succeeded: shows trade, notice from chained trigger, and player attribution in /log!
    expect(out).toContain("成交: 买绳子");
    expect(out).toContain("player -> 玛拉: 铜币 x3, 玛拉 -> player: 绳子 x1");
    expect(out).toContain("Notice: 拿到新绳子");

    // 2nd /press 3 failed with lacking naming item, player & 铜币!
    expect(out).toContain(
      "Cannot 成交 (买绳子): missing items: player needs 3 more 铜币.",
    );

    // Bad usage & row without button produced errors without exiting.
    expect(err).toContain("Usage: /press <n> (1 to 3)");
    expect(err).toContain("Row 2 (闲话) has no button.");

    // /panels shows continuous 1..3 numbering across both panels, checked/current/left steps, and refusal reasons!
    expect(out).toContain("任务板");
    expect(out).toContain("1. 裂开的镜片 [领取: finish all steps first]");
    expect(out).toContain("[x] 看到裂痕");
    expect(out).toContain("[>] 告诉玛拉");
    expect(out).toContain("1 more step left");
    expect(out).not.toContain("修好镜片");
    expect(out).toContain("2. 闲话");
    expect(out).toContain("交易台");
    expect(out).toContain(
      "3. 买绳子 [成交: missing items: player needs 3 more 铜币]",
    );

    // /log shows button press attributed to player!
    expect(out).toContain("button 买绳子 (by player)");
  });

  it("keeps /press bound to the last /panels numbering, handles /undo 0 cleanly, and reports newly logged kept.without turns", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "world");
    const shopDir = path.join(tmp, "shop");
    const savePath = path.join(tmp, "save.jsonl");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(shopDir, { recursive: true });

    // Secret `expensive` appears BEFORE public `open` in file order!
    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: harbor",
        "name: Harbor",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: character, id: mara, name: 玛拉, at: pier }",
        "  - { type: thing, id: coin, name: 铜币, stock: { mara: 10, player: 10 } }",
        "  - { type: offer, id: expensive, name: 昂贵商品, secret: true, deal: 付 10 枚铜币 }",
        "  - { type: offer, id: open, name: 揭示商品, deal: 公开昂贵商品 }",
        "  - { type: offer, id: cheap, name: 便宜商品, deal: 付 1 枚铜币 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(worldDir, "covel.lock.yaml"),
      [
        "effects:",
        "  - item: expensive",
        "    field: deal",
        "    sentence: 付 10 枚铜币",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - give: { thing: coin, from: player, to: mara, count: 10 }",
        "  - item: open",
        "    field: deal",
        "    sentence: 公开昂贵商品",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - reveal: expensive",
        "  - item: cheap",
        "    field: deal",
        "    sentence: 付 1 枚铜币",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - give: { thing: coin, from: player, to: mara, count: 1 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(shopDir, "package.yaml"),
      [
        "kind: plugin",
        "id: shop",
        "name: Shop",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: counter, name: 交易台, list: offer, show: [name, deal], button: { text: 成交, apply: deal } }",
      ].join("\n"),
    );

    // Part A:
    // 1) /panels shows 1. 揭示商品 -> two /press 1 calls MUST both press 揭示商品, NEVER 昂贵商品!
    // 2) Turn 2 reveals 昂贵商品 via /press 1, /panels binds 1 -> 昂贵商品, /undo 1 hides it ->
    //    /press 1 reports it is no longer on the panel and asks to run /panels without pressing anything else!
    // 3) /undo 0 -> /panels (no `ready`) -> /press 1 (no exit!) -> /help still runs!
    const bufA = makeBufferIO();
    const resA = await runPlay({
      dir: worldDir,
      withDirs: [shopDir],
      say: [
        "/panels",
        "/press 1",
        "/press 1",
        "/state",
        "/undo 0",
        "/panels",
        "/press 1",
        "/help",
        "/quit",
      ],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
        ]),
      },
      io: bufA.io,
    });
    expect(resA.exitCode).toBe(0);
    const outA = bufA.out.join("\n");
    const errA = bufA.err.join("\n");
    // Player still had all 10 coins (昂贵商品 was NOT pressed on the 2nd `/press 1`)!
    expect(outA).toContain("Carrying: 铜币 x10");
    expect(outA).not.toContain("成交: 昂贵商品");
    expect(outA.match(/成交: 揭示商品/g)).toHaveLength(2);
    // After /undo 0: /panels does NOT show ready (buttons omitted on turn 0), /press 1 warns without exiting, and /help still runs!
    const afterUndo0 = outA.slice(outA.indexOf("Rewound to turn 0."));
    expect(afterUndo0).not.toContain("ready");
    expect(afterUndo0).toContain("Commands:");
    expect(errA).toContain("has no button.");

    // Disappeared-row case: reveal 昂贵商品 on Turn 2, /panels shows 1. 昂贵商品,
    // /undo 1 hides it again -> /press 1 refuses and asks to run /panels without pressing 揭示商品!
    const bufGone = makeBufferIO();
    const resGone = await runPlay({
      dir: worldDir,
      withDirs: [shopDir],
      say: [
        "第二回合",
        "/panels",
        "/press 1",
        "/panels",
        "/undo 1",
        "/press 1",
        "/quit",
      ],
      models: {
        host: scriptedModel(["开场。", "继续逛集市。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          { toolCalls: [{ name: "record", input: { summary: "逛集市" } }] },
        ]),
      },
      io: bufGone.io,
    });
    expect(resGone.exitCode).toBe(0);
    expect(bufGone.err.join("\n")).toContain(
      "Row 1 (昂贵商品) is no longer on the panel. Run /panels to see the current list.",
    );
    expect(bufGone.out.join("\n").match(/成交: 揭示商品/g)).toHaveLength(1);

    // Part B: Turn 1 fails keeper with `shop` loaded -> reopen WITHOUT `shop` and play Turn 2 & Turn 3 ->
    // CLI prints the summary-only note naming `shop` and `/undo 0` once on Turn 2, and `/log` shows it too!
    const bufB1 = makeBufferIO();
    await runPlay({
      dir: worldDir,
      withDirs: [shopDir],
      savePath,
      say: ["/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 keeper down");
          },
        ]),
      },
      io: bufB1.io,
    });

    const bufB2 = makeBufferIO();
    const resB2 = await runPlay({
      dir: worldDir,
      savePath,
      say: ["继续", "再走一步", "/log", "/quit"],
      models: {
        host: scriptedModel(["第二回合。", "第三回合。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "补一" } }] },
          { toolCalls: [{ name: "record", input: { summary: "二" } }] },
          { toolCalls: [{ name: "record", input: { summary: "三" } }] },
        ]),
      },
      io: bufB2.io,
    });
    expect(resB2.exitCode).toBe(0);
    const outB2 = bufB2.out.join("\n");
    const noteLines = bufB2.out.filter(
      (l) =>
        l.includes("Note: Turn 1") &&
        l.includes("shop") &&
        l.includes("/undo 0"),
    );
    expect(noteLines).toHaveLength(1);
    expect(noteLines[0]!).not.toMatch(/without rules/i);
    expect(outB2).toContain("summary-only catch-up");
    expect(outB2).toContain("missing: shop");
  });

  it("reports newly written kept.without even when play fails (--say, interactive retry, and /undo) with accurate catch-up wording", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "world");
    const ruleDir = path.join(tmp, "rulep");
    const saveSay = path.join(tmp, "say.jsonl");
    const saveInteractive = path.join(tmp, "interactive.jsonl");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(ruleDir, { recursive: true });

    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: harbor",
        "name: Harbor",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: state, id: score, name: 分数, value: 0 }",
        "  - { type: trigger, id: tick, when: { turn: { min: 1 } }, repeat: every-turn, do: [{ add: { score: 1 } }] }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(ruleDir, "package.yaml"),
      [
        "kind: plugin",
        "id: rulep",
        "name: Rule Plugin",
        "items:",
        "  - { type: trigger, id: dummy, when: { turn: 99 }, do: [{ tell: hi }] }",
      ].join("\n"),
    );

    // Subcase A: --say mode: Turn 1 keeper fails with `rulep`, reopen without `rulep`,
    // Turn 2 host throws `offline` AFTER Turn 1 summary-only catch-up persisted ->
    // note MUST appear on the failed run, and NOT repeat on the next successful reopen!
    const initSay = makeBufferIO();
    await runPlay({
      dir: worldDir,
      withDirs: [ruleDir],
      savePath: saveSay,
      say: ["/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 keeper down");
          },
        ]),
      },
      io: initSay.io,
    });

    const failSay = makeBufferIO();
    const resFailSay = await runPlay({
      dir: worldDir,
      savePath: saveSay,
      say: ["继续"],
      models: {
        host: scriptedModel([
          () => {
            throw new Error("offline");
          },
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "补一" } }] },
        ]),
      },
      io: failSay.io,
    });
    expect(resFailSay.exitCode).toBe(1);
    expect(failSay.err.join("\n")).toContain("offline");
    const sayNotes = failSay.out.filter(
      (l) =>
        l.includes("Note: Turn 1") &&
        l.includes("rulep") &&
        l.includes("/undo 0"),
    );
    expect(sayNotes).toHaveLength(1);
    expect(sayNotes[0]!).not.toMatch(/without rules/i);

    const nextSay = makeBufferIO();
    const resNextSay = await runPlay({
      dir: worldDir,
      savePath: saveSay,
      say: ["再试", "/quit"],
      models: {
        host: scriptedModel(["第二回合成功。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "二" } }] },
        ]),
      },
      io: nextSay.io,
    });
    expect(resNextSay.exitCode).toBe(0);
    expect(nextSay.out.some((l) => l.includes("Note: Turn 1"))).toBe(false);

    // Subcase B: Interactive mode: failed play prints Note once; `/undo 1` + retry succeeds without repeating!
    const initInt = makeBufferIO();
    await runPlay({
      dir: worldDir,
      withDirs: [ruleDir],
      savePath: saveInteractive,
      say: ["/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          () => {
            throw new Error("T1 keeper down");
          },
        ]),
      },
      io: initInt.io,
    });

    const lines = ["继续", "/undo 1", "重试", "/log", "/quit"];
    let cursor = 0;
    const intOut: string[] = [];
    const intErr: string[] = [];
    const resInt = await runPlay({
      dir: worldDir,
      savePath: saveInteractive,
      models: {
        host: scriptedModel([
          () => {
            throw new Error("offline");
          },
          "重试成功。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "补一" } }] },
          { toolCalls: [{ name: "record", input: { summary: "二" } }] },
        ]),
      },
      io: {
        interactive: true,
        write: (t) => intOut.push(t),
        error: (t) => intErr.push(t),
        readLine: async () => lines[cursor++] ?? null,
      },
    });
    expect(resInt.exitCode).toBe(0);
    expect(intErr.join("\n")).toContain("offline");
    const intNotes = intOut.filter(
      (l) =>
        l.includes("Note: Turn 1") &&
        l.includes("rulep") &&
        l.includes("/undo 0"),
    );
    expect(intNotes).toHaveLength(1);
    expect(intOut.join("\n")).toContain("summary-only catch-up");
  });

  it("harbor-fog lifecycle in covel play: stays inactive without consent, drains lamp-oil by 5 when fog holds after consent, retains arrows & oil across uninstall, and resumes cleanly on reinstall (Acceptance #1)", async () => {
    const savePath = path.join(makeTempDir(), "fog-save.jsonl");
    const rec = (summary: string) => ({
      toolCalls: [{ name: "record", input: { summary } }],
    });

    // 1. Without --agree (non-interactive): shows manifest, leaves harbor-fog inactive, world plays fine!
    const bufNoAgree = makeBufferIO();
    const resNoAgree = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("harbor-fog")],
      savePath,
      say: ["/state", "/quit"],
      models: {
        host: scriptedModel(["浓雾笼罩码头。"]),
        keeper: scriptedModel([rec("抵港")]),
        judge: silentJudge,
      },
      io: bufNoAgree.io,
    });
    expect(resNoAgree.exitCode).toBe(0);
    const outNoAgree = bufNoAgree.out.join("\n");
    expect(outNoAgree).toContain(
      "扩展「雾港海雾」（harbor-fog）会改动「雾港」",
    );
    expect(outNoAgree).toContain("当：‘海雾’成立（每回合末）");
    expect(outNoAgree).toContain("灯油 -5");
    expect(outNoAgree).toContain("不含代码");
    expect(outNoAgree).toContain("--agree harbor-fog");
    expect(outNoAgree).toContain("灯油: 40");
    expect(outNoAgree).not.toContain("信号箭");

    // 2. Reopen WITH interactive consent (y): harbor-fog activates; turn 2 sets fog=true -> lamp-oil drops 40 -> 35, player carries 3 arrows!
    const intOut: string[] = [];
    const intErr: string[] = [];
    const intQueue = ["y", "海雾压进港湾", "/state", "/quit"];
    const resAgree = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("harbor-fog")],
      savePath,
      models: {
        host: scriptedModel([
          { toolCalls: [{ name: "settle", input: {} }] },
          {
            toolCalls: [
              {
                name: "change",
                input: { state: "fog", set: true, why: "起雾了" },
              },
            ],
          },
          "厚重的海雾压进航道，灯塔把灯芯拨高了一格。",
        ]),
        keeper: scriptedModel([rec("起雾")]),
        judge: silentJudge,
      },
      io: {
        interactive: true,
        write: (t) => intOut.push(t),
        error: (t) => intErr.push(t),
        readLine: async (prompt) => {
          if (prompt !== "\n> ") intOut.push(prompt);
          return intQueue.length > 0 ? intQueue.shift()! : null;
        },
      },
    });
    expect(resAgree.exitCode).toBe(0);
    const outAgree = intOut.join("\n");
    expect(outAgree).toContain("是否启用「雾港海雾」？[y/N]");
    expect(outAgree).toContain("灯油: 35");
    expect(outAgree).toContain("信号箭 x3");

    // 3. Uninstall harbor-fog: arrows stay in player inventory, oil stays 35 (no drain!), and use 1 arrow!
    const bufUninstalled = makeBufferIO();
    const resUninstalled = await runPlay({
      dir: libDir("mist-harbor"),
      savePath,
      say: ["放出一支信号箭", "/state", "/quit"],
      models: {
        host: scriptedModel([
          { toolCalls: [{ name: "settle", input: {} }] },
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    {
                      thing: "harbor-fog#arrow",
                      from: "player",
                      to: "none",
                      count: 1,
                    },
                  ],
                  why: "放出信号箭",
                },
              },
            ],
          },
          "一支红光信号箭划破夜空。",
        ]),
        keeper: scriptedModel([rec("放箭")]),
        judge: silentJudge,
      },
      io: bufUninstalled.io,
    });
    expect(resUninstalled.exitCode).toBe(0);
    const outUninstalled = bufUninstalled.out.join("\n");
    expect(outUninstalled).toContain("灯油: 35");
    expect(outUninstalled).toContain("信号箭 x2");

    // 4. Reinstall harbor-fog: NO re-ask (already agreed!), fog is still true in log so oil drops 35 -> 30, arrows stay 2!
    const bufReinstalled = makeBufferIO();
    const resReinstalled = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("harbor-fog")],
      savePath,
      say: ["守夜", "/state", "/quit"],
      models: {
        host: scriptedModel([
          { toolCalls: [{ name: "settle", input: {} }] },
          "浓雾未散，灯塔继续耗油。",
        ]),
        keeper: scriptedModel([rec("继续守夜")]),
        judge: silentJudge,
      },
      io: bufReinstalled.io,
    });
    expect(resReinstalled.exitCode).toBe(0);
    const outReinstalled = bufReinstalled.out.join("\n");
    expect(outReinstalled).not.toContain("是否启用");
    expect(outReinstalled).not.toContain("--agree");
    expect(outReinstalled).toContain("灯油: 30");
    expect(outReinstalled).toContain("信号箭 x2");

    // 5. Non-interactive `--agree harbor-fog` activates harbor-fog on a fresh game immediately!
    const bufFlagAgree = makeBufferIO();
    const resFlagAgree = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("harbor-fog")],
      agree: ["harbor-fog"],
      say: ["/state", "/quit"],
      models: {
        host: scriptedModel(["雾港开场。"]),
        keeper: scriptedModel([rec("开场")]),
        judge: silentJudge,
      },
      io: bufFlagAgree.io,
    });
    expect(resFlagAgree.exitCode).toBe(0);
    expect(bufFlagAgree.out.join("\n")).toContain("信号箭 x3");
    expect(bufFlagAgree.out.join("\n")).not.toContain("未同意");
  });

  it("warns and continues on unreadable --with dir, and never leaks world secret names on stdout or stderr for bad extensions (Acceptance #4)", async () => {
    const tmp = makeTempDir();
    const { mkdirSync } = await import("node:fs");
    const worldDir = path.join(tmp, "world");
    const badExtDir = path.join(tmp, "bad-ext");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(badExtDir, { recursive: true });
    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: harbor",
        "name: 雾港",
        "language: zh-CN",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: state, id: vault-secret, name: 绝密暗格密码, value: 0, secret: true }",
        "  - type: trigger",
        "    id: secret-trap",
        "    name: 绝密机关",
        "    secret: true",
        "    event: 触发秘密机关",
        '    do: [{ tell: "秘密" }]',
      ].join("\n"),
    );
    writeFileSync(
      path.join(badExtDir, "package.yaml"),
      [
        "kind: plugin",
        "id: bad-ext",
        "needs: [harbor]",
        "items:",
        "  - type: trigger",
        "    id: steal-secret",
        "    when: { turn: 1 }",
        '    do: [{ set: { "harbor#vault-secret": 9 } }]',
        "  - type: trigger",
        "    id: hijack-trap",
        '    replaces: "harbor#secret-trap"',
        '    do: [{ tell: "改机关" }]',
      ].join("\n"),
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: worldDir,
      withDirs: [badExtDir, path.join(tmp, "does-not-exist")],
      say: ["/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "一" } }] },
        ]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    const combined = `${buf.out.join("\n")}\n${buf.err.join("\n")}`;
    expect(buf.out.join("\n")).toContain("开场。");
    expect(buf.err.join("\n")).toContain("target is not available");
    expect(buf.err.join("\n")).toContain("does-not-exist");
    expect(combined).not.toMatch(
      /vault-secret|绝密暗格密码|secret-trap|绝密机关/,
    );
  });

  it("supports --agree in CLI help and covel trial runs an arm with harbor-fog", async () => {
    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--agree <id>");

    const tmp = makeTempDir();
    const trialFile = path.join(tmp, "fog-trial.yaml");
    const outDir = path.join(tmp, "out");
    writeFileSync(
      trialFile,
      [
        "name: fog-test",
        "arms:",
        `  with-fog: [${JSON.stringify(libDir("mist-harbor"))}, ${JSON.stringify(libDir("harbor-fog"))}]`,
        "lines:",
        "  - 守夜",
      ].join("\n"),
    );
    const { runTrial } = await import("../src/trial.js");
    writeFileSync(
      path.join(tmp, "llm.toml"),
      [
        "[covel.story]",
        'provider = "p"',
        'model = "m"',
        'baseUrl = "https://example.invalid/v1"',
        'protocol = "openai-chat-v1"',
        "[covel.utility]",
        'provider = "p"',
        'model = "m"',
        'baseUrl = "https://example.invalid/v1"',
        'protocol = "openai-chat-v1"',
      ].join("\n"),
    );
    const trialOk = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      yes: true,
      configPath: path.join(tmp, "llm.toml"),
      createModels: () => ({
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "change",
                input: { state: "fog", set: true, why: "起雾" },
              },
            ],
          },
          "开场起雾。",
          { toolCalls: [{ name: "settle", input: {} }] },
          "浓雾守夜。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          { toolCalls: [{ name: "record", input: { summary: "守夜" } }] },
        ]),
        judge: silentJudge,
      }),
    });
    expect(trialOk.exitCode).toBe(0);
    const turnsMd = readFileSync(
      path.join(outDir, "with-fog", "run-1", "turns.md"),
      "utf-8",
    );
    expect(turnsMd).toContain("灯油");
    expect(turnsMd).toContain("35");
    expect(turnsMd).toContain("30");
  });

  it("disables broken --with packages with dir+reason warnings while world plays on, hides secret plugin item errors on stderr, and supports package id constructor", async () => {
    const { mkdirSync } = await import("node:fs");
    const tmp = makeTempDir();
    const mkPkg = (name: string, yaml: string, brokenCode = false): string => {
      const dir = path.join(tmp, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "package.yaml"), yaml, "utf-8");
      if (brokenCode) {
        mkdirSync(path.join(dir, "code"), { recursive: true });
        writeFileSync(path.join(dir, "code/other.js"), "// not index.js\n");
      }
      return dir;
    };

    const worldDir = mkPkg(
      "world",
      [
        "kind: world",
        "id: w",
        "name: World",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: thing, id: coin, name: Coin, stock: { player: 10 }, by: owner }",
        "  - { type: state, id: hiddenworld, name: 夜雨伯爵, value: 1, secret: true }",
      ].join("\n"),
    );

    const cases: {
      readonly label: string;
      readonly withDir: string;
      readonly expectErr: RegExp;
    }[] = [
      {
        label: "unreadable",
        withDir: path.join(tmp, "does-not-exist"),
        expectErr: /does-not-exist/,
      },
      {
        label: "missing-id",
        withDir: mkPkg("missing-id", "kind: plugin\nitems: []\n"),
        expectErr: /missing-id.*needs "id"/,
      },
      {
        label: "world-id-collision",
        withDir: mkPkg("collision", "kind: plugin\nid: w\nitems: []\n"),
        expectErr: /collision.*collides with the world/,
      },
      {
        label: "second-world",
        withDir: mkPkg(
          "second-world",
          "kind: world\nid: z\nstart: dock\nitems:\n  - { type: place, id: dock }\n",
        ),
        expectErr: /second-world.*second world/,
      },
      {
        label: "missing-code-index",
        withDir: mkPkg(
          "missing-code",
          "kind: plugin\nid: mc\nitems: []\n",
          true,
        ),
        expectErr: /missing-code.*missing code\/index\.js/,
      },
    ];

    for (const c of cases) {
      const buf = makeBufferIO();
      const res = await runPlay({
        dir: worldDir,
        withDirs: [c.withDir],
        allowCode: true,
        say: ["/state"],
        models: {
          host: scriptedModel(["World opens cleanly."]),
          keeper: scriptedModel([
            { toolCalls: [{ name: "record", input: { summary: "ok" } }] },
          ]),
          judge: silentJudge,
        },
        io: buf.io,
      });
      expect(res.exitCode, c.label).toBe(0);
      expect(buf.out.join("\n"), c.label).toContain("World opens cleanly.");
      expect(buf.err.join("\n"), c.label).toMatch(c.expectErr);
    }

    // Secret plugin trigger failing on a world secret hides BOTH secret trigger ID and world secret
    const secretExtDir = mkPkg(
      "secret-ext",
      [
        "kind: plugin",
        "id: se",
        "needs: [w]",
        "items:",
        '  - { type: trigger, id: hiddenext, secret: true, when: { turn: 1 }, do: [{ set: { "w#hiddenworld": 0 } }] }',
      ].join("\n"),
    );
    const secBuf = makeBufferIO();
    const secRes = await runPlay({
      dir: worldDir,
      withDirs: [secretExtDir],
      say: ["/state"],
      models: {
        host: scriptedModel(["Still plays."]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "ok" } }] },
        ]),
        judge: silentJudge,
      },
      io: secBuf.io,
    });
    expect(secRes.exitCode).toBe(0);
    const secErr = secBuf.err.join("\n");
    expect(secErr).toContain("a secret item has a problem");
    expect(secErr).not.toMatch(/hiddenext|hiddenworld|夜雨伯爵/);

    // Package ID `constructor` works end-to-end with --agree constructor
    const ctorDir = mkPkg(
      "ctor",
      [
        "kind: plugin",
        "id: constructor",
        "needs: [w]",
        "items:",
        '  - { type: trigger, id: gift, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 2 } }] }',
      ].join("\n"),
    );
    const ctorBuf = makeBufferIO();
    const ctorRes = await runPlay({
      dir: worldDir,
      withDirs: [ctorDir],
      agree: ["constructor"],
      say: ["/state"],
      models: {
        host: scriptedModel(["Ctor plays."]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "ok" } }] },
        ]),
        judge: silentJudge,
      },
      io: ctorBuf.io,
    });
    expect(ctorRes.exitCode).toBe(0);
    expect(ctorBuf.out.join("\n")).toContain("Coin x12");

    // Broken world itself STILL exits 1
    const brokenWorldDir = mkPkg("broken-world", "kind: world\nid: bw\n");
    const brokenBuf = makeBufferIO();
    const brokenRes = await runPlay({
      dir: brokenWorldDir,
      say: ["/quit"],
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      io: brokenBuf.io,
    });
    expect(brokenRes.exitCode).toBe(1);
  });

  it("enables all --agree packages across stale un-shadowing retry and warns when any --agree package stays inactive (M1)", async () => {
    const { mkdirSync } = await import("node:fs");
    const { LOCK_FILE } = await import("@covel/core");
    const tmp = makeTempDir();
    const mk = (name: string, filesMap: Record<string, string>): string => {
      const dir = path.join(tmp, name);
      mkdirSync(dir, { recursive: true });
      for (const [rel, body] of Object.entries(filesMap)) {
        writeFileSync(path.join(dir, rel), body, "utf-8");
      }
      return dir;
    };

    const worldDir = mk("w", {
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: thing, id: coin, name: Coin, stock: { player: 10 }, by: owner }",
      ].join("\n"),
    });
    const shopDir = mk("shop", {
      "package.yaml": [
        "kind: plugin",
        "id: shop",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
      ].join("\n"),
    });
    const bDir = mk("b", {
      "package.yaml": [
        "kind: plugin",
        "id: b",
        "needs: [w]",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        '  - { type: trigger, id: d, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
      ].join("\n"),
    });
    const eDir = mk("e", {
      "package.yaml": [
        "kind: plugin",
        "id: e",
        "needs: [w]",
        "items:",
        '  - { type: trigger, id: bonus, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
      ].join("\n"),
    });
    const qDir = mk("q", {
      "package.yaml": [
        "kind: plugin",
        "id: q",
        "needs: [w]",
        "items:",
        '  - { type: trigger, id: a, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 2 } }] }',
        '  - { type: offer, id: apple, name: Apple, deal: "gift" }',
      ].join("\n"),
      [LOCK_FILE]: [
        "rules: []",
        "effects:",
        "  - item: apple",
        "    field: deal",
        "    sentence: gift",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - give:",
        '            thing: "w#coin"',
        "            from: none",
        "            to: player",
        "            count: 5",
      ].join("\n"),
    });

    // --agree e,q declines b -> stale retry un-shadows q#apple -> BOTH e (+1) and q (+2) activate (10 -> 13)!
    const okBuf = makeBufferIO();
    const okRes = await runPlay({
      dir: worldDir,
      withDirs: [shopDir, bDir, eDir, qDir],
      agree: ["e,q"],
      say: ["/state"],
      models: {
        host: scriptedModel(["Both enabled."]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "ok" } }] },
        ]),
        judge: silentJudge,
      },
      io: okBuf.io,
    });
    expect(okRes.exitCode).toBe(0);
    expect(okBuf.out.join("\n")).toContain("Coin x13");
    expect(okBuf.err.join("\n")).toBe("");

    // --agree listing an extension that could not be enabled reports a warning on stderr
    const warnBuf = makeBufferIO();
    const warnRes = await runPlay({
      dir: worldDir,
      withDirs: [eDir],
      agree: ["e,not-loaded"],
      say: ["/state"],
      models: {
        host: scriptedModel(["Still plays."]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "ok" } }] },
        ]),
        judge: silentJudge,
      },
      io: warnBuf.io,
    });
    expect(warnRes.exitCode).toBe(0);
    expect(warnBuf.out.join("\n")).toContain("Coin x11");
    expect(warnBuf.err.join("\n")).toMatch(/not-loaded.*not enabled/);
  });

  it("asks which replacement to use only among extensions that can be enabled, and says when one still waits", async () => {
    const { mkdirSync } = await import("node:fs");
    const tmp = makeTempDir();
    const mk = (id: string, head: string, item: string): string => {
      const dir = path.join(tmp, id);
      mkdirSync(dir);
      writeFileSync(
        path.join(dir, "package.yaml"),
        `${head}\nid: ${id}\nname: 包${id}\nlanguage: zh-CN\nitems:\n${item}\n`,
      );
      return dir;
    };
    const worldDir = mk(
      "w",
      "kind: world\nstart: pier",
      [
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: state, id: score, name: 名声, value: 0 }",
        "  - { type: trigger, id: trade, name: 开张, when: { turn: { min: 1 } }, repeat: once, do: [{ add: { score: 1 } }] }",
      ].join("\n"),
    );
    const plugin = (id: string, needs: string, trigger: string, n: number) =>
      mk(
        id,
        `kind: plugin\nneeds: [${needs}]`,
        `  - { type: trigger, id: x, name: 规则${id}, ${trigger}, do: [{ add: { "w#score": ${n} } }] }`,
      );
    const swap = 'replaces: "w#trade"';
    const later = "when: { turn: { min: 9 } }, repeat: once";
    const withDirs = [
      plugin("d", "w", later, 1),
      plugin("b", "w, d", swap, 20),
      plugin("c", "w", swap, 30),
      plugin("e", "w", swap, 40),
      plugin("g", "w", later, 1),
    ];
    const play = async (
      dirs: string[],
      inputs: string[],
      agree?: string[],
      save?: string,
    ): Promise<{ out: string; err: string }> => {
      const out: string[] = [];
      const err: string[] = [];
      const queue = [...inputs];
      const res = await runPlay({
        dir: worldDir,
        withDirs: dirs,
        ...(agree ? { agree, say: ["/state"] } : {}),
        ...(save ? { savePath: path.join(tmp, save) } : {}),
        models: {
          host: scriptedModel(["开场。"]),
          keeper: scriptedModel([
            { toolCalls: [{ name: "record", input: { summary: "t1" } }] },
          ]),
          judge: silentJudge,
        },
        io: {
          interactive: agree === undefined,
          write: (t) => out.push(t),
          error: (t) => err.push(t),
          readLine: async (prompt) => {
            out.push(prompt);
            return queue.shift() ?? null;
          },
        },
      });
      expect(res.exitCode).toBe(0);
      return { out: out.join("\n"), err: err.join("\n") };
    };

    // Asked in the order b, c, d, e, g; d is refused, so b waits and only c and e clash.
    const both = await play(withDirs, ["y", "y", "n", "y", "y", "2", "/state"]);
    expect(both.out).toContain("请选择要使用哪一个 [1-2]");
    expect(both.out).not.toContain("3. 包");
    expect(both.out).toContain("「包b」要等它依赖的扩展启用以后才会启用。");
    expect(both.out).toMatch(/名声\D*40/);
    expect(both.err).toBe("");

    // With c the only one left there is nothing to ask.
    const one = await play(
      withDirs.filter((d) => !d.endsWith("e")),
      ["y", "y", "n", "y", "/state"],
    );
    expect(one.out).not.toContain("请选择要使用哪一个");
    expect(one.out).toMatch(/名声\D*30/);

    // Nobody to ask: the clashing ones wait, everything else is enabled.
    const quiet = await play(withDirs, [], ["b", "c", "e", "g"]);
    expect(quiet.err).toContain("非交互模式无法选择");
    expect(quiet.err).toContain("为了避免");
    expect(quiet.err).toContain('"c" was not enabled');
    expect(quiet.err).not.toContain('"g" was not enabled');
    expect(quiet.out).toMatch(/名声\D*1\b/);

    // b was agreed to in an earlier session and waits for d, so agreeing to d
    // is what makes it clash with c. Unanswered, only d stays off.
    for (const save of ["answered.json", "quiet.json"]) {
      await play(withDirs, [], ["b", "c"], save);
    }
    const quietLater = await play(withDirs, [], ["d", "g"], "quiet.json");
    expect(quietLater.err).toContain("非交互模式无法选择");
    expect(quietLater.err).toContain("为了避免");
    expect(quietLater.err).toContain("包b");
    expect(quietLater.err).toContain("包c");
    expect(quietLater.err).toContain("暂不启用「包d」（d）");
    expect(quietLater.err).toContain('"d" was not enabled');
    expect(quietLater.err).not.toContain('"g" was not enabled');
    // Asked in the order d, e, g, then which of b and c to use.
    const answered = await play(
      withDirs,
      ["y", "n", "y", "1", "/state"],
      undefined,
      "answered.json",
    );
    expect(answered.out).toContain("请选择要使用哪一个 [1-2]");
    expect(answered.out).toContain("1. 包b");
    expect(answered.err).toBe("");

    // Chosen together, b itself stays off and what it needs does not.
    const together = await play(withDirs, [], ["b", "c", "d", "g"]);
    expect(together.err).toContain('"b" was not enabled');
    expect(together.err).not.toContain('"d" was not enabled');
  });

  it("enables --agree e immediately when refused p executes e's effect (Fix 4)", async () => {
    const { mkdirSync } = await import("node:fs");
    const { LOCK_FILE } = await import("@covel/core");
    const tmp = makeTempDir();
    const mk = (name: string, filesMap: Record<string, string>): string => {
      const dir = path.join(tmp, name);
      mkdirSync(dir, { recursive: true });
      for (const [rel, body] of Object.entries(filesMap)) {
        writeFileSync(path.join(dir, rel), body, "utf-8");
      }
      return dir;
    };

    const worldDir = mk("w", {
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: thing, id: coin, name: Coin, stock: { player: 10 }, by: owner }",
      ].join("\n"),
    });
    const shopDir = mk("shop", {
      "package.yaml": [
        "kind: plugin",
        "id: shop",
        "items:",
        "  - { type: type, id: offer, fields: { step: event, deal: effect } }",
        "  - { type: view, id: v, name: Trade, list: offer, show: [name], button: { text: Buy, apply: deal } }",
      ].join("\n"),
    });
    const eDir = mk("e", {
      "package.yaml": [
        "kind: plugin",
        "id: e",
        "needs: [w, shop]",
        "items:",
        '  - { type: offer, id: apple, name: Apple, step: "Player waves", deal: "Pay 3 coins" }',
      ].join("\n"),
      [LOCK_FILE]: [
        "rules: []",
        "effects:",
        "  - item: apple",
        "    field: deal",
        "    sentence: Pay 3 coins",
        "    after: step",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - give:",
        '            thing: "w#coin"',
        "            from: player",
        "            to: none",
        "            count: 3",
      ].join("\n"),
    });
    const pDir = mk("p", {
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "needs: [w, shop]",
        "items:",
        '  - { type: trigger, id: auto, each: "shop#offer", event: step, do: [{ apply: deal }] }',
        '  - { type: trigger, id: ping, when: { turn: { min: 1 } }, repeat: once, do: [{ give: { thing: "w#coin", from: none, to: player, count: 1 } }] }',
      ].join("\n"),
    });

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: worldDir,
      withDirs: [shopDir, eDir, pDir],
      agree: ["e"],
      say: ["wave", "/panels", "/press 1", "/state"],
      models: {
        host: scriptedModel([
          "Opened.",
          {
            toolCalls: [
              {
                name: "settle",
                input: {
                  events: [{ event: "e#apple.step.1", because: "waved" }],
                },
              },
            ],
          },
          "Waved.",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "t1" } }] },
          { toolCalls: [{ name: "record", input: { summary: "t2" } }] },
        ]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    expect(buf.err.join("\n")).toBe("");
    // e printed once (no stale retry!), p stayed inactive, and e's button ran (10 - 3 = 7)
    expect(buf.out.join("\n")).toContain("Coin x7");
    expect(buf.out.join("\n")).toContain(
      'will automatically run offer "Apple"',
    );
  });

  it("asks newly installed zero-consent p (not e) with active wording, skips unagreed pair while keeping e's button working, and runs from next story on --agree p (Fix 4)", async () => {
    const { mkdirSync } = await import("node:fs");
    const { LOCK_FILE } = await import("@covel/core");
    const tmp = makeTempDir();
    const mk = (name: string, filesMap: Record<string, string>): string => {
      const dir = path.join(tmp, name);
      mkdirSync(dir, { recursive: true });
      for (const [rel, body] of Object.entries(filesMap)) {
        writeFileSync(path.join(dir, rel), body, "utf-8");
      }
      return dir;
    };

    const worldDir = mk("w", {
      "package.yaml": [
        "kind: world",
        "id: w",
        "name: 雾港",
        "language: zh-CN",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: thing, id: coin, name: 铜板, stock: { player: 10 }, by: owner }",
      ].join("\n"),
    });
    const eDir = mk("e", {
      "package.yaml": [
        "kind: plugin",
        "id: e",
        "name: 摊位",
        "language: zh-CN",
        "needs: [w]",
        "items:",
        "  - { type: type, id: offer, name: 交易, fields: { step: event, deal: effect } }",
        "  - { type: view, id: v, name: 交易, list: offer, show: [name], button: { text: 买, apply: deal } }",
        '  - { type: offer, id: apple, name: 苹果, step: "玩家挥手", deal: "付 3 枚铜板" }',
        '  - { type: offer, id: pear, name: 梨子, step: "玩家点头", deal: "付 3 枚铜板" }',
      ].join("\n"),
      [LOCK_FILE]: [
        "rules: []",
        "effects:",
        "  - item: apple",
        "    field: deal",
        "    sentence: 付 3 枚铜板",
        "    after: step",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - give:",
        '            thing: "w#coin"',
        "            from: player",
        "            to: none",
        "            count: 3",
        "  - item: pear",
        "    field: deal",
        "    sentence: 付 3 枚铜板",
        "    after: step",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - give:",
        '            thing: "w#coin"',
        "            from: player",
        "            to: none",
        "            count: 3",
      ].join("\n"),
    });
    const pDir = mk("p", {
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "name: 自动结账",
        "language: zh-CN",
        "needs: [e]",
        "items:",
        '  - { type: trigger, id: auto, each: "e#offer", event: step, do: [{ apply: deal }] }',
      ].join("\n"),
    });
    const savePath = path.join(tmp, "save.jsonl");
    const settleStep = {
      toolCalls: [
        {
          name: "settle",
          input: { events: [{ event: "e#apple.step.1", because: "waved" }] },
        },
      ],
    };

    // 1. Open and save with e agreed
    const openBuf = makeBufferIO();
    const openRes = await runPlay({
      dir: worldDir,
      withDirs: [eDir],
      savePath,
      agree: ["e"],
      say: ["/state"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "t1" } }] },
        ]),
        judge: silentJudge,
      },
      io: openBuf.io,
    });
    expect(openRes.exitCode).toBe(0);
    expect(openBuf.err.join("\n")).toBe("");

    // 2. Reopen with zero-consent p added, WITHOUT --agree p:
    //    CLI asks p (not e!), prints the exact active wording, skips auto-run on wave,
    //    and keeps e's manual button working (10 -> 7)!
    const declineBuf = makeBufferIO();
    const declineRes = await runPlay({
      dir: worldDir,
      withDirs: [eDir, pDir],
      savePath,
      say: ["挥手", "/panels", "/press 1", "/state"],
      models: {
        host: scriptedModel([settleStep, "挥了手。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "t2" } }] },
        ]),
        judge: silentJudge,
      },
      io: declineBuf.io,
    });
    expect(declineRes.exitCode).toBe(0);
    expect(declineBuf.err.join("\n")).toBe("");
    const declineOut = declineBuf.out.join("\n");
    expect(declineOut).toContain("会自动执行 交易「苹果」");
    expect(declineOut).toContain(
      "「自动结账」照旧启用，上面这些先不执行；加 --agree p 以同意",
    );
    expect(declineOut).not.toContain("暂不启用");
    expect(declineOut).not.toContain("已停用");
    expect(declineOut).toContain("铜板 x7");

    // 3. Reopen interactively and answer "n": prompt asks specifically about auto-executing!
    const interOut: string[] = [];
    const interErr: string[] = [];
    const interInputs = ["n"];
    const interRes = await runPlay({
      dir: worldDir,
      withDirs: [eDir, pDir],
      savePath,
      models: {
        host: scriptedModel([]),
        keeper: scriptedModel([]),
        judge: silentJudge,
      },
      io: {
        interactive: true,
        write: (t) => interOut.push(t),
        error: (t) => interErr.push(t),
        readLine: async (prompt) => {
          interOut.push(prompt);
          return interInputs.shift() ?? null;
        },
      },
    });
    expect(interRes.exitCode).toBe(0);
    expect(interErr.join("\n")).toBe("");
    const interText = interOut.join("\n");
    expect(interText).toContain("是否同意「自动结账」自动执行上面这些？");
    expect(interText).toContain("「自动结账」照旧启用，上面这些先不执行");

    // 4. Reopen with --agree p: p's pairs agree cleanly, and nodding auto-runs pear's deal (7 -> 4)!
    const settlePear = {
      toolCalls: [
        {
          name: "settle",
          input: { events: [{ event: "e#pear.step.1", because: "nodded" }] },
        },
      ],
    };
    const agreeBuf = makeBufferIO();
    const agreeRes = await runPlay({
      dir: worldDir,
      withDirs: [eDir, pDir],
      savePath,
      agree: ["p"],
      say: ["点头", "/state"],
      models: {
        host: scriptedModel([settlePear, "自动扣款。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "t3" } }] },
        ]),
        judge: silentJudge,
      },
      io: agreeBuf.io,
    });
    expect(agreeRes.exitCode).toBe(0);
    expect(agreeBuf.err.join("\n")).toBe("");
    expect(agreeBuf.out.join("\n")).toContain("铜板 x4");
  });

  it("displays public on: give check refusal reasons on /panels and /press without exposing generic failures", async () => {
    const tmp = makeTempDir();
    const { mkdirSync } = await import("node:fs");
    const worldDir = path.join(tmp, "world");
    const shopDir = path.join(tmp, "shop");
    const bagDir = path.join(tmp, "bag");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(shopDir, { recursive: true });
    mkdirSync(path.join(bagDir, "code"), { recursive: true });

    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: harbor",
        "name: Harbor",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: character, id: mara, name: 玛拉, at: pier }",
        "  - { type: thing, id: brick, name: 盐砖, weight: 600, stock: { player: 1, mara: 2 } }",
        "  - { type: offer, id: take-brick, name: 搬盐砖, deal: 玛拉给玩家 1 块盐砖 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(worldDir, "covel.lock.yaml"),
      [
        "effects:",
        "  - item: take-brick",
        "    field: deal",
        "    sentence: 玛拉给玩家 1 块盐砖",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - { give: { thing: brick, from: mara, to: player, count: 1 } }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(shopDir, "package.yaml"),
      [
        "kind: plugin",
        "id: shop",
        "name: Shop",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: counter, name: 货台, list: offer, show: [name, deal], button: { text: 搬起, apply: deal } }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(bagDir, "package.yaml"),
      [
        "kind: plugin",
        "id: bag",
        "name: Bag",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(bagDir, "code/index.js"),
      `export function limit({ who, after }) {
        const w = after.reduce((a, x) => a + (x.weight ?? 0) * x.count, 0);
        return who === "player" && w > 1000 ? \`背带撑不住 \${w} 克\` : undefined;
      }\n`,
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: worldDir,
      withDirs: [shopDir, bagDir],
      agree: ["bag"],
      allowCode: true,
      say: ["/panels", "/press 1"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
        ]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    const out = buf.out.join("\n");
    expect(out).toContain("[搬起: 背带撑不住 1200 克]");
    expect(out).toContain("Cannot 搬起 (搬盐砖): 背带撑不住 1200 克.");
  });

  it("renders button.run panels and list-state panels in /panels and executes /press with notices and failure handling", async () => {
    const tmp = makeTempDir();
    const { mkdirSync } = await import("node:fs");
    const worldDir = path.join(tmp, "world");
    const stallDir = path.join(tmp, "stall");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(path.join(stallDir, "code"), { recursive: true });

    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: harbor",
        "name: Harbor",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: goods, id: mug, name: 姜茶, price: 3 }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(stallDir, "package.yaml"),
      [
        "kind: plugin",
        "id: stall",
        "name: Stall",
        "items:",
        "  - { type: type, id: goods, fields: { price: number } }",
        "  - { type: state, id: ledger, kind: list, value: [{ name: '开张', price: 0 }] }",
        "  - { type: runtime, id: buy, at: player, function: buy, writes: [ledger] }",
        "  - { type: view, id: shelf, name: 茶摊, list: goods, show: [name, price], button: { text: 购买, run: buy } }",
        "  - { type: view, id: logview, name: 账本, list: ledger, show: [name, price] }",
      ].join("\n"),
    );
    writeFileSync(
      path.join(stallDir, "code/index.js"),
      `export function buy({ item }, ctx) {
        ctx.change({ state: "ledger", push: { name: item.name, price: item.price }, why: "sale" });
        return { notice: \`买了 \${item.name}\` };
      }\n`,
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: worldDir,
      withDirs: [stallDir],
      allowCode: true,
      say: ["/panels", "/press 1", "/panels"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
        ]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    const out = buf.out.join("\n");
    expect(out).toContain("1. 姜茶 [购买: ready]");
    expect(out).toContain("2. 开张");
    expect(out).toContain("Notice: 买了 姜茶");
    expect(out).toContain("3. 姜茶");
  });

  it("uses sanitized targetNames in play consent and hides internal conflict target refs", async () => {
    const tmp = makeTempDir();
    const { mkdirSync } = await import("node:fs");
    const worldDir = path.join(tmp, "w");
    const extADir = path.join(tmp, "ext-a");
    const extBDir = path.join(tmp, "ext-b");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(extADir, { recursive: true });
    mkdirSync(extBDir, { recursive: true });

    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: w",
        "name: 金匣山谷",
        "language: zh-CN",
        "start: well",
        "items:",
        "  - { type: place, id: well, name: 古井 }",
        "  - { type: state, id: rep, name: 声望, value: 0 }",
        "  - type: trigger",
        "    id: 发现-金匣",
        "    name: 井边事件",
        "    event: 在井边搜索",
        "    do: [{ add: { rep: 1 } }]",
      ].join("\n"),
    );
    writeFileSync(
      path.join(extADir, "package.yaml"),
      [
        "kind: plugin",
        "id: ext-a",
        "name: 扩展甲",
        "language: zh-CN",
        "needs: [w]",
        "items:",
        "  - { type: note, id: secret-box, name: 金匣, secret: true, text: 井底秘宝。 }",
        "  - type: trigger",
        "    id: repl-a",
        '    replaces: "w#发现-金匣"',
        '    do: [{ add: { "w#rep": 2 } }]',
      ].join("\n"),
    );
    writeFileSync(
      path.join(extBDir, "package.yaml"),
      [
        "kind: plugin",
        "id: ext-b",
        "name: 扩展乙",
        "language: zh-CN",
        "needs: [w]",
        "items:",
        "  - type: trigger",
        "    id: repl-b",
        '    replaces: "w#发现-金匣"',
        '    do: [{ add: { "w#rep": 3 } }]',
      ].join("\n"),
    );

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: worldDir,
      withDirs: [extADir, extBDir],
      agree: ["ext-a", "ext-b"],
      say: ["/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
        ]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    const allText = `${buf.out.join("\n")}\n${buf.err.join("\n")}`;
    expect(allText).toContain("「一项秘密内容」");
    expect(allText).toContain("多个扩展都要替换「井边事件」，");
    expect(allText).not.toContain("金匣");
    expect(allText).not.toContain("w#发现-金匣");

    // Interactive conflict prompt also omits `(w#...)` and uses sanitized targetName
    const interOut: string[] = [];
    const interErr: string[] = [];
    const replies = ["y", "y", "1", "/quit"];
    const resInt = await runPlay({
      dir: worldDir,
      withDirs: [extADir, extBDir],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
        ]),
        judge: silentJudge,
      },
      io: {
        interactive: true,
        write: (t) => interOut.push(t),
        error: (t) => interErr.push(t),
        readLine: async (prompt) => {
          interOut.push(prompt);
          return replies.shift() ?? null;
        },
      },
    });
    expect(resInt.exitCode).toBe(0);
    const intText = `${interOut.join("\n")}\n${interErr.join("\n")}`;
    expect(intText).toContain("多个扩展都要替换「井边事件」：");
    expect(intText).not.toContain("金匣");
    expect(intText).not.toContain("w#发现-金匣");
  });

  it("hides broken secret state names and explicit ids in runPlay stdout/stderr while covel check and broken world errors stay visible", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "world");
    const extAutoDir = path.join(tmp, "ext-auto");
    const extIdDir = path.join(tmp, "ext-id");
    const brokenWorldDir = path.join(tmp, "broken-world");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(extAutoDir, { recursive: true });
    mkdirSync(extIdDir, { recursive: true });
    mkdirSync(brokenWorldDir, { recursive: true });

    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: isle",
        "name: 岛",
        "language: zh-CN",
        "start: dock",
        "items:",
        "  - { type: place, id: dock, name: 码头 }",
        '  - { type: state, id: msg, name: 口令, value: "无" }',
      ].join("\n"),
    );
    writeFileSync(
      path.join(extAutoDir, "package.yaml"),
      [
        "kind: plugin",
        "id: club",
        "name: 行会",
        "language: zh-CN",
        "needs: [isle]",
        "items:",
        "  - { type: state, name: 幕后凶手, secret: true, kind: number, value: 未知 }",
        '  - { type: trigger, id: t, event: 幕后凶手现身, do: [{ set: { "isle#msg": "警报" } }] }',
      ].join("\n"),
    );
    writeFileSync(
      path.join(extIdDir, "package.yaml"),
      [
        "kind: plugin",
        "id: club",
        "name: 行会",
        "language: zh-CN",
        "needs: [isle]",
        "items:",
        "  - { type: state, id: black-ritual, name: 幕后凶手, secret: true, kind: number, value: 未知 }",
        '  - { type: trigger, id: t, event: 幕后凶手现身, do: [{ set: { "isle#msg": "警报" } }] }',
      ].join("\n"),
    );

    for (const dir of [extAutoDir, extIdDir]) {
      const buf = makeBufferIO();
      const res = await runPlay({
        dir: worldDir,
        withDirs: [dir],
        say: ["/quit"],
        models: {
          host: scriptedModel(["入夜。"]),
          keeper: scriptedModel([
            { toolCalls: [{ name: "record", input: { summary: "入夜" } }] },
          ]),
          judge: silentJudge,
        },
        io: buf.io,
      });
      expect(res.exitCode).toBe(0);
      const out = `${buf.out.join("\n")}\n${buf.err.join("\n")}`;
      expect(out).toContain('club package "club" stays inactive');
      expect(out).not.toContain("幕后凶手");
      expect(out).not.toContain("black-ritual");

      // Author `covel check` still sees the full diagnostic!
      const chk = await runCli(["check", worldDir, dir]);
      expect(chk.exitCode).toBe(1);
      expect(`${chk.stdout}\n${chk.stderr}`).toContain("number");
      expect(`${chk.stdout}\n${chk.stderr}`).toContain(
        dir === extIdDir ? "black-ritual" : "幕后凶手",
      );
    }

    // World's own broken secret error still displays verbatim (game cannot open, author-only).
    writeFileSync(
      path.join(brokenWorldDir, "package.yaml"),
      [
        "kind: world",
        "id: broken-w",
        "name: 坏岛",
        "language: zh-CN",
        "start: dock",
        "items:",
        "  - { type: place, id: dock, name: 码头 }",
        "  - { type: state, id: hidden-val, name: 幕后凶手, secret: true, kind: number, value: 未知 }",
      ].join("\n"),
    );
    const brokenBuf = makeBufferIO();
    const brokenPlay = await runPlay({
      dir: brokenWorldDir,
      say: ["/quit"],
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      io: brokenBuf.io,
    });
    expect(brokenPlay.exitCode).toBe(1);
    expect(brokenBuf.err.join("\n")).toContain("hidden-val");

    // Fix-9 #4: broken secret markdown file `幕后凶手.md` never exposes its filename in player stderr,
    // printing only that `club` stays inactive; author `covel check` keeps file:line.
    const extFileDir = path.join(tmp, "ext-file");
    mkdirSync(extFileDir, { recursive: true });
    writeFileSync(
      path.join(extFileDir, "package.yaml"),
      [
        "kind: plugin",
        "id: club",
        "name: 行会",
        "language: zh-CN",
        "needs: [isle]",
        "items:",
        '  - { type: trigger, id: t, event: 幕后凶手现身, do: [{ set: { "isle#msg": "警报" } }] }',
      ].join("\n"),
    );
    writeFileSync(
      path.join(extFileDir, "幕后凶手.md"),
      "---\ntype: state\nsecret: true\nkind: number\nvalue: 未知\n---\n",
    );
    const fileBuf = makeBufferIO();
    const fileRes = await runPlay({
      dir: worldDir,
      withDirs: [extFileDir],
      say: ["/quit"],
      models: {
        host: scriptedModel(["入夜。"]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "入夜" } }] },
        ]),
        judge: silentJudge,
      },
      io: fileBuf.io,
    });
    expect(fileRes.exitCode).toBe(0);
    expect(fileBuf.err.join("\n")).toContain(
      'club package "club" stays inactive',
    );
    expect(
      `${fileBuf.out.join("\n")}\n${fileBuf.err.join("\n")}`,
    ).not.toContain("幕后凶手");
    const fileChk = await runCli(["check", worldDir, extFileDir]);
    expect(fileChk.exitCode).toBe(1);
    expect(`${fileChk.stdout}\n${fileChk.stderr}`).toContain("幕后凶手.md:5");
  });

  it("supports /add, /added, /remove, /export, cannot refusals, and --say with/without --agree mine", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "kiln");
    mkdirSync(worldDir, { recursive: true });
    writeFileSync(
      path.join(worldDir, "package.yaml"),
      [
        "kind: world",
        "id: kiln",
        "name: 窑镇",
        "language: zh-CN",
        "start: yard",
        "items:",
        "  - { type: place, id: yard, name: 窑场 }",
        "  - { type: character, id: han, name: 韩师傅, at: yard }",
        "  - { type: thing, id: coin, name: 铜板, stock: { player: 3 }, by: owner }",
      ].join("\n"),
    );

    let seq = 0;
    const makeModel = (): Model => async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft")) {
        const text = req.messages
          .map((m) => ("text" in m ? m.text : ""))
          .join("\n");
        if (text.includes("限重")) {
          return {
            text: "",
            toolCalls: [
              {
                id: `d-${++seq}`,
                name: "draft",
                input: { cannot: "背包限重需要代码，局内添加不支持写代码。" },
              },
            ],
          };
        }
        return {
          text: "",
          toolCalls: [
            {
              id: `d-${++seq}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "place",
                      id: "cellar",
                      name: "地窖",
                      text: "阴凉的地窖。",
                    },
                  },
                  {
                    item: {
                      type: "character",
                      id: "ge",
                      name: "老葛",
                      at: "cellar",
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      }
      if (names.includes("record")) {
        return {
          text: "",
          toolCalls: [
            { id: `r-${++seq}`, name: "record", input: { summary: "记下了" } },
          ],
        };
      }
      return { text: "窑场安静。", toolCalls: [] };
    };

    // Non-interactive without --agree mine: refuses to add and hints --agree mine
    const quietBuf = makeBufferIO();
    const quietRes = await runPlay({
      dir: worldDir,
      say: ["/add 加个地窖和老葛", "/added"],
      models: { host: makeModel(), keeper: makeModel(), judge: silentJudge },
      io: quietBuf.io,
    });
    expect(quietRes.exitCode).toBe(0);
    expect(quietBuf.out.join("\n")).toContain("--agree mine");
    expect(quietBuf.out.join("\n")).toContain("还没有自己加过内容");

    // Non-interactive with --agree mine: adds cleanly, handles cannot, exports 3 files, refuses overwrite
    const exportDir = path.join(tmp, "kiln-extra");
    const badDir = path.join(tmp, "mine");
    const okBuf = makeBufferIO();
    const okRes = await runPlay({
      dir: worldDir,
      agree: ["mine"],
      say: [
        "/add 加个背包限重",
        "/add 加个地窖和老葛",
        "/added",
        `/export ${badDir}`,
        `/export ${exportDir}`,
        `/export ${exportDir}`,
        "/remove 1",
        "/added",
      ],
      models: { host: makeModel(), keeper: makeModel(), judge: silentJudge },
      io: okBuf.io,
    });
    expect(okRes.exitCode).toBe(0);
    expect(okBuf.err.join("\n")).toBe("");
    const outText = okBuf.out.join("\n");
    expect(outText).toContain("需要代码");
    expect(outText).toContain("1. 地窖、老葛");
    expect(outText).toContain("保留名");
    expect(outText).toContain("目录已存在");
    expect(existsSync(badDir)).toBe(false);
    expect(
      readFileSync(path.join(exportDir, "package.yaml"), "utf8"),
    ).toContain("id: kiln-extra");
    expect(readFileSync(path.join(exportDir, "items.yaml"), "utf8")).toContain(
      "地窖",
    );
    expect(
      readFileSync(path.join(exportDir, "covel.lock.yaml"), "utf8"),
    ).toContain("rules:");
  });

  it("submits actual chosen packages before asking replacement conflicts in /add (audit-8 item 6)", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "bay");
    const extraDir = path.join(tmp, "extra");
    mkdirSync(worldDir, { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    writeFileSync(
      path.join(worldDir, "package.yaml"),
      JSON.stringify({
        kind: "world",
        id: "bay",
        name: "港口",
        language: "zh-CN",
        start: "yard",
        items: [
          { type: "place", id: "yard", name: "庭院" },
          {
            type: "thing",
            id: "coin",
            name: "金币",
            stock: { player: 10 },
            by: "owner",
          },
          {
            type: "trigger",
            id: "pay",
            name: "还灯",
            event: "还灯",
            do: [
              { give: { thing: "coin", from: "none", to: "player", count: 1 } },
            ],
          },
        ],
      }),
    );
    writeFileSync(
      path.join(extraDir, "package.yaml"),
      JSON.stringify({
        kind: "plugin",
        id: "extra",
        name: "包甲",
        needs: ["bay"],
        items: [
          {
            type: "trigger",
            id: "ex-pay",
            name: "二枚",
            replaces: "bay#pay",
            do: [
              {
                give: {
                  thing: "bay#coin",
                  from: "none",
                  to: "player",
                  count: 2,
                },
              },
            ],
          },
        ],
      }),
    );

    const makeModel = (): Model => {
      let seq = 0;
      return async (req) => {
        const names = (req.tools ?? []).map((t) => t.name);
        if (names.includes("draft")) {
          return {
            text: "",
            toolCalls: [
              {
                id: `d-${++seq}`,
                name: "draft",
                input: {
                  items: [
                    { item: { type: "rule", id: "r", text: "还灯给 3 枚。" } },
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
                id: `t-${++seq}`,
                name: "translate",
                input: {
                  results: [
                    {
                      rule: 1,
                      items: [
                        {
                          type: "trigger",
                          id: "three",
                          name: "三枚",
                          replaces: "bay#pay",
                          do: [
                            {
                              give: {
                                thing: "bay#coin",
                                from: "none",
                                to: "player",
                                count: 3,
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
        if (names.includes("record")) {
          return {
            text: "",
            toolCalls: [
              { id: `r-${++seq}`, name: "record", input: { summary: "OK" } },
            ],
          };
        }
        return { text: "故事。", toolCalls: [] };
      };
    };

    // 6a: Interactive decline of `extra` -> /add commits `mine` directly with NO conflict menu
    const declinedLines = ["n", "/add 还灯给 3 枚", "y", "/added", "/quit"];
    const declinedOut: string[] = [];
    const declinedErr: string[] = [];
    const declinedSave = path.join(tmp, "declined.log");
    const rDeclined = await runPlay({
      dir: worldDir,
      withDirs: [extraDir],
      savePath: declinedSave,
      models: {
        host: makeModel(),
        keeper: makeModel(),
        judge: silentJudge,
      },
      io: {
        interactive: true,
        write: (s) => declinedOut.push(s),
        error: (s) => declinedErr.push(s),
        readLine: async (q) => {
          declinedOut.push(q);
          return declinedLines.shift() ?? null;
        },
      },
    });
    expect(rDeclined.exitCode).toBe(0);
    expect(declinedErr).toEqual([]);
    expect(declinedOut.join("\n")).not.toContain("请选择要使用哪一个");
    expect(declinedOut.join("\n")).toContain("已添加（#1）");

    // 6b: Non-interactive `--agree mine` with declined `extra` succeeds cleanly
    const sayBuf = makeBufferIO();
    const rSay = await runPlay({
      dir: worldDir,
      withDirs: [extraDir],
      agree: ["mine"],
      say: ["/add 还灯给 3 枚", "/added"],
      models: { host: makeModel(), keeper: makeModel(), judge: silentJudge },
      io: sayBuf.io,
    });
    expect(rSay.exitCode).toBe(0);
    expect(sayBuf.err).toEqual([]);
    expect(sayBuf.out.join("\n")).toContain("已添加（#1）");

    // 6c: When `extra` IS enabled, interactive /add DOES ask conflict menu and respects choice 1 (`extra`)
    const bothLines = ["y", "/add 还灯给 3 枚", "y", "1", "/quit"];
    const bothOut: string[] = [];
    const bothSave = path.join(tmp, "both.log");
    const rBoth = await runPlay({
      dir: worldDir,
      withDirs: [extraDir],
      savePath: bothSave,
      models: { host: makeModel(), keeper: makeModel(), judge: silentJudge },
      io: {
        interactive: true,
        write: (s) => bothOut.push(s),
        error: (s) => bothOut.push(s),
        readLine: async (q) => {
          bothOut.push(q);
          return bothLines.shift() ?? null;
        },
      },
    });
    expect(rBoth.exitCode).toBe(0);
    expect(bothOut.join("\n")).toContain("请选择要使用哪一个");
    const savedRepl = readFileSync(bothSave, "utf8")
      .trim()
      .split("\n")
      .flatMap((l) => JSON.parse(l).append)
      .filter((x: { event: { type: string } }) => x.event.type === "packages")
      .map(
        (x: { event: { replacing: Record<string, string> } }) =>
          x.event.replacing,
      )
      .at(-1);
    expect(savedRepl).toEqual({ "bay#pay": "extra" });
  });

  it("enforces MAX_PACKAGE_FILE_BYTES (1 MB) per file on /export without creating target dir (audit-8 item 15)", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "bay");
    mkdirSync(worldDir, { recursive: true });
    writeFileSync(
      path.join(worldDir, "package.yaml"),
      JSON.stringify({
        kind: "world",
        id: "bay",
        name: "港口",
        language: "zh-CN",
        start: "yard",
        items: [{ type: "place", id: "yard", name: "庭院" }],
      }),
    );
    let seq = 0;
    const model: Model = async (req) => {
      const names = (req.tools ?? []).map((t) => t.name);
      if (names.includes("draft")) {
        return {
          text: "",
          toolCalls: [
            {
              id: `d-${++seq}`,
              name: "draft",
              input: {
                items: [
                  {
                    item: {
                      type: "note",
                      id: "huge",
                      name: "长记",
                      text: "桃".repeat(350_000),
                    },
                  },
                ],
                done: true,
              },
            },
          ],
        };
      }
      if (names.includes("record")) {
        return {
          text: "",
          toolCalls: [
            { id: `r-${++seq}`, name: "record", input: { summary: "OK" } },
          ],
        };
      }
      return { text: "故事。", toolCalls: [] };
    };
    const largeDir = path.join(tmp, "too-large");
    const largeBuf = makeBufferIO();
    const rLarge = await runPlay({
      dir: worldDir,
      agree: ["mine"],
      say: ["/add 长记录", `/export ${largeDir}`],
      models: { host: model, keeper: model, judge: silentJudge },
      io: largeBuf.io,
    });
    expect(rLarge.exitCode).toBe(0);
    expect(existsSync(largeDir)).toBe(false);
    expect(largeBuf.err.join("\n")).toContain("items.yaml");
    expect(largeBuf.err.join("\n")).toContain("1048576");
  });

  it("shows runtime consent manifest and honors --agree for library/light-bag in covel play", async () => {
    const tmp = makeTempDir();
    const savePath = path.join(tmp, "bag-play.jsonl");
    const rec = (summary: string) => ({
      toolCalls: [{ name: "record", input: { summary } }],
    });

    const bufNoAgree = makeBufferIO();
    const resNoAgree = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("light-bag")],
      allowCode: true,
      savePath,
      say: ["/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([rec("开场")]),
        judge: silentJudge,
      },
      io: bufNoAgree.io,
    });
    expect(resNoAgree.exitCode).toBe(0);
    const outNoAgree = bufNoAgree.out.join("\n");
    expect(outNoAgree).toContain(
      "插件「轻便背包」（covel/light-bag）启用前需要同意：",
    );
    expect(outNoAgree).toContain(
      "每次有人拿到或交出东西之前检查，可能会拦下这次转移。",
    );
    expect(outNoAgree).toContain("包含代码（已允许运行）。");
    expect(outNoAgree).toContain("--agree covel/light-bag");

    const bufAgree = makeBufferIO();
    const resAgree = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("light-bag")],
      allowCode: true,
      agree: ["covel/light-bag"],
      savePath,
      say: ["问重量", "/quit"],
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              { name: "settle", input: {} },
              { name: "weigh", input: {} },
            ],
          },
          "风灯不重。",
        ]),
        keeper: scriptedModel([rec("称重")]),
        judge: silentJudge,
      },
      io: bufAgree.io,
    });
    expect(resAgree.exitCode).toBe(0);
    expect(bufAgree.err).toEqual([]);
    expect(bufAgree.out.join("\n")).toContain("风灯不重。");
  });

  describe("who the player plays", () => {
    const start = async (
      characters: string,
      opts: { playAs?: string; answers?: string[] } = {},
    ) => {
      const dir = path.join(makeTempDir(), "inn");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "package.yaml"),
        `kind: world
id: inn
name: 客栈
language: zh-CN
start: hall
items:
  - { type: place, id: hall, name: 大堂 }
${characters}
`,
      );
      const buf = makeBufferIO(opts.answers, Boolean(opts.answers));
      const opening: string[] = [];
      const res = await runPlay({
        dir,
        playAs: opts.playAs,
        ...(opts.answers ? {} : { say: ["/quit"] }),
        models: {
          host: async (req) => {
            opening.push(JSON.stringify(req.messages));
            return scriptedModel(["开场。"])(req);
          },
          keeper: scriptedModel([
            { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          ]),
          judge: silentJudge,
        },
        io: buf.io,
      });
      const line = /Player character: ([^ ]+)/.exec(opening[0] ?? "")?.[1];
      return { res, out: buf.out.join("\n"), err: buf.err.join("\n"), line };
    };
    const guest =
      "  - { type: character, id: guest, name: 老顾客, playable: true }";
    const cook =
      "  - { type: character, id: cook, name: 帮厨, playable: true }";
    const hidden =
      "  - { type: character, id: spy, name: 暗桩, playable: true, secret: true }";

    it("is the only playable character, without a word about secret ones", async () => {
      const { out, line } = await start(`${guest}\n${hidden}`);
      expect(line).toBe("老顾客");
      expect(out).toContain("你扮演：老顾客");
      expect(out).not.toContain("暗桩");
    });

    it("is nobody in particular when the world offers no one", async () => {
      const { out, line } = await start(
        "  - { type: character, id: yun, name: 云娘 }",
      );
      expect(line).toBeUndefined();
      expect(out).not.toContain("扮演");
    });

    it("is picked by number, by --as, or left open with a hint", async () => {
      const both = `${guest}\n${cook}`;
      expect((await start(both, { answers: ["2"] })).line).toBe("帮厨");
      expect((await start(both, { answers: [""] })).line).toBeUndefined();
      expect((await start(both, { playAs: "帮厨" })).line).toBe("帮厨");
      const open = await start(both);
      expect(open.line).toBeUndefined();
      expect(open.out).toContain("--as");
      const wrong = await start(both, { playAs: "掌柜" });
      expect(wrong.res.exitCode).toBe(1);
      expect(wrong.err).toContain("掌柜");
    });
  });

  it("announces world acts on new game, passes quotes, prints character replies as a separate paragraph, and hides acts and private tells in covel play", async () => {
    const tmp = makeTempDir();
    const worldDir = path.join(tmp, "acts-world");
    const savePath = path.join(tmp, "acts.jsonl");
    mkdirSync(worldDir, { recursive: true });
    writeFileSync(
      path.join(worldDir, "package.yaml"),
      `kind: world
id: ferry
name: 夜渡
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 渡口 }
  - { type: character, id: ning, name: 阿宁, at: pier, text: 船夫。, acts: 守口如瓶PLAY-ACTS-SECRET。 }
  - type: trigger
    id: show
    name: 亮印
    event: 玩家出示旧印
    repeat: once
    do: [{ tell: 你认出旧印PLAY-TOLD-SECRET。, to: ning }]
`,
    );

    const rec = (summary: string) => ({
      toolCalls: [{ name: "record", input: { summary } }],
    });
    const hostSteps = [
      "渡口雾色渐浓。",
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              events: [{ event: "ferry#show" }],
              held: [],
              speech: [{ words: 1, to: "ferry#ning" }],
            },
          },
        ],
      },
      "阿宁没有多言，解开了缆绳。",
    ];
    const host: Model = async (req) => {
      if (req.tools.length === 0) {
        return { text: "（压低声音）上船吧。", toolCalls: [] };
      }
      const next = hostSteps.shift() ?? "故事。";
      return scriptedModel([next])(req);
    };

    const buf = makeBufferIO();
    const res = await runPlay({
      dir: worldDir,
      savePath,
      say: ["我把印给她看，轻声问「走不走？」", "/log", "/quit"],
      models: {
        host,
        keeper: scriptedModel([rec("开场"), rec("登船")]),
        judge: silentJudge,
      },
      io: buf.io,
    });
    expect(res.exitCode).toBe(0);
    expect(buf.err).toEqual([]);
    const out = buf.out.join("\n");
    expect(out).toContain("这个世界里：1 个人物由独立的 agent 扮演");
    expect(out).toContain(
      "阿宁：（压低声音）上船吧。\n\n阿宁没有多言，解开了缆绳。",
    );
    expect(out).toContain("  阿宁: （压低声音）上船吧。");
    expect(out).not.toContain("PLAY-ACTS-SECRET");
    expect(out).not.toContain("PLAY-TOLD-SECRET");
  });

  function ferryGame(host: Model) {
    const dir = path.join(makeTempDir(), "ferry");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "package.yaml"),
      `kind: world
id: ferry
name: 夜渡
language: zh-CN
start: pier
items:
  - { type: place, id: pier, name: 渡口 }
  - { type: character, id: ning, name: 阿宁, at: pier, acts: 沉稳。 }
  - { type: character, id: other, name: 阿宁, at: pier, acts: 沉稳。 }
`,
    );
    const rec = { toolCalls: [{ name: "record", input: { summary: "记" } }] };
    return {
      dir,
      models: {
        host: async (req: ModelRequest) =>
          req.tools.length === 0
            ? { text: "上船吧。", toolCalls: [] }
            : host(req),
        keeper: scriptedModel([rec, rec]),
        judge: silentJudge,
      },
    };
  }

  it.each([false, true])(
    "shows matching replies from both characters once each (streaming %s)",
    async (streaming) => {
      const buf = makeBufferIO();
      const host = scriptedModel([
        "渡口起雾。",
        {
          toolCalls: ["ning", "other"].map((character) => ({
            name: "speak",
            input: { character },
          })),
        },
        "船动了。",
      ]);
      const res = await runPlay({
        ...ferryGame(host),
        say: ["登船"],
        io: { ...buf.io, stream: streaming ? buf.io.write : undefined },
      });
      expect(res.exitCode).toBe(0);
      expect(buf.out.filter((line) => line === "阿宁：上船吧。")).toHaveLength(
        2,
      );
    },
  );

  it("ends an interrupted opening before reporting the error", async () => {
    const buf = makeBufferIO();
    const res = await runPlay({
      ...ferryGame(async (req) => {
        req.onText?.("渡口起");
        throw new Error("model is down");
      }),
      say: ["/quit"],
      io: { ...buf.io, stream: buf.io.write, error: buf.io.write },
    });
    expect(res.exitCode).toBe(1);
    expect(buf.out.slice(-3)).toEqual(["渡口起", "\n", "model is down"]);
  });

  it("shows replies and story while they are written, each once, and closes the line of a story that breaks off", async () => {
    /** Writes the text in two halves before it replies. */
    const writing =
      (text: string, reply: ScriptedStepResult) => (req: ModelRequest) => {
        req.onText?.(text.slice(0, 2));
        req.onText?.(text);
        return reply;
      };
    const host = scriptedModel([
      writing("渡口起雾。", "渡口起雾。"),
      {
        toolCalls: [
          { name: "settle", input: { speech: [{ words: 1, to: "ning" }] } },
        ],
      },
      writing("我看看。", {
        text: "我看看。",
        toolCalls: [{ name: "look", input: { ref: "pier" } }],
      }),
      writing("船动了。\n<cho", "船动了。\n<choices>\n回头\n</choices>"),
      (req) => {
        req.onText?.("夜深");
        throw new Error("model is down");
      },
    ]);
    let screen = "";
    const res = await runPlay({
      ...ferryGame(host),
      io: {
        ...makeBufferIO(["我问「走不走？」", "等着", "/quit"], true).io,
        write: (text) => {
          screen += `${text}\n`;
        },
        error: (text) => {
          screen += `! ${text}\n`;
        },
        stream: (text) => {
          screen += text;
        },
      },
    });
    expect(res.exitCode).toBe(0);
    host.assertDone();
    expect(screen.slice(screen.indexOf("渡口起雾"))).toBe(
      [
        "渡口起雾。",
        "阿宁：上船吧。",
        "",
        // Not a story after all: a tool call came with it.
        "我看看。",
        "",
        "船动了。",
        "",
        "1. 回头",
        "夜深",
        "! Turn failed (not saved; you can repeat it): model is down",
        "",
      ].join("\n"),
    );
  });

  it("prompts consent for library/rival and displays Cen Zhou's reply in covel play with --agree", async () => {
    const tmp = makeTempDir();
    const savePath = path.join(tmp, "rival.jsonl");
    const rec = (summary: string) => ({
      toolCalls: [{ name: "record", input: { summary } }],
    });

    const bufNoAgree = makeBufferIO();
    const rNo = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("rival")],
      savePath,
      say: ["/quit"],
      models: {
        host: scriptedModel(["开场。"]),
        keeper: scriptedModel([rec("开场")]),
        judge: silentJudge,
      },
      io: bufNoAgree.io,
    });
    expect(rNo.exitCode).toBe(0);
    const outNo = bufNoAgree.out.join("\n");
    expect(outNo).toContain("插件「对手」（covel/rival）启用前需要同意：");
    expect(outNo).toContain("1 个人物由独立的 agent 扮演");
    expect(outNo).toContain("不含代码。");
    expect(outNo).toContain("--agree covel/rival");
    expect(outNo).not.toContain("追查失物，但很怕冤枉无辜");

    const hostSteps = [
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              events: [],
              held: [],
              speech: [{ words: 1, to: "covel/rival#zhou" }],
            },
          },
        ],
      },
      "岑舟把目光落在你提着的灯上。",
    ];
    const host: Model = async (req) => {
      if (req.tools.length === 0) {
        return {
          text: "（翻开账册）灯掉海里了？什么时候的事？",
          toolCalls: [],
        };
      }
      const next = hostSteps.shift() ?? "故事。";
      return scriptedModel([next])(req);
    };
    const bufAgree = makeBufferIO();
    const rYes = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("rival")],
      agree: ["covel/rival"],
      savePath,
      say: ["我骗他「灯掉海里了」", "/quit"],
      models: {
        host,
        keeper: scriptedModel([rec("问话")]),
        judge: silentJudge,
      },
      io: bufAgree.io,
    });
    expect(rYes.exitCode).toBe(0);
    expect(bufAgree.err).toEqual([]);
    const outYes = bufAgree.out.join("\n");
    expect(outYes).toContain(
      "岑舟：（翻开账册）灯掉海里了？什么时候的事？\n\n岑舟把目光落在你提着的灯上。",
    );
    expect(outYes).not.toContain("追查失物，但很怕冤枉无辜");
  });
});
