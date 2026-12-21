import { orchestrationSettingsSchema } from "@covel/shared";
/**
 * Snapshot payload builder.
 *
 * Aggregates all session-scoped state needed to rebuild a session on fork
 * or restore. Produces a `SnapshotPayload` from live store reads at the
 * moment of capture.
 *
 * Automatic snapshots are captured by the server after proposal commit —
 * throttled to checkpoint cadence by `saveAutoSnapshot` (audit 2026-07-11
 * R-04), which is what keeps the full store reads below off the per-turn hot
 * path. The model history is not one of them: a snapshot takes its last ID
 * and its compaction tags. Manual and fork snapshots are captured by the
 * server routes as well.
 *
 * Session lorebook entries: included once the store
 * exposes `listSessionLorebookEntries`. World- and
 * plugin-level lorebook data remain file-backed and are re-resolved by
 * the registry on the forked session — only session-scoped entries need
 * to travel with the snapshot.
 */

import { resolveAutoAdvanceLimit } from "@covel/shared";
import type {
  DataStore,
  MessageRecord,
  SnapshotPayload,
  SnapshotSessionState,
  SessionRecord,
  CharacterRecord,
  PluginDataRecord,
  SessionSummaryRecord,
  LorebookEntryRecord,
  SuspensionRecord,
} from "@covel/store";
import { isControlPlanePluginDataNamespace } from "@covel/shared";

/** Session fields restored by both snapshots and branch checkouts. */
export function extractSnapshotSessionState(session: SessionRecord): SnapshotSessionState {
  return {
  status: session.status,
  autoAdvanceLimit: resolveAutoAdvanceLimit(
    session.metadata?.autoAdvanceLimit,
  ),
  locale: session.locale,
  activePlugins: session.activePlugins,
  runtimeModelOverrides: session.runtimeModelOverrides,
  phase: session.phase,
  completedPlayerTurns: session.completedPlayerTurns,
  setupRuntimes: session.setupRuntimes,
  seats: session.seats,
  ...(session.metadata?.orchestration !== undefined
    ? {
        orchestration: orchestrationSettingsSchema.parse(
          session.metadata.orchestration,
        ),
      }
    : {}),
  ...(typeof session.metadata?.loreOverride === "string"
    ? { loreOverride: session.metadata.loreOverride }
    : {}),
  ...(typeof session.metadata?._dimensionProviderPluginId === "string"
    ? {
        dimensionProviderPluginId:
          session.metadata._dimensionProviderPluginId,
      }
    : {}),
};
}

/**
 * Build a full snapshot payload for a session at a given turn.
 *
 * Reads characters, session-scoped plugin data, runtime exports, working
 * memory and the messages cursor.
 */
