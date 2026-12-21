import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveSessionPlugins,
  resolveWorldPluginSelection,
  type PluginSummary,
  type PluginPack,
  type WorldPluginPlan,
} from "@covel/shared";
import { usePluginSelection } from "../use-plugin-selection.js";
import * as api from "@/services/api.js";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("@/services/api.js", () => ({
  getWorldPluginPlan: vi.fn(),
}));

function plugin(
  id: string,
  overrides: Partial<PluginSummary> = {},
): PluginSummary {
  return {
    requires: [],
    optional: [],
    conflicts: [],
    extensions: [],
    eventTopics: [],
    id,
    displayName: id,
    description: "",
    kind: "plugin",
    source: "builtin",
    executionMode: "code" as const,
    hostState: "loaded",
    runtimeCount: 0,
    tags: [],
    provides: [],
    runtimes: [],
    tools: [],
    userSettings: [],
    languages: { text: ["en"], instructions: ["en"] },
    ...overrides,
  };
}

const CORE_PLUGIN = plugin("core", {
  kind: "core",
  provides: [{ contract: "story@1", default: true }],
});
const ALTERNATIVE_PLUGIN = plugin("alternative", {
  provides: ["story@1"],
  requires: ["dependency@1"],
});
const DEPENDENCY_PLUGIN = plugin("dependency", { provides: ["dependency@1"] });
const PLUGINS = [CORE_PLUGIN, ALTERNATIVE_PLUGIN, DEPENDENCY_PLUGIN];
const prepareWorldForServer = async () => {};

const PLAN: WorldPluginPlan = {
  worldId: "world-1",
  packs: [],
  selection: {
    requestedPluginIds: ["world-required"],
    requiredContracts: [],
  },
  defaultPluginIds: ["core", "world-required"],
  diagnostics: [],
};

function selectionPlan(defaultPluginIds: string[]): WorldPluginPlan {
  return {
    ...PLAN,
    selection: { ...PLAN.selection, requestedPluginIds: [] },
    defaultPluginIds,
  };
}

const PACKS: PluginPack[] = [
  {
    id: "full",
    label: "Full",
    requested: ["core", "extra"],
    recommended: [],
    tags: [],
    source: "builtin",
  },
  {
    id: "alternative",
    label: "Alternative",
    requested: ["alternative"],
    recommended: [],
    tags: [],
    source: "builtin",
  },
  {
    id: "small",
    label: "Small",
    requested: ["core"],
    recommended: ["extra"],
    tags: [],
    source: "builtin",
  },
];
const PACK_PLUGINS = [
  ...PLUGINS,
  plugin("extra"),
  plugin("manual"),
  plugin("preferred"),
  plugin("world"),
];

