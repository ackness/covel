import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  startServer,
  waitForState,
  type Viewport,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function openReact(t: TestContext, options: { viewport?: Viewport; locale?: string; args?: string[] } = {}) {
  const server = await startServer(t, { args: options.args });
  const context = await browser.newContext({
    viewport: options.viewport ?? VIEWPORTS.desktop,
    locale: options.locale ?? "en-US",
  });
  t.after(() => context.close());

  const page = await context.newPage();
  const errors: string[] = [];
  await page.addInitScript(() => {
    const win = window as unknown as { __csp: string[] };
    win.__csp = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      win.__csp.push(`${event.violatedDirective}: ${event.blockedURI || event.sample || "inline"}`);
    });
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`);
  });

  await page.goto(server.url);
  await page.locator("main#main-content").waitFor({ state: "visible" });

  return {
    page,
    context,
    server,
    assertClean: async () => {
      const csp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
      assert.deepEqual(csp, [], `unexpected CSP violations:\n${csp.join("\n")}`);
      assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join("\n")}`);
    },
  };
}

async function createAndOpen(page: Page, world: string, language = "en"): Promise<string> {
  const id = await page.evaluate(
    async ({ w, l }: { w: string; l: string }) => {
      const res = await fetch("/games", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ world: w, language: l, extensions: [] }),
      });
      if (!res.ok) throw new Error(`POST /games failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    },
    { w: world, l: language },
  );
  await page.evaluate((gameId: string) => {
    location.hash = `#/${encodeURIComponent(gameId)}`;
  }, id);
  await page.locator(".game").waitFor({ state: "visible" });
  return id;
}

async function sendTurn(page: Page, text: string): Promise<void> {
  const before = await page.locator(".story .prose").count();
  await page.locator(".game form[data-slot='composer'] textarea").fill(text);
  await page.locator(".game form[data-slot='composer'] button[type='submit']").click();
  await page.waitForFunction(
    ({ p, txt }: { p: number; txt: string }) => {
      if (document.documentElement.dataset.state !== "idle") return false;
      if (document.querySelectorAll(".story .prose").length <= p) return false;
      const said = [...document.querySelectorAll(".story .said-text")].map((n) => n.textContent ?? "");
      return said.at(-1) === txt;
    },
    { p: before, txt: text },
  );
}

