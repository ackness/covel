import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, fail, main as mainContract, view as viewContract, type Json, type Step } from "#kernel";
import { model } from "#contracts/model";
import { relations as relationsContract } from "#contracts/relations";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { isEditableWorldPack } from "../cli/world-author.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models } from "../plugins/models/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { createUpdateService } from "../web/build-info.ts";
import type { ScreenEvent, Start } from "../web/messages.ts";
import { indexVersions, versionsOf } from "../web/server.ts";
import { initialWorld, parseInline, proposalCards } from "../web/shared/format.ts";
import { applySettings, type StoreLike } from "../web/shared/settings-data.ts";
import { cleanup } from "./cleanup.ts";
import { rawHttp, startWeb, tempDir } from "./http-harness.ts";

const basePacks = findPacks();
const { plugins: basePlugins, texts: baseTexts } = await loadPlugins(basePacks);
const UNTIL_DONE = (e: ScreenEvent) => e.type === "views" || e.type === "removed";

async function setup(t: TestContext, opts: { password?: string; folder?: string; gamesDb?: string; modelPlugin?: ReturnType<typeof models>; hasModel?: boolean } = {}) {
  const clean = cleanup(t);
  const packs = opts.folder ? findPacks({ packs: opts.folder }) : basePacks;
  const loaded = opts.folder ? await loadPlugins(packs, opts.gamesDb) : { plugins: basePlugins, texts: baseTexts };
  const store = storageSqlite(":memory:");
  clean.add(() => store.close());
  const kernel = createKernel({
    plugins: [store, opts.modelPlugin ?? modelDemo(), ...loaded.plugins],
    texts: loaded.texts,
    random: () => 0.5,
  });
  const web = await startWeb(clean, { kernel, hasModel: opts.hasModel ?? false, packs, password: opts.password });
  const postRaw = async (path: string, body: Json, type = "application/json") =>
    (await (await fetch(web.base + path, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) })).json()) as any;
  return { ...web, postRaw, kernel, packs, clean };
}

test("two pages follow one game in different languages, undo races cleanly, and /start localizes worlds and themes", async (t) => {
  const { base, postRaw, watch } = await setup(t);
  const { id } = await postRaw("/games", { world: "mistport", language: "en" });
  for (const option of ["apprentice", "climbing", "honest"]) await postRaw(`/games/${id}/call`, { name: "character@1/choose", input: { option }, request: option });
  const english = await watch(id, "en");
  await english(UNTIL_DONE);
  await postRaw(`/games/${id}/call`, { name: "main@1/respond", input: { text: "I am Ash" }, request: "r0" });
  const handoff = await english(UNTIL_DONE);
  assert.deepEqual(handoff.map((e) => e.type), ["step", "generating_story", "preview", "settling", "step", "views"]);
  const chinese = await watch(id, "zh-CN");
  assert.equal((await chinese(UNTIL_DONE))[0]!.type, "screen");

  await postRaw(`/games/${id}/call`, { name: "main@1/respond", input: { text: "I start a fight" }, request: "r1" });
  const [en, zh] = await Promise.all([english(UNTIL_DONE), chinese(UNTIL_DONE)]);
  assert.ok(en.some((e) => e.type === "step" && e.step.said === "I start a fight" && e.step.request === "r1" && e.step.shows[0]!.story));
  assert.match(JSON.stringify(en.at(-1)), /"Attack"/);
  assert.match(JSON.stringify(zh.at(-1)), /"\u653b\u51fb"/);

  const views = en.at(-1)!;
  assert.ok(views.type === "views" && views.undo);
  assert.ok(views.status.some((item) => item.plugin === "official.sheet"));
  assert.ok(views.panel.some((item) => item.plugin === "official.plot"));
  assert.ok(views.focus.some((item) => item.plugin === "official.combat"));
  await postRaw(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "r2", seen: views.seen });
  const late = await postRaw(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "r3", seen: views.seen });
  assert.equal(late.error.code, "expired");
  const screen = (await english(UNTIL_DONE)).find((e) => e.type === "screen");
  assert.ok(screen && !JSON.stringify(screen).includes("I start a fight"));

  const start = (await (await fetch(`${base}/start?language=ja`)).json()) as Start;
  assert.deepEqual(start.games.map((g) => [g.id, g.world]), [[id, "mistport"]]);
  assert.equal(start.texts.undo, "\u5143\u306b\u623b\u3059");
  assert.equal(start.texts.follow_world, "\u4e16\u754c\u306b\u5408\u308f\u305b\u308b");
  assert.deepEqual(start.themes.map((th) => [th.id, th.title]), [
    ["breeze-stage", "\u6f6e\u98a8\u30b9\u30c6\u30fc\u30b8"],
    ["default", "\u6a19\u6e96"],
    ["gallery", "\u30ae\u30e3\u30e9\u30ea\u30fc"],
    ["ink-mist", "\u58a8\u9727"],
    ["lantern-chronicle", "\u706f\u706b\u5e74\u4ee3\u8a18"],
    ["midnight-dossier", "\u6df1\u591c\u30d5\u30a1\u30a4\u30eb"],
  ]);
  const mistport = start.worlds.find((w) => w.id === "mistport");
  assert.deepEqual([mistport?.theme, mistport?.style], ["ink-mist", "style.css"]);
  assert.deepEqual(start.worlds.map((w) => w.id).sort(), ["haruka-academy", "lantern-barrow", "last-train", "mistport"]);
});

