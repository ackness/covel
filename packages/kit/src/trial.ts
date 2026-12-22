/**
 * Trial harness (`covel trial`): validates specs, packages, slots, directory
 * integrity, and setup.json on dry run; locks the output directory under --yes,
 * prints the plan before importing code/, enforces calls.log --max-calls and
 * fatal provider stops, and resumes cleanly without paying twice.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  buildLibrary,
  loadPackage,
  openGame,
  type DecisionModel,
  type Library,
  type LoadedPackage,
  type Model,
  type OpeningPlayer,
  type PackageCode,
} from "@covel/core";
import { formatProblem } from "./check.js";
import {
  codeEntryError,
  codePackageNotice,
  loadPackageCode,
  type PackageWithDir,
} from "./load-code.js";
import { lockFile, type FileLock } from "./lock.js";
import { inspectJudgeSlot, inspectSlot, type SlotTarget } from "./model.js";
import { readPackageDir } from "./read-dir.js";
import { ephemeralStore } from "./store.js";
import {
  agreeArmExtensions,
  runTrialGame,
  writeJsonAtomic,
} from "./trial-game.js";
import {
  formatScoreReport,
  formatSummaryTable,
  scoreTrialDir,
  summarizeTrial,
  type TrialSummary,
} from "./trial-score.js";
import {
  TrialStoppedError,
  type CallCounter,
  type CallMeta,
  type GameMetrics,
} from "./trial-traffic.js";

export const DEFAULT_MAX_CALLS = 450;
const ARM_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export interface TrialSpec {
  readonly name: string;
  readonly language?: string;
  readonly arms: Readonly<Record<string, readonly string[]>>;
  readonly lines: readonly string[];
  /** Who the player plays; without it nobody in the game is the player's. */
  readonly player?: OpeningPlayer;
}

export interface TrialSetup {
  readonly trialContent: string;
  readonly host: SlotTarget;
  readonly keeper: SlotTarget;
  readonly judge: SlotTarget;
  /** SHA-256 over relative path and raw bytes of every file in each arm's packages. */
  readonly packages: Readonly<Record<string, string>>;
}

export interface TrialOptions {
  readonly file: string;
  readonly hostSlot: string;
  readonly keeperSlot: string;
  readonly judgeSlot?: string;
  readonly outDir: string;
  readonly configPath?: string;
  readonly runs?: number;
  readonly parallel?: number;
  readonly maxCalls?: number;
  readonly yes?: boolean;
  /** Called immediately with plan/code notice before any code import or model call. */
  readonly print?: (text: string) => void;
  readonly createModels?: (ctx: {
    readonly arm: string;
    readonly run: number;
    readonly onHostRequest: () => void;
    readonly onKeeperRequest: () => void;
    readonly onJudgeRequest: () => void;
  }) => {
    readonly host: Model;
    readonly keeper: Model;
    readonly judge?: Model | DecisionModel;
  };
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
    if (!ARM_NAME_RE.test(armName))
      throw new Error(
        `Invalid arm name "${armName}": must match ${ARM_NAME_RE.source}`,
      );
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
  return {
    name,
    language,
    arms,
    lines: rec.lines as string[],
    player: readPlayer(rec.player, filePath),
  };
}

