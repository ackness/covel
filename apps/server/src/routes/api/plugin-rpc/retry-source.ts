import { resolveActiveBranchTurnIds } from "@covel/runtime";
import type { RuntimeResult } from "@covel/shared";
import type { DataStore, SessionRecord } from "@covel/store";

export class ManualRetrySourceError extends Error {
  constructor(
    readonly code: "retry_turn_not_found" | "retry_source_not_committed",
    message: string,
  ) {
    super(message);
    this.name = "ManualRetrySourceError";
  }

  get status(): 404 | 409 {
    return this.code === "retry_turn_not_found" ? 404 : 409;
  }
}

/** 调用者持有会话锁；只读同会话、同路线的顶层提交结果。 */
export async function loadManualRetrySeedResults(
  store: Pick<
    DataStore,
    "getSession" | "listTurnNodeLineage" | "queryTurnResults"
  >,
  session: SessionRecord,
  turnId: string,
): Promise<readonly RuntimeResult[]> {
  const lineage = await resolveActiveBranchTurnIds(store, session.id, session);
  const [row] =
    lineage && !lineage.has(turnId)
      ? []
      : await store.queryTurnResults(session.id, { turnId, limit: 1 });
  if (
    !row ||
    (row.commitStatus === "committed" && !Array.isArray(row.runtimeResults))
  ) {
    throw new ManualRetrySourceError(
      "retry_turn_not_found",
      `turn "${turnId}" has no persisted results on the active branch`,
    );
  }
  if (row.commitStatus !== "committed") {
    throw new ManualRetrySourceError(
      "retry_source_not_committed",
      `turn "${turnId}" has not committed; recover the original action first`,
    );
  }
  return row.runtimeResults as RuntimeResult[];
}
