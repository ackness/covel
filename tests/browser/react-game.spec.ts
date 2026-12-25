import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import {
  VIEWPORTS,
  assertInViewport,
  assertNoOverflow,
  launchBrowser,
  startServer,
  waitForState,
  type DemoServer,
  type Viewport,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

type ReactSession = {
  page: Page;
  context: BrowserContext;
  server: DemoServer;
  errors: string[];
  httpErrors: string[];
  assertClean: (options?: { allowHttp404?: boolean; allowHttpStatuses?: number[] }) => Promise<void>;
};

async function openReactApp(
  t: TestContext,
  options: {
    server?: DemoServer;
    serverArgs?: string[];
    viewport?: Viewport;
    locale?: string;
    path?: string;
  } = {},
): Promise<ReactSession> {
  const server = options.server ?? (await startServer(t, { args: options.serverArgs }));
  const context = await browser.newContext({
    viewport: options.viewport ?? VIEWPORTS.desktop,
    locale: options.locale ?? "en-US",
  });
  t.after(() => context.close());

  const page = await context.newPage();
  const errors: string[] = [];
  const httpErrors: string[] = [];

  // Register strict nonce CSP violation trap BEFORE page scripts execute.
  await page.addInitScript(() => {
    const win = window as unknown as { __cspViolations: string[] };
    win.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      win.__cspViolations.push(`${event.violatedDirective}: ${event.blockedURI || event.sample || "inline"}`);
    });
  });

  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400) httpErrors.push(`HTTP ${res.status()} ${res.url()}`);
  });

  await page.goto(`${server.url}${options.path ?? "/"}`);
  await page.locator("#root").waitFor({ state: "visible" });
  await page.locator("main#main-content").waitFor({ state: "visible" });

  return {
    page,
    context,
    server,
    errors,
    httpErrors,
    assertClean: async (opts = {}) => {
      const allowed = new Set<number>([...(opts.allowHttpStatuses ?? []), ...(opts.allowHttp404 ? [404] : [])]);
      const csp = await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []);
      assert.deepEqual(csp, [], `unexpected CSP violations:\n${csp.join("\n")}`);
      const unexpectedErrors = errors.filter(
        (entry) => ![...allowed].some((code) => entry.includes(`status of ${code} `)),
      );
      assert.deepEqual(unexpectedErrors, [], `unexpected browser errors:\n${unexpectedErrors.join("\n")}`);
      const unexpectedHttp = httpErrors.filter(
        (entry) => ![...allowed].some((code) => entry.startsWith(`HTTP ${code} `)),
      );
      assert.deepEqual(unexpectedHttp, [], `unexpected HTTP errors:\n${unexpectedHttp.join("\n")}`);
    },
  };
}

async function createAndOpenGame(page: Page, world: string, language = "en"): Promise<string> {
  const id = await page.evaluate(
    async ({ worldId, lang }: { worldId: string; lang: string }) => {
      const res = await fetch("/games", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ world: worldId, language: lang, extensions: [] }),
      });
      if (!res.ok) throw new Error(`POST /games failed: ${res.status}`);
      const data = (await res.json()) as { id: string };
      return data.id;
    },
    { worldId: world, lang: language },
  );
  await page.evaluate((gameId: string) => {
    location.hash = `#/${encodeURIComponent(gameId)}`;
  }, id);
  await page.locator(".game").waitFor({ state: "visible" });
  return id;
}

async function finishSetupChoices(page: Page, useKeyboardFirst = false): Promise<void> {
  let state = await waitForState(page, ["choice", "idle"]);
  let usedKey = false;
  while (state === "choice") {
    const prevSnapshot = (await page.locator(".focus").textContent()) ?? "";
    if (useKeyboardFirst && !usedKey) {
      usedKey = true;
      await page.locator(".game header.topbar").click();
      await page.keyboard.press("1");
    } else {
      await page.locator(".focus .choices button").first().click();
    }
    const handle = await page.waitForFunction((before: string) => {
      const next = document.documentElement.dataset.state ?? "";
      if (next === "idle") return next;
      if (next === "choice") {
        const cur = document.querySelector(".focus")?.textContent ?? "";
        if (cur && cur !== before) return next;
      }
      return false;
    }, prevSnapshot);
    state = (await handle.jsonValue()) as string;
  }
}

async function sendTurn(page: Page, text: string): Promise<void> {
  const beforeProse = await page.locator(".story .prose").count();
  const textarea = page.locator(".game form textarea");
  await textarea.fill(text);
  await page.locator(".game form button[type='submit']").click();
  await page.waitForFunction(
    ({ expectedProse, expectedText }: { expectedProse: number; expectedText: string }) => {
      if (document.documentElement.dataset.state !== "idle") return false;
      const proseCount = document.querySelectorAll(".story .prose").length;
      if (proseCount <= expectedProse) return false;
      const said = [...document.querySelectorAll(".story .said-text")].map((n) => n.textContent ?? "");
      return said.at(-1) === expectedText;
    },
    { expectedProse: beforeProse, expectedText: text },
  );
}

async function waitForIdbSave(page: Page, minSteps: number): Promise<void> {
  await page.waitForFunction(async (target: number) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const req = indexedDB.open("covel-browser-saves", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("saves")) req.result.createObjectStore("saves", { keyPath: "id" });
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    const list = await new Promise<{ stepCount: number; deleted?: boolean }[]>((res, rej) => {
      const q = db.transaction("saves", "readonly").objectStore("saves").getAll();
      q.onsuccess = () => res(q.result as { stepCount: number; deleted?: boolean }[]);
      q.onerror = () => rej(q.error);
    });
    const active = list.filter((r) => !r.deleted);
    return active.length >= 1 && active.some((r) => r.stepCount >= target);
  }, minSteps);
}