function readPlayer(raw: unknown, filePath: string): OpeningPlayer | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") return { character: raw };
  const { name, text } = (raw ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || !name.trim() || typeof text !== "string")
    throw new Error(
      `Trial "player" must be a playable character or have a "name" and a "text": ${filePath}`,
    );
  return { name: name.trim(), text };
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
      if (e.pkg.hasCode && e.pkg.info && e.pkg.info.kind !== "world") {
        const codeErr = codeEntryError(e.dir, e.pkg.info.id);
        if (codeErr) checkErrors.push(`${e.dir} ${codeErr}`);
      }
    }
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
    judge: slotTargets.judge,
    packages: hashArmPackages(spec.arms),
  };

  let lock: FileLock | undefined;
  try {
    if (options.yes) lock = lockFile(options.outDir);

    const setupPath = path.join(options.outDir, "setup.json");
    const callsLogPath = path.join(options.outDir, "calls.log");
    const dirErr =
      checkOutDirIntegrity(options.outDir, setupPath, callsLogPath) ??
      checkExistingSetup(setupPath, setup);
    if (dirErr) return { exitCode: 1, output: dirErr };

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
    const pending = jobs.filter((j) => !existing.has(j.runDir));
    const ledger = readCallsLog(callsLogPath);
    const pendingArms = new Set(pending.map((j) => j.arm));
    const codePackages = uniqueCodePackages(loadedArms, pendingArms);

    const planLines = [
      `Trial: ${spec.name}`,
      `Arms: ${armNames.map((a) => `${a} (${runs} ${runs === 1 ? "run" : "runs"})`).join(", ")} — ${jobs.length} games total (${spec.lines.length} player lines each)`,
      `Slots: host=${fmtSlot(setup.host)}, keeper=${fmtSlot(setup.keeper)}, judge=${fmtSlot(setup.judge)}`,
      ledger.total > 0
        ? `Max model calls: ${maxCalls} (${ledger.total} already used)`
        : `Max model calls: ${maxCalls}`,
      `Output: ${options.outDir}`,
    ];
    if (existing.size > 0) {
      planLines.push(
        `Resume: ${existing.size} completed ${existing.size === 1 ? "game" : "games"} will be reused, ${pending.length} to run`,
      );
    }
    if (codePackages.length > 0)
      planLines.push(codePackageNotice(codePackages));

    if (!options.yes) {
      planLines.push("Pass --yes to start.");
      return { exitCode: 0, output: planLines.join("\n") };
    }

    const planText = planLines.join("\n");
    // Print the plan and code notice before importing any code or calling a model.
    options.print?.(planText);

    const initialStopped =
      pending.length > 0 && ledger.total >= maxCalls
        ? `call limit reached (${maxCalls})`
        : undefined;

    // Validate code imports, game opening, and extension consent BEFORE writing
    // setup.json or calling any model so a broken arm leaves --out clean.
    let armInputs: Map<string, ArmInput> | undefined;
    if (pending.length > 0 && !initialStopped) {
      const prepared = await prepareArmInputs(
        loadedArms,
        pendingArms,
        spec.language,
      );
      if (typeof prepared === "string") {
        options.print?.(prepared);
        return { exitCode: 1, output: prepared };
      }
      armInputs = prepared;
    }

    mkdirSync(options.outDir, { recursive: true });
    if (!existsSync(setupPath)) {
      writeJsonAtomic(setupPath, `${JSON.stringify(setup, null, 2)}\n`);
    }
    if (ledger.needsNewline) appendFileSync(callsLogPath, "\n", "utf-8");

    const counter: CallCounter = {
      count: ledger.total,
      max: maxCalls,
      stopped: initialStopped,
      stop(reason) {
        this.stopped ??= reason;
      },
      take(meta: CallMeta) {
        if (this.stopped) throw new TrialStoppedError(this.stopped);
        if (this.count >= this.max) {
          this.stopped = `call limit reached (${this.max})`;
          throw new TrialStoppedError(this.stopped);
        }
        this.count += 1;
        appendFileSync(
          callsLogPath,
          `${JSON.stringify({ ts: new Date().toISOString(), ...meta })}\n`,
          "utf-8",
        );
      },
    };

    const results = new Map<string, GameMetrics>(existing);
    let workerError: string | undefined;

    if (pending.length > 0 && !counter.stopped && armInputs) {
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < pending.length && !counter.stopped) {
          const job = pending[cursor++]!;
          const input = armInputs!.get(job.arm)!;
          try {
            results.set(
              job.runDir,
              await runTrialGame({
                trialName: spec.name,
                language: spec.language,
                lines: spec.lines,
                player: spec.player,
                arm: job.arm,
                run: job.run,
                runDir: job.runDir,
                packages: input.packages,
                code: input.code,
                modelsConfig: options,
                counter,
              }),
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            workerError ??= msg;
            counter.stop(`worker error: ${msg}`);
            break;
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(parallel, Math.max(1, pending.length)) },
          () => worker(),
        ),
      );
    }

    const finalLedger = readCallsLog(callsLogPath);
    const games = jobs
      .map((j) => results.get(j.runDir))
      .filter((g): g is GameMetrics => g !== undefined);
    const summary = summarizeTrial({
      trial: spec.name,
      host: setup.host,
      keeper: setup.keeper,
      judge: setup.judge,
      runsRequested: runs,
      maxCalls,
      totalModelCalls: finalLedger.total,
      callsByArm: finalLedger.byArm,
      judgeCallsByArm: finalLedger.judgeByArm,
      stopped: counter.stopped,
      armNames,
      games,
    });
    writeJsonAtomic(
      path.join(options.outDir, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );

    const table = formatSummaryTable(summary);
    const tail = workerError ? `${table}\nError: ${workerError}` : table;
    options.print?.(`\n${tail}`);
    return {
      exitCode: counter.stopped || workerError ? 1 : 0,
      output: `${planText}\n\n${tail}`,
      summary,
    };
  } finally {
    lock?.release();
  }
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

