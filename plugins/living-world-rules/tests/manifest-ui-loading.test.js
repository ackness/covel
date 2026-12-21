import path from "node:path";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  discoverPlugins,
  loadPluginDefinition,
  loadPluginUiSpecs,
  loadPluginManifest,
  parsePluginMd,
} from "@covel/plugin-loader";

const pluginDir = path.resolve(import.meta.dirname, "..");
const pluginsDir = path.dirname(pluginDir);
const pluginMdPath = path.join(pluginDir, "PLUGIN.md");

describe("living-world-rules manifest and UI loading", () => {
  it("parses as a package of readonly lorebook data and a panel, with no runtime", () => {
    const parsed = parsePluginMd(
      readFileSync(pluginMdPath, "utf-8"),
      pluginMdPath,
    );

    expect(parsed.manifest).toMatchObject({
      name: "living-world-rules",
      pluginId: "living-world-rules",
      ui: {
        right: ["./ui/living-world-rules-panel.json"],
      },
      dataSchemas: {
        rules: {
          namespace: "rules",
          schema: "./schemas/rules.schema.json",
          visibility: "public",
          readMode: "readonly",
          lorebook: true,
          acceptsWorldData: true,
        },
      },
    });
    expect(parsed.inlineRuntime).toBeUndefined();
    expect(parsed.plugin.provides).toEqual(
      expect.arrayContaining(["living-world-rules@1", "world-info@1"]),
    );
  });

  it("loads the rules right panel through plugin-loader", async () => {
    const discoveries = await discoverPlugins(pluginsDir);
    const discovery = discoveries.find(
      (candidate) => candidate.id === "living-world-rules",
    );
    expect(discovery).toBeDefined();

    expect(await loadPluginManifest(discovery)).toHaveLength(0);

    const ui = await loadPluginUiSpecs(
      discovery.rootPath,
      discovery.id,
      (await loadPluginDefinition(discovery)).packageManifest.manifest.ui,
    );
    expect(ui.diagnostics).toEqual([]);
    expect(ui.slots.right).toHaveLength(1);
    expect(ui.slots.right[0].view.children[1].props.itemTemplate).toMatchObject(
      {
        component: "EntryCard",
        props: {
          title: { $item: "value/title" },
          category: { $item: "value/kind" },
        },
      },
    );
    // Read-only display panel (no editing): relies on emptyState rather than
    // alwaysRender, so a world without declared rules shows the empty hint.
    expect(ui.slots.right?.[0]).toMatchObject({
      id: "living-world-rules",
      dataSource: { namespace: "rules" },
    });
    expect(ui.slots.right?.[0]?.emptyState).toBeDefined();
  });
});
