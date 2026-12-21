import type { StoreTransaction } from "../types.js";
import { SESSION_SCOPED_TABLES } from "../table-registry.js";
import type { MemoryCollectionKind } from "../table-registry.js";
import {
  nestedWithTransactionError,
  SERIALIZED_NESTING_REASON,
} from "../tx-nesting-error.js";
import type { SerializedWriteGate } from "../serialized-write-gate.js";
import {
  replaceArrayContents,
  replaceMapContents,
} from "./collection-helpers.js";
import type { MemoryState, MemoryStoreMethods } from "./memory-types.js";

/**
 * The MemoryState collections a transaction snapshot may capture.
 *
 * Derived from {@link SESSION_SCOPED_TABLES} (so a newly-registered session
 * table is snapshottable automatically) plus the parent `sessions` map and the
 * memory-only vector collections and the non-session-scoped `worlds` and
 * `serverSettings` maps a transaction may also touch. `tests/table-registry-consistency.test.ts` pins
 * this list against the registry.
 */
export const MEMORY_SNAPSHOT_COLLECTIONS: ReadonlyArray<{
  readonly key: keyof MemoryState;
  readonly kind: MemoryCollectionKind;
}> = [
  { key: "sessions", kind: "map" },
  ...SESSION_SCOPED_TABLES.map((t) => ({
    key: t.memoryKey as keyof MemoryState,
    kind: t.memoryKind,
  })),
  // Mutable collections without a session-table registry entry.
  { key: "messagePositions", kind: "map" },
  { key: "worlds", kind: "map" },
  { key: "worldRevisions", kind: "map" },
  { key: "serverSettings", kind: "map" },
  { key: "pluginGrants", kind: "map" },
  { key: "instanceData", kind: "map" },
  { key: "vectorRows", kind: "map" },
  { key: "sessionVectorTargets", kind: "map" },
];

const SNAPSHOT_KIND_BY_KEY: ReadonlyMap<
  keyof MemoryState,
  MemoryCollectionKind
> = new Map(MEMORY_SNAPSHOT_COLLECTIONS.map((c) => [c.key, c.kind]));

const ALL_SNAPSHOT_KEYS: readonly (keyof MemoryState)[] =
  MEMORY_SNAPSHOT_COLLECTIONS.map((c) => c.key);

type Touched = readonly (keyof MemoryState)[];

/**
 * Which snapshot collections each mutating StoreTransaction method touches.
 *
 * Drives touched-only snapshotting (audit 2026-07-11 R-16): a transaction
 * captures a shallow copy of a collection lazily, the first time a method
 * that writes it is invoked — instead of eagerly copying every collection per
 * transaction. Methods mapped to `[]` either do not mutate state or only touch
 * the shared vector model registry, which is outside transaction snapshots.
 *
 * Safety net: a mutating method missing from this map (and not matching a
 * read prefix) falls back to capturing ALL collections — new write methods
 * degrade to the old eager behaviour instead of silently breaking rollback.
 * `tests/memory-transaction-rollback.test.ts` pins that every key here names a
 * real store method.
 */