const fmtSlot = (s: SlotTarget | undefined) =>
  `${s?.slot} (${s?.provider}/${s?.model})`;
const fmtSlotDiff = (a: SlotTarget | undefined, b: SlotTarget) =>
  a?.protocol !== b.protocol
    ? `${fmtSlot(a)} [${a?.protocol ?? "unknown"}] vs ${fmtSlot(b)} [${b.protocol}]`
    : `${fmtSlot(a)} vs ${fmtSlot(b)}`;
const sameSlot = (a: SlotTarget | undefined, b: SlotTarget) =>
  a?.slot === b.slot &&
  a?.provider === b.provider &&
  a?.model === b.model &&
  a?.protocol === b.protocol;

function resolveSlotTargets(
  options: TrialOptions,
  errors: string[],
):
  | {
      readonly host: SlotTarget;
      readonly keeper: SlotTarget;
      readonly judge: SlotTarget;
    }
  | undefined {
  const get = (
    slot: string,
    inspect: typeof inspectSlot,
  ): SlotTarget | undefined => {
    try {
      return inspect(slot, options.configPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!errors.includes(msg)) errors.push(msg);
      return undefined;
    }
  };
  const host = get(options.hostSlot, inspectSlot);
  const keeper = get(options.keeperSlot, inspectSlot);
  const judgeSlot = options.judgeSlot ?? options.keeperSlot;
  const judge =
    judgeSlot === options.keeperSlot && keeper
      ? keeper
      : get(judgeSlot, inspectJudgeSlot);
  return host && keeper && judge ? { host, keeper, judge } : undefined;
}

function checkOutDirIntegrity(
  outDir: string,
  setupPath: string,
  callsLogPath: string,
): string | undefined {
  if (!existsSync(outDir)) return undefined;
  const entries = readdirSync(outDir);
  if (entries.length === 0) return undefined;
  if (!existsSync(setupPath)) {
    return `Output directory "${outDir}" is not empty and has no setup.json; use a new --out directory.`;
  }
  const hasGameFolders = entries.some((name) =>
    statSync(path.join(outDir, name)).isDirectory(),
  );
  if (hasGameFolders && !existsSync(callsLogPath)) {
    return `Output directory "${outDir}" has game folders but no calls.log; refusing to continue without a call ledger.`;
  }
  return undefined;
}