test("save/restore lifecycle, strict save validation, and removal ending open SSE streams", async (t) => {
  const { base, postRaw, watch, kernel } = await setup(t);
  const { id } = await postRaw("/games", { world: "mistport", language: "en" });
  const pages = await Promise.all(["en", "ja"].map((lang) => watch(id, lang)));
  await Promise.all(pages.map((r) => r(UNTIL_DONE)));
  await postRaw(`/games/${id}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "one" });
  await postRaw(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "undo" });

  const download = await fetch(`${base}/games/${id}/save`);
  assert.equal(download.status, 200);
  assert.ok(download.headers.get("content-disposition")?.includes(`${id}.json`));
  assert.equal(download.headers.get("cache-control"), "no-store");
  const file: { covel: number; steps: Step[] } = await download.json();
  assert.deepEqual(file, { covel: 1, steps: await kernel.save(id) });
  assert.ok(file.steps.some((step) => step.call.request === "one"));

  const copy = await postRaw("/restore", file);
  const again = await postRaw("/restore", file);
  assert.ok(copy.id && copy.id !== id && again.id && again.id !== copy.id);
  assert.deepEqual(await kernel.save(copy.id), file.steps);

  await Promise.all(pages.map(async (r) => { await r(UNTIL_DONE); await r(UNTIL_DONE); }));
  assert.equal(await postRaw(`/games/${id}/remove`, null), null);
  for (const r of pages) assert.deepEqual(await r(UNTIL_DONE), [{ type: "removed" }]);
  assert.equal((await postRaw(`/games/${id}/events`, null)).error.code, "not_found");
  assert.deepEqual(await kernel.save(copy.id), file.steps);

  // Another client replaces a game without going through the Web removal route.
  const viewer = await watch(copy.id, "en");
  await viewer(UNTIL_DONE);
  await kernel.remove(copy.id);
  await kernel.restore(copy.id, file.steps);
  const choose = { name: "character@1/choose", input: { option: "apprentice" }, request: "after", seen: file.steps.length - 1 };
  assert.equal((await postRaw(`/games/${copy.id}/call`, choose)).error?.code, "expired");
  assert.deepEqual(await viewer(UNTIL_DONE), [{ type: "removed" }]);
  assert.deepEqual(await kernel.save(copy.id), file.steps);
  await (await watch(copy.id, "en"))(UNTIL_DONE);
  assert.ok((await postRaw(`/games/${copy.id}/call`, choose)).ok);

  // Bad files, missing packs, and body size caps leave no stray games.
  const first = structuredClone(file.steps[0]) as any;
  const extra = { ...first, seq: 1, parent: 0, changes: [], call: { ...first.call, name: "kernel@1/change", input: { extension: "missing" } } };
  assert.equal((await postRaw("/restore", { covel: 1, steps: [first, extra] })).error.code, "missing_pack");
  for (const bad of [
    null, {}, { ...file, covel: 2 }, { ...file, script: "code" }, { covel: 1, steps: [] },
    { covel: 1, steps: [{ ...first, seq: 1 }] }, { covel: 1, steps: [{ ...first, time: "never" }] },
    { covel: 1, steps: [{ ...first, shows: [{ plugin: "official.sheet", block: { type: "choices", options: [] } }] }] },
    { covel: 1, steps: [{ ...first, changes: first.changes.filter((c: Step["changes"][number]) => c.key !== "plugins") }] },
    { covel: 1, steps: [{ ...first, changes: first.changes.filter((c: Step["changes"][number]) => c.key !== "settings") }] },
  ]) {
    const res = await fetch(`${base}/restore`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bad) });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "invalid_save");
  }
  const checkMissing = async (mutate: () => void, undo: () => void) => {
    mutate();
    assert.equal((await postRaw("/restore", { covel: 1, steps: [first] })).error.code, "missing_pack");
    undo();
  };
  await checkMissing(() => { first.call.input.world = "missing"; }, () => { first.call.input.world = "mistport"; });
  await checkMissing(() => { first.call.input.extensions = ["missing"]; }, () => { first.call.input.extensions = []; });
  const plugins = first.changes.find((c: Step["changes"][number]) => c.key === "plugins").value as string[];
  await checkMissing(() => { plugins.push("unknown.plugin"); }, () => { plugins.pop(); });

  const countBefore = (await kernel.list()).length;
  first.call.request = "a".repeat(110_000);
  assert.equal((await postRaw("/games", { ...first.call.input, language: "en", padding: first.call.request })).error.code, "invalid_input");
  assert.ok((await postRaw("/restore", { covel: 1, steps: [first] })).id);
  assert.equal((await postRaw("/restore", "x".repeat(16_000_000))).error.code, "save_too_large");
  assert.equal((await kernel.list()).length, countBefore + 1);

  const ja: Start = await (await fetch(`${base}/start?language=ja`)).json();
  assert.match(ja.texts.invalid_save!, /\u30bb\u30fc\u30d6/);
  assert.match(ja.texts.missing_pack!, /\u30d7\u30e9\u30b0\u30a4\u30f3/);
});

test("auth, CSRF, host guard, static theme/font/style serving, and path traversal blocks", async (t) => {
  const locked = await setup(t, { password: "open sesame" });
  const local = await setup(t);

  // Password gate on UI, API, saves, themes, styles, and cover assets.
  const authGet = (path: string, password?: string) =>
    fetch(locked.base + path, { headers: password === undefined ? {} : { authorization: `Basic ${btoa(`me:${password}`)}` } });
  for (const path of ["/", "/start", "/worlds/mistport/cover.webp", "/themes/breeze-stage/theme.css", "/worlds/mistport/style.css"]) {
    assert.equal((await authGet(path)).status, 401);
    assert.equal((await authGet(path, "open")).status, 401);
    assert.equal((await authGet(path, "open sesame")).status, 200);
  }
  assert.equal((await authGet("/worlds/mistport/world.json", "open sesame")).status, 404);
  for (const path of ["/restore", "/games/g/remove", "/games/g/save"]) {
    const method = path.endsWith("/save") ? "GET" : "POST";
    assert.equal((await fetch(locked.base + path, { method })).status, 401);
    assert.equal((await fetch(local.base + path, { method, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    if (method === "POST") {
      assert.equal((await fetch(local.base + path)).status, 404);
      assert.equal((await local.postRaw(path, null, "text/plain")).error.code, "invalid_input");
    }
  }

  // Theme stylesheets & bundled woff2 fonts.
  for (const [path, fragment] of [
    ["/themes/default/theme.css", "Studio"],
    ["/themes/ink-mist/theme.css", "#f0f1ec"],
    ["/themes/lantern-chronicle/theme.css", "--theme-glow"],
    ["/themes/midnight-dossier/theme.css", "data-theme-grid"],
    ["/themes/breeze-stage/theme.css", "--theme-blur"],
    ["/themes/gallery/theme.css", "data-theme-scenery"],
    ["/worlds/mistport/style.css", "official.sheet"],
  ] as const) {
    const res = await fetch(local.base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-type") ?? "", /^text\/css\b/);
    assert.equal(res.headers.get("content-security-policy"), "default-src 'self'");
    assert.ok((await res.text()).includes(fragment), path);
  }
  for (const font of [
    "/themes/default/geist-latin-wght-normal.woff2",
    "/themes/default/fraunces-latin-opsz-normal.woff2",
    "/themes/default/fraunces-latin-opsz-italic.woff2",
    "/themes/default/newsreader-latin-wght-normal.woff2",
    "/themes/default/newsreader-latin-wght-italic.woff2",
  ]) {
    const res = await fetch(local.base + font);
    assert.equal(res.status, 200, font);
    assert.equal(res.headers.get("content-type"), "font/woff2");
  }

  // Path tricks, cross-site fetches, and DNS-rebinding Host header refused.
  for (const bad of [
    "/themes/default/LICENSE-Geist.txt", "/themes/breeze-stage/theme.json", "/themes/breeze-stage/..%2F..%2Fpackage.json",
    "/themes/..%2Fworlds/mistport/style.css", "/themes/%ZZ/theme.css", "/themes/missing/theme.css", "/themes/breeze-stage/sub/a.css",
    "/worlds/mistport/world.json", "/worlds/mistport/world.en.md", "/worlds/mistport/..%2Flantern-barrow/world.en.md",
    "/worlds/mistport/..%2Fworld.json", "/worlds/%ZZ/cover.webp",
  ]) {
    assert.equal((await fetch(local.base + bad)).status, 404, bad);
  }
  assert.equal((await fetch(`${local.base}/themes/breeze-stage/theme.css`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await fetch(`${local.base}/start`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await local.postRaw("/games", { world: "mistport", language: "en" }, "text/plain")).error.code, "invalid_input");
  assert.equal((await local.postRaw("/games", { world: "../worlds/mistport", language: "en" })).error.code, "not_found");
  assert.equal((await local.postRaw("/games/..%2F..%2Fsecret/events", null)).ok, false);
  assert.equal((await local.postRaw("/games//call", { world: "mistport", language: "en" })).ok, false);
  assert.equal((await rawHttp(local.port, { method: "GET", path: "/start", headers: { host: "evil.example" } })).status, 403);
});

test("external packs, extensions, symlinks, .mp4/.webm world video assets, and rename/clear", async (t) => {
  const root = await tempDir(t);
  const title = { en: "Port" };
  const world = { title, main: "official.narrator", plugins: ["official.narrator"], cover: "sea.png", theme: "port", style: "style.css" };
  for (const [id, data] of Object.entries({
    port: world, mistport: world, broken: { title },
    journal: { title, extends: "port", plugins: ["official.journal", "official.lore"], settings: { "official.lore": { entries: [{ id: "fox", name: "Fox", text: "Secret." }] } } },
    fog: { title, extends: "port", plugins: ["ann.fog"] },
    vidworld: { title: { en: "Video World" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: "A projection booth." } } },
  })) {
    await mkdir(join(root, id));
    await writeFile(join(root, id, "world.json"), JSON.stringify(data));
  }
  const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const webmBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x84]), Buffer.from("webm")]);
  await writeFile(join(root, "vidworld/clip.mp4"), mp4Bytes);
  await writeFile(join(root, "vidworld/clip.webm"), webmBytes);
  assert.equal(isEditableWorldPack(join(root, "vidworld"), root), true, ".mp4 and .webm world assets stay editable");

  for (const id of ["official.plot", "official.storage-sqlite"]) {
    await mkdir(join(root, id));
    await writeFile(join(root, id, "plugin.json"), JSON.stringify({ id, title, summary: title }));
    await writeFile(join(root, id, "index.ts"), 'throw new Error("never");');
  }
  await mkdir(join(root, "breeze-stage"));
  await writeFile(join(root, "breeze-stage/theme.json"), JSON.stringify({ title }));
  await writeFile(join(root, "breeze-stage/theme.css"), "body {}");
  await writeFile(join(root, "fog/plugin.json"), JSON.stringify({ id: "ann.fog", title, summary: title }));
  await writeFile(join(root, "fog/index.ts"), 'throw new Error("never");');
  await writeFile(join(root, "port/theme.json"), JSON.stringify({ title }));
  for (const name of ["theme.css", "style.css", "sea.png"]) await writeFile(join(root, "port", name), name);
  await symlink(join(root, "fog/index.ts"), join(root, "port/leak.css"));

  const { base, postRaw, kernel, packs, watch } = await setup(t, { folder: root });
  assert.match(packs.errors.get(join(root, "broken"))!, /main/);
  assert.match(packs.errors.get(join(root, "mistport"))!, /Duplicate world/);
  assert.match(packs.errors.get(join(root, "breeze-stage"))!, /Duplicate theme/);
  for (const id of ["official.plot", "official.storage-sqlite"]) assert.match(packs.errors.get(join(root, id))!, /Duplicate plugin/);

  const readStart = async () => (await (await fetch(`${base}/start`)).json()) as Start;
  const { worlds, themes } = await readStart();
  assert.ok(themes.some((th) => th.id === "port"));
  assert.equal(worlds.find((w) => w.id === "mistport")?.theme, "ink-mist");
  assert.ok(!worlds.some((w) => ["broken", "journal", "fog"].includes(w.id)));
  const port = worlds.find((w) => w.id === "port")!;
  assert.deepEqual(port.extensions.map(({ id }) => id), ["fog", "journal"]);
  assert.match(port.extensions[0]!.problem!, /ann.fog.*not trusted/);

  for (const path of ["themes/port/theme.css", "worlds/port/style.css", "worlds/port/sea.png"])
    assert.equal(await (await fetch(`${base}/${path}`)).text(), path.split("/")[2]);
  assert.equal((await fetch(`${base}/worlds/port/leak.css`)).status, 404);
  for (const [file, mime, bytes] of [["clip.mp4", "video/mp4", mp4Bytes], ["clip.webm", "video/webm", webmBytes]] as const) {
    const res = await fetch(`${base}/worlds/vidworld/${file}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), mime);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  }

  const start = (w: string, ext: string) => postRaw("/games", { world: w, language: "en", extensions: [ext] });
  assert.equal((await start("mistport", "journal")).error.code, "invalid_input");
  assert.match((await start("port", "fog")).error.message, /not trusted/);
  const { id } = await start("port", "journal");
  assert.ok((await kernel.open(id)).plugins().find((p) => p.id === "official.journal")?.on);
  assert.deepEqual((await kernel.list())[0]?.origin, { world: "port", extensions: ["journal"] });

  // Extension apply/idempotency/expiry/undo + game rename/clear.
  await kernel.create({ id: "port-manual", main: world.main, plugins: world.plugins });
  await kernel.create({ id: "unrelated", main: world.main, plugins: world.plugins, origin: { world: "port", extensions: [] } });
  const events = await watch("unrelated", "en");
  const before = (await events()).at(-1)!;
  assert.ok(before.type === "views" && !before.extensions.length);
  const change = (request: string, input: Json) => postRaw("/games/unrelated/call", { name: "kernel@1/change", request, input, seen: before.seen });
  assert.ok((await change("extend", { extension: "journal" })).ok);
  assert.ok((await change("extend", { extension: "journal" })).ok);
  assert.equal((await change("other", { extension: "journal" })).error.code, "expired");
  assert.equal((await change("late", { off: ["official.journal"] })).error.code, "expired");
  const after = await events();
  assert.match(JSON.stringify(after), /Port.*Undo/);
  assert.doesNotMatch(JSON.stringify(after), /Secret|Fox/);
  const views = after.at(-1)!;
  assert.ok(views.type === "views" && views.extensions.includes("journal") && views.on.includes("official.journal"));
  await postRaw("/games/unrelated/call", { name: "kernel@1/undo", request: "back", input: null });
  const undone = (await events()).at(-1)!;
  assert.ok(undone.type === "views" && !undone.extensions.length);

  await postRaw(`/games/${id}/rename`, { title: "Night Watch" });
  const { games: renamed } = await readStart();
  assert.equal(renamed.find((g) => g.id === id)?.title, "Night Watch");
  assert.equal(renamed.find((g) => g.id === "port-manual")?.world, null);
  assert.equal(renamed.find((g) => g.id === "unrelated")?.world, "port");
  await postRaw(`/games/${id}/rename`, { title: "   " });
  assert.equal((await readStart()).games.find((g) => g.id === id)?.title, undefined);
  const missing = await postRaw("/games/no-such-game/rename", { title: "Ghost" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "not_found");
});

