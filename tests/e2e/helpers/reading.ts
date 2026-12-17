import { expect, type Page } from "@playwright/test";

/** Use the same proposal boundary as a caller. Only the player can approve. */
export async function suggestTurnUpdates(page: Page) {
  const toggle = page.getByRole("switch", {
    name: "Open turn updates by default",
  });
  const result = await page.evaluate(
    async (value) => {
      const path = "/src/settings/reading-proposal/reading-setting-widget.tsx";
      const { proposeReadingChange } = await import(path);
      return proposeReadingChange({ value, requestId: crypto.randomUUID() });
    },
    !(await toggle.isChecked()),
  );
  expect(result).toMatchObject({ accepted: true, status: "pending" });
}

export async function armNextQuotaError(page: Page) {
  await page.evaluate(() => {
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "covel:settings") {
        const parsed = JSON.parse(value) as {
          entries?: Record<string, unknown>;
        };
        if (parsed.entries?.["ui.expandTurnUpdates"] === true) {
          Storage.prototype.setItem = originalSetItem;
          throw new DOMException(
            "Synthetic quota failure RAW_ERR_SECRET_SENTINEL",
            "QuotaExceededError",
          );
        }
      }
      return originalSetItem.call(this, key, value);
    };
  });
}
