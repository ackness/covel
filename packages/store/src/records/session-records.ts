/**
 * Session record type and partial-update semantics.
 */

import type { Seat, SessionStatus, SetupRuntimeState } from "@covel/shared";

/** 会话当前执行已写入、尚未提交的表单答案 ID。 */
export const PENDING_INTERACTION_ANSWERS_KEY = "_pendingInteractionAnswers";
/** 历史改写安装临时父投影期间的持久化恢复标记，提交子节点或恢复父节点时原子清除。 */
export const PENDING_BRANCH_REWRITE_KEY = "_pendingBranchRewrite";

export interface PendingBranchRewrite {
  readonly activeNodeId: string;
  readonly branchEpoch: number;
  readonly parentTurnCount: number;
}

export interface SessionRecord {
  readonly id: string;
  readonly worldId?: string;
  /** Lifecycle flag — `active` / `paused` / `ended`. */
  readonly status: SessionStatus;
  readonly locale: string;
  readonly activePlugins: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** FK to vector_models.id; null = RAG disabled */
  readonly embeddingModelId?: number | null;
  /** ISO 8601 timestamp; null = not locked */
  readonly embeddingLockedAt?: string | null;
  /**
   * Per-runtime model slot overrides. Maps runtime ID
   * (`pluginId` or `pluginId/runtimeName`) → slot name from `llm.toml`.
   * Empty/undefined means no overrides — slot resolution falls back to
   * `manifest.model` then `"default"`.
   */
  readonly runtimeModelOverrides?: Readonly<Record<string, string>>;
  /** `setup` while setup runtimes are unresolved, then `playing`. */
  readonly phase: "setup" | "playing";
  /** Count of completed player turns in the main loop. */
  readonly completedPlayerTurns: number;
  /**
   * Per-runtime setup-band resolution state, keyed by runtimeId. Mirrors the
   * `SetupAttemptRecord` log into a compact map the scheduler can read without
   * scanning attempts. Replaced wholesale on write (no deep merge).
   */
  readonly setupRuntimes: Readonly<Record<string, SetupRuntimeState>>;
  /**
   * Who plays and which characters they control, validated by `seatsSchema`
   * on every write and read. Replaced wholesale on write (no deep merge).
   */
  readonly seats: readonly Seat[];
  /** Active leaf in the session's implicit turn tree. */
  readonly activeNodeId?: string | null;
  /** Monotonic checkout generation used to isolate branch writes. */
  readonly branchEpoch?: number;
  /** Latest session write counter captured by the active branch. */
  readonly branchWriteWatermark?: number;
}

export type SessionUpdatePatch = Partial<
  Pick<
    SessionRecord,
    | "status"
    | "activePlugins"
    | "locale"
    | "updatedAt"
    | "metadata"
    | "embeddingModelId"
    | "embeddingLockedAt"
    | "runtimeModelOverrides"
    | "phase"
    | "completedPlayerTurns"
    | "setupRuntimes"
    | "seats"
    | "activeNodeId"
    | "branchEpoch"
    | "branchWriteWatermark"
  >
>;

export function mergeSessionPatch(
  existing: SessionRecord,
  patch: SessionUpdatePatch,
): SessionRecord {
  const metadata: Record<string, unknown> = {
    ...existing.metadata,
    ...patch.metadata,
  };
  // A key patched to `undefined` is removed, as JSON storage would drop it.
  for (const key of Object.keys(metadata))
    if (metadata[key] === undefined) delete metadata[key];
  return {
    ...existing,
    ...patch,
    activeNodeId:
      "activeNodeId" in patch
        ? (patch.activeNodeId ?? null)
        : (existing.activeNodeId ?? null),
    branchEpoch: patch.branchEpoch ?? existing.branchEpoch ?? 0,
    branchWriteWatermark:
      patch.branchWriteWatermark ?? existing.branchWriteWatermark ?? 0,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
  };
}