test("lantern-barrow: 27-pt FormBlock allocator (KeyCap, modifiers, next-cost, Reset, Auto-fill, single-submit) & 240px inline forms + unread dot", async (t) => {
  const { page, assertClean } = await openReact(t, { viewport: VIEWPORTS.desktop });
  await page.evaluate(() => localStorage.setItem("panelWidth", "240"));

  await createAndOpen(page, "lantern-barrow", "en");
  await waitForState(page, "choice");

  // Desktop focus choices display subtle 1-9 KeyCap hints.
  assert.ok((await page.locator("[data-slot='focus-area'] [data-slot='keycap']").count()) >= 1);

  // Advance through Lantern Barrow's question choices until the 27-point allocator form appears.
  for (let i = 0; i < 6; i++) {
    if ((await page.locator("[data-slot='point-buy']").count()) > 0) break;
    const beforeFocus = (await page.locator(".focus").textContent()) ?? "";
    await page.locator(".focus .choices button").first().click();
    await page.waitForFunction((prev: string) => {
      const st = document.documentElement.dataset.state ?? "";
      if (st === "idle") return true;
      return st === "choice" && (document.querySelector(".focus")?.textContent ?? "") !== prev;
    }, beforeFocus);
  }

  const allocator = page.locator("[data-slot='point-buy']");
  await allocator.waitFor({ state: "visible" });
  const badge = allocator.locator("[data-slot='budget-badge']");
  const submitBtn = allocator.locator("[data-slot='form-submit']");
  assert.match((await badge.textContent()) ?? "", /27 remaining/);
  assert.equal(await submitBtn.isDisabled(), true, "exact budget form disables submit until remaining === 0");

  // Step the first attribute from 8 -> 14 and check modifier & non-linear Next cost (1 -> 2 at score 13).
  const firstRow = allocator.locator("[data-slot='point-buy-row']").first();
  const plusBtn = firstRow.locator("[data-slot='number-stepper'] button").last();
  assert.equal(await firstRow.locator("[data-slot='score-modifier']").textContent(), "-1");
  for (let step = 0; step < 5; step++) await plusBtn.click(); // 8 -> 13 (costs 5 pts)
  assert.equal(await firstRow.locator("[data-slot='score-modifier']").textContent(), "+1");
  assert.match((await firstRow.textContent()) ?? "", /Next: 2/);
  assert.match((await badge.textContent()) ?? "", /22 remaining/);

  // Reset restores all attributes back to base (27 remaining).
  await allocator.locator("[data-slot='form-reset']").click();
  assert.match((await badge.textContent()) ?? "", /27 remaining/);
  assert.equal(await firstRow.locator("[data-slot='score-modifier']").textContent(), "-1");

  // Auto-fill solves exact 27-point budget locally (0 server calls), enabling submit; submit once completes setup.
  let allocateCalls = 0;
  page.on("request", (req) => {
    if (req.url().includes("/call") && (req.postData() ?? "").includes("character@1/allocate")) allocateCalls += 1;
  });
  await allocator.locator("[data-slot='form-auto-fill']").click();
  assert.match((await badge.textContent()) ?? "", /0 remaining/);
  assert.equal(await submitBtn.isDisabled(), false);
  await submitBtn.click();
  await waitForState(page, "idle");
  assert.equal(allocateCalls, 1, "point-buy form must submit exactly once");

  // Complete character description handoff, then mention multiple lore entries so Codex (official.lore) unlocks with >=2 entries at 240px width.
  await sendTurn(page, "I am Rowan.");
  await sendTurn(page, "I ask Brannoc Hale and Sister Wren about Sunken Old Greyreed and The Bronze Doors.");
  await assertNoOverflow(page, "lantern-barrow 240px sidebar");

  const aside = page.locator("[data-slot='side-panel']");
  await aside.waitFor({ state: "visible" });
  const asideBox = await aside.boundingBox();
  assert.ok(asideBox && asideBox.width <= 245, `expected narrow 240px sidebar, got ${asideBox?.width}`);

  // Test inline lore SearchField form, hotkey isolation (typing "1" inside form does not fire shortcuts), & Clear button at 240px width.
  await aside.getByRole("tab", { name: "Codex" }).click();
  const loreForm = aside.locator("[data-slot='form-block'][data-plugin='official.lore']");
  await loreForm.waitFor({ state: "visible" });
  const searchInput = loreForm.locator("[data-slot='search-field'] input");
  await searchInput.click();
  await page.keyboard.type("Greyreed 1");
  assert.equal(await searchInput.inputValue(), "Greyreed 1", "typing digits inside form input must not trigger choice hotkeys");
  await searchInput.fill("Greyreed");
  await loreForm.locator("[data-slot='form-submit']").click();
  await waitForState(page, "idle");
  await assertNoOverflow(page, "lantern-barrow 240px lore filter");
  await loreForm.locator("[data-slot='form-clear']").click();
  await waitForState(page, "idle");

  // Test sheet value inline form dirty check & checks inline form at 240px width.
  await aside.getByRole("tab", { name: "State" }).click();
  const sheetForm = aside.locator("[data-slot='form-block'][data-plugin='official.sheet']").first();
  if ((await sheetForm.count()) > 0) {
    assert.equal(await sheetForm.locator("[data-slot='form-submit']").isDisabled(), true, "unchanged sheet form disables Apply");
    await sheetForm.locator("[data-slot='number-stepper'] button").last().click();
    assert.equal(await sheetForm.locator("[data-slot='form-submit']").isDisabled(), false);
  }
  await aside.getByRole("tab", { name: "Checks" }).click();
  await aside.locator("[data-slot='form-block'][data-plugin='official.checks']").first().waitFor({ state: "visible" });
  await assertNoOverflow(page, "lantern-barrow 240px checks forms");

  // Regression #5: typing a draft in Custom check Action survives SSE prepending the first Check log card.
  const actionInput = aside.locator("[data-slot='form-block'][data-plugin='official.checks'] [data-field='what'] input");
  await actionInput.fill("Force the bronze lock");
  await aside.getByRole("button", { name: "Roll 1d20" }).click();
  await waitForState(page, "idle");
  await aside.getByRole("heading", { name: "Check log (1)" }).waitFor({ state: "visible" });
  assert.equal(
    await actionInput.inputValue(),
    "Force the bronze lock",
    "SSE prepending a card must not shift FormBlock keys and wipe an in-progress draft",
  );

  // Clear any unread indicators accumulated from earlier setup/lore turns, then verify fresh background tab updates trigger tab-unread dots.
  while ((await aside.locator("[data-slot='tab-unread']").count()) > 0) {
    await aside.locator("[data-slot='tab-unread']").first().locator("xpath=ancestor::button[1]").click();
  }
  await aside.getByRole("tab", { name: "World" }).click();
  assert.equal(await aside.locator("[data-slot='tab-unread']").count(), 0);
  await sendTurn(page, "Ask Mirelle Voss about Lampkeeper Ysolde and head toward the Hall of Lamps.");
  const unreadDot = aside.locator("[data-slot='tab-unread']").first();
  await unreadDot.waitFor({ state: "visible" });
  assert.equal(await unreadDot.getAttribute("aria-label"), "New updates");
  // Clicking each unread tab clears its indicator cleanly.
  while ((await aside.locator("[data-slot='tab-unread']").count()) > 0) {
    await aside.locator("[data-slot='tab-unread']").first().locator("xpath=ancestor::button[1]").click();
  }
  assert.equal(await aside.locator("[data-slot='tab-unread']").count(), 0);

  await assertClean();
});

