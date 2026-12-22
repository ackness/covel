import { autoAdvanceLimitSchema } from "@covel/shared";
import { saveNameSchema } from "@covel/shared/session";
import {
  DEFAULT_LOCALE,
  summarizeWorld,
  worldDimensionsSchema,
  worldWireRecordSchema,
  decodePageCursor,
  encodePageCursor,
  type CursorPage,
  type PageCursor,
} from "@covel/shared";
import type { WorldPublicContent } from "@covel/shared/world-content";
import type {
  BrowserCheckpoint,
  MessageRecord as StoreMessageRecord,
  WorldRecord as StoreWorldRecord,
} from "@covel/store/browser-sync";
import {
  BROWSER_CHECKPOINT_SCHEMA_VERSION,
  initialBrowserCheckpointActionId,
} from "@covel/store/browser-sync";
import type { SessionStatus } from "../api.js";
import type {
  BoundWorldProjection,
  MessageRecord,
  SessionRecord,
  SessionSnapshotItem,
  WorldRecord,
  WorldSummary,
} from "../api.js";
import * as api from "../api.js";
import { ApiError, isNotFound } from "../api/request.js";
import * as appKv from "../app-kv-store.js";
import { BrowserVault } from "../storage/index.js";
import {
  clearSessionToken,
  listSessionCredentials,
} from "../session-credentials.js";
import { ignoreError } from "@/lib/ignore-error.js";
import {
  boundWorldFromCheckpoint,
  toFrontendMessage,
  toFrontendSession,
  toFrontendWorld,
} from "./mappers.js";
import {
  BROWSER_WORLD_STORAGE,
  isBrowserWorldMirror,
  serverCheckpointWorld,
  syncWorldPublicContent,
  syncWorldToServer,
  usesReadOnlyCatalog,
} from "./local-world-sync.js";
import type {
  DataService,
  GeneratedWorldSaveOptions,
  SessionPatch,
  SessionWorkspaceOperations,
  WorldPatch,
} from "./types.js";

/** Default keyset page size when a caller omits `limit` (mirrors the API default). */
const DEFAULT_MESSAGES_PAGE_LIMIT = 80;
const SNAPSHOT_PAGE_LIMIT = 50;
const CATALOG_REQUEST_TIMEOUT_MS = 5000;
const EPHEMERAL_SERVER_JOB_NAMESPACES = new Set([
  "_runtime_jobs",
  "_runtime_job_control",
]);

function hasEphemeralServerJobRows(checkpoint: BrowserCheckpoint): boolean {
  return checkpoint.pluginData.some((row) =>
    EPHEMERAL_SERVER_JOB_NAMESPACES.has(row.namespace),
  );
}

const browserGameDataResetListeners = new Set<() => void>();

export function onBrowserGameDataReset(listener: () => void): () => void {
  browserGameDataResetListeners.add(listener);
  return () => {
    browserGameDataResetListeners.delete(listener);
  };
}

function notifyBrowserGameDataReset(): void {
  for (const listener of browserGameDataResetListeners) listener();
}

export async function resetBrowserGameData(
  onBlocked: () => void,
): Promise<void> {
  const vault = new BrowserVault();
  const sessions = await vault.listSessions().catch(() => []);
  const sessionIds = new Set(sessions.map(({ sessionId }) => sessionId));
  const credentials =
    sessionIds.size === 0 ? [] : await listSessionCredentials();
  await appKv.clearBrowserGameCache();
  notifyBrowserGameDataReset();
  try {
    await vault.deleteDatabase(onBlocked);
  } finally {
    notifyBrowserGameDataReset();
  }
  await Promise.all(
    credentials
      .filter(({ sessionId }) => sessionIds.has(sessionId))
      .map(({ sessionId, token }) =>
        clearSessionToken(sessionId, token).catch(
          ignoreError("clear reset session credential"),
        ),
      ),
  );
}

