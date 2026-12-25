import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globSync, readFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createKernel, type Json, type Step } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models } from "../plugins/models/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { ScreenEvent, Start } from "../web/messages.ts";
import { initialWorld, parseInline, proposalCards } from "../web/shared/format.ts";
import { applySettings, type StoreLike } from "../web/shared/settings-data.ts";
import { createWeb } from "../web/server.ts";

async function setup(t: TestContext, password?: string, folder?: string) {
  const packs = findPacks({ packs: folder });
  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins],
    texts,
    random: () => 0.5,
  });
  const server = createWeb({ kernel, hasModel: false, packs, password }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: Json, type = "application/json") => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
    return (await response.json()) as any;
  };
  /** Collects what a page receives until its turn comes. */
  const watch = async (game: string, language: string) => {
    const response = await fetch(`${base}/games/${game}/events?language=${language}`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    return async (): Promise<ScreenEvent[]> => {
      const events: ScreenEvent[] = [];
      while (events.at(-1)?.type !== "views" && events.at(-1)?.type !== "removed") {
        const end = buffer.indexOf("\n\n");
        if (end < 0) buffer += (await reader.read()).value ?? assert.fail("The stream ended");
        else {
          events.push(JSON.parse(buffer.slice("data: ".length, end)));
          buffer = buffer.slice(end + 2);
        }
      }
      return events;
    };
  };
  return { base, post, watch, kernel, packs };
}

test("two pages follow one game, each in its own language", async (t) => {
  const { base, post, watch } = await setup(t);
  const { id } = await post("/games", { world: "mistport", language: "en" });
  for (const option of ["apprentice", "climbing", "honest"]) await post(`/games/${id}/call`, { name: "character@1/choose", input: { option }, request: option });
  await post(`/games/${id}/call`, { name: "main@1/respond", input: { text: "I am Ash" }, request: "r0" });
  const english = await watch(id, "en");
  await english();
  const chinese = await watch(id, "zh-CN");
  assert.equal((await chinese())[0]!.type, "screen");

  await post(`/games/${id}/call`, { name: "main@1/respond", input: { text: "I start a fight" }, request: "r1" });
  const [en, zh] = await Promise.all([english(), chinese()]);
  assert.ok(en.some((e) => e.type === "step" && e.step.said === "I start a fight" && e.step.request === "r1" && e.step.shows[0]!.story));
  assert.match(JSON.stringify(en.at(-1)), /"Attack"/);
  assert.match(JSON.stringify(zh.at(-1)), /"攻击"/);

  const views = en.at(-1)!;
  assert.ok(views.type === "views" && views.undo);
  assert.ok(views.status.some((item) => item.plugin === "official.sheet"));
  assert.ok(views.panel.some((item) => item.plugin === "official.plot"));
  assert.ok(views.focus.some((item) => item.plugin === "official.combat"));
  await post(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "r2", seen: views.seen });
  const late = await post(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "r3", seen: views.seen });
  assert.equal(late.error.code, "expired", "the other page did it already");
  const undone = await english();
  const screen = undone.find((e) => e.type === "screen");
  assert.ok(screen && !JSON.stringify(screen).includes("I start a fight"));

  const start = (await (await fetch(`${base}/start?language=ja`)).json()) as Start;
  assert.deepEqual(start.games.map((game) => [game.id, game.world]), [[id, "mistport"]]);
  assert.equal(start.texts.undo, "元に戻す");
  assert.equal(start.texts.follow_world, "世界に合わせる");
  assert.deepEqual(start.themes.map((theme) => [theme.id, theme.title]), [
    ["breeze-stage", "\u6f6e\u98a8\u30b9\u30c6\u30fc\u30b8"],
    ["default", "\u6a19\u6e96"],
    ["ink-mist", "\u58a8\u9727"],
    ["lantern-chronicle", "\u706f\u706b\u5e74\u4ee3\u8a18"],
    ["midnight-dossier", "\u6df1\u591c\u30d5\u30a1\u30a4\u30eb"],
  ]);
  const mistport = start.worlds.find((world) => world.id === "mistport");
  assert.deepEqual([mistport?.theme, mistport?.style], ["ink-mist", "style.css"]);
  assert.deepEqual(start.worlds.map((w) => w.id).sort(), ["haruka-academy", "lantern-barrow", "last-train", "mistport"]);
});

