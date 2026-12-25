import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import type { Browser } from "playwright";
import { VIEWPORTS, assertInViewport, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, startServer, waitForState } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

/** Builds a valid RGB PNG gradient image so Chromium decodes and displays it cleanly. */
function makeIllustrationPng(width = 320, height = 180): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const tBuf = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
    return Buffer.concat([len, tBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const dx = x - width * 0.5;
      const dy = y - height * 0.45;
      const glow = Math.max(0, 1 - Math.hypot(dx, dy) / 70);
      raw[row + 1 + x * 3] = Math.min(255, Math.round(24 + glow * 220));
      raw[row + 2 + x * 3] = Math.min(255, Math.round(34 + glow * 170));
      raw[row + 3 + x * 3] = Math.min(255, Math.round(58 + (1 - y / height) * 45 + glow * 70));
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function startMockImageMediaServer(t: TestContext, delayMs = 220) {
  const pngB64 = makeIllustrationPng().toString("base64");
  let imageCalls = 0;
  let chatCalls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    const url = req.url ?? "/";
    if (url.endsWith("/images/generations")) {
      imageCalls++;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: pngB64 }] }));
      return;
    }
    if (url.endsWith("/chat/completions")) {
      chatCalls++;
      const text = chatCalls === 1
        ? "Lantern light trembles across the wet cobbles of Mist Harbour."
        : "The tide bell tolls once as golden light pierces the harbour fog.";
      res.writeHead(200, { "content-type": "text/event-stream" }).end(sseChunk(text, "stop") + "data: [DONE]\n\n");
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    get imageCalls() { return imageCalls; },
  };
}

test("demo mode (mist-harbour) hides Illustrate buttons completely when image is unconfigured", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await startDemoGame(page, { world: "A Letter for the Lighthouse" });
  assert.ok((await page.locator(".story .prose").count()) >= 1);
  assert.equal(await page.locator(".prose-illustrate").count(), 0);
  assert.equal(await page.locator(".prose-actions").count(), 0);
  await assertNoOverflow(page, "mist-harbour demo without image");
  assertNoErrors();
});

