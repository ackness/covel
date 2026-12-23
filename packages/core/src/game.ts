/** Game lifecycle: queue, turn, per-half limits, two-phase atomic storage, crash recovery, undo. */
import {
  abortError,
  ACTS_MAX_CALLS_PER_TURN,
  buildRuntimeRegistry,
  createCallBudget,
  DEFAULT_LIMITS,
  resolveLimits,
  runAfterRuntimes,
  runHostTurn,
  runJudgeForStory,
  runKeeperForStory,
  type Limits,
} from "./agents/index.js";
import {
  resolveGameLibraries,
  type AgreeChoices,
  type AgreeResult,
  type ConsentItem,
  type PendingConsent,
  type PendingPackage,
  type ReplaceChoiceOption,
  type ReplaceConflict,
  type ResolvedGameLibraries,
} from "./consent.js";
import { extendGame } from "./create/extend.js";
import {
  assembleLibrary,
  isValidLanguage,
  prepareCode,
  restrictLibrary,
} from "./items/index.js";
import {
  clonePending,
  planAgree,
  planAgreeAddition,
  planExportMine,
  planRemoveAddition,
  recordStoryPackages,
  sameStoryPackages,
  stageAddition,
  unsettledMessage,
  type AgreeAdditionResult,
  type ExportMineResult,
  type GamePlanContext,
  type PackagesLogEvent,
  type PendingAddition,
  type ProposeAdditionResult,
  type RemoveAdditionResult,
} from "./midgame.js";
import {
  additionHasRules,
  loadMineFromAdditions,
  type DependentAddition,
} from "./mine.js";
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
import { pickPlainLanguage } from "./rules/index.js";
import {
  cmpRef,
  copyItem,
  Draft,
  errorMessage,
  foldLog,
  libraryInPlay,
  packageOf,
  type Ending,
  type Notice,
  type PackagesSnapshot,
} from "./state/index.js";
import { buildView, type GameView, type HeldThing } from "./view.js";
import {
  eligibleEventTriggers,
  runConditionTriggers,
  runEveryTurnTriggers,
} from "./triggers/index.js";
import {
  MINE,
  SESSION,
  type Addition,
  type DecisionModel,
  type GameStore,
  type Item,
  type Library,
  type LoadedPackage,
  type LogEntry,
  type LogEvent,
  type Model,
  type PackageCode,
  type PlayerAction,
  type Problem,
  type TurnProgress,
  type TypeItem,
} from "./types.js";

const MAX_KEEPER_CATCHUP = 3;
export {
  ACTS_MAX_CALLS_PER_TURN,
  DEFAULT_LIMITS,
  type AgreeAdditionResult,
  type AgreeChoices,
  type AgreeResult,
  type ConsentItem,
  type DependentAddition,
  type Ending,
  type ExportMineResult,
  type GameView,
  type HeldThing,
  type Limits,
  type Notice,
  type OpeningPlayer,
  type Panel,
  type PanelButton,
  type PanelCell,
  type PanelRow,
  type PendingAddition,
  type PendingConsent,
  type PendingPackage,
  type PressRefusal,
  type PressResult,
  type ProposeAdditionResult,
  type RemoveAdditionResult,
  type ReplaceChoiceOption,
  type ReplaceConflict,
};

