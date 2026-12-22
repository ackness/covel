/**
 * Formatting and scoring for `covel trial`: renders turns.md, aggregates
 * summary.json and its printed arm table, and parses human labels back for
 * `covel trial --score <dir>`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Actor, Json } from "@covel/core";
import type { GameMetrics, TurnRecord } from "./trial-traffic.js";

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
  readonly abilityTurns: number;
}

export interface TrialSummary {
  readonly trial: string;
  readonly hostSlot: string;
  readonly keeperSlot: string;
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
}

export interface ScoreReport {
  readonly dir: string;
  readonly arms: Readonly<Record<string, ArmScore>>;
  readonly total: ArmScore;
}

export function renderTurnsMarkdown(
  trialName: string,
  arm: string,
  run: number,
  turns: readonly TurnRecord[],
): string {
  const out = [`# Trial: ${trialName} — arm: ${arm}, run: ${run}`, ""];
  for (const t of turns) {
    out.push(
      `## Turn ${t.turn}`,
      `**Player:** ${t.playerLine ?? "(opening)"}`,
      "",
    );
    out.push(
      "### Story",
      t.story || (t.error ? `(failed: ${t.error})` : "(empty)"),
      "",
    );
    out.push("### Tool calls");
    if (t.toolCalls.length === 0) out.push("- (none)");
    for (const tc of t.toolCalls) {
      const res = tc.result
        ? ` -> ${clip(tc.result.replace(/\s+/g, " "))}`
        : "";
      out.push(`- [${tc.role}] ${tc.name}(${clip(toText(tc.input))})${res}`);
    }
    out.push("", "### Changes");
    if (t.changes.length === 0) out.push("- (none)");
    for (const { by, change } of t.changes) {
      const who = formatActor(by);
      const key = change.key ? `[${change.key}]` : "";
      const field = change.path.length ? `.${change.path.join(".")}` : "";
      const why = change.why ? ` (${change.why})` : "";
      out.push(
        `- [${who}] ${change.state}${key}${field}: ${fmtVal(change.before)} -> ${fmtVal(change.after)}${why}`,
      );
    }
    out.push("", "missing: / wrong: / invented:", "");
  }
  return out.join("\n");
}

export function summarizeTrial(params: {
  readonly trial: string;
  readonly hostSlot: string;
  readonly keeperSlot: string;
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
      abilityTurns: turns.filter((t) => t.abilityRan).length,
    };
  }
  return {
    trial: params.trial,
    hostSlot: params.hostSlot,
    keeperSlot: params.keeperSlot,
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

/** Reads filled turns.md files under `<dir>/<arm>/run-N/turns.md` and scores labels. */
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
    const b = byArm.get(arm) ?? empty();
    b.files += 1;
    for (const t of parseTurnsMarkdown(readFileSync(filePath, "utf-8"))) {
      b.turns += 1;
      b.recordedChanges += t.recordedChanges;
      if (t.labeled) b.labeledTurns += 1;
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
    rows.push([
      a.arm,
      `${a.turns}(${a.labeledTurns})`,
      recall,
      String(a.wrongChanges),
      String(a.inventedResults),
    ]);
  }
  return renderTable(rows);
}

function buildArmScore(arm: string, b: ScoreCounts): ArmScore {
  const correctChanges = Math.max(0, b.recordedChanges - b.wrongChanges);
  const expected = correctChanges + b.missingChanges;
  return {
    arm,
    ...b,
    correctChanges,
    recall: expected > 0 ? correctChanges / expected : null,
  };
}

function parseTurnsMarkdown(markdown: string) {
  return markdown
    .split(/^## Turn \d+\b.*$/m)
    .slice(1)
    .map((section) => {
      const changesBlock =
        section.match(/### Changes\s*\n([\s\S]*?)(?=\nmissing:|$)/)?.[1] ?? "";
      const recordedChanges = changesBlock
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("- ") && l !== "- (none)").length;
      const line = section.split("\n").find((l) => /^\s*missing:/i.test(l));
      const m = line?.match(
        /missing:\s*([^/]*)\/\s*wrong:\s*([^/]*)\/\s*invented:\s*(.*)/i,
      );
      if (!m) {
        return {
          recordedChanges,
          labeled: false,
          missing: 0,
          wrong: 0,
          invented: 0,
        };
      }
      const [rawM, rawW, rawI] = [m[1]!.trim(), m[2]!.trim(), m[3]!.trim()];
      return {
        recordedChanges,
        labeled: Boolean(rawM || rawW || rawI),
        missing: parseLabelCount(rawM),
        wrong: parseLabelCount(rawW),
        invented: parseLabelCount(rawI),
      };
    });
}

function parseLabelCount(raw: string): number {
  if (!raw || raw === "-" || /^none$/i.test(raw)) return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw
    .split(/[,;、]+/)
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

const formatActor = (a: Actor) => ("ref" in a ? `${a.kind} ${a.ref}` : a.kind);
const fmtVal = (v: Json) => (typeof v === "string" ? v : JSON.stringify(v));
const toText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const clip = (s: string) =>
  s.trim().length > 160 ? `${s.trim().slice(0, 157)}...` : s.trim();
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
