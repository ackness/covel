import { expect, test } from "@playwright/test";
import {
  ONBOARDING_VERSION,
  composerInput,
  seedBrowserSettings,
  selectWorldByText,
  startGame,
  useServerWorlds,
} from "./helpers/player.js";

for (const appearance of [
  "panel",
  "book",
  "stage",
  "paper",
  "modern",
  "abyss",
  "aurora",
]) {
  test(`snapshots and forks fit the ${appearance} style on desktop and mobile`, async ({
    page,
  }) => {
    const localSave = appearance === "panel";
    if (!localSave) await useServerWorlds(page);
    await seedBrowserSettings(page, {
      "ui.appearance": appearance,
      "ui.locale": "en-US",
      "ui.onboardedVersion": ONBOARDING_VERSION,
    });
    await page.goto("/session");
    if (appearance === "stage") {
      await page.getByRole("button", { name: /Mistport/ }).click();
      await page.getByRole("button", { name: "Enter", exact: true }).click();
    } else {
      await selectWorldByText(page, /Mistport|雾港/);
    }
    await startGame(
      page,
      page.getByRole("button", { name: /^Start Game$/i }).first(),
    );
    await expect(composerInput(page)).toBeVisible();
    const original = new URL(page.url()).searchParams.get("sid");
    expect(original).toBeTruthy();

    const dialog = page.getByRole("dialog", { name: "Snapshots and forks" });
    const openSnapshots = async () => {
      await page.getByRole("button", { name: "Menu", exact: true }).click();
      await page.getByRole("button", { name: "Snapshots and forks…" }).click();
      await expect(dialog).toBeVisible();
    };
    await openSnapshots();
    const save = dialog.getByRole("button", { name: "Save snapshot" });
    for (const width of [1440, 360]) {
      await page.setViewportSize({ width, height: 640 });
      await expect(dialog).toBeInViewport({ ratio: 1 });
      await expect(save).toBeInViewport();
      await expect(
        dialog.getByRole("button", { name: "Close" }),
      ).toBeInViewport();
    }
    await save.click();
    await expect(dialog.getByText("Manual snapshot")).toBeVisible();
    await dialog
      .getByRole("button", { name: /^Fork and open Manual snapshot/ })
      .click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("sid"))
      .not.toBe(original);
    const child = new URL(page.url()).searchParams.get("sid");
    expect(child).toBeTruthy();
    await expect(composerInput(page)).toBeVisible();

    if (localSave) await page.reload();
    await openSnapshots();
    await expect(dialog.getByText("Fork snapshot")).toBeVisible();
    await page.goto(`/session?sid=${original}`);
    await expect(composerInput(page)).toBeVisible();
    await openSnapshots();
    await expect(dialog.getByText("Manual snapshot")).toBeVisible();
    await expect(dialog.getByText("Fork snapshot")).toHaveCount(0);
  });
}
