/** Persisted implicit turn-tree records used for in-session branching. */
import type { CharacterSchemaRecord, RuntimeExportRecord } from "@covel/shared";
import type {
  TurnNodeCheckpointKind,
  TurnNodeInputSummary,
} from "@covel/shared/branch";
import type {
  LorebookEntryRecord,
  PlayerInputRecord,
  SessionSummaryRecord,
  TurnMessageRecord,
} from "./memory-records.js";
import type { PluginDataRecord } from "./plugin-records.js";
import type { InteractionRecordRow } from "./runtime-records.js";
import type {
  SnapshotSessionState,
  SuspensionRecord,
} from "./snapshot-records.js";
import type { CharacterRecord, MessageRecord } from "./state-records.js";

export type { TurnNodeCheckpointKind, TurnNodeInputSummary };

export interface ReplaceSessionBranchStateInput {
  readonly activeNodeId: string | null;
  readonly branchEpoch: number;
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

export interface TurnNodeRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly parentNodeId?: string | null;
  readonly activeChildId?: string | null;
  readonly turnId: string;
  readonly turnIds: readonly string[];
  /** 创建这条子边时，父节点 turnIds 的可见前缀长度；根节点为 null。 */
  readonly parentTurnCount: number | null;
  readonly logicalTurn: number;
  readonly seq: number;
  readonly label?: string | null;
  readonly inputSummary?: TurnNodeInputSummary | null;
  readonly checkpointKind: TurnNodeCheckpointKind;
  readonly baseNodeId: string;
  readonly depthFromBase: number;
  readonly statePayload: unknown;
  readonly tailDelta?: unknown;
  readonly messagesAdded: readonly MessageRecord[];
  readonly turnMessagesAdded: readonly TurnMessageRecord[];
  readonly playerInputsAdded: readonly PlayerInputRecord[];
  readonly interactionRecordsAdded: readonly InteractionRecordRow[];
  readonly mediaRefIds: readonly string[];
  readonly capturedThroughWriteSeq: number;
  readonly createdAt: string;
}

export type TurnNodeMetadata = Pick<
  TurnNodeRecord,
  | "id"
  | "sessionId"
  | "parentNodeId"
  | "activeChildId"
  | "turnId"
  | "turnIds"
  | "logicalTurn"
  | "seq"
  | "label"
  | "inputSummary"
  | "checkpointKind"
  | "baseNodeId"
  | "depthFromBase"
  | "mediaRefIds"
  | "capturedThroughWriteSeq"
  | "createdAt"
>;

/** Lightweight turn-tree row for resolving active-branch turn membership. */
export interface TurnNodeLineage {
  readonly id: string;
  readonly parentNodeId: string | null;
  readonly turnId: string;
  readonly turnIds: readonly string[];
  /** 创建这条子边时，父节点 turnIds 的可见前缀长度；根节点为 null。 */
  readonly parentTurnCount: number | null;
  /** Turn ids from the root node's pre-branch `turnMessagesAdded`, only on roots. */
  readonly rootTurnMessageTurnIds?: readonly string[];
}
