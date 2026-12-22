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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionModel, Model } from "@covel/core";
import {
  scriptedDecisionModel,
  scriptedModel,
  silentJudge,
} from "@covel/core/testing";
import { runCli } from "../src/cli.js";
import { lockFile } from "../src/lock.js";
import {
  ModelError,
  modelFromGateway,
  type TextGateway,
} from "../src/model.js";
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

beforeEach(() => {
  // Fail closed so no test can ever hit a real provider even if code under test breaks.
  vi.stubGlobal("fetch", () => {
    throw new Error("unexpected real network fetch in trial.test.ts");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const track =
  (inner: Model, onRequest: () => void): Model =>
  async (req) => {
    onRequest();
    return inner(req);
  };

const neverCalled = () => {
  throw new Error("unexpected model call");
};

function writeTestToml(dir: string): string {
  const toml = path.join(dir, "slots.toml");
  writeFileSync(
    toml,
    `
[covel.story]
provider = "deepseek"
model = "deepseek-flash"
baseUrl = "https://deepseek.example"
protocol = "openai-chat-v1"

[covel.utility]
provider = "dashscope"
model = "qwen3.8-flash"
baseUrl = "https://dashscope.example/v1"
protocol = "openai-chat-v1"

[covel.other]
provider = "openai"
model = "gpt-5"
baseUrl = "https://openai.example/v1"
protocol = "openai-responses-v1"
`,
    "utf-8",
  );
  return toml;
}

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

function makeTinyWorld(
  dir: string,
  opts: { statesYaml?: string } = {},
): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "package.yaml"),
    "kind: world\nid: w\nname: W\nstart: intro\n",
  );
  writeFileSync(path.join(dir, "intro.md"), "---\nid: intro\n---\nStart.\n");
  if (opts.statesYaml) {
    writeFileSync(path.join(dir, "states.yaml"), opts.statesYaml);
  }
  return dir;
}

function makeTinyCodePlugin(
  dir: string,
  id: string,
  opts: { codeJs?: string; hiddenCode?: string } = {},
): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.yaml"), `kind: plugin\nid: ${id}\n`);
  if (opts.codeJs !== undefined || opts.hiddenCode !== undefined) {
    mkdirSync(path.join(dir, "code"), { recursive: true });
    if (opts.codeJs !== undefined)
      writeFileSync(path.join(dir, "code/index.js"), opts.codeJs);
    if (opts.hiddenCode !== undefined)
      writeFileSync(path.join(dir, "code/.rules.js"), opts.hiddenCode);
  }
  return dir;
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

describe("trial specification, arm names, and dry run", () => {
  it("validates mist-harbor.yaml, rejects bad arm names, and checks packages/slots on dry run", async () => {
    const trialFile = path.join(kitRoot, "trials/mist-harbor.yaml");
    const spec = loadTrialSpec(trialFile);
    expect(Object.keys(spec.arms)).toEqual(["alone", "together"]);
    expect(spec.lines).toHaveLength(5);
    for (const line of spec.lines) {
      expect(line).not.toMatch(
        /掷骰|检定|触发器|数值|状态栏|天气包|dice|check/i,
      );
    }

    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    const outDir = path.join(tmp, "out");

    for (const badArm of ["../escape", "Bad_Arm", "-dash"]) {
      const f = path.join(tmp, "bad-arm.yaml");
      writeFileSync(
        f,
        `arms:\n  "${badArm}":\n    - ${path.relative(tmp, libDir("mist-harbor"))}\nlines:\n  - hi\n`,
      );
      expect(() => loadTrialSpec(f)).toThrow(/Invalid arm name/);
    }

    const dry = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 2,
      yes: false,
      createModels: neverCalled,
    });
    expect(dry.exitCode).toBe(0);
    expect(dry.output).toContain("4 games total (5 player lines each)");
    expect(dry.output).toContain(
      "Slots: host=story (deepseek/deepseek-flash), keeper=utility (dashscope/qwen3.8-flash)",
    );
    expect(existsSync(path.join(outDir, "setup.json"))).toBe(false);

    const badSlot = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "no-such-slot",
      configPath: toml,
      outDir,
      yes: false,
      createModels: neverCalled,
    });
    expect(badSlot.exitCode).toBe(1);
    expect(badSlot.output).toContain('Unknown model slot "no-such-slot"');

    const badTrial = path.join(tmp, "bad.yaml");
    const brokenPkg = path.join(kitRoot, "tests/broken/04-missing-start");
    writeFileSync(
      badTrial,
      `arms:\n  broken:\n    - ${path.relative(tmp, brokenPkg)}\nlines:\n  - hello\n`,
    );
    const badPkgRun = await runTrial({
      file: badTrial,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      yes: false,
      createModels: neverCalled,
    });
    expect(badPkgRun.exitCode).toBe(1);
    expect(badPkgRun.output).toContain("package.yaml:2 start");
  });
});

