import { expect, test } from "@playwright/test";
import {
  ONBOARDING_VERSION,
  openCustomStart,
  seedBrowserSettings,
} from "./helpers/player.js";

const THEMES = [
  { appearance: "panel", scheme: "dark" },
  { appearance: "book", scheme: "light" },
  { appearance: "aurora", scheme: "dark" },
] as const;

const LONG_LORE = Array.from(
  { length: 260 },
  (_, index) =>
    `## Section ${index + 1}\nDetailed setting lore line ${index + 1} covering harbor tides, factions, and rules for the long-document layout test.`,
).join("\n\n");

for (const { appearance, scheme } of THEMES) {
  test(`session prep stays usable with 26+ plugins and long lore in ${appearance} (${scheme})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.appearance": appearance,
      "ui.scheme": scheme,
      "ui.locale": "zh-CN",
      "ui.developerView": true,
    });

    // Supply a catalog with 26+ plugins (extending real plugins if fewer).
    await page.route("**/api/plugins", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        items: Record<string, unknown>[];
      };
      const items = [...body.items];
      const template = items[0] ?? {};
      for (let i = items.length; i < 28; i += 1) {
        items.push({
          ...template,
          id: `fixture-extra-plugin-${i}`,
          displayName: `扩展测试插件 ${i}`,
          description: `用于验收长插件列表与容器网格排版的测试插件 #${i}。`,
          kind: "plugin",
          tags: [i % 2 === 0 ? "gameplay" : "ui", "fixture"],
          runtimes: [
            {
              id: `fixture-extra-plugin-${i}/agent`,
              stage: "post-turn",
              runtimeType: "agent",
              execution: "sync",
              trigger: { type: "auto" },
              turnCompletion: { mode: "await" },
              outputKind: "system",
              tags: [],
            },
          ],
          tools: [],
          userSettings: [],
        });
      }
      await route.fulfill({ json: { items } });
    });

    const longWorldName = `长文档与多插件验收世界`;
    const worldFixture = {
      id: "prep-layout-fixture",
      name: longWorldName,
      description:
        "用于验收开局准备页搜索、吸顶工具栏、长文档编辑器与多主题圆角。",
      lore: LONG_LORE,
      tags: ["dark-fantasy", "mystery", "layout-test"],
      locale: "zh-CN",
      createdAt: "2026-01-01T00:00:00.000Z",
      metadata: {
        source: "server-store",
        pluginPitch: {
          label: "多插件布局验收",
          description: "检验无剧透玩法说明与画廊区，不重复顶部简介。",
        },
      },
      dimensions: { status: { name: "Status", schema: {}, initialValue: {} } },
    };

    await page.route("**/api/worlds", (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          json: {
            items: [
              {
                id: worldFixture.id,
                name: worldFixture.name,
                description: worldFixture.description,
                tags: worldFixture.tags,
                locale: worldFixture.locale,
                createdAt: worldFixture.createdAt,
                metadata: worldFixture.metadata,
              },
            ],
          },
        });
      }
      return route.continue();
    });
    await page.route(`**/api/worlds/${worldFixture.id}`, (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({ json: worldFixture });
      }
      return route.continue();
    });
    await page.route(`**/api/worlds/${worldFixture.id}/overlay`, (route) =>
      route.fulfill({ status: 404, json: { error: "Not found" } }),
    );
    await page.route(`**/api/worlds/${worldFixture.id}/gallery`, (route) =>
      route.fulfill({ json: { items: [] } }),
    );
    await page.route(`**/api/worlds/${worldFixture.id}/plugin-plan`, (route) =>
      route.fulfill({
        json: {
          worldId: worldFixture.id,
          selectedPackId: "world-default",
          packs: [
            {
              id: "world-default",
              label: "多插件布局验收",
              description: "用于检验模式卡片圆角与等高排版。",
              reason: "覆盖传统叙事与扩展插件组合。",
              source: "world",
              tags: ["dark-fantasy", "mystery"],
              requested: ["narrator"],
              excluded: [],
            },
          ],
          selection: {
            requestedPluginIds: ["narrator"],
            excludedPluginIds: [],
            requiredContracts: [],
            requiredDataContracts: [],
          },
          diagnostics: [],
        },
      }),
    );
    await page.route(
      `**/api/worlds/${worldFixture.id}/world-data/preflight`,
      (route) =>
        route.fulfill({
          json: {
            imported: false,
            planned: 0,
            targets: [],
            diagnostics: [],
          },
        }),
    );
    await page.route("**/api/health", async (route) => {
      const response = await route.fetch();
      const health = (await response.json()) as {
        storage?: { data?: Record<string, unknown> };
      };
      await route.fulfill({
        json: {
          ...health,
          storage: {
            ...health.storage,
            data: { ...health.storage?.data, frontendMode: "remote" },
          },
        },
      });
    });

    await page.goto("/session");
    await page
      .locator("article")
      .filter({ hasText: longWorldName })
      .getByRole("button", { name: "进入" })
      .click();

    await expect(
      page.getByRole("heading", { level: 1, name: longWorldName }),
    ).toBeVisible();

    // Open Custom Start: plugin search is immediately usable without opening Advanced first.
    await openCustomStart(page);

    // Open long world document and verify comfortable height (> 40% viewport) + truncation note.
    await page.getByRole("button", { name: /世界文档/ }).click();
    const loreEditor = page.getByRole("textbox", { name: "世界文档" });
    await expect(loreEditor).toBeVisible();
    const editorBox = await loreEditor.boundingBox();
    expect(editorBox?.height ?? 0).toBeGreaterThanOrEqual(420);
    await expect(page.getByRole("note")).toBeVisible();
    // Collapse world document again before testing the plugin list.
    await page.getByRole("button", { name: /世界文档/ }).click();

    // Search immediately from the sticky toolbar -> auto-opens Advanced and filters.
    const search = page.getByRole("searchbox", { name: /搜索插件/ });
    await expect(search).toBeVisible();
    const advanced = page.getByTestId("advanced-plugin-settings");
    await search.fill("绝对不存在的插件关键词");
    await expect(advanced).toHaveAttribute("open", "");
    await expect(page.getByText("没有匹配的插件")).toBeVisible();

    // One-click reset restores all 28+ plugins.
    await page.getByRole("button", { name: "清除搜索和标签" }).last().click();
    await expect(advanced.locator("[data-plugin-id]").first()).toBeVisible();
    expect(
      await advanced.locator("[data-plugin-id]").count(),
    ).toBeGreaterThanOrEqual(28);

    // Every badge/metadata chip on plugin rows is at least 10px for CJK legibility.
    const minBadgePx = await advanced
      .locator("[data-plugin-id]")
      .first()
      .evaluate((row) => {
        const sizes = [...row.querySelectorAll("div, span, button")]
          .filter((el) => el.childElementCount === 0 && el.textContent?.trim())
          .map((el) => Number.parseFloat(getComputedStyle(el).fontSize))
          .filter((size) => Number.isFinite(size) && size > 0);
        return sizes.length > 0 ? Math.min(...sizes) : 0;
      });
    expect(minBadgePx).toBeGreaterThanOrEqual(10);

    // Check zero horizontal overflow at 1024px, 1280px, and 1600px widths.
    for (const width of [1024, 1280, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => {
        const scroller = document.querySelector(
          "main .overflow-y-auto",
        ) as HTMLElement | null;
        return scroller ? scroller.scrollWidth - scroller.clientWidth : 0;
      });
      expect(overflow).toBeLessThanOrEqual(1);
    }

    // Scroll down near the bottom of the long list and collapse via the sticky header.
    await page
      .getByRole("button", { name: "收起插件列表" })
      .scrollIntoViewIfNeeded();
    await expect(search).toBeInViewport();
    await page.getByRole("button", { name: /加载的插件/ }).click();
    await expect(
      page.getByRole("button", { name: /加载的插件/ }),
    ).toBeInViewport();
  });
}