test("desktop: FloatingPanel pop-out, pointer/keyboard drag, corner resize, viewport clamp, reset, and dock back (0 CSP)", async (t) => {
  const { page, assertClean } = await openReact(t, { viewport: VIEWPORTS.desktop });
  await createAndOpen(page, "haruka-academy", "en");
  await waitForState(page, "idle");

  const aside = page.locator("[data-slot='side-panel']");
  await aside.waitFor({ state: "visible" });

  // Select Relations tab and pop it out into a FloatingPanel.
  await aside.getByRole("tab", { name: "Relations" }).click();
  await aside.locator("[data-slot='relations-graph']").waitFor({ state: "visible" });
  await aside.locator("[data-slot='panel-pop-out']").click();

  const floating = page.locator("[data-slot='floating-panel']");
  await floating.waitFor({ state: "visible" });
  await floating.locator("[data-slot='relations-graph']").waitFor({ state: "visible" });

  // Docked panel automatically switched to another tab for side-by-side viewing; clicking Relations shows docked placeholder.
  await aside.getByRole("tab", { name: "Relations" }).click();
  await aside.locator("[data-slot='floating-placeholder']").waitFor({ state: "visible" });

  // Pointer drag moves the FloatingPanel and keeps it clamped inside the viewport.
  const initialBox = await floating.boundingBox();
  assert.ok(initialBox, "floating panel should have bounding box");
  const dragHandle = floating.locator("[data-slot='floating-panel-drag']");
  const handleBox = await dragHandle.boundingBox();
  assert.ok(handleBox);
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x - 180, handleBox.y + 70, { steps: 5 });
  await page.mouse.up();

  const draggedBox = await floating.boundingBox();
  assert.ok(draggedBox && draggedBox.x < initialBox.x - 80 && draggedBox.y > initialBox.y + 30);

  // Keyboard Arrow move works when drag handle is focused.
  await dragHandle.focus();
  await page.keyboard.press("Shift+ArrowLeft");
  const keyMovedBox = await floating.boundingBox();
  assert.ok(keyMovedBox && keyMovedBox.x < draggedBox.x);

  // Corner resize handle grows width/height cleanly within bounds.
  const resizeHandle = floating.locator("[data-slot='floating-panel-resize']");
  const rBox = await resizeHandle.boundingBox();
  assert.ok(rBox);
  await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(rBox.x + 80, rBox.y + 60, { steps: 4 });
  await page.mouse.up();
  const resizedBox = await floating.boundingBox();
  assert.ok(resizedBox && resizedBox.width > keyMovedBox.width + 30 && resizedBox.height > keyMovedBox.height + 20);

  // Reset Position restores default geometry cleanly.
  await floating.locator("[data-slot='floating-panel-reset']").click();
  const resetBox = await floating.boundingBox();
  assert.ok(resetBox && Math.abs(resetBox.x - initialBox.x) <= 2 && Math.abs(resetBox.width - initialBox.width) <= 2);

  // Regression #19: short desktop viewport (1200x200) clamps panel height so bottom resize handle stays reachable inside viewport,
  // while an ultra-short viewport (1200x120) auto-docks cleanly instead of clipping the handle off-screen!
  await page.setViewportSize({ width: 1200, height: 200 });
  await page.waitForFunction(() => {
    const el = document.querySelector("[data-slot='floating-panel']");
    return Boolean(el && el.getBoundingClientRect().bottom <= 200);
  });
  const shortFloatBox = await floating.boundingBox();
  const shortResizeBox = await resizeHandle.boundingBox();
  assert.ok(shortFloatBox && shortFloatBox.y >= 0 && shortFloatBox.y + shortFloatBox.height <= 200, `short viewport clipped floating panel: ${JSON.stringify(shortFloatBox)}`);
  assert.ok(shortResizeBox && shortResizeBox.y + shortResizeBox.height <= 200, `short viewport clipped resize handle: ${JSON.stringify(shortResizeBox)}`);

  await page.setViewportSize({ width: 1200, height: 120 });
  await floating.waitFor({ state: "detached" });
  await aside.locator("[data-slot='relations-graph']").waitFor({ state: "visible" });

  await page.setViewportSize(VIEWPORTS.desktop);
  await aside.locator("[data-slot='panel-pop-out']").click();
  await floating.waitFor({ state: "visible" });

  // Pressing Escape on drag handle docks the panel cleanly back to the docked sidebar.
  await dragHandle.focus();
  await page.keyboard.press("Escape");
  await floating.waitFor({ state: "hidden" });
  await aside.locator("[data-slot='relations-graph']").waitFor({ state: "visible" });

  // Pop out again and shrink viewport to mobile (<64rem) -> FloatingPanel must auto-dock (unmount) so mobile never shows an overlay/duplicate.
  await aside.locator("[data-slot='panel-pop-out']").click();
  await floating.waitFor({ state: "visible" });
  await page.setViewportSize(VIEWPORTS.phone);
  await floating.waitFor({ state: "detached" });
  await page.setViewportSize(VIEWPORTS.desktop);
  await aside.waitFor({ state: "visible" });
  assert.equal(await floating.count(), 0, "auto-docked floating panel must stay docked after returning to desktop");

  await assertNoOverflow(page, "after floating panel dock");
  await assertClean();
});

