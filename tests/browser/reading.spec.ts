import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { consent, snapshot } from "../../cli/plugins.ts";
import {
  VIEWPORTS,
  assertNoCspViolations,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  selectRadixOption,
  sendAnswer,
  startServer,
  waitForState,
} from "./harness.ts";

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function startGatedChatServer(t: TestContext) {
  let calls = 0;
  let holdNext = false;
  let releaseGate: (() => void) | undefined;
  let chunkSentResolve: (() => void) | undefined;
  let chunkSent = new Promise<void>((r) => {
    chunkSentResolve = r;
  });

  const server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    if (!(req.url ?? "").endsWith("/chat/completions")) return void res.writeHead(404).end();
    calls += 1;
    const turn = calls;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    if (holdNext) {
      holdNext = false;
      res.write(sseChunk(`PARTIAL-TOKEN-${turn} `));
      chunkSentResolve?.();
      await new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      res.end(sseChunk(`COMMITTED-END-${turn}.`, "stop") + "data: [DONE]\n\n");
    } else {
      res.end(sseChunk(`Reply number ${turn}.`, "stop") + "data: [DONE]\n\n");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    armHold() {
      holdNext = true;
      releaseGate = undefined;
      chunkSent = new Promise<void>((r) => {
        chunkSentResolve = r;
      });
    },
    waitChunkSent: () => chunkSent,
    release() {
      releaseGate?.();
      releaseGate = undefined;
    },
  };
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop dark & light: streamText OFF hides preview until commit, updatesOpen toggles folds live, visibleMessages trims & reveals earlier messages, persists and resets", async (t) => {
  const mock = await startGatedChatServer(t);
  const root = await mkdtemp(join(tmpdir(), "covel-a3-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const probeDir = join(packsDir, "a3probe");
  const gamesPath = join(root, "games.db");
  const modelsPath = join(root, "models.json");
  await mkdir(probeDir, { recursive: true });

  await writeFile(
    join(probeDir, "plugin.json"),
    JSON.stringify({
      id: "ann.a3",
      title: { en: "A3 Probe" },
      summary: { en: "Emits a turn update every turn" },
    }),
  );
  await writeFile(
    join(probeDir, "world.json"),
    JSON.stringify({
      title: { en: "A3 Reading World" },
      main: "official.narrator",
      plugins: ["official.narrator", "ann.a3"],
      settings: { "official.narrator": { world: "Quiet reading room." } },
    }),
  );
  await writeFile(
    join(probeDir, "index.ts"),
    `
    import { definePlugin } from "#kernel";
    import { review } from "#contracts/review";
    export default definePlugin({ id: "ann.a3" }).provide(review, {
      async review(_, ctx) {
        await ctx.show({ type: "card", title: "Reading note", rows: [{ name: "Status", value: "Recorded" }] });
        return null;
      },
    });
  `,
  );
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.a3": consent(snapshot(probeDir).digest, []) }));
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: { mock: { type: "openai-compatible", url: mock.baseUrl } },
      text: { default: "mock/demo-chat" },
    }),
  );

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath, "--models", modelsPath] });
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });

  // Open our reading test world and play two turns so earlier fold closes while latest stays open by default.
  await page.locator('[data-slot="world-selector"] button', { hasText: "A3 Reading World" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");
  await sendAnswer(page, "Turn 0");
  await sendAnswer(page, "Turn 0b");

  // Default updatesOpen=false: earlier .turn-updates closed, latest open.
  const firstFold = page.locator(".story .turn-updates").first();
  const latestFold = page.locator(".story .turn-updates").last();
  await firstFold.waitFor({ state: "visible" });
  assert.equal(await firstFold.getAttribute("data-state"), "closed");
  assert.equal(await latestFold.getAttribute("data-state"), "open");

  // Open Global Settings -> Reading and turn streamText OFF + updatesOpen ON.
  let dialog = await openGlobalSettings(page, "Reading");
  const streamSwitch = dialog.getByRole("switch", { name: "Show text while written" });
  const updatesSwitch = dialog.getByRole("switch", { name: "Keep all turn updates open" });
  const visibleSelect = dialog.getByRole("combobox", { name: "Visible messages" });
  assert.equal(await streamSwitch.getAttribute("aria-checked"), "true");
  assert.equal(await updatesSwitch.getAttribute("aria-checked"), "false");
  assert.equal((await visibleSelect.textContent())?.trim(), "All");

  await streamSwitch.click();
  await updatesSwitch.click();
  assert.equal(await streamSwitch.getAttribute("aria-checked"), "false");
  assert.equal(await updatesSwitch.getAttribute("aria-checked"), "true");
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  // Live without reload: earlier .turn-updates opened immediately!
  assert.equal(await firstFold.getAttribute("data-state"), "open");

  // With streamText=false, partial SSE tokens stay hidden behind .waiting until the step commits.
  mock.armHold();
  await page.locator(".game form").getByRole("textbox").fill("Turn 1");
  await page.locator('.game form button[type="submit"]').click();
  await mock.waitChunkSent();
  await page.locator(".story .live .waiting").waitFor({ state: "visible" });
  await page.waitForTimeout(150);
  assert.equal(await page.locator(".story .live .prose").count(), 0);
  assert.doesNotMatch((await page.locator(".story").textContent()) ?? "", /PARTIAL-TOKEN-/);
  mock.release();
  await waitForState(page, "idle");
  assert.match((await page.locator(".story").textContent()) ?? "", /PARTIAL-TOKEN-\d+ COMMITTED-END-\d+\./);
  // With updatesOpen=true, both earlier and newly committed turns stay open.
  assert.equal(await firstFold.getAttribute("data-state"), "open");
  assert.equal(await page.locator(".story .turn-updates").last().getAttribute("data-state"), "open");

  // Play enough turns so total visible steps > 10 (1 opening + Turn 0, 0b, 1..10 = 13 visible steps).
  for (let i = 2; i <= 10; i++) await sendAnswer(page, `Turn ${i}`);
  assert.equal(await page.locator(".story .said-text", { hasText: /^Turn 1$/ }).count(), 1);

  // Set visibleMessages = 10 live -> hides oldest 3 steps (opening, Turn 0, Turn 0b) and shows "Show earlier messages (3)".
  dialog = await openGlobalSettings(page, "Reading");
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Visible messages" }), "10");
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  const earlierBtn = page.locator(".story .show-earlier");
  await earlierBtn.waitFor({ state: "visible" });
  assert.equal(await earlierBtn.textContent(), "Show earlier messages (3)");
  assert.equal(await page.locator(".story .said-text", { hasText: /^Turn 0$/ }).count(), 0);

  // Appending another turn while capped at 10 keeps the DOM capped at 10 and increments hidden count.
  await page.locator(".game form").getByRole("textbox").fill("Turn 11");
  await page.locator('.game form button[type="submit"]').click();
  await page.waitForFunction(
    () =>
      document.documentElement.dataset.state === "idle" &&
      [...document.querySelectorAll(".story .said-text")].at(-1)?.textContent === "Turn 11",
  );
  assert.equal(await page.locator(".story .prose").count(), 10);
  assert.equal(await earlierBtn.textContent(), "Show earlier messages (4)");

  // Clicking "Show earlier messages (4)" reveals the hidden steps cleanly.
  await earlierBtn.click();
  await earlierBtn.waitFor({ state: "detached" });
  assert.equal(await page.locator(".story .said-text", { hasText: /^Turn 0$/ }).count(), 1);

  // Reload persists all three preferences (streamText=false, updatesOpen=true, visibleMessages=10).
  await page.reload();
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");
  await page.locator(".story .show-earlier").waitFor({ state: "visible" });
  assert.equal(await page.locator(".story .turn-updates").first().getAttribute("data-state"), "open");

  // Verify light mode + desktop no overflow, then Data Reset restores defaults live!
  dialog = await openGlobalSettings(page, "Settings");
  await dialog.getByRole("switch", { name: /Light mode|Dark mode/ }).click();
  await assertNoOverflow(page, "desktop light reading settings");

  await dialog.getByRole("tab", { name: "Data" }).click();
  await dialog.getByRole("button", { name: "Reset settings" }).click();
  const confirmDialog = page.locator('[data-slot="confirm-dialog"]');
  await confirmDialog.waitFor({ state: "visible" });
  await confirmDialog.getByRole("button", { name: "Confirm reset" }).click();
  await confirmDialog.waitFor({ state: "detached" });

  await dialog.getByRole("tab", { name: "Reading" }).click();
  assert.equal(await dialog.getByRole("switch", { name: "Show text while written" }).getAttribute("aria-checked"), "true");
  assert.equal(await dialog.getByRole("switch", { name: "Keep all turn updates open" }).getAttribute("aria-checked"), "false");
  assert.equal((await dialog.getByRole("combobox", { name: "Visible messages" }).textContent())?.trim(), "All");
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  // After reset, live game immediately closes earlier .turn-updates (keeping latest open) and restores all messages.
  assert.equal(await page.locator(".story .show-earlier").count(), 0);
  assert.equal(await page.locator(".story .turn-updates").first().getAttribute("data-state"), "closed");
  assert.equal(await page.locator(".story .turn-updates").last().getAttribute("data-state"), "open");

  // With streamText back ON, partial SSE tokens stream live into .live .prose before commit!
  mock.armHold();
  await page.locator(".game form").getByRole("textbox").fill("Streaming back on");
  await page.locator('.game form button[type="submit"]').click();
  await mock.waitChunkSent();
  await page.locator(".story .live .prose").waitFor({ state: "visible" });
  assert.match((await page.locator(".story .live .prose").textContent()) ?? "", /PARTIAL-TOKEN-/);
  mock.release();
  await waitForState(page, "idle");

  await assertNoCspViolations(page);
  assertNoErrors();
});

