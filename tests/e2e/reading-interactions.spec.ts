import { expect, test, type Locator, type Page } from "@playwright/test";
import type { SessionPlugin } from "@covel/shared";
import {
  ONBOARDING_VERSION,
  openAppSettings,
  seedBrowserSettings,
  useServerWorlds,
} from "./helpers/player.js";
import { armNextQuotaError, suggestTurnUpdates } from "./helpers/reading.js";

const STAGE_FIXTURE_PLUGIN: SessionPlugin = {
  executionMode: "declarative",
  id: "stage-evaluation-fixture",
  displayName: "Stage Fixture",
  description: "Stage evaluation fixture",
  kind: "plugin",
  source: "builtin",
  hostState: "loaded",
  runtimeCount: 0,
  provides: [],
  requires: [],
  optional: [],
  conflicts: [],
  extensions: [],
  eventTopics: [],
  tags: ["ui:stage"],
  runtimes: [],
  tools: [],
  userSettings: [],
  languages: { text: ["en"], instructions: [] },
  serverCodeApproved: true,
  active: true,
  sessionState: "active",
  locked: false,
};

function settingsDialog(page: Page): Locator {
  return page.getByRole("dialog", { name: /^(Settings|设置)$/ });
}

async function seedClipboardMock(page: Page) {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    let copyCount = 0;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copyCount += 1;
          document.documentElement.dataset.expClipboardText = text;
          document.documentElement.dataset.expClipboardCopies =
            String(copyCount);
        },
      },
    });
  });
}

async function setupStageSession(page: Page) {
  await seedBrowserSettings(page, {
    "ui.onboardedVersion": ONBOARDING_VERSION,
    "ui.locale": "en-US",
    "ui.appearance": "stage",
    "ui.scheme": "dark",
    "ui.expandTurnUpdates": false,
  });
  await useServerWorlds(page);

  const created = await page.request.post("/api/sessions", {
    data: {
      worldId: "mistport",
      locale: "en-US",
      plugins: ["narrator"],
    },
  });
  expect(created.ok()).toBeTruthy();
  const session = (await created.json()) as { id: string };

  const [sessionRes, viewRes] = await Promise.all([
    page.request.get(`/api/sessions/${session.id}`),
    page.request.get(`/api/sessions/${session.id}/view`),
  ]);
  const sessionRecord = (await sessionRes.json()) as Record<string, unknown>;
  const snapshot = (await viewRes.json()) as {
    session: Record<string, unknown>;
    [key: string]: unknown;
  };
  const mask = `**/api/sessions/${session.id}`;
  const submittedPayloads: Array<Record<string, unknown>> = [];

  await page.route(mask, (route) =>
    route.fulfill({
      json: {
        ...sessionRecord,
        phase: "playing",
        plugins: [STAGE_FIXTURE_PLUGIN],
      },
    }),
  );
  await page.route(`${mask}/view`, (route) =>
    route.fulfill({
      json: {
        ...snapshot,
        session: { ...snapshot.session, phase: "playing" },
        messages: [
          {
            id: "choice-story",
            kind: "story",
            role: "assistant",
            turnId: "demo-turn",
            content: "A friend offers a school tour.",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      },
    }),
  );
  await page.route(`${mask}/ui-slots`, (route) =>
    route.fulfill({
      json: {
        items: [
          {
            slot: "stage.choices@1",
            revision: "demo:1",
            value: {
              turnId: "demo-turn",
              scene: "School tour",
              decision: "Where next?",
              choices: [
                { id: "prompt:1", text: "Ask about the library" },
                { id: "prompt:2", text: "Explore the classroom" },
              ],
            },
          },
        ],
      },
    }),
  );
  await page.route("**/api/actions", async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      const body = req.postDataJSON() as Record<string, unknown> | null;
      if (body?.sessionId === session.id && body?.type === "submit_actions") {
        submittedPayloads.push(body);
        await route.fulfill({ status: 202, json: { ok: true } });
        return;
      }
    }
    await route.fulfill({ contentType: "text/event-stream", body: "" });
  });

  return {
    sessionId: session.id,
    submittedPayloads,
    cleanup: async () => {
      await page.unrouteAll({ behavior: "wait" });
      await page.request.delete(`/api/sessions/${session.id}`);
    },
  };
}

