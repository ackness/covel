/**
 * Aggregation and label scoring for `covel trial`: builds summary.json (with
 * calls per arm from calls.log and tokens/timings from complete games), prints
 * the arm table, and scores labels from turns.md against metrics.json records.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { SlotTarget } from "./model.js";
import type { GameMetrics, TurnRecord } from "./trial-traffic.js";

export const SUMMARY_METRICS_NOTE =
  "modelCalls counts every request in calls.log; tokens and timings cover successful replies in complete games only.";

export interface ArmSummary {
  readonly arm: string;
  readonly gamesComplete: number;
  readonly gamesIncomplete: number;
  readonly finishedTurns: number;
  readonly failedTurns: number;
  readonly modelCalls: number;
  readonly modelCallsPerTurn: number;
  readonly inputTokensPerTurn: number;
  readonly cachedInputTokensPerTurn: number;
  readonly outputTokensPerTurn: number;
  readonly avgStoryMs: number;
  readonly avgSettledMs: number;
  readonly judgeCalls: number;
  readonly judgeMs: number;
  readonly judgeCaught: number;
  readonly judgeUnsure: number;
  readonly judgeHeldDenied: number;
  readonly toolCallsByName: Readonly<Record<string, number>>;
  readonly refusedChanges: number;
  readonly keeperFailures: number;
  readonly problems: number;
  readonly abilityTurns: number;
}

export interface TrialSummary {
  readonly trial: string;
  readonly host: SlotTarget;
  readonly keeper: SlotTarget;
  readonly judge: SlotTarget;
  readonly runsRequested: number;
  readonly maxCalls: number;
  readonly totalModelCalls: number;
  readonly stopped?: string;
  readonly note: string;
  readonly arms: Readonly<Record<string, ArmSummary>>;
}

interface ScoreCounts {
  files: number;
  turns: number;
  labeledTurns: number;
  recordedChanges: number;
  missingChanges: number;
  wrongChanges: number;
  inventedResults: number;
}

export interface ArmScore extends Readonly<ScoreCounts> {
  readonly arm: string;
  readonly correctChanges: number;
  readonly recall: number | null;
  readonly wrongRate: number | null;
}

export interface ScoreReport {
  readonly dir: string;
  readonly arms: Readonly<Record<string, ArmScore>>;
  readonly total: ArmScore;
}

export function summarizeTrial(params: {
  readonly trial: string;
  readonly host: SlotTarget;
  readonly keeper: SlotTarget;
  readonly judge: SlotTarget;
  readonly runsRequested: number;
  readonly maxCalls: number;
  readonly totalModelCalls: number;
  readonly callsByArm: ReadonlyMap<string, number>;
  readonly judgeCallsByArm: ReadonlyMap<string, number>;
  readonly stopped?: string;
  readonly armNames: readonly string[];
  readonly games: readonly GameMetrics[];
}): TrialSummary {
  const arms: Record<string, ArmSummary> = {};
  for (const arm of params.armNames) {
    const group = params.games.filter((g) => g.arm === arm);
    const completeGames = group.filter((g) => g.complete);
    const turns = completeGames.flatMap((g) => g.turns);
    const finished = turns.filter((t) => t.ok);
    const denom = finished.length || turns.length || 1;
    const armCalls = params.callsByArm.get(arm) ?? 0;
    const judgeCalls = params.judgeCallsByArm.get(arm) ?? 0;
    const toolCounts = new Map<string, number>();
    for (const t of turns) {
      for (const tc of t.toolCalls) {
        toolCounts.set(tc.name, (toolCounts.get(tc.name) ?? 0) + 1);
      }
    }
    arms[arm] = {
      arm,
      gamesComplete: completeGames.length,
      gamesIncomplete: group.length - completeGames.length,
      finishedTurns: finished.length,
      failedTurns: turns.length - finished.length,
      modelCalls: armCalls,
      modelCallsPerTurn: round2(armCalls / denom),
      inputTokensPerTurn: round2(sum(turns, (t) => t.inputTokens) / denom),
      cachedInputTokensPerTurn: round2(
        sum(turns, (t) => t.cachedInputTokens) / denom,
      ),
      outputTokensPerTurn: round2(sum(turns, (t) => t.outputTokens) / denom),
      avgStoryMs: finished.length
        ? Math.round(sum(finished, (t) => t.storyMs) / finished.length)
        : 0,
      avgSettledMs: finished.length
        ? Math.round(sum(finished, (t) => t.settledMs) / finished.length)
        : 0,
      judgeCalls,
      judgeMs: sum(turns, (t) => t.judgeMs),
      judgeCaught: sum(finished, (t) => t.judgeCaught),
      judgeUnsure: sum(finished, (t) => t.judgeUnsure),
      judgeHeldDenied: sum(finished, (t) => t.judgeHeldDenied),
      toolCallsByName: Object.fromEntries(toolCounts),
      refusedChanges: sum(turns, (t) => t.refusedChanges),
      keeperFailures: turns.filter((t) => t.keeperFailed).length,
      problems: sum(turns, (t) => t.problems.length),
      abilityTurns: turns.filter((t) => t.abilityRan).length,
    };
  }
  return {
    trial: params.trial,
    host: params.host,
    keeper: params.keeper,
    judge: params.judge,
    runsRequested: params.runsRequested,
    maxCalls: params.maxCalls,
    totalModelCalls: params.totalModelCalls,
    ...(params.stopped ? { stopped: params.stopped } : {}),
    note: SUMMARY_METRICS_NOTE,
    arms,
  };
}

export function formatSummaryTable(summary: TrialSummary): string {
  const rows: string[][] = [
    [
      "arm",
      "turns(ok/fail)",
      "calls(tot/t)",
      "tok(in/cache/out)/t",
      "ms(story/settle)",
      "judge(c/ms/hit/u/deny)",
      "refused",
      "keeper-fail",
      "problems",
      "ability-t",
      "tools",
    ],
  ];
  for (const a of Object.values(summary.arms)) {
    const tools = Object.entries(a.toolCallsByName)
      .sort(([x], [y]) => (x < y ? -1 : 1))
      .map(([k, v]) => `${k}:${v}`)
      .join(" ");
    rows.push([
      a.arm,
      `${a.finishedTurns}/${a.failedTurns}`,
      `${a.modelCalls}/${a.modelCallsPerTurn}`,
      `${a.inputTokensPerTurn}/${a.cachedInputTokensPerTurn}/${a.outputTokensPerTurn}`,
      `${a.avgStoryMs}/${a.avgSettledMs}`,
      `${a.judgeCalls}/${a.judgeMs}/${a.judgeCaught}/${a.judgeUnsure}/${a.judgeHeldDenied}`,
      String(a.refusedChanges),
      String(a.keeperFailures),
      String(a.problems),
      String(a.abilityTurns),
      tools || "-",
    ]);
  }
  const lines = [renderTable(rows), `note: ${summary.note}`];
  if (summary.stopped) lines.push(`Stopped: ${summary.stopped}.`);
  return lines.join("\n");
}

/**
 * Scores complete `<arm>/run-<n>` games for the arms listed in setup.json:
 * turns and agent-recorded counts come from metrics.json, labels from turns.md.
 */
