import { vi } from "vitest";
import {
  defaultSessionSeats,
  resolveAutoAdvanceLimit,
  type SeatRole,
} from "@covel/shared";
import {
  worldRevisionDigest,
  type SessionWorldBindingRecord,
  type WorldRevisionRecord,
} from "@covel/shared/world-content";
import {
  BROWSER_CHECKPOINT_SCHEMA_VERSION,
  type BrowserCheckpoint,
  type SessionCommit,
} from "@covel/store/browser-sync";
import { ApiError } from "../../api/request.js";
import type { SessionRecord } from "../../api.js";
import type { BrowserVault } from "../../storage/browser-vault.js";

export interface ServerSessionSeed {
  readonly sessionId: string;
  readonly worldId: string;
  readonly activePlugins?: string[];
  readonly excludedPlugins?: string[];
  readonly locale?: string;
  readonly loreOverride?: string;
  readonly worldLore?: string;
  readonly seatRole?: SeatRole;
  readonly autoAdvanceLimit?: number;
  readonly saveName?: string;
  readonly session?: Partial<BrowserCheckpoint["session"]>;
}

/** Build an authentic World Content v2 revision + session binding using `worldRevisionDigest`. */
export function buildAuthenticWorldBinding(
  seed: Pick<
    ServerSessionSeed,
    "sessionId" | "worldId" | "locale" | "loreOverride" | "worldLore"
  >,
  createdAt = "2026-09-01T00:00:00.000Z",
): {
  readonly worldRevision: WorldRevisionRecord;
  readonly worldBinding: SessionWorldBindingRecord;
} {
  const locale = seed.locale ?? "en-US";
  const manifest = {
    schemaVersion: 2 as const,
    ...(/^[a-z][a-z0-9-]*$/.test(seed.worldId) ? { id: seed.worldId } : {}),
    name: seed.worldId,
    summary: "",
    defaultLocale: locale,
  };
  const publicContent = {
    lore: seed.worldLore ?? "",
    records: [],
    assets: [],
    localeOverlays: {},
  };
  const narratorContent = { localeOverlays: {} };
  const hiddenContent = { records: [], localeOverlays: {} };
  const { contentDigest, id: worldRevisionId } = worldRevisionDigest({
    schemaVersion: 2,
    manifest,
    publicContent,
    narratorContent,
    hiddenContent,
  });
  const worldRevision: WorldRevisionRecord = {
    id: worldRevisionId,
    worldId: seed.worldId,
    schemaVersion: 2,
    contentDigest,
    defaultLocale: locale,
    availableLocales: [locale],
    manifest,
    publicContent,
    narratorContent,
    hiddenContent,
    createdAt,
  };
  const worldBinding: SessionWorldBindingRecord = {
    sessionId: seed.sessionId,
    worldId: seed.worldId,
    worldRevisionId,
    locale,
    receiverBindings: [],
    ...(seed.loreOverride !== undefined
      ? { loreOverride: seed.loreOverride }
      : {}),
    createdAt,
    updatedAt: createdAt,
  };
  return { worldRevision, worldBinding };
}

/** A fresh server session's export before any player turn: revision 0. */
export function serverInitialCheckpoint(
  seed: ServerSessionSeed,
  createdAt = "2026-09-01T00:00:00.000Z",
): BrowserCheckpoint {
  const activePlugins = seed.activePlugins ?? [];
  const { worldRevision, worldBinding } = buildAuthenticWorldBinding(
    seed,
    createdAt,
  );
  return {
    schemaVersion: BROWSER_CHECKPOINT_SCHEMA_VERSION,
    sessionId: seed.sessionId,
    profile: "browser-private",
    session: {
      id: seed.sessionId,
      worldId: seed.worldId,
      status: "active",
      phase: "playing",
      completedPlayerTurns: 0,
      setupRuntimes: {},
      seats: defaultSessionSeats(seed.seatRole),
      locale: seed.locale ?? "en-US",
      activePlugins,
      metadata: {
        ...(seed.saveName?.trim() ? { saveName: seed.saveName.trim() } : {}),
        ...(seed.autoAdvanceLimit === undefined
          ? {}
          : { autoAdvanceLimit: seed.autoAdvanceLimit }),
        ...(seed.loreOverride !== undefined
          ? { loreOverride: seed.loreOverride }
          : {}),
        pluginSelection: {
          requested: activePlugins,
          excluded: seed.excludedPlugins ?? [],
        },
      },
      createdAt,
      updatedAt: createdAt,
      ...seed.session,
    },
    world: null,
    messages: [],
    turnMessages: [],
    turnResults: [],
    toolCalls: [],
    runtimeOutputs: [],
    interactions: [],
    events: [],
    traceEvents: [],
    characters: [],
    characterSchema: null,
    pluginData: [],
    lorebookEntries: [],
    sessionSummaries: [],
    playerInputs: [],
    suspensions: [],
    snapshots: [],
    worldRevision,
    worldBinding,
    seedCompletions: [],
    logicalTurnLedger: [],
    setupAttempts: [],
    jobStatus: [],
    runtimeExports: [],
    revision: 0,
    actionId: "server:create",
    committedAt: createdAt,
  };
}

