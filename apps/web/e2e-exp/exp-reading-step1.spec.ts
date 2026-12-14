import { expect, test, type Page } from "@playwright/test";
import {
  ONBOARDING_VERSION,
  openAppSettings,
  seedBrowserSettings,
  useServerWorlds,
} from "../../../tests/e2e/helpers/player.js";

const expectedVariant = process.env.VITE_READING_CASE ?? "";
if (!expectedVariant) {
  throw new Error("VITE_READING_CASE is required");
}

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

test.describe("Reading expandTurnUpdates comparative flow", () => {
  test("proposes via getExpandUpdates/proposeExpandUpdates, rejects with zero writes, applies once, and survives reload", async ({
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
    const root = dialog.getByTestId("exp-reading-root");
    const panel = dialog.getByTestId("exp-reading-panel");
    await expect(root).toHaveAttribute("data-exp-variant", expectedVariant);
    await expect(panel).toHaveAttribute("data-exp-read-value", "false");
    await expect(panel).toHaveAttribute("data-exp-read-writable", "true");
    await expect(panel).toHaveAttribute("data-exp-read-overridden", "true");

    const switchControl = dialog.getByRole("switch", {
      name: "Open turn updates by default",
    });
    await expect(switchControl).toHaveAttribute("aria-checked", "false");
    await expect(switchControl).not.toHaveAttribute(
      "data-exp-switch-impl",
      "ui-sdk",
    );

    const beforeBundle = await readStoredBundle(page);

    // 1) Propose -> pending review bar appears, store/revision unchanged
    await dialog.getByTestId("exp-generate-proposal").click();
    await expect(dialog.getByTestId("exp-proposal-review-bar")).toBeVisible();
    await expect(dialog.getByTestId("exp-status")).toHaveText("pending");
    expect(await readStoredBundle(page)).toEqual(beforeBundle);
    await expect(switchControl).toHaveAttribute("aria-checked", "false");

    // 2) Reject -> bar disappears, zero writes
    await dialog.getByTestId("exp-reject-proposal").click();
    await expect(dialog.getByTestId("exp-proposal-review-bar")).toHaveCount(0);
    await expect(dialog.getByTestId("exp-status")).toHaveText("rejected");
    expect(await readStoredBundle(page)).toEqual(beforeBundle);
    await expect(switchControl).toHaveAttribute("aria-checked", "false");

    // 3) Propose again -> Apply -> persists to localStorage and increments revision once
    await dialog.getByTestId("exp-generate-proposal").click();
    await expect(dialog.getByTestId("exp-proposal-review-bar")).toBeVisible();
    await dialog.getByTestId("exp-apply-proposal").click();

    await expect(dialog.getByTestId("exp-apply-count")).toHaveText("1");
    await expect(dialog.getByTestId("exp-status")).toHaveText("applied");
    await expect(panel).toHaveAttribute("data-exp-read-value", "true");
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
    await dialog.getByTestId("exp-generate-proposal").click();
    await expect(dialog.getByTestId("exp-proposal-review-bar")).toBeVisible();
    await switchControl.click();
    await expect(dialog.getByTestId("exp-proposal-review-bar")).toHaveCount(0);
    await expect(switchControl).toHaveAttribute("aria-checked", "false");
    await expect
      .poll(
        async () =>
          (await readStoredBundle(page))?.entries?.["ui.expandTurnUpdates"],
      )
      .toBe(false);

    await dialog.getByTestId("exp-generate-proposal").click();
    await expect(dialog.getByTestId("exp-proposal-review-bar")).toBeVisible();
    await switchControl.focus();
    await page.keyboard.press("Space");
    await expect(dialog.getByTestId("exp-proposal-review-bar")).toHaveCount(0);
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
      reloadedDialog.getByTestId("exp-reading-root"),
    ).toHaveAttribute("data-exp-variant", expectedVariant);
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
      await expect(dialog.getByTestId("exp-reading-root")).toHaveAttribute(
        "data-exp-variant",
        expectedVariant,
      );
      await dialog.getByTestId("exp-generate-proposal").click();
      await dialog.getByTestId("exp-apply-proposal").click();
      await expect(dialog.getByTestId("exp-apply-count")).toHaveText("1");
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
    await expect(dialog.getByTestId("exp-reading-root")).toHaveAttribute(
      "data-exp-variant",
      expectedVariant,
    );

    await page.evaluate(() => {
      const originalSetItem = Storage.prototype.setItem;
      let shouldFail = true;
      Storage.prototype.setItem = function (key, value) {
        if (key === "covel:settings" && shouldFail) {
          const parsed = JSON.parse(value) as {
            entries?: Record<string, unknown>;
          };
          if (parsed.entries?.["ui.expandTurnUpdates"] === true) {
            shouldFail = false;
            Storage.prototype.setItem = originalSetItem;
            throw new DOMException(
              "Synthetic quota failure RAW_SENTINEL_E2E_99",
              "QuotaExceededError",
            );
          }
        }
        return originalSetItem.call(this, key, value);
      };
    });

    await dialog.getByTestId("exp-generate-proposal").click();
    await dialog.getByTestId("exp-apply-proposal").click();

    await expect(dialog.getByTestId("exp-status")).toHaveText("failed");
    await expect(dialog.getByTestId("exp-apply-count")).toHaveText("0");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("switch", { name: "Open turn updates by default" }),
    ).toHaveAttribute("aria-checked", "false");

    const toastHost = page.locator("[data-notice-toasts]");
    await expect(toastHost).toBeVisible();
    await expect(toastHost).toContainText("Could not save setting");
    await expect(toastHost).toContainText("quota_exceeded");
    await expect(toastHost).not.toContainText("RAW_SENTINEL_E2E_99");

    const stored = await readStoredBundle(page);
    expect(stored?.entries?.["ui.expandTurnUpdates"]).toBe(false);
  });
});
