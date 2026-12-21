import { describe, expect, it } from "vitest";
import {
  ActionIdConflictError,
  BROWSER_CHECKPOINT_SCHEMA_VERSION,
  BrowserSyncValidationError,
  RevisionConflictError,
  applySessionCommit,
  isPersistenceProfile,
  validateBrowserCheckpoint,
  validateSessionCommit,
} from "../src/browser-sync/browser-sync.js";
import type {
  BrowserCheckpoint,
  SessionCommit,
} from "../src/browser-sync/browser-sync.js";
import {
  makeSeedCompletion,
  makeWorldBinding,
  makeWorldRevision,
} from "../src/contract/test-fixtures.js";

const firstCheckpoint: BrowserCheckpoint = {
  schemaVersion: BROWSER_CHECKPOINT_SCHEMA_VERSION,
  sessionId: "session-1",
  profile: "browser-private",
  session: {
    id: "session-1",
    worldId: "world-1",
    status: "active",
    locale: "en-US",
    activePlugins: [],
    createdAt: "2026-08-25T00:00:00.000Z",
    updatedAt: "2026-08-25T00:00:00.000Z",
    phase: "playing",
    completedPlayerTurns: 1,
    setupRuntimes: {},
    seats: [
      { id: "main", controller: "human", role: "player", characters: "auto" },
    ],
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
  characterSchema: null,
  characters: [],
  pluginData: [],
  lorebookEntries: [],
  sessionSummaries: [],
  playerInputs: [],
  suspensions: [],
  snapshots: [],
  worldRevision: null,
  worldBinding: null,
  seedCompletions: [],
  logicalTurnLedger: [],
  setupAttempts: [],
  jobStatus: [],
  runtimeExports: [],
  revision: 1,
  actionId: "action-1",
  committedAt: "2026-08-25T00:00:00.000Z",
};

function commitFrom(
  checkpoint: BrowserCheckpoint,
  baseRevision = checkpoint.revision - 1,
): SessionCommit {
  return {
    baseRevision,
    revision: checkpoint.revision,
    actionId: checkpoint.actionId,
    checkpoint,
  };
}

describe("browser-authoritative persistence contract", () => {
  it("validates profiles, checkpoints, and commit metadata", () => {
    expect(isPersistenceProfile("cloud")).toBe(true);
    expect(isPersistenceProfile("browser-shared")).toBe(false);
    expect(() => validateBrowserCheckpoint(firstCheckpoint)).not.toThrow();

    const commit = commitFrom(firstCheckpoint);
    expect(() => validateSessionCommit(commit)).not.toThrow();
    expect(() =>
      validateSessionCommit({
        ...commit,
        checkpoint: { ...firstCheckpoint, revision: 2 },
      }),
    ).toThrow(BrowserSyncValidationError);
  });

  it("rejects malformed checkpoint versions and domains", () => {
    expect(() =>
      validateBrowserCheckpoint({ ...firstCheckpoint, schemaVersion: 1 }),
    ).toThrow(BrowserSyncValidationError);
    expect(() =>
      validateBrowserCheckpoint({ ...firstCheckpoint, messages: undefined }),
    ).toThrow(BrowserSyncValidationError);
    expect(() =>
      validateBrowserCheckpoint({
        ...firstCheckpoint,
        session: { ...firstCheckpoint.session, phase: undefined },
      }),
    ).toThrow("session.phase");
    expect(() =>
      validateBrowserCheckpoint({
        ...firstCheckpoint,
        session: { ...firstCheckpoint.session, seats: undefined },
      }),
    ).toThrow("session.seats");
    expect(() =>
      validateBrowserCheckpoint({
        ...firstCheckpoint,
        session: {
          ...firstCheckpoint.session,
          seats: [
            {
              id: "a",
              controller: "human",
              role: "player",
              characters: "auto",
            },
            {
              id: "b",
              controller: "human",
              role: "player",
              characters: "auto",
            },
          ],
        },
      }),
    ).toThrow("session.seats");
    expect(() =>
      validateBrowserCheckpoint({
        ...firstCheckpoint,
        turnResults: [
          {
            id: "result-1",
            sessionId: "session-1",
            turnId: "turn-1",
            runtimeResults: [],
            origin: "follower",
            commitStatus: "committed",
            durationMs: 1,
            createdAt: firstCheckpoint.committedAt,
          },
        ],
      }),
    ).toThrow("turnResults[0].origin");
  });

  it("accepts the first commit and advances revisions without mutation", () => {
    const commit = commitFrom(firstCheckpoint);
    const applied = applySessionCommit(null, commit);

    expect(applied).toEqual(firstCheckpoint);
    expect(commit).toEqual(commitFrom(firstCheckpoint));
  });

  it("makes an identical action idempotent and detects changed action reuse", () => {
    const duplicate = applySessionCommit(
      firstCheckpoint,
      commitFrom(firstCheckpoint),
    );
    expect(duplicate).toEqual(firstCheckpoint);

    const changed = {
      ...firstCheckpoint,
      messages: [
        {
          id: "message-1",
          sessionId: firstCheckpoint.sessionId,
          role: "assistant",
          content: "changed",
          createdAt: firstCheckpoint.committedAt,
        },
      ],
    };
    expect(() =>
      applySessionCommit(firstCheckpoint, commitFrom(changed)),
    ).toThrow(ActionIdConflictError);
  });

  it("requires the current revision as the base for a new action", () => {
    const stale = {
      ...firstCheckpoint,
      actionId: "action-2",
      revision: 1,
    };
    expect(() =>
      applySessionCommit(firstCheckpoint, commitFrom(stale, 0)),
    ).toThrow(RevisionConflictError);
    expect(() =>
      applySessionCommit(firstCheckpoint, commitFrom(stale, 0)),
    ).toThrow("expected base revision 1, received 0");
  });

  it("verifies worldRevision digest and binding/seed consistency on commits", () => {
    const revision = makeWorldRevision({
      manifest: {
        schemaVersion: 2,
        id: "world-1",
        defaultLocale: "zh-CN",
        name: "Harbor",
        summary: "At sea",
      },
    });
    const binding = makeWorldBinding({
      sessionId: "session-1",
      worldId: "world-1",
      worldRevisionId: revision.id,
      locale: "en-US",
    });
    const seed = makeSeedCompletion({
      sessionId: "session-1",
      worldRevisionId: revision.id,
    });
    const boundCheckpoint: BrowserCheckpoint = {
      ...firstCheckpoint,
      worldRevision: revision,
      worldBinding: binding,
      seedCompletions: [seed],
    };
    expect(() => validateBrowserCheckpoint(boundCheckpoint)).not.toThrow();
    expect(() =>
      validateSessionCommit(commitFrom(boundCheckpoint)),
    ).not.toThrow();

    expect(() =>
      validateSessionCommit(
        commitFrom({
          ...boundCheckpoint,
          worldRevision: {
            ...revision,
            publicContent: { ...revision.publicContent, lore: "Tampered" },
          },
        }),
      ),
    ).toThrow(BrowserSyncValidationError);

    expect(() =>
      validateBrowserCheckpoint({
        ...firstCheckpoint,
        seedCompletions: [seed],
      }),
    ).toThrow(BrowserSyncValidationError);

    expect(() =>
      validateBrowserCheckpoint({
        ...boundCheckpoint,
        worldBinding: { ...binding, locale: "fr-FR" },
      }),
    ).toThrow(BrowserSyncValidationError);
  });
});
