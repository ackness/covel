import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import {
  VIEWPORTS,
  assertNoCspViolations,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  selectRadixOption,
  sendAnswer,
  startDemoGame,
  waitForState,
} from "./harness.ts";

const BG_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEElEQVR42mNk+M9Qz0AEYAIA1wED/0K9mHAAAAAASUVORK5CYII=",
  "base64",
);
const PORTRAIT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAD0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makePlayableWav(durationMs = 1500): Buffer {
  const sampleRate = 8000;
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 2000), 44 + i * 2);
  }
  return buf;
}

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function makeMediaStagePack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-media-stage-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "mediastage");
  await mkdir(worldDir, { recursive: true });
  await writeFile(join(worldDir, "pier.png"), BG_PNG);
  await writeFile(join(worldDir, "su.png"), PORTRAIT_PNG);
  await writeFile(join(worldDir, "lin.png"), PORTRAIT_PNG);
  await writeFile(join(worldDir, "calm.wav"), makePlayableWav(1200));
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Media Stage", zh: "\u5a92\u4f53\u821e\u53f0" },
      summary: { en: "Scene, music, and relations showcase.", zh: "\u573a\u666f\u3001\u97f3\u4e50\u4e0e\u5173\u7cfb\u7f51\u6f14\u793a\u3002" },
      main: "official.narrator-dialogue",
      plugins: ["official.narrator-dialogue", "official.scene", "official.music", "official.relations", "official.lore"],
      settings: {
        "official.narrator-dialogue": { world: "Mist gathers over the lantern pier." },
        "official.lore": {
          entries: [
            { id: "su", name: "Su Yao", keys: ["Su Yao", "pier"], text: "Harbor clerk.", about: "Harbor clerk at Lantern Pier.", category: "person", always: true, image: "mediastage/su.png" },
          ],
        },
        "official.scene": {
          places: [{ id: "pier", name: "Lantern Pier", image: "mediastage/pier.png", mood: "calm" }],
          cast: [
            { id: "su", name: "Su Yao", image: "mediastage/su.png" },
            { id: "lin", name: "Captain Lin", image: "mediastage/lin.png" },
          ],
          start: { place: "pier", present: ["su", "lin"], mood: "calm", timeOfDay: "Morning" },
        },
        "official.music": {
          tracks: [{ id: "pier-calm", place: "pier", asset: "mediastage/calm.wav" }],
        },
        "official.relations": {
          entities: [
            { id: "su", name: "Su Yao", kind: "person", about: "Harbor clerk" },
            { id: "lin", name: "Captain Lin", kind: "person", about: "Skipper" },
            { id: "guild", name: "Tide Guild", kind: "faction", about: "Merchants" },
          ],
          relations: [
            { from: "su", to: "guild", label: "Clerk", attitude: "ally", mutual: true },
            { from: "lin", to: "su", label: "Owes favor", attitude: "friendly", mutual: false },
          ],
        },
      },
    }),
  );
  return dir;
}

