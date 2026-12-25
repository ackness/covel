import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { createKernel, definePlugin } from "#kernel";
import { model } from "#contracts/model";
import { loadPlugins } from "../../cli/plugins.ts";
import { storageSqlite } from "../../plugins/storage-sqlite/index.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, toggleColorMode, undo } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function seedLongStoryDb(t: TestContext): Promise<{ gamesDb: string; gameId: string }> {
  const dir = await mkdtemp(join(tmpdir(), "covel-b9-browser-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gamesDb = join(dir, "games.db");
  const { plugins, texts } = await loadPlugins();
  let seeded = false;
  const seederModel = definePlugin({ id: "test.seed", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "judge" && !seeded) {
        seeded = true;
        return {
          model: "seed",
          text: "",
          toolCalls: [
            { name: "journal@1/note", input: { text: "Promised Old Ge two coppers for the shortcut.", topic: "promise" } },
            { name: "journal@1/note", input: { text: "Shen Du is missing the little finger on his left hand.", topic: "people" } },
          ],
          usage: { input: 0, cached: 0, output: 0 },
        };
      }
      return {
        model: "seed",
        text: purpose === "judge" ? "none" : "Rain drums on the timber quay while iron lanterns sway in the fog.",
        toolCalls: [],
        usage: { input: 0, cached: 0, output: 0 },
      };
    },
  });
  const kernel = createKernel({ plugins: [storageSqlite(gamesDb), seederModel, ...plugins], texts });
  const game = await kernel.create({
    id: "long-harbour",
    main: "official.narrator",
    plugins: ["official.narrator", "official.bookkeeper", "official.journal"],
    language: "en",
    origin: { world: "mist-harbour", extensions: [] },
    settings: { "official.narrator": { world: "Mist hangs over the harbour.", compactAt: 1000 } },
  });
  await game.resume();
  const longLine = "I pace along the salt-slick timber pier beneath the swaying iron lanterns checking every shadow. ".repeat(3);
  for (let i = 1; i <= 4; i++) {
    assert.ok((await game.call("main@1/respond", { text: `Turn ${i}: ${longLine}` })).ok);
  }
  return { gamesDb, gameId: game.id };
}

test("desktop & phone: readable core memory topics and story summary panel after compaction, undo reverts, simple world stays quiet", async (t) => {
  const { gamesDb, gameId } = await seedLongStoryDb(t);
  const { page, server, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    path: `/#/${gameId}`,
    serverOptions: { args: ["--games", gamesDb] },
  });

  // Before compaction: Memory tab shows categorized core memories; Narrator tab is hidden.
  await page.getByRole("tab", { name: "Memory" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "People & ties" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByRole("heading", { name: "Promises" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Promised Old Ge two coppers for the shortcut.").waitFor({ state: "visible" });
  assert.equal(await page.getByRole("tab", { name: "Narrator" }).count(), 0);
  await assertNoOverflow(page, "desktop core memory before compaction");

  // Send two turns so MIN_COMPACT_PAIRS=6 is reached and compaction triggers cleanly in live web play.
  const longLine = "I inspect the locked salt store shutter and listen for footsteps along the fogbound quay. ".repeat(3).trim();
  await sendAnswer(page, `Turn 5: ${longLine}`);
  await sendAnswer(page, `Turn 6: ${longLine}`);

  // Narrator tab now appears with clean demo Story summary card and Condensed row.
  await page.getByRole("tab", { name: "Narrator" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Story summary" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText(/^\(demo\) Condensed \d+ earlier passages\.$/).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Condensed", { exact: true }).waitFor({ state: "visible" });
  await assertNoOverflow(page, "desktop story summary dark");

  // Light mode renders cleanly without overflow.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop story summary light");

  // Phone + zh-CN reads both localized Memory and Narrator summary tabs cleanly in the drawer.
  const phone = await openApp(t, {
    browser,
    server,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    path: `/#/${gameId}`,
  });
  await phone.page.locator("button.panel-toggle").click();
  const drawer = phone.page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u8bb0\u5fc6" }).click();
  await drawer.getByRole("heading", { name: "\u7ea6\u5b9a\u4e0e\u627f\u8bfa" }).waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u53d9\u8ff0\u8005" }).click();
  await drawer.getByRole("heading", { name: "\u6545\u4e8b\u6458\u8981" }).waitFor({ state: "visible" });
  await drawer.getByText("\u5df2\u6d53\u7f29").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN memory and summary drawer");
  phone.assertNoErrors();

  // Undo reverts the compaction turn and hides the Narrator tab cleanly.
  await undo(page);
  assert.equal(await page.getByRole("tab", { name: "Narrator" }).count(), 0);
  await page.getByRole("tab", { name: "Memory" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Promises" }).waitFor({ state: "visible" });
  assertNoErrors();

  // Simple world mist-harbour stays quiet: no Narrator summary tab and no Memory tab.
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.getByRole("tab", { name: "Narrator" }).count(), 0);
  assert.equal(await simple.page.getByRole("tab", { name: "Memory" }).count(), 0);
  simple.assertNoErrors();
});
