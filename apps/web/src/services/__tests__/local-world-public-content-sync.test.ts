// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DIMENSION_CONTRACT } from "@covel/shared";
import type { WorldPublicContent } from "@covel/shared/world-content";
import type { WorldRecord } from "../api.js";
import { BrowserVault } from "../storage/browser-vault.js";
import { LocalDataService } from "../data-service/local.js";

const api = await vi.hoisted(async () => {
  const { fakeSessionServer } =
    await import("./support/fake-session-server.js");
  return {
    ...fakeSessionServer({ vault: () => vault }),
    listWorlds: vi.fn(async () => []),
    getSession: vi.fn(async (id: string) => ({ id })),
    uploadBrowserCheckpoint: vi.fn(async () => ({ ok: true })),
    deleteWorld: vi.fn(),
  };
});

vi.mock("../api.js", () => api);
vi.mock("../api/health.js", () => ({
  getSharedServerInfo: () => null,
}));
vi.mock("../session-credentials.js", () => ({
  getOperatorToken: () => null,
  clearSessionToken: async () => {},
  listSessionCredentials: async () => [],
}));
vi.mock("../app-kv-store.js", () => ({
  removeSubmittedBlocks: async () => {},
  removeExecutionSteps: async () => {},
}));

let vault: BrowserVault;
let service: LocalDataService;

function generatedWorldWithPublicContent(): WorldRecord {
  const signalDim = {
    name: "Signal",
    schema: { type: "integer" as const, minimum: 0, maximum: 10 },
    initialValue: 3,
  };
  const publicContent: WorldPublicContent = {
    lore: "PUBLIC_MARK",
    records: [
      {
        contract: DIMENSION_CONTRACT,
        key: "signal",
        visibility: "public",
        value: signalDim,
      },
      {
        contract: "world.characters@1",
        key: "npc-mira",
        visibility: "public",
        value: {
          id: "npc-mira",
          name: "Mira",
          type: "npc",
          description: "Radio operator.",
        },
      },
    ],
    assets: [],
    localeOverlays: {
      "zh-CN": {
        locale: "zh-CN",
        lore: "ZH_PUBLIC_MARK",
        records: {
          [DIMENSION_CONTRACT]: {
            signal: { name: "信号" },
          },
          "world.characters@1": {
            "npc-mira": { description: "无线电员。" },
          },
        },
      },
    },
  };
  return {
    id: "gen-world",
    name: "Generated World",
    description: "Initial description.",
    lore: "PUBLIC_MARK",
    locale: "en-US",
    dimensions: { signal: signalDim },
    metadata: { dimensions: { signal: signalDim } },
    publicContent,
    createdAt: "2026-09-01T00:00:00.000Z",
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  vault = new BrowserVault({
    dbName: `world-public-content-sync-${crypto.randomUUID()}`,
  });
  service = new LocalDataService(vault);
});

afterEach(async () => {
  await vault.deleteDatabase();
});

describe("LocalDataService publicContent edit and sync authority", () => {
  it("updates publicContent in lockstep when editing lore and dimensions and never syncs stale PUBLIC_MARK", async () => {
    await service.saveGeneratedWorld(generatedWorldWithPublicContent());

    const edited = await service.updateWorld("gen-world", {
      lore: "LOCAL_EDIT",
      dimensions: {},
    });

    expect(edited.lore).toBe("LOCAL_EDIT");
    expect(edited.dimensions).toEqual({});
    expect(edited.publicContent?.lore).toBe("LOCAL_EDIT");
    expect(
      edited.publicContent?.records.filter(
        (record) => record.contract === DIMENSION_CONTRACT,
      ),
    ).toEqual([]);
    // Non-dimension records remain intact.
    expect(
      edited.publicContent?.records.map((record) => record.key),
    ).toEqual(["npc-mira"]);
    // Removed dimension overlay entries are cleaned up; character overlay stays.
    expect(
      edited.publicContent?.localeOverlays["zh-CN"]?.records?.[
        DIMENSION_CONTRACT
      ],
    ).toBeUndefined();
    expect(
      edited.publicContent?.localeOverlays["zh-CN"]?.records?.[
        "world.characters@1"
      ],
    ).toEqual({ "npc-mira": { description: "无线电员。" } });

    await service.prepareWorldForServer("gen-world");

    expect(api.updateWorld).toHaveBeenCalledTimes(1);
    const [, patch] = api.updateWorld.mock.calls[0] as unknown as [
      string,
      { lore?: string; dimensions?: unknown; publicContent?: WorldPublicContent },
    ];
    expect(patch.lore).toBe("LOCAL_EDIT");
    expect(patch.dimensions).toEqual({});
    expect(patch.publicContent?.lore).toBe("LOCAL_EDIT");
    expect(patch.publicContent?.lore).not.toContain("PUBLIC_MARK");
    expect(
      patch.publicContent?.records.some(
        (record) => record.contract === DIMENSION_CONTRACT,
      ),
    ).toBe(false);
    expect(
      patch.publicContent?.records.some(
        (record) =>
          record.contract === "world.characters@1" && record.key === "npc-mira",
      ),
    ).toBe(true);
  });

  it("updates edited dimension values in publicContent while preserving unchanged dimensions on lore-only edits", async () => {
    await service.saveGeneratedWorld(generatedWorldWithPublicContent());

    const loreOnly = await service.updateWorld("gen-world", {
      lore: "REVISED_LORE",
    });
    expect(loreOnly.publicContent?.lore).toBe("REVISED_LORE");
    expect(
      loreOnly.publicContent?.records.find(
        (record) =>
          record.contract === DIMENSION_CONTRACT && record.key === "signal",
      )?.value,
    ).toMatchObject({ initialValue: 3 });

    const dimEdited = await service.updateWorld("gen-world", {
      metadata: {
        dimensions: {
          signal: {
            name: "Signal Strength",
            schema: { type: "integer", minimum: 0, maximum: 10 },
            initialValue: 8,
          },
          pressure: {
            name: "Pressure",
            schema: { type: "number" },
            initialValue: 1,
          },
        },
      },
    });

    const dimRecords = dimEdited.publicContent?.records.filter(
      (record) => record.contract === DIMENSION_CONTRACT,
    );
    expect(dimRecords).toHaveLength(2);
    expect(
      dimRecords?.find((record) => record.key === "signal")?.value,
    ).toMatchObject({ name: "Signal Strength", initialValue: 8 });
    expect(
      dimRecords?.find((record) => record.key === "pressure")?.value,
    ).toMatchObject({ name: "Pressure", initialValue: 1 });

    await service.prepareWorldForServer("gen-world");
    const [, patch] = api.updateWorld.mock.calls[0] as unknown as [
      string,
      { publicContent?: WorldPublicContent },
    ];
    expect(patch.publicContent?.lore).toBe("REVISED_LORE");
    expect(
      patch.publicContent?.records
        .filter((record) => record.contract === DIMENSION_CONTRACT)
        .map((record) => record.key),
    ).toEqual(["signal", "pressure"]);
  });
});
