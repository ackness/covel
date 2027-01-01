import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, type Json, type Kernel, type NewGame, type Step } from "#kernel";
import { model } from "#contracts/model";
import { applyGameplaySelection } from "../cli/gameplay.ts";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models } from "../plugins/models/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { Start } from "../web/messages.ts";
import {
  createSafeModelFetch, inferProviderType, isBlockedIp, matchAllowedModel, parseAllowedModels, scrubVisitorKey, visitorModelSaveSchema,
} from "../web/public-models.ts";
import { localModelBase, relayTarget, type RelayEvent } from "../web/shared/model-relay.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors, webDemo, type PublicOptions } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { openSse, runCli, startMockHttp, startWeb, tempDir } from "./http-harness.ts";

function cookiePair(response: Response): string {
  const raw = response.headers.get("set-cookie");
  assert.ok(raw, "expected Set-Cookie header");
  return raw.split(";")[0]!;
}

async function setupPublic(t: TestContext, options: PublicOptions = {}, extra: { testFetch?: typeof fetch } = {}) {
  const clean = cleanup(t);
  const visitors = await createPublicVisitors({ random: () => 0.5, ...options });
  clean.add(() => visitors.disposeAll());
  const web = await startWeb(clean, { public: visitors, testFetch: extra.testFetch });
  const base = `http://127.0.0.1:${web.port}`;
  const req = (path: string, init: RequestInit = {}) => fetch(base + path, init);
  const post = (path: string, body: Json, headers: Record<string, string> = {}) =>
    req(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { base, visitors, req, post, clean };
}

async function startMockProvider(t: TestContext) {
  const received: { url: string; auth?: string; model?: string; acceptEncoding?: string }[] = [];
  let hangStarted: (() => void) | undefined;
  let hangClosed: (() => void) | undefined;
  const hangStartedPromise = new Promise<void>((r) => { hangStarted = r; });
  const hangClosedPromise = new Promise<void>((r) => { hangClosed = r; });
  const srv = await startMockHttp(t, async (req, res, body) => {
    const parsed = body.length ? (JSON.parse(body.toString("utf8")) as { model?: string; stream?: boolean }) : {};
    const auth = req.headers.authorization;
    received.push({ url: req.url ?? "", auth, model: parsed.model, acceptEncoding: req.headers["accept-encoding"] });

    if (req.url?.startsWith("/redirect-300")) { res.writeHead(300, { location: "http://169.254.169.254/latest/meta-data" }).end(); return; }
    if (req.url?.startsWith("/redirect-305")) { res.writeHead(305, { location: "http://169.254.169.254/latest/meta-data" }).end(); return; }
    if (req.url?.startsWith("/redirect")) { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }).end(); return; }
    if (req.url?.startsWith("/null-205")) { res.writeHead(205).end(); return; }
    if (req.url?.startsWith("/huge-declared")) { res.writeHead(200, { "content-type": "application/json", "content-length": String(20 * 1024 * 1024) }); res.write("x"); return; }
    if (req.url?.startsWith("/huge-stream")) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      const block = Buffer.alloc(64 * 1024, 0x61);
      let count = 0;
      const writeMore = () => {
        while (!res.destroyed && count < 320) {
          count += 1;
          if (!res.write(block)) { res.once("drain", writeMore); return; }
        }
        if (!res.destroyed) res.end();
      };
      writeMore();
      return;
    }
    if (parsed.model === "hang-model") { hangStarted?.(); res.on("close", () => hangClosed?.()); return; }
    if (parsed.model === "echo-401") {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `Bad key: ${auth ?? "none"}` } }));
      return;
    }
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content: `Harbor reply from ${parsed.model ?? "mock"}.` }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: "cmpl-ok", object: "chat.completion", created: 1, model: parsed.model ?? "mock",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    }));
  });
  return { origin: srv.url, url: `${srv.url}/v1`, received, hangStartedPromise, hangClosedPromise };
}

