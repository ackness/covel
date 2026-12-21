import {
  applyValidatedSessionCommit,
  validateBrowserCheckpoint,
  validateSessionCommit,
  type BrowserCheckpoint,
  type SessionCommit,
  type SessionRecord,
  type WorldRecord,
} from "@covel/store/browser-sync";
import {
  buildPlayerArchive,
  type PlayerArchive,
} from "@covel/store/player-archive";
import Dexie, { type Table } from "dexie";
import { sha256Hex } from "@/lib/media-hash.js";

export interface ApplySessionCommitResult {
  readonly applied: boolean;
  readonly duplicate: boolean;
  readonly checkpoint: BrowserCheckpoint;
}

export interface ApplySessionCommitOptions {
  /**
   * The checkpoint whose digest identifies this commit when the same
   * `actionId` is applied again. Defaults to the applied checkpoint. A commit
   * downloaded from the server passes the server's checkpoint: the browser
   * swaps its own world in before applying, and that world may change before a
   * replay.
   */
  readonly digestOf?: BrowserCheckpoint;
  /**
   * Clear the session's pending commit in the same transaction, when it is
   * still this action (a newer staged action is kept).
   */
  readonly clearPendingActionId?: string;
}

export interface BrowserVaultSession {
  readonly snapshotIds?: readonly string[];
  readonly fork?: {
    readonly parentId?: string;
    readonly completedPlayerTurns: number;
  };
  readonly worldRevisionId?: string;
  readonly session: SessionRecord;
  readonly sessionId: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface BrowserVaultOptions {
  readonly dbName?: string;
}

const BROWSER_VAULT_DB_NAME = "covel-browser-vault";
const BROWSER_VAULT_SCHEMA_VERSION = 6;

class BrowserVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserVaultError";
  }
}

export class BrowserVaultSecretError extends BrowserVaultError {
  constructor(path: string) {
    super(`Secrets are not allowed in browser checkpoints (${path})`);
    this.name = "BrowserVaultSecretError";
  }
}

export class BrowserVaultConflictError extends BrowserVaultError {
  constructor(message: string) {
    super(message);
    this.name = "BrowserVaultConflictError";
  }
}

interface CheckpointRecord {
  sessionId: string;
  revision: number;
  checkpoint: BrowserCheckpoint;
  committedAt: string;
}

function sessionHead(checkpoint: BrowserCheckpoint): BrowserVaultSession {
  const fork = checkpoint.snapshots.find(
    (snapshot) => snapshot.kind === "fork",
  );
  const worldRevisionId = checkpoint.worldBinding?.worldRevisionId;
  return {
    sessionId: checkpoint.sessionId,
    session: checkpoint.session,
    revision: checkpoint.revision,
    updatedAt: checkpoint.committedAt,
    snapshotIds: checkpoint.snapshots.map((snapshot) => snapshot.id),
    ...(worldRevisionId ? { worldRevisionId } : {}),
    ...(fork && {
      fork: {
        parentId: fork.parentId,
        completedPlayerTurns: fork.payload.session.completedPlayerTurns,
      },
    }),
  };
}

interface CommitRecord {
  id: string;
  sessionId: string;
  actionId: string;
  baseRevision: number;
  revision: number;
  checkpointDigest: string;
  committedAt: string;
}

interface PendingCommitRecord {
  sessionId: string;
  actionId: string;
  stagedAt: string;
}

interface WorldInitialization {
  key: "worlds";
  catalogIds?: string[];
}

class BrowserVaultDatabase extends Dexie {
  checkpoints!: Table<CheckpointRecord, string>;
  heads!: Table<BrowserVaultSession, string>;
  commits!: Table<CommitRecord, string>;
  pendingCommits!: Table<PendingCommitRecord, string>;
  worlds!: Table<WorldRecord, string>;
  initialization!: Table<WorldInitialization, string>;

  constructor(name: string) {
    super(name);
    this.version(BROWSER_VAULT_SCHEMA_VERSION)
      .stores({
        checkpoints: "sessionId, revision, committedAt",
        heads: "sessionId, session.worldId",
        commits: "id, sessionId, actionId, revision, [sessionId+actionId]",
        pendingCommits: "sessionId, actionId, stagedAt",
        worlds: "id, createdAt, updatedAt",
        initialization: "key",
      })
      .upgrade(() => {
        // Reject unsupported data before IndexedDB can commit a schema change.
        throw new BrowserVaultError(
          "Unsupported browser vault version; recreate development data",
        );
      });
    this.on("versionchange", (event) => {
      if (event.newVersion === null) {
        this.close();
        return false;
      }
    });
  }
}

