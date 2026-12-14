import { expect, test, type Locator, type Page } from "@playwright/test";
import type { SessionPlugin } from "@covel/shared";
import {
  ONBOARDING_VERSION,
  openAppSettings,
  seedBrowserSettings,
  useServerWorlds,
} from "../../../tests/e2e/helpers/player.js";

type DialogVariant = "plain" | "dialog-radix" | "dialog-base";

const readingCase = (process.env.VITE_READING_CASE ?? "") as DialogVariant | "";
if (
  readingCase !== "plain" &&
  readingCase !== "dialog-radix" &&
  readingCase !== "dialog-base"
) {
  throw new Error(
    `exp-dialog-compare.spec.ts requires VITE_READING_CASE=plain|dialog-radix|dialog-base, got ${JSON.stringify(readingCase)}`,
  );
}

const EXPECTED_IMPL: Record<DialogVariant, string | null> = {
  plain: null,
  "dialog-radix": "radix",
  "dialog-base": "base-ui",
};
const expectedImpl = EXPECTED_IMPL[readingCase];
const isInstrumentedVariant = readingCase !== "plain";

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

async function assertSettingsImpl(dialog: Locator) {
  if (expectedImpl === null) {
    await expect(dialog).not.toHaveAttribute("data-exp-dialog-impl", /.*/);
  } else {
    await expect(dialog).toHaveAttribute("data-exp-dialog-impl", expectedImpl);
  }
}

async function armNextQuotaError(page: Page, targetValue: boolean) {
  await page.evaluate((nextVal) => {
    const originalSetItem = Storage.prototype.setItem;
    let armed = true;
    Storage.prototype.setItem = function (key, value) {
      if (key === "covel:settings" && armed) {
        const parsed = JSON.parse(value) as {
          entries?: Record<string, unknown>;
        };
        if (parsed.entries?.["ui.expandTurnUpdates"] === nextVal) {
          armed = false;
          Storage.prototype.setItem = originalSetItem;
          throw new DOMException(
            "Synthetic quota failure RAW_ERR_SECRET_SENTINEL",
            "QuotaExceededError",
          );
        }
      }
      return originalSetItem.call(this, key, value);
    };
  }, targetValue);
}

async function collectModalResiduals(page: Page) {
  return page.evaluate(() => {
    const inertElements = Array.from(document.querySelectorAll("[inert]")).map(
      (el) => el.tagName.toLowerCase(),
    );
    const ariaHiddenElements = Array.from(
      document.querySelectorAll("body > [aria-hidden='true']"),
    ).map((el) => el.id || el.tagName.toLowerCase());
    const bodyStyle = getComputedStyle(document.body);
    const rootEl = document.getElementById("root");
    const rootStyle = rootEl ? getComputedStyle(rootEl) : null;
    return {
      inertElements,
      ariaHiddenElements,
      bodyPointerEvents: bodyStyle.pointerEvents,
      bodyOverflow: bodyStyle.overflow,
      rootPointerEvents: rootStyle?.pointerEvents ?? null,
    };
  });
}

