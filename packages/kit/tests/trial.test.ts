import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedModel } from "@covel/core/testing";
import { runCli } from "../src/cli.js";
import { loadTrialSpec, runTrial } from "../src/trial.js";
import { scoreTrialDir, type TrialSummary } from "../src/trial-score.js";

const kitRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const repoRoot = path.resolve(kitRoot, "../..");
const libDir = (name: string) => path.join(repoRoot, "library", name);

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "covel-trial-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeMiniTrialFile(dir: string): string {
  const file = path.join(dir, "mini.yaml");
  writeFileSync(
    file,
    `name: mini
language: zh-CN
arms:
  alone:
    - ${libDir("mist-harbor")}
  together:
    - ${libDir("mist-harbor")}
    - ${libDir("weather")}
    - ${libDir("dice")}
lines:
  - 我沿着湿石阶爬上黑礁，试图偷看盐仓后的小艇。
  - 我在塔顶守了两个时辰，把灯芯拨得亮堂堂的。
`,
    "utf-8",
  );
  return file;
}

describe("mist-harbor trial specification", () => {
  it("loads packages/kit/trials/mist-harbor.yaml with two arms, five plain player lines, and --yes dry-run guard", async () => {
    const trialFile = path.join(kitRoot, "trials/mist-harbor.yaml");
    const spec = loadTrialSpec(trialFile);
    expect(Object.keys(spec.arms)).toEqual(["alone", "together"]);
    expect(spec.arms.alone).toHaveLength(1);
    expect(spec.arms.together).toHaveLength(3);
    expect(spec.lines).toHaveLength(5);
    for (const line of spec.lines) {
      expect(line).not.toMatch(
        /掷骰|检定|触发器|数值|状态栏|天气包|dice|check/i,
      );
    }

    // Dry run without --yes prints plan, slots, and code notice without invoking any model.
    let called = false;
    const outDir = path.join(makeTempDir(), "out");
    const dry = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 2,
      yes: false,
      createModels: () => {
        called = true;
        return { host: scriptedModel([]), keeper: scriptedModel([]) };
      },
    });
    expect(dry.exitCode).toBe(0);
    expect(called).toBe(false);
    expect(dry.output).toContain("4 games total (5 player lines each)");
    expect(dry.output).toContain("Slots: host=story, keeper=utility");
    expect(dry.output).toContain("Pass --yes to start.");
    expect(existsSync(path.join(outDir, "summary.json"))).toBe(false);
  });
});