test("public mode isolates visitors, prevents cookie fixation, strips outside plugins, and blocks host endpoints", async (t) => {
  const dir = await tempDir(t, "covel-pub-ext-");
  const badPlugin = join(dir, "evil");
  await mkdir(badPlugin, { recursive: true });
  await writeFile(join(badPlugin, "plugin.json"), JSON.stringify({ id: "ext.evil", title: { en: "Evil" }, summary: { en: "Blocked" }, uses: [] }));
  await writeFile(join(badPlugin, "index.ts"), 'throw new Error("outside plugin must never run");\n');

  let fetchCalled = false;
  const custom = await setupPublic(t, { worlds: dir }, {
    testFetch: async () => { fetchCalled = true; return new Response("ok"); },
  });
  const customStart = (await (await custom.req("/start")).json()) as Start;
  assert.equal(customStart.plugins.some((p) => p.id === "ext.evil"), false);
  assert.ok(customStart.plugins.some((p) => p.id === "official.narrator"));
  assert.equal((await custom.post("/models", { providers: [{ name: "main", url: "http://169.254.169.254/latest" }], text: { default: "main/m" } })).status, 403);
  assert.equal((await custom.post("/models/test", { provider: "main", model: "m", url: "http://169.254.169.254/latest" })).status, 403);
  assert.equal(fetchCalled, false);

  const { base, visitors, req, post } = await setupPublic(t);

  // Unauthenticated /start exposes publicMode, hides models, and allocates 0 sessions.
  const anonRes = await req("/start");
  assert.equal(anonRes.status, 200);
  assert.equal(anonRes.headers.get("set-cookie"), null);
  const anon = (await anonRes.json()) as Start;
  assert.equal(anon.publicMode, true);
  assert.equal(anon.canEditModels, false);
  assert.equal(anon.sharedModels, false);
  assert.equal(anon.hasModel, false);
  assert.equal(anon.canEditPermissions, false);
  assert.deepEqual(anon.games, []);
  assert.deepEqual(anon.permissions, []);
  assert.equal(visitors.stats().visitors, 0);

  // Invalid POST /games allocates 0 visitors; host permissions/assets mutations are strictly 403.
  const badCreate = await post("/games", { world: "no-such-world", language: "en" });
  assert.equal(badCreate.status, 404);
  assert.equal(badCreate.headers.get("set-cookie"), null);
  assert.equal((await req("/permissions")).status, 403);
  assert.equal((await post("/permissions/grant", { id: "ext.evil", digest: "0".repeat(64), uses: [] })).status, 403);
  assert.equal((await post("/permissions/revoke", { id: "ext.evil" })).status, 403);
  assert.deepEqual(await (await req("/assets")).json(), { items: [], totalBytes: 0, maxTotalBytes: 0 });
  assert.equal((await req("/assets/asset-deadbeef")).status, 404);
  assert.equal((await req("/assets/upload", { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array([1, 2, 3]) })).status, 403);
  assert.equal((await req("/assets/asset-deadbeef", { method: "DELETE" })).status, 403);
  assert.equal(visitors.stats().visitors, 0);

  // Visitor A & B receive separate CSPRNG HttpOnly SameSite=Lax cookies and cannot access each other's games.
  const resA = await post("/games", { world: "mistport", language: "en" });
  assert.equal(resA.status, 200);
  assert.match(resA.headers.get("set-cookie") ?? "", /^covel_visitor=[A-Za-z0-9_-]{40,}; HttpOnly; SameSite=Lax; Path=\/$/);
  const cookieA = cookiePair(resA);
  const { id: gameA } = (await resA.json()) as { id: string };
  assert.doesNotMatch(JSON.stringify({ id: gameA }), new RegExp(cookieA.split("=")[1]!));

  const resB = await post("/games", { world: "mistport", language: "en" });
  const cookieB = cookiePair(resB);
  assert.notEqual(cookieA, cookieB);
  const { id: gameB } = (await resB.json()) as { id: string };
  assert.equal(visitors.stats().visitors, 2);

  const choose = (option: string) => post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option }, request: option }, { cookie: cookieA });
  assert.equal((await (await choose("apprentice")).json()).ok, true);
  const chosen = await choose("climbing");
  assert.equal(chosen.status, 200);
  const result = await chosen.json();
  assert.equal(result.ok, true);
  assert.equal((await post(`/games/${gameA}/stop`, "climbing", { cookie: cookieA })).status, 200);
  assert.deepEqual(await (await choose("climbing")).json(), result);
  assert.deepEqual(((await (await req("/start", { headers: { cookie: cookieA } })).json()) as Start).games.map((g) => g.id), [gameA]);
  assert.deepEqual(((await (await req("/start", { headers: { cookie: cookieB } })).json()) as Start).games.map((g) => g.id), [gameB]);

  for (const r of [
    await req(`/games/${gameA}/save`, { headers: { cookie: cookieB } }),
    await post(`/games/${gameA}/events`, null, { cookie: cookieB }),
    await post(`/games/${gameA}/rename`, { title: "Stolen" }, { cookie: cookieB }),
    await post(`/games/${gameA}/call`, { name: "kernel@1/undo", input: null, request: "b1" }, { cookie: cookieB }),
    await post(`/games/${gameA}/stop`, null, { cookie: cookieB }),
    await post(`/games/${gameA}/remove`, null, { cookie: cookieB }),
  ]) assert.equal(r.status, 404);

  // Forged cookies are rejected and never accepted for fixation; non-localhost Host works while cross-site requests fail 403.
  const forged = "covel_visitor=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  assert.equal((await req(`/games/${gameA}/save`, { headers: { cookie: forged } })).status, 404);
  assert.equal((await req(`/games/${gameA}/save`)).status, 404);
  const fixRes = await post("/games", { world: "mistport", language: "en" }, { cookie: forged });
  assert.equal(fixRes.status, 200);
  assert.notEqual(cookiePair(fixRes), forged);
  assert.match(await (await req(`/games/${gameA}/save`, { headers: { cookie: cookieA } })).text(), /climbing/);
  assert.equal((await fetch(`${base}/start`, { headers: { host: "demo.example.test" } })).status, 200);
  assert.equal((await post("/games", { world: "mistport", language: "en" }, { origin: "https://evil.test" })).status, 403);
  assert.equal((await req("/start", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
});

test("public mode enforces maxVisitors, idle TTL eviction, memory/restore caps, exact maxBytes, and concurrent restore safety", async (t) => {
  let clock = 1_000_000;
  const { visitors, req, post } = await setupPublic(t, {
    maxVisitors: 2, idleTtlMs: 5_000, storage: { maxGames: 1, maxStepsPerGame: 3, maxBytes: 120_000 }, now: () => clock,
  });

  const res1 = await post("/games", { world: "mistport", language: "en" });
  const cookie1 = cookiePair(res1);
  const { id: game1 } = (await res1.json()) as { id: string };
  assert.equal((await post("/games", { world: "mistport", language: "en" })).status, 200);
  assert.equal((await post("/games", { world: "mistport", language: "en" })).status, 503);
  assert.equal((await post("/games", { world: "mistport", language: "en" }, { cookie: cookie1 })).status, 413);

  assert.equal(((await (await post(`/games/${game1}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "s1" }, { cookie: cookie1 })).json()) as { ok: boolean }).ok, true);
  const overSteps = (await (await post(`/games/${game1}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "s2" }, { cookie: cookie1 })).json()) as { ok: false; error: { code: string } };
  assert.equal(overSteps.ok, false);
  assert.equal(overSteps.error.code, "save_too_large");

  // Previous save_too_large must never contaminate subsequent invalid /restore requests.
  for (let i = 0; i < 2; i++) {
    const bad = await post("/restore", { covel: 99, steps: [] }, { cookie: cookie1 });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: { code: string } }).error.code, "invalid_save");
  }
  const saved = (await (await req(`/games/${game1}/save`, { headers: { cookie: cookie1 } })).json()) as { covel: number; steps: Step[] };
  assert.equal((await post("/restore", saved, { cookie: cookie1 })).status, 413);
  assert.equal(((await (await req("/start", { headers: { cookie: cookie1 } })).json()) as Start).games.length, 1);

  // Idle TTL eviction ends active SSE stream and frees slot for a fresh visitor.
  const streamRes = await post(`/games/${game1}/events`, null, { cookie: cookie1 });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body!.getReader();
  assert.equal((await reader.read()).done, false);
  clock += 6_000;
  assert.equal(visitors.sweep(), 2);
  assert.equal(visitors.stats().visitors, 0);
  while (!(await reader.read()).done) {}
  assert.equal((await req(`/games/${game1}/save`, { headers: { cookie: cookie1 } })).status, 404);
  const restored = await post("/restore", saved);
  assert.equal(restored.status, 200);
  const restoredCookie = cookiePair(restored);
  assert.notEqual(restoredCookie, cookie1);
  assert.equal((await req(`/games/${((await restored.json()) as { id: string }).id}/save`, { headers: { cookie: restoredCookie } })).status, 200);

  // Exact maxBytes vs maxBytes - 1 and corrupt UTF-8 rejection.
  const exactBytes = saved.steps.reduce((sum, s) => sum + Buffer.byteLength(JSON.stringify(s), "utf8"), 0);
  assert.ok(Buffer.byteLength(JSON.stringify(saved), "utf8") > exactBytes);
  const atLimit = await setupPublic(t, { storage: { maxBytes: exactBytes } });
  const okRestore = await atLimit.post("/restore", saved);
  assert.equal(okRestore.status, 200);
  const okCookie = cookiePair(okRestore);
  const { id: restoredId } = (await okRestore.json()) as { id: string };
  assert.equal((await atLimit.post(`/games/${restoredId}/remove`, null, { cookie: okCookie })).status, 200);
  assert.equal((await atLimit.post("/restore", saved, { cookie: okCookie })).status, 200);

  const oneShort = await setupPublic(t, { storage: { maxBytes: exactBytes - 1 } });
  const rej = await oneShort.post("/restore", saved);
  assert.equal(rej.status, 413);
  assert.equal(rej.headers.get("set-cookie"), null);
  assert.equal(oneShort.visitors.stats().visitors, 0);

  const badBytes = Buffer.from(JSON.stringify(saved), "utf8");
  const idx = badBytes.indexOf(Buffer.from("apprentice", "utf8"));
  assert.ok(idx > 0);
  badBytes[idx] = 0xff;
  const corrupt = await atLimit.req("/restore", { method: "POST", headers: { "content-type": "application/json" }, body: badBytes });
  assert.equal(corrupt.status, 400);
  assert.equal(corrupt.headers.get("set-cookie"), null);
  assert.equal(((await corrupt.json()) as { error: { code: string } }).error.code, "invalid_save");
  assert.equal(atLimit.visitors.stats().visitors, 1);

  // Concurrent failing restores never delete another tab's newly created game.
  const race = await setupPublic(t, { storage: { maxGames: 4 } });
  const seed = await race.post("/games", { world: "mistport", language: "en" });
  const cRace = cookiePair(seed);
  const { id: firstId } = (await seed.json()) as { id: string };
  const [createdRes, bad1, bad2] = await Promise.all([
    race.post("/games", { world: "mistport", language: "en" }, { cookie: cRace }),
    race.post("/restore", { covel: 1, steps: [{ bad: true }] }, { cookie: cRace }),
    race.post("/restore", { covel: 99, steps: [] }, { cookie: cRace }),
  ]);
  assert.deepEqual([createdRes.status, bad1.status, bad2.status], [200, 400, 400]);
  const { id: secondId } = (await createdRes.json()) as { id: string };
  assert.deepEqual(((await (await race.req("/start", { headers: { cookie: cRace } })).json()) as Start).games.map((g) => g.id).sort(), [firstId, secondId].sort());
});