test("downloads include undone steps, restores are independent and deletion ends every open page", async (t) => {
  const { base, post, watch, kernel } = await setup(t);
  const { id } = await post("/games", { world: "mistport", language: "en" });
  const pages = await Promise.all(["en", "ja"].map((language) => watch(id, language)));
  await Promise.all(pages.map((read) => read()));
  await post(`/games/${id}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "one" });
  await post(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "undo" });
  const download = await fetch(`${base}/games/${id}/save`);
  assert.equal(download.status, 200);
  assert.ok(download.headers.get("content-disposition")?.includes(`${id}.json`));
  assert.equal(download.headers.get("cache-control"), "no-store");
  const file: { covel: number; steps: Step[] } = await download.json();
  assert.deepEqual(file, { covel: 1, steps: await kernel.save(id) });
  assert.ok(file.steps.some((step) => step.call.request === "one"));
  const copy = await post("/restore", file);
  assert.notEqual(copy.id, id);
  assert.deepEqual(await kernel.save(copy.id), file.steps);
  const again = await post("/restore", file);
  assert.ok(again.id);
  assert.notEqual(again.id, copy.id);
  await Promise.all(pages.map(async (read) => { await read(); await read(); }));
  assert.equal(await post(`/games/${id}/remove`, null), null);
  for (const read of pages) assert.deepEqual(await read(), [{ type: "removed" }]);
  assert.equal((await post(`/games/${id}/events`, null)).error.code, "not_found");
  assert.deepEqual(await kernel.save(copy.id), file.steps);
});

test("only restores accept long games and bad files or missing packs leave no game", async (t) => {
  const { base, post, kernel } = await setup(t);
  const { id } = await post("/games", { world: "mistport", language: "en" });
  const file = await (await fetch(`${base}/games/${id}/save`)).json();
  const first = file.steps[0];
  const extra = { ...first, seq: 1, parent: 0, changes: [], call: { ...first.call, name: "kernel@1/change", input: { extension: "missing" } } };
  assert.equal((await post("/restore", { covel: 1, steps: [first, extra] })).error.code, "missing_pack");
  for (const bad of [null, {}, { ...file, covel: 2 }, { ...file, script: "code" }, { covel: 1, steps: [] },
    { covel: 1, steps: [{ ...first, seq: 1 }] }, { covel: 1, steps: [{ ...first, time: "never" }] },
    { covel: 1, steps: [{ ...first, shows: [{ plugin: "official.sheet", block: { type: "choices", options: [] } }] }] },
    { covel: 1, steps: [{ ...first, changes: first.changes.filter((c: Step["changes"][number]) => c.key !== "plugins") }] },
    { covel: 1, steps: [{ ...first, changes: first.changes.filter((c: Step["changes"][number]) => c.key !== "settings") }] }]) {
    const res = await fetch(`${base}/restore`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bad) });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "invalid_save");
  }
  first.call.input.world = "missing";
  assert.equal((await post("/restore", file)).error.code, "missing_pack");
  first.call.input.world = "mistport";
  first.call.input.extensions = ["missing"];
  assert.equal((await post("/restore", file)).error.code, "missing_pack");
  first.call.input.extensions = [];
  const plugins = first.changes.find((item: Step["changes"][number]) => item.key === "plugins").value;
  plugins.push("unknown.plugin");
  assert.equal((await post("/restore", file)).error.code, "missing_pack");
  plugins.pop();
  assert.equal((await kernel.list()).length, 1);
  first.call.request = "a".repeat(110_000);
  assert.equal((await post("/games", { ...first.call.input, language: "en", padding: first.call.request })).error.code, "invalid_input");
  assert.ok((await post("/restore", file)).id);
  assert.equal((await post("/restore", "x".repeat(16_000_000))).error.code, "save_too_large");
  assert.equal((await kernel.list()).length, 2);
  const ja: Start = await (await fetch(base + "/start?language=ja")).json();
  assert.match(ja.texts.invalid_save!, /セーブ/);
  assert.match(ja.texts.missing_pack!, /プラグイン/);
});

test("save operations use the same origin and password checks as play", async (t) => {
  const locked = await setup(t, "open sesame");
  const local = await setup(t);
  for (const path of ["/restore", "/games/g/remove", "/games/g/save"]) {
    const method = path.endsWith("/save") ? "GET" : "POST";
    assert.equal((await fetch(locked.base + path, { method })).status, 401);
    assert.equal((await fetch(local.base + path, { method, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    if (method === "POST") {
      assert.equal((await fetch(local.base + path)).status, 404);
      assert.equal((await local.post(path, null, "text/plain")).error.code, "invalid_input");
    }
  }
});

test("theme and world stylesheets are served safely and path tricks are refused", async (t) => {
  const { base } = await setup(t);
  for (const [path, fragment] of [
    ["/themes/default/theme.css", "Studio"],
    ["/themes/ink-mist/theme.css", "#f0f1ec"],
    ["/themes/lantern-chronicle/theme.css", "--theme-glow"],
    ["/themes/midnight-dossier/theme.css", "data-theme-grid"],
    ["/themes/breeze-stage/theme.css", "--theme-blur"],
    ["/worlds/mistport/style.css", "official.sheet"],
  ] as const) {
    const res = await fetch(base + path);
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
    const res = await fetch(base + font);
    assert.equal(res.status, 200, font);
    assert.equal(res.headers.get("content-type"), "font/woff2");
  }
  for (const bad of [
    "/themes/default/LICENSE-Geist.txt",
    "/themes/breeze-stage/theme.json",
    "/themes/breeze-stage/..%2F..%2Fpackage.json",
    "/themes/..%2Fworlds/mistport/style.css",
    "/themes/%ZZ/theme.css",
    "/themes/missing/theme.css",
    "/themes/breeze-stage/sub/a.css",
    "/worlds/mistport/world.json",
    "/worlds/mistport/world.en.md",
    "/worlds/mistport/..%2Flantern-barrow/world.en.md",
  ]) {
    assert.equal((await fetch(base + bad)).status, 404, bad);
  }
  const cross = await fetch(`${base}/themes/breeze-stage/theme.css`, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(cross.status, 403);
});

test("other websites and strange paths are turned away", async (t) => {
  const { base, post } = await setup(t);
  assert.equal((await post("/games", { world: "mistport", language: "en" }, "text/plain")).error.code, "invalid_input");
  assert.equal((await post("/games", { world: "../worlds/mistport", language: "en" })).error.code, "not_found");
  assert.equal((await post("/games/..%2F..%2Fsecret/events", null)).ok, false);
  assert.equal((await fetch(`${base}/worlds/mistport/..%2Fworld.json`)).status, 404);
  const foreign = await fetch(`${base}/start`, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(foreign.status, 403);
  assert.equal((await post("/games//call", { world: "mistport", language: "en" })).ok, false);
  assert.equal((await fetch(`${base}/worlds/%ZZ/cover.webp`)).status, 404);
  const rebound = request(base, { headers: { host: "evil.example" } }).end();
  const [response] = await once(rebound, "response");
  assert.equal(response.statusCode, 403);
  response.resume();
});

test("with a password nothing is given away without it", async (t) => {
  const { base } = await setup(t, "open sesame");
  const get = (path: string, password?: string) =>
    fetch(base + path, { headers: password === undefined ? {} : { authorization: `Basic ${btoa(`me:${password}`)}` } });
  for (const path of ["/", "/start", "/worlds/mistport/cover.webp", "/themes/breeze-stage/theme.css", "/worlds/mistport/style.css"]) {
    assert.equal((await get(path)).status, 401);
    assert.equal((await get(path, "open")).status, 401);
    assert.equal((await get(path, "open sesame")).status, 200);
  }
  assert.equal((await get("/worlds/mistport/world.json", "open sesame")).status, 404, "only pictures, fonts and styles are served");
});

test("the web offers packs, applies matching extensions and reads the saved origin", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const title = { en: "Port" };
  const world = { title, main: "official.narrator", plugins: ["official.narrator"], cover: "sea.png", theme: "port", style: "style.css" };
  for (const [id, data] of Object.entries({
    port: world, mistport: world, broken: { title },
    journal: { title, extends: "port", plugins: ["official.journal", "official.lore"], settings: { "official.lore": { entries: [{ id: "fox", name: "Fox", text: "Secret." }] } } },
    fog: { title, extends: "port", plugins: ["ann.fog"] },
  })) {
    await mkdir(join(root, id));
    await writeFile(join(root, id, "world.json"), JSON.stringify(data));
  }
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
  const { base, post, kernel, packs, watch } = await setup(t, undefined, root);
  assert.match(packs.errors.get(join(root, "broken"))!, /main/);
  assert.match(packs.errors.get(join(root, "mistport"))!, /Duplicate world/);
  assert.match(packs.errors.get(join(root, "breeze-stage"))!, /Duplicate theme/);
  for (const id of ["official.plot", "official.storage-sqlite"]) assert.match(packs.errors.get(join(root, id))!, /Duplicate plugin/);
  const read = async () => (await (await fetch(base + "/start")).json()) as Start;
  const { worlds, themes } = await read();
  assert.ok(themes.some((theme) => theme.id === "port"));
  assert.equal(worlds.find((w) => w.id === "mistport")?.theme, "ink-mist");
  assert.ok(!worlds.some((w) => ["broken", "journal", "fog"].includes(w.id)));
  const port = worlds.find((w) => w.id === "port")!;
  assert.deepEqual(port.extensions.map(({ id }) => id), ["fog", "journal"]);
  assert.match(port.extensions[0]!.problem!, /ann.fog.*not trusted/);
  for (const path of ["themes/port/theme.css", "worlds/port/style.css", "worlds/port/sea.png"])
    assert.equal(await (await fetch(`${base}/${path}`)).text(), path.split("/")[2]);
  assert.equal((await fetch(base + "/worlds/port/leak.css")).status, 404);
  const start = (world: string, extension: string) => post("/games", { world, language: "en", extensions: [extension] });
  assert.equal((await start("mistport", "journal")).error.code, "invalid_input");
  assert.match((await start("port", "fog")).error.message, /not trusted/);
  const { id } = await start("port", "journal");
  assert.ok((await kernel.open(id)).plugins().find((p) => p.id === "official.journal")?.on);
  assert.deepEqual((await kernel.list())[0]?.origin, { world: "port", extensions: ["journal"] });
  await kernel.create({ id: "port-manual", main: world.main, plugins: world.plugins });
  await kernel.create({ id: "unrelated", main: world.main, plugins: world.plugins, origin: { world: "port", extensions: [] } });
  const events = await watch("unrelated", "en");
  const before = (await events()).at(-1)!;
  assert.ok(before.type === "views" && !before.extensions.length);
  const change = (request: string, input: Json) => post("/games/unrelated/call", { name: "kernel@1/change", request, input, seen: before.seen });
  assert.ok((await change("extend", { extension: "journal" })).ok);
  assert.ok((await change("extend", { extension: "journal" })).ok);
  assert.equal((await change("other", { extension: "journal" })).error.code, "expired");
  assert.equal((await change("late", { off: ["official.journal"] })).error.code, "expired");
  const after = await events();
  assert.match(JSON.stringify(after), /Port.*Undo/);
  assert.doesNotMatch(JSON.stringify(after), /Secret|Fox/);
  const views = after.at(-1)!;
  assert.ok(views.type === "views" && views.extensions.includes("journal") && views.on.includes("official.journal"));
  await post("/games/unrelated/call", { name: "kernel@1/undo", request: "back", input: null });
  const undone = (await events()).at(-1)!;
  assert.ok(undone.type === "views" && !undone.extensions.length);
  const { games } = await read();
  assert.equal(games.find((game) => game.id === "port-manual")?.world, null);
  assert.equal(games.find((game) => game.id === "unrelated")?.world, "port");
});

test("proposal cards use only settings labels in the reader's language and keep ids out of sight", async (t) => {
  const { base } = await setup(t);
  const { plugins }: Start = await (await fetch(base + "/start?language=zh-CN")).json();
  assert.ok(plugins.every((p) => Object.keys(p.labels).every((key) => key.startsWith("settings."))));
  const entry = { id: "p-1", name: "Ann", keys: ["A", "B"], person: true, always: false };
  const [lore, plot] = proposalCards({ "official.lore": { entries: [entry] }, "official.plot": { points: [{ if: { tide: ["high"] } }] } }, plugins, "zh-CN");
  assert.deepEqual(lore?.rows, [{ name: "名称", value: "Ann" }, { name: "别名", value: "A和B" }, { name: "人物", value: "✓" }]);
  assert.deepEqual(plot?.rows, [{ name: "条件 / tide", value: "high" }]);
  assert.equal(entry.id, "p-1");
  const ja: Start = await (await fetch(base + "/start?language=ja")).json();
  assert.equal(ja.plugins.find((p) => p.id === "official.sheet")?.labels["settings.values.start"], "Starting value");
});

test("story formatting handles inline marks, streaming and never produces HTML", async (t) => {
  assert.deepEqual(
    parseInline("First line\nsecond line with **bold** and *em*. Literal <img src=x onerror=1> and 2 * 3 * 4."),
    [
      "First line", { type: "br" }, "second line with ", { type: "strong", text: "bold" }, " and ",
      { type: "em", text: "em" }, ". Literal <img src=x onerror=1> and 2 * 3 * 4.",
    ],
  );

  // Unclosed marks stay literal once done, but render styled while streaming.
  assert.deepEqual(parseInline("Wait **for it"), ["Wait **for it"]);
  assert.deepEqual(parseInline("Wait **for it", true), ["Wait ", { type: "strong", text: "for it" }]);
  assert.deepEqual(parseInline("Wait **for it*", true), ["Wait ", { type: "strong", text: "for it" }]);
  assert.deepEqual(parseInline("Wait *soft", true), ["Wait ", { type: "em", text: "soft" }]);
  assert.deepEqual(parseInline("Wait *", true), ["Wait "]);
  assert.deepEqual(parseInline("Wait **", true), ["Wait "]);
  assert.deepEqual(parseInline("Unclosed **with *em*"), ["Unclosed **with ", { type: "em", text: "em" }]);
  for (const path of [...globSync("web/shared/**/*.ts"), ...globSync("web-ui/src/**/*.{ts,tsx}")])
    assert.doesNotMatch(readFileSync(path, "utf8"), /\b(dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML)\b/, path);

  const { base } = await setup(t);
  for (const bad of ["/page.js", "/format.ts", "/start.ts", "/settings/models.ts", "/style.css", "/styles/start.css", "/tsconfig.json", "/../server.ts", "/%2e%2e/server.ts", "/missing.ts", "/a/b/c.ts"]) {
    assert.equal((await fetch(base + bad)).status, 404, bad);
  }
});

test("built web-ui is served unconditionally with strict per-request nonce CSP and fails loudly when missing", async (t) => {
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts, random: () => 0.5 });

  // Missing dist directory or incomplete index.html fails loudly on startup.
  const missingDir = await mkdtemp(join(tmpdir(), "covel-missing-ui-"));
  t.after(() => rm(missingDir, { recursive: true, force: true }));
  assert.throws(() => createWeb({ kernel, hasModel: false, packs, uiDir: missingDir }), /Built UI missing; run pnpm --dir web-ui run build/);
  await writeFile(join(missingDir, "index.html"), '<!doctype html><html><head><script src="/ui/missing.js"></script></head><body></body></html>');
  assert.throws(() => createWeb({ kernel, hasModel: false, packs, uiDir: missingDir }), /Built UI missing; run pnpm --dir web-ui run build/);
  // Codex #15: missing modulepreload JS chunk or CSS stylesheet referenced in index.html must also fail loudly.
  await mkdir(join(missingDir, "ui"), { recursive: true });
  await writeFile(join(missingDir, "ui", "entry.js"), "console.log(1);\n");
  await writeFile(join(missingDir, "index.html"), '<!doctype html><html><head><script type="module" src="/ui/entry.js"></script><link rel="modulepreload" href="/ui/runtime.js"><link rel="stylesheet" href="/ui/app.css"></head><body></body></html>');
  assert.throws(() => createWeb({ kernel, hasModel: false, packs, uiDir: missingDir }), /runtime\.js/);
  await writeFile(join(missingDir, "ui", "runtime.js"), "export {};\n");
  assert.throws(() => createWeb({ kernel, hasModel: false, packs, uiDir: missingDir }), /app\.css/);
  await writeFile(join(missingDir, "ui", "app.css"), "body{}\n");
  const okSrv = createWeb({ kernel, hasModel: false, packs, uiDir: missingDir });
  okSrv.close();
  // Codex R2 #15: modulepreload alone (without a <script src="/ui/..."> entry tag) must also be rejected!
  await writeFile(join(missingDir, "index.html"), '<!doctype html><html><head><link rel="modulepreload" href="/ui/runtime.js"><link rel="stylesheet" href="/ui/app.css"></head><body></body></html>');
  assert.throws(() => createWeb({ kernel, hasModel: false, packs, uiDir: missingDir }), /Built UI missing; run pnpm --dir web-ui run build/);

  const { base } = await setup(t);
  const root1 = await fetch(`${base}/`);
  const root2 = await fetch(`${base}/`);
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
  assert.ok(nonce1 && nonce2 && nonce1 !== nonce2, "per-request unique CSP nonces");
  const html = await root1.text();
  assert.ok(html.includes(`<meta name="csp-nonce" content="${nonce1}" />`), "meta csp-nonce matches header");
  const assetMatch = html.match(/\/ui\/[\w-]+(?:\.[\w-]+)*\.(?:js|css)/);
  assert.ok(assetMatch, "built index.html references /ui/* bundle");
  const bundle = await fetch(`${base}${assetMatch[0]}`);
  assert.equal(bundle.status, 200);
  assert.equal(bundle.headers.get("x-content-type-options"), "nosniff");
  assert.match(bundle.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(bundle.headers.get("content-security-policy"), "default-src 'self'");
  assert.equal((await fetch(`${base}/icon.png`)).status, 200);
  assert.equal((await fetch(`${base}/assets`)).status, 200);
  for (const bad of ["/page.js", "/ui/../index.html", "/ui/%2e%2e/index.html", "/ui/missing.js", "/ui/sub/a.js"]) {
    assert.equal((await fetch(base + bad)).status, 404, bad);
  }
});

test("start page chooses the world played last, falling back cleanly", () => {
  const worlds = [
    { id: "mist-harbour", title: "Harbour", summary: "", extensions: [] },
    { id: "mistport", title: "Mistport", summary: "", extensions: [] },
  ];
  assert.equal(initialWorld({ worlds, games: [] })?.id, "mist-harbour");
  assert.equal(
    initialWorld({
      worlds,
      games: [
        { id: "deleted-1", world: null, time: "2026-12-24T12:00:00Z" },
        { id: "mistport-abcd", world: "mistport", time: "2026-12-24T11:00:00Z" },
        { id: "mist-harbour-efgh", world: "mist-harbour", time: "2026-12-24T10:00:00Z" },
      ],
    })?.id,
    "mistport",
  );
  assert.equal(initialWorld({ worlds, games: [{ id: "mistport-abcd", world: "mistport", time: "" }] }, "mist-harbour")?.id, "mist-harbour");
});

test("ShownStep exposes seq and parent so any player utterance can be rewritten via goto", async (t) => {
  const { post, watch } = await setup(t);
  const { id } = await post("/games", { world: "mistport", language: "en" });
  for (const option of ["apprentice", "climbing", "honest"]) await post(`/games/${id}/call`, { name: "character@1/choose", input: { option }, request: option });
  await post(`/games/${id}/call`, { name: "main@1/respond", input: { text: "I am Ash" }, request: "r0" });
  const page = await watch(id, "en");
  await page();

  await post(`/games/${id}/call`, { name: "main@1/respond", input: { text: "First path" }, request: "r1" });
  const firstEvents = await page();
  const firstStep = firstEvents.find((e) => e.type === "step");
  assert.ok(firstStep && firstStep.type === "step" && firstStep.step.parent !== null);
  const beforeFirst = firstStep.step.parent;

  await post(`/games/${id}/call`, { name: "main@1/respond", input: { text: "Second path" }, request: "r2" });
  const secondEvents = await page();
  const secondViews = secondEvents.at(-1);
  assert.ok(secondViews && secondViews.type === "views");

  const moved = await post(`/games/${id}/call`, { name: "kernel@1/goto", input: { step: beforeFirst }, request: "g1", seen: secondViews.seen });
  assert.equal(moved.ok, true);
  const rewound = await page();
  const screen = rewound.find((e) => e.type === "screen");
  const viewsAfterGoto = rewound.at(-1);
  assert.ok(screen && screen.type === "screen" && viewsAfterGoto && viewsAfterGoto.type === "views");
  assert.ok(!screen.steps.some((step) => step.said === "First path" || step.said === "Second path"));
  assert.ok(viewsAfterGoto.seen > secondViews.seen);

  const resent = await post(`/games/${id}/call`, { name: "main@1/respond", input: { text: "Better path" }, request: "r3", seen: viewsAfterGoto.seen });
  assert.equal(resent.ok, true);
  const finalEvents = await page();
  assert.ok(finalEvents.some((e) => e.type === "step" && e.step.said === "Better path" && e.step.parent === viewsAfterGoto.seen));
  const finalViews = finalEvents.at(-1);
  assert.ok(finalViews && finalViews.type === "views");
  assert.equal(finalViews.branches.length, 2);
  assert.equal(finalViews.branches[0]!.active, true);
  assert.equal(finalViews.branches[1]!.active, false);

  // Switch back to the abandoned branch via goto
  const switched = await post(`/games/${id}/call`, { name: "kernel@1/goto", input: { step: finalViews.branches[1]!.seq }, request: "g2", seen: finalViews.seen });
  assert.equal(switched.ok, true);
  const backEvents = await page();
  const backScreen = backEvents.find((e) => e.type === "screen");
  assert.ok(backScreen && backScreen.type === "screen" && backScreen.steps.some((step) => step.said === "Second path"));
});

test("games can be renamed and cleared, and start reports titles", async (t) => {
  const { base, post } = await setup(t);
  const { id } = await post("/games", { world: "mistport", language: "en" });
  await post(`/games/${id}/rename`, { title: "Night Watch" });
  const renamed = await (await fetch(`${base}/start`)).json();
  assert.equal(renamed.games.find((g: { id: string }) => g.id === id)?.title, "Night Watch");

  await post(`/games/${id}/rename`, { title: "   " });
  const cleared = await (await fetch(`${base}/start`)).json();
  assert.equal(cleared.games.find((g: { id: string }) => g.id === id)?.title, undefined);

  const missing = await post("/games/no-such-game/rename", { title: "Ghost" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "not_found");
});

test("the web handles kernel@1/change set notices, undo and restore cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const packsDir = join(root, "packs");
  const folder = join(packsDir, "tuned");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.tuned", title: { en: "Tuned" }, summary: { en: "Settings" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Tuned" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.tuned"],
    settings: { "official.narrator": { world: "Quiet." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    import { z } from "zod";
    export default definePlugin({
      id: "ann.tuned",
      settings: z.strictObject({ tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }) }),
    }).provide(view, { show: async (_, ctx) => [{ place: "panel", block: { type: "text", text: ctx.settings.tone } }] });
  `);
  const { digest } = snapshot(folder);
  const gamesDb = join(root, "games.db");
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.tuned": consent(digest, []) }));
  const packs = findPacks({ packs: packsDir });
  const { plugins, texts } = await loadPlugins(packs, gamesDb);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const callApi = async (path: string, body: Json) =>
    (await (await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const { id } = await callApi("/games", { world: "tuned", language: "en" });
  const stream = await fetch(`${base}/games/${id}/events?language=en`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const readUntilViews = async (): Promise<ScreenEvent[]> => {
    const events: ScreenEvent[] = [];
    while (events.at(-1)?.type !== "views") {
      const end = buf.indexOf("\n\n");
      if (end < 0) buf += (await reader.read()).value ?? assert.fail("stream ended");
      else { events.push(JSON.parse(buf.slice("data: ".length, end))); buf = buf.slice(end + 2); }
    }
    return events;
  };
  const firstViews = (await readUntilViews()).at(-1)!;
  assert.ok(firstViews.type === "views" && firstViews.panel.some((v) => v.block.type === "text" && v.block.text === "calm"));

  const updated = await callApi(`/games/${id}/call`, {
    name: "kernel@1/change", input: { set: { "ann.tuned": { tone: "tense" } } }, request: "set1", seen: firstViews.seen,
  });
  assert.equal(updated.ok, true);
  const after = await readUntilViews();
  const stepEvent = after.find((e) => e.type === "step");
  assert.ok(stepEvent && stepEvent.type === "step" && stepEvent.step.shows[0]?.block.type === "text" && /Updated Tuned/.test(stepEvent.step.shows[0].block.text));
  const afterViews = after.at(-1)!;
  assert.ok(afterViews.type === "views" && afterViews.panel.some((v) => v.block.type === "text" && v.block.text === "tense"));

  const saveFile = await (await fetch(`${base}/games/${id}/save`)).json();
  const restored = await callApi("/restore", saveFile);
  assert.ok(restored.id && restored.id !== id);
  assert.ok((await (await kernel.open(restored.id)).views()).some((v) => v.block.type === "text" && v.block.text === "tense"));

  await callApi(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "u1", seen: afterViews.seen });
  const undoneViews = (await readUntilViews()).at(-1)!;
  assert.ok(undoneViews.type === "views" && undoneViews.panel.some((v) => v.block.type === "text" && v.block.text === "calm"));
});

test("the web server routes scene views to views.scene without leaking into panels", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const packsDir = join(root, "packs");
  const folder = join(packsDir, "staged");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.stage", title: { en: "Stage" }, summary: { en: "Scene" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Staged" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.stage"],
    settings: { "official.narrator": { world: "Misty." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    export default definePlugin({ id: "ann.stage" }).provide(view, {
      show: async () => [
        { place: "scene", block: { type: "card", title: "Harbour", image: "w/bg.webp" } },
        { place: "panel", block: { type: "text", text: "Visible" } },
      ],
    });
  `);
  const { digest } = snapshot(folder);
  const gamesDb = join(root, "games.db");
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.stage": consent(digest, []) }));
  const packs = findPacks({ packs: packsDir });
  const { plugins, texts } = await loadPlugins(packs, gamesDb);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const { id } = (await (await fetch(`${base}/games`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "staged", language: "en" }),
  })).json()) as { id: string };
  const stream = await fetch(`${base}/games/${id}/events?language=en`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "null",
  });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let views: ScreenEvent | undefined;
  while (views?.type !== "views") {
    const end = buf.indexOf("\n\n");
    if (end < 0) buf += (await reader.read()).value ?? assert.fail("stream ended");
    else { views = JSON.parse(buf.slice("data: ".length, end)); buf = buf.slice(end + 2); }
  }
  assert.ok(views.panel.some((v) => v.block.type === "text" && v.block.text === "Visible"));
  assert.ok(views.scene.some((v) => v.block.type === "card" && v.block.title === "Harbour"));
  assert.doesNotMatch(JSON.stringify([views.status, views.panel, views.focus, views.ideas]), /Harbour/);
});

test("the web server streams and restores sound blocks without breaking clients", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const packsDir = join(root, "packs");
  const folder = join(packsDir, "noisy");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.sound", title: { en: "Sound" }, summary: { en: "Audio" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Noisy" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.sound"],
    settings: { "official.narrator": { world: "Waves." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    import { review } from "#contracts/review";
    export default definePlugin({ id: "ann.sound" })
      .provide(review, {
        async review(_, ctx) {
          await ctx.show({ type: "sound", asset: "noisy/chime.ogg" });
          return null;
        },
      })
      .provide(view, {
        show: async () => [{ place: "panel", block: { type: "sound", asset: "noisy/bgm.ogg", loop: true } }],
      });
  `);
  const { digest } = snapshot(folder);
  const gamesDb = join(root, "games.db");
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.sound": consent(digest, []) }));
  const packs = findPacks({ packs: packsDir });
  const { plugins, texts } = await loadPlugins(packs, gamesDb);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const { id } = (await (await fetch(`${base}/games`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "noisy", language: "en" }),
  })).json()) as { id: string };
  const stream = await fetch(`${base}/games/${id}/events?language=en`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "null",
  });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const events: ScreenEvent[] = [];
  while (events.at(-1)?.type !== "views") {
    const end = buf.indexOf("\n\n");
    if (end < 0) buf += (await reader.read()).value ?? assert.fail("stream ended");
    else { events.push(JSON.parse(buf.slice("data: ".length, end))); buf = buf.slice(end + 2); }
  }
  const steps = events.flatMap((e) => (e.type === "screen" ? e.steps : e.type === "step" ? [e.step] : []));
  const chime = steps.flatMap((s) => s.shows).find((s) => s.block.type === "sound");
  assert.deepEqual(chime, { block: { type: "sound", asset: "noisy/chime.ogg", loop: false }, story: false });
  const views = events.at(-1)!;
  assert.ok(views.type === "views" && views.panel.some((v) => v.block.type === "sound" && v.block.asset === "noisy/bgm.ogg" && v.block.loop === true));

  const saveFile = await (await fetch(`${base}/games/${id}/save`)).json();
  const restored = (await (await fetch(`${base}/restore`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(saveFile),
  })).json()) as { id: string };
  assert.ok(restored.id && restored.id !== id);
});