for (const reopen of [false, true]) {
  test(`A save error can be copied and dismissed ${reopen ? "after reopening Settings" : "in Settings"}`, async ({
    page,
  }) => {
    await seedClipboardMock(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": "en-US",
      "ui.expandTurnUpdates": false,
    });
    await page.goto("/session");

    await openAppSettings(page);
    const dialog = settingsDialog(page);

    await armNextQuotaError(page);
    await suggestTurnUpdates(page);
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(
      dialog.getByRole("group", { name: "Suggested change" }),
    ).toHaveCount(0);

    const toast = page.locator(
      '[data-notice-toasts] [data-notice-kind="toast"]',
    );
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Could not save setting");
    await expect(toast).toContainText("quota_exceeded");
    await expect(toast).not.toContainText("RAW_ERR_SECRET_SENTINEL");

    if (reopen) {
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(toast).toBeVisible();
      await openAppSettings(page);
      await expect(toast).toBeVisible();
    }
    await toast.getByRole("button", { name: "Copy detail" }).click();
    await expect(page.locator("html")).toHaveAttribute(
      "data-exp-clipboard-copies",
      "1",
    );
    await expect(page.locator("html")).toHaveAttribute(
      "data-exp-clipboard-text",
      /quota_exceeded/,
    );
    await expect(dialog).toBeVisible();

    await toast.getByRole("button", { name: "Dismiss" }).click();
    await expect(toast).toHaveCount(0, { timeout: 2_000 });
    await expect(dialog).toBeVisible();
  });
}

test("Persistent card stays occluded beneath modal overlay at card button coordinates", async ({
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
  await expect(settingsDialog(page)).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/lib/notice-center.ts";
    const { pushNotice, dismissNotice } = await import(path);
    pushNotice({
      key: "exp-reading-card",
      kind: "card",
      tone: "info",
      title: "Session reading notice",
      body: "Reading reminder",
      onDismiss: () => dismissNotice("exp-reading-card"),
    });
  });
  const card = page.locator('[data-notice-key="exp-reading-card"]');
  await expect(card).toBeAttached();

  // Card lives inside `#root[aria-hidden="true"]` while modal Dialog is open,
  // so query its close button by DOM attribute rather than ARIA role.
  const cardDismiss = card.locator('button[aria-label="Dismiss"]').first();
  const btnBox = await cardDismiss.boundingBox();
  expect(btnBox).toBeTruthy();

  const hitResult = await page.evaluate(
    ({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      const dlg = document.querySelector('[role="dialog"]');
      const cardEl = document.querySelector(
        '[data-notice-key="exp-reading-card"]',
      );
      const inCard = Boolean(hit && cardEl && cardEl.contains(hit));
      const isModalSurface = Boolean(
        hit &&
        ((dlg && dlg.contains(hit)) || hit.closest(".ui-dialog-overlay")),
      );
      return {
        inCard,
        isModalSurface,
        hitClass: hit?.className ?? null,
      };
    },
    {
      x: btnBox!.x + btnBox!.width / 2,
      y: btnBox!.y + btnBox!.height / 2,
    },
  );
  expect(hitResult.inCard).toBe(false);
  expect(hitResult.isModalSurface).toBe(true);

  // Clicking at the card dismiss button coordinates hits the modal overlay/surface,
  // never dismissing the underlying persistent card.
  await page.mouse.click(
    btnBox!.x + btnBox!.width / 2,
    btnBox!.y + btnBox!.height / 2,
  );
  await expect(card).toBeAttached();
});

