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
import { modelFromGateway, type TextGateway } from "../src/model.js";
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

function writeMiniTrialFile(dir: string, extraLine?: string): string {
  const file = path.join(dir, "mini.yaml");
  const lines = [
    "我沿着湿石阶爬上黑礁，试图偷看盐仓后的小艇。",
    "我在塔顶守了两个时辰，把灯芯拨得亮堂堂的。",
    ...(extraLine ? [extraLine] : []),
  ];
  writeFileSync(
    file,
    `name: mini
language: zh-CN
arms:
  alone:
    - ${path.relative(dir, libDir("mist-harbor"))}
  together:
    - ${path.relative(dir, libDir("mist-harbor"))}
    - ${path.relative(dir, libDir("weather"))}
    - ${path.relative(dir, libDir("dice"))}
lines:
${lines.map((l) => `  - ${l}`).join("\n")}
`,
    "utf-8",
  );
  return file;
}

function writeTestToml(dir: string): string {
  const toml = path.join(dir, "llm.toml");
  writeFileSync(
    toml,
    `
[covel.story]
provider = "deepseek"
model = "deepseek-flash"
baseUrl = "https://api.deepseek.com"
protocol = "openai-chat-v1"

[covel.utility]
provider = "dashscope"
model = "qwen3.8-flash"
baseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1"
protocol = "openai-chat-v1"
`,
    "utf-8",
  );
  return toml;
}

describe("mist-harbor trial specification & dry run", () => {
  it("loads mist-harbor.yaml, validates packages & slots on dry run, and reports provider/model", async () => {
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

    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    const outDir = path.join(tmp, "out");

    // Dry run without --yes checks packages & slots and prints provider/model without calling models.
    const dry = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 2,
      yes: false,
    });
    expect(dry.exitCode).toBe(0);
    expect(dry.output).toContain("4 games total (5 player lines each)");
    expect(dry.output).toContain(
      "Slots: host=story (deepseek/deepseek-flash), keeper=utility (dashscope/qwen3.8-flash)",
    );
    expect(dry.output).toContain("Pass --yes to start.");
    expect(existsSync(path.join(outDir, "setup.json"))).toBe(false);

    // Dry run catches unknown slot without calling any model.
    const badSlot = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "no-such-slot",
      configPath: toml,
      outDir,
      yes: false,
    });
    expect(badSlot.exitCode).toBe(1);
    expect(badSlot.output).toContain('Unknown model slot "no-such-slot"');

    // Dry run catches broken packages (code: "unchecked").
    const badTrial = path.join(tmp, "bad.yaml");
    const brokenPkg = path.join(kitRoot, "tests/broken/04-missing-start");
    writeFileSync(
      badTrial,
      `arms:\n  broken:\n    - ${path.relative(tmp, brokenPkg)}\nlines:\n  - hello\n`,
      "utf-8",
    );
    const badPkgRun = await runTrial({
      file: badTrial,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      yes: false,
    });
    expect(badPkgRun.exitCode).toBe(1);
    expect(badPkgRun.output).toContain("package.yaml:2 start");
  });
});

