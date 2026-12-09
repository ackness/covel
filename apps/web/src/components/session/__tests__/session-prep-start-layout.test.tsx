import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import * as api from "@/services/api.js";
import {
  invalidateAllWorldRecords,
  primeWorldRecord,
} from "@/services/world-records.js";
import { SessionPrepScreen } from "../session-prep-screen.js";
import { CollapsibleCardHeader } from "../session-prep/collapsible-card-header.js";
import { StartPanel } from "../session-prep/start-panel.js";
import { worldPluginPlanFixture } from "./session-prep-fixtures.js";

const prep = vi.hoisted(() => ({
  slots: [] as unknown[],
  hasUnassignedTextModel: false,
}));

vi.mock("@/services/api.js", () => ({
  getWorldOverlay: vi.fn(),
  setWorldOverlay: vi.fn(),
  removeWorldOverlay: vi.fn(),
  fetchPluginFlows: vi.fn(async () => ({ steps: [] })),
}));
vi.mock("@/services/data-service.js", () => ({
  getDataService: () => ({
    listSessions: async () => [],
    getWorld: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-slot-config.js", () => ({
  useSlotConfig: () => ({
    resolvedSlots: prep.slots,
    hasUnassignedTextModel: prep.hasUnassignedTextModel,
    refresh: vi.fn(),
  }),
  formatSlotLabel: (slot: { slotId: string }) => `label:${slot.slotId}`,
}));
vi.mock("../session-prep/use-plugin-selection.js", () => ({
  usePluginSelection: (worldId: string) => ({
    enabledPluginIds: ["fixture-plugin"],
    requestedPluginIds: ["fixture-plugin"],
    excludedPluginIds: [],
    enabledPluginSummaries: [],
    selectedPluginIdSet: new Set(),
    pluginPlan: worldPluginPlanFixture(worldId, {
      requestedPluginIds: ["fixture-plugin"],
      requiredContracts: [],
    }),
    pluginPlanLoading: false,
    pluginPlanError: null,
    missingPluginIds: [],
    unmetRequirements: [],
    dependentsOff: [],
  }),
}));
vi.mock("../session-prep/use-world-data-preflight.js", () => ({
  useWorldDataPreflight: () => ({}),
}));
vi.mock("../session-prep/use-prep-runtime-bindings.js", () => ({
  usePrepRuntimeBindings: () => ({ bindingState: {} }),
}));
vi.mock("@/settings/SettingsDialog.js", () => ({
  SettingsDialog: ({
    open,
    initialKey,
  }: {
    open: boolean;
    initialKey?: string;
  }) => (open ? <div role="dialog">{initialKey}</div> : null),
}));
vi.mock("../session-prep/plugin-selection-card.js", () => ({
  PluginSelectionCard: () => <div data-testid="plugin-picker" />,
}));
vi.mock("../session-prep/dimension-actions.js", () => ({
  DimensionActions: () => <div data-testid="world-state-actions" />,
}));

const world = {
  id: "world-a",
  name: "World A",
  description: "",
  createdAt: "2026-01-01",
};

const usable = {
  slotId: "story",
  presetId: "",
  preset: null,
  label: "story",
  tag: "text",
  hasCredentials: true,
  isAvailable: true,
};

function Screen({ onStart = vi.fn() }: { onStart?: () => void } = {}) {
  const [open, setOpen] = useState(false);
  return (
    <SessionPrepScreen
      world={world}
      plugins={[]}
      presets={[]}
      onBack={vi.fn()}
      onStart={onStart}
      onResume={vi.fn()}
      onDeleteSession={vi.fn()}
      settingsOpen={open}
      onSettingsOpenChange={setOpen}
    />
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  prep.slots = [];
  prep.hasUnassignedTextModel = false;
  invalidateAllWorldRecords();
  primeWorldRecord({ ...world, lore: "Lore" });
  await i18n.changeLanguage("en-US");
  vi.mocked(api.getWorldOverlay).mockResolvedValue(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function renderScreen(onStart = vi.fn()) {
  render(<Screen onStart={onStart} />);
  await act(async () => {});
  return onStart;
}

describe("session prep start screen", () => {
  it("leads with Start and keeps the custom start folded away", async () => {
    await renderScreen();
    const start = screen.getByTestId("start-panel");
    expect(start.querySelector("button")?.textContent).toContain("Start Game");
    expect(screen.queryByTestId("custom-start")).toBeNull();
    expect(screen.queryByTestId("plugin-picker")).toBeNull();
    expect(screen.queryByRole("button", { name: /World Document/ })).toBeNull();
    expect(screen.getByText(/Using the recommended settings/)).toBeTruthy();
  });

  it("passes the optional save name when the player starts", async () => {
    prep.slots = [usable];
    const onStart = await renderScreen();
    fireEvent.change(screen.getByRole("textbox", { name: "Save name" }), {
      target: { value: "  First chapter  " },
    });
    const start = screen.getByTestId("start-panel").querySelector("button")!;
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() =>
      expect(onStart.mock.calls[0]?.[4]).toBe("First chapter"),
    );
  });

  it("opens the world document, world state, plugin picker and checks in one section", async () => {
    await renderScreen();
    fireEvent.click(
      screen.getByRole("button", { name: "Customize the start" }),
    );
    expect(screen.getByTestId("custom-start")).toBeTruthy();
    expect(screen.getByTestId("plugin-picker")).toBeTruthy();
    expect(screen.getByRole("button", { name: /World Document/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByTestId("custom-start")).toBeNull();
  });

  it("shows the role choice with a hint for each", async () => {
    await renderScreen();
    expect(screen.getByRole("radio", { name: "Player" })).toBeTruthy();
    expect(screen.getByText(/You play the main character/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Spectator" }));
    expect(screen.getByText(/Watch only/)).toBeTruthy();
  });

  it("names the model in one line and opens Settings → Models to change it", async () => {
    prep.slots = [usable];
    await renderScreen();
    expect(screen.getByTestId("model-line").textContent).toContain(
      "Using: label:story",
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await waitFor(() =>
      expect(screen.getByRole("dialog").textContent).toBe("llm.slots"),
    );
  });

  it("says what is missing and links to the provider settings", async () => {
    prep.slots = [{ ...usable, hasCredentials: false }];
    await renderScreen();
    expect(screen.getByTestId("model-line").textContent).toContain(
      "no key yet",
    );
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    await waitFor(() =>
      expect(screen.getByRole("dialog").textContent).toBe("llm.providers"),
    );
  });

  it("points straight to AI roles when another configured model is ready", async () => {
    prep.slots = [{ ...usable, hasCredentials: false }];
    prep.hasUnassignedTextModel = true;
    await renderScreen();
    expect(screen.getByTestId("model-line").textContent).toContain(
      "still needs an AI role assignment",
    );
    fireEvent.click(screen.getByRole("button", { name: "Open AI roles" }));
    await waitFor(() =>
      expect(screen.getByRole("dialog").textContent).toBe("llm.slots"),
    );
  });

  it("has no models card or model editor of its own", async () => {
    prep.slots = [usable];
    await renderScreen();
    expect(screen.queryByText(/Active Models/i)).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("shows the bottom sticky Start bar only when StartPanel's primary button scrolls out of view", async () => {
    let notify: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          notify = cb;
        }
        observe() {}
        disconnect() {}
        unobserve() {}
        takeRecords() {
          return [];
        }
      },
    );
    await renderScreen();
    expect(screen.getAllByRole("button", { name: "Start Game" })).toHaveLength(
      1,
    );
    expect(screen.queryByTestId("mobile-start-bar")).toBeNull();

    act(() => {
      notify?.(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(screen.getByTestId("mobile-start-bar")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Start Game" })).toHaveLength(
      2,
    );

    act(() => {
      notify?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(screen.queryByTestId("mobile-start-bar")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Start Game" })).toHaveLength(
      1,
    );
  });

  it("styles the single hero back button inside the breadcrumb with ui-btn ui-world-glass", async () => {
    await renderScreen();
    const backButtons = screen.getAllByRole("button", { name: "Select World" });
    expect(backButtons).toHaveLength(1);
    expect(backButtons[0]!.className).toContain("ui-btn");
    expect(backButtons[0]!.className).toContain("ui-world-glass");
    expect(backButtons[0]!.className).not.toContain("dark:hover:bg-accent/50");
  });
});

describe("StartPanel", () => {
  const base = {
    isStarting: false,
    canStart: true,
    onStart: vi.fn(),
    saveName: "",
    onSaveNameChange: vi.fn(),
    seatRole: "player" as const,
    onSeatRoleChange: vi.fn(),
    model: { kind: "none" } as const,
    onChangeModel: vi.fn(),
    customOpen: false,
    onToggleCustom: vi.fn(),
  };

  it("hides the role choice when only one role is valid", () => {
    render(<StartPanel {...base} roles={["player"]} />);
    expect(screen.queryByTestId("seat-role")).toBeNull();
  });

  it("shows the choice when there are several", () => {
    render(<StartPanel {...base} roles={["player", "host"]} />);
    const group = screen.getByTestId("seat-role");
    expect(group).toBeTruthy();
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(radios[0]!.className).toContain("opacity-0");
    expect(radios[0]!.className).toContain("inset-0");
    expect(radios[0]!.closest("label")?.className).toContain("min-h-9");
  });

  it("nests the toggle button inside a heading in CollapsibleCardHeader", () => {
    render(
      <CollapsibleCardHeader
        expanded={false}
        onToggle={vi.fn()}
        contentId="panel-id"
        level={2}
      >
        World overview
      </CollapsibleCardHeader>,
    );
    const heading = screen.getByRole("heading", {
      level: 2,
      name: "World overview",
    });
    const toggle = screen.getByRole("button", { name: "World overview" });
    expect(heading.contains(toggle)).toBe(true);
    expect(toggle.contains(heading)).toBe(false);
    expect(toggle.className).toContain("min-h-6");
    expect(heading.className).toContain("ui-title");
    expect(heading.className).not.toContain("font-semibold");
  });

  it("keeps the status dot aligned beside wrapping warning text instead of wrapping above it", () => {
    render(
      <StartPanel {...base} roles={["player"]} model={{ kind: "no-key" }} />,
    );
    const line = screen.getByTestId("model-line");
    expect(line.className).toContain("items-start");
    expect(line.className).not.toContain("flex-wrap");
    const [dot, textSpan] = [...line.children];
    expect(dot?.className).toContain("mt-1.5");
    expect(textSpan?.className).toContain("min-w-0");
    expect(textSpan?.className).toContain("flex-1");
  });
});
