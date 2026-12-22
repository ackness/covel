/**
 * Trial harness (`covel trial`): validates trial specs, packages, slots, and
 * setup.json on dry run, then schedules games across arms with a persistent
 * calls.log --max-calls cap and crash-safe resume.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  buildLibrary,
  loadPackage,
  type Library,
  type Model,
} from "@covel/core";
import { formatProblem } from "./check.js";
import {
  codePackageNotice,
  loadPackageCode,
  type PackageWithDir,
} from "./load-code.js";
import { inspectSlot, type SlotTarget } from "./model.js";
import { readPackageDir } from "./read-dir.js";
import { runTrialGame, writeJsonAtomic } from "./trial-game.js";
import {
  formatScoreReport,
  formatSummaryTable,
  scoreTrialDir,
  summarizeTrial,
  type TrialSummary,
} from "./trial-score.js";
import {
  MaxCallsError,
  type CallCounter,
  type CallMeta,
  type GameMetrics,
} from "./trial-traffic.js";

export const DEFAULT_MAX_CALLS = 450;

export interface TrialSpec {
  readonly name: string;
  readonly language?: string;
  readonly arms: Readonly<Record<string, readonly string[]>>;
  readonly lines: readonly string[];
}

export interface TrialSetup {
  readonly trialContent: string;
  readonly host: SlotTarget;
  readonly keeper: SlotTarget;
  /** SHA-256 over relative path and bytes of every file in each arm's packages. */
  readonly packages: Readonly<Record<string, string>>;
}

export interface TrialOptions {
  readonly file: string;
  readonly hostSlot: string;
  readonly keeperSlot: string;
  readonly outDir: string;
  readonly configPath?: string;
  readonly runs?: number;
  readonly parallel?: number;
  readonly maxCalls?: number;
  readonly yes?: boolean;
  /** Injected model factory for tests (never touches real providers). */
  readonly createModels?: (ctx: {
    readonly arm: string;
    readonly run: number;
    readonly onHostRequest: () => void;
    readonly onKeeperRequest: () => void;
  }) => { readonly host: Model; readonly keeper: Model };
  readonly random?: () => number;
}

export interface TrialRunResult {
  readonly exitCode: 0 | 1;
  readonly output: string;
  readonly summary?: TrialSummary;
}

