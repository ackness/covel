import { expect, test, type Locator } from "@playwright/test";
import { createRecoveryFixture } from "./execution-recovery-fixtures.js";
import { ONBOARDING_VERSION, seedBrowserSettings } from "./helpers/player.js";

async function expectWithinViewport(dialog: Locator) {
  await expect
    .poll(() =>
      dialog.evaluate((element) => {
        const { top, right, bottom, left } = element.getBoundingClientRect();
        return (
          top >= 0 && left >= 0 && right <= innerWidth && bottom <= innerHeight
        );
      }),
    )
    .toBe(true);
  await expect(dialog).toBeInViewport({ ratio: 1 });
}

test("built-in themes keep notification history inside the viewport", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await seedBrowserSettings(page, {
    "ui.onboardedVersion": ONBOARDING_VERSION,
    "ui.locale": "en-US",
    "ui.appearance": "panel",
  });
  await page.goto("/session");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "panel");

  const noticeModule = "/src/lib/notice-center.ts";
  await page.evaluate(async (path) => {
    const { pushNotice } = (await import(
      path
    )) as typeof import("../../apps/web/src/lib/notice-center.js");
    for (let index = 1; index <= 20; index += 1) {
      pushNotice({
        key: `history-${index}`,
        kind: "toast",
        tone: "info",
        title: `History entry ${index}`,
        quiet: true,
      });
    }
  }, noticeModule);

  const settingsModule = "/src/settings/store.ts";
  const bell = page.getByRole("button", {
    name: "Notifications",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Notifications" });

  for (const theme of [
    "panel",
    "book",
    "stage",
    "paper",
    "modern",
    "abyss",
    "aurora",
  ]) {
    await page.setViewportSize({ width: 1280, height: 900 });
    if (theme !== "panel") {
      await page.evaluate(
        async ([path, nextTheme]) => {
          const { getSettings } = (await import(
            path
          )) as typeof import("../../apps/web/src/settings/store.js");
          await getSettings().set("ui.appearance", nextTheme);
        },
        [settingsModule, theme] as const,
      );
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    }

    await bell.click();
    await expect(
      dialog.getByText("History entry 20", { exact: true }),
    ).toBeVisible();
    await expectWithinViewport(dialog);

    await page.setViewportSize({ width: 1280, height: 320 });
    await expectWithinViewport(dialog);
    await dialog.hover();
    await page.mouse.wheel(0, 2000);
    await expect(
      dialog.getByText("History entry 1", { exact: true }),
    ).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(bell).toBeFocused();

    await page.setViewportSize({ width: 320, height: 160 });
    await bell.click();
    await expectWithinViewport(dialog);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  }
});

test("Panel keeps the bell accessible with the session sidebar open", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1548, height: 900 });
  const fixture = await createRecoveryFixture(page, "interrupted");
  try {
    await page.goto(`/session?sid=${fixture.id}`);
    const sidebar = page.getByRole("button", { name: "侧栏", exact: true });
    await expect(sidebar).toHaveAttribute("aria-pressed", "true");
    const notice = page.getByTestId("notice-execution-recovery");
    await notice.getByRole("button", { name: "先收起" }).click();
    await expect(notice).toBeHidden();

    await page.getByRole("button", { name: /^通知，/ }).click();
    const dialog = page.getByRole("dialog", { name: "通知", exact: true });
    await expectWithinViewport(dialog);
    await dialog.getByRole("button", { name: /上一回合没有完成/ }).click();
    await expect(notice).toBeFocused();
    await expect(dialog).toBeHidden();
  } finally {
    await fixture.dispose();
  }
});
