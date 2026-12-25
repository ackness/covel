import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, startServer, waitForState } from "./harness.ts";
import { createAssetStore } from "../../plugins/assets/index.ts";

// Valid 4x4 RGBA PNG fixtures (self-contained, pure ASCII).
const BG_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEElEQVR42mNk+M9Qz0AEYAIA1wED/0K9mHAAAAAASUVORK5CYII=",
  "base64",
);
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

async function makeStagePack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-d2-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "stageport");
  await mkdir(worldDir, { recursive: true });
  await writeFile(join(worldDir, "pier.png"), BG_PNG);
  await writeFile(join(worldDir, "su.png"), PORTRAIT_PNG);
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Stageport", zh: "\u821e\u53f0\u6e2f" },
      summary: { en: "Harbor scene with stage view.", zh: "\u5e26\u821e\u53f0\u89c6\u56fe\u7684\u6e2f\u53e3\u573a\u666f\u3002" },
      main: "official.narrator-dialogue",
      plugins: ["official.narrator-dialogue", "official.scene"],
      settings: {
        "official.narrator-dialogue": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.scene": {
          places: { file: { en: "places.en.json", zh: "places.zh.json" } },
          cast: { file: { en: "cast.en.json", zh: "cast.zh.json" } },
          start: { place: "pier", present: ["su", "ge"], mood: "quiet", timeOfDay: "Morning" },
        },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "Mist drifts across the pier.");
  await writeFile(join(worldDir, "world.zh.md"), "\u6d53\u96fe\u63a0\u8fc7\u7801\u5934\u3002");
  await writeFile(join(worldDir, "places.en.json"), JSON.stringify([{ id: "pier", name: "Mist Pier", image: "stageport/pier.png" }]));
  await writeFile(join(worldDir, "places.zh.json"), JSON.stringify([{ id: "pier", name: "\u96fe\u7801\u5934", image: "stageport/pier.png" }]));
  await writeFile(
    join(worldDir, "cast.en.json"),
    JSON.stringify([
      { id: "su", name: "Su Yao", image: "stageport/su.png" },
      { id: "ge", name: "Old Ge" },
    ]),
  );
  await writeFile(
    join(worldDir, "cast.zh.json"),
    JSON.stringify([
      { id: "su", name: "\u82cf\u7a88", image: "stageport/su.png" },
      { id: "ge", name: "\u8001\u845b" },
    ]),
  );
  return dir;
}

