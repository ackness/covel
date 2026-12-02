import { z } from "zod";
import { isScopedRuntimeRecovery } from "./scheduling.js";
import { currentCharacterField } from "@covel/context";
import { snapshotPlayerInput } from "./turn-digest.js";
import type {
  PlayerInputSubmission,
  RuntimeManifest,
  RuntimeResult,
  SetupRuntimeState,
  TurnInput,
} from "@covel/shared";
import {
  getRuntimeSpec,
  isSetupRuntime,
  promptHistoryTransformV1,
  stageMessageOrder,
  turnDigestSchema,
} from "@covel/shared";
import type {
  DataStore,
  SessionRecord,
  TurnMessageRecord,
  TurnResultRecord,
} from "@covel/store";
import { resolveActiveBranchTurnIds } from "../branch/materialize.js";
import { journalOf } from "../execution-journal.js";
import type { TurnExecutorDeps } from "./turn-executor-types.js";
import {
  readRuntimeTriggerLedger,
  turnsSinceLastTrigger,
  type RuntimeTriggerRecord,
} from "../trigger/trigger-ledger.js";

const previousOperationsSchema = z.array(
  z.object({
    operations: z
      .array(
        z.object({
          status: z.string(),
          summary: z.string(),
          invokedBy: z.object({ runtimeId: z.string() }),
        }),
      )
      .optional(),
  }),
);

export interface TurnSessionCharacter {
  readonly id?: string;
  readonly name: string;
  readonly type: string;
  readonly description?: string;
  readonly fields?: Record<string, unknown>;
}

export interface TurnSessionMeta {
  readonly failedOperationSummaries?: Readonly<
    Record<string, readonly string[]>
  >;
  readonly turnNumber: number;
  /** `completedPlayerTurns + 1`, frozen for the execution. */
  readonly logicalTurn: number;
  readonly characters: readonly TurnSessionCharacter[];
  /** The primary seat's current character; absent when no seat binds one. */
  readonly currentCharacterId?: string;
  readonly lastPlayerInput: PlayerInputSubmission | null;
  readonly lastFormValues: Record<string, unknown> | undefined;
}

export interface LoadedTurnSessionState {
  /**
   * The session row as this execution read it, `null` without a store or a
   * row. The context snapshot is built from it, not from a second read.
   */
  readonly session: SessionRecord | null;
  readonly messageHistory: readonly TurnMessageRecord[];
  /** Bounded canonical tail for lore scanning, including compacted rows. */
  readonly recentMessages: readonly TurnMessageRecord[];
  /** Player message waiting for the execution's commit transaction. */
  readonly journalMessages: readonly TurnMessageRecord[];
  /** Committed runs per runtime (`maxTriggerCount`). */
  readonly runtimeTriggerCounts: ReadonlyMap<string, number>;
  /** Player turns since each runtime last ran; absent when it never ran. */
  readonly runtimeTurnsSinceLastTrigger: ReadonlyMap<string, number>;
  readonly sessionMeta: TurnSessionMeta;
  readonly sessionStatus: "active" | "paused" | "ended";
  readonly turnNumber: number;
  /** Persisted setup/main band. Drives band selection and turn accounting. */
  readonly phase: "setup" | "playing";
  /** Committed main-loop player turns; `logicalTurn = completedPlayerTurns + 1`. */
  readonly completedPlayerTurns: number;
  /** Per-setup-runtime mirror frozen at execution start (setup gate + generation). */
  readonly setupRuntimes: Readonly<Record<string, SetupRuntimeState>>;
}

