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
  assert.ok(views.type === "views" && views.undo !== null);
  await post(`/games/${id}/call`, { name: "kernel@1/goto", input: { step: views.undo }, request: "r2" });
  const undone = await english();
  const screen = undone.find((e) => e.type === "screen");
  assert.ok(screen && !JSON.stringify(screen).includes("I start a fight"));

  const start = (await (await fetch(`${base}/start?language=ja`)).json()) as Start;
  assert.deepEqual(start.games.map((game) => [game.id, game.world]), [[id, "mist-harbour"]]);
  assert.equal(start.texts.undo, "元に戻す");
});

test("other websites and strange paths are turned away", async (t) => {
  const { base, post } = await setup(t);
  assert.equal((await post("/games", { world: "mist-harbour", language: "en" }, "text/plain")).error.code, "invalid_input");
  assert.equal((await post("/games", { world: "../worlds/mist-harbour", language: "en" })).error.code, "not_found");
  assert.equal((await post("/games/..%2F..%2Fsecret/events", null)).ok, false);
  assert.equal((await fetch(`${base}/images/mist-harbour/..%2Fworld.json`)).status, 404);
  const foreign = await fetch(`${base}/start`, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(foreign.status, 403);
  assert.equal((await post("/games//call", { world: "mist-harbour", language: "en" })).ok, false);
  assert.equal((await fetch(`${base}/images/%ZZ/cover.webp`)).status, 404);
  const rebound = request(base, { headers: { host: "evil.example" } }).end();
  const [response] = await once(rebound, "response");
  assert.equal(response.statusCode, 403);
  response.resume();
});

test("with a password nothing is given away without it", async (t) => {
  const { base } = await setup(t, "open sesame");
  const get = (path: string, password?: string) =>
    fetch(base + path, { headers: password === undefined ? {} : { authorization: `Basic ${btoa(`me:${password}`)}` } });
  for (const path of ["/", "/start", "/images/mist-harbour/cover.webp"]) {
    assert.equal((await get(path)).status, 401);
    assert.equal((await get(path, "open")).status, 401);
    assert.equal((await get(path, "open sesame")).status, 200);
  }
  assert.equal((await get("/images/mist-harbour/world.json", "open sesame")).status, 404, "only pictures are served");
});