describe("usePluginSelection", () => {
  it("replaces pack requests in both directions and removes optional extras for a smaller pack", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan([]),
      packs: PACKS,
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PACK_PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));

    act(() => result.current.applyPack("full"));
    act(() => result.current.applyPack("alternative"));
    expect(result.current.requestedPluginIds).toEqual(["alternative"]);
    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["alternative", "dependency"]),
    );
    act(() => result.current.applyPack("full"));
    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["core", "extra"]),
    );
    act(() => result.current.applyPack("small"));
    expect(result.current.requestedPluginIds).toEqual(["core"]);
    expect(result.current.selectedPluginIdSet.has("extra")).toBe(false);
    expect(result.current.activePluginPack?.id).toBe("small");
  });

  it("separates the initial pack from world defaults and preserves explicitly excluded world requests", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan(["alternative", "world", "preferred"]),
      selection: {
        ...PLAN.selection,
        requestedPluginIds: ["world", "preferred"],
      },
      packs: PACKS,
      selectedPackId: "alternative",
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PACK_PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.togglePlugin("world"));
    act(() => result.current.applyPack("small"));
    expect(new Set(result.current.requestedPluginIds)).toEqual(
      new Set(["core", "preferred"]),
    );
    expect(result.current.selectedPluginIdSet.has("alternative")).toBe(false);
    expect(result.current.excludedPluginIds).toEqual(["world"]);
  });

  it("keeps an explicit exclusion when a later pack requests the plugin", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan([]),
      packs: PACKS,
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PACK_PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.applyPack("full"));
    act(() => result.current.togglePlugin("extra"));
    act(() => result.current.applyPack("small"));
    act(() => result.current.applyPack("full"));
    expect(result.current.selectedPluginIdSet.has("extra")).toBe(false);
    expect(result.current.excludedPluginIds).toContain("extra");
  });

  it("remembers pack ownership after manual edits and keeps a manually re-enabled pack member", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan([]),
      packs: PACKS,
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PACK_PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.applyPack("full"));
    act(() => result.current.togglePlugin("manual"));
    expect(result.current.activePluginPack).toBeNull();
    act(() => result.current.togglePlugin("extra"));
    act(() => result.current.togglePlugin("extra"));
    act(() => result.current.applyPack("alternative"));
    expect(new Set(result.current.requestedPluginIds)).toEqual(
      new Set(["manual", "extra", "alternative"]),
    );
    expect(result.current.requestedPluginIds).not.toContain("core");
    expect(result.current.selectedPluginIdSet.has("dependency")).toBe(true);
  });

  it("resets pack, manual and excluded sources with the next world's plan", async () => {
    vi.mocked(api.getWorldPluginPlan)
      .mockResolvedValueOnce({ ...selectionPlan([]), packs: PACKS })
      .mockResolvedValueOnce({
        ...selectionPlan(["alternative"]),
        worldId: "world-2",
        packs: PACKS,
        selectedPackId: "alternative",
      });
    const { result, rerender } = renderHook(
      ({ worldId }) =>
        usePluginSelection(worldId, PACK_PLUGINS, prepareWorldForServer),
      { initialProps: { worldId: PLAN.worldId } },
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.applyPack("full"));
    act(() => result.current.togglePlugin("manual"));
    act(() => result.current.togglePlugin("extra"));
    rerender({ worldId: "world-2" });
    await waitFor(() =>
      expect(result.current.pluginPlan?.worldId).toBe("world-2"),
    );
    expect(result.current.requestedPluginIds).toEqual(["alternative"]);
    expect(result.current.excludedPluginIds).toEqual([]);
    expect(result.current.activePluginPack?.id).toBe("alternative");
    act(() => result.current.applyPack("small"));
    expect(result.current.requestedPluginIds).toEqual(["core"]);
  });
  it.each(["installed", "loaded"] as const)(
    "keeps a community request pending without treating it as enabled (host: %s)",
    async (hostState) => {
      vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
        selectionPlan(["community"]),
      );
      const community = plugin("community", {
        source: "community",
        hostState,
        requires: ["dependency@1"],
      });
      const { result } = renderHook(() =>
        usePluginSelection(
          PLAN.worldId,
          [community, DEPENDENCY_PLUGIN],
          prepareWorldForServer,
        ),
      );
      await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
      expect(result.current.requestedPluginIds).toEqual(["community"]);
      expect(result.current.selectedPluginIdSet.has("community")).toBe(true);
      expect(result.current.enabledPluginIds).toEqual([]);
      expect(result.current.enabledPluginSummaries).toEqual([]);
      expect(result.current.pendingApproval).toEqual([
        expect.objectContaining({
          pluginId: "community",
          code: "approval-required",
        }),
      ]);
      const submitted = resolveSessionPlugins({
        requested: result.current.requestedPluginIds,
        excluded: result.current.excludedPluginIds,
        plugins: [community, DEPENDENCY_PLUGIN].map((item) => ({
          ...item,
          authorized: item.source === "builtin",
        })),
      });
      expect(result.current.enabledPluginIds).toEqual(submitted.active);

      act(() => result.current.togglePlugin("community"));
      expect(result.current.pendingApproval).toEqual([]);
      expect(result.current.requestedPluginIds).toEqual([]);
      expect(result.current.selectedPluginIdSet.has("community")).toBe(false);
      act(() => result.current.togglePlugin("community"));
      expect(result.current.pendingApproval).toHaveLength(1);
      expect(result.current.enabledPluginIds).toEqual([]);
    },
  );
  it("lists only requested community packages, including world requests outside the defaults", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan([]),
      selection: { ...PLAN.selection, requestedPluginIds: ["community"] },
    });
    const plugins = [
      CORE_PLUGIN,
      plugin("community", { source: "community" }),
      plugin("unrequested-core", { source: "community", kind: "core" }),
    ];
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, plugins, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.pendingApproval.map((item) => item.pluginId)).toEqual(
      ["community"],
    );
    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["core", "community"]),
    );
    expect(result.current.enabledPluginIds).toEqual(["core"]);
    expect(result.current.enabledPluginSummaries).toEqual([CORE_PLUGIN]);
    expect(result.current.requestedPluginIds).toEqual(["community"]);
  });
  beforeEach(() => {
    vi.mocked(api.getWorldPluginPlan).mockReset();
  });

  it("keeps a failed plugin plan explicit and retries it", async () => {
    vi.mocked(api.getWorldPluginPlan)
      .mockRejectedValueOnce(new Error("plan unavailable"))
      .mockResolvedValueOnce(PLAN);

    const prepareWorldForServer = vi.fn(async () => {});
    const { result } = renderHook(() =>
      usePluginSelection("world-1", [CORE_PLUGIN], prepareWorldForServer),
    );

    await waitFor(() => {
      expect(result.current.pluginPlanLoading).toBe(false);
      expect(result.current.pluginPlanError).toBe("plan unavailable");
    });
    expect(result.current.pluginPlan).toBeNull();

    act(() => result.current.retryPluginPlan());

    await waitFor(() => {
      expect(result.current.pluginPlan).toEqual(PLAN);
      expect(result.current.pluginPlanError).toBeNull();
      expect(result.current.pluginPlanLoading).toBe(false);
    });
    expect(api.getWorldPluginPlan).toHaveBeenCalledTimes(2);
    expect(api.getWorldPluginPlan).toHaveBeenCalledWith("world-1", {
      silentErrors: true,
    });
    expect(prepareWorldForServer).toHaveBeenCalledTimes(2);
  });

  it("does not restore a core plugin replaced by the resolved initial plan", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      selectionPlan(["alternative"]),
    );
    const readySelections: string[][] = [];
    const { result } = renderHook(() => {
      const selection = usePluginSelection(
        PLAN.worldId,
        PLUGINS,
        prepareWorldForServer,
      );
      if (!selection.pluginPlanLoading && selection.pluginPlan) {
        readySelections.push(selection.enabledPluginIds);
      }
      return selection;
    });

    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["alternative", "dependency"]),
    );
    expect(readySelections.length).toBeGreaterThan(0);
    expect(readySelections.every((ids) => !ids.includes("core"))).toBe(true);
    expect(result.current.lockedPluginIds.has("core")).toBe(false);
    expect(result.current.enabledPluginSummaries.map(({ id }) => id)).toEqual([
      "alternative",
      "dependency",
    ]);
  });

  it("includes required dependencies in the initial selected summaries", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      selectionPlan(["alternative"]),
    );
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PLUGINS, prepareWorldForServer),
    );

    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["alternative", "dependency"]),
    );
    expect(result.current.enabledPluginSummaries).toContain(DEPENDENCY_PLUGIN);
    expect(result.current.requestedPluginIds).toEqual(["alternative"]);
    act(() => result.current.togglePlugin("alternative"));
    expect(result.current.selectedPluginIdSet.has("dependency")).toBe(false);
    expect(result.current.excludedPluginIds).toEqual(["alternative"]);
  });

  it("turns several plugins off at once and keeps the rest", async () => {
    // The dimension chooser keeps one provider and turns the others off.
    const providers = [
      CORE_PLUGIN,
      plugin("dimensions-a", { provides: ["world.dimensions@1"] }),
      plugin("dimensions-b", { provides: ["world.dimensions@1"] }),
      plugin("dimensions-c", { provides: ["world.dimensions@1"] }),
    ];
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      selectionPlan(["core", "dimensions-a", "dimensions-b", "dimensions-c"]),
    );
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, providers, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));

    act(() => result.current.turnOffPlugins(["dimensions-a", "dimensions-c"]));
    expect(new Set(result.current.enabledPluginIds)).toEqual(
      new Set(["core", "dimensions-b"]),
    );
    expect(new Set(result.current.excludedPluginIds)).toEqual(
      new Set(["dimensions-a", "dimensions-c"]),
    );
    expect(result.current.activePluginPack).toBeNull();
  });

  it("replaces a core plugin and adds dependencies when enabling its alternative", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      selectionPlan(["core"]),
    );
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PLUGINS, prepareWorldForServer),
    );

    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.lockedPluginIds.has("core")).toBe(false);
    act(() => result.current.togglePlugin("alternative"));

    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["alternative", "dependency"]),
    );
    expect(result.current.lockedPluginIds.has("core")).toBe(false);
    expect(result.current.activePluginPack).toBeNull();
    // The screen tells the player what moved besides the switch.
    expect(result.current.toggleSideEffects).toEqual({
      pluginId: "alternative",
      enabled: true,
      turnedOn: ["dependency"],
      turnedOff: ["core"],
    });

    act(() => result.current.togglePlugin("alternative"));
    expect(result.current.selectedPluginIdSet.has("alternative")).toBe(false);
    expect(result.current.selectedPluginIdSet.has("core")).toBe(true);
    expect(result.current.lockedPluginIds.has("core")).toBe(false);
  });

  it("submits only the selected conflicting provider without promoting dependencies", async () => {
    const original = plugin("original", {
      provides: ["story@1"],
      conflicts: ["story@1"],
    });
    const replacement = plugin("replacement", {
      provides: ["story@1"],
      conflicts: ["story@1"],
      requires: ["dependency@1"],
    });
    const plugins = [original, replacement, DEPENDENCY_PLUGIN];
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      selectionPlan(["original"]),
    );
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, plugins, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));

    act(() => result.current.togglePlugin("replacement"));

    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["replacement", "dependency"]),
    );
    expect(result.current.requestedPluginIds).toEqual(["replacement"]);
    expect(result.current.excludedPluginIds).toContain("original");
    const submitted = resolveSessionPlugins({
      requested: result.current.requestedPluginIds,
      excluded: result.current.excludedPluginIds,
      plugins: plugins.map((entry) => ({ ...entry, authorized: true })),
    });
    expect(submitted.active).toEqual(result.current.enabledPluginIds);
    expect(submitted.rejected).toEqual([]);
  });

  it("explicitly replaces a core single-point provider and keeps it disabled", async () => {
    const extension = { point: "history.compact@2", id: "summary" };
    const original = plugin("original", {
      kind: "core",
      extensions: [extension],
    });
    const replacement = plugin("replacement", { extensions: [extension] });
    const plugins = [original, replacement];
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      selectionPlan(["original"]),
    );
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, plugins, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));

    act(() => result.current.togglePlugin("replacement"));

    expect(result.current.enabledPluginIds).toEqual(["replacement"]);
    expect(result.current.requestedPluginIds).toEqual(["replacement"]);
    expect(result.current.excludedPluginIds).toContain("original");
    act(() => result.current.togglePlugin("replacement"));
    expect(result.current.enabledPluginIds).toEqual([]);
    act(() => result.current.togglePlugin("original"));
    expect(result.current.enabledPluginIds).toEqual(["original"]);
    expect(result.current.excludedPluginIds).not.toContain("original");
  });

  it("does not silently remove an explicit request with a missing dependency", async () => {
    const broken = plugin("broken", { requires: ["missing@1"] });
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(selectionPlan([]));
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, [broken], prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.togglePlugin("broken"));
    expect(result.current.requestedPluginIds).toEqual(["broken"]);
    expect(result.current.excludedPluginIds).toEqual([]);
    const submitted = resolveSessionPlugins({
      requested: result.current.requestedPluginIds,
      plugins: [{ ...broken, authorized: true }],
    });
    expect(submitted.rejected).toContainEqual(
      expect.objectContaining({ pluginId: "broken", code: "missing-provider" }),
    );
  });

  it("lists the selected plugins that turning off their provider leaves off", async () => {
    const opening = plugin("opening", {
      kind: "core",
      provides: ["opening@1"],
    });
    const creator = plugin("creator", {
      kind: "core",
      requires: ["opening@1"],
    });
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      selectionPlan(["opening", "creator"]),
    );
    const { result } = renderHook(() =>
      usePluginSelection(
        PLAN.worldId,
        [opening, creator],
        prepareWorldForServer,
      ),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.dependentsOff).toEqual([]);
    act(() => result.current.togglePlugin("opening"));
    expect(result.current.dependentsOff).toEqual([
      expect.objectContaining({
        pluginId: "creator",
        code: "missing-provider",
        contract: "opening@1",
      }),
    ]);
    act(() => result.current.togglePlugin("opening"));
    expect(result.current.dependentsOff).toEqual([]);
  });

  it("reports missing world plugins for the policy and for the active pack only", async () => {
    const pack = {
      id: "tabletop",
      label: "Tabletop",
      requested: ["core"],
      recommended: [],
      tags: [],
      source: "world" as const,
    };
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan(["core"]),
      packs: [pack],
      diagnostics: [
        { code: "missing-plugin", path: "plugins", pluginId: "world-dice" },
        {
          code: "missing-plugin",
          path: "plugins",
          pluginId: "pack-map",
          packId: pack.id,
        },
        {
          code: "missing-plugin",
          path: "plugins",
          pluginId: "world-dice",
          packId: pack.id,
        },
        {
          code: "missing-plugin",
          path: "plugins",
          pluginId: "other-pack-only",
          packId: "other",
        },
      ],
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.missingPluginIds).toEqual(["world-dice"]);

    act(() => result.current.applyPack(pack.id));
    expect(result.current.missingPluginIds).toEqual(["world-dice", "pack-map"]);
  });

  it("adds the provider of a world-required contract and reports turning it off", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan(["core"]),
      selection: {
        ...PLAN.selection,
        requestedPluginIds: [],
        requiredContracts: ["dependency@1"],
      },
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.selectedPluginIdSet.has("dependency")).toBe(true);
    // The world's provider is a dependency, not something the player requested.
    expect(result.current.requestedPluginIds).toEqual(["core"]);
    expect(result.current.unmetRequirements).toEqual([]);

    act(() => result.current.togglePlugin("dependency"));
    expect(result.current.selectedPluginIdSet.has("dependency")).toBe(false);
    expect(result.current.unmetRequirements).toEqual([
      {
        contract: "dependency@1",
        code: "excluded",
        candidates: ["dependency"],
      },
    ]);
  });

  it("keeps an explicitly excluded core disabled after applying a pack", async () => {
    const pack = {
      id: "core-pack",
      label: "Core",
      requested: ["core"],
      recommended: [],
      tags: [],
      source: "world" as const,
    };
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan([]),
      packs: [pack],
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.togglePlugin("core"));
    act(() => result.current.applyPack(pack.id));
    expect(result.current.selectedPluginIdSet.has("core")).toBe(false);
    expect(result.current.excludedPluginIds).toEqual(["core"]);
  });

  it("turns off what a pack excludes and lifts only those exclusions for the next pack", async () => {
    const lean: PluginPack = {
      id: "lean",
      label: "Lean",
      requested: ["alternative"],
      recommended: [],
      excluded: ["core", "extra"],
      tags: [],
      source: "builtin",
    };
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan(["core"]),
      packs: [lean, ...PACKS],
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PACK_PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.togglePlugin("manual"));
    act(() => result.current.togglePlugin("manual"));
    expect(result.current.excludedPluginIds).toEqual(["manual"]);

    act(() => result.current.applyPack("lean"));
    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["alternative", "dependency"]),
    );
    expect(new Set(result.current.excludedPluginIds)).toEqual(
      new Set(["manual", "core", "extra"]),
    );

    act(() => result.current.applyPack("full"));
    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["core", "extra"]),
    );
    expect(result.current.excludedPluginIds).toEqual(["manual"]);
  });

  it("keeps a player's later exclusion when switching away from the pack that first excluded it", async () => {
    const lean: PluginPack = {
      id: "lean",
      label: "Lean",
      requested: [],
      recommended: [],
      excluded: ["core"],
      tags: [],
      source: "builtin",
    };
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan(["core"]),
      packs: [lean, ...PACKS],
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PACK_PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.applyPack("lean"));
    act(() => result.current.togglePlugin("core"));
    expect(result.current.selectedPluginIdSet.has("core")).toBe(true);
    act(() => result.current.togglePlugin("core"));
    act(() => result.current.applyPack("full"));
    expect(result.current.excludedPluginIds).toContain("core");
    expect(result.current.selectedPluginIdSet.has("core")).toBe(false);
  });

  it("starts with the exclusions of the world's initial pack", async () => {
    const lean: PluginPack = {
      id: "lean",
      label: "Lean",
      requested: ["alternative"],
      recommended: [],
      excluded: ["core"],
      tags: [],
      source: "world",
    };
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan(["alternative"]),
      packs: [lean],
      selectedPackId: "lean",
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.excludedPluginIds).toEqual(["core"]);
    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["alternative", "dependency"]),
    );
  });

  it.each(["core", "plugin"] as const)(
    "keeps only narrative and declared dependencies, dropping an unneeded %s dimension provider",
    async (kind) => {
      const story = [
        { outputKind: "story" },
      ] as unknown as PluginSummary["runtimes"];
      const plugins = [
        plugin("teller", {
          kind: "core",
          runtimes: story,
          requires: ["story-support@1"],
        }),
        plugin("supporter", { provides: ["story-support@1"] }),
        plugin("helper", { kind: "core" }),
        plugin("keeper", { kind: "core", provides: ["need@1"] }),
        plugin("dims", { kind, provides: ["world.dimensions@1"] }),
        plugin("world-pick"),
        plugin("extra"),
      ];
      vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
        ...PLAN,
        selection: {
          ...PLAN.selection,
          requestedPluginIds: ["world-pick"],
          requiredContracts: ["need@1"],
        },
        defaultPluginIds: ["world-pick", "extra", "dims"],
        packs: [
          {
            id: "full",
            label: "Full",
            requested: ["extra"],
            recommended: [],
            tags: [],
            source: "builtin",
          },
        ],
        selectedPackId: "full",
      });
      const { result } = renderHook(() =>
        usePluginSelection(PLAN.worldId, plugins, prepareWorldForServer),
      );
      await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
      expect(result.current.selectedPluginIdSet).toEqual(
        new Set([
          "teller",
          "supporter",
          "helper",
          "keeper",
          "dims",
          "world-pick",
          "extra",
        ]),
      );

      act(() => result.current.resetToMinimal());

      expect(result.current.selectedPluginIdSet).toEqual(
        new Set(["teller", "supporter", "keeper"]),
      );
      expect(new Set(result.current.excludedPluginIds)).toEqual(
        new Set(["helper", "world-pick", "extra", "dims"]),
      );
      expect(result.current.activePluginPack).toBeNull();
      expect(result.current.unmetRequirements).toEqual([]);
    },
  );

  it.each(["story", "world"])(
    "retains a dimension provider explicitly required by the %s in the minimal set",
    async (requirer) => {
      const contract = "world.dimensions@1";
      const plugins = [
        plugin("teller", {
          kind: "core",
          runtimes: [
            { outputKind: "story" },
          ] as unknown as PluginSummary["runtimes"],
          requires: requirer === "story" ? [contract] : [],
        }),
        plugin("dims", { kind: "core", provides: [contract] }),
        plugin("extra", { kind: "core" }),
      ];
      vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
        ...selectionPlan([]),
        selection: {
          ...selectionPlan([]).selection,
          requiredContracts: requirer === "world" ? [contract] : [],
        },
      });
      const { result } = renderHook(() =>
        usePluginSelection(PLAN.worldId, plugins, prepareWorldForServer),
      );
      await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));

      act(() => result.current.resetToMinimal());

      expect(result.current.selectedPluginIdSet).toEqual(
        new Set(["teller", "dims"]),
      );
      expect(result.current.excludedPluginIds).toEqual(["extra"]);
      expect(result.current.unmetRequirements).toEqual([]);
    },
  );

  it("applies a replacement pack even when it excludes the currently locked core", async () => {
    const pack = {
      id: "alternative-pack",
      label: "Alternative pack",
      requested: ["alternative"],
      recommended: [],
      tags: [],
      source: "world" as const,
    };
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan(["core"]),
      packs: [pack],
    });
    const { result } = renderHook(() =>
      usePluginSelection(PLAN.worldId, PLUGINS, prepareWorldForServer),
    );

    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.lockedPluginIds.has("core")).toBe(false);
    act(() => result.current.applyPack(pack.id));

    expect(result.current.selectedPluginIdSet).toEqual(
      new Set(["alternative", "dependency"]),
    );
    expect(result.current.activePluginPack).toEqual(pack);
    expect(result.current.lockedPluginIds.has("core")).toBe(false);
  });
});

