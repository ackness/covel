import type { TurnNodeCheckpointKind } from "@covel/shared/branch";
import type {
  CharacterRecord,
  CharacterSchemaRecord,
  InteractionRecordRow,
  LorebookEntryRecord,
  MessageRecord,
  PlayerInputRecord,
  PluginDataRecord,
  RuntimeExportRecord,
  SessionSummaryRecord,
  SnapshotSessionState,
  SuspensionRecord,
  TurnMessageRecord,
  TurnNodeRecord,
} from "@covel/store";

export type { TurnNodeCheckpointKind };

/** A keyed collection change captured between two branch checkpoints. */
export interface BranchCollectionDelta<T> {
  readonly upserts: readonly T[];
  /**
   * Canonical deletion keys for the collection:
   * - characters: `character.id`
   * - pluginData: `branchPluginDataKey(pluginId, namespace, key)`
   * - lorebookEntries: `branchLorebookEntryKey(owner, id)`
   */
  readonly deletes: readonly string[];
}

type BranchAppends = Pick<
  TurnNodeRecord,
  | "messagesAdded"
  | "turnMessagesAdded"
  | "playerInputsAdded"
  | "interactionRecordsAdded"
>;

/** Incremental branch state. Tail deltas may also carry append-only rows. */
export interface TurnStateDelta extends Partial<BranchAppends> {
  readonly session?: SnapshotSessionState;
  readonly characterSchema?: CharacterSchemaRecord | null;
  readonly characters?: BranchCollectionDelta<CharacterRecord>;
  readonly pluginData?: BranchCollectionDelta<PluginDataRecord>;
  readonly lorebookEntries?: BranchCollectionDelta<LorebookEntryRecord>;
  readonly runtimeExports?: readonly RuntimeExportRecord[];
  readonly suspensions?: readonly SuspensionRecord[];
  readonly sessionSummaries?: readonly SessionSummaryRecord[];
  readonly compactedMessageSummaryIds?: Readonly<Record<string, string>>;
}

/** The complete state captured at a keyframe node. */
export interface BranchBasePayload {
  readonly session: SnapshotSessionState;
  readonly characterSchema: CharacterSchemaRecord | null;
  readonly characters: readonly CharacterRecord[];
  readonly pluginData: readonly PluginDataRecord[];
  readonly lorebookEntries: readonly LorebookEntryRecord[];
  readonly runtimeExports: readonly RuntimeExportRecord[];
  readonly suspensions: readonly SuspensionRecord[];
  readonly sessionSummaries: readonly SessionSummaryRecord[];
  readonly compactedMessageSummaryIds: Readonly<Record<string, string>>;
  readonly messages: readonly MessageRecord[];
  readonly turnMessages: readonly TurnMessageRecord[];
  readonly playerInputs: readonly PlayerInputRecord[];
  readonly interactionRecords: readonly InteractionRecordRow[];
}

/** Minimal persisted node shape needed to materialize a branch. */
export type BranchTurnNode = Pick<
  TurnNodeRecord,
  | keyof BranchAppends
  | "id"
  | "parentNodeId"
  | "activeChildId"
  | "turnId"
  | "turnIds"
  | "logicalTurn"
  | "seq"
  | "checkpointKind"
  | "baseNodeId"
  | "depthFromBase"
  | "statePayload"
  | "tailDelta"
>;

/** Fully materialized state at a node. */
export interface MaterializedBranchState extends BranchBasePayload {}