test("the web server streams live SSE reasoning deltas for preview turns and attaches reasoning to ShownStep without leaking judge thinking", async (t) => {
  const sseChunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  let calls = 0;
  const mockModel = models(
    { providers: { one: { url: "http://one.test/v1" } }, text: { default: "one/story" } },
    {
      fetch: async (_url, init) => {
        calls++;
        const payload = JSON.parse(String(init?.body)) as { tools?: unknown[] };
        const isJudge = Array.isArray(payload.tools) && payload.tools.length > 0;
        const body = isJudge
          ? sseChunk({ role: "assistant", reasoning_content: "SECRET_JUDGE_THOUGHT" }) + sseChunk({ content: "none" }, "stop") + "data: [DONE]\n\n"
          : sseChunk({ role: "assistant", reasoning_content: "Weigh " }) + sseChunk({ reasoning_content: "the fog." }) + sseChunk({ content: `Passage ${calls}.` }, "stop") + "data: [DONE]\n\n";
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  );
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), mockModel, ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: true, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;

  const created = (await (await fetch(`${base}/games`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", plugins: ["official.narrator", "official.bookkeeper"] }),
  })).json()) as { id: string };

  const openStream = async () => {
    const res = await fetch(`${base}/games/${created.id}/events?language=en`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "null",
    });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    return async () => {
      const evs: ScreenEvent[] = [];
      while (evs.at(-1)?.type !== "views") {
        const end = buf.indexOf("\n\n");
        if (end < 0) buf += (await reader.read()).value ?? assert.fail("stream ended");
        else { evs.push(JSON.parse(buf.slice("data: ".length, end))); buf = buf.slice(end + 2); }
      }
      return evs;
    };
  };

  const watch = await openStream();
  await watch(); // initial screen + views after opening

  await fetch(`${base}/games/${created.id}/call`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "main@1/respond", input: { text: "Peer into the mist" }, request: "r-think" }),
  });
  const turnEvents = await watch();
  const reasoningChunks = turnEvents.filter((e): e is { type: "reasoning"; text: string } => e.type === "reasoning").map((e) => e.text);
  assert.equal(reasoningChunks.join(""), "Weigh the fog.");
  assert.equal(JSON.stringify(turnEvents).includes("SECRET_JUDGE_THOUGHT"), false);
  const stepEv = turnEvents.find((e): e is Extract<ScreenEvent, { type: "step" }> => e.type === "step");
  assert.equal(stepEv?.step.reasoning, "Weigh the fog.");

  // Reconnecting still gets reasoning attached on the screen's ShownStep.
  const reconnected = await (await openStream())();
  const screen = reconnected.find((e): e is Extract<ScreenEvent, { type: "screen" }> => e.type === "screen");
  assert.equal(screen?.steps.at(-1)?.reasoning, "Weigh the fog.");
});

