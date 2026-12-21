import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  resolveWorldPluginSelection,
  type PluginPack,
  PluginSummary,
  WorldPluginPlan,
} from "@covel/shared";
import { providesStoryContract } from "@covel/shared/contracts";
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

// The bundled catalogue itself: synthetic plugins cannot show that a world's
// independent requests and its default pack leave one narrative engine after a pack switch.
const ROOT = path.resolve(import.meta.dirname, "../../../../../../..");
const bundled = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name);
const readYaml = (...segments: string[]): Record<string, unknown> =>
  parse(readFileSync(path.join(ROOT, ...segments), "utf8"));
const list = <T = string>(value: unknown): T[] =>
  Array.isArray(value) ? (value as T[]) : [];

const frontmatter = (...segments: string[]) =>
  parse(
    readFileSync(path.join(ROOT, ...segments), "utf8").split(/^---$/m)[1]!,
  ) ?? {};
const contractOf = (entry: unknown) =>
  typeof entry === "string" ? entry : (entry as { contract: string }).contract;

const PLUGINS = bundled("plugins").map((id) => {
  const manifest = frontmatter("plugins", id, "PLUGIN.md");
  // As the loader works them out: a package provides what it writes, then
  // each runtime's output contract, which an automatically scheduled story
  // runtime has without writing it.
  const runtimeDir = path.join(ROOT, "plugins", id, "runtimes");
  const runtimes = [
    manifest.runtime,
    ...(manifest.runtime || !existsSync(runtimeDir)
      ? []
      : readdirSync(runtimeDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) =>
            frontmatter("plugins", id, "runtimes", entry.name, "RUNTIME.md"),
          )),
  ].filter(Boolean);
  const provides: unknown[] = list(manifest.provides);
  for (const runtime of runtimes) {
    const contract =
      runtime.io?.output?.contract ??
      (providesStoryContract({
        visibility: runtime.io?.visibility,
        triggerType: runtime.schedule?.trigger?.type,
        subagentOnly: runtime.schedule?.subagentOnly,
      })
        ? "narrative-engine@2"
        : undefined);
    if (contract && !provides.map(contractOf).includes(contract))
      provides.push(contract);
  }
  return {
    id,
    displayName: id,
    description: "",
    kind: manifest.kind ?? "plugin",
    source: "builtin",
    executionMode: "code" as const,
    hostState: "loaded",
    runtimeCount: 0,
    tags: list(manifest.tags),
    provides,
    requires: list(manifest.requires),
    optional: [],
    conflicts: list(manifest.conflicts),
    extensions: list(manifest.contributes?.extensions),
    eventTopics: list<{ topic: string }>(manifest.contributes?.events).map(
      (event) => event.topic,
    ),
    runtimes: [],
    tools: [],
    userSettings: [],
    languages: { text: ["en"], instructions: ["en"] },
  } as PluginSummary;
});
const BUILTIN_PACKS = list<PluginPack>(readYaml("packs", "builtin.yaml"));

/** The plan `GET /api/worlds/:id/plugin-plan` returns for a bundled world. */
function bundledPlan(worldId: string): WorldPluginPlan {
  const resolved = resolveWorldPluginSelection(
    readYaml("worlds", worldId, "world.yaml").plugins,
    BUILTIN_PACKS,
  );
  return {
    worldId,
    ...resolved,
    defaultPluginIds: [
      ...new Set(resolved.requests.map((ref) => ref.pluginId)),
    ],
  };
}

const prepareWorldForServer = async () => {};
const CASES = bundled("worlds").flatMap((worldId) => {
  const plan = bundledPlan(worldId);
  return plan.packs
    .filter((pack) => pack.id !== plan.selectedPackId)
    .map((pack) => ({ worldId, plan, pack }));
});

describe("usePluginSelection with the bundled worlds and packs", () => {
  it.each(CASES)(
    "$worldId activates every request of $pack.id after its default pack",
    async ({ worldId, plan, pack }) => {
      vi.mocked(api.getWorldPluginPlan).mockResolvedValue(plan);
      const { result } = renderHook(() =>
        usePluginSelection(worldId, PLUGINS, prepareWorldForServer),
      );
      await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));
      expect(result.current.activePluginPack?.id).toBe(plan.selectedPackId);

      act(() => result.current.applyPack(pack.id));

      expect(result.current.activePluginPack?.id).toBe(pack.id);
      expect(
        pack.requested.filter((id) => !result.current.selectedPlugins.has(id)),
      ).toEqual([]);
      expect(
        (pack.excluded ?? []).filter((id) =>
          result.current.selectedPlugins.has(id),
        ),
      ).toEqual([]);
    },
  );

  it.each(
    bundled("worlds").flatMap((worldId) => {
      const plan = bundledPlan(worldId);
      return plan.packs.map((pack) => ({ worldId, plan, pack }));
    }),
  )(
    "$worldId gives $pack.id the same plugins after the minimal set as on a fresh screen",
    async ({ worldId, plan, pack }) => {
      vi.mocked(api.getWorldPluginPlan).mockResolvedValue(plan);
      const fresh = renderHook(() =>
        usePluginSelection(worldId, PLUGINS, prepareWorldForServer),
      );
      await waitFor(() =>
        expect(fresh.result.current.pluginPlanLoading).toBe(false),
      );
      act(() => fresh.result.current.applyPack(pack.id));

      const reset = renderHook(() =>
        usePluginSelection(worldId, PLUGINS, prepareWorldForServer),
      );
      await waitFor(() =>
        expect(reset.result.current.pluginPlanLoading).toBe(false),
      );
      act(() => reset.result.current.resetToMinimal());
      act(() => reset.result.current.applyPack(pack.id));

      expect(reset.result.current.activePluginPack?.id).toBe(pack.id);
      expect([...reset.result.current.enabledPluginIds].sort()).toEqual(
        [...fresh.result.current.enabledPluginIds].sort(),
      );
    },
  );

  it.each(bundled("worlds"))(
    "$0 switching to narrative-only keeps only narrator in preview and submission",
    async (worldId) => {
      const plan = bundledPlan(worldId);
      vi.mocked(api.getWorldPluginPlan).mockResolvedValue(plan);
      const { result } = renderHook(() =>
        usePluginSelection(worldId, PLUGINS, prepareWorldForServer),
      );
      await waitFor(() => expect(result.current.pluginPlanLoading).toBe(false));

      act(() => result.current.applyPack("narrative-only"));

      expect(result.current.activePluginPack?.id).toBe("narrative-only");
      expect(result.current.enabledPluginIds).toEqual(["narrator"]);
      expect([...result.current.selectedPluginIdSet]).toEqual(["narrator"]);
      expect(result.current.requestedPluginIds).toEqual(["narrator"]);
    },
  );
});
