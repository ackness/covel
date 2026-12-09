// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  aggregateSpecsIntoGroups,
  compactTabLabel,
  planPluginPanelProviders,
  pluginShortLabel,
  resolvePluginPanelTarget,
  resolveRailTabLabels,
} from "../plugin-panel-tabs.js";

describe("plugin-panel tab helpers", () => {
  it("keeps anonymous panel identities when another plugin is enabled or disabled", () => {
    const own = {
      pluginId: "probe",
      specs: [{ label: { en: "First" } }, { label: { en: "Second" } }],
    };
    const other = {
      pluginId: "other",
      specs: [{ label: "Other" }],
    };
    const before = aggregateSpecsIntoGroups([own], "en-US");
    const enabled = aggregateSpecsIntoGroups([other, own], "en-US");
    const disabled = aggregateSpecsIntoGroups([own], "en-US");
    const identities = (groups: typeof before) =>
      groups.flatMap((group) =>
        group.subPanels
          .filter((panel) => panel.pluginId === "probe")
          .map(({ id, label }) => ({ id, label })),
      );
    expect(identities(before)).toEqual([
      { id: "probe-0", label: "First" },
      { id: "probe-1", label: "Second" },
    ]);
    expect(identities(enabled)).toEqual(identities(before));
    expect(identities(disabled)).toEqual(identities(before));
  });

  it("reserves explicit IDs across the same plugin's entries before generating IDs", () => {
    const groups = aggregateSpecsIntoGroups(
      [
        {
          pluginId: "probe",
          specs: [{ label: "First" }, { id: "probe-1", label: "Explicit one" }],
        },
        { pluginId: "other", specs: [{ label: "Other" }] },
        {
          pluginId: "probe",
          specs: [
            { id: "probe-0", label: "Explicit zero" },
            { label: "Second" },
            { id: "named", label: "Named" },
          ],
        },
        { pluginId: "probe", specs: [{ label: "Third" }] },
      ],
      "en-US",
    );
    expect(
      Object.fromEntries(
        groups.flatMap((group) =>
          group.subPanels.map(({ label, id }) => [label, id]),
        ),
      ),
    ).toEqual({
      First: "probe-2",
      "Explicit one": "probe-1",
      Other: "other-0",
      "Explicit zero": "probe-0",
      Second: "probe-3",
      Named: "named",
      Third: "probe-4",
    });
  });

  it("groups shared panel specs and sorts by group order", () => {
    const warnings: string[] = [];
    const groups = aggregateSpecsIntoGroups(
      [
        {
          pluginId: "image-a",
          specs: [
            {
              id: "gallery",
              label: { "zh-CN": "画廊", en: "Gallery" },
              shortLabel: { "zh-CN": "画" },
              icon: "image",
              group: "image-studio",
              groupLabel: { "zh-CN": "图像工作台", en: "Image Studio" },
              groupOrder: 30,
              view: { component: "ImageGallery" },
            },
          ],
        },
        {
          pluginId: "image-b",
          specs: [
            {
              id: "jobs",
              label: { "zh-CN": "任务", en: "Jobs" },
              icon: "list",
              group: "image-studio",
              groupLabel: { en: "Conflicting Label" },
              groupOrder: 10,
              view: { component: "ImageJobs" },
            },
          ],
        },
        {
          pluginId: "codex",
          specs: [
            {
              id: "codex",
              label: "Codex",
              groupOrder: 5,
              view: { component: "Text" },
            },
          ],
        },
      ],
      "zh-CN",
      { warn: (message) => warnings.push(message) },
    );

    expect(groups.map((group) => group.id)).toEqual([
      "codex::codex",
      "image-studio",
    ]);
    expect(groups[1]?.label).toBe("图像工作台");
    expect(groups[1]?.shortLabel).toBe("画");
    expect(groups[1]?.subPanels.map((panel) => panel.pluginId)).toEqual([
      "image-a",
      "image-b",
    ]);
    expect(warnings).toHaveLength(1);
  });

  it("compacts English and Chinese tab labels", () => {
    expect(compactTabLabel("Image Studio")).toBe("IS");
    expect(compactTabLabel("NPC Graph Index")).toBe("NGI");
    expect(compactTabLabel("图像工作台")).toBe("图像");
    expect(compactTabLabel("Codex")).toBe("Code");
  });

  it("compacts multi-character shortLabels and deduplicates colliding sibling rail labels", () => {
    expect(
      resolveRailTabLabels([
        { label: "故事记忆", shortLabel: "故事记忆" },
        { label: "世界" },
        { label: "世界时间" },
        { label: "时间流" },
      ]),
    ).toEqual(["故事", "世界", "时间", "时间流"]);

    const english = resolveRailTabLabels([
      { label: "World State", shortLabel: "World State" },
      { label: "World Settings", shortLabel: "World Settings" },
    ]);
    expect(new Set(english).size).toBe(2);
  });

  it("plans provider groups and active sub-panels", () => {
    const group = aggregateSpecsIntoGroups(
      [
        {
          pluginId: "a",
          specs: [
            {
              id: "gallery",
              label: "Gallery",
              group: "image",
              view: { component: "ImageGallery" },
            },
            {
              id: "jobs",
              label: "Jobs",
              group: "image",
              view: { component: "ImageJobs" },
            },
          ],
        },
        {
          pluginId: "b",
          specs: [
            {
              id: "gallery",
              label: "Gallery",
              group: "image",
              view: { component: "ImageGallery" },
            },
          ],
        },
      ],
      "en-US",
    )[0]!;

    const plan = planPluginPanelProviders(group, 1);

    expect(plan.multiProvider).toBe(true);
    expect(plan.activeProviderId).toBe("a");
    expect(plan.providers.map((provider) => provider.pluginId)).toEqual([
      "a",
      "b",
    ]);
    expect(plan.activeProviderSubs.map((item) => item.sub.id)).toEqual([
      "gallery",
      "jobs",
    ]);
  });

  it("resolves provider labels from plugin manifests or falls back to the ID", () => {
    const plugins = [
      { id: "image-a", displayName: { "zh-CN": "图像甲", en: "Image A" } },
    ];
    expect(pluginShortLabel("image-a", plugins, "zh-CN")).toBe("图像甲");
    expect(pluginShortLabel("missing", plugins, "zh-CN")).toBe("missing");
  });

  it("targets the command owner's exact sub-panel inside a shared group", () => {
    const groups = aggregateSpecsIntoGroups(
      [
        {
          pluginId: "dice-a",
          specs: [
            {
              id: "history",
              label: "History A",
              group: "dice",
              view: { component: "Text" },
            },
          ],
        },
        {
          pluginId: "dice-b",
          specs: [
            {
              id: "history",
              label: "History B",
              group: "dice",
              view: { component: "Text" },
            },
            {
              id: "quick-roll",
              label: "Quick Roll",
              group: "dice",
              view: { component: "Button" },
            },
          ],
        },
      ],
      "en-US",
    );

    expect(resolvePluginPanelTarget(groups, "dice-b", "quick-roll")).toEqual({
      groupId: "dice",
      subPanelIndex: 2,
    });
    expect(resolvePluginPanelTarget(groups, "dice-b", "dice")).toEqual({
      groupId: "dice",
      subPanelIndex: 1,
    });
    expect(
      resolvePluginPanelTarget(groups, "missing", "history"),
    ).toBeUndefined();
  });
});
