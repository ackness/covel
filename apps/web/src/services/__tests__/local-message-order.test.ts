// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encodePageCursor, type PageCursor } from "@covel/shared";
import { serverInitialCheckpoint } from "./support/fake-session-server.js";
import { LocalDataService } from "../data-service/local.js";
import { BrowserVault } from "../storage/browser-vault.js";

const api = await vi.hoisted(async () => {
  const { fakeSessionServer } =
    await import("./support/fake-session-server.js");
  return fakeSessionServer();
});
vi.mock("../api.js", () => api);

const at = "2026-10-14T00:00:00.000Z";
const earlier = "2026-10-13T00:00:00.000Z";
let vault: BrowserVault;
let service: LocalDataService;

beforeEach(async () => {
  vault = new BrowserVault({ dbName: `message-order-${crypto.randomUUID()}` });
  service = new LocalDataService(vault);
  await vault.upsertWorld({
    id: "world",
    name: "World",
    description: "",
    createdAt: at,
  });
  await service.createSession("world", "session");
  const base = (await vault.getLatestCheckpoint("session"))!;
  // Backfill an earlier timestamp amid ties, whose IDs oppose write order.
  const messages = [
    ["z-story", at],
    ["old", earlier],
    ["b-card", at],
    ["a-story", at],
    ["m-card", at],
  ] as const;
  await vault.saveCheckpoint({
    ...base,
    revision: base.revision + 1,
    actionId: "seed-history",
    messages: messages.map(([id, createdAt]) => ({
      id,
      sessionId: "session",
      role: "assistant",
      content: id,
      createdAt,
    })),
  });
});

afterEach(() => vault.deleteDatabase());

it("pages tied timestamps in checkpoint write order without omissions or duplicates after reload", async () => {
  service = new LocalDataService(vault);
  const all = await service.listMessages("session");
  expect(all.map((row) => row.id)).toEqual([
    "old",
    "z-story",
    "b-card",
    "a-story",
    "m-card",
  ]);
  const pages: string[][] = [];
  let cursor: PageCursor | undefined;
  do {
    const page = await service.listMessagesPage("session", {
      limit: 2,
      cursor,
    });
    pages.push(page.items.map((row) => row.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor && pages.length < 5);
  expect(pages).toEqual([
    ["a-story", "m-card"],
    ["z-story", "b-card"],
    ["old"],
  ]);
  expect(pages.reverse().flat()).toEqual(all.map((row) => row.id));
});

it.each(["missing", "old"])(
  "a cursor without a matching timestamp and ID excludes that entire timestamp group (%s)",
  async (id) => {
    const page = await service.listMessagesPage("session", {
      limit: 10,
      cursor: encodePageCursor({ createdAt: at, id }),
    });
    expect(page.items.map((row) => row.id)).toEqual(["old"]);
    expect(page.nextCursor).toBeNull();
  },
);

it("archives all BrowserVault history offline, including an old structured choice and its submitted value", async () => {
  const base = serverInitialCheckpoint(
    { sessionId: "archive", worldId: "world" },
    earlier,
  );
  await vault.saveCheckpoint({
    ...base,
    revision: base.revision + 1,
    session: {
      ...base.session,
      metadata: { saveName: "Browser save", ownerTokenHash: "private-token" },
    },
    messages: Array.from({ length: 92 }, (_, i) => ({
      sessionId: "archive",
      id: `m-${i}`,
      role: "assistant",
      content: i === 0 ? "" : `Story ${i}`,
      createdAt: earlier,
      metadata:
        i === 0
          ? {
              kind: "plugin",
              turnId: "turn-1",
              block: {
                type: "interactive_choice",
                data: {
                  interactionId: "route",
                  choices: [{ id: "north", label: "North" }],
                },
              },
            }
          : { kind: "story" },
    })),
    logicalTurnLedger: [
      {
        sessionId: "archive",
        logicalTurnId: "silent",
        completedByExecutionId: "private-exec",
        completedAt: at,
      },
    ],
    playerInputs: [
      {
        id: "answer",
        sessionId: "archive",
        turnId: "turn-1",
        formId: "route",
        createdAt: at,
        values: { selectedId: "north", selectedLabel: "North" },
      },
    ],
    traceEvents: [
      {
        id: "trace",
        sessionId: "archive",
        turnId: "turn-1",
        traceId: "trace",
        type: "tool.response",
        createdAt: at,
        payload: { concealed: "private-trace" },
      },
    ],
  });
  await vault.upsertWorld({
    id: "world",
    name: "Locally edited world",
    description: "",
    createdAt: earlier,
  });
  // Isolate the archive read itself from the background world import that
  // createSession triggered during beforeEach.
  api.getWorld.mockClear();
  const archive = await service.getPlayerArchive("archive");
  expect(archive.world?.name).toBe("Locally edited world");
  expect(archive.completedPlayerTurns).toEqual([
    { logicalTurnId: "silent", completedAt: at },
  ]);
  expect(archive.messages).toHaveLength(92);
  expect(archive.messages[0]).toMatchObject({
    id: "m-0",
    content: "",
    block: { type: "interaction", interactionId: "route" },
  });
  expect(archive.playerInputs[0]).toMatchObject({
    values: { selectedId: "north", selectedLabel: "North" },
  });
  expect(JSON.stringify(archive)).not.toContain("private-");
  expect(api.getWorld).not.toHaveBeenCalled();
});

it("does not replace a failed BrowserVault archive read with an empty session", async () => {
  const read = vi
    .spyOn(vault, "getWorld")
    .mockRejectedValueOnce(new Error("unreadable world"));
  try {
    await expect(service.getPlayerArchive("session")).rejects.toThrow(
      "unreadable world",
    );
    await expect(service.getPlayerArchive("missing")).rejects.toThrow(
      "Session checkpoint unavailable",
    );
  } finally {
    read.mockRestore();
  }
});