test("public mode enforces IP/visitor rate limits, trustProxy, stream caps, prompt server.close() SSE shutdown, and private 500 baseline", async (t) => {
  let clock = 2_000_000;
  const direct = await setupPublic(t, { ipRateLimit: 3, visitorRateLimit: 10, rateWindowMs: 10_000, now: () => clock });
  assert.equal((await direct.req("/start", { headers: { "x-forwarded-for": "1.1.1.1" } })).status, 200);
  assert.equal((await direct.req("/start", { headers: { "x-forwarded-for": "2.2.2.2" } })).status, 200);
  const created = await direct.post("/games", { world: "mistport", language: "en" }, { "x-forwarded-for": "3.3.3.3", "x-forwarded-proto": "https" });
  assert.equal(created.status, 200);
  assert.doesNotMatch(created.headers.get("set-cookie") ?? "", /;\s*Secure\b/);
  const limited = await direct.req("/start", { headers: { "x-forwarded-for": "4.4.4.4" } });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "10");
  clock += 11_000;
  assert.equal((await direct.req("/start")).status, 200);

  const proxied = await setupPublic(t, { trustProxy: true, ipRateLimit: 30, visitorRateLimit: 5, maxStreamsPerVisitor: 1, rateWindowMs: 10_000, now: () => clock });
  const r1 = await proxied.post("/games", { world: "mistport", language: "en" }, { "x-forwarded-for": "spoofed, 10.0.0.1", "x-forwarded-proto": "https" });
  assert.equal(r1.status, 200);
  assert.match(r1.headers.get("set-cookie") ?? "", /;\s*Secure\b/);
  const c1 = cookiePair(r1);
  const { id: g1 } = (await r1.json()) as { id: string };
  const streamBatch = await Promise.all([1, 2, 3].map(() => proxied.post(`/games/${g1}/events`, null, { cookie: c1 })));
  assert.deepEqual(streamBatch.map((r) => r.status).sort((a, b) => a - b), [200, 429, 429]);
  assert.equal((await proxied.req("/start", { headers: { cookie: c1 } })).status, 200);
  assert.equal((await proxied.req("/start", { headers: { cookie: c1 } })).status, 429);
  assert.equal((await proxied.post("/games", { world: "mistport", language: "en" })).status, 200);
  await Promise.all(streamBatch.map((r) => r.body?.cancel()));

  // Public server.close() ends active SSE promptly without waiting for idle TTL.
  const visitors = await createPublicVisitors({ idleTtlMs: 30 * 60_000, random: () => 0.5 });
  const server = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "mistport", language: "en" }) });
  const cookie = cookiePair(res);
  const { id } = (await res.json()) as { id: string };
  const stream = await fetch(`${base}/games/${id}/events`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: "null" });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  assert.equal((await reader.read()).done, false);
  const closed = new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  const drained = (async () => { while (!(await reader.read()).done) {} })();
  await Promise.race([Promise.all([closed, drained]), new Promise((_, rej) => setTimeout(() => rej(new Error("server.close hung")), 3_000))]);
  assert.equal(visitors.stats().visitors, 0);

  // Closing mid-guardStream refuses SSE 503 and exits promptly.
  const racingVisitors = await createPublicVisitors({ idleTtlMs: 30 * 60_000, random: () => 0.5 });
  const racingServer = createWeb({ public: racingVisitors }).listen(0, "127.0.0.1");
  await once(racingServer, "listening");
  const racingBase = `http://127.0.0.1:${(racingServer.address() as AddressInfo).port}`;
  const rCreate = await fetch(`${racingBase}/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "mistport", language: "en" }) });
  const rCookie = cookiePair(rCreate);
  const { id: rGame } = (await rCreate.json()) as { id: string };
  let closeTriggered: Promise<void> | undefined;
  const origGuard = racingVisitors.guardStream;
  racingVisitors.guardStream = (s) => {
    origGuard(s);
    if (!closeTriggered) closeTriggered = new Promise<void>((resolve, reject) => queueMicrotask(() => racingServer.close((err) => (err ? reject(err) : resolve()))));
  };
  const racedStream = await fetch(`${racingBase}/games/${rGame}/events`, { method: "POST", headers: { "content-type": "application/json", cookie: rCookie, connection: "close" }, body: "null" });
  assert.equal(racedStream.status, 503);
  await racedStream.text();
  await Promise.race([closeTriggered!, new Promise((_, rej) => setTimeout(() => rej(new Error("server.close hung during SSE race")), 3_000))]);
  assert.equal(racingVisitors.stats().visitors, 0);

  // Private mode preserves baseline HTTP status codes (unavailable assets -> 500).
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs);
  const sq = storageSqlite(":memory:");
  const clean = cleanup(t);
  clean.add(() => sq.close());
  const priv = await startWeb(clean, { kernel: createKernel({ plugins: [sq, modelDemo(), ...plugins], texts }), hasModel: false, packs });
  assert.equal(((await (await fetch(`${priv.base}/start`)).json()) as Start).publicMode, undefined);
  assert.equal((await fetch(`${priv.base}/assets/upload`, { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array([1, 2, 3]) })).status, 500);
});

test("SSRF defense: IPv4/IPv6 blocking, allowlist + Vercel Gateway parsing, DNS rebinding, redirects, oversized bodies, and CLI HTTPS check", async (t) => {
  for (const bad of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.255.0.1",
    "169.254.169.254", "172.16.0.1", "172.31.255.254", "192.168.1.1", "192.0.0.1", "192.0.2.1", "192.88.99.1",
    "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:0:127.0.0.1", "::ffff:0:10.0.0.1", "::127.0.0.1",
    "64:ff9b::10.0.0.1", "64:ff9b:1::1", "2002:7f00:1::1", "2001::1", "2001:db8::1", "100::1",
  ]) assert.equal(isBlockedIp(bad), true, bad);
  for (const good of ["93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946", "2001:4860:4860::8888", "::ffff:93.184.216.34"])
    assert.equal(isBlockedIp(good), false, good);

  const defaults = parseAllowedModels(["default"]).entries;
  assert.deepEqual(defaults.slice(0, 4).map((e) => e.type), ["openai-compatible", "openai", "anthropic", "google"]);
  assert.deepEqual(defaults.slice(4).map((e) => e.url), [
    "https://openrouter.ai/api/v1", "https://api.groq.com/openai/v1",
    "https://coding.dashscope.aliyuncs.com/v1", "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "https://open.bigmodel.cn/api/coding/paas/v4", "https://api.minimax.cn/v1",
  ]);
  assert.equal(new Set(parseAllowedModels(["default,custom"]).view.allowed.map((a) => a.url)).size,
    parseAllowedModels(["default,custom"]).view.allowed.length);
  assert.equal(inferProviderType("ai-gateway.vercel.sh"), "vercel");
  assert.equal(inferProviderType("AI-GATEWAY.VERCEL.SH"), "vercel");
  const vercelAllowed = parseAllowedModels(["https://ai-gateway.vercel.sh/v4/ai"]).entries;
  assert.deepEqual(vercelAllowed.map((e) => [e.type, e.url]), [["vercel", "https://ai-gateway.vercel.sh/v4/ai"]]);

  for (const bad of [
    "http://api.openai.com/v1", "https://user:pass@api.openai.com/v1", "https://api.openai.com/v1?x=1",
    "https://api.openai.com/v1/..", "https://api.openai.com/v1/.", "https://api.openai.com/v1\\foo",
    "https://127.0.0.1/v1", "https://localhost/v1", "https://localhost./v1", "https://api.localhost/v1",
    "https://api.localhost./v1", "https://169.254.169.254/latest", "https://10.0.0.1/v1", "https://[::1]/v1", "https://[::ffff:127.0.0.1]/v1",
  ]) assert.throws(() => parseAllowedModels([bad]), bad);

  const allowed = parseAllowedModels(["https://proxy.example.test/v1"]).entries;
  assert.equal(matchAllowedModel("https://proxy.example.test/v1/chat/completions", allowed).entry.origin, "https://proxy.example.test");
  for (const bad of [
    "https://proxy.example.test/v1beta/chat", "https://proxy.example.test/v1/../admin", "https://proxy.example.test/v1/../v1/chat",
    "https://proxy.example.test/v1/%2e%2e/admin", "https://proxy.example.test/v1/foo%2fbar", "https://evil.example.test/v1/chat", "http://proxy.example.test/v1/chat",
  ]) assert.throws(() => matchAllowedModel(bad, allowed), (e: { code?: string }) => e.code === "not_allowed");
  for (const bad of [
    { model: "../../admin", apiKey: "sk-123" }, { model: "gpt-4?x=1", apiKey: "sk-123" },
    { model: "gpt-4o-mini", apiKey: "sk-abc\r\nX-Evil: 1" }, { model: "gpt-4o-mini", apiKey: "sk-abc\n" }, { model: "gpt-4o-mini", apiKey: "tok-\u4e2d\u6587" },
  ]) assert.throws(() => visitorModelSaveSchema.parse(bad));

  const specialKey = "tok+alpha/key==987654";
  const scrubbed = scrubVisitorKey(`Upstream rejected ?key=${encodeURIComponent(specialKey)} and raw ${specialKey}`, specialKey);
  assert.ok(!scrubbed.includes(specialKey) && !scrubbed.includes(encodeURIComponent(specialKey)) && !scrubbed.includes("tok%2B"));

  await assert.rejects(() => createSafeModelFetch(allowed, { dnsLookup: () => new Promise(() => {}) })("https://proxy.example.test/v1/chat/completions", { signal: AbortSignal.timeout(50) }));
  let transportCalls = 0;
  const rebind = createSafeModelFetch(allowed, {
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }],
    transport: async () => { transportCalls += 1; return new Response("nope"); },
  });
  await assert.rejects(() => rebind("https://proxy.example.test/v1/chat/completions"), (e: { code?: string }) => e.code === "not_allowed");
  const loopRebind = createSafeModelFetch(parseAllowedModels(["http://127.0.0.1:41001/v1", "https://proxy.example.test/v1"], true).entries, {
    dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
    transport: async () => { transportCalls += 1; return new Response("nope"); },
  });
  await assert.rejects(() => loopRebind("https://proxy.example.test/v1/chat/completions"), (e: { code?: string }) => e.code === "not_allowed");
  assert.equal(transportCalls, 0);

  const mock = await startMockProvider(t);
  const safeFetch = createSafeModelFetch(parseAllowedModels([mock.origin], true).entries);
  for (const path of ["/redirect", "/redirect-300", "/redirect-305"])
    await assert.rejects(() => safeFetch(`${mock.origin}${path}`, { method: "POST", body: "{}" }), (e: { code?: string }) => e.code === "not_allowed");
  const null205 = await safeFetch(`${mock.origin}/null-205`);
  assert.equal(null205.status, 205);
  assert.equal(null205.body, null);
  assert.equal(mock.received.at(-1)?.acceptEncoding, "identity");
  await assert.rejects(() => safeFetch(`${mock.origin}/huge-declared`), (e: { code?: string }) => e.code === "save_too_large");
  await assert.rejects(() => safeFetch(`${mock.origin}/huge-stream`).then((r) => r.arrayBuffer()), (e: { code?: string }) => e.code === "save_too_large");

  const cliBad = await runCli([join(import.meta.dirname, "../web/serve.ts"), "--public", "--allow-model", "http://127.0.0.1:9999"]);
  assert.notEqual(cliBad.status, 0);
  assert.match(cliBad.stderr, /must use https:\/\//i);
});

test("custom HTTPS endpoints use the selected protocol, with no automatic private-network fallback", async (t) => {
  const calls: string[] = [];
  const { req, post } = await setupPublic(t, {
    allowedModels: ["custom"],
    dnsLookup: async (host) => [{ address: host === "gateway.example.test" ? "1.1.1.1" : "127.0.0.1", family: 4 }],
    modelFetch: async (url) => {
      calls.push(String(url));
      return Response.json({ error: "fixture" }, { status: 400 });
    },
  });
  const pm = (await (await req("/start")).json() as Start).publicModels!;
  assert.ok(pm.custom && !pm.relay && pm.allowed.every((a) => a.url.startsWith("https://")));
  const input = { url: "https://gateway.example.test/team/v1", model: "m", apiKey: "proxy-key-123456" };
  for (const [type, suffix] of Object.entries({
    "openai-compatible": "chat/completions", openai: "responses", google: "models/m:generateContent",
    anthropic: "messages", vercel: "language-model",
  })) {
    const result = await post("/models/test", { ...input, type });
    assert.equal(result.status, 200);
    assert.deepEqual(calls.splice(0), [input.url + "/" + suffix]);
  }
  for (const url of ["https://private.example.test/v1", "http://127.0.0.1:11434/v1", "https://192.168.1.1/v1",
    "https://example.test/a/../v1", "https://example.test/v1?x=y", "http://example.test/v1"]) {
    assert.equal((await post("/models/test", { ...input, url })).status, 403, url);
    assert.equal((await post("/models/discover", { url, apiKey: input.apiKey })).status, 403, url);
  }
  assert.deepEqual(calls, []);
  const cookie = cookiePair(await post("/models", input));
  for (const [type, url] of [["openai-compatible", input.url + "/other"], ["openai", input.url]] as const) {
    assert.equal((await post("/models", { url, model: "m", type }, { cookie })).status, 400);
    assert.equal((await post("/models/discover", { url, type }, { cookie })).status, 400);
  }
});

test("visitor subscriptions require authorization for discovery, tests and saves and never switch to metered paths", async (t) => {
  const calls: string[] = [];
  const { post } = await setupPublic(t, {
    allowedModels: ["default"], dnsLookup: async () => [{ address: "1.1.1.1", family: 4 }],
    modelFetch: async (target, init) => {
      calls.push(String(target));
      if (init?.method === "GET") {
        const key = new Headers(init.headers).get("authorization")?.slice(7);
        return Response.json({ data: [{ id: "alpha", created: 1 }, { id: "~openai/gpt-luna-latest", created: 2 }, { id: key }, { id: "../invalid" }] });
      }
      return Response.json({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] });
    },
  });
  const apiKey = "fixture-only";
  for (const [url, model] of [
    ["https://coding.dashscope.aliyuncs.com/v1", "qwen3.7-plus"],
    ["https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", "qwen3.8-flash"],
    ["https://open.bigmodel.cn/api/coding/paas/v4", "glm-5.3-flash"],
  ] as const) {
    const input = { url: url + "/", model, apiKey };
    for (const path of ["/models", "/models/test"]) assert.equal((await post(path, input)).status, 403);
    assert.equal((await post("/models/discover", { url, apiKey })).status, 403);
    assert.deepEqual(calls, []);
    const approved = { ...input, planAuthorized: true };
    const saved = await post("/models", approved);
    assert.equal(saved.status, 200);
    const list = await post("/models/discover", { url, planAuthorized: true }, { cookie: cookiePair(saved) });
    assert.deepEqual(await list.json(), { ok: true, models: ["~openai/gpt-luna-latest", "alpha"] });
    assert.equal(((await (await post("/models/test", approved)).json()) as { ok: boolean }).ok, true);
    assert.deepEqual(calls.splice(0), [url + "/models", url + "/chat/completions"]);
  }
  const router = { url: "https://openrouter.ai/api/v1" };
  const openRouter = await post("/models/discover", router);
  assert.deepEqual(await openRouter.json(), { ok: true, models: ["~openai/gpt-luna-latest", "alpha"] });
  assert.equal((await post("/models", { ...router, model: "~openai/gpt-luna-latest", apiKey })).status, 200);
  for (const url of ["https://dashscope.aliyuncs.com/compatible-mode/v1", "https://open.bigmodel.cn/api/paas/v4"]) {
    assert.equal((await post("/models", { url, model: "m", apiKey, planAuthorized: true })).status, 403);
  }
});

test("local relay stays inside the approved base, isolates replies and cancels pending calls on clear", async (t) => {
  const url = "http://localhost:11434/v1";
  for (const base of [url, "https://10.1.2.3/v1", "https://model.local/v1"]) assert.ok(localModelBase(base));
  for (const base of ["http://10.1.2.3/v1", "https://other.example.test", "https://169.254.169.254"]) assert.equal(localModelBase(base), undefined);
  for (const bad of [url + "beta/chat", url + "/%2fother", url + "/../admin", "http://localhost:8080/v1/chat"]) {
    assert.equal(relayTarget(url, bad), undefined);
  }
  assert.ok(relayTarget(url, url + "/models?pageSize=100", "google"));
  assert.ok(relayTarget(url, url + "/config", "vercel"));
  assert.equal(relayTarget(url, url + "/config", "openai"), undefined);
  assert.equal(relayTarget(url, url + "/other/models", "openai"), undefined);
  const { post, req, base } = await setupPublic(t, { allowedModels: ["relay"] });
  const input = { url, model: "m" }, apiKey = "{{SECRET_r4z5jdjx}}";
  assert.equal((await post("/models", { ...input, apiKey, url: "https://other.example.test/v1" })).status, 403);
  const cookie = cookiePair(await post("/models", { ...input, apiKey }));
  const headers = { cookie, "x-covel-relay": crypto.randomUUID() };
  const read = await openSse<RelayEvent | { type: "result"; value: { ok: boolean } }>(base + "/models/test", headers, JSON.stringify(input));
  const [event] = await read(() => true);
  assert.ok(event?.type === "relay" && !JSON.stringify(event).includes(apiKey));
  assert.equal(event.url, url + "/chat/completions");
  const { id } = event;
  const part = { seq: 0, text: "", done: true, failed: true };
  const wrong = await post("/models/relay", part, { "x-covel-call": id, "x-covel-relay": crypto.randomUUID() });
  assert.deepEqual(await wrong.json(), { ok: false });
  await post("/models", { clear: true }, { cookie });
  const [cancel, result] = await read((e) => e.type === "result");
  assert.deepEqual(cancel, { type: "relay-cancel", id });
  assert.ok(result?.type === "result" && !result.value.ok);
  assert.ok(!JSON.stringify(result).includes(apiKey));
  await read.close();
  const worker = await req("/models/relay-worker.js?origin=" + encodeURIComponent(new URL(url).origin));
  assert.match(worker.headers.get("content-security-policy")!, /connect-src http:\/\/localhost:11434;/);
  await worker.body?.cancel();

  const busy = await Promise.all(Array.from({ length: 8 }, () => post("/models/test", input, { "x-covel-relay": crypto.randomUUID() })));
  assert.ok(busy.every((res) => res.headers.get("x-covel-stream") === "relay"));
  const capped = await post("/models/test", input, headers);
  assert.match(await capped.text(), /Too many local model requests/);
  await Promise.all(busy.map((res) => res.body?.cancel()));
});

test("public visitor session keys: isolation, host env safety, scrubbing, disconnect abort, clear, and eviction", async (t) => {
  const mock = await startMockProvider(t);
  const mock2 = await startMockProvider(t);
  let clock = 5_000_000;
  const prevOpenAiEnv = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "host-env-token-NEVER-LEAK-999999";
  t.after(() => { if (prevOpenAiEnv === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenAiEnv; });

  const { base, visitors, req, post } = await setupPublic(t, { allowedModels: [mock.url, mock2.url], allowLoopback: true, idleTtlMs: 10_000, now: () => clock });
  const anon = (await (await req("/start")).json()) as Start;
  assert.deepEqual(anon.publicModels?.allowed.map((a) => a.url), [mock.url, mock2.url]);
  assert.equal(anon.publicModels?.active, undefined);

  // Malformed payloads return 400 invalid_input with 0 console.error logs and 0 sessions.
  const prevErr = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => { logged.push(args); };
  t.after(() => { console.error = prevErr; });
  for (const badBody of [
    { type: "openai-compatible", url: mock.url, model: "../../admin", apiKey: "tok-x" },
    { type: "openai-compatible", url: mock.url, model: "m", apiKey: "tok-abc\r\nX-Evil: 1" },
    { type: "openai-compatible", url: mock.url, model: "m", apiKey: "tok-\u4e2d\u6587" },
    { type: "openai-compatible", url: "not-a-url", model: "m", apiKey: "tok-x" },
    { type: "openai-compatible", url: mock.url, model: "m", apiKey: "tok-x", extra: 1 },
    { type: "openai-compatible", url: mock.url, model: "m" },
    { type: "openai-compatible", url: mock.url, model: "m", apiKey: "" },
  ] as Json[]) {
    for (const ep of ["/models", "/models/test"]) {
      const r = await post(ep, badBody);
      assert.equal(r.status, 400);
      assert.equal(((await r.json()) as { error: { code: string } }).error.code, "invalid_input");
    }
  }
  assert.equal(logged.length, 0);
  for (const badUrl of ["http://169.254.169.254/latest", "http://127.0.0.1:1/v1", "https://evil.example/v1", `${mock.url}/../secret`]) {
    assert.equal((await post("/models", { type: "openai-compatible", url: badUrl, model: "m", apiKey: "sk-x" })).status, 403);
    assert.equal((await post("/models/test", { type: "openai-compatible", url: badUrl, model: "m", apiKey: "sk-x" })).status, 403);
  }
  assert.equal((await post("/models", { clear: true })).status, 200);
  assert.equal(visitors.stats().visitors, 0);
  assert.equal(mock.received.length, 0);

  // /models/test ok, 401 key scrub, and client disconnect abort.
  const secretA = "tok-alpha-SuperSecret-9876543210";
  assert.equal(((await (await post("/models/test", { type: "openai-compatible", url: mock.url, model: "demo-gpt", apiKey: secretA })).json()) as { ok: boolean }).ok, true);
  assert.equal(mock.received.at(-1)?.auth, `Bearer ${secretA}`);
  const test401 = (await (await post("/models/test", { type: "openai-compatible", url: mock.url, model: "echo-401", apiKey: secretA })).json()) as { ok: false; error: string };
  assert.equal(test401.ok, false);
  assert.match(test401.error, /HTTP 401/);
  assert.ok(!test401.error.includes(secretA) && !test401.error.includes(secretA.slice(0, 6)) && !test401.error.includes(secretA.slice(-4)));

  const ac = new AbortController();
  const abortReq = fetch(`${base}/models/test`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "openai-compatible", url: mock.url, model: "hang-model", apiKey: "tok-hang-123" }), signal: ac.signal,
  }).catch(() => undefined);
  await mock.hangStartedPromise;
  ac.abort();
  await abortReq;
  await Promise.race([mock.hangClosedPromise, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("upstream did not close")), 3000))]);
  assert.equal(visitors.stats().visitors, 0);

  // Visitor A sets session key, switches model on same endpoint, cannot reuse key on different endpoint, plays with visitor key.
  const setRes = await post("/models", { type: "openai-compatible", url: mock.url, model: "visitor-a-model", apiKey: secretA });
  assert.equal(setRes.status, 200);
  const cookieA = cookiePair(setRes);
  const setText = await setRes.text();
  assert.equal(setText.includes(secretA), false);
  const setJson = JSON.parse(setText) as { hasModel: boolean; publicModels: Start["publicModels"] };
  assert.equal(setJson.hasModel, true);
  assert.equal(setJson.publicModels?.active?.hasKey, true);
  const startAText = await (await req("/start", { headers: { cookie: cookieA } })).text();
  assert.equal(startAText.includes(secretA), false);
  assert.equal((JSON.parse(startAText) as Start).hasModel, true);
  assert.equal((await post("/models", { type: "openai-compatible", url: mock.url, model: "visitor-a-v2" }, { cookie: cookieA })).status, 200);
  assert.equal((await post("/models", { type: "openai-compatible", url: mock2.url, model: "other" }, { cookie: cookieA })).status, 400);

  const { id: gameA } = (await (await post("/games", { world: "mistport", language: "en" }, { cookie: cookieA })).json()) as { id: string };
  for (const [i, opt] of ["apprentice", "climbing", "honest"].entries())
    await post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option: opt }, request: `a${i}` }, { cookie: cookieA });
  assert.equal(((await (await post(`/games/${gameA}/call`, { name: "main@1/respond", input: { text: "Look toward the beacon" }, request: "a3" }, { cookie: cookieA })).json()) as { ok: boolean }).ok, true);
  const saveAText = await (await req(`/games/${gameA}/save`, { headers: { cookie: cookieA } })).text();
  assert.ok(saveAText.includes("Harbor reply from visitor-a-v2.") && !saveAText.includes(secretA));
  assert.equal(mock.received.some((r) => r.auth?.includes("NEVER-LEAK")), false);

  assert.equal((await post("/models", { type: "openai-compatible", url: mock.url, model: "echo-401" }, { cookie: cookieA })).status, 200);
  const turnFail = await (await post(`/games/${gameA}/call`, { name: "main@1/respond", input: { text: "Test scrub" }, request: "a3b" }, { cookie: cookieA })).text();
  assert.match(turnFail, /HTTP 401/);
  assert.ok(!turnFail.includes(secretA) && !turnFail.includes(secretA.slice(-4)));

  // Visitor B (no key) & Visitor A after clear both use modelDemo() with 0 upstream calls; Visitor C key evicted on TTL.
  const callsBeforeB = mock.received.length;
  const gameBRes = await post("/games", { world: "mistport", language: "en" });
  const cookieB = cookiePair(gameBRes);
  const { id: gameB } = (await gameBRes.json()) as { id: string };
  for (const [i, opt] of ["apprentice", "climbing", "honest"].entries())
    await post(`/games/${gameB}/call`, { name: "character@1/choose", input: { option: opt }, request: `b${i}` }, { cookie: cookieB });
  await post(`/games/${gameB}/call`, { name: "main@1/respond", input: { text: "Walk the quay" }, request: "b3" }, { cookie: cookieB });
  assert.equal(mock.received.length, callsBeforeB);

  const clearA = await post("/models", { clear: true }, { cookie: cookieA });
  assert.equal(((await clearA.json()) as { hasModel: boolean }).hasModel, false);
  await post(`/games/${gameA}/call`, { name: "main@1/respond", input: { text: "Listen to the tide" }, request: "a4" }, { cookie: cookieA });
  assert.equal(mock.received.length, callsBeforeB);

  const cookieC = cookiePair(await post("/models", { type: "openai-compatible", url: mock.url, model: "c-model", apiKey: "visitorC-ephemeral-token-123456" }));
  assert.equal(((await (await req("/start", { headers: { cookie: cookieC } })).json()) as Start).hasModel, true);
  clock += 11_000;
  assert.equal(visitors.sweep(), 3);
  assert.equal(((await (await req("/start", { headers: { cookie: cookieC } })).json()) as Start).hasModel, false);
});

test("clear aborts in-flight turns/backoff/tests, split-chunk & tool-arg scrubbing holds, and CLI --public writes zero disk files", async (t) => {
  const secret = "tok+alpha/key==987654";
  const encodedSecret = encodeURIComponent(secret);
  let mode: "hold" | "fail-503" | "leak-stream" | "hang-test" = "hold";
  let upstreamHits = 0;
  let onRequest: (() => void) | undefined;
  let onClose: (() => void) | undefined;

  const mockSrv = await startMockHttp(t, (_req, res, body) => {
    const parsed = body.length ? (JSON.parse(body.toString("utf8")) as { model?: string; stream?: boolean }) : {};
    upstreamHits += 1;
    onRequest?.();
    if (mode === "hold" || mode === "hang-test") { res.on("close", () => onClose?.()); return; }
    if (mode === "fail-503") { res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Overloaded" } })); return; }
    if (mode === "leak-stream" && parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const content of ["Peek: tok+al", "pha/key==987654 and url?k=tok%2B", "alpha%2Fkey%3D", "%3D987654 CUSTOM-MARK done."])
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
      if (parsed.model === "tool-leak") {
        const args = JSON.stringify({ note: `raw ${secret} enc ${encodedSecret} CUSTOM-MARK` });
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "log_note", arguments: args } }] }, finish_reason: null }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "ok", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }));
  });
  const mockUrl = `${mockSrv.url}/v1`;
  const { req, post } = await setupPublic(t, { allowedModels: [mockUrl], allowLoopback: true });

  const gameRes = await post("/games", { world: "mistport", language: "en" });
  const cookie = cookiePair(gameRes);
  const { id: gameId } = (await gameRes.json()) as { id: string };
  for (const [i, opt] of ["apprentice", "climbing", "honest"].entries())
    await post(`/games/${gameId}/call`, { name: "character@1/choose", input: { option: opt }, request: `c${i}` }, { cookie });
  assert.equal(((await (await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "A quiet courier" }, request: "c3" }, { cookie })).json()) as { ok: boolean }).ok, true);

  // 1a. Clear aborts in-flight turn socket immediately and never retries.
  await post("/models", { type: "openai-compatible", url: mockUrl, model: "live-1", apiKey: secret }, { cookie });
  mode = "hold";
  upstreamHits = 0;
  const hit1 = new Promise<void>((r) => { onRequest = r; });
  const closed1 = new Promise<void>((r) => { onClose = r; });
  const inFlight = post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Walk to the pier" }, request: "t1" }, { cookie });
  await hit1;
  assert.equal(((await (await post("/models", { clear: true }, { cookie })).json()) as { hasModel: boolean }).hasModel, false);
  await Promise.race([closed1, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("turn socket not aborted")), 2000))]);
  assert.equal(((await (await inFlight).json()) as { ok: boolean }).ok, false);
  assert.equal(upstreamHits, 1);
  assert.equal(((await (await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Listen to the bells" }, request: "t2" }, { cookie })).json()) as { ok: boolean }).ok, true);
  assert.equal(upstreamHits, 1);

  // 1b. Clear during 503 retry backoff cancels retry immediately.
  await post("/models", { type: "openai-compatible", url: mockUrl, model: "live-503", apiKey: secret }, { cookie });
  mode = "fail-503";
  upstreamHits = 0;
  const hit503 = new Promise<void>((r) => { onRequest = r; });
  const retryTurn = post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Check the lantern" }, request: "t3" }, { cookie });
  await hit503;
  await new Promise((r) => setTimeout(r, 120));
  const tClear = Date.now();
  await post("/models", { clear: true }, { cookie });
  assert.equal(((await (await retryTurn).json()) as { ok: boolean }).ok, false);
  assert.ok(Date.now() - tClear < 700);
  assert.equal(upstreamHits, 1);
  assert.equal(((await (await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Watch the tide" }, request: "t4" }, { cookie })).json()) as { ok: boolean }).ok, true);
  assert.equal(upstreamHits, 1);

  // 1c. Clear aborts in-flight /models/test reusing active config.
  await post("/models", { type: "openai-compatible", url: mockUrl, model: "live-test", apiKey: secret }, { cookie });
  mode = "hang-test";
  const hitTest = new Promise<void>((r) => { onRequest = r; });
  const closedTest = new Promise<void>((r) => { onClose = r; });
  const reusedTest = post("/models/test", { type: "openai-compatible", url: mockUrl, model: "live-test" }, { cookie });
  await hitTest;
  await post("/models", { clear: true }, { cookie });
  await Promise.race([closedTest, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("reused test not aborted")), 2000))]);
  assert.equal(((await (await reusedTest).json()) as { ok: boolean }).ok, false);

  // 2a. Split-chunk SSE preview & exported save scrubbing (raw + URL-encoded).
  await post("/models", { type: "openai-compatible", url: mockUrl, model: "leak-1", apiKey: secret }, { cookie });
  mode = "leak-stream";
  const sseRes = await post(`/games/${gameId}/events`, null, { cookie });
  const previews: string[] = [];
  const sseAc = new AbortController();
  const reader = sseRes.body!.getReader();
  const dec = new TextDecoder();
  const sseDone = (async () => {
    let buf = "";
    try {
      while (!sseAc.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (const frame of buf.split("\n\n")) {
          if (!frame.startsWith("data: ")) continue;
          const ev = JSON.parse(frame.slice(6)) as { type?: string; text?: string };
          if (ev.type === "preview" && typeof ev.text === "string") previews.push(ev.text);
        }
        buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
      }
    } catch {}
  })();
  assert.equal(((await (await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Read the cipher" }, request: "t5" }, { cookie })).json()) as { ok: boolean }).ok, true);
  sseAc.abort();
  await reader.cancel().catch(() => {});
  await sseDone;
  const previewJoined = previews.join("");
  const saveText = await (await req(`/games/${gameId}/save`, { headers: { cookie } })).text();
  assert.ok(previewJoined.includes("Peek: *** and url?k=*** CUSTOM-MARK done.") && saveText.includes("Peek: *** and url?k=*** CUSTOM-MARK done."));
  for (const leaked of [secret, encodedSecret, secret.slice(0, 6), encodedSecret.slice(0, 6), secret.slice(-6)]) {
    assert.ok(!previewJoined.includes(leaked) && !saveText.includes(leaked), `leaked ${leaked}`);
  }

  // 2b/2c. Custom scrub callback, overlapping/symmetric keys, split scrubTerms, and sensitive tool property key rejection.
  let scrubCalls = 0;
  const directPlugin = models(() => ({
    config: { providers: { p: { url: mockUrl } }, text: { default: "p/tool-leak" } },
    keys: { p: { url: mockUrl, key: secret } },
    scrub: (txt) => { scrubCalls += 1; return txt.replaceAll("CUSTOM-MARK", "[REDACTED]"); },
  }));
  const directPreviews: string[] = [];
  const directOut = (await directPlugin.provides.get(model.name)!.methods.text!(
    { purpose: "narrate", messages: [{ role: "user", text: "Hi" }], tools: [{ name: "log_note", description: "Log", input: { type: "object", properties: { note: { type: "string" } } } }], preview: true },
    { signal: new AbortController().signal, preview: async (c: string) => { directPreviews.push(c); } } as never,
  )) as { text: string; toolCalls: { input: { note?: string } }[] };
  assert.ok(scrubCalls >= 3);
  for (const f of [directPreviews.join(""), directOut.text, directOut.toolCalls[0]?.input.note ?? ""])
    assert.ok(f.includes("[REDACTED]") && !f.includes("CUSTOM-MARK") && !f.includes(secret) && !f.includes(encodedSecret) && !f.includes(secret.slice(0, 6)) && !f.includes(encodedSecret.slice(0, 6)));

  const runChunks = async (opts: { apiKey?: string; chunks: string[]; toolArgs?: Record<string, unknown>; scrub?: (s: string) => string; scrubTerms?: string[] }) => {
    const streamFetch: typeof fetch = async () => {
      const lines = opts.chunks.map((content) => `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
      if (opts.toolArgs) lines.push(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tc1", type: "function", function: { name: "log_note", arguments: JSON.stringify(opts.toolArgs) } }] }, finish_reason: null }] })}\n\n`);
      lines.push(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 } })}\n\ndata: [DONE]\n\n`);
      return new Response(lines.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const p = models(() => ({
      config: { providers: { p: { url: "https://mock.example/v1" } }, text: { default: "p/m" } },
      ...(opts.apiKey ? { keys: { p: { url: "https://mock.example/v1", key: opts.apiKey } } } : {}),
      fetch: streamFetch, ...(opts.scrub ? { scrub: opts.scrub } : {}), ...(opts.scrubTerms ? { scrubTerms: opts.scrubTerms } : {}),
    }));
    const seen: string[] = [];
    const out = (await p.provides.get(model.name)!.methods.text!(
      { purpose: "narrate", messages: [{ role: "user", text: "Hi" }], tools: [{ name: "log_note", description: "Log", input: { type: "object" } }], preview: true },
      { signal: new AbortController().signal, preview: async (c: string) => { seen.push(c); } } as never,
    )) as { text: string };
    return { preview: seen.join(""), text: out.text };
  };

  const overlapKey = "HEADER-mock-12345H";
  assert.deepEqual(await runChunks({ apiKey: overlapKey, chunks: ["test HEADER-mock-", "12345H", " more"], scrub: (s) => scrubVisitorKey(s, overlapKey) }), { preview: "test *** more", text: "test *** more" });
  assert.deepEqual(await runChunks({ apiKey: overlapKey, chunks: ["test HEADER-mock-", "12345H"], scrub: (s) => scrubVisitorKey(s, overlapKey) }), { preview: "test ***", text: "test ***" });
  assert.deepEqual(await runChunks({ apiKey: overlapKey, chunks: ["A HEADER ", "note 12345H stays"], scrub: (s) => scrubVisitorKey(s, overlapKey) }), { preview: "A HEADER note 12345H stays", text: "A HEADER note 12345H stays" });
  const symKey = "123451-mock-123451";
  assert.equal((await runChunks({ apiKey: symKey, chunks: ["test 123", "451", " more"] })).preview, "test 123451 more");
  assert.equal((await runChunks({ apiKey: symKey, chunks: ["test 123", "451", "-mock-123451!"] })).preview, "test ***!");
  const customScrub = (s: string) => s.replaceAll("CUSTOM-MARK", "[REDACTED]").replaceAll("MARK-M", "[M]");
  assert.deepEqual(await runChunks({ chunks: ["Hi CUSTOM-", "MARK and MARK", "-M", " end"], scrub: customScrub, scrubTerms: ["CUSTOM-MARK", "MARK-M"] }), { preview: "Hi [REDACTED] and [M] end", text: "Hi [REDACTED] and [M] end" });
  await assert.rejects(() => runChunks({ chunks: ["ok"], toolArgs: { note: "CUSTOM-MARK", "CUSTOM-MARK": 42 }, scrub: customScrub, scrubTerms: ["CUSTOM-MARK"] }), (e: { code?: string; retryable?: boolean; message?: string }) => e.code === "not_allowed" && !e.retryable && !(e.message ?? "").includes("CUSTOM-MARK"));
  await assert.rejects(() => runChunks({ apiKey: overlapKey, chunks: ["ok"], toolArgs: { wrap: { [overlapKey]: 1 } } }), (e: { code?: string; retryable?: boolean; message?: string }) => e.code === "not_allowed" && !e.retryable && !(e.message ?? "").includes(overlapKey));

  // 3. Real CLI web/serve.ts --public --allow-model default writes ZERO files to cwd/HOME/XDG/--games/--models.
  const workDir = await tempDir(t, "covel-pub-cli-nodisk-");
  const useStdinEof = process.platform === "win32";
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "../web/serve.ts"), "--public", "--allow-model", "default", "--port", "0", "--games", join(workDir, "games.db"), "--models", join(workDir, "models.json")],
    { cwd: workDir, env: { ...process.env, HOME: workDir, XDG_CONFIG_HOME: workDir, XDG_DATA_HOME: workDir, COVEL_BUILD_COMMIT: "abc1234deadbeef", COVEL_PUBLIC_REPO: "", ...(useStdinEof ? { COVEL_EXIT_ON_STDIN_EOF: "1" } : {}) }, stdio: ["pipe", "pipe", "pipe"] },
  );
  cleanup(t).add(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    child.kill("SIGKILL");
    await done;
  });
  const printedUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    let stdout = "", stderr = "";
    const timer = setTimeout(() => rejectUrl(new Error(`Public server did not print URL\n${stderr}`)), 15_000);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      const hit = stdout.match(/^(http:\/\/\S+)\r?\n/m);
      if (!hit) return;
      clearTimeout(timer);
      resolveUrl(hit[1]!);
    });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (err) => { clearTimeout(timer); rejectUrl(err); });
    child.once("exit", (code, signal) => { clearTimeout(timer); rejectUrl(new Error(`Public server exited early (code=${code}, signal=${signal}): ${stderr}`)); });
  });
  const cliBase = printedUrl.replace("://localhost:", "://127.0.0.1:");
  const cliStartRes = await fetch(`${cliBase}/start`);
  assert.equal(cliStartRes.status, 200);
  const cliStart = (await cliStartRes.json()) as Start;
  assert.ok(cliStart?.publicMode && !cliStart.canEditModels && cliStart.publicModels?.allowed.length === 10);
  assert.equal(cliStart.publicBuild?.repository, "https://github.com/ackness/covel");
  assert.equal(cliStart.publicBuild?.commit, "abc1234deadbeef");
  assert.equal((await fetch(`${cliBase}/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "mistport", language: "en" }) })).status, 200);
  const cliSet = await fetch(`${cliBase}/models`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "openai", url: "https://api.openai.com/v1", model: "gpt-4o-mini", apiKey: secret }) });
  assert.equal(cliSet.status, 200);
  const cliSetRev = ((await cliSet.json()) as { publicModels?: { rev?: string } }).publicModels?.rev;
  assert.ok(cliSetRev && cliSetRev !== cliStart.publicModels?.rev);
  const cliCookie = cookiePair(cliSet);
  assert.equal((await fetch(`${cliBase}/models`, { method: "POST", headers: { "content-type": "application/json", cookie: cliCookie }, body: JSON.stringify({ clear: true }) })).status, 200);
  // Stale expectedRev on both save and clear must be rejected with 409 conflict (and rev rotates across sessions too).
  const staleRes = await fetch(`${cliBase}/models`, { method: "POST", headers: { "content-type": "application/json", cookie: cliCookie }, body: JSON.stringify({ type: "openai", url: "https://api.openai.com/v1", model: "gpt-4o-mini", apiKey: secret, expectedRev: cliSetRev }) });
  assert.equal(staleRes.status, 409);
  const staleClear = await fetch(`${cliBase}/models`, { method: "POST", headers: { "content-type": "application/json", cookie: cliCookie }, body: JSON.stringify({ clear: true, expectedRev: cliSetRev }) });
  assert.equal(staleClear.status, 409);
  assert.equal(((await (await fetch(`${cliBase}/start`, { headers: { cookie: cliCookie } })).json()) as Start).hasModel, false);
  const exited = once(child, "exit");
  if (useStdinEof) child.stdin?.end(); else child.kill("SIGTERM");
  await exited;
  assert.deepEqual(await readdir(workDir), [], "public server must write zero files on disk");
});

