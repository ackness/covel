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
  sanitizePluginDefaults,
  type PluginSchemas,
  type StoreLike,
} from "../web/shared/settings-data.ts";

const NARRATOR_SCHEMAS: PluginSchemas = {
  "official.narrator": {
    type: "object",
    properties: {
      perspective: { type: "string", enum: ["default", "first", "second", "third", "omniscient"] },
      length: { type: "string", enum: ["short", "medium", "long"] },
      dialogue: { type: "string", enum: ["low", "balanced", "high"] },
    },
  },
};

function memoryStore(initial: Record<string, string> = {}): StoreLike & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get length() { return data.size; },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

test("export strictly allowlists preferences and filters plugin defaults by declared player schemas", () => {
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
      "official.narrator": {
        perspective: "first",
        length: "unrecognized",
        world: "author-only-field",
        accessKey: "ak-secret",
        apiKey: "sk-leaked-secret",
        password: "pw",
        token: "tok",
        nested: { proxyAuth: "u:p", safe: true },
      },
      "unknown.plugin": { perspective: "first" },
    }),
    apiKey: "sk-top-level-secret",
    keys: "top-secret-keys",
    password: "server-password",
    proxyAuth: "user:pass",
    auth: "Bearer xyz",
    unrelated: "keep-me",
  });

  const exported = exportSettingsJson(store, NARRATOR_SCHEMAS);
  assert.doesNotMatch(exported, /sk-|ak-secret|author-only|unrecognized|server-password|top-secret-keys|user:pass|Bearer|proxyAuth|apiKey|accessKey|password|token|unrelated|nested|unknown\.plugin/);

  const parsed = parseSettingsJson(exported, NARRATOR_SCHEMAS);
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
  assert.deepEqual(parsed.settings.pluginDefaults, { "official.narrator": { perspective: "first" } });

  // Loose payload sanitizer drops invalid enums, author fields, and undeclared keys cleanly.
  const loose = sanitizePluginDefaults(
    { "official.narrator": { perspective: "third", length: "unrecognized", world: "x", accessKey: "y" } },
    NARRATOR_SCHEMAS,
    false,
  );
  assert.deepEqual(loose, { ok: true, value: { "official.narrator": { perspective: "third" } } });
});

test("strict import strips unknown top-level secrets while rejecting undeclared/invalid plugin defaults and malicious theme payloads", () => {
  const validWithTopSecrets = parseSettingsJson(
    JSON.stringify({
      covelSettings: 1,
      settings: {
        theme: "abyss",
        mode: "dark",
        apiKey: "sk-should-be-stripped",
        password: "secret",
        proxyAuth: "u:p",
        unknownKey: "ignored",
        pluginDefaults: { "official.narrator": { length: "short" } },
      },
    }),
    NARRATOR_SCHEMAS,
  );
  assert.equal(validWithTopSecrets.ok, true);
  if (validWithTopSecrets.ok) {
    assert.equal(validWithTopSecrets.settings.theme, "abyss");
    assert.deepEqual(validWithTopSecrets.settings.pluginDefaults, { "official.narrator": { length: "short" } });
    assert.doesNotMatch(JSON.stringify(validWithTopSecrets.settings), /sk-|secret|proxyAuth|unknownKey/);
  }

  const malicious = [
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "official.narrator": { length: "unrecognized" } } } }),
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "official.narrator": { world: "author field" } } } }),
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "official.narrator": { accessKey: "leak" } } } }),
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "official.narrator": { apiKey: "sk-nested" } } } }),
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "unknown.plugin": { x: 1 } } } }),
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
    assert.equal(parseSettingsJson(payload, NARRATOR_SCHEMAS).ok, false, `must reject ${payload.slice(0, 80)}`);
  }
});

