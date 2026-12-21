import { render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  invalidateAllWorldRecords,
  primeWorldRecord,
} from "@/services/world-records.js";
import { WorldDocumentPanel } from "../world-document-panel.js";

vi.mock("@/services/data-service.js", () => ({
  getDataService: () => ({ getWorld: async () => null }),
}));

const world = {
  id: "world-a",
  name: "World A",
  description: "A short summary.",
  createdAt: "2026-01-01",
};

// The panel gets the summary and reads the lore from the full record.
function renderPanel(
  full: typeof world & Record<string, unknown>,
  locale?: string,
) {
  primeWorldRecord(full);
  const { lore: _lore, ...summary } = full;
  return render(<WorldDocumentPanel locale={locale} world={summary} />);
}

// The panel loads its Markdown renderer on first use and shows the source text
// until then. Load it first, so a test waits for a render, not for an import.
beforeAll(async () => {
  await Promise.all([import("react-markdown"), import("remark-gfm")]);
});
beforeEach(() => invalidateAllWorldRecords());

describe("WorldDocumentPanel", () => {
  it("renders public lore markdown returned by the world API", async () => {
    const { container } = renderPanel({
      ...world,
      lore: "## Greyreed\n\nA village by the marsh.\n\n## Opening\n\nRain.",
    });
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Opening" })).toBeTruthy(),
    );
    expect(container.textContent).toContain("A village by the marsh.");
  });

  it("shows the lore of the session's language edition", async () => {
    const { container } = renderPanel(
      {
        ...world,
        locale: "zh-CN",
        lore: "## 灰苇\n\n沼泽边的村子。",
        metadata: {
          localizedText: {
            lore: {
              "en-US": "## Greyreed\n\nA village by the marsh.",
            },
          },
        },
      },
      "en-US",
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Greyreed" })).toBeTruthy(),
    );
    expect(container.textContent).not.toContain("沼泽");
    expect(container.textContent).toContain("A village by the marsh.");
  });

  it("falls back to the summary when public lore is empty", () => {
    const { container } = renderPanel({
      ...world,
      lore: "   \n  ",
    });
    expect(container.textContent).toContain("A short summary.");
  });

  it("renders the parent session's bound R lore even after global world moves to R2, and renders R2 for a Trial-R2 child", async () => {
    // Global catalog has already moved to revision R2.
    primeWorldRecord({
      ...world,
      currentRevisionId: "rev_r2",
      lore: "## Global R2\n\nGLOBAL_R2_LORE_MARKER",
    });
    const summary = {
      ...world,
      currentRevisionId: "rev_r2",
    };

    const parentView = render(
      <WorldDocumentPanel
        world={summary}
        locale="en-US"
        boundWorld={{
          id: world.id,
          worldRevisionId: "rev_r1",
          name: "World A",
          description: "R1 summary.",
          lore: "## Bound R1\n\nBOUND_R1_LORE_MARKER",
          locale: "en-US",
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Bound R1" })).toBeTruthy(),
    );
    expect(parentView.container.textContent).toContain("BOUND_R1_LORE_MARKER");
    expect(parentView.container.textContent).not.toContain(
      "GLOBAL_R2_LORE_MARKER",
    );
    parentView.unmount();

    const childView = render(
      <WorldDocumentPanel
        world={summary}
        locale="en-US"
        boundWorld={{
          id: world.id,
          worldRevisionId: "rev_r2",
          name: "World A",
          description: "R2 summary.",
          lore: "## Trial R2\n\nTRIAL_R2_LORE_MARKER",
          locale: "en-US",
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Trial R2" })).toBeTruthy(),
    );
    expect(childView.container.textContent).toContain("TRIAL_R2_LORE_MARKER");
    expect(childView.container.textContent).not.toContain(
      "BOUND_R1_LORE_MARKER",
    );
  });
});
