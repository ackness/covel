import type {
  CursorPage,
  PageCursor,
  PluginMutationResponse,
  RuntimeResult,
  Seat,
  SessionActionKindsResponse,
  SessionEvent,
  SessionMemoryIndexStatus,
  SessionPluginsResponse,
  SuspensionSummary,
} from "@covel/shared";
import { apiListResponseSchema, suspensionSummarySchema } from "@covel/shared";
import {
  BROWSER_CHECKPOINT_MAX_BYTES,
  type BrowserCheckpoint,
  type SessionCommit,
} from "@covel/store/browser-sync";
import {
  playerArchiveSchema,
  type PlayerArchive,
} from "@covel/store/player-archive";
import i18n from "@/i18n";
import { emitToast } from "@/lib/toast-channel";
import { actionApprovalSchema, type ActionApproval } from "./actions.js";
import { buildSlotConfigHeaderInternal } from "./model-settings.js";
import {
  isNotFound,
  request,
  requestResponse,
  type RequestOptions,
} from "./request.js";
import { requestPluginToggle } from "./plugin-toggle.js";
import { ignoreError } from "../../lib/ignore-error.js";
export {
  createSessionSnapshot,
  forkSessionFromSnapshot,
  listSessionSnapshots,
  parseTrialForkCompatibilityError,
  previewSessionFork,
  type SessionForkResult,
  type SessionSnapshotItem,
  type TrialForkCompatibilityResult,
  type TrialForkOptions,
} from "./session-snapshots.js";
export {
  BRANCH_UNSETTLED_WORK_CODE,
  deleteSessionBranchNode,
  getSessionBranches,
  getSessionBranchView,
  parseBranchUnsettledError,
  renameSessionBranchNode,
  switchSessionBranch,
} from "./session-branches.js";
export type {
  BranchDeleteResponse,
  BranchSwitchResponse,
  BranchUnsettledJobSummary,
  BranchUnsettledWorkDetails,
  SessionBranchSummary,
  TurnNodeInputSummary,
  TurnNodeSummary,
} from "./session-branches.js";
import { verifyCreatedSessionCredential } from "./session-credential-cleanup.js";
import {
  clearSessionToken,
  getSessionToken,
  storeCreatedSessionToken,
} from "../session-credentials.js";
import type {
  MessageRecord,
  SessionCreateOptions,
  SessionCreateResponse,
  SessionRecord,
  SetupRuntimeState,
} from "./types.js";

// -- Session Plugin API -------------------------------------------

export type { SessionPlugin, SessionPluginsResponse } from "@covel/shared";

/** Fetch the active + available plugins for a session. */
export async function listSessionPlugins(
  sessionId: string,
): Promise<SessionPluginsResponse> {
  return request<SessionPluginsResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/plugins`,
  );
}

/**
 * The action kinds a session accepts and the ones each seat may submit now.
 * A failed read is silent: the composer then offers `say` only.
 */
export async function getSessionActionKinds(
  sessionId: string,
): Promise<SessionActionKindsResponse> {
  return request<SessionActionKindsResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/action-kinds`,
    { silentErrors: true },
  );
}

/**
 * Switch the character a human seat acts as. The server waits for the
 * session lock, so the switch lands between turns and applies from the next
 * one. Returns the session's seats.
 */
export async function setSeatCurrentCharacter(
  sessionId: string,
  seatId: string,
  currentCharacterId: string,
): Promise<{ seats: Seat[] }> {
  return request<{ seats: Seat[] }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/seats/${encodeURIComponent(seatId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ currentCharacterId }),
    },
  );
}

/** Enable a plugin for a session. Returns updated active list. */
export type EnableSessionPluginResponse =
  | PluginMutationResponse
  | {
      status: "approval-required";
      approvalId: string;
      pending: {
        pluginId: string;
        action: string;
        description?: string;
      };
    };

export async function enableSessionPlugin(
  sessionId: string,
  pluginId: string,
): Promise<EnableSessionPluginResponse> {
  return requestPluginToggle<EnableSessionPluginResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(pluginId)}`,
    {
      method: "PUT",
      operatorAuth: true,
    },
  );
}

/** Disable a plugin for a session. Returns updated active list. */
export async function disableSessionPlugin(
  sessionId: string,
  pluginId: string,
): Promise<PluginMutationResponse> {
  return requestPluginToggle<PluginMutationResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(pluginId)}`,
    { method: "DELETE" },
  );
}

