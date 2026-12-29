import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { consent, snapshot } from "../../cli/plugins.ts";
import { createAssetStore } from "../../plugins/assets/index.ts";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertInViewport,
  assertNoOverflow,
  callMethod,
  launchBrowser,
  makeTestPng,
  makeTestWav,
  openApp,
  openGameSettings,
  openGlobalSettings,
  openWorld,
  selectRadixOption,
  sendAnswer,
  startDemoGame,
  startMockAiServer,
  startServer,
  toggleColorMode,
  waitForState,
} from "./harness.ts";

describe("media-audio-assets", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

test("Music MIME/controls/stinger/pending auto-start/cancel + F2 sound-only silence/setting undo + phone zh-CN Sound", async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "covel-media-pack-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const wav = makeTestWav(0.2);

  // Build Soundstage Bay, Pending Score, and F2 Browser World in one packs dir.
  const [musicDir, sfxDir, pendDir, pendSfxDir, f2Dir, f2BgmDir] = ["musicdemo", "musicsfx", "pendingmusic", "stepsfx", "f2probe", "f2bgm"].map((d) => join(packsDir, d));
  for (const d of [musicDir!, sfxDir!, pendDir!, pendSfxDir!, f2Dir!, f2BgmDir!]) await mkdir(d, { recursive: true });
  for (const f of ["calm.wav", "tense.wav", "chime.wav", "stinger.wav"]) await writeFile(join(musicDir!, f), wav);
  await writeFile(join(musicDir!, "notes.txt"), "not audio");
  await writeFile(join(sfxDir!, "plugin.json"), JSON.stringify({ id: "ann.sfx", title: { en: "Chime Cue" }, summary: { en: "One-shot chime" } }));
  await writeFile(join(sfxDir!, "index.ts"), `import { definePlugin } from "#kernel"; import { review } from "#contracts/review"; export default definePlugin({ id: "ann.sfx" }).provide(review, { async review(_, ctx) { await ctx.show({ type: "sound", asset: "musicdemo/chime.wav" }); return null; } });`);
  await writeFile(join(musicDir!, "world.json"), JSON.stringify({
    title: { en: "Soundstage Bay", zh: "\u58f0\u666f\u6e7e" }, summary: { en: "Misty bay scored by scene." },
    main: "official.narrator", plugins: ["official.narrator", "official.scene", "official.music", "ann.sfx"],
    settings: {
      "official.narrator": { world: "Lanterns sway over Soundstage Bay." },
      "official.scene": { places: [{ id: "harbour", name: "Harbour", mood: "calm" }, { id: "vault", name: "Vault", mood: "tense" }, { id: "shrine", name: "Shrine", mood: "solemn" }, { id: "quiet", name: "Quiet Pier" }], start: { place: "harbour", mood: "calm", timeOfDay: "Morning" } },
      "official.music": { tracks: [{ id: "harbour-calm", place: "harbour", asset: "musicdemo/calm.wav" }, { id: "vault-tense", place: "vault", mood: "tense", asset: "musicdemo/tense.wav" }, { id: "shrine-stinger", place: "shrine", asset: "musicdemo/stinger.wav", loop: false }] },
    },
  }));

  const store = createAssetStore(join(root, "assets"));
  const pendingTrack = store.reserve({ kind: "audio", label: "Harbour theme" });
  const pendingStinger = store.reserve({ kind: "audio", label: "Shrine stinger" });
  const pendingStepSfx = store.reserve({ kind: "audio", label: "Undone step sfx" });
  await writeFile(join(pendSfxDir!, "plugin.json"), JSON.stringify({ id: "ann.stepsfx", title: { en: "Pending Step SFX" }, summary: { en: "Pending step sound" } }));
  await writeFile(join(pendSfxDir!, "index.ts"), `import { definePlugin } from "#kernel"; import { review } from "#contracts/review"; export default definePlugin({ id: "ann.stepsfx" }).provide(review, { async review({ news }, ctx) { if (news.includes("bell")) await ctx.show({ type: "sound", asset: "${pendingStepSfx.id}" }); return null; } });`);
  await writeFile(join(pendDir!, "world.json"), JSON.stringify({
    title: { en: "Pending Score" }, summary: { en: "Waits for pending audio asset." },
    main: "official.narrator", plugins: ["official.narrator", "official.scene", "official.music", "ann.stepsfx"],
    settings: {
      "official.narrator": { world: "Waves lap against the dock." },
      "official.scene": { places: [{ id: "dock", name: "Dock" }, { id: "shrine", name: "Shrine" }, { id: "vault", name: "Vault" }], start: { place: "dock" } },
      "official.music": { tracks: [{ id: "dock-theme", place: "dock", asset: pendingTrack.id, loop: true }, { id: "shrine-stinger", place: "shrine", asset: pendingStinger.id, loop: false }] },
    },
  }));

  await writeFile(join(f2BgmDir!, "plugin.json"), JSON.stringify({ id: "ann.bgm", title: { en: "BGM Only" }, summary: { en: "Sound-only panel" } }));
  await writeFile(join(f2BgmDir!, "index.ts"), `import { definePlugin, view } from "#kernel"; export default definePlugin({ id: "ann.bgm" }).provide(view, { show: async () => [{ place: "panel", block: { type: "sound", asset: "f2probe/panel.ogg", loop: true } }] });`);
  await writeFile(join(f2Dir!, "plugin.json"), JSON.stringify({ id: "ann.f2", title: { en: "F2 Probe" }, summary: { en: "Scene, sound and player settings" } }));
  await writeFile(join(f2Dir!, "world.json"), JSON.stringify({
    title: { en: "F2 Browser World" }, main: "official.narrator", plugins: ["official.narrator", "ann.f2", "ann.bgm"],
    settings: { "official.narrator": { world: "Mist hangs over the harbour." } },
  }));
  await writeFile(join(f2Dir!, "bg.png"), makeTestPng(8, 8));
  await writeFile(join(f2Dir!, "index.ts"), `import { definePlugin, view } from "#kernel"; import { review } from "#contracts/review"; import { z } from "zod";
    export default definePlugin({ id: "ann.f2", settings: z.strictObject({ tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }) }) })
      .provide(review, { async review(_, ctx) { await ctx.show({ type: "sound", asset: "f2probe/chime.ogg" }); return null; } })
      .provide(view, { show: async (_, ctx) => [
        { place: "scene", block: { type: "card", title: "STAGE-BG", image: "f2probe/bg.png" } },
        { place: "scene", block: { type: "sound", asset: "f2probe/bgm.ogg", loop: true } },
        { place: "focus", block: { type: "sound", asset: "f2probe/focus.ogg", loop: true } },
        { place: "ideas", block: { type: "choices", options: [{ label: "Listen closely", call: "main@1/respond", input: { text: "Listen closely" } }] } },
        { place: "panel", block: { type: "text", text: "tone=" + ctx.settings.tone } },
      ] });`);
  await writeFile(join(root, "trusted.json"), JSON.stringify({
    "ann.sfx": consent(snapshot(sfxDir!).digest, []), "ann.stepsfx": consent(snapshot(pendSfxDir!).digest, []),
    "ann.f2": consent(snapshot(f2Dir!).digest, []), "ann.bgm": consent(snapshot(f2BgmDir!).digest, []),
  }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", join(root, "games.db")], withMistHarbour: true });

  // HTTP MIME, nosniff, and non-audio 404.
  const wavRes = await fetch(`${server.url}/worlds/musicdemo/calm.wav`);
  assert.equal(wavRes.status, 200);
  assert.equal(wavRes.headers.get("content-type"), "audio/wav");
  assert.equal(wavRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await fetch(`${server.url}/worlds/musicdemo/notes.txt`)).status, 404);

  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const wavReqs: string[] = []; const f2MediaReqs: string[] = []; const assetFetches: string[] = [];
  page.on("request", (req) => {
    const p = new URL(req.url()).pathname;
    if (p.endsWith(".wav")) wavReqs.push(p);
    if (/\.(ogg|mp3)$/.test(p)) f2MediaReqs.push(p);
    if (p === `/assets/${pendingTrack.id}` || p === `/assets/${pendingStinger.id}` || p === `/assets/${pendingStepSfx.id}`) assetFetches.push(p);
  });

  // Part A: Soundstage Bay (Sound OFF -> 0 reqs, 35% + ON, live track switch, one-shot stinger once-only, undo, reload).
  await openWorld(page, "Soundstage Bay");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.sound), "off");
  assert.equal(wavReqs.length, 0);
  assert.equal((await page.locator('[data-slot="side-panel"] [role="tab"]').allTextContents()).includes("Music"), false);
  assert.doesNotMatch(await page.locator("body").innerText(), /calm\.wav|tense\.wav|chime\.wav/);

  const soundDlg = await openGlobalSettings(page, "Sound");
  const slider = soundDlg.getByRole("slider");
  await slider.focus();
  await page.keyboard.press("Home");
  for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowRight");
  assert.equal(await slider.getAttribute("aria-valuenow"), "35");
  await soundDlg.getByRole("switch", { name: "Music & sound" }).click();
  await soundDlg.getByRole("button", { name: "Close" }).click();

  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/calm.wav");
  assert.equal(await page.evaluate(() => localStorage.getItem("soundVolume")), "0.35");
  const chimeReq = page.waitForRequest((req) => new URL(req.url()).pathname === "/worlds/musicdemo/chime.wav");
  await sendAnswer(page, "Listen to the fog bell");
  await chimeReq;
  assert.ok(wavReqs.includes("/worlds/musicdemo/chime.wav"));

  await callMethod(page, "scene@1/move", { place: "shrine", mood: "solemn" });
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === undefined);
  await page.waitForTimeout(150);
  assert.equal(wavReqs.filter((p) => p.endsWith("/stinger.wav")).length, 1);
  await sendAnswer(page, "Pause inside the shrine");
  await page.waitForTimeout(150);
  assert.equal(wavReqs.filter((p) => p.endsWith("/stinger.wav")).length, 1);
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForState(page, "idle");
  await page.waitForTimeout(150);
  assert.equal(wavReqs.filter((p) => p.endsWith("/stinger.wav")).length, 1);

  await callMethod(page, "scene@1/move", { place: "vault", mood: "tense" });
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/tense.wav");
  await callMethod(page, "scene@1/move", { place: "quiet" });
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === undefined);
  await callMethod(page, "kernel@1/undo", null);
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/tense.wav");
  assert.equal(wavReqs.filter((p) => p.endsWith("/stinger.wav")).length, 1);

  const chimesBefore = wavReqs.filter((p) => p.endsWith("/chime.wav")).length;
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForState(page, "idle");
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/musicdemo/tense.wav");
  assert.equal(wavReqs.filter((p) => p.endsWith("/chime.wav")).length, chimesBefore);

  // Part B: Pending Score (pending BGM auto-starts on put; undo cancels pending step SFX; leaving cancels pending stinger).
  await page.locator(".game header .back-link").click();
  await page.locator('[data-slot="world-selector"]').waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.sound), undefined);
  await openWorld(page, "Pending Score");
  await page.waitForTimeout(180);
  assert.equal(assetFetches.length, 0);

  store.put({ id: pendingTrack.id, data: wav });
  await page.waitForFunction((u: string) => document.documentElement.dataset.musicTrack === u && document.documentElement.dataset.sound === "playing", `/assets/${pendingTrack.id}`);
  assert.ok(assetFetches.includes(`/assets/${pendingTrack.id}`));

  await sendAnswer(page, "Ring the bell");
  await callMethod(page, "kernel@1/undo", null);
  await waitForState(page, "idle");
  store.put({ id: pendingStepSfx.id, data: wav });
  await page.waitForTimeout(350);
  assert.equal(assetFetches.includes(`/assets/${pendingStepSfx.id}`), false);

  await callMethod(page, "scene@1/move", { place: "shrine" });
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === undefined);
  await callMethod(page, "scene@1/move", { place: "vault" });
  store.put({ id: pendingStinger.id, data: wav });
  await page.waitForTimeout(350);
  assert.equal(assetFetches.includes(`/assets/${pendingStinger.id}`), false);

  // Part C: F2 Browser World (sound-only plugins create 0 empty tabs/folds, don't hide composer/ideas, 0 media reqs, kernel@1/change set + undo).
  await page.evaluate(() => localStorage.setItem("soundEnabled", "0"));
  await page.locator(".game header .back-link").click();
  await openWorld(page, "F2 Browser World");
  const tabs = await page.locator('[data-slot="side-panel"] [role="tab"]').allTextContents();
  assert.ok(tabs.includes("F2 Probe") && !tabs.includes("BGM Only"));
  assert.equal(await page.locator(".turn-updates").count(), 0);
  assert.equal(await page.locator('form[data-slot="composer"]').isVisible(), true);
  assert.equal(await page.locator(".focus.ideas button", { hasText: "Listen closely" }).isVisible(), true);
  await page.locator('[data-slot="reading-scene"]', { hasText: "STAGE-BG" }).waitFor({ state: "visible" });
  assert.doesNotMatch(await page.locator("body").innerText(), /chime\.ogg|bgm\.ogg|panel\.ogg|focus\.ogg/);
  const draft = page.locator('[data-slot="composer-input"]');
  const ideas = page.getByRole("button", { name: "Action ideas" });
  const calls: string[] = [];
  page.on("request", (req) => { if (req.url().endsWith("/call")) calls.push(req.postDataJSON().name); });
  for (const mode of ["read", "stage", "popover"]) {
    if (mode === "stage") await page.locator(".view-toggle button").nth(1).click();
    if (mode === "popover") await ideas.click();
    else await page.locator(".view-toggle button").first().focus();
    await page.keyboard.press("1");
    assert.equal(await draft.inputValue(), "Listen closely", mode);
    if (mode === "popover") await page.locator(".focus.ideas").waitFor({ state: "hidden" });
    assert.equal(await draft.evaluate((el) => el === document.activeElement), true);
    await draft.fill("");
  }
  assert.deepEqual(calls, [], "shortcuts only fill the draft");
  await draft.fill("Wait here");
  await ideas.focus();
  await page.keyboard.press("1");
  assert.equal(await draft.inputValue(), "Wait here");
  await ideas.click();
  await page.locator(".focus.ideas button", { hasText: "Listen closely" }).click();
  await page.locator(".focus.ideas").waitFor({ state: "hidden" });
  assert.equal(await draft.inputValue(), "Listen closely");
  await page.locator('[data-slot="draft-undo-bar"]').getByRole("button", { name: "Undo" }).click();
  assert.equal(await draft.inputValue(), "Wait here");
  await page.locator(".view-toggle button").first().click();
  await sendAnswer(page, "Listen closely");
  assert.equal(await page.locator(".turn-updates").count(), 0);
  await callMethod(page, "kernel@1/change", { set: { "ann.f2": { tone: "tense" } } });
  await page.waitForFunction(() => (document.querySelector('[data-slot="side-panel"] .side-body')?.textContent ?? "").includes("tone=tense"));
  assert.match((await page.locator(".story").textContent()) ?? "", /Updated F2 Probe/);
  await callMethod(page, "kernel@1/undo", null);
  await page.waitForFunction(() => (document.querySelector('[data-slot="side-panel"] .side-body')?.textContent ?? "").includes("tone=calm"));
  assert.deepEqual(f2MediaReqs, []);
  await assertClean();

  const mobile = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  const mSound = await openGlobalSettings(mobile.page, "\u58f0\u97f3");
  assert.match((await mSound.textContent()) ?? "", /\u97f3\u4e50\u4e0e\u97f3\u6548/);
  await assertNoOverflow(mobile.page, "phone zh-CN sound settings");
  await mobile.assertClean();
});

