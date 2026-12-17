// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserVault } from "../storage/browser-vault.js";
import { ApiError } from "../api/request.js";
import type { SessionCommit } from "@covel/store/browser-sync";
import { createSessionWorkspace } from "../data-service/workspace.js";
import { createSessionSubscription } from "../subscription.js";

const api = await vi.hoisted(async () => {
  const { fakeSessionServer } =
    await import("./support/fake-session-server.js");
  return {
    ...fakeSessionServer({ vault: () => vault }),
    getSession: vi.fn(),
    uploadBrowserCheckpoint: vi.fn(),
  };
});
vi.mock("../api.js", () => api);
const { LocalDataService } = await import("../data-service/local.js");
let vault: BrowserVault;

beforeEach(async () => {
  vi.resetAllMocks();
  vault = new BrowserVault({
    dbName: `workspace-recovery-${crypto.randomUUID()}`,
  });
  await vault.upsertWorld({
    id: "world",
    name: "World",
    description: "",
    createdAt: "2026-09-01T00:00:00.000Z",
  });
  api.getSession.mockResolvedValue({ id: "session" });
  api.uploadBrowserCheckpoint.mockResolvedValue({ ok: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await vault.deleteDatabase();
});

/** Create the save, then count only the exchanges a test makes itself. */
async function createSave(
  service: InstanceType<typeof LocalDataService>,
): Promise<void> {
  await service.createSession("world", "session", [], "en-US");
  vi.clearAllMocks();
}

async function failedDownload() {
  const service = new LocalDataService(vault);
  await createSave(service);
  const workspace = createSessionWorkspace(service, "local");
  const cause = new ApiError(503, "/browser-commit", "");
  api.fetchBrowserCommit.mockRejectedValueOnce(cause);
  await expect(
    workspace.run("session", "pending-action", async () => {}, {
      input: {
        id: "durable-input",
        sessionId: "session",
        role: "user",
        content: "Keep this input",
        createdAt: "2026-09-01T00:00:00.000Z",
      },
    }),
  ).rejects.toMatchObject({ stage: "checkpoint", cause });
  expect(await vault.getPendingCommit("session")).toBe("pending-action");
  return workspace;
}

describe("workspace durable pending-commit recovery", () => {
  it("owns input persistence and the server exchange without acquiring the same lock twice", async () => {
    const service = new LocalDataService(vault);
    await createSave(service);
    const mutate = vi.fn(async () => "done");
    await expect(
      createSessionWorkspace(service, "local").run(
        "session",
        "input-action",
        mutate,
        {
          input: {
            id: "owned-input",
            sessionId: "session",
            role: "user",
            content: "Continue",
            createdAt: "2026-09-01T00:00:00.000Z",
          },
        },
      ),
    ).resolves.toBe("done");
    expect(api.uploadBrowserCheckpoint).toHaveBeenCalledWith(
      "session",
      expect.objectContaining({
        messages: [expect.objectContaining({ id: "owned-input" })],
      }),
    );
    expect(mutate).toHaveBeenCalledOnce();
    expect(await vault.getPendingCommit("session")).toBeNull();
  });
  it("recovers a failed download before a new local message advances the revision", async () => {
    await failedDownload();
    const before = (await vault.getLatestCheckpoint("session"))!.revision;
    const workspace = createSessionWorkspace(
      new LocalDataService(vault),
      "local",
    );
    await workspace.run("session", "next-action", async () => {}, {
      input: {
        id: "next-input",
        sessionId: "session",
        role: "user",
        content: "Next",
        createdAt: "2026-09-01T00:00:01.000Z",
      },
    });
    expect(api.fetchBrowserCommit.mock.calls).toEqual([
      ["session", "pending-action", before],
      ["session", "pending-action", before],
      ["session", "next-action", before + 2],
    ]);
    expect(api.uploadBrowserCheckpoint).toHaveBeenLastCalledWith(
      "session",
      expect.objectContaining({
        revision: before + 2,
        messages: [
          expect.objectContaining({ id: "durable-input" }),
          expect.objectContaining({ id: "next-input" }),
        ],
      }),
    );
    expect(await vault.getPendingCommit("session")).toBeNull();
    const checkpoint = (await vault.getLatestCheckpoint("session"))!;
    expect(checkpoint.revision).toBe(before + 3);
    expect(checkpoint.messages.map((message) => message.id)).toEqual([
      "durable-input",
      "next-input",
    ]);
  });

  it("rejects missing sessions before admitting a server mutation", async () => {
    const service = new LocalDataService(vault);
    const mutate = vi.fn(async () => {});
    await expect(
      createSessionWorkspace(service, "local").run("missing", "action", mutate),
    ).rejects.toThrow("Session not found");
    expect(mutate).not.toHaveBeenCalled();
    expect(await vault.getPendingCommit("missing")).toBeNull();
  });

  it("requires cross-document ownership instead of silently falling back to a local queue", async () => {
    vi.spyOn(navigator, "locks", "get").mockReturnValue(
      undefined as unknown as LockManager,
    );
    const mutate = vi.fn(async () => {});
    const workspace = createSessionWorkspace(
      new LocalDataService(vault),
      "local",
    );
    await expect(workspace.run("session", "action", mutate)).rejects.toThrow(
      "Web Locks",
    );
    expect(mutate).not.toHaveBeenCalled();
    expect(api.uploadBrowserCheckpoint).not.toHaveBeenCalled();
  });
  it("rebuilds a restarted server with the same workspace instance", async () => {
    const workspace = await failedDownload();
    const checkpoint = await vault.getLatestCheckpoint("session");
    api.fetchBrowserCommit.mockRejectedValueOnce(
      new ApiError(404, "/browser-commit", ""),
    );
    api.getSession.mockRejectedValueOnce(
      new ApiError(404, "/sessions/session", ""),
    );
    await workspace.hydrate("session");
    expect(api.createSession).toHaveBeenCalledOnce();
    expect(api.uploadBrowserCheckpoint).toHaveBeenLastCalledWith(
      "session",
      checkpoint,
    );
    expect(await vault.getPendingCommit("session")).toBeNull();
    expect((await vault.getLatestCheckpoint("session"))?.messages).toHaveLength(
      1,
    );
  });

  it("restores the browser checkpoint before reconnecting a restarted server stream", async () => {
    const service = new LocalDataService(vault);
    await createSave(service);
    const workspace = createSessionWorkspace(service, "local");
    await workspace.run("session", "previous-turn", async () => {}, {
      input: {
        id: "retained",
        sessionId: "session",
        role: "user",
        content: "Synthetic retained input",
        createdAt: "2026-09-01T00:00:00.000Z",
      },
    });
    vi.clearAllMocks();
    const checkpoint = await vault.getLatestCheckpoint("session");
    let mirrored = true;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let finishUpload!: () => void;
    const upload = new Promise<void>((resolve) => {
      finishUpload = resolve;
    });
    api.getSession.mockImplementation(async () => {
      if (!mirrored) throw new ApiError(404, "/sessions/session", "");
      return { id: "session" };
    });
    api.uploadBrowserCheckpoint.mockImplementation(async () => {
      await upload;
      mirrored = true;
      return { ok: true };
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      mirrored
        ? new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
              },
            }),
          )
        : new Response("Session not found", { status: 404 }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const events = vi.fn();
    const subscription = createSessionSubscription("session", {
      recoverMissingSession: () => workspace.hydrate("session"),
    });
    subscription.on("*", events);
    try {
      await vi.waitFor(() => expect(subscription.state).toBe("connected"));
      mirrored = false;
      stream.close();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() =>
        expect(api.uploadBrowserCheckpoint).toHaveBeenCalledOnce(),
      );
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(api.createSession).toHaveBeenCalledOnce();
      expect(api.uploadBrowserCheckpoint).toHaveBeenCalledWith(
        "session",
        checkpoint,
      );
      finishUpload();
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(subscription.state).toBe("connected"));
      stream.enqueue(
        new TextEncoder().encode(
          'event: plugin-data.changed\ndata: {"payload":{"recovered":true}}\n\n',
        ),
      );
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledWith(
          expect.objectContaining({ payload: { recovered: true } }),
        ),
      );
      expect(fetch).toHaveBeenCalledTimes(3);
      expect((await vault.getLatestCheckpoint("session"))?.messages).toEqual(
        checkpoint!.messages,
      );
    } finally {
      finishUpload();
      subscription.close();
      vi.useRealTimers();
    }
  }, 10000);

  it("downloads a previous pending result before staging a background commit after reload", async () => {
    await failedDownload();
    const before = (await vault.getLatestCheckpoint("session"))!.revision;
    const reloaded = createSessionWorkspace(
      new LocalDataService(vault),
      "local",
    );
    await reloaded.checkpoint("session", "background-action");
    expect(
      api.fetchBrowserCommit.mock.calls.slice(1).map((call) => call.slice(1)),
    ).toEqual([
      ["pending-action", before],
      ["background-action", before + 1],
    ]);
    expect(await vault.getPendingCommit("session")).toBeNull();
    expect((await vault.getLatestCheckpoint("session"))?.revision).toBe(
      before + 2,
    );
  });

  it("recovers a commit applied before its pending action was cleared, after a world edit", async () => {
    const service = new LocalDataService(vault);
    await createSave(service);
    // The server answers an actionId with the commit it cached for it.
    const answered = new Map<string, SessionCommit>();
    const exportCommit = api.fetchBrowserCommit.getMockImplementation()!;
    api.fetchBrowserCommit.mockImplementation(
      async (id: string, actionId: string, baseRevision: number) => {
        if (!answered.has(actionId))
          answered.set(
            actionId,
            await exportCommit(id, actionId, baseRevision),
          );
        return answered.get(actionId)!;
      },
    );
    const base = (await vault.getLatestCheckpoint("session"))!;
    await vault.stagePendingCommit("session", "interrupted-action");
    // The page closed after the commit was written, before the pending
    // record was cleared.
    await vault.applySessionCommit(
      await api.fetchBrowserCommit(
        "session",
        "interrupted-action",
        base.revision,
      ),
    );
    await vault.upsertWorld({
      ...(await vault.getWorld("world"))!,
      description: "Edited after the interruption",
    });

    const mutate = vi.fn(async () => "done");
    await expect(
      createSessionWorkspace(service, "local").run(
        "session",
        "next-action",
        mutate,
      ),
    ).resolves.toBe("done");
    expect(mutate).toHaveBeenCalledOnce();
    expect(await vault.getPendingCommit("session")).toBeNull();
    const latest = (await vault.getLatestCheckpoint("session"))!;
    expect(latest.actionId).toBe("next-action");
    expect(latest.world?.description).toBe("Edited after the interruption");
  });

  it.each([401, 409, 503])(
    "preserves the pending action on HTTP %i",
    async (status) => {
      const workspace = await failedDownload();
      const checkpoint = await vault.getLatestCheckpoint("session");
      api.fetchBrowserCommit.mockRejectedValue(
        new ApiError(status, "/browser-commit", ""),
      );
      await expect(workspace.hydrate("session")).rejects.toThrow();
      await expect(
        workspace.checkpoint("session", "background-action"),
      ).rejects.toThrow();
      expect(await vault.getPendingCommit("session")).toBe("pending-action");
      expect(await vault.getLatestCheckpoint("session")).toEqual(checkpoint);
      expect(api.uploadBrowserCheckpoint).toHaveBeenCalledTimes(1);
    },
  );
});
