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
  startDemoGame,
  startServer,
  toggleColorMode,
  waitForState,
} from "./harness.ts";

async function startWorldWithComposer(page: Page, world: string, intro?: string): Promise<void> {
  await page.locator('[data-slot="world-selector"] button', { hasText: world }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  if (intro !== undefined || (await page.locator(".story .prose").count()) === 0) {
    const text = intro ?? "I am Ash";
    const beforeProse = await page.locator(".story .prose").count();
    const form = page.locator('form[data-slot="composer"]');
    await form.getByRole("textbox").fill(text);
    await form.locator('button[type="submit"]').click();
    await page.waitForFunction(
      ({ expectedProse, expectedText }: { expectedProse: number; expectedText: string }) => {
        if (document.documentElement.dataset.state !== "idle") return false;
        if (document.querySelectorAll(".story .prose").length <= expectedProse) return false;
        const said = [...document.querySelectorAll(".story .said-text")].map((node) => node.textContent ?? "");
        return said.at(-1) === expectedText;
      },
      { expectedProse: beforeProse, expectedText: text },
    );
  }
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function makeCheckWorldPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-c3-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "dice-hall");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Dice Hall", zh: "\u9ab0\u5b50\u5927\u5385" },
      summary: { en: "A test world with check rules.", zh: "\u5e26\u6709\u68c0\u5b9a\u89c4\u5219\u7684\u6d4b\u8bd5\u4e16\u754c\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.sheet", "official.checks"],
      settings: {
        "official.narrator": { world: "A stone hall with locked doors." },
        "official.sheet": {
          values: [{ id: "alert", name: "Alert", start: 0, min: 0, max: 3, forward: true, rule: "Rises on failed stealth." }],
        },
        "official.checks": {
          kinds: [{ id: "stealth", about: "Slip past the guard" }],
          costs: [{ id: "alarm", kind: "stealth", value: "alert", by: 1, text: "Alert +1" }],
        },
      },
    }),
  );
  return dir;
}

test("desktop & phone: Checks tab rolls dice, starts checks, logs results, undoes, and simple world stays quiet", async (t) => {
  const packsDir = await makeCheckWorldPack(t);
  const server = await startServer(t, { args: ["--packs", packsDir], withMistHarbour: true });

  // Desktop: Checks tab quick roll, quick check, log update, light mode, and undo.
  const desktop = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await startWorldWithComposer(desktop.page, "Dice Hall");
  const checksTab = desktop.page.getByRole("tab", { name: "Checks" });
  await checksTab.waitFor({ state: "visible" });
  await checksTab.click();

  await desktop.page.getByRole("button", { name: "Roll 1d20" }).click();
  await waitForState(desktop.page, "idle");
  await desktop.page.getByRole("heading", { name: "Check log (1)" }).waitFor({ state: "visible" });
  assert.equal(await desktop.page.locator(".story .card").count(), 1);

  await desktop.page.getByRole("button", { name: "Check: stealth" }).click();
  await waitForState(desktop.page, "idle");
  await desktop.page.getByRole("heading", { name: "Check log (2)" }).waitFor({ state: "visible" });
  assert.equal(await desktop.page.locator(".story .card").count(), 2);
  assert.ok(
    (await desktop.page.locator('.side-body [data-slot="form-block"][data-plugin="official.checks"]').count()) >= 2,
    "Checks tab should render custom roll & custom check FormBlocks",
  );
  await assertNoOverflow(desktop.page, "desktop checks tab dark");

  // Light mode parity check.
  await toggleColorMode(desktop.page);
  assert.equal(await desktop.page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(desktop.page, "desktop checks tab light");

  // Undo reverts the latest check and brings the log back to 1.
  await desktop.page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await desktop.page.getByRole("menuitem", { name: "Undo" }).click();
  await desktop.page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await waitForState(desktop.page, "idle");
  await desktop.page.getByRole("heading", { name: "Check log (1)" }).waitFor({ state: "visible" });
  assert.equal(await desktop.page.locator(".story .card").count(), 1);
  desktop.assertNoErrors();

  // Phone + zh-CN: mobile side drawer displays localized Checks tab without overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await startWorldWithComposer(phone.page, "\u9ab0\u5b50\u5927\u5385", "\u6211\u8d70\u8fdb\u5927\u5385\u3002");
  await phone.page.locator("header.topbar button.panel-toggle").click();
  const drawer = phone.page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u68c0\u5b9a" }).click();
  await drawer.getByRole("button", { name: "\u63b7 1d20" }).click();
  await waitForState(phone.page, "idle");
  await drawer.getByRole("heading", { name: "\u68c0\u5b9a\u8bb0\u5f55\uff081\uff09" }).waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh checks drawer");
  phone.assertNoErrors();

  // Simple world (mist-harbour) stays completely quiet with no Checks tab before any roll.
  const simple = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.getByRole("tab", { name: "Checks" }).count(), 0);
  simple.assertNoErrors();
});
