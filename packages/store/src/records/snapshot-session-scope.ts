import type { SnapshotPayload } from "./snapshot-records.js";

/** Rebind trusted snapshot state when copying it into another session. */
export function rebindSnapshotPayloadSession(
  payload: SnapshotPayload,
  sessionId: string,
): SnapshotPayload {
  const rebind = <T extends { readonly sessionId: string }>(
    records: readonly T[],
  ): T[] => records.map((record) => ({ ...record, sessionId }));
  return {
    ...payload,
    characterSchema: payload.characterSchema
      ? { ...payload.characterSchema, sessionId }
      : null,
    characters: rebind(payload.characters),
    runtimeExports: rebind(payload.runtimeExports),
    pluginData: rebind(payload.pluginData),
    lorebookEntries: rebind(payload.lorebookEntries),
    suspensions: payload.suspensions.map((record) => ({
      ...record,
      // Suspension IDs are global, so copying into another session requires
      // a distinct ID while repeated rebinding of the same payload stays stable.
      id:
        record.sessionId === sessionId
          ? record.id
          : `fork:${encodeURIComponent(sessionId)}:${encodeURIComponent(record.id)}`,
      sessionId,
      pendingContinuation:
        record.pendingContinuation.delegation && record.sessionId !== sessionId
          ? {
              ...record.pendingContinuation,
              delegation: {
                ...record.pendingContinuation.delegation,
                scopeId: `fork:${encodeURIComponent(sessionId)}:${encodeURIComponent(record.pendingContinuation.delegation.scopeId)}`,
              },
            }
          : record.pendingContinuation,
    })),
    sessionSummaries: rebind(payload.sessionSummaries),
    ...(payload.messages !== undefined
      ? { messages: rebind(payload.messages) }
      : {}),
    ...(payload.turnMessages !== undefined
      ? { turnMessages: rebind(payload.turnMessages) }
      : {}),
    ...(payload.worldBinding !== undefined
      ? {
          worldBinding: payload.worldBinding
            ? { ...payload.worldBinding, sessionId }
            : null,
        }
      : {}),
    ...(payload.seedCompletions !== undefined
      ? { seedCompletions: rebind(payload.seedCompletions) }
      : {}),
  };
}