export function loadTrialSpec(filePath: string): TrialSpec {
  const abs = path.resolve(filePath);
  const raw = parseYaml(readFileSync(abs, "utf-8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error(`Trial file must be a YAML mapping: ${filePath}`);
  const rec = raw as Record<string, unknown>;
  const name =
    typeof rec.name === "string" && rec.name.trim()
      ? rec.name.trim()
      : path.basename(abs, path.extname(abs));
  const language =
    typeof rec.language === "string" && rec.language.trim()
      ? rec.language.trim()
      : undefined;
  if (!rec.arms || typeof rec.arms !== "object" || Array.isArray(rec.arms))
    throw new Error(`Trial file must define "arms": ${filePath}`);

  const baseDir = path.dirname(abs);
  const arms: Record<string, string[]> = {};
  for (const [armName, dirs] of Object.entries(
    rec.arms as Record<string, unknown>,
  )) {
    if (!Array.isArray(dirs) || dirs.length === 0)
      throw new Error(`Trial arm "${armName}" needs at least one package path`);
    arms[armName] = dirs.map((d) => {
      if (typeof d !== "string" || !d.trim())
        throw new Error(`Trial arm "${armName}" has an invalid package path`);
      return path.resolve(baseDir, d);
    });
  }
  if (Object.keys(arms).length === 0)
    throw new Error(`Trial file defines no arms: ${filePath}`);
  if (
    !Array.isArray(rec.lines) ||
    rec.lines.length === 0 ||
    !rec.lines.every((l) => typeof l === "string" && l.trim().length > 0)
  )
    throw new Error(`Trial file must define non-empty "lines": ${filePath}`);
  return { name, language, arms, lines: rec.lines as string[] };
}

export async function runTrial(options: TrialOptions): Promise<TrialRunResult> {
  const runs = options.runs ?? 1;
  const parallel = options.parallel ?? 1;
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
  for (const [flag, val] of [
    ["--runs", runs],
    ["--parallel", parallel],
    ["--max-calls", maxCalls],
  ] as const) {
    if (!Number.isInteger(val) || val < 1)
      return { exitCode: 1, output: `${flag} must be a positive integer` };
  }

  const absFile = path.resolve(options.file);
  const trialContent = readFileSync(absFile, "utf-8");
  const spec = loadTrialSpec(absFile);
  const armNames = Object.keys(spec.arms);

  const loadedArms = new Map<string, PackageWithDir[]>();
  const codePackages: PackageWithDir[] = [];
  const seenCodeDirs = new Set<string>();
  const checkErrors: string[] = [];

  for (const arm of armNames) {
    const entries: PackageWithDir[] = [];
    for (const dir of spec.arms[arm]!) {
      try {
        entries.push({ dir, pkg: loadPackage(readPackageDir(dir)) });
      } catch (err) {
        checkErrors.push(
          `${dir} ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    loadedArms.set(arm, entries);
    for (const e of entries) {
      if (e.pkg.hasCode && e.pkg.info && !seenCodeDirs.has(e.dir)) {
        seenCodeDirs.add(e.dir);
        codePackages.push(e);
      }
    }
    // Validate packages statically during dry run too (never executes code/).
    const lib = buildLibrary(
      entries.map((e) => e.pkg),
      { code: "unchecked" },
    );
    checkErrors.push(...collectLibraryErrors(arm, entries, lib));
  }

  const slotTargets = resolveSlotTargets(options, checkErrors);
  if (checkErrors.length > 0 || !slotTargets) {
    return { exitCode: 1, output: checkErrors.join("\n") };
  }

  const setup: TrialSetup = {
    trialContent,
    host: slotTargets.host,
    keeper: slotTargets.keeper,
    packages: hashArmPackages(spec.arms),
  };
  const setupPath = path.join(options.outDir, "setup.json");
  const setupErr = checkExistingSetup(setupPath, setup);
  if (setupErr) return { exitCode: 1, output: setupErr };

  const jobs = armNames.flatMap((arm) =>
    Array.from({ length: runs }, (_, i) => ({
      arm,
      run: i + 1,
      runDir: path.join(options.outDir, arm, `run-${i + 1}`),
    })),
  );
  const existing = new Map<string, GameMetrics>();
  for (const job of jobs) {
    const cached = readCompletedMetrics(job.runDir);
    if (cached) existing.set(job.runDir, cached);
  }
  const callsLogPath = path.join(options.outDir, "calls.log");
  const priorCalls = countLogLines(callsLogPath);

  const planLines = [
    `Trial: ${spec.name}`,
    `Arms: ${armNames.map((a) => `${a} (${runs} ${runs === 1 ? "run" : "runs"})`).join(", ")} — ${jobs.length} games total (${spec.lines.length} player lines each)`,
    `Slots: host=${setup.host.slot} (${setup.host.provider}/${setup.host.model}), keeper=${setup.keeper.slot} (${setup.keeper.provider}/${setup.keeper.model})`,
    priorCalls > 0
      ? `Max model calls: ${maxCalls} (${priorCalls} already used)`
      : `Max model calls: ${maxCalls}`,
    `Output: ${options.outDir}`,
  ];
  if (existing.size > 0) {
    planLines.push(
      `Resume: ${existing.size} completed ${existing.size === 1 ? "game" : "games"} will be reused, ${jobs.length - existing.size} to run`,
    );
  }
  if (codePackages.length > 0) planLines.push(codePackageNotice(codePackages));

  if (!options.yes) {
    planLines.push("Pass --yes to start.");
    return { exitCode: 0, output: planLines.join("\n") };
  }

  const libraries = await buildArmLibraries(loadedArms);
  if (typeof libraries === "string") return { exitCode: 1, output: libraries };

  mkdirSync(options.outDir, { recursive: true });
  if (!existsSync(setupPath)) {
    writeJsonAtomic(setupPath, `${JSON.stringify(setup, null, 2)}\n`);
  }

  const results = new Map<string, GameMetrics>(existing);
  const pending = jobs.filter((j) => !existing.has(j.runDir));
  const counter: CallCounter = {
    count: priorCalls,
    max: maxCalls,
    stopped: pending.length > 0 && priorCalls >= maxCalls,
    take(meta: CallMeta) {
      if (this.count >= this.max) {
        this.stopped = true;
        throw new MaxCallsError(this.max);
      }
      this.count += 1;
      appendFileSync(
        callsLogPath,
        `${JSON.stringify({ ts: new Date().toISOString(), ...meta })}\n`,
        "utf-8",
      );
    },
  };

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < pending.length && !counter.stopped) {
      const job = pending[cursor++]!;
      results.set(
        job.runDir,
        await runTrialGame({
          trialName: spec.name,
          language: spec.language,
          lines: spec.lines,
          arm: job.arm,
          run: job.run,
          runDir: job.runDir,
          library: libraries.get(job.arm)!,
          modelsConfig: options,
          counter,
        }),
      );
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(parallel, Math.max(1, pending.length)) },
      () => worker(),
    ),
  );

  const games = jobs
    .map((j) => results.get(j.runDir))
    .filter((g): g is GameMetrics => g !== undefined);
  const summary = summarizeTrial({
    trial: spec.name,
    host: setup.host,
    keeper: setup.keeper,
    runsRequested: runs,
    maxCalls,
    totalModelCalls: counter.count,
    stoppedByMaxCalls: counter.stopped,
    armNames,
    games,
  });
  writeJsonAtomic(
    path.join(options.outDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  return {
    exitCode: counter.stopped ? 1 : 0,
    output: [...planLines, "", formatSummaryTable(summary)].join("\n"),
    summary,
  };
}

export function runTrialScore(dir: string): {
  readonly exitCode: 0 | 1;
  readonly output: string;
} {
  try {
    return { exitCode: 0, output: formatScoreReport(scoreTrialDir(dir)) };
  } catch (err) {
    return {
      exitCode: 1,
      output: err instanceof Error ? err.message : String(err),
    };
  }
}

function resolveSlotTargets(
  options: TrialOptions,
  errors: string[],
): { readonly host: SlotTarget; readonly keeper: SlotTarget } | undefined {
  let host: SlotTarget | undefined;
  let keeper: SlotTarget | undefined;
  try {
    host = inspectSlot(options.hostSlot, options.configPath);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  try {
    keeper = inspectSlot(options.keeperSlot, options.configPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!errors.includes(msg)) errors.push(msg);
  }
  return host && keeper ? { host, keeper } : undefined;
}

function hashArmPackages(
  arms: Readonly<Record<string, readonly string[]>>,
): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const [arm, dirs] of Object.entries(arms)) {
    const hash = createHash("sha256");
    for (let i = 0; i < dirs.length; i++) {
      const root = path.resolve(dirs[i]!);
      hash.update(`pkg:${i}\0`);
      const walk = (absDir: string, relDir: string): void => {
        const names = readdirSync(absDir).sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        for (const name of names) {
          if (name.startsWith(".")) continue;
          const full = path.join(absDir, name);
          const rel = relDir ? `${relDir}/${name}` : name;
          const stat = lstatSync(full);
          if (stat.isDirectory()) {
            walk(full, rel);
          } else if (stat.isFile()) {
            const bytes = readFileSync(full);
            hash.update(`${rel}\0${bytes.length}\0`);
            hash.update(bytes);
          }
        }
      };
      walk(root, "");
    }
    digests[arm] = hash.digest("hex");
  }
  return digests;
}

function checkExistingSetup(
  setupPath: string,
  current: TrialSetup,
): string | undefined {
  if (!existsSync(setupPath)) return undefined;
  let saved: TrialSetup;
  try {
    saved = JSON.parse(readFileSync(setupPath, "utf-8")) as TrialSetup;
  } catch {
    return `Cannot read existing ${setupPath}; use a new --out directory.`;
  }
  const diffs: string[] = [];
  if (saved.trialContent !== current.trialContent) diffs.push("trial file");
  if (
    saved.host?.slot !== current.host.slot ||
    saved.host?.provider !== current.host.provider ||
    saved.host?.model !== current.host.model
  ) {
    diffs.push(
      `host (${saved.host?.slot} ${saved.host?.provider}/${saved.host?.model} vs ${current.host.slot} ${current.host.provider}/${current.host.model})`,
    );
  }
  if (
    saved.keeper?.slot !== current.keeper.slot ||
    saved.keeper?.provider !== current.keeper.provider ||
    saved.keeper?.model !== current.keeper.model
  ) {
    diffs.push(
      `keeper (${saved.keeper?.slot} ${saved.keeper?.provider}/${saved.keeper?.model} vs ${current.keeper.slot} ${current.keeper.provider}/${current.keeper.model})`,
    );
  }
  const armKeys = new Set([
    ...Object.keys(saved.packages ?? {}),
    ...Object.keys(current.packages),
  ]);
  const changedArms = [...armKeys].filter(
    (arm) => saved.packages?.[arm] !== current.packages[arm],
  );
  if (changedArms.length > 0) {
    diffs.push(`packages (${changedArms.join(", ")})`);
  }
  return diffs.length === 0
    ? undefined
    : `Output directory setup differs (${diffs.join("; ")}); use a new --out directory.`;
}

function collectLibraryErrors(
  arm: string,
  entries: readonly PackageWithDir[],
  lib: Library,
): string[] {
  const errors = lib.problems.filter((p) => p.level === "error");
  const dirByPkg = new Map(
    entries
      .filter((e) => e.pkg.info)
      .map((e) => [e.pkg.info!.id, e.dir] as const),
  );
  const msgs = errors.map((p) =>
    formatProblem(p, p.package ? dirByPkg.get(p.package) : undefined),
  );
  if (!lib.start) msgs.push(`Arm "${arm}" has no valid start item.`);
  return msgs;
}

async function buildArmLibraries(
  loadedArms: ReadonlyMap<string, PackageWithDir[]>,
): Promise<Map<string, Library> | string> {
  const libraries = new Map<string, Library>();
  for (const [arm, entries] of loadedArms) {
    // --yes explicitly accepts the printed plan, including listed code/ packages.
    const code = await loadPackageCode(entries, { allowCode: true });
    const lib = buildLibrary(
      entries.map((e) => e.pkg),
      { code },
    );
    const errors = collectLibraryErrors(arm, entries, lib);
    if (errors.length > 0) return errors.join("\n");
    libraries.set(arm, lib);
  }
  return libraries;
}

function countLogLines(filePath: string): number {
  if (!existsSync(filePath)) return 0;
  return readFileSync(filePath, "utf-8")
    .split("\n")
    .filter((l) => l.trim().length > 0).length;
}

function readCompletedMetrics(runDir: string): GameMetrics | undefined {
  const file = path.join(runDir, "metrics.json");
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as GameMetrics;
    return parsed?.complete === true ? parsed : undefined;
  } catch {
    return undefined;
  }
}