test("built web-ui enforces strict per-request nonce CSP and fails loudly when assets are missing", async (t) => {
  const clean = cleanup(t);
  const store = storageSqlite(":memory:");
  clean.add(() => store.close());
  const kernel = createKernel({ plugins: [store, modelDemo(), ...basePlugins], texts: baseTexts, random: () => 0.5 });

  // Missing dist, script, modulepreload, CSS, or modulepreload-only index.html (Codex #15 & R2 #15) fails loudly.
  const missingDir = await tempDir(clean, "covel-missing-ui-");
  await assert.rejects(() => startWeb(clean, { kernel, hasModel: false, packs: basePacks, uiDir: missingDir }), /Built UI missing; run pnpm --dir web-ui run build/);
  await writeFile(join(missingDir, "index.html"), '<!doctype html><html><head><script src="/ui/missing.js"></script></head><body></body></html>');
  await assert.rejects(() => startWeb(clean, { kernel, hasModel: false, packs: basePacks, uiDir: missingDir }), /Built UI missing; run pnpm --dir web-ui run build/);
  await mkdir(join(missingDir, "ui"), { recursive: true });
  await writeFile(join(missingDir, "ui", "entry.js"), "console.log(1);\n");
  await writeFile(join(missingDir, "index.html"), '<!doctype html><html><head><script type="module" src="/ui/entry.js"></script><link rel="modulepreload" href="/ui/runtime.js"><link rel="stylesheet" href="/ui/app.css"></head><body></body></html>');
  await assert.rejects(() => startWeb(clean, { kernel, hasModel: false, packs: basePacks, uiDir: missingDir }), /runtime\.js/);
  await writeFile(join(missingDir, "ui", "runtime.js"), "export {};\n");
  await assert.rejects(() => startWeb(clean, { kernel, hasModel: false, packs: basePacks, uiDir: missingDir }), /app\.css/);
  await writeFile(join(missingDir, "ui", "app.css"), "body{}\n");
  await startWeb(clean, { kernel, hasModel: false, packs: basePacks, uiDir: missingDir });
  await writeFile(join(missingDir, "index.html"), '<!doctype html><html><head><link rel="modulepreload" href="/ui/runtime.js"><link rel="stylesheet" href="/ui/app.css"></head><body></body></html>');
  await assert.rejects(() => startWeb(clean, { kernel, hasModel: false, packs: basePacks, uiDir: missingDir }), /Built UI missing; run pnpm --dir web-ui run build/);

  const { base } = await setup(t);
  const [root1, root2] = await Promise.all([fetch(`${base}/`), fetch(`${base}/`)]);
  assert.equal(root1.status, 200);
  assert.match(root1.headers.get("content-type") ?? "", /^text\/html\b/);
  assert.equal(root1.headers.get("x-content-type-options"), "nosniff");
  assert.equal(root1.headers.get("cache-control"), "no-cache");
  const csp1 = root1.headers.get("content-security-policy") ?? "";
  const csp2 = root2.headers.get("content-security-policy") ?? "";
  assert.match(csp1, /script-src 'self'/);
  assert.match(csp1, /frame-ancestors 'none'/);
  assert.match(csp1, /object-src 'none'/);
  assert.doesNotMatch(csp1, /unsafe-inline/);
  const nonce1 = csp1.match(/style-src 'self' 'nonce-([\w-]+)'/)?.[1];
  const nonce2 = csp2.match(/style-src 'self' 'nonce-([\w-]+)'/)?.[1];
  assert.ok(nonce1 && nonce2 && nonce1 !== nonce2);
  const html = await root1.text();
  assert.ok(html.includes(`<meta name="csp-nonce" content="${nonce1}" />`));
  const assetMatch = html.match(/\/ui\/[\w-]+(?:\.[\w-]+)*\.(?:js|css)/);
  assert.ok(assetMatch);
  const bundle = await fetch(`${base}${assetMatch[0]}`);
  assert.equal(bundle.status, 200);
  assert.equal(bundle.headers.get("x-content-type-options"), "nosniff");
  assert.match(bundle.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(bundle.headers.get("content-security-policy"), "default-src 'self'");
  assert.equal((await fetch(`${base}/icon.png`)).status, 200);
  assert.equal((await fetch(`${base}/assets`)).status, 200);
  for (const bad of [
    "/page.js", "/format.ts", "/start.ts", "/settings/models.ts", "/style.css", "/styles/start.css",
    "/tsconfig.json", "/../server.ts", "/%2e%2e/server.ts", "/missing.ts", "/a/b/c.ts",
    "/ui/../index.html", "/ui/%2e%2e/index.html", "/ui/missing.js", "/ui/sub/a.js",
  ]) {
    assert.equal((await fetch(base + bad)).status, 404, bad);
  }
});

test("SSE streams settings notices, scene isolation, sound blocks, goto rewrites, and live reasoning without judge leaks", async (t) => {
  // 1. Combined custom plugin covering settings set/undo/restore, views.scene routing, and sound step/view blocks.
  const root = await tempDir(t);
  const packsDir = join(root, "packs");
  const folder = join(packsDir, "combo");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.combo", title: { en: "Combo" }, summary: { en: "Scene/Sound/Set" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Combo" }, main: "official.narrator", plugins: ["official.narrator", "ann.combo"],
    settings: { "official.narrator": { world: "Misty waves." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    import { review } from "#contracts/review";
    import { z } from "zod";
    export default definePlugin({
      id: "ann.combo",
      settings: z.strictObject({ tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }) }),
    })
      .provide(review, { async review(_, ctx) { await ctx.show({ type: "sound", asset: "combo/chime.ogg" }); return null; } })
      .provide(view, {
        show: async (_, ctx) => [
          { place: "scene", block: { type: "card", title: "Harbour", image: "w/bg.webp" } },
          { place: "panel", block: { type: "text", text: ctx.settings.tone } },
          { place: "panel", block: { type: "sound", asset: "combo/bgm.ogg", loop: true } },
        ],
      });
  `);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.combo": consent(snapshot(folder).digest, []) }));
  const combo = await setup(t, { folder: packsDir, gamesDb: join(root, "games.db") });
  const { id } = await combo.postRaw("/games", { world: "combo", language: "en" });
  const stream = await combo.watch(id, "en");
  const initEvents = await stream();
  const initSteps = initEvents.flatMap((e) => (e.type === "screen" ? e.steps : e.type === "step" ? [e.step] : []));
  assert.deepEqual(initSteps.flatMap((s) => s.shows).find((s) => s.block.type === "sound"), { block: { type: "sound", asset: "combo/chime.ogg", loop: false }, story: false });
  const firstViews = initEvents.at(-1)!;
  assert.ok(firstViews.type === "views");
  assert.ok(firstViews.scene.some((v) => v.block.type === "card" && v.block.title === "Harbour"));
  assert.doesNotMatch(JSON.stringify([firstViews.status, firstViews.panel, firstViews.focus, firstViews.ideas]), /Harbour/);
  assert.ok(firstViews.panel.some((v) => v.block.type === "text" && v.block.text === "calm"));
  assert.ok(firstViews.panel.some((v) => v.block.type === "sound" && v.block.asset === "combo/bgm.ogg" && v.block.loop === true));

  assert.equal((await combo.postRaw(`/games/${id}/call`, { name: "kernel@1/change", input: { set: { "ann.combo": { tone: "tense" } } }, request: "set1", seen: firstViews.seen })).ok, true);
  const after = await stream();
  const stepEv = after.find((e) => e.type === "step");
  assert.ok(stepEv?.type === "step" && stepEv.step.shows[0]?.block.type === "text" && /Updated Combo/.test(stepEv.step.shows[0].block.text));
  const afterViews = after.at(-1)!;
  assert.ok(afterViews.type === "views" && afterViews.panel.some((v) => v.block.type === "text" && v.block.text === "tense"));
  const restored = await combo.postRaw("/restore", await (await fetch(`${combo.base}/games/${id}/save`)).json());
  assert.ok(restored.id && restored.id !== id);
  assert.ok((await (await combo.kernel.open(restored.id)).views()).some((v) => v.block.type === "text" && v.block.text === "tense"));
  await combo.postRaw(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "u1", seen: afterViews.seen });
  const undoneViews = (await stream()).at(-1)!;
  assert.ok(undoneViews.type === "views" && undoneViews.panel.some((v) => v.block.type === "text" && v.block.text === "calm"));

  // 2. ShownStep seq/parent rewrite via goto + branches switching + live SSE reasoning without judge leakage.
  const sseChunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  let calls = 0;
  const mockModel = models(
    { providers: { one: { url: "http://one.test/v1" } }, text: { default: "one/story" } },
    {
      fetch: async (_url, init) => {
        calls++;
        const isJudge = Array.isArray((JSON.parse(String(init?.body)) as { tools?: unknown[] }).tools) && (JSON.parse(String(init?.body)) as { tools?: unknown[] }).tools!.length > 0;
        const body = isJudge
          ? sseChunk({ role: "assistant", reasoning_content: "SECRET_JUDGE_THOUGHT" }) + sseChunk({ content: "none" }, "stop") + "data: [DONE]\n\n"
          : sseChunk({ role: "assistant", reasoning_content: "Weigh " }) + sseChunk({ reasoning_content: "the fog." }) + sseChunk({ content: `Passage ${calls}.` }, "stop") + "data: [DONE]\n\n";
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  );
  const live = await setup(t, { modelPlugin: mockModel, hasModel: true });
  const { id: gid } = await live.postRaw("/games", { world: "mistport", language: "en", plugins: ["official.narrator", "official.bookkeeper"] });
  const page = await live.watch(gid, "en");
  await page();

  await live.postRaw(`/games/${gid}/call`, { name: "main@1/respond", input: { text: "First path" }, request: "r1" });
  const ev1 = await page();
  assert.deepEqual(ev1.filter((e) => e.type !== "reasoning").map((e) => e.type), ["generating_story", "preview", "settling", "step", "views"]);
  assert.deepEqual(ev1.find((e) => e.type === "settling"), { type: "settling" });
  assert.equal(ev1.filter((e): e is { type: "reasoning"; text: string } => e.type === "reasoning").map((e) => e.text).join(""), "Weigh the fog.");
  assert.equal(JSON.stringify(ev1).includes("SECRET_JUDGE_THOUGHT"), false);
  const step1 = ev1.find((e): e is Extract<ScreenEvent, { type: "step" }> => e.type === "step");
  assert.ok(step1 && step1.step.parent !== null && step1.step.reasoning === "Weigh the fog.");
  const reconnected = (await (await live.watch(gid, "en"))()).find((e): e is Extract<ScreenEvent, { type: "screen" }> => e.type === "screen");
  assert.equal(reconnected?.steps.at(-1)?.reasoning, "Weigh the fog.");

  await live.postRaw(`/games/${gid}/call`, { name: "main@1/respond", input: { text: "Second path" }, request: "r2" });
  const views2 = (await page()).at(-1);
  assert.ok(views2?.type === "views");
  assert.equal((await live.postRaw(`/games/${gid}/call`, { name: "kernel@1/goto", input: { step: step1.step.parent }, request: "g1", seen: views2.seen })).ok, true);
  const rewound = await page();
  const rewoundScreen = rewound.find((e) => e.type === "screen");
  const viewsAfterGoto = rewound.at(-1);
  assert.ok(rewoundScreen?.type === "screen" && viewsAfterGoto?.type === "views" && viewsAfterGoto.seen > views2.seen);
  assert.ok(!rewoundScreen.steps.some((s) => s.said === "First path" || s.said === "Second path"));

  assert.equal((await live.postRaw(`/games/${gid}/call`, { name: "main@1/respond", input: { text: "Better path" }, request: "r3", seen: viewsAfterGoto.seen })).ok, true);
  const ev3 = await page();
  assert.ok(ev3.some((e) => e.type === "step" && e.step.said === "Better path" && e.step.parent === viewsAfterGoto.seen));
  const finalViews = ev3.at(-1);
  assert.ok(finalViews?.type === "views" && finalViews.branches.length === 2 && finalViews.branches[0]!.active && !finalViews.branches[1]!.active);
  assert.equal((await live.postRaw(`/games/${gid}/call`, { name: "kernel@1/goto", input: { step: finalViews.branches[1]!.seq }, request: "g2", seen: finalViews.seen })).ok, true);
  const backScreen = (await page()).find((e) => e.type === "screen");
  assert.ok(backScreen?.type === "screen" && backScreen.steps.some((s) => s.said === "Second path"));
});

test("shared UI helpers: proposalCards, parseInline, initialWorld, selective applySettings, and reply-version indexing", async (t) => {
  // proposalCards + labels in zh-CN / ja.
  const { base } = await setup(t);
  const { plugins }: Start = await (await fetch(`${base}/start?language=zh-CN`)).json();
  assert.ok(plugins.every((p) => Object.keys(p.labels).every((key) => key.startsWith("settings."))));
  const entry = { id: "p-1", name: "Ann", keys: ["A", "B"], person: true, always: false };
  const [lore, plot] = proposalCards({ "official.lore": { entries: [entry] }, "official.plot": { points: [{ if: { tide: ["high"] } }] } }, plugins, "zh-CN");
  assert.deepEqual(lore?.rows, [{ name: "\u540d\u79f0", value: "Ann" }, { name: "\u522b\u540d", value: "A\u548cB" }, { name: "\u4eba\u7269", value: "\u2713" }]);
  assert.deepEqual(plot?.rows, [{ name: "\u6761\u4ef6 / tide", value: "high" }]);
  assert.equal(entry.id, "p-1");
  const ja: Start = await (await fetch(`${base}/start?language=ja`)).json();
  assert.equal(ja.plugins.find((p) => p.id === "official.sheet")?.labels["settings.values.start"], "\u521d\u671f\u5024");
  const fr: Start = await (await fetch(`${base}/start?language=fr`)).json();
  assert.equal(fr.plugins.find((p) => p.id === "official.sheet")?.labels["settings.values.start"], "Starting value");

  // parseInline + zero raw HTML sink audit across web/shared and web-ui/src.
  assert.deepEqual(
    parseInline("First line\nsecond line with **bold** and *em*. Literal <img src=x onerror=1> and 2 * 3 * 4."),
    ["First line", { type: "br" }, "second line with ", { type: "strong", text: "bold" }, " and ", { type: "em", text: "em" }, ". Literal <img src=x onerror=1> and 2 * 3 * 4."],
  );
  assert.deepEqual(parseInline("Wait **for it"), ["Wait **for it"]);
  assert.deepEqual(parseInline("Wait **for it", true), ["Wait ", { type: "strong", text: "for it" }]);
  assert.deepEqual(parseInline("Wait **for it*", true), ["Wait ", { type: "strong", text: "for it" }]);
  assert.deepEqual(parseInline("Wait *soft", true), ["Wait ", { type: "em", text: "soft" }]);
  assert.deepEqual(parseInline("Wait *", true), ["Wait "]);
  assert.deepEqual(parseInline("Wait **", true), ["Wait "]);
  assert.deepEqual(parseInline("Unclosed **with *em*"), ["Unclosed **with ", { type: "em", text: "em" }]);
  for (const path of [...globSync("web/shared/**/*.ts"), ...globSync("web-ui/src/**/*.{ts,tsx}")])
    assert.doesNotMatch(readFileSync(path, "utf8"), /\b(dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML)\b/, path);

  // initialWorld selection.
  const worlds = [{ id: "mist-harbour", title: "Harbour", summary: "", extensions: [] }, { id: "mistport", title: "Mistport", summary: "", extensions: [] }];
  assert.equal(initialWorld({ worlds, games: [] })?.id, "mist-harbour");
  assert.equal(initialWorld({ worlds, games: [
    { id: "deleted-1", world: null, time: "2026-12-24T12:00:00Z" },
    { id: "mistport-abcd", world: "mistport", time: "2026-12-24T11:00:00Z" },
    { id: "mist-harbour-efgh", world: "mist-harbour", time: "2026-12-24T10:00:00Z" },
  ] })?.id, "mistport");
  assert.equal(initialWorld({ worlds, games: [{ id: "mistport-abcd", world: "mistport", time: "" }] }, "mist-harbour")?.id, "mist-harbour");

  // Selective applySettings preserves >64 appearanceGame:* entries & uninstalled pluginDefaults, and prunes dangling custom themes.
  const map = new Map<string, string>([
    ["language", "zh"], ["theme", "custom:ocean"], ["readingWidth", "normal"],
    ["customThemes", JSON.stringify([{ id: "ocean", title: "Ocean", mode: "dark", colors: {} }])],
    ["pluginDefaults", JSON.stringify({ "uninstalled.mod": { flag: true } })],
  ]);
  for (let i = 0; i < 65; i++) map.set(`appearanceGame:g${i}`, JSON.stringify(i === 0 ? { theme: "custom:ocean", mode: "dark" } : { mode: "dark" }));
  const storeLike: StoreLike = {
    get length() { return map.size; },
    key: (idx) => [...map.keys()][idx] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
  assert.equal(applySettings({ readingWidth: "wide" }, storeLike, new Set(["readingWidth", "streamText", "updatesOpen", "visibleMessages"])).ok, true);
  assert.equal(map.get("readingWidth"), "wide");
  assert.equal(map.get("language"), "zh");
  assert.equal(map.get("theme"), "custom:ocean");
  assert.deepEqual(JSON.parse(map.get("pluginDefaults") ?? "{}"), { "uninstalled.mod": { flag: true } });
  for (let i = 0; i < 65; i++) assert.ok(map.has(`appearanceGame:g${i}`));
  assert.equal(applySettings({ customThemes: [] }, storeLike, new Set(["customThemes"])).ok, true);
  assert.equal(map.has("theme"), false);
  for (let i = 0; i < 65; i++) assert.deepEqual(JSON.parse(map.get(`appearanceGame:g${i}`) ?? "{}"), { mode: "dark" });

  // versionsOf & indexVersions (sibling versions across goto/undo, kernel@1/change exclusion, 4000-step O(N) perf & complex tree).
  let replyNum = 0;
  const fakeModel = definePlugin({ id: "test.versions-model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      const usage = { input: 10, cached: 0, output: 10 };
      if (purpose === "judge") return { model: "test", text: "none", toolCalls: [], usage };
      return { model: "test", text: `Reply version #${++replyNum}.`, toolCalls: [], usage };
    },
  });
  const sq = storageSqlite(":memory:");
  cleanup(t).add(() => sq.close());
  const k = createKernel({ plugins: [sq, fakeModel, ...basePlugins], texts: baseTexts });
  const g = await k.create({ id: "v1", main: "official.narrator", plugins: ["official.narrator"], language: "en", settings: { "official.narrator": { world: "Mist pier." } } });
  await g.resume();
  const render = (s: Step["shows"][number]) => g.render(s, "en");
  assert.equal(versionsOf(g.allSteps(), g.steps().at(-1)!.seq, render), undefined);
  assert.ok((await g.call("main@1/respond", { text: "Walk left" })).ok);
  const v1Step = g.steps().at(-1)!;
  assert.equal(versionsOf(g.allSteps(), v1Step.seq, render), undefined);
  assert.ok((await g.call("main@1/respond", { text: "Climb the stairs" })).ok);
  const v1Tip = g.steps().at(-1)!;
  assert.ok((await g.call("kernel@1/goto", { step: v1Step.parent! })).ok);
  assert.ok((await g.call("main@1/respond", { text: "Walk right" })).ok);
  const v2Step = g.steps().at(-1)!;
  assert.ok((await g.call("kernel@1/undo", null)).ok);
  assert.ok((await g.call("main@1/respond", { text: "Wait at the gate" })).ok);
  const v3Step = g.steps().at(-1)!;
  const versions = versionsOf(g.allSteps(), v3Step.seq, render);
  assert.deepEqual(versions?.map((v) => ({ seq: v.seq, target: v.target, said: v.said, texts: v.texts })), [
    { seq: v1Step.seq, target: v1Tip.seq, said: "Walk left", texts: ["Reply version #2."] },
    { seq: v2Step.seq, target: v2Step.seq, said: "Walk right", texts: ["Reply version #4."] },
    { seq: v3Step.seq, target: v3Step.seq, said: "Wait at the gate", texts: ["Reply version #5."] },
  ]);
  assert.ok((await g.call("kernel@1/goto", { step: versions![0]!.target })).ok);
  assert.ok(g.steps().map((s) => s.seq).includes(v1Tip.seq));
  assert.equal(versionsOf(g.allSteps(), v1Step.seq, render)?.[2]!.target, v3Step.seq);
  assert.ok((await g.call("kernel@1/goto", { step: v1Step.parent! })).ok);
  assert.ok((await g.call("kernel@1/change", { set: { "official.narrator": { length: "short" } } })).ok);
  assert.equal(versionsOf(g.allSteps(), g.steps().at(-1)!.seq, render), undefined);
  assert.equal(versionsOf(g.allSteps(), v1Step.seq, render)?.length, 3);

  const mkStep = (seq: number, parent: number | null, name: string, text?: string, said?: string): Step => ({
    v: 1, seq, parent, time: "2026-01-01T00:00:00.000Z",
    call: { name, input: said !== undefined ? { text: said } : name === "kernel@1/goto" ? { step: parent } : null, from: { type: name === "kernel@1/create" ? "kernel" : "player", id: "local" }, request: `r-${seq}` },
    result: null, changes: [], shows: text !== undefined ? [{ plugin: "official.narrator", block: { type: "text", text } }] : [],
  });
  const plainRender = (shown: Step["shows"][number]) => (shown.block.type === "text" && typeof shown.block.text === "string" ? { type: "text", text: shown.block.text } : { type: "other" });
  const linear: Step[] = [mkStep(0, null, "kernel@1/create"), ...Array.from({ length: 4000 }, (_, i) => mkStep(i + 1, i, "main@1/respond", `Story ${i + 1}`, `Say ${i + 1}`))];
  const t0 = performance.now();
  const lookupLinear = indexVersions(linear, plainRender);
  for (let i = 0; i < linear.length; i++) assert.equal(lookupLinear(i), undefined);
  assert.ok(performance.now() - t0 < 250, "4000-step linear indexing must stay fast");

  const tree: Step[] = [
    mkStep(0, null, "kernel@1/create"), mkStep(1, 0, "main@1/takeOver", "Opening"),
    mkStep(2, 1, "main@1/respond", "Branch A1", "A1"), mkStep(3, 2, "main@1/respond", "Branch A1-child1", "A1c1"),
    mkStep(4, 2, "kernel@1/goto"), mkStep(5, 4, "main@1/respond", "Branch A1-child2", "A1c2"),
    mkStep(6, 1, "kernel@1/goto"), mkStep(7, 6, "kernel@1/undo"), mkStep(8, 7, "main@1/respond", "Branch B1", "B1"),
    mkStep(9, 8, "kernel@1/change"), mkStep(10, 6, "kernel@1/goto"), mkStep(11, 10, "main@1/respond", "Branch C1", "C1"),
    mkStep(12, 5, "kernel@1/goto"), mkStep(13, 12, "main@1/respond", "Branch A1-child2-grandchild", "A1c2g"),
  ];
  const indexed = indexVersions(tree, plainRender);
  assert.deepEqual(indexed(2)?.map((v) => ({ seq: v.seq, target: v.target, said: v.said })), [
    { seq: 2, target: 13, said: "A1" }, { seq: 8, target: 9, said: "B1" }, { seq: 11, target: 11, said: "C1" },
  ]);
  assert.deepEqual(indexed(8), indexed(2));
  assert.deepEqual(indexed(11), indexed(2));
  assert.deepEqual(indexed(3)?.map((v) => ({ seq: v.seq, target: v.target })), [{ seq: 3, target: 3 }, { seq: 5, target: 13 }]);
  assert.deepEqual(indexed(5), indexed(3));
  for (const seq of [0, 1, 4, 6, 7, 9, 10, 12, 13]) assert.equal(indexed(seq), undefined);
});

