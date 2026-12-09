import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import {
  getWorldGallery,
  type SessionRecord,
  type WorldRecord,
} from "@/services/api.js";
import { WorldShowcase } from "../world-showcase.js";
import { WorldTileCard, WorldRowItem } from "../world-list-variants.js";
import { WorldCard } from "../world-card.js";
import { WorldListView, type WorldListViewProps } from "../world-list-view.js";
import { getSettings, initSettings } from "@/settings/store.js";

vi.mock("@/services/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/api.js")>()),
  getWorldGallery: vi.fn(),
}));

const world = (id: string, name: string, cover = false): WorldRecord => ({
  id,
  name,
  description: `${name} summary`,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...(cover ? { metadata: { cover: "media/gallery/world-cover.webp" } } : {}),
});

const COVER = "/api/worlds/mistport/gallery/gallery/world-cover.webp";

const picture = (id: string, width: number, height: number) => ({
  id,
  source: id.split("/")[0]!,
  url: `/api/worlds/ash-harbor/gallery/${id}?v=1`,
  width,
  height,
});

const GALLERY = [
  picture("scenes/quay.png", 1536, 1024),
  picture("scenes/market.png", 1536, 1024),
  picture("portraits/mara.png", 1024, 1536),
];

function renderShowcase(worlds: WorldRecord[], interfaceLocale = "zh-CN") {
  const props: WorldListViewProps = {
    worlds,
    t: i18n.t,
    primarySlotLabel: null,
    enabledPluginCount: 0,
    enteringWorldId: null,
    storageLabel: () => "",
    interfaceLocale,
    onOpenGenerator: () => {},
    onOpenSettings: () => {},
    onEnterWorld: () => {},
    onViewDetails: () => {},
    onDeleteWorld: () => {},
  };
  return render(<WorldShowcase {...props} />);
}

/** The image that fills the screen behind the title. */
const backdrop = (container: HTMLElement) =>
  container.querySelector("img.ui-stage-crossfade")?.getAttribute("src");

/** Let the gallery request settle while the timers are faked. */
const settle = () => act(async () => {});

/** A Chinese world with an English edition. */
const bilingual: WorldRecord = {
  ...world("bilingual-port", "雾港"),
  locale: "zh-CN",
  metadata: {
    supportedLocales: ["zh-CN", "en-US"],
    localizedText: {
      name: { "zh-CN": "雾港", "en-US": "Mistport" },
      description: { "zh-CN": "雾港简介", "en-US": "Mistport summary" },
    },
  },
};