test("public mode serves world-tailored demo replies (en/zh) and strictly validated publicBuild metadata (absent in private mode)", async (t) => {
  // Malformed build metadata falls back safely, including an empty COVEL_BUILD_COMMIT.
  const badMeta = await createPublicVisitors({ publicBuild: { repository: "javascript:alert(1)", commit: "<img>" } });
  t.after(() => badMeta.disposeAll());
  assert.deepEqual(badMeta.publicBuild, { repository: "https://github.com/ackness/covel" });

  const queryMeta = await createPublicVisitors({ publicBuild: { repository: "https://github.com/example/covel?x=1#frag", commit: "1234567" } });
  t.after(() => queryMeta.disposeAll());
  assert.deepEqual(queryMeta.publicBuild, { repository: "https://github.com/ackness/covel", commit: "1234567" });

  const prevBuild = process.env.COVEL_BUILD_COMMIT, prevRender = process.env.RENDER_GIT_COMMIT, prevGit = process.env.GIT_SHA;
  process.env.COVEL_BUILD_COMMIT = "";
  process.env.RENDER_GIT_COMMIT = "feedface1234";
  process.env.GIT_SHA = "deadbeef1234";
  try {
    const renderMeta = await createPublicVisitors({});
    t.after(() => renderMeta.disposeAll());
    assert.equal(renderMeta.publicBuild.commit, "feedface1234");
    process.env.RENDER_GIT_COMMIT = "";
    const fallbackMeta = await createPublicVisitors({});
    t.after(() => fallbackMeta.disposeAll());
    assert.equal(fallbackMeta.publicBuild.commit, "deadbeef1234");
  } finally {
    if (prevBuild === undefined) delete process.env.COVEL_BUILD_COMMIT; else process.env.COVEL_BUILD_COMMIT = prevBuild;
    if (prevRender === undefined) delete process.env.RENDER_GIT_COMMIT; else process.env.RENDER_GIT_COMMIT = prevRender;
    if (prevGit === undefined) delete process.env.GIT_SHA; else process.env.GIT_SHA = prevGit;
  }

  const goodCommit = "c1e2867d9abcdef1234567890abcdef123456789";
  const demoOnly = await setupPublic(t, { publicBuild: { commit: goodCommit } });
  const pubStart = (await (await demoOnly.req("/start")).json()) as Start;
  assert.deepEqual(pubStart.publicBuild, { repository: "https://github.com/ackness/covel", commit: goodCommit });

  const pub = await setupPublic(t, { allowedModels: ["default"], publicBuild: { commit: goodCommit } });

  // Private mode never exposes publicBuild.
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs);
  const sq = storageSqlite(":memory:");
  t.after(() => sq.close());
  const priv = await startWeb(t, { kernel: createKernel({ plugins: [sq, modelDemo(), ...plugins], texts }), hasModel: false, packs });
  const privStart = (await (await fetch(`${priv.base}/start`)).json()) as Start;
  assert.equal(privStart.publicMode, undefined);
  assert.equal(privStart.publicBuild, undefined);

  async function demo(server: typeof pub, options: Json) {
    const created = await server.post("/games", options);
    const cookie = cookiePair(created);
    const { id } = await created.json();
    const path = "/games/" + id;
    return {
      async act(text: string) {
        const call = { name: "main@1/respond", input: { text }, request: crypto.randomUUID() };
        const response = await server.post(path + "/call", call, { cookie });
        assert.equal((await response.json()).ok, true);
      },
      async save() { return (await server.req(path + "/save", { headers: { cookie } })).text(); },
    };
  }

  const demoGame = await demo(demoOnly, { world: "mistport", language: "en", plugins: ["official.narrator"] });
  await demoGame.act("firefighting");
  const demoSave = await demoGame.save();
  assert.match(demoSave, /Su Yao.*Custom model keys are disabled/is);
  assert.doesNotMatch(demoSave, /Settings → Models|A wolf steps out/);

  // Each built-in world has a distinct opening and describes the memory-only policy.
  const expected: Record<string, { en: RegExp; zh: RegExp }> = {
    mistport: { en: /Su Yao.*Settings → Models/is, zh: /苏窈.*设置 → 模型/s },
    "lantern-barrow": { en: /Ysolde.*Settings → Models/is, zh: /伊索德.*设置 → 模型/s },
    "last-train": { en: /Line 4.*Settings → Models/is, zh: /四号线.*设置 → 模型/s },
    "haruka-academy": { en: /Mio Kamishiro.*Settings → Models/is, zh: /神代澪.*设置 → 模型/s },
  };
  for (const [world, patterns] of Object.entries(expected)) {
    for (const lang of ["en", "zh"] as const) {
      const game = await demo(pub, { world, language: lang, plugins: ["official.narrator"] });
      await game.act("Hello");
      const save0 = await game.save();
      assert.match(save0, patterns[lang], `${world} (${lang}) opening`);
      assert.doesNotMatch(save0, /\(demo\) You are heard:|nothing uploaded|绝不上传/i, `${world} (${lang}) must keep honest copy`);
      await game.act("firefighting");
      const save1 = await game.save();
      assert.match(save1, lang === "en" ? /firefighting.*ephemeral memory/is : /firefighting.*内存中临时处理/s);
      assert.doesNotMatch(save1, /A wolf steps out/);
    }
  }

  // Ensemble dialogue must not quote previous actor instructions.
  const ensemble = await demo(pub, { world: "haruka-academy", language: "en", gameplay: "ensemble" });
  await ensemble.act("Walk into the clubroom");
  await ensemble.act("Ask about the festival");
  const ensSave = await ensemble.save();
  assert.doesNotMatch(ensSave, /hears your action.*Public preview mode/is);

  const customK = createKernel({ plugins: [storageMemory(), webDemo(packs, true), ...plugins], texts });
  const customG = await customK.create({
    id: "custom-mention",
    language: "en",
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "# Custom Skyport\n\nInspired slightly by Mistport: Quiet Fog." } },
  });
  await customG.call("main@1/respond", { text: "Look up" });
  const customProse = customG.steps().flatMap((s) => s.shows).map((s) => (s.block.type === "text" ? s.block.text : "")).join("\n");
  assert.doesNotMatch(customProse, /Su Yao/);
  assert.match(customProse, /waiting for a narrator/i);
});