export async function buildSnapshotPayload(
  store: DataStore,
  sessionId: string,
  turnId: string,
): Promise<SnapshotPayload> {
  const session = await store.getSession(sessionId);
  if (!session) {
    throw new Error(`Session not found while building snapshot: ${sessionId}`);
  }

  // Characters
  const characters: readonly CharacterRecord[] =
    await store.listCharacters(sessionId);

  // Plugin data — union two sources:
  //  1. pluginIds appearing in any runtime_result for the session.
  //  2. pluginIds that actually wrote plugin_data (via the session-scope
  //     list — audit 2026-04-20 finding 7.2). Source #1 alone misses
  //     plugins that wrote during install hooks, data-only providers, and
  //     plugins that suspended before producing any runtime result.
  //
  // One query returns every plugin_data row for the session, which is exactly
  // what the payload needs: a plugin with no rows contributes nothing here,
  // and a plugin that never produced a runtime result still travels.
  // Control-plane namespaces (job rows, the log ring) stay behind.
  // Vector progress lives in its own table and does not enter plugin snapshots.
  const pluginData: readonly PluginDataRecord[] = (
    await store.listPluginDataSessionScope(sessionId)
  ).filter((row) => !isControlPlanePluginDataNamespace(row.namespace));

  const runtimeExports = await store.listRuntimeExports(sessionId, {
    latestOnly: true,
  });

  // Messages cursor — last turn_message.id for this session. One row and the
  // compaction tags below are all a snapshot takes from the model history, so
  // neither read carries the text of the log.
  const messagesCursor =
    (await store.listRecentTurnMessages(sessionId, 1)).at(-1)?.id ?? "";
  const displayMessagesBoundary = await captureDisplayMessagesBoundary(
    store,
    sessionId,
  );

  // Compaction summaries are part of the durable conversation state. Capture
  // exactly the records referenced by the message prefix represented by this
  // cursor; unrelated/orphan summaries must not leak into a fork. Conversely,
  // a tag without its summary would hide raw history after restore, so fail the
  // snapshot build instead of persisting an incomplete payload.
  const requiredSummaryIds = new Set<string>();
  const compactedMessageSummaryIds: Record<string, string> = {};
  for (const tag of await store.listCompactedTurnMessageTags(sessionId)) {
    requiredSummaryIds.add(tag.summaryId);
    compactedMessageSummaryIds[tag.id] = tag.summaryId;
  }
  const allSessionSummaries = await store.listSessionSummaries(sessionId);
  const summariesById = new Map(
    allSessionSummaries.map((summary) => [summary.id, summary] as const),
  );
  const sessionSummaries: SessionSummaryRecord[] = [];
  for (const summaryId of requiredSummaryIds) {
    const summary = summariesById.get(summaryId);
    if (!summary) {
      throw new Error(
        `Turn messages reference missing session summary while building snapshot: ${summaryId}`,
      );
    }
    sessionSummaries.push(summary);
  }

  // Session lorebook entries — FU-4 close-out. Only session-scoped entries
  // travel with the snapshot; world/plugin-level entries are re-resolved
  // from the package registry on the forked session.
  const lorebookEntries: readonly LorebookEntryRecord[] =
    await store.listSessionLorebookEntries(sessionId);

  // Suspensions — capture only unresolved records (audit 2026-04-20
  // finding 7.3). Resolved / claimed (`resolvedAt` set) suspensions are
  // either already finished or in-flight; the child session has no way to
  // take over a mid-flight resume, so they are excluded. Each record's
  // `pendingContinuation` travels with the snapshot so a forked session can
  // POST /suspensions/:suspensionId/resume with the copy.
  const allSuspensions: readonly SuspensionRecord[] =
    await store.listSuspensions(sessionId);
  const suspensions: readonly SuspensionRecord[] = allSuspensions.filter(
    (s) => s.resolvedAt === undefined,
  );

  const payload: SnapshotPayload = {
    // Version 3 is the sole supported snapshot schema.
    schemaVersion: 3,
    turnId,
    session: extractSnapshotSessionState(session),
    worldBinding: await store.getSessionWorldBinding(sessionId),
    seedCompletions: await store.listSessionSeedCompletions(sessionId),
    characters,
    characterSchema: await store.getCharacterSchema(sessionId),
    pluginData,
    runtimeExports,
    sessionSummaries,
    compactedMessageSummaryIds,
    lorebookEntries,
    suspensions,
    messagesCursor,
    displayMessagesBoundary,
  };
  // Capture the JSON contract, including omission of undefined object fields.
  // The live MemoryStore may still contain those fields; do not mutate its rows.
  return JSON.parse(JSON.stringify(payload)) as SnapshotPayload;
}

/** Preserve insertion order inside the last captured timestamp, excluding later ties. */
export function selectDisplayMessagesThroughBoundary(
  messages: readonly MessageRecord[],
  boundary: SnapshotPayload["displayMessagesBoundary"],
): MessageRecord[] {
  if (!boundary) return [];
  const ids = new Set(boundary.ids);
  return messages.filter(
    (message) => message.createdAt < boundary.createdAt || ids.has(message.id),
  );
}

/** Read only the newest timestamp group, even when it spans multiple pages. */
async function captureDisplayMessagesBoundary(
  store: DataStore,
  sessionId: string,
): Promise<SnapshotPayload["displayMessagesBoundary"]> {
  let before: { createdAt: string; id: string } | undefined;
  let createdAt: string | undefined;
  const ids: string[] = [];
  while (true) {
    const page = await store.listMessagesPage(sessionId, {
      limit: 100,
      before,
    });
    if (page.length === 0) break;
    createdAt ??= page[page.length - 1]!.createdAt;
    ids.push(
      ...page
        .filter((message) => message.createdAt === createdAt)
        .map((message) => message.id),
    );
    const oldest = page[0]!;
    if (page.length < 100 || oldest.createdAt < createdAt) break;
    before = { createdAt: oldest.createdAt, id: oldest.id };
  }
  return createdAt === undefined ? null : { createdAt, ids };
}