describe("world showcase", () => {
  it("names a world after the edition an English player would play", async () => {
    vi.mocked(getWorldGallery).mockResolvedValueOnce({ items: [] });
    renderShowcase([bilingual, world("other", "Other")], "en-US");
    await settle();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Mistport",
    );
    expect(screen.getByText("Mistport summary")).toBeTruthy();
    expect(screen.queryByText("雾港")).toBeNull();
  });

  it.each([WorldTileCard, WorldRowItem])(
    "names a world after the played edition in %s",
    async (Card) => {
      render(
        <Card
          world={bilingual}
          index={0}
          isEntering={false}
          dimmed={false}
          storageLabel=""
          interfaceLocale="en-US"
          t={i18n.t}
          onEnter={() => {}}
          onViewDetails={() => {}}
          onDelete={() => {}}
        />,
      );
      await settle();
      expect(screen.getAllByText("Mistport").length).toBeGreaterThan(0);
      expect(screen.queryByText("雾港")).toBeNull();
    },
  );

  it("shows available package updates in the showcase", async () => {
    renderShowcase([{ ...world("updated", "Updated"), updateAvailable: true }]);
    await settle();
    expect(screen.getByText(i18n.t("world.updateAvailable"))).toBeTruthy();
  });

  it.each([WorldCard, WorldTileCard, WorldRowItem])(
    "shows an update badge only for changed packages in %s",
    async (Card) => {
      const props = {
        index: 0,
        isEntering: false,
        dimmed: false,
        storageLabel: "Built-in",
        interfaceLocale: "en-US",
        t: i18n.t,
        onEnter: vi.fn(),
        onViewDetails: vi.fn(),
        onDelete: vi.fn(),
      };
      const current = world("card", "Card");
      const view = render(
        <Card {...props} world={{ ...current, updateAvailable: true }} />,
      );
      await settle();
      expect(screen.getByText(i18n.t("world.updateAvailable"))).toBeTruthy();
      view.rerender(
        <Card {...props} world={{ ...current, updateAvailable: false }} />,
      );
      expect(screen.queryByText(i18n.t("world.updateAvailable"))).toBeNull();
      view.rerender(<Card {...props} world={current} />);
      expect(screen.queryByText(i18n.t("world.updateAvailable"))).toBeNull();
    },
  );

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(getWorldGallery).mockImplementation(async (worldId) => ({
      items: worldId === "ash-harbor" ? GALLERY : [],
    }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rotates the world's scenes behind the title", async () => {
    const { container } = renderShowcase([world("ash-harbor", "Ash Harbor")]);
    await settle();

    // The two scenes; the portrait never fills the screen.
    expect(
      screen.getAllByRole("button", { name: /^显示第 \d 张背景$/ }),
    ).toHaveLength(2);
    expect(backdrop(container)).toBe(GALLERY[0]!.url);

    act(() => void vi.advanceTimersByTime(7000));
    expect(backdrop(container)).toBe(GALLERY[1]!.url);

    // A slide picked by hand stays: the rotation stops.
    fireEvent.click(
      screen.getByRole("button", {
        name: i18n.t("world.slideShow", { index: 1 }),
      }),
    );
    expect(backdrop(container)).toBe(GALLERY[0]!.url);
    act(() => void vi.advanceTimersByTime(30_000));
    expect(backdrop(container)).toBe(GALLERY[0]!.url);
    expect(
      screen.getByRole("button", { name: i18n.t("world.slidesPlay") }),
    ).toBeTruthy();
  });

  it("opens on the cover of a world that has one", async () => {
    vi.mocked(getWorldGallery).mockResolvedValue({ items: GALLERY });
    const { container } = renderShowcase([world("mistport", "Mistport", true)]);
    await settle();

    expect(
      screen.getAllByRole("button", { name: /^显示第 \d 张背景$/ }),
    ).toHaveLength(3);
    expect(backdrop(container)).toBe(COVER);
  });

  it("opens the world's pictures at full size, portraits first", async () => {
    renderShowcase([world("ash-harbor", "Ash Harbor")]);
    await settle();

    const strip = screen.getByRole("group", { name: i18n.t("world.gallery") });
    fireEvent.click(within(strip).getAllByRole("button")[0]!);

    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe(
      GALLERY[2]!.url,
    );
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe(
      GALLERY[0]!.url,
    );
  });

  it("follows what the package's gallery file says each picture is", async () => {
    vi.mocked(getWorldGallery).mockResolvedValue({
      items: [
        { ...picture("gallery/map.webp", 1536, 1024), kind: "map" },
        {
          ...picture("gallery/quay.webp", 1536, 1024),
          kind: "scene",
          name: { "en-US": "The Quay", "zh-CN": "码头" },
          description: "火从这里烧起。",
          background: "每到冬天，港口都会燃烧一次。",
        },
        { ...picture("gallery/hero.webp", 1536, 1024), kind: "hero" },
        { ...picture("portraits/mara.png", 1024, 1536), kind: "portrait" },
      ],
    });
    // Its own world: the pictures of a world are read once per page.
    const { container } = renderShowcase([world("quay-town", "Quay Town")]);
    await settle();

    // The hero opens, the scene follows; the map is wide but is no backdrop.
    expect(
      screen.getAllByRole("button", { name: /^显示第 \d 张背景$/ }),
    ).toHaveLength(2);
    expect(backdrop(container)).toContain("gallery/hero.webp");
    act(() => void vi.advanceTimersByTime(7000));
    expect(backdrop(container)).toContain("gallery/quay.webp");
    // The slide that shows is named, in the player's language.
    expect(screen.getByText("码头")).toBeTruthy();

    const strip = screen.getByRole("group", { name: i18n.t("world.gallery") });
    fireEvent.click(within(strip).getByRole("button", { name: /^码头/ }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("火从这里烧起。");
    expect(dialog.textContent).toContain("每到冬天，港口都会燃烧一次。");
  });

  it("plays the theme music of the world it shows without a switch of its own", async () => {
    const played: string[] = [];
    vi.stubGlobal(
      "Audio",
      class {
        volume = 1;
        loop = false;
        preload = "";
        paused = true;
        constructor(readonly url: string) {
          played.push(url);
        }
        play() {
          this.paused = false;
          return Promise.resolve();
        }
        pause() {
          this.paused = true;
        }
        removeAttribute() {}
        load() {}
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Blob(["theme"]), { status: 200 })),
    );
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:theme");
    vi.spyOn(URL, "revokeObjectURL").mockReturnValue();
    vi.mocked(getWorldGallery).mockImplementation(async (worldId) => ({
      items: [],
      ...(worldId === "song-coast"
        ? {
            themeMusic: {
              url: "/api/worlds/song-coast/gallery/music/theme.mp3?v=1",
              mime: "audio/mpeg",
            },
          }
        : {}),
    }));
    renderShowcase([
      world("song-coast", "Song Coast"),
      world("still-fen", "Still Fen"),
    ]);
    // The gallery answer, then the file itself.
    await settle();
    await settle();
    await settle();

    expect(fetch).toHaveBeenCalledWith(
      "/api/worlds/song-coast/gallery/music/theme.mp3?v=1",
      expect.anything(),
    );
    expect(played).toEqual(["blob:theme"]);
    // The music setting lives in Settings and the game menu, not on this page.
    expect(screen.queryByRole("switch", { name: /音乐|music/i })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /关闭背景音乐|Mute the music/i }),
    ).toBeNull();
  });

  it("shows no gallery for a world without pictures", async () => {
    renderShowcase([world("plain", "Plain")]);
    await settle();

    expect(screen.queryByRole("group", { name: i18n.t("world.gallery") })).toBe(
      null,
    );
    expect(screen.queryByRole("button", { name: /张背景$/ })).toBe(null);
  });

  it("lists every world when the strip of covers cannot show them all", async () => {
    // A strip narrower than its covers.
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(2000);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const worlds = [
      "Ash Harbor",
      "Brine Hollow",
      "Cinder Vale",
      "Dusk Fen",
    ].map((name) => world(name.toLowerCase().replace(" ", "-"), name));
    renderShowcase(worlds);
    await settle();

    fireEvent.click(
      screen.getByRole("button", {
        name: i18n.t("session.allWorlds", { total: 4 }),
      }),
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByRole("searchbox"), {
      target: { value: "cinder" },
    });
    const matches = within(dialog).getAllByRole("button", { pressed: false });
    expect(matches.map((button) => button.textContent)).toEqual([
      "Cinder Vale",
    ]);
    fireEvent.click(matches[0]!);
    await settle();

    expect(screen.queryByRole("dialog")).toBe(null);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Cinder Vale",
    );
  });
});

