/**
 * Aggregation and label scoring for `covel trial`: builds summary.json and its
 * printed arm table, and parses filled turns.md labels for `--score <dir>`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { SlotTarget } from "./model.js";
import type { GameMetrics } from "./trial-traffic.js";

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
  readonly runsRequested: number;
  readonly maxCalls: number;
  readonly totalModelCalls: number;
  readonly stoppedByMaxCalls: boolean;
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
  readonly runsRequested: number;
  readonly maxCalls: number;
  readonly totalModelCalls: number;
  readonly stoppedByMaxCalls: boolean;
  readonly armNames: readonly string[];
  readonly games: readonly GameMetrics[];
}): TrialSummary {
  const arms: Record<string, ArmSummary> = {};
  for (const arm of params.armNames) {
    const group = params.games.filter((g) => g.arm === arm);
    const turns = group.flatMap((g) => g.turns);
    const finished = turns.filter((t) => t.ok);
    const denom = finished.length || turns.length || 1;
    const calls = sum(turns, (t) => t.modelCalls);
    const toolCallsByName: Record<string, number> = {};
    for (const t of turns) {
      for (const tc of t.toolCalls) {
        toolCallsByName[tc.name] = (toolCallsByName[tc.name] ?? 0) + 1;
      }
    }
    arms[arm] = {
      arm,
      gamesComplete: group.filter((g) => g.complete).length,
      gamesIncomplete: group.filter((g) => !g.complete).length,
      finishedTurns: finished.length,
      failedTurns: turns.length - finished.length,
      modelCalls: calls,
      modelCallsPerTurn: round2(calls / denom),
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
      toolCallsByName,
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
    runsRequested: params.runsRequested,
    maxCalls: params.maxCalls,
    totalModelCalls: params.totalModelCalls,
    stoppedByMaxCalls: params.stoppedByMaxCalls,
    arms,
  };
}

export function formatSummaryTable(summary: TrialSummary): string {
  const rows: string[][] = [
    [
      "arm",
      "turns(ok/fail)",
      "calls/t",
      "tok(in/cache/out)/t",
      "ms(story/settle)",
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
      String(a.modelCallsPerTurn),
      `${a.inputTokensPerTurn}/${a.cachedInputTokensPerTurn}/${a.outputTokensPerTurn}`,
      `${a.avgStoryMs}/${a.avgSettledMs}`,
      String(a.refusedChanges),
      String(a.keeperFailures),
      String(a.problems),
      String(a.abilityTurns),
      tools || "-",
    ]);
  }
  const lines = [renderTable(rows)];
  if (summary.stoppedByMaxCalls) {
    lines.push(
      `Stopped: reached --max-calls limit (${summary.totalModelCalls}/${summary.maxCalls}).`,
    );
  }
  return lines.join("\n");
}

/** Reads filled turns.md files under `<dir>/<arm>/run-N/turns.md` and scores labelled turns only. */
export function scoreTrialDir(dir: string): ScoreReport {
  if (!existsSync(dir))
    throw new Error(`Trial output directory does not exist: ${dir}`);
  const files = findTurnsFiles(dir);
  if (files.length === 0)
    throw new Error(`No turns.md files found under ${dir}`);

  const empty = (): ScoreCounts => ({
    files: 0,
    turns: 0,
    labeledTurns: 0,
    recordedChanges: 0,
    missingChanges: 0,
    wrongChanges: 0,
    inventedResults: 0,
  });

  const byArm = new Map<string, ScoreCounts>();
  for (const { arm, filePath } of files) {
    const rel = path.relative(dir, filePath) || filePath;
    const b = byArm.get(arm) ?? empty();
    b.files += 1;
    for (const t of parseTurnsMarkdown(readFileSync(filePath, "utf-8"), rel)) {
      b.turns += 1;
      if (!t.labeled) continue;
      b.labeledTurns += 1;
      b.recordedChanges += t.recorded;
      b.missingChanges += t.missing;
      b.wrongChanges += t.wrong;
      b.inventedResults += t.invented;
    }
    byArm.set(arm, b);
  }

  const arms: Record<string, ArmScore> = {};
  const tot = empty();
  for (const [arm, b] of [...byArm.entries()].sort(([x], [y]) =>
    x < y ? -1 : 1,
  )) {
    arms[arm] = buildArmScore(arm, b);
    tot.files += b.files;
    tot.turns += b.turns;
    tot.labeledTurns += b.labeledTurns;
    tot.recordedChanges += b.recordedChanges;
    tot.missingChanges += b.missingChanges;
    tot.wrongChanges += b.wrongChanges;
    tot.inventedResults += b.inventedResults;
  }
  return { dir, arms, total: buildArmScore("total", tot) };
}

