import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorldRecord } from "@/services/api.js";
import { SessionCanvasHero } from "../chat-messages/session-canvas-hero.js";

afterEach(cleanup);

function makeWorld(accentColor?: string): WorldRecord {
  return {
    id: "test-world",
    name: "Lantern Bay",
    description: "A foggy harbor.",
    tags: ["mystery", "coastal"],
    createdAt: "2026-01-01",
    ...(accentColor ? { metadata: { accentColor } } : {}),
  };
}

describe("SessionCanvasHero", () => {
  it("renders opening tag chips with dark-glass cover badges instead of theme-overridden .ui-tag", () => {
    render(
      <SessionCanvasHero
        world={makeWorld("#e5c158")}
        locale="en-US"
        onBegin={vi.fn()}
        beginLabel="Begin Adventure"
        hintLabel="Welcome"
      />,
    );
    const chip = screen.getByText("mystery");
    expect(chip.className).toContain("ui-world-cover-badge");
    expect(chip.className).toContain("text-white/90");
    expect(chip.className).not.toContain("ui-tag");
  });

  it("computes contrast-safe foreground for bright and dark hex world accents", () => {
    const { rerender } = render(
      <SessionCanvasHero
        world={makeWorld("#e5c158")}
        locale="en-US"
        onBegin={vi.fn()}
        beginLabel="Begin Adventure"
        hintLabel="Welcome"
      />,
    );
    const brightButton = screen.getByRole("button", {
      name: "Begin Adventure",
    });
    expect(brightButton.style.background).toBe("rgb(229, 193, 88)");
    expect(brightButton.style.color).toBe("rgb(11, 14, 20)");

    rerender(
      <SessionCanvasHero
        world={makeWorld("#dc2626")}
        locale="en-US"
        onBegin={vi.fn()}
        beginLabel="Begin Adventure"
        hintLabel="Welcome"
      />,
    );
    const darkButton = screen.getByRole("button", { name: "Begin Adventure" });
    expect(darkButton.style.background).toBe("rgb(220, 38, 38)");
    expect(darkButton.style.color).toBe("rgb(255, 255, 255)");
  });

  it("falls back to default primary button tokens when visual.accent is a CSS variable", () => {
    render(
      <SessionCanvasHero
        world={null}
        locale="en-US"
        onBegin={vi.fn()}
        beginLabel="Begin Adventure"
        hintLabel="Welcome"
      />,
    );
    const button = screen.getByRole("button", { name: "Begin Adventure" });
    expect(button.getAttribute("style")).toBeNull();
    expect(button.className).toContain("bg-primary");
    expect(button.className).toContain("text-primary-foreground");
  });
});