test("Stage selection & focus preservation, Relations expand label & Escape, RTL resize & aria-valuenow, Edit draft restore, Fork buttons, mobile tab persistence", async (t) => {
  // Part A: Haruka Academy desktop checks (Stage selection + focus at end, Relations a11y, RTL keyboard resize).
  const d = await openReact(t, { viewport: VIEWPORTS.desktop });
  await createAndOpen(d.page, "haruka-academy", "en");
  await waitForState(d.page, "idle");

  // SidePanel resize handle always exposes numeric aria-valuenow & flips Arrow keys in RTL.
  const sep = d.page.locator("[data-slot='side-resize-handle']");
  const initialVal = Number(await sep.getAttribute("aria-valuenow"));
  assert.ok(Number.isFinite(initialVal) && initialVal >= 240, `expected numeric aria-valuenow, got ${initialVal}`);
  await sep.focus();
  await d.page.keyboard.press("ArrowLeft");
  const ltrGrew = Number(await sep.getAttribute("aria-valuenow"));
  assert.ok(ltrGrew > initialVal, "ArrowLeft grows docked right panel in LTR");

  await d.page.evaluate(() => { document.documentElement.dir = "rtl"; });
  await sep.focus();
  await d.page.keyboard.press("ArrowLeft");
  const rtlShrank = Number(await sep.getAttribute("aria-valuenow"));
  assert.ok(rtlShrank < ltrGrew, "ArrowLeft shrinks docked panel in RTL");
  await d.page.keyboard.press("ArrowRight");
  const rtlGrew = Number(await sep.getAttribute("aria-valuenow"));
  assert.ok(rtlGrew > rtlShrank, "ArrowRight grows docked panel in RTL");
  await d.page.evaluate(() => { document.documentElement.dir = "ltr"; });

  // RelationsGraph expand aria-label uses dedicated Expand key & Escape clears focused node.
  const aside = d.page.locator("[data-slot='side-panel']");
  await aside.getByRole("tab", { name: "Relations" }).click();
  const expandBtn = aside.locator("[data-slot='relations-expand']");
  await expandBtn.waitFor({ state: "visible" });
  const expandLabel = (await expandBtn.getAttribute("aria-label")) ?? "";
  assert.match(expandLabel, /Expand/);
  assert.equal(expandLabel.includes("Show all"), false);

  const firstNode = aside.locator("svg.rel-graph .rel-node").first();
  await firstNode.focus();
  await d.page.keyboard.press("Enter");
  assert.equal(await firstNode.getAttribute("aria-pressed"), "true");
  await d.page.keyboard.press("Escape");
  assert.equal(await firstNode.getAttribute("aria-pressed"), "false");

  // Send a multi-line turn, switch to Stage, verify text selection blocks click-to-advance & focus stays off BODY at atEnd.
  await sendTurn(
    d.page,
    'Sea breeze fills Classroom 2-B.\nMio Kamishiro: "Read this line carefully."\nRin Asakura: "And the final line too."',
  );

  // Verify Fork UI is rendered on turns without rendering `.prose-actions` when speech/image models are unconfigured.
  assert.ok((await d.page.locator("[data-slot='fork-step-btn']").count()) >= 1);
  assert.equal(
    await d.page.locator(".prose-actions").count(),
    0,
    "unconfigured speech/image must not render .prose-actions on turns",
  );
  await d.page.getByRole("button", { name: "More" }).click();
  await d.page.locator("[data-slot='fork-save-item']").waitFor({ state: "visible" });
  await d.page.keyboard.press("Escape");
  await d.page.locator("[data-slot='fork-save-item']").waitFor({ state: "hidden" });

  // Test pre-edit draft restoration & global Escape outside textarea.
  const composer = d.page.locator("[data-slot='composer-input']");
  await composer.fill("Unsaved pre-edit draft");
  await d.page.locator(".story .said-edit").last().click();
  await d.page.locator("[data-slot='editing-banner']").waitFor({ state: "visible" });
  await d.page.locator(".game header.topbar").click();
  await d.page.keyboard.press("Escape");
  await d.page.locator("[data-slot='editing-banner']").waitFor({ state: "hidden" });
  assert.equal(await composer.inputValue(), "Unsaved pre-edit draft", "cancelling Edit via global Escape must restore pre-edit draft");
  await composer.fill("");

  // Switch to Stage view.
  await d.page.locator(".view-toggle").getByRole("button", { name: "Stage" }).click();
  await d.page.locator(".stage-view").waitFor({ state: "visible" });
  assert.match((await d.page.locator(".stage-progress").textContent()) ?? "", /^1 \/ 3/);

  // Highlight text inside .stage-line-text and click dialogue box -> must NOT advance while text is selected.
  await d.page.evaluate(() => {
    const p = document.querySelector(".stage-line-text");
    if (!p) return;
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
  await d.page.locator("[data-slot='stage-dialogue'] [role='button']").click();
  assert.match((await d.page.locator(".stage-progress").textContent()) ?? "", /^1 \/ 3/, "text selection must not trigger click-to-advance");

  // Clear selection, focus advance container, and press Enter through to atEnd -> focus must not drop to BODY.
  await d.page.evaluate(() => window.getSelection()?.removeAllRanges());
  const adv = d.page.locator("[data-slot='stage-dialogue'] [role='button']");
  await adv.focus();
  await d.page.keyboard.press("Enter");
  assert.match((await d.page.locator(".stage-progress").textContent()) ?? "", /^2 \/ 3/);
  await d.page.keyboard.press("Enter");
  assert.match((await d.page.locator(".stage-progress").textContent()) ?? "", /^3 \/ 3/);
  const activeTag = await d.page.evaluate(() => document.activeElement?.tagName ?? "");
  assert.notEqual(activeTag, "BODY", "reaching atEnd must transfer focus cleanly instead of dropping to BODY");
  await d.assertClean();

  // Part B: 390px phone checks (mobile Sheet preserves selected tab across reopen; no duplicate Adjust button in topbar).
  const m = await openReact(t, { viewport: VIEWPORTS.phone });
  await createAndOpen(m.page, "haruka-academy", "en");
  await waitForState(m.page, "idle");

  assert.equal(
    await m.page.locator(".game header.topbar").getByRole("button", { name: "Adjust this game" }).count(),
    0,
    "topbar must not duplicate mobile bottom-nav Game Settings button",
  );

  await m.page.locator(".panel-toggle").click();
  const sheet = m.page.locator("[role='dialog']");
  await sheet.waitFor({ state: "visible" });
  await sheet.getByRole("tab", { name: "World" }).click();
  assert.equal(await sheet.getByRole("tab", { name: "World" }).getAttribute("aria-selected"), "true");
  await m.page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });

  await m.page.locator(".panel-toggle").click();
  await sheet.waitFor({ state: "visible" });
  assert.equal(
    await sheet.getByRole("tab", { name: "World" }).getAttribute("aria-selected"),
    "true",
    "mobile Side Sheet must remember the selected tab across close/reopen",
  );
  await m.page.keyboard.press("Escape");
  await m.assertClean();
});

