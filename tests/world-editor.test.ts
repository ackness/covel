import assert from "node:assert/strict";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { checkPack } from "../cli/check.ts";
import { installFromZip, listInstalledPacks, removeInstalledPack } from "../cli/install.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { createProgram, loadWorld, resolveTrustGames } from "../cli/program.ts";
import { authorCreateWorld, authorTranslateWorld, checkWorldEditorData, readWorldEditorState, readWorldPackData, saveWorldEditorData } from "../cli/world-author.ts";
import type { WorldEditorState } from "../web/messages.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { makeStoredZip, runCli, startWeb, tempDir } from "./http-harness.ts";

async function writePack(packsDir: string, slug: string, files: Record<string, string>) {
  const dir = join(packsDir, slug);
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}

test("world editor: schemas, non-mutating check, narrator switch, regional keys, official worlds, shared/nested refs, conflict & themeSettings", async (t) => {
  const dir = await tempDir(t, "covel-g3-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db");

  // 1. Read schemas, non-mutating check, invalid save refusal, bilingual save, narrator swap.
  const created = await authorCreateWorld({ packsDir, gamesFile: gamesDb, prompt: "Bell tower in silver fog", slug: "silver-bell", gameplay: "chronicle", language: "en" });
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "silver-bell", targetLanguage: "zh" });
  const state = await readWorldEditorState(packsDir, "silver-bell", "en", gamesDb);
  assert.deepEqual(state.languages.sort(), ["en", "zh"]);
  assert.ok(state.schemas["official.narrator"]?.properties?.perspective && state.schemas["official.sheet"]?.properties?.values && state.schemas["official.plot"]?.properties?.points);

  const beforeWorld = await readFile(join(created.folder, "world.en.md"), "utf8");
  const badChk = await checkWorldEditorData(packsDir, "silver-bell", {
    language: "en", title: "X", summary: "X", main: state.main, plugins: state.plugins,
    settings: { ...state.settings, "official.narrator": { world: "# Edited\n" }, "official.plot": { points: [{ id: "p1", quest: "R", goal: "R", when: "R.", after: ["missing-id"] }] } },
  }, gamesDb);
  assert.equal(!badChk.ok && badChk.problems.some((p) => p.includes("missing-id")), true);
  assert.equal(await readFile(join(created.folder, "world.en.md"), "utf8"), beforeWorld);

  await assert.rejects(saveWorldEditorData(packsDir, "silver-bell", {
    version: state.version, language: "en", title: "X", summary: "X", main: state.main, plugins: state.plugins,
    settings: { ...state.settings, "official.sheet": { values: [{ id: "hp", name: "HP", rule: "r", start: 99, min: 0, max: 10 }] } },
  }, { gamesFile: gamesDb }), { code: "invalid_input" });

  const zhBefore = await readFile(join(created.folder, "world.zh.md"), "utf8");
  await saveWorldEditorData(packsDir, "silver-bell", {
    version: state.version, language: "en", title: "Silver Bell Revised", summary: "Updated.", main: state.main, plugins: state.plugins,
    settings: { ...state.settings, "official.narrator": { world: "# Silver Bell Revised\n\nBrass clapper.\n", perspective: "first", length: "short" } },
  }, { gamesFile: gamesDb });
  assert.equal(await readFile(join(created.folder, "world.zh.md"), "utf8"), zhBefore);

  const s2 = await readWorldEditorState(packsDir, "silver-bell", "en", gamesDb);
  await saveWorldEditorData(packsDir, "silver-bell", {
    version: s2.version, language: "en", title: "Silver Bell Dialogue", summary: "Dialogue.", main: "official.narrator-dialogue",
    plugins: state.plugins.map((id) => (id === "official.narrator" ? "official.narrator-dialogue" : id)),
    settings: { ...Object.fromEntries(Object.entries(state.settings).filter(([k]) => k !== "official.narrator")), "official.narrator-dialogue": { world: "# Dialogue\n\nLines.\n" } },
  }, { gamesFile: gamesDb });
  assert.deepEqual(readWorldPackData(packsDir, "silver-bell").manifest.settings["official.narrator-dialogue"]?.world, { file: { en: "world.en.md", zh: "world.zh.md" } });
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb)).problems, []);

  // 2. Complex official worlds round-trip cleanly.
  for (const builtin of ["lantern-barrow", "last-train", "haruka-academy"]) {
    const slug = `copy-${builtin}`;
    await cp(join(worldsFolder, builtin), join(packsDir, slug), { recursive: true });
    const ed = await readWorldEditorState(packsDir, slug, "en", gamesDb);
    assert.deepEqual(await checkWorldEditorData(packsDir, slug, { language: ed.language, title: `${ed.title} Edited`, summary: ed.summary, main: ed.main, ...(ed.first ? { first: ed.first } : {}), ...(ed.theme ? { theme: ed.theme } : {}), plugins: ed.plugins, settings: ed.settings }, gamesDb), { ok: true, problems: [] }, builtin);
  }

  // 3. Shared cross-language file ref split + regional zh-CN key + stale version conflict + missing version refusal.
  const sharedDir = await writePack(packsDir, "shared-ref", {
    "world.md": "# Shared English\n\nOriginal English.\n",
    "world.json": JSON.stringify({ title: { en: "Shared", "zh-CN": "Shared" }, summary: { en: "S", "zh-CN": "S" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: { file: { en: "world.md", "zh-CN": "world.md" } } } } }),
  });
  const sharedEd = await readWorldEditorState(packsDir, "shared-ref", "zh-CN", gamesDb);
  await saveWorldEditorData(packsDir, "shared-ref", { version: sharedEd.version, language: "zh-CN", title: "\u5171\u4eab\u4e16\u754c", summary: "\u7b80\u4ecb", main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: "# \u4e2d\u6587\n\n\u53ea\u6539\u4e2d\u6587\u3002\n" } } }, { gamesFile: gamesDb });
  assert.deepEqual(Object.keys(readWorldPackData(packsDir, "shared-ref").manifest.title).sort(), ["en", "zh-CN"]);
  assert.match(String((await loadWorld(sharedDir, "en")).start.settings["official.narrator"]?.world ?? ""), /Original English/);
  assert.match(String((await loadWorld(sharedDir, "zh-CN")).start.settings["official.narrator"]?.world ?? ""), /\u53ea\u6539\u4e2d\u6587/);
  await assert.rejects(saveWorldEditorData(packsDir, "shared-ref", { version: sharedEd.version, language: "en", title: "Stale", summary: "S", main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: "STALE" } } }, { gamesFile: gamesDb }), { code: "conflict" });
  await assert.rejects(saveWorldEditorData(packsDir, "shared-ref", { language: "en", title: "NoVer", summary: "S", main: "official.narrator", plugins: ["official.narrator"], settings: {} }, { gamesFile: gamesDb }), { code: "invalid_input" });

  // 4. Nested bilingual { file }, entry id rename conflict, same-language multi-ref copy-on-write, JSON string file, and optional min(1) bilingual field fail-closed.
  const nestedDir = await writePack(packsDir, "nested-ref", {
    "world.en.md": "# Nested\n", "world.zh.md": "# \u5d4c\u5957\n", "entry.en.md": "Guards lens.", "entry.zh.md": "\u770b\u5b88\u900f\u955c\u3002", "length.json": '"short"\n',
    "world.json": JSON.stringify({
      title: { en: "Nested", zh: "\u5d4c\u5957" }, summary: { en: "E", zh: "\u4e2d" }, main: "official.narrator", plugins: ["official.narrator", "official.lore"],
      settings: { "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } }, length: { file: { en: "length.json" } } }, "official.lore": { entries: [{ id: "keeper", name: "Maren", text: { file: { en: "entry.en.md", zh: "entry.zh.md" } } }] } },
    }),
  });
  const nestedEd = await readWorldEditorState(packsDir, "nested-ref", "en", gamesDb);
  assert.equal(nestedEd.settings["official.narrator"]?.length, "short");
  await saveWorldEditorData(packsDir, "nested-ref", { version: nestedEd.version, language: "en", title: "Nested Edited", summary: "E2", main: "official.narrator", plugins: ["official.narrator", "official.lore"], settings: { ...nestedEd.settings, "official.lore": { entries: [{ id: "keeper", name: "Maren", text: "Cracked lens." }] } } }, { gamesFile: gamesDb });
  assert.deepEqual([await readFile(join(nestedDir, "entry.en.md"), "utf8"), await readFile(join(nestedDir, "entry.zh.md"), "utf8"), JSON.parse(await readFile(join(nestedDir, "length.json"), "utf8"))], ["Cracked lens.", "\u770b\u5b88\u900f\u955c\u3002", "short"]);

  const nestedBefore = await readWorldEditorState(packsDir, "nested-ref", "en", gamesDb);
  const renamePayload = { version: nestedBefore.version, language: "en", title: "Nested Edited", summary: "E2", main: "official.narrator", plugins: ["official.narrator", "official.lore"], settings: { ...nestedBefore.settings, "official.lore": { entries: [{ id: "changed", name: "Maren", text: "Cracked lens." }] } } };
  assert.equal((await checkWorldEditorData(packsDir, "nested-ref", renamePayload, gamesDb)).ok, false);
  await assert.rejects(saveWorldEditorData(packsDir, "nested-ref", renamePayload, { gamesFile: gamesDb }), { code: "conflict" });

  await writePack(packsDir, "same-lang-ref", {
    "world.en.md": "# Same\n", "entry.en.md": "Shared note.",
    "world.json": JSON.stringify({ title: { en: "Same" }, summary: { en: "S" }, main: "official.narrator", plugins: ["official.narrator", "official.lore"], settings: { "official.narrator": { world: { file: { en: "world.en.md" } } }, "official.lore": { entries: [{ id: "first", name: "A", text: { file: { en: "entry.en.md" } } }, { id: "second", name: "B", text: { file: { en: "entry.en.md" } } }] } } }),
  });
  const slEd = await readWorldEditorState(packsDir, "same-lang-ref", "en", gamesDb);
  await saveWorldEditorData(packsDir, "same-lang-ref", { version: slEd.version, language: "en", title: "Same", summary: "S", main: "official.narrator", plugins: ["official.narrator", "official.lore"], settings: { ...slEd.settings, "official.lore": { entries: [{ id: "first", name: "A", text: "Edited A." }, { id: "second", name: "B", text: "Shared note." }] } } }, { gamesFile: gamesDb });
  assert.deepEqual(((await readWorldEditorState(packsDir, "same-lang-ref", "en", gamesDb)).settings["official.lore"]?.entries as { text: string }[]).map((e) => e.text), ["Edited A.", "Shared note."]);

  await writePack(packsDir, "bilingual-time", {
    "world.en.md": "# H\n", "world.zh.md": "# \u6e2f\n", "rule.en.md": "One watch.\n", "rule.zh.md": "\u4e00\u66f4\u3002\n", "months.en.json": '[{"name":"Frost","days":30}]', "months.zh.json": '[{"name":"\u971c\u6708","days":30}]',
    "world.json": JSON.stringify({ title: { en: "H", zh: "\u6e2f" }, summary: { en: "T", zh: "\u6d4b" }, main: "official.narrator", plugins: ["official.narrator", "official.time"], settings: { "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } }, "official.time": { clock: { rule: { file: { en: "rule.en.md", zh: "rule.zh.md" } }, months: { file: { en: "months.en.json", zh: "months.zh.json" } } } } } }),
  });
  const biEd = await readWorldEditorState(packsDir, "bilingual-time", "en", gamesDb);
  const biBase = { version: biEd.version, language: "en", title: "H", summary: "T", main: "official.narrator", plugins: ["official.narrator", "official.time"], settings: biEd.settings };
  for (const badSettings of [
    { ...biEd.settings, "official.time": { clock: { months: [{ name: "Frost", days: 30 }] } } },
    { ...biEd.settings, "official.time": { clock: {} } },
    { "official.narrator": biEd.settings["official.narrator"]!, "official.time": {} },
  ]) {
    assert.equal((await checkWorldEditorData(packsDir, "bilingual-time", { ...biBase, settings: badSettings }, gamesDb)).ok, false);
    await assert.rejects(saveWorldEditorData(packsDir, "bilingual-time", { ...biBase, settings: badSettings }, { gamesFile: gamesDb }), { code: "conflict" });
  }

  // 5. Broken symlink packsDir fails closed; theme switch & clear clear stale manifest.themeSettings.
  const brokenPacks = join(dir, "broken-packs");
  await symlink(join(dir, "missing"), brokenPacks);
  await assert.rejects(readWorldEditorState(brokenPacks, "bilingual-time", "en", gamesDb), { code: "not_allowed" });
  await assert.rejects(authorCreateWorld({ packsDir: brokenPacks, gamesFile: gamesDb, prompt: "X", slug: "broken", language: "en" }), { code: "not_allowed" });

  const themedDir = await writePack(packsDir, "themed-world", {
    "world.en.md": "# T\n",
    "world.json": JSON.stringify({ title: { en: "T" }, summary: { en: "T" }, theme: "ink-mist", themeSettings: { proseIndent: false }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: { file: { en: "world.en.md" } } } } }),
  });
  const t1 = await readWorldEditorState(packsDir, "themed-world", "en", gamesDb);
  await saveWorldEditorData(packsDir, "themed-world", { version: t1.version, language: "en", title: "T", summary: "T", theme: "ink-mist", main: "official.narrator", plugins: ["official.narrator"], settings: t1.settings }, { gamesFile: gamesDb });
  assert.deepEqual(JSON.parse(await readFile(join(themedDir, "world.json"), "utf8")).themeSettings, { proseIndent: false });
  const t2 = await readWorldEditorState(packsDir, "themed-world", "en", gamesDb);
  await saveWorldEditorData(packsDir, "themed-world", { version: t2.version, language: "en", title: "T", summary: "T", theme: "midnight-dossier", main: "official.narrator", plugins: ["official.narrator"], settings: t2.settings }, { gamesFile: gamesDb });
  const mSwitch = JSON.parse(await readFile(join(themedDir, "world.json"), "utf8"));
  assert.deepEqual([mSwitch.theme, mSwitch.themeSettings], ["midnight-dossier", undefined]);
  await writeFile(join(themedDir, "world.json"), JSON.stringify({ ...mSwitch, themeSettings: { dossierStamp: false } }));
  const t3 = await readWorldEditorState(packsDir, "themed-world", "en", gamesDb);
  await saveWorldEditorData(packsDir, "themed-world", { version: t3.version, language: "en", title: "T", summary: "T", theme: "", main: "official.narrator", plugins: ["official.narrator"], settings: t3.settings }, { gamesFile: gamesDb });
  const mClear = JSON.parse(await readFile(join(themedDir, "world.json"), "utf8"));
  assert.deepEqual([mClear.theme, mClear.themeSettings], [undefined, undefined]);

  // 6. ZIP-installed world stays managed after editor save; Postgres CLI install -> revise -> remove keeps dirId synced.
  const zipBytes = makeStoredZip([
    { name: "world.json", content: JSON.stringify({ title: { en: "Zip World" }, summary: { en: "Z" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: { file: { en: "world.en.md" } } } } }) },
    { name: "world.en.md", content: "# Zip\n" },
  ]);
  installFromZip({ zipBytes, packsDir, gamesPath: gamesDb, slug: "zip-world", name: "zip-world.zip" });
  const zEd = await readWorldEditorState(packsDir, "zip-world", "en", gamesDb);
  await saveWorldEditorData(packsDir, "zip-world", { version: zEd.version, language: "en", title: "Zip Edited", summary: "Z", main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: "# Zip\n" } } }, { gamesFile: gamesDb });
  assert.equal(listInstalledPacks(packsDir, gamesDb)[0]?.title, "Zip Edited");
  removeInstalledPack({ slug: "zip-world", packsDir, gamesPath: gamesDb });

  const pgPacks = join(dir, "pg-packs"), pgModels = join(dir, "pg-models", "none.json"), pgUrl = "postgres://u:p@127.0.0.1:5432/covel_test", zipPath = join(dir, "pg.zip");
  await mkdir(join(dir, "pg-models"), { recursive: true }); await writeFile(zipPath, zipBytes);
  assert.equal((await runCli(["cli/pack.ts", "--packs", pgPacks, "--games", pgUrl, "--models", pgModels, "install", zipPath, "--id", "pg-world"])).status, 0);
  assert.equal((await runCli(["cli/pack.ts", "--packs", pgPacks, "--games", pgUrl, "--models", pgModels, "revise", "pg-world", "Add tower"])).status, 0);
  const pgState = resolveTrustGames({ games: pgUrl, models: pgModels, packs: pgPacks });
  assert.equal(listInstalledPacks(pgPacks, pgState)[0]?.slug, "pg-world");
  assert.equal((await runCli(["cli/pack.ts", "--packs", pgPacks, "--games", pgUrl, "--models", pgModels, "remove", "pg-world"])).status, 0);
  assert.equal(listInstalledPacks(pgPacks, pgState).length, 0);
});

