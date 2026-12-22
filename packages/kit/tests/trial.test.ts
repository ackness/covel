import {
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
import type { Model } from "@covel/core";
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

/** Test helper so scriptedModel invokes the same onRequest hook as modelFromSlot. */
const track =
  (inner: Model, onRequest: () => void): Model =>
  async (req) => {
    onRequest();
    return inner(req);
  };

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

[covel.other]
provider = "openai"
model = "gpt-5"
baseUrl = "https://api.openai.com/v1"
protocol = "openai-responses-v1"
`,
    "utf-8",
  );
  return toml;
}

function labelTurn(
  md: string,
  turn: number,
  m: string,
  w: string,
  inv: string,
): string {
  const re = new RegExp(
    `(## Turn ${turn}\\n[\\s\\S]*?\\n)missing:\\nwrong:\\ninvented:`,
  );
  return md.replace(re, `$1missing: ${m}\nwrong: ${w}\ninvented: ${inv}`);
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
  it("renders states/problems/Also recorded and scores only agent-recorded entries on labelled turns", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    const trialFile = writeMiniTrialFile(tmp);
    const outDir = path.join(tmp, "results");
    const usage = { input: 100, cachedInput: 40, output: 20 };

    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      parallel: 2,
      yes: true,
      random: () => 0.7, // 1d20 -> 15
      createModels: ({ arm, onHostRequest, onKeeperRequest }) => {
        if (arm === "alone") {
          return {
            host: track(
              scriptedModel([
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
                        changes: [
                          { state: "no-such-state", set: 1, why: "bad" },
                        ],
                      },
                    },
                  ],
                  usage,
                },
                { text: "你摸上湿滑黑礁，遇见老船工。", usage },
                { text: "灯塔的油槽彻底烧干了。", usage },
              ]),
              onHostRequest,
            ),
            keeper: track(
              scriptedModel([
                {
                  toolCalls: [{ name: "record", input: { summary: "抵港" } }],
                  usage,
                },
                {
                  toolCalls: [
                    {
                      name: "record",
                      input: {
                        changes: [
                          { state: "bogus-state", set: 1, why: "typo" },
                        ],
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
                // Drop lamp-oil to 0 -> fires trigger lamp-out, which sets harbor-open=false!
                {
                  toolCalls: [
                    {
                      name: "record",
                      input: {
                        changes: [
                          { state: "lamp-oil", set: 0, why: "油槽烧干" },
                        ],
                        summary: "油尽灯熄",
                      },
                    },
                  ],
                  usage,
                },
              ]),
              onKeeperRequest,
            ),
          };
        }
        return {
          host: track(
            scriptedModel([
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
            onHostRequest,
          ),
          keeper: track(
            scriptedModel([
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
            onKeeperRequest,
          ),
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
    expect(summary.arms.alone?.refusedChanges).toBe(2);
    expect(summary.arms.together?.abilityTurns).toBe(1);

    const aloneMdPath = path.join(outDir, "alone/run-1/turns.md");
    const togetherMdPath = path.join(outDir, "together/run-1/turns.md");
    const aloneMd = readFileSync(aloneMdPath, "utf-8");
    const togetherMd = readFileSync(togetherMdPath, "utf-8");

    // Top States table, Also recorded (created character + trigger fired + keeper summary), Problems section.
    expect(aloneMd).toContain("## States");
    expect(aloneMd).toContain("| mist-harbor#lamp-oil | 灯油 | 40 | 0..100 |");
    expect(aloneMd).toContain("### Also recorded");
    expect(aloneMd).toContain("- created character [keeper]:");
    expect(aloneMd).toContain("- trigger fired: mist-harbor#lamp-out");
    expect(aloneMd).toContain(
      "[trigger mist-harbor#lamp-out] mist-harbor#harbor-open",
    );
    expect(aloneMd).toContain("### Problems");
    expect(togetherMd).toContain('"outcome":"success"');

    // Label Turn 3 of alone (has 1 keeper change + 1 trigger change!).
    // Trigger change must NOT be counted -> recordedChanges must be 1 (not 2!).
    // Leave Turn 2 unlabelled -> its created character must NOT inflate recall!
    writeFileSync(
      aloneMdPath,
      labelTurn(aloneMd, 3, "covel/weather#sky", "0", "-"),
      "utf-8",
    );
    // Label Turn 3 of together: 1 keeper change, missing=2 (';'-separated), wrong=1, invented=1.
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
    expect(scored.arms.alone?.labeledTurns).toBe(1);
    expect(scored.arms.alone?.recordedChanges).toBe(1);
    expect(scored.arms.alone?.recall).toBeCloseTo(0.5);
    expect(scored.arms.alone?.wrongRate).toBe(0);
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

  it("persists calls.log across resumes, hashes package files (including code/) in setup.json, and counts forced-tool retries", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    // Copy a minimal world + code/ package into tmp so we can mutate code/index.js for setup.json digest testing.
    const pkgDir = path.join(tmp, "world");
    mkdirSync(path.join(pkgDir, "code"), { recursive: true });
    mkdirSync(path.join(pkgDir, "assets"), { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.yaml"),
      "id: mini-world\nname: Mini\nstart: intro\n",
      "utf-8",
    );
    writeFileSync(
      path.join(pkgDir, "intro.md"),
      "---\nid: intro\n---\nStart.\n",
      "utf-8",
    );
    writeFileSync(
      path.join(pkgDir, "code/index.js"),
      "export default { abilities: {} };\n",
      "utf-8",
    );
    writeFileSync(path.join(pkgDir, "assets/a.bin"), Buffer.from([1, 2, 3]));

    const trialFile = path.join(tmp, "t.yaml");
    writeFileSync(
      trialFile,
      `name: digest-test
arms:
  a:
    - ./world
  b:
    - ./world
lines:
  - one
  - two
`,
      "utf-8",
    );
    const outDir = path.join(tmp, "resume");

    const makeSimple = (onHost: () => void, onKeeper: () => void) => ({
      host: track(
        scriptedModel(["开场。", "第一回合。", "第二回合。"]),
        onHost,
      ),
      keeper: track(
        scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "s1" } }] },
          { toolCalls: [{ name: "record", input: { summary: "s2" } }] },
          { toolCalls: [{ name: "record", input: { summary: "s3" } }] },
        ]),
        onKeeper,
      ),
    });

    // Run 1: cap at 8. Arm "a" finishes (6 calls); arm "b" stops after 2 calls (8 total in calls.log).
    const first = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      parallel: 1,
      maxCalls: 8,
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest }) =>
        makeSimple(onHostRequest, onKeeperRequest),
    });
    expect(first.exitCode).toBe(1);
    expect(first.summary?.totalModelCalls).toBe(8);
    expect(
      readFileSync(path.join(outDir, "calls.log"), "utf-8").trim().split("\n"),
    ).toHaveLength(8);

    // Dry run reports calls already used.
    const dryResume = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      maxCalls: 12,
      yes: false,
    });
    expect(dryResume.exitCode).toBe(0);
    expect(dryResume.output).toContain("Max model calls: 12 (8 already used)");

    // Different slot -> refused.
    const wrongSlot = await runTrial({
      file: trialFile,
      hostSlot: "other",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      maxCalls: 20,
      yes: true,
    });
    expect(wrongSlot.exitCode).toBe(1);
    expect(wrongSlot.output).toMatch(/setup differs.*host/i);

    // Editing code/index.js inside a package -> SHA-256 digest in setup.json catches it!
    writeFileSync(
      path.join(pkgDir, "code/index.js"),
      "export default { abilities: {} }; // edited\n",
      "utf-8",
    );
    const editedCode = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      maxCalls: 20,
      yes: true,
    });
    expect(editedCode.exitCode).toBe(1);
    expect(editedCode.output).toMatch(/setup differs.*packages/i);

    // Restore code/index.js and resume with cap 12 -> stops at 12 cumulative calls.
    writeFileSync(
      path.join(pkgDir, "code/index.js"),
      "export default { abilities: {} };\n",
      "utf-8",
    );
    const partialResume = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      parallel: 1,
      maxCalls: 12,
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest }) =>
        makeSimple(onHostRequest, onKeeperRequest),
    });
    expect(partialResume.exitCode).toBe(1);
    expect(partialResume.summary?.totalModelCalls).toBe(12);

    // Raise cap to 25 and reject forced tool choice on keeper's first call ->
    // 12 prior + 3 host + 4 keeper (2 on turn 1, 1 on turn 2, 1 on turn 3) = 19!
    const invoked: string[] = [];
    const finalResume = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      parallel: 1,
      maxCalls: 25,
      yes: true,
      createModels: ({ arm, run, onHostRequest, onKeeperRequest }) => {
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
          host: track(
            scriptedModel(["开场。", "第一回合。", "第二回合。"]),
            onHostRequest,
          ),
          keeper: modelFromGateway(keeperGateway, "utility", {
            env: {},
            onRequest: onKeeperRequest,
          }),
        };
      },
    });
    expect(finalResume.exitCode).toBe(0);
    expect(invoked).toEqual(["b:1"]);
    expect(finalResume.summary?.totalModelCalls).toBe(19);
  });

  it("keeps settle problems in turns.md and summary without false keeperFailed, and counts parallel ctx.ask calls accurately", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    const pkgDir = path.join(tmp, "parallel-pkg");
    mkdirSync(path.join(pkgDir, "code"), { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.yaml"),
      "id: par\nname: Parallel\nstart: intro\n",
      "utf-8",
    );
    writeFileSync(
      path.join(pkgDir, "intro.md"),
      "---\nid: intro\n---\nStart.\n",
      "utf-8",
    );
    // Ability fires two parallel ctx.ask() calls; onTurnEnd throws to produce a settle problem
    // while keeper still succeeds.
    writeFileSync(
      path.join(pkgDir, "code/index.js"),
      `export default {
  abilities: {
    dualAsk: {
      description: "Ask two questions in parallel.",
      input: {},
      async run(_input, ctx) {
        const [a, b] = await Promise.all([ctx.ask("first"), ctx.ask("second")]);
        return { a, b };
      },
    },
  },
  onTurnEnd(ctx) {
    if (ctx.turn === 2) throw new Error("turnEnd exploded");
  },
};
`,
      "utf-8",
    );
    const trialFile = path.join(tmp, "par.yaml");
    writeFileSync(
      trialFile,
      `name: parallel\narms:\n  par:\n    - ./parallel-pkg\nlines:\n  - run dual ask\n`,
      "utf-8",
    );
    const outDir = path.join(tmp, "out");

    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest }) => {
        let hostCall = 0;
        const hostGateway: TextGateway = {
          async generateText(input) {
            hostCall += 1;
            const last = input.messages.at(-1)?.content;
            if (last === "first" || last === "second") {
              // Yield one microtask so both parallel ctx.ask calls overlap in flight.
              await Promise.resolve();
              return {
                text: `reply:${last}`,
                finishReason: "stop",
                usage: { inputTokens: 5, outputTokens: 2 },
              };
            }
            if (hostCall === 1) {
              return {
                text: "Opening.",
                finishReason: "stop",
                usage: { inputTokens: 10, outputTokens: 5 },
              };
            }
            if (hostCall === 2) {
              return {
                text: "",
                finishReason: "tool_calls",
                usage: { inputTokens: 10, outputTokens: 5 },
                toolCalls: [{ id: "da1", name: "dualAsk", arguments: "{}" }],
              };
            }
            return {
              text: "Both answers arrived.",
              finishReason: "stop",
              usage: { inputTokens: 10, outputTokens: 5 },
            };
          },
        };
        return {
          host: modelFromGateway(hostGateway, "story", {
            env: {},
            onRequest: onHostRequest,
          }),
          keeper: track(
            scriptedModel([
              { toolCalls: [{ name: "record", input: { summary: "open" } }] },
              { toolCalls: [{ name: "record", input: { summary: "asked" } }] },
            ]),
            onKeeperRequest,
          ),
        };
      },
    });

    expect(res.exitCode).toBe(0);
    // Exact calls: Turn 1 (1 host + 1 keeper) + Turn 2 (1 host ability call + 2 parallel ctx.ask + 1 host story + 1 keeper) = 7!
    expect(res.summary?.totalModelCalls).toBe(7);
    expect(
      readFileSync(path.join(outDir, "calls.log"), "utf-8").trim().split("\n"),
    ).toHaveLength(7);
    // Settle problem from onTurnEnd is captured in problems, printed in turns.md & table,
    // while keeperFailures stays 0 because keeper recorded `kept`.
    expect(res.summary?.arms.par?.problems).toBe(1);
    expect(res.summary?.arms.par?.keeperFailures).toBe(0);
    expect(res.output).toContain("problems");

    const md = readFileSync(path.join(outDir, "par/run-1/turns.md"), "utf-8");
    expect(md).toContain("### Problems");
    expect(md).toContain("turnEnd exploded");
    expect(md).toContain('"a":"reply:first","b":"reply:second"');
  });

  it("retries a failed turn once, keeps the first failure in numbers, and gives up on second failure", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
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
      configPath: toml,
      outDir,
      runs: 1,
      yes: true,
      createModels: ({ arm, onHostRequest, onKeeperRequest }) => {
        if (arm === "recover") {
          return {
            host: track(
              scriptedModel([
                "开场。",
                () => {
                  throw new Error("ECONNRESET");
                },
                "灯油还够烧一整夜。",
              ]),
              onHostRequest,
            ),
            keeper: track(
              scriptedModel([
                { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
                {
                  toolCalls: [
                    { name: "record", input: { summary: "查看油槽" } },
                  ],
                },
              ]),
              onKeeperRequest,
            ),
          };
        }
        return {
          host: track(
            scriptedModel([
              "开场。",
              () => {
                throw new Error("timeout 1");
              },
              () => {
                throw new Error("timeout 2");
              },
            ]),
            onHostRequest,
          ),
          keeper: track(
            scriptedModel([
              { toolCalls: [{ name: "record", input: { summary: "开场" } }] },
            ]),
            onKeeperRequest,
          ),
        };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.arms.recover?.gamesComplete).toBe(1);
    expect(res.summary?.arms.recover?.finishedTurns).toBe(2);
    expect(res.summary?.arms.recover?.failedTurns).toBe(1);

    expect(res.summary?.arms.giveup?.gamesComplete).toBe(0);
    expect(res.summary?.arms.giveup?.gamesIncomplete).toBe(1);
    expect(res.summary?.arms.giveup?.finishedTurns).toBe(1);
    expect(res.summary?.arms.giveup?.failedTurns).toBe(2);
  });
});