it("admits a selected declarative community package without selecting unrelated content", async () => {
  vi.mocked(api.getWorldPluginPlan).mockResolvedValue(selectionPlan(["notes"]));
  const notes = plugin("notes", {
    source: "community",
    executionMode: "declarative",
  });
  const other = plugin("other", {
    source: "community",
    executionMode: "declarative",
  });
  const { result } = renderHook(() =>
    usePluginSelection(PLAN.worldId, [notes, other], prepareWorldForServer),
  );
  await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
  expect(result.current.enabledPluginIds).toEqual(["notes"]);
  expect(result.current.pendingApproval).toEqual([]);
  expect(result.current.selectedPluginIdSet.has("other")).toBe(false);
});

describe("reference-derived preparation intent", () => {
  function derived(worldId: string, references: string[]): WorldPluginPlan {
    const resolved = resolveWorldPluginSelection(references, PACKS);
    return {
      worldId,
      ...resolved,
      defaultPluginIds: [
        ...new Set(resolved.requests.map((ref) => ref.pluginId)),
      ],
    };
  }
  it("retains an independent request that overlaps the initial pack after switching packs", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      derived("overlap", ["pack:full", "plugin:extra"]),
    );
    const { result } = renderHook(() =>
      usePluginSelection("overlap", PACK_PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.applyPack("small"));
    expect(result.current.requestedPluginIds).toContain("extra");
    act(() => result.current.togglePlugin("extra"));
    act(() => result.current.applyPack("full"));
    expect(result.current.requestedPluginIds).not.toContain("extra");
    expect(result.current.excludedPluginIds).toContain("extra");
    const confirmed = resolveSessionPlugins({
      requested: result.current.requestedPluginIds,
      excluded: result.current.excludedPluginIds,
      plugins: PACK_PLUGINS.map((plugin) => ({ ...plugin, authorized: true })),
    });
    expect(confirmed.active).toEqual(result.current.enabledPluginIds);
  });
  it("never submits an unavailable world request from an older catalogue", async () => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(
      derived("missing", ["plugin:absent", "plugin:core"]),
    );
    const { result } = renderHook(() =>
      usePluginSelection("missing", PACK_PLUGINS, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.requestedPluginIds).toEqual(["core"]);
  });
  it("ignores the old world's response when two plan promises finish out of order", async () => {
    let first!: (plan: WorldPluginPlan) => void;
    let second!: (plan: WorldPluginPlan) => void;
    vi.mocked(api.getWorldPluginPlan)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          first = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          second = resolve;
        }),
      );
    const { result, rerender } = renderHook(
      ({ worldId }) =>
        usePluginSelection(worldId, PACK_PLUGINS, prepareWorldForServer),
      { initialProps: { worldId: "first" } },
    );
    await waitFor(() =>
      expect(api.getWorldPluginPlan).toHaveBeenCalledWith(
        "first",
        expect.anything(),
      ),
    );
    rerender({ worldId: "second" });
    await waitFor(() =>
      expect(api.getWorldPluginPlan).toHaveBeenCalledWith(
        "second",
        expect.anything(),
      ),
    );
    await act(async () => second(derived("second", ["pack:small"])));
    expect(result.current.pluginPlan?.worldId).toBe("second");
    await act(async () => first(derived("first", ["pack:full"])));
    expect(result.current.pluginPlan?.worldId).toBe("second");
    expect(result.current.requestedPluginIds).toEqual(["core"]);
  });
  it("refreshes labels and plugin summaries without erasing an unsaved manual exclusion", async () => {
    const initial = derived("refresh", ["pack:full"]);
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(initial);
    const { result, rerender } = renderHook(
      ({ plugins, prepare }) => usePluginSelection("refresh", plugins, prepare),
      {
        initialProps: { plugins: PACK_PLUGINS, prepare: prepareWorldForServer },
      },
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    act(() => result.current.togglePlugin("extra"));
    const refreshed = {
      ...initial,
      packs: initial.packs.map((pack) => ({ ...pack, label: "Fresh label" })),
    };
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue(refreshed);
    rerender({
      plugins: PACK_PLUGINS.map((plugin) => ({
        ...plugin,
        displayName: "Fresh name",
      })),
      prepare: async () => {},
    });
    await waitFor(() =>
      expect(result.current.pluginPlan?.packs[0]?.label).toBe("Fresh label"),
    );
    expect(result.current.excludedPluginIds).toContain("extra");
    expect(result.current.requestedPluginIds).not.toContain("extra");
    expect(result.current.enabledPluginSummaries[0]?.displayName).toBe(
      "Fresh name",
    );
  });
});

