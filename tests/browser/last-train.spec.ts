import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  startDemoGame,
  toggleColorMode,
  waitForState,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function assertAllImagesLoaded(page: Page, label: string): Promise<void> {
  await page.waitForFunction(() =>
    [...document.querySelectorAll("img")].filter((img) => img.offsetParent !== null).every((img) => img.complete),
  );
  const broken = await page.evaluate(() =>
    [...document.querySelectorAll("img")]
      .filter((img) => img.offsetParent !== null && img.naturalWidth === 0)
      .map((img) => img.src),
  );
  assert.deepEqual(broken, [], `${label}: broken images ${broken.join(", ")}`);
}

async function startLastTrain(page: Page, worldLabel: string, intro: string): Promise<void> {
  await page.locator('[data-slot="world-selector"] button', { hasText: worldLabel }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });

  let state = await waitForState(page, ["choice", "idle"]);
  while (state === "choice") {
    if ((await page.locator('[data-slot="point-buy"]').count()) > 0) {
      const allocator = page.locator('[data-slot="point-buy"]');
      await allocator.locator('[data-slot="form-auto-fill"]').click();
      await allocator.locator('[data-slot="form-submit"]').click();
      state = await waitForState(page, "idle");
      break;
    }
    const prevFocus = (await page.locator(".focus").textContent()) ?? "";
    await page.locator(".focus .choices button").first().click();
    const handle = await page.waitForFunction((before: string) => {
      const next = document.documentElement.dataset.state ?? "";
      if (next === "idle") return next;
      if (next === "choice") {
        const text = document.querySelector(".focus")?.textContent ?? "";
        if (text && text !== before) return next;
      }
      return false;
    }, prevFocus);
    state = (await handle.jsonValue()) as string;
  }

  const beforeProse = await page.locator(".story .prose").count();
  const form = page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill(intro);
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(
    ({ expectedProse, expectedText }: { expectedProse: number; expectedText: string }) => {
      if (document.documentElement.dataset.state !== "idle") return false;
      if (document.querySelectorAll(".story .prose").length <= expectedProse) return false;
      const said = [...document.querySelectorAll(".story .said-text")].map((node) => node.textContent ?? "");
      return said.at(-1) === expectedText;
    },
    { expectedProse: beforeProse, expectedText: intro },
  );
}

test("desktop: Last Train plays through setup, renders clocks/time/tasks/relations/stage, and toggles light mode", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  await page.locator('[data-slot="world-selector"] button', { hasText: "Last Train Under Calder" }).click();
  await assertAllImagesLoaded(page, "home cover");

  await startLastTrain(page, "Last Train Under Calder", "I pull my staff jacket tighter.");
  await assertNoOverflow(page, "desktop last-train start");

  // Pinned clocks & battery, Time tab, Tasks tab, and Relations SVG graph.
  await page.locator(".side-status").getByText("Train battery").waitFor({ state: "visible" });
  await page.locator(".side-status").getByText("Panic in the car").waitFor({ state: "visible" });
  await page.locator(".side-status").getByText("Cold and wet").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Time" }).click();
  await page.locator(".side-body").getByText("00:06").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Tasks" }).click();
  await page.locator(".side-body").getByText("Choose Which Message to Trust").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Relations" }).click();
  await page.locator(".side-body svg.rel-graph").waitFor({ state: "visible" });

  // Switch to Stage view and verify carriage backdrop & cast portraits load cleanly.
  await page.locator(".view-toggle").getByRole("button", { name: "Stage" }).click();
  await page.locator(".stage-view").waitFor({ state: "visible" });
  await assertAllImagesLoaded(page, "desktop last-train stage");
  await assertNoOverflow(page, "desktop last-train stage");

  // Back to Read + light mode check.
  await page.locator(".view-toggle").getByRole("button", { name: "Read" }).click();
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop last-train light");
  assertNoErrors();
});

test("phone & zh-CN: Last Train renders localized clocks, time and tasks cleanly, and mist-harbour stays plain", async (t) => {
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
  });

  await startLastTrain(page, "\u5341\u4e00\u6708\u7684\u672b\u73ed\u8f66", "\u6211\u6309\u4f4f\u80f8\u524d\u7684\u53cd\u5149\u5916\u5957\u3002");
  await assertNoOverflow(page, "phone zh-CN last-train");

  await page.locator("button.panel-toggle").click();
  const drawer = page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByText("\u8f66\u53a2\u6050\u614c").waitFor({ state: "visible" });
  await drawer.getByText("\u53c8\u51b7\u53c8\u6e7f").waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u4efb\u52a1" }).click();
  await drawer.getByText("\u5148\u51b3\u5b9a\u4fe1\u54ea\u6761\u6d88\u606f").waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u65f6\u95f4" }).click();
  await drawer.getByText("00:06").waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN last-train drawer");
  assertNoErrors();

  // Simple world mist-harbour stays plain (no Stage toggle).
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.getByRole("button", { name: "Stage" }).count(), 0);
  simple.assertNoErrors();
});
