import { test, expect } from "@playwright/test";
import {
  openAppSettings,
  seedAppSettings,
  selectWorldByText,
} from "./helpers/player.js";

test("the web proxy serves health and the bundled catalogs", async ({
  request,
}) => {
  const [health, worlds, plugins] = await Promise.all([
    request.get("/api/health"),
    request.get("/api/worlds"),
    request.get("/api/plugins"),
  ]);
  for (const response of [health, worlds, plugins])
    await expect(response).toBeOK();
  expect(await health.json()).toMatchObject({ status: "ok" });
  const { items: worldItems } = await worlds.json();
  expect(Array.isArray(worldItems)).toBe(true);
  expect(worldItems.length).toBeGreaterThan(0);
  for (const world of worldItems) {
    expect(world.id).toBeTruthy();
    expect(world.name).toBeTruthy();
  }
  const { items: pluginItems } = await plugins.json();
  expect(Array.isArray(pluginItems)).toBe(true);
  expect(pluginItems.length).toBeGreaterThan(0);
});

test("the root opens the world list and the selected world's preparation", async ({
  page,
}) => {
  const mistport = /^(雾港・裂潮纪|Mistport: The Riftide Chronicle)$/i;
  await seedAppSettings(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/session$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "选择一个世界", exact: true }),
  ).toBeVisible();
  await selectWorldByText(
    page,
    /雾港・裂潮纪|Mistport: The Riftide Chronicle/i,
  );
  await expect(
    page.getByRole("heading", { level: 1, name: mistport }),
  ).toBeVisible();
  await expect(
    page.getByTestId("start-panel").getByRole("button", {
      name: "开始游戏",
      exact: true,
    }),
  ).toBeEnabled();
});

test("developer mode exposes Debugger and the brand returns to the world list", async ({
  page,
}) => {
  await seedAppSettings(page);
  await page.goto("/session");
  const debugLink = page
    .getByRole("navigation", { name: "主导航", exact: true })
    .getByRole("button", { name: "调试", exact: true });
  await expect(debugLink).toHaveCount(0);
  await openAppSettings(page);
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "选项", exact: true }).click();
  await dialog.getByRole("switch", { name: "开发者模式", exact: true }).click();
  await page.keyboard.press("Escape");
  await debugLink.click();
  await expect(page).toHaveURL(/\/debug$/);
  await page.getByRole("link", { name: "Covel", exact: true }).click();
  await expect(page).toHaveURL(/\/session$/);
});
