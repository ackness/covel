// @vitest-environment node
import { clearSessionCredentialFixtures } from "../../test/session-credentials.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subscribeToast } from "../../lib/toast-channel.js";

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value;
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key];
    }),
    clear: vi.fn(() => {
      store = {};
    }),
    get length() {
      return Object.keys(store).length;
    },
    key: vi.fn((i: number) => Object.keys(store)[i] ?? null),
  };
})();

Object.defineProperty(globalThis, "localStorage", {
  value: localStorageMock,
  writable: false,
});

const apiModule = await import("../api.js");
const {
  generateWorld,
  createWorld,
  updateWorld,
  importDimensions,
  preflightWorldData,
  resolveApproval,
  storeOperatorToken,
  storeSessionToken,
} = apiModule;
const dataServiceModule = await import("../data-service.js");
const { generatedWorldSaveTargetForStorageMode, storageModeForServerStorage } =
  dataServiceModule;

function mockFetchOnce(body: unknown, status = 200): void {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    }),
  );
}

afterEach(async () => {
  await clearSessionCredentialFixtures();
  vi.restoreAllMocks();
  localStorageMock.clear();
});

describe("world API mapping", () => {
  it("maps structured server storage capabilities to frontend mode", () => {
    expect(
      storageModeForServerStorage({
        data: { backend: "memory", frontendMode: "remote" },
      }),
    ).toBe("remote");
    expect(storageModeForServerStorage({ data: { backend: "pg" } })).toBeNull();
  });

  it("maps frontend storage mode to generated-world save target", () => {
    expect(generatedWorldSaveTargetForStorageMode("local")).toBe("return-only");
    expect(generatedWorldSaveTargetForStorageMode("remote")).toBe(
      "server-store",
    );
    expect(generatedWorldSaveTargetForStorageMode(undefined)).toBe(
      "server-file",
    );
  });

  it("lets POST /api/worlds mint the id when createWorld omits one", async () => {
    storeOperatorToken("operator-secret");
    mockFetchOnce({
      id: "world-abc12345",
      name: "World",
      description: "Description",
      createdAt: "2026-09-04T00:00:00.000Z",
      updatedAt: "2026-09-04T00:00:00.000Z",
    });

    await createWorld({ name: "World", description: "Description" });

    const fetchMock = vi.mocked(globalThis.fetch);
    const body = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).toEqual({ name: "World", description: "Description" });
  });

  it("generateWorld sends the requested save target", async () => {
    storeOperatorToken("operator-secret");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"type":"done","world":{"id":"w1","name":"W","description":"D","createdAt":"2026-01-01T00:00:00.000Z"}}\n\n',
          ),
        );
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: stream,
      }),
    );
    const events: unknown[] = [];

    generateWorld(
      "idea",
      "zh-CN",
      (event) => events.push(event),
      undefined,
      undefined,
      {
        saveTarget: "return-only",
        brief: {
          pack: "dialogue-mode",
          content: ["characters", "rules"],
          additionalInstructions: "Keep the cast morally ambiguous.",
        },
      },
    );

    await vi.waitFor(() => expect(events).toHaveLength(1));
    const fetchMock = vi.mocked(globalThis.fetch);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/ai/generate-world");
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer operator-secret");
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)),
    ).toMatchObject({
      concept: "idea",
      locale: "zh-CN",
      saveTarget: "return-only",
      brief: {
        pack: "dialogue-mode",
        content: ["characters", "rules"],
      },
    });
  });

  it("updateWorld maps metadata.dimensions onto the frontend record", async () => {
    storeOperatorToken("operator-secret");
    mockFetchOnce({
      id: "world-1",
      name: "World 1",
      description: "desc",
      metadata: {
        dimensions: {
          geography: { regions: ["North"] },
        },
      },
      createdAt: "2026-04-22T00:00:00.000Z",
      updatedAt: "2026-04-22T00:00:00.000Z",
    });

    const world = await updateWorld("world-1", {
      dimensions: { geography: { regions: ["North"] } } as never,
    });

    expect(world.dimensions).toEqual({
      geography: { regions: ["North"] },
    });
    const fetchMock = vi.mocked(globalThis.fetch);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/worlds/world-1");
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer operator-secret");
  });

  it.each(["create", "update"])(
    "reports an explicit %s world authorization failure",
    async (operation) => {
      const toast = vi.fn();
      const unsubscribe = subscribeToast(toast);
      mockFetchOnce(
        { error: "Operator required", code: "operator_token_required" },
        401,
      );
      try {
        const request =
          operation === "create"
            ? createWorld({ name: "World" })
            : updateWorld("world-1", { name: "World" });

        await expect(request).rejects.toMatchObject({
          status: 401,
          code: "operator_token_required",
        });

        expect(toast).toHaveBeenCalledOnce();
      } finally {
        unsubscribe();
      }
    },
  );

  it("keeps automatic world-sync authorization probes silent without swallowing the error", async () => {
    const toast = vi.fn();
    const unsubscribe = subscribeToast(toast);
    mockFetchOnce(
      { error: "Operator required", code: "operator_token_required" },
      401,
    );
    try {
      await expect(
        updateWorld("world-1", { name: "World" }, { silentStatuses: [401] }),
      ).rejects.toMatchObject({
        status: 401,
        code: "operator_token_required",
      });

      expect(toast).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("importDimensions maps metadata.dimensions onto the frontend record", async () => {
    mockFetchOnce({
      id: "world-2",
      name: "World 2",
      description: "desc",
      metadata: {
        dimensions: {
          factions: { groups: ["Guild"] },
        },
      },
      createdAt: "2026-04-22T00:00:00.000Z",
      updatedAt: "2026-04-22T00:00:00.000Z",
    });

    const world = await importDimensions("world-2", {
      factions: { groups: ["Guild"] },
    });

    expect(world.dimensions).toEqual({
      factions: { groups: ["Guild"] },
    });
  });

  it("preflightWorldData posts selected plugins and returns plan details", async () => {
    await storeSessionToken("sess-1", "owner-secret");
    mockFetchOnce({
      imported: true,
      diagnostics: [],
      planned: 1,
      targets: [
        {
          kind: "plugin-data",
          target: "plugin:world-notes/facts",
          sourceId: "facts",
          pluginId: "world-notes",
          namespace: "facts",
          key: "one",
        },
      ],
    });

    const result = await preflightWorldData("world/1", {
      plugins: ["world-notes"],
      sessionId: "sess-1",
    });

    expect(result.planned).toBe(1);
    expect(result.targets[0]).toMatchObject({
      pluginId: "world-notes",
      namespace: "facts",
    });
    const fetchMock = vi.mocked(globalThis.fetch);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/worlds/world%2F1/world-data/preflight",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      plugins: ["world-notes"],
      sessionId: "sess-1",
    });
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("X-Session-Token"),
    ).toBe("owner-secret");
  });
});