test("POST /games auto-enables official.persona only on worlds without official.character when configured", async (t) => {
  const { postRaw, watch, kernel } = await setup(t);
  const persona = { name: "Lin", text: "Sketch artist." };

  // (a) World without official.character auto-enables official.persona and surfaces its card + settings.
  const noChar = await postRaw("/games", { world: "haruka-academy", language: "en", settings: { "official.persona": persona } });
  assert.ok(noChar.id);
  const stream = await watch(noChar.id, "en");
  const init = await stream(UNTIL_DONE);
  const views = init.at(-1)!;
  assert.equal(views.type, "views");
  assert.deepEqual(views.settings?.["official.persona"], persona);
  assert.ok(
    views.panel.some(
      (item) =>
        item.plugin === "official.persona" &&
        item.block.type === "card" &&
        item.block.title === "Player persona" &&
        item.block.text === "Sketch artist." &&
        item.block.rows.some((r) => r.name === "Name" && r.value === "Lin"),
    ),
  );

  // (b) World with official.character does NOT auto-enable official.persona.
  const withChar = await postRaw("/games", { world: "mistport", language: "en", settings: { "official.persona": persona } });
  assert.ok(withChar.id);
  const mistGame = await kernel.open(withChar.id);
  assert.equal(mistGame.plugins().find((p) => p.id === "official.persona")?.on, false);

  // (c) Empty persona values do NOT auto-enable official.persona.
  const empty = await postRaw("/games", { world: "haruka-academy", language: "en", settings: { "official.persona": { name: "", text: "   " } } });
  assert.ok(empty.id);
  const emptyGame = await kernel.open(empty.id);
  assert.equal(emptyGame.plugins().find((p) => p.id === "official.persona")?.on, false);

  // (d) Unknown/non-player field on official.persona is still rejected with not_allowed.
  const bad = await postRaw("/games", { world: "haruka-academy", language: "en", settings: { "official.persona": { name: "Lin", secret: "nope" } } });
  assert.equal(bad.error?.code, "not_allowed");

  // (e) Explicitly enabling both official.character and official.persona is refused at creation and mid-game.
  const both = await postRaw("/games", {
    world: "mistport",
    language: "en",
    plugins: ["official.narrator", "official.character", "official.persona"],
    settings: { "official.persona": persona },
  });
  assert.equal(both.error?.code, "invalid_input");
  const toggleOn = await postRaw(`/games/${withChar.id}/call`, {
    name: "kernel@1/change",
    input: { on: ["official.persona"] },
    request: "toggle-persona-conflict",
  });
  assert.equal(toggleOn.error?.code, "invalid_input");
});

