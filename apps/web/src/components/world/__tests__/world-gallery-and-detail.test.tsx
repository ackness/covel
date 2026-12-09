import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import type { SessionRecord, WorldRecord } from "@/services/api.js";
import { getSettings, initSettings } from "@/settings/store.js";
import { WorldCard } from "../world-card.js";
import { WorldDetailView } from "../world-detail-view.js";
import {
  SlideIndicator,
  WorldGalleryLightbox,
  WorldGalleryStrip,
} from "../world-gallery.js";
import { WorldTileCard } from "../world-list-variants.js";
import { WorldShowcase } from "../world-showcase.js";

vi.mock("../world-music.js", () => ({
  useWorldThemeMusic: () => {},
}));

vi.mock("@/services/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/api.js")>()),
  getWorldGallery: vi.fn().mockResolvedValue({ items: [] }),
}));

const useWorldRecordMock = vi.fn(() => ({
  status: "ready" as const,
  world: null as WorldRecord | null,
  retry: vi.fn(),
}));

vi.mock("@/services/world-records.js", () => ({
  useWorldRecord: () => useWorldRecordMock(),
}));

vi.mock("../world-gallery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../world-gallery.js")>();
  return {
    ...actual,
    WorldGallerySection: () => null,
  };
});

const WORLD: WorldRecord = {
  id: "lantern-bay",
  name: "Lantern Bay",
  description: "A coastal mystery.",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const RECENT_SESSION = {
  id: "session-1",
  worldId: "lantern-bay",
  locale: "en-US",
  completedPlayerTurns: 3,
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
} as SessionRecord;

beforeEach(async () => {
  await initSettings();
  await getSettings().set("ui.developerView", false);
  useWorldRecordMock.mockReturnValue({
    status: "ready",
    world: null,
    retry: vi.fn(),
  });
  await i18n.changeLanguage("en-US");
});
afterEach(cleanup);

describe("WorldGalleryStrip", () => {
  it("constrains width and scrolls horizontally instead of clipping on narrow viewports", () => {
    const items = Array.from({ length: 8 }, (_, index) => ({
      id: `portraits/char-${index}.png`,
      source: "portraits",
      url: `/api/worlds/w/gallery/portraits/char-${index}.png`,
      width: 1024,
      height: 1536,
    }));
    render(
      <WorldGalleryStrip
        items={items}
        limit={5}
        surface
        size="sm"
        onOpen={vi.fn()}
        t={i18n.t}
      />,
    );
    const strip = screen.getByRole("group", { name: i18n.t("world.gallery") });
    expect(strip.className).toContain("max-w-full");
    expect(strip.className).toContain("overflow-x-auto");
    expect(strip.className).toContain("overscroll-x-contain");
    expect(strip.className).toContain("pb-0.5");
  });
});

describe("WorldGalleryLightbox", () => {
  it("uses dark-glass styling on its close button over the black canvas", () => {
    render(
      <WorldGalleryLightbox
        items={[
          {
            id: "scenes/harbor.png",
            source: "scenes",
            url: "/api/worlds/w/gallery/scenes/harbor.png",
            width: 1536,
            height: 1024,
            name: "Harbor",
          },
        ]}
        index={0}
        title="Lantern Bay"
        onIndexChange={vi.fn()}
        t={i18n.t}
      />,
    );
    const closeButtons = screen.getAllByRole("button", {
      name: i18n.t("common.close"),
    });
    expect(closeButtons).toHaveLength(1);
    expect(closeButtons[0]!.className).toContain("ui-btn");
    expect(closeButtons[0]!.className).toContain("ui-world-glass");
    expect(screen.getByAltText("Harbor — Lantern Bay")).toBeTruthy();
  });

  it("expands SlideIndicator dot hit targets to at least 24px wide", () => {
    render(
      <SlideIndicator
        count={3}
        slideshow={{
          index: 0,
          playing: false,
          show: vi.fn(),
          toggle: vi.fn(),
        }}
        t={i18n.t}
      />,
    );
    const dot = screen.getByRole("button", {
      name: i18n.t("world.slideShow", { index: 1 }),
    });
    expect(dot.className).toContain("w-6");
    expect(dot.className).toContain("h-7");
  });
});

describe("WorldDetailView", () => {
  it("uses explicit dark-glass button classes for back and edit actions on cover art", () => {
    render(
      <WorldDetailView world={WORLD} onClose={vi.fn()} onEdit={vi.fn()} />,
    );
    const back = screen.getByRole("button", {
      name: i18n.t("world.backToList"),
    });
    const edit = screen.getByRole("button", { name: i18n.t("common.edit") });
    for (const button of [back, edit]) {
      expect(button.className).toContain("ui-btn");
      expect(button.className).toContain("ui-world-glass");
      expect(button.className).not.toContain("dark:hover:bg-accent/50");
      expect(button.className).not.toContain("dark:hover:bg-input/50");
    }
  });

  it("exposes Enter and Continue actions directly in the detail header", () => {
    const onEnter = vi.fn();
    const onResume = vi.fn();
    const { rerender } = render(
      <WorldDetailView world={WORLD} onEnter={onEnter} onClose={vi.fn()} />,
    );
    const enterBtn = screen.getByRole("button", {
      name: i18n.t("session.enter"),
    });
    fireEvent.click(enterBtn);
    expect(onEnter).toHaveBeenCalledWith(WORLD.id);

    rerender(
      <WorldDetailView
        world={WORLD}
        recentSession={RECENT_SESSION}
        onEnter={onEnter}
        onResume={onResume}
        onClose={vi.fn()}
      />,
    );
    const continueBtn = screen.getByRole("button", {
      name: /Continue/,
    });
    expect(continueBtn).toBeTruthy();
    fireEvent.click(continueBtn);
    expect(onResume).toHaveBeenCalledWith(RECENT_SESSION);
    expect(
      screen.getByRole("button", { name: i18n.t("session.enter") }).className,
    ).toContain("ui-world-glass");
  });

  it("gates raw dimension IDs behind developer mode", async () => {
    useWorldRecordMock.mockReturnValue({
      status: "ready",
      world: {
        ...WORLD,
        dimensions: {
          case_board: {
            name: "Case Board",
            schema: { type: "string" },
            initialValue: "Open leads",
          },
        },
      },
      retry: vi.fn(),
    });

    const { rerender } = render(
      <WorldDetailView world={WORLD} onClose={vi.fn()} />,
    );
    expect(screen.getByText("Case Board")).toBeTruthy();
    expect(screen.queryByText("case_board")).toBeNull();

    await act(async () => {
      await getSettings().set("ui.developerView", true);
      rerender(<WorldDetailView world={WORLD} onClose={vi.fn()} />);
    });
    expect(screen.getByText("case_board")).toBeTruthy();
  });
});

describe("World cards and Showcase polish", () => {
  it("gates storage labels behind developer mode and shows visible View Details text", async () => {
    const { rerender } = render(
      <>
        <WorldCard
          world={WORLD}
          index={0}
          isEntering={false}
          dimmed={false}
          storageLabel="Server file"
          interfaceLocale="en-US"
          t={i18n.t}
          onEnter={vi.fn()}
          onViewDetails={vi.fn()}
          onDelete={vi.fn()}
        />
        <WorldTileCard
          world={{ ...WORLD, id: "tile-world", name: "Tile World" }}
          index={1}
          isEntering={false}
          dimmed={false}
          storageLabel="Built-in"
          interfaceLocale="en-US"
          t={i18n.t}
          onEnter={vi.fn()}
          onViewDetails={vi.fn()}
          onDelete={vi.fn()}
        />
      </>,
    );

    expect(screen.queryByText("Server file")).toBeNull();
    const viewDetailsButtons = screen.getAllByRole("button", {
      name: i18n.t("world.viewDetails"),
    });
    expect(viewDetailsButtons).toHaveLength(2);
    for (const button of viewDetailsButtons) {
      expect(button.textContent).toContain(i18n.t("world.viewDetails"));
    }

    await act(async () => {
      await getSettings().set("ui.developerView", true);
      rerender(
        <WorldCard
          world={WORLD}
          index={0}
          isEntering={false}
          dimmed={false}
          storageLabel="Server file"
          interfaceLocale="en-US"
          t={i18n.t}
          onEnter={vi.fn()}
          onViewDetails={vi.fn()}
          onDelete={vi.fn()}
        />,
      );
    });
    await act(async () => {});
    expect(screen.getByText("Server file")).toBeTruthy();
  });

  it("renders a 4-world showcase rail cleanly and uses high-contrast amber styling on Set up AI", async () => {
    const worlds = Array.from({ length: 4 }, (_, index) => ({
      ...WORLD,
      id: `world-${index + 1}`,
      name: `World ${index + 1}`,
    }));
    render(
      <WorldShowcase
        worlds={worlds}
        t={i18n.t}
        primarySlotLabel={null}
        enabledPluginCount={0}
        enteringWorldId={null}
        storageLabel={() => "Built-in"}
        interfaceLocale="en-US"
        onOpenGenerator={vi.fn()}
        onOpenSettings={vi.fn()}
        onEnterWorld={vi.fn()}
        onViewDetails={vi.fn()}
        onDeleteWorld={vi.fn()}
      />,
    );
    await act(async () => {});

    const setupAi = screen.getByRole("button", {
      name: i18n.t("session.setupAiTitle"),
    });
    expect(setupAi.className).toContain("bg-amber-400");
    expect(setupAi.className).toContain("text-zinc-950");

    const worldTile = document.querySelector('[data-world-id="world-1"]');
    expect(worldTile?.className).toContain("xl:w-40");
    expect(screen.getByRole("heading", { level: 1 }).className).not.toContain(
      "tracking-tight",
    );
  });
});
