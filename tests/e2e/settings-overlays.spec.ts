import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  ONBOARDING_VERSION,
  openAppSettings,
  seedBrowserSettings,
} from "./helpers/player.js";

function settingsDialog(page: Page): Locator {
  return page.getByRole("dialog", { name: /^(Settings|设置)$/ });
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

test("Reopened Settings stays interactive and restores page input on close", async ({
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

  const oldDialogHandle = await dialog.evaluateHandle((el) => el);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await openAppSettings(page);
  await expect(dialog).toHaveCount(1);
  await expect(dialog).toBeVisible();

  expect(await oldDialogHandle.evaluate((el) => el.isConnected)).toBe(false);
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

async function mockDesktop(page: Page) {
  await page.addInitScript((onboardingVersion: number) => {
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
        if (channel === "covel:settings:load") return structuredClone(bundle);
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
}
test("Desktop overlay restores Settings after server recovery and a failed restart", async ({
  page,
}) => {
  await mockDesktop(page);
  await page.goto("/session");
  await expect(page.locator("html")).toHaveAttribute(
    "data-exp-ipc-status-ready",
    "1",
  );
  const baselineResiduals = await collectModalResiduals(page);
  const dialog = settingsDialog(page);
  const statusOverlay = page.locator(
    '[data-global-overlay][data-server-state="down"]',
  );

  for (const restart of [false, true]) {
    await openAppSettings(page);

    // Emit down WITHOUT manually calling restartButton.focus()
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("covel-exp-server-status", {
          detail: { state: "down", attempts: 3 },
        }),
      );
    });

    await expect(statusOverlay).toBeVisible();
    if (restart) {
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
      const reloadOverlay = page.locator('[data-global-overlay][role="alert"]');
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
    }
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
    await openAppSettings(page);
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  }
});

test("Renders cleanly across 5 built-in theme/scheme combos + zh-CN locale after animation settle", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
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

  let booted = false;
  for (const combo of matrix) {
    const entries = {
      "ui.onboardedVersion": ONBOARDING_VERSION,
      "ui.locale": combo.locale,
      "ui.appearance": combo.appearance,
      "ui.scheme": combo.scheme,
    };
    if (!booted) {
      await seedBrowserSettings(page, entries);
      await page.goto("/session");
      booted = true;
    } else {
      await page.evaluate((nextEntries) => {
        localStorage.setItem(
          "covel:settings",
          JSON.stringify({
            schemaVersion: 2,
            revision: 1,
            savedAt: "2026-01-01T00:00:00.000Z",
            entries: nextEntries,
          }),
        );
      }, entries);
      await page.reload();
    }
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

    // Wait for finite CSS animations on Dialog and Overlay (skip infinite theme animations)
    await page.evaluate(async () => {
      const targets = Array.from(
        document.querySelectorAll('[role="dialog"], .ui-dialog-overlay'),
      );
      const animations = targets.flatMap((el) => el.getAnimations());
      await Promise.all(
        animations
          .filter((anim) =>
            Number.isFinite(anim.effect?.getComputedTiming().iterations ?? 1),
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
          closeOpacity: closeStyle?.opacity ?? null,
          closeColor: closeStyle?.color ?? null,
        };
      }),
    ]);
    expect(dlgBox && dlgBox.width > 300 && dlgBox.height > 200).toBe(true);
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
  }
});
