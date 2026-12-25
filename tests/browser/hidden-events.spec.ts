import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, waitForState } from "./harness.ts";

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

async function makeSecretportPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-b6-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "secretport");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Secretport", zh: "\u79d8\u6e2f" },
      summary: { en: "Hidden events unlock from world state.", zh: "\u9690\u85cf\u4e8b\u4ef6\u968f\u4e16\u754c\u72b6\u6001\u89e3\u9501\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.sheet", "official.items", "official.plot"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.sheet": { values: { file: { en: "values.en.json", zh: "values.zh.json" } } },
        "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } }, planner: { enabled: false } },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "A foggy dock.");
  await writeFile(join(worldDir, "world.zh.md"), "\u4e00\u5ea7\u96fe\u7801\u5934\u3002");
  await writeFile(
    join(worldDir, "values.en.json"),
    JSON.stringify([{ id: "trust", name: "Trust", start: 0, min: 0, max: 5, world: true, rule: "Rises on help." }]),
  );
  await writeFile(
    join(worldDir, "values.zh.json"),
    JSON.stringify([{ id: "trust", name: "\u4fe1\u4efb", start: 0, min: 0, max: 5, world: true, rule: "\u5e2e\u5fd9\u65f6\u4e0a\u5347\u3002" }]),
  );
  await writeFile(
    join(worldDir, "plot.en.json"),
    JSON.stringify([
      {
        id: "hidden-door",
        hidden: true,
        if: { trust: { min: 1 } },
        tell: "A cellar latch clicks open.",
        rewards: [{ item: "Rusty Token", about: "Old harbor coin." }],
        choices: [{ id: "enter-cellar", label: "Slip into the cellar", rewards: [{ item: "Cellar Note", about: "Salt-stained note." }] }],
      },
    ]),
  );
  await writeFile(
    join(worldDir, "plot.zh.json"),
    JSON.stringify([
      {
        id: "hidden-door",
        hidden: true,
        if: { trust: { min: 1 } },
        tell: "\u5730\u7a96\u95e8\u9500\u8f7b\u54cd\u4e00\u58f0\u6253\u5f00\u3002",
        rewards: [{ item: "\u751f\u9508\u4ee4\u724c", about: "\u65e7\u6e2f\u94dc\u5e01\u3002" }],
        choices: [{ id: "enter-cellar", label: "\u6084\u6084\u6e9c\u8fdb\u5730\u7a96", rewards: [{ item: "\u5730\u7a96\u7eb8\u6761", about: "\u6cbe\u6ee1\u76d0\u6e0d\u7684\u7eb8\u6761\u3002" }] }],
      },
    ]),
  );
  return dir;
}

test("desktop & phone: hidden event stays secret until unlocked, hidden choice grants rewards, undo reverts", async (t) => {
  const packsDir = await makeSecretportPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startWorldWithComposer(page, "Secretport", "I inspect the pier.");
  await assertNoOverflow(page, "desktop secretport before unlock");

  // Hidden choice and rewards are completely invisible before trust reaches 1.
  assert.equal(await page.locator(".focus").getByText("Slip into the cellar").count(), 0);
  assert.equal(await page.getByRole("tab", { name: "Bag" }).count(), 0);

  // Raise Trust to 1 via State tab FormBlock -> unlocks hidden-door, grants Rusty Token, reveals hidden choice in ideas bar.
  await page.getByRole("tab", { name: "State" }).click();
  const trustForm = page.locator('.side-body [data-slot="form-block"][data-plugin="official.sheet"]').first();
  await trustForm.waitFor({ state: "visible" });
  await trustForm.locator('[data-slot="number-stepper"] button').last().click();
  await trustForm.locator('[data-slot="form-submit"]').click();
  await waitForState(page, "idle");

  await page.locator(".story").getByText("Received: Rusty Token").waitFor({ state: "visible" });
  const hiddenBtn = page.locator(".focus.ideas").getByRole("button", { name: "[Hidden] Slip into the cellar" });
  await hiddenBtn.waitFor({ state: "visible" });

  // Clicking the hidden choice executes plot@1/choose, grants Cellar Note, and clears the button.
  await hiddenBtn.click();
  await waitForState(page, "idle");
  await page.locator(".story").getByText("Hidden action: Slip into the cellar").waitFor({ state: "visible" });
  await page.locator(".story").getByText("Received: Cellar Note").waitFor({ state: "visible" });
  assert.equal(await hiddenBtn.count(), 0);

  await page.getByRole("tab", { name: "Bag" }).click();
  await page.locator(".side-body").getByText("Cellar Note").waitFor({ state: "visible" });

  // Undo reverts the hidden choice and its item reward, restoring the hidden choice button.
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await waitForState(page, "idle");
  await hiddenBtn.waitFor({ state: "visible" });
  assert.equal(await page.locator(".side-body").getByText("Cellar Note").count(), 0);
  assertNoErrors();

  // Phone + zh-CN check.
  const phone = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });
  await startWorldWithComposer(phone.page, "\u79d8\u6e2f", "\u6211\u8d70\u5411\u7801\u5934\u3002");
  await phone.page.locator("button.panel-toggle").click();
  const drawer = phone.page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u72b6\u6001" }).click();
  const zhTrustForm = drawer.locator('[data-slot="form-block"][data-plugin="official.sheet"]').first();
  await zhTrustForm.waitFor({ state: "visible" });
  await zhTrustForm.locator('[data-slot="number-stepper"] button').last().click();
  await zhTrustForm.locator('[data-slot="form-submit"]').click();
  await waitForState(phone.page, "idle");
  await drawer.getByRole("button", { name: "\u5173\u95ed" }).click();
  await drawer.waitFor({ state: "hidden" });
  await phone.page.locator(".focus.ideas").getByRole("button", { name: "\u3010\u9690\u85cf\u3011\u6084\u6084\u6e9c\u8fdb\u5730\u7a96" }).waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN secretport");
  phone.assertNoErrors();
});