export async function loadTurnSessionState(args: {
  readonly input: TurnInput;
  readonly deps: TurnExecutorDeps;
  readonly shouldAppendPlayerMessage: boolean;
}): Promise<LoadedTurnSessionState> {
  const { input, deps, shouldAppendPlayerMessage } = args;

  // A detached stage reads the form its source turn saw, not the newest one.
  const sourceDigest = input.detachedStage
    ? turnDigestSchema.parse(input.detachedStage.turnDigest)
    : null;
  if (
    sourceDigest &&
    (sourceDigest.turnId !== input.detachedStage?.sourceTurnId ||
      (sourceDigest.lastPlayerInput &&
        sourceDigest.lastPlayerInput.sessionId !== input.sessionId))
  ) {
    throw new Error(
      "Detached source snapshot does not belong to this execution",
    );
  }
  let lastPlayerInput: PlayerInputSubmission | null = snapshotPlayerInput(
    sourceDigest?.lastPlayerInput ?? null,
  );

  // Bounded per-turn reads: the player count is a store-side aggregate over
  // the FULL log and trigger history comes from the trigger ledger, while the
  // in-memory history is only the uncompacted suffix — the compacted prefix is
  // represented by session summaries at prompt-build time, so a long session
  // never re-loads its whole history every turn.
  const failedOperationSummaries: Record<string, string[]> =
    Object.create(null);
  let messageHistory: readonly TurnMessageRecord[] = [];
  let recentMessages: readonly TurnMessageRecord[] = [];
  let turnNumber = 0;
  // Trigger history comes only from committed executions; this execution's
  // runs are counted when finalize succeeds.
  let triggerLedger: ReadonlyMap<string, RuntimeTriggerRecord> = new Map();
  let session: SessionRecord | null = null;
  let sessionCharacters: TurnSessionCharacter[] = [];
  const journalMessages: TurnMessageRecord[] = [];
  if (deps.store) {
    // No read here needs the result of another, so the turn waits for the
    // slowest of them, not for their sum.
    const sessionPromise =
      deps.delegation?.sessionAtAdmission !== undefined
        ? Promise.resolve(deps.delegation.sessionAtAdmission)
        : deps.store.getSession(input.sessionId);
    const [
      uncompacted,
      stats,
      ledger,
      sessionRecord,
      charRecords,
      newest,
      recent,
      previousTurn,
    ] = await Promise.all([
      deps.store.listUncompactedTurnMessages(input.sessionId),
      deps.store.getTurnMessageStats(input.sessionId),
      readRuntimeTriggerLedger(deps.store, input.sessionId),
      sessionPromise,
      deps.store.listCharacters(input.sessionId),
      input.detachedStage
        ? lastPlayerInput
        : loadLastPlayerInput(deps.store, input.sessionId),
      deps.store.listRecentTurnMessages(input.sessionId, 20),
      (input.origin === "player" || input.origin === "continuation") &&
      !isScopedRuntimeRecovery(input)
        ? sessionPromise.then((resolved) =>
            loadPreviousCommittedTurn(deps.store!, input.sessionId, resolved),
          )
        : null,
    ]);
    const previous = previousOperationsSchema.safeParse(
      previousTurn?.runtimeResults,
    );
    if (previous.success)
      for (const result of previous.data)
        for (const operation of result.operations ?? [])
          if (operation.status === "failed")
            (failedOperationSummaries[operation.invokedBy.runtimeId] ??=
              []).push(operation.summary);
    messageHistory = uncompacted;
    recentMessages = recent;
    turnNumber = stats.playerMessageCount;
    triggerLedger = ledger;
    session = sessionRecord;
    sessionCharacters = charRecords.map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      description: c.description,
      fields: c.fields as Record<string, unknown>,
    }));
    lastPlayerInput = newest;
  }

  if (deps.store && shouldAppendPlayerMessage) {
    const playerMessage: TurnMessageRecord = {
      id: crypto.randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      sourceType: "player",
      role: "user",
      content: input.playerMessage,
      order: 0,
      createdAt: new Date().toISOString(),
    };
    journalMessages.push(playerMessage);
  }

  const sessionStatus = session?.status ?? "active";
  const phase = session?.phase ?? "playing";
  const completedPlayerTurns = session?.completedPlayerTurns ?? 0;
  const setupRuntimes = session?.setupRuntimes ?? {};

  return {
    session,
    messageHistory,
    recentMessages,
    journalMessages,
    runtimeTriggerCounts: new Map(
      [...triggerLedger].map(([runtimeId, record]) => [
        runtimeId,
        record.count,
      ]),
    ),
    // This execution's own player message counts as the turn it observes.
    runtimeTurnsSinceLastTrigger: turnsSinceLastTrigger(
      triggerLedger,
      completedPlayerTurns + (shouldAppendPlayerMessage ? 1 : 0),
    ),
    sessionMeta: {
      failedOperationSummaries,
      turnNumber,
      logicalTurn:
        input.detachedStage?.sourceLogicalTurn ??
        input.logicalTurn ??
        completedPlayerTurns + 1,
      characters: sessionCharacters,
      ...currentCharacterField(session?.seats ?? [], sessionCharacters),
      lastPlayerInput,
      lastFormValues: lastPlayerInput?.values,
    },
    sessionStatus,
    turnNumber,
    phase,
    completedPlayerTurns,
    setupRuntimes,
  };
}