describe("data receiver preparation", () => {
  const receiver = plugin("receiver", { acceptsWorldData: ["notes@1"] });
  beforeEach(() => {
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      ...selectionPlan([]),
      selection: {
        requestedPluginIds: [],
        requiredContracts: [],
        requiredDataContracts: ["notes@1"],
      },
    });
  });
  it("selects a sole receiver immediately and retains a manual exclusion across refresh", async () => {
    const { result, rerender } = renderHook(
      ({ plugins }) =>
        usePluginSelection(PLAN.worldId, plugins, prepareWorldForServer),
      { initialProps: { plugins: [receiver] } },
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.enabledPluginIds).toEqual(["receiver"]);
    expect(result.current.requestedPluginIds).toEqual([]);
    act(() => result.current.togglePlugin("receiver"));
    expect(result.current.enabledPluginIds).toEqual([]);
    act(() => result.current.retryPluginPlan());
    rerender({ plugins: [{ ...receiver, displayName: "Refreshed receiver" }] });
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.excludedPluginIds).toEqual(["receiver"]);
    expect(result.current.enabledPluginIds).toEqual([]);
  });
  it("waits for an explicit choice among receivers and preserves intentional fanout", async () => {
    const { result } = renderHook(() =>
      usePluginSelection(
        PLAN.worldId,
        [receiver, { ...receiver, id: "other" }],
        prepareWorldForServer,
      ),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.enabledPluginIds).toEqual([]);
    act(() => result.current.togglePlugin("receiver"));
    expect(result.current.enabledPluginIds).toEqual(["receiver"]);
    act(() => result.current.togglePlugin("other"));
    expect(new Set(result.current.enabledPluginIds)).toEqual(
      new Set(["receiver", "other"]),
    );
  });
  it("offers consent for a unique code receiver without counting it as enabled", async () => {
    const { result } = renderHook(() =>
      usePluginSelection(
        PLAN.worldId,
        [{ ...receiver, source: "community" }],
        prepareWorldForServer,
      ),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.enabledPluginIds).toEqual([]);
    expect(result.current.pendingApproval).toEqual([
      expect.objectContaining({
        pluginId: "receiver",
        code: "approval-required",
      }),
    ]);
    expect(result.current.selectedPluginIdSet.has("receiver")).toBe(true);
    expect(result.current.requestedPluginIds).toEqual([]);
    act(() => result.current.togglePlugin("receiver"));
    expect(result.current.pendingApproval).toEqual([]);
    expect(result.current.excludedPluginIds).toEqual(["receiver"]);
    act(() => result.current.togglePlugin("receiver"));
    expect(result.current.pendingApproval).toHaveLength(1);
    expect(result.current.requestedPluginIds).toEqual(["receiver"]);
    expect(result.current.enabledPluginIds).toEqual([]);
  });
});

