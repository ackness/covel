import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  ONBOARDING_VERSION,
  composerInput,
  seedBrowserSettings,
  selectWorldByText,
  startGame,
  useServerWorlds,
} from "./helpers/player.js";

async function expectSnapshotDialogFitsViewports(page: Page, dialog: Locator) {
  const save = dialog.getByRole("button", { name: "Save snapshot" });
  for (const width of [1440, 360]) {
    await page.setViewportSize({ width, height: 640 });
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        dialog
          .locator("p[id]")
          .first()
          .evaluate(
            (description) =>
              description.getBoundingClientRect().bottom <=
              description.parentElement!.getBoundingClientRect().bottom,
          ),
      )
      .toBe(true);
    await expect(save).toBeInViewport();
    await expect(
      dialog.getByRole("button", { name: "Close" }),
    ).toBeInViewport();
  }
  return save;
}

// Run the full snapshot/fork/lineage/switch flow across local (panel) and
// server-world (stage) layouts instead of repeating 7 full session boots.
for (const appearance of ["panel", "stage"]) {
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
    const save = await expectSnapshotDialogFitsViewports(page, dialog);
    await save.click();
    await expect(dialog.getByText("Manual snapshot")).toBeVisible();
    await expect(
      dialog.getByText("Turn 0", { exact: true }).first(),
    ).toBeVisible();
    await dialog
      .getByRole("button", { name: /^Select Manual snapshot/ })
      .click();
    const confirmation = page.getByRole("dialog", { name: "Confirm fork" });
    const nameInput = confirmation.getByRole("textbox", { name: "Save name" });
    await expect(nameInput).toHaveValue(
      `Original save ${original!.slice(-8)}-Fork-1`,
    );
    await confirmation
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("sid"))
      .toBe(original);
    await dialog
      .getByRole("button", { name: /^Select Manual snapshot/ })
      .click();
    await nameInput.fill("A different path");
    await confirmation
      .getByRole("button", { name: "Fork and open", exact: true })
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
    const originalName = `Original save ${original!.slice(-8)}`;
    await expect(
      dialog.getByText(`Forked from ${originalName} at Turn 0`),
    ).toBeVisible();
    await dialog
      .getByRole("button", { name: "View this world’s saves" })
      .click();
    const settings = page.getByTestId("session-settings-drawer");
    await expect(
      settings.getByText(`Forked from ${originalName} at Turn 0`),
    ).toBeVisible();
    await settings
      .getByRole("button", { name: new RegExp(`Switch.*${originalName}`, "i") })
      .click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("sid"))
      .toBe(original);
    await expect(composerInput(page)).toBeVisible();
    await openSnapshots();
    await expect(dialog.getByText("Manual snapshot")).toBeVisible();
    await expect(dialog.getByText("Fork snapshot")).toHaveCount(0);
    if (localSave) {
      await page.goto("/session");
      await selectWorldByText(page, /Mistport|雾港/);
      const history = page.getByRole("button", { name: /Saved games/ });
      await history.click();
      await page
        .getByRole("button", { name: `Rename ${originalName}`, exact: true })
        .click();
      const name = "Before the storm";
      const saves = page.locator("#session-history-content");
      await saves.getByRole("textbox", { name: "Save name" }).fill(name);
      await saves.getByRole("button", { name: "Save", exact: true }).click();
      const origin = page.getByText(`Forked from ${name} at Turn 0`);
      await expect(origin).toBeVisible();
      await page.reload();
      await history.click();
      await expect(origin).toBeVisible();
    }
  });
}

test("snapshot dialog fits desktop and mobile viewports across remaining built-in styles", async ({
  page,
}) => {
  await useServerWorlds(page);
  await seedBrowserSettings(page, {
    "ui.appearance": "book",
    "ui.locale": "en-US",
    "ui.onboardedVersion": ONBOARDING_VERSION,
  });
  await page.goto("/session");
  await selectWorldByText(page, /Mistport|雾港/);
  await startGame(
    page,
    page.getByRole("button", { name: /^Start Game$/i }).first(),
  );
  await expect(composerInput(page)).toBeVisible();

  const dialog = page.getByRole("dialog", { name: "Snapshots and forks" });
  const openSnapshots = async () => {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("button", { name: "Snapshots and forks…" }).click();
    await expect(dialog).toBeVisible();
  };

  for (const appearance of ["book", "paper", "modern", "abyss", "aurora"]) {
    if (appearance !== "book") {
      await page.evaluate((nextAppearance) => {
        const stored = JSON.parse(
          localStorage.getItem("covel:settings") ?? "{}",
        );
        stored.entries = {
          ...stored.entries,
          "ui.appearance": nextAppearance,
        };
        localStorage.setItem("covel:settings", JSON.stringify(stored));
      }, appearance);
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        appearance,
      );
      await expect(composerInput(page)).toBeVisible();
    }
    await openSnapshots();
    await expectSnapshotDialogFitsViewports(page, dialog);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toBeHidden();
  }
});