test("SSE views expose plugin-declared repeat action across locales and contract-driven relationsPlugin for custom IDs", async (t) => {
  const clean = cleanup(t);
  const store = storageSqlite(":memory:");
  clean.add(() => store.close());

  const customWatcher = definePlugin({ id: "custom.watcher" })
    .provide(mainContract, {
      async respond({ text }, ctx) { await ctx.show({ type: "text", text: `Watched: ${text}` }); return null; },
      async takeOver(_, ctx) { await ctx.show({ type: "text", text: "Opening watch." }); return null; },
    })
    .provide(viewContract, {
      async show() {
        return [{
          place: "ideas" as const,
          block: {
            type: "choices" as const,
            options: [{ label: "Keep watching", call: "main@1/respond", input: { text: "Advance in English." }, repeat: true }],
          },
        }];
      },
    });
  const customGraph = definePlugin({ id: "custom.graph" })
    .provide(relationsContract, {
      set: async () => null,
      remove: async () => null,
      list: async () => ({ nodes: [{ id: "a", name: "Ada", kind: "person" as const }], edges: [] }),
    })
    .provide(viewContract, {
      async show() {
        return [{ place: "panel" as const, block: { type: "card" as const, title: "Links", rows: [{ name: "Ada", value: "Person" }] } }];
      },
    });

  const kernel = createKernel({
    plugins: [store, modelDemo(), ...basePlugins, customWatcher, customGraph],
    texts: baseTexts,
  });
  const web = await startWeb(clean, { kernel, hasModel: false, packs: basePacks });

  // 1. Custom plugin IDs (neither official.narrator-spectator nor official.relations) drive repeat auto-advance and relationsPlugin.
  await kernel.create({ id: "custom-caps", main: "custom.watcher", plugins: ["custom.watcher", "custom.graph"], language: "en" });
  const customStream = await web.watch("custom-caps", "zh-CN");
  const customViews = (await customStream(UNTIL_DONE)).at(-1)!;
  assert.equal(customViews.type, "views");
  assert.equal(customViews.relationsPlugin, "custom.graph");
  const customIdea = customViews.ideas.find((b) => b.block.type === "choices");
  assert.ok(customIdea && customIdea.block.type === "choices");
  assert.deepEqual(customIdea.block.options[0], {
    label: "Keep watching", call: "main@1/respond", input: { text: "Advance in English." }, repeat: true,
  });

  // 2. Official spectator in English game watched with Chinese UI localizes label while preserving English continue_prompt + repeat: true.
  await kernel.create({
    id: "spec-en-zh", main: "official.narrator-spectator", plugins: ["official.narrator-spectator"], language: "en",
    settings: { "official.narrator-spectator": { world: "Harbor." } },
  });
  const specStream = await web.watch("spec-en-zh", "zh-CN");
  const specViews = (await specStream(UNTIL_DONE)).at(-1)!;
  assert.equal(specViews.type, "views");
  assert.equal(specViews.relationsPlugin, undefined);
  const specIdea = specViews.ideas.find((b) => b.block.type === "choices");
  assert.ok(specIdea && specIdea.block.type === "choices");
  assert.equal(specIdea.block.options[0]?.repeat, true);
  assert.deepEqual(specIdea.block.options[0]?.input, { text: "Continue the story." });
  assert.notEqual(specIdea.block.options[0]?.label, "Continue story");
  assert.equal(specViews.canSearchHistory, true);

  // 3. Two active history@1 providers cannot be resolved uniquely by kernel, so canSearchHistory turns false.
  await kernel.create({
    id: "dual-history", main: "official.narrator", plugins: ["official.narrator", "official.narrator-spectator"], language: "en",
    settings: { "official.narrator": { world: "Harbor." }, "official.narrator-spectator": { world: "Harbor." } },
  });
  const dualStream = await web.watch("dual-history", "en");
  const dualViews = (await dualStream(UNTIL_DONE)).at(-1)!;
  assert.equal(dualViews.type, "views");
  assert.equal(dualViews.canSearchHistory, false);

  // 4. Runtime kernel@1/change blocks mutually exclusive combat plugins and sheet/scene/time value-id collisions.
  await kernel.create({
    id: "guard-change", main: "official.narrator", plugins: ["official.narrator", "official.combat", "official.scene", "official.sheet"], language: "en",
    settings: { "official.narrator": { world: "Harbor." }, "official.scene": { places: [{ id: "dock", name: "Dock" }], start: { place: "dock" } }, "official.sheet": { values: [] } },
  });
  const dualCombat = await web.post("/games/guard-change/call", { name: "kernel@1/change", input: { on: ["official.combat-dnd"] }, request: "dual-combat" });
  assert.equal(dualCombat.status, 400);
  assert.match(String((dualCombat.body as { error?: { message?: string } }).error?.message ?? ""), /one combat/i);
  const clashSheet = await web.post("/games/guard-change/call", { name: "kernel@1/change", input: { add: { "official.sheet": { values: [{ id: "place", name: "Place", start: 0, min: 0, max: 5, rule: "Clash." }] } } }, request: "clash-sheet" });
  assert.equal(clashSheet.status, 409);
  assert.match(String((clashSheet.body as { error?: { message?: string } }).error?.message ?? ""), /Several plugins provide value place/);
  // Re-enabling official.time after adding a conflicting "day" value on sheet is also rejected before views() can break.
  assert.equal((await web.post("/games/guard-change/call", { name: "kernel@1/change", input: { add: { "official.sheet": { values: [{ id: "day", name: "Day", start: 1, min: 1, max: 9, rule: "D." }] } } }, request: "add-day-ok" })).status, 200);
  const reenableTime = await web.post("/games/guard-change/call", { name: "kernel@1/change", input: { on: ["official.time"] }, request: "time-clash" });
  assert.equal(reenableTime.status, 409);
  assert.match(String((reenableTime.body as { error?: { message?: string } }).error?.message ?? ""), /Several plugins provide value day/);
});