describe("explicit-only pack preview and submission alignment", () => {
  it("drops world-recommended plugins when switching to an explicit-only pack and preserves subsequent manual additions", async () => {
    const narrator = plugin("narrator", {
      kind: "core",
      provides: [{ contract: "narrative-engine@2", default: true }],
    });
    const worldInit = plugin("world-init", {
      kind: "core",
      provides: ["world.dimensions@1"],
    });
    const diceCheck = plugin("dice-check");
    const worldIr = plugin("world-ir");
    const inventory = plugin("inventory");
    const allPlugins = [narrator, worldInit, diceCheck, worldIr, inventory];
    const packs: PluginPack[] = [
      {
        id: "traditional-story",
        label: "Classic Story",
        requested: ["narrator", "world-init"],
        recommended: [],
        tags: [],
        source: "builtin",
      },
      {
        id: "narrative-only",
        label: "Story Only",
        selectionPolicy: "explicit-only",
        requested: ["narrator"],
        excluded: ["world-init"],
        recommended: [],
        tags: [],
        source: "builtin",
      },
    ];
    vi.mocked(api.getWorldPluginPlan).mockResolvedValue({
      worldId: "world-recommended",
      packs,
      selectedPackId: "traditional-story",
      selection: {
        requestedPluginIds: ["dice-check", "world-ir"],
        requiredContracts: ["world.dimensions@1"],
      },
      defaultPluginIds: ["narrator", "world-init", "dice-check", "world-ir"],
      diagnostics: [],
    });

    const { result } = renderHook(() =>
      usePluginSelection("world-recommended", allPlugins, prepareWorldForServer),
    );
    await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
    expect(result.current.enabledPluginIds).toEqual(
      expect.arrayContaining(["narrator", "world-init", "dice-check", "world-ir"]),
    );

    // Switching to narrative-only drops world-recommended plugins from BOTH preview and submission.
    act(() => result.current.applyPack("narrative-only"));
    expect(result.current.activePluginPack?.id).toBe("narrative-only");
    expect(result.current.enabledPluginIds).toEqual(["narrator"]);
    expect([...result.current.selectedPluginIdSet]).toEqual(["narrator"]);
    expect(result.current.requestedPluginIds).toEqual(["narrator"]);

    // Explicitly adding a plugin AFTER selecting narrative-only preserves ONLY the explicit addition.
    act(() => result.current.togglePlugin("inventory"));
    expect(new Set(result.current.enabledPluginIds)).toEqual(
      new Set(["narrator", "inventory"]),
    );
    expect(new Set(result.current.requestedPluginIds)).toEqual(
      new Set(["narrator", "inventory"]),
    );
    expect(result.current.enabledPluginIds).not.toContain("dice-check");
    expect(result.current.enabledPluginIds).not.toContain("world-ir");
    expect(result.current.enabledPluginIds).not.toContain("world-init");

    // Explicitly re-adding a world-recommended plugin under explicit-only works too.
    act(() => result.current.togglePlugin("dice-check"));
    expect(new Set(result.current.enabledPluginIds)).toEqual(
      new Set(["narrator", "inventory", "dice-check"]),
    );
    expect(new Set(result.current.requestedPluginIds)).toEqual(
      new Set(["narrator", "inventory", "dice-check"]),
    );
    expect(result.current.enabledPluginIds).not.toContain("world-ir");

    // Switching back to a standard pack restores world-recommended plugins.
    act(() => result.current.applyPack("traditional-story"));
    expect(result.current.enabledPluginIds).toEqual(
      expect.arrayContaining([
        "narrator",
        "world-init",
        "dice-check",
        "world-ir",
        "inventory",
      ]),
    );
  });
});