describe("covel trial runner, persistence, retries and scoring", () => {
  it("renders states table, full ability output, Also recorded, and scores only labelled turns", async () => {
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
      slotTargets: {
        host: { provider: "deepseek", model: "deepseek-flash" },
        keeper: { provider: "dashscope", model: "qwen3.8-flash" },
      },
      createModels: ({ arm }) => {
        if (arm === "alone") {
          return {
            host: scriptedModel([
              {
                toolCalls: [
                  { name: "look", input: { ref: "mist-harbor#arrival" } },
                ],
                usage,
              },
              { text: "雾气漫上码头。", usage },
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
              { text: "你摸上湿滑黑礁，遇见老船工。", usage },
              { text: "灯塔的油槽又低了些。", usage },
            ]),
            keeper: scriptedModel([
              {
                toolCalls: [{ name: "record", input: { summary: "抵港" } }],
                usage,
              },
              {
                toolCalls: [
                  {
                    name: "record",
                    input: {
                      changes: [{ state: "bogus-state", set: 1, why: "typo" }],
                      characters: [
                        { name: "老船工", text: "守在旧栈桥边的摆渡人。" },
                      ],
                      summary: "爬礁遇老船工",
                    },
                  },
                ],
                usage,
              },
              {
                toolCalls: [
                  { name: "record", input: { summary: "爬礁遇老船工" } },
                ],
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
            { text: "浓雾笼罩雾港。", usage },
            {
              toolCalls: [
                {
                  name: "check",
                  input: {
                    action: "翻过湿滑黑礁并躲开岸边巡夜人的视线",
                    difficulty: "normal",
                  },
                },
              ],
              usage,
            },
            { text: "你稳住了脚跟。", usage },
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
    expect(summary.host).toEqual({
      slot: "story",
      provider: "deepseek",
      model: "deepseek-flash",
    });
    expect(summary.keeper).toEqual({
      slot: "utility",
      provider: "dashscope",
      model: "qwen3.8-flash",
    });
    expect(summary.arms.alone?.refusedChanges).toBe(2);
    expect(summary.arms.together?.abilityTurns).toBe(1);

    const aloneMdPath = path.join(outDir, "alone/run-1/turns.md");
    const togetherMdPath = path.join(outDir, "together/run-1/turns.md");
    const aloneMd = readFileSync(aloneMdPath, "utf-8");
    const togetherMd = readFileSync(togetherMdPath, "utf-8");

    // Top States table + Also recorded (created character + keeper summary) + 3-line labels.
    expect(aloneMd).toContain("## States");
    expect(aloneMd).toContain("| mist-harbor#lamp-oil | 灯油 | 40 | 0..100 |");
    expect(aloneMd).toContain("### Also recorded");
    expect(aloneMd).toContain("- created character [keeper]:");
    expect(aloneMd).toContain("- keeper summary: 守灯耗油");
    expect(aloneMd).toContain("missing:\nwrong:\ninvented:");

    // Ability output appears in full in turns.md, while look output may be clipped.
    expect(togetherMd).toContain('"outcome":"success"');
    expect(togetherMd).toContain('"roll":15');

    // Label ONLY Turn 2 of alone (which has 1 created character recorded) and leave Turn 3
    // (which has 1 lamp-oil change) UNLABELLED -> recall must NOT include Turn 3's change!
    const labelTurn = (
      md: string,
      turn: number,
      m: string,
      w: string,
      inv: string,
    ): string => {
      const re = new RegExp(
        `(## Turn ${turn}\\n[\\s\\S]*?\\n)missing:\\nwrong:\\ninvented:`,
      );
      return md.replace(re, `$1missing: ${m}\nwrong: ${w}\ninvented: ${inv}`);
    };

    // Turn 2 of alone: 1 recorded (created character), missing=1 (uses '/' in name!), wrong=0, invented=0.
    // Turn 3 of alone stays unlabelled!
    writeFileSync(
      aloneMdPath,
      labelTurn(aloneMd, 2, "covel/weather#sky", "0", "-"),
      "utf-8",
    );
    // Turn 3 of together: 1 recorded (lamp-oil), missing=2 separated by ';', wrong=1, invented=1.
    writeFileSync(
      togetherMdPath,
      labelTurn(
        togetherMd,
        3,
        "covel/weather#sky; mist-harbor#trust",
        "1",
        "fake roll",
      ),
      "utf-8",
    );

    const scored = scoreTrialDir(outDir);
    // alone: only Turn 2 is labelled -> recorded=1 (NOT 2!), correct=1, missing=1 -> recall 1/2 = 0.5
    expect(scored.arms.alone?.labeledTurns).toBe(1);
    expect(scored.arms.alone?.recordedChanges).toBe(1);
    expect(scored.arms.alone?.recall).toBeCloseTo(0.5);
    expect(scored.arms.alone?.wrongRate).toBe(0);
    // together: only Turn 3 is labelled -> recorded=1, wrong=1 (100%), correct=0, missing=2 -> recall 0/2 = 0
    expect(scored.arms.together?.labeledTurns).toBe(1);
    expect(scored.arms.together?.wrongRate).toBe(1);
    expect(scored.arms.together?.recall).toBe(0);
    expect(scored.arms.together?.inventedResults).toBe(1);

    const cliScore = await runCli(["trial", "--score", outDir]);
    expect(cliScore.exitCode).toBe(0);
    expect(cliScore.stdout).toContain("50.0% (1/2)");
    expect(cliScore.stdout).toContain("100.0% (1/1)");

    // Half-filled turn -> error naming file and turn.
    writeFileSync(
      aloneMdPath,
      aloneMd.replace(
        "missing:\nwrong:\ninvented:",
        "missing: 0\nwrong:\ninvented:",
      ),
      "utf-8",
    );
    expect(() => scoreTrialDir(outDir)).toThrow(
      /alone\/run-1\/turns\.md \(turn 1\)/,
    );

    // wrong > recorded -> refused naming file and turn.
    writeFileSync(aloneMdPath, labelTurn(aloneMd, 1, "0", "2", "0"), "utf-8");
    expect(() => scoreTrialDir(outDir)).toThrow(
      /alone\/run-1\/turns\.md \(turn 1\).*wrong \(2\) exceeds recorded \(0\)/,
    );
  });

  it("persists calls.log across resumes, refuses setup mismatch, and counts forced-tool retries against the cap", async () => {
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

    // Run 1: cap at 8. Game 1 ("alone") finishes in 6 calls; Game 2 stops after 2 calls (total 8 in calls.log).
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
    expect(first.summary?.totalModelCalls).toBe(8);
    expect(
      readFileSync(path.join(outDir, "calls.log"), "utf-8").trim().split("\n"),
    ).toHaveLength(8);

    // Dry run on the same directory reports calls already used.
    const dryResume = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      maxCalls: 12,
      yes: false,
      createModels: simpleModels,
    });
    expect(dryResume.exitCode).toBe(0);
    expect(dryResume.output).toContain("Max model calls: 12 (8 already used)");

    // Mismatched setup (different slot or different trial file) is refused.
    const wrongSlot = await runTrial({
      file: trialFile,
      hostSlot: "other-slot",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      maxCalls: 20,
      yes: true,
      createModels: simpleModels,
    });
    expect(wrongSlot.exitCode).toBe(1);
    expect(wrongSlot.output).toMatch(/setup differs/i);

    const editedTrial = writeMiniTrialFile(tmp, "多加一句台词。");
    const wrongTrial = await runTrial({
      file: editedTrial,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      maxCalls: 20,
      yes: true,
      createModels: simpleModels,
    });
    expect(wrongTrial.exitCode).toBe(1);
    expect(wrongTrial.output).toContain("trial file");

    // Restore original trial file and resume with cap 12 -> starts at 8, only 4 calls remain,
    // so together cannot finish (needs 6) and stops at 12 cumulative calls!
    const restoredTrial = writeMiniTrialFile(tmp);
    const partialResume = await runTrial({
      file: restoredTrial,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      parallel: 1,
      maxCalls: 12,
      yes: true,
      createModels: simpleModels,
    });
    expect(partialResume.exitCode).toBe(1);
    expect(partialResume.summary?.totalModelCalls).toBe(12);

    // Raise cap to 25 and use a keeper gateway that rejects forced tool choice once ->
    // first keeper turn charges 2 calls (forced + auto retry), next keeper turns charge 1 each = 7 total for together!
    const invoked: string[] = [];
    const finalResume = await runTrial({
      file: restoredTrial,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      parallel: 1,
      maxCalls: 25,
      yes: true,
      createModels: ({ arm, run, onKeeperRequest }) => {
        invoked.push(`${arm}:${run}`);
        const keeperGateway: TextGateway = {
          async generateText(input) {
            if (input.defaults?.toolChoice) {
              throw new Error("400: tool_choice not supported");
            }
            return {
              text: "",
              finishReason: "tool_calls",
              usage: { inputTokens: 10, outputTokens: 5 },
              toolCalls: [
                {
                  id: "k1",
                  name: "record",
                  arguments: JSON.stringify({ summary: "ok" }),
                },
              ],
            };
          },
        };
        return {
          host: scriptedModel(["开场。", "第一回合。", "第二回合。"]),
          keeper: modelFromGateway(keeperGateway, "utility", {
            env: {},
            onRequest: onKeeperRequest,
          }),
        };
      },
    });
    expect(finalResume.exitCode).toBe(0);
    expect(invoked).toEqual(["together:1"]);
    // 12 prior calls + 3 host + 4 keeper (2 on turn 1, 1 on turn 2, 1 on turn 3) = 19!
    expect(finalResume.summary?.totalModelCalls).toBe(19);
  });

  it("retries a failed turn once, keeps the first failure in numbers, and gives up on second failure", async () => {
    const tmp = makeTempDir();
    const trialFile = path.join(tmp, "retry.yaml");
    writeFileSync(
      trialFile,
      `name: retry
language: zh-CN
arms:
  recover:
    - ${path.relative(tmp, libDir("mist-harbor"))}
  giveup:
    - ${path.relative(tmp, libDir("mist-harbor"))}
lines:
  - 我走向灯塔查看油槽。
`,
      "utf-8",
    );
    const outDir = path.join(tmp, "out");

    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      outDir,
      runs: 1,
      yes: true,
      createModels: ({ arm }) => {
        if (arm === "recover") {
          return {
            host: scriptedModel([
              "开场。",
              () => {
                throw new Error("ECONNRESET");
              },
              "灯油还够烧一整夜。",
            ]),
            keeper: scriptedModel([
              { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
              {
                toolCalls: [{ name: "record", input: { summary: "查看油槽" } }],
              },
            ]),
          };
        }
        return {
          host: scriptedModel([
            "开场。",
            () => {
              throw new Error("timeout 1");
            },
            () => {
              throw new Error("timeout 2");
            },
          ]),
          keeper: scriptedModel([
            { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
          ]),
        };
      },
    });

    expect(res.exitCode).toBe(0);
    // "recover": opening ok, line 1 failed once then succeeded -> 2 finished, 1 failed, complete=1!
    expect(res.summary?.arms.recover?.gamesComplete).toBe(1);
    expect(res.summary?.arms.recover?.finishedTurns).toBe(2);
    expect(res.summary?.arms.recover?.failedTurns).toBe(1);

    // "giveup": opening ok, line 1 failed twice -> 1 finished, 2 failed, incomplete=1!
    expect(res.summary?.arms.giveup?.gamesComplete).toBe(0);
    expect(res.summary?.arms.giveup?.gamesIncomplete).toBe(1);
    expect(res.summary?.arms.giveup?.finishedTurns).toBe(1);
    expect(res.summary?.arms.giveup?.failedTurns).toBe(2);
  });
});