test("desktop: mistport Story, Undo, Edit-Rewrite, Version Compare, Side Panel meters/collapse, dark/light, 0 CSP", async (t) => {
  const { page, assertClean } = await openReactApp(t, { viewport: VIEWPORTS.desktop });

  // A scene-less game (Plain Story gameplay pack without official.scene) must hide the Read/Stage toggle.
  const plainId = await page.evaluate(async () => {
    const r = await fetch("/games", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story" }),
    });
    return ((await r.json()) as { id: string }).id;
  });
  await page.evaluate((id) => { location.hash = `#/${encodeURIComponent(id)}`; }, plainId);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  assert.equal(await page.locator(".view-toggle").count(), 0, "scene-less game hides Read/Stage toggle");

  await page.evaluate(() => { location.hash = "#"; });
  await page.locator('[data-slot="world-selector"]').waitFor({ state: "visible" });
  await createAndOpenGame(page, "mistport", "en");
  // Default Mistport ships official.scene, so the Read/Stage toggle is available.
  await finishSetupChoices(page, true);
  assert.equal(await page.locator(".view-toggle").count(), 1, "scene-enabled mistport exposes Read/Stage toggle");

  // Complete Mistport's character intro question so the opening scene arrives, then play Turn 1.
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Inspect the foggy pier");
  await assertNoOverflow(page, "desktop mistport game");

  // Side panel renders native <progress> meters and [data-plugin] hooks; collapses cleanly on desktop.
  const aside = page.locator(".game aside");
  await aside.waitFor({ state: "visible" });
  assert.ok((await aside.locator("progress.covel-progress").count()) >= 1, "side panel should keep native <progress>");
  assert.ok((await aside.locator("[data-plugin]").count()) >= 1, "side panel should preserve [data-plugin] hooks");

  // Switch to the World tab in the Side Panel and back.
  await aside.getByRole("tab", { name: "World" }).click();
  await aside.locator(".world-tab-cover").waitFor({ state: "visible" });
  await aside.getByRole("tab").first().click();

  // Collapse and reopen the desktop side panel via topbar toggle.
  await page.getByRole("button", { name: "Toggle side panel" }).click();
  await aside.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => localStorage.getItem("panelClosed")), "1");
  await page.getByRole("button", { name: "Toggle side panel" }).click();
  await aside.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => localStorage.getItem("panelClosed")), "0");

  // Send a second turn, then Undo via the More DropdownMenu.
  const proseBeforeSecond = await page.locator(".story .prose").count();
  await sendTurn(page, "Check the harbor ledger");
  assert.equal(await page.locator(".story .prose").count(), proseBeforeSecond + 1);

  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.waitForFunction(
    (expected: number) =>
      document.documentElement.dataset.state === "idle" &&
      document.querySelectorAll(".story .prose").length === expected,
    proseBeforeSecond,
  );

  // Edit the latest player bubble to create a 2nd reply version, then test inline Compare.
  await page.locator(".story .said-edit").last().click();
  await page.locator(".game .editing").waitFor({ state: "visible" });
  const textarea = page.locator(".game form textarea");
  await textarea.fill("Listen for the fourth bell");
  await page.locator(".game form button[type='submit']").click();
  await page.locator(".reply-versions .version-count").waitFor({ state: "visible" });
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "2 / 2");

  // Side-by-side compare hides primary prose for that step while open and restores it when closed.
  const compareBtn = page.locator(".reply-versions .version-compare-toggle");
  await compareBtn.click();
  await page.locator(".version-compare .version-card").first().waitFor({ state: "visible" });
  assert.equal(await page.locator(".version-compare .version-card").count(), 2);
  const articleWithVersions = page.locator(".story article:has(.version-compare)");
  assert.equal(await articleWithVersions.locator("> div > div > .prose").count(), 0);

  // Switch back to Version 1 directly from Compare via "Use this version", then forward to Version 2.
  await page.locator(".version-compare .version-card").nth(0).getByRole("button", { name: "Use this version" }).click();
  await waitForState(page, "idle");
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "1 / 2");
  await page.locator(".reply-versions").getByRole("button", { name: "Next version" }).click();
  await waitForState(page, "idle");
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "2 / 2");

  // Reopen & close compare cleanly on Version 2 to confirm primary prose restores.
  await compareBtn.click();
  await page.locator(".version-compare").waitFor({ state: "visible" });
  await compareBtn.click();
  await page.locator(".version-compare").waitFor({ state: "hidden" });
  assert.ok((await page.locator(".story article:has(.reply-versions) .prose").count()) >= 1);

  // Toggle dark/light mode from the Shell rail and confirm clean rendering with 0 CSP violations.
  const beforeMode = await page.evaluate(() => document.documentElement.dataset.mode);
  const toggleLabel = beforeMode === "dark" ? "Light mode" : "Dark mode";
  await page.locator("[data-slot='desktop-rail']").getByRole("button", { name: toggleLabel }).click();
  assert.notEqual(await page.evaluate(() => document.documentElement.dataset.mode), beforeMode);
  await assertNoOverflow(page, "desktop mistport toggled mode");

  await assertClean();
});

test("desktop: haruka-academy Stage view, cast speaker spotlight, keyboard controls, and History dialog overlay gate", async (t) => {
  const { page, assertClean } = await openReactApp(t, { viewport: VIEWPORTS.desktop });

  // Force light mode for visual-novel stage coverage.
  await page.evaluate(() => localStorage.setItem("mode", "light"));
  await createAndOpenGame(page, "haruka-academy", "en");
  await waitForState(page, "idle");

  // Send a multi-line turn naming both cast members so demo echoes structured dialogue lines.
  await sendTurn(
    page,
    'April wind rattles the windows.\nMio Kamishiro: "The merger notice arrived this morning."\nRin Asakura: "Then we finish the closing song tonight."',
  );

  // Switch into Stage mode.
  const toggle = page.locator(".view-toggle");
  await toggle.waitFor({ state: "visible" });
  await toggle.getByRole("button", { name: "Stage" }).click();
  await page.locator(".stage-view").waitFor({ state: "visible" });
  await page.locator(".stage-bg").waitFor({ state: "visible" });

  // Verify cast portraits rendered, widescreen theme-driven stage dialogue renders cleanly, and step through lines via Next.
  assert.ok((await page.locator(".stage-actor").count()) >= 2, "haruka-academy cast portraits should render");
  const stageBoxMetrics = await page.locator('[data-slot="stage"]').evaluate((el) => {
    const line = el.querySelector(".stage-line-text")!;
    return {
      width: Math.round(el.getBoundingClientRect().width),
      color: getComputedStyle(line).color,
      themeText: getComputedStyle(document.body).color,
    };
  });
  assert.ok(stageBoxMetrics.width > 700, `Stage should fill widescreen workspace, got ${stageBoxMetrics.width}px`);
  assert.equal(stageBoxMetrics.color, stageBoxMetrics.themeText, "stage dialogue prose should follow active theme --stage-box-text");
  const progressText = (await page.locator(".stage-progress").textContent()) ?? "";
  assert.match(progressText, /^1 \/ \d+/);

  // Verify keyboard stepping works when no overlay is open (ArrowRight 1/N -> 2/N, ArrowLeft 2/N -> 1/N).
  await page.locator(".game header.topbar").click();
  await page.keyboard.press("ArrowRight");
  assert.match((await page.locator(".stage-progress").textContent()) ?? "", /^2 \/ \d+/);
  await page.keyboard.press("ArrowLeft");
  assert.match((await page.locator(".stage-progress").textContent()) ?? "", /^1 \/ \d+/);

  // Step until a cast member is actively spotlighted.
  for (let i = 0; i < 4; i++) {
    if ((await page.locator(".stage-actor[data-speaker='active']").count()) > 0) break;
    await page.locator(".stage-controls [data-action='next']").click();
  }
  assert.equal(await page.locator(".stage-actor[data-speaker='active']").count(), 1);
  assert.ok((await page.locator(".stage-actor[data-speaker='dim']").count()) >= 1);

  // Test Auto toggle on/off.
  const autoBtn = page.locator(".stage-head [data-action='auto']");
  await autoBtn.click();
  assert.equal(await autoBtn.getAttribute("aria-pressed"), "true");
  await autoBtn.click();
  assert.equal(await autoBtn.getAttribute("aria-pressed"), "false");

  // Go back to line 1, then open History Dialog and prove Stage hotkeys are blocked while overlay is open.
  while (!(await page.locator(".stage-controls [data-action='prev']").isDisabled())) {
    await page.locator(".stage-controls [data-action='prev']").click();
  }
  const progressBeforeDialog = await page.locator(".stage-progress").textContent();
  await page.locator(".stage-head [data-action='history']").click();
  const dialog = page.locator(".stage-history");
  await dialog.waitFor({ state: "visible" });
  assert.ok((await dialog.locator(".stage-history-line, .stage-history-said").count()) >= 1);

  // Pressing ArrowRight while History Dialog is open must NOT advance Stage line index.
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator(".stage-progress").textContent(), progressBeforeDialog);

  // Escape closes the History Dialog cleanly without skipping Stage lines.
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.locator(".stage-progress").textContent(), progressBeforeDialog);

  // After closing the overlay, ArrowRight and Escape resume working cleanly.
  await page.locator(".game header.topbar").click();
  await page.keyboard.press("ArrowRight");
  assert.match((await page.locator(".stage-progress").textContent()) ?? "", /^2 \/ \d+/);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".stage-controls [data-action='next']").isDisabled(), true);
  await assertNoOverflow(page, "desktop haruka stage");

  await assertClean();
});

