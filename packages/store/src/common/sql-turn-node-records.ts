import { asc, eq, sql } from "drizzle-orm";
import type { Column, Table } from "drizzle-orm";
import type { InsertValueBuilders } from "./insert-values.js";
import type { JsonReader } from "./mappers.js";
import type { SqlRunner } from "./sql-runner.js";
import type {
  DataStore,
  TurnNodeCheckpointKind,
  TurnNodeRecord,
} from "../types.js";
import { SessionRecordScopeConflictError } from "../errors.js";

type TurnNodesTable = Table & {
  id: Column;
  sessionId: Column;
  parentNodeId: Column;
  turnId: Column;
  turnIds: Column;
  parentTurnCount: Column;
  turnMessagesAdded: Column;
  createdAt: Column;
};

interface TurnNodeRow {
  id: string;
  sessionId: string;
  parentNodeId: string | null;
  activeChildId: string | null;
  turnId: string;
  turnIds: unknown;
  parentTurnCount: number | null;
  logicalTurn: number;
  seq: number;
  label: string | null;
  inputSummary: unknown;
  checkpointKind: string;
  baseNodeId: string;
  depthFromBase: number;
  statePayload: unknown;
  tailDelta: unknown;
  messagesAdded: unknown;
  turnMessagesAdded: unknown;
  playerInputsAdded: unknown;
  interactionRecordsAdded: unknown;
  mediaRefIds: unknown;
  capturedThroughWriteSeq: number;
  createdAt: string;
}

export interface SqlTurnNodeDeps {
  readonly runner: SqlRunner;
  readonly json: JsonReader;
  readonly values: Pick<
    InsertValueBuilders,
    "turnNodeInsert" | "turnNodeUpdate"
  >;
  readonly table: TurnNodesTable;
}

export function requireTurnNodeCheckpointKind(
  value: string,
): TurnNodeCheckpointKind {
  if (value !== "base" && value !== "delta") {
    throw new Error(`Invalid turn node checkpointKind: ${value}`);
  }
  return value;
}

function toRecord(row: TurnNodeRow, json: JsonReader): TurnNodeRecord {
  const inputSummary = json.read(row.inputSummary);
  const tailDelta = json.read(row.tailDelta);
  return {
    id: row.id,
    sessionId: row.sessionId,
    parentNodeId: row.parentNodeId,
    activeChildId: row.activeChildId,
    turnId: row.turnId,
    turnIds: json.readRequired(row.turnIds) as readonly string[],
    parentTurnCount: row.parentTurnCount,
    logicalTurn: row.logicalTurn,
    seq: row.seq,
    ...(row.label !== null ? { label: row.label } : {}),
    ...(inputSummary !== undefined
      ? { inputSummary: inputSummary as TurnNodeRecord["inputSummary"] }
      : {}),
    checkpointKind: requireTurnNodeCheckpointKind(row.checkpointKind),
    baseNodeId: row.baseNodeId,
    depthFromBase: row.depthFromBase,
    statePayload: json.readRequired(row.statePayload),
    ...(tailDelta !== undefined ? { tailDelta } : {}),
    messagesAdded: json.readRequired(
      row.messagesAdded,
    ) as TurnNodeRecord["messagesAdded"],
    turnMessagesAdded: json.readRequired(
      row.turnMessagesAdded,
    ) as TurnNodeRecord["turnMessagesAdded"],
    playerInputsAdded: json.readRequired(
      row.playerInputsAdded,
    ) as TurnNodeRecord["playerInputsAdded"],
    interactionRecordsAdded: json.readRequired(
      row.interactionRecordsAdded,
    ) as TurnNodeRecord["interactionRecordsAdded"],
    mediaRefIds: json.readRequired(row.mediaRefIds) as readonly string[],
    capturedThroughWriteSeq: Number(row.capturedThroughWriteSeq),
    createdAt: row.createdAt,
  };
}

export type SqlTurnNodeRecords = Pick<
  DataStore,
  | "saveTurnNode"
  | "getTurnNode"
  | "listTurnNodes"
  | "listTurnNodeLineage"
  | "deleteTurnNode"
>;

export function createSqlTurnNodeRecords(
  deps: SqlTurnNodeDeps,
): SqlTurnNodeRecords {
  const { runner, json, values, table } = deps;
  const { byteOrder } = runner;
  return {
    async saveTurnNode(record) {
      requireTurnNodeCheckpointKind(record.checkpointKind);
      await runner.insert(table, values.turnNodeInsert(record), {
        target: table.id,
        set: values.turnNodeUpdate(record),
        setWhere: eq(table.sessionId, record.sessionId),
        errorOnSkipped: new SessionRecordScopeConflictError(
          "turn_node",
          record.id,
        ),
      });
    },
    async getTurnNode(id) {
      const row = await runner.selectFirst<TurnNodeRow>(table, {
        where: eq(table.id, id),
      });
      return row ? toRecord(row, json) : null;
    },
    async listTurnNodes(sessionId) {
      const rows = await runner.select<TurnNodeRow>(table, {
        where: eq(table.sessionId, sessionId),
        orderBy: [asc(table.createdAt), asc(byteOrder(table.id))],
      });
      return rows.map((row) => toRecord(row, json));
    },
    async listTurnNodeLineage(sessionId) {
      const rows = await runner.select<Pick<TurnNodeRow,
        "id" | "parentNodeId" | "turnId" | "turnIds" | "parentTurnCount" | "turnMessagesAdded"
      >>(table, {
        columns: {
          id: table.id,
          parentNodeId: table.parentNodeId,
          turnId: table.turnId,
          turnIds: table.turnIds,
          parentTurnCount: table.parentTurnCount,
          turnMessagesAdded: sql`case when ${table.parentNodeId} is null then ${table.turnMessagesAdded} end`,
        },
        where: eq(table.sessionId, sessionId),
        orderBy: [asc(table.createdAt), asc(byteOrder(table.id))],
      });
      return rows.map((row) => {
        const messages = json.read(row.turnMessagesAdded) as TurnNodeRecord["turnMessagesAdded"] | undefined;
        return {
          id: row.id,
          parentNodeId: row.parentNodeId,
          turnId: row.turnId,
          turnIds: json.readRequired(row.turnIds) as readonly string[],
          parentTurnCount: row.parentTurnCount,
          ...(messages && { rootTurnMessageTurnIds: messages.map((message) => message.turnId) }),
        };
      });
    },
    async deleteTurnNode(id) {
      await runner.delete(table, eq(table.id, id));
    },
  };
}
