/** Game lifecycle: queue, turn, two-phase atomic storage, crash recovery, undo. */
import {
  abortError,
  buildAbilityRegistry,
  createTurnBudget,
  createTurnCallCache,
  DEFAULT_MAX_CALLS,
  DEFAULT_TURN_DEADLINE_MS,
  runHostTurn,
  runKeeperForStory,
  type AbilityEnv,
  type TurnBudget,
  type TurnCallCache,
} from "./agents/index.js";
import { defaultDeps, type CoreDeps } from "./deps.js";
import {
  normalizeActions,
  prepareOpening,
  type OpeningPlayer,
} from "./opening.js";
import {
  buildView,
  createDraft,
  errorMessage,
  foldLog,
  packageOf,
  type GameView,
} from "./state/index.js";
import { runTriggers, runTurnEnds } from "./triggers/index.js";
import type {
  GameStore,
  Library,
  LogEntry,
  LogEvent,
  Model,
  PlayerAction,
  Problem,
} from "./types.js";

const MAX_KEEPER_CATCHUP = 3;
export type { GameView };

export interface OpenGameOptions {
  readonly id: string;
  readonly library: Library;
  readonly store: GameStore;
  readonly models: { readonly host: Model; readonly keeper: Model };
  readonly language?: string;
  readonly random?: () => number;
  readonly deps?: Partial<CoreDeps>;
}

export interface TurnResult {
  readonly turn: number;
  readonly story: string;
  readonly choices: readonly string[];
  /**
   * Resolves when keeper, triggers and onTurnEnd are done and stored.
   * Never rejects. `problems` is for the author's screen, not the player's,
   * as diagnostics may name secret items.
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
  /** Waits for the previous turn's records first. */
  play(
    actions: readonly PlayerAction[],
    options?: { signal?: AbortSignal },
  ): Promise<TurnResult>;
  /** Back to the end of an earlier turn. Waits for any running settle. */
  undo(toTurn: number): Promise<void>;
}

const toEntries = (
  afterSeq: number,
  turn: number,
  events: readonly LogEvent[],
): LogEntry[] =>
  events.map((event, i) => ({ seq: afterSeq + i + 1, turn, event }));