test("desktop: Fork as new save forks from an earlier step, displays lineage on Home, and survives deleting the original save", async (t) => {
  const { page, assertClean } = await openReact(t, { viewport: VIEWPORTS.desktop });
  const origId = await createAndOpen(page, "haruka-academy", "en");
  await waitForState(page, "idle");

  // Play two turns so we can fork mid-story from Turn 1.
  await sendTurn(page, "Meet Mio on the rooftop.");
  await sendTurn(page, "Walk down to the courtyard.");

  const turn1Article = page.locator("article[data-seq]", { hasText: "Meet Mio on the rooftop." }).first();
  const turn1Seq = Number(await turn1Article.getAttribute("data-seq"));
  assert.ok(Number.isFinite(turn1Seq) && turn1Seq > 0, `expected positive Turn 1 data-seq, got ${turn1Seq}`);

  // Fork from Turn 1 -> toast confirms, route navigates to a brand-new game ID containing Turn 1 but NOT Turn 2.
  const origHash = `#/${encodeURIComponent(origId)}`;
  await turn1Article.locator("[data-slot='fork-step-btn']").click();
  await page.locator("[data-slot='toast']", { hasText: "Created forked save" }).waitFor({ state: "visible" });
  await page.waitForFunction((prevHash: string) => location.hash.startsWith("#/") && location.hash !== prevHash, origHash);
  const forkId = decodeURIComponent(new URL(page.url()).hash.slice(2));
  assert.notEqual(forkId, origId);
  await waitForState(page, "idle");
  const forkedStory = (await page.locator(".story").textContent()) ?? "";
  assert.match(forkedStory, /Meet Mio on the rooftop\./);
  assert.doesNotMatch(forkedStory, /Walk down to the courtyard\./);

  // Navigate Home -> verify both saves exist and the forked save shows fork-lineage metadata badge.
  await page.locator(".game header button.back-link").click();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const savesList = page.locator('[data-slot="saves-list"]');
  const origRow = savesList.locator(`[data-game-id="${origId}"]`);
  const forkRow = savesList.locator(`[data-game-id="${forkId}"]`);
  await origRow.waitFor({ state: "visible" });
  await forkRow.waitFor({ state: "visible" });
  const lineageBadge = forkRow.locator('[data-slot="fork-lineage"]');
  await lineageBadge.waitFor({ state: "visible" });
  assert.match((await lineageBadge.textContent()) ?? "", new RegExp(`Forked from .+step ${turn1Seq}`));

  // Delete the original save -> forked save remains intact and playable!
  await origRow.getByRole("button", { name: "Delete" }).click();
  const confirmDialog = page.locator('[data-slot="confirm-dialog"]');
  await confirmDialog.waitFor({ state: "visible" });
  await confirmDialog.getByRole("button", { name: "Delete" }).click();
  await confirmDialog.waitFor({ state: "detached" });
  await origRow.waitFor({ state: "detached" });
  await forkRow.waitFor({ state: "visible" });

  // Open forked save and continue down a divergent timeline.
  await forkRow.getByRole("button", { name: "Continue" }).click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  await sendTurn(page, "Head to the library instead.");
  const continuedStory = (await page.locator(".story").textContent()) ?? "";
  assert.match(continuedStory, /Meet Mio on the rooftop\./);
  assert.match(continuedStory, /Head to the library instead\./);
  assert.doesNotMatch(continuedStory, /Walk down to the courtyard\./);
  await assertNoOverflow(page, "desktop forked save continue");

  // Regression #11: navigating back to Home while /fork is in flight must NOT yank the player into the new fork.
  let releaseFork: (() => void) | null = null;
  let forkContinued!: () => void;
  const forkDone = new Promise<void>((resolve) => { forkContinued = resolve; });
  const forkIntercepted = new Promise<void>((resolve) => {
    void page.route(
      "**/games/*/fork",
      async (route) => {
        resolve();
        await new Promise<void>((go) => { releaseFork = go; });
        await route.continue();
        forkContinued();
      },
      { times: 1 },
    );
  });
  await page.locator("[data-slot='fork-step-btn']").last().click();
  await forkIntercepted;
  await page.locator(".game header button.back-link").click();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  releaseFork!();
  await forkDone;
  await page.waitForFunction(() => document.querySelectorAll('[data-slot="saves-list"] [data-slot="save-row"]').length >= 2);
  assert.equal(await page.locator('[data-slot="home-view"]').isVisible(), true, "delayed /fork must keep user on Home after navigating back");
  assert.equal(await page.evaluate(() => location.hash === "" || location.hash === "#/"), true);

  await assertClean();
});