test("single corrupt pref is isolated, corrupt backup preserves existing state, and storage errors roll back atomically", () => {
  const store = memoryStore({
    language: "ja",
    appearance: "[]",
    theme: "aurora",
  });
  // Loose collection drops corrupt appearance=[] while keeping valid language & theme.
  assert.deepEqual(collectSettings(store, NARRATOR_SCHEMAS), { language: "ja", theme: "aurora" });

  // Corrupt stored backup refuses restore without wiping current valid settings.
  store.setItem(BACKUP_KEY, JSON.stringify({ covelSettings: 1, savedAt: "2026-04-08T08:00:00.000Z", settings: { appearance: [] } }));
  assert.equal(readSettingsBackup(store, NARRATOR_SCHEMAS), undefined);
  assert.equal(restoreSettingsBackup(store, NARRATOR_SCHEMAS).ok, false);
  assert.equal(store.getItem("language"), "ja");
  assert.equal(store.getItem("theme"), "aurora");

  // Mid-write storage failure rolls back every changed preference cleanly.
  const base = memoryStore({ language: "en", theme: "paper", mode: "light" });
  let writes = 0;
  const flaky: StoreLike = {
    getItem: (k) => base.getItem(k),
    setItem: (k, v) => {
      if (++writes === 2) throw new Error("QuotaExceededError");
      base.setItem(k, v);
    },
    removeItem: (k) => base.removeItem(k),
  };
  const failed = applySettings({ language: "zh-CN", theme: "abyss", mode: "dark" }, flaky);
  assert.equal(failed.ok, false);
  assert.equal(base.getItem("language"), "en");
  assert.equal(base.getItem("theme"), "paper");
  assert.equal(base.getItem("mode"), "light");

  // #2: Persistent total character-quota cap rolls back in reverse order without losing freed keys.
  const quotaData = new Map<string, string>([["language", "zh-CN"], ["theme", "a"]]);
  const totalChars = () => [...quotaData.entries()].reduce((n, [k, v]) => n + k.length + v.length, 0);
  const cappedStore: StoreLike = {
    getItem: (k) => quotaData.get(k) ?? null,
    setItem: (k, v) => {
      const prev = quotaData.get(k);
      const nextTotal = totalChars() - (prev !== undefined ? k.length + prev.length : 0) + k.length + v.length;
      if (nextTotal > 19) throw new Error("QuotaExceededError");
      quotaData.set(k, v);
    },
    removeItem: (k) => void quotaData.delete(k),
  };
  const quotaFail = applySettings({ theme: "paper", readingWidth: "narrow" }, cappedStore);
  assert.equal(quotaFail.ok, false);
  assert.equal(quotaData.get("language"), "zh-CN");
  assert.equal(quotaData.get("theme"), "a");
  assert.equal(quotaData.get("readingWidth"), undefined);
});

test("backupSettings guards against all-corrupt and oversized snapshots, preserving prior backup", () => {
  const store = memoryStore({ theme: "aurora", mode: "dark" });
  const initial = backupSettings(store, new Date("2026-04-08T08:00:00.000Z"), NARRATOR_SCHEMAS);
  assert.equal(initial.ok, true);
  const oldRaw = store.getItem(BACKUP_KEY)!;

  // All-corrupt store (only appearance="[]") must NOT overwrite existing backup with {}.
  store.removeItem("theme");
  store.removeItem("mode");
  store.setItem("appearance", "[]");
  const corruptAttempt = backupSettings(store, new Date("2026-04-08T09:00:00.000Z"), NARRATOR_SCHEMAS);
  assert.equal(corruptAttempt.ok, false);
  assert.equal(store.getItem(BACKUP_KEY), oldRaw);
  assert.deepEqual(readSettingsBackup(store, NARRATOR_SCHEMAS)?.settings, { theme: "aurora", mode: "dark" });

  // Oversized final backup envelope (> MAX_SETTINGS_CHARS) fails cleanly and preserves prior backup.
  const bigSchemas: PluginSchemas = {
    "ann.big": { type: "object", properties: { notes: { type: "array", items: { type: "string" } } } },
  };
  const bigStore = memoryStore({
    theme: "paper",
    [BACKUP_KEY]: oldRaw,
    pluginDefaults: JSON.stringify({ "ann.big": { notes: Array.from({ length: 64 }, () => "x".repeat(1020)) } }),
  });
  const bigAttempt = backupSettings(bigStore, new Date("2026-04-08T10:00:00.000Z"), bigSchemas);
  assert.equal(bigAttempt.ok, false);
  assert.equal(bigStore.getItem(BACKUP_KEY), oldRaw);
});

