/**
 * Trial harness (`covel trial`): compares arms across multi-turn games with a
 * shared --max-calls hard cap, crash-safe per-game resume, and --yes guard.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  buildLibrary,
  loadPackage,
  openGame,
  type Library,
  type Model,
} from "@covel/core";
import { formatProblem } from "./check.js";
import {
  codePackageNotice,
  loadPackageCode,
  type PackageWithDir,
} from "./load-code.js";
import { modelFromSlot } from "./model.js";
import { readPackageDir } from "./read-dir.js";
import { jsonlStore } from "./store.js";
import {
  formatScoreReport,
  formatSummaryTable,
  renderTurnsMarkdown,
  scoreTrialDir,
  summarizeTrial,
  type TrialSummary,
} from "./trial-score.js";
import {
  buildTurnRecord,
  MaxCallsError,
  wrapTrialModel,
  type CallCounter,
  type GameMetrics,
  type RecordedCall,
  type TurnRecord,
} from "./trial-traffic.js";

export const DEFAULT_MAX_CALLS = 450;

export interface TrialSpec {
  readonly name: string;
  readonly language?: string;
  readonly arms: Readonly<Record<string, readonly string[]>>;
  readonly lines: readonly string[];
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
      const fromFile = path.resolve(baseDir, d);
      return existsSync(fromFile) ? fromFile : path.resolve(process.cwd(), d);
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

  const spec = loadTrialSpec(options.file);
  const armNames = Object.keys(spec.arms);
  const loadedArms = new Map<string, PackageWithDir[]>();
  const codePackages: PackageWithDir[] = [];
  const seenCodeDirs = new Set<string>();
  for (const arm of armNames) {
    const entries = spec.arms[arm]!.map((dir) => ({
      dir,
      pkg: loadPackage(readPackageDir(dir)),
    }));
    loadedArms.set(arm, entries);
    for (const e of entries) {
      if (e.pkg.hasCode && e.pkg.info && !seenCodeDirs.has(e.dir)) {
        seenCodeDirs.add(e.dir);
        codePackages.push(e);
      }
    }
  }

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

  const planLines = [
    `Trial: ${spec.name}`,
    `Arms: ${armNames.map((a) => `${a} (${runs} ${runs === 1 ? "run" : "runs"})`).join(", ")} — ${jobs.length} games total (${spec.lines.length} player lines each)`,
    `Slots: host=${options.hostSlot}, keeper=${options.keeperSlot}`,
    `Max model calls: ${maxCalls}`,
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

  const sharedModels = options.createModels
    ? undefined
    : buildSlotModels(options.hostSlot, options.keeperSlot, options.configPath);
  const counter: CallCounter = { count: 0, max: maxCalls, stopped: false };
  const results = new Map<string, GameMetrics>(existing);
  const pending = jobs.filter((j) => !existing.has(j.runDir));

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < pending.length && !counter.stopped) {
      const job = pending[cursor++]!;
      const models = options.createModels
        ? options.createModels({ arm: job.arm, run: job.run })
        : sharedModels!;
      results.set(
        job.runDir,
        await runOneGame({
          spec,
          arm: job.arm,
          run: job.run,
          runDir: job.runDir,
          library: libraries.get(job.arm)!,
          models,
          counter,
          random: options.random,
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
    hostSlot: options.hostSlot,
    keeperSlot: options.keeperSlot,
    runsRequested: runs,
    maxCalls,
    totalModelCalls: counter.count,
    stoppedByMaxCalls: counter.stopped,
    armNames,
    games,
  });

  mkdirSync(options.outDir, { recursive: true });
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
    const errors = lib.problems.filter((p) => p.level === "error");
    if (errors.length > 0 || !lib.start) {
      const dirByPkg = new Map(
        entries
          .filter((e) => e.pkg.info)
          .map((e) => [e.pkg.info!.id, e.dir] as const),
      );
      const msgs = errors.map((p) =>
        formatProblem(p, p.package ? dirByPkg.get(p.package) : undefined),
      );
      if (!lib.start) msgs.push(`Arm "${arm}" has no valid start item.`);
      return msgs.join("\n");
    }
    libraries.set(arm, lib);
  }
  return libraries;
}

function buildSlotModels(
  hostSlot: string,
  keeperSlot: string,
  configPath?: string,
): { readonly host: Model; readonly keeper: Model } {
  const host = modelFromSlot(hostSlot, configPath);
  const keeper =
    keeperSlot === hostSlot ? host : modelFromSlot(keeperSlot, configPath);
  return { host, keeper };
}

async function runOneGame(params: {
  readonly spec: TrialSpec;
  readonly arm: string;
  readonly run: number;
  readonly runDir: string;
  readonly library: Library;
  readonly models: { readonly host: Model; readonly keeper: Model };
  readonly counter: CallCounter;
  readonly random?: () => number;
}): Promise<GameMetrics> {
  const { spec, arm, run, runDir, library, counter } = params;
  // Reset any partial leftover from an earlier crashed attempt of this game.
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });

  const store = jsonlStore(path.join(runDir, "game.jsonl"));
  const gameId = `${arm}-run-${run}`;
  const calls: RecordedCall[] = [];
  let activeTurn = 1;
  let turnCapped = false;
  const wrap = (role: "host" | "keeper", inner: Model) =>
    wrapTrialModel({
      role,
      inner,
      counter,
      calls,
      getTurn: () => activeTurn,
      onCapped: () => {
        turnCapped = true;
      },
    });

  const game = await openGame({
    id: gameId,
    library,
    store,
    models: {
      host: wrap("host", params.models.host),
      keeper: wrap("keeper", params.models.keeper),
    },
    language: spec.language,
    random: params.random,
  });

  const turns: TurnRecord[] = [];
  let stoppedByMaxCalls = false;
  let fatalError: string | undefined;
  const steps: (string | undefined)[] = [undefined, ...spec.lines];

  for (let i = 0; i < steps.length; i++) {
    activeTurn = i + 1;
    turnCapped = false;
    const playerLine = steps[i];
    const callStart = calls.length;
    const t0 = Date.now();
    let story = "";
    let storyMs = 0;
    let settledOk = false;
    let turnNum = activeTurn;
    let turnErr: string | undefined;
    try {
      const res = playerLine
        ? await game.play([{ text: playerLine }])
        : await game.start();
      turnNum = res.turn;
      story = res.story;
      storyMs = Date.now() - t0;
      settledOk = (await res.settled).ok;
      if (turnCapped) turnErr = `Reached --max-calls limit (${counter.max})`;
    } catch (err) {
      storyMs = Date.now() - t0;
      turnErr = err instanceof Error ? err.message : String(err);
      fatalError = turnErr;
      if (err instanceof MaxCallsError) turnCapped = true;
    }
    const settledMs = Date.now() - t0;
    const { entries } = await store.read(gameId);
    turns.push(
      buildTurnRecord({
        turn: turnNum,
        playerLine,
        ok: turnErr === undefined,
        error: turnErr,
        story,
        storyMs,
        settledMs,
        turnCalls: calls.slice(callStart),
        entries,
        settledOk,
      }),
    );
    if (turnCapped || counter.stopped) stoppedByMaxCalls = true;
    if (stoppedByMaxCalls || fatalError !== undefined) break;
  }

  const complete = !stoppedByMaxCalls && fatalError === undefined;
  const metrics: GameMetrics = {
    arm,
    run,
    complete,
    ...(stoppedByMaxCalls ? { stoppedByMaxCalls: true } : {}),
    ...(fatalError ? { error: fatalError } : {}),
    turns,
  };
  writeFileSync(
    path.join(runDir, "turns.md"),
    renderTurnsMarkdown(spec.name, arm, run, turns),
    "utf-8",
  );
  if (complete) {
    writeJsonAtomic(
      path.join(runDir, "metrics.json"),
      `${JSON.stringify(metrics, null, 2)}\n`,
    );
  }
  return metrics;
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

function writeJsonAtomic(target: string, content: string): void {
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf-8");
  renameSync(tmp, target);
}