export async function openGame(options: OpenGameOptions): Promise<Game> {
  const { id, library, store, models } = options;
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
  const deps: CoreDeps = { ...defaultDeps, ...options.deps };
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
    budget: TurnBudget;
    callCache: TurnCallCache;
    throwOnStoreError: boolean;
  }): Promise<{ readonly ok: boolean; readonly problems: readonly Problem[] }> {
    const { turn, budget, callCache, throwOnStoreError } = ctx;
    const problems: Problem[] = [...ctx.hostProblems];
    let keeperOk = true;
    const settleDraft = createDraft(library, state, turn);
    const ac = new AbortController();

    try {
      const keeperHappened = new Set<string>();
      let keeperJudged = false;
      for (const storyTurn of state.unkeptTurns.slice(0, MAX_KEEPER_CATCHUP)) {
        const story = state.stories.find((s) => s.turn === storyTurn);
        if (!story) continue;
        const res = await runKeeperForStory({
          state,
          settleDraft,
          story,
          model: models.keeper,
          deps,
          budget,
          signal: ac.signal,
        });
        problems.push(...res.problems);
        if (!res.ok) {
          keeperOk = false;
          break;
        }
        if (storyTurn === turn) keeperJudged = true;
        for (const ref of res.happened) keeperHappened.add(ref);
      }

      const env: AbilityEnv = {
        turn,
        model: models.host,
        random,
        deps,
        budget,
        callCache,
        signal: ac.signal,
      };
      problems.push(
        ...(await runTriggers(settleDraft, {
          turn,
          env,
          keeperHappened,
          keeperJudged,
        })),
      );
      problems.push(...(await runTurnEnds(settleDraft, env)));
      for (const p of settleDraft.problems)
        if (!problems.includes(p)) problems.push(p);

      settleDraft.push({ type: "settled" });
      const nextEntries = toEntries(state.seq, turn, settleDraft.events);
      revision = await store.append(id, revision, nextEntries);
      entries = [...entries, ...nextEntries];
      state = foldLog(entries);
    } catch (err) {
      if (throwOnStoreError) throw err;
      problems.push({
        level: "error",
        message: `Failed to settle turn ${turn}: ${errorMessage(err)}`,
      });
      return { ok: false, problems };
    }
    return {
      ok: keeperOk && problems.every((p) => p.level !== "error"),
      problems,
    };
  }

  async function ensureSettled(): Promise<void> {
    await pendingSettle;
    if (state.unsettledTurn === undefined) return;
    const turn = state.unsettledTurn;
    await settleTurn({
      turn,
      hostProblems: [],
      budget: createTurnBudget({
        maxCalls: DEFAULT_MAX_CALLS,
        deadlineMs: DEFAULT_TURN_DEADLINE_MS,
      }),
      callCache: createTurnCallCache(state.callsByTurn.get(turn) ?? []),
      throwOnStoreError: true,
    });
  }

  async function runTurn(
    rawActions: readonly PlayerAction[],
    turnOpts: {
      signal?: AbortSignal;
      opening?: { player?: OpeningPlayer };
    } = {},
  ): Promise<TurnResult> {
    const turn = state.turn + 1;
    const ac = new AbortController();
    const ext = turnOpts.signal;
    const onAbort = () => ac.abort(ext?.reason ?? abortError());
    if (ext) {
      if (ext.aborted) throw abortError(ext.reason);
      ext.addEventListener("abort", onAbort, { once: true });
    }

    const hostDraft = createDraft(library, state, turn);
    const budget = createTurnBudget({
      maxCalls: DEFAULT_MAX_CALLS,
      deadlineMs: DEFAULT_TURN_DEADLINE_MS,
      signal: ac.signal,
    });
    const callCache = createTurnCallCache();

    try {
      const prepared = turnOpts.opening
        ? prepareOpening(
            hostDraft,
            startRef,
            turnOpts.opening.player,
            deps.parseCreated,
          )
        : undefined;
      const actions = prepared
        ? prepared.actions
        : normalizeActions(rawActions, library, hostDraft.state.created);

      const hostRes = await runHostTurn({
        turn,
        library,
        state,
        draft: hostDraft,
        language,
        actions,
        model: models.host,
        random,
        deps,
        abilityRegistry,
        budget,
        callCache,
        signal: ac.signal,
        opening: prepared
          ? { startItem: prepared.startItem, playerLine: prepared.playerLine }
          : undefined,
      });
      if (ac.signal.aborted) throw abortError(ac.signal.reason);

      hostDraft.push({
        type: "story",
        actions,
        text: hostRes.story,
        choices: hostRes.choices,
      });
      const hostEntries = toEntries(state.seq, turn, hostDraft.events);
      revision = await store.append(id, revision, hostEntries);
      entries = [...entries, ...hostEntries];
      state = foldLog(entries);

      const settled = settleTurn({
        turn,
        hostProblems: hostRes.problems,
        budget: createTurnBudget({
          maxCalls: budget.remaining(),
          deadlineMs: budget.remainingMs() ?? DEFAULT_TURN_DEADLINE_MS,
        }),
        callCache,
        throwOnStoreError: false,
      });
      pendingSettle = settled;
      return { turn, story: hostRes.story, choices: hostRes.choices, settled };
    } finally {
      ext?.removeEventListener("abort", onAbort);
    }
  }

  return {
    view: () => buildView(library, state),
    start: (player) =>
      enqueue(async () => {
        await ensureSettled();
        if (entries.length > 0) throw new Error("Game has already started");
        return runTurn([], { opening: { player } });
      }),
    play: (actions, playOpts) => {
      if (playOpts?.signal?.aborted)
        return Promise.reject(abortError(playOpts.signal.reason));
      return enqueue(async () => {
        if (playOpts?.signal?.aborted) throw abortError(playOpts.signal.reason);
        await ensureSettled();
        if (playOpts?.signal?.aborted) throw abortError(playOpts.signal.reason);
        return runTurn(actions, { signal: playOpts?.signal });
      });
    },
    undo: (toTurn) =>
      enqueue(async () => {
        await ensureSettled();
        if (!Number.isInteger(toTurn) || toTurn < 0 || toTurn > state.turn)
          throw new Error(
            `Cannot undo to turn ${toTurn}; current turn is ${state.turn}`,
          );
        let targetSeq = 0;
        for (const e of entries) if (e.turn <= toTurn) targetSeq = e.seq;
        revision = await store.truncate(id, revision, targetSeq);
        entries = entries.filter((e) => e.seq <= targetSeq);
        state = foldLog(entries);
      }),
  };
}
