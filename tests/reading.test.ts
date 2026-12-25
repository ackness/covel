import assert from "node:assert/strict";
import { test } from "node:test";
import { VISIBLE_LIMITS, parseVisibleMessages, readReadingPrefs, setReadingPref, visibleWindow } from "../web/shared/reading.ts";
import {
  applySettings,
  backupSettings,
  collectSettings,
  exportSettingsJson,
  parseSettingsJson,
  resetSettings,
  restoreSettingsBackup,
  type StoreLike,
} from "../web/shared/settings-data.ts";

function memoryStore(initial: Record<string, string> = {}): StoreLike & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

test("reading preferences defaults, parsing, and persistence", () => {
  const store = memoryStore();
  assert.deepEqual(readReadingPrefs(store), { streamText: true, updatesOpen: false, visibleMessages: "all" });

  for (const limit of VISIBLE_LIMITS) {
    assert.equal(parseVisibleMessages(limit), limit);
    assert.equal(parseVisibleMessages(String(limit)), limit);
  }
  for (const bad of [null, undefined, "", "none", "5", 5, 0, -10, 999, 10.5, NaN, true, {}]) {
    assert.equal(parseVisibleMessages(bad), undefined, `must reject ${String(bad)}`);
  }

  // Invalid stored values fall back cleanly to defaults.
  const corrupt = memoryStore({ streamText: "maybe", updatesOpen: "yes", visibleMessages: "999" });
  assert.deepEqual(readReadingPrefs(corrupt), { streamText: true, updatesOpen: false, visibleMessages: "all" });

  setReadingPref("streamText", false, store);
  setReadingPref("updatesOpen", true, store);
  setReadingPref("visibleMessages", 20, store);
  assert.deepEqual(readReadingPrefs(store), { streamText: false, updatesOpen: true, visibleMessages: 20 });
  assert.equal(store.getItem("streamText"), "0");
  assert.equal(store.getItem("updatesOpen"), "1");
  assert.equal(store.getItem("visibleMessages"), "20");

  setReadingPref("streamText", true, store);
  setReadingPref("updatesOpen", false, store);
  setReadingPref("visibleMessages", "all", store);
  assert.deepEqual(readReadingPrefs(store), { streamText: true, updatesOpen: false, visibleMessages: "all" });
});

test("visibleWindow slices latest messages and expands cleanly with extra", () => {
  assert.deepEqual(visibleWindow(0, 10), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(5, 10), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(10, 10), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(25, "all"), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(25, 10), { start: 15, hidden: 15 });
  assert.deepEqual(visibleWindow(25, 10, 10), { start: 5, hidden: 5 });
  assert.deepEqual(visibleWindow(25, 10, 20), { start: 0, hidden: 0 });
  assert.deepEqual(visibleWindow(25, 10, -5), { start: 15, hidden: 15 });
});

test("A5 settings export, import, backup, reset, and restore round-trip reading preferences", () => {
  const store = memoryStore();
  setReadingPref("streamText", false, store);
  setReadingPref("updatesOpen", true, store);
  setReadingPref("visibleMessages", 10, store);

  const exported = exportSettingsJson(store);
  const parsed = parseSettingsJson(exported);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.settings.streamText, false);
  assert.equal(parsed.settings.updatesOpen, true);
  assert.equal(parsed.settings.visibleMessages, 10);

  // Backup -> mutate -> reset -> restore recovers exact reading preferences.
  backupSettings(store);
  applySettings({ streamText: true, updatesOpen: false, visibleMessages: 50 }, store);
  assert.deepEqual(readReadingPrefs(store), { streamText: true, updatesOpen: false, visibleMessages: 50 });

  resetSettings(store);
  assert.deepEqual(collectSettings(store), {});
  assert.deepEqual(readReadingPrefs(store), { streamText: true, updatesOpen: false, visibleMessages: "all" });

  const restored = restoreSettingsBackup(store);
  assert.equal(restored.ok, true);
  assert.deepEqual(readReadingPrefs(store), { streamText: false, updatesOpen: true, visibleMessages: 10 });

  // Strict import rejects invalid reading preference types and values.
  for (const invalid of [
    { streamText: "no" },
    { updatesOpen: 1 },
    { visibleMessages: 5 },
    { visibleMessages: "10" },
    { visibleMessages: "unlimited" },
  ]) {
    const res = parseSettingsJson(JSON.stringify({ covelSettings: 1, settings: invalid }));
    assert.equal(res.ok, false, `must reject ${JSON.stringify(invalid)}`);
  }
});
