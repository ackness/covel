import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, type Json } from "#kernel";
import { officialTexts, worldsFolder } from "../cli/program.ts";
import { bookkeeper } from "../plugins/bookkeeper/index.ts";
import { combatPlugin } from "../plugins/combat/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { narrator } from "../plugins/narrator/index.ts";
import { storageJsonl } from "../plugins/storage-jsonl/index.ts";
import type { ScreenEvent, Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "covel-"));
  const kernel = createKernel({
    plugins: [storageJsonl(directory), modelDemo(), narrator, bookkeeper, combatPlugin],
    texts: officialTexts,
    random: () => 0.5,
  });
  const server = createWeb({ kernel, worlds: worldsFolder, hosts: ["localhost"] }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true });
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: Json, type = "application/json") => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
    return (await response.json()) as any;
  };
  /** Collects what a page receives until its turn comes. */
  const watch = async (game: string, language: string) => {
    const response = await fetch(`${base}/games/${game}/events?language=${language}`);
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
  assert.ok(en.some((e) => e.type === "step" && e.step.said === "I start a fight" && e.step.shows[0]!.story));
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
  assert.equal((await fetch(`${base}/games/..%2F..%2Fsecret/events`)).status, 400);
  assert.equal((await fetch(`${base}/covers/..%2Fmist-harbour`)).status, 404);
  const foreign = await fetch(`${base}/start`, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(foreign.status, 403);
  assert.equal((await post("/games//call", { world: "mist-harbour", language: "en" })).ok, false);
  assert.equal((await fetch(`${base}/covers/%ZZ`)).status, 404);
  const rebound = request(base, { headers: { host: "evil.example" } }).end();
  const [response] = await once(rebound, "response");
  assert.equal(response.statusCode, 403);
  response.resume();
});
