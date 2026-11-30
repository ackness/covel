import { expect, test, type Page, type Route } from "@playwright/test";
import { createRecoveryFixture } from "./execution-recovery-fixtures.js";
import { seedDeveloperMode } from "./helpers/player.js";

async function navigateTopbar(page: Page, name: string, width: number) {
  if (width < 1024) {
    await page.getByRole("button", { name: "主导航", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name, exact: true })
      .click();
  } else {
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name, exact: true })
      .click();
  }
}

for (const width of [1512, 390]) {
  test(`cross-route plugin and lazy image navigation at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await seedDeveloperMode(page);
    const fixture = await createRecoveryFixture(page, "completed");
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // Delayed spec responses must settle before dispose() unroutes. Unrouting
    // empties the handler list; if another handler finishes meanwhile,
    // Playwright stops intercepting and continues the delayed request, whose
    // fulfill then throws "Route is already handled!".
    const pendingSpecs = new Set<Promise<void>>();
    let delaySpecs = true;
    const fulfillSpecs = async (route: Route) => {
      // Delay specs to exercise the gap between drawer mounting and discovery.
      if (delaySpecs) await new Promise((resolve) => setTimeout(resolve, 250));
      await route.fulfill({
        json: {
          left: [],
          message: [],
          right: [
            {
              pluginId: "review-gallery",
              specs: [
                {
                  id: "gallery",
                  label: "Review gallery",
                  icon: "image",
                  navTarget: "images",
                  alwaysRender: true,
                  view: {
                    component: "Text",
                    props: { content: "Gallery ready" },
                  },
                },
              ],
            },
          ],
        },
      });
    };
    await page.route("**/api/ui-specs?*", (route) => {
      const handled = fulfillSpecs(route);
      pendingSpecs.add(handled);
      return handled.finally(() => pendingSpecs.delete(handled));
    });
    await page.route(
      "**/api/sessions/*/plugin-data/review-gallery**",
      (route) => route.fulfill({ json: { items: [] } }),
    );
    try {
      await page.goto(`/session?sid=${fixture.id}`);
      await expect(page.getByTestId("game-composer")).toBeVisible();
      await navigateTopbar(page, "调试", width);
      await expect(page).toHaveURL(new RegExp(`/debug\\?sid=${fixture.id}`));
      const debuggerHeading = page.getByRole("heading", {
        name: "追踪检查器",
        exact: true,
      });
      await expect(debuggerHeading).toBeVisible();
      await navigateTopbar(page, "设置", width);
      await expect(
        page.getByRole("dialog", { name: "设置", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await navigateTopbar(page, "调试", width);
      await expect(debuggerHeading).toBeVisible();
      // There is no Images entry; the panel opens through its deep link.
      await page.goto(`/session?sid=${fixture.id}&panel=images`);
      await expect(
        page.getByRole("tab", { name: "Review gallery" }),
      ).toHaveAttribute("aria-selected", "true");
      expect(new URL(page.url()).searchParams.get("panel")).toBeNull();
      expect(errors).toEqual([]);
      expect(fixture.actions).toEqual([]);
    } finally {
      // Handler failures still reach Playwright through the returned promise;
      // this only waits for every delayed response before unrouting.
      delaySpecs = false;
      while (pendingSpecs.size) await Promise.allSettled([...pendingSpecs]);
      await fixture.dispose();
    }
  });
}

test("debugger navigation opens the selected session and resets the previous composer", async ({
  page,
}) => {
  await seedDeveloperMode(page);
  const first = await createRecoveryFixture(page, "completed");
  const second = await createRecoveryFixture(page, "completed");
  try {
    await page.goto(`/session?sid=${first.id}`);
    await expect(page.getByTestId("game-composer-input")).toBeVisible();
    await page
      .getByTestId("game-composer-input")
      .fill("Unsaved first-session draft");
    await navigateTopbar(page, "调试", 1280);
    await page.getByRole("button", { name: new RegExp(second.id) }).click();
    await expect(page).toHaveURL(new RegExp(`/debug\\?sid=${second.id}`));
    await navigateTopbar(page, "游戏", 1280);
    await expect(page).toHaveURL(new RegExp(`/session\\?sid=${second.id}`));
    await expect(page.getByTestId("game-composer-input")).toBeVisible();
    await expect(page.getByTestId("game-composer-input")).toHaveValue("");
    expect(first.actions).toEqual([]);
    expect(second.actions).toEqual([]);
  } finally {
    await first.dispose();
    await second.dispose();
  }
});
