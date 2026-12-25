import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, toggleColorMode, waitForState } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function makePlayModesPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-b10-browser-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const specDir = join(dir, "spectator-harbor");
  await mkdir(specDir, { recursive: true });
  await writeFile(
    join(specDir, "world.json"),
    JSON.stringify({
      title: { en: "Spectator Harbor", zh: "\u65c1\u89c2\u6e2f\u53e3" },
      summary: { en: "Watch events unfold on the quay.", zh: "\u65c1\u89c2\u7801\u5934\u7684\u6545\u4e8b\u3002" },
      main: "official.narrator-spectator",
      plugins: ["official.narrator-spectator", "official.time"],
      settings: { "official.narrator-spectator": { world: { file: { en: "en.md", zh: "zh.md" } } } },
    }),
  );
  await writeFile(join(specDir, "en.md"), "Iron lanterns sway above the timber quay.");
  await writeFile(join(specDir, "zh.md"), "\u94c1\u706f\u7b3c\u5728\u6728\u7801\u5934\u4e0a\u65b9\u6447\u66f3\u3002");

  const castDir = join(dir, "voices-harbor");
  await mkdir(castDir, { recursive: true });
  await writeFile(
    join(castDir, "world.json"),
    JSON.stringify({
      title: { en: "Voices of Harbor", zh: "\u6e2f\u53e3\u7fa4\u50cf" },
      summary: { en: "Two distinct character voices.", zh: "\u4e24\u4f4d\u72ec\u7acb\u53d1\u58f0\u7684\u89d2\u8272\u3002" },
      main: "official.narrator-cast",
      plugins: ["official.narrator-cast", "official.scene"],
      settings: {
        "official.narrator-cast": {
          world: { file: { en: "en.md", zh: "zh.md" } },
          maxSpeakers: 2,
          cast: { file: { en: "cast.en.json", zh: "cast.zh.json" } },
        },
        "official.scene": {
          places: [{ id: "pier", name: "Lantern Pier" }],
          cast: [
            { id: "su", name: "Su Yao" },
            { id: "lin", name: "Captain Lin" },
          ],
          start: { place: "pier", present: ["su", "lin"] },
        },
      },
    }),
  );
  await writeFile(join(castDir, "en.md"), "Mist gathers along Lantern Pier.");
  await writeFile(join(castDir, "zh.md"), "\u96fe\u6c14\u805a\u96c6\u5728\u706f\u7b3c\u7801\u5934\u3002");
  await writeFile(
    join(castDir, "cast.en.json"),
    JSON.stringify([
      { id: "su", name: "Su Yao", voice: "Measured harbor clerk." },
      { id: "lin", name: "Captain Lin", voice: "Blunt smuggler." },
    ]),
  );
  await writeFile(
    join(castDir, "cast.zh.json"),
    JSON.stringify([
      { id: "su", name: "\u82cf\u7a88", voice: "\u6c89\u7740\u7684\u4e66\u8bb0\u3002" },
      { id: "lin", name: "\u6797\u8239\u957f", voice: "\u76f4\u7387\u7684\u8239\u957f\u3002" },
    ]),
  );
  return dir;
}

