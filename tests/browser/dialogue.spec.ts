import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { createAssetStore } from "../../plugins/assets/index.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, startServer, undo, waitForState } from "./harness.ts";

// Valid 4x4 RGBA PNG portrait fixture (keeps test self-contained and pure ASCII).
const PORTRAIT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAD0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function makeTalkportPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-d3-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "talkport");
  await mkdir(worldDir, { recursive: true });
  await writeFile(join(worldDir, "su.png"), PORTRAIT_PNG);
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Talkport", zh: "\u5bf9\u8bdd\u6e2f" },
      summary: { en: "Harbor dialogue with scene cast.", zh: "\u5e26\u573a\u666f\u4eba\u7269\u7684\u6e2f\u53e3\u5bf9\u8bdd\u3002" },
      main: "official.narrator-dialogue",
      plugins: ["official.narrator-dialogue", "official.scene"],
      settings: {
        "official.narrator-dialogue": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.scene": {
          places: { file: { en: "places.en.json", zh: "places.zh.json" } },
          cast: { file: { en: "cast.en.json", zh: "cast.zh.json" } },
          start: { place: "pier", present: ["su", "ge"] },
        },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "Mist drifts over the stone pier.");
  await writeFile(join(worldDir, "world.zh.md"), "\u6d53\u96fe\u63a0\u8fc7\u77f3\u7801\u5934\u3002");
  await writeFile(join(worldDir, "places.en.json"), JSON.stringify([{ id: "pier", name: "Mist Pier" }]));
  await writeFile(join(worldDir, "places.zh.json"), JSON.stringify([{ id: "pier", name: "\u96fe\u7801\u5934" }]));
  await writeFile(
    join(worldDir, "cast.en.json"),
    JSON.stringify([
      { id: "su", name: "Su Yao", image: "talkport/su.png" },
      { id: "ge", name: "Old Ge" },
    ]),
  );
  await writeFile(
    join(worldDir, "cast.zh.json"),
    JSON.stringify([
      { id: "su", name: "\u82cf\u7a88", image: "talkport/su.png" },
      { id: "ge", name: "\u8001\u845b" },
    ]),
  );
  return dir;
}

