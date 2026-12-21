// @vitest-environment node
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { subscribeToast, type ToastEvent } from "@/lib/toast-channel.js";
import {
  boundWorldFromCheckpoint,
  toFrontendMessage,
  toFrontendSession,
} from "@/services/data-service/mappers.js";
import { toStreamMessages } from "@/stores/session-store/restore-session.js";
import {
  worldRevisionDigest,
  type SessionWorldBindingRecord,
  type WorldRevisionRecord,
} from "@covel/shared/world-content";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_CHECKPOINT_SCHEMA_VERSION,
  validateBrowserCheckpoint,
  validateSessionCommit,
} from "@covel/store/browser-sync";
import { replaceSessionFromCheckpoint } from "@covel/store";
import { createMemoryStore } from "@covel/store/memory";
import { makeSnapshot } from "@covel/store/testing";
import type {
  BrowserCheckpoint,
  SessionCommit,
} from "@covel/store/browser-sync";
import {
  BrowserVault,
  BrowserVaultConflictError,
  BrowserVaultSecretError,
} from "../browser-vault.js";

// Pass-through spies count how often a commit walks the whole checkpoint.
vi.mock("@covel/store/browser-sync", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@covel/store/browser-sync")>();
  return {
    ...actual,
    validateBrowserCheckpoint: vi.fn(actual.validateBrowserCheckpoint),
    validateSessionCommit: vi.fn(actual.validateSessionCommit),
  };
});

let vault: BrowserVault;
let databaseNumber = 0;

