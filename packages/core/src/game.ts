/**
 * Game lifecycle: opening a game, starting with the opening item, playing turns
 * with two-phase atomic storage (host story append, then async keeper + triggers
 * + onTurnEnd settle append), crash recovery, optimistic concurrency via store
 * revisions, and undo.
 */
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
  allItemsOf,
  createDraft,
  foldLog,
  packageOf,
  readStateWholeValue,
  resolveItem,
  type GameState,
  type StoryTurn,
} from "./state/index.js";
import { runTriggers, runTurnEnds } from "./triggers/index.js";
import type {
  CharacterItem,
  GameStore,
  Json,
  Library,
  LogEntry,
  LogEvent,
  Model,
  PlayerAction,
  Problem,
  StateItem,
} from "./types.js";
import { toJson } from "./values.js";

const MAX_KEEPER_CATCHUP = 3;

export interface OpenGameOptions {
  readonly id: string;
  readonly library: Library;
  readonly store: GameStore;
  readonly models: { readonly host: Model; readonly keeper: Model };
  readonly language?: string;
  /** Source of chance in [0, 1), for deterministic tests. */
  readonly random?: () => number;
  /** Optional overrides for items/search functions until merged. */
  readonly deps?: Partial<CoreDeps>;
}

/** Player-facing game view; never includes secrets or author problems. */
export interface GameView {
  readonly turn: number;
  /** Non-secret state values. each: character states map public character refs to values. */
  readonly values: Readonly<Record<string, Json>>;
  /** Known non-secret characters. */
  readonly characters: readonly CharacterItem[];
  readonly stories: readonly StoryTurn[];
  readonly choices: readonly string[];
}

export interface TurnResult {
  readonly turn: number;
  readonly story: string;
  readonly choices: readonly string[];
  /**
   * Resolves when the keeper, triggers and onTurnEnd are done and stored.
   * Never rejects. `problems` is for the author's screen, not the player's,
   * because diagnostics may name secret items.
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
  start(
    player?: { name: string; text: string } | { character: string },
  ): Promise<TurnResult>;
  /** Waits for the previous turn's records first. */
  play(
    actions: readonly PlayerAction[],
    options?: { signal?: AbortSignal },
  ): Promise<TurnResult>;
  /** Back to the end of an earlier turn. Waits for any running settle. */
  undo(toTurn: number): Promise<void>;
}

function copyJson(value: Json): Json {
  const res = toJson(value);
  return res.ok ? res.value : null;
}