test("desktop & phone: Stage view renders backdrop, portraits, speaker highlight, auto-play, history, asset portraits, reload/undo, and hides toggle on mist-harbour", async (t) => {
  const packsDir = await makeStagePack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, {
    world: "Stageport",
    intro: 'Cold fog curls.\nSu Yao: "Take the lamp."\nOld Ge: "Four strokes."',
  });

  // Starts in Read mode with toggle visible and stage unmounted.
  const toggle = page.locator(".view-toggle");
  await toggle.waitFor({ state: "visible" });
  assert.equal(await page.locator(".stage-view").isVisible(), false);

  // Switch to Stage mode: backdrop, cast portraits, and line 1/3 narration appear.
  await toggle.getByRole("button", { name: "Stage" }).click();
  await page.locator(".stage-view").waitFor({ state: "visible" });
  assert.equal(await page.locator(".story-wrap").isVisible(), false);
  await page.waitForFunction(() => [...document.querySelectorAll(".stage-bg, .stage-portrait")].every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0));
  assert.match((await page.locator(".stage-meta").textContent()) ?? "", /Mist Pier/);
  assert.equal(await page.locator(".stage-progress").textContent(), "1 / 3");
  assert.deepEqual(
    await page.locator(".stage-actor").evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.speaker)),
    ["idle", "idle"],
  );

  // Advance line-by-line: Su Yao highlighted, then Old Ge highlighted.
  await page.locator('.stage-controls button[data-action="next"]').click();
  assert.equal(await page.locator(".stage-speaker").textContent(), "Su Yao");
  assert.equal(await page.locator(".stage-progress").textContent(), "2 / 3");
  assert.deepEqual(
    await page.locator(".stage-actor").evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.speaker)),
    ["active", "dim"],
  );

  await page.locator('.stage-controls button[data-action="next"]').click();
  assert.equal(await page.locator(".stage-speaker").textContent(), "Old Ge");
  assert.equal(await page.locator(".stage-progress").textContent(), "3 / 3");
  assert.deepEqual(
    await page.locator(".stage-actor").evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.speaker)),
    ["dim", "active"],
  );

  // Auto-play advances lines automatically and pauses cleanly on toggle.
  await page.locator('.stage-controls button[data-action="prev"]').click();
  await page.locator('.stage-controls button[data-action="prev"]').click();
  assert.equal(await page.locator(".stage-progress").textContent(), "1 / 3");
  const autoBtn = page.locator('.stage-head button[data-action="auto"]');
  await autoBtn.click();
  assert.equal(await autoBtn.getAttribute("aria-pressed"), "true");
  await page.waitForFunction(() => document.querySelector(".stage-progress")?.textContent === "2 / 3");
  await autoBtn.click();
  assert.equal(await autoBtn.getAttribute("aria-pressed"), "false");

  // History modal shows full dialogue lines and closes cleanly.
  await page.locator('.stage-head button[data-action="history"]').click();
  const history = page.locator("dialog.stage-history");
  await history.waitFor({ state: "visible" });
  const historyText = (await history.textContent()) ?? "";
  assert.match(historyText, /Su Yao/);
  assert.match(historyText, /Take the lamp/);
  assert.match(historyText, /Old Ge/);
  await history.getByRole("button", { name: "Close" }).click();
  assert.equal(await history.isVisible(), false);

  // Uploaded asset-... portrait renders cleanly on Stage via imageSrc.
  const gameId = decodeURIComponent(new URL(page.url()).hash.slice(2));
  const assetId = await page.evaluate(
    async ({ id, pngBase64 }) => {
      const bytes = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));
      const up = await fetch(`/assets/upload?game=${encodeURIComponent(id)}&label=Iron+Meg`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: bytes,
      });
      const { id: aid } = (await up.json()) as { id: string };
      await fetch(`/games/${encodeURIComponent(id)}/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "kernel@1/change",
          input: { add: { "official.scene": { cast: [{ id: "meg", name: "Iron Meg", image: aid }] } } },
          request: "d2-add-meg",
        }),
      });
      await fetch(`/games/${encodeURIComponent(id)}/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "scene@1/move",
          input: { place: "pier", present: ["su", "ge", "meg"] },
          request: "d2-show-meg",
        }),
      });
      return aid;
    },
    { id: gameId, pngBase64: PORTRAIT_PNG.toString("base64") },
  );
  await page.locator(`.stage-portrait[src="/assets/${assetId}"]`).waitFor({ state: "visible" });
  const assetLoaded = await page
    .locator(`.stage-portrait[src="/assets/${assetId}"]`)
    .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
  assert.equal(assetLoaded, true);

  // Reload stays in Stage view; light theme and undo work cleanly; switching back to Read restores story view.
  await page.reload();
  await page.locator(".stage-view").waitFor({ state: "visible" });
  assert.equal(await toggle.getByRole("button", { name: "Stage" }).getAttribute("aria-pressed"), "true");
  await page.evaluate(() => {
    document.documentElement.dataset.mode = "light";
  });
  await assertNoOverflow(page, "desktop stage light");

  await page.locator("details.menu > summary").click();
  await page.getByRole("button", { name: "Undo" }).click();
  await waitForState(page, "idle");
  assert.equal(await page.locator(".stage-view").isVisible(), true);

  await toggle.getByRole("button", { name: "Read" }).click();
  assert.equal(await page.locator(".stage-view").isVisible(), false);
  assert.equal(await page.locator(".story-wrap").isVisible(), true);
  assertNoErrors();

  // Phone 390x844 + zh-CN: Stage view, speaker highlight, history, 0 horizontal overflow.
  const phone = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });
  await startDemoGame(phone.page, {
    world: "\u821e\u53f0\u6e2f",
    intro: "\u6d77\u96fe\u6f2b\u8fc7\u7801\u5934\u3002\n\u82cf\u7a88\uff1a\u201c\u62ff\u597d\u51b7\u5149\u706f\u3002\u201d\n\u8001\u845b\uff1a\u201c\u949f\u58f0\u6572\u56db\u4e0b\u4e86\u3002\u201d",
  });
  await phone.page.locator(".view-toggle").getByRole("button", { name: "\u821e\u53f0" }).click();
  await phone.page.locator(".stage-view").waitFor({ state: "visible" });
  await phone.page.locator('.stage-controls button[data-action="next"]').click();
  assert.equal(await phone.page.locator(".stage-speaker").textContent(), "\u82cf\u7a88");
  await assertNoOverflow(phone.page, "phone zh-CN stage");
  phone.assertNoErrors();

  // Plain fixture world mist-harbour never shows the Stage toggle.
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse", intro: "I look at the sea." });
  assert.equal(await simple.page.locator(".view-toggle").isVisible(), false);
  simple.assertNoErrors();
});