async function installDialogTimelineRecorder(page: Page) {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    type TimelineEntry = {
      type: string;
      phase?: string;
      key?: string;
      defaultPrevented?: boolean;
      target?: string;
      dialogs?: Array<{
        label: string | null;
        impl: string | null;
        state: string | null;
        ariaHidden: string | null;
        inert: boolean;
        connected: boolean;
      }>;
    };
    const describe = (el: Element | null) => {
      if (!el) return "null";
      const id = el.id ? `#${el.id}` : "";
      const role = el.getAttribute("role");
      const name =
        el.getAttribute("aria-label") ??
        el.textContent?.trim().slice(0, 32) ??
        "";
      return `${el.tagName.toLowerCase()}${id}[role=${role ?? ""}][name=${name}]`;
    };
    const snapshotDialogs = () =>
      Array.from(
        document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
      ).map((dlg) => ({
        label:
          dlg.getAttribute("aria-label") ??
          (dlg.getAttribute("aria-labelledby")
            ? (document.getElementById(dlg.getAttribute("aria-labelledby")!)
                ?.textContent ?? null)
            : null),
        impl: dlg.getAttribute("data-exp-dialog-impl"),
        state: dlg.getAttribute("data-state"),
        ariaHidden: dlg.getAttribute("aria-hidden"),
        inert: dlg.hasAttribute("inert"),
        connected: dlg.isConnected,
      }));
    const log: TimelineEntry[] = [];
    (
      window as unknown as { __EXP_TIMELINE__: TimelineEntry[] }
    ).__EXP_TIMELINE__ = log;

    document.addEventListener(
      "focusin",
      (event) => {
        log.push({
          type: "focusin",
          target: describe(
            event.target instanceof Element ? event.target : null,
          ),
          dialogs: snapshotDialogs(),
        });
      },
      true,
    );
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") {
          log.push({
            type: "keydown",
            phase: "capture",
            key: event.key,
            defaultPrevented: event.defaultPrevented,
            target: describe(document.activeElement),
            dialogs: snapshotDialogs(),
          });
        }
      },
      true,
    );
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        log.push({
          type: "keydown",
          phase: "bubble",
          key: event.key,
          defaultPrevented: event.defaultPrevented,
          target: describe(document.activeElement),
          dialogs: snapshotDialogs(),
        });
      }
    });
    window.addEventListener(
      "pointerdown",
      (event) => {
        log.push({
          type: "pointerdown",
          phase: "capture",
          defaultPrevented: event.defaultPrevented,
          target: describe(
            event.target instanceof Element ? event.target : null,
          ),
        });
      },
      true,
    );
    window.addEventListener(
      "click",
      (event) => {
        log.push({
          type: "click",
          phase: "capture",
          defaultPrevented: event.defaultPrevented,
          target: describe(
            event.target instanceof Element ? event.target : null,
          ),
        });
      },
      true,
    );
  });
}