export function scoreTrialDir(dir: string): ScoreReport {
  if (!existsSync(dir))
    throw new Error(`Trial output directory does not exist: ${dir}`);
  const setupPath = path.join(dir, "setup.json");
  if (!existsSync(setupPath))
    throw new Error(`Missing setup.json in trial directory: ${dir}`);
  const setup = JSON.parse(readFileSync(setupPath, "utf-8")) as {
    readonly packages?: Readonly<Record<string, string>>;
  };
  const armNames = Object.keys(setup.packages ?? {});
  if (armNames.length === 0) throw new Error(`No arms found in ${setupPath}`);

  const empty = (): ScoreCounts => ({
    files: 0,
    turns: 0,
    labeledTurns: 0,
    recordedChanges: 0,
    missingChanges: 0,
    wrongChanges: 0,
    inventedResults: 0,
  });

  const arms: Record<string, ArmScore> = {};
  const tot = empty();
  let totalRuns = 0;

  for (const arm of [...armNames].sort()) {
    const b = empty();
    const armDir = path.join(dir, arm);
    if (existsSync(armDir) && statSync(armDir).isDirectory()) {
      const runs = readdirSync(armDir)
        .map((name) => ({ name, m: /^run-(\d+)$/.exec(name) }))
        .filter((x): x is { name: string; m: RegExpExecArray } => Boolean(x.m))
        .sort((a, z) => Number(a.m[1]!) - Number(z.m[1]!));
      for (const { name } of runs) {
        const runDir = path.join(armDir, name);
        const metricsPath = path.join(runDir, "metrics.json");
        const turnsPath = path.join(runDir, "turns.md");
        if (!existsSync(metricsPath) || !existsSync(turnsPath)) continue;
        const metrics = JSON.parse(
          readFileSync(metricsPath, "utf-8"),
        ) as GameMetrics;
        if (!metrics.complete) continue;

        totalRuns += 1;
        b.files += 1;
        const okTurns = metrics.turns.filter((t) => t.ok);
        const recordedByTurn = new Map(
          okTurns.map((t) => [t.turn, countAgentRecords(t)]),
        );
        const labelsByTurn = parseTurnLabels(
          readFileSync(turnsPath, "utf-8"),
          path.relative(dir, turnsPath) || turnsPath,
          recordedByTurn,
        );
        for (const t of okTurns) {
          b.turns += 1;
          const label = labelsByTurn.get(t.turn);
          if (!label) continue;
          b.labeledTurns += 1;
          b.recordedChanges += recordedByTurn.get(t.turn)!;
          b.missingChanges += label.missing;
          b.wrongChanges += label.wrong;
          b.inventedResults += label.invented;
        }
      }
    }
    arms[arm] = buildArmScore(arm, b);
    for (const k of Object.keys(tot) as (keyof ScoreCounts)[]) tot[k] += b[k];
  }

  if (totalRuns === 0)
    throw new Error(`No completed games with metrics.json found under ${dir}`);
  return { dir, arms, total: buildArmScore("total", tot) };
}

