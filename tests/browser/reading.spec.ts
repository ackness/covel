import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { consent, snapshot } from "../../cli/plugins.ts";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  makeTestWav,
  openApp,
  openGlobalSettings,
  selectRadixOption,
  sendAnswer,
  startMockAiServer,
  startServer,
  waitForState,
} from "./harness.ts";

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;
const defer = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };

let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

test("Reading preferences (streamText, updatesOpen, visibleMessages, reset), speech cache/error across redraw, Stage A->OFF->B->ON->C, hidden-chunk auto-play, non-prose clear, and phone zh-CN", async (t) => {
  const wav = makeTestWav(2);
  let chatCalls = 0; let speechCalls = 0; let holdSpeech = false;
  let speechArrived: (() => void) | undefined; let releaseSpeech: (() => void) | undefined;
  let mode: "normal" | "hold1" | "hold3" | "twoline" | "slowhidden" = "normal";
  let hold1Gate = defer(); let chunkSent = defer();
  const stageGates: (() => void)[] = [];
  let sentCount = 0; let waitNext: (() => void) | undefined;
  const slowTurnGate = defer();
  const armHold1 = () => { mode = "hold1"; hold1Gate = defer(); chunkSent = defer(); };
  const waitSent = async (n: number) => { while (sentCount < n) await new Promise<void>((r) => { waitNext = r; }); };

  const mock = await startMockAiServer(t, {
    async onRequest(req, _body, res) {
      const url = req.url ?? "";
      if (url.endsWith("/audio/speech")) {
        speechCalls += 1;
        if (holdSpeech) { holdSpeech = false; speechArrived?.(); speechArrived = undefined; await new Promise<void>((r) => { releaseSpeech = r; }); }
        res.writeHead(200, { "content-type": "audio/wav", "content-length": String(wav.length) }).end(wav);
        return true;
      }
      if (!url.endsWith("/chat/completions")) return false;
      chatCalls += 1;
      const curMode = mode; mode = "normal";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (curMode === "hold1") {
        res.write(sseChunk(`PARTIAL-TOKEN-${chatCalls} `));
        chunkSent.resolve();
        await hold1Gate.promise;
        res.end(sseChunk(`COMMITTED-END-${chatCalls}.`, "stop") + "data: [DONE]\n\n");
      } else if (curMode === "hold3") {
        for (const chunk of ["ALPHA-", "BETA-", "GAMMA."]) {
          res.write(sseChunk(chunk)); sentCount += 1; waitNext?.(); waitNext = undefined;
          await new Promise<void>((r) => stageGates.push(r));
        }
        res.end(sseChunk("", "stop") + "data: [DONE]\n\n");
      } else if (curMode === "twoline") {
        res.end(sseChunk("Line A.\n\nLine B.", "stop") + "data: [DONE]\n\n");
      } else if (curMode === "slowhidden") {
        for (let i = 1; i <= 5; i++) { res.write(sseChunk(`HIDDEN-${i} `)); await new Promise((r) => setTimeout(r, 250)); }
        await slowTurnGate.promise;
        res.end(sseChunk("DONE.", "stop") + "data: [DONE]\n\n");
      } else {
        res.end(sseChunk(`Reply number ${chatCalls}.`, "stop") + "data: [DONE]\n\n");
      }
      return true;
    },
  });

  // Single test world with BOTH turn update review card AND stage scene card.
  const root = await mkdtemp(join(tmpdir(), "covel-reading-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const probeDir = join(packsDir, "readprobe");
  const modelsPath = join(root, "models.json");
  await mkdir(probeDir, { recursive: true });
  await writeFile(join(probeDir, "plugin.json"), JSON.stringify({ id: "ann.readprobe", title: { en: "Read Probe" }, summary: { en: "Turn update + scene" } }));
  await writeFile(join(probeDir, "world.json"), JSON.stringify({
    title: { en: "Reading Stage World" }, main: "official.narrator", plugins: ["official.narrator", "ann.readprobe"],
    settings: { "official.narrator": { world: "Quiet reading room." } },
  }));
  await writeFile(join(probeDir, "index.ts"), `import { definePlugin, view } from "#kernel"; import { review } from "#contracts/review";
    export default definePlugin({ id: "ann.readprobe" })
      .provide(review, { async review(_, ctx) { await ctx.show({ type: "card", title: "Reading note", rows: [{ name: "Status", value: "Recorded" }] }); return null; } })
      .provide(view, { show: async () => [{ place: "scene", block: { type: "card", title: "Dock", rows: [] } }] });`);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.readprobe": consent(snapshot(probeDir).digest, []) }));
  await writeFile(modelsPath, JSON.stringify({ providers: { mock: { type: "openai-compatible", url: mock.baseUrl } }, text: { default: "mock/demo-chat", speech: "mock/tts-1" } }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", join(root, "games.db"), "--models", modelsPath] });
  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const form = page.locator('form[data-slot="composer"]');

  await page.locator('[data-slot="world-selector"] button', { hasText: "Reading Stage World" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  await sendAnswer(page, "Turn 0");
  await sendAnswer(page, "Turn 0b");

  // 1. Default updatesOpen=false: earlier .turn-updates closed, latest open; turning updatesOpen ON opens earlier live.
  const firstFold = page.locator(".story .turn-updates").first();
  const latestFold = page.locator(".story .turn-updates").last();
  assert.equal(await firstFold.getAttribute("data-state"), "closed");
  assert.equal(await latestFold.getAttribute("data-state"), "open");

  let dialog = await openGlobalSettings(page, "Reading");
  await dialog.getByRole("switch", { name: "Show text while written" }).click();
  await dialog.getByRole("switch", { name: "Keep all turn updates open" }).click();
  await dialog.getByRole("button", { name: "Close" }).click();
  assert.equal(await firstFold.getAttribute("data-state"), "open");

  // 2. streamText=false hides partial SSE tokens behind .waiting until commit.
  armHold1();
  await form.getByRole("textbox").fill("Turn 1");
  await form.locator('button[type="submit"]').click();
  await chunkSent.promise;
  await page.locator(".story .live .waiting").waitFor({ state: "visible" });
  assert.equal(await page.locator(".story .live .waiting").textContent(), "Writing the story…");
  await page.waitForTimeout(150);
  assert.equal(await page.locator(".story .live .prose").count(), 0);
  assert.doesNotMatch((await page.locator(".story").textContent()) ?? "", /PARTIAL-TOKEN-/);
  hold1Gate.resolve();
  await waitForState(page, "idle");
  assert.match((await page.locator(".story").textContent()) ?? "", /PARTIAL-TOKEN-\d+ COMMITTED-END-\d+\./);

  // 3. visibleMessages=10 trims oldest 3 -> appending caps at 10 ("Show earlier messages (4)") -> reload persists.
  for (let i = 2; i <= 10; i++) await sendAnswer(page, `Turn ${i}`);
  dialog = await openGlobalSettings(page, "Reading");
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Visible messages" }), "10");
  await dialog.getByRole("button", { name: "Close" }).click();
  const earlierBtn = page.locator(".story .show-earlier");
  assert.equal(await earlierBtn.textContent(), "Show earlier messages (3)");
  await form.getByRole("textbox").fill("Turn 11");
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle" && [...document.querySelectorAll(".story .said-text")].at(-1)?.textContent === "Turn 11");
  assert.equal(await page.locator(".story .prose").count(), 10);
  assert.equal(await earlierBtn.textContent(), "Show earlier messages (4)");

  // 4. #12 Speech cache & error survive reading-window "Show earlier" redraw.
  holdSpeech = true;
  const arrived1 = new Promise<void>((r) => { speechArrived = r; });
  await page.locator(".story .prose-listen").last().click();
  await arrived1;
  await earlierBtn.click();
  await earlierBtn.waitFor({ state: "detached" });
  releaseSpeech!();
  await page.waitForFunction(() => [...document.querySelectorAll(".story .prose-listen")].at(-1)?.textContent === "Stop listening");
  const latestListen = page.locator(".story .prose-listen").last();
  await latestListen.click();
  await latestListen.click();
  await page.waitForFunction(() => [...document.querySelectorAll(".story .prose-listen")].at(-1)?.textContent === "Stop listening");
  assert.equal(speechCalls, 1);
  await latestListen.click();

  await page.reload();
  await waitForState(page, "idle");
  await earlierBtn.waitFor({ state: "visible" });
  assert.equal(await firstFold.getAttribute("data-state"), "open");

  const arrived2 = defer(); const errGate = defer();
  await page.route((u) => u.pathname === "/speech", async (route) => {
    arrived2.resolve(); await errGate.promise;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { message: "Mock TTS outage" } }) });
  }, { times: 1 });
  await page.locator(".story .prose-listen").nth(-2).click();
  await arrived2.promise;
  await earlierBtn.click();
  await earlierBtn.waitFor({ state: "detached" });
  errGate.resolve();
  assert.equal(await page.locator(".story .prose-actions .speech-error").textContent(), "Mock TTS outage");

  // 5. Light mode + Data Reset restores defaults live + streamText back ON streams .live .prose.
  dialog = await openGlobalSettings(page, "General");
  await dialog.getByRole("switch", { name: /Light mode|Dark mode/ }).click();
  await assertNoOverflow(page, "desktop light reading settings");
  await dialog.getByRole("tab", { name: "Data" }).click();
  await dialog.getByRole("button", { name: "Reset settings" }).click();
  await page.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "Confirm reset" }).click();
  await dialog.getByRole("button", { name: "Close" }).click();
  assert.equal(await earlierBtn.count(), 0);
  assert.equal(await firstFold.getAttribute("data-state"), "closed");
  assert.equal(await latestFold.getAttribute("data-state"), "open");

  armHold1();
  await form.getByRole("textbox").fill("Streaming back on");
  await form.locator('button[type="submit"]').click();
  await chunkSent.promise;
  assert.match((await page.locator(".story .live .prose").textContent()) ?? "", /PARTIAL-TOKEN-/);
  hold1Gate.resolve();
  await waitForState(page, "idle");

  // 6. #5 Stage mid-turn streamText A->OFF->B->ON->C renders full ALPHA-BETA-GAMMA.
  await page.locator(".view-toggle").getByRole("button", { name: "Stage" }).click();
  mode = "hold3";
  await form.getByRole("textbox").fill("Act now");
  await form.locator('button[type="submit"]').click();
  await waitSent(1);
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").includes("ALPHA-"));
  await page.evaluate(() => { localStorage.setItem("streamText", "0"); dispatchEvent(new Event("covel:reading")); });
  await page.waitForFunction(() => !(document.querySelector(".stage-line-text")?.textContent ?? "").includes("ALPHA-"));
  stageGates.shift()!();
  await waitSent(2);
  await page.waitForTimeout(100);
  assert.doesNotMatch((await page.locator(".stage-line-text").textContent()) ?? "", /ALPHA-|BETA-/);
  await page.evaluate(() => { localStorage.setItem("streamText", "1"); dispatchEvent(new Event("covel:reading")); });
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").includes("ALPHA-BETA-"));
  stageGates.shift()!();
  await waitSent(3);
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").includes("ALPHA-BETA-GAMMA."));
  stageGates.shift()!();
  await waitForState(page, "idle");

  // 7. #7a Hidden preview chunks every 250ms with streamText=0 MUST NOT reset Stage Auto-play (Line A. -> Line B.).
  mode = "twoline";
  await sendAnswer(page, "Two lines");
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").trim() === "Line A.");
  await page.evaluate(() => { localStorage.setItem("streamText", "0"); dispatchEvent(new Event("covel:reading")); });
  await page.locator('.stage-controls button[data-action="auto"]').click();
  mode = "slowhidden";
  await form.getByRole("textbox").fill("Hidden stream");
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").trim() === "Line B.", { timeout: 3000 });
  slowTurnGate.resolve();
  await waitForState(page, "idle");

  // 8. #7b Non-prose step after visible preview immediately clears STALE-PREVIEW without waiting for views.
  await page.evaluate(() => {
    localStorage.setItem("streamText", "1"); localStorage.setItem("viewMode", "stage"); dispatchEvent(new Event("covel:reading"));
    const origFetch = window.fetch.bind(window); const enc = new TextEncoder(); let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const w = window as unknown as { __push7b?: (ev: unknown) => void; __end7b?: () => void };
    let connections = 0;
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/games/stage-7b-probe/events")) {
        connections++;
        if (connections === 2) return Promise.resolve(new Response(null, { status: 503 }));
        if (connections === 3) window.fetch = origFetch;
        const stream = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        w.__push7b = (ev) => ctrl?.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
        w.__end7b = () => { ctrl?.close(); delete w.__push7b; };
        return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
      }
      return origFetch(input, init);
    };
    location.hash = "#/stage-7b-probe";
  });
  await page.waitForFunction(() => typeof (window as unknown as { __push7b?: unknown }).__push7b === "function");
  const pushEvents = (...events: unknown[]) => page.evaluate((items) => {
    const push = (window as unknown as { __push7b: (ev: unknown) => void }).__push7b;
    for (const event of items) push(event);
  }, events);
  const viewsAt = (seen: number) => ({
    type: "views", seen, undo: false, main: "official.narrator", on: ["official.narrator", "ann.readprobe"], extensions: [], canPropose: false,
    branches: [{ seq: seen, active: true, turn: 1, time: "2026-01-01T00:00:00.000Z", preview: "Committed line." }],
    status: [], scene: [{ plugin: "ann.readprobe", block: { type: "card", title: "Dock", rows: [] } }], panel: [], focus: [], ideas: [], settings: {},
  });
  const screen = { type: "screen", steps: [{ seq: 1, parent: null, shows: [{ story: true, block: { type: "text", text: "Committed line." } }] }] };
  await pushEvents(screen, viewsAt(1));
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").trim() === "Committed line.");
  const stageStatus = page.locator('[data-slot="stage-dialogue"] [role="status"]');
  await pushEvents({ ...screen, phase: "settling" });
  await stageStatus.getByText("Resolving the turn…").waitFor();
  await pushEvents(viewsAt(1));
  await waitForState(page, "idle");
  const handoff = { seq: 2, parent: 1, shows: [] };
  await pushEvents({ type: "step", step: handoff }, { type: "generating_story" });
  await stageStatus.getByText("Writing the story…").waitFor();
  assert.equal(await form.locator('button[type="submit"]').count(), 0);
  // Another page's failed turn can be followed by a queued turn before views arrive.
  await pushEvents({ type: "preview", text: "Discarded" }, { type: "reasoning", text: "Old thought" });
  await page.locator(".stage-line-text", { hasText: "Discarded" }).waitFor();
  await pushEvents({ type: "preview", text: " pending" }, { type: "generating_story" });
  await pushEvents({ type: "preview", text: "STALE-PREVIEW" });
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").includes("STALE-PREVIEW"));
  assert.equal(await page.locator(".stage-line-text").textContent(), "STALE-PREVIEW");
  assert.doesNotMatch(await page.locator(".story").textContent() ?? "", /Old thought/);
  assert.equal(await stageStatus.textContent(), "Writing the story…");
  await pushEvents({ type: "preview", text: " ends." }, { type: "settling" });
  await page.locator(".stage-line-text", { hasText: "STALE-PREVIEW ends." }).waitFor();
  assert.equal(await stageStatus.textContent(), "Resolving the turn…");
  assert.equal(await page.locator(".story .live .waiting").textContent(), "Resolving the turn…");
  assert.equal(await page.locator(".stage-line-text .covel-caret").count(), 0);
  const note = { seq: 3, parent: 2, shows: [{ story: false, block: { type: "card", title: "Note", rows: [] } }] };
  await pushEvents({ type: "step", step: note });
  await page.waitForFunction(() => (document.querySelector(".stage-line-text")?.textContent ?? "").trim() === "Committed line.");
  assert.equal(await stageStatus.textContent(), "Updating choices…");
  assert.equal(await form.getByRole("status").textContent(), "Updating choices…");
  assert.equal(await form.locator('button[type="submit"]').count(), 0);
  await pushEvents(viewsAt(3));
  await waitForState(page, "idle");
  assert.equal(await stageStatus.count(), 0);
  // Hold the first writer's HTTP failure until the next draft is visible, without phase events.
  let posted = Promise.withResolvers<string>(), respond = defer();
  await page.route("**/games/stage-7b-probe/call", async (route) => {
    posted.resolve(route.request().postDataJSON().request);
    await respond.promise;
    await route.fulfill({ json: { ok: false, error: { code: "cancelled", message: "Stopped", retryable: true } } });
  });
  await form.getByRole("textbox").fill("Keep my input");
  await form.locator('button[type="submit"]').click();
  const request = await posted.promise;
  const action = page.locator('.story .live [data-slot="said-block"]');
  await pushEvents({ type: "preview", text: "Other" }, { type: "discard", request: "other" }, { type: "preview", text: "Old" });
  await page.locator(".stage-line-text", { hasText: "Old" }).waitFor();
  assert.equal(await action.textContent(), "Keep my input");
  await pushEvents({ type: "reasoning", text: "Old thought" }, { type: "discard", request }, { type: "preview", text: "New turn." });
  await page.locator(".stage-line-text", { hasText: "New turn." }).waitFor();
  const pendingActions = await action.count();
  respond.resolve();
  assert.equal(pendingActions, 0);
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('form[data-slot="composer"] textarea')?.value === "Keep my input");
  assert.equal(await page.locator(".stage-line-text").textContent(), "New turn.");
  assert.equal(await page.locator('[data-slot="reasoning-disclosure"]').count(), 0);
  assert.equal(await form.locator('button[type="submit"]').count(), 0);
  await stageStatus.getByText("Writing the story…").waitFor();
  await pushEvents({ type: "settling" }, { type: "failed", error: { code: "cancelled", message: "Stopped", retryable: true } });
  await waitForState(page, "failed");
  assert.equal(await stageStatus.count(), 0);
  // The cancel response can arrive after a failed reconnect. Retry must resubscribe, not resend.
  posted = Promise.withResolvers();
  respond = defer();
  await form.locator('button[type="submit"]').click();
  await posted.promise;
  await pushEvents({ type: "preview", text: "Unfinished" }, { type: "reasoning", text: "Private draft" });
  await page.locator(".stage-line-text", { hasText: "Unfinished" }).waitFor();
  await page.evaluate(() => (window as unknown as { __end7b?: () => void }).__end7b?.());
  await page.getByText(/HTTP 503/).waitFor();
  respond.resolve();
  await waitForState(page, "failed");
  assert.equal(await page.getByText(/HTTP 503/).count(), 1);
  assert.equal(await page.locator(".stage-line-text").textContent(), "Committed line.");
  assert.equal(await form.getByRole("textbox").inputValue(), "Keep my input");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.waitForFunction(() => typeof (window as unknown as { __push7b?: unknown }).__push7b === "function");
  await pushEvents({ ...screen, steps: [...screen.steps, handoff, note] }, viewsAt(3));
  await waitForState(page, "idle");
  assert.equal(await form.getByRole("textbox").inputValue(), "Keep my input");
  await assertClean();

  // 9. Phone zh-CN Reading settings render cleanly without horizontal overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  const pDlg = await openGlobalSettings(phone.page, "\u9605\u8bfb");
  await pDlg.getByRole("switch", { name: "\u8fb9\u5199\u8fb9\u663e\u793a\u6b63\u6587" }).click();
  await pDlg.getByRole("switch", { name: "\u4fdd\u6301\u6240\u6709\u56de\u5408\u66f4\u65b0\u5c55\u5f00" }).click();
  await selectRadixOption(phone.page, pDlg.getByRole("combobox", { name: "\u663e\u793a\u6d88\u606f\u6570\u91cf" }), "20");
  await assertNoOverflow(phone.page, "phone zh-CN reading settings");
  await phone.assertClean();
});
