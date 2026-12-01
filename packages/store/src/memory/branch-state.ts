import { isControlPlanePluginDataNamespace } from "@covel/shared";
import {
  characterKey,
  lorebookEntryKey,
  pluginDataKey,
} from "../common/keys.js";
import { SessionNotFoundError } from "../errors.js";
import {
  branchSessionPatch,
  restoreTurnMessage,
} from "../records/branch-session-state.js";
import type { StoreTransaction } from "../types.js";
import {
  deleteArrayRowsBySession,
  deleteMapRowsBySession,
  rebuildMessagePositions,
} from "./collection-helpers.js";
import type { MemoryState } from "./memory-types.js";
import { withBranchStateRollback } from "./transaction-methods.js";

function assertNewKey(keys: Set<string>, key: string, label: string): void {
  if (keys.has(key)) throw new Error(`${label} already exists: ${key}`);
  keys.add(key);
}

type BranchStateWriter = Pick<
  StoreTransaction,
  | "updateSession"
  | "upsertCharacterSchema"
  | "deleteCharacter"
  | "upsertCharacter"
  | "deletePluginData"
  | "setPluginData"
  | "deleteLorebookEntry"
  | "upsertLorebookEntries"
  | "appendRuntimeExport"
  | "saveSuspension"
  | "deleteSessionSummaries"
  | "saveSessionSummary"
  | "addMessage"
  | "appendTurnMessage"
  | "savePlayerInput"
  | "saveInteractionRecord"
  | "getSessionWriteSeq"
>;

export function createMemoryBranchStateReplacement(
  state: MemoryState,
  store: BranchStateWriter,
): StoreTransaction["replaceSessionBranchState"] {
  return async (sessionId, input) => {
    if (!state.sessions.has(sessionId))
      throw new SessionNotFoundError(sessionId);
    return withBranchStateRollback(state, async () => {
      await store.updateSession(sessionId, branchSessionPatch(input));
      state.characterSchemas.delete(sessionId);
      if (input.characterSchema) {
        await store.upsertCharacterSchema({
          ...input.characterSchema,
          sessionId,
        });
      }

      for (const row of state.characters.values()) {
        if (row.sessionId === sessionId)
          await store.deleteCharacter(sessionId, row.id);
      }
      for (const row of input.characters) {
        const key = characterKey(sessionId, row.id);
        if (state.characters.has(key))
          throw new Error(`Character already exists: ${row.id}`);
        await store.upsertCharacter({ ...row, sessionId });
      }

      const pluginDataIds = new Set<string>();
      for (const row of state.pluginData.values()) {
        if (
          row.sessionId === sessionId &&
          !isControlPlanePluginDataNamespace(row.namespace)
        ) {
          await store.deletePluginData(
            sessionId,
            row.pluginId,
            row.namespace,
            row.key,
          );
        } else {
          pluginDataIds.add(row.id);
        }
      }
      for (const row of input.pluginData) {
        if (isControlPlanePluginDataNamespace(row.namespace)) continue;
        assertNewKey(pluginDataIds, row.id, "Plugin data id");
        const key = pluginDataKey(
          sessionId,
          row.pluginId,
          row.namespace,
          row.key,
        );
        if (state.pluginData.has(key))
          throw new Error(`Plugin data already exists: ${key}`);
        await store.setPluginData({ ...row, sessionId });
      }

      for (const row of state.lorebookEntries.values()) {
        if (row.sessionId === sessionId)
          await store.deleteLorebookEntry(sessionId, row.owner, row.id);
      }
      const lorebookEntries = input.lorebookEntries.map((row) => ({
        ...row,
        sessionId,
      }));
      const lorebookKeys = new Set<string>();
      for (const row of lorebookEntries) {
        assertNewKey(
          lorebookKeys,
          lorebookEntryKey(sessionId, row.owner, row.id),
          "Lorebook entry",
        );
      }
      await store.upsertLorebookEntries(lorebookEntries);

      deleteMapRowsBySession(state.runtimeExports, sessionId);
      for (const row of input.runtimeExports) {
        if (!(await store.appendRuntimeExport({ ...row, sessionId }))) {
          throw new Error(
            `Runtime export already exists: ${row.producerRuntimeId}/${row.recordAs}@${row.revision}`,
          );
        }
      }

      deleteMapRowsBySession(state.suspensions, sessionId);
      for (const row of input.suspensions) {
        if (state.suspensions.has(row.id))
          throw new Error(`Suspension already exists: ${row.id}`);
        await store.saveSuspension({ ...row, sessionId });
      }

      await store.deleteSessionSummaries(sessionId);
      for (const row of input.sessionSummaries)
        await store.saveSessionSummary({ ...row, sessionId });

      deleteArrayRowsBySession(state.messages, sessionId);
      rebuildMessagePositions(state);
      for (const row of input.messages)
        await store.addMessage({ ...row, sessionId });

      deleteArrayRowsBySession(state.turnMessages, sessionId);
      for (const row of input.turnMessages) {
        await store.appendTurnMessage(
          restoreTurnMessage(
            { ...row, sessionId },
            input.compactedMessageSummaryIds,
          ),
        );
      }
      deleteArrayRowsBySession(state.playerInputs, sessionId);
      for (const row of input.playerInputs)
        await store.savePlayerInput({ ...row, sessionId });
      deleteArrayRowsBySession(state.interactionRecords, sessionId);
      for (const row of input.interactionRecords)
        await store.saveInteractionRecord({ ...row, sessionId });

      const writeSeq = await store.getSessionWriteSeq(sessionId);
      await store.updateSession(sessionId, { branchWriteWatermark: writeSeq });
      return { writeSeq };
    });
  };
}
