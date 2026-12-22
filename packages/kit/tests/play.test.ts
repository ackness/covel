import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StaleGameError, type LogEntry } from "@covel/core";
import { scriptedModel } from "@covel/core/testing";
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
      models: { host: host1, keeper: keeper1 },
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
      "id: w\nname: W\nstart: intro\n",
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
            return "你走进了灯塔。";
          },
          "你走进了灯塔。",
        ]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          { toolCalls: [{ name: "record", input: { summary: "进灯塔" } }] },
        ]),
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
});
