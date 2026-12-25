import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import { consent, snapshot } from "../../cli/plugins.ts";
import { createAssetStore } from "../../plugins/assets/index.ts";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  sendAnswer,
  startServer,
  waitForState,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

/** Builds a valid 8-bit mono PCM silent WAV file (~200ms at 8kHz). */
function silentWav(samples = 1600): Buffer {
  const buf = Buffer.alloc(44 + samples);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + samples, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(samples, 40);
  buf.fill(0x80, 44);
  return buf;
}

async function makeMusicPack(t: TestContext): Promise<{ packsDir: string; gamesPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "covel-d4-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const worldDir = join(packsDir, "musicdemo");
  const sfxDir = join(packsDir, "musicsfx");
  const gamesPath = join(root, "games.db");
  await mkdir(worldDir, { recursive: true });
  await mkdir(sfxDir, { recursive: true });

  const wav = silentWav();
  await writeFile(join(worldDir, "calm.wav"), wav);
  await writeFile(join(worldDir, "tense.wav"), wav);
  await writeFile(join(worldDir, "chime.wav"), wav);
  await writeFile(join(worldDir, "stinger.wav"), wav);
  await writeFile(join(worldDir, "notes.txt"), "not audio");

  await writeFile(join(sfxDir, "plugin.json"), JSON.stringify({
    id: "ann.sfx",
    title: { en: "Chime Cue", zh: "\u94c3\u58f0\u63d0\u793a" },
    summary: { en: "Emits a one-shot chime sound on live steps.", zh: "\u5728\u5b9e\u65f6\u6b65\u9aa4\u64ad\u653e\u4e00\u6b21\u6027\u94c3\u58f0\u3002" },
  }));
  await writeFile(join(sfxDir, "index.ts"), `
    import { definePlugin } from "#kernel";
    import { review } from "#contracts/review";
    export default definePlugin({ id: "ann.sfx" }).provide(review, {
      async review(_, ctx) {
        await ctx.show({ type: "sound", asset: "musicdemo/chime.wav" });
        return null;
      },
    });
  `);

  await writeFile(join(worldDir, "world.json"), JSON.stringify({
    title: { en: "Soundstage Bay", zh: "\u58f0\u666f\u6e7e" },
    summary: { en: "A misty bay scored by scene and mood.", zh: "\u968f\u573a\u666f\u4e0e\u6c1b\u56f4\u5207\u6362\u97f3\u4e50\u7684\u96fe\u6e7e\u3002" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.scene", "official.music", "ann.sfx"],
    settings: {
      "official.narrator": { world: "Lanterns sway over Soundstage Bay." },
      "official.scene": {
        places: [
          { id: "harbour", name: "Harbour", mood: "calm" },
          { id: "vault", name: "Vault", mood: "tense" },
          { id: "shrine", name: "Shrine", mood: "solemn" },
          { id: "quiet", name: "Quiet Pier" },
        ],
        start: { place: "harbour", mood: "calm", timeOfDay: "Morning" },
      },
      "official.music": {
        tracks: [
          { id: "harbour-calm", place: "harbour", asset: "musicdemo/calm.wav" },
          { id: "vault-tense", place: "vault", mood: "tense", asset: "musicdemo/tense.wav" },
          { id: "shrine-stinger", place: "shrine", asset: "musicdemo/stinger.wav", loop: false },
        ],
      },
    },
  }));

  await writeFile(join(root, "trusted.json"), JSON.stringify({
    "ann.sfx": consent(snapshot(sfxDir).digest, []),
  }));
  return { packsDir, gamesPath };
}

async function callGameMethod(page: Page, name: string, input: unknown): Promise<void> {
  const ok = await page.evaluate(async ({ name, input }) => {
    const encoded = location.hash.slice(2);
    const res = await fetch(`/games/${encoded}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, input, request: `test-${Date.now()}-${Math.random()}` }),
    });
    const body = (await res.json()) as { ok?: boolean };
    return res.ok && Boolean(body.ok);
  }, { name, input });
  assert.equal(ok, true, `call ${name} should succeed`);
}

test("desktop & phone: audio MIME serving, Sound settings persistence, live track switching, one-shot cue, undo and mist-harbour silence", async (t) => {
  const { packsDir, gamesPath } = await makeMusicPack(t);
  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath], withMistHarbour: true });

  // Verify HTTP MIME type, nosniff header, and rejection of non-audio world files.
  const wavRes = await fetch(`${server.url}/worlds/musicdemo/calm.wav`);
  assert.equal(wavRes.status, 200);
  assert.equal(wavRes.headers.get("content-type"), "audio/wav");
  assert.equal(wavRes.headers.get("x-content-type-options"), "nosniff");
  const badRes = await fetch(`${server.url}/worlds/musicdemo/notes.txt`);
  assert.equal(badRes.status, 404);

  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const wavRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().endsWith(".wav")) wavRequests.push(new URL(req.url()).pathname);
  });

  // Start Soundstage Bay: sound defaults to OFF with zero audio fetches and no Music panel tab.
  await page.locator('[data-slot="world-selector"] button', { hasText: "Soundstage Bay" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");

  assert.equal(await page.evaluate(() => document.documentElement.dataset.sound), "off");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.musicTrack), undefined);
  assert.equal(wavRequests.length, 0);
  const tabs = await page.locator('[data-slot="side-panel"] [role="tab"]').allTextContents();
  assert.equal(tabs.includes("Music"), false, `unexpected Music tab in ${tabs.join(",")}`);
  assert.doesNotMatch(await page.locator("body").innerText(), /calm\.wav|tense\.wav|chime\.wav/);

  // Open Global Settings -> Sound: set volume to 35% and toggle Music & sound ON.
  const soundDialog = await openGlobalSettings(page, "Sound");
  const volumeSlider = soundDialog.getByRole("slider");
  await volumeSlider.focus();
  await page.keyboard.press("Home");
  for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowRight");
  assert.equal(await volumeSlider.getAttribute("aria-valuenow"), "35");
  assert.match((await soundDialog.textContent()) ?? "", /35%/);

  const musicToggle = soundDialog.getByRole("switch", { name: "Music & sound" });
  assert.equal(await musicToggle.isChecked(), false);
  await musicToggle.click();
  assert.equal(await musicToggle.isChecked(), true);
  await soundDialog.getByRole("button", { name: "Close" }).click();
  await soundDialog.waitFor({ state: "hidden" });

  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/calm.wav");
  assert.ok(wavRequests.includes("/worlds/musicdemo/calm.wav"), `wavRequests=${wavRequests.join(",")}`);
  assert.equal(await page.evaluate(() => localStorage.getItem("soundEnabled")), "1");
  assert.equal(await page.evaluate(() => localStorage.getItem("soundVolume")), "0.35");

  // Live step triggers one-shot chime without restarting calm loop.
  await sendAnswer(page, "Listen to the fog bell");
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/calm.wav");
  assert.ok(wavRequests.includes("/worlds/musicdemo/chime.wav"), "live step should play one-shot chime");

  // Move to Shrine (loop: false scene track) -> plays stinger ONCE on live move, never replays on repeat turn/reload/undo.
  await callGameMethod(page, "scene@1/move", { place: "shrine", mood: "solemn" });
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === undefined);
  await page.waitForTimeout(150);
  assert.equal(wavRequests.filter((p) => p.endsWith("/stinger.wav")).length, 1, "one-shot scene track plays once on live move");
  await sendAnswer(page, "Pause inside the shrine");
  await page.waitForTimeout(150);
  assert.equal(wavRequests.filter((p) => p.endsWith("/stinger.wav")).length, 1, "same matched one-shot track does not replay");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");
  await page.waitForTimeout(150);
  assert.equal(wavRequests.filter((p) => p.endsWith("/stinger.wav")).length, 1, "reload does not replay one-shot scene track");

  // Move to Vault (tense) -> switches looping track to tense.wav.
  await callGameMethod(page, "scene@1/move", { place: "vault", mood: "tense" });
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/tense.wav");
  assert.ok(wavRequests.includes("/worlds/musicdemo/tense.wav"));

  // Move to Quiet Pier (no matching track) -> clears active music track cleanly.
  await callGameMethod(page, "scene@1/move", { place: "quiet" });
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === undefined);

  // Undo restores tense.wav cleanly without replaying stinger.
  await callGameMethod(page, "kernel@1/undo", null);
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/tense.wav");
  assert.equal(wavRequests.filter((p) => p.endsWith("/stinger.wav")).length, 1);

  // Reloading preserves Sound preferences & looping track without replaying historical one-shot chime.
  const chimeCountBeforeReload = wavRequests.filter((p) => p.endsWith("/chime.wav")).length;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/tense.wav");
  assert.equal(wavRequests.filter((p) => p.endsWith("/chime.wav")).length, chimeCountBeforeReload);

  // Settings check + toggling Sound OFF clears musicTrack.
  const soundAgain = await openGlobalSettings(page, "Sound");
  assert.equal(await soundAgain.getByRole("switch", { name: "Music & sound" }).isChecked(), true);
  assert.equal(await soundAgain.getByRole("slider").getAttribute("aria-valuenow"), "35");
  await assertNoOverflow(page, "desktop settings dark");
  await soundAgain.getByRole("switch", { name: "Music & sound" }).click();
  assert.equal(await soundAgain.getByRole("switch", { name: "Music & sound" }).isChecked(), false);
  await soundAgain.getByRole("button", { name: "Close" }).click();
  await soundAgain.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.sound), "off");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.musicTrack), undefined);

  // Leaving game cleans up document sound attributes; mist-harbour stays quiet even if sound is enabled.
  await page.locator(".game header .back-link").click();
  await page.locator('[data-slot="world-selector"]').waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.sound), undefined);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.musicTrack), undefined);

  await page.evaluate(() => localStorage.setItem("soundEnabled", "1"));
  await page.locator('[data-slot="world-selector"] button', { hasText: "A Letter for the Lighthouse" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "choice"), "choice");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.musicTrack), undefined);
  assertNoErrors();

  // Phone 390x844 zh-CN: Sound settings localize cleanly with zero overflow.
  const mobile = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  const mobileSound = await openGlobalSettings(mobile.page, "\u58f0\u97f3");
  assert.match((await mobileSound.textContent()) ?? "", /\u58f0\u97f3/);
  assert.match((await mobileSound.textContent()) ?? "", /\u97f3\u4e50\u4e0e\u97f3\u6548/);
  assert.match((await mobileSound.textContent()) ?? "", /\u97f3\u91cf/);
  await assertNoOverflow(mobile.page, "phone settings zh-CN");
  mobile.assertNoErrors();
});

test("pending asset-... looping music auto-starts when bytes arrive without a new turn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-d4-pending-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const worldDir = join(packsDir, "pendingmusic");
  const gamesPath = join(root, "games.db");
  await mkdir(worldDir, { recursive: true });

  const store = createAssetStore(join(root, "assets"));
  const pendingTrack = store.reserve({ kind: "audio", label: "Harbour theme" });
  const pendingStinger = store.reserve({ kind: "audio", label: "Shrine stinger" });
  const pendingStepSfx = store.reserve({ kind: "audio", label: "Undone step sfx" });
  const stepSfxDir = join(packsDir, "stepsfx");
  await mkdir(stepSfxDir, { recursive: true });
  await writeFile(join(stepSfxDir, "plugin.json"), JSON.stringify({
    id: "ann.stepsfx",
    title: { en: "Pending Step SFX" },
    summary: { en: "Emits a pending sound asset on live steps." },
  }));
  await writeFile(join(stepSfxDir, "index.ts"), `
    import { definePlugin } from "#kernel";
    import { review } from "#contracts/review";
    export default definePlugin({ id: "ann.stepsfx" }).provide(review, {
      async review({ news }, ctx) {
        if (news.includes("bell")) await ctx.show({ type: "sound", asset: "${pendingStepSfx.id}" });
        return null;
      },
    });
  `);
  await writeFile(join(root, "trusted.json"), JSON.stringify({
    "ann.stepsfx": consent(snapshot(stepSfxDir).digest, []),
  }));
  await writeFile(join(worldDir, "world.json"), JSON.stringify({
    title: { en: "Pending Score", zh: "\u5f85\u5c31\u7eea\u914d\u4e50" },
    summary: { en: "Waits for pending audio asset.", zh: "\u7b49\u5f85\u5ef6\u8fdf\u97f3\u9891\u3002" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.scene", "official.music", "ann.stepsfx"],
    settings: {
      "official.narrator": { world: "Waves lap against the dock." },
      "official.scene": {
        places: [
          { id: "dock", name: "Dock" },
          { id: "shrine", name: "Shrine" },
          { id: "vault", name: "Vault" },
        ],
        start: { place: "dock" },
      },
      "official.music": {
        tracks: [
          { id: "dock-theme", place: "dock", asset: pendingTrack.id, loop: true },
          { id: "shrine-stinger", place: "shrine", asset: pendingStinger.id, loop: false },
        ],
      },
    },
  }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath] });
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const assetFetches: string[] = [];
  page.on("request", (req) => {
    const p = new URL(req.url()).pathname;
    if (p === `/assets/${pendingTrack.id}` || p === `/assets/${pendingStinger.id}` || p === `/assets/${pendingStepSfx.id}`) assetFetches.push(p);
  });

  await page.evaluate(() => localStorage.setItem("soundEnabled", "1"));
  await page.locator('[data-slot="world-selector"] button', { hasText: "Pending Score" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");

  // While pending, /info is polled and the raw /assets/:id media URL is not prematurely loaded.
  await page.waitForTimeout(200);
  assert.equal(assetFetches.length, 0);

  // Finalize the pending audio asset out-of-band (no new turn) -> player automatically loads and starts it.
  store.put({ id: pendingTrack.id, data: silentWav() });
  await page.waitForFunction(
    (url: string) => document.documentElement.dataset.musicTrack === url && document.documentElement.dataset.sound === "playing",
    `/assets/${pendingTrack.id}`,
  );
  assert.ok(assetFetches.includes(`/assets/${pendingTrack.id}`), "pending audio asset should be fetched once ready");

  // Live step emits a pending step-level sound, then player undoes BEFORE bytes arrive -> screen cancels onceWaits so 0 playback occurs!
  await sendAnswer(page, "Ring the bell");
  await callGameMethod(page, "kernel@1/undo", null);
  await waitForState(page, "idle");
  store.put({ id: pendingStepSfx.id, data: silentWav() });
  await page.waitForTimeout(450);
  assert.equal(assetFetches.includes(`/assets/${pendingStepSfx.id}`), false, "undoing a step cancels its pending step sound");

  // Move to Shrine (pending loop: false stinger) then leave for Vault BEFORE bytes arrive -> pending wait cancels cleanly.
  await callGameMethod(page, "scene@1/move", { place: "shrine" });
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === undefined);
  await callGameMethod(page, "scene@1/move", { place: "vault" });
  store.put({ id: pendingStinger.id, data: silentWav() });
  await page.waitForTimeout(450);
  assert.equal(assetFetches.includes(`/assets/${pendingStinger.id}`), false, "leaving scene cancels pending loop: false stinger");
  assertNoErrors();
});
