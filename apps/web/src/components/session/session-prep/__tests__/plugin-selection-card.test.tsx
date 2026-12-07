import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginSummary } from "@covel/shared";
import i18n from "@/i18n/index.js";
import * as api from "@/services/api.js";
import { filterPlugins, groupPlugins } from "@/lib/session-plugin-selection.js";
import { PluginSelectionCard } from "../plugin-selection-card.js";
import { WorldInfoCard } from "../world-info-card.js";

vi.mock("@/services/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/api.js")>()),
  getWorldGallery: vi.fn(async () => ({
    items: [
      {
        id: "portraits/su-yao.webp",
        source: "portraits",
        url: "/api/worlds/mistport/gallery/portraits/su-yao.webp",
        width: 1024,
        height: 1536,
        kind: "portrait" as const,
        name: "苏窈",
      },
    ],
  })),
}));

function makePlugin(id: string, name: string, tag: string): PluginSummary {
  return {
    id,
    displayName: name,
    description: `${name} description`,
    kind: "plugin",
    source: "builtin",
    executionMode: "code",
    hostState: "loaded",
    runtimeCount: 1,
    requires: [],
    optional: [],
    conflicts: [],
    extensions: [],
    eventTopics: [],
    provides: [],
    tags: [tag],
    tools: [],
    runtimes: [
      {
        id: `${id}/run`,
        stage: "narrative",
        runtimeType: "agent",
        execution: "sync",
        trigger: { type: "auto" },
        turnCompletion: { mode: "await" },
        outputKind: "system",
      },
    ],
    languages: { text: ["en", "zh"], instructions: ["en"] },
    userSettings: [],
  };
}

const PLUGINS = [
  makePlugin("dice-check", "Dice Check", "tabletop"),
  makePlugin("core-quest", "Quest Log", "story"),
];

function PluginCardHarness({ onClear }: { readonly onClear?: () => void }) {
  const [expanded, setExpanded] = useState(true);
  const [search, setSearch] = useState("");
  const [tags, setTags] = useState<Set<string>>(() => new Set());
  const visible = filterPlugins(PLUGINS, search, tags);
  const groups = groupPlugins(visible, (tag) => tag ?? "Other");

  return (
    <PluginSelectionCard
      pluginPlan={null}
      pluginPlanLoading={false}
      plugins={PLUGINS}
      enabledPluginIds={["dice-check"]}
      selectedPluginIdSet={new Set(["dice-check"])}
      enabledPluginSummaries={[PLUGINS[0]!]}
      expanded={expanded}
      onToggleExpanded={() => setExpanded((v) => !v)}
      pluginPacks={[]}
      activePluginPack={null}
      activePluginTags={tags}
      availablePluginTags={["tabletop", "story"]}
      pluginSearch={search}
      onPluginSearchChange={setSearch}
      onTogglePluginTag={(tag) =>
        setTags((prev) => {
          const next = new Set(prev);
          if (next.has(tag)) next.delete(tag);
          else next.add(tag);
          return next;
        })
      }
      onClearPluginFilters={() => {
        setSearch("");
        setTags(new Set());
        onClear?.();
      }}
      onApplyPack={vi.fn()}
      onResetToMinimal={vi.fn()}
      pluginGroups={groups}
      corePluginIds={new Set()}
      lockedPluginIds={new Set()}
      bindingState={{
        entries: [],
        bindings: {},
        allBound: true,
        setBinding: vi.fn(),
        autoAssign: vi.fn(),
        compatibleSlots: () => [],
      }}
      resolvedSlots={[]}
      isMissingDeclaredSlot={() => false}
      onTogglePlugin={vi.fn()}
      onOpenPluginSettings={vi.fn()}
      worldDataPreflight={null}
      worldDataPreflightStatus="success"
      worldDataPreflightError={null}
      onRetryWorldDataPreflight={vi.fn()}
      worldStateActions={<div data-testid="embedded-world-state" />}
      flowData={null}
      selectedFlowSteps={[]}
    />
  );
}

describe("PluginSelectionCard search, empty state and world state slot", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en-US");
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("keeps search visible outside advanced details, auto-expands on input, and offers one-click reset", () => {
    render(<PluginCardHarness />);
    const details = screen.getByTestId(
      "advanced-plugin-settings",
    ) as HTMLDetailsElement;
    expect(details.open).toBe(false);

    // Search is immediately reachable without clicking Advanced first.
    const searchInput = screen.getByRole("searchbox", {
      name: "Search plugins, tags, capabilities",
    });
    expect(details.contains(searchInput)).toBe(false);

    fireEvent.change(searchInput, { target: { value: "no-such-plugin" } });
    expect(details.open).toBe(true);
    expect(screen.getByText("Showing 0 of 2 plugins")).toBeTruthy();
    expect(screen.getByText("No matching plugins")).toBeTruthy();

    const clearButtons = screen.getAllByRole("button", {
      name: "Clear search & tags",
    });
    fireEvent.click(clearButtons[clearButtons.length - 1]!);
    expect((searchInput as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Dice Check")).toBeTruthy();
    expect(screen.getByText("Quest Log")).toBeTruthy();

    // World state actions sit inside the plugin card under World Data.
    expect(screen.getByTestId("embedded-world-state")).toBeTruthy();
  });
});

describe("WorldInfoCard", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("shows spoiler-free pitch and gallery without duplicating the hero summary", async () => {
    const world: api.WorldSummary = {
      id: "mistport",
      name: "雾港：雾静之时",
      description: "顶部横幅已经展示过的简介文本",
      tags: ["dark-fantasy", "mystery"],
      createdAt: "2026-01-01T00:00:00.000Z",
      metadata: {
        cover: "media/gallery/world-cover.webp",
        pluginPitch: {
          label: "雾海暗黑探案",
          description: "追查齐老失踪案，在返潮前固定线索。",
          reason: "四条调查任务串起证词与案情板。",
        },
      },
    };

    const { rerender } = render(
      <WorldInfoCard
        world={world}
        playLocale="zh-CN"
        expanded={false}
        onToggle={vi.fn()}
      />,
    );
    expect(screen.queryByText("顶部横幅已经展示过的简介文本")).toBeNull();
    expect(screen.getByText("雾海暗黑探案")).toBeTruthy();
    expect(screen.getByText(/追查齐老失踪案/)).toBeTruthy();

    rerender(
      <WorldInfoCard
        world={world}
        playLocale="zh-CN"
        expanded
        onToggle={vi.fn()}
      />,
    );
    await act(async () => {});
    expect(screen.queryByText("顶部横幅已经展示过的简介文本")).toBeNull();
    expect(screen.getByText("四条调查任务串起证词与案情板。")).toBeTruthy();
    expect(
      screen.getByRole("group", { name: i18n.t("world.gallery") }),
    ).toBeTruthy();
    expect(screen.getByText("dark-fantasy")).toBeTruthy();
  });
});