async function startMockMediaServer(t: TestContext) {
  const wav = makePlayableWav(2200);
  const pngB64 = BG_PNG.toString("base64");
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    const url = req.url ?? "/";
    if (url.endsWith("/audio/speech")) {
      res.writeHead(200, { "content-type": "audio/wav", "content-length": String(wav.length) }).end(wav);
      return;
    }
    if (url.endsWith("/images/generations")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: pngB64 }] }));
      return;
    }
    if (url.endsWith("/chat/completions")) {
      res.writeHead(200, { "content-type": "text/event-stream" })
        .end(sseChunk('Su Yao: "The harbor bell rings through the fog."', "stop") + "data: [DONE]\n\n");
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}/v1`;
}

async function callGameMethod(page: Page, name: string, input: unknown): Promise<void> {
  const ok = await page.evaluate(async ({ name, input }) => {
    const encoded = location.hash.slice(2);
    const res = await fetch(`/games/${encoded}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, input, request: `test-${Date.now()}-${Math.random()}` }),
    });
    return res.ok;
  }, { name, input });
  assert.equal(ok, true, `${name} should succeed`);
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("MediaLightbox, Topbar sound toggle, Relations pan/zoom/fit, Stage immersive + leaving sprite fade, and game commands", async (t) => {
  const packsDir = await makeMediaStagePack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, {
    world: "Media Stage",
    intro: 'Cold fog curls along the pier.\nSu Yao: "Look closely at the pier."',
  });

  // 1. MediaLightbox on dialogue avatar: zoom in/out/reset + keyboard + Esc.
  const avatarTrigger = page.locator('[data-slot="lightbox-trigger"]:has(.dialogue-avatar)').first();
  await avatarTrigger.waitFor({ state: "visible" });
  await avatarTrigger.click();
  const lightbox = page.locator('[data-slot="media-lightbox"]');
  await lightbox.waitFor({ state: "visible" });
  assert.equal(await lightbox.locator('[data-slot="lightbox-zoom-level"]').textContent(), "100%");
  await lightbox.locator('[data-slot="lightbox-zoom-in"]').click();
  assert.equal(await lightbox.locator('[data-slot="lightbox-zoom-level"]').textContent(), "150%");
  await page.keyboard.press("+");
  assert.equal(await lightbox.locator('[data-slot="lightbox-zoom-level"]').textContent(), "200%");
  await page.keyboard.press("-");
  assert.equal(await lightbox.locator('[data-slot="lightbox-zoom-level"]').textContent(), "150%");
  await lightbox.locator('[data-slot="lightbox-reset"]').click();
  assert.equal(await lightbox.locator('[data-slot="lightbox-zoom-level"]').textContent(), "100%");
  await page.keyboard.press("Escape");
  await lightbox.waitFor({ state: "hidden" });

  // Also test MediaLightbox on a SidePanel Codex portrait card image (unconditional assertion).
  await page.getByRole("tab", { name: "Codex" }).click();
  const sideCardTrigger = page.locator('[data-slot="side-card"] [data-slot="lightbox-trigger"]').first();
  await sideCardTrigger.waitFor({ state: "visible" });
  await sideCardTrigger.click();
  await lightbox.waitFor({ state: "visible" });
  assert.match((await lightbox.locator('[data-slot="lightbox-image"]').getAttribute("src")) ?? "", /su\.png/);
  await page.keyboard.press("Escape");
  await lightbox.waitFor({ state: "hidden" });

  // 2. Topbar sound toggle synced live with Global Settings Sound switch + covel:game-command mute.
  const soundToggle = page.locator('[data-slot="sound-toggle"]');
  await soundToggle.waitFor({ state: "visible" });
  assert.equal(await soundToggle.getAttribute("aria-pressed"), "true");
  await soundToggle.click();
  assert.equal(await soundToggle.getAttribute("aria-pressed"), "false");
  await page.waitForFunction(() => localStorage.getItem("soundEnabled") === "1" && document.documentElement.dataset.musicTrack === "/worlds/mediastage/calm.wav");

  const settings = await openGlobalSettings(page, "Sound");
  const soundSwitch = settings.getByRole("switch").first();
  assert.equal(await soundSwitch.getAttribute("aria-checked"), "true");
  await soundSwitch.click();
  assert.equal(await soundSwitch.getAttribute("aria-checked"), "false");
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  assert.equal(await soundToggle.getAttribute("aria-pressed"), "true");

  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action: "mute" } })));
  assert.equal(await soundToggle.getAttribute("aria-pressed"), "false");

  // 3. RelationsGraph expanded dialog: zoom controls, keyboard +/-/0, pointer pan, and Fit reset.
  await page.getByRole("tab", { name: "Relations" }).click();
  await page.locator('[data-slot="relations-expand"]').click();
  const relDialog = page.locator('[data-slot="relations-dialog"]');
  await relDialog.waitFor({ state: "visible" });
  const relSvg = relDialog.locator("svg.rel-graph");
  const initViewBox = await relSvg.getAttribute("viewBox");
  assert.ok(initViewBox);
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "100%");
  assert.equal(await relDialog.locator('[data-slot="graph-fit"]').isDisabled(), true);

  await relDialog.locator('[data-slot="graph-zoom-in"]').click();
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "125%");
  assert.notEqual(await relSvg.getAttribute("viewBox"), initViewBox);
  assert.equal(await relDialog.locator('[data-slot="graph-fit"]').isDisabled(), false);

  await page.keyboard.press("+");
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "150%");
  await page.keyboard.press("-");
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "125%");

  // Native non-passive wheel zoom must prevent default and update zoom level.
  const wheelPrevented = await relSvg.evaluate((svg) => {
    const ev = new WheelEvent("wheel", { deltaY: -120, cancelable: true, bubbles: true });
    svg.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(wheelPrevented, true, "expanded Relations SVG wheel listener must be non-passive");
  await relDialog.locator('[data-slot="graph-zoom-level"]', { hasText: "150%" }).waitFor({ state: "visible" });
  await page.keyboard.press("-");
  await relDialog.locator('[data-slot="graph-zoom-level"]', { hasText: "125%" }).waitFor({ state: "visible" });

  const zoomedViewBox = await relSvg.getAttribute("viewBox");
  const box = await relSvg.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 95, box.y + 70, { steps: 4 });
  await page.mouse.up();
  assert.notEqual(await relSvg.getAttribute("viewBox"), zoomedViewBox, "dragging background should pan SVG viewBox");

  await relDialog.locator('[data-slot="graph-fit"]').click();
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "100%");
  assert.equal(await relSvg.getAttribute("viewBox"), initViewBox);
  await page.keyboard.press("Escape");
  await relDialog.waitFor({ state: "hidden" });

  // 4. Stage toggle via covel:game-command, immersive fullscreen toggle + Escape exit, and leaving sprite fade.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action: "toggle-view" } })));
  await page.locator('[data-slot="stage"]').waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="stage-actor"]').count(), 2);

  const immBtn = page.locator('[data-slot="stage-immersive-toggle"]');
  await immBtn.click();
  assert.equal(await page.locator(".game").getAttribute("data-immersive"), "true");
  assert.equal(await page.locator('[data-slot="topbar"]').isVisible(), false);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".game").getAttribute("data-immersive"), null);
  assert.equal(await page.locator('[data-slot="topbar"]').isVisible(), true);

  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action: "immersive" } })));
  await page.locator('.game[data-immersive="true"]').waitFor({ state: "attached" });
  await immBtn.click();
  await page.waitForFunction(() => !document.querySelector(".game")?.hasAttribute("data-immersive"));

  // Observe leaving cast sprite fade-out when Captain Lin exits the scene.
  await page.evaluate(() => {
    const win = window as unknown as { __sawLeaving?: boolean };
    win.__sawLeaving = false;
    const cast = document.querySelector('[data-slot="stage-cast"]');
    if (!cast) return;
    const obs = new MutationObserver(() => {
      if (cast.querySelector('[data-slot="stage-sprite"][data-leaving="true"]')) {
        win.__sawLeaving = true;
        obs.disconnect();
      }
    });
    obs.observe(cast, { childList: true, subtree: true, attributes: true });
  });
  await callGameMethod(page, "scene@1/move", { place: "pier", present: ["su"] });
  await page.waitForFunction(() => document.querySelectorAll('[data-slot="stage-actor"]').length === 1);
  await page.waitForFunction(() => document.querySelectorAll('[data-slot="stage-sprite"][data-leaving="true"]').length === 0);
  const sawLeaving = await page.evaluate(() => Boolean((window as unknown as { __sawLeaving?: boolean }).__sawLeaving));
  assert.equal(sawLeaving, true, "leaving cast member should render brief stage-sprite fade before unmount");

  await assertNoCspViolations(page);
  await assertNoOverflow(page, "media-stage");
  assertNoErrors();
});

