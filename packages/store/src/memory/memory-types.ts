import type { DataStore } from "../types.js";
import type {
  CharacterRecord,
  CharacterSchemaRecord,
  EventRecord,
  JobStatusRecord,
  LogicalTurnLedgerRecord,
  LorebookEntryRecord,
  PluginDataRecord,
  RuntimeExportRecord,
  RuntimeOutputRecord,
  SessionRecord,
  SessionSummaryRecord,
  SetupAttemptRecord,
  SnapshotRecord,
  TurnNodeRecord,
  SuspensionRecord,
  ToolCallRecordRow,
  TraceEventRecord,
  TurnResultRecord,
  WorldRevisionRecord,
  SessionWorldBindingRecord,
  SessionSeedCompletionRecord,
  WorldRecord,
  ServerSettingRecord,
  PluginGrantRecord,
  InstanceDataRecord,
  RecordChange,
  WriteOrderedInteractionRecord,
  WriteOrderedMessage,
  WriteOrderedPlayerInput,
  WriteOrderedTurnMessage,
} from "../types.js";
import type {
  VectorModelOps,
  VectorStoreCapability,
  VectorTarget,
} from "../vector-store.js";

/** In-memory vector row. Mutable - this is only for dev/test. */
export interface MemoryVectorRow {
  sessionId: string;
  pluginId: string;
  namespace: string;
  key: string;
  dim: number;
  embedding: Float32Array;
  payload: string | null;
}

/** The latest change of one record; mirrors a `record_changes` row. */
export interface MemoryRecordChange {
  readonly sessionId: string;
  readonly change: RecordChange;
}

export interface MemoryState {
  readonly sessions: Map<string, SessionRecord>;
  readonly turnResults: TurnResultRecord[];
  readonly toolCalls: ToolCallRecordRow[];
  readonly events: EventRecord[];
  readonly messages: WriteOrderedMessage[];
  /** Global message ID -> messages offset; deletion and rollback preserve alignment. */
  readonly messagePositions: Map<string, number>;
  readonly characterSchemas: Map<string, CharacterSchemaRecord>;
  readonly characters: Map<string, CharacterRecord>;
  readonly pluginData: Map<string, PluginDataRecord>;
  readonly suspensions: Map<string, SuspensionRecord>;
  readonly snapshots: Map<string, SnapshotRecord>;
  readonly turnNodes: Map<string, TurnNodeRecord>;
  readonly vectorIndexProgress: Map<
    string,
    { sessionId: string; value: string }
  >;
  readonly vectorRows: Map<string, MemoryVectorRow>;
  readonly vectorModelRegistry: Map<string, VectorTarget>;
  nextModelId: number;
  readonly sessionVectorTargets: Map<string, VectorTarget | null>;
  readonly worlds: Map<string, WorldRecord>;
  readonly serverSettings: Map<string, ServerSettingRecord>;
  readonly pluginGrants: Map<string, PluginGrantRecord>;
  readonly instanceData: Map<string, InstanceDataRecord>;
  readonly traceEvents: TraceEventRecord[];
  readonly runtimeOutputs: RuntimeOutputRecord[];
  readonly interactionRecords: WriteOrderedInteractionRecord[];
  readonly turnMessages: WriteOrderedTurnMessage[];
  readonly playerInputs: WriteOrderedPlayerInput[];
  readonly worldRevisions: Map<string, WorldRevisionRecord>;
  readonly sessionWorldBindings: Map<string, SessionWorldBindingRecord>;
  readonly sessionSeedCompletions: Map<string, SessionSeedCompletionRecord>;
  readonly lorebookEntries: Map<string, LorebookEntryRecord>;
  readonly sessionSummaries: SessionSummaryRecord[];
  // Scheduling-redesign lifecycle collections. Each is a Map keyed by the
  // record's composite unique key (see memory/lifecycle-methods.ts) so inserts
  // stay idempotent, mirroring the SQL unique indexes.
  readonly logicalTurnLedger: Map<string, LogicalTurnLedgerRecord>;
  readonly setupAttempts: Map<string, SetupAttemptRecord>;
  readonly jobStatus: Map<string, JobStatusRecord>;
  // Runtime exports (`output.recordAs` publications). Keyed by the record's
  // composite unique key (see memory/export-methods.ts) so appends stay
  // idempotent, mirroring the SQL unique index.
  readonly runtimeExports: Map<string, RuntimeExportRecord>;
  // Write order (see common/write-order-ddl.ts). `recordChanges` is keyed by
  // the record's identity; `sessionWriteCounters` by session ID. Transaction
  // rollback restores both the records and their counter.
  readonly recordChanges: Map<string, MemoryRecordChange>;
  readonly sessionWriteCounters: Map<
    string,
    { readonly sessionId: string; readonly value: number }
  >;
}

export type MemoryStore = DataStore & VectorStoreCapability & VectorModelOps;

export type MemoryStoreMethods = Partial<MemoryStore>;
