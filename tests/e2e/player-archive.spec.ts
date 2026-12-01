import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  composerInput,
  ONBOARDING_VERSION,
  seedBrowserSettings,
  selectWorldByText,
  startGame,
  useServerWorlds,
} from "./helpers/player.js";

for (const storage of ["browser", "server"]) {
  test(`downloads the named ${storage} save as a player archive`, async ({
    page,
  }) => {
    await seedBrowserSettings(page, {
      "ui.locale": "en-US",
      "ui.onboardedVersion": ONBOARDING_VERSION,
    });
    if (storage === "server") await useServerWorlds(page);
    await page.goto("/session");
    await selectWorldByText(page, /Mistport|雾港/);
    const saveName = "First visit";
    await page
      .getByRole("textbox", { name: "Save name", exact: true })
      .fill(saveName);
    await startGame(
      page,
      page.getByRole("button", { name: "Start Game", exact: true }).first(),
    );
    await expect(composerInput(page)).toBeVisible();
    const id = new URL(page.url()).searchParams.get("sid");
    expect(id).toBeTruthy();
    try {
      await page.getByRole("button", { name: "Menu", exact: true }).click();
      await page
        .getByRole("button", { name: "Export save", exact: true })
        .click();
      const downloading = page.waitForEvent("download");
      await page
        .getByRole("dialog")
        .getByRole("button", { name: /download|export/i })
        .click();
      const file = await downloading;
      expect(file.suggestedFilename()).toMatch(/\.json$/);
      const archive = JSON.parse(await readFile(await file.path(), "utf8"));
      expect(archive).toMatchObject({
        format: "covel-player-archive",
        schemaVersion: 1,
        session: { id, metadata: { saveName } },
      });
    } finally {
      if (storage === "server")
        await page.request.delete(`/api/sessions/${id}`);
    }
  });
}