for (const approve of [false, true]) {
  test(`Nested confirmation closes alone on ${approve ? "approval" : "cancellation"}`, async ({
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

    const dialog = settingsDialog(page);

    await page.evaluate(async () => {
      const path = "/src/lib/confirm-channel.ts";
      const { requestConfirm } = await import(path);
      void requestConfirm({
        title: "Confirm test action",
        message: "Approve?",
        confirmLabel: "Confirm count",
        cancelLabel: "Cancel",
      }).then((value: boolean) => {
        document.documentElement.dataset.confirmed = String(value);
      });
    });
    const confirmDialog = page.getByRole("dialog", {
      name: "Confirm test action",
    });
    await expect(confirmDialog).toBeVisible();
    const confirmHandle = await confirmDialog.evaluateHandle((el) => el);

    await confirmDialog
      .getByRole("button", { name: approve ? "Confirm count" : "Cancel" })
      .click();
    await expect(confirmDialog).toHaveCount(0);
    expect(await confirmHandle.evaluate((el) => el.isConnected)).toBe(false);
    await confirmHandle.dispose();
    await expect(dialog).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute(
      "data-confirmed",
      String(approve),
    );
  });
}

// Number shortcuts click the choice synchronously. Count those clicks in
// the page so an asynchronous request cannot slip past a negative assertion.
async function pressFirstChoice(page: Page) {
  await page.evaluate(() => {
    document.documentElement.dataset.choiceClicks = "0";
    document.addEventListener(
      "click",
      (event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-turn-current="true"] button.ui-choice')
        ) {
          const { dataset } = document.documentElement;
          dataset.choiceClicks = String(Number(dataset.choiceClicks) + 1);
        }
      },
      true,
    );
  });
  await page.keyboard.press("1");
  return page.locator("html").getAttribute("data-choice-clicks");
}

test("Blocks useChoiceHotkeys while SettingsDialog is open on non-input focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const stage = await setupStageSession(page);
  try {
    await page.goto(`/session?sid=${stage.sessionId}`);
    await page.getByRole("button", { name: "Stage", exact: true }).click();
    await expect(
      page.locator('[data-turn-current="true"] button.ui-choice').first(),
    ).toBeVisible();

    await openAppSettings(page);
    const dialog = settingsDialog(page);

    const appearanceBtn = dialog.getByRole("button", {
      name: "Appearance",
      exact: true,
    });
    await appearanceBtn.focus();
    await expect(appearanceBtn).toBeFocused();
    expect(await pressFirstChoice(page)).toBe("0");
    expect(stage.submittedPayloads).toHaveLength(0);
  } finally {
    await stage.cleanup();
  }
});

for (const withToast of [false, true]) {
  test(`A choice shortcut fires once after closing Settings ${withToast ? "with" : "without"} a toast`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const stage = await setupStageSession(page);
    try {
      await page.goto(`/session?sid=${stage.sessionId}`);
      await page.getByRole("button", { name: "Stage", exact: true }).click();
      await expect(
        page.locator('[data-turn-current="true"] button.ui-choice').first(),
      ).toBeVisible();

      await openAppSettings(page);
      const dialog = settingsDialog(page);

      if (withToast) {
        await dialog
          .getByRole("button", { name: "Preferences", exact: true })
          .click();
        await armNextQuotaError(page);
        await suggestTurnUpdates(page);
        await dialog
          .getByRole("button", { name: "Apply", exact: true })
          .click();
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      const toast = page.locator(
        '[data-notice-toasts] [data-notice-kind="toast"]',
      );
      if (withToast) await expect(toast).toBeVisible();
      else await expect(toast).toHaveCount(0);

      expect(await pressFirstChoice(page)).toBe("1");
      await expect.poll(() => stage.submittedPayloads.length).toBe(1);
      expect(stage.submittedPayloads).toHaveLength(1);
      expect(JSON.stringify(stage.submittedPayloads[0])).toContain(
        "Ask about the library",
      );
    } finally {
      await stage.cleanup();
    }
  });
}
