import type { CursorPage, PageCursor, WorldPatchRequest } from "@covel/shared";
import type { PlayerArchive } from "@covel/store/player-archive";
import type {
  BoundWorldProjection,
  MessageRecord,
  SessionCreateOptions,
  SessionForkResult,
  SessionRecord,
  SessionSnapshotItem,
  TrialForkCheckResult,
  TrialForkOptions,
  WorldContentDomainsPatch,
  WorldRecord,
  WorldSummary,
} from "../api.js";

export type WorldPatch = WorldPatchRequest & WorldContentDomainsPatch;

export interface GeneratedWorldSaveOptions {
  /** Revision baseline captured before the model request. */
  expectedWorld?: WorldRecord;
}

export type SessionPatch = Partial<
  Pick<
    SessionRecord,
    "status" | "runtimeModelOverrides" | "autoAdvanceLimit" | "saveName"
  >
>;

/** Captured session identity; remote caches must not infer it after awaiting I/O. */
export type SessionUiOwner = Pick<
  SessionRecord,
  "id" | "worldId" | "incarnation"
>;

/** Operations bound to one exclusively owned browser session. */
export interface SessionWorkspaceOperations {
  persistInput(message: MessageRecord): Promise<void>;
  hydrate(): Promise<void>;
  stage(actionId: string): Promise<void>;
  commit(actionId: string): Promise<void>;
}

export interface DataService {
  /** Browser implementations hold ownership across the whole exchange. */
  withSessionWorkspace?<T>(
    sessionId: string,
    operation: (workspace: SessionWorkspaceOperations) => Promise<T>,
  ): Promise<T>;
  // Worlds
  /** Summaries for the lists; `getWorld` returns the full record. */
  listWorlds(): Promise<WorldSummary[]>;
  getWorld(id: string): Promise<WorldRecord | null>;
  createWorld(name: string, description: string): Promise<WorldRecord>;
  saveGeneratedWorld(
    world: WorldRecord,
    options?: GeneratedWorldSaveOptions,
  ): Promise<WorldRecord>;
  updateWorld(id: string, patch: WorldPatch): Promise<WorldRecord>;
  /** Delete the world and its sessions from the authoritative store. */
  deleteWorld(id: string): Promise<void>;
  /** Ensure APIs needed before session creation can resolve this world. */
  prepareWorldForServer(worldId: string): Promise<void>;

  // Sessions
  /** Sessions of one world, or of every world when `worldId` is omitted. */
  listSessions(worldId?: string): Promise<SessionRecord[]>;
  getSession(sessionId: string): Promise<SessionRecord | null>;
  /** Strictly public projection of a session's bound world revision when stored locally. */
  getBoundWorld?(sessionId: string): Promise<BoundWorldProjection | null>;
  createSession(
    worldId: string,
    id?: string,
    plugins?: string[],
    locale?: string,
    loreOverride?: string,
    excludedPlugins?: string[],
    options?: SessionCreateOptions,
  ): Promise<SessionRecord>;
  updateSession(
    sessionId: string,
    updates: SessionPatch,
  ): Promise<SessionRecord>;
  deleteSession(sessionId: string): Promise<void>;
  listSessionSnapshots(
    sessionId: string,
    cursor?: PageCursor,
  ): Promise<CursorPage<SessionSnapshotItem>>;
  createSessionSnapshot(sessionId: string): Promise<SessionSnapshotItem>;
  previewSessionFork?(
    sessionId: string,
    snapshotId: string,
    targetWorldRevisionId?: string,
  ): Promise<TrialForkCheckResult>;
  forkSessionFromSnapshot(
    sessionId: string,
    snapshotId: string,
    saveName?: string,
    options?: TrialForkOptions,
  ): Promise<SessionForkResult>;

  // Messages
  getPlayerArchive(sessionId: string): Promise<PlayerArchive>;

  listMessages(sessionId: string): Promise<MessageRecord[]>;
  /**
   * Keyset page of messages, oldest-first. `before` omitted ⇒ the newest
   * window; `cursor` set ⇒ the page immediately older than that position
   * (scroll-up "load older"). `nextCursor` is the oldest returned row, or
   * `null` once the start of history is reached. Remote delegates to the server
   * endpoint; local queries IDB and wraps `{ items, nextCursor }` to match.
   */
  listMessagesPage(
    sessionId: string,
    opts: { limit?: number; cursor?: PageCursor },
  ): Promise<CursorPage<MessageRecord>>;

  /**
   * Atomically merge submitted block IDs and their form values into a session.
   * Tracks which interactive blocks have been submitted (locks their UI) and
   * keeps the values around so disabled forms can re-display the input.
   */
  saveSubmittedBlocks(
    sessionId: string,
    blockIds: string[],
    values: Record<string, Record<string, unknown>>,
    owner: SessionUiOwner,
  ): Promise<void>;

  /**
   * Load submitted block IDs + values for a session. Both default to empty.
   */
  loadSubmittedBlocks(
    sessionId: string,
    owner: SessionUiOwner,
  ): Promise<{
    ids: string[];
    values: Record<string, Record<string, unknown>>;
  }>;

  /** Merge partial history by turn/runtime. Empty batches preserve history; session/world deletion clears it. */
  saveExecutionSteps(
    sessionId: string,
    steps: unknown[],
    owner: SessionUiOwner,
  ): Promise<void>;
  /** Load persisted execution timeline steps for a session. */
  loadExecutionSteps(
    sessionId: string,
    owner: SessionUiOwner,
  ): Promise<unknown[]>;
}