async function readTimeline(page: Page) {
  return page.evaluate(
    () =>
      (window as unknown as { __EXP_TIMELINE__?: unknown[] })
        .__EXP_TIMELINE__ ?? [],
  );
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

test.describe(`Dialog comparison suite (${readingCase} -> ${expectedImpl ?? "plain"})`, () => {
  if (isInstrumentedVariant) {
    test("1a. Order A: Dialog opened before QuotaExceededError Toast allows fast copy and dismiss", async ({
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
      await assertSettingsImpl(dialog);

      await armNextQuotaError(page, true);
      await dialog.getByTestId("exp-generate-proposal").click();
      await dialog.getByTestId("exp-apply-proposal").click();
      await expect(dialog.getByTestId("exp-status")).toHaveText("failed");

      const toast = page.locator(
        '[data-notice-toasts] [data-notice-kind="toast"]',
      );
      await expect(toast).toBeVisible();
      await expect(toast).toContainText("Could not save setting");
      await expect(toast).toContainText("quota_exceeded");
      await expect(toast).not.toContainText("RAW_ERR_SECRET_SENTINEL");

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

      const t0 = Date.now();
      await toast.getByRole("button", { name: "Dismiss" }).click();
      await expect(toast).toHaveCount(0);
      expect(Date.now() - t0).toBeLessThan(2_000);
      await expect(dialog).toBeVisible();
    });

    test("1b. Order B: Toast visible before reopening Dialog still allows fresh copy and dismiss", async ({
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
      await assertSettingsImpl(dialog);

      await armNextQuotaError(page, true);
      await dialog.getByTestId("exp-generate-proposal").click();
      await dialog.getByTestId("exp-apply-proposal").click();
      const toast = page.locator(
        '[data-notice-toasts] [data-notice-kind="toast"]',
      );
      await expect(toast).toBeVisible();

      // Explicitly reset clipboard dataset markers before reopening Settings
      await page.evaluate(() => {
        document.documentElement.dataset.expClipboardText = "";
        document.documentElement.dataset.expClipboardCopies = "0";
      });

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(toast).toBeVisible();

      await openAppSettings(page);
      const reopened = settingsDialog(page);
      await assertSettingsImpl(reopened);
      await expect(toast).toBeVisible();

      await toast.getByRole("button", { name: "Copy detail" }).click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-exp-clipboard-copies",
        "1",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-exp-clipboard-text",
        /quota_exceeded/,
      );

      await toast.getByRole("button", { name: "Dismiss" }).click();
      await expect(toast).toHaveCount(0);
      await expect(reopened).toBeVisible();
    });

    test("1c. Persistent card stays occluded beneath modal overlay at card button coordinates", async ({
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
      await assertSettingsImpl(dialog);

      await dialog.getByTestId("exp-push-persistent-card").click();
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
  }

  test("2a. Nested ConfirmHost focuses Cancel and closes alone on single Escape", async ({
    page,
  }) => {
    await installDialogTimelineRecorder(page);
    await page.addInitScript(() => {
      if (window !== window.top) return;
      let calls = 0;
      window.confirm = () => {
        calls += 1;
        document.documentElement.dataset.expNativeConfirmCalls = String(calls);
        return true;
      };
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": "en-US",
      "ui.expandTurnUpdates": false,
    });
    await page.goto("/session");
    await openAppSettings(page);

    const dialog = settingsDialog(page);
    await assertSettingsImpl(dialog);

    let confirmDialog: Locator;
    if (isInstrumentedVariant) {
      await dialog.getByTestId("exp-open-confirm").click();
      confirmDialog = page.getByRole("dialog", { name: "Confirm test action" });
    } else {
      await dialog
        .getByRole("button", { name: "Import, backup & reset", exact: true })
        .click();
      await dialog
        .getByTestId("settings-reset-section")
        .getByRole("button", { name: "Reset all settings" })
        .click();
      confirmDialog = page.getByRole("dialog", { name: "Reset all settings" });
    }

    await expect(confirmDialog).toBeVisible();
    const nativeConfirmCount = await page.evaluate(() =>
      Number(document.documentElement.dataset.expNativeConfirmCalls ?? "0"),
    );
    expect(nativeConfirmCount).toBe(0);
    await expect(
      confirmDialog.getByRole("button", { name: "Cancel" }),
    ).toBeFocused();

    await page.keyboard.press("Escape");
    const timeline = await readTimeline(page);
    console.log(
      `[EXP-2A-TIMELINE impl=${expectedImpl ?? "plain"}] ${JSON.stringify(timeline.slice(-10))}`,
    );

    await expect(confirmDialog).toHaveCount(0);
    await expect(dialog).toBeVisible();
    if (isInstrumentedVariant) {
      await expect(dialog.getByTestId("exp-confirm-count")).toHaveText("0");
    }

    const focusInsideSettings = await page.evaluate(() => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
      const settingsEl = dialogs.find((d) =>
        d.textContent?.includes("Settings"),
      );
      return Boolean(
        settingsEl &&
        document.activeElement instanceof Node &&
        settingsEl.contains(document.activeElement),
      );
    });
    expect(focusInsideSettings).toBe(true);
  });

  if (isInstrumentedVariant) {
    test("2b. Nested ConfirmHost explicit Cancel disconnects ConfirmHost without incrementing", async ({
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
      await assertSettingsImpl(dialog);
      await dialog.getByTestId("exp-open-confirm").click();
      const confirmDialog = page.getByRole("dialog", {
        name: "Confirm test action",
      });
      await expect(confirmDialog).toBeVisible();
      const confirmHandle = await confirmDialog.evaluateHandle((el) => el);

      await confirmDialog.getByRole("button", { name: "Cancel" }).click();
      await expect(confirmDialog).toHaveCount(0);
      expect(await confirmHandle.evaluate((el) => el.isConnected)).toBe(false);
      await confirmHandle.dispose();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId("exp-confirm-count")).toHaveText("0");
    });

    test("2c. Nested ConfirmHost explicit Confirm increments once and disconnects ConfirmHost", async ({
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
      await assertSettingsImpl(dialog);
      await dialog.getByTestId("exp-open-confirm").click();
      const confirmDialog = page.getByRole("dialog", {
        name: "Confirm test action",
      });
      await expect(confirmDialog).toBeVisible();
      const confirmHandle = await confirmDialog.evaluateHandle((el) => el);

      await confirmDialog
        .getByRole("button", { name: "Confirm count" })
        .click();
      await expect(confirmDialog).toHaveCount(0);
      expect(await confirmHandle.evaluate((el) => el.isConnected)).toBe(false);
      await confirmHandle.dispose();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId("exp-confirm-count")).toHaveText("1");
    });

    test("2d. Remounting open SettingsDialog swaps DOM cleanly, stays interactive, and leaves zero residuals", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await seedBrowserSettings(page, {
        "ui.onboardedVersion": ONBOARDING_VERSION,
        "ui.locale": "en-US",
        "ui.expandTurnUpdates": false,
      });
      await page.goto("/session");
      const baselineResiduals = await collectModalResiduals(page);

      await openAppSettings(page);
      const dialog = settingsDialog(page);
      await assertSettingsImpl(dialog);
      const oldDialogHandle = await dialog.evaluateHandle((el) => el);

      await dialog.getByTestId("exp-remount-dialog").click();
      await expect(dialog).toHaveCount(1);
      await expect(dialog).toBeVisible();
      await assertSettingsImpl(dialog);
      expect(await oldDialogHandle.evaluate((el) => el.isConnected)).toBe(
        false,
      );
      await oldDialogHandle.dispose();

      // Verify remounted dialog stays interactive
      const targetSwitch = dialog.getByRole("switch", {
        name: "Open turn updates by default",
      });
      await targetSwitch.click();
      await expect(targetSwitch).toHaveAttribute("aria-checked", "true");

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      expect(await collectModalResiduals(page)).toEqual(baselineResiduals);
    });

    test("3a. Desktop ServerStatusOverlay auto-focuses, accepts Restart click over Dialog, and recovers cleanly", async ({
      browser,
    }) => {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
      });
      const baseUrl = test.info().project.use.baseURL;

      await context.addInitScript((onboardingVersion: number) => {
        if (window !== window.top) return;
        const statusHandlers = new Set<(payload: unknown) => void>();
        let restartCalls = 0;
        const pendingRestarts: Array<(res: unknown) => void> = [];
        let bundle = {
          schemaVersion: 2,
          revision: 1,
          savedAt: "2026-12-14T00:00:00.000Z",
          entries: {
            "ui.onboardedVersion": onboardingVersion,
            "ui.locale": "en-US",
            "ui.expandTurnUpdates": false,
          } as Record<string, unknown>,
        };

        const covelIpc = {
          isDesktop: true as const,
          platform: "linux" as const,
          appVersion: "0.0.0-test",
          send: () => true,
          invoke: async (channel: string, payload?: unknown) => {
            if (channel === "covel:get-info") {
              return {
                version: "0.0.0-test",
                platform: "linux",
                isDev: false,
                covelHome: "/tmp/covel-exp-home",
                dataRoot: "/tmp/covel-exp-data",
                logsDir: "/tmp/covel-exp-logs",
                dbPath: "/tmp/covel-exp-home/covel.db",
                configTomlPath: "/tmp/covel-exp-home/config.toml",
                llmTomlPath: "/tmp/covel-exp-home/llm.toml",
                keysEnvPath: "/tmp/covel-exp-home/keys.env",
                serverPort: 3101,
              };
            }
            if (channel === "covel:settings:load")
              return structuredClone(bundle);
            if (channel === "covel:settings:save") {
              const req = (payload ?? {}) as {
                entries?: Record<string, unknown>;
              };
              bundle = {
                schemaVersion: 2,
                revision: bundle.revision + 1,
                savedAt: "2026-12-14T00:00:01.000Z",
                entries: structuredClone(req.entries ?? {}),
              };
              return {
                ok: true,
                revision: bundle.revision,
                bundle: structuredClone(bundle),
              };
            }
            if (channel === "covel:settings:archived") return null;
            if (channel === "covel:keys:load") return {};
            if (channel === "covel:keys:save") return { ok: true };
            if (channel === "covel:restart-server") {
              restartCalls += 1;
              document.documentElement.dataset.expRestartCalls =
                String(restartCalls);
              return await new Promise((resolve) => {
                pendingRestarts.push(resolve);
              });
            }
            return null;
          },
          on: (channel: string, handler: (payload: unknown) => void) => {
            if (channel === "covel:server:status") {
              statusHandlers.add(handler);
              document.documentElement.dataset.expIpcStatusReady = "1";
            }
            return () => {
              if (channel === "covel:server:status") {
                statusHandlers.delete(handler);
              }
            };
          },
        };

        Object.defineProperty(window, "covelIpc", {
          configurable: true,
          value: covelIpc,
        });
        window.addEventListener("covel-exp-server-status", (event) => {
          const detail = (event as CustomEvent<unknown>).detail;
          for (const handler of [...statusHandlers]) handler(detail);
        });
        window.addEventListener("covel-exp-restart-resolve", (event) => {
          const detail = (event as CustomEvent<unknown>).detail;
          pendingRestarts.shift()?.(detail);
        });
      }, ONBOARDING_VERSION);

      const page = await context.newPage();
      await installDialogTimelineRecorder(page);
      try {
        await page.goto(`${baseUrl}/session`);
        await expect(page.locator("html")).toHaveAttribute(
          "data-exp-ipc-status-ready",
          "1",
        );
        const baselineResiduals = await collectModalResiduals(page);

        await openAppSettings(page);
        const dialog = settingsDialog(page);
        await assertSettingsImpl(dialog);

        // Emit down WITHOUT manually calling restartButton.focus()
        await page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent("covel-exp-server-status", {
              detail: { state: "down", attempts: 3 },
            }),
          );
        });

        const statusOverlay = page.locator(
          '[data-global-overlay][data-server-state="down"]',
        );
        await expect(statusOverlay).toBeVisible();
        const restartButton = statusOverlay.getByRole("button", {
          name: "Restart server",
        });
        await expect(restartButton).toBeVisible();
        await expect(restartButton).toBeEnabled();
        await expect(restartButton).toBeFocused();

        await page.keyboard.press("Tab");
        await expect(restartButton).toBeFocused();

        await restartButton.click();
        await expect(page.locator("html")).toHaveAttribute(
          "data-exp-restart-calls",
          "1",
        );
        const reloadOverlay = page.locator(
          '[data-global-overlay][role="alert"]',
        );
        await expect(reloadOverlay).toBeVisible();
        await expect(reloadOverlay).toContainText("Restarting server");

        await page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent("covel-exp-restart-resolve", {
              detail: { ok: false, error: "Simulated restart failure" },
            }),
          );
        });
        await expect(reloadOverlay).toHaveCount(0);
        await expect(
          statusOverlay.getByText("Simulated restart failure"),
        ).toBeVisible();
        await expect(restartButton).toBeEnabled();

        await page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent("covel-exp-server-status", {
              detail: { state: "up" },
            }),
          );
        });
        await expect(statusOverlay).toHaveCount(0);

        const dialogSurvivedRestartClick = await dialog.isVisible();
        const timeline = await readTimeline(page);
        console.log(
          `[EXP-3A] impl=${expectedImpl} restartReachable=true dialogSurvivedRestartClick=${dialogSurvivedRestartClick} events=${JSON.stringify(timeline.slice(-6))}`,
        );

        if (dialogSurvivedRestartClick) {
          await page.keyboard.press("Escape");
          await expect(dialog).toBeHidden();
        }
        expect(await collectModalResiduals(page)).toEqual(baselineResiduals);

        // Verify page trigger works after overlays & dialogs closed
        await openAppSettings(page);
        await expect(dialog).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      } finally {
        await context.close();
      }
    });

    test("3b. Desktop ServerStatusOverlay down -> up without clicking Restart preserves open Dialog", async ({
      browser,
    }) => {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
      });
      const baseUrl = test.info().project.use.baseURL;

      await context.addInitScript((onboardingVersion: number) => {
        if (window !== window.top) return;
        const statusHandlers = new Set<(payload: unknown) => void>();
        const bundle = {
          schemaVersion: 2,
          revision: 1,
          savedAt: "2026-12-14T00:00:00.000Z",
          entries: {
            "ui.onboardedVersion": onboardingVersion,
            "ui.locale": "en-US",
            "ui.expandTurnUpdates": false,
          } as Record<string, unknown>,
        };
        const covelIpc = {
          isDesktop: true as const,
          platform: "linux" as const,
          appVersion: "0.0.0-test",
          send: () => true,
          invoke: async (channel: string) => {
            if (channel === "covel:settings:load")
              return structuredClone(bundle);
            if (channel === "covel:settings:archived") return null;
            if (channel === "covel:keys:load") return {};
            return {};
          },
          on: (channel: string, handler: (payload: unknown) => void) => {
            if (channel === "covel:server:status") {
              statusHandlers.add(handler);
              document.documentElement.dataset.expIpcStatusReady = "1";
            }
            return () => {
              if (channel === "covel:server:status") {
                statusHandlers.delete(handler);
              }
            };
          },
        };
        Object.defineProperty(window, "covelIpc", {
          configurable: true,
          value: covelIpc,
        });
        window.addEventListener("covel-exp-server-status", (event) => {
          const detail = (event as CustomEvent<unknown>).detail;
          for (const handler of [...statusHandlers]) handler(detail);
        });
      }, ONBOARDING_VERSION);

      const page = await context.newPage();
      try {
        await page.goto(`${baseUrl}/session`);
        await expect(page.locator("html")).toHaveAttribute(
          "data-exp-ipc-status-ready",
          "1",
        );
        const baselineResiduals = await collectModalResiduals(page);

        await openAppSettings(page);
        const dialog = settingsDialog(page);
        await assertSettingsImpl(dialog);

        await page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent("covel-exp-server-status", {
              detail: { state: "down", attempts: 1 },
            }),
          );
        });
        const statusOverlay = page.locator(
          '[data-global-overlay][data-server-state="down"]',
        );
        await expect(statusOverlay).toBeVisible();

        await page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent("covel-exp-server-status", {
              detail: { state: "up" },
            }),
          );
        });
        await expect(statusOverlay).toHaveCount(0);
        await expect(dialog).toBeVisible();

        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        expect(await collectModalResiduals(page)).toEqual(baselineResiduals);
      } finally {
        await context.close();
      }
    });
  }

  test("4a. Coarse touch viewport never focuses settings-search on open", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
    });
    const baseUrl = test.info().project.use.baseURL;
    const page = await context.newPage();
    await installDialogTimelineRecorder(page);
    try {
      await seedBrowserSettings(page, {
        "ui.onboardedVersion": ONBOARDING_VERSION,
        "ui.locale": "en-US",
      });
      await page.goto(`${baseUrl}/session`);
      const isCoarse = await page.evaluate(
        () => window.matchMedia?.("(pointer: coarse)")?.matches ?? false,
      );
      expect(isCoarse).toBe(true);

      const menuTrigger = page.getByRole("button", {
        name: /^(主导航|Primary)$/,
        exact: true,
      });
      await menuTrigger.tap();
      await page
        .getByRole("dialog", { name: /^(主导航|Primary)$/ })
        .getByRole("button", { name: /^(设置|Settings)$/ })
        .tap();

      const dialog = settingsDialog(page);
      await expect(dialog).toBeVisible();
      await assertSettingsImpl(dialog);
      await page.waitForTimeout(100);

      const timeline = (await readTimeline(page)) as Array<{
        type?: string;
        target?: string;
      }>;
      const focusTargets = timeline
        .filter((e) => e.type === "focusin")
        .map((e) => e.target ?? "");
      console.log(
        `[EXP-4A impl=${expectedImpl ?? "plain"}] focusin=${JSON.stringify(focusTargets)}`,
      );
      expect(focusTargets.some((t) => t.includes("#settings-search"))).toBe(
        false,
      );
    } finally {
      await context.close();
    }
  });

  test("4b. Coarse touch viewport post-close focus after unmounted mobile Primary menu", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
    });
    const baseUrl = test.info().project.use.baseURL;
    const page = await context.newPage();
    await installDialogTimelineRecorder(page);
    try {
      await seedBrowserSettings(page, {
        "ui.onboardedVersion": ONBOARDING_VERSION,
        "ui.locale": "en-US",
      });
      await page.goto(`${baseUrl}/session`);

      const menuTrigger = page.getByRole("button", {
        name: /^(主导航|Primary)$/,
        exact: true,
      });
      await menuTrigger.tap();
      await page
        .getByRole("dialog", { name: /^(主导航|Primary)$/ })
        .getByRole("button", { name: /^(设置|Settings)$/ })
        .tap();

      const dialog = settingsDialog(page);
      await expect(dialog).toBeVisible();
      await assertSettingsImpl(dialog);

      await dialog.locator('[data-slot="dialog-close"]').tap();
      await expect(dialog).toBeHidden();

      const timeline = await readTimeline(page);
      const focusAfterClose = await page.evaluate(() => ({
        tag: document.activeElement?.tagName.toLowerCase() ?? null,
        ariaLabel: document.activeElement?.getAttribute("aria-label") ?? null,
      }));
      console.log(
        `[EXP-4B impl=${expectedImpl ?? "plain"}] focusAfterClose=${JSON.stringify(focusAfterClose)} timeline=${JSON.stringify(timeline.slice(-6))}`,
      );
      await expect(menuTrigger).toBeFocused();
    } finally {
      await context.close();
    }
  });

  test("4c. Desktop surviving trigger regains focus on Escape and Close button", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await seedBrowserSettings(page, {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": "en-US",
    });
    await page.goto("/session");

    const desktopTrigger = page
      .getByRole("navigation", { name: /^(主导航|Primary)$/ })
      .getByRole("button", { name: /^(设置|Settings)$/ });
    await expect(desktopTrigger).toBeVisible();

    await desktopTrigger.focus();
    await desktopTrigger.click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await assertSettingsImpl(dialog);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(desktopTrigger).toBeFocused();

    await desktopTrigger.click();
    await expect(dialog).toBeVisible();
    await dialog.locator('[data-slot="dialog-close"]').click();
    await expect(dialog).toBeHidden();
    await expect(desktopTrigger).toBeFocused();
  });

  if (isInstrumentedVariant) {
    test("5a. Blocks useChoiceHotkeys while SettingsDialog is open on non-input focus", async ({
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
        await assertSettingsImpl(dialog);

        const appearanceBtn = dialog.getByRole("button", {
          name: "Appearance",
          exact: true,
        });
        await appearanceBtn.focus();
        await expect(appearanceBtn).toBeFocused();
        await page.keyboard.press("1");
        await page.waitForTimeout(400);
        expect(stage.submittedPayloads).toHaveLength(0);
      } finally {
        await stage.cleanup();
      }
    });

    test("5b. useChoiceHotkeys fires exact choice payload once after closing SettingsDialog without Toast", async ({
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
        await assertSettingsImpl(dialog);

        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(
          page.locator('[data-notice-toasts] [data-notice-kind="toast"]'),
        ).toHaveCount(0);

        await page.keyboard.press("1");
        await expect.poll(() => stage.submittedPayloads.length).toBe(1);
        await page.waitForTimeout(400);
        expect(stage.submittedPayloads).toHaveLength(1);
        expect(JSON.stringify(stage.submittedPayloads[0])).toContain(
          "Ask about the library",
        );
      } finally {
        await stage.cleanup();
      }
    });

    test("5c. useChoiceHotkeys fires exact choice payload once after closing SettingsDialog with Toast visible", async ({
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
        await assertSettingsImpl(dialog);

        await dialog
          .getByRole("button", { name: "Preferences", exact: true })
          .click();
        await armNextQuotaError(page, true);
        await dialog.getByTestId("exp-generate-proposal").click();
        await dialog.getByTestId("exp-apply-proposal").click();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(
          page.locator('[data-notice-toasts] [data-notice-kind="toast"]'),
        ).toBeVisible();

        await page.keyboard.press("1");
        await expect.poll(() => stage.submittedPayloads.length).toBe(1);
        await page.waitForTimeout(400);
        expect(stage.submittedPayloads).toHaveLength(1);
        expect(JSON.stringify(stage.submittedPayloads[0])).toContain(
          "Ask about the library",
        );
      } finally {
        await stage.cleanup();
      }
    });

    test("6. Renders cleanly across 5 built-in theme/scheme combos + zh-CN locale after animation settle", async ({
      browser,
    }) => {
      const matrix: ReadonlyArray<{
        appearance: string;
        scheme: "light" | "dark";
        locale: "en-US" | "zh-CN";
        titlePattern: RegExp;
      }> = [
        {
          appearance: "book",
          scheme: "light",
          locale: "en-US",
          titlePattern: /^Settings$/,
        },
        {
          appearance: "book",
          scheme: "dark",
          locale: "en-US",
          titlePattern: /^Settings$/,
        },
        {
          appearance: "stage",
          scheme: "dark",
          locale: "en-US",
          titlePattern: /^Settings$/,
        },
        {
          appearance: "nocturne",
          scheme: "dark",
          locale: "en-US",
          titlePattern: /^Settings$/,
        },
        {
          appearance: "aurora",
          scheme: "dark",
          locale: "en-US",
          titlePattern: /^Settings$/,
        },
        {
          appearance: "book",
          scheme: "light",
          locale: "zh-CN",
          titlePattern: /^设置$/,
        },
      ];
      const baseUrl = test.info().project.use.baseURL;

      for (const combo of matrix) {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 900 },
        });
        const page = await context.newPage();
        try {
          await seedBrowserSettings(page, {
            "ui.onboardedVersion": ONBOARDING_VERSION,
            "ui.locale": combo.locale,
            "ui.appearance": combo.appearance,
            "ui.scheme": combo.scheme,
          });
          await page.goto(`${baseUrl}/session`);
          await expect(page.locator("html")).toHaveAttribute(
            "data-theme",
            combo.appearance,
          );
          await expect(page.locator("html")).toHaveAttribute(
            "data-scheme",
            combo.scheme,
          );

          await openAppSettings(page);
          const dialog = settingsDialog(page);
          await assertSettingsImpl(dialog);

          // Wait for finite CSS animations on Dialog and Overlay (skip infinite theme animations)
          await page.evaluate(async () => {
            const targets = Array.from(
              document.querySelectorAll('[role="dialog"], .ui-dialog-overlay'),
            );
            const animations = targets.flatMap((el) => el.getAnimations());
            await Promise.all(
              animations
                .filter((anim) =>
                  Number.isFinite(
                    anim.effect?.getComputedTiming().iterations ?? 1,
                  ),
                )
                .map((anim) => anim.finished.catch(() => undefined)),
            );
          });

          const overlay = page.locator(".ui-dialog-overlay");
          const closeBtn = dialog.locator('[data-slot="dialog-close"]');
          const title = dialog.getByRole("heading", {
            name: combo.titlePattern,
            level: 2,
          });

          await expect(overlay).toBeVisible();
          await expect(closeBtn).toBeVisible();
          await expect(title).toBeVisible();

          const [dlgBox, closeBox, metrics] = await Promise.all([
            dialog.boundingBox(),
            closeBtn.boundingBox(),
            title.evaluate((el) => {
              const range = document.createRange();
              range.selectNodeContents(el);
              const rect = range.getBoundingClientRect();
              const header = el.parentElement;
              const headerStyle = header ? getComputedStyle(header) : null;
              const closeEl = el
                .closest('[role="dialog"]')
                ?.querySelector('[data-slot="dialog-close"]');
              const closeStyle = closeEl ? getComputedStyle(closeEl) : null;
              return {
                titleRect: {
                  x: rect.x,
                  y: rect.y,
                  width: rect.width,
                  height: rect.height,
                },
                headerPaddingInlineEnd: headerStyle?.paddingInlineEnd ?? null,
                closeOpacity: closeStyle?.opacity ?? null,
                closeColor: closeStyle?.color ?? null,
                closeBg: closeStyle?.backgroundColor ?? null,
              };
            }),
          ]);
          console.log(
            `[EXP-6 impl=${expectedImpl} ${combo.appearance}/${combo.scheme}/${combo.locale}] paddingInlineEnd=${metrics.headerPaddingInlineEnd} closeOpacity=${metrics.closeOpacity}`,
          );
          expect(dlgBox && dlgBox.width > 300 && dlgBox.height > 200).toBe(
            true,
          );
          expect(
            closeBox && closeBox.width >= 30 && closeBox.height >= 30,
          ).toBeTruthy();
          expect(metrics.titleRect.width).toBeGreaterThan(0);
          expect(Number(metrics.closeOpacity ?? "0")).toBeGreaterThan(0.5);
          expect(metrics.closeColor).not.toBe("rgba(0, 0, 0, 0)");

          const overlaps =
            closeBox!.x < metrics.titleRect.x + metrics.titleRect.width &&
            closeBox!.x + closeBox!.width > metrics.titleRect.x &&
            closeBox!.y < metrics.titleRect.y + metrics.titleRect.height &&
            closeBox!.y + closeBox!.height > metrics.titleRect.y;
          expect(overlaps).toBe(false);

          await closeBtn.click();
          await expect(dialog).toBeHidden();
        } finally {
          await context.close();
        }
      }
    });
  }
});
