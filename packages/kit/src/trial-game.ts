/**
 * Runs a single trial game (opening + scripted player lines) with one retry on
 * transient turn failure (never after the call cap), writing game.jsonl,
 * turns.md, and atomic metrics.json on completion.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openGame, type Library, type Model, type Problem } from "@covel/core";
import { modelFromSlot } from "./model.js";
import { jsonlStore } from "./store.js";
import {
  buildTurnRecord,
  createRoleWrapper,
  MaxCallsError,
  type CallCounter,
  type GameMetrics,
  type RecordedCall,
  type TurnRecord,
} from "./trial-traffic.js";
import { renderTurnsMarkdown } from "./trial-turns.js";

export interface RunGameModelsConfig {
  readonly hostSlot: string;
  readonly keeperSlot: string;
  readonly configPath?: string;
  readonly createModels?: (ctx: {
    readonly arm: string;
    readonly run: number;
    readonly onHostRequest: () => void;
    readonly onKeeperRequest: () => void;
  }) => { readonly host: Model; readonly keeper: Model };
  readonly random?: () => number;
}

export async function runTrialGame(params: {
  readonly trialName: string;
  readonly language?: string;
  readonly lines: readonly string[];
  readonly arm: string;
  readonly run: number;
  readonly runDir: string;
  readonly library: Library;
  readonly modelsConfig: RunGameModelsConfig;
  readonly counter: CallCounter;
}): Promise<GameMetrics> {
  const {
    trialName,
    language,
    lines,
    arm,
    run,
    runDir,
    library,
    modelsConfig,
    counter,
  } = params;
  // Reset any partial leftover from an earlier crashed attempt of this game.
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });

  const store = jsonlStore(path.join(runDir, "game.jsonl"));
  const gameId = `${arm}-run-${run}`;
  const calls: RecordedCall[] = [];
  let activeTurn = 1;
  let turnRequests = 0;
  let turnCapped = false;
  let hostOnRequest = () => {};
  let keeperOnRequest = () => {};

  const rawModels = modelsConfig.createModels
    ? modelsConfig.createModels({
        arm,
        run,
        onHostRequest: () => hostOnRequest(),
        onKeeperRequest: () => keeperOnRequest(),
      })
    : {
        host: modelFromSlot(modelsConfig.hostSlot, modelsConfig.configPath, {
          onRequest: () => hostOnRequest(),
        }),
        keeper: modelFromSlot(
          modelsConfig.keeperSlot,
          modelsConfig.configPath,
          {
            onRequest: () => keeperOnRequest(),
          },
        ),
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
      onCapped: () => {
        turnCapped = true;
      },
    });
  const hostWrapped = wrap("host", rawModels.host);
  const keeperWrapped = wrap("keeper", rawModels.keeper);
  hostOnRequest = hostWrapped.onRequest;
  keeperOnRequest = keeperWrapped.onRequest;

  const game = await openGame({
    id: gameId,
    library,
    store,
    models: { host: hostWrapped.model, keeper: keeperWrapped.model },
    language,
    random: modelsConfig.random,
  });

  const turns: TurnRecord[] = [];
  let stoppedByMaxCalls = false;
  let fatalError: string | undefined;
  const steps: (string | undefined)[] = [undefined, ...lines];

  for (let i = 0; i < steps.length; i++) {
    const playerLine = steps[i];
    let stepOk = false;

    // Retry a failed turn once (e.g. transient network error), never after the cap.
    for (let attempt = 1; attempt <= 2; attempt++) {
      activeTurn = game.view().turn + 1;
      turnRequests = 0;
      turnCapped = false;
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
          : await game.start();
        turnNum = res.turn;
        story = res.story;
        storyMs = Date.now() - t0;
        settledProblems = (await res.settled).problems;
        if (turnCapped) turnErr = `Reached --max-calls limit (${counter.max})`;
      } catch (err) {
        storyMs = Date.now() - t0;
        turnErr = err instanceof Error ? err.message : String(err);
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
          requestCount: turnRequests,
          turnCalls: calls.slice(callStart),
          entries,
          settledProblems,
        }),
      );
      if (turnCapped || counter.stopped) {
        stoppedByMaxCalls = true;
        break;
      }
      if (turnErr === undefined) {
        stepOk = true;
        break;
      }
      if (attempt === 2) fatalError = turnErr;
    }
    if (stoppedByMaxCalls || !stepOk) break;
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
    renderTurnsMarkdown({ trialName, arm, run, library, turns }),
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

export function writeJsonAtomic(target: string, content: string): void {
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf-8");
  renameSync(tmp, target);
}