test("schema validation accepts passageLength & multi-branch unions, enforces multipleOf/maxItems, rejects strict overflow, and isolates bad customThemes loosely", () => {
  const extSchemas: PluginSchemas = {
    "ann.ext": {
      type: "object",
      properties: {
        passageLength: { type: "integer", minimum: 1, maximum: 10 },
        stepSize: { type: "integer", multipleOf: 2 },
        flexible: { anyOf: [{ type: "string" }, { type: "integer" }] },
        exact: { oneOf: [{ type: "integer", maximum: 5 }, { type: "integer", minimum: 10 }] },
        tags: { type: "array", maxItems: 1, items: { type: "string" } },
      },
    },
  };

  // Word-level sensitive matching does NOT falsely reject passageLength; anyOf(string, integer) accepts 2.
  const okImport = parseSettingsJson(
    JSON.stringify({
      covelSettings: 1,
      settings: {
        pluginDefaults: { "ann.ext": { passageLength: 2, stepSize: 4, flexible: 2, exact: 12, tags: ["one"] } },
      },
    }),
    extSchemas,
  );
  assert.equal(okImport.ok, true);
  if (okImport.ok) {
    assert.deepEqual(okImport.settings.pluginDefaults, {
      "ann.ext": { passageLength: 2, stepSize: 4, flexible: 2, exact: 12, tags: ["one"] },
    });
  }

  // Enforces multipleOf and maxItems in both strict and loose modes.
  assert.equal(sanitizePluginDefaults({ "ann.ext": { stepSize: 3 } }, extSchemas, true).ok, false);
  assert.deepEqual(sanitizePluginDefaults({ "ann.ext": { stepSize: 3, passageLength: 2 } }, extSchemas, false), {
    ok: true,
    value: { "ann.ext": { passageLength: 2 } },
  });
  assert.equal(sanitizePluginDefaults({ "ann.ext": { tags: ["a", "b"] } }, extSchemas, true).ok, false);
  assert.equal(sanitizePluginDefaults({ "ann.ext": { exact: 7 } }, extSchemas, true).ok, false);

  // Strict mode rejects >64 plugins instead of silently truncating.
  const manySchemas: PluginSchemas = {};
  const manyDefaults: Record<string, Record<string, number>> = {};
  for (let i = 0; i < 65; i++) {
    const id = `ann.p${i}`;
    manySchemas[id] = { type: "object", properties: { n: { type: "integer" } } };
    manyDefaults[id] = { n: i };
  }
  assert.equal(sanitizePluginDefaults(manyDefaults, manySchemas, true).ok, false);

  // #11: Loose collectSettings isolates one unsafe customTheme ("url(foo)") without hiding a valid sibling theme.
  const themeStore = memoryStore({
    customThemes: JSON.stringify([
      { id: "calm", name: "Calm", base: "panel", overrides: { accent: "#2a8a7e" } },
      { id: "bad", name: "Bad", base: "panel", overrides: { accent: "url(foo)" } },
    ]),
  });
  const collected = collectSettings(themeStore, extSchemas);
  assert.deepEqual(collected.customThemes?.map((t) => t.id), ["calm"]);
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

  const snap = backupSettings(store, new Date("2026-04-08T08:00:00.000Z"), NARRATOR_SCHEMAS);
  assert.equal(snap.ok, true);
  if (!snap.ok) return;
  assert.equal(snap.backup.savedAt, "2026-04-08T08:00:00.000Z");
  assert.ok(readSettingsBackup(store, NARRATOR_SCHEMAS));

  // Mutate and reset: allowlisted prefs clear, while backup and unrelated keys stay intact.
  assert.equal(applySettings({ theme: "modern", mode: "light" }, store).ok, true);
  assert.equal(store.getItem("theme"), "modern");
  assert.equal(resetSettings(store).ok, true);
  assert.deepEqual(collectSettings(store, NARRATOR_SCHEMAS), {});
  assert.equal(store.getItem("unrelated"), "do-not-wipe");
  assert.ok(store.getItem(BACKUP_KEY), "reset must preserve local backup");

  // Restore backup brings back the backed-up preferences.
  const restored = restoreSettingsBackup(store, NARRATOR_SCHEMAS);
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

test("settings export/import, backup/restore, and reset cover themeSettings and scoped world/game appearances safely", () => {
  const store = memoryStore({
    theme: "default",
    themeSettings: JSON.stringify({ default: { accent: "ocean", density: "compact" } }),
    "appearanceWorld:mistport": JSON.stringify({ theme: "ink-mist", mode: "light", overrides: { fontSize: 18 }, themeSettings: { "ink-mist": { inkTone: "sepia" } } }),
    "appearanceGame:mistport-1": JSON.stringify({ overrides: { lineHeight: 1.85 }, themeSettings: { "ink-mist": { proseIndent: false } } }),
    unrelated: "keep-me",
  });

  const exported = exportSettingsJson(store, NARRATOR_SCHEMAS);
  const parsed = parseSettingsJson(exported, NARRATOR_SCHEMAS);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.settings.themeSettings, { default: { accent: "ocean", density: "compact" } });
  assert.deepEqual(parsed.settings.worldAppearances, {
    mistport: { theme: "ink-mist", mode: "light", overrides: { fontSize: 18 }, themeSettings: { "ink-mist": { inkTone: "sepia" } } },
  });
  assert.deepEqual(parsed.settings.gameAppearances, {
    "mistport-1": { overrides: { lineHeight: 1.85 }, themeSettings: { "ink-mist": { proseIndent: false } } },
  });

  // Strict import rejects remote CSS inside themeSettings or scoped appearances, and rejects prototype/path scope IDs.
  for (const bad of [
    { themeSettings: { default: { accent: "url(https://evil.example/x)" } } },
    { worldAppearances: { "../escape": { mode: "dark" } } },
    { worldAppearances: { constructor: { mode: "dark" } } },
    { worldAppearances: { isPrototypeOf: { mode: "dark" } } },
    { gameAppearances: { toString: { mode: "dark" } } },
    { gameAppearances: { "g-1": { overrides: { ground: "url(https://evil.example/bg)" } } } },
  ]) {
    assert.equal(parseSettingsJson(JSON.stringify({ covelSettings: 1, settings: bad }), NARRATOR_SCHEMAS).ok, false);
  }

  // Normal world/game slugs containing words like "secret" or "key" round-trip cleanly on export, backup, and strict import.
  const slugStore = memoryStore({
    "appearanceWorld:secret-garden": JSON.stringify({ theme: "ink-mist", mode: "light" }),
    "appearanceGame:skeleton-key-ab12": JSON.stringify({ overrides: { fontSize: 19 } }),
  });
  const slugExport = exportSettingsJson(slugStore, NARRATOR_SCHEMAS);
  const slugParsed = parseSettingsJson(slugExport, NARRATOR_SCHEMAS);
  assert.equal(slugParsed.ok, true);
  if (slugParsed.ok) {
    assert.deepEqual(slugParsed.settings.worldAppearances, { "secret-garden": { theme: "ink-mist", mode: "light" } });
    assert.deepEqual(slugParsed.settings.gameAppearances, { "skeleton-key-ab12": { overrides: { fontSize: 19 } } });
  }
  assert.equal(backupSettings(slugStore, new Date("2026-05-02T00:00:00.000Z"), NARRATOR_SCHEMAS).ok, true);
  assert.equal(resetSettings(slugStore).ok, true);
  assert.equal(restoreSettingsBackup(slugStore, NARRATOR_SCHEMAS).ok, true);
  assert.deepEqual(collectSettings(slugStore, NARRATOR_SCHEMAS).worldAppearances?.["secret-garden"]?.theme, "ink-mist");
  assert.deepEqual(collectSettings(slugStore, NARRATOR_SCHEMAS).gameAppearances?.["skeleton-key-ab12"]?.overrides, { fontSize: 19 });

  // Backup -> reset clears themeSettings & scoped keys -> restore recovers them while preserving unrelated key.
  const snap = backupSettings(store, new Date("2026-05-01T00:00:00.000Z"), NARRATOR_SCHEMAS);
  assert.equal(snap.ok, true);
  assert.equal(resetSettings(store).ok, true);
  assert.equal(store.getItem("themeSettings"), null);
  assert.equal(store.getItem("appearanceWorld:mistport"), null);
  assert.equal(store.getItem("appearanceGame:mistport-1"), null);
  assert.equal(store.getItem("unrelated"), "keep-me");

  assert.equal(restoreSettingsBackup(store, NARRATOR_SCHEMAS).ok, true);
  assert.deepEqual(collectSettings(store, NARRATOR_SCHEMAS).worldAppearances?.mistport?.theme, "ink-mist");
  assert.deepEqual(collectSettings(store, NARRATOR_SCHEMAS).gameAppearances?.["mistport-1"]?.overrides, { lineHeight: 1.85 });
});
