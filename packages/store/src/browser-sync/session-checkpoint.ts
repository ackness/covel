import { assertWorldRevisionIdentity } from "../records/world-records.js";
import {
  BROWSER_CHECKPOINT_SCHEMA_VERSION,
  validateBrowserCheckpoint,
  type BrowserCheckpoint,
  type PersistenceProfile,
} from "./browser-sync.js";
import { PRESENTATION_BUDGET_NAMESPACE } from "@covel/shared";
import type {
  DataStore,
  RuntimeExportRecord,
  SessionRecord,
  StoreTransaction,
  TraceEventRecord,
} from "../types.js";

/**
 * A checkpoint is uploaded and downloaded whole at every action of a private
 * session, so what it holds must not grow with every turn played. The state of
 * the game does not; the journals of past executions do, and a session of a
 * hundred turns reached the upload limit on them alone.
 *
 * Turn recovery retains turn outcomes. Recent runtime rows retain only the
 * latest start and effective terminal per run, including saved-suspension
 * corrections, so checkpoint transfer cannot revive a provisional success.
 */
const RECOVERY_TRACE_TYPES = ["turn.started", "turn.completed", "turn.failed"];
const RUNTIME_TRACE_TYPES = [
  "runtime.started",
  "runtime.completed",
  "runtime.failed",
  "runtime.skipped",
];

/**
 * How many of the latest executions keep their results and runtime outputs.
 * A retry names a recent turn as its source, and nothing else reads an older
 * row. Messages, the prompt history and all game state are kept in full.
 */
const JOURNAL_EXECUTION_WINDOW = 40;

export interface ExportSessionCheckpointOptions {
  readonly profile?: PersistenceProfile;
  readonly revision: number;
  readonly actionId: string;
  readonly committedAt?: string;
  /**
   * When the source execution of the earliest unfinished background job
   * began. Such a job reads each runtime export as it was at that instant, so
   * the checkpoint keeps the revision that was live then and every later one.
   * Omitted when no job is unfinished: only the newest revision is kept.
   */
  readonly exportsReadableFrom?: string;
}

/**
 * Of each export series, the revision live at `from` and the later ones.
 * `exports` holds each series oldest to newest.
 */
function exportsReadableFrom(
  exports: readonly RuntimeExportRecord[],
  from: string,
): RuntimeExportRecord[] {
  const series = new Map<string, RuntimeExportRecord[]>();
  for (const record of exports) {
    const key = `${record.producerRuntimeId}\u0000${record.recordAs}`;
    const kept = series.get(key);
    if (!kept) series.set(key, [record]);
    else if (record.committedAt <= from) kept.splice(0, kept.length, record);
    else kept.push(record);
  }
  return [...series.values()].flat();
}

export interface ReplaceSessionCheckpointOptions {
  /** Server composition may preserve private owner/incarnation metadata here. */
  readonly session?: SessionRecord;
  /** Global worlds require separate authorization; session replacement preserves them by default. */
  readonly writeWorld?: boolean;
}

