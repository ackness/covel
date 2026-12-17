import { expect, test, type Page } from "@playwright/test";
import {
  ONBOARDING_VERSION,
  openAppSettings,
  seedBrowserSettings,
  useServerWorlds,
} from "./helpers/player.js";
import { armNextQuotaError, suggestTurnUpdates } from "./helpers/reading.js";

async function readStoredBundle(page: Page) {
  return page.evaluate(() => {
    const raw = localStorage.getItem("covel:settings");
    return raw
      ? (JSON.parse(raw) as {
          revision?: number;
          entries?: Record<string, unknown>;
        })
      : null;
  });
}

test.describe("Reading preference proposals", () => {
  test("proposes via getExpandUpdates/proposeReadingChange, rejects with zero writes, applies once, and survives reload", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": "en-US",
      "ui.expandTurnUpdates": false,
    });
    await page.goto("/session");
    await openAppSettings(page);

    const dialog = page.getByRole("dialog", { name: "Settings" });
    const review = dialog.getByRole("group", { name: "Suggested change" });
    const read = await page.evaluate(async () => {
      const commandsPath = "/src/settings/reading-proposal/reading-commands.ts";
      const storePath = "/src/settings/store.ts";
      const { getExpandUpdates } = await import(commandsPath);
      const { getSettings } = await import(storePath);
      return getExpandUpdates(getSettings());
    });
    expect(read).toEqual({ value: false, writable: true, overridden: true });
    const switchControl = dialog.getByRole("switch", {
      name: "Open turn updates by default",
    });
    await expect(switchControl).toHaveAttribute("aria-checked", "false");

    const beforeBundle = await readStoredBundle(page);

    // 1) Propose -> pending review bar appears, store/revision unchanged
    await suggestTurnUpdates(page);
    await expect(review).toBeVisible();
    expect(await readStoredBundle(page)).toEqual(beforeBundle);
    await expect(switchControl).toHaveAttribute("aria-checked", "false");

    // 2) Reject -> bar disappears, zero writes
    await dialog.getByRole("button", { name: "Reject" }).click();
    await expect(review).toHaveCount(0);
    await expect(switchControl).toBeFocused();
    expect(await readStoredBundle(page)).toEqual(beforeBundle);
    await expect(switchControl).toHaveAttribute("aria-checked", "false");

    // 3) Propose again -> Apply -> persists to localStorage and increments revision once
    await suggestTurnUpdates(page);
    await expect(review).toBeVisible();
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();

    await expect(review).toHaveCount(0);
    await expect(switchControl).toBeFocused();
    await expect(switchControl).toHaveAttribute("aria-checked", "true");

    await expect
      .poll(
        async () =>
          (await readStoredBundle(page))?.entries?.["ui.expandTurnUpdates"],
      )
      .toBe(true);
    const afterApplyBundle = await readStoredBundle(page);
    expect(afterApplyBundle?.revision).toBe((beforeBundle?.revision ?? 0) + 1);

    // 4) Human mouse click & Space keyboard both write directly & supersede pending proposal
    await suggestTurnUpdates(page);
    await expect(review).toBeVisible();
    await switchControl.click();
    await expect(review).toHaveCount(0);
    await expect(switchControl).toHaveAttribute("aria-checked", "false");
    await expect
      .poll(
        async () =>
          (await readStoredBundle(page))?.entries?.["ui.expandTurnUpdates"],
      )
      .toBe(false);

    await suggestTurnUpdates(page);
    await expect(review).toBeVisible();
    await switchControl.focus();
    await page.keyboard.press("Space");
    await expect(review).toHaveCount(0);
    await expect(switchControl).toHaveAttribute("aria-checked", "true");
    await expect
      .poll(
        async () =>
          (await readStoredBundle(page))?.entries?.["ui.expandTurnUpdates"],
      )
      .toBe(true);

    await page.reload();
    await openAppSettings(page);
    const reloadedDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(
      reloadedDialog.getByRole("switch", {
        name: "Open turn updates by default",
      }),
    ).toHaveAttribute("aria-checked", "true");
  });

  test("applies to newly mounted non-latest TurnUpdates without reopening manually folded existing group", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": "en-US",
      "ui.expandTurnUpdates": false,
    });
    await useServerWorlds(page);

    const created = await page.request.post("/api/sessions", {
      data: {
        worldId: "mistport",
        locale: "en-US",
        plugins: [
          "pregame",
          "world-init",
          "char-creator",
          "narrator",
          "guide",
          "core-quest",
          "codex",
          "npc-graph",
          "living-world-rules",
          "character-blueprint",
        ],
      },
    });
    expect(created.ok()).toBeTruthy();
    const session = (await created.json()) as { id: string };

    const [sessionRes, viewRes] = await Promise.all([
      page.request.get(`/api/sessions/${session.id}`),
      page.request.get(`/api/sessions/${session.id}/view`),
    ]);
    expect(sessionRes.ok()).toBeTruthy();
    expect(viewRes.ok()).toBeTruthy();
    const sessionRecord = (await sessionRes.json()) as Record<string, unknown>;
    const viewSnapshot = (await viewRes.json()) as {
      session: Record<string, unknown>;
      [key: string]: unknown;
    };

    const messages = [
      {
        id: "msg-old-user",
        role: "user",
        turnId: "turn-old",
        content: "Inspect the harbor ledger.",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "msg-old-story",
        role: "assistant",
        kind: "story",
        turnId: "turn-old",
        content: "You open the damp harbor ledger.",
        createdAt: "2026-01-01T00:00:01Z",
      },
      {
        id: "msg-old-update",
        role: "assistant",
        kind: "plugin",
        turnId: "turn-old",
        pluginId: "codex",
        content: "",
        block: {
          type: "notification",
          data: {
            level: "info",
            title: "Harbor ledger entry",
            message: "Recorded manifest #42.",
          },
        },
        createdAt: "2026-01-01T00:00:02Z",
      },
      {
        id: "msg-latest-user",
        role: "user",
        turnId: "turn-latest",
        content: "Step out onto the pier.",
        createdAt: "2026-01-01T00:01:00Z",
      },
      {
        id: "msg-latest-story",
        role: "assistant",
        kind: "story",
        turnId: "turn-latest",
        content: "Sea mist drifts across the pier.",
        createdAt: "2026-01-01T00:01:01Z",
      },
    ];

    await page.route(`**/api/sessions/${session.id}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({ json: { ...sessionRecord, phase: "playing" } });
    });

    await page.route(`**/api/sessions/${session.id}/view`, async (route) => {
      await route.fulfill({
        json: {
          ...viewSnapshot,
          session: {
            ...viewSnapshot.session,
            phase: "playing",
            completedPlayerTurns: 2,
          },
          execution: { state: "idle" },
          messages,
          executionSteps: [],
        },
      });
    });

    try {
      await page.goto(`/session?sid=${session.id}`);

      const oldUpdates = page.locator(
        '[data-turn-id="turn-old"] [data-testid="turn-updates"]',
      );
      await expect(oldUpdates).toBeVisible();
      await expect(oldUpdates).not.toHaveAttribute("open", "");

      await oldUpdates.locator("summary").click();
      await expect(oldUpdates).toHaveAttribute("open", "");
      await oldUpdates.locator("summary").click();
      await expect(oldUpdates).not.toHaveAttribute("open", "");

      const nodeHandle = await oldUpdates.evaluateHandle((el) => el);

      await openAppSettings(page);
      const dialog = page.getByRole("dialog", { name: "Settings" });
      await suggestTurnUpdates(page);
      await dialog.getByRole("button", { name: "Apply", exact: true }).click();
      await expect(
        dialog.getByRole("switch", { name: "Open turn updates by default" }),
      ).toBeChecked();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      const stillConnectedAndClosed = await nodeHandle.evaluate(
        (el) => el.isConnected && !el.hasAttribute("open"),
      );
      expect(stillConnectedAndClosed).toBe(true);
      await nodeHandle.dispose();

      await page.reload();
      await expect(
        page.locator('[data-turn-id="turn-old"] [data-testid="turn-updates"]'),
      ).toHaveAttribute("open", "");
    } finally {
      await page.unrouteAll({ behavior: "wait" });
      await page.request.delete(`/api/sessions/${session.id}`);
    }
  });

  test("rolls back QuotaExceededError localStorage failure, shows sanitized error toast, and keeps dialog open", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": "en-US",
      "ui.expandTurnUpdates": false,
    });
    await page.goto("/session");
    await openAppSettings(page);

    const dialog = page.getByRole("dialog", { name: "Settings" });

    await armNextQuotaError(page);
    await suggestTurnUpdates(page);
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();

    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("switch", { name: "Open turn updates by default" }),
    ).toHaveAttribute("aria-checked", "false");

    const toastHost = page.locator("[data-notice-toasts]");
    await expect(toastHost).toBeVisible();
    await expect(toastHost).toContainText("Could not save setting");
    await expect(toastHost).toContainText("quota_exceeded");
    await expect(toastHost).not.toContainText("RAW_ERR_SECRET_SENTINEL");

    const stored = await readStoredBundle(page);
    expect(stored?.entries?.["ui.expandTurnUpdates"]).toBe(false);
  });
});

test.describe("touchscreen reading suggestions", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });
  test("both review actions have touch targets of at least 44 pixels", async ({
    page,
  }) => {
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": "en-US",
    });
    await page.goto("/session");
    await openAppSettings(page);
    await suggestTurnUpdates(page);
    const review = page.getByRole("group", { name: "Suggested change" });
    for (const name of ["Apply", "Reject"]) {
      const button = review.getByRole("button", { name });
      await expect(button).toBeVisible();
      // The dialog scales in. Check both rendered dimensions at full size.
      await expect
        .poll(async () => {
          const bounds = await button.boundingBox();
          return bounds ? Math.min(bounds.width, bounds.height) : 0;
        })
        .toBeGreaterThanOrEqual(44);
    }
    await review.getByRole("button", { name: "Reject" }).tap();
    await expect(review).toHaveCount(0);
  });
});