type CreateSessionArgs = Parameters<
  typeof import("../../api/sessions.js").createSession
>;

export interface FakeSessionServerOptions {
  /** The browser vault whose latest save later commits echo. */
  readonly vault?: () => BrowserVault;
  /** Server-side changes to a created session, such as resolved dependencies. */
  readonly initialize?: (
    seed: ServerSessionSeed,
  ) => Partial<BrowserCheckpoint["session"]> | undefined;
  /** Server-side changes to every later commit. */
  readonly patch?: (
    checkpoint: BrowserCheckpoint,
  ) => Partial<BrowserCheckpoint> | undefined;
}

/**
 * The browser-private server as LocalDataService sees it, shaped as a mock of
 * `services/api.js`. Creating a session records its initialization and the
 * first commit exports it. Later commits echo the browser's latest save (plus
 * `patch`), like an action that wrote nothing new.
 */
export function fakeSessionServer(options: FakeSessionServerOptions = {}) {
  const created = new Map<string, BrowserCheckpoint>();
  return {
    created,
    getWorld: vi.fn(async (id: string) => ({ id })),
    createWorld: vi.fn(async (world: { id: string }) => world),
    updateWorld: vi.fn(async (id: string) => ({ id })),
    deleteSession: vi.fn(async (sessionId: string) => {
      created.delete(sessionId);
    }),
    createSession: vi.fn(
      async (
        ...[
          worldId,
          id,
          plugins,
          locale,
          loreOverride,
          excluded,
          { autoAdvanceLimit, seatRole, saveName } = {},
        ]: CreateSessionArgs
      ): Promise<SessionRecord> => {
        if (!id) throw new Error("the browser always names its session");
        const seed: ServerSessionSeed = {
          sessionId: id,
          worldId,
          activePlugins: plugins,
          excludedPlugins: excluded,
          locale,
          loreOverride,
          autoAdvanceLimit,
          seatRole,
          saveName,
        };
        const checkpoint = serverInitialCheckpoint({
          ...seed,
          session: options.initialize?.(seed),
        });
        created.set(id, checkpoint);
        const { metadata: _metadata, ...session } = checkpoint.session;
        return {
          ...session,
          worldId,
          ...(checkpoint.worldBinding?.worldRevisionId
            ? { worldRevisionId: checkpoint.worldBinding.worldRevisionId }
            : {}),
          autoAdvanceLimit: resolveAutoAdvanceLimit(
            _metadata?.autoAdvanceLimit,
          ),
        } as SessionRecord;
      },
    ),
    fetchBrowserCommit: vi.fn(
      async (
        sessionId: string,
        actionId: string,
        baseRevision: number,
      ): Promise<SessionCommit> => {
        const base =
          baseRevision === 0
            ? created.get(sessionId)
            : await options.vault?.().getLatestCheckpoint(sessionId);
        if (!base) {
          throw new ApiError(
            409,
            "/browser-commit",
            JSON.stringify({
              error: "Upload a browser checkpoint first",
              code: "browser_checkpoint_required",
            }),
          );
        }
        const revision = baseRevision + 1;
        const checkpoint = { ...base, revision, actionId };
        return {
          baseRevision,
          revision,
          actionId,
          checkpoint: { ...checkpoint, ...options.patch?.(checkpoint) },
        };
      },
    ),
  };
}