export async function buildProjectedPromptHistory(args: {
  readonly input: TurnInput;
  readonly deps: TurnExecutorDeps;
  readonly messageHistory: readonly TurnMessageRecord[];
}): Promise<readonly TurnMessageRecord[]> {
  const { input, deps, messageHistory } = args;
  const promptHistory = messageHistory.filter(
    (msg) => !(msg.turnId === input.turnId && msg.sourceType === "player"),
  );

  if (!deps.extensionExecution) return promptHistory;
  const result = await deps.extensionExecution.run(promptHistoryTransformV1, {
    messages: promptHistory,
    turnId: input.turnId,
  });
  return result.messages;
}

/**
 * Story text this execution produced in the stages before `manifest` runs.
 *
 * The committed history stops at the previous turn, and only the player
 * message of the running turn is added to it. A runtime that runs after the
 * story would read a conversation that ends on the previous narrative and
 * answer that state, so the story messages waiting in the execution journal
 * are shown to it as the next turn's history will show them. Only earlier
 * stages count: they have settled, so the result does not depend on which
 * parallel sibling finished first. A retry seed belongs to another turn, whose
 * story the history already holds.
 */
export function projectExecutionStory(args: {
  readonly manifest: RuntimeManifest;
  readonly input: TurnInput;
  readonly activeRuntimes: readonly RuntimeManifest[];
  readonly completedResults: ReadonlyMap<string, RuntimeResult>;
}): readonly TurnMessageRecord[] {
  const { manifest, input, activeRuntimes, completedResults } = args;
  const stage = stageMessageOrder(getRuntimeSpec(manifest).stage);
  const story = new Set(
    activeRuntimes
      .filter((runtime) => runtime.outputKind === "story")
      .map((runtime) => runtime.name),
  );
  return [...completedResults.values()]
    .filter(
      (result) => result.status === "success" && story.has(result.runtimeId),
    )
    .flatMap((result) => journalOf(result))
    .filter(
      (message) =>
        message.turnId === input.turnId &&
        message.order < stage &&
        message.content.trim().length > 0,
    )
    .sort((a, b) => a.order - b.order);
}

/**
 * Resolve the setup-band runtimes and whether the session is still in the setup
 * band.
 *
 * The band decision reads the persisted `phase`, the sole scheduling source of
 * truth. Setup completion details live in `setupRuntimes`.
 */
export function getPreGameRuntimeState(
  activeRuntimes: readonly RuntimeManifest[],
  phase: "setup" | "playing",
): {
  readonly preGameRuntimes: readonly RuntimeManifest[];
  readonly isPreGamePending: boolean;
} {
  const preGameRuntimes = activeRuntimes.filter(isSetupRuntime);
  const isPreGamePending = phase === "setup";
  return { preGameRuntimes, isPreGamePending };
}

/** Called once after execution admission, including a new resume invocation. */
export async function loadLastPlayerInput(
  store: import("@covel/store").DataStore | undefined,
  sessionId: string,
): Promise<PlayerInputSubmission | null> {
  return snapshotPlayerInput(
    (await store?.getLatestPlayerInput(sessionId)) ?? null,
  );
}

/**
 * Resolve the latest committed player/continuation turn on the active branch.
 * Unbranched sessions fall back to the session-wide query.
 */
async function loadPreviousCommittedTurn(
  store: DataStore,
  sessionId: string,
  existingSession: SessionRecord | null,
): Promise<TurnResultRecord | null> {
  const lineage = await resolveActiveBranchTurnIds(
    store,
    sessionId,
    existingSession,
  );
  if (!lineage) {
    const [previous] = await store.queryTurnResults(sessionId, {
      origins: ["player", "continuation"],
      commitStatus: "committed",
      newestFirst: true,
      limit: 1,
    });
    return previous ?? null;
  }
  for (const turnId of lineage.orderedTurnIds) {
    const [previous] = await store.queryTurnResults(sessionId, {
      turnId,
      origins: ["player", "continuation"],
      commitStatus: "committed",
      newestFirst: true,
      limit: 1,
    });
    if (previous) return previous;
  }
  return null;
}
