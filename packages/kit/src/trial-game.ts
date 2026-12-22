/**
 * Runs a single trial game (opening + scripted player lines): archives any
 * previous unfinished folder to `run-N.partial-K` (never deletes), checks
 * `counter.stopped` only before starting each step, retries transient turn
 * errors once (never after a stop), and attaches per-story log records at end.
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  openGame,
  type DecisionModel,
  type Game,
  type LoadedPackage,
  type Model,
  type OpeningPlayer,
  type PackageCode,
  type Problem,
} from "@covel/core";
import { judgeFromSlot, modelFromSlot } from "./model.js";
import { jsonlStore } from "./store.js";
import {
  attachStoryRecords,
  buildTurnRecord,
  createJudgeWrapper,
  createRoleWrapper,
  TrialStoppedError,
  type CallCounter,
  type GameMetrics,
  type RecordedCall,
  type TurnRecord,
} from "./trial-traffic.js";
import { renderTurnsMarkdown } from "./trial-turns.js";

export interface RunGameModelsConfig {
  readonly hostSlot: string;
  readonly keeperSlot: string;
  readonly judgeSlot?: string;
  readonly configPath?: string;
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

export async function runTrialGame(params: {
  readonly trialName: string;
  readonly language?: string;
  readonly lines: readonly string[];
  readonly player?: OpeningPlayer;
  readonly arm: string;
  readonly run: number;
  readonly runDir: string;
  readonly packages: readonly LoadedPackage[];
  readonly code?: ReadonlyMap<string, PackageCode>;
  readonly modelsConfig: RunGameModelsConfig;
  readonly counter: CallCounter;
}): Promise<GameMetrics> {
  const {
    trialName,
    language,
    lines,
    player,
    arm,
    run,
    runDir,
    packages,
    code,
    modelsConfig,
    counter,
  } = params;

  // Never delete a prior unfinished folder; move it aside with the next free number.
  archiveExistingDir(runDir);
  mkdirSync(runDir, { recursive: true });

  const store = jsonlStore(path.join(runDir, "game.jsonl"));
  const gameId = `${arm}-run-${run}`;
  const calls: RecordedCall[] = [];
  let activeTurn = 1;
  let turnRequests = 0;
  let turnJudgeRequests = 0;
  let stepStopped: string | undefined;
  let hostOnRequest = () => {};
  let keeperOnRequest = () => {};
  let judgeOnRequest = () => {};

  const effectiveJudgeSlot = modelsConfig.judgeSlot ?? modelsConfig.keeperSlot;
  const rawModels = modelsConfig.createModels
    ? modelsConfig.createModels({
        arm,
        run,
        onHostRequest: () => hostOnRequest(),
        onKeeperRequest: () => keeperOnRequest(),
        onJudgeRequest: () => judgeOnRequest(),
      })
    : {
        host: modelFromSlot(modelsConfig.hostSlot, modelsConfig.configPath, {
          onRequest: () => hostOnRequest(),
        }),
        keeper: modelFromSlot(
          modelsConfig.keeperSlot,
          modelsConfig.configPath,
          { onRequest: () => keeperOnRequest() },
        ),
        judge: judgeFromSlot(effectiveJudgeSlot, modelsConfig.configPath, {
          onRequest: () => judgeOnRequest(),
        }),
      };

  const wrap = (role: "host" | "keeper", inner: Model) =>
    createRoleWrapper({
      arm,
      run,
      role,
      inner,
      counter,
      calls,
      getTurn: () => activeTurn,
      onRequestTaken: () => {
        turnRequests += 1;
      },
      onStopped: (reason) => {
        stepStopped ??= reason;
      },
    });
  const hostWrapped = wrap("host", rawModels.host);
  const keeperWrapped = wrap("keeper", rawModels.keeper);
  const judgeWrapped = createJudgeWrapper({
    arm,
    run,
    inner: rawModels.judge ?? rawModels.keeper,
    counter,
    calls,
    getTurn: () => activeTurn,
    onRequestTaken: () => {
      turnRequests += 1;
      turnJudgeRequests += 1;
    },
    onStopped: (reason) => {
      stepStopped ??= reason;
    },
  });
  hostOnRequest = hostWrapped.onRequest;
  keeperOnRequest = keeperWrapped.onRequest;
  judgeOnRequest = judgeWrapped.onRequest;

  const game = await openGame({
    id: gameId,
    packages,
    code,
    store,
    models: {
      host: hostWrapped.model,
      keeper: keeperWrapped.model,
      judge: judgeWrapped.judge,
    },
    language,
    random: modelsConfig.random,
  });

  const agreeErr = await agreeArmExtensions(game, arm, packages);
  if (agreeErr) throw new Error(agreeErr);

  const rawTurns: TurnRecord[] = [];
  let gameStopped: string | undefined;
  let fatalError: string | undefined;
  const steps: (string | undefined)[] = [undefined, ...lines];

  for (let i = 0; i < steps.length; i++) {
    // Check global stop only before starting a step so a finished step stays done.
    if (counter.stopped) {
      gameStopped = counter.stopped;
      break;
    }

    const playerLine = steps[i];
    let stepOk = false;

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt > 1 && counter.stopped) {
        gameStopped = counter.stopped;
        break;
      }
      activeTurn = game.view().turn + 1;
      turnRequests = 0;
      turnJudgeRequests = 0;
      stepStopped = undefined;
      const callStart = calls.length;
      const t0 = Date.now();
      let story = "";
      let storyMs = 0;
      let settledProblems: readonly Problem[] = [];
      let turnNum = activeTurn;
      let turnErr: string | undefined;

      try {
        const res = playerLine
          ? await game.play([{ text: playerLine }])
          : await game.start(player);
        turnNum = res.turn;
        story = res.story;
        storyMs = Date.now() - t0;
        settledProblems = (await res.settled).problems;
        if (stepStopped) turnErr = stepStopped;
      } catch (err) {
        storyMs = Date.now() - t0;
        turnErr = err instanceof Error ? err.message : String(err);
        if (err instanceof TrialStoppedError) stepStopped ??= err.reason;
      }
      const settledMs = Date.now() - t0;
      rawTurns.push(
        buildTurnRecord({
          turn: turnNum,
          playerLine,
          ok: turnErr === undefined,
          error: turnErr,
          story,
          storyMs,
          settledMs,
          requestCount: turnRequests,
          judgeRequestCount: turnJudgeRequests,
          turnCalls: calls.slice(callStart),
          settledProblems,
        }),
      );
      if (stepStopped) {
        gameStopped = stepStopped;
        break;
      }
      if (turnErr === undefined) {
        stepOk = true;
        break;
      }
      if (attempt === 2) fatalError = turnErr;
    }
    if (gameStopped || !stepOk) break;
  }

  const finalEntries = (await store.read(gameId)).entries;
  const turns = attachStoryRecords(rawTurns, finalEntries);
  const complete = !gameStopped && fatalError === undefined;
  const metrics: GameMetrics = {
    arm,
    run,
    complete,
    ...(gameStopped ? { stopped: gameStopped } : {}),
    ...(fatalError ? { error: fatalError } : {}),
    turns,
  };
  writeFileSync(
    path.join(runDir, "turns.md"),
    renderTurnsMarkdown({
      trialName,
      arm,
      run,
      library: game.library,
      turns,
    }),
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

function archiveExistingDir(runDir: string): void {
  if (!existsSync(runDir)) return;
  for (let n = 1; ; n++) {
    const dest = `${runDir}.partial-${n}`;
    if (!existsSync(dest)) {
      renameSync(runDir, dest);
      return;
    }
  }
}

export function writeJsonAtomic(target: string, content: string): void {
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf-8");
  renameSync(tmp, target);
}

/**
 * Agrees to all non-conflicting pending extensions for a trial arm (retrying
 * on `stale` or newly-unlocked `needs` dependents) and confirms every package
 * became active. Returns an error message on failure, or undefined.
 */
