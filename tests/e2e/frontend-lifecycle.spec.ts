import { expect, test } from "@playwright/test";
import { seedAppSettings } from "./helpers/player.js";

test("browser world edits and cascading deletion survive reload without a server world", async ({
  page,
}) => {
  const worldId = `review-local-world-${crypto.randomUUID()}`;
  const sessionId = `review-local-session-${crypto.randomUUID()}`;
  const worldName = `Review local world ${worldId}`;
  await seedAppSettings(page);
  await page.goto("/session");
  await expect(page.locator("article").first()).toBeVisible();
  await page.evaluate(
    async ({ worldId, sessionId, worldName }) => {
      const modulePath = "/src/services/data-service.ts";
      const { getDataService } = await import(modulePath);
      const ds = getDataService();
      await ds.saveGeneratedWorld({
        id: worldId,
        name: worldName,
        description: "Synthetic lifecycle fixture",
        dimensions: {
          geography: {
            name: "Geography",
            schema: {
              type: "object",
              properties: {
                overview: { type: "string" },
                regions: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      description: { type: "string" },
                      climate: { type: "string" },
                    },
                    required: ["name", "description", "climate"],
                    additionalProperties: false,
                  },
                },
              },
              additionalProperties: false,
            },
            initialValue: {
              overview: "Original overview",
              regions: [
                {
                  name: "Harbor",
                  description: "A quiet harbor",
                  climate: "Mild",
                },
              ],
            },
          },
        },
        createdAt: "2026-01-01T00:00:00Z",
      });
      await ds.createSession(worldId, sessionId);
    },
    { worldId, sessionId, worldName },
  );
  await page.reload();
  const card = page.locator("article").filter({ hasText: worldName });
  await card.getByRole("button", { name: "查看详情" }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  // The editor opens on the JSON definitions tab; the template form is a tab.
  await page.getByRole("tab", { name: "地理" }).click();
  await page
    .locator("#world-geography-overview")
    .fill("Edited browser overview");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: worldName, exact: true }),
  ).toBeVisible();
  await page.reload();
  await card.getByRole("button", { name: "查看详情" }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByRole("tab", { name: "地理" }).click();
  await expect(page.locator("#world-geography-overview")).toHaveValue(
    "Edited browser overview",
  );
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "删除世界", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "删除", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "选择一个世界", exact: true }),
  ).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(page.locator("article").first()).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(
    await page.evaluate(async (sessionId) => {
      const modulePath = "/src/services/data-service.ts";
      const { getDataService } = await import(modulePath);
      return getDataService().getSession(sessionId);
    }, sessionId),
  ).toBeNull();
});

test("portrait replacement reaches the runtime and survives a browser checkpoint reload", async ({
  page,
}) => {
  const worldId = `review-portrait-world-${crypto.randomUUID()}`;
  const sessionId = `review-portrait-session-${crypto.randomUUID()}`;
  const worldName = `Portrait review ${worldId}`;
  await seedAppSettings(page);
  await page.goto("/session");
  await expect(page.locator("article").first()).toBeVisible();
  const seeded = await page.evaluate(
    async ({ worldId, sessionId, worldName }) => {
      const dataPath = "/src/services/data-service.ts";
      const apiPath = "/src/services/api.ts";
      const { getDataService, getSessionWorkspace } = await import(dataPath);
      const { postPluginRpc } = await import(apiPath);
      const ds = getDataService();
      await ds.saveGeneratedWorld({
        id: worldId,
        name: worldName,
        description: "Synthetic media test",
        createdAt: "2026-01-01T00:00:00Z",
      });
      await ds.createSession(worldId, sessionId, ["character-blueprint"]);
      return getSessionWorkspace().run(sessionId, "seed-presence", () =>
        postPluginRpc(sessionId, {
          kind: "runtime",
          pluginId: "character-blueprint",
          runtimeId: "character-blueprint/presence",
          payload: {
            presence: {
              schemaVersion: 1,
              characterId: "review-hero",
              displayName: "Review hero",
            },
          },
        }),
      );
    },
    { worldId, sessionId, worldName },
  );
  expect(seeded.status).toBe("ok");
  await page.goto(`/session?sid=${sessionId}`);
  const portraits = page.getByRole("tab", { name: "立绘", exact: true });
  await portraits.click();
  await expect(page.getByText("Review hero", { exact: true })).toBeVisible();
  const rpc = page.waitForResponse(
    (response) =>
      response.url().endsWith("/plugin-rpc") &&
      response.request().method() === "POST",
  );
  await page.locator('input[type="file"]').setInputFiles({
    name: "review-portrait.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  expect((await (await rpc).json()).status).toBe("ok");
  await expect(
    page.getByRole("img", { name: "Review hero", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async (sessionId) => {
        const dataPath = "/src/services/storage/browser-vault.ts";
        const { BrowserVault } = await import(dataPath);
        const vault = new BrowserVault();
        try {
          const checkpoint = await vault.getCheckpoint(sessionId);
          return !!checkpoint?.pluginData.find(
            (row: { key: string; value?: { avatar?: unknown } }) =>
              row.key === "review-hero",
          )?.value?.avatar;
        } finally {
          vault.close();
        }
      }, sessionId),
    )
    .toBe(true);
  await page.reload();
  await portraits.click();
  const portrait = page.getByRole("img", { name: "Review hero", exact: true });
  await expect(portrait).toBeVisible();
  await expect
    .poll(() =>
      portrait.evaluate((node) => (node as HTMLImageElement).naturalWidth),
    )
    .toBe(1);
});