export interface OpenGameOptions {
  readonly id: string;
  readonly packages: readonly LoadedPackage[];
  readonly code?: ReadonlyMap<string, PackageCode>;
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
   * Resolves when keeper, triggers and `after` runtimes are done and stored.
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

export interface PlayTurnOptions {
  readonly signal?: AbortSignal;
  /**
   * Read the log for what was said because this screen preview includes lines
   * from characters revealed this turn only when the story streams.
   */
  readonly onProgress?: (progress: TurnProgress) => void;
}

export interface Game {
  /** Active library as it stands now (updates after agree, add, remove, or undo). */
  readonly library: Library;
  /** Extensions waiting for player consent and any replacement conflicts. */
  pending(): PendingConsent;
  /** Commits player consent for the manifest returned by `pending()`, taking effect next turn. */
  agree(manifest: PendingConsent, choices?: AgreeChoices): Promise<AgreeResult>;
  /** Active mid-game additions in this game, in order. */
  additions(): readonly Addition[];
  /** Drafts and translates a mid-game addition from one player sentence without writing to the log. */
  proposeAddition(
    note: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ProposeAdditionResult>;
  /** Commits a staged mid-game addition after player confirmation, writing one `packages` event. */
  agreeAddition(
    proposal: PendingAddition,
    choices?: AgreeChoices,
  ): Promise<AgreeAdditionResult>;
  /** Removes an active mid-game addition if no remaining addition depends on it. */
  removeAddition(n: number): Promise<RemoveAdditionResult>;
  /** Builds and blank-game-verifies a standalone extension package from active mid-game additions. */
  exportMine(id: string): ExportMineResult;
  /** Current values, characters, stories and choices; without secrets. */
  view(): GameView;
  /** The opening, when the log is empty. Uses library.start. */
  start(
    player?: OpeningPlayer,
    options?: Pick<PlayTurnOptions, "onProgress">,
  ): Promise<TurnResult>;
  /** Waits for the previous turn's records first, and retries them if they failed. */
  play(
    actions: readonly PlayerAction[],
    options?: PlayTurnOptions,
  ): Promise<TurnResult>;
  /** Back to the end of an earlier turn. Waits for a running settle, then truncates. */
  undo(toTurn: number): Promise<void>;
  /** Sets off a panel button's effect without calling a model; recorded under the current turn. */
  press(target: {
    readonly view: string;
    readonly item: string;
  }): Promise<PressResult>;
}

/** Keeps only consent keys present in both `a` and `b` (for old-turn rebuilds). */
function intersectAgreed(
  a: Readonly<Record<string, readonly string[]>>,
  b: Readonly<Record<string, readonly string[]>>,
): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  for (const pkgId of Object.keys(a)) {
    if (!Object.hasOwn(b, pkgId)) continue;
    const bSet = new Set(b[pkgId]!);
    const shared = a[pkgId]!.filter((k) => bSet.has(k));
    if (shared.length > 0) out[pkgId] = shared;
  }
  return out;
}

const toEntries = (
  afterSeq: number,
  turn: number,
  events: readonly LogEvent[],
): LogEntry[] =>
  events.map((event, i) => ({ seq: afterSeq + i + 1, turn, event }));

/** Collects newly appearing non-world characters, places and things for `packages.brought`. */
function collectNewBrought(
  lib: Library,
  worldPkg: string,
  prevBrought: ReadonlyMap<string, Item>,
): Item[] {
  const out: Item[] = [];
  for (const item of lib.items.values()) {
    if (
      item.type !== "character" &&
      item.type !== "place" &&
      item.type !== "thing"
    ) {
      continue;
    }
    if (item.package === worldPkg || item.package === SESSION) continue;
    if (prevBrought.has(item.ref)) continue;
    const copy = copyItem(item);
    if (copy.type === "character") {
      const { acts: _acts, ...rest } = copy;
      out.push({ ...rest, source: undefined });
    } else {
      out.push({ ...copy, source: undefined });
    }
  }
  out.sort((a, b) => cmpRef(a.ref, b.ref));
  return out;
}

export async function openGame(options: OpenGameOptions): Promise<Game> {
  const { id, store, models } = options;
  // Snapshot the caller's list so external mutations cannot alter this game.
  const gamePackages = [...options.packages];
  const knownPkgIds = new Set(
    gamePackages
      .map((p) => p.info?.id)
      .filter((pkgId): pkgId is string => pkgId !== undefined),
  );
  const limits = resolveLimits(options.limits);
  if (options.language !== undefined && !isValidLanguage(options.language)) {
    throw new Error(
      `Invalid language "${options.language}": must be one line of at most 40 letters, marks, digits, spaces, "-", "_", "(" or ")"`,
    );
  }

  const preparedCode = prepareCode(gamePackages, options.code);
  const initial = await store.read(id);
  let revision = initial.revision;
  let entries: LogEntry[] = [...initial.entries];
  let state = foldLog(entries);

  const worldPkgObj = gamePackages.find((p) => p.info?.kind === "world");
  const baseWorldId = worldPkgObj?.info?.id;
  const baseWorldLang =
    options.language ??
    worldPkgObj?.info?.language ??
    gamePackages.find((p) => p.info?.language)?.info?.language ??
    "English";
  const pluginTypesFrom = (pkgs: readonly LoadedPackage[]): TypeItem[] =>
    pkgs
      .flatMap((p) => p.items)
      .filter((i): i is TypeItem => i.type === "type")
      .sort((a, b) => cmpRef(a.ref, b.ref));

  const buildMinePkg = (
    mineList: readonly Addition[] | undefined,
    worldId: string | undefined,
    langTag: string,
  ): LoadedPackage | undefined => {
    if (!mineList?.length || !worldId) return undefined;
    return loadMineFromAdditions(mineList, {
      worldId,
      language: langTag,
      lang: pickPlainLanguage(langTag, worldPkgObj?.info?.name ?? ""),
      pluginTypes: pluginTypesFrom(gamePackages),
    });
  };
  const packagesWithMine = (
    mineList: readonly Addition[] | undefined,
    worldId = baseWorldId,
    langTag = baseWorldLang,
  ): LoadedPackage[] => {
    const minePkg = buildMinePkg(mineList, worldId, langTag);
    return minePkg ? [...gamePackages, minePkg] : gamePackages;
  };

  const buildCurrent = (lang?: string) =>
    resolveGameLibraries({
      packages: packagesWithMine(
        state.packages?.mine,
        baseWorldId,
        lang ?? baseWorldLang,
      ),
      preparedCode,
      brought: state.packages?.brought,
      agreed: state.packages?.agreed ?? {},
      replacing: state.packages?.replacing ?? {},
      revision,
      language: lang ?? options.language,
      hostCalls: limits.hostCalls,
    });
  let resolved = buildCurrent();
  let library = resolved.active.library;
  if (!library.start || !library.items.has(library.start))
    throw new Error("Cannot open game: library has no valid start item");

  const startRef = library.start;
  const worldPkg = packageOf(startRef)!;
  const worldInfo = library.packages.find((p) => p.id === worldPkg);
  const language =
    options.language ??
    worldInfo?.language ??
    library.packages.find((p) => p.language)?.language ??
    "English";
  const plainLang = pickPlainLanguage(
    language,
    worldInfo?.name ?? worldPkgObj?.info?.name ?? "",
  );
  const random = options.random ?? Math.random;
  const judgeModel = models.judge ?? models.keeper;
  let runtimeRegistry = buildRuntimeRegistry(library);

  const activeNonMinePackages = (): LoadedPackage[] => {
    const activeIds = new Set(library.packages.map((p) => p.id));
    return gamePackages.filter(
      (p) => p.info !== undefined && activeIds.has(p.info.id),
    );
  };
  const activePluginTypes = (): TypeItem[] =>
    [...library.items.values()]
      .filter((i): i is TypeItem => i.type === "type")
      .sort((a, b) => cmpRef(a.ref, b.ref));

  let tail: Promise<void> = Promise.resolve();
  let pendingSettle: Promise<{
    readonly ok: boolean;
    readonly problems: readonly Problem[];
  }> = Promise.resolve({ ok: true, problems: [] });
  /** What came up while settling a turn again waits here until a play succeeds. */
  let recovered: { readonly turn: number; readonly problem: Problem }[] = [];
  /** Incremented whenever play or undo moves the timeline, so queued presses go stale even across undo+play. */
  let turnEpoch = 0;
  /** Per-turn `ctx.ask` counters per runtime ref; survives sub-draft rollbacks and seeds from `asked` logs. */
  const turnAskCounts = new Map<number, Map<string, number>>();
  const askCountsFor = (turn: number): Map<string, number> => {
    let counts = turnAskCounts.get(turn);
    if (!counts) {
      counts = new Map(state.asksByTurn.get(turn) ?? []);
      turnAskCounts.set(turn, counts);
    }
    return counts;
  };
  /** Last staged mid-game proposal shown to the player by this game instance (in memory only). */
  let lastProposal: PendingAddition | undefined;

  const subsetLibraries = new Map<number, Library>();
  let pendingRevision = revision;
  let pendingPackagesRef = state.packages;
  const adoptResolved = (next: ReturnType<typeof buildCurrent>): void => {
    resolved = { ...next, pending: { ...next.pending, revision } };
    library = resolved.active.library;
    runtimeRegistry = buildRuntimeRegistry(library);
    subsetLibraries.clear();
    pendingRevision = revision;
    pendingPackagesRef = state.packages;
  };
  const syncLibrary = (): void => {
    adoptResolved(buildCurrent(language));
  };
  const currentPending = (): PendingConsent => {
    if (pendingRevision !== revision || pendingPackagesRef !== state.packages) {
      resolved = buildCurrent(language);
      pendingRevision = revision;
      pendingPackagesRef = state.packages;
    }
    return resolved.pending;
  };

  const mineForTurn = (snap: PackagesSnapshot): LoadedPackage | undefined => {
    if (snap.mine.length === 0) return undefined;
    const curMineNs = new Set((state.packages?.mine ?? []).map((a) => a.n));
    const kept = snap.mine.filter((a) => curMineNs.has(a.n));
    return kept.length > 0 ? buildMinePkg(kept, worldPkg, language) : undefined;
  };

  const libraryFor = (turn: number): Library => {
    const snap = state.storyPackages.get(turn);
    if (!snap) return library;
    const allowed = new Set(snap.use.map((p) => p.id));
    const currentIds = library.packages.map((p) => p.id);
    if (
      snap === state.packages &&
      currentIds.length === allowed.size &&
      currentIds.every((pkgId) => allowed.has(pkgId))
    ) {
      return library;
    }
    let sub = subsetLibraries.get(turn);
    if (!sub) {
      const subset = gamePackages.filter(
        (p) => p.info !== undefined && allowed.has(p.info.id),
      );
      if (allowed.has(MINE)) {
        const snapMine = mineForTurn(snap);
        if (snapMine) subset.push(snapMine);
      }
      sub = resolveGameLibraries({
        packages: subset,
        preparedCode,
        brought: snap.brought,
        agreed: intersectAgreed(snap.agreed, state.packages?.agreed ?? {}),
        replacing: snap.replacing,
        revision,
        language,
        hostCalls: limits.hostCalls,
      }).active.library;
      subsetLibraries.set(turn, sub);
    }
    return sub;
  };
  const missingRulePackagesFor = (turn: number): string[] => {
    const snap = state.storyPackages.get(turn);
    if (!snap) return [];
    const rebuiltIds = new Set(libraryFor(turn).packages.map((p) => p.id));
    // Removing any rule-bearing addition from that turn still keeps catch-up summary-only
    // without hiding remaining additions on the current panels.
    const curMineNs = new Set((state.packages?.mine ?? []).map((a) => a.n));
    const mineDroppedRules = snap.mine.some(
      (a) => !curMineNs.has(a.n) && additionHasRules(a),
    );
    return snap.use
      .filter(
        (p) =>
          p.rules &&
          (!rebuiltIds.has(p.id) || (p.id === MINE && mineDroppedRules)),
      )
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
    /** On the last try, go on without the judge or keeper when they fail. */
    lastTry: boolean;
    /** The host's new private notes, written meanwhile. */
    plan?: Promise<string>;
  }): Promise<{ readonly ok: boolean; readonly problems: readonly Problem[] }> {
    const { turn, lastTry } = ctx;
    const settleDraft = new Draft(libraryFor(turn), state, turn);
    settleDraft.problems.push(...ctx.hostProblems);
    const plan = ctx.plan?.catch((err: unknown) => {
      settleDraft.problems.push({
        level: "notice",
        message: `The host's notes stay as they were: ${errorMessage(err)}`,
      });
      return undefined;
    });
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

          // Condition triggers, `after` runtimes (each with its own timeout), and every-turn build on the records.
          if ((judgeOk && keeperOk) || lastTry) {
            runConditionTriggers(settleDraft, random);
            await runAfterRuntimes(settleDraft, {
              random,
              codeMs: limits.codeMs,
              settleMs: limits.settleMs,
              model: models.host,
              judge: judgeModel,
              askCounts: askCountsFor(turn),
              language,
            });
            runEveryTurnTriggers(settleDraft, random);
            runConditionTriggers(settleDraft, random);
            settleDraft.push({ type: "settled" });
          }
        }
      }

      const text = await plan;
      if (text !== undefined) settleDraft.push({ type: "plan", text });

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
      const rebuiltIds = new Set(libraryFor(turn).packages.map((p) => p.id));
      for (const { id: pkgId } of recorded.use) {
        if (!rebuiltIds.has(pkgId)) {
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
      lastTry: true,
    });
    recovered.push(...problems.map((problem) => ({ turn, problem })));
  }

  /** Combines `limits.hostMs` timeout with an optional caller signal and cleans up the timer. */
  const withHostTimeout = async <T>(
    external: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    if (external?.aborted) throw abortError(external.reason);
    const timeout = new AbortController();
    const timer = setTimeout(
      () =>
        timeout.abort(
          new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          ),
        ),
      limits.hostMs,
    );
    const signal = external
      ? AbortSignal.any([external, timeout.signal])
      : timeout.signal;
    try {
      const result = await run(signal);
      if (signal.aborted) throw abortError(signal.reason);
      return result;
    } finally {
      clearTimeout(timer);
    }
  };

  async function runTurn(
    rawActions: readonly PlayerAction[],
    turnOpts: PlayTurnOptions & {
      opening?: { player?: OpeningPlayer };
    } = {},
  ): Promise<TurnResult> {
    if (turnOpts.signal?.aborted) throw abortError(turnOpts.signal.reason);
    const turn = state.turn + 1;

    const hostDraft = new Draft(library, state, turn);
    const nextUse = recordStoryPackages(library);
    const prevPackages = state.packages;
    const newBrought = collectNewBrought(
      library,
      worldPkg,
      prevPackages?.brought ?? new Map(),
    );
    if (
      !prevPackages ||
      !sameStoryPackages(nextUse, prevPackages.use) ||
      newBrought.length > 0
    ) {
      hostDraft.push({
        type: "packages",
        use: nextUse,
        agreed: prevPackages?.agreed ?? {},
        replacing: prevPackages?.replacing ?? {},
        brought: newBrought,
        mine: prevPackages?.mine ?? [],
      });
    }
    const budget = createCallBudget(limits.hostCalls);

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

    const hostRes = await withHostTimeout(turnOpts.signal, (signal) =>
      runHostTurn({
        baseLibrary: library,
        state,
        draft: hostDraft,
        language,
        actions,
        model: models.host,
        random,
        judge: judgeModel,
        askCounts: askCountsFor(turn),
        runtimeRegistry,
        budget,
        signal,
        codeMs: limits.codeMs,
        settleMs: limits.settleMs,
        actsMs: limits.actsMs,
        opening: prepared
          ? { startItem: prepared.startItem, playerLine: prepared.playerLine }
          : undefined,
        onProgress: turnOpts.onProgress,
      }),
    );

    hostDraft.push({
      type: "story",
      actions,
      text: hostRes.story,
      choices: [...hostRes.choices],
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
      lastTry: false,
      plan: hostRes.writePlan?.(AbortSignal.timeout(limits.settleMs)),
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

  const planContext = (): GamePlanContext => ({
    state,
    revision,
    worldId: worldPkg,
    exportLang: worldInfo?.language ?? worldPkgObj?.info?.language,
    language,
    plainLang,
    hostCalls: limits.hostCalls,
    gamePackages,
    knownPkgIds,
    activeLibrary: library,
    activeReplacements: resolved.active.replacements,
    otherActivePackages: activeNonMinePackages(),
    pluginTypes: activePluginTypes(),
    currentPending: currentPending(),
    lastProposal,
    preparedCode,
    packagesWithMine: (mineList) =>
      packagesWithMine(mineList, worldPkg, language),
  });

  async function appendPackages(
    event: PackagesLogEvent,
    finalRes: ResolvedGameLibraries,
  ): Promise<void> {
    const nextEntries = toEntries(state.seq, state.turn, [event]);
    revision = await store.append(id, revision, nextEntries);
    entries = [...entries, ...nextEntries];
    state = foldLog(entries);
    adoptResolved(finalRes);
  }

  return {
    get library() {
      return library;
    },
    pending: () => clonePending(currentPending()),
    agree: (manifest, choices) =>
      enqueue(async (): Promise<AgreeResult> => {
        await pendingSettle;
        if (state.unsettledTurn !== undefined) {
          return {
            ok: false,
            reason: "unsettled",
            pending: clonePending(currentPending()),
            message:
              "The previous turn is not settled yet; continue playing or undo before changing extensions.",
          };
        }
        const res = planAgree(planContext(), manifest, choices);
        if (!res.ok) return res;
        if (!res.noop) await appendPackages(res.event, res.finalRes);
        return { ok: true };
      }),
    additions: () => structuredClone(state.packages?.mine ?? []),
    proposeAddition: async (
      note,
      proposeOpts,
    ): Promise<ProposeAdditionResult> => {
      if (proposeOpts?.signal?.aborted) {
        throw abortError(proposeOpts.signal.reason);
      }
      await pendingSettle;
      if (state.unsettledTurn !== undefined) {
        return {
          ok: false,
          reason: "unsettled",
          message: unsettledMessage(plainLang, "添加", "adding"),
        };
      }

      // Snapshot player-visible state WITHOUT holding `enqueue` so concurrent
      // play/undo/agree during model thinking never deadlocks.
      const snapState = state;
      const snapMine = snapState.packages?.mine ?? [];
      const snapOtherActive = activeNonMinePackages();
      const snapMinePkg = loadMineFromAdditions(snapMine, {
        worldId: worldPkg,
        language,
        lang: plainLang,
        pluginTypes: activePluginTypes(),
      });
      const snapNoBroughtLib = assembleLibrary(
        [...snapOtherActive, ...(snapMinePkg ? [snapMinePkg] : [])],
        { code: "unchecked" },
      ).library;
      const snapFullLib = libraryInPlay(library, snapState);

      const drafted = await withHostTimeout(proposeOpts?.signal, (signal) =>
        extendGame({
          note,
          worldId: worldPkg,
          worldName: worldInfo?.name ?? worldPkg,
          language,
          lang: plainLang,
          activeLibrary: snapNoBroughtLib,
          fullLibrary: snapFullLib,
          state: snapState,
          otherActivePackages: snapOtherActive,
          existingMine: snapMine,
          usedMineIds: snapState.usedMineIds,
          model: models.host,
          signal,
        }),
      );
      if (!drafted.ok) {
        return {
          ok: false,
          reason: drafted.kind,
          message: drafted.message,
        };
      }

      // Re-evaluate against the latest state in case play/undo/agree ran while the model thought.
      await pendingSettle;
      if (state.unsettledTurn !== undefined) {
        return {
          ok: false,
          reason: "unsettled",
          message: unsettledMessage(plainLang, "添加", "adding"),
        };
      }
      const staged = stageAddition(
        planContext(),
        drafted.items,
        drafted.lock,
        note.trim(),
      );
      if (!staged.ok) {
        return { ok: false, reason: "error", message: staged.message };
      }
      lastProposal = structuredClone(staged.proposal);
      return { ok: true, proposal: staged.proposal };
    },
    agreeAddition: (proposal, choices) =>
      enqueue(async (): Promise<AgreeAdditionResult> => {
        await pendingSettle;
        if (state.unsettledTurn !== undefined) {
          return {
            ok: false,
            reason: "unsettled",
            message: unsettledMessage(plainLang, "添加", "adding"),
          };
        }
        const res = planAgreeAddition(planContext(), proposal, choices);
        if (!res.ok) {
          if (res.reason === "stale" && res.proposal) {
            lastProposal = structuredClone(res.proposal);
          }
          return res;
        }
        await appendPackages(res.event, res.finalRes);
        lastProposal = undefined;
        return { ok: true };
      }),
    removeAddition: (n) =>
      enqueue(async (): Promise<RemoveAdditionResult> => {
        await pendingSettle;
        if (state.unsettledTurn !== undefined) {
          return {
            ok: false,
            reason: "unsettled",
            message: unsettledMessage(plainLang, "去掉", "removing"),
          };
        }
        const res = planRemoveAddition(planContext(), n);
        if (!res.ok) return res;
        await appendPackages(res.event, res.finalRes);
        return { ok: true };
      }),
    exportMine: (exportId): ExportMineResult =>
      planExportMine(planContext(), exportId),
    view: () => {
      if (state.stories.length === 0) return buildView(library, state, library);
      const storyLib = libraryFor(state.turn);
      const brought = state.storyPackages.get(state.turn)?.brought;
      // Only show non-world characters/places/things once they are recorded in `brought`
      // (so even in-place package updates never display entities absent from the log).
      const viewLib = brought
        ? restrictLibrary(
            storyLib,
            (i) =>
              (i.type !== "character" &&
                i.type !== "place" &&
                i.type !== "thing") ||
              i.package === worldPkg ||
              i.package === SESSION ||
              brought.has(i.ref),
          )
        : storyLib;
      return buildView(viewLib, state, storyLib);
    },
    start: (player, startOpts) =>
      enqueue(async () => {
        if (state.stories.length > 0)
          throw new Error("Game has already started");
        return runTurn([], {
          opening: { player },
          onProgress: startOpts?.onProgress,
        });
      }),
    play: (actions, playOpts) =>
      enqueue(async () => {
        if (playOpts?.signal?.aborted) throw abortError(playOpts.signal.reason);
        await ensureSettled();
        return runTurn(actions, playOpts);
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
        syncLibrary();
        recovered = recovered.filter((r) => r.turn <= toTurn);
        for (const t of turnAskCounts.keys()) {
          if (t > toTurn) turnAskCounts.delete(t);
        }
      }),
    press: ({ view, item }) => {
      const pressedEpoch = turnEpoch;
      if (state.stories.length === 0) {
        return Promise.reject(
          new Error("Cannot press button: game has not started yet"),
        );
      }
      return enqueue(async () => {
        await pendingSettle;
        if (turnEpoch !== pressedEpoch) {
          return { ok: false, refusal: "stale" };
        }
        const { result, draft } = await runPanelPress({
          library: libraryFor(state.turn),
          state,
          target: { view, item },
          random,
          codeMs: limits.codeMs,
          language,
        });
        if (draft?.problems.length) {
          recovered.push(
            ...draft.problems.map((problem) => ({ turn: state.turn, problem })),
          );
        }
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