describe("world card", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(getWorldGallery).mockResolvedValue({ items: GALLERY });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("passes the world's scenes over the cover under the pointer and opens its gallery", async () => {
    const { container } = render(
      <WorldTileCard
        world={world("mistport", "Mistport", true)}
        index={0}
        isEntering={false}
        dimmed={false}
        storageLabel=""
        interfaceLocale="zh-CN"
        t={i18n.t}
        onEnter={() => {}}
        onViewDetails={() => {}}
        onDelete={() => {}}
      />,
    );
    await settle();
    const cover = container.querySelector(
      "img.ui-stage-crossfade",
    )!.parentElement!;

    // At rest the card shows its cover, however long it is left alone.
    act(() => void vi.advanceTimersByTime(10_000));
    expect(backdrop(container)).toBe(COVER);

    fireEvent.pointerEnter(cover);
    act(() => void vi.advanceTimersByTime(2600));
    expect(backdrop(container)).toBe(GALLERY[0]!.url);
    fireEvent.pointerLeave(cover);
    expect(backdrop(container)).toBe(COVER);

    fireEvent.click(
      screen.getByRole("button", {
        name: i18n.t("world.galleryAll", { total: 3 }),
      }),
    );
    expect(
      screen.getByRole("dialog").querySelector("img")?.getAttribute("src"),
    ).toBe(GALLERY[2]!.url);
  });

  it("keeps the enter button the same element when a session to continue arrives", async () => {
    const onEnter = vi.fn();
    const onResume = vi.fn();
    const card = (recentSession?: SessionRecord) => (
      <WorldTileCard
        world={world("mistport", "Mistport")}
        index={0}
        isEntering={false}
        dimmed={false}
        storageLabel=""
        interfaceLocale="zh-CN"
        t={i18n.t}
        onEnter={onEnter}
        onViewDetails={() => {}}
        onDelete={() => {}}
        onResume={onResume}
        recentSession={recentSession}
      />
    );
    const enterName = i18n.t("session.enter");
    const { rerender } = render(card());
    await settle();
    // What a click that started before the session list arrived is aimed at.
    const enter = screen.getByRole("button", { name: enterName });

    rerender(
      card({
        id: "mistport-1",
        worldId: "mistport",
        completedPlayerTurns: 3,
      } as SessionRecord),
    );
    await settle();
    expect(screen.getByRole("button", { name: enterName })).toBe(enter);
    fireEvent.click(enter);
    expect(onEnter).toHaveBeenCalledWith("mistport");
    expect(onResume).not.toHaveBeenCalled();
  });

  it("offers resume and localized pitch label on classic cover cards", async () => {
    const onResume = vi.fn();
    const session = {
      id: "mistport-1",
      worldId: "mistport",
      completedPlayerTurns: 4,
    } as SessionRecord;
    const pitched: WorldRecord = {
      ...world("mistport", "雾港"),
      metadata: {
        pluginPitch: {
          label: { "zh-CN": "雾海暗黑探案", "en-US": "Fog Noir" },
        },
      },
    };
    render(
      <WorldCard
        world={pitched}
        index={0}
        isEntering={false}
        dimmed={false}
        storageLabel="Built-in"
        interfaceLocale="zh-CN"
        t={i18n.t}
        onEnter={() => {}}
        onViewDetails={() => {}}
        onDelete={() => {}}
        recentSession={session}
        onResume={onResume}
      />,
    );
    await settle();
    expect(screen.getByText(/雾海暗黑探案/)).toBeTruthy();
    expect(screen.queryByText(/mistport/)).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: i18n.t("session.continueTurn", { count: 4 }),
      }),
    );
    expect(onResume).toHaveBeenCalledWith(session);
  });
});