test("desktop & phone: spectator bounded auto-advance with Stop button, character voices nameplates, and quiet mist-harbour", async (t) => {
  const packsDir = await makePlayModesPack(t);
  const { page, server, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir], withMistHarbour: true },
  });

  // 1. Spectator mode: bounded Auto-advance runs exact N steps, and Stop halts cleanly mid-run.
  await page.locator('[data-slot="world-selector"] button', { hasText: "Spectator Harbor" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const autoBar = page.locator(".auto-bar");
  await autoBar.waitFor({ state: "visible" });
  await assertNoOverflow(page, "desktop spectator dark");

  const startCount = await page.locator(".story .prose").count();
  await autoBar.getByRole("spinbutton").fill("2");
  await autoBar.getByRole("button", { name: "Auto-advance" }).click();
  await page.waitForFunction(
    (expected: number) => document.querySelectorAll(".story .prose").length >= expected && document.documentElement.dataset.state === "idle",
    startCount + 2,
  );
  assert.equal(await page.locator(".story .prose").count(), startCount + 2);

  // Start a longer run (10 turns) and click Stop right away to halt early.
  await autoBar.getByRole("spinbutton").fill("10");
  await autoBar.getByRole("button", { name: "Auto-advance" }).click();
  await autoBar.getByRole("button", { name: "Stop" }).click();
  await waitForState(page, "idle");
  const afterStop = await page.locator(".story .prose").count();
  await page.waitForTimeout(400);
  assert.equal(await page.locator(".story .prose").count(), afterStop, "Stop halts further auto-advance steps");
  assert.ok(afterStop < startCount + 10);

  // Light mode check.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop spectator light");

  // 2. Character Voices renders Read nameplates cleanly via D3 dialogue parser.
  await page.locator(".game header .back-link").click();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await page.locator('[data-slot="world-selector"] button', { hasText: "Voices of Harbor" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  assert.equal(await page.locator(".auto-bar").isVisible(), false);
  await page.locator(".dialogue-name", { hasText: "Su Yao" }).first().waitFor({ state: "visible" });
  await page.locator(".dialogue-name", { hasText: "Captain Lin" }).first().waitFor({ state: "visible" });
  await sendAnswer(page, "Captain Lin, what do you see?");
  assert.ok((await page.locator(".dialogue-name").count()) >= 4);
  assertNoErrors();

  // 3. Phone + zh-CN: localized Spectator auto-advance controls fit cleanly without overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await phone.page.locator('[data-slot="world-selector"] button', { hasText: "\u65c1\u89c2\u6e2f\u53e3" }).click();
  await phone.page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await phone.page.locator(".game").waitFor({ state: "visible" });
  await waitForState(phone.page, "idle");
  await phone.page.locator(".auto-bar").getByRole("button", { name: "\u81ea\u52a8\u63a8\u8fdb" }).waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN spectator");
  phone.assertNoErrors();

  // 4. Simple world mist-harbour has NO auto-bar visible.
  const simple = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.locator(".auto-bar").isVisible(), false);
  simple.assertNoErrors();
});

test("auto-bar stays hidden when spectator is enabled on a normal narrator, and cross-tab goto cancels pending auto-advance", async (t) => {
  const packsDir = await makePlayModesPack(t);
  const { page, server, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir], withMistHarbour: true },
  });

  // 1. Start Spectator Harbor, run 1 step, then start Auto-advance 6 and trigger a cross-tab goto during the 220ms delay.
  await page.locator('[data-slot="world-selector"] button', { hasText: "Spectator Harbor" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const gameId = decodeURIComponent(new URL(page.url()).hash.replace(/^#\/?/, ""));
  const autoBar = page.locator(".auto-bar");
  await autoBar.waitFor({ state: "visible" });
  const initialProse = await page.locator(".story .prose").count();

  // Start bounded auto-advance of 6 turns; wait until the first step lands, then immediately rewind to step 1 from another client!
  await autoBar.getByRole("spinbutton").fill("6");
  await autoBar.getByRole("button", { name: "Auto-advance" }).click();
  await page.waitForFunction((n: number) => document.querySelectorAll(".story .prose").length > n, initialProse);
  const rewindRes = await fetch(`${server.url}/games/${encodeURIComponent(gameId)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "kernel@1/goto", input: { step: 1 }, request: "cross-tab-goto" }),
  });
  assert.equal(rewindRes.status, 200);
  await page.waitForFunction((n: number) => document.querySelectorAll(".story .prose").length === n && document.documentElement.dataset.state === "idle", initialProse);
  // Wait longer than 2x the 220ms auto-advance interval and confirm no stray turn ran on the rewound branch.
  await page.waitForTimeout(600);
  assert.equal(await page.locator(".story .prose").count(), initialProse, "cross-tab goto must cancel pending auto-advance");
  assert.equal(await autoBar.getByRole("button", { name: "Auto-advance" }).isVisible(), true);

  // 2. Enabling official.narrator-spectator mid-game on a normal narrator never unlocks the auto-bar.
  await page.locator(".game header .back-link").click();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await startDemoGame(page, { world: "A Letter for the Lighthouse" });
  const mhId = decodeURIComponent(new URL(page.url()).hash.replace(/^#\/?/, ""));
  const enableRes = await fetch(`${server.url}/games/${encodeURIComponent(mhId)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "kernel@1/change", input: { on: ["official.narrator-spectator"] }, request: "enable-spec" }),
  });
  assert.equal(enableRes.status, 200);
  await waitForState(page, "idle");
  assert.equal(await page.locator(".auto-bar").isVisible(), false, "auto-bar must stay hidden when main is official.narrator");
  assertNoErrors();
});
