import assert from "node:assert/strict";
import { test } from "node:test";
import { describePlugins, findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { readReadingPrefs, setReadingPref } from "../web/shared/reading.ts";
import {
  BACKUP_KEY,
  MAX_SETTINGS_CHARS,
  applySettings,
  backupSettings,
  formatBytes,
  parseSettingsJson,
  prepareSettingsExport,
  readSettingsBackup,
  resetSettings,
  restoreSettingsBackup,
  sanitizePluginDefaults,
  type PluginSchemas,
  type StoreLike,
} from "../web/shared/settings-data.ts";
import {
  diffPluginSettings,
  exclusivePeersOf,
  isPluginInSlot,
  resolveScenePluginId,
} from "../web-ui/src/lib/plugin-meta.ts";
import { memStore } from "./plugin-harness.ts";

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

function roundTripSettings(store: StoreLike, schemas = NARRATOR_SCHEMAS) {
  const exported = prepareSettingsExport(store, schemas);
  assert.ok(exported.ok);
  const parsed = parseSettingsJson(exported.json, schemas);
  assert.ok(parsed.ok);
  return parsed.settings;
}

test("export allowlists preferences, strips secrets, validates schemas, and rejects malicious imports", () => {
  const store = memStore({
    language: "zh-CN", theme: "paper", mode: "light", readingWidth: "wide",
    soundEnabled: "1", soundVolume: "0.75", viewMode: "stage", panelClosed: "1", developerMode: "1",
    appearance: JSON.stringify({ font: "serif", fontSize: 18, accent: "#2a8a7e" }),
    pluginDefaults: JSON.stringify({
      "official.narrator": { perspective: "first", length: "unrecognized", world: "author-only-field", accessKey: "ak-secret", apiKey: "sk-leaked-secret", password: "pw", token: "tok", nested: { proxyAuth: "u:p", safe: true } },
      "unknown.plugin": { perspective: "first" },
    }),
    apiKey: "sk-top-level-secret", keys: "top-secret-keys", password: "server-password", proxyAuth: "user:pass", auth: "Bearer xyz", unrelated: "keep-me",
  });
  setReadingPref("streamText", false, store);
  setReadingPref("updatesOpen", true, store);
  setReadingPref("visibleMessages", 10, store);

  const exported = prepareSettingsExport(store, NARRATOR_SCHEMAS);
  assert.ok(exported.ok);
  assert.doesNotMatch(exported.json, /sk-|ak-secret|author-only|unrecognized|server-password|top-secret-keys|user:pass|Bearer|proxyAuth|apiKey|accessKey|password|token|unrelated|nested|unknown\.plugin/);
  const parsed = parseSettingsJson(exported.json, NARRATOR_SCHEMAS);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.settings, {
    language: "zh-CN", theme: "paper", mode: "light", readingWidth: "wide",
    soundEnabled: true, soundVolume: 0.75, viewMode: "stage", panelClosed: true, developerMode: true,
    streamText: false, updatesOpen: true, visibleMessages: 10,
    appearance: { font: "serif", fontSize: 18, accent: "#2a8a7e" },
    pluginDefaults: { "official.narrator": { perspective: "first" } },
  });

  assert.deepEqual(
    sanitizePluginDefaults({ "official.narrator": { perspective: "third", length: "unrecognized", world: "x", accessKey: "y" } }, NARRATOR_SCHEMAS, false),
    { ok: true, value: { "official.narrator": { perspective: "third" } } },
  );

  // Strict import strips unknown top-level secrets while keeping valid keys.
  const stripped = parseSettingsJson(
    JSON.stringify({ covelSettings: 1, settings: { theme: "abyss", mode: "dark", apiKey: "sk-x", password: "secret", proxyAuth: "u:p", unknownKey: "ignored", pluginDefaults: { "official.narrator": { length: "short" } } } }),
    NARRATOR_SCHEMAS,
  );
  assert.ok(stripped.ok && stripped.settings.theme === "abyss");
  assert.deepEqual(stripped.settings.pluginDefaults, { "official.narrator": { length: "short" } });
  assert.doesNotMatch(JSON.stringify(stripped.settings), /sk-|secret|proxyAuth|unknownKey/);

  for (const payload of [
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "official.narrator": { length: "unrecognized" } } } }),
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "official.narrator": { world: "author field" } } } }),
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "official.narrator": { accessKey: "leak" } } } }),
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "official.narrator": { apiKey: "sk-nested" } } } }),
    JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "unknown.plugin": { x: 1 } } } }),
    JSON.stringify({ covelSettings: 1, settings: { appearance: { ground: "url(https://evil.example/a.png)" } } }),
    JSON.stringify({ covelSettings: 1, settings: { customThemes: [{ name: "Evil", base: "panel", overrides: { accent: "url(http://127.0.0.1/x)" } }] } }),
    JSON.stringify({ covelSettings: 1, settings: { customThemes: [{ name: "@import https://evil.example/x.css", base: "panel", overrides: {} }] } }),
    JSON.stringify({ covelSettings: 2, settings: { theme: "paper" } }),
    JSON.stringify({ covelSettings: 1, settings: { theme: "../stage" } }),
    JSON.stringify({ covelSettings: 1, settings: { soundVolume: 5 } }),
    JSON.stringify({ covelSettings: 1, settings: { readingWidth: "huge" } }),
    JSON.stringify({ covelSettings: 1, settings: { streamText: "no" } }),
    JSON.stringify({ covelSettings: 1, settings: { updatesOpen: 1 } }),
    JSON.stringify({ covelSettings: 1, settings: { visibleMessages: 5 } }),
    JSON.stringify({ covelSettings: 1, settings: { visibleMessages: "10" } }),
    JSON.stringify({ covelSettings: 1, settings: { visibleMessages: "unlimited" } }),
    "not-json",
    "x".repeat(70_000),
  ]) assert.equal(parseSettingsJson(payload, NARRATOR_SCHEMAS).ok, false, payload.slice(0, 80));

  // Schema features: word-level sensitive match skips passageLength, multipleOf/anyOf/oneOf/maxItems, strict >64 plugin overflow, loose customTheme isolation.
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
  const extOk = parseSettingsJson(JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "ann.ext": { passageLength: 2, stepSize: 4, flexible: 2, exact: 12, tags: ["one"] } } } }), extSchemas);
  assert.ok(extOk.ok);
  assert.deepEqual(extOk.settings.pluginDefaults, { "ann.ext": { passageLength: 2, stepSize: 4, flexible: 2, exact: 12, tags: ["one"] } });
  assert.equal(sanitizePluginDefaults({ "ann.ext": { stepSize: 3 } }, extSchemas, true).ok, false);
  assert.deepEqual(sanitizePluginDefaults({ "ann.ext": { stepSize: 3, passageLength: 2 } }, extSchemas, false), { ok: true, value: { "ann.ext": { passageLength: 2 } } });
  assert.equal(sanitizePluginDefaults({ "ann.ext": { tags: ["a", "b"] } }, extSchemas, true).ok, false);
  assert.equal(sanitizePluginDefaults({ "ann.ext": { exact: 7 } }, extSchemas, true).ok, false);

  const manySchemas: PluginSchemas = {};
  const manyDefaults: Record<string, Record<string, number>> = {};
  for (let i = 0; i < 65; i++) {
    manySchemas[`ann.p${i}`] = { type: "object", properties: { n: { type: "integer" } } };
    manyDefaults[`ann.p${i}`] = { n: i };
  }
  assert.equal(sanitizePluginDefaults(manyDefaults, manySchemas, true).ok, false);

  const themeStore = memStore({
    customThemes: JSON.stringify([
      { id: "calm", name: "Calm", base: "panel", overrides: { accent: "#2a8a7e" } },
      { id: "bad", name: "Bad", base: "panel", overrides: { accent: "url(foo)" } },
    ]),
  });
  assert.deepEqual(roundTripSettings(themeStore, extSchemas).customThemes?.map((t) => t.id), ["calm"]);
});