test("desktop & phone: dialogue lines render nameplates and avatars in Read, survive reload/undo, and keep mist-harbour plain", async (t) => {
  const packsDir = await makeTalkportPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, {
    world: "Talkport",
    intro: 'Fog settles on the pier.\nSu Yao: "Take this lantern before the tide turns."\nOld Ge: "Four strokes already."',
  });

  // Two dialogue lines match the present cast; narration stays plain <p>; Su Yao renders loaded circular avatar, Old Ge renders nameplate only.
  const lines = page.locator(".story .dialogue-line");
  await lines.first().waitFor({ state: "visible" });
  assert.equal(await lines.count(), 2);
  assert.deepEqual(await lines.locator(".dialogue-name").allTextContents(), ["Su Yao", "Old Ge"]);
  assert.equal(await lines.nth(0).locator(".dialogue-text").textContent(), '"Take this lantern before the tide turns."');
  assert.equal(await lines.nth(0).locator("img.dialogue-avatar").count(), 1);
  assert.equal(await lines.nth(1).locator("img.dialogue-avatar").count(), 0);
  const loaded = await lines.nth(0).locator("img.dialogue-avatar").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
  assert.equal(loaded, true);

  // Non-cast prose stays normal <p> without false-positive dialogue cards.
  assert.ok((await page.locator(".story .prose > p").count()) >= 1);
  await assertNoOverflow(page, "desktop talkport dark");

  // Reload preserves nameplates/avatars once views.scene arrives after screen; light mode renders cleanly too.
  await page.reload();
  await page.locator(".story .dialogue-line").first().waitFor({ state: "visible" });
  assert.deepEqual(await page.locator(".story .dialogue-name").allTextContents(), ["Su Yao", "Old Ge"]);
  await page.evaluate(() => {
    document.documentElement.dataset.mode = "light";
  });
  await assertNoOverflow(page, "desktop talkport light");

  // Departing a character removes them from live speaker matching consistently with reload.
  const leftOk = await page.evaluate(async () => {
    const encoded = location.hash.slice(2);
    const res = await fetch(`/games/${encoded}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "scene@1/move",
        input: { place: "pier", present: ["ge"] },
        request: "d3-leave-su",
      }),
    });
    return res.ok && Boolean(((await res.json()) as { ok?: boolean }).ok);
  });
  assert.equal(leftOk, true);
  await sendAnswer(page, 'Fog shifts.\nSu Yao: "Far off now."\nOld Ge: "Still standing watch."');
  await page.waitForFunction(() => {
    const names = [...document.querySelectorAll(".story .dialogue-name")].map((n) => n.textContent);
    return names.length > 0 && names.every((n) => n === "Old Ge");
  });
  const liveNames = await page.locator(".story .dialogue-name").allTextContents();
  assert.ok(liveNames.length >= 2 && liveNames.every((n) => n === "Old Ge"), `departed Su Yao must not match live: ${liveNames}`);
  await page.reload();
  await page.locator(".story .dialogue-line").first().waitFor({ state: "visible" });
  const reloadedNames = await page.locator(".story .dialogue-name").allTextContents();
  assert.deepEqual(reloadedNames, liveNames, "live play and reload must match speakers identically");

  // Undo reverts the dialogue turn cleanly.
  await undo(page);
  assertNoErrors();

  // Phone 390x844 + zh-CN: fullwidth colon dialogue renders Chinese nameplate & avatar without overflow.
  const phone = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });
  await startDemoGame(phone.page, {
    world: "\u5bf9\u8bdd\u6e2f",
    intro: "\u96fe\u6c14\u6f2b\u8fc7\u7801\u5934\u3002\n\u82cf\u7a88\uff1a\u201c\u62ff\u597d\u8fd9\u76cf\u51b7\u5149\u706f\u3002\u201d\n\u8001\u845b\uff1a\u201c\u949f\u58f0\u6572\u56db\u4e0b\u4e86\u3002\u201d",
  });
  await phone.page.locator(".story .dialogue-line").first().waitFor({ state: "visible" });
  assert.deepEqual(await phone.page.locator(".story .dialogue-name").allTextContents(), ["\u82cf\u7a88", "\u8001\u845b"]);
  await assertNoOverflow(phone.page, "phone zh-CN talkport");
  phone.assertNoErrors();

  // Plain fixture world mist-harbour never renders dialogue nameplates.
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse", intro: 'Harbourmaster: "Keep moving."' });
  assert.equal(await simple.page.locator(".story .dialogue-line").count(), 0);
  await sendAnswer(simple.page, "I walk toward the lamp.");
  assert.equal(await simple.page.locator(".story .dialogue-line").count(), 0);
  simple.assertNoErrors();
});

test("open version compare refreshes on cast departure and shared pending avatar deduplicates /info polls", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-d3-dedupe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const worldDir = join(packsDir, "dedupeport");
  const gamesPath = join(root, "games.db");
  await mkdir(worldDir, { recursive: true });
  const store = createAssetStore(join(root, "assets"));
  const pendingAvatar = store.reserve({ kind: "image", label: "Su Yao" });
  await writeFile(join(worldDir, "world.json"), JSON.stringify({
    title: { en: "Dedupe Port" },
    summary: { en: "Tests compare refresh and shared avatar polling." },
    main: "official.narrator-dialogue",
    plugins: ["official.narrator-dialogue", "official.scene"],
    settings: {
      "official.narrator-dialogue": { world: "Mist on the stone pier." },
      "official.scene": {
        places: [{ id: "pier", name: "Mist Pier" }],
        cast: [
          { id: "su", name: "Su Yao", image: pendingAvatar.id },
          { id: "ge", name: "Old Ge" },
        ],
        start: { place: "pier", present: ["su", "ge"] },
      },
    },
  }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath] });
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  let infoPolls = 0;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === `/assets/${pendingAvatar.id}/info`) infoPolls++;
  });

  // Render 15 dialogue lines all referencing the same pending avatar asset (leading narration absorbs demo prefix).
  const manyLines = "Fog drifts.\n" + Array.from({ length: 15 }, (_, i) => `Su Yao: "Line ${i + 1}."`).join("\n");
  await startDemoGame(page, { world: "Dedupe Port", intro: manyLines });
  await page.locator(".story .dialogue-line").first().waitFor({ state: "visible" });
  assert.equal(await page.locator(".story .dialogue-line").count(), 15);
  await page.waitForTimeout(150);
  // Deduplicated poll: 15 simultaneous avatars trigger 1 shared /info fetch per cycle (not 15!).
  assert.ok(infoPolls >= 1 && infoPolls <= 2, `expected 1-2 deduplicated /info polls for 15 avatars, got ${infoPolls}`);

  // Finalize avatar once -> all 15 avatars swap to ready together!
  store.put({ id: pendingAvatar.id, data: PORTRAIT_PNG });
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>(".story img.dialogue-avatar")];
    return imgs.length === 15 && imgs.every((img) => img.dataset.state === "ready" && img.complete && img.naturalWidth > 0);
  });

  // Create a sibling reply version via Edit so Compare appears, open Compare, then depart Su Yao -> Compare refreshes immediately!
  await page.locator(".said .said-edit").last().click();
  const form = page.locator(".game form");
  await form.getByRole("textbox").fill('Fog shifts.\nSu Yao: "Second version."\nOld Ge: "Standing watch."');
  await form.locator('button[type="submit"]').click();
  await page.locator(".reply-versions .version-compare-toggle").waitFor({ state: "visible" });
  await page.locator(".reply-versions .version-compare-toggle").click();
  await page.locator(".version-compare .dialogue-name", { hasText: "Su Yao" }).first().waitFor({ state: "visible" });

  const leftOk = await page.evaluate(async () => {
    const encoded = location.hash.slice(2);
    const res = await fetch(`/games/${encoded}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "scene@1/move", input: { place: "pier", present: ["ge"] }, request: "d-fix2-depart-su" }),
    });
    return res.ok && Boolean(((await res.json()) as { ok?: boolean }).ok);
  });
  assert.equal(leftOk, true);
  await waitForState(page, "idle");
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".version-compare .dialogue-name")].every((n) => n.textContent !== "Su Yao"),
  );
  assert.equal(await page.locator(".version-compare .dialogue-name", { hasText: "Su Yao" }).count(), 0);
  assert.equal(await page.locator(".version-compare .dialogue-name", { hasText: "Old Ge" }).count(), 1);
  assertNoErrors();
});