export const WRITE_METHOD_TOUCHES: Readonly<Record<string, Touched>> = {
  // sessions
  createSession: ["sessions"],
  updateSession: ["sessions"],
  deleteSession: ALL_SNAPSHOT_KEYS, // cascades across every session-scoped collection
  // runtime records
  saveTurnResult: ["turnResults"],
  setTurnResultCommitStatus: ["turnResults"],
  saveToolCall: ["toolCalls"],
  saveEvent: ["events"],
  deleteEventsBefore: ["events"],
  addMessage: ["messages", "messagePositions", "sessionWriteCounters"],
  commitPlayerInputMessage: [
    "messages",
    "messagePositions",
    "sessionWriteCounters",
  ],
  upsertCharacter: ["characters", "recordChanges", "sessionWriteCounters"],
  upsertCharacterSchema: ["characterSchemas"],
  deleteCharacter: ["characters", "recordChanges", "sessionWriteCounters"],
  addTraceEvent: ["traceEvents"],
  deleteTraceEventsBefore: ["traceEvents"],
  saveRuntimeOutput: ["runtimeOutputs"],
  saveInteractionRecord: ["interactionRecords", "sessionWriteCounters"],
  appendTurnMessage: ["turnMessages", "sessionWriteCounters"],
  tagTurnMessagesCompacted: ["turnMessages"],
  retagCompactedTurnMessages: ["turnMessages"],
  savePlayerInput: ["playerInputs", "sessionWriteCounters"],
  deletePlayerInputs: ["playerInputs"],
  saveSessionSummary: ["sessionSummaries"],
  deleteSessionSummaries: ["sessionSummaries"],
  // plugin data
  setPluginData: ["pluginData", "recordChanges", "sessionWriteCounters"],
  setPluginDataBatch: ["pluginData", "recordChanges", "sessionWriteCounters"],
  compareAndSetPluginData: [
    "pluginData",
    "recordChanges",
    "sessionWriteCounters",
  ],
  compareAndSetPluginDataBatch: [
    "pluginData",
    "recordChanges",
    "sessionWriteCounters",
  ],
  deletePluginData: ["pluginData", "recordChanges", "sessionWriteCounters"],
  // lorebook
  upsertLorebookEntries: [
    "lorebookEntries",
    "recordChanges",
    "sessionWriteCounters",
  ],
  deleteLorebookEntry: [
    "lorebookEntries",
    "recordChanges",
    "sessionWriteCounters",
  ],
  // suspensions + snapshots
  saveSuspension: ["suspensions"],
  updateSuspensionContinuation: ["suspensions"],
  claimSuspension: ["suspensions"],
  releaseSuspensionClaim: ["suspensions"],
  markSuspensionResolved: ["suspensions"],
  deleteSuspension: ["suspensions"],
  releaseStaleSuspensionClaims: ["suspensions"],
  saveSnapshot: ["snapshots"],
  saveTurnNode: ["turnNodes"],
  deleteTurnNode: ["turnNodes"],
  replaceSessionBranchState: [
    "sessions",
    "characterSchemas",
    "characters",
    "pluginData",
    "lorebookEntries",
    "runtimeExports",
    "suspensions",
    "sessionSummaries",
    "messages",
    "messagePositions",
    "turnMessages",
    "playerInputs",
    "interactionRecords",
    "recordChanges",
    "sessionWriteCounters",
  ],
  pruneAutoSnapshots: ["snapshots"],
  // scheduling-redesign lifecycle records
  insertLogicalTurnCompletion: ["logicalTurnLedger"],
  insertSetupAttempt: ["setupAttempts"],
  updateSetupAttempt: ["setupAttempts"],
  appendJobStatus: ["jobStatus"],
  deleteJobStatus: ["jobStatus"],
  // runtime exports (output.recordAs publications)
  appendRuntimeExport: ["runtimeExports"],
  // worlds + vectors
  createWorld: ["worlds"],
  upsertWorld: ["worlds"],
  deleteWorld: ["worlds", "worldRevisions"],
  saveWorldRevision: ["worldRevisions"],
  deleteUnreferencedWorldRevisions: ["worldRevisions"],
  setSessionWorldBinding: ["sessionWorldBindings"],
  deleteSessionWorldBinding: ["sessionWorldBindings"],
  markSessionSeedCompleted: ["sessionSeedCompletions"],
  markSessionSeedsCompletedBatch: ["sessionSeedCompletions"],
  setServerSetting: ["serverSettings"],
  deleteServerSetting: ["serverSettings"],
  upsertPluginGrant: ["pluginGrants"],
  deletePluginGrant: ["pluginGrants"],
  upsertInstanceData: ["instanceData"],
  deleteInstanceData: ["instanceData"],
  deletePluginInstanceData: ["instanceData"],
  commitVectorIndexBatch: ["vectorRows", "vectorIndexProgress"],
  upsertVector: ["vectorRows"],
  deleteVectors: ["vectorRows"],
  lockSessionEmbeddingModel: ["sessionVectorTargets", "sessions"],
  resetSessionVectorIndex: [
    "vectorRows",
    "vectorIndexProgress",
    "sessionVectorTargets",
    "sessions",
  ],
  // The shared model registry is independent of session lifecycle; resolving
  // an existing target does not mutate state.
  ensureVectorModel: [],
  resolveSessionVectorTarget: [],
};

/**
 * Method-name prefixes that never mutate MemoryState. Every other store method
 * must be a key of {@link WRITE_METHOD_TOUCHES};
 * `tests/memory-transaction-rollback.test.ts` checks that each one is exactly
 * one of the two, so a read never falls into the capture-everything fallback.
 */
const READ_METHOD_PREFIXES = [
  "get",
  "list",
  "search",
  "query",
  "count",
] as const;

export function isReadMethod(name: string): boolean {
  return READ_METHOD_PREFIXES.some((p) => name.startsWith(p));
}

/** A captured snapshot: collection key → shallow copy of its contents. */
type MemorySnapshot = Map<keyof MemoryState, unknown>;

/**
 * Lazily capture a shallow copy of one collection into the snapshot.
 *
 * Performance (audit 2026-06-04 finding H3 + 2026-07-11 R-16): instead of
 * `structuredClone`-ing (or even shallow-copying) every collection per
 * transaction, we shallow-copy each collection at most once, and only when a
 * method that writes it runs — a fresh `Map`/array holding the same record
 * references.
 *
 * Correctness invariant this relies on: MemoryStore methods never mutate a
 * stored record object in place. Every write path either pushes a new object,
 * `.set(key, newObject)`, replaces an array slot with a spread copy
 * (`arr[i] = { ...arr[i], ... }`), or `.delete()`s. A `Map`/array shallow copy
 * therefore preserves the exact membership at capture time, and
 * `restoreSnapshot` rewinds structure (insertions, deletions, slot
 * replacements) faithfully — the shared record references it restores were
 * never mutated, so isolation and rollback semantics are unchanged.
 *
 * If a future method mutates a stored record in place, that invariant breaks
 * for both this shallow snapshot *and* any reference-sharing reader — the fix
 * is to keep replacing whole records, not to reintroduce a blanket deep clone.
 */
