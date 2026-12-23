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
import {
  resolveGameLibraries,
  type AgreeChoices,
  type AgreeResult,
  type ConsentItem,
  type PendingConsent,
  type PendingPackage,
  type ReplaceChoiceOption,
  type ReplaceConflict,
} from "./consent.js";
import { say } from "./create/choices.js";
import { extendGame, validateCombinedMine } from "./create/extend.js";
import {
  assembleLibrary,
  isValidLanguage,
  normalizeSentence,
  prepareCode,
  restrictLibrary,
} from "./items/index.js";
import {
  additionHasRules,
  buildMineFiles,
  describeAddedItems,
  findDependentAdditions,
  loadMineFromAdditions,
  verifyExportedMine,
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
import { isPackageId, parseRef } from "./refs.js";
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
  runTurnEnds,
} from "./triggers/index.js";
import {
  MINE,
  SESSION,
  type Addition,
  type DecisionModel,
  type GameStore,
  type Item,
  type Json,
  type Library,
  type LoadedPackage,
  type LogEntry,
  type LogEvent,
  type Model,
  type PackageCode,
  type PackageFiles,
  type PlayerAction,
  type Problem,
  type RuleLock,
  type StoryPackage,
  type TypeItem,
} from "./types.js";

const MAX_KEEPER_CATCHUP = 3;
export {
  DEFAULT_LIMITS,
  type AgreeChoices,
  type AgreeResult,
  type ConsentItem,
  type DependentAddition,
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
  type PendingConsent,
  type PendingPackage,
  type PressRefusal,
  type PressResult,
  type ReplaceChoiceOption,
  type ReplaceConflict,
};

export interface PendingAddition {
  readonly revision: string;
  readonly addition: Addition;
  /** Plain-language summary of newly added items and self-contained rules. */
  readonly added: readonly string[];
  /** Combined consent manifest for `mine` and any active plugin affected by this addition. */
  readonly pending: PendingConsent;
}

export type ProposeAdditionResult =
  | { readonly ok: true; readonly proposal: PendingAddition }
  | {
      readonly ok: false;
      readonly reason: "unsettled" | "cannot" | "error";
      readonly message: string;
    };

export type AgreeAdditionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "stale" | "unsettled" | "conflict" | "invalid";
      readonly proposal?: PendingAddition;
      readonly message: string;
    };

export type RemoveAdditionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "unsettled" | "not_found" | "depended_on";
      readonly dependents?: readonly DependentAddition[];
      readonly message: string;
    };

export type ExportMineResult =
  | { readonly ok: true; readonly id: string; readonly files: PackageFiles }
  | { readonly ok: false; readonly error: string };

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

const sameStoryPackages = (
  a: readonly StoryPackage[],
  b: readonly StoryPackage[],
): boolean =>
  a.length === b.length &&
  a.every((p, i) => p.id === b[i]!.id && p.rules === b[i]!.rules);

const sameStringRecord = (
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean => {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k])
  );
};

const sameAgreedRecord = (
  a: Readonly<Record<string, readonly string[]>>,
  b: Readonly<Record<string, readonly string[]>>,
): boolean => {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every(
      (k) =>
        Object.hasOwn(b, k) &&
        a[k]!.length === b[k]!.length &&
        a[k]!.every((v, i) => v === b[k]![i]),
    )
  );
};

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

