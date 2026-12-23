/**
 * CLI entry point for `covel check`, `covel play`, and `covel trial`.
 * Uses node:util parseArgs with one option table per command.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { loadPackage } from "@covel/core";
import { errorText } from "./authoring.js";
import { checkPackages } from "./check.js";
import { createTerminalCreateIO } from "./create-ask.js";
import { runCreate } from "./create.js";
import { loadPackageCode } from "./load-code.js";
import { runPlay } from "./play.js";
import { readPackageDir } from "./read-dir.js";
import { runRules } from "./rules.js";
import { runTrial, runTrialScore } from "./trial.js";

const USAGE = [
  "Usage:",
  "  covel check <dir>... [--with <dir>]... [--allow-code]",
  "  covel create <dir> [--model <slot>] [--with <dir>]... [--config <file>] [--keep <1,3>]... [--drop <2>]... [--answer <n=text>]... [--defaults] [--overwrite] [--allow-code]",
  "  covel rules <dir> [--with <dir>]... [--model <slot>] [--config <file>] [--confirm <all|1,3>]",
  "  covel play <dir> [--with <dir>]... [--agree <id>]... [--host <slot>] [--keeper <slot>] [--judge <slot>] [--save <file>] [--as <character>] [--say <text>]... [--language <tag>] [--allow-code]",
  "  covel trial <file> --host <slot> --keeper <slot> [--judge <slot>] --out <dir> [--runs n] [--parallel n] [--max-calls n] [--yes]",
  "  covel trial --score <dir>",
  "",
  "Note: --allow-code allows code/index.js (including model-written code in `covel create`) to run on this computer without a sandbox.",
].join("\n");

const CHECK_OPTIONS = {
  with: { type: "string", multiple: true },
  "allow-code": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

const CREATE_OPTIONS = {
  with: { type: "string", multiple: true },
  model: { type: "string" },
  config: { type: "string" },
  keep: { type: "string", multiple: true },
  drop: { type: "string", multiple: true },
  answer: { type: "string", multiple: true },
  defaults: { type: "boolean" },
  overwrite: { type: "boolean" },
  "allow-code": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

const RULES_OPTIONS = {
  with: { type: "string", multiple: true },
  model: { type: "string" },
  config: { type: "string" },
  confirm: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

const PLAY_OPTIONS = {
  with: { type: "string", multiple: true },
  agree: { type: "string", multiple: true },
  host: { type: "string" },
  keeper: { type: "string" },
  judge: { type: "string" },
  config: { type: "string" },
  save: { type: "string" },
  as: { type: "string" },
  say: { type: "string", multiple: true },
  language: { type: "string" },
  "allow-code": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

const TRIAL_OPTIONS = {
  host: { type: "string" },
  keeper: { type: "string" },
  judge: { type: "string" },
  config: { type: "string" },
  out: { type: "string" },
  runs: { type: "string" },
  parallel: { type: "string" },
  "max-calls": { type: "string" },
  yes: { type: "boolean" },
  score: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

export interface CliResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

const ok = (stdout: string): CliResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (msg: string): CliResult => ({
  exitCode: 1,
  stdout: "",
  stderr: `${msg}\n${USAGE}`,
});

function parseCommand<T extends NonNullable<ParseArgsConfig["options"]>>(
  args: readonly string[],
  options: T,
) {
  try {
    const parsed = parseArgs({
      args: [...args],
      options,
      allowPositionals: true,
      strict: true,
    });
    if ((parsed.values as { help?: boolean }).help) {
      return { ok: false as const, result: ok(USAGE) };
    }
    return {
      ok: true as const,
      values: parsed.values,
      positionals: parsed.positionals,
    };
  } catch (err) {
    return {
      ok: false as const,
      result: fail(err instanceof Error ? err.message : String(err)),
    };
  }
}

export async function runCli(argv: readonly string[]): Promise<CliResult> {
  const [cmd, ...rest] = argv;
  if (!cmd) return { exitCode: 1, stdout: "", stderr: USAGE };
  if (cmd === "-h" || cmd === "--help") return ok(USAGE);

  if (cmd === "check") return runCheckCmd(rest);
  if (cmd === "create") return runCreateCmd(rest);
  if (cmd === "rules") return runRulesCmd(rest);
  if (cmd === "play") return runPlayCmd(rest);
  if (cmd === "trial") return runTrialCmd(rest);
  return fail(`Unknown command: ${cmd}`);
}

async function runCreateCmd(args: readonly string[]): Promise<CliResult> {
  const parsed = parseCommand(args, CREATE_OPTIONS);
  if (!parsed.ok) return parsed.result;
  if (parsed.positionals.length !== 1)
    return fail("covel create takes exactly one package directory");

  const term = createTerminalCreateIO();
  try {
    const res = await runCreate({
      dir: parsed.positionals[0]!,
      withDirs: parsed.values.with,
      modelSlot: parsed.values.model,
      configPath: parsed.values.config,
      keep: parsed.values.keep,
      drop: parsed.values.drop,
      answer: parsed.values.answer,
      defaults: parsed.values.defaults,
      overwrite: parsed.values.overwrite,
      allowCode: parsed.values["allow-code"],
      io: term.io,
    });
    return { exitCode: res.exitCode, stdout: "", stderr: "" };
  } finally {
    term.close();
  }
}

async function runRulesCmd(args: readonly string[]): Promise<CliResult> {
  const parsed = parseCommand(args, RULES_OPTIONS);
  if (!parsed.ok) return parsed.result;
  if (parsed.positionals.length !== 1)
    return fail("covel rules takes exactly one package directory");

  const res = await runRules({
    dir: parsed.positionals[0]!,
    withDirs: parsed.values.with,
    modelSlot: parsed.values.model,
    configPath: parsed.values.config,
    confirm: parsed.values.confirm,
  });
  return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
}

async function runCheckCmd(args: readonly string[]): Promise<CliResult> {
  const parsed = parseCommand(args, CHECK_OPTIONS);
  if (!parsed.ok) return parsed.result;
  if (parsed.positionals.length === 0)
    return fail("Provide at least one package directory");

  const withDirs = parsed.values.with ?? [];
  let res = checkPackages(parsed.positionals, withDirs);
  // Code of a package that is broken anyway need not run.
  if (parsed.values["allow-code"] && res.exitCode === 0) {
    try {
      const entries = [...parsed.positionals, ...withDirs].map((dir) => ({
        dir,
        pkg: loadPackage(readPackageDir(dir)),
      }));
      const code = await loadPackageCode(entries, { allowCode: true });
      res = checkPackages(parsed.positionals, withDirs, code);
    } catch (err) {
      return { exitCode: 1, stdout: "", stderr: errorText(err) };
    }
  }
  return { exitCode: res.exitCode, stdout: res.output, stderr: "" };
}

async function runPlayCmd(args: readonly string[]): Promise<CliResult> {
  const parsed = parseCommand(args, PLAY_OPTIONS);
  if (!parsed.ok) return parsed.result;
  if (parsed.positionals.length !== 1)
    return fail("covel play takes exactly one package directory");

  const res = await runPlay({
    dir: parsed.positionals[0]!,
    withDirs: parsed.values.with,
    agree: parsed.values.agree,
    hostSlot: parsed.values.host,
    keeperSlot: parsed.values.keeper,
    judgeSlot: parsed.values.judge,
    configPath: parsed.values.config,
    savePath: parsed.values.save,
    say: parsed.values.say,
    playAs: parsed.values.as,
    language: parsed.values.language,
    allowCode: parsed.values["allow-code"],
  });
  return { exitCode: res.exitCode, stdout: "", stderr: "" };
}

async function runTrialCmd(args: readonly string[]): Promise<CliResult> {
  const parsed = parseCommand(args, TRIAL_OPTIONS);
  if (!parsed.ok) return parsed.result;

  if (parsed.values.score) {
    const res = runTrialScore(parsed.values.score);
    return res.exitCode === 0
      ? ok(res.output)
      : { exitCode: 1, stdout: "", stderr: res.output };
  }
  if (parsed.positionals.length !== 1)
    return fail("covel trial takes one trial YAML file (or --score <dir>)");
  if (!parsed.values.host || !parsed.values.keeper || !parsed.values.out) {
    return fail(
      "covel trial requires --host <slot>, --keeper <slot>, and --out <dir>",
    );
  }

  const runs = parseOptionalInt(parsed.values.runs, "--runs");
  if (typeof runs === "string") return fail(runs);
  const parallel = parseOptionalInt(parsed.values.parallel, "--parallel");
  if (typeof parallel === "string") return fail(parallel);
  const maxCalls = parseOptionalInt(parsed.values["max-calls"], "--max-calls");
  if (typeof maxCalls === "string") return fail(maxCalls);

  let streamed = false;
  try {
    const res = await runTrial({
      file: parsed.positionals[0]!,
      hostSlot: parsed.values.host,
      keeperSlot: parsed.values.keeper,
      judgeSlot: parsed.values.judge,
      configPath: parsed.values.config,
      outDir: parsed.values.out,
      runs,
      parallel,
      maxCalls,
      yes: parsed.values.yes,
      print: parsed.values.yes
        ? (text) => {
            streamed = true;
            console.log(text);
          }
        : undefined,
    });
    if (streamed) return { exitCode: res.exitCode, stdout: "", stderr: "" };
    return {
      exitCode: res.exitCode,
      stdout: res.exitCode === 0 ? res.output : "",
      stderr: res.exitCode === 1 ? res.output : "",
    };
  } catch (err) {
    return { exitCode: 1, stdout: "", stderr: errorText(err) };
  }
}

function parseOptionalInt(
  raw: string | undefined,
  flag: string,
): number | undefined | string {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1)
    return `${flag} must be a positive integer`;
  return Number(raw);
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const res = await runCli(process.argv.slice(2));
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exitCode = res.exitCode;
}