test("non-streaming actor openings and reconnects carry the current phase without replaying draft text", async (t) => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const actor = definePlugin({ id: "test.actor", scope: "host" }).provide(model, {
    async text({ purpose, preview }) {
      assert.equal(purpose, "actor");
      assert.equal(preview, false);
      entered.resolve();
      await finish.promise;
      return { model: "test", text: "Welcome.", toolCalls: [], usage: { input: 1, cached: 0, output: 1 } };
    },
  });
  const web = await setup(t, { modelPlugin: actor, hasModel: true });
  const main = "official.narrator-cast";
  const game = await web.kernel.create({
    id: "cast-start", main, plugins: [main], settings: { [main]: { cast: [{ id: "ada", name: "Ada", voice: "Dry" }] } },
  });
  const first = await web.watch(game.id);
  await entered.promise;
  const late = await web.watch(game.id);
  const [snapshot] = await late((e) => e.type === "screen");
  finish.resolve();
  assert.ok(snapshot?.type === "screen" && snapshot.phase === "generating_story");
  assert.deepEqual((await first()).map((e) => e.type), ["screen", "generating_story", "settling", "step", "views"]);
  assert.deepEqual((await late()).map((e) => e.type), ["settling", "step", "views"]);
  const [after] = await (await web.watch(game.id))();
  assert.ok(after?.type === "screen" && !after.phase);
});