test("corrupt prefs, atomic storage rollbacks, backup/reset/restore, reading prefs, selective applySettings, and formatBytes work cleanly", () => {
  const store = memStore({ language: "ja", appearance: "[]", customThemes: "{", theme: "aurora" });
  assert.deepEqual(roundTripSettings(store), { language: "ja", theme: "aurora" });
  store.setItem(BACKUP_KEY, JSON.stringify({ covelSettings: 1, savedAt: "2026-04-08T08:00:00.000Z", settings: { appearance: [] } }));
  assert.equal(readSettingsBackup(store, NARRATOR_SCHEMAS), undefined);
  assert.equal(restoreSettingsBackup(store, NARRATOR_SCHEMAS).ok, false);
  assert.ok(store.getItem("language") === "ja" && store.getItem("theme") === "aurora");

  // Mid-write failure rolls back atomically.
  const base = memStore({ language: "en", theme: "paper", mode: "light" });
  let writes = 0;
  const flaky: StoreLike = {
    getItem: (k) => base.getItem(k),
    setItem: (k, v) => { if (++writes === 2) throw new Error("QuotaExceededError"); base.setItem(k, v); },
    removeItem: (k) => base.removeItem(k),
  };
  assert.equal(applySettings({ language: "zh-CN", theme: "abyss", mode: "dark" }, flaky).ok, false);
  assert.ok(base.getItem("language") === "en" && base.getItem("theme") === "paper" && base.getItem("mode") === "light");

  // Persistent char-quota cap rolls back in reverse order.
  const quotaData = new Map<string, string>([["language", "zh-CN"], ["theme", "a"]]);
  const totalChars = () => [...quotaData.entries()].reduce((n, [k, v]) => n + k.length + v.length, 0);
  const cappedStore: StoreLike = {
    getItem: (k) => quotaData.get(k) ?? null,
    setItem: (k, v) => {
      const prev = quotaData.get(k);
      if (totalChars() - (prev !== undefined ? k.length + prev.length : 0) + k.length + v.length > 19) throw new Error("QuotaExceededError");
      quotaData.set(k, v);
    },
    removeItem: (k) => void quotaData.delete(k),
  };
  assert.equal(applySettings({ theme: "paper", readingWidth: "narrow" }, cappedStore).ok, false);
  assert.ok(quotaData.get("language") === "zh-CN" && quotaData.get("theme") === "a" && quotaData.get("readingWidth") === undefined);

  // Backup -> mutate -> reset -> restore round-trips preferences + reading prefs while preserving unrelated keys & backup.
  const live = memStore({ theme: "aurora", mode: "dark", readingWidth: "narrow", soundEnabled: "1", soundVolume: "0.4", unrelated: "keep" });
  setReadingPref("streamText", false, live);
  setReadingPref("updatesOpen", true, live);
  setReadingPref("visibleMessages", 10, live);
  const snap = backupSettings(live, new Date("2026-04-08T08:00:00.000Z"), NARRATOR_SCHEMAS);
  assert.ok(snap.ok && snap.backup.savedAt === "2026-04-08T08:00:00.000Z");
  const oldRaw = live.getItem(BACKUP_KEY)!;

  assert.equal(applySettings({ theme: "modern", mode: "light", streamText: true, updatesOpen: false, visibleMessages: 50 }, live).ok, true);
  assert.deepEqual(readReadingPrefs(live), { streamText: true, updatesOpen: false, visibleMessages: 50 });
  assert.equal(resetSettings(live).ok, true);
  assert.deepEqual(roundTripSettings(live), {});
  assert.ok(live.getItem("unrelated") === "keep" && live.getItem(BACKUP_KEY) === oldRaw);
  assert.equal(restoreSettingsBackup(live, NARRATOR_SCHEMAS).ok, true);
  assert.ok(live.getItem("theme") === "aurora" && live.getItem("readingWidth") === "narrow" && live.getItem("soundVolume") === "0.4");
  assert.deepEqual(readReadingPrefs(live), { streamText: false, updatesOpen: true, visibleMessages: 10 });

  // All-corrupt & oversized backup attempts fail without overwriting prior valid backup.
  const corrupt = memStore({ appearance: "[]", [BACKUP_KEY]: oldRaw });
  assert.equal(backupSettings(corrupt, new Date("2026-04-08T09:00:00.000Z"), NARRATOR_SCHEMAS).ok, false);
  assert.equal(corrupt.getItem(BACKUP_KEY), oldRaw);
  const bigSchemas: PluginSchemas = { "ann.big": { type: "object", properties: { notes: { type: "array", items: { type: "string" } } } } };
  const bigStore = memStore({ theme: "paper", [BACKUP_KEY]: oldRaw, pluginDefaults: JSON.stringify({ "ann.big": { notes: Array.from({ length: 64 }, () => "x".repeat(1020)) } }) });
  assert.equal(backupSettings(bigStore, new Date("2026-04-08T10:00:00.000Z"), bigSchemas).ok, false);
  assert.equal(bigStore.getItem(BACKUP_KEY), oldRaw);

  // Selective applySettings(s, store, keys?) preserves untouched >64 game scopes & uninstalled pluginDefaults while pruning dangling custom:* refs!
  const selStore = memStore({
    theme: "custom:gone",
    customThemes: JSON.stringify([{ id: "gone", name: "Gone", base: "default", overrides: {} }]),
    pluginDefaults: JSON.stringify({ "uninstalled.mod": { flag: true } }),
    "appearanceWorld:mistport": JSON.stringify({ theme: "custom:gone", mode: "light" }),
  });
  for (let i = 0; i < 65; i++) selStore.setItem(`appearanceGame:g${i}`, JSON.stringify({ mode: "dark" }));
  assert.equal(applySettings({ customThemes: [] }, selStore, new Set(["customThemes"])).ok, true);
  assert.equal(selStore.getItem("theme"), null, "dangling global custom:* ref pruned");
  assert.deepEqual(JSON.parse(selStore.getItem("appearanceWorld:mistport")!), { mode: "light" }, "dangling scoped custom:* ref pruned while preserving mode");
  assert.equal(selStore.getItem("appearanceGame:g64"), JSON.stringify({ mode: "dark" }), ">64 untouched game scopes preserved");
  assert.equal(selStore.getItem("pluginDefaults"), JSON.stringify({ "uninstalled.mod": { flag: true } }), "untouched uninstalled pluginDefaults preserved");

  assert.ok(formatBytes(0) === "0 B" && formatBytes(512) === "512 B" && formatBytes(2048) === "2.0 KB" && formatBytes(3 * 1024 * 1024) === "3.0 MB");
});