function captureCollection(
  state: MemoryState,
  snapshot: MemorySnapshot,
  key: keyof MemoryState,
): void {
  if (snapshot.has(key)) return;
  const kind = SNAPSHOT_KIND_BY_KEY.get(key);
  if (!kind) return;
  const value = state[key];
  snapshot.set(
    key,
    kind === "map"
      ? new Map(value as Map<unknown, unknown>)
      : [...(value as readonly unknown[])],
  );
}

export async function withBranchStateRollback<T>(
  state: MemoryState,
  replace: () => Promise<T>,
): Promise<T> {
  const snapshot: MemorySnapshot = new Map();
  for (const key of WRITE_METHOD_TOUCHES.replaceSessionBranchState!) {
    captureCollection(state, snapshot, key);
  }
  try {
    return await replace();
  } catch (error) {
    restoreSnapshot(state, snapshot);
    throw error;
  }
}

function restoreSnapshot(state: MemoryState, snapshot: MemorySnapshot): void {
  for (const [key, saved] of snapshot) {
    if (SNAPSHOT_KIND_BY_KEY.get(key) === "map") {
      replaceMapContents(
        state[key] as unknown as Map<unknown, unknown>,
        saved as Map<unknown, unknown>,
      );
    } else {
      replaceArrayContents(
        state[key] as unknown as unknown[],
        saved as unknown[],
      );
    }
  }
}

/**
 * Wrap the transaction scope so every write method captures the collections
 * it touches before mutating them. Read methods pass through untouched.
 */
function makeTrackingScope(
  base: StoreTransaction,
  onTouch: (methodName: string) => void,
  savepoint: NonNullable<StoreTransaction["savepoint"]>,
): StoreTransaction {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "savepoint") return savepoint;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || typeof prop !== "string") {
        return value;
      }
      if (isReadMethod(prop)) return value;
      return (...args: unknown[]) => {
        onTouch(prop);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

export function createTransactionMethods(
  state: MemoryState,
  getScope: () => StoreTransaction,
  gate: SerializedWriteGate,
): MemoryStoreMethods {
  // Transactions are serialized so two concurrent ones snapshot / restore
  // against a stable state rather than interleaving on shared Maps. Writes
  // issued from outside a transaction share the same queue (see
  // ../serialized-write-gate.ts), so a write from another session can no
  // longer be captured by — and rolled back with — this transaction's
  // snapshot. Nesting would queue the inner call behind the outer one and
  // deadlock, so it is rejected synchronously via the AsyncLocalStorage guard.
  return {
    async withTransaction<T>(
      fn: (tx: StoreTransaction) => Promise<T>,
    ): Promise<T> {
      // Synchronous nesting guard — checked at CALL time (before chaining), so a
      // nested call rejects instead of deadlocking behind the outer transaction.
      if (gate.isInTransaction()) {
        throw nestedWithTransactionError(
          "MemoryStore",
          "memory",
          SERIALIZED_NESTING_REASON,
        );
      }
      return gate.runExclusive(async () => {
        // One snapshot per open level: the transaction plus each savepoint.
        // A write captures its collections into every open level, so each
        // level can restore the state it started from.
        const snap: MemorySnapshot = new Map();
        const levels: MemorySnapshot[] = [snap];
        const scope: StoreTransaction = makeTrackingScope(
          getScope(),
          (methodName) => {
            // Unknown mutating method → capture everything (safe fallback,
            // equivalent to the pre-touched-only eager snapshot).
            const touched =
              WRITE_METHOD_TOUCHES[methodName] ?? ALL_SNAPSHOT_KEYS;
            for (const level of levels) {
              for (const key of touched) captureCollection(state, level, key);
            }
          },
          async <S>(
            savepointFn: (tx: StoreTransaction) => Promise<S>,
          ): Promise<S> => {
            const level: MemorySnapshot = new Map();
            levels.push(level);
            try {
              return await savepointFn(scope);
            } catch (err) {
              restoreSnapshot(state, level);
              throw err;
            } finally {
              levels.splice(levels.indexOf(level), 1);
            }
          },
        );
        try {
          // Resolve on success = commit (discard snapshot).
          return await fn(scope);
        } catch (err) {
          restoreSnapshot(state, snap);
          throw err;
        }
      });
    },
  };
}
