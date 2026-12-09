import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import type { WorldRecord } from "@/services/api.js";
import { projectDimensionTemplates } from "../editor-helpers.js";
import { HistoryTab } from "../tabs/history-tab.js";
import { WorldCard } from "../world-card.js";
import { getDataService } from "@/services/data-service.js";
import { WorldEditor } from "../world-editor.js";

afterEach(cleanup);
// Navigation itself is covered with the real router in world-editor-unsaved.
vi.mock("@tanstack/react-router", () => ({ useBlocker: () => {} }));

const dataService = vi.hoisted(() => ({ updateWorld: vi.fn() }));
vi.mock("@/services/data-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/data-service.js")>()),
  getDataService: () => dataService,
}));

const world = {
  id: "test-world",
  name: "Test World",
  description: "A world used by the editor accessibility tests.",
  locale: "en-US",
  tags: ["test"],
  dimensions: {
    history: {
      name: "History",
      schema: {},
      initialValue: [
        {
          era: "First Age",
          year: "10",
          name: "Arrival",
          description: "The first travelers arrived.",
          significance: "major",
        },
      ],
    },
  },
  createdAt: "2026-10-02",
} as WorldRecord;

describe("WorldCard", () => {
  it("shows the name and summary of the edition the player would play", () => {
    const bilingual = {
      ...world,
      metadata: {
        supportedLocales: ["en-US", "zh-CN"],
        localizedText: {
          name: { "en-US": "Test World", "zh-CN": "测试世界" },
          description: {
            "en-US": "A world used by the editor accessibility tests.",
            "zh-CN": "给编辑器无障碍测试用的世界。",
          },
        },
      },
    } as WorldRecord;
    const card = (interfaceLocale: string) => (
      <WorldCard
        world={bilingual}
        index={0}
        isEntering={false}
        dimmed={false}
        storageLabel="Built-in"
        interfaceLocale={interfaceLocale}
        t={i18n.t}
        onEnter={vi.fn()}
        onViewDetails={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    const view = render(card("zh-CN"));
    expect(screen.getByRole("heading", { name: "测试世界" })).toBeTruthy();
    expect(screen.getByText("给编辑器无障碍测试用的世界。")).toBeTruthy();

    // No Russian edition: the session would be in the world's own language.
    view.rerender(card("ru-RU"));
    expect(screen.getByRole("heading", { name: "Test World" })).toBeTruthy();
  });

  it("uses an independent button for entering the world", () => {
    const onEnter = vi.fn();
    const onViewDetails = vi.fn();

    render(
      <WorldCard
        world={world}
        index={0}
        isEntering={false}
        dimmed={false}
        storageLabel="Built-in"
        interfaceLocale="en-US"
        t={i18n.t}
        onEnter={onEnter}
        onViewDetails={onViewDetails}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("heading", { name: "Test World" }));
    expect(onEnter).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("world.viewDetails") }),
    );
    expect(onViewDetails).toHaveBeenCalledOnce();
    expect(onEnter).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("session.enter") }),
    );
    expect(onEnter).toHaveBeenCalledWith(world.id);
  });
});

describe("WorldEditor", () => {
  it("persists editor changes through the configured data service", async () => {
    const updated = { ...world, updatedAt: "2026-09-12" };
    const update = vi
      .spyOn(getDataService(), "updateWorld")
      .mockResolvedValue(updated);
    const onSave = vi.fn();
    render(<WorldEditor world={world} onSave={onSave} onCancel={vi.fn()} />);
    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("common.save") }),
    );
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(updated));
    expect(update).toHaveBeenCalledWith(world.id, {
      dimensions: world.dimensions,
    });
    update.mockRestore();
  });

  it("gives every icon tab an accessible localized name", () => {
    render(<WorldEditor world={world} onSave={vi.fn()} onCancel={vi.fn()} />);

    for (const labelKey of [
      "world.geography",
      "world.factions",
      "world.powerSystem",
      "world.history",
      "world.economy",
      "world.socialStructure",
      "world.tone",
      "world.mechanics",
      "world.startingConditions",
    ]) {
      const label = i18n.t(labelKey);
      expect(
        screen.getByRole("tab", { name: label }).getAttribute("aria-label"),
      ).toBe(label);
    }
  });

  it("associates history labels and keeps the event grid responsive", () => {
    render(
      <HistoryTab
        dimensions={projectDimensionTemplates(world.dimensions ?? {})}
        onChange={vi.fn()}
        t={i18n.t}
      />,
    );

    expect(screen.getByLabelText(i18n.t("world.era"))).toBeTruthy();
    expect(screen.getByLabelText(i18n.t("world.year"))).toBeTruthy();
    expect(screen.getByLabelText(i18n.t("world.name"))).toBeTruthy();
    expect(screen.getByLabelText(i18n.t("world.significance"))).toBeTruthy();
    expect(screen.getByLabelText(i18n.t("world.description"))).toBeTruthy();
    expect(
      screen.getByLabelText(i18n.t("world.removeItem", { name: "Arrival" }), {
        selector: "button",
      }),
    ).toBeTruthy();

    const historyGrid = screen
      .getByLabelText(i18n.t("world.era"))
      .closest(".grid");
    expect(historyGrid?.className).toContain("grid-cols-1");
    expect(historyGrid?.className).toContain("xl:grid-cols-4");
  });
});