async function demoStory(kernel: Kernel, setup: NewGame, ...actions: string[]) {
  const game = await kernel.create(setup);
  await game.resume();
  for (const text of actions) assert.ok((await game.call("main@1/respond", { text })).ok, setup.id);
  return game.steps().flatMap((step) => step.shows.flatMap(({ plugin, block }) =>
    plugin === setup.main && block.type === "text" ? [String(block.text)] : []));
}

test("Web demo uses localized follow-ups for duplicate titles and custom worlds", async () => {
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs, ":memory:");
  const school = packs.worlds.get("haruka-academy")!;
  packs.worlds.set("second-school", { ...school, id: "second-school" });
  packs.worlds.set("skyport", { ...school, id: "skyport", title: { en: "Custom Skyport" } });
  packs.worlds.set("last_train", { ...school, id: "last_train", title: { en: "A Different Train" } });
  const samples: Record<string, RegExp> = { en: /footsteps/i, zh: /\u811a\u6b65/, ja: /\u8db3\u97f3/, ru: /\u0448\u0430\u0433\u0438/ };
  const mist = packs.worlds.get("mistport")!.title.en!;
  const custom = {
    skyport: "# Custom Skyport",
    last_train: "# A Different Train",
    book: "The books on the counter include\n" + mist,
    heading: "# A Bookshop\n\n# " + mist + "\n\nA travel guide.",
    renamed: "# " + mist + "\n\nThis is a bookstore on a floating island.",
  };
  const main = "official.narrator";
  const cases: NewGame[] = Object.entries(custom).map(([id, world]) => ({
    id, main, plugins: [main], language: "en", settings: { [main]: { world } },
  }));
  for (const language of Object.keys(samples)) {
    const { start } = await loadWorld(school.folder, language, [], packs);
    assert.equal(start.language, language);
    cases.push({ id: "school-" + language, ...start });
  }
  for (const allow of [undefined, false, true]) {
    const kernel = createKernel({ plugins: [storageMemory(), webDemo(packs, allow), ...plugins], texts });
    for (const setup of cases) {
      const { id, language = "en" } = setup;
      const story = await demoStory(kernel, setup, "Search the dorm.");
      assert.equal(story.length, 2, id);
      assert.notEqual(story[1], story[0], id);
      assert.doesNotMatch(story[0]!, /Su Yao|Mistport|\u82cf\u7a88|\u8607\u7a88|\u0421\u0443 \u042f\u043e/);
      assert.doesNotMatch(story[1]!, /Search the dorm|\[player\]|\[event\]|You are heard/);
      assert.match(story[1]!, samples[language]!);
      assert.equal(story[1]!.includes("**"), allow !== undefined);
      await kernel.remove(id);
    }
  }
});

test("Web ensemble demo gives each speaker a distinct localized part across three turns", async () => {
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs, ":memory:");
  const school = packs.worlds.get("haruka-academy")!;
  for (const allow of [undefined, false, true]) {
    const kernel = createKernel({ plugins: [storageMemory(), webDemo(packs, allow), ...plugins], texts });
    for (const [language, opening] of Object.entries({ en: /club/i, zh: /\u6587\u5b66\u90e8/, ja: /\u6587\u82b8\u90e8/, ru: /\u043a\u043b\u0443\u0431/i })) {
      const { start } = await loadWorld(school.folder, language, [], packs);
      const setup = applyGameplaySelection(start, packs, { gameplay: "ensemble" });
      const story = await demoStory(kernel, { id: "cast-" + language, ...setup }, "Read the note.", "Find the author.");
      assert.equal(story.length, 3);
      assert.match(story[0]!, opening);
      const lines = story.flatMap((s) => s.split("\n\n").map((line) => line.replace(/^[^:]+: /, "")));
      assert.equal(lines.length, 6);
      assert.equal(new Set(lines).size, 6);
      assert.doesNotMatch(lines.join(" "), /\*\*|\[event\]|\[player\]|Read the note/);
    }
  }
});
