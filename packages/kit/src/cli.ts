#!/usr/bin/env node
/** CLI entry point for `covel check <dir>... [--with <dir>]...`. */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkPackages } from "./check.js";

const USAGE = "Usage: covel check <dir>... [--with <dir>]...";

export interface CliResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

const fail = (msg: string): CliResult => ({
  exitCode: 1,
  stdout: "",
  stderr: `${msg}\n${USAGE}`,
});

export function runCli(argv: readonly string[]): CliResult {
  const [cmd, ...rest] = argv;
  if (!cmd) return { exitCode: 1, stdout: "", stderr: USAGE };
  if (cmd === "-h" || cmd === "--help")
    return { exitCode: 0, stdout: USAGE, stderr: "" };
  if (cmd !== "check") return fail(`Unknown command: ${cmd}`);

  const targets: string[] = [];
  const withDirs: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--with") {
      const next = rest[i + 1];
      if (!next || next.startsWith("--"))
        return fail("--with requires a directory");
      withDirs.push(next);
      i += 1;
    } else if (arg.startsWith("--with=")) {
      const dir = arg.slice("--with=".length);
      if (!dir) return fail("--with requires a directory");
      withDirs.push(dir);
    } else if (arg === "-h" || arg === "--help") {
      return { exitCode: 0, stdout: USAGE, stderr: "" };
    } else if (arg.startsWith("-")) {
      return fail(`Unknown option: ${arg}`);
    } else {
      targets.push(arg);
    }
  }

  if (targets.length === 0)
    return fail("Provide at least one package directory");

  const result = checkPackages(targets, withDirs);
  return { exitCode: result.exitCode, stdout: result.output, stderr: "" };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const res = runCli(process.argv.slice(2));
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exitCode = res.exitCode;
}
