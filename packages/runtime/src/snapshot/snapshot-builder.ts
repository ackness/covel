/**
 * Session Snapshot Builder — aggregates all session data for client restore.
 *
 * Single entry point: buildSessionSnapshot(store, sessionId) → SessionSnapshot | null
 *
 * Queries in parallel: session, messages, characters and trace events.
 * Flattens message metadata.
 */

import {
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_SETTLEMENT_NAMESPACE,
  dimensionRecordSchema,
  dimensionSettlementReceiptSchema,
  dimensionSnapshotFromRecords,
  encodePageCursor,
  projectStoryOperationFailures,
  type SessionSnapshot,
  type SnapshotCharacter,
  type SnapshotMessage,
  type SnapshotTraceEvent,
  type TimeCursor,
} from "@covel/shared";
import type {
  SetupRuntimeState,
  StoryMessageSegment,
  TurnAction,
} from "@covel/shared";

/**
 * Restore windows: the snapshot ships the most-recent slice, not the whole
 * history, so a long session doesn't stream its entire message log and (the
 * fastest-growing) trace_events table into memory on every reconnect. Older
 * messages load on demand via the messages cursor endpoint; execution steps
 * for turns beyond the window degrade gracefully (timeline just doesn't render
 * for very old, scrolled-in turns).
 */
const SNAPSHOT_MESSAGE_LIMIT = 80;
const SNAPSHOT_TRACE_EVENT_LIMIT = 600;

/**
 * Minimal store interface for snapshot building.
 * Uses only the read methods it needs.
 *
 * Shape mirrors the authoritative session lifecycle clock.
 */
export interface SnapshotStore {
  getSession(id: string): Promise<{
    id: string;
    worldId?: string;
    status: string;
    phase: "setup" | "playing";
    completedPlayerTurns: number;
    setupRuntimes: Readonly<Record<string, SetupRuntimeState>>;
    locale: string;
    metadata?: Readonly<Record<string, unknown>>;
    activePlugins?: readonly string[];
    activeNodeId?: string | null;
    branchEpoch?: number;
  } | null>;
  /**
   * Persisted turn-tree nodes, present on DataStore implementations. When
   * the session's active node resolves here, execution steps are filtered
   * to the turns of the active branch lineage. Only the fields needed to
   * walk the ancestor chain are read.
   */
  listTurnNodes?(sessionId: string): Promise<
    readonly {
      id: string;
      parentNodeId?: string | null;
      turnId: string;
      turnIds: readonly string[];
    }[]
  >;
  listPluginData?(
    sessionId: string,
    pluginId: string,
    namespace: string,
  ): Promise<readonly { key: string; value: unknown }[]>;
  listMessagesPage(
    sessionId: string,
    opts: { limit: number; before?: TimeCursor },
  ): Promise<
    readonly {
      id: string;
      role: string;
      content: string;
      metadata?: unknown;
      createdAt: string;
    }[]
  >;
  listPlayerInputs(sessionId: string): Promise<
    readonly {
      turnId: string;
      formId: string;
      values: unknown;
      createdAt: string;
    }[]
  >;
  listCharacters(sessionId: string): Promise<
    readonly {
      id: string;
      name: string;
      aliases?: readonly string[];
      type: string;
      description?: string;
      fields?: unknown;
    }[]
  >;
  listTraceEventsPage(
    sessionId: string,
    opts: { limit: number; before?: TimeCursor },
  ): Promise<
    readonly {
      type: string;
      turnId: string;
      payload: unknown;
      createdAt: string;
    }[]
  >;
}

/**
 * Build a complete session snapshot for client restore/reconnection.
 * Returns null if the session doesn't exist.
 */