/** Re-run a blocked setup runtime. Returns its updated lifecycle state. */
export async function retrySetupRuntime(sessionId: string, runtimeId: string) {
  return request<{ ok: boolean; runtimeId: string; state: SetupRuntimeState }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/setup/${encodeURIComponent(runtimeId)}/retry`,
    { method: "POST" },
  );
}

/** Waive a blocked setup runtime so its plugin resumes in degraded mode. */
export async function waiveSetupRuntime(sessionId: string, runtimeId: string) {
  return request<{ ok: boolean; runtimeId: string; state: SetupRuntimeState }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/setup/${encodeURIComponent(runtimeId)}/waive`,
    { method: "POST", body: JSON.stringify({ confirm: true }) },
  );
}

// -- Memory index ------------------------------------------------

/**
 * The embedding model this session's memory index was built with, and whether
 * the model settings a turn would send still select it.
 */
export async function getSessionMemoryIndex(
  sessionId: string,
): Promise<SessionMemoryIndexStatus> {
  return request<SessionMemoryIndexStatus>(
    `/api/sessions/${encodeURIComponent(sessionId)}/memory-index`,
    { headers: buildSlotConfigHeaderInternal(), silentErrors: true },
  );
}

/** Discard the session's memory index and index it again with the configured model. */
export async function rebuildSessionMemoryIndex(
  sessionId: string,
): Promise<SessionMemoryIndexStatus> {
  return request<SessionMemoryIndexStatus>(
    `/api/sessions/${encodeURIComponent(sessionId)}/memory-index/rebuild`,
    { method: "POST", silentErrors: true },
  );
}

// -- Session Snapshot (restore/reconnection) -------------------

export async function getSessionExecution(
  sessionId: string,
  options?: { retry?: boolean },
): Promise<import("@covel/shared").SessionExecutionStatus> {
  return request<import("@covel/shared").SessionExecutionStatus>(
    `/api/sessions/${encodeURIComponent(sessionId)}/execution`,
    { silentErrors: true, ...options },
  );
}

export async function getSessionView(
  sessionId: string,
): Promise<import("@covel/shared").SessionSnapshot> {
  return request<import("@covel/shared").SessionSnapshot>(
    `/api/sessions/${encodeURIComponent(sessionId)}/view`,
  );
}

// -- Session API -------------------------------------------------

/** Sessions of one world, or of every world when `worldId` is omitted. */
export async function listSessions(worldId?: string): Promise<SessionRecord[]> {
  const query = worldId ? `?worldId=${encodeURIComponent(worldId)}` : "";
  const res = await request<{ items: SessionRecord[] }>(
    `/api/sessions${query}`,
    { operatorAuth: true },
  );
  return res.items;
}

export async function getSession(
  sessionId: string,
  options?: { silentErrors?: boolean; silentStatuses?: readonly number[] },
): Promise<SessionRecord> {
  return request<SessionRecord>(
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    options,
  );
}

export interface StateTableEntry {
  name: string;
  fields: Array<{ name: string; type?: string; description?: string }>;
  data: Record<string, unknown>;
}

/**
 * Fetch the session, characters and plugin-data virtual tables.
 * Used by the database panel to render the current database view.
 */
export async function listStateTables(
  sessionId: string,
): Promise<StateTableEntry[]> {
  type ApiShape = {
    tables: Record<
      string,
      {
        schema: {
          name: string;
          fields: Array<{ name: string; type?: string; description?: string }>;
        };
        data: Record<string, unknown>;
      }
    >;
  };
  const res = await request<ApiShape>(
    `/api/sessions/${encodeURIComponent(sessionId)}/state`,
  );
  return Object.entries(res.tables).map(([name, row]) => ({
    name,
    fields: row.schema?.fields ?? [],
    data: row.data ?? {},
  }));
}

// What each session's creation imported without, read once by the game
// screen. Local mode creates its server mirror while hydrating, so the
// creation response does not reach the caller of `createSession` there.
const createdWorldDataNotices = new Map<
  string,
  readonly import("@covel/shared").WorldDataImportNotice[]
>();

/** The world-data notices of a session's creation; empty once read. */
export function takeCreatedWorldDataNotices(
  sessionId: string,
): readonly import("@covel/shared").WorldDataImportNotice[] {
  const notices = createdWorldDataNotices.get(sessionId) ?? [];
  createdWorldDataNotices.delete(sessionId);
  return notices;
}