test("Speech & Image: demo hides buttons, cached Listen replay, Illustrate 320x180 PNG, Compare hide on covel:models, 10-step window survival, clear, and phone zh-CN", async (t: TestContext) => {
  const png320 = makeTestPng(320, 180).toString("base64");
  const wav2s = makeTestWav(2);
  let speechCalls = 0; let imageCalls = 0;
  const mock = await startMockAiServer(t, {
    reply: "Lantern light trembles across the wet cobbles of Mist Harbour.",
    async onRequest(req, _body, res) {
      const url = req.url ?? "";
      if (url.endsWith("/audio/speech")) { speechCalls++; res.writeHead(200, { "content-type": "audio/wav", "content-length": String(wav2s.length) }).end(wav2s); return true; }
      if (url.endsWith("/images/generations")) { imageCalls++; await new Promise((r) => setTimeout(r, 150)); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: png320 }] })); return true; }
      return false;
    },
  });

  const server = await startServer(t);
  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  assert.equal(await page.locator(".prose-listen, .prose-illustrate, .prose-actions").count(), 0);

  // Configure speech & image via Global Settings -> Models (verifying OpenAI placeholder hint too).
  const dlg = await openGlobalSettings(page, "Models");
  const typeSelect = dlg.getByRole("combobox", { name: "API type" }).first();
  await selectRadixOption(page, typeSelect, "OpenAI");
  const urlInput = dlg.getByRole("textbox", { name: "API address" }).first();
  assert.match((await urlInput.getAttribute("placeholder")) ?? "", /api\.openai\.com/);
  await selectRadixOption(page, typeSelect, "OpenAI-compatible");
  await urlInput.fill(mock.baseUrl);
  await dlg.getByRole("textbox", { name: "Default model" }).fill("main/mock-chat");
  await dlg.getByRole("textbox", { name: "Read aloud (speech)" }).fill("main/mock-tts");
  await dlg.getByRole("textbox", { name: "Illustration (image)" }).fill("main/mock-img");
  await dlg.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).waitFor({ state: "visible" });
  await dlg.getByRole("button", { name: "Close" }).click();

  await sendAnswer(page, "Walk down to the jetty.");
  assert.equal(speechCalls === 0 && imageCalls === 0, true);

  // Listen: fetches WAV once, stops, replays cached without extra /audio/speech request.
  const listenBtn = page.locator(".prose-listen").last();
  await assertInViewport(page, listenBtn, "desktop Listen button");
  const audioResp = page.waitForResponse((r) => r.url().includes("/assets/asset-") && r.status() === 200);
  await listenBtn.click();
  assert.equal((await audioResp).headers()["content-type"], "audio/wav");
  await page.waitForFunction(() => [...document.querySelectorAll(".prose-listen")].at(-1)?.getAttribute("aria-pressed") === "true");
  await listenBtn.click();
  await listenBtn.click();
  await page.waitForFunction(() => [...document.querySelectorAll(".prose-listen")].at(-1)?.getAttribute("aria-pressed") === "true");
  assert.equal(speechCalls, 1);
  await listenBtn.click();

  // Illustrate: 202 placeholder -> ready 320x180 PNG -> light mode no overflow.
  const imgResp = page.waitForResponse((r) => r.url().includes("/assets/asset-") && !r.url().endsWith("/info") && r.status() === 200);
  await page.locator(".prose-illustrate").last().click();
  await page.locator(".prose-picture [data-asset-id]").last().waitFor({ state: "visible" });
  assert.equal((await imgResp).headers()["content-type"], "image/png");
  const img = page.locator('.prose-picture img[data-state="ready"]').last();
  await img.waitFor({ state: "visible" });
  const savedImgSrc = (await img.getAttribute("src"))!;
  assert.deepEqual(await img.evaluate((n: HTMLImageElement) => ({ ok: n.complete, w: n.naturalWidth, h: n.naturalHeight })), { ok: true, w: 320, h: 180 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForState(page, "idle");
  const reloadedImg = page.locator(`.prose-picture img[data-state="ready"][src="${savedImgSrc}"]`);
  await reloadedImg.waitFor({ state: "visible" });
  assert.deepEqual(await reloadedImg.evaluate((n: HTMLImageElement) => ({ ok: n.complete, w: n.naturalWidth, h: n.naturalHeight })), { ok: true, w: 320, h: 180 });
  await toggleColorMode(page);
  await assertNoOverflow(page, "desktop light illustration + speech");
  await toggleColorMode(page);

  // Version Compare hides dynamically added .prose-picture AND .prose-actions (even after covel:models).
  await page.locator(".said .said-edit").last().click();
  const form = page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill("Call out to the watchman");
  await form.locator('button[type="submit"]').click();
  await page.locator(".said-text", { hasText: "Call out to the watchman" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const branched = page.locator(".story article").last();
  await branched.locator(".prose-illustrate").click();
  await branched.locator('.prose-picture img[data-state="ready"]').waitFor({ state: "visible" });
  const compareBtn = page.locator(".reply-versions").getByRole("button", { name: "Compare" });
  await compareBtn.click();
  await page.locator(".version-compare .version-card").first().waitFor({ state: "visible" });
  assert.equal(await branched.locator(".prose-picture, .prose-actions").count(), 0);
  await page.evaluate(() => dispatchEvent(new Event("covel:models")));
  assert.equal(await branched.locator(".prose-actions").count(), 0);
  await compareBtn.click();
  await branched.locator('.prose-picture img[data-state="ready"]').waitFor({ state: "visible" });
  await branched.locator(".prose-actions").waitFor({ state: "visible" });

  // Reading-window survival across 10-step shift + Show earlier redraw.
  await page.evaluate(() => { localStorage.setItem("visibleMessages", "10"); dispatchEvent(new Event("covel:reading")); });
  while ((await page.locator(".story .prose").count()) < 10) await sendAnswer(page, `Walk step ${await page.locator(".story .prose").count()}`);
  const imgCallsBeforeWin = imageCalls;
  await page.locator(".prose-illustrate").last().click();
  const winImg = page.locator('.prose-picture img[data-state="ready"]').last();
  await winImg.waitFor({ state: "visible" });
  const winSrc = (await winImg.getAttribute("src"))!;
  await form.getByRole("textbox").fill("Shift window step");
  await form.locator('button[type="submit"]').click();
  await page.locator("button.show-earlier").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const persisted = page.locator(`.prose-picture img[data-state="ready"][src="${winSrc}"]`);
  await persisted.waitFor({ state: "visible" });
  await page.locator("button.show-earlier").click();
  await persisted.waitFor({ state: "visible" });
  assert.equal(imageCalls, imgCallsBeforeWin + 1);

  // Clearing speech & image roles immediately hides all buttons.
  const clrDlg = await openGlobalSettings(page, "Models");
  await clrDlg.getByRole("textbox", { name: "Read aloud (speech)" }).fill("");
  await clrDlg.getByRole("textbox", { name: "Illustration (image)" }).fill("");
  await clrDlg.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).last().waitFor({ state: "visible" });
  await clrDlg.getByRole("button", { name: "Close" }).click();
  assert.equal(await page.locator(".prose-listen, .prose-illustrate").count(), 0);
  await assertClean();

  // Phone zh-CN: localized Listen & Illustrate work cleanly without overflow.
  writeFileSync(server.modelsPath, JSON.stringify({ providers: { main: { type: "openai-compatible", url: mock.baseUrl } }, text: { default: "main/mock-chat", speech: "main/mock-tts", image: "main/mock-img" } }));
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await startDemoGame(phone.page);
  const zhListen = phone.page.locator(".prose-listen").last();
  const zhIllustrate = phone.page.locator(".prose-illustrate").last();
  assert.equal(await zhListen.textContent(), "\u6717\u8bfb");
  assert.equal(await zhIllustrate.textContent(), "\u751f\u6210\u63d2\u56fe");
  await zhListen.click();
  await phone.page.waitForFunction(() => [...document.querySelectorAll(".prose-listen")].at(-1)?.textContent === "\u505c\u6b62\u6717\u8bfb");
  await zhListen.click();
  await zhIllustrate.click();
  await phone.page.locator('.prose-picture img[data-state="ready"]').last().waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN speech & image");
  await phone.assertClean();
});

test("Assets: pending reserve -> assets@1/put swap, failed fallback, portrait upload -> Add to cast -> undo, SVG rejection, and phone zh-CN", async (t: TestContext) => {
  const png = makeTestPng(2, 2);
  const root = await mkdtemp(join(tmpdir(), "covel-assets-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const packDir = join(packsDir, "atelier");
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, "plugin.json"), JSON.stringify({ id: "ann.sketch", title: { en: "Sketcher" }, summary: { en: "Reserves pending images" }, uses: ["assets@1"] }));
  await writeFile(join(packDir, "index.ts"), `import { definePlugin } from "#kernel"; import { assets } from "#contracts/assets"; import { review } from "#contracts/review";
    export default definePlugin({ id: "ann.sketch", uses: { assets } }).provide(review, {
      async review({ news }, ctx) {
        if (news.includes("sketch")) { const info = await ctx.use.assets.reserve({ kind: "image", label: "Harbour sketch" }); await ctx.show({ type: "card", title: "Harbour sketch", image: info.id }); }
        if (news.includes("broken")) { const info = await ctx.use.assets.reserve({ kind: "image", label: "Broken sketch" }); await ctx.use.assets.fail({ id: info.id, reason: "offline" }); await ctx.show({ type: "card", title: "Broken sketch", image: info.id }); }
        return null;
      },
    });`);
  await writeFile(join(packDir, "world.json"), JSON.stringify({
    title: { en: "Harbour Atelier" }, main: "official.narrator", plugins: ["official.narrator", "official.scene", "ann.sketch"],
    settings: { "official.narrator": { world: "Sunlight fills the seaside studio." }, "official.scene": { places: [{ id: "studio", name: "Studio" }], start: { place: "studio", present: [] } } },
  }));
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.sketch": consent(snapshot(packDir).digest, ["assets@1"]) }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", join(root, "games.db")] });
  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await openWorld(page, "Harbour Atelier");

  await sendAnswer(page, "Please sketch the pier");
  const slot = page.locator('[data-asset-id][data-state="pending"]').first();
  await slot.waitFor({ state: "visible" });
  const assetId = (await slot.getAttribute("data-asset-id"))!;
  assert.match(assetId, /^asset-[a-z0-9]+$/);

  const gameId = decodeURIComponent(new URL(page.url()).hash.slice(2));
  await callMethod(page, "assets@1/put", { id: assetId, mime: "image/png", data: png.toString("base64") });
  const readySlot = page.locator(`img[data-asset-id="${assetId}"][data-state="ready"]`);
  await readySlot.waitFor({ state: "visible" });
  await page.waitForFunction(
    (id) => {
      const img = document.querySelector<HTMLImageElement>(`img[data-asset-id="${id}"][data-state="ready"]`);
      return Boolean(img && img.complete && img.naturalWidth > 0);
    },
    assetId,
  );
  assert.ok(await readySlot.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0));

  await sendAnswer(page, "Try a broken sketch");
  await page.locator('[data-asset-id][data-state="failed"]').first().waitFor({ state: "visible" });

  // Portrait upload -> Add to cast -> undo reverts cleanly.
  const drawer = await openGameSettings(page);
  const portraits = drawer.locator("section", { hasText: "Portraits" });
  await portraits.getByRole("textbox").fill("Mio");
  await portraits.locator('input[type="file"]').setInputFiles({ name: "mio.png", mimeType: "image/png", buffer: png });
  const thumb = portraits.locator('[data-slot="surface-card"] img[data-state="ready"]').first();
  await thumb.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-slot="surface-card"] img[data-state="ready"]');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
  assert.ok(await thumb.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0));
  const addCall = page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/call") && r.status() === 200);
  await portraits.getByRole("button", { name: "Add to cast" }).click();
  await addCall;
  assert.equal(await drawer.isVisible(), true);
  await drawer.getByRole("button", { name: "Close" }).click();
  await page.locator(".story .message", { hasText: "Added Scene" }).last().waitFor({ state: "visible" });
  await callMethod(page, "kernel@1/undo", null);
  await page.locator(".story .message", { hasText: "Added Scene" }).waitFor({ state: "detached" });
  await assertClean();

  // Invalid SVG upload rejected cleanly; phone zh-CN renders portrait drawer cleanly.
  const bad = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true, path: `/#/${encodeURIComponent(gameId)}` });
  const badPortraits = (await openGameSettings(bad.page)).locator("section", { hasText: "Portraits" });
  await badPortraits.locator('input[type="file"]').setInputFiles({ name: "evil.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg><script>alert(1)</script></svg>") });
  await badPortraits.getByRole("alert").waitFor({ state: "visible" });

  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN", path: `/#/${encodeURIComponent(gameId)}` });
  await (await openGameSettings(phone.page)).locator('[data-slot="surface-card"] img[data-state="ready"]').first().waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN portrait drawer");
  await phone.assertClean();
});
});
