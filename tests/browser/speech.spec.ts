import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertInViewport, assertNoOverflow, launchBrowser, openApp, openGlobalSettings, selectRadixOption, sendAnswer, startDemoGame, startServer, toggleColorMode } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

/** Builds a playable 1.5s 8 kHz 16-bit mono PCM WAV tone so <audio> plays cleanly in Chromium. */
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
    const sample = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 2000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function startMockMediaServer(t: TestContext) {
  const wav = makePlayableWav(2000);
  let speechCalls = 0;
  let chatCalls = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const url = req.url ?? "/";
    if (url.endsWith("/audio/speech")) {
      speechCalls++;
      res.writeHead(200, { "content-type": "audio/wav", "content-length": String(wav.length) }).end(wav);
      return;
    }
    if (url.endsWith("/chat/completions")) {
      chatCalls++;
      const text = chatCalls === 1
        ? "Lantern light trembles across the wet cobbles of Mist Harbour."
        : "The tide bell tolls once in the distance as salt fog curls past the jetty.";
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(sseChunk(text, "stop") + "data: [DONE]\n\n");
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
    get speechCalls() { return speechCalls; },
    get chatCalls() { return chatCalls; },
  };
}

test("demo mode (mist-harbour) hides Listen buttons completely when speech is unconfigured", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  assert.ok((await page.locator(".story .prose").count()) >= 1);
  assert.equal(await page.locator(".prose-listen").count(), 0);
  assert.equal(await page.locator(".prose-actions").count(), 0);
  await assertNoOverflow(page, "mist-harbour demo without speech");
  assertNoErrors();
});

test("desktop dark & light: configuring speech shows Listen button, plays cached WAV asset, stops, and hides when cleared", async (t) => {
  const mock = await startMockMediaServer(t);
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // Configure mock OpenAI-compatible provider + speech model via Global Settings -> Models.
  await page.locator('[data-slot="model-guide"]').getByRole("button", { name: "Set up models" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]').last();
  await dialog.waitFor({ state: "visible" });

  // Verify the native OpenAI provider type option and default URL hint exist.
  const typeSelect = dialog.getByRole("combobox", { name: "API type" }).first();
  await selectRadixOption(page, typeSelect, "OpenAI");
  const urlInput = dialog.getByRole("textbox", { name: "API address" }).first();
  assert.match((await urlInput.getAttribute("placeholder")) ?? "", /api\.openai\.com/);

  // Use openai-compatible pointed at the local mock server for both chat and speech.
  await selectRadixOption(page, typeSelect, "OpenAI-compatible");
  await urlInput.fill(mock.baseUrl);
  await dialog.getByRole("textbox", { name: "Default model" }).fill("main/mock-chat");
  await dialog.getByRole("textbox", { name: "Read aloud (speech)" }).fill("main/mock-tts");
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  // Start Mist Harbour and send a turn; zero automatic speech calls should happen.
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  await sendAnswer(page, "Walk down to the jetty.");
  assert.equal(mock.speechCalls, 0);

  const listenBtns = page.locator(".prose-listen");
  assert.ok((await listenBtns.count()) >= 2, "expected Listen button below each narrator passage");
  const lastBtn = listenBtns.last();
  await assertInViewport(page, lastBtn, "desktop dark Listen button");
  await assertNoOverflow(page, "desktop dark game with Listen buttons");

  // Click Listen: triggers POST /speech once, loads /assets/:id, toggles to Stop listening.
  const assetResponse = page.waitForResponse((res) => res.url().includes("/assets/asset-") && res.status() === 200);
  await lastBtn.click();
  const fetched = await assetResponse;
  assert.equal(fetched.headers()["content-type"], "audio/wav");
  assert.equal(mock.speechCalls, 1);
  await page.waitForFunction(() => {
    const btns = [...document.querySelectorAll<HTMLButtonElement>(".prose-listen")];
    return btns.at(-1)?.getAttribute("aria-pressed") === "true" && (btns.at(-1)?.textContent ?? "").trim() === "Stop listening";
  });

  // Click Stop listening to stop playback.
  await lastBtn.click();
  assert.equal(await lastBtn.getAttribute("aria-pressed"), "false");
  assert.equal(((await lastBtn.textContent()) ?? "").trim(), "Listen");

  // Clicking Listen again replays the cached asset without making another /audio/speech request.
  await lastBtn.click();
  await page.waitForFunction(() => {
    const btns = [...document.querySelectorAll<HTMLButtonElement>(".prose-listen")];
    return btns.at(-1)?.getAttribute("aria-pressed") === "true" && (btns.at(-1)?.textContent ?? "").trim() === "Stop listening";
  });
  assert.equal(mock.speechCalls, 1);
  await lastBtn.click();

  // Switch to light mode and confirm clean layout.
  await toggleColorMode(page);
  await assertInViewport(page, lastBtn, "desktop light Listen button");
  await assertNoOverflow(page, "desktop light game with Listen buttons");

  // Clearing the speech role mid-game immediately hides all Listen buttons without reload.
  const modelsDialog = await openGlobalSettings(page, "Models");
  await modelsDialog.getByRole("textbox", { name: "Read aloud (speech)" }).fill("");
  await modelsDialog.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).last().waitFor({ state: "visible" });
  await modelsDialog.getByRole("button", { name: "Close" }).click();
  await modelsDialog.waitFor({ state: "hidden" });
  assert.equal(await page.locator(".prose-listen").count(), 0);
  assertNoErrors();
});

test("phone width (zh-CN): localized Listen button plays and stops cleanly without overflow", async (t) => {
  const mock = await startMockMediaServer(t);
  const server = await startServer(t);
  writeFileSync(
    server.modelsPath,
    JSON.stringify({
      providers: { main: { type: "openai-compatible", url: mock.baseUrl } },
      text: { default: "main/mock-chat", speech: "main/mock-tts" },
    }),
  );

  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await startDemoGame(page);
  const btn = page.locator(".prose-listen").last();
  await btn.waitFor({ state: "visible" });
  assert.equal(await btn.textContent(), "\u6717\u8bfb");
  await assertInViewport(page, btn, "phone zh-CN Listen button");
  await assertNoOverflow(page, "phone zh-CN game with Listen button");

  await btn.click();
  await page.waitForFunction(() => {
    const b = [...document.querySelectorAll<HTMLButtonElement>(".prose-listen")].at(-1);
    return b?.getAttribute("aria-pressed") === "true" && b?.textContent === "\u505c\u6b62\u6717\u8bfb";
  });
  await assertNoOverflow(page, "phone zh-CN game while listening");
  await btn.click();
  assert.equal(await btn.textContent(), "\u6717\u8bfb");
  assert.equal(mock.speechCalls, 1);
  assertNoErrors();
});