test("desktop: last-train Relations SVG graph accessibility & focus + lantern-barrow Focus choice shortcut", async (t) => {
  const { page, assertClean } = await openReactApp(t, { viewport: VIEWPORTS.desktop });

  // Part 1: last-train interactive Relations SVG graph.
  await createAndOpenGame(page, "last-train", "en");
  await waitForState(page, ["choice", "idle"]);

  const aside = page.locator(".game aside");
  await aside.waitFor({ state: "visible" });
  await aside.getByRole("tab", { name: "Relations" }).click();

  const graphRegion = aside.locator("section.rel-graph-card");
  await graphRegion.waitFor({ state: "visible" });
  assert.equal(await graphRegion.getAttribute("role"), "region");
  const svg = graphRegion.locator("svg.rel-graph");
  await svg.waitFor({ state: "visible" });
  assert.equal(await svg.getAttribute("role"), "group", "interactive SVG must use role=group, never role=img");
  assert.ok((await svg.locator(".rel-node").count()) >= 2, "relations graph should render nodes");
  assert.ok((await svg.locator(".rel-edge").count()) >= 1, "relations graph should render edges");
  assert.ok((await graphRegion.locator("ul li").count()) >= 1, "accessible connection list must accompany SVG");

  // Click a node to toggle focus & dim unconnected nodes/edges, then click again to clear.
  const firstNode = svg.locator(".rel-node").first();
  await firstNode.click();
  assert.equal(await firstNode.getAttribute("aria-pressed"), "true");
  assert.ok((await firstNode.getAttribute("class"))?.includes("is-focus"));
  await firstNode.click();
  assert.equal(await firstNode.getAttribute("aria-pressed"), "false");

  // Part 2: Navigate directly to lantern-barrow (verifies draft & state reset across game switch) and test `1` hotkey.
  await createAndOpenGame(page, "lantern-barrow", "en");
  const state = await waitForState(page, ["choice", "idle"]);
  assert.equal(state, "choice", "lantern-barrow starts with character setup focus choices");
  const beforeFocus = (await page.locator(".focus").textContent()) ?? "";
  assert.ok(beforeFocus.length > 0, "lantern-barrow focus card should have content");
  await page.locator(".game header.topbar").click();
  await page.keyboard.press("1");
  await page.waitForFunction((before: string) => {
    const next = document.documentElement.dataset.state ?? "";
    if (next === "idle") return true;
    const cur = document.querySelector(".focus")?.textContent ?? "";
    return next === "choice" && cur.length > 0 && cur !== before;
  }, beforeFocus);
  assert.notEqual((await page.locator(".focus").textContent()) ?? "", beforeFocus, "pressing 1 must advance the focus choice");

  await assertNoOverflow(page, "desktop last-train and lantern-barrow");
  await assertClean();
});

test("phone 390px zh-CN: mobile Side Sheet, 0px overflow, and public-mode IndexedDB eviction recovery", async (t) => {
  const { page, context, assertClean } = await openReactApp(t, {
    serverArgs: ["--public"],
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
  });

  await createAndOpenGame(page, "mistport", "zh");
  await finishSetupChoices(page);

  await assertNoOverflow(page, "phone zh-CN game");
  await assertInViewport(page, page.locator(".game header.topbar"), "phone topbar");
  await assertInViewport(page, page.locator(".game form textarea"), "phone composer");
  assert.equal(await page.evaluate(() => document.documentElement.lang.startsWith("zh")), true);

  // Mobile Back button keeps a localized accessible name and Side Panel toggle reports accurate mobile aria-expanded.
  await page.locator(".game header.topbar").getByRole("button", { name: "\u4e16\u754c" }).waitFor({ state: "visible" });
  const panelToggle = page.locator(".panel-toggle");
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "false", "closed mobile sheet must report aria-expanded=false");

  // Open mobile Side Sheet, verify tabs and native <progress>, then close it.
  await panelToggle.click();
  const sheet = page.locator("[role='dialog']");
  await sheet.waitFor({ state: "visible" });
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "true", "open mobile sheet must report aria-expanded=true");
  assert.ok((await sheet.locator("progress.covel-progress").count()) >= 1);
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "false", "re-closed mobile sheet must report aria-expanded=false");

  // Send a Chinese turn and wait for public-mode IndexedDB save persistence.
  await sendTurn(page, "\u67e5\u770b\u6808\u6865\u4e0a\u7684\u98ce\u706f");
  const originalUrl = page.url();
  await waitForIdbSave(page, 2);

  // Evict visitor cookies to simulate public-mode memory eviction, then send a follow-up turn.
  // GameSession must transparently catch the 404, restore from IndexedDB, remap the URL, and complete the turn.
  await context.clearCookies();
  await sendTurn(page, "\u6cbf\u7740\u7801\u5934\u5411\u949f\u5854\u8d70\u53bb");
  assert.notEqual(page.url(), originalUrl, "public-mode recovery should remap to restored game id");
  await assertNoOverflow(page, "phone zh-CN after eviction recovery");

  await assertClean({ allowHttp404: true });
});

async function startPublicModelReactFixture(t: TestContext) {
  const mock = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string; stream?: boolean }) : {};
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content: `Mock prose from ${parsed.model}.` }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({ id: "c0", object: "chat.completion", created: 1, model: parsed.model ?? "m", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }),
    );
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;

  let clock = 1_000_000;
  const visitors = await createPublicVisitors({
    allowedModels: [mockUrl],
    allowLoopback: true,
    idleTtlMs: 30 * 60_000,
    now: () => clock,
    random: () => 0.5,
  });
  const web = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(() => { web.closeAllConnections(); web.close(); });
  const port = (web.address() as AddressInfo).port;
  const server: DemoServer = { url: `http://127.0.0.1:${port}`, port, dir: "", gamesPath: "", modelsPath: "", packsDir: "", stop: async () => {} };
  const advanceAndSweep = (ms: number) => {
    clock += ms;
    return visitors.sweep();
  };
  return { server, mockUrl, advanceAndSweep };
}

test("public mode with visitor model: 31m idle sweep preserves rewrite draft/target, Continue restores from IDB, cookie clear warns, and re-apply clears warning", async (t) => {
  const { server, mockUrl, advanceAndSweep } = await startPublicModelReactFixture(t);
  const { page, context, assertClean } = await openReactApp(t, { server, viewport: VIEWPORTS.desktop });

  // Apply a visitor model in server memory, then play Turn 1 on Mistport.
  const applyModel = async () => {
    const status = await page.evaluate(async (url: string) => {
      const r = await fetch("/models", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url, model: "demo-live", apiKey: "visitor-secret-123" }),
      });
      return r.status;
    }, mockUrl);
    assert.equal(status, 200);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:models")));
  };

  await applyModel();
  await page.reload();
  await page.locator("main#main-content").waitFor({ state: "visible" });

  await createAndOpenGame(page, "mistport", "en");
  await finishSetupChoices(page);
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Inspect the foggy pier");
  await page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  await waitForIdbSave(page, 6);

  // Part 1: Enter edit mode on Turn 1, sweep after 31 minutes, wait for idle refresh, then press Enter.
  // First recovery must NOT submit a demo rewrite: it must restore, preserve draft & edit target, and show model_lost.
  await page.locator(".story .said-edit").last().click();
  await page.locator(".game .editing").waitFor({ state: "visible" });
  const textarea = page.locator(".game form textarea");
  await textarea.fill("Rewritten after idle sweep");
  const urlBeforeSweep = page.url();

  assert.equal(advanceAndSweep(31 * 60_000), 1);
  const lostAlert = page.locator("[data-slot='alert']", { hasText: /session model key was cleared/i });
  await lostAlert.waitFor({ state: "visible" });
  // Wait for background /start refresh triggered by idle event to finish clearing info.hasModel.
  await page.waitForTimeout(150);

  await textarea.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction((oldUrl: string) => location.href !== oldUrl && document.documentElement.dataset.state === "idle", urlBeforeSweep);

  await page.locator(".game .editing").waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Rewritten after idle sweep", "draft must survive first post-model-loss recovery");
  assert.equal(await page.locator(".story .said-text", { hasText: "Inspect the foggy pier" }).count(), 1, "original turn must not be replaced by demo");
  assert.equal(await page.locator(".story .said-text", { hasText: "Rewritten after idle sweep" }).count(), 0);
  await lostAlert.waitFor({ state: "visible" });

  // Part 2: Re-apply visitor model (even without reloading first); warning clears and rewrite submits with real model.
  await applyModel();
  await lostAlert.waitFor({ state: "hidden" });
  await textarea.focus();
  await page.keyboard.press("Enter");
  await page.locator(".story .said-text", { hasText: "Rewritten after idle sweep" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "2 / 2");
  await waitForIdbSave(page, 8);

  // Part 3: Real idle sweep keeping cookie -> clicking Continue explicitly restores from IndexedDB without idle loop.
  const urlBeforeContinue = page.url();
  assert.equal(advanceAndSweep(31 * 60_000), 1);
  await lostAlert.waitFor({ state: "visible" });
  await lostAlert.getByRole("button", { name: "Continue" }).click();
  await page.waitForFunction((oldUrl: string) => location.href !== oldUrl && document.documentElement.dataset.state === "idle", urlBeforeContinue);
  assert.equal(await page.locator(".story .said-text", { hasText: "Rewritten after idle sweep" }).count(), 1);
  await lostAlert.waitFor({ state: "visible" });
  assert.equal(await lostAlert.getByRole("button", { name: "Continue" }).count(), 0, "restored live session must not loop back to idle Continue");

  // Part 4: Re-apply model, play a turn, then clear cookies (stale info.hasModel=true) -> submit warns and preserves draft.
  await applyModel();
  await lostAlert.waitFor({ state: "hidden" });
  await sendTurn(page, "Walk down to the jetty");
  await waitForIdbSave(page, 9);

  const urlBeforeCookieClear = page.url();
  await context.clearCookies();
  await textarea.fill("After cookie clear");
  await page.locator(".game form button[type='submit']").click();
  await page.waitForFunction((oldUrl: string) => location.href !== oldUrl && document.documentElement.dataset.state === "idle", urlBeforeCookieClear);
  await lostAlert.waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "After cookie clear");
  assert.equal(await page.locator(".story .said-text", { hasText: "After cookie clear" }).count(), 0);

  // Part 5: Active visitor model + cookie clear + Adjust callDirect 404 must surface model_lost and preserve edit target.
  await applyModel();
  await lostAlert.waitFor({ state: "hidden" });
  await textarea.fill("");
  await page.locator(".story .said-edit").last().click();
  await page.locator(".game .editing").waitFor({ state: "visible" });
  await textarea.fill("Edit kept across model-lost adjust");
  const urlBeforeModelAdjust = page.url();

  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjustSheet = page.getByRole("dialog", { name: "Adjust this game" });
  await adjustSheet.waitFor({ state: "visible" });
  await context.clearCookies();
  await adjustSheet.getByRole("switch").first().click();

  await page.waitForFunction((oldUrl: string) => location.href !== oldUrl && document.documentElement.dataset.state === "idle", urlBeforeModelAdjust);
  await lostAlert.waitFor({ state: "visible" });
  await page.locator(".game .editing").waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Edit kept across model-lost adjust");

  await assertClean({ allowHttp404: true });
});