function hashArmPackages(
  arms: Readonly<Record<string, readonly string[]>>,
): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const [arm, dirs] of Object.entries(arms)) {
    const hash = createHash("sha256");
    for (let i = 0; i < dirs.length; i++) {
      hash.update(`pkg:${i}\0`);
      const walk = (absDir: string, relDir: string): void => {
        for (const name of readdirSync(absDir).sort()) {
          const full = path.join(absDir, name);
          const rel = relDir ? `${relDir}/${name}` : name;
          const stat = lstatSync(full);
          if (stat.isDirectory()) walk(full, rel);
          else if (stat.isFile()) {
            const bytes = readFileSync(full);
            hash.update(`${rel}\0${bytes.length}\0`);
            hash.update(bytes);
          }
        }
      };
      walk(path.resolve(dirs[i]!), "");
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
  if (!sameSlot(saved.host, current.host))
    diffs.push(`host (${fmtSlotDiff(saved.host, current.host)})`);
  if (!sameSlot(saved.keeper, current.keeper))
    diffs.push(`keeper (${fmtSlotDiff(saved.keeper, current.keeper)})`);
  if (!sameSlot(saved.judge, current.judge))
    diffs.push(`judge (${fmtSlotDiff(saved.judge, current.judge)})`);
  const changedArms = [
    ...new Set([
      ...Object.keys(saved.packages ?? {}),
      ...Object.keys(current.packages),
    ]),
  ].filter((arm) => saved.packages?.[arm] !== current.packages[arm]);
  if (changedArms.length > 0)
    diffs.push(`packages (${changedArms.join(", ")})`);
  return diffs.length === 0
    ? undefined
    : `Output directory setup differs (${diffs.join("; ")}); use a new --out directory.`;
}

function uniqueCodePackages(
  loadedArms: ReadonlyMap<string, PackageWithDir[]>,
  arms: ReadonlySet<string>,
): PackageWithDir[] {
  const out: PackageWithDir[] = [];
  const seen = new Set<string>();
  for (const arm of arms) {
    for (const e of loadedArms.get(arm) ?? []) {
      if (e.pkg.hasCode && e.pkg.info && !seen.has(e.dir)) {
        seen.add(e.dir);
        out.push(e);
      }
    }
  }
  return out;
}

function collectLibraryErrors(
  arm: string,
  entries: readonly PackageWithDir[],
  lib: Library,
): string[] {
  const dirByPkg = new Map(
    entries
      .filter((e) => e.pkg.info)
      .map((e) => [e.pkg.info!.id, e.dir] as const),
  );
  const msgs = lib.problems
    .filter((p) => p.level === "error")
    .map((p) =>
      formatProblem(p, p.package ? dirByPkg.get(p.package) : undefined),
    );
  if (!lib.start) msgs.push(`Arm "${arm}" has no valid start item.`);
  return msgs;
}

interface ArmInput {
  readonly packages: readonly LoadedPackage[];
  readonly code: ReadonlyMap<string, PackageCode>;
}

const preflightModel: Model = async () => {
  throw new Error("unexpected model call during trial preflight");
};

async function prepareArmInputs(
  loadedArms: ReadonlyMap<string, PackageWithDir[]>,
  neededArms: ReadonlySet<string>,
  language?: string,
): Promise<Map<string, ArmInput> | string> {
  const inputs = new Map<string, ArmInput>();
  for (const arm of neededArms) {
    const entries = loadedArms.get(arm) ?? [];
    let code: Map<string, PackageCode>;
    try {
      code = await loadPackageCode(entries, { allowCode: true });
    } catch (err) {
      return `Arm "${arm}": ${err instanceof Error ? err.message : String(err)}`;
    }
    const packages = entries.map((e) => e.pkg);
    const lib = buildLibrary(packages, { code });
    const errors = collectLibraryErrors(arm, entries, lib);
    if (errors.length > 0) return errors.join("\n");

    // Open each arm in memory with throwing models to catch replacement conflicts,
    // consent failures, or silently inactive packages before spending model calls.
    let probe;
    try {
      probe = await openGame({
        id: `probe-${arm}`,
        packages,
        code,
        store: ephemeralStore(),
        models: {
          host: preflightModel,
          keeper: preflightModel,
          judge: preflightModel,
        },
        language,
      });
    } catch (err) {
      return `Arm "${arm}" failed to open: ${err instanceof Error ? err.message : String(err)}`;
    }
    const agreeErr = await agreeArmExtensions(probe, arm, packages);
    if (agreeErr) return agreeErr;
    inputs.set(arm, { packages, code });
  }
  return inputs;
}

function readCallsLog(filePath: string): {
  readonly total: number;
  readonly byArm: Map<string, number>;
  readonly judgeByArm: Map<string, number>;
  readonly needsNewline: boolean;
} {
  const byArm = new Map<string, number>();
  const judgeByArm = new Map<string, number>();
  if (!existsSync(filePath))
    return { total: 0, byArm, judgeByArm, needsNewline: false };
  const buf = readFileSync(filePath);
  const needsNewline = buf.length > 0 && buf[buf.length - 1] !== 0x0a;
  let total = 0;
  for (const raw of buf.toString("utf-8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    total += 1;
    try {
      const rec = JSON.parse(line) as { arm?: unknown; role?: unknown };
      if (typeof rec.arm === "string") {
        byArm.set(rec.arm, (byArm.get(rec.arm) ?? 0) + 1);
        if (rec.role === "judge") {
          judgeByArm.set(rec.arm, (judgeByArm.get(rec.arm) ?? 0) + 1);
        }
      }
    } catch {
      // Unparseable line still counts as a spent call against total.
    }
  }
  return { total, byArm, judgeByArm, needsNewline };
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
