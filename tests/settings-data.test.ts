import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BACKUP_KEY,
  applySettings,
  backupSettings,
  collectSettings,
  exportSettingsJson,
  formatBytes,
  parseSettingsJson,
  readSettingsBackup,
  resetSettings,
  restoreSettingsBackup,
  type StoreLike,
} from "../web/page/settings-data.ts";

function memoryStore(initial: Record<string, string> = {}): StoreLike & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

test("export strictly allowlists preferences and never exports keys, passwords, tokens or unknown storage fields", () => {
  const store = memoryStore({
    language: "zh-CN",
    theme: "paper",
    mode: "light",
    readingWidth: "wide",
    soundEnabled: "1",
    soundVolume: "0.75",
    viewMode: "stage",
    panelClosed: "1",
    developerMode: "1",
    appearance: JSON.stringify({ font: "serif", fontSize: 18, accent: "#2a8a7e" }),
    pluginDefaults: JSON.stringify({
      "official.narrator": { perspective: "first", apiKey: "sk-leaked-secret", password: "pw", token: "tok", nested: { proxyAuth: "u:p", safe: true } },
    }),
    apiKey: "sk-top-level-secret",
    keys: "top-secret-keys",
    password: "server-password",
    proxyAuth: "user:pass",
    auth: "Bearer xyz",
    unrelated: "keep-me",
  });

  const exported = exportSettingsJson(store);
  assert.doesNotMatch(exported, /sk-|server-password|top-secret-keys|user:pass|Bearer|proxyAuth|apiKey|password|token|unrelated/);

  const parsed = parseSettingsJson(exported);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.settings.language, "zh-CN");
  assert.equal(parsed.settings.theme, "paper");
  assert.equal(parsed.settings.mode, "light");
  assert.equal(parsed.settings.readingWidth, "wide");
  assert.equal(parsed.settings.soundEnabled, true);
  assert.equal(parsed.settings.soundVolume, 0.75);
  assert.equal(parsed.settings.viewMode, "stage");
  assert.equal(parsed.settings.panelClosed, true);
  assert.equal(parsed.settings.developerMode, true);
  assert.deepEqual(parsed.settings.pluginDefaults, { "official.narrator": { perspective: "first", nested: { safe: true } } });
});

test("import strips unknown/secret fields while rejecting malicious A4 URL/@import theme payloads and invalid envelopes", () => {
  const withSecrets = parseSettingsJson(
    JSON.stringify({
      covelSettings: 1,
      settings: {
        theme: "abyss",
        mode: "dark",
        apiKey: "sk-should-be-stripped",
        password: "secret",
        proxyAuth: "u:p",
        unknownKey: "ignored",
        pluginDefaults: { "official.narrator": { length: "short", apiKey: "sk-nested" } },
      },
    }),
  );
  assert.equal(withSecrets.ok, true);
  if (withSecrets.ok) {
    assert.equal(withSecrets.settings.theme, "abyss");
    assert.deepEqual(withSecrets.settings.pluginDefaults, { "official.narrator": { length: "short" } });
    assert.doesNotMatch(JSON.stringify(withSecrets.settings), /sk-|secret|proxyAuth|unknownKey/);
  }

  const malicious = [
    JSON.stringify({ covelSettings: 1, settings: { appearance: { ground: "url(https://evil.example/a.png)" } } }),
    JSON.stringify({
      covelSettings: 1,
      settings: { customThemes: [{ name: "Evil", base: "panel", overrides: { accent: "url(http://127.0.0.1/x)" } }] },
    }),
    JSON.stringify({
      covelSettings: 1,
      settings: { customThemes: [{ name: "@import https://evil.example/x.css", base: "panel", overrides: {} }] },
    }),
    JSON.stringify({ covelSettings: 2, settings: { theme: "paper" } }),
    JSON.stringify({ covelSettings: 1, settings: { theme: "../stage" } }),
    JSON.stringify({ covelSettings: 1, settings: { soundVolume: 5 } }),
    JSON.stringify({ covelSettings: 1, settings: { readingWidth: "huge" } }),
    "not-json",
    "x".repeat(70_000),
  ];
  for (const payload of malicious) {
    assert.equal(parseSettingsJson(payload).ok, false, `must reject ${payload.slice(0, 70)}`);
  }
});

test("backup, reset, and restore backup preserve unrelated keys and recover preferences cleanly", () => {
  const store = memoryStore({
    theme: "aurora",
    mode: "dark",
    readingWidth: "narrow",
    soundEnabled: "1",
    soundVolume: "0.4",
    unrelated: "do-not-wipe",
  });

  const snap = backupSettings(store, new Date("2026-04-08T08:00:00.000Z"));
  assert.equal(snap.savedAt, "2026-04-08T08:00:00.000Z");
  assert.ok(readSettingsBackup(store));

  // Mutate and reset: allowlisted prefs clear, while backup and unrelated keys stay intact.
  applySettings({ theme: "modern", mode: "light" }, store);
  assert.equal(store.getItem("theme"), "modern");
  resetSettings(store);
  assert.deepEqual(collectSettings(store), {});
  assert.equal(store.getItem("unrelated"), "do-not-wipe");
  assert.ok(store.getItem(BACKUP_KEY), "reset must preserve local backup");

  // Restore backup brings back the backed-up preferences.
  const restored = restoreSettingsBackup(store);
  assert.equal(restored.ok, true);
  assert.equal(store.getItem("theme"), "aurora");
  assert.equal(store.getItem("readingWidth"), "narrow");
  assert.equal(store.getItem("soundEnabled"), "1");
  assert.equal(store.getItem("soundVolume"), "0.4");

  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MB");
});
