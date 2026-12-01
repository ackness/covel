import { actionsContent } from "@covel/context";
import {
  collectMediaRefIds,
  compareText,
  isControlPlanePluginDataNamespace,
  type TurnAction,
} from "@covel/shared";
import type { TurnNodeInputSummary } from "@covel/shared/branch";
import { PENDING_INTERACTION_ANSWERS_KEY } from "@covel/store/session";
import type {
  CharacterRecord,
  LorebookEntryRecord,
  PluginDataRecord,
  SessionRecord,
  StoreTransaction,
} from "@covel/store";
import { extractSnapshotSessionState } from "../snapshot/snapshot-payload-builder.js";
import { branchLorebookEntryKey, branchPluginDataKey } from "./materialize.js";
import type { BranchBasePayload, TurnStateDelta } from "./types.js";

type StoreReader = Pick<
  StoreTransaction,
  | "getSession"
  | "getSessionWriteSeq"
  | "getCharacterSchema"
  | "getCharacter"
  | "getPluginData"
  | "getLorebookEntry"
  | "getMessage"
  | "listCharacters"
  | "listPluginDataSessionScope"
  | "listSessionLorebookEntries"
  | "listRuntimeExports"
  | "listSuspensions"
  | "listSessionSummaries"
  | "listCompactedTurnMessageTags"
  | "listMessages"
  | "listTurnMessages"
  | "listPlayerInputs"
  | "listInteractionRecords"
  | "listRecordChanges"
  | "listMessagesAfter"
  | "listTurnMessagesAfter"
  | "listPlayerInputsAfter"
  | "listInteractionRecordsAfter"
>;

/** The ids of a session's unsettled interaction answers, or none. */
export function pendingInteractionAnswerIds(
  session: Pick<SessionRecord, "metadata"> | null | undefined,
): readonly string[] {
  const value = session?.metadata?.[PENDING_INTERACTION_ANSWERS_KEY];
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}

async function captureCurrentState(
  reader: StoreReader,
  sessionId: string,
  session?: SessionRecord,
) {
  const live = session ?? (await reader.getSession(sessionId));
  if (!live)
    throw new Error(`Session not found while capturing branch: ${sessionId}`);
  const [characterSchema, runtimeExports, suspensions, sessionSummaries, tags] =
    await Promise.all([
      reader.getCharacterSchema(sessionId),
      reader.listRuntimeExports(sessionId),
      reader.listSuspensions(sessionId),
      reader.listSessionSummaries(sessionId),
      reader.listCompactedTurnMessageTags(sessionId),
    ]);
  return {
    state: {
      session: extractSnapshotSessionState(live),
      characterSchema,
      runtimeExports,
      suspensions: suspensions.filter((row) => row.resolvedAt === undefined),
      sessionSummaries,
      // Compaction can delete summaries and retag older messages without a new write sequence.
      compactedMessageSummaryIds: Object.fromEntries(
        tags.map(({ id, summaryId }) => [id, summaryId]),
      ),
    },
    pendingAnswerIds: new Set(pendingInteractionAnswerIds(live)),
  };
}

/** Capture all projected rows under the session mutation lock. */
export async function captureBranchBasePayload(
  reader: StoreReader,
  sessionId: string,
  session?: SessionRecord,
) {
  const [
    captured,
    characters,
    pluginData,
    lorebookEntries,
    messages,
    turnMessages,
    inputRows,
    interactionRecords,
    writeSeq,
  ] = await Promise.all([
    captureCurrentState(reader, sessionId, session),
    reader.listCharacters(sessionId),
    reader.listPluginDataSessionScope(sessionId),
    reader.listSessionLorebookEntries(sessionId),
    reader.listMessages(sessionId),
    reader.listTurnMessages(sessionId),
    reader.listPlayerInputs(sessionId),
    reader.listInteractionRecords(sessionId),
    reader.getSessionWriteSeq(sessionId),
  ]);
  const { state, pendingAnswerIds } = captured;
  // Unsettled interaction answers belong to no committed turn: they must not
  // enter a base checkpoint, whatever created it (root, keyframe).
  const playerInputs = inputRows.filter((row) => !pendingAnswerIds.has(row.id));
  const payload: BranchBasePayload = {
    ...state,
    characters,
    pluginData: pluginData.filter(
      (row) => !isControlPlanePluginDataNamespace(row.namespace),
    ),
    lorebookEntries,
    messages,
    turnMessages,
    playerInputs,
    interactionRecords,
  };
  return {
    payload,
    messages,
    turnMessages,
    playerInputs,
    interactionRecords,
    mediaRefIds: [...collectMediaRefIds(payload)],
    writeSeq,
  };
}

const PAGE_SIZE = 500;

async function readThrough<T>(
  after: number,
  through: number,
  pageOf: (after: number, limit: number) => Promise<readonly T[]>,
  seqOf: (row: T) => number,
): Promise<T[]> {
  const rows: T[] = [];
  while (after < through) {
    const page = await pageOf(after, PAGE_SIZE);
    for (const row of page) {
      after = seqOf(row);
      if (after > through) return rows;
      rows.push(row);
    }
    if (page.length < PAGE_SIZE) break;
  }
  return rows;
}

function withoutWriteSeq<T>({
  writeSeq: _writeSeq,
  ...row
}: T & { readonly writeSeq: number }): T {
  return row as T;
}