test("selective applySettings only mutates selected category keys and preserves >64 scoped appearances and uninstalled plugin defaults", () => {
  const map = new Map<string, string>([
    ["language", "zh"],
    ["theme", "custom:ocean"],
    ["readingWidth", "normal"],
    ["customThemes", JSON.stringify([{ id: "ocean", title: "Ocean", mode: "dark", colors: {} }])],
    ["pluginDefaults", JSON.stringify({ "uninstalled.mod": { flag: true } })],
  ]);
  for (let i = 0; i < 65; i++) {
    map.set(`appearanceGame:g${i}`, JSON.stringify(i === 0 ? { theme: "custom:ocean", mode: "dark" } : { mode: "dark" }));
  }
  const store: StoreLike = {
    get length() { return map.size; },
    key: (idx) => [...map.keys()][idx] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };

  // Importing ONLY reading category leaves all 65 appearanceGame:* entries and uninstalled pluginDefaults intact.
  const res = applySettings({ readingWidth: "wide" }, store, new Set(["readingWidth", "streamText", "updatesOpen", "visibleMessages"]));
  assert.equal(res.ok, true);
  assert.equal(map.get("readingWidth"), "wide");
  assert.equal(map.get("language"), "zh");
  assert.equal(map.get("theme"), "custom:ocean");
  assert.deepEqual(JSON.parse(map.get("pluginDefaults") ?? "{}"), { "uninstalled.mod": { flag: true } });
  for (let i = 0; i < 65; i++) {
    assert.ok(map.has(`appearanceGame:g${i}`), `appearanceGame:g${i} must not be deleted`);
  }

  // Replacing customThemes prunes dangling custom:ocean refs without dropping any of the 65 game appearances.
  const res2 = applySettings({ customThemes: [] }, store, new Set(["customThemes"]));
  assert.equal(res2.ok, true);
  assert.equal(map.has("theme"), false);
  assert.deepEqual(JSON.parse(map.get("appearanceGame:g0") ?? "{}"), { mode: "dark" });
  for (let i = 1; i < 65; i++) assert.deepEqual(JSON.parse(map.get(`appearanceGame:g${i}`) ?? "{}"), { mode: "dark" });
});