test("public mode quota failure: Download fetches live server /save with latest turn, then falls back with timestamp toast when offline", async (t) => {
  const { page, assertClean } = await openReactApp(t, { serverArgs: ["--public"], viewport: VIEWPORTS.desktop });

  await createAndOpenGame(page, "mistport", "en");
  await finishSetupChoices(page);
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Turn saved in IDB");
  await waitForIdbSave(page, 6);

  // Force subsequent IndexedDB writes to throw QuotaExceededError.
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = function () {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    };
  });

  await sendTurn(page, "Latest turn after quota");
  const quotaAlert = page.locator("[data-slot='alert']", { hasText: /Browser storage is full/i });
  await quotaAlert.waitFor({ state: "visible" });

  // Download from the quota alert must fetch live server /save containing the newest turn.
  const [liveDownload] = await Promise.all([
    page.waitForEvent("download"),
    quotaAlert.getByRole("button", { name: "Download" }).click(),
  ]);
  const livePath = await liveDownload.path();
  assert.ok(livePath, "live download should produce a file");
  const liveJson = await readFile(livePath, "utf8");
  assert.ok(liveJson.includes("Latest turn after quota"), "downloaded save must contain the latest turn from live /save");

  // When server /save is unreachable, fallback downloads the older IDB snapshot and shows a timestamp warning toast.
  await page.route("**/games/*/save", (route) => route.fulfill({ status: 503, body: "offline" }));
  const [fallbackDownload] = await Promise.all([
    page.waitForEvent("download"),
    quotaAlert.getByRole("button", { name: "Download" }).click(),
  ]);
  const fallbackPath = await fallbackDownload.path();
  assert.ok(fallbackPath, "fallback download should produce a file");
  const fallbackJson = await readFile(fallbackPath, "utf8");
  assert.ok(fallbackJson.includes("Turn saved in IDB"), "fallback save should come from IndexedDB");
  assert.equal(fallbackJson.includes("Latest turn after quota"), false);
  await page.getByText("Last backup", { exact: true }).waitFor({ state: "visible" });

  // When both live /save and IndexedDB are unavailable (e.g. first-save quota failure), show failure toast instead of no-op.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const req = indexedDB.open("covel-browser-saves", 1);
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("saves", "readwrite");
      tx.objectStore("saves").clear();
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  });
  await quotaAlert.getByRole("button", { name: "Download" }).click();
  await page.getByText(/Could not write the file/i).waitFor({ state: "visible" });

  await page.unroute("**/games/*/save");
  await assertClean({ allowHttpStatuses: [503] });
});

test("desktop: concurrent ordinary rewrite detects stale head after another client's turn, preserves draft, and shows conflict", async (t) => {
  const { page, assertClean } = await openReactApp(t, { viewport: VIEWPORTS.desktop });

  const gameId = await createAndOpenGame(page, "mistport", "en");
  await finishSetupChoices(page);
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Original harbor turn");

  await page.locator(".story .said-edit").last().click();
  await page.locator(".game .editing").waitFor({ state: "visible" });
  const textarea = page.locator(".game form textarea");
  await textarea.fill("Concurrent rewrite draft");

  // Hold the HTTP response for our goto call while a concurrent client commits another turn after goto.
  let intercepted = false;
  await page.route(`**/games/${encodeURIComponent(gameId)}/call`, async (route) => {
    const body = route.request().postDataJSON() as { name?: string };
    if (body?.name !== "kernel@1/goto" || intercepted) {
      await route.continue();
      return;
    }
    intercepted = true;
    const gotoResp = await route.fetch();
    const gotoBody = await gotoResp.text();

    // Concurrent client submits a turn right after goto succeeded on the server.
    const otherRes = await page.request.post(`${page.url().split("#")[0]}games/${encodeURIComponent(gameId)}/call`, {
      data: { name: "main@1/respond", input: { text: "Concurrent client turn" }, request: "other-client-1" },
    });
    assert.equal(otherRes.status(), 200);
    await page.locator(".story .said-text", { hasText: "Concurrent client turn" }).waitFor({ state: "visible" });

    await route.fulfill({ response: gotoResp, body: gotoBody });
  });

  await page.locator(".game form button[type='submit']").click();
  const conflictAlert = page.locator("[role='alert']", { hasText: /Something else changed it at the same time/i });
  await conflictAlert.waitFor({ state: "visible" });
  // No raw English hover title attribute on localized alert text.
  assert.equal(await conflictAlert.locator("span[title]").count(), 0);
  assert.equal(await textarea.inputValue(), "Concurrent rewrite draft", "conflict must preserve user draft");
  assert.equal(
    await page.locator(".story .said-text", { hasText: "Concurrent rewrite draft" }).count(),
    0,
    "rewrite must never append after a concurrent client's turn",
  );

  await page.unroute(`**/games/${encodeURIComponent(gameId)}/call`);
  await assertClean();
});