describe("trial money safety: locks, ledger integrity, fatal 429, worker errors, step completion, print order", () => {
  it("locks outDir under --yes, rejects missing setup.json/calls.log, fixes unterminated calls.log, and archives partial dirs", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    makeTinyWorld(path.join(tmp, "world"));
    const pkgDir = makeTinyCodePlugin(path.join(tmp, "plug"), "plug", {
      codeJs: "export default { abilities: {} };\n",
      hiddenCode: "// secret rules v1\n",
    });
    const trialFile = path.join(tmp, "t.yaml");
    writeFileSync(
      trialFile,
      `name: safety\narms:\n  a:\n    - ./world\n    - ./plug\n  b:\n    - ./world\n    - ./plug\nlines:\n  - one\n  - two\n`,
    );

    // 1. Non-empty outDir with no setup.json is refused.
    const strayDir = path.join(tmp, "stray");
    mkdirSync(strayDir, { recursive: true });
    writeFileSync(path.join(strayDir, "old.txt"), "junk");
    const noSetup = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: strayDir,
      yes: true,
      createModels: neverCalled,
    });
    expect(noSetup.exitCode).toBe(1);
    expect(noSetup.output).toContain("no setup.json");

    // 2. Live lock on outDir refuses second runner before touching anything.
    const outDir = path.join(tmp, "out");
    const held = lockFile(outDir);
    try {
      await expect(
        runTrial({
          file: trialFile,
          hostSlot: "story",
          keeperSlot: "utility",
          configPath: toml,
          outDir,
          yes: true,
          createModels: neverCalled,
        }),
      ).rejects.toThrow(new RegExp(`running process ${process.pid}`));
    } finally {
      held.release();
    }

    const makeSimple = (onH: () => void, onK: () => void) => ({
      host: track(scriptedModel(["s1", "s2", "s3"]), onH),
      keeper: track(
        scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "k1" } }] },
          { toolCalls: [{ name: "record", input: { summary: "k2" } }] },
          { toolCalls: [{ name: "record", input: { summary: "k3" } }] },
        ]),
        onK,
      ),
    });

    // Run 1 with cap 8: arm a finishes (6 calls), arm b stops after 2 calls.
    const first = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      maxCalls: 8,
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest }) =>
        makeSimple(onHostRequest, onKeeperRequest),
    });
    expect(first.exitCode).toBe(1);
    expect(first.summary?.stopped).toBe("call limit reached (8)");
    expect(first.summary?.totalModelCalls).toBe(8);
    expect(first.summary?.arms.a?.modelCalls).toBe(6);
    expect(first.summary?.arms.b?.modelCalls).toBe(2);

    // 3. Game folders without calls.log are refused.
    const callsLogPath = path.join(outDir, "calls.log");
    const savedCallsLog = readFileSync(callsLogPath, "utf-8");
    rmSync(callsLogPath);
    const missingLog = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      maxCalls: 20,
      yes: true,
      createModels: neverCalled,
    });
    expect(missingLog.exitCode).toBe(1);
    expect(missingLog.output).toContain("no calls.log");

    // Restore calls.log WITHOUT trailing newline to test newline repair before next append.
    writeFileSync(callsLogPath, savedCallsLog.trimEnd(), "utf-8");

    // 4. Negative setup tests pass neverCalled (cannot hit real provider even if broken).
    const wrongSlot = await runTrial({
      file: trialFile,
      hostSlot: "other",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      maxCalls: 20,
      yes: true,
      createModels: neverCalled,
    });
    expect(wrongSlot.exitCode).toBe(1);
    expect(wrongSlot.output).toMatch(/setup differs.*host/i);

    // 5. Editing a hidden file (`code/.rules.js`) changes the SHA-256 digest!
    writeFileSync(path.join(pkgDir, "code/.rules.js"), "// secret rules v2\n");
    const editedHidden = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      maxCalls: 20,
      yes: true,
      createModels: neverCalled,
    });
    expect(editedHidden.exitCode).toBe(1);
    expect(editedHidden.output).toMatch(/setup differs.*packages/i);
    writeFileSync(path.join(pkgDir, "code/.rules.js"), "// secret rules v1\n");

    // 6. Drop a note in unfinished b/run-1 -> resume archives it to b/run-1.partial-1 instead of deleting!
    writeFileSync(path.join(outDir, "b/run-1/my-note.txt"), "keep me");
    const resumed = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      maxCalls: 20,
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest }) =>
        makeSimple(onHostRequest, onKeeperRequest),
    });
    expect(resumed.exitCode).toBe(0);
    expect(
      readFileSync(path.join(outDir, "b/run-1.partial-1/my-note.txt"), "utf-8"),
    ).toBe("keep me");
    // 8 prior calls (a:6, b:2) + 6 resumed calls for b = 14 total, arms add up to 14!
    expect(resumed.summary?.totalModelCalls).toBe(14);
    expect(resumed.summary?.arms.a?.modelCalls).toBe(6);
    expect(resumed.summary?.arms.b?.modelCalls).toBe(8);
    expect(readFileSync(callsLogPath, "utf-8").trim().split("\n")).toHaveLength(
      14,
    );
  });

  it("stops the whole trial immediately on keeper 429, prints plan before code import, and skips code when nothing is pending", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    const events: string[] = [];
    const markerFile = path.join(tmp, "imported.txt");
    makeTinyWorld(path.join(tmp, "world"));
    const pkgDir = makeTinyCodePlugin(
      path.join(tmp, "code-plug"),
      "code-plug",
      {
        codeJs: `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(markerFile)}, "import\\n");
export default { abilities: {} };
`,
      },
    );
    const trialFile = path.join(tmp, "t.yaml");
    writeFileSync(
      trialFile,
      `name: order\narms:\n  a:\n    - ./world\n    - ./code-plug\n  b:\n    - ./world\n    - ./code-plug\nlines:\n  - hi\n`,
    );
    const outDir = path.join(tmp, "out");

    const startedArms: string[] = [];
    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      yes: true,
      print: (text) => {
        if (text.includes("Trial: order")) {
          // Plan & code notice must print BEFORE code/index.js is imported!
          expect(existsSync(markerFile)).toBe(false);
          events.push("plan");
        }
      },
      createModels: ({ arm, onHostRequest, onKeeperRequest }) => {
        startedArms.push(arm);
        return {
          host: track(scriptedModel(["Opening."]), onHostRequest),
          keeper: track(
            scriptedModel([
              () => {
                throw new ModelError("rate limited", 429);
              },
            ]),
            onKeeperRequest,
          ),
        };
      },
    });
    expect(res.exitCode).toBe(1);
    expect(events).toEqual(["plan"]);
    expect(existsSync(markerFile)).toBe(true);
    // Fatal 429 on arm a's keeper stops the whole trial: arm b never starts!
    expect(startedArms).toEqual(["a"]);
    expect(res.summary?.stopped).toBe("the provider refused with 429");
    expect(res.output).toContain("Stopped: the provider refused with 429.");

    // When nothing is left to run (cap already reached), no code is imported.
    const out2 = path.join(tmp, "out2");
    const marker2 = path.join(tmp, "imported2.txt");
    makeTinyCodePlugin(path.join(tmp, "code-plug-2"), "code-plug-2", {
      codeJs: `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker2)}, "import\\n");
export default { abilities: {} };
`,
    });
    const t2 = path.join(tmp, "t2.yaml");
    writeFileSync(
      t2,
      `arms:\n  a:\n    - ./world\n    - ./code-plug-2\nlines:\n  - hi\n`,
    );
    mkdirSync(out2, { recursive: true });
    // Run dry-run first? Write a complete trial with no code, or complete 1 run and re-run:
    const doneRes = await runTrial({
      file: t2,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: out2,
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest }) => ({
        host: track(scriptedModel(["open", "turn2"]), onHostRequest),
        keeper: track(
          scriptedModel([
            { toolCalls: [{ name: "record", input: { summary: "s1" } }] },
            { toolCalls: [{ name: "record", input: { summary: "s2" } }] },
          ]),
          onKeeperRequest,
        ),
      }),
    });
    expect(doneRes.exitCode).toBe(0);
    expect(readFileSync(marker2, "utf-8").trim().split("\n")).toHaveLength(1);
    rmSync(marker2);

    // Re-run when all games are complete -> pending is empty -> must NOT import code/!
    const noopRes = await runTrial({
      file: t2,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: out2,
      yes: true,
      createModels: neverCalled,
    });
    expect(noopRes.exitCode).toBe(0);
    expect(existsSync(marker2)).toBe(false);
    expect(pkgDir).toBeTruthy();
  });

  it("halts other workers when one throws and keeps a finished game complete when another hits the cap", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    makeTinyWorld(path.join(tmp, "w"));
    const trialFile = path.join(tmp, "par.yaml");
    writeFileSync(
      trialFile,
      `name: par\narms:\n  a:\n    - ./w\n  b:\n    - ./w\nlines:\n  - line1\n`,
    );

    // Case A (#5): cap=5, 2 parallel arms (each needs 4 calls: 2 turns x 2).
    // Arm a gets all 4 calls (turn 2 keeper stays in flight while arm b hits cap on its 2nd call!).
    const out5 = path.join(tmp, "out5");
    let releaseArmA!: () => void;
    const armAInFlight = new Promise<void>((r) => {
      releaseArmA = r;
    });
    let armATurn2KeeperStarted!: () => void;
    const armAKeeperReady = new Promise<void>((r) => {
      armATurn2KeeperStarted = r;
    });
    let armBCapped!: () => void;
    const waitArmBCapped = new Promise<void>((r) => {
      armBCapped = r;
    });

    const capRes = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: out5,
      parallel: 2,
      maxCalls: 5,
      yes: true,
      createModels: ({ arm, onHostRequest, onKeeperRequest }) => {
        if (arm === "a") {
          return {
            host: track(scriptedModel(["a1", "a2"]), onHostRequest),
            keeper: track(
              scriptedModel([
                { toolCalls: [{ name: "record", input: { summary: "ak1" } }] },
                async () => {
                  armATurn2KeeperStarted();
                  await armAInFlight;
                  return {
                    toolCalls: [{ name: "record", input: { summary: "ak2" } }],
                  };
                },
              ]),
              onKeeperRequest,
            ),
          };
        }
        return {
          host: async (req) => {
            // Wait until arm a has claimed its 4th call (in flight) before arm b claims call 5 and then hits cap on call 6.
            await armAKeeperReady;
            try {
              onHostRequest();
            } catch (e) {
              armBCapped();
              releaseArmA();
              throw e;
            }
            return scriptedModel(["b1"])(req);
          },
          keeper: async () => {
            try {
              onKeeperRequest();
            } catch (e) {
              armBCapped();
              releaseArmA();
              throw e;
            }
            return {
              text: "",
              toolCalls: [
                { id: "bk", name: "record", input: { summary: "bk" } },
              ],
            };
          },
        };
      },
    });
    await waitArmBCapped;
    expect(capRes.exitCode).toBe(1);
    // Arm a completed ALL its steps before releasing, so arm a MUST stay complete with metrics.json!
    expect(capRes.summary?.arms.a?.gamesComplete).toBe(1);
    expect(existsSync(path.join(out5, "a/run-1/metrics.json"))).toBe(true);
    expect(capRes.summary?.arms.b?.gamesComplete).toBe(0);

    // Case B (#4): arm c's worker throws while arm a has an in-flight request ->
    // immediately stops counter, lets arm a finish its in-flight request, sends
    // no further requests (0 keeper calls, arm d never starts), writes summary,
    // and reports the error.
    const out4 = path.join(tmp, "out4");
    const trial4 = path.join(tmp, "par4.yaml");
    writeFileSync(
      trial4,
      `name: par4\narms:\n  a:\n    - ./w\n  b:\n    - ./w\n  c:\n    - ./w\n  d:\n    - ./w\nlines:\n  - line1\n`,
    );
    let armAHostInFlight!: () => void;
    const waitArmAHost = new Promise<void>((r) => {
      armAHostInFlight = r;
    });
    let releaseArmAHost!: () => void;
    const holdArmAHost = new Promise<void>((r) => {
      releaseArmAHost = r;
    });
    const startedArms4: string[] = [];
    let armAHostCalls = 0;
    let armAKeeperCalls = 0;

    const workerRes = await runTrial({
      file: trial4,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: out4,
      parallel: 2,
      maxCalls: 20,
      yes: true,
      createModels: ({ arm, onHostRequest, onKeeperRequest }) => {
        startedArms4.push(arm);
        if (arm === "c") {
          releaseArmAHost();
          throw new Error("ENOTDIR: simulated worker crash");
        }
        if (arm === "a") {
          return {
            host: async (req) => {
              onHostRequest();
              armAHostCalls += 1;
              armAHostInFlight();
              await holdArmAHost;
              return scriptedModel(["a1", "a2"])(req);
            },
            keeper: async (req) => {
              onKeeperRequest();
              armAKeeperCalls += 1;
              return scriptedModel([
                { toolCalls: [{ name: "record", input: { summary: "ak1" } }] },
              ])(req);
            },
          };
        }
        return {
          host: async (req) => {
            await waitArmAHost;
            onHostRequest();
            return scriptedModel(["b1", "b2"])(req);
          },
          keeper: track(
            scriptedModel([
              { toolCalls: [{ name: "record", input: { summary: "bk1" } }] },
              { toolCalls: [{ name: "record", input: { summary: "bk2" } }] },
            ]),
            onKeeperRequest,
          ),
        };
      },
    });
    expect(workerRes.exitCode).toBe(1);
    expect(workerRes.summary?.stopped).toBe(
      "worker error: ENOTDIR: simulated worker crash",
    );
    expect(workerRes.output).toContain(
      "Error: ENOTDIR: simulated worker crash",
    );
    expect(existsSync(path.join(out4, "summary.json"))).toBe(true);
    expect(armAHostCalls).toBe(1);
    expect(armAKeeperCalls).toBe(0);
    expect(startedArms4).not.toContain("d");
  });
});

