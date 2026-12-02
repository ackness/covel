import { requireSeats } from "../common/mappers/session-mappers.js";
import type { ReplaceSessionBranchStateInput } from "./branch-records.js";
import {
  PENDING_BRANCH_REWRITE_KEY,
  PENDING_INTERACTION_ANSWERS_KEY,
  type SessionUpdatePatch,
} from "./session-records.js";
import type { TurnMessageRecord } from "./memory-records.js";

export function branchSessionPatch({
  session,
  activeNodeId,
  branchEpoch,
}: ReplaceSessionBranchStateInput): SessionUpdatePatch {
  return {
    status: session.status,
    locale: session.locale,
    activePlugins: session.activePlugins,
    runtimeModelOverrides: Object.keys(session.runtimeModelOverrides ?? {})
      .length
      ? session.runtimeModelOverrides
      : undefined,
    phase: session.phase,
    completedPlayerTurns: session.completedPlayerTurns,
    setupRuntimes: session.setupRuntimes,
    seats: requireSeats(session.seats),
    activeNodeId,
    branchEpoch,
    updatedAt: new Date().toISOString(),
    metadata: {
      autoAdvanceLimit: session.autoAdvanceLimit,
      orchestration: session.orchestration,
      loreOverride: session.loreOverride,
      _dimensionProviderPluginId: session.dimensionProviderPluginId,
      [PENDING_INTERACTION_ANSWERS_KEY]: undefined,
      [PENDING_BRANCH_REWRITE_KEY]: undefined,
    },
  };
}

export function restoreTurnMessage(
  record: TurnMessageRecord,
  summaryIds: ReplaceSessionBranchStateInput["compactedMessageSummaryIds"],
): TurnMessageRecord {
  return {
    ...record,
    compactedAtTurnId: Object.hasOwn(summaryIds, record.id)
      ? (summaryIds[record.id] ?? undefined)
      : undefined,
  };
}