test("Web /worlds/editor API enforces auth, CSRF, stale 409, missing-version 400, public/:memory: 403, and plays edited world", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-g3-web-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db"), modelsPath = join(dir, "none.json");
  await mkdir(packsDir, { recursive: true });
  await authorCreateWorld({ packsDir, gamesFile: gamesDb, prompt: "Clockwork harbor", slug: "clock-harbor", gameplay: "story", language: "en" });
  await writePack(packsDir, "code-pack", { "world.json": JSON.stringify({ title: { en: "C" }, main: "official.narrator", plugins: ["official.narrator"], settings: {} }), "index.ts": "export default {};" });

  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: modelsPath });
  clean.add(() => prog.close());
  const web = await startWeb(clean, { ...prog, password: "secret" });
  const auth = { authorization: `Basic ${Buffer.from("u:secret").toString("base64")}` };

  assert.equal((await web.get("/worlds/editor/clock-harbor")).status, 401);
  assert.equal((await web.get("/worlds/editor/clock-harbor", { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await web.get("/worlds/editor/mistport", auth)).status, 403);
  assert.equal((await web.get("/worlds/editor/code-pack", auth)).status, 403);
  assert.equal((await web.get("/worlds/editor/..%2Fetc", auth)).status, 400);

  const ed = (await web.get<WorldEditorState>("/worlds/editor/clock-harbor?language=en", auth)).body;
  const payload = { version: ed.version, language: ed.language, title: "Clockwork Deluxe", summary: "Time.", main: ed.main, plugins: [...ed.plugins, "official.time"], settings: { ...ed.settings, "official.narrator": { world: "# Deluxe\n", perspective: "second" } } };
  assert.deepEqual((await web.post("/worlds/editor/clock-harbor/check", payload, auth)).body, { ok: true, problems: [] });
  const sav = await web.post("/worlds/editor/clock-harbor/save?language=en", payload, auth);
  assert.equal(sav.status === 200 && sav.body.worlds.find((w: { id: string }) => w.id === "clock-harbor")?.title === "Clockwork Deluxe", true);
  assert.equal((await web.post("/worlds/editor/clock-harbor/save?language=en", { ...payload, title: "Stale" }, auth)).status, 409);
  const { version: _v, ...noVer } = payload;
  assert.equal((await web.post("/worlds/editor/clock-harbor/save?language=en", noVer, auth)).status, 400);
  assert.equal((await web.post("/games", { world: "clock-harbor", language: "en" }, auth)).status, 200);

  const visitors = await createPublicVisitors({});
  clean.add(() => visitors.disposeAll());
  const pub = await startWeb(clean, { public: visitors });
  assert.deepEqual([(await pub.get("/worlds/editor/clock-harbor")).status, (await pub.post("/worlds/editor/clock-harbor/save", payload)).status], [403, 403]);
  const mem = await createProgram({ games: ":memory:", packs: packsDir, models: modelsPath });
  clean.add(() => mem.close());
  assert.equal((await (await startWeb(clean, mem)).get("/worlds/editor/clock-harbor")).status, 403);
});