function copyCharacter(char: CharacterItem): CharacterItem {
  const res = toJson(char as unknown);
  return res.ok ? (res.value as unknown as CharacterItem) : char;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toEntries(
  afterSeq: number,
  turn: number,
  events: readonly LogEvent[],
): LogEntry[] {
  return events.map((event, idx) => ({
    seq: afterSeq + idx + 1,
    turn,
    event,
  }));
}

function resolvePlayableCharacter(
  raw: string,
  library: Library,
  created: GameState["created"],
): CharacterItem {
  const res = resolveItem(library, created, raw, {
    lenient: true,
    isVisible: (item) => !item.secret,
    includeCandidates: false,
    expectedType: "character",
  });
  if (!res.ok) {
    throw new Error(`Unknown or unavailable player character "${raw}"`);
  }
  const item = library.items.get(res.ref) ?? created.get(res.ref);
  if (!item || item.type !== "character" || item.secret || !item.playable) {
    throw new Error(
      `Character "${raw}" is not a public playable character`,
    );
  }
  return item;
}

function buildView(library: Library, state: GameState): GameView {
  const all = allItemsOf(library, state.created);
  const publicChars = all.filter(
    (item): item is CharacterItem => item.type === "character" && !item.secret,
  );
  const publicStates = all.filter(
    (item): item is StateItem => item.type === "state" && !item.secret,
  );

  const valueEntries: [string, Json][] = [];
  for (const st of publicStates) {
    if (st.each === "character") {
      const charEntries: [string, Json][] = publicChars.map((ch) => [
        ch.ref,
        copyJson(
          readStateWholeValue(st, state.values, state.eachValues, ch.ref),
        ),
      ]);
      valueEntries.push([st.ref, Object.fromEntries(charEntries)]);
    } else {
      valueEntries.push([
        st.ref,
        copyJson(readStateWholeValue(st, state.values, state.eachValues)),
      ]);
    }
  }

  return {
    turn: state.turn,
    values: Object.fromEntries(valueEntries),
    characters: publicChars.map(copyCharacter),
    stories: state.stories.map((s) => ({
      turn: s.turn,
      actions: s.actions.map((a) => ({ ...a })),
      text: s.text,
      choices: [...s.choices],
    })),
    choices: [...(state.stories.at(-1)?.choices ?? [])],
  };
}

export async function openGame(options: OpenGameOptions): Promise<Game> {
  const { id, library, store, models } = options;
  if (!library.start || !library.items.has(library.start)) {
    throw new Error("Cannot open game: library has no valid start item");
  }

  const startRef = library.start;
  const worldPkgId = packageOf(startRef);
  const language =
    options.language ??
    library.packages.find((p) => p.id === worldPkgId)?.language ??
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

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work, work);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function settleTurn(
    turn: number,
    hostProblems: readonly Problem[],
    budget: TurnBudget,
    callCache: TurnCallCache,
    throwOnStoreError: boolean,
  ): Promise<{ readonly ok: boolean; readonly problems: readonly Problem[] }> {
    const problems: Problem[] = [...hostProblems];
    let keeperOk = true;
    const settleDraft = createDraft(library, state);
    const settleAc = new AbortController();

    try {
      // 1. Keeper records uncovered stories oldest first, at most three per settle.
      const toKeep = state.unkeptTurns.slice(0, MAX_KEEPER_CATCHUP);
      const keeperHappened = new Set<string>();
      let keeperJudgedCurrent = false;

      for (const storyTurn of toKeep) {
        const story = state.stories.find((s) => s.turn === storyTurn);
        if (!story) continue;
        const res = await runKeeperForStory({
          state,
          settleDraft,
          story,
          model: models.keeper,
          deps,
          budget,
          signal: settleAc.signal,
        });
        problems.push(...res.problems);
        if (!res.ok) {
          keeperOk = false;
          // Stop on failure so later stories are never marked kept past an unkept gap.
          break;
        }
        if (storyTurn === turn) keeperJudgedCurrent = true;
        for (const ref of res.happened) keeperHappened.add(ref);
      }

      // 2. Sentence + code triggers, sharing the turn's ability call cache and budget.
      const env: AbilityEnv = {
        turn,
        model: models.host,
        random,
        deps,
        budget,
        callCache,
        signal: settleAc.signal,
      };
      const triggerProblems = await runTriggers(settleDraft, {
        turn,
        env,
        keeperHappened,
        keeperJudged: keeperJudgedCurrent,
      });
      problems.push(...triggerProblems);

      // 3. Package onTurnEnd hooks (20s each).
      const turnEndProblems = await runTurnEnds(settleDraft, env);
      problems.push(...turnEndProblems);

      // Include any guard errors recorded on settleDraft not already collected.
      for (const prob of settleDraft.problems) {
        if (!problems.includes(prob)) problems.push(prob);
      }

      // 4. Mark the end of the turn's second append, whether or not the keeper succeeded.
      settleDraft.recordSettled();
      const settleEntries = toEntries(state.seq, turn, settleDraft.events);
      const nextRevision = await store.append(id, revision, settleEntries);
      revision = nextRevision;
      entries = [...entries, ...settleEntries];
      state = foldLog(entries);
    } catch (err) {
      if (throwOnStoreError) throw err;
      problems.push({
        level: "error",
        code: "settle-error",
        message: `Failed to settle turn ${turn}: ${errorMessage(err)}`,
      });
      return { ok: false, problems };
    }

    const ok = keeperOk && problems.every((p) => p.level !== "error");
    return { ok, problems };
  }

  async function ensureSettled(): Promise<void> {
    await pendingSettle;
    if (state.unsettledTurn !== undefined) {
      const turn = state.unsettledTurn;
      const budget = createTurnBudget({
        maxCalls: DEFAULT_MAX_CALLS,
        deadlineMs: DEFAULT_TURN_DEADLINE_MS,
      });
      const callCache = createTurnCallCache(state.callsByTurn.get(turn) ?? []);
      await settleTurn(turn, [], budget, callCache, true);
    }
  }

  async function runTurn(
    actions: readonly PlayerAction[],
    options: {
      readonly signal?: AbortSignal;
      readonly opening?: {
        readonly player?: { name: string; text: string } | { character: string };
      };
    } = {},
  ): Promise<TurnResult> {
    const turn = state.turn + 1;
    const hostAc = new AbortController();
    const external = options.signal;
    const onExternalAbort = () => hostAc.abort(external?.reason ?? abortError());
    if (external) {
      if (external.aborted) throw abortError(external.reason);
      external.addEventListener("abort", onExternalAbort, { once: true });
    }

    const hostDraft = createDraft(library, state);
    const budget = createTurnBudget({
      maxCalls: DEFAULT_MAX_CALLS,
      deadlineMs: DEFAULT_TURN_DEADLINE_MS,
      signal: hostAc.signal,
    });
    const callCache = createTurnCallCache();

    let openingArg:
      | { readonly startItem: ReturnType<Library["items"]["get"]> & {}; readonly playerLine?: string }
      | undefined;
    let normalizedActions: PlayerAction[] = [];

    try {
      if (options.opening) {
        const startItem = library.items.get(startRef);
        if (!startItem) throw new Error(`Start item "${startRef}" is missing`);
        const { player } = options.opening;
        let playerLine: string | undefined;
        if (player && "character" in player) {
          const char = resolvePlayableCharacter(
            player.character,
            library,
            hostDraft.created,
          );
          playerLine = `Player character: ${char.name} (${char.ref})`;
        } else if (player && "name" in player) {
          if (!player.name.trim()) {
            throw new Error("Player character needs a non-empty name");
          }
          const created = deps.parseCreated(
            {
              type: "character",
              name: player.name,
              text: player.text,
              playable: true,
              secret: false,
            },
            (ref) => hostDraft.hasItem(ref),
          );
          if (!created.ok) throw new Error(created.reason);
          hostDraft.create({ kind: "setup" }, created.item);
          playerLine = `Player character: ${created.item.name} (${created.item.ref})${player.text ? ` — ${player.text}` : ""}`;
          normalizedActions = [
            { character: created.item.ref, text: player.text },
          ];
        }
        openingArg = {
          startItem,
          ...(playerLine ? { playerLine } : {}),
        };
      } else {
        normalizedActions = actions.map((action) => {
          if (action.character === undefined) return { text: action.text };
          const char = resolvePlayableCharacter(
            action.character,
            library,
            hostDraft.created,
          );
          return { character: char.ref, text: action.text };
        });
      }

      const hostRes = await runHostTurn({
        turn,
        library,
        state,
        draft: hostDraft,
        language,
        actions: normalizedActions,
        model: models.host,
        random,
        deps,
        abilityRegistry,
        budget,
        callCache,
        signal: hostAc.signal,
        ...(openingArg ? { opening: openingArg } : {}),
      });

      if (hostAc.signal.aborted) throw abortError(hostAc.signal.reason);

      hostDraft.recordStory(normalizedActions, hostRes.story, hostRes.choices);
      const hostEntries = toEntries(state.seq, turn, hostDraft.events);
      const nextRevision = await store.append(id, revision, hostEntries);
      revision = nextRevision;
      entries = [...entries, ...hostEntries];
      state = foldLog(entries);

      // The first append is the point of no return: settle continues with a fresh non-aborted signal
      // while sharing the same turn call budget (with remaining calls) and ability call cache.
      const settleBudget = createTurnBudget({
        maxCalls: budget.remaining(),
        deadlineMs: budget.remainingMs() ?? DEFAULT_TURN_DEADLINE_MS,
      });
      const settled = settleTurn(
        turn,
        hostRes.problems,
        settleBudget,
        callCache,
        false,
      );
      pendingSettle = settled;

      return {
        turn,
        story: hostRes.story,
        choices: hostRes.choices,
        settled,
      };
    } finally {
      external?.removeEventListener("abort", onExternalAbort);
    }
  }

  return {
    view() {
      return buildView(library, state);
    },

    start(player) {
      return enqueue(async () => {
        await ensureSettled();
        if (entries.length > 0) {
          throw new Error("Game has already started");
        }
        return await runTurn([], {
          opening: { ...(player ? { player } : {}) },
        });
      });
    },

    play(actions, playOptions) {
      if (playOptions?.signal?.aborted) {
        return Promise.reject(abortError(playOptions.signal.reason));
      }
      return enqueue(async () => {
        if (playOptions?.signal?.aborted) {
          throw abortError(playOptions.signal.reason);
        }
        await ensureSettled();
        if (playOptions?.signal?.aborted) {
          throw abortError(playOptions.signal.reason);
        }
        return await runTurn(actions, {
          ...(playOptions?.signal ? { signal: playOptions.signal } : {}),
        });
      });
    },

    undo(toTurn) {
      return enqueue(async () => {
        await ensureSettled();
        if (!Number.isInteger(toTurn) || toTurn < 0 || toTurn > state.turn) {
          throw new Error(
            `Cannot undo to turn ${toTurn}; current turn is ${state.turn}`,
          );
        }
        let targetSeq = 0;
        for (const entry of entries) {
          if (entry.turn <= toTurn) targetSeq = entry.seq;
        }
        const nextRevision = await store.truncate(id, revision, targetSeq);
        revision = nextRevision;
        entries = entries.filter((entry) => entry.seq <= targetSeq);
        state = foldLog(entries);
      });
    },
  };
}