test("Generate 2 alternatives opens Version Compare (3/3), undo command works, and Reasoning disclosure streams and collapses", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  await sendAnswer(page, "I listen near the lantern pier.");

  // Generate 2 sequential sibling alternatives -> auto-opens Version Compare with 3 cards.
  const altBtn = page.locator('[data-slot="alt-replies-btn"]');
  await altBtn.waitFor({ state: "visible" });
  await altBtn.click();
  await page.locator(".version-compare").waitFor({ state: "visible", timeout: 15000 });
  await waitForState(page, "idle");
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "3 / 3");
  assert.equal(await page.locator(".version-compare .version-card").count(), 3);

  // Switch to Version 1 and verify undo via covel:game-command works.
  await page.locator(".version-compare .version-card").first().getByRole("button", { name: "Use this version" }).click();
  await page.locator(".reply-versions .version-count", { hasText: "1 / 3" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");

  const stepsBeforeUndo = await page.locator(".story article").count();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action: "undo" } })));
  await page.waitForFunction((n) => document.querySelectorAll(".story article").length < n, stepsBeforeUndo);
  await waitForState(page, "idle");

  // Verify live streaming reasoning disclosure + settled collapsed reasoning disclosure via SSE stream.
  await page.route("**/games/*/events*", async (route) => {
    const body = [
      `data: ${JSON.stringify({ type: "screen", steps: [] })}\n\n`,
      `data: ${JSON.stringify({ type: "reasoning", text: "Checking harbor clues..." })}\n\n`,
      `data: ${JSON.stringify({ type: "preview", text: "Fog curls along the dock." })}\n\n`,
    ].join("");
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body,
    });
  });
  await page.reload();
  const liveReasoning = page.locator('[data-slot="reasoning-disclosure"][data-streaming="true"]');
  await liveReasoning.waitFor({ state: "visible" });
  assert.match((await liveReasoning.textContent()) ?? "", /Checking harbor clues/);

  await page.unroute("**/games/*/events*");
  await page.route("**/games/*/events*", async (route) => {
    const body = [
      `data: ${JSON.stringify({
        type: "screen",
        steps: [
          {
            seq: 1,
            parent: 0,
            request: "r1",
            said: "Look around",
            reasoning: "Checking harbor clues...",
            shows: [{ story: true, block: { type: "text", text: "Fog curls along the dock." } }],
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({ type: "views", seen: 1, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [] })}\n\n`,
    ].join("");
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body,
    });
  });
  await page.reload();
  const settledReasoning = page.locator('[data-slot="reasoning-disclosure"]');
  await settledReasoning.waitFor({ state: "visible" });
  assert.equal(await settledReasoning.getAttribute("data-streaming"), null);
  assert.equal(await settledReasoning.getAttribute("data-state"), "closed");
  await settledReasoning.getByRole("button").click();
  assert.equal(await settledReasoning.getAttribute("data-state"), "open");
  assert.match((await settledReasoning.textContent()) ?? "", /Checking harbor clues/);

  await page.unroute("**/games/*/events*");
  assertNoErrors();
});