function checkpoint(
  sessionId: string,
  revision: number,
  actionId: string,
  patch: Partial<BrowserCheckpoint> = {},
): BrowserCheckpoint {
  const now = new Date(Date.UTC(2026, 7, 25, 0, 0, revision)).toISOString();
  return {
    schemaVersion: BROWSER_CHECKPOINT_SCHEMA_VERSION,
    sessionId,
    profile: "browser-private",
    session: {
      id: sessionId,
      status: "active",
      phase: "playing",
      completedPlayerTurns: revision,
      setupRuntimes: {},
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      locale: "zh-CN",
      activePlugins: [],
      createdAt: now,
      updatedAt: now,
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
    worldRevision: null,
    worldBinding: null,
    seedCompletions: [],
    logicalTurnLedger: [],
    setupAttempts: [],
    jobStatus: [],
    runtimeExports: [],
    revision,
    actionId,
    committedAt: now,
    ...patch,
  };
}

function commit(next: BrowserCheckpoint): SessionCommit {
  return {
    baseRevision: next.revision - 1,
    revision: next.revision,
    actionId: next.actionId,
    checkpoint: next,
  };
}

beforeEach(() => {
  databaseNumber += 1;
  vault = new BrowserVault({
    dbName: `covel-browser-vault-test-${databaseNumber}`,
  });
});

afterEach(async () => {
  await vault.deleteDatabase();
});

describe("BrowserVault checkpoints", () => {
  it("indexes existing fork saves from their captured turn without changing the checkpoints", async () => {
    const parent = makeSnapshot({ sessionId: "parent" });
    const child = makeSnapshot({
      sessionId: "child",
      kind: "fork",
      parentId: parent.id,
    });
    for (const snapshot of [parent, child]) {
      await vault.saveCheckpoint(
        checkpoint(snapshot.sessionId, 8, "latest", {
          snapshots: [JSON.parse(JSON.stringify(snapshot))],
        }),
      );
    }
    const db = new Dexie(`covel-browser-vault-test-${databaseNumber}`);
    try {
      await db.open();
      await db
        .table("heads")
        .toCollection()
        .modify((head) => {
          delete head.snapshotIds;
          delete head.fork;
        });
      const heads = await vault.listSessions();
      expect(
        heads.find((head) => head.sessionId === "parent")?.snapshotIds,
      ).toEqual([parent.id]);
      expect(heads.find((head) => head.sessionId === "child")?.fork).toEqual({
        parentId: parent.id,
        completedPlayerTurns: child.payload.session.completedPlayerTurns,
      });
      expect((await vault.getLatestCheckpoint("child"))?.revision).toBe(8);
      expect(await vault.listSessions()).toEqual(heads);
    } finally {
      db.close();
    }
  });

  it("keeps only the latest versioned checkpoint", async () => {
    await vault.saveCheckpoint(checkpoint("session-a", 1, "bootstrap"));
    await vault.saveCheckpoint(checkpoint("session-a", 2, "turn-1"));

    expect((await vault.getLatestCheckpoint("session-a"))?.revision).toBe(2);
    expect(await vault.listCheckpoints("session-a")).toHaveLength(1);
    expect((await vault.getSession("session-a"))?.revision).toBe(2);
  });

  it("rejects a conflicting revision without overwriting", async () => {
    await vault.saveCheckpoint(checkpoint("session-a", 1, "bootstrap"));
    await expect(
      vault.saveCheckpoint(
        checkpoint("session-a", 1, "bootstrap", {
          messages: [
            {
              id: "changed",
              sessionId: "session-a",
              role: "user",
              content: "changed",
              createdAt: "2026-08-25T00:00:01.000Z",
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(BrowserVaultConflictError);
    expect((await vault.getLatestCheckpoint("session-a"))?.messages).toEqual(
      [],
    );
  });
});

describe("BrowserVault session commits", () => {
  it("validates a commit once and trusts the checkpoint it stored", async () => {
    await vault.applySessionCommit(commit(checkpoint("session-a", 1, "boot")));
    vi.mocked(validateBrowserCheckpoint).mockClear();
    vi.mocked(validateSessionCommit).mockClear();

    await vault.applySessionCommit(commit(checkpoint("session-a", 2, "turn")));

    // Validating the commit walks its checkpoint once; the stored one is
    // trusted rather than validated again.
    expect(validateSessionCommit).toHaveBeenCalledTimes(1);
    expect(validateBrowserCheckpoint).not.toHaveBeenCalled();
    expect((await vault.getSession("session-a"))?.revision).toBe(2);
  });

  it("returns checkpoints that do not alias stored state", async () => {
    const { checkpoint: applied } = await vault.applySessionCommit(
      commit(checkpoint("session-a", 1, "boot")),
    );
    Object.assign(applied.session, { status: "ended" });
    const read = await vault.getLatestCheckpoint("session-a");
    expect(read?.session.status).toBe("active");
    Object.assign(read!.session, { status: "ended" });
    expect((await vault.getLatestCheckpoint("session-a"))?.session.status).toBe(
      "active",
    );
    expect((await vault.getSession("session-a"))?.session.status).toBe(
      "active",
    );
  });

  it("keeps commit metadata bounded as the session grows", async () => {
    for (let revision = 1; revision <= 10; revision++) {
      await vault.applySessionCommit(
        commit(
          checkpoint("session-a", revision, `turn-${revision}`, {
            committedAt: "2026-09-15T00:00:00.000Z",
            messages: [
              {
                id: "message",
                sessionId: "session-a",
                role: "user",
                content: "x".repeat(revision * 10_000),
                createdAt: "2026-09-15T00:00:00.000Z",
              },
            ],
          }),
        ),
      );
    }
    const db = new Dexie(`covel-browser-vault-test-${databaseNumber}`);
    try {
      await db.open();
      const rows = await db.table("commits").toArray();
      expect(rows).toHaveLength(10);
      expect(JSON.stringify(rows).length).toBeLessThan(10_000);
      expect(
        (await vault.getLatestCheckpoint("session-a"))?.messages[0]!.content
          .length,
      ).toBe(100_000);
    } finally {
      db.close();
    }
  });

  it("rejects unsupported vault versions without altering their data", async () => {
    const dbName = `covel-browser-vault-test-${databaseNumber}`;
    const old = new Dexie(dbName);
    old.version(4).stores({ archivedWorlds: "id" });
    await old
      .table("archivedWorlds")
      .put({ id: "world", content: "Synthetic development data" });
    old.close();
    await expect(vault.getLatestCheckpoint("session-a")).rejects.toThrow(
      "Unsupported browser vault version",
    );
    vault.close();
    const unchanged = new Dexie(dbName);
    try {
      await unchanged.open();
      expect(unchanged.verno).toBe(4);
      expect(await unchanged.table("archivedWorlds").get("world")).toEqual({
        id: "world",
        content: "Synthetic development data",
      });
    } finally {
      unchanged.close();
    }
  });

  it("applies a commit atomically and makes action replay a no-op", async () => {
    const next = checkpoint("session-a", 1, "turn-1");
    const value = commit(next);

    await expect(vault.applySessionCommit(value)).resolves.toMatchObject({
      applied: true,
      duplicate: false,
    });
    await expect(vault.applySessionCommit(value)).resolves.toMatchObject({
      applied: false,
      duplicate: true,
    });
    expect((await vault.getLatestCheckpoint("session-a"))?.actionId).toBe(
      "turn-1",
    );
  });

  it("rejects changed action reuse without a partial write", async () => {
    const first = checkpoint("session-a", 1, "turn-1");
    await vault.applySessionCommit(commit(first));

    const changed = checkpoint("session-a", 1, "turn-1", {
      messages: [
        {
          id: "changed",
          sessionId: "session-a",
          role: "user",
          content: "changed",
          createdAt: "2026-08-25T00:00:01.000Z",
        },
      ],
    });
    await expect(
      vault.applySessionCommit(commit(changed)),
    ).rejects.toBeInstanceOf(BrowserVaultConflictError);
    expect((await vault.getLatestCheckpoint("session-a"))?.messages).toEqual(
      [],
    );
  });

  it("clears the pending action with its commit, and never a newer one", async () => {
    const first = commit(checkpoint("session-a", 1, "turn-1"));
    await vault.stagePendingCommit("session-a", "turn-1");
    await vault.applySessionCommit(first, { clearPendingActionId: "turn-1" });
    expect(await vault.getPendingCommit("session-a")).toBeNull();

    await vault.stagePendingCommit("session-a", "turn-2");
    await expect(
      vault.applySessionCommit(first, { clearPendingActionId: "turn-1" }),
    ).resolves.toMatchObject({ duplicate: true });
    expect(await vault.getPendingCommit("session-a")).toBe("turn-2");
  });

  it("recognises a replay by the server's checkpoint after the local world changed", async () => {
    const plain = checkpoint("session-a", 1, "turn-1");
    const server: BrowserCheckpoint = {
      ...plain,
      session: { ...plain.session, worldId: "world" },
    };
    const local = (name: string): BrowserCheckpoint => ({
      ...server,
      world: {
        id: "world",
        name,
        description: "",
        createdAt: "2026-08-25T00:00:00.000Z",
      },
    });
    await vault.applySessionCommit(commit(local("Before")), {
      digestOf: server,
    });
    await expect(
      vault.applySessionCommit(commit(local("After")), { digestOf: server }),
    ).resolves.toMatchObject({ applied: false, duplicate: true });

    // Other data from the server under the same actionId is still refused.
    const changedServer: BrowserCheckpoint = {
      ...server,
      session: { ...server.session, completedPlayerTurns: 9 },
    };
    await expect(
      vault.applySessionCommit(commit(changedServer), {
        digestOf: changedServer,
      }),
    ).rejects.toBeInstanceOf(BrowserVaultConflictError);
  });

  it("rejects credential-shaped session fields before writing", async () => {
    const secret = checkpoint("session-a", 1, "turn-secret", {
      session: {
        ...checkpoint("session-a", 1, "turn-secret").session,
        metadata: { apiKey: "sk-do-not-store" },
      },
    });
    await expect(
      vault.applySessionCommit(commit(secret)),
    ).rejects.toBeInstanceOf(BrowserVaultSecretError);
    await expect(vault.saveCheckpoint(secret)).rejects.toBeInstanceOf(
      BrowserVaultSecretError,
    );
    expect(await vault.getLatestCheckpoint("session-a")).toBeNull();
  });

  it("stores game content whose fields have credential-like names", async () => {
    const world = {
      id: "world-heist",
      name: "Heist",
      description: "",
      metadata: {
        embeddedCharacters: [
          {
            schemaVersion: 1,
            id: "keeper",
            name: "Keeper",
            persona: { secrets: ["The lighthouse is still occupied."] },
            fields: { password: "swordfish" },
          },
        ],
      },
      createdAt: "2026-08-25T00:00:00.000Z",
    };
    await expect(vault.upsertWorld(world)).resolves.toBeUndefined();

    const now = "2026-08-25T00:00:01.000Z";
    const turn = checkpoint("session-a", 1, "turn-1", {
      session: {
        ...checkpoint("session-a", 1, "turn-1").session,
        worldId: world.id,
      },
      world,
      characters: [
        {
          id: "hacker",
          sessionId: "session-a",
          name: "Hacker",
          type: "npc",
          fields: { password: "swordfish", credentials: ["forged badge"] },
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
      ],
      pluginData: [
        {
          id: "lock-main",
          sessionId: "session-a",
          pluginId: "vault-door",
          namespace: "locks",
          key: "main",
          value: { apiKey: "prop-keycard", authorization: "level 3" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const result = await vault.applySessionCommit(commit(turn));
    expect(result.applied).toBe(true);
    expect(
      (await vault.getLatestCheckpoint("session-a"))?.pluginData,
    ).toHaveLength(1);
  });
});

describe("BrowserVault seats", () => {
  it("keeps the session's seats through save, reopen and MemoryStore hydration", async () => {
    const seats = [
      {
        id: "lead",
        controller: "human" as const,
        role: "player" as const,
        characters: ["char-ada", "char-lin"],
        currentCharacterId: "char-lin",
      },
      {
        id: "table",
        controller: "empty" as const,
        role: "host" as const,
        characters: "auto" as const,
      },
    ];
    const saved = checkpoint("session-a", 1, "turn-1");
    await vault.applySessionCommit(
      commit({ ...saved, session: { ...saved.session, seats } }),
    );
    vault.close();

    const reopened = new BrowserVault({
      dbName: `covel-browser-vault-test-${databaseNumber}`,
    });
    const restored = await reopened.getLatestCheckpoint("session-a");
    reopened.close();
    expect(restored?.session.seats).toEqual(seats);

    // The server's transient workspace is hydrated from this checkpoint.
    const memory = createMemoryStore();
    try {
      await replaceSessionFromCheckpoint(memory, restored!);
      expect((await memory.getSession("session-a"))?.seats).toEqual(seats);
    } finally {
      await memory.close();
    }
  });
});

describe("BrowserVault isolation and lifecycle", () => {
  it("isolates sessions and supports delete and clear", async () => {
    await vault.applySessionCommit(commit(checkpoint("session-a", 1, "a-1")));
    await vault.applySessionCommit(commit(checkpoint("session-b", 1, "b-1")));

    await vault.deleteSession("session-a");
    expect(await vault.getLatestCheckpoint("session-a")).toBeNull();
    expect(await vault.getLatestCheckpoint("session-b")).not.toBeNull();

    await vault.clear();
    expect(await vault.listSessions()).toEqual([]);
  });

  it("stores browser worlds independently and clears them explicitly", async () => {
    await vault.upsertWorld({
      id: "world-a",
      name: "World A",
      description: "",
      createdAt: "2026-08-25T00:00:00.000Z",
    });

    await expect(vault.getWorld("world-a")).resolves.toMatchObject({
      id: "world-a",
    });
    await vault.clear();
    await expect(vault.listWorlds()).resolves.toEqual([]);
  });
});

it("retains an immutable story notice through vault reopen and workspace hydration without replaying a toast", async () => {
  const notices: ToastEvent[] = [];
  const unsubscribe = subscribeToast((event) => notices.push(event));
  const memory = createMemoryStore();
  try {
    const saved = checkpoint("session-a", 1, "story-with-notice", {
      messages: [
        {
          id: "story",
          sessionId: "session-a",
          role: "assistant",
          content: "An unchanged story.",
          metadata: {
            kind: "story",
            turnId: "turn",
            operationFailures: { count: 2 },
          },
          createdAt: "2026-08-25T00:00:01.000Z",
        },
      ],
    });
    await vault.applySessionCommit(commit(saved));
    vault.close();
    vault = new BrowserVault({
      dbName: `covel-browser-vault-test-${databaseNumber}`,
    });
    const restored = await vault.getLatestCheckpoint("session-a");
    expect(restored?.messages).toEqual(saved.messages);
    await replaceSessionFromCheckpoint(memory, restored!);
    const messages = toStreamMessages(
      (await memory.listMessages("session-a")).map(toFrontendMessage),
    );
    expect(messages).toMatchObject([
      {
        id: "story",
        content: "An unchanged story.",
        operationFailures: { count: 2 },
      },
    ]);
    expect(notices).toEqual([]);
    await vault.deleteSession("session-a");
    expect(await vault.getLatestCheckpoint("session-a")).toBeNull();
  } finally {
    unsubscribe();
    await memory.close();
  }
});

describe("BrowserVault world revisions and boundWorld projection", () => {
  it("persists authentic worldRevisionDigest bindings, exposes worldRevisionId on session heads, and keeps boundWorld strictly public", async () => {
    const createdAt = "2026-08-25T00:00:01.000Z";
    const manifest = {
      schemaVersion: 2 as const,
      id: "world-vault",
      name: "Vault World",
      summary: "Public summary.",
      defaultLocale: "en-US",
      tags: ["mystery"],
      cover: "assets/cover.webp",
      accentColor: "#66aaff",
    };
    const publicContent = {
      lore: "PUBLIC_R1_LORE",
      records: [],
      assets: [],
      localeOverlays: {
        "zh-CN": {
          locale: "zh-CN",
          manifest: { name: "金库世界", summary: "公开简介。" },
          lore: "ZH_PUBLIC_R1_LORE",
        },
      },
    };
    const narratorContent = {
      lore: "SECRET_NARRATOR_DO_NOT_LEAK",
      localeOverlays: { "zh-CN": "ZH_SECRET_NARRATOR_DO_NOT_LEAK" },
    };
    const hiddenContent = {
      records: [
        {
          contract: "character.secrets@1",
          key: "npc-1",
          visibility: "hidden" as const,
          value: { secret: "HIDDEN_RECORD_SECRET" },
        },
      ],
      localeOverlays: {},
    };
    const { contentDigest, id: revisionId } = worldRevisionDigest({
      schemaVersion: 2,
      manifest,
      publicContent,
      narratorContent,
      hiddenContent,
    });
    const worldRevision: WorldRevisionRecord = {
      id: revisionId,
      worldId: "world-vault",
      schemaVersion: 2,
      contentDigest,
      defaultLocale: "en-US",
      availableLocales: ["en-US", "zh-CN"],
      manifest,
      publicContent,
      narratorContent,
      hiddenContent,
      createdAt,
    };
    const worldBinding: SessionWorldBindingRecord = {
      sessionId: "session-bound",
      worldId: "world-vault",
      worldRevisionId: revisionId,
      locale: "zh-CN",
      receiverBindings: [],
      loreOverride: "PLAYER_CUSTOM_LORE_OVERRIDE",
      createdAt,
      updatedAt: createdAt,
    };

    const saved = checkpoint("session-bound", 1, "bind-1", {
      session: {
        ...checkpoint("session-bound", 1, "bind-1").session,
        worldId: "world-vault",
        locale: "zh-CN",
      },
      worldRevision,
      worldBinding,
    });
    await vault.applySessionCommit(commit(saved));

    const head = await vault.getSession("session-bound");
    expect(head?.worldRevisionId).toBe(revisionId);
    const listed = await vault.listSessions("world-vault");
    expect(listed[0]?.worldRevisionId).toBe(revisionId);
    expect(
      toFrontendSession(head!.session, head!.worldRevisionId).worldRevisionId,
    ).toBe(revisionId);

    const restored = await vault.getLatestCheckpoint("session-bound");
    expect(restored?.worldRevision?.id).toBe(revisionId);
    expect(restored?.worldRevision?.contentDigest).toBe(contentDigest);

    const bound = boundWorldFromCheckpoint(restored!);
    expect(bound).toEqual({
      id: "world-vault",
      worldRevisionId: revisionId,
      name: "金库世界",
      description: "公开简介。",
      lore: "PLAYER_CUSTOM_LORE_OVERRIDE",
      tags: ["mystery"],
      locale: "zh-CN",
      cover: "assets/cover.webp",
      accentColor: "#66aaff",
    });
    expect(JSON.stringify(bound)).not.toContain("SECRET_NARRATOR");
    expect(JSON.stringify(bound)).not.toContain("HIDDEN_RECORD_SECRET");

    const memory = createMemoryStore();
    try {
      await replaceSessionFromCheckpoint(memory, restored!);
      const binding = await memory.getSessionWorldBinding("session-bound");
      expect(binding?.worldRevisionId).toBe(revisionId);
    } finally {
      await memory.close();
    }
  });
});
