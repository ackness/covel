import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import { StageHud } from "../StageHud.js";

beforeEach(async () => {
  await i18n.changeLanguage("en-US");
});
afterEach(cleanup);

describe("StageHud", () => {
  it("wraps safely and truncates long scene names without pushing right-side controls off-screen", () => {
    render(
      <StageHud
        sceneCurrent={{
          name: "An Extraordinarily Long Scene Title That Could Otherwise Push Controls Off Mobile Screens",
          variant: "day",
          label: "Morning",
        }}
        locale="en-US"
        autoPlay={false}
        immersive
        routePill={{ label: "Harbor Route", onOpenRoutes: vi.fn() }}
        onOpenHistory={vi.fn()}
        onToggleAutoPlay={vi.fn()}
        onToggleImmersive={vi.fn()}
        onExit={vi.fn()}
      />,
    );

    const hud = screen.getByTestId("stage-hud");
    expect(hud.className).toContain("flex-wrap");

    const sceneSpan = screen.getByText(/An Extraordinarily Long Scene Title/);
    expect(sceneSpan.className).toContain("truncate");

    const badgeWrapper = hud.firstElementChild;
    expect(badgeWrapper?.className).toContain("min-w-0");
    expect(badgeWrapper?.className).toContain("flex-1");

    const controlsGroup = hud.lastElementChild;
    expect(controlsGroup?.className).toContain("shrink-0");
    expect(controlsGroup?.className).toContain("max-w-full");
  });

  it("deduplicates routePill and exit controls when non-immersive, while exposing Stop when stoppable", () => {
    const onAbort = vi.fn();
    render(
      <StageHud
        sceneCurrent={{ name: "Harbor", variant: "day" }}
        locale="en-US"
        autoPlay={false}
        immersive={false}
        stoppable
        onAbort={onAbort}
        routePill={{ label: "Harbor Route", onOpenRoutes: vi.fn() }}
        onOpenHistory={vi.fn()}
        onToggleAutoPlay={vi.fn()}
        onToggleImmersive={vi.fn()}
        onExit={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "Harbor Route" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: i18n.t("stage.exitLabel") }),
    ).toBeNull();
    const stop = screen.getByTestId("stage-abort-button");
    fireEvent.click(stop);
    expect(onAbort).toHaveBeenCalledOnce();
  });
});
