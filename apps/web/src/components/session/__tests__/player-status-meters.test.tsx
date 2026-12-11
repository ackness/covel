import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  METER_TREND_MS,
  MeterBar,
  PlayerStatusMeters,
} from "../player-status.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("PlayerStatusMeters", () => {
  it("wraps 4 meters into grid-cols-2 instead of crushing labels into 4 narrow columns", () => {
    const { container } = render(
      <PlayerStatusMeters
        layout="columns"
        status={{
          name: "Hero",
          meters: [
            { id: "hp", label: "Health", value: 80, min: 0, max: 100 },
            { id: "mp", label: "Mana", value: 40, min: 0, max: 50 },
            { id: "stamina", label: "Stamina", value: 70, min: 0, max: 100 },
            { id: "san", label: "Sanity", value: 90, min: 0, max: 100 },
          ],
          readouts: [],
          items: [],
        }}
      />,
    );
    const grid = container.querySelector(".ui-status-meters");
    expect(grid?.className).toContain("grid-cols-2");
    expect(grid?.getAttribute("style")).toBeNull();
    expect(screen.getAllByRole("meter")).toHaveLength(4);
  });
});

describe("MeterBar trend", () => {
  const meter = (value: number) => ({
    label: "Health",
    value,
    min: 0,
    max: 100,
  });

  it("marks the direction of a change briefly, never on mount", () => {
    vi.useFakeTimers();
    const { rerender } = render(<MeterBar meter={meter(50)} />);
    const bar = screen.getByRole("meter");
    expect(bar.hasAttribute("data-trend")).toBe(false);

    rerender(<MeterBar meter={meter(70)} />);
    expect(bar.getAttribute("data-trend")).toBe("up");
    // Compared with the last value, not the first: 60 is still above 50.
    rerender(<MeterBar meter={meter(60)} />);
    expect(bar.getAttribute("data-trend")).toBe("down");

    act(() => vi.advanceTimersByTime(METER_TREND_MS));
    expect(bar.hasAttribute("data-trend")).toBe(false);
  });
});