test("a second reader shares a failed opening instead of queuing another model request", async (t) => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const resuming = Promise.withResolvers<void>(), retryFailed = Promise.withResolvers<void>();
  let attempts = 0;
  const provider = definePlugin({ id: "test.opening", scope: "host" }).provide(model, {
    async text(_, ctx) {
      attempts++;
      if (attempts === 2) {
        resuming.resolve();
        await retryFailed.promise;
        throw fail("unavailable", "Opening still unavailable", { retryable: true });
      }
      entered.resolve();
      await finish.promise;
      await ctx.preview(attempts === 1 ? "Incomplete." : "Ready.");
      if (attempts === 1) throw fail("unavailable", "Stream failed");
      return { model: "test", text: "Ready.", toolCalls: [], usage: { input: 1, cached: 0, output: 1 } };
    },
  });
  const web = await setup(t, { modelPlugin: provider, hasModel: true });
  const game = await web.kernel.create({ id: "retry-start", main: "official.narrator", plugins: ["official.narrator"] });
  const first = await web.watch(game.id);
  await entered.promise;
  const second = await web.watch(game.id);
  finish.resolve();
  await game.views();
  assert.equal(attempts, 1);
  for (const stream of [first, second]) {
    const events = await stream(UNTIL_DONE);
    assert.equal(events.filter((e) => e.type === "preview").length, 1);
    assert.equal(events.filter((e) => e.type === "failed").length, 1);
    assert.ok(!events.some((e) => e.type === "step"));
  }
  // A player action can also resume the opening. A joining reader shares that failure.
  const action = game.call("main@1/respond", { text: "Go" }, "resume", 0);
  await resuming.promise;
  const joined = await web.watch(game.id);
  retryFailed.resolve();
  assert.equal((await action).ok, false);
  for (const stream of [first, second, joined]) {
    const events = await stream(UNTIL_DONE);
    assert.deepEqual(events.filter((e) => e.type === "failed").map((e) => e.error.message), ["Opening still unavailable"]);
  }
  assert.equal(attempts, 2);
  const retry = await web.watch(game.id);
  await retry(UNTIL_DONE);
  assert.equal(attempts, 3, "a later explicit reconnect can retry");
  for (const stream of [first, second, joined]) {
    const events = await stream(UNTIL_DONE);
    assert.deepEqual(events.map((e) => e.type), ["generating_story", "preview", "settling", "step", "views"]);
    assert.doesNotMatch(JSON.stringify(events), /Incomplete/);
  }
});

test("streaming stop and upstream failure refresh all SSE watchers via step_aborted without committing a step", async (t) => {
  const clean = cleanup(t);
  const store = storageSqlite(":memory:");
  clean.add(() => store.close());

  let armed = false;
  let mode: "stop" | "error" | "settle" = "stop";
  let streamGate = Promise.withResolvers<void>();
  let streamed = Promise.withResolvers<AbortSignal>();
  const streamingModel = definePlugin({ id: "test.stream-abort-model", scope: "host" }).provide(model, {
    async text({ preview, purpose }, ctx) {
      if (!armed) return { model: "test", text: "Opening harbor scene.", toolCalls: [], usage: { input: 1, cached: 0, output: 1 } };
      if (preview) await ctx.preview("Halfway through the sentence...");
      if (mode === "settle" && purpose === "narrate") return { model: "test", text: "A draft.", toolCalls: [], usage: { input: 1, cached: 0, output: 1 } };
      streamed.resolve(ctx.signal);
      if (mode === "error") throw fail("unavailable", "upstream stream dropped", { retryable: true });
      await new Promise<void>((_, reject) => {
        ctx.signal.addEventListener("abort", () => reject(fail("cancelled", "aborted")), { once: true });
        void streamGate.promise.then(() => reject(fail("cancelled", "released")));
      });
      return { model: "test", text: "", toolCalls: [], usage: { input: 1, cached: 0, output: 1 } };
    },
  });

  const meter = defineContract("meter@1", { methods: {
    wait: { input: z.null(), output: z.null(), effect: "write", callers: ["player"] },
  } });
  const unrelated = definePlugin({ id: "test.meter" }).provide(mainContract, {
    takeOver: async () => null,
    async respond({ text }, ctx) {
      if (text === "Old") await ctx.emit("reasoning", "Old thought");
      await ctx.preview(text);
      if (text === "New") await ctx.show({ type: "text", text });
      return null;
    },
  }).provide(meter, {
    async wait(_, ctx) {
      await ctx.emit("settling", null);
      await ctx.emit("narration", "generating_story");
      await ctx.emit("narration", "settling");
      return null;
    },
  });
  const kernel = createKernel({ plugins: [store, streamingModel, unrelated, ...basePlugins], texts: baseTexts });
  const web = await startWeb(clean, { kernel, hasModel: true, packs: basePacks });
  const game = await kernel.create({
    id: "stream-abort", main: "official.narrator", plugins: ["official.narrator", "official.guide", unrelated.id], language: "en",
    settings: { "official.narrator": { world: "Harbor." } },
  });

  const w1 = await web.watch("stream-abort", "en");
  const w2 = await web.watch("stream-abort", "en");
  const init1 = (await w1(UNTIL_DONE)).at(-1)!;
  const init2 = (await w2(UNTIL_DONE)).at(-1)!;
  assert.equal(init1.type === "views" && init2.type === "views", true);
  const baseSeen = init1.type === "views" ? init1.seen : -1;
  armed = true;

  // An unrelated no-op emits no phase and cannot leave either reader waiting for a nonexistent step.
  const noop = await web.post("/games/stream-abort/call", { name: "meter@1/wait", input: null, request: "noop", seen: baseSeen });
  assert.equal(noop.body.ok, true);
  for (const stream of [w1, w2]) {
    const events = await stream(UNTIL_DONE);
    assert.deepEqual(events.map((e) => e.type), ["discard", "views"]);
    assert.ok(events[1]?.type === "views" && events[1].seen === baseSeen);
  }

  // Even an opted-in main can finish a transient update without committing anything.
  const meterGame = await kernel.create({ id: "meter", main: unrelated.id, plugins: [unrelated.id] });
  const meterStream = await web.watch(meterGame.id);
  await meterStream();
  const before = meterGame.steps().length;
  assert.ok((await meterGame.call("meter@1/wait", null)).ok);
  assert.equal(meterGame.steps().length, before);
  assert.deepEqual((await meterStream()).map((e) => e.type), ["generating_story", "settling", "discard", "views"]);
  const [reset] = await (await web.watch(meterGame.id))();
  assert.ok(reset?.type === "screen" && !reset.phase);

  // A custom main need not emit narration phases. Discard must still precede the next preview.
  await Promise.all(["Old", "New"].map((text) => meterGame.call("main@1/respond", { text }, text, before - 1)));
  const adjacent = await meterStream();
  assert.deepEqual(adjacent.map((e) => e.type), ["reasoning", "preview", "discard", "preview", "step", "views"]);
  assert.deepEqual(adjacent[2], { type: "discard", request: "Old" });
  assert.ok(adjacent[4]?.type === "step" && !adjacent[4].step.reasoning);

  // (a) Player stops mid-stream: both SSE watchers receive preview, then fresh views at baseSeen with no step committed.
  const call1 = web.post("/games/stream-abort/call", { name: "main@1/respond", input: { text: "Look outside" }, request: "abort-1" });
  const running = await streamed.promise;
  for (const stream of [w1, w2]) {
    assert.deepEqual((await stream((e) => e.type === "preview")).map((e) => e.type), ["generating_story", "preview"]);
  }
  // Enqueue synchronously behind the blocked turn so Stop cannot race the request's arrival.
  armed = false;
  const requests = ["replay-1", "replay-2"];
  const replays = requests.map((id) => game.call("main@1/respond", { text: "Replayed action" }, id, baseSeen));
  for (const id of requests) assert.equal((await web.post("/games/stream-abort/stop", JSON.stringify(id))).status, 200);
  const interruptedOther = running.aborted;
  assert.equal((await web.post("/games/stream-abort/stop", null)).status, 200);
  const res1 = await call1;
  for (const stopped of await Promise.all(replays)) assert.equal(!stopped.ok && stopped.error.code, "cancelled");
  assert.equal(interruptedOther, false);
  assert.equal(game.allSteps().length, baseSeen + 1);
  assert.equal(res1.body.ok, false);
  const after1A = (await w1(UNTIL_DONE)).at(-1)!;
  const after1B = (await w2(UNTIL_DONE)).at(-1)!;
  assert.equal(after1A.type === "views" ? after1A.seen : -1, baseSeen);
  assert.equal(after1B.type === "views" ? after1B.seen : -1, baseSeen);

  // (b) Upstream throws mid-stream: both SSE watchers still receive fresh views at baseSeen.
  armed = true;
  mode = "error";
  streamed = Promise.withResolvers<AbortSignal>();
  streamGate = Promise.withResolvers<void>();
  const call2 = web.post("/games/stream-abort/call", { name: "main@1/respond", input: { text: "Call the watch" }, request: "abort-2" });
  await streamed.promise;
  const res2 = await call2;
  assert.equal(res2.body.ok, false);
  const after2A = (await w1(UNTIL_DONE)).at(-1)!;
  const after2B = (await w2(UNTIL_DONE)).at(-1)!;
  assert.equal(after2A.type === "views" ? after2A.seen : -1, baseSeen);
  assert.equal(after2B.type === "views" ? after2B.seen : -1, baseSeen);

  // (c) Stop while the Guide is still working. Neither watcher should see a committed draft.
  mode = "settle";
  streamed = Promise.withResolvers<AbortSignal>();
  const call3 = web.post("/games/stream-abort/call", { name: "main@1/respond", input: { text: "Wait" }, request: "abort-3" });
  await streamed.promise;
  const reconnect = await web.watch("stream-abort");
  const [snapshot] = await reconnect((e) => e.type === "screen");
  assert.ok(snapshot?.type === "screen" && snapshot.phase === "settling");
  assert.doesNotMatch(JSON.stringify(snapshot), /Halfway|A draft/);
  assert.equal((await web.post("/games/stream-abort/stop", null)).status, 200);
  assert.equal((await call3).body.ok, false);
  for (const events of await Promise.all([w1(UNTIL_DONE), w2(UNTIL_DONE)])) {
    assert.deepEqual(events.map((e) => e.type), ["generating_story", "preview", "settling", "discard", "views"]);
    assert.deepEqual(events[3], { type: "discard", request: "abort-3" });
    const last = events.at(-1)!;
    assert.ok(last.type === "views" && last.seen === baseSeen);
  }
  assert.deepEqual((await reconnect()).map((e) => e.type), ["discard", "views"]);
  const [afterStop] = await (await web.watch("stream-abort"))();
  assert.ok(afterStop?.type === "screen" && !afterStop.phase);
});