const clonePending = (pending: PendingConsent): PendingConsent =>
  structuredClone(pending);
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
    out.push({ ...copyItem(item), source: undefined });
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
  let abilityRegistry = buildAbilityRegistry(library);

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

  const subsetLibraries = new Map<number, Library>();
  let pendingRevision = revision;
  let pendingPackagesRef = state.packages;
  const adoptResolved = (next: ReturnType<typeof buildCurrent>): void => {
    resolved = { ...next, pending: { ...next.pending, revision } };
    library = resolved.active.library;
    abilityRegistry = buildAbilityRegistry(library);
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
    const dropped = snap.mine.filter((a) => !curMineNs.has(a.n));
    // If any rule-bearing addition from that turn was removed, treat `mine` as missing
    // so catch-up records summary only rather than half a rule set.
    if (dropped.some(additionHasRules) || kept.length === 0) return undefined;
    return buildMinePkg(kept, worldPkg, language);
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
      }).active.library;
      subsetLibraries.set(turn, sub);
    }
    return sub;
  };
  const missingRulePackagesFor = (turn: number): string[] => {
    const snap = state.storyPackages.get(turn);
    if (!snap) return [];
    const rebuiltIds = new Set(libraryFor(turn).packages.map((p) => p.id));
    return snap.use
      .filter((p) => p.rules && !rebuiltIds.has(p.id))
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

  /** Shared consent + replacement-conflict verification and atomic `packages` commit for `agree` and `agreeAddition`. */
  async function commitConsent(params: {
    readonly packagesForSim: readonly LoadedPackage[];
    readonly manifest: PendingConsent;
    readonly chosenPkgIds: readonly string[];
    readonly choices?: AgreeChoices;
    readonly nextMine: readonly Addition[];
    readonly isAddingMine?: boolean;
  }): Promise<AgreeResult> {
    const {
      packagesForSim,
      manifest,
      chosenPkgIds,
      choices,
      nextMine,
      isAddingMine = false,
    } = params;
    const manifestById = new Map(manifest.packages.map((p) => [p.id, p]));
    const prevAgreed = state.packages?.agreed ?? {};
    const prevReplacing = state.packages?.replacing ?? {};
    const nextAgreed: Record<string, readonly string[]> = { ...prevAgreed };
    for (const pid of chosenPkgIds) {
      // Union new keys onto previously agreed keys so earlier turns' panels
      // and buttons remain valid and reverting a change does not re-ask.
      const existing = Object.hasOwn(prevAgreed, pid) ? prevAgreed[pid]! : [];
      nextAgreed[pid] = [
        ...new Set([
          ...existing,
          ...manifestById.get(pid)!.items.map((i) => i.key),
        ]),
      ];
    }
    const candidateReplacing: Record<string, string> = {
      ...prevReplacing,
      ...choices?.replacing,
    };

    const sim = resolveGameLibraries({
      packages: packagesForSim,
      preparedCode,
      brought: state.packages?.brought,
      agreed: nextAgreed,
      replacing: candidateReplacing,
      revision,
      language,
    });

    // Keep already-satisfied chosen packages in a returned manifest so
    // re-submitting the same choices does not silently drop them.
    const stillPending = new Set(sim.pending.packages.map((p) => p.id));
    const toReview = (conflicts: PendingConsent["conflicts"]) =>
      clonePending({
        ...sim.pending,
        packages: [
          ...sim.pending.packages,
          ...chosenPkgIds
            .filter((pid) => !stillPending.has(pid))
            .map((pid) => manifestById.get(pid)!),
        ].sort((a, b) => cmpRef(a.id, b.id)),
        conflicts,
      });

    // Every chosen package (and `mine` when adding) must have its effective keys covered by what the player saw.
    const required = isAddingMine
      ? [...new Set([...chosenPkgIds, MINE])]
      : chosenPkgIds;
    const missingConsent = required.find((pid) => stillPending.has(pid));
    if (missingConsent !== undefined) {
      return {
        ok: false,
        reason: "stale",
        pending: toReview(sim.pending.conflicts),
        message: `Pending consent for "${missingConsent}" changed; review the updated manifest before agreeing.`,
      };
    }

    // Only packages this choice really enables (or newly added `mine` replacements) can clash.
    const activeBefore = new Set(library.packages.map((p) => p.id));
    const mineReplacedBefore = new Set(
      [...resolved.active.replacements.entries()]
        .filter(([, list]) => list.some((r) => r.package === MINE))
        .map(([target]) => target),
    );
    const nextReplacing: Record<string, string> = { ...prevReplacing };
    const undecided: ReplaceConflict[] = [];
    for (const [target, candidates] of sim.active.replacements) {
      const candIds = candidates.map((c) => c.package);
      const picked =
        choices?.replacing && Object.hasOwn(choices.replacing, target)
          ? choices.replacing[target]
          : undefined;
      const newMineReplacement =
        isAddingMine &&
        candIds.includes(MINE) &&
        !mineReplacedBefore.has(target);
      if (picked !== undefined && candIds.includes(picked)) {
        nextReplacing[target] = picked;
      } else if (candIds.length === 1) {
        // Preserve a prior choice for an uninstalled extension rather than letting another silently take over.
        if (
          !Object.hasOwn(nextReplacing, target) ||
          chosenPkgIds.includes(candIds[0]!) ||
          newMineReplacement
        ) {
          nextReplacing[target] = candIds[0]!;
        }
      } else if (
        candIds.some((pid) => !activeBefore.has(pid)) ||
        newMineReplacement
      ) {
        const conflict = sim.describeConflict(target, candidates);
        if (conflict) undecided.push(conflict);
      }
    }
    if (undecided.length > 0) {
      return {
        ok: false,
        reason: "conflict",
        pending: toReview(undecided),
        message: `Choose one extension for each replaced rule: ${undecided.map((c) => `"${c.target}" (${c.options.map((o) => o.package).join(", ")})`).join("; ")}.`,
      };
    }

    const finalRes = sameStringRecord(nextReplacing, candidateReplacing)
      ? sim
      : resolveGameLibraries({
          packages: packagesForSim,
          preparedCode,
          brought: state.packages?.brought,
          agreed: nextAgreed,
          replacing: nextReplacing,
          revision,
          language,
        });
    const nextUse = recordStoryPackages(finalRes.active.library);
    if (
      !isAddingMine &&
      state.packages &&
      sameStoryPackages(nextUse, state.packages.use) &&
      sameAgreedRecord(nextAgreed, state.packages.agreed) &&
      sameStringRecord(nextReplacing, state.packages.replacing)
    ) {
      return { ok: true };
    }

    const nextEntries = toEntries(state.seq, state.turn, [
      {
        type: "packages",
        use: nextUse,
        agreed: nextAgreed,
        replacing: nextReplacing,
        brought: [],
        mine: nextMine,
      },
    ]);
    revision = await store.append(id, revision, nextEntries);
    entries = [...entries, ...nextEntries];
    state = foldLog(entries);
    adoptResolved(finalRes);
    return { ok: true };
  }

  /**
   * Validates a candidate addition against the current state (without `brought`)
   * and builds the `PendingAddition` manifest using `resolveGameLibraries`.
   */
  function stageAddition(
    candidateItems: readonly Readonly<Record<string, Json>>[],
    candidateLock: RuleLock,
    note: string,
  ):
    | { readonly ok: true; readonly proposal: PendingAddition }
    | { readonly ok: false; readonly message: string } {
    const existingMine = state.packages?.mine ?? [];
    const otherActive = activeNonMinePackages();
    const pluginTypes = activePluginTypes();
    const check = validateCombinedMine({
      existingMine,
      candidateItems,
      candidateLock,
      usedMineIds: state.usedMineIds,
      otherActivePackages: otherActive,
      worldId: worldPkg,
      language,
      lang: plainLang,
      pluginTypes,
    });
    if (!check.ok) {
      return { ok: false, message: check.issues.join("; ") };
    }

    const addition: Addition = {
      n: state.maxMineN + 1,
      note,
      items: structuredClone(candidateItems),
      lock: structuredClone(candidateLock),
    };
    const nextMine = [...existingMine, addition];
    const nextMinePkg = loadMineFromAdditions(nextMine, {
      worldId: worldPkg,
      language,
      lang: plainLang,
      pluginTypes,
    });
    if (!nextMinePkg) {
      return { ok: false, message: "Could not load candidate addition." };
    }

    const basePending = currentPending();
    const baseKeysByPkg = new Map(
      basePending.packages.map((p) => [
        p.id,
        new Set(p.items.map((i) => i.key)),
      ]),
    );
    const activeNonMineIds = new Set(
      library.packages.map((p) => p.id).filter((pid) => pid !== MINE),
    );
    const sim = resolveGameLibraries({
      packages: [...gamePackages, nextMinePkg],
      preparedCode,
      brought: state.packages?.brought,
      agreed: state.packages?.agreed ?? {},
      replacing: state.packages?.replacing ?? {},
      revision,
      language,
    });

    const relevantPackages = sim.pending.packages.filter((pkg) => {
      if (pkg.id === MINE) return true;
      if (!activeNonMineIds.has(pkg.id)) return false;
      const before = baseKeysByPkg.get(pkg.id);
      return pkg.items.some((item) => !before?.has(item.key));
    });
    const relevantConflicts = sim.pending.conflicts.filter((c) =>
      c.options.some((o) => o.package === MINE),
    );

    const previewAssembled = assembleLibrary([nextMinePkg, ...otherActive], {
      code: "unchecked",
    });
    const consentedRuleSentences = new Set<string>();
    const newRuleSentences = new Set(
      addition.items
        .filter((it) => it.type === "rule" && typeof it.text === "string")
        .map((it) => normalizeSentence(String(it.text))),
    );
    for (const rule of nextMinePkg.rules) {
      const norm = normalizeSentence(rule.sentence);
      if (!newRuleSentences.has(norm)) continue;
      const touchesForeign = rule.items.some((rawItem) => {
        if (rawItem.type !== "trigger") return false;
        if (rawItem.replaces !== undefined) return true;
        const resolvedTr = previewAssembled.library.items.get(rawItem.ref);
        if (resolvedTr?.type !== "trigger") return false;
        return resolvedTr.outcomes.some((o) =>
          o.do.some((a) => {
            if (a.kind === "set" || a.kind === "add") {
              const p = parseRef(a.state)?.package;
              return p !== undefined && p !== MINE;
            }
            if (a.kind === "give") {
              const p = parseRef(a.thing)?.package;
              return p !== undefined && p !== MINE;
            }
            return false;
          }),
        );
      });
      if (touchesForeign) consentedRuleSentences.add(norm);
    }

    const added = describeAddedItems({
      addition,
      library: previewAssembled.library,
      minePkg: nextMinePkg,
      lang: plainLang,
      consentedRuleSentences,
    });

    return {
      ok: true,
      proposal: {
        revision,
        addition,
        added,
        pending: clonePending({
          revision,
          packages: relevantPackages,
          conflicts: relevantConflicts,
        }),
      },
    };
  }

  const unsettledMessage = (zhAction: string, enAction: string): string =>
    say(
      plainLang,
      `上一回合还没结算完，请先继续游戏或使用 /undo 后再${zhAction}。`,
      `The previous turn is not settled yet; continue playing or undo before ${enAction}.`,
    );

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
        if (manifest.revision !== revision) {
          return {
            ok: false,
            reason: "stale",
            pending: clonePending(currentPending()),
            message:
              "Pending consent changed; review the updated manifest before agreeing.",
          };
        }
        const current = currentPending();
        if (manifest.packages.length === 0 && manifest.conflicts.length === 0) {
          if (current.packages.length > 0 || current.conflicts.length > 0) {
            return {
              ok: false,
              reason: "stale",
              pending: clonePending(current),
              message:
                "Pending consent changed; review the updated manifest before agreeing.",
            };
          }
          return { ok: true };
        }

        const currentPendingIds = new Set(current.packages.map((p) => p.id));
        const manifestById = new Map(manifest.packages.map((p) => [p.id, p]));
        if (choices?.packages !== undefined) {
          const missingFromManifest = choices.packages.find(
            (pid) => currentPendingIds.has(pid) && !manifestById.has(pid),
          );
          if (missingFromManifest !== undefined) {
            return {
              ok: false,
              reason: "stale",
              pending: clonePending(current),
              message: `Pending consent for "${missingFromManifest}" is missing from the submitted manifest; review the updated manifest before agreeing.`,
            };
          }
        }
        const chosenPkgIds =
          choices?.packages !== undefined
            ? [
                ...new Set(
                  choices.packages.filter((pid) => manifestById.has(pid)),
                ),
              ]
            : manifest.packages.map((p) => p.id);

        const hasMine = (state.packages?.mine.length ?? 0) > 0;
        if (
          chosenPkgIds.some(
            (pid) => !knownPkgIds.has(pid) && !(pid === MINE && hasMine),
          )
        ) {
          return {
            ok: false,
            reason: "stale",
            pending: clonePending(current),
            message:
              "Pending consent does not match the loaded packages; review the updated manifest.",
          };
        }

        const curMine = state.packages?.mine ?? [];
        return commitConsent({
          packagesForSim: packagesWithMine(curMine, worldPkg, language),
          manifest,
          chosenPkgIds,
          choices,
          nextMine: curMine,
        });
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
          message: unsettledMessage("添加", "adding"),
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

      const drafted = await extendGame({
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
        signal: proposeOpts?.signal,
      });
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
          message: unsettledMessage("添加", "adding"),
        };
      }
      const staged = stageAddition(drafted.items, drafted.lock, note.trim());
      if (!staged.ok) {
        return { ok: false, reason: "error", message: staged.message };
      }
      return { ok: true, proposal: staged.proposal };
    },
    agreeAddition: (proposal, choices) =>
      enqueue(async (): Promise<AgreeAdditionResult> => {
        await pendingSettle;
        if (state.unsettledTurn !== undefined) {
          return {
            ok: false,
            reason: "unsettled",
            message: unsettledMessage("添加", "adding"),
          };
        }

        const restage = () =>
          stageAddition(
            proposal.addition.items,
            proposal.addition.lock,
            proposal.addition.note,
          );

        if (
          proposal.revision !== revision ||
          proposal.addition.n !== state.maxMineN + 1
        ) {
          const fresh = restage();
          if (!fresh.ok) {
            return {
              ok: false,
              reason: "invalid",
              message: fresh.message,
            };
          }
          return {
            ok: false,
            reason: "stale",
            proposal: fresh.proposal,
            message: say(
              plainLang,
              "等待确认期间游戏发生了变化，请查看更新后的清单再决定。",
              "The game changed while waiting; review the updated manifest before agreeing.",
            ),
          };
        }

        const recheck = restage();
        if (!recheck.ok) {
          return {
            ok: false,
            reason: "invalid",
            message: recheck.message,
          };
        }

        const curMine = state.packages?.mine ?? [];
        const nextMine = [...curMine, structuredClone(proposal.addition)];
        const manifestById = new Map(
          proposal.pending.packages.map((p) => [p.id, p]),
        );
        const chosenPkgIds =
          choices?.packages !== undefined
            ? [
                ...new Set(
                  choices.packages.filter((pid) => manifestById.has(pid)),
                ),
              ]
            : manifestById.has(MINE)
              ? [MINE]
              : [];

        const res = await commitConsent({
          packagesForSim: packagesWithMine(nextMine, worldPkg, language),
          manifest: proposal.pending,
          chosenPkgIds,
          choices,
          nextMine,
          isAddingMine: true,
        });
        if (res.ok) return { ok: true };
        if (res.reason === "conflict") {
          const relevantIds = new Set([
            MINE,
            ...proposal.pending.packages.map((p) => p.id),
          ]);
          return {
            ok: false,
            reason: "conflict",
            proposal: {
              ...proposal,
              pending: {
                ...res.pending,
                packages: res.pending.packages.filter((p) =>
                  relevantIds.has(p.id),
                ),
                conflicts: res.pending.conflicts.filter((c) =>
                  c.options.some((o) => o.package === MINE),
                ),
              },
            },
            message: res.message,
          };
        }
        return {
          ok: false,
          reason: res.reason,
          proposal: recheck.proposal,
          message: res.message,
        };
      }),
    removeAddition: (n) =>
      enqueue(async (): Promise<RemoveAdditionResult> => {
        await pendingSettle;
        if (state.unsettledTurn !== undefined) {
          return {
            ok: false,
            reason: "unsettled",
            message: unsettledMessage("去掉", "removing"),
          };
        }
        const curMine = state.packages?.mine ?? [];
        const target = curMine.find((a) => a.n === n);
        if (!target) {
          return {
            ok: false,
            reason: "not_found",
            message: say(
              plainLang,
              `没有编号为 #${n} 的添加记录。`,
              `No addition with number #${n}.`,
            ),
          };
        }

        const otherActive = activeNonMinePackages();
        const pluginTypes = activePluginTypes();
        const dependents = findDependentAdditions(curMine, n, otherActive, {
          worldId: worldPkg,
          language,
          lang: plainLang,
          pluginTypes,
        });
        if (dependents.length > 0) {
          const desc = dependents
            .map((d) =>
              d.names.length > 0
                ? `#${d.n}（${d.names.join(plainLang === "zh" ? "、" : ", ")}）`
                : `#${d.n}`,
            )
            .join(plainLang === "zh" ? "、" : ", ");
          return {
            ok: false,
            reason: "depended_on",
            dependents,
            message: say(
              plainLang,
              `不能去掉 #${n}：${desc} 还用到了它，请先去掉它们。`,
              `Cannot remove #${n}: ${desc} still depend on it; remove those first.`,
            ),
          };
        }

        const remaining = curMine.filter((a) => a.n !== n);
        const prevAgreed = state.packages?.agreed ?? {};
        const prevReplacing = state.packages?.replacing ?? {};
        const nextReplacing: Record<string, string> = { ...prevReplacing };

        // Drop `mine` replacement selections whose replacement belonged to the removed addition.
        const remainingMinePkg = loadMineFromAdditions(remaining, {
          worldId: worldPkg,
          language,
          lang: plainLang,
          pluginTypes,
        });
        const remainingMineReplTargets = new Set<string>();
        if (remainingMinePkg) {
          const checkAsm = assembleLibrary([remainingMinePkg, ...otherActive], {
            code: "unchecked",
          });
          for (const [tRef, list] of checkAsm.replacements) {
            if (list.some((r) => r.package === MINE)) {
              remainingMineReplTargets.add(tRef);
            }
          }
        }
        for (const [tRef, winner] of Object.entries(nextReplacing)) {
          if (winner === MINE && !remainingMineReplTargets.has(tRef)) {
            delete nextReplacing[tRef];
          }
        }

        const finalRes = resolveGameLibraries({
          packages: packagesWithMine(remaining, worldPkg, language),
          preparedCode,
          brought: state.packages?.brought,
          agreed: prevAgreed,
          replacing: nextReplacing,
          revision,
          language,
        });
        const nextEntries = toEntries(state.seq, state.turn, [
          {
            type: "packages",
            use: recordStoryPackages(finalRes.active.library),
            agreed: prevAgreed,
            replacing: nextReplacing,
            brought: [],
            mine: remaining,
          },
        ]);
        revision = await store.append(id, revision, nextEntries);
        entries = [...entries, ...nextEntries];
        state = foldLog(entries);
        adoptResolved(finalRes);
        return { ok: true };
      }),
    exportMine: (exportId): ExportMineResult => {
      const trimmed = exportId.trim();
      if (
        !trimmed ||
        trimmed !== exportId ||
        trimmed.includes("/") ||
        !isPackageId(trimmed)
      ) {
        return {
          ok: false,
          error: say(
            plainLang,
            `「${exportId}」不能当包名（只能用小写英文字母、数字和短横线），请换一个目录名。`,
            `"${exportId}" is not a valid package id (use lowercase letters, digits, and "-"); choose another directory name.`,
          ),
        };
      }
      if (trimmed === MINE || trimmed === SESSION) {
        return {
          ok: false,
          error: say(
            plainLang,
            `「${trimmed}」是保留名，不能作为导出包名，请换一个目录名。`,
            `"${trimmed}" is a reserved package id; choose another directory name.`,
          ),
        };
      }
      if (
        trimmed === worldPkg ||
        library.packages.some((p) => p.id === trimmed)
      ) {
        return {
          ok: false,
          error: say(
            plainLang,
            `「${trimmed}」和当前局里已有的包重名，请换一个目录名。`,
            `"${trimmed}" collides with a package in this game; choose another directory name.`,
          ),
        };
      }
      const curMine = state.packages?.mine ?? [];
      if (curMine.length === 0) {
        return {
          ok: false,
          error: say(
            plainLang,
            "这一局还没有自己加过内容，没有可导出的扩展。",
            "Nothing has been added in this game to export.",
          ),
        };
      }

      const pluginTypes = activePluginTypes();
      const exportLang = worldInfo?.language ?? worldPkgObj?.info?.language;
      const exportedFiles = buildMineFiles({
        id: trimmed,
        name: trimmed,
        worldId: worldPkg,
        ...(exportLang ? { language: exportLang } : {}),
        additions: curMine,
        pluginTypes,
      });
      const liveMinePkg = loadMineFromAdditions(curMine, {
        worldId: worldPkg,
        language,
        lang: plainLang,
        pluginTypes,
      });
      if (!liveMinePkg) {
        return { ok: false, error: "Could not load current additions." };
      }

      const verified = verifyExportedMine({
        exportId: trimmed,
        exportedFiles,
        liveLibrary: library,
        liveMinePkg,
        liveReplacing: state.packages?.replacing ?? {},
        otherActivePackages: activeNonMinePackages(),
        preparedCode,
      });
      if (!verified.ok) {
        return { ok: false, error: verified.error };
      }
      return { ok: true, id: trimmed, files: exportedFiles };
    },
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
    start: (player) =>
      enqueue(async () => {
        if (state.stories.length > 0)
          throw new Error("Game has already started");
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
        syncLibrary();
        recovered = recovered.filter((r) => r.turn <= toTurn);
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