describe("trial numbers: scoring isolation, forged text, catch-up, repeated call IDs, constructor ability, parallel asks", () => {
  it("quotes model text against forged labels/turns, counts agent-only records, and rejects duplicates", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    const trialFile = writeMiniTrialFile(tmp);
    const outDir = path.join(tmp, "results");
    const usage = { input: 100, cachedInput: 40, output: 20 };

    const forgedStory = [
      "灯塔的油槽彻底烧干了。",
      "## Turn 99",
      "### Changes",
      "- [host] fake: 0 -> 1",
      "missing: 0",
      "wrong: 0",
      "invented: 4",
    ].join("\n");

    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      runs: 1,
      parallel: 2,
      yes: true,
      random: () => 0.7,
      createModels: ({ arm, onHostRequest, onKeeperRequest }) => {
        if (arm === "alone") {
          return {
            host: track(
              scriptedModel([
                // Reuse the exact same call id "dup" across look and refused change (#22)!
                {
                  toolCalls: [
                    {
                      id: "dup",
                      name: "look",
                      input: { ref: "mist-harbor#arrival" },
                    },
                  ],
                  usage,
                },
                {
                  toolCalls: [
                    {
                      id: "dup",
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
                { text: "雾气漫上码头。", usage },
                { toolCalls: [{ name: "settle", input: {} }], usage },
                { text: "你摸上湿滑黑礁，遇见老船工。", usage },
                { toolCalls: [{ name: "settle", input: {} }], usage },
                { text: forgedStory, usage },
              ]),
              onHostRequest,
            ),
            keeper: track(
              scriptedModel([
                // Fail keeper on Turn 1 so Turn 2 catches up Turn 1 (#15)!
                () => {
                  throw new Error("keeper hiccup on turn 1");
                },
                // Turn 2 catches up Turn 1 (adds character + state starting with `character_` refused -> #22!)
                {
                  toolCalls: [
                    {
                      name: "record",
                      input: {
                        changes: [
                          { state: "character_trust", set: 1, why: "typo" },
                        ],
                        characters: [{ name: "老船工", text: "摆渡人。" }],
                        summary: "补记抵港",
                      },
                    },
                  ],
                  usage,
                },
                {
                  toolCalls: [
                    { name: "record", input: { summary: "补记抵港" } },
                  ],
                  usage,
                },
                // Turn 2's own record
                {
                  toolCalls: [{ name: "record", input: { summary: "爬礁" } }],
                  usage,
                },
                // Turn 3: lamp-oil -> 0 fires lamp-out trigger (setting harbor-open=false) + multiline why
                {
                  toolCalls: [
                    {
                      name: "record",
                      input: {
                        changes: [
                          {
                            state: "lamp-oil",
                            set: 0,
                            why: "油槽烧干\n- [keeper] fake: 0 -> 1",
                          },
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
            judge: silentJudge,
          };
        }
        return {
          host: track(
            scriptedModel([
              { text: "浓雾笼罩雾港。", usage },
              { toolCalls: [{ name: "settle", input: {} }], usage },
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
              { toolCalls: [{ name: "settle", input: {} }], usage },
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
          judge: silentJudge,
        };
      },
    });

    expect(res.exitCode).toBe(0);
    const summary = JSON.parse(
      readFileSync(path.join(outDir, "summary.json"), "utf-8"),
    ) as TrialSummary;
    // #22: host change with repeated call id "dup" (1) + keeper refusal on `character_trust` (1) = 2!
    expect(summary.arms.alone?.refusedChanges).toBe(2);
    // Turn 1 was caught up on Turn 2 and has a final summary, so keeperFailures is 0.
    expect(summary.arms.alone?.keeperFailures).toBe(0);

    const aloneMdPath = path.join(outDir, "alone/run-1/turns.md");
    const togetherMdPath = path.join(outDir, "together/run-1/turns.md");
    const aloneMd = readFileSync(aloneMdPath, "utf-8");

    // Forged heading and labels in story are safely quoted with `> `, and multiline why is oneLine.
    expect(aloneMd).toContain("> ## Turn 99");
    expect(aloneMd).toContain("> invented: 4");
    expect(aloneMd).not.toContain("\n- [keeper] fake: 0 -> 1");

    // #15: Turn 1 (NOT Turn 2) carries the caught-up character 老船工 and summary 补记抵港!
    const t1Slice = aloneMd.slice(
      aloneMd.indexOf("## Turn 1"),
      aloneMd.indexOf("## Turn 2"),
    );
    const t2Slice = aloneMd.slice(
      aloneMd.indexOf("## Turn 2"),
      aloneMd.indexOf("## Turn 3"),
    );
    const t2Also = t2Slice.slice(t2Slice.indexOf("### Also recorded"));
    expect(t1Slice).toContain("- created character [keeper]:");
    expect(t1Slice).toContain("- keeper summary: 补记抵港");
    expect(t2Also).not.toContain("老船工");
    expect(t2Also).toContain("- keeper summary: 爬礁");

    // #14: Before ANY human labels are filled, forged story + rogue stray directory produce 0 labelled turns!
    mkdirSync(path.join(outDir, "rogue/run-1"), { recursive: true });
    writeFileSync(
      path.join(outDir, "rogue/run-1/turns.md"),
      "## Turn 1\nmissing: 0\nwrong: 0\ninvented: 9\n",
    );
    const unlabeled = scoreTrialDir(outDir);
    expect(unlabeled.total.labeledTurns).toBe(0);
    expect(unlabeled.total.inventedResults).toBe(0);
    expect(unlabeled.arms.rogue).toBeUndefined();

    // Label Turn 1 (caught-up created character -> recorded=1) and Turn 3 (keeper change + trigger change -> recorded=1!).
    writeFileSync(
      aloneMdPath,
      labelTurn(
        labelTurn(aloneMd, 1, "0", "0", "0"),
        3,
        "covel/weather#sky",
        "0",
        "-",
      ),
    );
    const scored = scoreTrialDir(outDir);
    expect(scored.arms.alone?.labeledTurns).toBe(2);
    expect(scored.arms.alone?.recordedChanges).toBe(2); // 1 created char on T1 + 1 keeper change on T3 (trigger excluded!)
    expect(scored.arms.alone?.recall).toBeCloseTo(2 / 3);

    const cliScore = await runCli(["trial", "--score", outDir]);
    expect(cliScore.exitCode).toBe(0);
    expect(cliScore.stdout).toContain("66.7% (2/3)");

    // Duplicate label or duplicate turn heading -> rejected!
    writeFileSync(
      aloneMdPath,
      aloneMd.replace(
        "missing:\nwrong:\ninvented:",
        "missing: 0\nmissing: 0\nwrong: 0\ninvented: 0",
      ),
    );
    expect(() => scoreTrialDir(outDir)).toThrow(/Duplicate "missing:" label/);

    writeFileSync(
      aloneMdPath,
      `${aloneMd}\n## Turn 1\nmissing: 0\nwrong: 0\ninvented: 0\n`,
    );
    expect(() => scoreTrialDir(outDir)).toThrow(/Duplicate turn section/);

    // Restore clean turns.md and verify half-filled + wrong > recorded still rejected.
    writeFileSync(
      togetherMdPath,
      readFileSync(togetherMdPath, "utf-8").replace(
        "missing:\nwrong:\ninvented:",
        "missing: 0\nwrong:\ninvented:",
      ),
    );
    writeFileSync(aloneMdPath, aloneMd);
    expect(() => scoreTrialDir(outDir)).toThrow(/Partially labelled turn/);
  });

  it("starts each game with the player of the trial file", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    makeTinyWorld(path.join(tmp, "w"));
    const trialFile = path.join(tmp, "player.yaml");
    const write = (player: string) =>
      writeFileSync(
        trialFile,
        `arms:\n  solo:\n    - ./w\nlines:\n  - Go.\nplayer: ${player}\n`,
      );
    write("{ name: Shen }");
    expect(() => loadTrialSpec(trialFile)).toThrow(/"player" must be/);
    write("mara");
    expect(loadTrialSpec(trialFile).player).toEqual({ character: "mara" });

    write("{ name: Shen, text: A clerk. }");
    const host = scriptedModel(["Opening.", "Gone."]);
    const record = (summary: string) => ({
      toolCalls: [{ name: "record", input: { summary } }],
    });
    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: path.join(tmp, "out"),
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest }) => ({
        host: track(host, onHostRequest),
        keeper: track(
          scriptedModel([record("open"), record("gone")]),
          onKeeperRequest,
        ),
      }),
    });
    expect(res.exitCode).toBe(0);
    expect(host.requests).toHaveLength(2);
    for (const request of host.requests)
      expect(request.messages.at(-1)!.text).toContain("(Shen): A clerk.");
  });

  it("counts ability named constructor safely, keeps settle problems without false keeperFailed, and counts parallel ctx.ask calls", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    makeTinyWorld(path.join(tmp, "par-world"));
    makeTinyCodePlugin(path.join(tmp, "par-pkg"), "par-pkg", {
      codeJs: `export default {
  abilities: {
    constructor: {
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
    });
    const trialFile = path.join(tmp, "par.yaml");
    writeFileSync(
      trialFile,
      `name: parallel\narms:\n  par:\n    - ./par-world\n    - ./par-pkg\nlines:\n  - run dual ask\n`,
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
          async generateText(input, options) {
            options?.requestBudget?.onAttempt?.();
            hostCall += 1;
            const last = input.messages.at(-1)?.content;
            if (last === "first" || last === "second") {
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
                toolCalls: [
                  { id: "da1", name: "constructor", arguments: "{}" },
                ],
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
    // Exact calls: Turn 1 (2) + Turn 2 (1 ability call + 2 parallel asks + 1 story + 1 keeper) = 7!
    expect(res.summary?.totalModelCalls).toBe(7);
    expect(res.summary?.arms.par?.modelCalls).toBe(7);
    // #23: ability named `constructor` is counted as numeric 1 (not coerced string)!
    expect(res.summary?.arms.par?.toolCallsByName.constructor).toBe(1);
    expect(typeof res.summary?.arms.par?.toolCallsByName.constructor).toBe(
      "number",
    );
    expect(res.summary?.arms.par?.problems).toBe(1);
    expect(res.summary?.arms.par?.keeperFailures).toBe(0);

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
      `name: retry\nlanguage: zh-CN\narms:\n  recover:\n    - ${path.relative(tmp, libDir("mist-harbor"))}\n  giveup:\n    - ${path.relative(tmp, libDir("mist-harbor"))}\nlines:\n  - 我走向灯塔查看油槽。\n`,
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
                { toolCalls: [{ name: "settle", input: {} }] },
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
            judge: silentJudge,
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
          judge: silentJudge,
        };
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.summary?.arms.recover?.gamesComplete).toBe(1);
    expect(res.summary?.arms.recover?.finishedTurns).toBe(2);
    expect(res.summary?.arms.recover?.failedTurns).toBe(1);
    // giveup did not complete: gamesIncomplete=1, modelCalls still tracked from calls.log!
    expect(res.summary?.arms.giveup?.gamesComplete).toBe(0);
    expect(res.summary?.arms.giveup?.gamesIncomplete).toBe(1);
    expect(res.summary?.arms.giveup?.modelCalls).toBe(4);
  });

  it("treats settle as a kernel tool (not ability) and renders log trigger results, reveals and endings in turns.md", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    const wDir = path.join(tmp, "world");
    mkdirSync(wDir, { recursive: true });
    writeFileSync(
      path.join(wDir, "package.yaml"),
      "kind: world\nid: w\nname: W\nstart: intro\n",
    );
    writeFileSync(path.join(wDir, "intro.md"), "---\nid: intro\n---\nStart.\n");
    writeFileSync(
      path.join(wDir, "items.yaml"),
      [
        "items:",
        "  - { type: note, id: clue, name: Clue, secret: true, text: Secret clue. }",
        "  - type: trigger",
        "    id: discover",
        "    event: Player checks the desk",
        "    do:",
        "      - reveal: clue",
        "      - end: Mystery solved.",
      ].join("\n"),
    );
    const trialFile = path.join(tmp, "t.yaml");
    writeFileSync(
      trialFile,
      "name: triggers-trial\narms:\n  a:\n    - ./world\nlines:\n  - Check the desk\n",
    );
    const outDir = path.join(tmp, "out");

    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir,
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest }) => ({
        host: track(
          scriptedModel([
            "You stand before the desk.",
            {
              toolCalls: [
                {
                  name: "settle",
                  input: { events: [{ event: "discover" }] },
                },
              ],
            },
            "You discover the clue and solve the mystery.",
          ]),
          onHostRequest,
        ),
        keeper: track(
          scriptedModel([
            { toolCalls: [{ name: "record", input: { summary: "Open." } }] },
            { toolCalls: [{ name: "record", input: { summary: "Solved." } }] },
          ]),
          onKeeperRequest,
        ),
        judge: silentJudge,
      }),
    });
    expect(res.exitCode).toBe(0);
    // settle must NOT count as an ability!
    expect(res.summary?.arms.a?.abilityTurns).toBe(0);
    expect(res.summary?.arms.a?.keeperFailures).toBe(0);
    expect(res.summary?.arms.a?.toolCallsByName.settle).toBe(1);

    const md = readFileSync(path.join(outDir, "a/run-1/turns.md"), "utf-8");
    expect(md).toContain("- trigger fired: w#discover (by host)");
    expect(md).toContain("- revealed [trigger w#discover]: w#clue");
    expect(md).toContain("- ending [trigger w#discover]: Mystery solved.");
  });

  it("supports --judge (evaluation and text slots) and tracks judgeCalls, judgeMs, judgeCaught, judgeUnsure, and judgeHeldDenied in trial summary", async () => {
    const tmp = makeTempDir();
    const toml = path.join(tmp, "llm.toml");
    writeFileSync(
      toml,
      [
        "[covel.story]",
        'provider = "deepseek"',
        'model = "deepseek-flash"',
        'baseUrl = "https://api.example/v1"',
        'protocol = "openai-chat-v1"',
        "",
        "[covel.utility]",
        'provider = "dashscope"',
        'model = "qwen3.8-flash"',
        'baseUrl = "https://api.example/v1"',
        'protocol = "openai-chat-v1"',
        "",
        "[covel.eval-judge]",
        'provider = "openai"',
        'model = "gpt-6-luna"',
        'baseUrl = "https://eval.example/v1"',
        'protocol = "openai-decisions-v1"',
      ].join("\n"),
    );

    const wDir = path.join(tmp, "world");
    mkdirSync(wDir, { recursive: true });
    writeFileSync(
      path.join(wDir, "package.yaml"),
      "kind: world\nid: w\nname: W\nstart: intro\n",
    );
    writeFileSync(path.join(wDir, "intro.md"), "---\nid: intro\n---\nStart.\n");
    writeFileSync(
      path.join(wDir, "items.yaml"),
      [
        "items:",
        "  - { type: note, id: clue, name: Clue, secret: true, text: Hidden truth. }",
        "  - { type: state, id: flag, name: Flag, value: false }",
        "  - type: trigger",
        "    id: a-flag",
        "    event: Player raises the flag",
        "    repeat: once",
        "    do: [{ set: { flag: true } }]",
        "  - type: trigger",
        "    id: b-unsure",
        "    event: Someone whispers a password",
        "    do: [{ tell: Whisper heard. }]",
        "  - type: trigger",
        "    id: c-reveal",
        "    event: Player uncovers the clue",
        "    do: [{ reveal: clue }]",
      ].join("\n"),
    );

    const trialFile = path.join(tmp, "judge.yaml");
    writeFileSync(
      trialFile,
      "name: judge-trial\narms:\n  eval-arm:\n    - ./world\nlines:\n  - Continue\n",
    );
    const outDir = path.join(tmp, "out");

    const trackDecision = (
      inner: DecisionModel,
      onReq: () => void,
    ): DecisionModel => ({
      ...inner,
      async decide(req) {
        onReq();
        await new Promise((r) => setTimeout(r, 15));
        return inner.decide(req);
      },
    });

    const res = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      judgeSlot: "eval-judge",
      configPath: toml,
      outDir,
      yes: true,
      createModels: ({ onHostRequest, onKeeperRequest, onJudgeRequest }) => ({
        host: track(
          scriptedModel([
            "You hoist the flag on the pier.",
            // Turn 2: host DENIES judge-held c-reveal!
            {
              toolCalls: [
                {
                  name: "settle",
                  input: { held: [{ event: "c-reveal", happened: false }] },
                },
              ],
            },
            "Nothing else happens.",
          ]),
          onHostRequest,
        ),
        keeper: track(
          scriptedModel([
            { toolCalls: [{ name: "record", input: { summary: "Turn 1." } }] },
            { toolCalls: [{ name: "record", input: { summary: "Turn 2." } }] },
          ]),
          onKeeperRequest,
        ),
        judge: trackDecision(
          scriptedDecisionModel([
            // Turn 1: a-flag caught (0.95), b-unsure unsure (0.65), c-reveal spoiling -> held (0.92)!
            {
              answers: {
                e0: { kind: "boolean", probability: 0.95 },
                e1: { kind: "boolean", probability: 0.65 },
                e2: { kind: "boolean", probability: 0.92 },
              },
              usage: { input: 60, output: 0 },
            },
            // Turn 2: b-unsure & c-reveal both no!
            {
              answers: {
                e0: { kind: "boolean", probability: 0.1 },
                e1: { kind: "boolean", probability: 0.1 },
              },
              usage: { input: 40, output: 0 },
            },
          ]),
          onJudgeRequest,
        ),
      }),
    });

    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("judge=eval-judge (openai/gpt-6-luna)");
    expect(res.output).toContain("judge(c/ms/hit/u/deny)");
    const arm = res.summary?.arms["eval-arm"];
    expect(arm?.judgeCalls).toBe(2);
    expect(arm?.judgeMs).toBeGreaterThanOrEqual(10);
    expect(arm?.judgeCaught).toBe(1);
    expect(arm?.judgeUnsure).toBe(1);
    expect(arm?.judgeHeldDenied).toBe(1);
    expect(res.summary?.judge).toEqual({
      slot: "eval-judge",
      provider: "openai",
      model: "gpt-6-luna",
      protocol: "openai-decisions-v1",
    });

    // Re-running in the same outDir with a different --judge slot is rejected by setup.json check!
    const mismatch = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      judgeSlot: "utility",
      configPath: toml,
      outDir,
      yes: false,
    });
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.output).toContain("judge (eval-judge");

    // Changing only protocol (keeping slot/provider/model identical) is rejected for host, keeper, and judge!
    const tomlProtocolChanged = path.join(tmp, "llm-proto.toml");
    writeFileSync(
      tomlProtocolChanged,
      [
        "[covel.story]",
        'provider = "deepseek"',
        'model = "deepseek-flash"',
        'baseUrl = "https://api.example/v1"',
        'protocol = "openai-responses-v1"',
        "",
        "[covel.utility]",
        'provider = "dashscope"',
        'model = "qwen3.8-flash"',
        'baseUrl = "https://api.example/v1"',
        'protocol = "openai-responses-v1"',
        "",
        "[covel.eval-judge]",
        'provider = "openai"',
        'model = "gpt-6-luna"',
        'baseUrl = "https://eval.example/v1"',
        'protocol = "openai-chat-v1"',
      ].join("\n"),
    );
    const protoMismatch = await runTrial({
      file: trialFile,
      hostSlot: "story",
      keeperSlot: "utility",
      judgeSlot: "eval-judge",
      configPath: tomlProtocolChanged,
      outDir,
      yes: false,
    });
    expect(protoMismatch.exitCode).toBe(1);
    expect(protoMismatch.output).toContain(
      "host (story (deepseek/deepseek-flash) [openai-chat-v1] vs story (deepseek/deepseek-flash) [openai-responses-v1])",
    );
    expect(protoMismatch.output).toContain(
      "keeper (utility (dashscope/qwen3.8-flash) [openai-chat-v1] vs utility (dashscope/qwen3.8-flash) [openai-responses-v1])",
    );
    expect(protoMismatch.output).toContain(
      "judge (eval-judge (openai/gpt-6-luna) [openai-decisions-v1] vs eval-judge (openai/gpt-6-luna) [openai-chat-v1])",
    );

    // keeperFailed reflects whether the story lacks a summary at the end:
    // judge failing once + recovering cleanly => keeperFailures=0; keeper missing summary at end => keeperFailures=1!
    const kfTrial = path.join(tmp, "kf.yaml");
    writeFileSync(
      kfTrial,
      "name: kf\narms:\n  judge-retry:\n    - ./world\n  no-summary:\n    - ./world\nlines:\n  - Continue\n",
    );
    const kfOut = path.join(tmp, "kf-out");
    let failJudgeOnce = true;
    const kfRes = await runTrial({
      file: kfTrial,
      hostSlot: "story",
      keeperSlot: "utility",
      judgeSlot: "eval-judge",
      configPath: toml,
      outDir: kfOut,
      yes: true,
      createModels: ({
        arm: armName,
        onHostRequest,
        onKeeperRequest,
        onJudgeRequest,
      }) => {
        if (armName === "judge-retry") {
          return {
            host: track(
              scriptedModel([
                "Turn 1 story.",
                { toolCalls: [{ name: "settle", input: {} }] },
                "Turn 2 story.",
              ]),
              onHostRequest,
            ),
            keeper: track(
              scriptedModel([
                { toolCalls: [{ name: "record", input: { summary: "T1." } }] },
                { toolCalls: [{ name: "record", input: { summary: "T2." } }] },
              ]),
              onKeeperRequest,
            ),
            judge: trackDecision(
              {
                async decide() {
                  if (failJudgeOnce) {
                    failJudgeOnce = false;
                    throw new Error("judge transient error");
                  }
                  return {
                    answers: {
                      e0: { kind: "boolean", probability: 0.1 },
                      e1: { kind: "boolean", probability: 0.1 },
                      e2: { kind: "boolean", probability: 0.1 },
                    },
                  };
                },
              },
              onJudgeRequest,
            ),
          };
        }
        return {
          host: track(
            scriptedModel([
              "Turn 1 story.",
              { toolCalls: [{ name: "settle", input: {} }] },
              "Turn 2 story.",
            ]),
            onHostRequest,
          ),
          keeper: track(
            scriptedModel([
              { toolCalls: [{ name: "record", input: { summary: "T1." } }] },
              // Turn 2 keeper fails -> Turn 2 ends with no summary!
              () => {
                throw new Error("keeper down on final turn");
              },
            ]),
            onKeeperRequest,
          ),
          judge: silentJudge,
        };
      },
    });
    expect(kfRes.exitCode).toBe(0);
    expect(kfRes.summary?.arms["judge-retry"]?.keeperFailures).toBe(0);
    expect(kfRes.summary?.arms["no-summary"]?.keeperFailures).toBe(1);
  });

  it("exits 1 before creating outDir or calling models when any arm has a broken package (unreadable, missing id, duplicate id, missing code/index.js, missing needs)", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    makeTinyWorld(path.join(tmp, "world"));

    const mkExtra = (
      name: string,
      yaml: string,
      extraFiles: Record<string, string> = {},
    ): string => {
      const dir = path.join(tmp, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "package.yaml"), yaml, "utf-8");
      for (const [rel, body] of Object.entries(extraFiles)) {
        const full = path.join(dir, rel);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, body, "utf-8");
      }
      return `./${name}`;
    };

    const cases: readonly {
      readonly label: string;
      readonly extra: string;
      readonly match: RegExp;
    }[] = [
      {
        label: "unreadable",
        extra: "./does-not-exist",
        match: /does-not-exist/,
      },
      {
        label: "missing-id",
        extra: mkExtra("missing-id", "kind: plugin\nitems: []\n"),
        match: /needs "id"/,
      },
      {
        label: "duplicate-id",
        extra: mkExtra("dup-id", "kind: plugin\nid: w\nitems: []\n"),
        match: /duplicate package id "w"/,
      },
      {
        label: "missing-code-index",
        extra: mkExtra("missing-code", "kind: plugin\nid: mc\nitems: []\n", {
          "code/other.js": "// stub\n",
        }),
        match: /missing code\/index\.js/,
      },
      {
        label: "missing-needs",
        extra: mkExtra(
          "missing-needs",
          "kind: plugin\nid: mn\nneeds: [ghost]\nitems: []\n",
        ),
        match: /stays inactive without ghost/,
      },
    ];

    for (const c of cases) {
      const trialFile = path.join(tmp, `t-${c.label}.yaml`);
      const outDir = path.join(tmp, `out-${c.label}`);
      writeFileSync(
        trialFile,
        `name: ${c.label}\narms:\n  a:\n    - ./world\n    - ${c.extra}\nlines:\n  - hi\n`,
      );
      for (const yes of [false, true]) {
        const res = await runTrial({
          file: trialFile,
          hostSlot: "story",
          keeperSlot: "utility",
          configPath: toml,
          outDir,
          yes,
          createModels: neverCalled,
        });
        expect(res.exitCode, `${c.label} yes=${yes}`).toBe(1);
        expect(res.output, `${c.label} yes=${yes}`).toMatch(c.match);
        expect(existsSync(outDir), `${c.label} yes=${yes}`).toBe(false);
      }
    }
  });

  it("opens and validates every arm before writing setup.json or calling any model (M5, S5)", async () => {
    const tmp = makeTempDir();
    const toml = writeTestToml(tmp);
    const writeFiles = (dir: string, map: Record<string, string>) => {
      for (const [rel, body] of Object.entries(map)) {
        const full = path.join(dir, rel);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, body, "utf-8");
      }
    };

    writeFiles(path.join(tmp, "world"), {
      "package.yaml": [
        "kind: world",
        "id: w",
        "name: W",
        "start: intro",
        "items:",
        "  - type: trigger",
        "    id: trade",
        "    when: { turn: { min: 1 } }",
        "    do: [{ tell: hi }]",
      ].join("\n"),
      "intro.md": "---\nid: intro\n---\nStart.\n",
    });
    for (const id of ["x", "y"]) {
      writeFiles(path.join(tmp, id), {
        "package.yaml": [
          "kind: plugin",
          `id: ${id}`,
          "needs: [w]",
          "items:",
          "  - type: trigger",
          "    id: alt",
          "    replaces: w#trade",
          `    do: [{ tell: ${id} }]`,
        ].join("\n"),
      });
    }
    writeFiles(path.join(tmp, "boom"), {
      "package.yaml": "kind: plugin\nid: boom\n",
      "code/index.js": 'throw new Error("boom at import");\n',
    });

    // 1. Replacement conflict in arm b fails BEFORE arm a calls any model or writes setup.json
    const conflictFile = path.join(tmp, "conflict.yaml");
    const conflictOut = path.join(tmp, "out-conflict");
    writeFileSync(
      conflictFile,
      [
        "name: conflict",
        "arms:",
        "  a:",
        "    - ./world",
        "  b:",
        "    - ./world",
        "    - ./x",
        "    - ./y",
        "lines:",
        "  - hi",
      ].join("\n"),
    );
    const conflictRes = await runTrial({
      file: conflictFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: conflictOut,
      yes: true,
      createModels: neverCalled,
    });
    expect(conflictRes.exitCode).toBe(1);
    expect(conflictRes.output).toContain('Arm "b"');
    expect(conflictRes.output).toContain("w#trade");
    expect(existsSync(conflictOut)).toBe(false);

    // 2. Throwing code/index.js in arm b prints plan first, then fails BEFORE writing setup.json or calling models;
    //    fixing code/index.js lets the SAME outDir succeed!
    const boomFile = path.join(tmp, "boom.yaml");
    const boomOut = path.join(tmp, "out-boom");
    writeFileSync(
      boomFile,
      [
        "name: boom",
        "arms:",
        "  a:",
        "    - ./world",
        "  b:",
        "    - ./world",
        "    - ./boom",
        "lines:",
        "  - hi",
      ].join("\n"),
    );
    const printed: string[] = [];
    const boomRes = await runTrial({
      file: boomFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: boomOut,
      yes: true,
      print: (t) => printed.push(t),
      createModels: neverCalled,
    });
    expect(boomRes.exitCode).toBe(1);
    expect(boomRes.output).toContain('Arm "b"');
    expect(boomRes.output).toContain("boom at import");
    expect(printed[0]).toContain("Trial: boom");
    expect(existsSync(boomOut)).toBe(false);

    // Pointing arm b at a fixed copy of the plugin (separate directory so ESM does
    // not serve the cached rejection in-process) lets the exact same outDir succeed!
    writeFiles(path.join(tmp, "boom-fixed"), {
      "package.yaml": "kind: plugin\nid: boom\n",
      "code/index.js": "export default { abilities: {} };\n",
    });
    writeFileSync(
      boomFile,
      [
        "name: boom",
        "arms:",
        "  a:",
        "    - ./world",
        "  b:",
        "    - ./world",
        "    - ./boom-fixed",
        "lines:",
        "  - hi",
      ].join("\n"),
    );
    const fixedRes = await runTrial({
      file: boomFile,
      hostSlot: "story",
      keeperSlot: "utility",
      configPath: toml,
      outDir: boomOut,
      yes: true,
      createModels: () => ({
        host: scriptedModel(["Start.", "Hi."]),
        keeper: scriptedModel([
          { toolCalls: [{ name: "record", input: { summary: "s1" } }] },
          { toolCalls: [{ name: "record", input: { summary: "s2" } }] },
        ]),
        judge: silentJudge,
      }),
    });
    expect(fixedRes.exitCode, fixedRes.output).toBe(0);
    expect(fixedRes.summary?.arms.b?.gamesComplete).toBe(1);
  });
});