test("unknown browser HTML navigations return 404 SPA shell while API, asset, download, and cross-site guards stay JSON", async (t) => {
  const { port } = await setup(t);
  const locked = await setup(t, { password: "secret" });
  const navHeaders = { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };

  // Browser document navigations to unknown paths get 404 HTML with strict per-request nonce CSP (including cross-site links).
  for (const path of ["/nonexistent", "/worlds/mistport", "/games/abc", "/studio/abc", "/a/b/c", "/worlds/mistport/world.json"]) {
    const res = await rawHttp(port, { method: "GET", path, headers: { ...navHeaders, "sec-fetch-site": "cross-site" } });
    assert.equal(res.status, 404, path);
    assert.match(String(res.headers["content-type"] ?? ""), /^text\/html\b/, path);
    assert.equal(res.headers["x-content-type-options"], "nosniff", path);
    assert.equal(res.headers["cache-control"], "no-cache", path);
    const csp = String(res.headers["content-security-policy"] ?? "");
    const nonce = csp.match(/style-src 'self' 'nonce-([\w-]+)'/)?.[1];
    assert.ok(nonce, path);
    assert.ok(res.body.includes(`<meta name="csp-nonce" content="${nonce}" />`), path);
  }

  // Auth still protects unknown HTML navigations on password-locked servers.
  assert.equal((await rawHttp(locked.port, { method: "GET", path: "/nonexistent", headers: navHeaders })).status, 401);

  // API fetches, CORS requests, and non-document subresources still receive JSON 404 (or 403 cross-site).
  for (const headers of [{ accept: "*/*" }, { accept: "text/html", "sec-fetch-dest": "image" }, { accept: "text/html", "sec-fetch-mode": "cors" }] as Record<string, string>[]) {
    const res = await rawHttp(port, { method: "GET", path: "/nonexistent", headers });
    assert.equal(res.status, 404);
    assert.match(String(res.headers["content-type"] ?? ""), /^application\/json\b/);
    assert.equal((JSON.parse(res.body) as { error: { code: string } }).error.code, "not_found");
  }
  assert.equal((await rawHttp(port, { method: "GET", path: "/nonexistent", headers: { accept: "text/html", "sec-fetch-mode": "cors", "sec-fetch-site": "cross-site" } })).status, 403);

  // Known GET API/asset/download routes keep cross-site 403 and JSON 404 even when Accept includes text/html.
  for (const path of ["/start", "/games/missing/save", "/themes/breeze-stage/theme.css", "/debug", "/assets"]) {
    assert.equal((await rawHttp(port, { method: "GET", path, headers: { ...navHeaders, "sec-fetch-site": "cross-site" } })).status, 403, path);
  }
  const missingSave = await rawHttp(port, { method: "GET", path: "/games/missing/save", headers: navHeaders });
  assert.equal(missingSave.status, 404);
  assert.match(String(missingSave.headers["content-type"] ?? ""), /^application\/json\b/);
});

test("transient Studio init failure clears studioPromise and synchronous update proxy errors clear inFlight", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-studio-recover-");
  const packsDir = join(dir, "packs");
  const gamesPath = join(dir, "games.db");
  const blockingStudioPath = join(dir, "studio");
  await mkdir(packsDir, { recursive: true });
  // Place a regular file where Studio creates its directory so first createStudioManager() rejects.
  await writeFile(blockingStudioPath, "transient blocker");

  const store = storageSqlite(":memory:");
  clean.add(() => store.close());
  const kernel = createKernel({ plugins: [store, modelDemo(), ...basePlugins], texts: baseTexts });
  const web = await startWeb(clean, {
    kernel,
    hasModel: false,
    packs: basePacks,
    packsDir,
    gamesPath,
    reload: async () => ({ kernel, packs: basePacks }),
  });

  const firstStart = await fetch(`${web.base}/start?language=en`);
  assert.equal(firstStart.status, 500);

  await rm(blockingStudioPath);
  const secondStart = await fetch(`${web.base}/start?language=en`);
  assert.equal(secondStart.status, 200);
  const body = (await secondStart.json()) as Start;
  assert.equal(body.canAuthorWorlds, true);
  assert.deepEqual(body.studioSessions, []);

  // Synchronous getFetch() error (e.g. bad proxy config) must clear inFlight so subsequent update checks recover.
  let fetchAttempt = 0;
  const updateSvc = createUpdateService({
    build: { version: "0.1.0", repository: "https://github.com/ackness/covel" },
    getFetch: () => {
      fetchAttempt += 1;
      if (fetchAttempt === 1) throw new Error("Invalid proxy URL");
      return (async () =>
        new Response(
          JSON.stringify({ tag_name: "v9.9.9", html_url: "https://github.com/ackness/covel/releases/tag/v9.9.9" }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch;
    },
    env: {},
  });
  const firstCheck = await updateSvc.getStatus();
  assert.equal(firstCheck.state, "error");
  assert.equal(firstCheck.error, "Invalid proxy URL");
  const recovered = await updateSvc.getStatus();
  assert.equal(recovered.state, "available");
  assert.equal(recovered.latestVersion, "9.9.9");
});
