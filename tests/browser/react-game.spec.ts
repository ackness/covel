import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright";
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
  assertClean: (options?: { allowHttp404?: boolean }) => Promise<void>;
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
  const server = options.server ?? (await startServer(t, { args: ["--ui", "react", ...(options.serverArgs ?? [])] }));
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
      const csp = await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []);
      assert.deepEqual(csp, [], `unexpected CSP violations:\n${csp.join("\n")}`);
      const unexpectedErrors = opts.allowHttp404
        ? errors.filter((entry) => !entry.includes("status of 404 (Not Found)"))
        : errors;
      assert.deepEqual(unexpectedErrors, [], `unexpected browser errors:\n${unexpectedErrors.join("\n")}`);
      const unexpectedHttp = opts.allowHttp404
        ? httpErrors.filter((entry) => !entry.startsWith("HTTP 404 "))
        : httpErrors;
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

  await createAndOpenGame(page, "mistport", "en");
  // Mistport has no scene plugin, so the Read/Stage toggle must remain absent.
  await finishSetupChoices(page, true);
  assert.equal(await page.locator(".view-toggle").count(), 0, "scene-less world hides Read/Stage toggle");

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

  // Verify cast portraits rendered, light-mode stage text stays crisp white, and step through lines via Next.
  assert.ok((await page.locator(".stage-actor").count()) >= 2, "haruka-academy cast portraits should render");
  const stageColor = await page.locator(".stage-line-text").evaluate((el) => getComputedStyle(el).color);
  assert.equal(stageColor, "rgb(255, 255, 255)", "stage reader prose must remain white in light mode");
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

  // Open mobile Side Sheet, verify tabs and native <progress>, then close it.
  await page.locator(".panel-toggle").click();
  const sheet = page.locator("[role='dialog']");
  await sheet.waitFor({ state: "visible" });
  assert.ok((await sheet.locator("progress.covel-progress").count()) >= 1);
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });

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
