import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createKernel, type Json } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { ScreenEvent, Start } from "../web/messages.ts";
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
      while (events.at(-1)?.type !== "views") {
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
  const { id } = await post("/games", { world: "mist-harbour", language: "en" });
  for (const option of ["climbing", "honest"]) await post(`/games/${id}/call`, { name: "character@1/choose", input: { option }, request: option });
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
  assert.ok(views.panel.some((item) => item.plugin === "official.sheet"));
  assert.ok(views.panel.some((item) => item.plugin === "official.plot"));
  assert.ok(views.focus.some((item) => item.plugin === "official.combat"));
  await post(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "r2", seen: views.seen });
  const late = await post(`/games/${id}/call`, { name: "kernel@1/undo", input: null, request: "r3", seen: views.seen });
  assert.equal(late.error.code, "expired", "the other page did it already");
  const undone = await english();
  const screen = undone.find((e) => e.type === "screen");
  assert.ok(screen && !JSON.stringify(screen).includes("I start a fight"));

  const start = (await (await fetch(`${base}/start?language=ja`)).json()) as Start;
  assert.deepEqual(start.games.map((game) => [game.id, game.world]), [[id, "mist-harbour"]]);
  assert.equal(start.texts.undo, "元に戻す");
  assert.equal(start.texts.follow_world, "世界に合わせる");
  assert.deepEqual(start.themes.map((theme) => [theme.id, theme.title]), [
    ["book", "書物"],
    ["nocturne", "夜想"],
    ["stage", "舞台"],
  ]);
  const mistport = start.worlds.find((world) => world.id === "mistport");
  assert.deepEqual([mistport?.theme, mistport?.style], ["stage", "style.css"]);
  const harbour = start.worlds.find((world) => world.id === "mist-harbour");
  assert.deepEqual([harbour?.theme, harbour?.style], [undefined, undefined]);
});

test("theme and world stylesheets are served safely and path tricks are refused", async (t) => {
  const { base } = await setup(t);
  for (const [path, fragment] of [
    ["/themes/nocturne/theme.css", "Nocturne"],
    ["/themes/stage/theme.css", "#8fd3dc"],
    ["/themes/book/theme.css", "#f0f1ec"],
    ["/worlds/mistport/style.css", "official.sheet"],
  ] as const) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-type") ?? "", /^text\/css\b/);
    assert.equal(res.headers.get("content-security-policy"), "default-src 'self'");
    assert.ok((await res.text()).includes(fragment), path);
  }
  for (const bad of [
    "/themes/stage/theme.json",
    "/themes/stage/..%2F..%2Fpackage.json",
    "/themes/..%2Fworlds/mistport/style.css",
    "/themes/%ZZ/theme.css",
    "/themes/missing/theme.css",
    "/themes/stage/sub/a.css",
    "/worlds/mistport/world.json",
    "/worlds/mistport/world.en.md",
    "/worlds/mistport/..%2Fmist-harbour/en.md",
  ]) {
    assert.equal((await fetch(base + bad)).status, 404, bad);
  }
  const cross = await fetch(`${base}/themes/stage/theme.css`, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(cross.status, 403);
});

test("other websites and strange paths are turned away", async (t) => {
  const { base, post } = await setup(t);
  assert.equal((await post("/games", { world: "mist-harbour", language: "en" }, "text/plain")).error.code, "invalid_input");
  assert.equal((await post("/games", { world: "../worlds/mist-harbour", language: "en" })).error.code, "not_found");
  assert.equal((await post("/games/..%2F..%2Fsecret/events", null)).ok, false);
  assert.equal((await fetch(`${base}/worlds/mist-harbour/..%2Fworld.json`)).status, 404);
  const foreign = await fetch(`${base}/start`, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(foreign.status, 403);
  assert.equal((await post("/games//call", { world: "mist-harbour", language: "en" })).ok, false);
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
  for (const path of ["/", "/start", "/worlds/mist-harbour/cover.webp", "/themes/stage/theme.css", "/worlds/mistport/style.css"]) {
    assert.equal((await get(path)).status, 401);
    assert.equal((await get(path, "open")).status, 401);
    assert.equal((await get(path, "open sesame")).status, 200);
  }
  assert.equal((await get("/worlds/mist-harbour/world.json", "open sesame")).status, 404, "only pictures, fonts and styles are served");
});

test("the web offers packs, applies matching extensions and reads the saved origin", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const title = { en: "Port" };
  const world = { title, main: "official.narrator", plugins: ["official.narrator"], cover: "sea.png", theme: "port", style: "style.css" };
  for (const [id, data] of Object.entries({
    port: world, mistport: world, broken: { title },
    journal: { title, extends: "port", plugins: ["official.journal"] },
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
  await mkdir(join(root, "stage"));
  await writeFile(join(root, "stage/theme.json"), JSON.stringify({ title }));
  await writeFile(join(root, "stage/theme.css"), "body {}");
  await writeFile(join(root, "fog/plugin.json"), JSON.stringify({ id: "ann.fog", title, summary: title }));
  await writeFile(join(root, "fog/index.ts"), 'throw new Error("never");');
  await writeFile(join(root, "port/theme.json"), JSON.stringify({ title }));
  for (const name of ["theme.css", "style.css", "sea.png"]) await writeFile(join(root, "port", name), name);
  await symlink(join(root, "fog/index.ts"), join(root, "port/leak.css"));
  const { base, post, kernel, packs } = await setup(t, undefined, root);
  assert.match(packs.errors.get(join(root, "broken"))!, /main/);
  assert.match(packs.errors.get(join(root, "mistport"))!, /Duplicate world/);
  assert.match(packs.errors.get(join(root, "stage"))!, /Duplicate theme/);
  for (const id of ["official.plot", "official.storage-sqlite"]) assert.match(packs.errors.get(join(root, id))!, /Duplicate plugin/);
  const read = async () => (await (await fetch(base + "/start")).json()) as Start;
  const { worlds, themes } = await read();
  assert.ok(themes.some((theme) => theme.id === "port"));
  assert.equal(worlds.find((w) => w.id === "mistport")?.theme, "stage");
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
  const { games } = await read();
  assert.equal(games.find((game) => game.id === "port-manual")?.world, null);
  assert.equal(games.find((game) => game.id === "unrelated")?.world, "port");
});
