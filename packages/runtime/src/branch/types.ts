import type { TurnNodeCheckpointKind } from "@covel/shared/branch";
import type {
  CharacterRecord,
  CharacterSchemaRecord,
  LorebookEntryRecord,
  PluginDataRecord,
  ReplaceSessionBranchStateInput,
  RuntimeExportRecord,
  SessionSummaryRecord,
  SnapshotSessionState,
  SuspensionRecord,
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

/** Incremental branch state, including history upserts and removals. */
export interface TurnStateDelta extends Partial<BranchAppends> {
  /** The parent tail captured when this child was committed. */
  readonly parentTailDelta?: TurnStateDelta | null;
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
export type BranchBasePayload = Omit<
  ReplaceSessionBranchStateInput,
  "activeNodeId" | "branchEpoch"
>;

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