test("scoped appearances, >64 overflow, UTF-8/compact byte caps, and >16,384 single-scope limits enforce lossless strict checks", () => {
  const store = memStore({
    theme: "default",
    themeSettings: JSON.stringify({ default: { accent: "ocean", density: "compact" } }),
    "appearanceWorld:mistport": JSON.stringify({ theme: "ink-mist", mode: "light", overrides: { fontSize: 18 }, themeSettings: { "ink-mist": { inkTone: "sepia" } } }),
    "appearanceGame:mistport-1": JSON.stringify({ overrides: { lineHeight: 1.85 }, themeSettings: { "ink-mist": { proseIndent: false } } }),
    unrelated: "keep-me",
  });
  const settings = roundTripSettings(store);
  assert.deepEqual(settings.themeSettings, { default: { accent: "ocean", density: "compact" } });
  assert.equal(settings.worldAppearances?.mistport?.theme, "ink-mist");
  assert.equal(settings.gameAppearances?.["mistport-1"]?.overrides?.lineHeight, 1.85);

  for (const bad of [
    { themeSettings: { default: { accent: "url(https://evil.example/x)" } } },
    { worldAppearances: { "../escape": { mode: "dark" } } },
    { worldAppearances: { constructor: { mode: "dark" } } },
    { worldAppearances: { isPrototypeOf: { mode: "dark" } } },
    { gameAppearances: { toString: { mode: "dark" } } },
    { gameAppearances: { "g-1": { overrides: { ground: "url(https://evil.example/bg)" } } } },
  ]) assert.equal(parseSettingsJson(JSON.stringify({ covelSettings: 1, settings: bad }), NARRATOR_SCHEMAS).ok, false);

  // Slugs containing words like "secret" or "key" round-trip cleanly.
  const slugStore = memStore({
    "appearanceWorld:secret-garden": JSON.stringify({ theme: "ink-mist", mode: "light" }),
    "appearanceGame:skeleton-key-ab12": JSON.stringify({ overrides: { fontSize: 19 } }),
  });
  assert.equal(backupSettings(slugStore, new Date("2026-05-02T00:00:00.000Z"), NARRATOR_SCHEMAS).ok, true);
  assert.equal(resetSettings(slugStore).ok, true);
  assert.equal(restoreSettingsBackup(slugStore, NARRATOR_SCHEMAS).ok, true);
  const restored = roundTripSettings(slugStore);
  assert.equal(restored.worldAppearances?.["secret-garden"]?.theme, "ink-mist");
  assert.deepEqual(restored.gameAppearances?.["skeleton-key-ab12"]?.overrides, { fontSize: 19 });

  // Backup -> reset clears themeSettings & scoped keys -> restore recovers them.
  assert.equal(backupSettings(store, new Date("2026-05-01T00:00:00.000Z"), NARRATOR_SCHEMAS).ok, true);
  assert.equal(resetSettings(store).ok, true);
  assert.ok(store.getItem("themeSettings") === null && store.getItem("appearanceWorld:mistport") === null && store.getItem("unrelated") === "keep-me");
  assert.equal(restoreSettingsBackup(store, NARRATOR_SCHEMAS).ok, true);
  assert.equal(roundTripSettings(store).worldAppearances?.mistport?.theme, "ink-mist");

  // >64 scopes fail backup & export loudly while preserving prior backup; 64 scopes round-trip.
  const gameStore = memStore({ theme: "ink-mist" });
  assert.equal(backupSettings(gameStore, new Date("2026-05-03T00:00:00.000Z"), NARRATOR_SCHEMAS).ok, true);
  const prior = gameStore.getItem(BACKUP_KEY)!;
  for (let i = 0; i < 65; i++) gameStore.setItem(`appearanceGame:g${100 + i}`, JSON.stringify({ theme: "lantern-chronicle" }));
  assert.deepEqual(backupSettings(gameStore, new Date("2026-05-03T01:00:00.000Z"), NARRATOR_SCHEMAS), { ok: false, reason: "too_many_scopes" });
  assert.equal(gameStore.getItem(BACKUP_KEY), prior);
  assert.deepEqual(prepareSettingsExport(gameStore, NARRATOR_SCHEMAS), { ok: false, reason: "too_many_scopes" });
  gameStore.removeItem("appearanceGame:g164");
  const ok64 = prepareSettingsExport(gameStore, NARRATOR_SCHEMAS);
  assert.ok(ok64.ok);
  const reparsed64 = parseSettingsJson(ok64.json, NARRATOR_SCHEMAS);
  assert.ok(reparsed64.ok && Object.keys(reparsed64.settings.gameAppearances ?? {}).length === 64);

  const worldStore = memStore();
  for (let i = 0; i < 65; i++) worldStore.setItem(`appearanceWorld:w${100 + i}`, JSON.stringify({ mode: "light" }));
  assert.deepEqual(backupSettings(worldStore, new Date("2026-05-03T03:00:00.000Z"), NARRATOR_SCHEMAS), { ok: false, reason: "too_many_scopes" });
  assert.deepEqual(prepareSettingsExport(worldStore, NARRATOR_SCHEMAS), { ok: false, reason: "too_many_scopes" });

  // Compact JSON fallback when pretty > 65,536 bytes; dense 64x32x20 rejects invalid_size; CJK UTF-8 byte cap enforced.
  const compactStore = memStore();
  const med = Object.fromEntries(Array.from({ length: 24 }, (_, j) => [`settingKey${j}`, "v".repeat(20)]));
  for (let i = 0; i < 64; i++) compactStore.setItem(`appearanceGame:s${100 + i}`, JSON.stringify({ themeSettings: { default: med } }));
  const compactRes = prepareSettingsExport(compactStore, NARRATOR_SCHEMAS);
  assert.ok(compactRes.ok && !compactRes.json.includes("\n") && new TextEncoder().encode(compactRes.json).byteLength <= MAX_SETTINGS_CHARS);
  assert.ok(new TextEncoder().encode(JSON.stringify(JSON.parse(compactRes.json), null, 2)).byteLength > MAX_SETTINGS_CHARS);
  assert.equal(parseSettingsJson(compactRes.json, NARRATOR_SCHEMAS).ok, true);

  const hugeStore = memStore();
  const dense = Object.fromEntries(Array.from({ length: 32 }, (_, j) => [`setting${j}`, "a".repeat(20)]));
  for (let i = 0; i < 64; i++) hugeStore.setItem(`appearanceGame:h${100 + i}`, JSON.stringify({ themeSettings: { default: dense } }));
  assert.deepEqual(prepareSettingsExport(hugeStore, NARRATOR_SCHEMAS), { ok: false, reason: "invalid_size" });

  const cjkSchemas: PluginSchemas = { "ann.cjk": { type: "object", properties: { notes: { type: "array", items: { type: "string" } } } } };
  const cjkNotes = Array.from({ length: 30 }, () => "\u6d77".repeat(800));
  const cjkOver = memStore({ pluginDefaults: JSON.stringify({ "ann.cjk": { notes: cjkNotes } }) });
  assert.deepEqual(prepareSettingsExport(cjkOver, cjkSchemas), { ok: false, reason: "invalid_size" });
  assert.deepEqual(backupSettings(cjkOver, new Date("2026-05-03T04:00:00.000Z"), cjkSchemas), { ok: false, reason: "invalid_size" });
  const rawCjk = JSON.stringify({ covelSettings: 1, settings: { pluginDefaults: { "ann.cjk": { notes: cjkNotes } } } });
  assert.ok(rawCjk.length < MAX_SETTINGS_CHARS && new TextEncoder().encode(rawCjk).byteLength > MAX_SETTINGS_CHARS);
  assert.deepEqual(parseSettingsJson(rawCjk, cjkSchemas), { ok: false, reason: "invalid_size" });

  const cjkOk = memStore({
    customThemes: JSON.stringify([{ id: "mist", name: "\u6d77\u98ce\u96fe\u6e2f", base: "default", overrides: { accent: "#2a8a7e" } }]),
    pluginDefaults: JSON.stringify({ "ann.cjk": { notes: ["\u6e2f\u53e3\u706f\u5854".repeat(40)] } }),
  });
  const cjkExp = prepareSettingsExport(cjkOk, cjkSchemas);
  assert.ok(cjkExp.ok);
  const cjkParsed = parseSettingsJson(cjkExp.json, cjkSchemas);
  assert.ok(cjkParsed.ok && cjkParsed.settings.customThemes?.[0]?.name === "\u6d77\u98ce\u96fe\u6e2f");

  // >16,384 single scope / global themeSettings rejected consistently on backup, export, import, and applySettings.
  const overTs: Record<string, Record<string, string>> = {};
  for (let i = 0; i < 13; i++) overTs[`theme${i}`] = Object.fromEntries(Array.from({ length: 32 }, (_, j) => [`k${j}`, "v".repeat(32)]));
  const overScope = { themeSettings: overTs };
  const overRaw = JSON.stringify(overScope);
  assert.ok(overRaw.length > 16_384 && overRaw.length < MAX_SETTINGS_CHARS);

  const rawOverGame = memStore({ theme: "ink-mist", "appearanceGame:ok": JSON.stringify({ theme: "lantern-chronicle" }) });
  assert.equal(backupSettings(rawOverGame, new Date("2026-05-03T05:00:00.000Z"), NARRATOR_SCHEMAS).ok, true);
  const keptBackup = rawOverGame.getItem(BACKUP_KEY)!;
  rawOverGame.setItem("appearanceGame:big", overRaw);
  assert.deepEqual(backupSettings(rawOverGame, new Date("2026-05-03T06:00:00.000Z"), NARRATOR_SCHEMAS), { ok: false, reason: "invalid_size" });
  assert.equal(rawOverGame.getItem(BACKUP_KEY), keptBackup);
  assert.deepEqual(prepareSettingsExport(rawOverGame, NARRATOR_SCHEMAS), { ok: false, reason: "invalid_size" });

  for (const badStore of [
    memStore({ "appearanceWorld:ok": JSON.stringify({ mode: "light" }), "appearanceWorld:big": overRaw }),
    memStore({ theme: "default", themeSettings: JSON.stringify(overTs) }),
  ]) {
    assert.deepEqual(backupSettings(badStore, new Date("2026-05-03T06:10:00.000Z"), NARRATOR_SCHEMAS), { ok: false, reason: "invalid_size" });
    assert.deepEqual(prepareSettingsExport(badStore, NARRATOR_SCHEMAS), { ok: false, reason: "invalid_size" });
  }
  assert.deepEqual(parseSettingsJson(JSON.stringify({ covelSettings: 1, settings: { gameAppearances: { big: overScope } } }), NARRATOR_SCHEMAS), { ok: false, reason: "invalid_size" });
  const cleanStore = memStore({ theme: "default" });
  assert.deepEqual(applySettings({ theme: "ink-mist", gameAppearances: { big: overScope } }, cleanStore), { ok: false, reason: "invalid_size" });
  assert.equal(cleanStore.getItem("theme"), "default");

  // Baseline settings diff sends only local edits, preserves non-overlapping remote edits, and flags overlapping conflicts.
  assert.deepEqual(
    diffPluginSettings({ a: 2, b: 1 }, { a: 1, b: 1 }, { a: 1, b: 9 }),
    { changed: { a: 2 }, conflicts: [] },
  );
  assert.deepEqual(
    diffPluginSettings({ a: 2, b: 1 }, { a: 1, b: 1 }, { a: 3, b: 9 }),
    { changed: {}, conflicts: ["a"] },
  );
  assert.deepEqual(
    diffPluginSettings({ a: 2, b: 1 }, { a: 1, b: 1 }, { a: 2, b: 9 }),
    { changed: { a: 2 }, conflicts: [] },
  );

  // Plugin capability & contract metadata drive exclusivity and scene write targets (with clean fallback when absent).
  const contractPlugins = [
    { id: "mod.narrator", provides: ["main@1"] },
    { id: "mod.combat", provides: ["combat@1"] },
    { id: "mod.char", provides: ["character@1", "persona@1"] },
    { id: "mod.persona", provides: ["persona@1"], uses: ["character@1"] },
    { id: "mod.stage", provides: ["scene@1"] },
  ];
  assert.equal(isPluginInSlot(contractPlugins[0]!, "main"), true);
  assert.equal(isPluginInSlot(contractPlugins[1]!, "combat"), true);
  assert.deepEqual(exclusivePeersOf("mod.persona", contractPlugins), ["mod.char"]);
  assert.deepEqual(exclusivePeersOf("mod.char", contractPlugins), ["mod.persona"]);
  assert.equal(resolveScenePluginId(contractPlugins, ["mod.narrator", "mod.stage"]), "mod.stage");
  assert.equal(resolveScenePluginId([{ id: "mod.custom-scene", labels: { "settings.cast.image": "Portrait" } }], ["mod.custom-scene"]), "mod.custom-scene");
  assert.equal(resolveScenePluginId([{ id: "mod.runtime-scene" }], ["mod.runtime-scene"], [{ plugin: "mod.runtime-scene" }]), "mod.runtime-scene");
  assert.deepEqual(exclusivePeersOf("official.persona", [{ id: "official.persona" }, { id: "official.character" }]), ["official.character"]);
  assert.equal(resolveScenePluginId([{ id: "official.scene" }], ["official.scene"]), "official.scene");
});

test("describePlugins exposes contract provides/uses metadata from loaded packs for UI resolution", async () => {
  const packs = findPacks();
  await loadPlugins(packs);
  const described = describePlugins(packs, "en");
  const sceneMeta = described.find((p) => p.id === "official.scene");
  const charMeta = described.find((p) => p.id === "official.character");
  const personaMeta = described.find((p) => p.id === "official.persona");
  assert.ok(sceneMeta?.provides?.includes("scene@1"), "official.scene exposes provides:[scene@1]");
  assert.ok(charMeta?.provides?.includes("character@1"), "official.character exposes provides:[character@1]");
  assert.ok(personaMeta?.provides?.includes("persona@1"), "official.persona exposes provides:[persona@1]");
  assert.equal(resolveScenePluginId(described, ["official.narrator", "official.scene"]), "official.scene");
  assert.ok(exclusivePeersOf("official.persona", described).includes("official.character"));
});
