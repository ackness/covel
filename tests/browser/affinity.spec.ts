import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  startDemoGame,
  toggleColorMode,
  waitForState,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function makeAcademyPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-b2-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "academy");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Haruka Affinity", zh: "\u6625\u98ce\u597d\u611f" },
      summary: { en: "Campus bonds.", zh: "\u6821\u56ed\u7f81\u7eca\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.sheet", "official.plot"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.sheet": { values: { file: { en: "values.en.json", zh: "values.zh.json" } } },
        "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } } },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "Spring arrives at the academy.");
  await writeFile(join(worldDir, "world.zh.md"), "\u6625\u5929\u6765\u5230\u4e86\u5b66\u56ed\u3002");
  await writeFile(
    join(worldDir, "values.en.json"),
    JSON.stringify([
      { id: "hp", name: "Vitality", start: 20, min: 0, max: 20, health: true, rule: "Drops on harm." },
      { id: "haruka", name: "Haruka", person: true, start: 15, min: -100, max: 100, rule: "Kindness raises affinity." },
      { id: "mio", name: "Mio", person: true, stages: ["Stranger", "Acquaintance", "Friend"], start: 1, rule: "Shared tasks." },
      { id: "spy", name: "Hidden Spy", person: true, hidden: true, start: 0, min: -100, max: 100, rule: "Hidden." },
    ]),
  );
  await writeFile(
    join(worldDir, "values.zh.json"),
    JSON.stringify([
      { id: "hp", name: "\u4f53\u529b", start: 20, min: 0, max: 20, health: true, rule: "\u53d7\u4f24\u4e0b\u964d\u3002" },
      { id: "haruka", name: "\u9065", person: true, start: 15, min: -100, max: 100, rule: "\u5584\u610f\u63d0\u5347\u597d\u611f\u3002" },
      { id: "mio", name: "\u7f8e\u7eea", person: true, stages: ["\u964c\u751f", "\u76f8\u8bc6", "\u597d\u53cb"], start: 1, rule: "\u5171\u540c\u4efb\u52a1\u3002" },
      { id: "spy", name: "\u9690\u85cf\u63a2\u5b50", person: true, hidden: true, start: 0, min: -100, max: 100, rule: "\u9690\u85cf\u3002" },
    ]),
  );
  await writeFile(
    join(worldDir, "plot.en.json"),
    JSON.stringify([
      { id: "bond", quest: "Campus", goal: "Become Friendly with Haruka", if: { "haruka.level": ["Friendly"] } },
    ]),
  );
  await writeFile(
    join(worldDir, "plot.zh.json"),
    JSON.stringify([
      { id: "bond", quest: "\u6821\u56ed", goal: "\u4e0e\u9065\u8fbe\u5230\u53cb\u5584", if: { "haruka.level": ["\u53cb\u5584"] } },
    ]),
  );
  return dir;
}

test("desktop: unified Affinity panel, level transition notice, plot trigger, undo and light mode", async (t) => {
  const packsDir = await makeAcademyPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "Haruka Affinity", intro: "I walk into the courtyard." });
  await assertNoOverflow(page, "desktop affinity");

  // Pinned status holds Vitality only; State tab shows unified Affinity card without hidden spy.
  await page.locator(".side-status").getByText("Vitality").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "State" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Affinity" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Neutral (15)").waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Acquaintance").waitFor({ state: "visible" });
  assert.equal(await page.locator(".side-body").getByText("Hidden Spy").count(), 0);

  // Trigger a level-crossing update via sheet@1/set: story shows level transition notice, panel updates, plot settles.
  const gameId = await page.evaluate(() => location.hash.slice(2));
  const res = await page.evaluate(async (id) => {
    const r = await fetch(`/games/${encodeURIComponent(id)}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "sheet@1/set", input: { id: "haruka", value: 25 }, request: crypto.randomUUID() }),
    });
    return r.json();
  }, gameId);
  assert.equal(res.ok, true, JSON.stringify(res));
  await waitForState(page, "idle");
  await page.locator(".story").getByText("Corrected Haruka: Friendly (25, -100..100) (Neutral \u2192 Friendly)").waitFor({ state: "visible" });
  await page.locator(".story").getByText("Goal reached: Become Friendly with Haruka").waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Friendly (25)").waitFor({ state: "visible" });

  // Undo reverts Haruka back to Neutral (15) and removes the notice.
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await waitForState(page, "idle");
  await page.locator(".side-body").getByText("Neutral (15)").waitFor({ state: "visible" });
  assert.equal(await page.locator(".story").getByText("Neutral \u2192 Friendly").count(), 0);

  // Light mode check.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop affinity light");
  assertNoErrors();
});

test("phone & zh-CN: Affinity card works in mobile drawer and simple world stays quiet", async (t) => {
  const packsDir = await makeAcademyPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "\u6625\u98ce\u597d\u611f", intro: "\u6211\u8d70\u8fdb\u6821\u56ed\u3002" });
  await assertNoOverflow(page, "phone zh-CN affinity");

  await page.locator("button.panel-toggle").click();
  const drawer = page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u72b6\u6001" }).click();
  await drawer.getByRole("heading", { name: "\u597d\u611f" }).waitFor({ state: "visible" });
  await drawer.getByText("\u4e2d\u7acb\uff0815\uff09").waitFor({ state: "visible" });
  await drawer.getByText("\u76f8\u8bc6").waitFor({ state: "visible" });
  assert.equal(await drawer.getByText("\u9690\u85cf\u63a2\u5b50").count(), 0);
  await assertNoOverflow(page, "phone zh-CN affinity drawer");
  assertNoErrors();

  // Simple world mist-harbour stays quiet: no State tab and no Affinity card.
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.getByRole("tab", { name: "State" }).count(), 0);
  simple.assertNoErrors();
});