export async function agreeArmExtensions(
  game: Game,
  arm: string,
  packages: readonly LoadedPackage[],
): Promise<string | undefined> {
  const maxRounds = Math.max(2, packages.length + 1);
  let pending = game.pending();
  for (let round = 0; round < maxRounds; round++) {
    if (pending.conflicts.length > 0) {
      return `Arm "${arm}" has conflicting replacements for ${pending.conflicts.map((c) => c.target).join(", ")}`;
    }
    if (pending.packages.length === 0) break;
    const agreed = await game.agree(pending);
    if (agreed.ok) {
      pending = game.pending();
      continue;
    }
    if (agreed.reason === "stale" && round + 1 < maxRounds) {
      pending = agreed.pending;
      continue;
    }
    return `Arm "${arm}" failed to enable extensions: ${agreed.message}`;
  }
  const after = game.pending();
  if (after.conflicts.length > 0) {
    return `Arm "${arm}" has conflicting replacements for ${after.conflicts.map((c) => c.target).join(", ")}`;
  }
  if (after.packages.length > 0) {
    return `Arm "${arm}" still has unagreed extensions: ${after.packages.map((p) => p.id).join(", ")}`;
  }
  const activeIds = new Set(game.library.packages.map((p) => p.id));
  const inactive = packages
    .map((p) => p.info?.id)
    .filter((id): id is string => id !== undefined && !activeIds.has(id));
  if (inactive.length > 0) {
    return `Arm "${arm}" left package(s) inactive: ${inactive.join(", ")}`;
  }
  return undefined;
}