test("public mode save conflict: Retry cancels prior SSE, preserves diverged IDB record, and never doubles subsequent turns", async (t) => {
  const { page, assertClean } = await openReactApp(t, { serverArgs: ["--public"], viewport: VIEWPORTS.desktop });

  await createAndOpenGame(page, "mistport", "en");
  await finishSetupChoices(page);
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Base turn");
  await waitForIdbSave(page, 6);

  // Diverge IndexedDB history prefix (simulating another tab writing a conflicting timeline).
  const divergedMarker = "1999-01-01T00:00:00.000Z";
  await page.evaluate(async (marker: string) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const req = indexedDB.open("covel-browser-saves", 1);
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("saves", "readwrite");
      const store = tx.objectStore("saves");
      const getAll = store.getAll();
      getAll.onsuccess = () => {
        const rec = (getAll.result as { save: { steps: { time: string }[] } }[])[0]!;
        rec.save.steps[0]!.time = marker;
        store.put(rec);
      };
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  }, divergedMarker);

  await sendTurn(page, "Trigger save conflict");
  const conflictAlert = page.locator("[data-slot='alert']", { hasText: /Another tab saved a newer or different version/i });
  await conflictAlert.waitFor({ state: "visible" });

  // Click Retry -> must abort prior SSE stream, re-check conflict without overwriting diverged IDB record.
  await conflictAlert.getByRole("button", { name: "Try again" }).click();
  await waitForState(page, "idle");
  await conflictAlert.waitFor({ state: "visible" });

  const idbStep0Time = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const req = indexedDB.open("covel-browser-saves", 1);
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    const time = await new Promise<string>((res, rej) => {
      const q = db.transaction("saves", "readonly").objectStore("saves").getAll();
      q.onsuccess = () => res(((q.result as { save: { steps: { time: string }[] } }[])[0]!).save.steps[0]!.time);
      q.onerror = () => rej(q.error);
    });
    db.close();
    return time;
  });
  assert.equal(idbStep0Time, divergedMarker, "conflict retry must never overwrite a diverged IndexedDB save");

  // Sending a follow-up turn must appear EXACTLY ONCE (proving no stacked duplicate SSE subscriptions).
  await sendTurn(page, "Single SSE turn check");
  assert.equal(await page.locator(".story .said-text", { hasText: "Single SSE turn check" }).count(), 1);

  await assertClean();
});

test("desktop: edit target and draft survive both same-game language switch and Adjust callDirect 404 recovery", async (t) => {
  // Part A: Same-game language switch (en -> ja) while editing preserves edit target and rewrites cleanly.
  const s1 = await openReactApp(t, { viewport: VIEWPORTS.desktop });
  await createAndOpenGame(s1.page, "mistport", "en");
  await finishSetupChoices(s1.page);
  await sendTurn(s1.page, "I am Ash");
  await sendTurn(s1.page, "English harbor line");

  await s1.page.locator(".story .said-edit").last().click();
  await s1.page.locator(".game .editing").waitFor({ state: "visible" });
  const ta1 = s1.page.locator(".game form textarea");
  await ta1.fill("Rewritten after Japanese switch");

  await s1.page.locator("[data-slot='desktop-rail']").getByRole("button", { name: "Settings" }).click();
  const settingsDialog = s1.page.getByRole("dialog");
  await settingsDialog.waitFor({ state: "visible" });
  await settingsDialog.getByRole("combobox", { name: "Language" }).click();
  await s1.page.getByRole("option", { name: "\u65e5\u672c\u8a9e" }).click();
  await s1.page.waitForFunction(() => document.documentElement.lang === "ja");
  await settingsDialog.locator("button").first().focus();
  await s1.page.keyboard.press("Escape");
  await settingsDialog.waitFor({ state: "hidden" });
  await waitForState(s1.page, "idle");

  await s1.page.locator(".game .editing").waitFor({ state: "visible" });
  assert.equal(await ta1.inputValue(), "Rewritten after Japanese switch");
  await s1.page.locator(".game form button[type='submit']").click();
  await s1.page.locator(".reply-versions .version-count").waitFor({ state: "visible" });
  assert.equal(await s1.page.locator(".reply-versions .version-count").textContent(), "2 / 2");
  await s1.assertClean();

  // Part B: Public-mode Adjust Sheet callDirect 404 restore preserves active edit target & draft.
  const s2 = await openReactApp(t, { serverArgs: ["--public"], viewport: VIEWPORTS.desktop });
  await createAndOpenGame(s2.page, "mistport", "en");
  await finishSetupChoices(s2.page);
  await sendTurn(s2.page, "I am Ash");
  await sendTurn(s2.page, "Before adjust recovery");
  await waitForIdbSave(s2.page, 6);

  await s2.page.locator(".story .said-edit").last().click();
  await s2.page.locator(".game .editing").waitFor({ state: "visible" });
  const ta2 = s2.page.locator(".game form textarea");
  await ta2.fill("Edit preserved across adjust");
  const urlBeforeAdjust = s2.page.url();

  // Open Adjust Sheet, clear cookies to force 404 inside callDirect, and save a plugin setting change.
  await s2.page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjustSheet = s2.page.getByRole("dialog", { name: "Adjust this game" });
  await adjustSheet.waitFor({ state: "visible" });
  await s2.context.clearCookies();
  const firstSwitch = adjustSheet.getByRole("switch").first();
  await firstSwitch.click();

  await s2.page.waitForFunction((oldUrl: string) => location.href !== oldUrl && document.documentElement.dataset.state === "idle", urlBeforeAdjust);
  await s2.page.locator(".game .editing").waitFor({ state: "visible" });
  assert.equal(await ta2.inputValue(), "Edit preserved across adjust");
  await s2.page.locator(".game form button[type='submit']").click();
  await s2.page.locator(".reply-versions .version-count").waitFor({ state: "visible" });
  assert.equal(await s2.page.locator(".reply-versions .version-count").textContent(), "2 / 2");
  await s2.assertClean({ allowHttp404: true });
});

test("public mode model-loss race: concurrent /start during /call 404 blocks demo replay, and kernel@1/undo keeps needsModelConfirm active", async (t) => {
  const { server, mockUrl } = await startPublicModelReactFixture(t);
  const { page, context, assertClean } = await openReactApp(t, { server, viewport: VIEWPORTS.desktop });

  // Apply visitor model and play two turns so an IndexedDB snapshot exists.
  const status = await page.evaluate(async (url: string) => {
    const r = await fetch("/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "openai-compatible", url, model: "demo-live", apiKey: "visitor-secret-race" }),
    });
    return r.status;
  }, mockUrl);
  assert.equal(status, 200);
  await page.reload();
  await page.locator("main#main-content").waitFor({ state: "visible" });

  await createAndOpenGame(page, "mistport", "en");
  await finishSetupChoices(page);
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Inspect the harbor lanterns");
  await page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  await waitForIdbSave(page, 6);

  // Evict cookies, then hold the first /call 404 while opening Adjust triggers a concurrent /start that clears hasModel.
  await context.clearCookies();
  const textarea = page.locator(".game form textarea");
  await textarea.fill("Draft during concurrent start");
  const urlBeforeRace = page.url();

  let callCount = 0;
  let held404 = false;
  let release404!: () => void;
  const gate404 = new Promise<void>((r) => { release404 = r; });
  let on404Held!: () => void;
  const waited404 = new Promise<void>((r) => { on404Held = r; });

  await page.route("**/games/*/call", async (route) => {
    callCount++;
    if (!held404) {
      held404 = true;
      const resp = await route.fetch();
      assert.equal(resp.status(), 404, "evicted /call must return 404");
      const body = await resp.text();
      on404Held();
      await gate404;
      await route.fulfill({ response: resp, body });
      return;
    }
    await route.continue();
  });

  const submitPromise = page.locator(".game form button[type='submit']").click();
  await waited404;

  // Trigger a concurrent /start refresh via the left-rail Plugins button while /call 404 is still in flight; this clears info.hasModel and sessionStorage flag.
  const startRefresh = page.waitForResponse((res) => res.url().includes("/start") && res.status() === 200);
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjustSheet = page.getByRole("dialog", { name: "Adjust this game" });
  await adjustSheet.waitFor({ state: "visible" });
  await startRefresh;
  await page.keyboard.press("Escape");
  await adjustSheet.waitFor({ state: "detached" });
  await page.waitForTimeout(80);

  // Release the 404 response; pre-request hadModel must still catch model loss and block any demo replay.
  release404();
  await submitPromise;
  await page.waitForFunction(
    (oldUrl: string) => location.href !== oldUrl && document.documentElement.dataset.state === "idle",
    urlBeforeRace,
  );
  await page.unroute("**/games/*/call");

  const lostAlert = page.locator("[data-slot='alert']", { hasText: /session model key was cleared/i });
  await lostAlert.waitFor({ state: "visible" });
  assert.equal(callCount, 1, "must NOT fire a second demo /call after concurrent /start race");
  assert.equal(await textarea.inputValue(), "Draft during concurrent start", "draft must be preserved");
  assert.equal(await page.locator(".story .said-text", { hasText: "Draft during concurrent start" }).count(), 0);

  // Part 2: Pure history navigation (kernel@1/undo) must keep needsModelConfirm & warning active.
  const proseBeforeUndo = await page.locator(".story .prose").count();
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.waitForFunction(
    (expected: number) =>
      document.documentElement.dataset.state === "idle" &&
      document.querySelectorAll(".story .prose").length < expected,
    proseBeforeUndo,
  );
  await lostAlert.waitFor({ state: "visible" });
  await waitForIdbSave(page, 4);

  // Evict cookies again while info.hasModel and sessionStorage flag are already false: needsModelConfirm alone must still block demo replay!
  const urlAfterUndo = page.url();
  await context.clearCookies();
  await textarea.fill("Draft after undo eviction");
  await page.locator(".game form button[type='submit']").click();
  await page.waitForFunction(
    (oldUrl: string) => location.href !== oldUrl && document.documentElement.dataset.state === "idle",
    urlAfterUndo,
  );
  await lostAlert.waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Draft after undo eviction", "draft must stay protected after undo");
  assert.equal(await page.locator(".story .said-text", { hasText: "Draft after undo eviction" }).count(), 0);

  await assertClean({ allowHttp404: true });
});