/** Export every durable session domain needed to resume execution elsewhere. */
export async function exportSessionCheckpoint(
  store: DataStore,
  sessionId: string,
  options: ExportSessionCheckpointOptions,
): Promise<BrowserCheckpoint> {
  const session = await store.getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);

  const [
    world,
    messages,
    turnMessages,
    turnResults,
    toolCalls,
    runtimeOutputs,
    interactions,
    events,
    traceEvents,
    characters,
    characterSchema,
    pluginData,
    lorebookEntries,
    sessionSummaries,
    playerInputs,
    suspensions,
    snapshots,
    worldBinding,
    seedCompletions,
    logicalTurnLedger,
    setupAttempts,
    jobStatus,
    runtimeExports,
  ] = await Promise.all([
    session.worldId ? store.getWorld(session.worldId) : Promise.resolve(null),
    store.listMessages(sessionId),
    store.listTurnMessages(sessionId),
    store.listTurnResults(sessionId),
    // The log of tool calls and the event trail have no reader: they stay in
    // the workspace that produced them.
    [] as Awaited<ReturnType<DataStore["listToolCalls"]>>,
    store.listRuntimeOutputs(sessionId),
    store.listInteractionRecords(sessionId),
    [] as Awaited<ReturnType<DataStore["listEvents"]>>,
    store.queryTraceEvents(sessionId, {
      types: [...RECOVERY_TRACE_TYPES, ...RUNTIME_TRACE_TYPES],
    }),
    store.listCharacters(sessionId),
    store.getCharacterSchema(sessionId),
    store.listPluginDataSessionScope(sessionId),
    store.listSessionLorebookEntries(sessionId),
    store.listSessionSummaries(sessionId),
    store.listPlayerInputs(sessionId),
    store.listSuspensions(sessionId),
    store.listSnapshots(sessionId),
    store.getSessionWorldBinding(sessionId),
    store.listSessionSeedCompletions(sessionId),
    store.listLogicalTurnCompletions(sessionId),
    store.listSetupAttempts(sessionId),
    store.listJobStatus(sessionId),
    // Only the newest revision of each series, unless a background job is
    // still to run: an older one is read by an execution that began before it
    // was replaced, and a queued job is the one such execution that a
    // restored workspace continues.
    options.exportsReadableFrom === undefined
      ? store.listRuntimeExports(sessionId, { latestOnly: true })
      : store
          .listRuntimeExports(sessionId)
          .then((exports) =>
            exportsReadableFrom(exports, options.exportsReadableFrom!),
          ),
  ]);

  // Rows are in the order they were written; the latest executions are last.
  const recentTurnIds = new Set(
    [...new Set(turnResults.map((result) => result.turnId))].slice(
      -JOURNAL_EXECUTION_WINDOW,
    ),
  );

  const lifecycleTurns = new Set([
    ...recentTurnIds,
    ...suspensions
      .filter((row) => !row.resolvedAt || row.resolvedAt.startsWith("claimed:"))
      .map((row) => row.turnId),
  ]);
  const runtimeTraces = new Map<string, TraceEventRecord>();
  for (const row of traceEvents) {
    if (
      !RUNTIME_TRACE_TYPES.includes(row.type) ||
      !lifecycleTurns.has(row.turnId)
    )
      continue;
    const payload = row.payload as Record<string, unknown> | null;
    if (
      !payload ||
      typeof payload.runtimeId !== "string" ||
      typeof payload.pluginId !== "string"
    )
      continue;
    const key = JSON.stringify([
      row.turnId,
      payload.pluginId,
      payload.runtimeId,
      payload.runId ?? "",
      row.type === "runtime.started",
    ]);
    runtimeTraces.set(key, row);
  }
  const retainedRuntimeTraces = new Set(runtimeTraces.values());

  // Embedding model registry IDs are local integer keys in each store backend;
  // carrying them across checkpoints breaks MemoryStore target resolution and
  // causes cross-backend FK/dimension mismatches. Target backends re-lock on demand.
  // Branch tree rows (`turn_nodes`) are excluded from browser checkpoints until
  // BrowserVault branch sync is implemented, so omit unbacked branch pointers too.
  const {
    embeddingModelId: _exportEmbeddingModelId,
    embeddingLockedAt: _exportEmbeddingLockedAt,
    activeNodeId: _exportActiveNodeId,
    branchEpoch: _exportBranchEpoch,
    branchWriteWatermark: _exportBranchWriteWatermark,
    ...portableSession
  } = session;
  const portableSnapshots = snapshots.map(
    ({ branchNodeId: _exportBranchNodeId, ...portableSnapshot }) =>
      portableSnapshot,
  );

  const checkpoint = {
    schemaVersion: BROWSER_CHECKPOINT_SCHEMA_VERSION,
    sessionId,
    profile: options.profile ?? "browser-private",
    session: portableSession,
    worldRevision: worldBinding
      ? await store.getWorldRevision(worldBinding.worldRevisionId)
      : null,
    world,
    messages,
    turnMessages,
    turnResults: turnResults.filter((result) =>
      recentTurnIds.has(result.turnId),
    ),
    toolCalls,
    runtimeOutputs: runtimeOutputs.filter((output) =>
      recentTurnIds.has(output.turnId),
    ),
    interactions,
    events,
    traceEvents: traceEvents.filter(
      (row) =>
        RECOVERY_TRACE_TYPES.includes(row.type) ||
        retainedRuntimeTraces.has(row),
    ),
    characters,
    characterSchema,
    pluginData: pluginData.filter(
      (row) =>
        row.namespace !== PRESENTATION_BUDGET_NAMESPACE &&
        row.namespace !== RUNTIME_JOB_CONTROL_NAMESPACE,
    ),
    lorebookEntries,
    sessionSummaries,
    playerInputs,
    suspensions,
    snapshots: portableSnapshots,
    worldBinding,
    seedCompletions,
    logicalTurnLedger,
    setupAttempts,
    jobStatus,
    runtimeExports,
    revision: options.revision,
    actionId: options.actionId,
    committedAt: options.committedAt ?? new Date().toISOString(),
  };
  // Store records use optional properties with `undefined`; the wire contract
  // is JSON, where such object properties are omitted. Normalize at the
  // boundary so a valid in-memory record cannot produce an invalid payload.
  return validateBrowserCheckpoint(
    JSON.parse(JSON.stringify(checkpoint)) as unknown,
  );
}

const RUNTIME_JOB_CONTROL_NAMESPACE = "_runtime_job_control";

