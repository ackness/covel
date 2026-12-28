import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import { createAssetStore } from "../../plugins/assets/index.ts";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  makeTestPng,
  makeTestWav,
  openApp,
  openGlobalSettings,
  selectRadixOption,
  sendAnswer,
  startDemoGame,
  startMockAiServer,
  startServer,
  waitForState,
} from "./harness.ts";

const viewsEv = (seen: number, extra: Record<string, unknown> = {}) => ({
  type: "views", seen, undo: true, branches: [], status: [], panel: [], focus: [], ideas: [], scene: [], ...extra,
});

async function makeMediaStagePack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-media-stage-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "mediastage");
  await mkdir(worldDir, { recursive: true });
  for (const img of ["pier.png", "su.png", "lin.png"]) await writeFile(join(worldDir, img), makeTestPng(4, 4));
  await writeFile(join(worldDir, "calm.wav"), makeTestWav(1.2));
  await writeFile(join(worldDir, "world.json"), JSON.stringify({
    title: { en: "Media Stage", zh: "\u5a92\u4f53\u821e\u53f0" },
    summary: { en: "Scene, music, and relations showcase." },
    main: "official.narrator-dialogue",
    plugins: ["official.narrator-dialogue", "official.scene", "official.music", "official.relations", "official.lore"],
    settings: {
      "official.narrator-dialogue": { world: "Mist gathers over the lantern pier." },
      "official.lore": { entries: [{ id: "su", name: "Su Yao", keys: ["Su Yao", "pier"], text: "Harbor clerk.", about: "Harbor clerk at Lantern Pier.", category: "person", always: true, image: "mediastage/su.png" }] },
      "official.scene": {
        places: [{ id: "pier", name: "Lantern Pier", image: "mediastage/pier.png", mood: "calm" }],
        cast: [{ id: "su", name: "Su Yao", image: "mediastage/su.png" }, { id: "lin", name: "Captain Lin", image: "mediastage/lin.png" }],
        start: { place: "pier", present: ["su", "lin"], mood: "calm", timeOfDay: "Morning" },
      },
      "official.music": { tracks: [{ id: "pier-calm", place: "pier", asset: "mediastage/calm.wav" }] },
      "official.relations": {
        entities: [
          { id: "su", name: "Su Yao", kind: "person", about: "Harbor clerk" },
          { id: "lin", name: "Captain Lin", kind: "person", about: "Skipper" },
          { id: "guild", name: "Tide Guild", kind: "faction", about: "Merchants" },
          { id: "fangs", name: "Salt Fangs", kind: "faction", about: "Smugglers" },
          { id: "mole", name: "Hidden Mole", kind: "person", hidden: true },
        ],
        relations: [
          { from: "su", to: "guild", label: "Clerk", attitude: "ally", mutual: true },
          { from: "guild", to: "fangs", label: "Blood feud", attitude: "hostile", mutual: true, note: "Pier arson" },
          { from: "lin", to: "su", label: "Owes favor", attitude: "friendly", mutual: false },
          { from: "su", to: "lin", label: "Distrusts", attitude: "tense", mutual: false },
          { from: "su", to: "fangs", label: "Secret pact", attitude: "friendly", mutual: true, hidden: true },
        ],
      },
    },
  }));
  return dir;
}

async function callGameMethod(page: Page, name: string, input: unknown): Promise<void> {
  const ok = await page.evaluate(async ({ name, input }) => {
    const res = await fetch(`/games/${location.hash.slice(2)}/call`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, input, request: `test-${Date.now()}-${Math.random()}` }),
    });
    return res.ok;
  }, { name, input });
  assert.equal(ok, true, `${name} should succeed`);
}

