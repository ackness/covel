import { getSettings, initSettings } from "@/settings/store.js";
/**
 * Entering a world must not depend on a frame being painted.
 *
 * The navigation used to be deferred to `requestAnimationFrame` so the busy
 * state could paint first. Browsers pause rAF while a page is hidden, so a
 * click on a backgrounded or throttled tab set the busy flag and then never
 * navigated — the card spun forever, every other card became
 * `pointer-events-none`, and nothing short of a reload recovered it.
 *
 * These tests stub rAF into a no-op to stand in for a hidden page: the first
 * one fails against the deferred implementation, the second pins the escape
 * hatch that keeps a failed navigation from stranding the grid.
 */

import { fireEvent, render, screen, act } from "@testing-library/react";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import { WorldSelectScreen } from "../world-select-screen.js";
import type { WorldRecord } from "@/services/api.js";

// These assertions exercise the card list, independently of the startup style.
beforeAll(async () => {
  await initSettings();
  await getSettings().set("ui.appearance", "panel");
});

const WORLDS = [
  {
    id: "haruka-academy",
    name: "遥风学园",
    description: "一所海边私立高中",
  } as WorldRecord,
];

function renderScreen(onSelectWorld: (id: string) => void) {
  return render(
    <WorldSelectScreen
      worlds={WORLDS}
      plugins={[]}
      resolvedSlots={[]}
      settingsOpen={false}
      onSettingsOpenChange={() => {}}
      onSelectWorld={onSelectWorld}
    />,
  );
}

/** Stand in for a hidden page: rAF callbacks are registered and never run. */
function suspendAnimationFrames() {
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
}

describe("world select — entering a world", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("navigates even when animation frames never fire", () => {
    suspendAnimationFrames();
    const onSelectWorld = vi.fn();
    renderScreen(onSelectWorld);

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("session.enter") }),
    );

    expect(onSelectWorld).toHaveBeenCalledWith("haruka-academy");
  });

  it("releases the busy lock when the navigation does not take", () => {
    vi.useFakeTimers();
    suspendAnimationFrames();
    // A selection that goes nowhere — the screen stays mounted, which is the
    // exact state that used to be unrecoverable.
    const { container } = renderScreen(() => {});

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("session.enter") }),
    );
    expect(container.querySelector('article[aria-busy="true"]')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    expect(container.querySelector('article[aria-busy="true"]')).toBeNull();
  });

  it("lets players enter a world directly from WorldDetailView", () => {
    suspendAnimationFrames();
    const onSelectWorld = vi.fn();
    renderScreen(onSelectWorld);

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("world.viewDetails") }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("session.enter") }),
    );

    expect(onSelectWorld).toHaveBeenCalledWith("haruka-academy");
  });

  it("mounts SettingsDialog when open in world detail mode", () => {
    const view = render(
      <WorldSelectScreen
        worlds={WORLDS}
        plugins={[]}
        resolvedSlots={[]}
        settingsOpen={false}
        onSettingsOpenChange={() => {}}
        onSelectWorld={() => {}}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("world.viewDetails") }),
    );
    view.rerender(
      <WorldSelectScreen
        worlds={WORLDS}
        plugins={[]}
        resolvedSlots={[]}
        settingsOpen
        onSettingsOpenChange={() => {}}
        onSelectWorld={() => {}}
      />,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});
