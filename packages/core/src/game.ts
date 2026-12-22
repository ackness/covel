/** Game lifecycle: queue, turn, per-half limits, two-phase atomic storage, crash recovery, undo. */
import {
  abortError,
  buildAbilityRegistry,
  createCallBudget,
  createTurnCallCache,
  DEFAULT_LIMITS,
  resolveLimits,
  runHostTurn,
  runJudgeForStory,
  runKeeperForStory,
  type AbilityEnv,
  type Limits,
  type TurnCallCache,
} from "./agents/index.js";
import { isValidLanguage } from "./items/index.js";
import {
  normalizeActions,
  prepareOpening,
  type OpeningPlayer,
} from "./opening.js";
import {
  runPanelPress,
  type Panel,
  type PanelButton,
  type PanelCell,
  type PanelRow,
  type PressRefusal,
  type PressResult,
} from "./panels.js";
import {
  cmpRef,
  Draft,
  errorMessage,
  foldLog,
  packageOf,
  type Ending,
  type Notice,
} from "./state/index.js";
import { buildView, type GameView, type HeldThing } from "./view.js";
import {
  eligibleEventTriggers,
  runConditionTriggers,
  runEveryTurnTriggers,
  runTurnEnds,
} from "./triggers/index.js";
import type {
  BuiltLibrary,
  DecisionModel,
  GameStore,
  Library,
  LogEntry,
  LogEvent,
  Model,
  PlayerAction,
  Problem,
  StoryPackage,
} from "./types.js";

const MAX_KEEPER_CATCHUP = 3;
export {
  DEFAULT_LIMITS,
  type Ending,
  type GameView,
  type HeldThing,
  type Limits,
  type Notice,
  type OpeningPlayer,
  type Panel,
  type PanelButton,
  type PanelCell,
  type PanelRow,
  type PressRefusal,
  type PressResult,
};

export interface OpenGameOptions {
  readonly id: string;
  readonly library: BuiltLibrary;
  readonly store: GameStore;
  readonly models: {
    readonly host: Model;
    readonly keeper: Model;
    readonly judge?: Model | DecisionModel;
  };
  readonly language?: string;
  readonly random?: () => number;
  readonly limits?: Partial<Limits>;
}

export interface TurnResult {
  readonly turn: number;
  readonly story: string;
  readonly choices: readonly string[];
  /**
   * Resolves when keeper, triggers and onTurnEnd are done and stored.
   * Never rejects. `problems` is for the author's screen, not the player's,
   * as diagnostics may name secret items. When the keeper fails, the turn is
   * settled again before the next one, whose `problems` then start with those
   * of the retry; its `ok` does not count them.
   */
  readonly settled: Promise<{
    readonly ok: boolean;
    readonly problems: readonly Problem[];
  }>;
}

export interface Game {
  /** Current values, characters, stories and choices; without secrets. */
  view(): GameView;
  /** The opening, when the log is empty. Uses library.start. */
  start(player?: OpeningPlayer): Promise<TurnResult>;
  /** Waits for the previous turn's records first, and retries them if they failed. */
  play(
    actions: readonly PlayerAction[],
    options?: { signal?: AbortSignal },
  ): Promise<TurnResult>;
  /** Back to the end of an earlier turn. Waits for a running settle, then truncates. */
  undo(toTurn: number): Promise<void>;
  /** Sets off a panel button's effect without calling a model; recorded under the current turn. */
  press(target: {
    readonly view: string;
    readonly item: string;
  }): Promise<PressResult>;
}

const toEntries = (
  afterSeq: number,
  turn: number,
  events: readonly LogEvent[],
): LogEntry[] =>
  events.map((event, i) => ({ seq: afterSeq + i + 1, turn, event }));

/** Snapshot of active packages for a story event, marking those that carry triggers, types, active effects, or code. */
function recordStoryPackages(lib: Library): StoryPackage[] {
  const withRules = new Set<string>([
    ...lib.guards.keys(),
    ...lib.turnEnds.keys(),
  ]);
  for (const ability of lib.abilities.values()) withRules.add(ability.package);
  // lib.triggers includes both authored triggers and derived item-step triggers.
  for (const trigger of lib.triggers.values()) withRules.add(trigger.package);
  for (const item of lib.items.values()) {
    if (
      item.type === "type" ||
      (item.type === "other" &&
        item.effects !== undefined &&
        Object.keys(item.effects).length > 0)
    ) {
      withRules.add(item.package);
    }
  }
  return lib.packages
    .map((p) => p.id)
    .sort(cmpRef)
    .map((id): StoryPackage =>
      withRules.has(id) ? { id, rules: true } : { id },
    );
}