test("stage mid-turn streamText A->OFF->B->ON->C renders full ABC without stale fragments and speech cache survives reading-window redraw", async (t) => {
  // Minimal valid 2-second 8kHz 16-bit mono WAV for speech caching check.
  const dataBytes = 32_000;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);

  let speechCalls = 0;
  let holdSpeech = false;
  let speechArrived: (() => void) | undefined;
  let releaseSpeech: (() => void) | undefined;
  const stageGates: (() => void)[] = [];
  let holdThree = false;
  let twoLineReply = false;
  let slowHiddenChunks = false;
  let releaseSlowTurn!: () => void;
  const slowTurnGate = new Promise<void>((r) => {
    releaseSlowTurn = r;
  });
  let sentCount = 0;
  let waitNext: (() => void) | undefined;
  const waitSent = async (n: number) => {
    while (sentCount < n) await new Promise<void>((r) => {
      waitNext = r;
    });
  };
  const srv = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    if ((req.url ?? "").endsWith("/audio/speech")) {
      speechCalls += 1;
      if (holdSpeech) {
        holdSpeech = false;
        speechArrived?.();
        speechArrived = undefined;
        await new Promise<void>((r) => {
          releaseSpeech = r;
        });
      }
      res.writeHead(200, { "content-type": "audio/wav", "content-length": String(wav.length) }).end(wav);
      return;
    }
    if (!(req.url ?? "").endsWith("/chat/completions")) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    if (holdThree) {
      holdThree = false;
      for (const chunk of ["ALPHA-", "BETA-", "GAMMA."]) {
        res.write(sseChunk(chunk));
        sentCount += 1;
        waitNext?.();
        waitNext = undefined;
        await new Promise<void>((resolve) => stageGates.push(resolve));
      }
      res.end(sseChunk("", "stop") + "data: [DONE]\n\n");
    } else if (twoLineReply) {
      twoLineReply = false;
      res.end(sseChunk("Line A.\n\nLine B.", "stop") + "data: [DONE]\n\n");
    } else if (slowHiddenChunks) {
      slowHiddenChunks = false;
      for (let i = 1; i <= 5; i++) {
        res.write(sseChunk(`HIDDEN-${i} `));
        await new Promise((r) => setTimeout(r, 250));
      }
      await slowTurnGate;
      res.end(sseChunk("DONE.", "stop") + "data: [DONE]\n\n");
    } else {
      res.end(sseChunk("Calm lantern light across the harbour.", "stop") + "data: [DONE]\n\n");
    }
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(
    () =>
      new Promise<void>((done) => {
        srv.closeAllConnections();
        srv.close(() => done());
      }),
  );
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;

  const root = await mkdtemp(join(tmpdir(), "covel-a3-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const probeDir = join(packsDir, "stageprobe");
  const gamesPath = join(root, "games.db");
  const modelsPath = join(root, "models.json");
  await mkdir(probeDir, { recursive: true });
  await writeFile(join(probeDir, "plugin.json"), JSON.stringify({ id: "ann.stageprobe", title: { en: "Stage Probe" }, summary: { en: "Stage scene" } }));
  await writeFile(
    join(probeDir, "world.json"),
    JSON.stringify({
      title: { en: "Stage Stream World" },
      main: "official.narrator",
      plugins: ["official.narrator", "ann.stageprobe"],
      settings: { "official.narrator": { world: "Quiet stage." } },
    }),
  );
  await writeFile(
    join(probeDir, "index.ts"),
    `
    import { definePlugin, view } from "#kernel";
    export default definePlugin({ id: "ann.stageprobe" }).provide(view, {
      show: async () => [{ place: "scene", block: { type: "card", title: "Dock", rows: [] } }],
    });
  `,
  );
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.stageprobe": consent(snapshot(probeDir).digest, []) }));
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: { mock: { type: "openai-compatible", url: baseUrl } },
      text: { default: "mock/demo-chat", speech: "mock/tts-1" },
    }),
  );

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath, "--models", modelsPath] });
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await page.locator('[data-slot="world-selector"] button', { hasText: "Stage Stream World" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");
  for (let i = 1; i <= 11; i++) await sendAnswer(page, `Line ${i}`);

  // #12: Cap visibleMessages=10, hold in-flight /speech across "Show earlier" redraw, release -> stop -> replay makes ONLY 1 /speech call!
  let dlg = await openGlobalSettings(page, "Reading");
  await selectRadixOption(page, dlg.getByRole("combobox", { name: "Visible messages" }), "10");
  await dlg.getByRole("button", { name: "Close" }).click();
  await dlg.waitFor({ state: "hidden" });

  holdSpeech = true;
  const arrived1 = new Promise<void>((r) => {
    speechArrived = r;
  });
  await page.locator(".story .prose-listen").last().click();
  await arrived1;
  // Redraw while /speech is STILL pending!
  await page.locator(".story .show-earlier").click();
  await page.locator(".story .show-earlier").waitFor({ state: "detached" });
  releaseSpeech!();
  await page.waitForFunction(() => [...document.querySelectorAll(".story .prose-listen")].at(-1)?.textContent === "Stop listening");
  assert.equal(speechCalls, 1);
  // Stop and replay on the redrawn button -> MUST reuse cached asset (0 extra /speech calls)!
  const latestListen = page.locator(".story .prose-listen").last();
  await latestListen.click();
  await latestListen.click();
  await page.waitForFunction(() => [...document.querySelectorAll(".story .prose-listen")].at(-1)?.textContent === "Stop listening");
  assert.equal(speechCalls, 1, "in-flight speech asset must be reused on redrawn button without re-requesting");
  await latestListen.click();

  // #12 error path: in-flight /speech failure after a redraw shows the alert on the LIVE redrawn node!
  dlg = await openGlobalSettings(page, "Reading");
  const visCombo = dlg.getByRole("combobox", { name: "Visible messages" });
  await selectRadixOption(page, visCombo, "All");
  await selectRadixOption(page, visCombo, "10");
  await dlg.getByRole("button", { name: "Close" }).click();
  await dlg.waitFor({ state: "hidden" });
  await page.locator(".story .show-earlier").waitFor({ state: "visible" });
  let errArrived!: () => void;
  let releaseErr!: () => void;
  const arrived2 = new Promise<void>((r) => {
    errArrived = r;
  });
  const errGate = new Promise<void>((r) => {
    releaseErr = r;
  });
  await page.route(
    (u) => u.pathname === "/speech",
    async (route) => {
      errArrived();
      await errGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, error: { message: "Mock TTS outage" } }),
      });
    },
    { times: 1 },
  );
  await page.locator(".story .prose-listen").nth(-2).click();
  await arrived2;
  await page.locator(".story .show-earlier").click();
  await page.locator(".story .show-earlier").waitFor({ state: "detached" });
  releaseErr();
  const liveErr = page.locator(".story .prose-actions .speech-error");
  await liveErr.waitFor({ state: "visible" });
  assert.equal(await liveErr.textContent(), "Mock TTS outage");

  // #5: Switch to Stage view and toggle streamText OFF after ALPHA-, deliver BETA-, toggle ON before GAMMA.!
  await page.locator(".view-toggle").getByRole("button", { name: "Stage" }).click();
  await page.locator(".stage-view").waitFor({ state: "visible" });
  holdThree = true;
  await page.locator(".game form").getByRole("textbox").fill("Act now");
  await page.locator('.game form button[type="submit"]').click();

  await waitSent(1);
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").includes("ALPHA-"));
  // Toggle streamText OFF mid-turn -> ALPHA- must vanish immediately from Stage!
  await page.evaluate(() => {
    localStorage.setItem("streamText", "0");
    dispatchEvent(new Event("covel:reading"));
  });
  await page.waitForFunction(() => !(document.querySelector(".stage-line-text")?.textContent ?? "").includes("ALPHA-"));
  // Deliver BETA- while streamText is OFF -> Stage still shows neither ALPHA- nor BETA-.
  stageGates.shift()!();
  await waitSent(2);
  await page.waitForTimeout(100);
  assert.doesNotMatch((await page.locator(".stage-line-text").textContent()) ?? "", /ALPHA-|BETA-/);
  // Toggle streamText ON mid-turn -> full buffered "ALPHA-BETA-" appears immediately!
  await page.evaluate(() => {
    localStorage.setItem("streamText", "1");
    dispatchEvent(new Event("covel:reading"));
  });
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").includes("ALPHA-BETA-"));
  // Deliver GAMMA. and finish -> full "ALPHA-BETA-GAMMA."!
  stageGates.shift()!();
  await waitSent(3);
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").includes("ALPHA-BETA-GAMMA."));
  stageGates.shift()!();
  await waitForState(page, "idle");
  assert.match((await page.locator(".stage-line-text").textContent()) ?? "", /ALPHA-BETA-GAMMA\./);

  // #7a: With streamText OFF and Auto ON over committed 2-line reply A -> B, hidden preview chunks every 250ms MUST NOT reset auto-play timer!
  twoLineReply = true;
  await sendAnswer(page, "Two lines");
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").trim() === "Line A.");
  await page.evaluate(() => {
    localStorage.setItem("streamText", "0");
    dispatchEvent(new Event("covel:reading"));
  });
  await page.locator('.stage-head button[data-action="auto"]').click();
  slowHiddenChunks = true;
  await page.locator(".game form").getByRole("textbox").fill("Hidden stream");
  await page.locator('.game form button[type="submit"]').click();
  // autoDelayMs("Line A.") is 950ms; hidden chunks arrive every 250ms -> Stage MUST still advance to "Line B." BEFORE the slow turn commits!
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").trim() === "Line B.", { timeout: 3000 });
  releaseSlowTurn!();
  await waitForState(page, "idle");

  // #7b: Non-prose step after a visible preview immediately clears preview from live React StageView without waiting for views event.
  await page.evaluate(() => {
    localStorage.setItem("streamText", "1");
    localStorage.setItem("viewMode", "stage");
    dispatchEvent(new Event("covel:reading"));
    const origFetch = window.fetch.bind(window);
    const enc = new TextEncoder();
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const w = window as unknown as {
      __push7b?: (ev: unknown) => void;
      __end7b?: () => void;
    };
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/games/stage-7b-probe/events")) {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
          },
        });
        w.__push7b = (ev) => ctrl?.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
        w.__end7b = () => {
          try {
            ctrl?.close();
          } catch {}
          window.fetch = origFetch;
        };
        return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
      }
      return origFetch(input, init);
    };
    location.hash = "#/stage-7b-probe";
  });
  await page.waitForFunction(() => typeof (window as unknown as { __push7b?: unknown }).__push7b === "function");
  await page.evaluate(() => {
    const push = (window as unknown as { __push7b: (ev: unknown) => void }).__push7b;
    push({
      type: "screen",
      steps: [{ seq: 1, parent: null, shows: [{ story: true, block: { type: "text", text: "Committed line." } }] }],
    });
    push({
      type: "views",
      seen: 1,
      undo: false,
      main: "official.narrator",
      on: ["official.narrator", "ann.stageprobe"],
      extensions: [],
      canPropose: false,
      branches: [],
      status: [],
      scene: [{ plugin: "ann.stageprobe", block: { type: "card", title: "Dock", rows: [] } }],
      panel: [],
      focus: [],
      ideas: [],
      settings: {},
    });
  });
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").trim() === "Committed line.");

  // Stream preview onto Stage, then emit a non-prose step WITHOUT sending views -> STALE-PREVIEW must clear immediately!
  await page.evaluate(() => {
    const push = (window as unknown as { __push7b: (ev: unknown) => void }).__push7b;
    push({ type: "preview", text: "STALE-PREVIEW" });
  });
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").includes("STALE-PREVIEW"));

  await page.evaluate(() => {
    const push = (window as unknown as { __push7b: (ev: unknown) => void }).__push7b;
    push({
      type: "step",
      step: { seq: 2, parent: 1, shows: [{ story: false, block: { type: "card", title: "Note", rows: [] } }] },
    });
  });
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").trim() === "Committed line.");
  await page.evaluate(() => {
    (window as unknown as { __end7b?: () => void }).__end7b?.();
  });

  await assertNoCspViolations(page);
  assertNoErrors();
});

test("phone & zh-CN: localized Reading settings render cleanly without horizontal overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  const dialog = await openGlobalSettings(page, "\u9605\u8bfb");

  await dialog.getByRole("heading", { name: "\u9605\u8bfb" }).waitFor({ state: "visible" });
  await dialog.getByRole("switch", { name: "\u8fb9\u5199\u8fb9\u663e\u793a\u6b63\u6587" }).click();
  await dialog.getByRole("switch", { name: "\u4fdd\u6301\u6240\u6709\u56de\u5408\u66f4\u65b0\u5c55\u5f00" }).click();
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "\u663e\u793a\u6d88\u606f\u6570\u91cf" }), "20");

  await assertNoOverflow(page, "phone zh-CN reading settings");
  await assertNoCspViolations(page);
  assertNoErrors();
});