export async function createSession(
  worldId: string,
  id?: string,
  plugins?: string[],
  locale?: string,
  loreOverride?: string,
  excludedPlugins?: string[],
  options?: SessionCreateOptions,
): Promise<SessionRecord> {
  // Open credential storage before creating server state, and capture any
  // previous authority before the HTTP request can overlap another creation.
  const capturedToken = await getSessionToken(id ?? "");
  const { ownerToken, worldDataNotices, ...session } =
    await request<SessionCreateResponse>("/api/sessions", {
      method: "POST",
      operatorAuth: true,
      body: JSON.stringify({
        id,
        worldId,
        ...(plugins ? { plugins } : {}),
        ...(excludedPlugins ? { excludedPlugins } : {}),
        ...(locale ? { locale } : {}),
        ...options,
        ...(loreOverride !== undefined ? { loreOverride } : {}),
      }),
    });
  // Persist the one-time owner token immediately so every follow-up call (which
  // never re-receives it) can present it on hosted tiers.
  if (id !== undefined && session.id !== id)
    throw new Error("Created session does not match the requested identity");
  if (typeof session.incarnation !== "string" || !session.incarnation)
    throw new Error("Created session is missing its incarnation");
  if (worldDataNotices?.length)
    createdWorldDataNotices.set(session.id, worldDataNotices);
  else createdWorldDataNotices.delete(session.id);
  await storeCreatedSessionToken(session.id, ownerToken, capturedToken);
  await verifyCreatedSessionCredential(
    { sessionId: session.id, token: ownerToken },
    session.incarnation,
  );
  return session;
}

export async function updateSession(
  sessionId: string,
  updates: Partial<Pick<SessionRecord, "status" | "saveName">> & {
    /**
     * Per-runtime model slot overrides. Keys are runtime IDs in the form
     * `pluginId` (single-runtime plugin) or `pluginId/runtimeName` (multi-
     * runtime plugin, matching the manifest `name` field). Values are slot
     * IDs from llm.toml. An empty string clears the override for that
     * runtime; an empty object clears all overrides.
     *
     * Server validation (apps/server/src/routes/api/session.ts):
     *   key: /^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)?$/
     *   value: non-empty string
     *   entries: <= 64
     */
    runtimeModelOverrides?: Record<string, string>;
    autoAdvanceLimit?: number;
  },
): Promise<SessionRecord> {
  return request<SessionRecord>(
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(updates),
    },
  );
}

export async function deleteSession(
  sessionId: string,
  options?: { silentErrors?: boolean },
): Promise<void> {
  const capturedToken = await getSessionToken(sessionId);
  const clearCaptured = () =>
    clearSessionToken(sessionId, capturedToken).catch(
      ignoreError("clear deleted session credential"),
    );
  try {
    await request<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      {
        ...options,
        method: "DELETE",
        headers: { "X-Session-Token": capturedToken ?? "" },
      },
    );
  } catch (error) {
    if (isNotFound(error)) await clearCaptured();
    throw error;
  }
  await clearCaptured();
}

export async function getPlayerArchive(
  sessionId: string,
): Promise<PlayerArchive> {
  const archive = await request<PlayerArchive>(
    `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
    { schema: playerArchiveSchema, silentErrors: true },
  );
  if (!archive || archive.session.id !== sessionId)
    throw new Error("Session archive unavailable");
  return archive;
}

export async function listMessages(
  sessionId: string,
): Promise<MessageRecord[]> {
  const response = await request<{ items: MessageRecord[] }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
  );
  return response.items;
}

/**
 * Keyset page of messages, oldest-first. `cursor` omitted ⇒ the newest window;
 * `cursor` set ⇒ the page immediately older than that opaque position.
 * `nextCursor` points at the oldest returned
 * row, or is `null` once the window reaches the start of history. Keeps the
 * The full-history `listMessages` endpoint uses the same `{ items }` envelope.
 */
export async function listMessagesPage(
  sessionId: string,
  opts: { limit?: number; cursor?: PageCursor } = {},
): Promise<CursorPage<MessageRecord>> {
  const params = new URLSearchParams();
  if (opts.limit != null) params.set("limit", String(opts.limit));
  if (opts.cursor) params.set("cursor", opts.cursor);
  const qs = params.toString();
  return request<CursorPage<MessageRecord>>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages/page${
      qs ? `?${qs}` : ""
    }`,
  );
}

/** The share of the upload limit from which the player is told. */
const CHECKPOINT_WARNING_SHARE = 0.8;
const warnedCheckpointSessions = new Set<string>();

/**
 * Tells the player, once per session and page load, that the session's
 * checkpoint is close to the largest upload the server accepts. Past that
 * size every upload is refused and the session cannot go on.
 */