test("TTS speech ducks active BGM and story illustrations open MediaLightbox", async (t) => {
  const packsDir = await makeMediaStagePack(t);
  const baseUrl = await startMockMediaServer(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  // Configure mock OpenAI-compatible chat + speech + image models.
  await page.locator('[data-slot="model-guide"]').getByRole("button", { name: "Set up models" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]').last();
  await dialog.waitFor({ state: "visible" });
  const typeSelect = dialog.getByRole("combobox", { name: "API type" }).first();
  await selectRadixOption(page, typeSelect, "OpenAI-compatible");
  await dialog.getByRole("textbox", { name: "API address" }).first().fill(baseUrl);
  await dialog.getByRole("textbox", { name: "Default model" }).fill("main/mock-chat");
  await dialog.getByRole("textbox", { name: "Read aloud (speech)" }).fill("main/mock-tts");
  await dialog.getByRole("textbox", { name: "Illustration (image)" }).fill("main/mock-img");
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  await startDemoGame(page, { world: "Media Stage" });

  // Enable BGM via Topbar sound toggle and verify playing.
  await page.locator('[data-slot="sound-toggle"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.sound === "playing");

  // Click Listen -> BGM ducks (data-sound-ducked="1"), Stop -> restores.
  const listenBtn = page.locator(".prose-listen").first();
  await listenBtn.click();
  await page.waitForFunction(() => document.documentElement.dataset.soundDucked === "1");
  await listenBtn.click();
  await page.waitForFunction(() => document.documentElement.dataset.soundDucked === undefined);

  // Generate story illustration and open it in MediaLightbox.
  await page.locator(".prose-illustrate").first().click();
  const picImg = page.locator('.prose-picture img[data-state="ready"]').first();
  await picImg.waitFor({ state: "visible", timeout: 10000 });
  const picSrc = await picImg.getAttribute("src");
  await page.locator('.prose-picture [data-slot="lightbox-trigger"]').first().click();
  const lightbox = page.locator('[data-slot="media-lightbox"]');
  await lightbox.waitFor({ state: "visible" });
  assert.equal(await lightbox.locator('[data-slot="lightbox-image"]').getAttribute("src"), picSrc);
  await page.keyboard.press("Escape");
  await lightbox.waitFor({ state: "hidden" });

  await assertNoCspViolations(page);
  assertNoErrors();
});

test("GFM Markdown safety, unified MediaView audio/video/web cards, and ModelsTab Vercel + Decision slot", async (t) => {
  const packsDir = await makeMediaStagePack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  // 1. ModelsTab: Vercel AI Gateway preset + Decision task slot sending kind: "decision" to POST /models/test.
  await page.locator('[data-slot="model-guide"]').getByRole("button", { name: "Set up models" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]').last();
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('[data-slot="provider-presets"]').getByRole("button", { name: "Vercel AI Gateway" }).click();
  assert.equal(await dialog.getByRole("textbox", { name: "Name" }).first().inputValue(), "vercel");
  assert.match((await dialog.getByRole("textbox", { name: "API address" }).first().getAttribute("placeholder")) ?? "", /ai-gateway\.vercel\.sh\/v4\/ai/);

  let testPayload: Record<string, unknown> | null = null;
  await page.route("**/models/test", async (route) => {
    testPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await dialog.getByRole("textbox", { name: "Decision" }).fill("vercel/typesafe-ai/jev");
  await dialog.locator('[data-slot="test-decision-btn"]').click();
  await dialog.getByText("Connected").waitFor({ state: "visible" });
  assert.equal(testPayload?.["provider"], "vercel");
  assert.equal(testPayload?.["type"], "vercel");
  assert.equal(testPayload?.["model"], "typesafe-ai/jev");
  assert.equal(testPayload?.["kind"], "decision");
  await page.unroute("**/models/test");
  await dialog.getByRole("button", { name: "Close" }).click();
  // Discard unsaved edits confirm dialog if shown.
  const discard = page.getByRole("button", { name: "Discard changes" });
  if ((await discard.count()) > 0 && (await discard.isVisible())) await discard.click();
  await dialog.waitFor({ state: "hidden" });

  // 2. GFM Markdown (heading, task list, table, code block, safe link, blocked javascript:/data: links) + MediaView cards.
  await startDemoGame(page, { world: "Media Stage" });
  const mdSample = [
    "## Harbor Ledger",
    "",
    "- [x] Light the pier lantern",
    "- [ ] Sound the fog bell",
    "",
    "| Item | Qty |",
    "| --- | --- |",
    "| Lamp oil | 2 |",
    "",
    "```ts",
    "const tide = 4;",
    "```",
    "",
    "Read [Harbor Docs](https://example.com/docs) or ignore [Bad JS](javascript:alert(1)) and [Bad Data](data:text/html,boom).",
  ].join("\n");

  await page.route("**/worlds/mediastage/clip.webm", async (route) => {
    await route.fulfill({ status: 200, contentType: "video/webm", body: Buffer.alloc(0) });
  });
  // Pending assets@1 audio polling: asset-pend1 flips pending -> ready WAV; asset-fail1 reports failed.
  let pendInfoPolls = 0;
  let pendAudioFetches = 0;
  const playableWav = makePlayableWav(600);
  await page.route("**/assets/asset-pend1/info", async (route) => {
    pendInfoPolls += 1;
    const status = pendInfoPolls >= 2 ? "ready" : "pending";
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "asset-pend1", status }) });
  });
  await page.route("**/assets/asset-pend1", async (route) => {
    pendAudioFetches += 1;
    await route.fulfill({ status: 200, contentType: "audio/wav", body: playableWav });
  });
  await page.route("**/assets/asset-fail1/info", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "asset-fail1", status: "failed" }) });
  });
  await page.route("**/games/*/events*", async (route) => {
    const body = [
      `data: ${JSON.stringify({
        type: "screen",
        steps: [{ seq: 1, parent: 0, request: "md1", said: "Inspect ledger", shows: [{ story: true, block: { type: "text", text: mdSample } }] }],
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "views",
        seen: 1,
        undo: true,
        branches: [],
        status: [],
        panel: [
          { plugin: "official.lore", block: { type: "card", title: "Ambience Clip", media: { kind: "audio", src: "mediastage/calm.wav", title: "Harbor Ambience" }, rows: [] } },
          { plugin: "official.lore", block: { type: "card", title: "Pending Clip", media: { kind: "audio", src: "asset-pend1", title: "Reserved Voice" }, rows: [] } },
          { plugin: "official.lore", block: { type: "card", title: "Failed Clip", media: { kind: "audio", src: "asset-fail1", title: "Broken Voice" }, rows: [] } },
          { plugin: "official.lore", block: { type: "card", title: "Signal Tape", media: { kind: "video", src: "mediastage/clip.webm", title: "Fog Reel" }, rows: [] } },
          { plugin: "official.lore", block: { type: "card", title: "External Map", media: { kind: "web", src: "https://example.com/harbor", title: "Harbor Map" }, rows: [] } },
          { plugin: "official.lore", block: { type: "card", title: "Unsafe Web", media: { kind: "web", src: "javascript:alert(1)", title: "Bad Link" }, rows: [] } },
        ],
        focus: [],
        ideas: [],
        scene: [{ plugin: "official.music", block: { type: "sound", asset: "mediastage/calm.wav", loop: true } }],
      })}\n\n`,
    ].join("");
    await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" }, body });
  });
  await page.reload();

  const prose = page.locator('[data-slot="prose-block"]').first();
  await prose.locator("h2", { hasText: "Harbor Ledger" }).waitFor({ state: "visible" });
  assert.equal(await prose.locator('input[type="checkbox"]').count(), 2);
  assert.equal(await prose.locator('[data-slot="md-table"] td', { hasText: "Lamp oil" }).count(), 1);
  assert.match((await prose.locator('[data-slot="md-code-block"]').textContent()) ?? "", /const tide = 4;/);

  const safeLink = prose.locator('a[data-slot="md-link"]');
  assert.equal(await safeLink.count(), 1);
  assert.equal(await safeLink.getAttribute("href"), "https://example.com/docs");
  assert.equal(await safeLink.getAttribute("target"), "_blank");
  assert.equal(await safeLink.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await prose.locator('a[href^="javascript:"], a[href^="data:"]').count(), 0);
  assert.equal(await prose.locator('[data-slot="md-blocked-link"]').count(), 2);

  // Verify MediaView audio, pending->ready & pending->failed assets@1 audio, video, safe web card, rejected javascript: web card, and ref-counted BGM ducking.
  const audioEl = page.locator('[data-slot="media-view"][data-kind="audio"] audio[src="/worlds/mediastage/calm.wav"]');
  await audioEl.waitFor({ state: "visible" });
  assert.equal(await audioEl.getAttribute("preload"), "metadata");

  // Pending asset-pend1 polls /info and upgrades to playable <audio> with zero errors; asset-fail1 renders failed state.
  const pendingReadyAudio = page.locator('audio[data-slot="media-audio"][src="/assets/asset-pend1"][data-state="ready"]');
  await pendingReadyAudio.waitFor({ state: "visible", timeout: 5000 });
  assert.ok(pendInfoPolls >= 2, `expected >= 2 /info polls, got ${pendInfoPolls}`);
  await page.waitForFunction(() => {
    const a = document.querySelector<HTMLAudioElement>('audio[src="/assets/asset-pend1"]');
    return Boolean(a && a.error === null && a.readyState >= 1);
  });
  assert.ok(pendAudioFetches >= 1);
  const failedAudio = page.locator('[data-slot="media-audio"][data-asset-id="asset-fail1"][data-state="failed"]');
  await failedAudio.waitFor({ state: "visible" });

  await page.locator('[data-slot="sound-toggle"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.sound === "playing");
  const videoEl = page.locator('[data-slot="media-view"][data-kind="video"] video[data-slot="media-video"]');
  await videoEl.waitFor({ state: "visible" });
  assert.equal(await videoEl.getAttribute("src"), "/worlds/mediastage/clip.webm");
  assert.equal(await videoEl.getAttribute("autoplay"), null);
  assert.equal(await videoEl.getAttribute("preload"), "metadata");

  // Overlapping audio + video duck sources keep BGM ducked until BOTH stop.
  const duckStates = await page.evaluate(() => {
    const a = document.querySelector<HTMLAudioElement>('audio[src="/worlds/mediastage/calm.wav"]');
    const v = document.querySelector<HTMLVideoElement>('video[data-slot="media-video"]');
    a?.dispatchEvent(new Event("play"));
    const afterA = document.documentElement.dataset.soundDucked ?? "";
    v?.dispatchEvent(new Event("play"));
    a?.dispatchEvent(new Event("pause"));
    const afterAPause = document.documentElement.dataset.soundDucked ?? "";
    v?.dispatchEvent(new Event("ended"));
    const afterBoth = document.documentElement.dataset.soundDucked ?? "";
    return [afterA, afterAPause, afterBoth];
  });
  assert.deepEqual(duckStates, ["1", "1", ""]);

  const webLinks = page.locator('[data-slot="media-view"][data-kind="web"] a[data-slot="media-web"]');
  assert.equal(await webLinks.count(), 1, "only safe https web card should render; javascript: card must be omitted");
  assert.equal(await webLinks.first().getAttribute("href"), "https://example.com/harbor");
  assert.equal(await webLinks.first().getAttribute("target"), "_blank");
  assert.equal(await webLinks.first().getAttribute("rel"), "noopener noreferrer");
  assert.match((await webLinks.first().textContent()) ?? "", /example\.com/);

  await page.unroute("**/games/*/events*");
  await page.unroute("**/worlds/mediastage/clip.webm");
  await page.unroute("**/assets/asset-pend1/info");
  await page.unroute("**/assets/asset-pend1");
  await page.unroute("**/assets/asset-fail1/info");
  await assertNoCspViolations(page);
  await assertNoOverflow(page, "markdown-and-mediaview");
  assertNoErrors();
});