async function writeCheckpoint(
  store: StoreTransaction,
  checkpoint: BrowserCheckpoint,
  options: ReplaceSessionCheckpointOptions,
): Promise<void> {
  const rawSession = options.session ?? checkpoint.session;
  if (rawSession.id !== checkpoint.sessionId) {
    throw new Error("Replacement session id must match the checkpoint");
  }
  const { worldRevision, worldBinding, seedCompletions } = checkpoint;
  // Verify existing revision identity before deleting or modifying the session,
  // so a conflicting revision never wipes existing session rows.
  let existingRevision = null;
  if (worldRevision) {
    existingRevision = await store.getWorldRevision(worldRevision.id);
    if (existingRevision) {
      assertWorldRevisionIdentity(worldRevision, existingRevision);
    } else {
      const sameDigest = await store.getWorldRevisionByDigest(
        worldRevision.worldId,
        worldRevision.contentDigest,
      );
      if (sameDigest) {
        throw new Error(`World revision ${worldRevision.id} is immutable`);
      }
    }
  }
  const {
    embeddingModelId: _restoreEmbeddingModelId,
    embeddingLockedAt: _restoreEmbeddingLockedAt,
    activeNodeId: _restoreActiveNodeId,
    branchEpoch: _restoreBranchEpoch,
    branchWriteWatermark: _restoreBranchWriteWatermark,
    ...session
  } = rawSession;

  // Browser uploads do not own the dispatch ledger or job sequence counters.
  // Keep them when hydrating the same incarnation, without putting them on the wire.
  const previous = await store.getSession(checkpoint.sessionId);
  const nonce = previous?.metadata?.sessionIncarnationNonce;
  const preservedControl =
    typeof nonce === "string" &&
    nonce === session.metadata?.sessionIncarnationNonce
      ? (await store.listPluginDataSessionScope(checkpoint.sessionId)).filter(
          (row) =>
            row.namespace === PRESENTATION_BUDGET_NAMESPACE ||
            row.namespace === RUNTIME_JOB_CONTROL_NAMESPACE,
        )
      : [];

  await store.deleteSession(checkpoint.sessionId);
  if (options.writeWorld && checkpoint.world)
    await store.upsertWorld(checkpoint.world);
  await store.createSession(session);
  if (worldRevision && !existingRevision) {
    await store.saveWorldRevision(worldRevision);
  }
  if (worldBinding) await store.setSessionWorldBinding(worldBinding);
  if (seedCompletions.length > 0) {
    await store.markSessionSeedsCompletedBatch(seedCompletions);
  }

  if (preservedControl.length) await store.setPluginDataBatch(preservedControl);

  for (const record of checkpoint.turnResults)
    await store.saveTurnResult(record);
  for (const record of checkpoint.toolCalls) await store.saveToolCall(record);
  for (const record of checkpoint.runtimeOutputs)
    await store.saveRuntimeOutput(record);
  for (const record of checkpoint.interactions)
    await store.saveInteractionRecord(record);
  for (const record of checkpoint.events) await store.saveEvent(record);
  for (const record of checkpoint.messages) await store.addMessage(record);
  if (checkpoint.characterSchema)
    await store.upsertCharacterSchema(checkpoint.characterSchema);
  for (const record of checkpoint.characters)
    await store.upsertCharacter(record);
  if (checkpoint.pluginData.length > 0) {
    await store.setPluginDataBatch(checkpoint.pluginData);
  }
  for (const record of checkpoint.traceEvents)
    await store.addTraceEvent(record);
  for (const record of checkpoint.turnMessages)
    await store.appendTurnMessage(record);
  for (const record of checkpoint.playerInputs)
    await store.savePlayerInput(record);
  if (checkpoint.lorebookEntries.length > 0) {
    await store.upsertLorebookEntries(checkpoint.lorebookEntries);
  }
  for (const record of checkpoint.sessionSummaries)
    await store.saveSessionSummary(record);
  for (const record of checkpoint.suspensions)
    await store.saveSuspension(record);
  for (const {
    branchNodeId: _restoreBranchNodeId,
    ...record
  } of checkpoint.snapshots)
    await store.saveSnapshot(record);
  for (const record of checkpoint.logicalTurnLedger)
    await store.insertLogicalTurnCompletion(record);
  for (const record of checkpoint.setupAttempts)
    await store.insertSetupAttempt(record);
  for (const record of checkpoint.jobStatus)
    await store.appendJobStatus(record);
  for (const record of checkpoint.runtimeExports)
    await store.appendRuntimeExport(record);
}

/** Atomically replace one transient workspace from a browser checkpoint. */
export async function replaceSessionFromCheckpoint(
  store: DataStore,
  value: BrowserCheckpoint,
  options: ReplaceSessionCheckpointOptions = {},
): Promise<void> {
  const checkpoint = validateBrowserCheckpoint(value);
  await store.withTransaction(async (tx) => {
    await writeCheckpoint(tx, checkpoint, options);
  });
}
