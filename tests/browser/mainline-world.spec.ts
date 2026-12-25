import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  selectRadixOption,
  startDemoGame,
  toggleColorMode,
  waitForState,
} from "./harness.ts";

async function startWorldWithComposer(page: Page, world: string, intro: string): Promise<void> {
  await page.locator('[data-slot="world-selector"] button', { hasText: world }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const beforeProse = await page.locator(".story .prose").count();
  const form = page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill(intro);
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(
    ({ expectedProse, expectedText }: { expectedProse: number; expectedText: string }) => {
      if (document.documentElement.dataset.state !== "idle") return false;
      if (document.querySelectorAll(".story .prose").length <= expectedProse) return false;
      const said = [...document.querySelectorAll(".story .said-text")].map((node) => node.textContent ?? "");
      return said.at(-1) === expectedText;
    },
    { expectedProse: beforeProse, expectedText: intro },
  );
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function makeTidewatchPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-b5-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "tidewatch");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Tidewatch", zh: "\u5b88\u6f6e\u6e2f" },
      summary: { en: "A harbor ruled by bells.", zh: "\u949f\u58f0\u652f\u914d\u7684\u6e2f\u53e3\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.sheet", "official.plot"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.sheet": {
          values: { file: { en: "values.en.json", zh: "values.zh.json" } },
          rules: { file: { en: "rules.en.json", zh: "rules.zh.json" } },
        },
        "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } } },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "A quiet harbor waiting for the tide.");
  await writeFile(join(worldDir, "world.zh.md"), "\u7b49\u5f85\u9000\u6f6e\u7684\u9759\u6e2f\u3002");
  await writeFile(
    join(worldDir, "values.en.json"),
    JSON.stringify([
      { id: "hp", name: "Vitality", start: 10, min: 0, max: 10, health: true, rule: "Drops on harm." },
      { id: "tide", name: "Tide", stages: ["Warning", "Exposed"], start: 0, world: true, rule: "Moves with sea." },
      { id: "guild", name: "Guild", start: 0, min: -2, max: 2, world: true, rule: "Political standing." },
    ]),
  );
  await writeFile(
    join(worldDir, "values.zh.json"),
    JSON.stringify([
      { id: "hp", name: "\u4f53\u529b", start: 10, min: 0, max: 10, health: true, rule: "\u53d7\u4f24\u65f6\u4e0b\u964d\u3002" },
      { id: "tide", name: "\u6f6e\u6c50", stages: ["\u9884\u8b66", "\u9732\u5e95"], start: 0, world: true, rule: "\u968f\u6d77\u6f6e\u53d8\u5316\u3002" },
      { id: "guild", name: "\u516c\u4f1a", start: 0, min: -2, max: 2, world: true, rule: "\u58f0\u671b\u53d8\u5316\u3002" },
    ]),
  );
  await writeFile(
    join(worldDir, "rules.en.json"),
    JSON.stringify([{ id: "bell", name: "Bell Law", category: "Law", text: "Leave the steps on the flood bell." }]),
  );
  await writeFile(
    join(worldDir, "rules.zh.json"),
    JSON.stringify([{ id: "bell", name: "\u949f\u58f0\u5f8b", category: "\u6cd5\u4ee4", text: "\u8fd4\u6f6e\u949f\u54cd\u5fc5\u987b\u64a4\u79bb\u53f0\u9636\u3002" }]),
  );
  await writeFile(
    join(worldDir, "plot.en.json"),
    JSON.stringify([
      { id: "s1", stage: "Opening Watch", about: "Wait for the ebb." },
      { id: "s2", stage: "Exposed Ruins", about: "Search before the flood.", after: ["s1"], if: { tide: ["Exposed"] } },
    ]),
  );
  await writeFile(
    join(worldDir, "plot.zh.json"),
    JSON.stringify([
      { id: "s1", stage: "\u5f00\u5c40\u5b88\u671b", about: "\u7b49\u5f85\u9000\u6f6e\u3002" },
      { id: "s2", stage: "\u9057\u8ff9\u9732\u5e95", about: "\u8d81\u6da8\u6f6e\u524d\u641c\u67e5\u3002", after: ["s1"], if: { tide: ["\u9732\u5e95"] } },
    ]),
  );
  return dir;
}