describe("react-media-stage", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

test("MediaLightbox, Topbar sound toggle, Relations shapes/curves/pan/zoom/fit, Stage immersive/history-gate/leaving-sprite, and dialogue departure parity", async (t) => {
  const packsDir = await makeMediaStagePack(t);
  const { page, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { args: ["--packs", packsDir] } });

  await startDemoGame(page, {
    world: "Media Stage",
    intro: 'Cold fog curls along the pier.\nSu Yao: "Look closely at the pier."\nCaptain Lin: "Four strokes already."',
  });

  // 1. MediaLightbox on dialogue avatar (zoom/keyboard/Esc) and SidePanel Codex card image.
  await page.locator('[data-slot="lightbox-trigger"]:has(.dialogue-avatar)').first().click();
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
  const lbWheel = await lightbox.locator('[data-slot="lightbox-image"]').evaluate((img) => {
    const ev = new WheelEvent("wheel", { deltaY: -120, cancelable: true, bubbles: true });
    img.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(lbWheel, true, "lightbox wheel zoom must be non-passive");
  await lightbox.locator('[data-slot="lightbox-zoom-level"]', { hasText: "125%" }).waitFor({ state: "visible" });
  await lightbox.locator('[data-slot="lightbox-image"]').click();
  await lightbox.locator('[data-slot="lightbox-zoom-level"]', { hasText: "100%" }).waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await lightbox.waitFor({ state: "hidden" });

  await page.getByRole("tab", { name: "Codex" }).click();
  await page.locator('[data-slot="side-card"] [data-slot="lightbox-trigger"]').first().click();
  await lightbox.waitFor({ state: "visible" });
  assert.match((await lightbox.locator('[data-slot="lightbox-image"]').getAttribute("src")) ?? "", /su\.png/);
  await page.keyboard.press("Escape");
  await lightbox.waitFor({ state: "hidden" });

  // 2. Topbar sound toggle synced live with Global Settings Sound switch + covel:game-command mute.
  const soundToggle = page.locator('[data-slot="sound-toggle"]');
  assert.equal(await soundToggle.getAttribute("aria-pressed"), "true");
  await soundToggle.click();
  assert.equal(await soundToggle.getAttribute("aria-pressed"), "false");
  await page.waitForFunction(() => localStorage.getItem("soundEnabled") === "1" && document.documentElement.dataset.musicTrack === "/worlds/mediastage/calm.wav");
  const settings = await openGlobalSettings(page, "Sound");
  const soundSwitch = settings.getByRole("switch").first();
  assert.equal(await soundSwitch.getAttribute("aria-checked"), "true");
  await soundSwitch.click();
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  assert.equal(await soundToggle.getAttribute("aria-pressed"), "true");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action: "mute" } })));
  assert.equal(await soundToggle.getAttribute("aria-pressed"), "false");
  await page.getByRole("button", { name: "Soundtrack" }).click();
  await page.getByRole("menuitem", { name: "Silence BGM" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === undefined);
  await page.getByRole("button", { name: "Soundtrack" }).click();
  await page.getByRole("menuitem", { name: "Auto (by scene)" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.musicTrack === "/worlds/mediastage/calm.wav");
  await page.setViewportSize(VIEWPORTS.phone);
  const soundtrackBtn = page.getByRole("button", { name: "Soundtrack" });
  await soundtrackBtn.focus();
  await page.keyboard.press("Enter");
  const mobileSlider = page.locator('.covel-popover input[type="range"]');
  await mobileSlider.waitFor({ state: "visible" });
  for (let i = 0; i < 4 && !(await mobileSlider.evaluate((el) => document.activeElement === el)); i++) await page.keyboard.press("Tab");
  const activeInfo = await mobileSlider.evaluate((el) => ({ ok: document.activeElement === el, tag: document.activeElement?.tagName, label: document.activeElement?.getAttribute("aria-label"), role: document.activeElement?.getAttribute("role"), cls: String(document.activeElement?.className ?? "").slice(0, 60) }));
  assert.equal(activeInfo.ok, true, `mobile soundtrack volume slider must be keyboard-reachable, got ${JSON.stringify(activeInfo)}`);
  const beforeVol = Number(await mobileSlider.inputValue());
  await page.keyboard.press(beforeVol >= 100 ? "ArrowLeft" : "ArrowRight");
  assert.notEqual(Number(await mobileSlider.inputValue()), beforeVol, "keyboard arrow keys must adjust mobile soundtrack volume");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Auto (by scene)");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Silence BGM", "ArrowDown must move focus inside soundtrack menu");
  await page.keyboard.press("ArrowUp");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Auto (by scene)", "ArrowUp must move focus back inside soundtrack menu");
  await page.keyboard.press("Escape");
  await mobileSlider.waitFor({ state: "hidden" });
  await page.setViewportSize(VIEWPORTS.desktop);

  // 3. RelationsGraph: shapes, curved Q opposite edges, hidden secrets, a11y roles, focus/dim, and expanded zoom/wheel/pan/fit.
  await page.getByRole("tab", { name: "Relations" }).click();
  const graphRegion = page.locator("section.rel-graph-card");
  await graphRegion.waitFor({ state: "visible" });
  assert.equal(await graphRegion.getAttribute("role"), "region");
  const sideSvg = graphRegion.locator("svg.rel-graph");
  assert.equal(await sideSvg.getAttribute("role"), "group");
  assert.equal(await sideSvg.locator('g.rel-node[data-kind="person"] > circle.rel-shape--person').count(), 2);
  assert.equal(await sideSvg.locator('g.rel-node[data-kind="faction"] > rect.rel-shape--faction').count(), 2);
  assert.equal(await sideSvg.locator("g.rel-edge").count(), 4);
  const linToSu = await sideSvg.locator('g.rel-edge[data-from="lin"][data-to="su"] path').getAttribute("d");
  const suToLin = await sideSvg.locator('g.rel-edge[data-from="su"][data-to="lin"] path').getAttribute("d");
  assert.ok(linToSu?.includes(" Q ") && suToLin?.includes(" Q "));
  assert.equal(await page.locator(".side-body").getByText(/Hidden Mole|Secret pact/).count(), 0);
  await graphRegion.getByText("Pier arson", { exact: true }).waitFor({ state: "visible" });
  await sideSvg.locator('g.rel-node[data-node="lin"]').click();
  assert.equal(await sideSvg.locator('g.rel-node[data-node="lin"].is-focus').count(), 1);
  assert.equal(await sideSvg.locator('g.rel-node[data-node="fangs"].is-dim').count(), 1);
  await graphRegion.getByText("Skipper", { exact: true }).waitFor({ state: "visible" });
  await sideSvg.locator('g.rel-node[data-node="lin"]').click();
  assert.equal(await sideSvg.locator("g.is-dim").count(), 0);

  await page.locator('[data-slot="relations-expand"]').click();
  const relDialog = page.locator('[data-slot="relations-dialog"]');
  await relDialog.waitFor({ state: "visible" });
  const relSvg = relDialog.locator("svg.rel-graph");
  const initViewBox = (await relSvg.getAttribute("viewBox"))!;
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "100%");
  assert.equal(await relDialog.locator('[data-slot="graph-fit"]').isDisabled(), true);
  await relDialog.locator('[data-slot="graph-zoom-in"]').click();
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "125%");
  await page.keyboard.press("+");
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "150%");
  await page.keyboard.press("-");
  assert.equal(await relDialog.locator('[data-slot="graph-zoom-level"]').textContent(), "125%");
  const wheelPrevented = await relSvg.evaluate((svg) => { const ev = new WheelEvent("wheel", { deltaY: -120, cancelable: true, bubbles: true }); svg.dispatchEvent(ev); return ev.defaultPrevented; });
  assert.equal(wheelPrevented, true, "expanded Relations SVG wheel listener must be non-passive");
  await relDialog.locator('[data-slot="graph-zoom-level"]', { hasText: "150%" }).waitFor({ state: "visible" });
  await page.keyboard.press("-");
  await relDialog.locator('[data-slot="graph-zoom-level"]', { hasText: "125%" }).waitFor({ state: "visible" });

  const zoomedViewBox = await relSvg.getAttribute("viewBox");
  const box = (await relSvg.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 95, box.y + 70, { steps: 4 });
  await page.mouse.up();
  assert.notEqual(await relSvg.getAttribute("viewBox"), zoomedViewBox);
  await relDialog.locator('[data-slot="graph-fit"]').click();
  assert.equal(await relSvg.getAttribute("viewBox"), initViewBox);
  const linNode = relSvg.locator('g.rel-node[data-node="lin"]');
  const linBefore = await linNode.getAttribute("transform");
  const linBox = (await linNode.locator(".rel-shape").boundingBox())!;
  await page.mouse.move(linBox.x + linBox.width / 2, linBox.y + linBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(linBox.x + linBox.width / 2 + 45, linBox.y + linBox.height / 2 - 25, { steps: 4 });
  await page.mouse.up();
  assert.notEqual(await linNode.getAttribute("transform"), linBefore, "dragging a relation node must move it");
  assert.equal(await linNode.evaluate((el) => el.classList.contains("is-focus")), false, "dragging must not toggle focus");
  await relDialog.locator('[data-slot="graph-fit"]').click();
  assert.equal(await linNode.getAttribute("transform"), linBefore, "Fit/Reset must restore dragged node positions");
  await page.keyboard.press("Escape");
  await relDialog.waitFor({ state: "hidden" });

  // 4. Stage toggle, History hotkey gate, immersive fullscreen toggle + Escape, leaving sprite fade, and live==reload cast departure parity.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action: "toggle-view" } })));
  await page.locator('[data-slot="stage"]').waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="stage-actor"]').count(), 2);

  const progBefore = await page.locator(".stage-progress").textContent();
  await page.locator('.stage-head [data-action="history"]').click();
  const histDlg = page.locator(".stage-history");
  await histDlg.waitFor({ state: "visible" });
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator(".stage-progress").textContent(), progBefore);
  await page.keyboard.press("Escape");
  await histDlg.waitFor({ state: "hidden" });
  assert.equal(await page.locator(".stage-progress").textContent(), progBefore);

  const immBtn = page.locator('[data-slot="stage-immersive-toggle"]');
  await immBtn.click();
  assert.equal(await page.locator(".game").getAttribute("data-immersive"), "true");
  assert.equal(await page.locator('[data-slot="topbar"]').isVisible(), false);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".game").getAttribute("data-immersive"), null);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action: "immersive" } })));
  await page.locator('.game[data-immersive="true"]').waitFor({ state: "attached" });
  await immBtn.click();
  await page.waitForFunction(() => !document.querySelector(".game")?.hasAttribute("data-immersive"));

  await page.evaluate(() => {
    const win = window as unknown as { __sawLeaving?: boolean };
    win.__sawLeaving = false;
    const cast = document.querySelector('[data-slot="stage-cast"]');
    if (!cast) return;
    const obs = new MutationObserver(() => {
      if (cast.querySelector('[data-slot="stage-sprite"][data-leaving="true"]')) { win.__sawLeaving = true; obs.disconnect(); }
    });
    obs.observe(cast, { childList: true, subtree: true, attributes: true });
  });
  await callGameMethod(page, "scene@1/move", { place: "pier", present: ["su"] });
  await page.waitForFunction(() => document.querySelectorAll('[data-slot="stage-actor"]').length === 1 && document.querySelectorAll('[data-slot="stage-sprite"][data-leaving="true"]').length === 0);
  assert.equal(await page.evaluate(() => Boolean((window as unknown as { __sawLeaving?: boolean }).__sawLeaving)), true);

  await page.locator(".view-toggle").getByRole("button", { name: "Read" }).click();
  await sendAnswer(page, 'Fog shifts.\nCaptain Lin: "Far off now."\nSu Yao: "Still standing watch."');
  await page.waitForFunction(() => {
    const names = [...document.querySelectorAll(".story .dialogue-name")].map((n) => n.textContent);
    return names.length >= 2 && names.every((n) => n === "Su Yao");
  });
  const liveNames = await page.locator(".story .dialogue-name").allTextContents();
  await page.reload();
  await page.locator(".story .dialogue-line").first().waitFor({ state: "visible" });
  assert.deepEqual(await page.locator(".story .dialogue-name").allTextContents(), liveNames);

  await assertNoOverflow(page, "media-stage");
  await assertClean();
});

