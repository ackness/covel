import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PlayerStatusMeters } from "../player-status.js";

afterEach(cleanup);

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