test("desktop dark & light: configuring image shows Illustrate button, renders live placeholder then PNG asset, and hides when cleared", async (t) => {
  const mock = await startMockImageMediaServer(t, 250);
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // Configure mock provider + image role via Global Settings -> Models.
  await page.locator(".model-guide").getByRole("button", { name: "Set up models" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.locator(".provider-card").first().getByRole("textbox", { name: "API address" }).fill(mock.baseUrl);
  await dialog.getByRole("textbox", { name: "Default model" }).fill("main/mock-chat");
  await dialog.getByRole("textbox", { name: "Illustration (image)" }).fill("main/mock-img");
  await dialog.getByRole("button", { name: "Save" }).click();
  await dialog.locator(".models-status", { hasText: "Saved" }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();

  // Start Mist Harbour and send a turn; zero automatic image calls should occur.
  await startDemoGame(page, { world: "A Letter for the Lighthouse" });
  await sendAnswer(page, "Walk toward the lighthouse.");
  assert.equal(mock.imageCalls, 0);

  const btn = page.locator(".prose-illustrate").last();
  await assertInViewport(page, btn, "desktop dark Illustrate button");

  // Click Illustrate: 202 returns reserved id -> pending placeholder -> ready PNG image via /assets/:id.
  const imgResp = page.waitForResponse((res) => res.url().includes("/assets/asset-") && !res.url().endsWith("/info") && res.status() === 200);
  await btn.click();
  await page.locator(".prose-picture .asset-slot").last().waitFor({ state: "visible" });
  const fetched = await imgResp;
  assert.equal(fetched.headers()["content-type"], "image/png");
  assert.equal(mock.imageCalls, 1);

  const img = page.locator('.prose-picture .asset-slot[data-state="ready"] img').last();
  await img.waitFor({ state: "visible" });
  const dims = await img.evaluate((node: HTMLImageElement) => ({ complete: node.complete, width: node.naturalWidth, height: node.naturalHeight }));
  assert.equal(dims.complete, true);
  assert.equal(dims.width, 320);
  assert.equal(dims.height, 180);
  await assertInViewport(page, img, "desktop dark generated illustration");
  await assertNoOverflow(page, "desktop dark game with illustration");

  // Switch to light mode and confirm clean layout.
  await page.getByRole("button", { name: "Light mode" }).click();
  await assertInViewport(page, img, "desktop light generated illustration");
  await assertNoOverflow(page, "desktop light game with illustration");

  // Clearing the image role mid-game immediately hides Illustrate buttons.
  await page.getByRole("button", { name: "Settings" }).click();
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("textbox", { name: "Illustration (image)" }).fill("");
  await dialog.getByRole("button", { name: "Save" }).click();
  await dialog.locator(".models-status", { hasText: "Saved" }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  assert.equal(await page.locator(".prose-illustrate").count(), 0);
  assertNoErrors();
});

test("phone width (zh-CN): localized Illustrate button renders placeholder then PNG without overflow", async (t) => {
  const mock = await startMockImageMediaServer(t, 120);
  const server = await startServer(t);
  writeFileSync(
    server.modelsPath,
    JSON.stringify({
      providers: { main: { type: "openai-compatible", url: mock.baseUrl } },
      text: { default: "main/mock-chat", image: "main/mock-img" },
    }),
  );

  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await startDemoGame(page);
  const btn = page.locator(".prose-illustrate").last();
  await btn.waitFor({ state: "visible" });
  assert.equal(await btn.textContent(), "\u751f\u6210\u63d2\u56fe");
  await assertInViewport(page, btn, "phone zh-CN Illustrate button");
  await assertNoOverflow(page, "phone zh-CN game with Illustrate button");

  await btn.click();
  const img = page.locator('.prose-picture .asset-slot[data-state="ready"] img').last();
  await img.waitFor({ state: "visible" });
  await assertInViewport(page, img, "phone zh-CN generated illustration");
  await assertNoOverflow(page, "phone zh-CN game after illustration renders");
  assert.equal(mock.imageCalls, 1);
  assertNoErrors();
});

test("generated illustrations survive reading-window redraws when new turns shift the visible window", async (t) => {
  const mock = await startMockImageMediaServer(t, 60);
  const server = await startServer(t);
  writeFileSync(
    server.modelsPath,
    JSON.stringify({
      providers: { main: { type: "openai-compatible", url: mock.baseUrl } },
      text: { default: "main/mock-chat", image: "main/mock-img" },
    }),
  );

  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  // Cap visible window to 10 steps so turn 11 forces renderWindow() to rebuild visible step 10.
  await page.evaluate(() => localStorage.setItem("visibleMessages", "10"));
  await startDemoGame(page, { world: "A Letter for the Lighthouse" });

  // Reach 10 visible steps (opening step + 9 answers = 10 visible steps).
  for (let i = 1; i <= 9; i++) await sendAnswer(page, `Walk step ${i}`);
  assert.equal(await page.locator(".story .prose").count(), 10);

  // Illustrate the 10th step and wait for ready PNG.
  await page.locator(".prose-illustrate").last().click();
  const imgBefore = page.locator('.prose-picture .asset-slot[data-state="ready"] img');
  await imgBefore.waitFor({ state: "visible" });
  const assetSrc = await imgBefore.getAttribute("src");
  assert.ok(assetSrc && assetSrc.includes("/assets/asset-"));

  // Send step 11 -> visible window shifts [1..10], redrawing step 10 -> illustration MUST survive!
  // (Submit directly since sliding window keeps .prose count at 10 while showing "Show earlier".)
  const form = page.locator("main.game form");
  await form.getByRole("textbox").fill("Walk step 10");
  await form.getByRole("button").click();
  await page.locator("button.show-earlier").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const imgAfterShift = page.locator(`.prose-picture .asset-slot[data-state="ready"] img[src="${assetSrc}"]`);
  await imgAfterShift.waitFor({ state: "visible" });
  assert.equal(await imgAfterShift.evaluate((n: HTMLImageElement) => n.complete && n.naturalWidth === 320), true);

  // Expanding earlier messages redraws again -> illustration still persists!
  await page.locator("button.show-earlier").click();
  await imgAfterShift.waitFor({ state: "visible" });
  assert.equal(mock.imageCalls, 1);
  assertNoErrors();
});

test("version compare hides dynamically added illustrations and covel:models-replaced action bars", async (t) => {
  const mock = await startMockImageMediaServer(t, 40);
  const server = await startServer(t);
  writeFileSync(
    server.modelsPath,
    JSON.stringify({
      providers: { main: { type: "openai-compatible", url: mock.baseUrl } },
      text: { default: "main/mock-chat", image: "main/mock-img" },
    }),
  );

  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await startDemoGame(page, { world: "A Letter for the Lighthouse" });
  await sendAnswer(page, "Check the harbour wall");

  // Rewrite to create 2 sibling reply versions.
  const said = page.locator(".said").last();
  await said.hover();
  await said.locator(".said-edit").click();
  await page.locator(".editing").waitFor({ state: "visible" });
  await page.locator("form textarea").fill("Call out to the watchman");
  await page.locator("form button.primary").click();
  await page.locator(".said-text", { hasText: "Call out to the watchman" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");

  // Generate an illustration on the latest branched reply BEFORE opening Compare.
  await page.locator(".prose-illustrate").last().click();
  const pic = page.locator(".prose-picture").last();
  await pic.locator('.asset-slot[data-state="ready"] img').waitFor({ state: "visible" });

  // Open Compare -> BOTH the newly added .prose-picture AND .prose-actions MUST hide!
  const compareBtn = page.locator(".reply-versions").getByRole("button", { name: "Compare" });
  await compareBtn.click();
  await page.locator(".version-compare .version-card").first().waitFor({ state: "visible" });
  assert.equal(await pic.evaluate((n) => (n as HTMLElement).hidden), true);
  assert.equal(await page.locator(".prose-actions").last().evaluate((n) => (n as HTMLElement).hidden), true);

  // Dispatch covel:models while Compare is open -> replaced .prose-actions MUST remain hidden!
  await page.evaluate(() => dispatchEvent(new Event("covel:models")));
  assert.equal(await page.locator(".prose-actions").last().evaluate((n) => (n as HTMLElement).hidden), true);

  // Closing Compare restores both .prose-picture and .prose-actions cleanly!
  await compareBtn.click();
  assert.equal(await pic.evaluate((n) => (n as HTMLElement).hidden), false);
  assert.equal(await page.locator(".prose-actions").last().evaluate((n) => (n as HTMLElement).hidden), false);
  assertNoErrors();
});