/** Capture changes after the watermark and the current unversioned projections. */
export async function captureIncrementalDelta(
  reader: StoreReader,
  sessionId: string,
  afterWriteSeq: number,
  options?: {
    readonly adoptedMessageIds?: readonly string[];
    /** Stable ids of the interaction answer rows this capture's turn consumes. */
    readonly adoptedAnswerIds?: readonly string[];
  },
) {
  const writeSeq = await reader.getSessionWriteSeq(sessionId);
  const since = <T extends { readonly writeSeq: number }>(
    page: (after: number, limit: number) => Promise<readonly T[]>,
  ) => readThrough(afterWriteSeq, writeSeq, page, (row) => row.writeSeq);
  const [captured, changes, messages, journal, inputs, interactions] =
    await Promise.all([
      captureCurrentState(reader, sessionId),
      readThrough(
        afterWriteSeq,
        writeSeq,
        (after, limit) =>
          reader.listRecordChanges(sessionId, {
            after,
            through: writeSeq,
            limit,
          }),
        (row) => row.seq,
      ),
      since((after, limit) =>
        reader.listMessagesAfter(sessionId, after, limit),
      ),
      since((after, limit) =>
        reader.listTurnMessagesAfter(sessionId, after, limit),
      ),
      since((after, limit) =>
        reader.listPlayerInputsAfter(sessionId, after, limit),
      ),
      since((after, limit) =>
        reader.listInteractionRecordsAfter(sessionId, after, limit),
      ),
    ]);
  const characters = {
    upserts: [] as CharacterRecord[],
    deletes: [] as string[],
  };
  const pluginData = {
    upserts: [] as PluginDataRecord[],
    deletes: [] as string[],
  };
  const lorebookEntries = {
    upserts: [] as LorebookEntryRecord[],
    deletes: [] as string[],
  };
  for (const change of changes) {
    switch (change.kind) {
      case "character": {
        const row = await reader.getCharacter(sessionId, change.id);
        if (row) characters.upserts.push(row);
        else characters.deletes.push(change.id);
        break;
      }
      case "plugin_data": {
        const { pluginId, namespace, key } = change;
        if (isControlPlanePluginDataNamespace(namespace)) break;
        const row = await reader.getPluginData(
          sessionId,
          pluginId,
          namespace,
          key,
        );
        if (row) pluginData.upserts.push(row);
        else
          pluginData.deletes.push(
            branchPluginDataKey(pluginId, namespace, key),
          );
        break;
      }
      case "lorebook": {
        const row = await reader.getLorebookEntry(
          sessionId,
          change.owner,
          change.id,
        );
        if (row) lorebookEntries.upserts.push(row);
        else
          lorebookEntries.deletes.push(
            branchLorebookEntryKey(change.owner, change.id),
          );
        break;
      }
    }
  }
  const messagesById = new Map(
    messages.map((row) => [row.id, withoutWriteSeq(row)]),
  );
  for (const id of new Set(options?.adoptedMessageIds)) {
    const adopted = await reader.getMessage(sessionId, id);
    if (adopted) messagesById.set(id, adopted);
  }
  const { state, pendingAnswerIds } = captured;
  // Interaction answers belong to the turn that consumes them: window rows
  // still pending belong to a turn that has not committed (a tail sweep must
  // never keep them). The answers this capture's turn consumes are adopted by
  // their stable ids — settlement has already taken them out of the unsettled
  // set, and a retry's rows were written before its watermark, so neither the
  // window nor the pending filter can be trusted to find them.
  const missingAnswerIds = new Set(options?.adoptedAnswerIds);
  const playerInputsAdded = inputs.flatMap((row) => {
    const adopted = missingAnswerIds.delete(row.id);
    return adopted || !pendingAnswerIds.has(row.id)
      ? [withoutWriteSeq(row)]
      : [];
  });
  if (missingAnswerIds.size) {
    const olderAnswers = (await reader.listPlayerInputs(sessionId)).filter(
      ({ id }) => missingAnswerIds.has(id),
    );
    playerInputsAdded.unshift(...olderAnswers);
  }
  const delta: TurnStateDelta = {
    ...state,
    characters,
    pluginData,
    lorebookEntries,
    messagesAdded: [...messagesById.values()].sort((a, b) =>
      compareText(a.createdAt, b.createdAt),
    ),
    turnMessagesAdded: journal.map(withoutWriteSeq),
    playerInputsAdded,
    interactionRecordsAdded: interactions.map(withoutWriteSeq),
  };
  return { delta, writeSeq, mediaRefIds: [...collectMediaRefIds(delta)] };
}

export function buildTurnNodeInputSummary(
  actions: readonly TurnAction[],
  rawInputText?: string,
  hasUserBubble = false,
): TurnNodeInputSummary {
  const [action] = actions;
  const content =
    rawInputText ||
    actionsContent(actions) ||
    actions.map(({ kind }) => kind).join(", ");
  if (
    actions.length === 1 &&
    action?.text &&
    !action.interaction &&
    !action.fields &&
    (action.kind === "say" ||
      action.kind === "act" ||
      action.kind === "narrate" ||
      action.kind === "direct")
  ) {
    return { kind: "editable-text", content, actions, hasUserBubble };
  }
  return {
    kind: "structured-actions",
    content,
    actions,
    hasUserBubble,
    replayable: !actions.some((entry) => entry.interaction),
  };
}