const SECRET_KEY_NAMES = new Set([
  "accessToken",
  "apiKey",
  "apiKeys",
  "authorization",
  "bearerToken",
  "clientSecret",
  "credentials",
  "operatorToken",
  "ownerToken",
  "password",
  "privateKey",
  "refreshToken",
  "sessionToken",
]);

function isSecretKey(key: string): boolean {
  if (SECRET_KEY_NAMES.has(key)) return true;
  const normalized = key.replace(/[_.-]/g, "").toLowerCase();
  return (
    normalized.endsWith("apikey") ||
    normalized.endsWith("apikeys") ||
    normalized.endsWith("accesstoken") ||
    normalized.endsWith("refreshtoken") ||
    normalized.endsWith("clientsecret")
  );
}

/**
 * Reject a session record that carries a credential-named field.
 *
 * Only the session record is checked: its fields and `metadata` are written by
 * framework code, which is where an owner token or a provider key could leak
 * in. Every other checkpoint domain and the world record hold game content
 * from authors, models and plugins, whose field names are unrestricted (a
 * character may have a `password`), so a key name proves nothing there.
 */
function assertNoSecrets(value: unknown, path = "checkpoint.session"): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecrets(item, `${path}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (isSecretKey(key)) throw new BrowserVaultSecretError(`${path}.${key}`);
    assertNoSecrets(child, `${path}.${key}`);
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new BrowserVaultError("Browser checkpoint must contain JSON data");
  }
  return serialized;
}

function commitKey(sessionId: string, actionId: string): string {
  return `${sessionId}\0${actionId}`;
}

async function hashCheckpointJson(serialized: string): Promise<string> {
  return `sha256:${await sha256Hex(new TextEncoder().encode(serialized).buffer)}`;
}

/**
 * Browser-authoritative durable storage.
 *
 * Only the latest full checkpoint is retained. Historical recovery belongs to
 * the checkpoint's explicit `snapshots` domain; storing a complete checkpoint
 * after every action would otherwise grow quadratically with session length.
 * Small commit metadata remains append-only to make action retries idempotent.
 *
 * A checkpoint grows with the session and every commit runs on the page's main
 * thread, so the commit path walks it as few times as correctness allows:
 * - Every write validates its input, so a stored checkpoint is trusted when a
 *   commit is reduced onto it instead of being validated again.
 * - IndexedDB stores and returns structured clones, so values are neither
 *   copied before a write nor after a read. A returned checkpoint is either a
 *   fresh read or derived from the caller's own input, never shared state.
 */
export class BrowserVault {
  private readonly db: BrowserVaultDatabase;

  constructor(options: BrowserVaultOptions = {}) {
    this.db = new BrowserVaultDatabase(options.dbName ?? BROWSER_VAULT_DB_NAME);
  }

  /** Own a session across documents and release ownership on document exit. */
  async withSessionLock<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.withLock(
      "session-workspace",
      sessionId,
      "exclusive",
      operation,
    );
  }

  async withWorldLock<T>(
    worldId: string,
    mode: "shared" | "exclusive",
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.withLock("world-workspace", worldId, mode, operation);
  }

  private async withLock<T>(
    scope: string,
    id: string,
    mode: "shared" | "exclusive",
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!globalThis.navigator?.locks) {
      throw new BrowserVaultError(
        "Browser-private storage requires Web Locks; use HTTPS or localhost in a supported browser",
      );
    }
    const name = JSON.stringify([this.db.name, scope, id]);
    return navigator.locks.request(name, { mode }, operation);
  }

  async saveCheckpoint(value: BrowserCheckpoint): Promise<BrowserCheckpoint> {
    const checkpoint = validateBrowserCheckpoint(value);
    assertNoSecrets(checkpoint.session);

    return this.db.transaction(
      "rw",
      this.db.checkpoints,
      this.db.heads,
      this.db.worlds,
      async () => {
        const current = await this.db.checkpoints.get(checkpoint.sessionId);
        if (current) {
          if (checkpoint.revision < current.revision) {
            throw new BrowserVaultConflictError(
              `Stale checkpoint revision ${checkpoint.revision} for session ${checkpoint.sessionId}; current revision is ${current.revision}`,
            );
          }
          if (checkpoint.revision === current.revision) {
            if (stableJson(checkpoint) !== stableJson(current.checkpoint)) {
              throw new BrowserVaultConflictError(
                `Checkpoint revision ${checkpoint.revision} already exists for session ${checkpoint.sessionId}`,
              );
            }
            return current.checkpoint;
          }
        }

        await this.db.checkpoints.put({
          sessionId: checkpoint.sessionId,
          revision: checkpoint.revision,
          checkpoint,
          committedAt: checkpoint.committedAt,
        });
        await this.db.heads.put(sessionHead(checkpoint));
        if (checkpoint.world) await this.db.worlds.put(checkpoint.world);
        return checkpoint;
      },
    );
  }

  async applySessionCommit(
    value: SessionCommit,
    options: ApplySessionCommitOptions = {},
  ): Promise<ApplySessionCommitResult> {
    const commit = validateSessionCommit(value);
    assertNoSecrets(commit.checkpoint.session);
    // Hash before opening the write transaction; native crypto is asynchronous.
    const digest = await hashCheckpointJson(
      stableJson(options.digestOf ?? commit.checkpoint),
    );
    const sessionId = commit.checkpoint.sessionId;
    const clearPending = async () => {
      if (options.clearPendingActionId === undefined) return;
      const pending = await this.db.pendingCommits.get(sessionId);
      if (pending?.actionId === options.clearPendingActionId) {
        await this.db.pendingCommits.delete(sessionId);
      }
    };

    return this.db.transaction(
      "rw",
      [
        this.db.checkpoints,
        this.db.heads,
        this.db.commits,
        this.db.worlds,
        this.db.pendingCommits,
      ],
      async () => {
        const id = commitKey(sessionId, commit.actionId);
        const existingCommit = await this.db.commits.get(id);
        if (existingCommit) {
          if (
            existingCommit.baseRevision !== commit.baseRevision ||
            existingCommit.revision !== commit.revision ||
            existingCommit.checkpointDigest !== digest
          ) {
            throw new BrowserVaultConflictError(
              `actionId ${commit.actionId} was already committed with different data`,
            );
          }
          const current = await this.db.checkpoints.get(
            commit.checkpoint.sessionId,
          );
          if (!current) {
            throw new BrowserVaultError(
              `Session ${commit.checkpoint.sessionId} has commit metadata but no checkpoint`,
            );
          }
          await clearPending();
          return {
            applied: false,
            duplicate: true,
            checkpoint: current.checkpoint,
          };
        }

        const current = await this.db.checkpoints.get(
          commit.checkpoint.sessionId,
        );
        const next = applyValidatedSessionCommit(
          current?.checkpoint ?? null,
          commit,
        );
        await this.db.checkpoints.put({
          sessionId: next.sessionId,
          revision: next.revision,
          checkpoint: next,
          committedAt: next.committedAt,
        });
        await this.db.heads.put(sessionHead(next));
        await this.db.commits.add({
          id,
          sessionId: next.sessionId,
          actionId: commit.actionId,
          baseRevision: commit.baseRevision,
          revision: commit.revision,
          checkpointDigest: digest,
          committedAt: next.committedAt,
        });
        if (next.world) await this.db.worlds.put(next.world);
        await clearPending();
        return { applied: true, duplicate: false, checkpoint: next };
      },
    );
  }

  async stagePendingCommit(sessionId: string, actionId: string): Promise<void> {
    await this.db.pendingCommits.put({
      sessionId,
      actionId,
      stagedAt: new Date().toISOString(),
    });
  }

  async getPendingCommit(sessionId: string): Promise<string | null> {
    return (await this.db.pendingCommits.get(sessionId))?.actionId ?? null;
  }

  async clearPendingCommit(sessionId: string, actionId: string): Promise<void> {
    await this.db.transaction("rw", this.db.pendingCommits, async () => {
      const pending = await this.db.pendingCommits.get(sessionId);
      if (pending?.actionId === actionId) {
        await this.db.pendingCommits.delete(sessionId);
      }
    });
  }

  async getCheckpoint(sessionId: string): Promise<BrowserCheckpoint | null> {
    const record = await this.db.checkpoints.get(sessionId);
    return record ? validateBrowserCheckpoint(record.checkpoint) : null;
  }

  async readPlayerArchive(sessionId: string): Promise<PlayerArchive> {
    const { checkpoint, world } = await this.db.transaction(
      "r",
      this.db.checkpoints,
      this.db.worlds,
      async () => {
        const checkpoint = await this.getCheckpoint(sessionId);
        if (!checkpoint) throw new Error("Session checkpoint unavailable");
        const world = checkpoint.session.worldId
          ? await this.getWorld(checkpoint.session.worldId)
          : checkpoint.world;
        return { checkpoint, world };
      },
    );
    return buildPlayerArchive({ ...checkpoint, world });
  }

  async getLatestCheckpoint(
    sessionId: string,
  ): Promise<BrowserCheckpoint | null> {
    return this.getCheckpoint(sessionId);
  }

  async listCheckpoints(
    sessionId: string,
  ): Promise<readonly BrowserCheckpoint[]> {
    const checkpoint = await this.getCheckpoint(sessionId);
    return checkpoint ? [checkpoint] : [];
  }

  async getSession(sessionId: string): Promise<BrowserVaultSession | null> {
    return (await this.db.heads.get(sessionId)) ?? null;
  }

  async listSessions(
    worldId?: string,
  ): Promise<readonly BrowserVaultSession[]> {
    const readHeads = () =>
      worldId
        ? this.db.heads.where("session.worldId").equals(worldId).toArray()
        : this.db.heads.orderBy("sessionId").toArray();
    const heads = await readHeads();
    if (heads.every((head) => head.snapshotIds)) return heads;
    return this.db.transaction(
      "rw",
      this.db.checkpoints,
      this.db.heads,
      async () => {
        const heads = await readHeads();
        const result: BrowserVaultSession[] = [];
        for (const head of heads) {
          if (head.snapshotIds) result.push(head);
          else {
            const record = await this.db.checkpoints.get(head.sessionId);
            if (!record) continue;
            const indexed = sessionHead(record.checkpoint);
            await this.db.heads.put(indexed);
            result.push(indexed);
          }
        }
        return result;
      },
    );
  }

  async listWorlds(): Promise<readonly WorldRecord[]> {
    const worlds = await this.db.worlds.orderBy("createdAt").toArray();
    return worlds.map((world) => structuredClone(world));
  }

  async importCatalogWorlds(
    worlds: readonly WorldRecord[],
    knownIds: readonly string[],
  ): Promise<void> {
    await this.db.transaction(
      "rw",
      this.db.worlds,
      this.db.initialization,
      async () => {
        const initialization = await this.getWorldInitialization();
        const imported = new Set(initialization?.catalogIds);
        for (const world of worlds) {
          if (
            !imported.has(world.id) &&
            !(await this.db.worlds.get(world.id))
          ) {
            await this.db.worlds.put(world);
          }
          imported.add(world.id);
        }
        for (const id of knownIds) imported.add(id);
        if (
          !initialization?.catalogIds ||
          imported.size !== initialization.catalogIds.length
        ) {
          await this.db.initialization.put({
            key: "worlds",
            catalogIds: [...imported],
          });
        }
      },
    );
  }

  getWorldInitialization(): Promise<WorldInitialization | undefined> {
    return this.db.initialization.get("worlds");
  }

  listWorldIds(): Promise<string[]> {
    return this.db.worlds.toCollection().primaryKeys();
  }

  async getWorld(id: string): Promise<WorldRecord | null> {
    const world = await this.db.worlds.get(id);
    return world ? structuredClone(world) : null;
  }

  async upsertWorld(world: WorldRecord): Promise<void> {
    await this.db.worlds.put(structuredClone(world));
  }

  async deleteWorld(id: string): Promise<void> {
    await this.db.transaction(
      "rw",
      this.db.worlds,
      this.db.checkpoints,
      this.db.heads,
      this.db.commits,
      this.db.pendingCommits,
      async () => {
        const sessions = await this.db.heads
          .where("session.worldId")
          .equals(id)
          .primaryKeys();
        await this.db.heads.bulkDelete(sessions);
        await this.db.checkpoints.bulkDelete(sessions);
        await this.db.pendingCommits.bulkDelete(sessions);
        await this.db.commits.where("sessionId").anyOf(sessions).delete();
        await this.db.worlds.delete(id);
      },
    );
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.db.transaction(
      "rw",
      this.db.checkpoints,
      this.db.heads,
      this.db.commits,
      this.db.pendingCommits,
      async () => {
        await Promise.all([
          this.db.checkpoints.delete(sessionId),
          this.db.heads.delete(sessionId),
          this.db.commits.where("sessionId").equals(sessionId).delete(),
          this.db.pendingCommits.delete(sessionId),
        ]);
      },
    );
  }

  async clear(): Promise<void> {
    await this.db.transaction(
      "rw",
      [
        this.db.checkpoints,
        this.db.heads,
        this.db.commits,
        this.db.pendingCommits,
        this.db.worlds,
        this.db.initialization,
      ],
      async () => {
        await Promise.all([
          this.db.checkpoints.clear(),
          this.db.heads.clear(),
          this.db.commits.clear(),
          this.db.pendingCommits.clear(),
          this.db.worlds.clear(),
          this.db.initialization.clear(),
        ]);
      },
    );
  }

  close(): void {
    this.db.close();
  }

  async deleteDatabase(onBlocked?: () => void): Promise<void> {
    if (onBlocked) this.db.on("blocked", onBlocked);
    this.db.close();
    try {
      await this.db.delete();
    } finally {
      if (onBlocked) this.db.on("blocked").unsubscribe(onBlocked);
    }
  }
}

export type {
  BrowserCheckpoint,
  SessionCommit,
} from "@covel/store/browser-sync";