export async function buildSessionSnapshot(
  store: SnapshotStore,
  sessionId: string,
): Promise<SessionSnapshot | null> {
  const session = await store.getSession(sessionId);
  if (!session) return null;

  // Parallel queries for all session data. Messages + trace events are
  // windowed to the most-recent slice (see the *_LIMIT constants); older
  // messages load on demand via the cursor endpoint.
  const [rawMessages, playerInputs, characters, traceEvents, turnNodes] =
    await Promise.all([
      store.listMessagesPage(sessionId, { limit: SNAPSHOT_MESSAGE_LIMIT }),
      store.listPlayerInputs(sessionId),
      store.listCharacters(sessionId),
      store.listTraceEventsPage(sessionId, {
        limit: SNAPSHOT_TRACE_EVENT_LIMIT,
      }),
      session.activeNodeId && store.listTurnNodes
        ? store.listTurnNodes(sessionId)
        : Promise.resolve(undefined),
    ]);

  // The execution timeline belongs to the active branch: turns committed on
  // sibling branches never replay their steps after a checkout. Walk the
  // turn-tree ancestors of the active node and collect every turn id they
  // recorded. Turns that started on the current branch epoch but never
  // committed (failed or interrupted) stay visible so a retry renders its
  // timeline. Unbranched sessions keep the full trace window. (/api/traces
  // is deliberately untouched: /debug keeps the cross-branch history.)
  let branchFilteredTraceEvents = traceEvents;
  if (turnNodes && session.activeNodeId) {
    const byId = new Map(turnNodes.map((node) => [node.id, node] as const));
    if (byId.has(session.activeNodeId)) {
      const branchTurnIds = new Set<string>();
      const seen = new Set<string>();
      let current = byId.get(session.activeNodeId);
      while (current && !seen.has(current.id)) {
        seen.add(current.id);
        branchTurnIds.add(current.turnId);
        for (const turnId of current.turnIds) branchTurnIds.add(turnId);
        const parentId = current.parentNodeId;
        current = parentId ? byId.get(parentId) : undefined;
      }
      const currentEpoch = session.branchEpoch ?? 0;
      const currentEpochTurnIds = new Set<string>();
      for (const event of traceEvents) {
        if (event.type !== "turn.started") continue;
        const payload = event.payload as Record<string, unknown> | undefined;
        if (payload?.branchEpoch === currentEpoch) {
          currentEpochTurnIds.add(event.turnId);
        }
      }
      branchFilteredTraceEvents = traceEvents.filter(
        (event) =>
          branchTurnIds.has(event.turnId) ||
          currentEpochTurnIds.has(event.turnId),
      );
    }
  }

  // A full window (=== limit) means older messages exist; hand back the oldest
  // returned position as the cursor to fetch them. A short window reaches the
  // start of history, so there is nothing older → null.
  const oldest = rawMessages[0];
  const messagesCursor: TimeCursor | null =
    rawMessages.length === SNAPSHOT_MESSAGE_LIMIT && oldest
      ? { createdAt: oldest.createdAt, id: oldest.id }
      : null;

  // Flatten message metadata
  const messages: SnapshotMessage[] = rawMessages.map((m) => {
    const meta = (m.metadata ?? {}) as Record<string, unknown>;
    return {
      id: m.id,
      role: m.role,
      content: m.content,
      turnId: meta.turnId as string | undefined,
      runtimeId: meta.runtimeId as string | undefined,
      kind: meta.kind as string | undefined,
      block: meta.block as Record<string, unknown> | undefined,
      ...(Array.isArray(meta.segments)
        ? { segments: meta.segments as StoryMessageSegment[] }
        : {}),
      ...(Array.isArray(meta.actions)
        ? { actions: meta.actions as TurnAction[] }
        : {}),
      ...projectStoryOperationFailures({
        role: m.role,
        kind: meta.kind,
        operationFailures: meta.operationFailures,
      }),
      createdAt: m.createdAt,
    };
  });

  // An answer marks a form block of a returned message, so only the answers
  // to the turns of this window are returned. A block names its turn itself
  // or takes its message's.
  const windowTurnIds = new Set<string>();
  for (const message of messages) {
    if (message.turnId) windowTurnIds.add(message.turnId);
    const blockTurnId = (
      message.block?.meta as { turnId?: unknown } | undefined
    )?.turnId;
    if (typeof blockTurnId === "string") windowTurnIds.add(blockTurnId);
  }

  // Map characters
  const snapshotCharacters: SnapshotCharacter[] = characters.map((c) => ({
    id: c.id,
    name: c.name,
    ...(c.aliases?.length ? { aliases: c.aliases } : {}),
    type: c.type,
    description: c.description,
    fields: c.fields as Record<string, unknown> | undefined,
  }));

  // Map trace events
  const executionSteps: SnapshotTraceEvent[] = branchFilteredTraceEvents.map(
    (t) => ({
      type: t.type,
      turnId: t.turnId,
      payload: (t.payload ?? {}) as Record<string, unknown>,
      timestamp: t.createdAt,
    }),
  );

  const provider = session.metadata?._dimensionProviderPluginId;
  if (
    provider !== undefined &&
    (typeof provider !== "string" || !session.activePlugins?.includes(provider))
  )
    throw new Error("Authoritative dimension provider unavailable");
  if (provider && !store.listPluginData)
    throw new Error("Dimension read store unavailable");
  const [dimensionRows, receiptRows] = provider
    ? await Promise.all([
        store.listPluginData!(sessionId, provider, DIMENSION_DATA_NAMESPACE),
        store.listPluginData!(
          sessionId,
          provider,
          DIMENSION_SETTLEMENT_NAMESPACE,
        ),
      ])
    : [[], []];
  const dimensions = dimensionSnapshotFromRecords(
    Object.fromEntries(
      dimensionRows.map((row) => [
        row.key,
        dimensionRecordSchema.parse(row.value),
      ]),
    ),
  );
  const dimensionSettlements = receiptRows.map((row) => {
    const { source, status, sourceTurnId, error, version } =
      dimensionSettlementReceiptSchema.parse(row.value);
    return {
      source,
      status,
      sourceTurnId,
      version,
      ...(error ? { error } : {}),
    };
  });
  return {
    dimensions,
    ...(provider ? { dimensionProviderPluginId: provider } : {}),
    dimensionSettlements,
    session: {
      id: session.id,
      worldId: session.worldId,
      phase: session.phase,
      completedPlayerTurns: session.completedPlayerTurns,
      setupRuntimes: session.setupRuntimes,
      locale: session.locale,
    },
    messages,
    messagesCursor: messagesCursor ? encodePageCursor(messagesCursor) : null,
    submittedInteractions: playerInputs.flatMap((input) =>
      windowTurnIds.has(input.turnId) &&
      input.values &&
      typeof input.values === "object"
        ? [
            {
              turnId: input.turnId,
              interactionId: input.formId,
              values: input.values as Record<string, unknown>,
            },
          ]
        : [],
    ),
    characters: snapshotCharacters,
    executionSteps,
    plugins: [], // Populated by the route handler from PluginRegistry
  };
}