test("desktop: main-line stage, world rules, world values panel, manual adjustment and undo", async (t) => {
  const packsDir = await makeTidewatchPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startWorldWithComposer(page, "Tidewatch", "I watch the pier.");
  await assertNoOverflow(page, "desktop tidewatch");

  // Pinned status holds Vitality only; Tasks tab shows Main line (1/2).
  await page.locator(".side-status").getByText("Vitality").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Tasks" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Main line (1/2)" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Opening Watch").waitFor({ state: "visible" });
  assert.equal(await page.locator(".side-body").getByText("Exposed Ruins").count(), 0);

  // State tab shows World rules, World values, and manual adjustment FormBlocks.
  await page.getByRole("tab", { name: "State" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "World rules" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Leave the steps on the flood bell.").waitFor({ state: "visible" });
  await page.locator(".side-body").getByRole("heading", { name: "World values" }).waitFor({ state: "visible" });

  // Adjusting Tide via sheet@1/set FormBlock runs as a step and advances main line to 2/2.
  const tideForm = page.locator('.side-body [data-slot="form-block"][data-plugin="official.sheet"]', { hasText: "Tide" });
  await tideForm.waitFor({ state: "visible" });
  await selectRadixOption(page, tideForm.locator('[role="combobox"]'), "Exposed");
  await tideForm.locator('[data-slot="form-submit"]').click();
  await waitForState(page, "idle");
  await page.locator(".story").getByText("Corrected Tide: Exposed").waitFor({ state: "visible" });
  await page.locator(".story").getByText("Main line: Exposed Ruins").waitFor({ state: "visible" });

  await page.getByRole("tab", { name: "Tasks" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Main line (2/2)" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Exposed Ruins").waitFor({ state: "visible" });

  // Undo reverts the manual adjustment and rewinds the main line to 1/2.
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await waitForState(page, "idle");
  await page.locator(".side-body").getByRole("heading", { name: "Main line (1/2)" }).waitFor({ state: "visible" });
  assert.equal(await page.locator(".story").getByText("Corrected Tide: Exposed").count(), 0);

  // Light mode check.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop tidewatch light");
  assertNoErrors();
});

test("phone & zh-CN: world panels work in mobile drawer and simple world stays quiet", async (t) => {
  const packsDir = await makeTidewatchPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startWorldWithComposer(page, "\u5b88\u6f6e\u6e2f", "\u6211\u770b\u5411\u6808\u6865\u3002");
  await assertNoOverflow(page, "phone zh-CN tidewatch");

  await page.locator("button.panel-toggle").click();
  const drawer = page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u72b6\u6001" }).click();
  await drawer.getByRole("heading", { name: "\u4e16\u754c\u89c4\u5219" }).waitFor({ state: "visible" });
  await drawer.getByRole("heading", { name: "\u4e16\u754c\u6570\u503c" }).waitFor({ state: "visible" });
  const zhTideForm = drawer.locator('[data-slot="form-block"][data-plugin="official.sheet"]', { hasText: "\u6f6e\u6c50" });
  await selectRadixOption(page, zhTideForm.locator('[role="combobox"]'), "\u9732\u5e95");
  await zhTideForm.locator('[data-slot="form-submit"]').click();
  await waitForState(page, "idle");
  await drawer.getByRole("tab", { name: "\u4efb\u52a1" }).click();
  await drawer.getByRole("heading", { name: "\u4e3b\u7ebf\uff082/2\uff09" }).waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN drawer");
  assertNoErrors();

  // Simple world mist-harbour stays quiet: no State tab and no Main line card.
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.getByRole("tab", { name: "State" }).count(), 0);
  await simple.page.getByRole("tab", { name: "Tasks" }).click();
  assert.equal(await simple.page.locator(".side-body").getByText("Main line").count(), 0);
  simple.assertNoErrors();
});