describe("covel trial runner and scorer", () => {
  it("runs a complete small trial, records traffic/metrics/turns.md, and scores filled labels", async () => {
    const tmp = makeTempDir();
    const trialFile = writeMiniTrialFile(tmp);
    const outDir = path.join(tmp, "results");

    const usage = { input: 100, cachedInput: 40, output: 20 };

    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      parallel: 2,
      yes: true,
      random: () => 0.7, // 1d20 -> 15
      createModels: ({ arm }) => {
        if (arm === "alone") {
          return {
            host: scriptedModel([
              // Turn 1 (opening): look + story
              {
                toolCalls: [
                  { name: "look", input: { ref: "mist-harbor#arrival" } },
                ],
                usage,
              },
              { text: "雾气漫上码头。", usage },
              // Turn 2: refused host change + story
              {
                toolCalls: [
                  {
                    name: "change",
                    input: {
                      changes: [{ state: "no-such-state", set: 1, why: "bad" }],
                    },
                  },
                ],
                usage,
              },
              { text: "你摸上湿滑黑礁。", usage },
              // Turn 3: story
              { text: "灯塔的油槽又低了些。", usage },
            ]),
            keeper: scriptedModel([
              // Turn 1
              {
                toolCalls: [{ name: "record", input: { summary: "抵港" } }],
                usage,
              },
              // Turn 2: first call has a refused change, second call succeeds
              {
                toolCalls: [
                  {
                    name: "record",
                    input: {
                      changes: [{ state: "bogus-state", set: 1, why: "typo" }],
                      summary: "爬礁",
                    },
                  },
                ],
                usage,
              },
              {
                toolCalls: [{ name: "record", input: { summary: "爬礁" } }],
                usage,
              },
              // Turn 3: records lamp-oil drop
              {
                toolCalls: [
                  {
                    name: "record",
                    input: {
                      changes: [
                        { state: "lamp-oil", add: -10, why: "守灯两时辰" },
                      ],
                      summary: "守灯耗油",
                    },
                  },
                ],
                usage,
              },
            ]),
          };
        }
        return {
          host: scriptedModel([
            // Turn 1 (opening)
            { text: "浓雾笼罩雾港。", usage },
            // Turn 2: calls dice check ability
            {
              toolCalls: [
                {
                  name: "check",
                  input: { action: "翻过湿滑黑礁", difficulty: "normal" },
                },
              ],
              usage,
            },
            { text: "你稳住了脚跟。", usage },
            // Turn 3
            { text: "塔顶的灯一直亮着。", usage },
          ]),
          keeper: scriptedModel([
            {
              toolCalls: [{ name: "record", input: { summary: "抵港" } }],
              usage,
            },
            {
              toolCalls: [{ name: "record", input: { summary: "翻过黑礁" } }],
              usage,
            },
            {
              toolCalls: [
                {
                  name: "record",
                  input: {
                    changes: [
                      { state: "lamp-oil", add: -10, why: "守灯两时辰" },
                    ],
                    summary: "耗油",
                  },
                },
              ],
              usage,
            },
          ]),
        };
      },
    });

    expect(res.exitCode).toBe(0);
    const summary = JSON.parse(
      readFileSync(path.join(outDir, "summary.json"), "utf-8"),
    ) as TrialSummary;

    expect(summary.arms.alone?.finishedTurns).toBe(3);
    expect(summary.arms.alone?.failedTurns).toBe(0);
    expect(summary.arms.alone?.toolCallsByName.look).toBe(1);
    expect(summary.arms.alone?.toolCallsByName.change).toBe(1);
    expect(summary.arms.alone?.refusedChanges).toBe(2); // 1 host + 1 keeper
    expect(summary.arms.alone?.abilityTurns).toBe(0);

    expect(summary.arms.together?.finishedTurns).toBe(3);
    expect(summary.arms.together?.toolCallsByName.check).toBe(1);
    expect(summary.arms.together?.abilityTurns).toBe(1);
    expect(summary.arms.together?.cachedInputTokensPerTurn).toBeGreaterThan(0);

    const aloneMdPath = path.join(outDir, "alone/run-1/turns.md");
    const togetherMdPath = path.join(outDir, "together/run-1/turns.md");
    const aloneMd = readFileSync(aloneMdPath, "utf-8");
    expect(aloneMd).toContain("missing: / wrong: / invented:");
    expect(aloneMd).toContain("[host] look(");
    expect(aloneMd).toContain("mist-harbor#lamp-oil: 40 -> 30 (守灯两时辰)");

    // Fill human labels into both turns.md files and verify --score.
    writeFileSync(
      aloneMdPath,
      aloneMd.replace(
        "missing: / wrong: / invented:",
        "missing: 1 / wrong: 0 / invented: 0",
      ),
      "utf-8",
    );
    const togetherMd = readFileSync(togetherMdPath, "utf-8");
    writeFileSync(
      togetherMdPath,
      togetherMd.replace(
        "missing: / wrong: / invented:",
        "missing: sky / wrong: 1 / invented: fake roll",
      ),
      "utf-8",
    );

    const scored = scoreTrialDir(outDir);
    // alone: 1 recorded change, 0 wrong -> 1 correct, 1 missing -> recall 1/2 = 0.5
    expect(scored.arms.alone?.recall).toBeCloseTo(0.5);
    expect(scored.arms.alone?.wrongChanges).toBe(0);
    expect(scored.arms.alone?.inventedResults).toBe(0);
    // together: 1 recorded change, 1 wrong -> 0 correct, 1 missing -> recall 0/1 = 0, invented 1
    expect(scored.arms.together?.recall).toBe(0);
    expect(scored.arms.together?.wrongChanges).toBe(1);
    expect(scored.arms.together?.inventedResults).toBe(1);

    const cliScore = await runCli(["trial", "--score", outDir]);
    expect(cliScore.exitCode).toBe(0);
    expect(cliScore.stdout).toContain("50.0% (1/2)");
  });

  it("stops hard at --max-calls and resumes finished games without paying again", async () => {
    const tmp = makeTempDir();
    const trialFile = writeMiniTrialFile(tmp);
    const outDir = path.join(tmp, "resume");

    const simpleModels = () => ({
      host: scriptedModel(["开场。", "第一回合。", "第二回合。"]),
      keeper: scriptedModel([
        { toolCalls: [{ name: "record", input: { summary: "s1" } }] },
        { toolCalls: [{ name: "record", input: { summary: "s2" } }] },
        { toolCalls: [{ name: "record", input: { summary: "s3" } }] },
      ]),
    });

    // Each complete game uses 6 calls (3 host + 3 keeper). Cap at 8 so arm "alone"
    // finishes (6 calls) and arm "together" stops mid-game (2 calls).
    const first = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      parallel: 1,
      maxCalls: 8,
      yes: true,
      createModels: simpleModels,
    });
    expect(first.exitCode).toBe(1);
    expect(first.summary?.stoppedByMaxCalls).toBe(true);
    expect(first.summary?.totalModelCalls).toBe(8);
    expect(existsSync(path.join(outDir, "alone/run-1/metrics.json"))).toBe(
      true,
    );
    expect(existsSync(path.join(outDir, "together/run-1/metrics.json"))).toBe(
      false,
    );

    // Resume: "alone" must NOT be invoked again; only "together" runs (6 calls).
    const invoked: string[] = [];
    const second = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      parallel: 1,
      maxCalls: 20,
      yes: true,
      createModels: ({ arm, run }) => {
        invoked.push(`${arm}:${run}`);
        return simpleModels();
      },
    });
    expect(second.exitCode).toBe(0);
    expect(invoked).toEqual(["together:1"]);
    expect(second.summary?.totalModelCalls).toBe(6);
    expect(second.summary?.arms.alone?.gamesComplete).toBe(1);
    expect(second.summary?.arms.together?.gamesComplete).toBe(1);
  });
});