test("Alt-replies (stop before/after goto, 3/3 compare, combat takeover auto-compare), undo command, and Reasoning disclosure", async (t) => {
  const { page, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  const altBtn = page.locator('[data-slot="alt-replies-btn"]');

  // 1. Stop BEFORE kernel@1/goto resolves -> 0 main@1/respond calls; normal Edit-Rewrite works cleanly afterwards.
  await sendAnswer(page, "I inspect the foghorn.");
  let respondCalls = 0;
  let releaseGoto!: () => void;
  const gotoGate = new Promise<void>((r) => { releaseGoto = r; });
  let markGotoSeen!: () => void;
  const gotoSeen = new Promise<void>((r) => { markGotoSeen = r; });
  await page.route("**/games/*/call", async (route) => {
    const body = route.request().postDataJSON() as { name?: string };
    if (body.name === "main@1/respond") respondCalls += 1;
    if (body.name === "kernel@1/goto") { markGotoSeen(); await gotoGate; }
    await route.continue();
  });
  const gotoDone = page.waitForResponse((r) => r.url().includes("/call") && r.request().method() === "POST");
  await altBtn.click();
  await gotoSeen;
  await page.locator("button.stop").waitFor({ state: "visible" });
  await page.locator("button.stop").click();
  releaseGoto();
  await gotoDone;
  await page.locator(".story .said-text", { hasText: "I inspect the foghorn." }).waitFor({ state: "detached" });
  await waitForState(page, "idle");
  await page.waitForTimeout(150);
  assert.equal(respondCalls, 0, "stopping before goto resolves must never fire main@1/respond");
  await page.unroute("**/games/*/call");

  // Rewound parent already has "I inspect the foghorn." as v1 -> new answer is v2 (2/2), edit-rewrite is v3 (3/3).
  await sendAnswer(page, "Check the harbor bell.");
  await page.locator(".said .said-edit").last().click();
  await page.locator('[data-slot="composer-input"]').fill("Check the harbor lantern.");
  await page.locator('[data-slot="composer-send"]').click();
  await page.locator(".story .said-text", { hasText: "Check the harbor lantern." }).waitFor({ state: "visible" });
  await page.locator(".reply-versions .version-count").last().filter({ hasText: "3 / 3" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");

  // 2. Fresh turn -> Generate 2 sequential alternatives -> auto-opens Version Compare (3/3); switch version + undo command.
  await sendAnswer(page, "I listen near the lantern pier.");
  await altBtn.click();
  await page.locator(".version-compare").waitFor({ state: "visible", timeout: 15000 });
  await waitForState(page, "idle");
  assert.equal(await page.locator(".reply-versions .version-count").last().textContent(), "3 / 3");
  assert.equal(await page.locator(".version-compare .version-card").count(), 3);
  await page.locator(".version-compare .version-card").first().getByRole("button", { name: "Use this version" }).click();
  await page.locator(".reply-versions .version-count", { hasText: "1 / 3" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const stepsBeforeUndo = await page.locator(".story article").count();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action: "undo" } })));
  await page.waitForFunction((n) => document.querySelectorAll(".story article").length < n, stepsBeforeUndo);
  await waitForState(page, "idle");

  // 3. Same-origin ReadableStream SSE: Reasoning live/settled + Stop AFTER goto+screen before views + combat takeOver step 7 auto-compare!
  await page.addInitScript(() => {
    const win = window as unknown as { __pushSse?: (ev: unknown) => void };
    if (!sessionStorage.getItem("__covelMockSse")) return;
    const origFetch = window.fetch.bind(window);
    const enc = new TextEncoder();
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/games/") && url.includes("/events")) {
        const stream = new ReadableStream<Uint8Array>({ start(c) { win.__pushSse = (ev: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`)); } });
        return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
      }
      return origFetch(input, init);
    };
  });
  const pushSse = (ev: unknown) => page.evaluate((p) => { (window as unknown as { __pushSse?: (e: unknown) => void }).__pushSse?.(p); }, ev);

  let mockRespondCount = 0;
  let lastGotoReq = "";
  let altSeq = 0;
  const v0 = { seq: 2, target: 2, said: "Check the lantern", texts: ["Original prose."] };
  const v1 = { seq: 4, target: 4, said: "Check the lantern", texts: ["Draft one prose."] };
  const v2 = { seq: 6, target: 6, said: "Check the lantern", texts: ["Draft two prose."] };
  await page.route("**/games/*/stop", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) }));
  await page.route("**/games/*/call", async (route) => {
    const body = route.request().postDataJSON() as { name: string; request: string };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, value: null }) });
    if (body.name === "kernel@1/goto") { lastGotoReq = body.request; return; }
    if (body.name !== "main@1/respond") return;
    mockRespondCount += 1;
    altSeq += 1;
    if (altSeq === 1) {
      await pushSse({ type: "step", step: { seq: 4, parent: 3, request: body.request, said: "Check the lantern", shows: [{ story: true, block: { type: "text", text: "Draft one prose." } }], versions: [v0, v1] } });
      await pushSse(viewsEv(4));
    } else {
      await pushSse({ type: "step", step: { seq: 6, parent: 5, request: body.request, said: "Check the lantern", shows: [{ story: true, block: { type: "text", text: "Draft two prose." } }], versions: [v0, v1, v2] } });
      await pushSse({ type: "step", step: { seq: 7, parent: 6, request: body.request, shows: [{ story: false, block: { type: "text", text: "Combat begins!" } }] } });
      await pushSse(viewsEv(7));
    }
  });

  await page.evaluate(() => sessionStorage.setItem("__covelMockSse", "1"));
  await page.reload();
  await page.waitForFunction(() => Boolean((window as unknown as { __pushSse?: unknown }).__pushSse));

  await pushSse({ type: "screen", steps: [] });
  await pushSse({ type: "reasoning", text: "Checking harbor clues..." });
  await pushSse({ type: "preview", text: "Fog curls along the dock." });
  const liveReasoning = page.locator('[data-slot="reasoning-disclosure"][data-streaming="true"]');
  await liveReasoning.waitFor({ state: "visible" });
  assert.match((await liveReasoning.textContent()) ?? "", /Checking harbor clues/);

  const baseStep = { seq: 2, parent: 1, request: "r0", said: "Check the lantern", reasoning: "Checking harbor clues...", shows: [{ story: true, block: { type: "text", text: "Original prose." } }] };
  await pushSse({ type: "screen", steps: [baseStep] });
  await pushSse(viewsEv(2));
  await waitForState(page, "idle");
  const settledReasoning = page.locator('[data-slot="reasoning-disclosure"]');
  await settledReasoning.waitFor({ state: "visible" });
  assert.equal(await settledReasoning.getAttribute("data-state"), "closed");
  await settledReasoning.getByRole("button").click();
  assert.equal(await settledReasoning.getAttribute("data-state"), "open");
  assert.match((await settledReasoning.textContent()) ?? "", /Checking harbor clues/);

  // Stop AFTER goto+screen arrives, BEFORE views arrives -> 0 main@1/respond!
  await altBtn.click();
  for (let i = 0; i < 60 && !lastGotoReq; i++) await page.waitForTimeout(20);
  assert.ok(lastGotoReq, "goto request should have arrived");
  await pushSse({ type: "screen", steps: [{ seq: 3, parent: 1, request: lastGotoReq, shows: [] }] });
  await page.locator("button.stop").waitFor({ state: "visible" });
  await page.locator("button.stop").click();
  await page.waitForTimeout(40);
  await pushSse(viewsEv(3));
  await waitForState(page, "idle");
  await page.waitForTimeout(80);
  assert.equal(mockRespondCount, 0, "stopping after goto+screen before views must never fire main@1/respond");

  // Full 2-alt run where Alt #2 triggers combat takeOver step 7 -> auto-opens Version Compare on narrator step 6!
  await pushSse({ type: "screen", steps: [baseStep] });
  await pushSse(viewsEv(2));
  await waitForState(page, "idle");
  lastGotoReq = "";
  await altBtn.click();
  for (let i = 0; i < 40 && !lastGotoReq; i++) await page.waitForTimeout(20);
  const firstGoto = lastGotoReq;
  await pushSse({ type: "screen", steps: [{ seq: 3, parent: 1, request: firstGoto, shows: [] }] });
  await pushSse(viewsEv(3));
  for (let i = 0; i < 40 && lastGotoReq === firstGoto; i++) await page.waitForTimeout(25);
  await pushSse({ type: "screen", steps: [{ seq: 5, parent: 1, request: lastGotoReq, shows: [] }] });
  await pushSse(viewsEv(5));

  await page.locator(".version-compare").waitFor({ state: "visible", timeout: 5000 });
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "3 / 3");
  assert.equal(await page.locator(".version-compare .version-card").count(), 3);

  await page.evaluate(() => sessionStorage.removeItem("__covelMockSse"));
  await page.unroute("**/games/*/call");
  await page.unroute("**/games/*/stop");
  await assertClean();
});

test("TTS BGM ducking, illustration Lightbox, ModelsTab Vercel/Decision, GFM Markdown safety, and MediaView pending/failed/ref-counted ducking", async (t) => {
  const packsDir = await makeMediaStagePack(t);
  let lastSpeechBody: Record<string, unknown> | null = null;
  const mock = await startMockAiServer(t, {
    reply: 'Su Yao: "[whisper] The harbor bell rings through the fog."',
    onRequest(req, body, res) {
      if (!(req.url ?? "").endsWith("/audio/speech")) return false;
      lastSpeechBody = body;
      const wav = makeTestWav(2.2);
      res.writeHead(200, { "content-type": "audio/wav", "content-length": String(wav.length) }).end(wav);
      return true;
    },
  });
  const { page, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { args: ["--packs", packsDir] } });

  // 1. ModelsTab: Vercel AI Gateway preset + Decision task slot (kind: "decision") -> save OpenAI-compatible chat/speech/image.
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
  assert.deepEqual(
    { p: testPayload?.["provider"], t: testPayload?.["type"], m: testPayload?.["model"], k: testPayload?.["kind"] },
    { p: "vercel", t: "vercel", m: "typesafe-ai/jev", k: "decision" },
  );
  await page.unroute("**/models/test");

  await dialog.getByRole("textbox", { name: "Name" }).first().fill("main");
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "API type" }).first(), "OpenAI-compatible");
  await dialog.getByRole("textbox", { name: "API address" }).first().fill(mock.baseUrl);
  await dialog.getByRole("textbox", { name: "Default model" }).fill("main/mock-chat");
  await dialog.getByRole("textbox", { name: "Decision" }).fill("");
  await dialog.getByRole("textbox", { name: "Read aloud (speech)" }).fill("main/mock-tts");
  await dialog.getByRole("textbox", { name: "Voice input (transcribe)" }).fill("main/mock-asr");
  await dialog.getByRole("textbox", { name: "Illustration (image)" }).fill("main/mock-img");
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  // 2. TTS ducks active BGM (with parsed tone instructions), Voice input mic renders, Stage live TTS strips [whisper], and illustration opens MediaLightbox.
  await startDemoGame(page, { world: "Media Stage" });
  await page.locator(".voice-input-btn").waitFor({ state: "visible" });
  await page.locator('[data-slot="sound-toggle"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.sound === "playing");
  const listenBtn = page.locator(".prose-listen").first();
  await listenBtn.click();
  await page.waitForFunction(() => document.documentElement.dataset.soundDucked === "1");
  assert.match(String(lastSpeechBody?.["instructions"] ?? ""), /whisper/i);
  await listenBtn.click();
  await page.waitForFunction(() => document.documentElement.dataset.soundDucked === undefined);

  await page.locator(".view-toggle").getByRole("button", { name: "Stage" }).click();
  await page.locator(".stage-tone", { hasText: "whisper" }).waitFor({ state: "visible" });
  assert.doesNotMatch((await page.locator(".stage-line-text").textContent()) ?? "", /\[whisper\]/);
  const stageVoiceBtn = page.locator('.stage-head button[data-action="voice"]');
  await stageVoiceBtn.click();
  await page.waitForFunction(() => document.documentElement.dataset.soundDucked === "1");
  await stageVoiceBtn.click();
  await page.waitForFunction(() => document.documentElement.dataset.soundDucked === undefined);
  await page.locator(".view-toggle").getByRole("button", { name: "Read" }).click();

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

  // 3. GFM Markdown safety + unified MediaView audio/video/web + pending/failed assets@1 audio + ref-counted ducking.
  const mdSample = "## Harbor Ledger\n\n- [x] Light the pier lantern\n- [ ] Sound the fog bell\n\n| Item | Qty |\n| --- | --- |\n| Lamp oil | 2 |\n\n```ts\nconst tide = 4;\n```\n\nRead [Harbor Docs](https://example.com/docs) or ignore [Bad JS](javascript:alert(1)) and [Bad Data](data:text/html,boom).";
  await page.route("**/worlds/mediastage/clip.webm", (r) => r.fulfill({ status: 200, contentType: "video/webm", body: Buffer.alloc(0) }));
  let pendInfoPolls = 0;
  let pendAudioFetches = 0;
  const playableWav = makeTestWav(0.6);
  await page.route("**/assets/asset-pend1/info", (r) => {
    pendInfoPolls += 1;
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "asset-pend1", status: pendInfoPolls >= 2 ? "ready" : "pending" }) });
  });
  await page.route("**/assets/asset-pend1", (r) => { pendAudioFetches += 1; return r.fulfill({ status: 200, contentType: "audio/wav", body: playableWav }); });
  await page.route("**/assets/asset-fail1/info", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "asset-fail1", status: "failed" }) }));
  const mediaCard = (title: string, kind: string, src: string) => ({ plugin: "official.lore", block: { type: "card", title, media: { kind, src, title }, rows: [] } });
  await page.route("**/games/*/events*", (route) => route.fulfill({
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    body: [
      `data: ${JSON.stringify({ type: "screen", steps: [{ seq: 1, parent: 0, request: "md1", said: "Inspect ledger", shows: [{ story: true, block: { type: "text", text: mdSample } }] }] })}\n\n`,
      `data: ${JSON.stringify(viewsEv(1, {
        panel: [
          mediaCard("Ambience Clip", "audio", "mediastage/calm.wav"),
          mediaCard("Pending Clip", "audio", "asset-pend1"),
          mediaCard("Failed Clip", "audio", "asset-fail1"),
          mediaCard("Signal Tape", "video", "mediastage/clip.webm"),
          mediaCard("External Map", "web", "https://example.com/harbor"),
          mediaCard("Unsafe Web", "web", "javascript:alert(1)"),
        ],
        scene: [{ plugin: "official.music", block: { type: "sound", asset: "mediastage/calm.wav", loop: true } }],
      }))}\n\n`,
    ].join(""),
  }));
  await page.reload();

  const prose = page.locator('[data-slot="prose-block"]').first();
  await prose.locator("h2", { hasText: "Harbor Ledger" }).waitFor({ state: "visible" });
  assert.equal(await prose.locator('input[type="checkbox"]').count(), 2);
  assert.equal(await prose.locator('[data-slot="md-table"] td', { hasText: "Lamp oil" }).count(), 1);
  assert.match((await prose.locator('[data-slot="md-code-block"]').textContent()) ?? "", /const tide = 4;/);
  const safeLink = prose.locator('a[data-slot="md-link"]');
  assert.equal(await safeLink.count(), 1);
  assert.equal(await safeLink.getAttribute("href"), "https://example.com/docs");
  assert.equal(await safeLink.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await prose.locator('a[href^="javascript:"], a[href^="data:"]').count(), 0);
  assert.equal(await prose.locator('[data-slot="md-blocked-link"]').count(), 2);

  await page.locator('[data-slot="media-view"][data-kind="audio"] audio[src="/worlds/mediastage/calm.wav"][preload="metadata"]').waitFor({ state: "visible" });
  await page.locator('audio[data-slot="media-audio"][src="/assets/asset-pend1"][data-state="ready"]').waitFor({ state: "visible", timeout: 5000 });
  assert.ok(pendInfoPolls >= 2 && pendAudioFetches >= 1);
  await page.waitForFunction(() => { const a = document.querySelector<HTMLAudioElement>('audio[src="/assets/asset-pend1"]'); return Boolean(a && a.error === null && a.readyState >= 1); });
  await page.locator('[data-slot="media-audio"][data-asset-id="asset-fail1"][data-state="failed"]').waitFor({ state: "visible" });

  await page.waitForFunction(() => document.documentElement.dataset.sound === "playing");
  const videoEl = page.locator('[data-slot="media-view"][data-kind="video"] video[data-slot="media-video"]');
  assert.equal(await videoEl.getAttribute("src"), "/worlds/mediastage/clip.webm");
  assert.equal(await videoEl.getAttribute("autoplay"), null);
  assert.equal(await videoEl.getAttribute("preload"), "metadata");

  const duckStates = await page.evaluate(() => {
    const a = document.querySelector<HTMLAudioElement>('audio[src="/worlds/mediastage/calm.wav"]');
    const v = document.querySelector<HTMLVideoElement>('video[data-slot="media-video"]');
    a?.dispatchEvent(new Event("play"));
    const afterA = document.documentElement.dataset.soundDucked ?? "";
    v?.dispatchEvent(new Event("play"));
    a?.dispatchEvent(new Event("pause"));
    const afterAPause = document.documentElement.dataset.soundDucked ?? "";
    v?.dispatchEvent(new Event("ended"));
    return [afterA, afterAPause, document.documentElement.dataset.soundDucked ?? ""];
  });
  assert.deepEqual(duckStates, ["1", "1", ""]);

  const webLinks = page.locator('[data-slot="media-view"][data-kind="web"] a[data-slot="media-web"]');
  assert.equal(await webLinks.count(), 1);
  assert.equal(await webLinks.first().getAttribute("href"), "https://example.com/harbor");

  for (const pat of ["**/games/*/events*", "**/worlds/mediastage/clip.webm", "**/assets/asset-pend1/info", "**/assets/asset-pend1", "**/assets/asset-fail1/info"]) await page.unroute(pat);
  await assertNoOverflow(page, "markdown-and-mediaview");
  await assertClean();
});

test("Pending asset-... Stage/Read auto-swap, shared avatar /info dedup, open Compare departure refresh, and Stage History/auto-play undo reset", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-pending-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const worldDir = join(packsDir, "pendingstage");
  await mkdir(worldDir, { recursive: true });
  const store = createAssetStore(join(root, "assets"));
  const bgPending = store.reserve({ kind: "image", label: "Pending pier" });
  const suPending = store.reserve({ kind: "image", label: "Pending Su Yao" });
  await writeFile(join(worldDir, "world.json"), JSON.stringify({
    title: { en: "Pending Stage" }, summary: { en: "Stage with pending assets." },
    main: "official.narrator-dialogue", plugins: ["official.narrator-dialogue", "official.scene"],
    settings: {
      "official.narrator-dialogue": { world: "Mist gathers." },
      "official.scene": {
        places: [{ id: "pier", name: "Mist Pier", image: bgPending.id }],
        cast: [{ id: "su", name: "Su Yao", image: suPending.id }, { id: "ge", name: "Old Ge" }],
        start: { place: "pier", present: ["su", "ge"] },
      },
    },
  }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", join(root, "games.db")] });
  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  let infoPolls = 0;
  page.on("request", (req) => { if (new URL(req.url()).pathname === `/assets/${suPending.id}/info`) infoPolls++; });

  // 15 dialogue lines referencing the SAME pending avatar trigger 1 shared /info poll per cycle, not 15!
  const manyLines = "Cold mist.\n" + Array.from({ length: 15 }, (_, i) => `Su Yao: "Line ${i + 1}."\nA beat passes.`).join("\n");
  await startDemoGame(page, { world: "Pending Stage", intro: manyLines });
  await page.locator(".story .dialogue-line").first().waitFor({ state: "visible" });
  assert.equal(await page.locator(".story .dialogue-line").count(), 15);
  assert.equal(await page.locator(`.dialogue-avatar[data-asset-id="${suPending.id}"]`).count(), 0);
  await page.waitForTimeout(150);
  assert.ok(infoPolls >= 1 && infoPolls <= 2, `expected 1-2 deduplicated /info polls, got ${infoPolls}`);

  // Stage pending backdrop & Su Yao monogram -> out-of-band put auto-swaps Stage AND all 15 Read avatars!
  await page.locator(".view-toggle").getByRole("button", { name: "Stage" }).click();
  await page.locator(".stage-monogram", { hasText: "S" }).waitFor({ state: "visible" });
  assert.equal(await page.locator(`[data-slot="stage-backdrop"][data-asset-id="${bgPending.id}"]`).getAttribute("data-state"), "pending");
  store.put({ id: bgPending.id, data: makeTestPng(4, 4) });
  store.put({ id: suPending.id, data: makeTestPng(4, 4) });
  await page.waitForFunction(({ bgId, suId }: { bgId: string; suId: string }) => {
    const bg = document.querySelector<HTMLImageElement>(`img.stage-bg[data-asset-id="${bgId}"][data-state="ready"]`);
    const su = document.querySelector<HTMLImageElement>(`img.stage-portrait[data-asset-id="${suId}"][data-state="ready"]`);
    return Boolean(bg?.complete && bg.naturalWidth > 0 && su?.complete && su.naturalWidth > 0 && document.querySelectorAll(`img.dialogue-avatar[data-asset-id="${suId}"][data-state="ready"]`).length === 15);
  }, { bgId: bgPending.id, suId: suPending.id });

  // History modal closes on undo; armed Auto-play stops on undo without advancing old lines.
  await page.locator('.stage-head button[data-action="history"]').click();
  const history = page.locator('[data-slot="dialog-content"].stage-history');
  await history.waitFor({ state: "visible" });
  await callGameMethod(page, "kernel@1/undo", null);
  await history.waitFor({ state: "hidden" });
  await waitForState(page, "idle");

  await sendAnswer(page, "Line A.\nLine B.");
  await page.waitForFunction(() => document.querySelector(".stage-progress")?.textContent === "1 / 2");
  await sendAnswer(page, "Preview 1.\nPreview 2.");
  await page.waitForFunction(() => document.querySelector(".stage-progress")?.textContent === "1 / 2");
  const autoBtn = page.locator('.stage-controls button[data-action="auto"]');
  await autoBtn.click();
  await callGameMethod(page, "kernel@1/undo", null);
  await waitForState(page, "idle");
  await page.waitForFunction(() => document.querySelector('.stage-controls button[data-action="auto"]')?.getAttribute("aria-pressed") === "false");
  assert.equal(await autoBtn.getAttribute("aria-pressed"), "false");
  await page.waitForTimeout(1300);
  assert.equal(await page.locator(".stage-progress").textContent(), "1 / 2");

  // Read mode: open Version Compare refreshes immediately when Su Yao departs.
  await page.locator(".view-toggle").getByRole("button", { name: "Read" }).click();
  await sendAnswer(page, 'Fog settles.\nSu Yao: "First version."\nOld Ge: "Standing watch."');
  await page.locator(".said .said-edit").last().click();
  const form = page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill('Fog shifts.\nSu Yao: "Second version."\nOld Ge: "Still here."');
  await form.locator('button[type="submit"]').click();
  await page.locator(".story .said-text", { hasText: "Second version." }).waitFor({ state: "visible" });
  await waitForState(page, "idle");
  await page.locator(".reply-versions .version-compare-toggle").last().click();
  await page.locator(".version-compare .dialogue-name", { hasText: "Su Yao" }).first().waitFor({ state: "visible" });
  await callGameMethod(page, "scene@1/move", { place: "pier", present: ["ge"] });
  await waitForState(page, "idle");
  await page.waitForFunction(() => [...document.querySelectorAll(".version-compare .dialogue-name")].every((n) => n.textContent !== "Su Yao"));
  assert.equal(await page.locator(".version-compare .dialogue-name", { hasText: "Su Yao" }).count(), 0);
  assert.equal(await page.locator(".version-compare .dialogue-name", { hasText: "Old Ge" }).count(), 2);
  await assertClean();
});
});