export function warnWhenCheckpointNearLimit(
  sessionId: string,
  body: string,
  limitBytes: number = BROWSER_CHECKPOINT_MAX_BYTES,
): void {
  const threshold = limitBytes * CHECKPOINT_WARNING_SHARE;
  // A UTF-16 unit is at most three UTF-8 bytes: most bodies need no count.
  if (body.length * 3 < threshold || warnedCheckpointSessions.has(sessionId))
    return;
  const bytes = new Blob([body]).size;
  if (bytes < threshold) return;
  warnedCheckpointSessions.add(sessionId);
  emitToast(
    "info",
    i18n.t("toast.checkpointNearLimit", {
      percent: Math.floor((bytes / limitBytes) * 100),
      defaultValue:
        "This game uses {{percent}}% of the size a browser can store. At the limit it can no longer be saved; continue the story in a new game soon.",
    }) as string,
    undefined,
    { durationMs: 20_000 },
  );
}

/** A missing mirror returns 404; an evicted or different head needs the full upload. */
export function probeBrowserCheckpoint(
  sessionId: string,
  revision: number,
  actionId: string,
): Promise<{ unchanged?: boolean; uploadRequired?: boolean }> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/browser-checkpoint`,
    {
      method: "PUT",
      body: JSON.stringify({ revision, actionId }),
      silentStatuses: [404],
    },
  );
}

/** Hydrate the server's transient MemoryStore from the browser authority. */
export async function uploadBrowserCheckpoint(
  sessionId: string,
  checkpoint: BrowserCheckpoint,
  options?: Pick<RequestOptions, "silentCodes">,
): Promise<{
  ok: true;
  revision: number;
  unchanged?: boolean;
  reconcileRequired?: boolean;
}> {
  const body = JSON.stringify({ checkpoint });
  warnWhenCheckpointNearLimit(sessionId, body);
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/browser-checkpoint`,
    {
      method: "PUT",
      body,
      ...(options?.silentCodes ? { silentCodes: options.silentCodes } : {}),
    },
  );
}

/** Export one idempotent post-action commit from the transient server mirror. */
export async function fetchBrowserCommit(
  sessionId: string,
  actionId: string,
  baseRevision: number,
  forkSnapshotId?: string,
): Promise<SessionCommit> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/browser-commit`,
    {
      method: "POST",
      body: JSON.stringify({ actionId, baseRevision, forkSnapshotId }),
      silentErrors: forkSnapshotId !== undefined,
    },
  );
}

// -- Suspensions (suspend / resume) -------------------------------
//
// Mirrors the backend surface:
//   GET    /api/sessions/:id/suspensions                   → list active
//   POST   /api/sessions/:id/suspensions/:suspensionId/resume → resume one
//   DELETE /api/sessions/:id/suspensions/:suspensionId     → cancel one
//
// The web client surfaces suspensions inside GameView (badge + dialog) so
// players can feed resume data for runtimes that declared a wait-point
// (e.g. image generation, manual review, external callbacks).

export type { SuspensionSummary } from "@covel/shared";

export interface ResumeSuspensionResponse {
  readonly result: RuntimeResult;
  readonly events: readonly SessionEvent[];
}

export async function listSuspensions(
  sessionId: string,
): Promise<SuspensionSummary[]> {
  const res = await request(
    `/api/sessions/${encodeURIComponent(sessionId)}/suspensions`,
    { schema: apiListResponseSchema(suspensionSummarySchema) },
  );
  return res.items;
}

export async function resumeSuspension(
  sessionId: string,
  suspensionId: string,
  data: unknown,
): Promise<ResumeSuspensionResponse | ActionApproval> {
  const response = await requestResponse(
    `/api/sessions/${encodeURIComponent(sessionId)}/suspensions/${encodeURIComponent(suspensionId)}/resume`,
    {
      method: "POST",
      body: JSON.stringify({ data }),
      sessionId,
      operatorAuth: true,
    },
  );
  const body: unknown = await response.json();
  return response.status === 202
    ? actionApprovalSchema.parse(body)
    : (body as ResumeSuspensionResponse);
}

export async function cancelSuspension(
  sessionId: string,
  suspensionId: string,
): Promise<void> {
  await request(
    `/api/sessions/${encodeURIComponent(sessionId)}/suspensions/${encodeURIComponent(suspensionId)}`,
    { method: "DELETE" },
  );
}

/** Clear this session's in-memory fault pause and retry on its next execution. */
export function resumeSessionPluginFault(
  sessionId: string,
  pluginId: string,
): Promise<SessionPluginsResponse> {
  return request<SessionPluginsResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(pluginId)}/resume-fault`,
    { method: "POST" },
  );
}

export async function getOrchestration(
  sessionId: string,
): Promise<import("@covel/shared").OrchestrationResponse> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/orchestration`,
  );
}
export async function patchOrchestration(
  sessionId: string,
  patch: {
    turnPolicy?: { pluginId: string; name: string } | null;
    maxActors?: number;
    maxSubagentCalls?: number;
  },
): Promise<import("@covel/shared").OrchestrationResponse> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/orchestration`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
}