export function formatScoreReport(report: ScoreReport): string {
  const rows: string[][] = [
    ["arm", "turns(labeled)", "recall", "wrong", "invented"],
  ];
  for (const a of [...Object.values(report.arms), report.total]) {
    const expected = a.correctChanges + a.missingChanges;
    const recall =
      a.recall === null
        ? "n/a (0/0)"
        : `${(a.recall * 100).toFixed(1)}% (${a.correctChanges}/${expected})`;
    const wrong =
      a.wrongRate === null
        ? "n/a (0/0)"
        : `${(a.wrongRate * 100).toFixed(1)}% (${a.wrongChanges}/${a.recordedChanges})`;
    rows.push([
      a.arm,
      `${a.turns}(${a.labeledTurns})`,
      recall,
      wrong,
      String(a.inventedResults),
    ]);
  }
  return renderTable(rows);
}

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

function parseTurnsMarkdown(markdown: string, fileLabel: string) {
  const headingRe = /^## Turn (\d+)([^\n]*)$/gm;
  const matches = [...markdown.matchAll(headingRe)];
  const out: {
    readonly turn: number;
    readonly labeled: boolean;
    readonly recorded: number;
    readonly missing: number;
    readonly wrong: number;
    readonly invented: number;
  }[] = [];

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    // Skip failed retry attempts; only succeeded turns carry label blocks.
    if (m[2]!.trim().length > 0) continue;
    const turn = Number(m[1]!);
    const start = m.index! + m[0].length;
    const end =
      i + 1 < matches.length ? matches[i + 1]!.index! : markdown.length;
    const section = markdown.slice(start, end);

    // Count only what agents (host or keeper) recorded, never code/triggers/setup.
    const changesBlock =
      section.match(/### Changes\s*\n([\s\S]*?)(?=\n### |\nmissing:|$)/)?.[1] ??
      "";
    const recordedChanges = changesBlock
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^- \[(?:host|keeper)\] /.test(l)).length;
    const alsoBlock =
      section.match(
        /### Also recorded\s*\n([\s\S]*?)(?=\n### |\nmissing:|$)/,
      )?.[1] ?? "";
    const recordedCharacters = alsoBlock
      .split("\n")
      .map((l) => l.trim())
      .filter((l) =>
        /^- created character \[(?:host|keeper)\]: /.test(l),
      ).length;
    const recorded = recordedChanges + recordedCharacters;

    const rawM = readLabelField(section, "missing");
    const rawW = readLabelField(section, "wrong");
    const rawI = readLabelField(section, "invented");
    const filled = [rawM, rawW, rawI].filter((v) => v.length > 0).length;

    if (filled === 0) {
      out.push({
        turn,
        labeled: false,
        recorded,
        missing: 0,
        wrong: 0,
        invented: 0,
      });
      continue;
    }
    if (filled !== 3) {
      throw new Error(
        `Partially labelled turn in ${fileLabel} (turn ${turn}): fill all three of missing, wrong, invented (use 0 or - for none)`,
      );
    }

    const missing = parseLabelCount(rawM);
    const wrong = parseLabelCount(rawW);
    const invented = parseLabelCount(rawI);
    if (wrong > recorded) {
      throw new Error(
        `Invalid label in ${fileLabel} (turn ${turn}): wrong (${wrong}) exceeds recorded (${recorded})`,
      );
    }
    out.push({ turn, labeled: true, recorded, missing, wrong, invented });
  }
  return out;
}

function readLabelField(section: string, key: string): string {
  const re = new RegExp(`^\\s*${key}:(.*)$`, "im");
  return section.match(re)?.[1]?.trim() ?? "";
}

function parseLabelCount(raw: string): number {
  if (raw === "0" || raw === "-") return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean).length;
}

function findTurnsFiles(dir: string): { arm: string; filePath: string }[] {
  const out: { arm: string; filePath: string }[] = [];
  const walk = (cur: string, rel: string[]): void => {
    for (const entry of readdirSync(cur).sort()) {
      const full = path.join(cur, entry);
      if (statSync(full).isDirectory()) walk(full, [...rel, entry]);
      else if (entry === "turns.md")
        out.push({ arm: rel[0] ?? "default", filePath: full });
    }
  };
  walk(dir, []);
  return out;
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
