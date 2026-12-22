import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StaleGameError, type LogEntry } from "@covel/core";
import { scriptedModel } from "@covel/core/testing";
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

describe("jsonlStore", () => {
  it("appends one line per batch, never reuses revisions across truncate, and recovers from a torn last line", async () => {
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

    const rev2 = await store.append("g", rev1, [e2]);
    expect(rev2).toBe("2");

    const rev3 = await store.truncate("g", rev2, 1);
    expect(rev3).toBe("3"); // monotonically increasing, never reused
    expect(await store.read("g")).toEqual({ revision: "3", entries: [e1] });

    // Simulate crash leaving a torn last line at EOF.
    appendFileSync(
      file,
      '{"append":[{"seq":2,"turn":2,"event":{"type":"set',
      "utf-8",
    );
    const afterCrash = await store.read("g");
    expect(afterCrash).toEqual({ revision: "3", entries: [e1] });

    // Next append cuts off the torn tail cleanly and increments revision.
    const rev4 = await store.append("g", afterCrash.revision, [e3]);
    expect(rev4).toBe("4");
    expect(await store.read("g")).toEqual({ revision: "4", entries: [e1, e3] });

    const lines = readFileSync(file, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[2]!)).toEqual({ truncate: 1 });
  });
});

describe("covel play", () => {
  it("runs with --say and --save, shows story/choices/changes, and resumes from the save file", async () => {
    const savePath = path.join(makeTempDir(), "harbor.jsonl");

    const host1 = scriptedModel([
      "驳船靠岸，雾气漫过石阶。\n<choices>\n1. 去灯塔找玛拉\n2. 在码头问林澄\n</choices>",
      "你替玛拉把灯芯拨高了一格，油槽肉眼可见地低了下去。\n<choices>\n1. 继续守夜\n</choices>",
    ]);
    const keeper1 = scriptedModel([
      {
        toolCalls: [{ name: "record", input: { summary: "抵港" } }],
      },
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

    // Resume from savePath: no opening call, continues at turn 2, supports /state, /log, /undo, /quit.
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

  it("refuses code/ packages without --allow-code when non-interactive, asks when interactive, and runs with --allow-code", async () => {
    // 1. Non-interactive (--say) without --allow-code -> refuses with plain warning.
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

    // 2. Interactive user declines prompt -> aborts before opening game.
    const declinedBuf = makeBufferIO(["n"], true);
    const declined = await runPlay({
      dir: libDir("mist-harbor"),
      withDirs: [libDir("dice")],
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      io: declinedBuf.io,
    });
    expect(declined.exitCode).toBe(1);
    expect(declinedBuf.out.join("\n")).toMatch(/Run this code\?/);

    // 3. --allow-code permits loading covel/dice cleanly.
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