export async function openGame(options: OpenGameOptions): Promise<Game> {
  const { id, library, store, models } = options;
  const limits = resolveLimits(options.limits);
  if (options.language !== undefined && !isValidLanguage(options.language)) {
    throw new Error(
      `Invalid language "${options.language}": must be one line of at most 40 letters, marks, digits, spaces, "-", "_", "(" or ")"`,
    );
  }
  if (!library.start || !library.items.has(library.start))
    throw new Error("Cannot open game: library has no valid start item");

  const startRef = library.start;
  const worldPkg = packageOf(startRef);
  const language =
    options.language ??
    library.packages.find((p) => p.id === worldPkg)?.language ??
    library.packages.find((p) => p.language)?.language ??
    "English";
  const random = options.random ?? Math.random;
  const judgeModel = models.judge ?? models.keeper;
  const abilityRegistry = buildAbilityRegistry(library);

  const initial = await store.read(id);
  let revision = initial.revision;
  let entries: LogEntry[] = [...initial.entries];
  let state = foldLog(entries);
  let tail: Promise<void> = Promise.resolve();
  let pendingSettle: Promise<{
    readonly ok: boolean;
    readonly problems: readonly Problem[];
  }> = Promise.resolve({ ok: true, problems: [] });
  /** What came up while settling a turn again waits here until a play succeeds. */
  let recovered: { readonly turn: number; readonly problem: Problem }[] = [];
  /** Incremented whenever play or undo moves the timeline, so queued presses go stale even across undo+play. */
  let turnEpoch = 0;

  const currentPkgIds = library.packages.map((p) => p.id);
  const currentPkgSet = new Set(currentPkgIds);
  const currentStoryPackages = recordStoryPackages(library);
  const subsetLibraries = new Map<string, Library>();
  const libraryFor = (turn: number): Library => {
    const recorded = state.storyPackages.get(turn);
    if (!recorded) return library;
    const allowed = new Set(recorded.map((p) => p.id));
    if (currentPkgIds.every((pkgId) => allowed.has(pkgId))) return library;
    const key = recorded.map((p) => p.id).join("\0");
    let sub = subsetLibraries.get(key);
    if (!sub) {
      sub = library.only(allowed);
      subsetLibraries.set(key, sub);
    }
    return sub;
  };
  const missingRulePackagesFor = (turn: number): string[] => {
    const recorded = state.storyPackages.get(turn);
    if (!recorded) return [];
    return recorded
      .filter((p) => p.rules && !currentPkgSet.has(p.id))
      .map((p) => p.id);
  };
  /**
   * Missing rule-bearing packages for catching up `storyTurn`. Once a turn's
   * `settled` skipped rules and recorded `without`, later catch-up keeps that
   * exact list even if the packages are reinstalled.
   */
  const withoutFor = (storyTurn: number): readonly string[] =>
    state.summaryOnlyTurns.get(storyTurn) ?? missingRulePackagesFor(storyTurn);

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  async function settleTurn(ctx: {
    turn: number;
    hostProblems: readonly Problem[];
    callCache: TurnCallCache;
    /** On the last try, go on without the judge or keeper when they fail. */
    lastTry: boolean;
  }): Promise<{ readonly ok: boolean; readonly problems: readonly Problem[] }> {
    const { turn, callCache, lastTry } = ctx;
    const settleDraft = new Draft(libraryFor(turn), state, turn);
    settleDraft.problems.push(...ctx.hostProblems);
    const budget = createCallBudget(limits.settleCalls);
    let judgeOk = true;
    let keeperOk = true;

    try {
      const toKeep = state.unkeptTurns.slice(0, MAX_KEEPER_CATCHUP);
      const catchUpTurns = toKeep.filter((t) => t < turn);
      const keepCurrent = toKeep.includes(turn);
      const currentMissingRules = missingRulePackagesFor(turn);
      const summaryOnlyTurn = currentMissingRules.length > 0;

      // Older catch-up stories run only the keeper (never re-judged), using
      // each story's own active packages; when a rule package is missing, keep only the summary.
      if (catchUpTurns.length > 0) {
        const catchUpSignal = AbortSignal.timeout(limits.settleMs);
        for (const storyTurn of catchUpTurns) {
          const story = state.stories.find((s) => s.turn === storyTurn);
          if (!story) continue;
          const missingRules = withoutFor(storyTurn);
          const summaryOnly = missingRules.length > 0;
          const catchUpDraft = new Draft(
            libraryFor(storyTurn),
            settleDraft.state,
            turn,
          );
          const res = await runKeeperForStory({
            settleDraft: catchUpDraft,
            story,
            model: models.keeper,
            budget,
            signal: catchUpSignal,
            withoutPackages: summaryOnly ? missingRules : undefined,
          });
          if (!res.ok) {
            settleDraft.problems.push(...catchUpDraft.problems);
            keeperOk = false;
            break;
          }
          settleDraft.absorb(catchUpDraft);
          if (!summaryOnly && !summaryOnlyTurn) {
            runConditionTriggers(settleDraft, random);
          }
        }
      }

      if (keeperOk || lastTry) {
        const currentStory = state.stories.find((s) => s.turn === turn);

        if (summaryOnlyTurn) {
          const settleSignal = AbortSignal.timeout(limits.settleMs);
          let keptCurrent = false;
          if (keepCurrent && keeperOk && currentStory) {
            const keeperRes = await runKeeperForStory({
              settleDraft,
              story: currentStory,
              model: models.keeper,
              budget,
              signal: settleSignal,
              withoutPackages: currentMissingRules,
            });
            if (keeperRes.ok) keptCurrent = true;
            else keeperOk = false;
          }
          if (keeperOk || lastTry) {
            // Persist `without` on `settled` when `kept` was not written so later
            // catch-up stays summary-only even if the missing packages return.
            settleDraft.push(
              keptCurrent || state.summaries.has(turn)
                ? { type: "settled" }
                : { type: "settled", without: currentMissingRules },
            );
          }
        } else {
          let turnDraft = settleDraft.fork();
          const possibleEvents = new Set(
            eligibleEventTriggers(turnDraft).map((t) => t.ref),
          );

          // Judge and keeper each get their own timeout so a slow judge cannot starve the keeper.
          if (currentStory) {
            const judgeSignal = AbortSignal.timeout(limits.settleMs);
            const judgeRes = await runJudgeForStory({
              turnDraft,
              story: currentStory,
              model: judgeModel,
              random,
              budget,
              signal: judgeSignal,
            });
            if (!judgeRes.ok) {
              judgeOk = false;
              settleDraft.problems.push(...turnDraft.problems);
              if (lastTry) {
                // On the last try, drop partial judge work and proceed with the keeper.
                turnDraft = settleDraft.fork();
              }
            }
          }

          const settleSignal = AbortSignal.timeout(limits.settleMs);
          if (judgeOk || lastTry) {
            if (keepCurrent && keeperOk && currentStory) {
              const keeperRes = await runKeeperForStory({
                settleDraft: turnDraft,
                possibleEvents,
                story: currentStory,
                model: models.keeper,
                budget,
                signal: settleSignal,
              });
              if (!keeperRes.ok) keeperOk = false;
            }

            // When the keeper fails before the last try, drop judge results too so retry starts clean.
            if (keeperOk || lastTry) {
              settleDraft.absorb(turnDraft);
            } else {
              settleDraft.problems.push(...turnDraft.problems);
            }
          }

          // Condition triggers, onTurnEnd and every-turn build on the records, so they wait for a retry.
          if ((judgeOk && keeperOk) || lastTry) {
            const env: AbilityEnv = {
              model: models.host,
              random,
              budget,
              callCache,
              signal: settleSignal,
              codeMs: limits.codeMs,
            };
            runConditionTriggers(settleDraft, random);
            await runTurnEnds(settleDraft, env);
            runEveryTurnTriggers(settleDraft, random);
            runConditionTriggers(settleDraft, random);
            settleDraft.push({ type: "settled" });
          }
        }
      }

      if (settleDraft.events.length > 0) {
        const nextEntries = toEntries(state.seq, turn, settleDraft.events);
        revision = await store.append(id, revision, nextEntries);
        entries = [...entries, ...nextEntries];
        state = foldLog(entries);
      }
    } catch (err) {
      if (lastTry) throw err;
      settleDraft.problems.push({
        level: "error",
        message: `Failed to settle turn ${turn}: ${errorMessage(err)}`,
      });
      return { ok: false, problems: settleDraft.problems };
    }
    return {
      ok:
        judgeOk &&
        keeperOk &&
        settleDraft.problems.every((p) => p.level !== "error"),
      problems: settleDraft.problems,
    };
  }

  /**
   * Settles the last turn again after a crash or a failed keeper. This comes
   * before the host, so that it plays on from the full record.
   */
  async function ensureSettled(): Promise<void> {
    await pendingSettle;
    if (state.unsettledTurn === undefined) return;
    const turn = state.unsettledTurn;
    const recorded = state.storyPackages.get(turn);
    const missingProblems: Problem[] = [];
    // Missing rule packages are persisted on `kept.without` instead; only missing material packages emit a notice.
    if (recorded !== undefined && missingRulePackagesFor(turn).length === 0) {
      for (const { id: pkgId } of recorded) {
        if (!currentPkgSet.has(pkgId)) {
          missingProblems.push({
            level: "notice",
            package: pkgId,
            message: `Package "${pkgId}" was active on turn ${turn} but is no longer loaded, so its material was absent while settling turn ${turn}.`,
          });
        }
      }
    }
    const { problems } = await settleTurn({
      turn,
      hostProblems: missingProblems,
      callCache: createTurnCallCache(state.callsByTurn.get(turn) ?? []),
      lastTry: true,
    });
    recovered.push(...problems.map((problem) => ({ turn, problem })));
  }

  async function runTurn(
    rawActions: readonly PlayerAction[],
    turnOpts: {
      signal?: AbortSignal;
      opening?: { player?: OpeningPlayer };
    } = {},
  ): Promise<TurnResult> {
    if (turnOpts.signal?.aborted) throw abortError(turnOpts.signal.reason);
    const turn = state.turn + 1;
    const timeout = AbortSignal.timeout(limits.hostMs);
    const signal = turnOpts.signal
      ? AbortSignal.any([turnOpts.signal, timeout])
      : timeout;

    const hostDraft = new Draft(library, state, turn);
    const budget = createCallBudget(limits.hostCalls);
    const callCache = createTurnCallCache();

    const prepared = turnOpts.opening
      ? prepareOpening(hostDraft, startRef, turnOpts.opening.player)
      : undefined;
    const actions = prepared
      ? prepared.actions
      : normalizeActions(
          rawActions,
          hostDraft.library,
          hostDraft.state.players,
        );
    if (!prepared && hostDraft.state.players.length === 0) {
      const firstChar = actions.find((a) => a.character)?.character;
      if (firstChar) hostDraft.push({ type: "player", character: firstChar });
    }

    const hostRes = await runHostTurn({
      baseLibrary: library,
      state,
      draft: hostDraft,
      language,
      actions,
      model: models.host,
      random,
      abilityRegistry,
      budget,
      callCache,
      signal,
      codeMs: limits.codeMs,
      opening: prepared
        ? { startItem: prepared.startItem, playerLine: prepared.playerLine }
        : undefined,
    });
    if (signal.aborted) throw abortError(signal.reason);

    hostDraft.push({
      type: "story",
      actions,
      text: hostRes.story,
      choices: [...hostRes.choices],
      packages: currentStoryPackages,
    });
    const hostEntries = toEntries(state.seq, turn, hostDraft.events);
    revision = await store.append(id, revision, hostEntries);
    entries = [...entries, ...hostEntries];
    state = foldLog(entries);
    turnEpoch++;

    // First append is the point of no return; settle gets its own call budget and timeout.
    const earlierProblems = recovered.map((r) => r.problem);
    recovered = [];
    const settled = settleTurn({
      turn,
      hostProblems: hostDraft.problems,
      callCache,
      lastTry: false,
    }).then(({ ok, problems }) => ({
      ok,
      problems: [...earlierProblems, ...problems],
    }));
    pendingSettle = settled;
    return {
      turn,
      story: hostRes.story,
      choices: [...hostRes.choices],
      settled,
    };
  }

  return {
    view: () => buildView(library, state, libraryFor(state.turn)),
    start: (player) =>
      enqueue(async () => {
        if (entries.length > 0) throw new Error("Game has already started");
        return runTurn([], { opening: { player } });
      }),
    play: (actions, playOpts) =>
      enqueue(async () => {
        if (playOpts?.signal?.aborted) throw abortError(playOpts.signal.reason);
        await ensureSettled();
        return runTurn(actions, { signal: playOpts?.signal });
      }),
    undo: (toTurn) =>
      enqueue(async () => {
        // Wait for any in-flight settle, then truncate without settling an unsettled tail.
        await pendingSettle;
        if (!Number.isInteger(toTurn) || toTurn < 0 || toTurn > state.turn)
          throw new Error(
            `Cannot undo to turn ${toTurn}; current turn is ${state.turn}`,
          );
        let targetSeq = 0;
        for (const e of entries) if (e.turn <= toTurn) targetSeq = e.seq;
        revision = await store.truncate(id, revision, targetSeq);
        if (targetSeq < state.seq) turnEpoch++;
        entries = entries.filter((e) => e.seq <= targetSeq);
        state = foldLog(entries);
        recovered = recovered.filter((r) => r.turn <= toTurn);
      }),
    press: ({ view, item }) => {
      const pressedEpoch = turnEpoch;
      if (state.turn === 0) {
        return Promise.reject(
          new Error("Cannot press button: game has not started yet"),
        );
      }
      return enqueue(async () => {
        await pendingSettle;
        if (turnEpoch !== pressedEpoch) {
          return { ok: false, refusal: "stale" };
        }
        const { result, draft } = runPanelPress({
          library: libraryFor(state.turn),
          state,
          target: { view, item },
          random,
        });
        if (!result.ok || !draft || draft.events.length === 0) return result;
        const nextEntries = toEntries(state.seq, state.turn, draft.events);
        revision = await store.append(id, revision, nextEntries);
        entries = [...entries, ...nextEntries];
        state = foldLog(entries);
        return result;
      });
    },
  };
}
