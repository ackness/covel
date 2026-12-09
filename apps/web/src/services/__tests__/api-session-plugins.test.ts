// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginSummary, SessionPlugin } from "@covel/shared";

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
  };
})();

Object.defineProperty(globalThis, "localStorage", {
  value: localStorageMock,
  writable: false,
});

const {
  disableSessionPlugin,
  enableSessionPlugin,
  fetchPluginFlows,
  getPluginCatalog,
  listInstalledPlugins,
  listSessionPlugins,
  getPluginDiagnostics,
} = await import("../api.js");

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

function plugin(overrides: Partial<PluginSummary> = {}): PluginSummary {
  return {
    requires: [],
    optional: [],
    conflicts: [],
    extensions: [],
    eventTopics: [],
    id: "memory",
    displayName: "Memory",
    description: "Memory plugin",
    kind: "plugin",
    source: "builtin",
    executionMode: "code" as const,
    hostState: "loaded",
    runtimeCount: 1,
    provides: ["memory-panel"],
    tags: [],
    runtimes: [
      {
        id: "memory",
        runtimeType: "agent",
        trigger: { type: "auto" },
        execution: "sync",
        turnCompletion: { mode: "await" },
        outputKind: "system",
        outputContract: "memory-panel",
      },
    ],
    tools: [],
    userSettings: [],
    languages: { text: ["en"], instructions: ["en"] },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorageMock.clear();
});

describe("session plugin API", () => {
  it("preserves diagnostic states, dependency reasons, extension metadata and window counts", async () => {
    const body = {
      sessionId: "session",
      capturedAt: "2026-09-28T00:00:00Z",
      plugins: [
        {
          pluginId: "community",
          source: "community",
          executionMode: "code" as const,
          hostState: "loaded",
          sessionState: "approval-required",
          serverCodeApproved: false,
          active: false,
          approvalRequired: true,
          rejection: {
            pluginId: "community",
            code: "approval-required",
            reason: "Approval required",
          },
          runtimeIds: [],
          registrations: {
            tools: [],
            hooks: [],
            actions: [],
            services: [],
            extensions: [
              {
                point: "ui.slot@1",
                id: "backdrop",
                slot: "stage.backdrop@1",
                order: 0,
              },
            ],
          },
          commands: [],
        },
      ],
      calls: [
        {
          callId: "one",
          callerPluginId: "__kernel",
          providerPluginId: "community",
          name: "__extension.ui.slot@1.backdrop",
          contract: "ui.slot@1",
          completedAt: "2026-09-28T00:00:00Z",
          durationMs: 2,
          outcome: "error",
          errorCode: "output-validation",
          extension: {
            point: "ui.slot@1",
            id: "backdrop",
            slot: "stage.backdrop@1",
          },
        },
      ],
      extensionCalls: [
        {
          point: "ui.slot@1",
          providerPluginId: "community",
          total: 1,
          success: 0,
          error: 1,
          timeout: 0,
          cancelled: 0,
        },
      ],
      history: { scope: "process", limit: 100 },
    };
    mockFetchOnce(body);
    await expect(getPluginDiagnostics("session")).resolves.toEqual(body);
  });
  it("returns the canonical list envelope without client-side remapping", async () => {
    const item: SessionPlugin = {
      ...plugin(),
      active: true,
      serverCodeApproved: true,
      sessionState: "active",
      locked: false,
    };
    mockFetchOnce({ items: [item], commands: [] });

    await expect(listSessionPlugins("session/1")).resolves.toEqual({
      items: [item],
      commands: [],
    });
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(
      "/api/sessions/session%2F1/plugins",
    );
  });

  it("enables with PUT on the plugin resource", async () => {
    const response = { ok: true, activePluginIds: ["memory"] };
    mockFetchOnce(response);
    await expect(enableSessionPlugin("session 1", "memory/x")).resolves.toEqual(
      response,
    );
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe("/api/sessions/session%201/plugins/memory%2Fx");
    expect(init?.method).toBe("PUT");
    expect(init?.body).toBeUndefined();
  });

  it("disables with DELETE on the same plugin resource", async () => {
    mockFetchOnce({ ok: true, activePluginIds: [] });
    await disableSessionPlugin("session-1", "memory");
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe("/api/sessions/session-1/plugins/memory");
    expect(init?.method).toBe("DELETE");
  });
});

describe("plugin discovery API", () => {
  it("keeps retryable plugins available while exposing activation diagnostics", async () => {
    const item = plugin({
      error: "[plugin_registration_invalid] registerTool: collision",
    });
    mockFetchOnce({ items: [item] });
    await expect(getPluginCatalog()).resolves.toEqual({
      items: [item],
      loadErrors: [{ pluginId: item.id, errors: [item.error] }],
    });
  });

  it("uses one canonical plugin descriptor and exposes load failures separately", async () => {
    mockFetchOnce({
      items: [
        plugin(),
        plugin({ id: "broken", hostState: "error", error: "bad manifest" }),
      ],
    });

    await expect(getPluginCatalog()).resolves.toEqual({
      items: [plugin()],
      loadErrors: [{ pluginId: "broken", errors: ["bad manifest"] }],
    });
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("/api/plugins");

    const installed = [
      plugin(),
      plugin({ id: "broken", hostState: "error", error: "bad manifest" }),
    ];
    mockFetchOnce({ items: installed });
    await expect(listInstalledPlugins()).resolves.toEqual(installed);

    mockFetchOnce({ items: installed });
    await expect(getPluginCatalog()).resolves.toMatchObject({
      items: [plugin()],
    });
  });

  it("normalizes only flow-specific optional turn completion", async () => {
    mockFetchOnce({
      segments: [{ id: "event-manual", label: "Manual" }],
      steps: [
        {
          pluginId: "memory",
          runtimeId: "memory/manual",
          segmentId: "event-manual",
          trigger: { type: "manual" },
        },
      ],
    });
    const flow = await fetchPluginFlows();
    expect(flow.steps[0]?.turnCompletion).toEqual({ mode: "await" });
  });
});