test("Alt-reply stop before/after goto never fires respond, normal edit-rewrite works, and takeover step keeps auto-compare on narrator step", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  await sendAnswer(page, "I inspect the foghorn.");

  // Case 1: Stop BEFORE kernel@1/goto resolves -> 0 main@1/respond calls after goto returns.
  let respondCalls = 0;
  let releaseGoto!: () => void;
  const gotoGate = new Promise<void>((r) => { releaseGoto = r; });
  await page.route("**/games/*/call", async (route) => {
    const body = route.request().postDataJSON() as { name?: string };
    if (body.name === "main@1/respond") respondCalls += 1;
    if (body.name === "kernel@1/goto") await gotoGate;
    await route.continue();
  });
  await page.locator('[data-slot="alt-replies-btn"]').click();
  await page.locator("button.stop").waitFor({ state: "visible" });
  await page.locator("button.stop").click();
  releaseGoto();
  await waitForState(page, "idle");
  await page.waitForTimeout(150);
  assert.equal(respondCalls, 0, "stopping before goto resolves must never fire main@1/respond");
  await page.unroute("**/games/*/call");

  // Case 2: Normal Edit-Rewrite still works cleanly after cancelled alt run.
  await sendAnswer(page, "Check the harbor bell.");
  await page.locator(".said .said-edit").last().click();
  await page.locator('[data-slot="composer-input"]').fill("Check the harbor lantern.");
  await page.locator('[data-slot="composer-send"]').click();
  await page.locator(".reply-versions .version-count", { hasText: "2 / 2" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");

  // Case 3: Same-origin ReadableStream SSE -- Stop AFTER goto resolves & screen arrives (before views) fires 0 main@1/respond;
  //         and 2nd alt followed by a combat takeover step still opens Version Compare on the versioned narrator step.
  await page.addInitScript(() => {
    const win = window as unknown as {
      __sseMock?: boolean;
      __pushSse?: (ev: unknown) => void;
    };
    if (!sessionStorage.getItem("__covelMockSse")) return;
    const origFetch = window.fetch.bind(window);
    const enc = new TextEncoder();
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/games/") && url.includes("/events")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            win.__pushSse = (ev: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
          },
        });
        return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
      }
      return origFetch(input, init);
    };
  });

  const pushSse = (ev: unknown) =>
    page.evaluate((payload) => {
      (window as unknown as { __pushSse?: (e: unknown) => void }).__pushSse?.(payload);
    }, ev);

  let mockRespondCount = 0;
  let lastGotoReq = "";
  let altSeq = 0;
  await page.route("**/games/*/stop", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await page.route("**/games/*/call", async (route) => {
    const body = route.request().postDataJSON() as { name: string; request: string };
    if (body.name === "kernel@1/goto") {
      lastGotoReq = body.request;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, value: null }) });
      return;
    }
    if (body.name === "main@1/respond") {
      mockRespondCount += 1;
      const reqId = body.request;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, value: null }) });
      altSeq += 1;
      if (altSeq === 1) {
        await pushSse({
          type: "step",
          step: {
            seq: 4, parent: 3, request: reqId, said: "Check the lantern",
            shows: [{ story: true, block: { type: "text", text: "Draft one prose." } }],
            versions: [
              { seq: 2, target: 2, said: "Check the lantern", texts: ["Original prose."] },
              { seq: 4, target: 4, said: "Check the lantern", texts: ["Draft one prose."] },
            ],
          },
        });
        await pushSse({ type: "views", seen: 4, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [] });
      } else {
        // Narrator step 6 (versioned 3/3) immediately followed by kernel takeOver combat step 7 (unversioned).
        await pushSse({
          type: "step",
          step: {
            seq: 6, parent: 5, request: reqId, said: "Check the lantern",
            shows: [{ story: true, block: { type: "text", text: "Draft two prose." } }],
            versions: [
              { seq: 2, target: 2, said: "Check the lantern", texts: ["Original prose."] },
              { seq: 4, target: 4, said: "Check the lantern", texts: ["Draft one prose."] },
              { seq: 6, target: 6, said: "Check the lantern", texts: ["Draft two prose."] },
            ],
          },
        });
        await pushSse({
          type: "step",
          step: {
            seq: 7, parent: 6, request: reqId,
            shows: [{ story: false, block: { type: "text", text: "Combat begins!" } }],
          },
        });
        await pushSse({ type: "views", seen: 7, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [] });
      }
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, value: null }) });
  });

  await page.evaluate(() => sessionStorage.setItem("__covelMockSse", "1"));
  await page.reload();
  await page.waitForFunction(() => Boolean((window as unknown as { __pushSse?: unknown }).__pushSse));
  const baseStep = { seq: 2, parent: 1, request: "r0", said: "Check the lantern", shows: [{ story: true, block: { type: "text", text: "Original prose." } }] };
  await pushSse({ type: "screen", steps: [baseStep] });
  await pushSse({ type: "views", seen: 2, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [] });
  await waitForState(page, "idle");

  // Subcase 3a: Stop AFTER goto resolves & screen arrives, BEFORE views arrives -> 0 main@1/respond!
  await page.locator('[data-slot="alt-replies-btn"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.state === "working");
  for (let i = 0; i < 40 && !lastGotoReq; i++) await page.waitForTimeout(20);
  assert.ok(lastGotoReq, "goto request should have arrived");
  await pushSse({ type: "screen", steps: [{ seq: 3, parent: 1, request: lastGotoReq, shows: [] }] });
  await page.locator("button.stop").waitFor({ state: "visible" });
  await page.locator("button.stop").click();
  await page.waitForTimeout(40);
  await pushSse({ type: "views", seen: 3, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [] });
  await waitForState(page, "idle");
  await page.waitForTimeout(80);
  assert.equal(mockRespondCount, 0, "stopping after goto+screen before views must never fire main@1/respond");

  // Subcase 3b: Full 2-alt run where Alt #2 triggers combat takeOver step 7 -> auto-opens Version Compare on narrator step 6!
  await pushSse({ type: "screen", steps: [baseStep] });
  await pushSse({ type: "views", seen: 2, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [] });
  await waitForState(page, "idle");
  lastGotoReq = "";
  await page.locator('[data-slot="alt-replies-btn"]').click();
  for (let i = 0; i < 40 && !lastGotoReq; i++) await page.waitForTimeout(20);
  const firstGoto = lastGotoReq;
  assert.ok(firstGoto, "Alt #1 should issue goto");
  await pushSse({ type: "screen", steps: [{ seq: 3, parent: 1, request: firstGoto, shows: [] }] });
  await pushSse({ type: "views", seen: 3, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [] });
  for (let i = 0; i < 40 && lastGotoReq === firstGoto; i++) await page.waitForTimeout(25);
  assert.notEqual(lastGotoReq, firstGoto, "Alt #2 should issue second goto");
  await pushSse({ type: "screen", steps: [{ seq: 5, parent: 1, request: lastGotoReq, shows: [] }] });
  await pushSse({ type: "views", seen: 5, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [] });

  await page.locator(".version-compare").waitFor({ state: "visible", timeout: 5000 });
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "3 / 3");
  assert.equal(await page.locator(".version-compare .version-card").count(), 3);

  await page.evaluate(() => sessionStorage.removeItem("__covelMockSse"));
  await page.unroute("**/games/*/call");
  await page.unroute("**/games/*/stop");
  assertNoErrors();
});