describe("approvals API helpers", () => {
  it("sends the session owner token for an approval decision", async () => {
    await storeSessionToken("sess-1", "owner-secret");
    mockFetchOnce({ ok: true });

    await resolveApproval("approval-1", "allow", "session", "sess-1");

    const fetchMock = vi.mocked(globalThis.fetch);
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("X-Session-Token"),
    ).toBe("owner-secret");
  });
});

it.each(["allow", "deny"] as const)(
  "consumes an obsolete execution approval without an error toast (%s)",
  async (decision) => {
    const toasts: unknown[] = [];
    const unsubscribe = subscribeToast((toast) => toasts.push(toast));
    try {
      mockFetchOnce(
        {
          error:
            "This package no longer requires code or runtime approval; retry the operation",
          code: "approval_obsolete",
        },
        409,
      );
      await expect(
        resolveApproval("obsolete", decision, "session", "sess-1"),
      ).resolves.toBeUndefined();
      expect(toasts).toEqual([]);
    } finally {
      unsubscribe();
    }
  },
);
it("preserves unrelated approval conflicts as failures", async () => {
  const toasts: unknown[] = [];
  const unsubscribe = subscribeToast((toast) => toasts.push(toast));
  try {
    mockFetchOnce(
      { error: "Approval scope changed", code: "approval_scope_changed" },
      409,
    );
    await expect(
      resolveApproval("outdated", "allow", "session", "sess-1"),
    ).rejects.toMatchObject({ status: 409, code: "approval_scope_changed" });
    expect(toasts).toEqual([
      expect.objectContaining({
        kind: "error",
        detail: expect.stringContaining("Approval scope changed"),
      }),
    ]);
  } finally {
    unsubscribe();
  }
});