test("desktop: onEdit preserves immediate user selection, More->Delete->Cancel never drops focus to BODY, and offline Game chunk auto-retries on route return", async (t) => {
  const { page, errors, httpErrors } = await openReactApp(t, { viewport: VIEWPORTS.desktop });

  // Part 1: Offline Game lazy-chunk failure -> Home -> regain network -> return to game auto-retries without clicking Reload view.
  const gameId = await page.evaluate(async () => {
    const res = await fetch("/games", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ world: "mistport", language: "en", extensions: [] }),
    });
    if (!res.ok) throw new Error(`POST /games failed: ${res.status}`);
    return ((await res.json()) as { id: string }).id;
  });

  await page.route("**/ui/game-*.js", (route) => route.abort("failed"));
  await page.evaluate((id: string) => {
    location.hash = `#/${encodeURIComponent(id)}`;
  }, gameId);
  await page.locator('[role="alert"]').getByRole("button", { name: "Reload view" }).waitFor({ state: "visible" });

  // Restore network, return Home, then navigate back to the same game without clicking Reload view.
  await page.unroute("**/ui/game-*.js");
  await page.evaluate(() => {
    location.hash = "#";
  });
  await page.locator('[data-slot="home-view"][data-ui="react"]').waitFor({ state: "visible" });
  await page.evaluate((id: string) => {
    location.hash = `#/${encodeURIComponent(id)}`;
  }, gameId);
  await page.locator(".game").waitFor({ state: "visible" });
  await finishSetupChoices(page);

  // Clear intentional offline chunk console errors before asserting clean gameplay afterwards.
  errors.length = 0;
  httpErrors.length = 0;

  // Part 2: Entering edit mode focuses & places caret synchronously in useLayoutEffect so immediate selection [0, 5] is never clobbered.
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Inspect the foggy pier");

  const selectionResult = await page.evaluate(async () => {
    const gameEl = document.querySelector(".game")!;
    const initialPromise = new Promise<{ focused: boolean; start: number; end: number; len: number }>((resolve) => {
      const obs = new MutationObserver(() => {
        if (!gameEl.querySelector(".editing")) return;
        obs.disconnect();
        const ta = document.querySelector<HTMLTextAreaElement>(".game form textarea")!;
        const initial = {
          focused: document.activeElement === ta,
          start: ta.selectionStart,
          end: ta.selectionEnd,
          len: ta.value.length,
        };
        // Immediately select [0, 5] in the commit microtask (strictly before any requestAnimationFrame).
        ta.setSelectionRange(0, 5);
        resolve(initial);
      });
      obs.observe(gameEl, { childList: true, subtree: true });
    });
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".story .said-edit")];
    buttons.at(-1)!.click();
    const initial = await initialPromise;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const ta = document.querySelector<HTMLTextAreaElement>(".game form textarea")!;
    return {
      initial,
      after: { start: ta.selectionStart, end: ta.selectionEnd },
    };
  });
  assert.equal(selectionResult.initial.focused, true, "entering edit mode should focus composer synchronously");
  assert.equal(selectionResult.initial.start, selectionResult.initial.len);
  assert.equal(selectionResult.initial.end, selectionResult.initial.len);
  assert.deepEqual(selectionResult.after, { start: 0, end: 5 }, "immediate user selection must survive subsequent animation frames");

  // Part 3: More -> Delete -> Cancel restores focus off BODY even though the DropdownMenuItem unmounted.
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Cancel" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  const activeTagAfterCancel = await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const active = document.activeElement as HTMLElement | null;
    return { tag: active?.tagName ?? "", id: active?.id ?? "" };
  });
  assert.notEqual(activeTagAfterCancel.tag, "BODY", `Cancel from More->Delete must not drop focus to BODY, got ${JSON.stringify(activeTagAfterCancel)}`);

  const csp = await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []);
  assert.deepEqual(csp, [], `unexpected CSP violations:\n${csp.join("\n")}`);
  assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join("\n")}`);
  assert.deepEqual(httpErrors, [], `unexpected HTTP errors:\n${httpErrors.join("\n")}`);
});

test("public mode cleared IndexedDB: surfaces save warning + live download on next turn and stops idle Continue loop", async (t) => {
  const { server, advanceAndSweep } = await startPublicModelReactFixture(t);
  const { page, assertClean } = await openReactApp(t, { server, viewport: VIEWPORTS.desktop });

  await createAndOpenGame(page, "mistport", "en");
  await finishSetupChoices(page);
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Saved before IDB wipe");
  await waitForIdbSave(page, 6);

  // Clear origin IndexedDB while keeping cookies and the live page open.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const req = indexedDB.open("covel-browser-saves", 1);
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("saves", "readwrite");
      tx.objectStore("saves").clear();
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  });

  // Playing another turn must surface the browser-storage warning (never report saved) and offer live /save download.
  await sendTurn(page, "Turn after IDB wipe");
  const saveAlert = page.locator("[data-slot='alert']", { hasText: /Browser storage is unavailable here/i });
  await saveAlert.waitFor({ state: "visible" });

  const idbCount = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const req = indexedDB.open("covel-browser-saves", 1);
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    const rows = await new Promise<unknown[]>((res, rej) => {
      const q = db.transaction("saves", "readonly").objectStore("saves").getAll();
      q.onsuccess = () => res(q.result as unknown[]);
      q.onerror = () => rej(q.error);
    });
    db.close();
    return rows.length;
  });
  assert.equal(idbCount, 0, "cleared IndexedDB must stay empty rather than resurrecting");

  const [liveDl] = await Promise.all([
    page.waitForEvent("download"),
    saveAlert.getByRole("button", { name: "Download" }).click(),
  ]);
  const liveJson = await readFile((await liveDl.path())!, "utf8");
  assert.ok(liveJson.includes("Turn after IDB wipe"), "live /save download must include the latest post-wipe turn");

  // Idle sweep after 31 minutes -> clicking Continue must stop looping idle and display an unrecoverable error.
  assert.equal(advanceAndSweep(31 * 60_000), 1);
  const idleAlert = page.locator("[data-slot='alert']", { hasText: /Session paused after inactivity/i });
  await idleAlert.waitFor({ state: "visible" });
  await idleAlert.getByRole("button", { name: "Continue" }).click();

  const fatalAlert = page.locator("[data-slot='alert'][role='alert']", { hasText: /Not found/i });
  await fatalAlert.waitFor({ state: "visible" });
  assert.equal(await idleAlert.count(), 0, "Continue without local copy must stop looping idle");
  assert.equal(await fatalAlert.getByRole("button", { name: "Continue" }).count(), 0);

  await assertClean();
});

test("public mode completed /start before rewrite: active session latches modelLost, blocks demo rewrite, and preserves explicit Clear key exemption", async (t) => {
  const { server, mockUrl } = await startPublicModelReactFixture(t);
  const { page, context, assertClean } = await openReactApp(t, { server, viewport: VIEWPORTS.desktop });

  const applyModel = async () => {
    const status = await page.evaluate(async (url: string) => {
      const r = await fetch("/models", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openai-compatible", url, model: "demo-live", apiKey: "visitor-secret-early" }),
      });
      return r.status;
    }, mockUrl);
    assert.equal(status, 200);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:models")));
  };

  await applyModel();
  await page.reload();
  await page.locator("main#main-content").waitFor({ state: "visible" });

  await createAndOpenGame(page, "mistport", "en");
  await finishSetupChoices(page);
  await sendTurn(page, "I am Ash");
  await sendTurn(page, "Original pier turn");
  await page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  await waitForIdbSave(page, 6);

  // Exact Codex repro: clear cookies, open Plugins, wait for /start (hasModel=false) to finish, close drawer, THEN rewrite!
  await context.clearCookies();
  const startDone = page.waitForResponse((res) => res.url().includes("/start") && res.status() === 200);
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjustSheet = page.getByRole("dialog", { name: "Adjust this game" });
  await adjustSheet.waitFor({ state: "visible" });
  await startDone;
  await page.keyboard.press("Escape");
  await adjustSheet.waitFor({ state: "detached" });

  const lostAlert = page.locator("[data-slot='alert']", { hasText: /session model key was cleared/i });
  await lostAlert.waitFor({ state: "visible" });

  const urlBeforeRewrite = page.url();
  await page.locator(".story .said-edit").last().click();
  await page.locator(".game .editing").waitFor({ state: "visible" });
  const textarea = page.locator(".game form textarea");
  await textarea.fill("Replacement after completed start");
  await page.locator(".game form button[type='submit']").click();

  await page.waitForFunction(
    (oldUrl: string) => location.href !== oldUrl && document.documentElement.dataset.state === "idle",
    urlBeforeRewrite,
  );
  await lostAlert.waitFor({ state: "visible" });
  await page.locator(".game .editing").waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Replacement after completed start", "rewrite draft must be preserved");
  assert.equal(await page.locator(".story .said-text", { hasText: "Original pier turn" }).count(), 1);
  assert.equal(await page.locator(".story .said-text", { hasText: "Replacement after completed start" }).count(), 0);
  assert.equal(await page.locator(".story", { hasText: "(demo)" }).count(), 0, "must never silently rewrite with demo");

  // Explicit Clear key exemption: re-apply model -> cancel edit -> explicitly clear key in Settings -> demo turn proceeds cleanly with 0 warning.
  await applyModel();
  await lostAlert.waitFor({ state: "hidden" });
  await page.locator(".game .editing").getByRole("button", { name: "Cancel" }).click();
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Settings" }).click();
  const settingsDlg = page.getByRole("dialog", { name: "Settings" });
  await settingsDlg.waitFor({ state: "visible" });
  await settingsDlg.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).click();
  await settingsDlg.getByRole("button", { name: "Clear key" }).click();
  await settingsDlg.getByRole("button", { name: "Clear key" }).waitFor({ state: "detached" });
  await settingsDlg.getByRole("button", { name: "Close" }).click();
  await settingsDlg.waitFor({ state: "detached" });

  assert.equal(await lostAlert.count(), 0, "explicit Clear key must not trigger model-lost warning");
  await sendTurn(page, "Explicit demo turn");
  assert.equal(await lostAlert.count(), 0);

  await assertClean({ allowHttp404: true });
});

test("desktop: 5 structural themes, declarative settings, resizable Side Panel, non-overlapping cards, Relations dialog, and Safe Mode", async (t) => {
  const { page, assertClean } = await openReactApp(t, { viewport: VIEWPORTS.desktop, locale: "zh-CN" });

  // 1. Lantern Chronicle Home exposes radial-gradient --page-bg, double-rule hero border, and declarative settings.
  await page.evaluate(() => {
    localStorage.setItem("theme", "lantern-chronicle");
    localStorage.setItem("mode", "dark");
  });
  await page.reload();
  await page.locator('[data-slot="home-hero"]').waitFor({ state: "visible" });
  const lanternMetrics = await page.evaluate(() => ({
    bg: getComputedStyle(document.querySelector('[data-slot="shell"]')!).backgroundImage,
    heroBorder: getComputedStyle(document.querySelector('[data-slot="home-hero"]')!).borderTopStyle,
    glow: document.documentElement.style.getPropertyValue("--theme-glow"),
    rulesAttr: document.documentElement.getAttribute("data-theme-rules"),
  }));
  assert.ok(lanternMetrics.bg.includes("radial-gradient"), `Lantern Chronicle canvas must render radial-gradient --page-bg, got ${lanternMetrics.bg}`);
  assert.equal(lanternMetrics.heroBorder, "double", "Lantern Chronicle hero must render double chronicle border");
  assert.equal(lanternMetrics.glow, "18%");
  assert.equal(lanternMetrics.rulesAttr, "true");

  // 2. Midnight Dossier Home renders drafting grid backdrop and sharp angular radius tokens.
  await page.evaluate(() => {
    localStorage.setItem("theme", "midnight-dossier");
    localStorage.setItem("mode", "dark");
  });
  await page.reload();
  await page.locator('[data-slot="home-hero"]').waitFor({ state: "visible" });
  const dossierMetrics = await page.evaluate(() => ({
    bg: getComputedStyle(document.querySelector('[data-slot="shell"]')!).backgroundImage,
    gridAttr: document.documentElement.getAttribute("data-theme-grid"),
    cornersAttr: document.documentElement.getAttribute("data-theme-corners"),
    worldCardWidth: Math.round(document.querySelector('[data-slot="world-card"]')!.getBoundingClientRect().width),
  }));
  assert.ok(dossierMetrics.bg.includes("linear-gradient"), `Midnight Dossier must render drafting grid, got ${dossierMetrics.bg}`);
  assert.equal(dossierMetrics.gridAttr, "true");
  assert.equal(dossierMetrics.cornersAttr, "sharp");
  assert.ok(dossierMetrics.worldCardWidth > 140, `Home world cards must not collapse, got ${dossierMetrics.worldCardWidth}px`);

  // 3. Open haruka-academy zh in follow (Breeze Stage) theme: check glass wing, world themeSettings, non-overlapping cards, drag-resize, and Relations modal!
  await page.evaluate(() => {
    localStorage.setItem("theme", "follow");
    localStorage.removeItem("panelWidth");
  });
  await page.reload();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await createAndOpenGame(page, "haruka-academy", "zh");
  await waitForState(page, "idle");
  await sendTurn(page, "\u6625\u98ce\u5439\u8fc7\u7a97\u53f0\u3002");

  assert.equal(await page.locator('header button[aria-label="\u8c03\u6574\u672c\u5c40"]').isVisible(), false, "desktop header must hide duplicate Adjust button");

  const stageMetrics = await page.evaluate(() => {
    const backdrop = document.querySelector('[data-slot="backdrop"]')!;
    const reading = document.querySelector('[data-slot="reading-column"]')!;
    const aside = document.querySelector('[data-slot="side-panel"]')!;
    return {
      theme: document.documentElement.dataset.theme,
      blurVar: document.documentElement.style.getPropertyValue("--theme-blur"),
      backdropDisplay: getComputedStyle(backdrop).display,
      readingBlur: getComputedStyle(reading).backdropFilter,
      asideWidth: Math.round(aside.getBoundingClientRect().width),
    };
  });
  assert.equal(stageMetrics.theme, "breeze-stage");
  assert.equal(stageMetrics.blurVar, "18px");
  assert.notEqual(stageMetrics.backdropDisplay, "none", "Breeze Stage game must keep world backdrop visible");
  assert.ok(stageMetrics.readingBlur.includes("blur"), `Breeze Stage .reading must render glass backdrop-filter, got ${stageMetrics.readingBlur}`);
  assert.equal(stageMetrics.asideWidth, 280, "Breeze Stage default side panel width must honor --panel-width (17.5rem = 280px)");

  // Check Status -> World Rules stacked rows: 0px horizontal scroll & zero vertical label/value overlap!
  const aside = page.locator('[data-slot="side-panel"]');
  await aside.getByRole("tab", { name: "\u72b6\u6001" }).click();
  const rulesCheck = await aside.evaluate((el) => {
    const body = el.querySelector(".side-body")!;
    const stacked = [...el.querySelectorAll('[data-row-layout="stacked"]')];
    const overlapped = stacked.filter((row) => {
      const spans = row.querySelectorAll("span");
      if (spans.length < 2) return false;
      const r1 = spans[0]!.getBoundingClientRect();
      const r2 = spans[1]!.getBoundingClientRect();
      return r1.bottom > r2.top + 1;
    }).length;
    return { scrollW: body.scrollWidth, clientW: body.clientWidth, stackedCount: stacked.length, overlapped };
  });
  assert.ok(rulesCheck.stackedCount >= 1, "long World Rules rows must stack vertically");
  assert.equal(rulesCheck.overlapped, 0, "stacked card rows must never overlap label and description");
  assert.ok(rulesCheck.scrollW <= rulesCheck.clientW + 1, `Status panel must have 0 horizontal scroll (${rulesCheck.scrollW} <= ${rulesCheck.clientW})`);

  // Check Relations tab: 0px horizontal scroll + Relations Graph expand Dialog!
  await aside.getByRole("tab", { name: "\u5173\u7cfb" }).click();
  await aside.locator("svg.rel-graph").waitFor({ state: "visible" });
  const relScroll = await aside.evaluate((el) => {
    const body = el.querySelector(".side-body")!;
    return { scrollW: body.scrollWidth, clientW: body.clientWidth };
  });
  assert.ok(relScroll.scrollW <= relScroll.clientW + 1, `Relations panel must have 0 horizontal scroll (${relScroll.scrollW} <= ${relScroll.clientW})`);

  await aside.locator('[data-slot="relations-expand"]').click();
  const relDlg = page.locator('[data-slot="relations-dialog"]');
  await relDlg.waitFor({ state: "visible" });
  assert.ok((await relDlg.locator(".rel-node").count()) >= 6);
  await page.keyboard.press("Escape");
  await relDlg.waitFor({ state: "detached" });

  // Drag-resize Side Panel wider, verify localStorage persistence, keyboard resize, and double-click reset!
  const handle = aside.locator('[data-slot="side-resize-handle"]');
  const hb = (await handle.boundingBox())!;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x - 140, hb.y + hb.height / 2, { steps: 6 });
  await page.mouse.up();
  const resizedWidth = Math.round((await aside.boundingBox())!.width);
  assert.ok(resizedWidth >= 380, `dragged side panel should widen >= 380px, got ${resizedWidth}px`);
  assert.equal(Number(await page.evaluate(() => localStorage.getItem("panelWidth"))), resizedWidth);

  await handle.focus();
  await page.keyboard.press("ArrowRight");
  const narrowedWidth = Math.round((await aside.boundingBox())!.width);
  assert.equal(narrowedWidth, resizedWidth - 16);

  await handle.dblclick();
  assert.equal(await page.evaluate(() => localStorage.getItem("panelWidth")), null);
  assert.equal(Math.round((await aside.boundingBox())!.width), 280, "double-clicking handle resets to theme --panel-width");

  // 4. Switch to Ink & Mist theme in Game (Light mode): backdrop hidden, indented prose, full-width .said, and light-paper Stage view!
  await page.evaluate(() => {
    localStorage.setItem("theme", "ink-mist");
    localStorage.setItem("mode", "light");
  });
  await page.reload();
  await waitForState(page, "idle");
  const inkGameMetrics = await page.evaluate(() => {
    const backdrop = document.querySelector('[data-slot="backdrop"]');
    const p = document.querySelector(".prose p");
    const said = document.querySelector(".said");
    const asideEl = document.querySelector('[data-slot="side-panel"]');
    return {
      backdropDisplay: backdrop ? getComputedStyle(backdrop).display : "none",
      textIndent: p ? parseFloat(getComputedStyle(p).textIndent) : 0,
      saidWidth: said ? Math.round(said.getBoundingClientRect().width) : 0,
      asideWidth: asideEl ? Math.round(asideEl.getBoundingClientRect().width) : 0,
    };
  });
  assert.equal(inkGameMetrics.backdropDisplay, "none", "Ink & Mist Game must hide backdrop");
  assert.ok(inkGameMetrics.textIndent >= 20, `Ink & Mist prose paragraphs must indent 2em, got ${inkGameMetrics.textIndent}px`);
  assert.ok(inkGameMetrics.saidWidth > 500, `Ink & Mist .said note must span reading width, got ${inkGameMetrics.saidWidth}px`);
  assert.equal(inkGameMetrics.asideWidth, 280, "Ink & Mist side panel width must honor 17.5rem (280px)");

  // Stage view under Ink & Mist light theme uses sharp 0px dialogue plate & dark ink (not hardcoded white-on-black).
  await page.locator(".view-toggle button").nth(1).click();
  await page.locator('[data-slot="stage-dialogue"]').waitFor({ state: "visible" });
  const inkStage = await page.locator('[data-slot="stage-dialogue"]').evaluate((el) => ({
    radius: getComputedStyle(el).borderRadius,
    color: getComputedStyle(el.querySelector(".stage-line-text")!).color,
  }));
  assert.equal(inkStage.radius, "0px", "Ink & Mist Stage dialogue box must use 0px literary corners");
  assert.equal(inkStage.color, "rgb(27, 33, 38)", "Ink & Mist light Stage dialogue text must use dark rice-paper ink");

  // 5. Switch to Studio (default) theme in Game: backdrop hidden, side panel widens to 21.5rem (344px), declarative attrs set cleanly.
  await page.evaluate(() => {
    localStorage.setItem("theme", "default");
    localStorage.setItem("mode", "dark");
  });
  await page.reload();
  await waitForState(page, "idle");
  const defaultMetrics = await page.evaluate(() => ({
    backdropDisplay: getComputedStyle(document.querySelector('[data-slot="backdrop"]')!).display,
    asideWidth: Math.round(document.querySelector('[data-slot="side-panel"]')!.getBoundingClientRect().width),
    accentAttr: document.documentElement.getAttribute("data-theme-accent"),
    staleIndentAttr: document.documentElement.getAttribute("data-theme-indent"),
  }));
  assert.equal(defaultMetrics.backdropDisplay, "none", "Studio Game must hide backdrop");
  assert.equal(defaultMetrics.asideWidth, 344, "Studio side panel width must honor 21.5rem (344px)");
  assert.equal(defaultMetrics.accentAttr, "violet");
  assert.equal(defaultMetrics.staleIndentAttr, null, "switching themes must clear stale data-theme-* attributes");

  // 6. ?safe=1 Safe Mode physically unloads theme stylesheets and clears declarative theme attrs.
  const safeUrl = new URL(page.url());
  safeUrl.searchParams.set("safe", "1");
  await page.goto(safeUrl.toString());
  await page.waitForFunction(() => document.documentElement.dataset.safeMode === "1");
  const safeState = await page.evaluate(() => ({
    themeLinks: document.head.querySelectorAll("link[data-theme]").length,
    themeAttr: document.documentElement.dataset.theme ?? null,
    accentAttr: document.documentElement.getAttribute("data-theme-accent"),
  }));
  assert.deepEqual(safeState, { themeLinks: 0, themeAttr: null, accentAttr: null });

  await assertClean();
});
