import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import {
  ONBOARDING_VERSION,
  openAppSettings,
  seedBrowserSettings,
} from "../../../tests/e2e/helpers/player.js";

const assetsDir = fileURLToPath(
  new URL("../../../dist/web-e2e/assets", import.meta.url),
);

function sumUniqueAssets(urls: Iterable<string>, expectedOrigin: string) {
  const uniqueNames = new Set<string>();
  let jsRaw = 0;
  let jsGz = 0;
  let cssRaw = 0;
  let cssGz = 0;
  const details: Array<{ name: string; url: string; raw: number; gz: number }> =
    [];

  for (const url of urls) {
    const parsed = new URL(url);
    if (parsed.origin !== expectedOrigin) continue;
    const match = /^\/assets\/([^/]+)$/.exec(parsed.pathname);
    if (!match?.[1]) continue;
    const name = match[1];
    if (uniqueNames.has(name)) continue;
    if (!name.endsWith(".js") && !name.endsWith(".css")) continue;
    uniqueNames.add(name);
    const full = resolve(assetsDir, name);
    if (!existsSync(full)) {
      throw new Error(`Missing responded asset on disk: ${full} (from ${url})`);
    }
    const buf = readFileSync(full);
    const gz = gzipSync(buf, { level: 9 }).length;
    details.push({ name, url, raw: buf.length, gz });
    if (name.endsWith(".js")) {
      jsRaw += buf.length;
      jsGz += gz;
    } else {
      cssRaw += buf.length;
      cssGz += gz;
    }
  }
  return { jsRaw, jsGz, cssRaw, cssGz, count: uniqueNames.size, details };
}

function isAssetRequest(url: string, expectedOrigin: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.origin === expectedOrigin &&
      parsed.pathname.startsWith("/assets/") &&
      (parsed.pathname.endsWith(".js") || parsed.pathname.endsWith(".css"))
    );
  } catch {
    return false;
  }
}

async function waitForZeroPendingAssets(
  page: Page,
  getPendingCount: () => number,
) {
  await expect.poll(() => getPendingCount(), { timeout: 10_000 }).toBe(0);
  // Allow any follow-up microtask modulepreload requests triggered on settle
  await page.waitForTimeout(150);
  await expect.poll(() => getPendingCount(), { timeout: 10_000 }).toBe(0);
}

