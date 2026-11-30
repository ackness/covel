import { expect, test } from "@playwright/test";
import { ONBOARDING_VERSION, seedBrowserSettings } from "./helpers/player.js";
import { mockCatalog } from "./helpers/world-catalog.js";

const worldLayouts = [
  { appearance: "stage", layout: "showcase" },
  { appearance: "modern", layout: "covers" },
  { appearance: "panel", layout: "cards" },
  { appearance: "book", layout: "list" },
] as const;

for (const { appearance, layout } of worldLayouts) {
  test(`${layout} keeps a long library usable at desktop and phone widths`, async ({
    page,
  }) => {
    const longName = `ExtremelyLongWorldName${"WithoutSpaces".repeat(6)}`;
    const catalog = Array.from({ length: 9 }, (_, index) => ({
      id: `layout-world-${index}`,
      name: index === 0 ? longName : `Layout world ${index}`,
      description: "A world used to exercise the layout.",
      metadata: { cover: "media/gallery/cover.webp" },
      createdAt: new Date(Date.UTC(2026, 0, 9 - index)).toISOString(),
    }));
    await mockCatalog(page, () => catalog);
    await page.route("**/api/worlds/*/gallery/gallery/cover.webp", (route) =>
      route.fulfill({ status: 404 }),
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.appearance": appearance,
      "ui.locale": "en-US",
    });
    await page.goto("/session");
    await expect(page.locator("html")).toHaveAttribute(
      "data-world-list",
      layout,
    );
    const surface = page.locator(
      layout === "showcase" ? ".ui-world-showcase" : ".ui-world-select",
    );
    const items = surface.locator(
      layout === "showcase" ? ".ui-world-thumb" : "article",
    );
    await expect(items).toHaveCount(catalog.length);
    await expect(surface.locator("img").first()).toHaveAttribute(
      "src",
      "/visuals/backgrounds/studio-shell.webp",
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 360, height: 760 });
    await expect
      .poll(() =>
        surface.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        ),
      )
      .toBeLessThanOrEqual(1);

    if (layout === "showcase") {
      const rail = surface.locator(".ui-world-rail");
      await expect(rail).toHaveCSS("scroll-behavior", "auto");
      const first = items.first();
      const last = items.last();
      expect((await first.boundingBox())?.height).toBe(
        (await last.boundingBox())?.height,
      );
      await page.getByRole("button", { name: "All worlds (9)" }).click();
      const dialog = page.getByRole("dialog", { name: "All worlds (9)" });
      await dialog.getByRole("searchbox").fill("Layout world 8");
      await dialog.getByRole("button", { name: "Layout world 8" }).click();
      await expect(last).toHaveAttribute("aria-pressed", "true");
      await expect(last).toBeInViewport();
    } else {
      await surface.getByRole("searchbox").fill("Layout world 8");
      await expect(items).toHaveCount(1);
      await expect(items.first()).toContainText("Layout world 8");
    }
  });
}
