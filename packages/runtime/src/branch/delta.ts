import { branchLorebookEntryKey, branchPluginDataKey } from "./materialize.js";
import type { BranchCollectionDelta, TurnStateDelta } from "./types.js";

function mergeCollection<T>(
  first: BranchCollectionDelta<T> | undefined,
  second: BranchCollectionDelta<T> | undefined,
  keyOf: (row: T) => string,
): BranchCollectionDelta<T> | undefined {
  if (!first && !second) return undefined;
  const changes = new Map<string, T | null>();
  for (const delta of [first, second]) {
    if (!delta) continue;
    for (const key of delta.deletes) {
      changes.delete(key);
      changes.set(key, null);
    }
    for (const row of delta.upserts) {
      const key = keyOf(row);
      changes.delete(key);
      changes.set(key, row);
    }
  }
  const upserts: T[] = [];
  const deletes: string[] = [];
  for (const [key, row] of changes) {
    if (row === null) deletes.push(key);
    else upserts.push(row);
  }
  return { upserts, deletes };
}

function history<T>(
  upserts?: readonly T[],
): BranchCollectionDelta<T> | undefined {
  return upserts && { upserts, deletes: [] };
}

function idOf(row: { readonly id: string }): string {
  return row.id;
}

/** Compose changes in commit order. The most recent operation on a key wins. */
export function mergeTurnStateDeltas(
  first: TurnStateDelta | undefined,
  second: TurnStateDelta,
): TurnStateDelta {
  if (!first) return second;
  const messages = mergeCollection(
    history(first.messagesAdded),
    history(second.messagesAdded),
    idOf,
  );
  const journal = mergeCollection(
    history(first.turnMessagesAdded),
    history(second.turnMessagesAdded),
    idOf,
  );
  const inputs = mergeCollection(
    history(first.playerInputsAdded),
    history(second.playerInputsAdded),
    idOf,
  );
  const interactions = mergeCollection(
    history(first.interactionRecordsAdded),
    history(second.interactionRecordsAdded),
    idOf,
  );
  return {
    session: second.session ?? first.session,
    characterSchema:
      second.characterSchema === undefined
        ? first.characterSchema
        : second.characterSchema,
    runtimeExports: second.runtimeExports ?? first.runtimeExports,
    suspensions: second.suspensions ?? first.suspensions,
    sessionSummaries: second.sessionSummaries ?? first.sessionSummaries,
    compactedMessageSummaryIds:
      second.compactedMessageSummaryIds ?? first.compactedMessageSummaryIds,
    characters: mergeCollection(first.characters, second.characters, idOf),
    pluginData: mergeCollection(first.pluginData, second.pluginData, (row) =>
      branchPluginDataKey(row.pluginId, row.namespace, row.key),
    ),
    lorebookEntries: mergeCollection(
      first.lorebookEntries,
      second.lorebookEntries,
      (row) => branchLorebookEntryKey(row.owner, row.id),
    ),
    messagesAdded: messages?.upserts,
    turnMessagesAdded: journal?.upserts,
    playerInputsAdded: inputs?.upserts,
    interactionRecordsAdded: interactions?.upserts,
  };
}