test("measure deduplicated /session cold-start and first-open-Settings assets", async ({
  page,
}, testInfo) => {
  const variant = process.env.VITE_READING_CASE ?? "unknown";
  const cleanMeasure = process.env.VITE_READING_CLEAN_MEASURE === "1";
  const baseUrl = testInfo.project.use.baseURL;
  if (!baseUrl) throw new Error("Missing project baseURL");
  const expectedOrigin = new URL(baseUrl).origin;

  const loadedUrls: string[] = [];
  let inFlightAssets = 0;

  page.on("request", (req) => {
    if (isAssetRequest(req.url(), expectedOrigin)) {
      inFlightAssets += 1;
    }
  });
  page.on("requestfinished", (req) => {
    if (isAssetRequest(req.url(), expectedOrigin)) {
      inFlightAssets = Math.max(0, inFlightAssets - 1);
    }
  });
  page.on("requestfailed", (req) => {
    if (isAssetRequest(req.url(), expectedOrigin)) {
      inFlightAssets = Math.max(0, inFlightAssets - 1);
    }
  });
  page.on("response", (res) => {
    if (
      res.status() >= 200 &&
      res.status() < 400 &&
      isAssetRequest(res.url(), expectedOrigin)
    ) {
      loadedUrls.push(res.url());
    }
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await seedBrowserSettings(page, {
    "ui.onboardedVersion": ONBOARDING_VERSION,
    "ui.locale": "en-US",
    "ui.expandTurnUpdates": false,
  });
  await page.goto("/session");
  await expect(
    page.getByRole("button", { name: /^(设置|Settings)$/ }),
  ).toBeVisible();
  await waitForZeroPendingAssets(page, () => inFlightAssets);

  const cold = sumUniqueAssets(loadedUrls, expectedOrigin);
  expect(cold.jsRaw).toBeGreaterThan(0);
  expect(cold.cssRaw).toBeGreaterThan(0);
  expect(cold.count).toBeGreaterThan(0);

  await openAppSettings(page);
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("switch", { name: "Open turn updates by default" }),
  ).toBeVisible();
  await waitForZeroPendingAssets(page, () => inFlightAssets);

  // Assert rendered variant and clean state match the requested configuration
  if (variant === "plain") {
    await expect(dialog.getByTestId("exp-reading-root")).toHaveCount(0);
    await expect(dialog.getByTestId("exp-generate-proposal")).toHaveCount(0);
    await expect(dialog).not.toHaveAttribute("data-exp-dialog-impl", /.*/);
    await expect(dialog).not.toHaveAttribute("data-slot", "dialog-content");
  } else if (variant === "native") {
    await expect(dialog.getByTestId("exp-reading-root")).toHaveAttribute(
      "data-exp-variant",
      "native",
    );
    await expect(dialog.getByTestId("exp-generate-proposal")).toHaveCount(
      cleanMeasure ? 0 : 1,
    );
  } else if (variant === "dialog-radix") {
    await expect(dialog).not.toHaveAttribute("data-slot", "dialog-content");
    if (cleanMeasure) {
      await expect(dialog.getByTestId("exp-reading-root")).toHaveCount(0);
      await expect(dialog.getByTestId("exp-generate-proposal")).toHaveCount(0);
      await expect(dialog).not.toHaveAttribute("data-exp-dialog-impl", /.*/);
    } else {
      await expect(dialog).toHaveAttribute("data-exp-dialog-impl", "radix");
      await expect(dialog.getByTestId("exp-reading-root")).toHaveAttribute(
        "data-exp-variant",
        "dialog-radix",
      );
      await expect(dialog.getByTestId("exp-generate-proposal")).toHaveCount(1);
    }
  } else if (variant === "dialog-base") {
    await expect(dialog).toHaveAttribute("data-slot", "dialog-content");
    if (cleanMeasure) {
      await expect(dialog.getByTestId("exp-reading-root")).toHaveCount(0);
      await expect(dialog.getByTestId("exp-generate-proposal")).toHaveCount(0);
      await expect(dialog).not.toHaveAttribute("data-exp-dialog-impl", /.*/);
    } else {
      await expect(dialog).toHaveAttribute("data-exp-dialog-impl", "base-ui");
      await expect(dialog.getByTestId("exp-reading-root")).toHaveAttribute(
        "data-exp-variant",
        "dialog-base",
      );
      await expect(dialog.getByTestId("exp-generate-proposal")).toHaveCount(1);
    }
  }

  const afterSettings = sumUniqueAssets(loadedUrls, expectedOrigin);
  const deltaJsRaw = afterSettings.jsRaw - cold.jsRaw;
  const deltaJsGz = afterSettings.jsGz - cold.jsGz;
  const deltaCssRaw = afterSettings.cssRaw - cold.cssRaw;
  const deltaCssGz = afterSettings.cssGz - cold.cssGz;

  const summary = {
    variant,
    cleanMeasure,
    nodeVersion: process.version,
    cold: {
      jsRaw: cold.jsRaw,
      jsGz: cold.jsGz,
      cssRaw: cold.cssRaw,
      cssGz: cold.cssGz,
      count: cold.count,
      files: cold.details,
    },
    deltaOnSettingsOpen: {
      jsRaw: deltaJsRaw,
      jsGz: deltaJsGz,
      cssRaw: deltaCssRaw,
      cssGz: deltaCssGz,
    },
    cumulative: {
      jsRaw: afterSettings.jsRaw,
      jsGz: afterSettings.jsGz,
      cssRaw: afterSettings.cssRaw,
      cssGz: afterSettings.cssGz,
      count: afterSettings.count,
      files: afterSettings.details,
    },
  };

  if (process.env.EXP_BUNDLE_REPORT_FILE) {
    const outPath = resolve(process.env.EXP_BUNDLE_REPORT_FILE);
    mkdirSync(resolve(outPath, ".."), { recursive: true });
    writeFileSync(outPath, JSON.stringify(summary, null, 2), "utf8");
  }
  await testInfo.attach("bundle-measure.json", {
    body: JSON.stringify(summary, null, 2),
    contentType: "application/json",
  });

  console.log(
    `[BUNDLE-MEASURE] variant=${variant} clean=${cleanMeasure} | cold JS=${cold.jsRaw}/${cold.jsGz} CSS=${cold.cssRaw}/${cold.cssGz} (${cold.count} files) | +Settings delta JS=+${deltaJsRaw}/+${deltaJsGz} CSS=+${deltaCssRaw}/+${deltaCssGz} | cumulative JS=${afterSettings.jsRaw}/${afterSettings.jsGz} CSS=${afterSettings.cssRaw}/${afterSettings.cssGz} (${afterSettings.count} files)`,
  );
});