test("Stage & Read auto-swap pending asset-... images without a new turn, and Stage resets auto-play timer & open History on reset", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-d2-pending-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const worldDir = join(packsDir, "pendingstage");
  const gamesPath = join(root, "games.db");
  await mkdir(worldDir, { recursive: true });

  const store = createAssetStore(join(root, "assets"));
  const bgPending = store.reserve({ kind: "image", label: "Pending pier" });
  const suPending = store.reserve({ kind: "image", label: "Pending Su Yao" });
  await writeFile(join(worldDir, "world.json"), JSON.stringify({
    title: { en: "Pending Stage", zh: "\u5f85\u5c31\u7eea\u821e\u53f0" },
    summary: { en: "Stage with pending assets.", zh: "\u5e26\u5ef6\u8fdf\u7d20\u6750\u7684\u821e\u53f0\u3002" },
    main: "official.narrator-dialogue",
    plugins: ["official.narrator-dialogue", "official.scene"],
    settings: {
      "official.narrator-dialogue": { world: "Mist gathers." },
      "official.scene": {
        places: [{ id: "pier", name: "Mist Pier", image: bgPending.id }],
        cast: [{ id: "su", name: "Su Yao", image: suPending.id }],
        start: { place: "pier", present: ["su"] },
      },
    },
  }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath] });
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await page.locator("nav.worlds button", { hasText: "Pending Stage" }).click();
  await page.locator(".hero-actions button.action").first().click();
  await page.locator("main.game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");

  // Send a dialogue line in Read mode: avatar starts pending (hidden) without broken-image 202 errors.
  await sendAnswer(page, 'Cold mist.\nSu Yao: "Wait for the tide."\nSecond line follows.');
  const readAvatar = page.locator(`.dialogue-avatar[data-asset-id="${suPending.id}"]`).first();
  await readAvatar.waitFor({ state: "attached" });
  assert.equal(await readAvatar.getAttribute("data-state"), "pending");

  // Switch to Stage view: pending backdrop & portrait show monogram fallback until ready.
  await page.locator(".view-toggle").getByRole("button", { name: "Stage" }).click();
  await page.locator(".stage-view").waitFor({ state: "visible" });
  await page.locator(".stage-monogram").waitFor({ state: "visible" });

  // Finalize both pending assets out-of-band with NO new turn -> Stage backdrop & portrait AND Read avatar auto-swap in!
  store.put({ id: bgPending.id, data: BG_PNG });
  store.put({ id: suPending.id, data: PORTRAIT_PNG });
  await page.waitForFunction(
    ({ bgId, suId }: { bgId: string; suId: string }) => {
      const bg = document.querySelector<HTMLImageElement>(`.stage-bg[data-asset-id="${bgId}"]`);
      const su = document.querySelector<HTMLImageElement>(`.stage-portrait[data-asset-id="${suId}"]`);
      const av = document.querySelector<HTMLImageElement>(`.dialogue-avatar[data-asset-id="${suId}"]`);
      return Boolean(
        bg && !bg.hidden && bg.complete && bg.naturalWidth > 0 &&
        su && !su.hidden && su.complete && su.naturalWidth > 0 &&
        av && !av.hidden && av.dataset.state === "ready" && av.src.endsWith(`/assets/${suId}`),
      );
    },
    { bgId: bgPending.id, suId: suPending.id },
  );

  // Open History modal, then trigger kernel@1/undo (screen -> setSteps) -> History modal closes cleanly.
  await page.locator('.stage-head button[data-action="history"]').click();
  const history = page.locator("dialog.stage-history");
  await history.waitFor({ state: "visible" });
  await page.evaluate(async () => {
    const encoded = location.hash.slice(2);
    await fetch(`/games/${encoded}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "kernel@1/undo", input: null, request: "d2-undo-history" }),
    });
  });
  await page.waitForFunction(() => !(document.querySelector("dialog.stage-history") as HTMLDialogElement | null)?.open);

  // Switch back to Read and confirm Read avatar also swapped cleanly to ready.
  await page.locator(".view-toggle").getByRole("button", { name: "Read" }).click();
  await sendAnswer(page, 'Lantern gleams.\nSu Yao: "Ready now."');
  const readyAvatar = page.locator(`.dialogue-avatar[data-asset-id="${suPending.id}"]`).first();
  await readyAvatar.waitFor({ state: "visible" });
  assert.equal(await readyAvatar.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0), true);

  // Direct module check for #10: clearPreview cancels armed auto-play timer so old lines never jump.
  const stayedAtFirst = await page.evaluate(async () => {
    const modUrl = "/stage.ts";
    const { createStage } = (await import(modUrl)) as {
      createStage: (opts: { world: string | undefined; signal: AbortSignal }) => {
        root: HTMLElement;
        setActive(on: boolean): void;
        setSteps(steps: unknown[]): void;
        setPreview(text: string): void;
        clearPreview(): void;
      };
    };
    const ac = new AbortController();
    const stage = createStage({ world: undefined, signal: ac.signal });
    document.body.append(stage.root);
    stage.setActive(true);
    stage.setSteps([{ seq: 1, parent: 0, shows: [{ story: true, block: { type: "text", text: "Line A.\nLine B." } }] }]);
    stage.setPreview("Preview 1.\nPreview 2.");
    stage.root.querySelector<HTMLButtonElement>('button[data-action="auto"]')?.click();
    stage.clearPreview();
    await new Promise((r) => setTimeout(r, 1300));
    const progress = stage.root.querySelector(".stage-progress")?.textContent;
    ac.abort();
    stage.root.remove();
    return progress;
  });
  assert.equal(stayedAtFirst, "1 / 2", "clearPreview must stop armed auto-play timer");
  assertNoErrors();
});