test("FormBlock edge cases (#9 off-grid base / empty costs intersection, #20 large-range linear early-stop)", async (t) => {
  const { page, assertClean } = await openReact(t, { viewport: VIEWPORTS.desktop });
  const id = await createAndOpen(page, "haruka-academy", "en");
  await waitForState(page, "idle");

  // Helper to serve synthetic SSE screen+views events with custom focus FormBlocks and inspect real Chromium FormBlock + HTML5 validity.
  async function openSyntheticForm(block: Record<string, unknown>) {
    await page.evaluate(() => { location.hash = "#/"; });
    await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
    const screen = { type: "screen", steps: [] };
    const views = {
      type: "views",
      status: [],
      panel: [],
      focus: [{ plugin: "official.character", block }],
      ideas: [],
      scene: [],
      undo: false,
      branches: [],
      main: "official.character",
      canPropose: false,
      on: ["official.character"],
      extensions: [],
      seen: 1,
    };
    const sseBody = `data: ${JSON.stringify(screen)}\n\ndata: ${JSON.stringify(views)}\n\n`;
    await page.route("**/games/*/events*", async (route) => {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
        body: sseBody,
      });
    });
    await page.evaluate((gid: string) => {
      location.hash = `#/${encodeURIComponent(gid)}`;
    }, id);
    await page.locator("[data-slot='point-buy']").waitFor({ state: "visible" });
  }

  // Case #9a: off-grid base (X: min=0, max=6, base=1, step=2, value=2; Y: min=0, max=3, base=0, step=1, value=0; exact budget=2).
  await openSyntheticForm({
    type: "form",
    title: "Off-grid allocation",
    submit: "Confirm",
    call: "character@1/allocate",
    input: {},
    nest: "scores",
    inline: false,
    budget: { total: 2, exact: true },
    fields: [
      { kind: "number", name: "x", label: "X", value: 2, min: 0, max: 6, step: 2, base: 1 },
      { kind: "number", name: "y", label: "Y", value: 0, min: 0, max: 3, step: 1, base: 0 },
    ],
  });
  const pb = page.locator("[data-slot='point-buy']");
  await pb.locator("[data-slot='form-auto-fill']").click();
  await page.waitForFunction(() => {
    const inputs = [...document.querySelectorAll<HTMLInputElement>("[data-slot='point-buy'] input[type='number']")];
    return inputs.length === 2 && (Number(inputs[0]!.value) - 1) + Number(inputs[1]!.value) === 2;
  });
  assert.match((await pb.locator("[data-slot='budget-badge']").textContent()) ?? "", /0 remaining/);
  assert.equal(await pb.locator("[data-slot='form-submit']").isDisabled(), false);
  const validity = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll<HTMLInputElement>("[data-slot='point-buy'] input[type='number']")];
    return inputs.map((el) => ({ value: Number(el.value), valid: el.validity.valid, stepMismatch: el.validity.stepMismatch }));
  });
  assert.equal(validity.length, 2);
  for (const item of validity) {
    assert.equal(item.valid, true, `expected valid native input, got ${JSON.stringify(item)}`);
    assert.equal(item.stepMismatch, false, `must not produce stepMismatch: ${JSON.stringify(item)}`);
  }
  assert.equal((validity[0]!.value - 1) + validity[1]!.value, 2);
  await page.unroute("**/games/*/events*");

  // Case #9b: empty intersection (base=0, min=2, max=3, costs=[0,1]) must disable Auto-fill, stepper, and Submit AND show an accessible explanation.
  await openSyntheticForm({
    type: "form",
    title: "Empty intersection",
    submit: "Confirm",
    call: "character@1/allocate",
    input: {},
    nest: "scores",
    inline: false,
    budget: { total: 1, exact: true, costs: [0, 1] },
    fields: [
      { kind: "number", name: "a", label: "A", value: 2, min: 2, max: 3, step: 1, base: 0 },
    ],
  });
  assert.equal(await pb.locator("[data-slot='form-auto-fill']").isDisabled(), true, "empty intersection disables Auto-fill");
  assert.equal(await pb.locator("[data-slot='form-submit']").isDisabled(), true, "empty intersection disables Submit");
  assert.equal(await pb.locator("[data-slot='number-stepper-input']").isDisabled(), true, "empty intersection disables stepper input");
  const unsolvableHint = pb.locator("[data-slot='form-unsolvable'][role='status']");
  await unsolvableHint.waitFor({ state: "visible" });
  assert.ok(((await unsolvableHint.textContent()) ?? "").trim().length > 0, "unsolvable form must display a localized explanation");
  await page.unroute("**/games/*/events*");

  // Case #20 (Codex R2): large linear range (0..50000 x2, exact budget 10000) renders fast without render-time DP AND auto-fills instantly via O(n) linear allocation.
  const tRender0 = Date.now();
  await openSyntheticForm({
    type: "form",
    title: "Large range",
    submit: "Confirm",
    call: "character@1/allocate",
    input: {},
    nest: "scores",
    inline: false,
    budget: { total: 10000, exact: true },
    fields: [
      { kind: "number", name: "a", label: "A", value: 0, min: 0, max: 50000, step: 1, base: 0 },
      { kind: "number", name: "b", label: "B", value: 0, min: 0, max: 50000, step: 1, base: 0 },
    ],
  });
  const renderElapsedMs = Date.now() - tRender0;
  assert.ok(renderElapsedMs < 2000, `large-range initial render should not run DP, took ${renderElapsedMs}ms`);
  assert.equal(await pb.locator("[data-slot='form-unsolvable']").count(), 0);
  const tFill0 = Date.now();
  await pb.locator("[data-slot='form-auto-fill']").click();
  await page.waitForFunction(() => {
    const badge = (document.querySelector("[data-slot='budget-badge']")?.textContent ?? "").trim();
    const inputs = [...document.querySelectorAll<HTMLInputElement>("[data-slot='point-buy'] input[type='number']")];
    return /^0 remaining/.test(badge) && inputs.length === 2 && Number(inputs[0]!.value) + Number(inputs[1]!.value) === 10000;
  });
  const fillElapsedMs = Date.now() - tFill0;
  assert.equal(await pb.locator("[data-slot='form-submit']").isDisabled(), false);
  assert.ok(fillElapsedMs < 500, `large-range auto-fill should finish fast, took ${fillElapsedMs}ms`);
  const largeVals = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLInputElement>("[data-slot='point-buy'] input[type='number']")].map((el) => Number(el.value)),
  );
  assert.deepEqual(largeVals, [5000, 5000]);
  await page.unroute("**/games/*/events*");

  await assertClean();
});
