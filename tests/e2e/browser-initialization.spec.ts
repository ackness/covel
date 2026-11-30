import { expect, test, type Page } from "@playwright/test";
import { openAppSettings, seedAppSettings } from "./helpers/player.js";
import { mockCatalog } from "./helpers/world-catalog.js";

async function worldLibrary(page: Page) {
  return page.evaluate(async () => {
    const path = "/src/services/data-service.ts";
    const { getDataService } = await import(path);
    return getDataService().listWorlds();
  });
}

test("concurrent first visits share the catalog and deleting them survives both tabs reloading", async ({
  page,
  context,
}) => {
  const catalog = ["harbor", "academy", "relay"].map((id) => ({
    id: `initialization-${id}`,
    name: `Catalog ${id}`,
    description: "Synthetic initialization fixture",
    createdAt: "2026-01-01T00:00:00.000Z",
  }));
  await mockCatalog(context, () => catalog);
  const second = await context.newPage();
  await seedAppSettings(page);
  await seedAppSettings(second);
  await Promise.all([page.goto("/session"), second.goto("/session")]);
  await expect(page.locator("article").first()).toBeVisible();
  await expect(second.locator("article").first()).toBeVisible();
  const [firstWorlds, secondWorlds] = await Promise.all([
    worldLibrary(page),
    worldLibrary(second),
  ]);
  expect(firstWorlds.map((world) => world.id).sort()).toEqual(
    catalog.map((world) => world.id).sort(),
  );
  expect(secondWorlds.map((world) => world.id).sort()).toEqual(
    firstWorlds.map((world) => world.id).sort(),
  );
  await page.evaluate(
    async (ids) => {
      const path = "/src/services/data-service.ts";
      const { getDataService } = await import(path);
      for (const id of ids) await getDataService().deleteWorld(id);
    },
    firstWorlds.map((world) => world.id),
  );
  await Promise.all([page.reload(), second.reload()]);
  expect(await worldLibrary(page)).toEqual([]);
  expect(await worldLibrary(second)).toEqual([]);

  await second.evaluate(async () => {
    const path = "/src/services/data-service.ts";
    const { getDataService } = await import(path);
    await getDataService().createWorld("New user world", "Synthetic fixture");
  });
  await page.reload();
  expect((await worldLibrary(page)).map((world) => world.name)).toEqual([
    "New user world",
  ]);
  await second.close();
});

test("a replacement adds a fifth local world until the player resets browser game data", async ({
  page,
}) => {
  const fixtures = ["harbor", "academy", "tower", "relay", "train"].map(
    (id) => ({
      id: `refresh-${id}`,
      name: `Catalog ${id}`,
      description: "Synthetic catalog fixture",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  let catalog = fixtures.slice(0, 4);
  await mockCatalog(page, () => catalog);

  await seedAppSettings(page);
  await page.goto("/session");
  await expect(page.locator("article")).toHaveCount(4);
  catalog = [...fixtures.slice(0, 3), fixtures[4]!];
  await page.reload();
  await expect(page.locator("article")).toHaveCount(5);
  const draftWorldId = catalog[0]!.id;
  await page.evaluate(async (worldId) => {
    const path = "/src/services/app-kv-store.ts";
    const { setWorldOverlay } = await import(path);
    await setWorldOverlay(worldId, {
      lore: "Old draft",
      updatedAt: new Date().toISOString(),
    });
  }, draftWorldId);

  await openAppSettings(page);
  await page.getByRole("button", { name: "导入、备份与重置" }).click();
  const resetName = "重置浏览器游戏数据";
  await page.getByRole("button", { name: resetName }).click();
  const confirmation = page.getByRole("dialog", { name: resetName });
  await confirmation.getByRole("button", { name: "取消" }).click();
  expect(await worldLibrary(page)).toHaveLength(5);
  await page.getByRole("button", { name: resetName }).click();
  await Promise.all([
    page.waitForEvent("load"),
    confirmation.getByRole("button", { name: resetName }).click(),
  ]);
  await expect(page.locator("article")).toHaveCount(4);
  expect((await worldLibrary(page)).map(({ id }) => id).sort()).toEqual(
    catalog.map(({ id }) => id).sort(),
  );
  expect(
    await page.evaluate(async (worldId) => {
      const path = "/src/services/app-kv-store.ts";
      const { getWorldOverlay } = await import(path);
      return getWorldOverlay(worldId);
    }, draftWorldId),
  ).toBeNull();
});
