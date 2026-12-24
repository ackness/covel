import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createKernel, type Json } from "#kernel";
import { gamePlugins, officialTexts, worldsFolder } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { ScreenEvent, Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";

async function setup(t: TestContext, password?: string) {
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const server = createWeb({ kernel, hasModel: false, worlds: worldsFolder, password }).listen(0, "127.0.0.1");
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
  return { base, post, watch };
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