export function formatScoreReport(report: ScoreReport): string {
  const rows: string[][] = [
    ["arm", "turns(labeled)", "recall", "wrong", "invented"],
  ];
  for (const a of [...Object.values(report.arms), report.total]) {
    const expected = a.correctChanges + a.missingChanges;
    const pct = (rate: number | null, n: number, d: number) =>
      rate === null ? "n/a (0/0)" : `${(rate * 100).toFixed(1)}% (${n}/${d})`;
    rows.push([
      a.arm,
      `${a.turns}(${a.labeledTurns})`,
      pct(a.recall, a.correctChanges, expected),
      pct(a.wrongRate, a.wrongChanges, a.recordedChanges),
      String(a.inventedResults),
    ]);
  }
  return renderTable(rows);
}

const isAgent = (kind: string) => kind === "host" || kind === "keeper";
const countAgentRecords = (t: TurnRecord): number =>
  t.changes.filter((c) => isAgent(c.by.kind)).length +
  t.created.filter((c) => c.type === "character" && isAgent(c.by.kind)).length;

function buildArmScore(arm: string, b: ScoreCounts): ArmScore {
  const correctChanges = b.recordedChanges - b.wrongChanges;
  const expected = correctChanges + b.missingChanges;
  return {
    arm,
    ...b,
    correctChanges,
    recall: expected > 0 ? correctChanges / expected : null,
    wrongRate:
      b.recordedChanges > 0 ? b.wrongChanges / b.recordedChanges : null,
  };
}

function parseTurnLabels(
  markdown: string,
  fileLabel: string,
  recordedByTurn: ReadonlyMap<number, number>,
): Map<number, { missing: number; wrong: number; invented: number }> {
  const matches = [...markdown.matchAll(/^## Turn (\d+)([^\n]*)$/gm)];
  const seenTurns = new Set<number>();
  const labels = new Map<
    number,
    { missing: number; wrong: number; invented: number }
  >();

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    if (m[2]!.trim().length > 0) continue; // skip `(failed)` sections
    const turn = Number(m[1]!);
    if (seenTurns.has(turn))
      throw new Error(`Duplicate turn section in ${fileLabel} (turn ${turn})`);
    seenTurns.add(turn);
    const recorded = recordedByTurn.get(turn);
    if (recorded === undefined) {
      throw new Error(
        `Unexpected turn section in ${fileLabel} (turn ${turn}) not present in metrics.json`,
      );
    }

    const section = markdown.slice(
      m.index! + m[0].length,
      i + 1 < matches.length ? matches[i + 1]!.index! : markdown.length,
    );
    const found = new Map<"missing" | "wrong" | "invented", string>();
    for (const line of section.split(/\r?\n/)) {
      const lm = /^(missing|wrong|invented):(.*)$/.exec(line);
      if (!lm) continue;
      const key = lm[1] as "missing" | "wrong" | "invented";
      if (found.has(key))
        throw new Error(
          `Duplicate "${key}:" label in ${fileLabel} (turn ${turn})`,
        );
      found.set(key, lm[2]!.trim());
    }

    const [rawM, rawW, rawI] = [
      found.get("missing") ?? "",
      found.get("wrong") ?? "",
      found.get("invented") ?? "",
    ];
    const filled = [rawM, rawW, rawI].filter(Boolean).length;
    if (filled === 0) continue;
    if (filled !== 3) {
      throw new Error(
        `Partially labelled turn in ${fileLabel} (turn ${turn}): fill all three of missing, wrong, invented (use 0 or - for none)`,
      );
    }
    const [missing, wrong, invented] = [rawM, rawW, rawI].map(
      parseLabelCount,
    ) as [number, number, number];
    if (wrong > recorded) {
      throw new Error(
        `Invalid label in ${fileLabel} (turn ${turn}): wrong (${wrong}) exceeds recorded (${recorded})`,
      );
    }
    labels.set(turn, { missing, wrong, invented });
  }
  return labels;
}

function parseLabelCount(raw: string): number {
  if (raw === "0" || raw === "-") return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean).length;
}

const sum = <T>(xs: readonly T[], fn: (x: T) => number) =>
  xs.reduce((acc, x) => acc + fn(x), 0);
const round2 = (n: number) => Math.round(n * 100) / 100;

function renderTable(rows: readonly (readonly string[])[]): string {
  const widths = rows[0]!.map((_, col) =>
    Math.max(...rows.map((r) => r[col]!.length)),
  );
  return rows
    .map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join("  "))
    .join("\n");
}