/** World records are JSON; object insertion order is not part of identity. */
function worldSnapshotJson(
  world: WorldRecord | StoreWorldRecord | null,
): string {
  return JSON.stringify(world, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      : value,
  );
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function humanSessionId(): string {
  const words = [
    "brave",
    "calm",
    "dark",
    "eager",
    "fair",
    "glad",
    "keen",
    "mild",
    "noble",
    "pure",
    "rare",
    "sage",
    "true",
    "vast",
    "warm",
    "wise",
  ];
  const nouns = [
    "dawn",
    "dusk",
    "fire",
    "gale",
    "haze",
    "lake",
    "moon",
    "rain",
    "snow",
    "star",
    "tide",
    "vale",
    "wave",
    "wind",
    "wood",
    "glow",
  ];
  const pick = (arr: string[]) =>
    arr[Number.parseInt(crypto.randomUUID().slice(0, 8), 16) % arr.length];
  const hex = crypto.randomUUID().slice(0, 8);
  return `${pick(words)}-${pick(nouns)}-${pick(words)}-${hex}`;
}

function jsonCheckpoint(checkpoint: BrowserCheckpoint): BrowserCheckpoint {
  return JSON.parse(JSON.stringify(checkpoint)) as BrowserCheckpoint;
}

export class LocalDataService implements DataService {
  private readonly vault: BrowserVault;
  private initPromise: Promise<void> | null = null;

  constructor(vault?: BrowserVault) {
    this.vault = vault ?? new BrowserVault();
  }

  close(): void {
    this.vault.close();
  }

  private async ready(): Promise<BrowserVault> {
    if (!this.initPromise) {
      this.initPromise = this.initializeWorlds().catch((error: unknown) => {
        this.initPromise = null;
        throw error;
      });
    }
    await this.initPromise;
    return this.vault;
  }

  private async initializeWorlds(): Promise<void> {
    const [initialization, worldIds] = await Promise.all([
      this.vault.getWorldInitialization(),
      this.vault.listWorldIds(),
    ]);
    if (!initialization && worldIds.length > 0) {
      await this.vault.importCatalogWorlds([], worldIds);
      return;
    }
    const backgroundOptions = () =>
      initialization
        ? {
            silentErrors: true,
            retry: false,
            signal: AbortSignal.timeout(CATALOG_REQUEST_TIMEOUT_MS),
          }
        : undefined;
    try {
      const summaries = await api.listWorlds(backgroundOptions());
      const knownIds = new Set([
        ...(initialization?.catalogIds ?? []),
        ...worldIds,
      ]);
      const missing = summaries.filter(
        (world) => !knownIds.has(world.id) && !isBrowserWorldMirror(world),
      );
      const options = backgroundOptions();
      const read = await Promise.all(
        missing.map(({ id }) =>
          api.getWorld(id, options).catch((error: unknown) => {
            if (isNotFound(error)) return null;
            throw error;
          }),
        ),
      );
      await this.vault.importCatalogWorlds(
        read.flatMap((world) =>
          world === null || isBrowserWorldMirror(world)
            ? []
            : [
                {
                  ...world,
                  metadata: {
                    ...world.metadata,
                    storage: BROWSER_WORLD_STORAGE,
                  },
                } as StoreWorldRecord,
              ],
        ),
        worldIds,
      );
    } catch (error) {
      if (!initialization) throw error;
      ignoreError("refresh browser world catalog")(error);
    }
  }

  private async mutateCheckpointNow(
    sessionId: string,
    domain: string,
    mutate: (checkpoint: BrowserCheckpoint) => BrowserCheckpoint,
  ): Promise<BrowserCheckpoint> {
    const vault = await this.ready();
    const current = await vault.getLatestCheckpoint(sessionId);
    if (!current) throw new Error(`Session not found: ${sessionId}`);
    const actionId = `local:${domain}:${crypto.randomUUID()}`;
    const committedAt = new Date().toISOString();
    const checkpoint = jsonCheckpoint({
      ...mutate(current),
      // A world can be edited after this session's last checkpoint. A local
      // message or session update must not publish the checkpoint's old copy.
      world: current.session.worldId
        ? await vault.getWorld(current.session.worldId)
        : current.world,
      schemaVersion: BROWSER_CHECKPOINT_SCHEMA_VERSION,
      sessionId,
      profile: "browser-private",
      revision: current.revision + 1,
      actionId,
      committedAt,
    });
    const result = await vault.applySessionCommit({
      baseRevision: current.revision,
      revision: checkpoint.revision,
      actionId,
      checkpoint,
    });
    return result.checkpoint;
  }

  private async withSessionWorkspaceLock<T>(
    sessionId: string,
    operation: () => Promise<T>,
    creatingWorldId?: string,
  ): Promise<T> {
    const vault = await this.ready();
    let worldId =
      creatingWorldId ?? (await vault.getSession(sessionId))?.session.worldId;
    while (true) {
      let retryWorldId: string | undefined;
      let hasResult = false;
      let result!: T;
      // Always acquire world before session. World deletion holds the exclusive
      // world lock before draining session locks, so reversing this order deadlocks.
      const run = () =>
        vault.withSessionLock(sessionId, async () => {
          const current = await vault.getSession(sessionId);
          if (current && current.session.worldId !== worldId) {
            if (worldId === undefined && current.session.worldId) {
              retryWorldId = current.session.worldId;
              return;
            }
            throw new Error(
              `Session world changed while waiting: ${sessionId}`,
            );
          }
          result = await operation();
          hasResult = true;
        });
      await (worldId ? vault.withWorldLock(worldId, "shared", run) : run());
      if (hasResult) return result;
      worldId = retryWorldId;
    }
  }

  private mutateCheckpoint(
    sessionId: string,
    domain: string,
    mutate: (checkpoint: BrowserCheckpoint) => BrowserCheckpoint,
  ): Promise<BrowserCheckpoint> {
    return this.withSessionWorkspaceLock(sessionId, async () => {
      await this.recoverPendingCommitNow(sessionId);
      return this.mutateCheckpointNow(sessionId, domain, mutate);
    });
  }

  withSessionWorkspace<T>(
    sessionId: string,
    operation: (workspace: SessionWorkspaceOperations) => Promise<T>,
  ): Promise<T> {
    return this.withSessionWorkspaceLock(sessionId, () =>
      operation({
        persistInput: async (message) => {
          if (message.sessionId !== sessionId)
            throw new Error("Workspace input session mismatch");
          await this.recoverPendingCommitNow(sessionId);
          await this.persistInputNow(message);
        },
        hydrate: () => this.syncToServerNow(sessionId),
        stage: (actionId) => this.stageServerCommitNow(sessionId, actionId),
        commit: (actionId) => this.commitFromServerNow(sessionId, actionId),
      }),
    );
  }

  // Worlds

  async listWorlds(): Promise<WorldSummary[]> {
    const worlds = await (await this.ready()).listWorlds();
    return worlds
      .map((world) => summarizeWorld(toFrontendWorld(world)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getWorld(id: string): Promise<WorldRecord | null> {
    const w = await (await this.ready()).getWorld(id);
    return w ? toFrontendWorld(w) : null;
  }

  async createWorld(name: string, description: string): Promise<WorldRecord> {
    const vault = await this.ready();
    const world: WorldRecord = {
      id: uid("world"),
      name,
      description,
      createdAt: new Date().toISOString(),
    };
    await vault.withWorldLock(world.id, "exclusive", () =>
      vault.upsertWorld(world as StoreWorldRecord),
    );
    return world;
  }

  async saveGeneratedWorld(
    world: WorldRecord,
    options?: GeneratedWorldSaveOptions,
  ): Promise<WorldRecord> {
    world = structuredClone(world);
    const expected = options?.expectedWorld
      ? structuredClone(options.expectedWorld)
      : undefined;
    const vault = await this.ready();
    const now = new Date().toISOString();
    const metadata: Record<string, unknown> = {
      ...world.metadata,
      source: "browser-indexeddb",
      storage: BROWSER_WORLD_STORAGE,
    };
    delete metadata.worldDataPath;
    delete metadata.worldData;
    const record = {
      ...world,
      metadata,
      updatedAt: now,
      createdAt: world.createdAt ?? now,
    };
    await vault.withWorldLock(record.id, "exclusive", async () => {
      const current = await vault.getWorld(record.id);
      if (expected) {
        if (
          expected.id !== record.id ||
          !current ||
          worldSnapshotJson(toFrontendWorld(current)) !==
            worldSnapshotJson(toFrontendWorld(expected as StoreWorldRecord))
        ) {
          throw new Error(
            "World changed during revision; reload it before trying again",
          );
        }
      } else if (current) {
        throw new Error("World already exists: " + record.id);
      }
      await vault.upsertWorld(record as StoreWorldRecord);
    });
    return record;
  }

  async updateWorld(id: string, patch: WorldPatch): Promise<WorldRecord> {
    const vault = await this.ready();
    return vault.withWorldLock(id, "exclusive", () =>
      this.updateWorldNow(vault, id, patch),
    );
  }

  private async updateWorldNow(
    vault: BrowserVault,
    id: string,
    patch: WorldPatch,
  ): Promise<WorldRecord> {
    const existing = await vault.getWorld(id);
    if (!existing) throw new Error("World not found: " + id);
    const hasDimensions =
      patch.dimensions !== undefined ||
      Object.hasOwn(patch.metadata ?? {}, "dimensions");
    const dimensions = hasDimensions
      ? worldDimensionsSchema.parse(
          patch.dimensions !== undefined
            ? patch.dimensions
            : patch.metadata?.dimensions,
        )
      : undefined;
    const existingWithContent = existing as StoreWorldRecord & {
      publicContent?: WorldPublicContent;
    };
    const basePublicContent =
      patch.publicContent ?? existingWithContent.publicContent;
    const nextPublicContent = basePublicContent
      ? syncWorldPublicContent(basePublicContent, {
          locale: patch.locale ?? existing.locale,
          name: patch.name,
          description: patch.description,
          lore: patch.lore,
          dimensions: hasDimensions ? dimensions : undefined,
          metadata: patch.metadata,
        })
      : undefined;
    const updated = {
      ...existing,
      ...patch,
      // Metadata is the store's canonical dimension field. Keep its public
      // projection in sync so checkpoint hydration cannot restore an old copy.
      ...(hasDimensions
        ? {
            dimensions,
            metadata: { ...existing.metadata, ...patch.metadata, dimensions },
          }
        : {}),
      ...(nextPublicContent !== undefined
        ? { publicContent: nextPublicContent }
        : {}),
      updatedAt: new Date().toISOString(),
    } as StoreWorldRecord;
    await vault.upsertWorld(updated);
    return toFrontendWorld(updated);
  }

  async deleteWorld(id: string): Promise<void> {
    const vault = await this.ready();
    return vault.withWorldLock(id, "exclusive", async () => {
      const sessions = await this.listSessions(id);
      // Only clean up mirrors owned by these browser sessions. The server's
      // shared world may still be used by another browser or player.
      await Promise.all(
        // The exclusive world lock already excludes all session work and new
        // creation. Do not request a shared world lock recursively here.
        sessions.map((session) =>
          vault.withSessionLock(session.id, () =>
            this.deleteSessionNow(session.id),
          ),
        ),
      );
      await vault.deleteWorld(id);
    });
  }

  async prepareWorldForServer(worldId: string): Promise<void> {
    const vault = await this.ready();
    return vault.withWorldLock(worldId, "shared", async () => {
      const world = await vault.getWorld(worldId);
      if (!world) throw new Error(`World not found: ${worldId}`);
      await syncWorldToServer(world);
    });
  }

  // Sessions

  async listSessions(worldId?: string): Promise<SessionRecord[]> {
    const vault = await this.ready();
    const heads = await vault.listSessions(worldId);
    const snapshotOwners = new Map<string, string>();
    for (const head of heads)
      for (const id of head.snapshotIds ?? [])
        snapshotOwners.set(id, head.sessionId);
    return heads
      .map(({ session, fork, worldRevisionId }) => ({
        ...toFrontendSession(session, worldRevisionId),
        ...(fork && {
          forkOrigin: {
            completedPlayerTurns: fork.completedPlayerTurns,
            parentSessionId: snapshotOwners.get(fork.parentId ?? "") ?? null,
          },
        }),
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    const vault = await this.ready();
    const head = await vault.getSession(sessionId);
    if (!head) return null;
    const worldRevisionId =
      head.worldRevisionId ??
      (await vault.getLatestCheckpoint(sessionId))?.worldBinding
        ?.worldRevisionId;
    return toFrontendSession(head.session, worldRevisionId);
  }

  async getBoundWorld(sessionId: string): Promise<BoundWorldProjection | null> {
    const checkpoint = await (
      await this.ready()
    ).getLatestCheckpoint(sessionId);
    return checkpoint ? boundWorldFromCheckpoint(checkpoint) : null;
  }

  async listSessionSnapshots(
    sessionId: string,
    cursor?: PageCursor,
  ): Promise<CursorPage<SessionSnapshotItem>> {
    const checkpoint = await (
      await this.ready()
    ).getLatestCheckpoint(sessionId);
    if (!checkpoint) throw new Error(`Session not found: ${sessionId}`);
    const before = cursor ? decodePageCursor(cursor) : undefined;
    const page = checkpoint.snapshots
      .filter(
        ({ createdAt, id }) =>
          !before ||
          createdAt < before.createdAt ||
          (createdAt === before.createdAt && id < before.id),
      )
      .sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      )
      .slice(-SNAPSHOT_PAGE_LIMIT - 1);
    const items = page
      .slice(-SNAPSHOT_PAGE_LIMIT)
      .map(({ id, kind, createdAt, payload }) => ({
        id,
        kind,
        createdAt,
        completedPlayerTurns: payload.session.completedPlayerTurns,
      }));
    const oldest = items[0];
    return {
      items,
      nextCursor:
        oldest && page.length > items.length
          ? encodePageCursor({ id: oldest.id, createdAt: oldest.createdAt })
          : null,
    };
  }

  async createSessionSnapshot(sessionId: string): Promise<SessionSnapshotItem> {
    return this.withSessionWorkspaceLock(sessionId, async () => {
      await this.syncToServerNow(sessionId);
      const actionId = `local:snapshot:${crypto.randomUUID()}`;
      await this.stageServerCommitNow(sessionId, actionId);
      const snapshot = await api.createSessionSnapshot(sessionId);
      await this.commitFromServerNow(sessionId, actionId);
      return snapshot;
    });
  }

  async previewSessionFork(
    sessionId: string,
    snapshotId: string,
    targetWorldRevisionId?: string,
  ) {
    return this.withSessionWorkspaceLock(sessionId, async () => {
      await this.syncToServerNow(sessionId);
      return api.previewSessionFork(
        sessionId,
        snapshotId,
        targetWorldRevisionId,
      );
    });
  }

  async forkSessionFromSnapshot(
    sessionId: string,
    snapshotId: string,
    saveName?: string,
    options?: api.TrialForkOptions,
  ) {
    return this.withSessionWorkspaceLock(sessionId, async () => {
      await this.syncToServerNow(sessionId);
      const vault = await this.ready();
      const parent = await vault.getLatestCheckpoint(sessionId);
      if (!parent?.snapshots.some((snapshot) => snapshot.id === snapshotId))
        throw new Error("Snapshot not found");
      const world = parent.session.worldId
        ? await vault.getWorld(parent.session.worldId)
        : parent.world;
      const fork = await api.forkSessionFromSnapshot(
        sessionId,
        snapshotId,
        saveName,
        options,
      );
      try {
        await vault.withSessionLock(fork.sessionId, async () => {
          const commit = await api.fetchBrowserCommit(
            fork.sessionId,
            initialBrowserCheckpointActionId(fork.sessionId),
            0,
            fork.forkSnapshotId,
          );
          if (commit.checkpoint.sessionId !== fork.sessionId)
            throw new Error("Fork returned a different session");
          await vault.applySessionCommit(
            { ...commit, checkpoint: { ...commit.checkpoint, world } },
            { digestOf: commit.checkpoint },
          );
        });
      } catch (error) {
        await api
          .deleteSession(fork.sessionId, { silentErrors: true })
          .catch(ignoreError("delete server fork after failed browser save"));
        throw error;
      }
      return fork;
    });
  }

  async createSession(
    worldId: string,
    _id?: string,
    _plugins?: string[],
    locale?: string,
    loreOverride?: string,
    excludedPlugins?: string[],
    options?: api.SessionCreateOptions,
  ): Promise<SessionRecord> {
    worldWireRecordSchema.shape.lore.parse(loreOverride);
    const vault = await this.ready();
    const sessionId = _id ?? humanSessionId();
    return this.withSessionWorkspaceLock(
      sessionId,
      async () => {
        const world = await vault.getWorld(worldId);
        if (!world) throw new Error(`World not found: ${worldId}`);
        await syncWorldToServer(world);
        // The server initializes the session (resolved dependencies, world
        // data, lifecycle hooks); its first export is the browser's revision 1.
        try {
          await api.createSession(
            worldId,
            sessionId,
            _plugins ?? [],
            locale ?? DEFAULT_LOCALE,
            loreOverride,
            excludedPlugins ?? [],
            options,
          );
          const commit = await api.fetchBrowserCommit(
            sessionId,
            initialBrowserCheckpointActionId(sessionId),
            0,
          );
          const { checkpoint } = await vault.applySessionCommit(
            {
              ...commit,
              checkpoint: jsonCheckpoint({ ...commit.checkpoint, world }),
            },
            { digestOf: commit.checkpoint },
          );
          return toFrontendSession(
            checkpoint.session,
            checkpoint.worldBinding?.worldRevisionId,
          );
        } catch (error) {
          // Startup rollback never learns this id, so remove the server copy here.
          await api
            .deleteSession(sessionId, { silentErrors: true })
            .catch((cleanupError: unknown) => {
              if (!isNotFound(cleanupError)) {
                ignoreError("delete server session after failed create")(
                  cleanupError,
                );
              }
            });
          throw error;
        }
      },
      worldId,
    );
  }

  async updateSession(
    sessionId: string,
    updates: SessionPatch,
  ): Promise<SessionRecord> {
    const updated = await this.mutateCheckpoint(
      sessionId,
      "session",
      (checkpoint) => ({
        ...checkpoint,
        session: {
          ...checkpoint.session,
          ...(updates.status !== undefined
            ? { status: updates.status as SessionStatus }
            : {}),
          ...(updates.autoAdvanceLimit !== undefined ||
          updates.saveName !== undefined
            ? {
                metadata: {
                  ...checkpoint.session.metadata,
                  ...(updates.autoAdvanceLimit !== undefined && {
                    autoAdvanceLimit: autoAdvanceLimitSchema.parse(
                      updates.autoAdvanceLimit,
                    ),
                  }),
                  ...(updates.saveName !== undefined && {
                    saveName: saveNameSchema.parse(updates.saveName),
                  }),
                },
              }
            : {}),
          ...(updates.runtimeModelOverrides !== undefined
            ? { runtimeModelOverrides: updates.runtimeModelOverrides }
            : {}),
          updatedAt: new Date().toISOString(),
        },
      }),
    );
    return toFrontendSession(
      updated.session,
      updated.worldBinding?.worldRevisionId,
    );
  }

  async deleteSession(sessionId: string): Promise<void> {
    return this.withSessionWorkspaceLock(sessionId, () =>
      this.deleteSessionNow(sessionId),
    );
  }

  private async deleteSessionNow(sessionId: string): Promise<void> {
    const vault = await this.ready();
    await Promise.all([
      vault.deleteSession(sessionId),
      // A local session may already have a transient server mirror from
      // workspace hydration. Its cleanup is best-effort so offline users can still
      // delete their browser data, but always attempt it to avoid orphaned
      // sessions when startup rolls back after a partial or completed sync.
      api.deleteSession(sessionId, { silentErrors: true }).catch((error) => {
        if (!isNotFound(error)) {
          ignoreError("delete server session mirror")(error);
        }
      }),
    ]);
    // Keep ownership until cache cleanup settles, so a queued append cannot
    // race removal. Cache failure still must not undo the domain deletion.
    await Promise.all([
      appKv
        .removeSubmittedBlocks(sessionId)
        .catch(ignoreError("remove submitted blocks on delete")),
      appKv
        .removeExecutionSteps(sessionId)
        .catch(ignoreError("remove execution steps on delete")),
    ]);
  }

  // Messages

  async getPlayerArchive(sessionId: string) {
    return this.vault.readPlayerArchive(sessionId);
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    const messages =
      (await (await this.ready()).getLatestCheckpoint(sessionId))?.messages ??
      [];
    return messages
      .map(toFrontendMessage)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listMessagesPage(
    sessionId: string,
    opts: { limit?: number; cursor?: import("@covel/shared").PageCursor },
  ): Promise<CursorPage<MessageRecord>> {
    const limit = opts.limit ?? DEFAULT_MESSAGES_PAGE_LIMIT;
    const all = [
      ...((await (await this.ready()).getLatestCheckpoint(sessionId))
        ?.messages ?? []),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const before = opts.cursor ? decodePageCursor(opts.cursor) : undefined;
    const cursorAt = before
      ? all.findIndex(
          (row) => row.id === before.id && row.createdAt === before.createdAt,
        )
      : -1;
    // Checkpoint array order is the write position for equal timestamps,
    // just as for MemoryStore. A missing cursor excludes the whole time group.
    const eligible = before
      ? all.filter(
          (row, index) =>
            row.createdAt < before.createdAt ||
            (row.createdAt === before.createdAt &&
              cursorAt !== -1 &&
              index < cursorAt),
        )
      : all;
    const items = eligible.slice(-limit).map(toFrontendMessage);
    // When a full page is returned (older rows may exist), point nextCursor at the oldest item; otherwise null.
    const oldest = items[0];
    const nextCursor =
      items.length >= limit && oldest
        ? encodePageCursor({ createdAt: oldest.createdAt, id: oldest.id })
        : null;
    return { items, nextCursor };
  }

  private async persistInputNow(msg: MessageRecord): Promise<void> {
    const record: StoreMessageRecord = {
      id: msg.id,
      sessionId: msg.sessionId,
      role: msg.role,
      content: msg.content,
      metadata: {
        ...(msg.turnId ? { turnId: msg.turnId } : {}),
        ...(msg.runtimeId ? { runtimeId: msg.runtimeId } : {}),
        ...(msg.kind ? { kind: msg.kind } : {}),
        ...(msg.block ? { block: msg.block } : {}),
      },
      createdAt: msg.createdAt,
    };
    await this.mutateCheckpointNow(
      record.sessionId,
      "message",
      (checkpoint) => ({
        ...checkpoint,
        messages: [
          ...checkpoint.messages.filter((item) => item.id !== record.id),
          record,
        ],
      }),
    );
  }

  private async writeSessionCache(
    sessionId: string,
    write: () => Promise<void>,
  ): Promise<void> {
    await this.withSessionWorkspaceLock(sessionId, async () => {
      if (!(await this.vault.getSession(sessionId)))
        throw new Error(`Session not found: ${sessionId}`);
      await write();
    });
  }

  // Submitted blocks

  async saveSubmittedBlocks(
    sessionId: string,
    blockIds: string[],
    values: Record<string, Record<string, unknown>>,
  ): Promise<void> {
    const owned = structuredClone({ blockIds, values });
    await this.writeSessionCache(sessionId, () =>
      appKv.saveSubmittedBlocks(sessionId, owned.blockIds, owned.values),
    );
  }

  async loadSubmittedBlocks(sessionId: string) {
    return appKv.getSubmittedBlocks(sessionId);
  }

  // Sync to server

  private async stageServerCommitNow(
    sessionId: string,
    actionId: string,
  ): Promise<void> {
    await this.recoverPendingCommitNow(sessionId, actionId);
    const vault = await this.ready();
    if (!(await vault.getSession(sessionId)))
      throw new Error(`Session not found: ${sessionId}`);
    await vault.stagePendingCommit(sessionId, actionId);
  }

  private async recoverPendingCommitNow(
    sessionId: string,
    nextActionId?: string,
  ): Promise<void> {
    const vault = await this.ready();
    const pendingActionId = await vault.getPendingCommit(sessionId);
    if (pendingActionId && pendingActionId !== nextActionId) {
      try {
        await this.commitFromServerNow(sessionId, pendingActionId);
      } catch (error) {
        // After a MemoryStore restart or unhydrated workspace the pending
        // result is gone; rebuild from the durable browser checkpoint when the
        // session is missing or requires a fresh checkpoint upload.
        const checkpointReset =
          error instanceof ApiError &&
          error.status === 409 &&
          error.code === "browser_checkpoint_required";
        if (!isNotFound(error) && !checkpointReset) throw error;
        await vault.clearPendingCommit(sessionId, pendingActionId);
      }
    }
  }

  private async syncToServerNow(sessionId: string): Promise<void> {
    await this.recoverPendingCommitNow(sessionId);
    const vault = await this.ready();
    let checkpoint = await vault.getLatestCheckpoint(sessionId);
    if (!checkpoint) throw new Error(`Session not found: ${sessionId}`);
    const world = checkpoint.session.worldId
      ? await vault.getWorld(checkpoint.session.worldId)
      : null;
    if (!world) throw new Error(`World not found for session: ${sessionId}`);
    if (worldSnapshotJson(checkpoint.world) !== worldSnapshotJson(world)) {
      checkpoint = await this.mutateCheckpointNow(
        sessionId,
        "world",
        (current) => ({ ...current, world }),
      );
    }
    const session = toFrontendSession(checkpoint.session);

    // Server and browser validators both accept underscores. Preserve IDs
    // exactly: actions continue to address the local SessionRecord id, so
    // creating a differently named server mirror would make every turn 404.
    const serverWorldId = world.id;
    const serverSessionId = session.id;

    // Keep the transient mirror current as well as present. Plugin planning and
    // world-data preflight run before session creation and depend on metadata.
    const readOnlyCatalog = usesReadOnlyCatalog();
    if (!readOnlyCatalog) await syncWorldToServer(world);

    // A shared catalog already owns the world. Check the mirror under lock
    // instead of uploading a save the host just exported to this browser.
    const probeHead = readOnlyCatalog && !hasEphemeralServerJobRows(checkpoint);
    let createdServerSession = false;
    try {
      if (probeHead) {
        const probe = await api.probeBrowserCheckpoint(
          serverSessionId,
          checkpoint.revision,
          checkpoint.actionId,
        );
        if (probe.unchanged) return;
      } else {
        await api.getSession(serverSessionId, { silentErrors: true });
      }
    } catch (err) {
      if (
        !isNotFound(err) ||
        (probeHead &&
          !(err instanceof ApiError && err.code === "session_not_found"))
      )
        throw err;
      // The read-only path skips the world sync above to save a round trip,
      // but a browser-made world is gone after a server restart; mirror it
      // again before the session that needs it.
      if (readOnlyCatalog) await syncWorldToServer(world);
      await api.createSession(
        serverWorldId,
        serverSessionId,
        [...session.activePlugins],
        session.locale,
        typeof checkpoint.session.metadata?.loreOverride === "string"
          ? checkpoint.session.metadata.loreOverride
          : undefined,
        Array.isArray(
          (
            checkpoint.session.metadata?.pluginSelection as {
              excluded?: unknown;
            }
          )?.excluded,
        )
          ? (
              checkpoint.session.metadata!.pluginSelection as {
                excluded: string[];
              }
            ).excluded
          : [],
      );
      createdServerSession = true;
    }

    const stripEphemeralJobRows = async () =>
      this.mutateCheckpointNow(sessionId, "strip-runtime-jobs", (current) => ({
        ...current,
        pluginData: current.pluginData.filter(
          (row) => !EPHEMERAL_SERVER_JOB_NAMESPACES.has(row.namespace),
        ),
      }));

    // A brand-new server mirror cannot have live background workers or a
    // matching WorkspaceHead, so stale job bookkeeping from a prior process
    // must be stripped before upload (the server rejects untrusted job rows).
    if (createdServerSession && hasEphemeralServerJobRows(checkpoint)) {
      checkpoint = await stripEphemeralJobRows();
    }

    // Every save starts from the server's first export, so the upload restores
    // it whole; a retained input delta asks the browser to reconcile.
    const checkpointWorld = readOnlyCatalog
      ? null
      : serverCheckpointWorld(world);
    const hasStaleJobs = hasEphemeralServerJobRows(checkpoint);
    let uploaded;
    try {
      uploaded = hasStaleJobs
        ? await api.uploadBrowserCheckpoint(
            serverSessionId,
            { ...checkpoint, world: checkpointWorld },
            { silentCodes: ["invalid_checkpoint"] },
          )
        : await api.uploadBrowserCheckpoint(serverSessionId, {
            ...checkpoint,
            world: checkpointWorld,
          });
    } catch (err) {
      // If the server still has the session record (e.g. after WorkspaceHead
      // cache eviction or an earlier failed upload) without a matching live
      // head, strip the dead server job bookkeeping and retry once.
      if (
        hasStaleJobs &&
        err instanceof ApiError &&
        err.status === 400 &&
        err.code === "invalid_checkpoint"
      ) {
        checkpoint = await stripEphemeralJobRows();
        uploaded = await api.uploadBrowserCheckpoint(serverSessionId, {
          ...checkpoint,
          world: checkpointWorld,
        });
      } else {
        throw err;
      }
    }
    if (uploaded.reconcileRequired) {
      // Adopt initialization or retained detached writes before any action.
      const actionId = `hydrate:${checkpoint.revision}`;
      await vault.stagePendingCommit(sessionId, actionId);
      await this.commitFromServerNow(sessionId, actionId);
    }
  }

  private async commitFromServerNow(
    sessionId: string,
    actionId: string,
  ): Promise<void> {
    const vault = await this.ready();
    // The head carries the revision and world id without reading, validating
    // and copying the whole checkpoint, which grows with the session.
    const head = await vault.getSession(sessionId);
    if (!head) throw new Error(`Session not found: ${sessionId}`);
    const commit = await api.fetchBrowserCommit(
      sessionId,
      actionId,
      head.revision,
    );
    // The server mirror deliberately uses locale-resolved WorldRecord strings.
    // The browser remains authoritative for the richer local world document,
    // so do not let a returned execution commit downgrade its i18n fields.
    const browserWorld = head.session.worldId
      ? await vault.getWorld(head.session.worldId)
      : ((await vault.getLatestCheckpoint(sessionId))?.world ?? null);
    await vault.applySessionCommit(
      {
        ...commit,
        checkpoint: {
          ...commit.checkpoint,
          world: browserWorld,
        },
      },
      // The server answers a replayed actionId with the same commit, while the
      // browser world may have been edited since: recognise the replay by the
      // server's checkpoint, and clear the pending action in the same write.
      { digestOf: commit.checkpoint, clearPendingActionId: actionId },
    );
  }

  async saveExecutionSteps(sessionId: string, steps: unknown[]): Promise<void> {
    const owned = structuredClone(steps);
    await this.writeSessionCache(sessionId, () =>
      appKv.saveExecutionSteps(sessionId, owned),
    );
  }

  async loadExecutionSteps(sessionId: string): Promise<unknown[]> {
    return appKv.getExecutionSteps(sessionId);
  }
}