describe("world showcase navigation and eager gallery", () => {
  beforeEach(() => {
    vi.mocked(getWorldGallery).mockResolvedValue({ items: GALLERY });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads above-the-fold gallery strip thumbnails eagerly and switches worlds with arrow keys", async () => {
    const onOpenOnboarding = vi.fn();
    const props: WorldListViewProps = {
      worlds: [
        world("ash-harbor", "Ash Harbor"),
        world("dusk-fen", "Dusk Fen"),
      ],
      t: i18n.t,
      primarySlotLabel: "model",
      enabledPluginCount: 1,
      enteringWorldId: null,
      storageLabel: () => "",
      interfaceLocale: "zh-CN",
      onOpenGenerator: () => {},
      onOpenSettings: () => {},
      onOpenOnboarding,
      onEnterWorld: () => {},
      onViewDetails: () => {},
      onDeleteWorld: () => {},
    };
    render(<WorldShowcase {...props} />);
    await settle();

    const strip = screen.getByRole("group", { name: i18n.t("world.gallery") });
    const firstThumbImg = strip.querySelector("img");
    expect(firstThumbImg?.getAttribute("loading")).toBe("eager");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    await settle();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Dusk Fen",
    );

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("onboarding.guide") }),
    );
    expect(onOpenOnboarding).toHaveBeenCalledTimes(1);
  });
});

describe("world list view toolbar and continue banners", () => {
  beforeEach(() => {
    vi.mocked(getWorldGallery).mockResolvedValue({ items: [] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { appearance: "panel", label: "cards" },
    { appearance: "book", label: "list" },
    { appearance: "paper", label: "covers" },
  ] as const)(
    "shows continue spotlight, filtered counts, and one-click search reset in $label",
    async ({ appearance }) => {
      await initSettings();
      await getSettings().set("ui.appearance", appearance);
      const onResume = vi.fn();
      const first: WorldRecord = {
        ...world("w1", "雾港"),
        tags: ["mystery", "noir"],
      };
      const second: WorldRecord = {
        ...world("w2", "提灯冢"),
        tags: ["mystery", "fantasy"],
      };
      const session = {
        id: "s1",
        worldId: "w1",
        locale: "zh-CN",
        completedPlayerTurns: 2,
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      } as SessionRecord;

      render(
        <WorldListView
          worlds={[first, second]}
          t={i18n.t}
          primarySlotLabel="model"
          enabledPluginCount={2}
          enteringWorldId={null}
          storageLabel={() => "Built-in"}
          interfaceLocale="zh-CN"
          onOpenGenerator={() => {}}
          onOpenSettings={() => {}}
          onEnterWorld={() => {}}
          recentSessions={new Map([["w1", session]])}
          onResumeSession={onResume}
          onViewDetails={() => {}}
          onDeleteWorld={() => {}}
        />,
      );
      await settle();

      expect(
        screen.getByRole("region", { name: i18n.t("session.continueLatest") }),
      ).toBeTruthy();

      // Shared tag filter ("mystery" is shared by both worlds) appears cleanly.
      const tagFilter = screen.getByRole("group", {
        name: i18n.t("session.filterByTag"),
      });
      expect(
        within(tagFilter).getByRole("button", { name: "mystery" }),
      ).toBeTruthy();

      const search = screen.getByRole("searchbox");
      fireEvent.change(search, { target: { value: "does-not-exist" } });
      expect(
        screen.getByText(i18n.t("session.searchWorldsEmpty")),
      ).toBeTruthy();
      expect(
        screen.getByText(
          i18n.t("session.showingWorldsCount", { shown: 0, total: 2 }),
        ),
      ).toBeTruthy();

      // Clicking clear restores all worlds.
      const clearButtons = screen.getAllByRole("button", {
        name: i18n.t("session.clearSearch"),
      });
      fireEvent.click(clearButtons[clearButtons.length - 1]!);
      await settle();
      expect(screen.getAllByRole("article")).toHaveLength(2);
    },
  );
});
