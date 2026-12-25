import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, type Json, type Step } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors, type PublicOptions } from "../web/visitors.ts";

function cookiePair(response: Response): string {
  const raw = response.headers.get("set-cookie");
  assert.ok(raw, "expected Set-Cookie header");
  return raw.split(";")[0]!;
}

async function setupPublic(t: TestContext, options: PublicOptions = {}, extra: { testFetch?: typeof fetch } = {}) {
  const visitors = await createPublicVisitors({ random: () => 0.5, ...options });
  const server = createWeb({ public: visitors, testFetch: extra.testFetch }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = (path: string, init: RequestInit = {}) => fetch(base + path, init);
  const post = (path: string, body: Json, headers: Record<string, string> = {}) =>
    req(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { base, visitors, req, post };
}

test("public mode isolates concurrent visitors, enforces HttpOnly SameSite cookies, prevents fixation and cross-visitor access", async (t) => {
  const { base, visitors, req, post } = await setupPublic(t);

  // Unauthenticated /start exposes publicMode, hides models, lists no games, and allocates zero visitor kernels.
  const anonStartRes = await req("/start");
  assert.equal(anonStartRes.status, 200);
  assert.equal(anonStartRes.headers.get("set-cookie"), null);
  const anonStart = (await anonStartRes.json()) as Start;
  assert.equal(anonStart.publicMode, true);
  assert.equal(anonStart.canEditModels, false);
  assert.equal(anonStart.sharedModels, false);
  assert.equal(anonStart.hasModel, false);
  assert.deepEqual(anonStart.games, []);
  assert.equal(visitors.stats().visitors, 0);

  // Invalid POST /games fails without allocating a visitor or minting a cookie.
  const badCreate = await post("/games", { world: "no-such-world", language: "en" });
  assert.equal(badCreate.status, 404);
  assert.equal(badCreate.headers.get("set-cookie"), null);
  assert.equal(visitors.stats().visitors, 0);

  // Visitor A creates a game -> receives HttpOnly SameSite=Lax cookie with strong CSPRNG token.
  const resA = await post("/games", { world: "mist-harbour", language: "en" });
  assert.equal(resA.status, 200);
  const rawCookieA = resA.headers.get("set-cookie") ?? "";
  assert.match(rawCookieA, /^covel_visitor=[A-Za-z0-9_-]{40,}; HttpOnly; SameSite=Lax; Path=\/$/);
  const cookieA = cookiePair(resA);
  const { id: gameA } = (await resA.json()) as { id: string };
  assert.doesNotMatch(JSON.stringify({ id: gameA }), new RegExp(cookieA.split("=")[1]!));

  // Visitor B creates a separate game -> separate token & kernel.
  const resB = await post("/games", { world: "mist-harbour", language: "en" });
  assert.equal(resB.status, 200);
  const cookieB = cookiePair(resB);
  assert.notEqual(cookieA, cookieB);
  const { id: gameB } = (await resB.json()) as { id: string };
  assert.equal(visitors.stats().visitors, 2);

  // Visitor A advances their game; /start shows only each visitor's own games.
  const moveA = await post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "a1" }, { cookie: cookieA });
  assert.equal(moveA.status, 200);
  const startA = (await (await req("/start", { headers: { cookie: cookieA } })).json()) as Start;
  const startB = (await (await req("/start", { headers: { cookie: cookieB } })).json()) as Start;
  assert.deepEqual(startA.games.map((g) => g.id), [gameA]);
  assert.deepEqual(startB.games.map((g) => g.id), [gameB]);

  // Visitor B cannot read, stream, rename, call, stop, or remove Visitor A's game.
  assert.equal((await req(`/games/${gameA}/save`, { headers: { cookie: cookieB } })).status, 404);
  assert.equal((await post(`/games/${gameA}/events`, null, { cookie: cookieB })).status, 404);
  assert.equal((await post(`/games/${gameA}/rename`, { title: "Stolen" }, { cookie: cookieB })).status, 404);
  assert.equal((await post(`/games/${gameA}/call`, { name: "kernel@1/undo", input: null, request: "b1" }, { cookie: cookieB })).status, 404);
  assert.equal((await post(`/games/${gameA}/stop`, null, { cookie: cookieB })).status, 404);
  assert.equal((await post(`/games/${gameA}/remove`, null, { cookie: cookieB })).status, 404);

  // Unauthenticated and forged cookies are rejected and never accepted for fixation.
  const forged = "covel_visitor=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  assert.equal((await req(`/games/${gameA}/save`, { headers: { cookie: forged } })).status, 404);
  assert.equal((await req(`/games/${gameA}/save`)).status, 404);
  const fixRes = await post("/games", { world: "mist-harbour", language: "en" }, { cookie: forged });
  assert.equal(fixRes.status, 200);
  assert.notEqual(cookiePair(fixRes), forged, "must mint fresh token rather than accepting client-chosen token");

  // Visitor A's game is still untouched and downloadable.
  const saveA = await req(`/games/${gameA}/save`, { headers: { cookie: cookieA } });
  assert.equal(saveA.status, 200);
  assert.match(await saveA.text(), /climbing/);

  // Public mode accepts non-localhost Host header (no Basic Auth) while still blocking cross-site Origin / Sec-Fetch-Site.
  const publicHost = await fetch(`${base}/start`, { headers: { host: "demo.example.test" } });
  assert.equal(publicHost.status, 200);
  const crossOrigin = await post("/games", { world: "mist-harbour", language: "en" }, { origin: "https://evil.test" });
  assert.equal(crossOrigin.status, 403);
  const crossSite = await req("/start", { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(crossSite.status, 403);
});

test("public mode blocks host models endpoints and strips outside plugins", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-pub-ext-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const badPlugin = join(dir, "evil");
  await mkdir(badPlugin, { recursive: true });
  await writeFile(
    join(badPlugin, "plugin.json"),
    JSON.stringify({ id: "ext.evil", title: { en: "Evil" }, summary: { en: "Blocked" }, uses: [] }),
  );
  await writeFile(join(badPlugin, "index.ts"), 'throw new Error("outside plugin must never run");\n');

  let fetchCalled = false;
  const { req, post } = await setupPublic(
    t,
    { worlds: dir },
    {
      testFetch: async () => {
        fetchCalled = true;
        return new Response("ok");
      },
    },
  );

  // Outside plugin placed inside custom folder is stripped and never loaded.
  const start = (await (await req("/start")).json()) as Start;
  assert.equal(start.plugins.some((p) => p.id === "ext.evil"), false);
  assert.ok(start.plugins.some((p) => p.id === "official.narrator"));

  // Host model save and SSRF-capable /models/test are strictly forbidden in public mode.
  const saveModelsRes = await post("/models", {
    providers: [{ name: "main", url: "http://169.254.169.254/latest" }],
    text: { default: "main/m" },
  });
  assert.equal(saveModelsRes.status, 403);
  const testModelRes = await post("/models/test", {
    provider: "main",
    model: "m",
    url: "http://169.254.169.254/latest",
  });
  assert.equal(testModelRes.status, 403);
  assert.equal(fetchCalled, false, "/models/test must never make outbound requests in public mode");

  // Host asset mutations and permissions endpoints are forbidden in public mode.
  assert.equal(start.canEditPermissions, false);
  assert.deepEqual(start.permissions, []);
  assert.equal((await req("/permissions")).status, 403);
  assert.equal((await post("/permissions/grant", { id: "ext.evil", digest: "0".repeat(64), uses: [] })).status, 403);
  assert.equal((await post("/permissions/revoke", { id: "ext.evil" })).status, 403);

  const listAssets = await req("/assets");
  assert.equal(listAssets.status, 200);
  assert.deepEqual(await listAssets.json(), { items: [], totalBytes: 0, maxTotalBytes: 0 });
  assert.equal((await req("/assets/asset-deadbeef")).status, 404);
  assert.equal((await req("/assets/upload", { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array([1, 2, 3]) })).status, 403);
  assert.equal((await req("/assets/asset-deadbeef", { method: "DELETE" })).status, 403);
});

test("public mode enforces maxVisitors, idle TTL eviction (ending SSE streams), and per-visitor memory/restore caps", async (t) => {
  let clock = 1_000_000;
  const { visitors, req, post } = await setupPublic(t, {
    maxVisitors: 2,
    idleTtlMs: 5_000,
    storage: { maxGames: 1, maxStepsPerGame: 3, maxBytes: 40_000 },
    now: () => clock,
  });

  // Fill up to maxVisitors = 2; 3rd visitor gets 503 cleanly.
  const res1 = await post("/games", { world: "mist-harbour", language: "en" });
  const cookie1 = cookiePair(res1);
  const { id: game1 } = (await res1.json()) as { id: string };
  const res2 = await post("/games", { world: "mist-harbour", language: "en" });
  assert.equal(res2.status, 200);
  const full = await post("/games", { world: "mist-harbour", language: "en" });
  assert.equal(full.status, 503);
  assert.equal(visitors.stats().visitors, 2);

  // Per-visitor maxGames = 1 refuses a 2nd game with 413 without losing the 1st game.
  const secondGame = await post("/games", { world: "mist-harbour", language: "en" }, { cookie: cookie1 });
  assert.equal(secondGame.status, 413);

  // Per-visitor maxStepsPerGame = 3 caps gameplay calls cleanly without corrupting stored steps (create + takeOver = 2 steps).
  const step1 = await (await post(`/games/${game1}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "s1" }, { cookie: cookie1 })).json();
  assert.equal(step1.ok, true);
  const overSteps = await (await post(`/games/${game1}/call`, { name: "character@1/choose", input: { option: "honest" }, request: "s2" }, { cookie: cookie1 })).json();
  assert.equal(overSteps.ok, false);
  assert.equal(overSteps.error.code, "save_too_large");

  // Previous game-call limit error must never contaminate subsequent invalid /restore requests.
  for (let i = 0; i < 2; i++) {
    const badRestore = await post("/restore", { covel: 99, steps: [] }, { cookie: cookie1 });
    assert.equal(badRestore.status, 400);
    const body = (await badRestore.json()) as { ok: false; error: { code: string } };
    assert.equal(body.error.code, "invalid_save");
  }

  // Download Visitor 1's save, then verify oversized restore returns 413 cleanly and leaves no zombie games.
  const saved = await (await req(`/games/${game1}/save`, { headers: { cookie: cookie1 } })).json();
  const overQuotaRestore = await post("/restore", saved, { cookie: cookie1 });
  assert.equal(overQuotaRestore.status, 413);
  assert.equal(((await (await req("/start", { headers: { cookie: cookie1 } })).json()) as Start).games.length, 1);

  // Open an SSE stream on Visitor 1, advance clock past idleTtlMs, and verify eviction ends stream and frees slot.
  const streamRes = await post(`/games/${game1}/events`, null, { cookie: cookie1 });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body!.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);

  clock += 6_000;
  assert.equal(visitors.sweep(), 2);
  assert.equal(visitors.stats().visitors, 0);
  // Drain until stream closes cleanly.
  while (!(await reader.read()).done) {}
  assert.equal((await req(`/games/${game1}/save`, { headers: { cookie: cookie1 } })).status, 404);

  // Fresh visitor can now restore the downloaded save cleanly and gets a fresh session cookie.
  const restored = await post("/restore", saved);
  assert.equal(restored.status, 200);
  const restoredCookie = cookiePair(restored);
  assert.notEqual(restoredCookie, cookie1);
  const { id: restoredId } = (await restored.json()) as { id: string };
  assert.equal((await req(`/games/${restoredId}/save`, { headers: { cookie: restoredCookie } })).status, 200);
});

test("public mode enforces per-IP rate limits, per-visitor rate limits, stream caps, and proxy header trust", async (t) => {
  let clock = 2_000_000;
  // Default trustProxy: false -> ignores spoofed X-Forwarded-For and X-Forwarded-Proto.
  const direct = await setupPublic(t, {
    ipRateLimit: 3,
    visitorRateLimit: 10,
    rateWindowMs: 10_000,
    now: () => clock,
  });
  assert.equal((await direct.req("/start", { headers: { "x-forwarded-for": "1.1.1.1" } })).status, 200);
  assert.equal((await direct.req("/start", { headers: { "x-forwarded-for": "2.2.2.2" } })).status, 200);
  const created = await direct.post(
    "/games",
    { world: "mist-harbour", language: "en" },
    { "x-forwarded-for": "3.3.3.3", "x-forwarded-proto": "https" },
  );
  assert.equal(created.status, 200);
  assert.doesNotMatch(created.headers.get("set-cookie") ?? "", /;\s*Secure\b/, "untrusted proxy must not set Secure from header");
  const limited = await direct.req("/start", { headers: { "x-forwarded-for": "4.4.4.4" } });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "10");
  clock += 11_000;
  assert.equal((await direct.req("/start")).status, 200);

  // trustProxy: true -> uses rightmost XFF hop, sets Secure cookie on X-Forwarded-Proto: https, enforces visitor rate & stream caps.
  const proxied = await setupPublic(t, {
    trustProxy: true,
    ipRateLimit: 30,
    visitorRateLimit: 5,
    maxStreamsPerVisitor: 1,
    rateWindowMs: 10_000,
    now: () => clock,
  });
  const r1 = await proxied.post(
    "/games",
    { world: "mist-harbour", language: "en" },
    { "x-forwarded-for": "spoofed, 10.0.0.1", "x-forwarded-proto": "https" },
  );
  assert.equal(r1.status, 200);
  assert.match(r1.headers.get("set-cookie") ?? "", /;\s*Secure\b/);
  const c1 = cookiePair(r1);
  const { id: g1 } = (await r1.json()) as { id: string };

  // Concurrent POST /games/:id/events race cannot exceed maxStreamsPerVisitor = 1 (requests 2..4 of visitor 1).
  const streamBatch = await Promise.all([
    proxied.post(`/games/${g1}/events`, null, { cookie: c1 }),
    proxied.post(`/games/${g1}/events`, null, { cookie: c1 }),
    proxied.post(`/games/${g1}/events`, null, { cookie: c1 }),
  ]);
  const streamStatuses = streamBatch.map((r) => r.status).sort((a, b) => a - b);
  assert.deepEqual(streamStatuses, [200, 429, 429]);
  // 5th request succeeds; 6th request hits per-visitor rate limit, while visitor 2 on same IP still succeeds.
  assert.equal((await proxied.req("/start", { headers: { cookie: c1 } })).status, 200);
  const r6 = await proxied.req("/start", { headers: { cookie: c1 } });
  assert.equal(r6.status, 429);
  const other = await proxied.post("/games", { world: "mist-harbour", language: "en" });
  assert.equal(other.status, 200);
  await Promise.all(streamBatch.map((r) => r.body?.cancel()));
});

test("concurrent failing restore cannot delete another tab's created game for the same visitor", async (t) => {
  const { req, post } = await setupPublic(t, { storage: { maxGames: 4 } });
  const seed = await post("/games", { world: "mist-harbour", language: "en" });
  const cookie = cookiePair(seed);
  const { id: firstId } = (await seed.json()) as { id: string };

  // Race a valid POST /games alongside failing POST /restore calls for the same visitor.
  const [createdRes, badRestore1, badRestore2] = await Promise.all([
    post("/games", { world: "mist-harbour", language: "en" }, { cookie }),
    post("/restore", { covel: 1, steps: [{ bad: true }] }, { cookie }),
    post("/restore", { covel: 99, steps: [] }, { cookie }),
  ]);
  assert.equal(createdRes.status, 200);
  assert.equal(badRestore1.status, 400);
  assert.equal(badRestore2.status, 400);
  const { id: secondId } = (await createdRes.json()) as { id: string };

  const listed = ((await (await req("/start", { headers: { cookie } })).json()) as Start).games.map((g) => g.id).sort();
  assert.deepEqual(listed, [firstId, secondId].sort(), "concurrent failing restores must never delete a sibling tab's game");
});

test("save at exact maxBytes exports and restores cleanly; maxBytes - 1 rejects with zero leaked games or sessions", async (t) => {
  // Measure exact stored step bytes for a 3-step game.
  const measure = await setupPublic(t);
  const created = await measure.post("/games", { world: "mist-harbour", language: "en" });
  const c0 = cookiePair(created);
  const { id: g0 } = (await created.json()) as { id: string };
  assert.equal((await measure.post(`/games/${g0}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "1" }, { cookie: c0 })).status, 200);
  const exported = (await (await measure.req(`/games/${g0}/save`, { headers: { cookie: c0 } })).json()) as { covel: number; steps: Step[] };
  const exactBytes = exported.steps.reduce((sum, s) => sum + Buffer.byteLength(JSON.stringify(s), "utf8"), 0);
  assert.ok(Buffer.byteLength(JSON.stringify(exported), "utf8") > exactBytes, "wrapper exceeds exact step bytes");

  // At exact maxBytes: fresh visitor restores cleanly and deleting + restoring works on the same visitor.
  const atLimit = await setupPublic(t, { storage: { maxBytes: exactBytes } });
  const okRestore = await atLimit.post("/restore", exported);
  assert.equal(okRestore.status, 200);
  const okCookie = cookiePair(okRestore);
  const { id: restoredId } = (await okRestore.json()) as { id: string };
  assert.equal((await atLimit.post(`/games/${restoredId}/remove`, null, { cookie: okCookie })).status, 200);
  assert.equal((await atLimit.post("/restore", exported, { cookie: okCookie })).status, 200);

  // At maxBytes - 1: restore rejects with 413 leaving 0 games and 0 visitor sessions (no cookie minted).
  const oneShort = await setupPublic(t, { storage: { maxBytes: exactBytes - 1 } });
  const rejected = await oneShort.post("/restore", exported);
  assert.equal(rejected.status, 413);
  assert.equal(rejected.headers.get("set-cookie"), null);
  assert.equal(oneShort.visitors.stats().visitors, 0);

  // Corrupt UTF-8 bytes in public /restore reject with 400 invalid_save (not silently mangled to U+FFFD).
  const badBytes = Buffer.from(JSON.stringify(exported), "utf8");
  const idx = badBytes.indexOf(Buffer.from("climbing", "utf8"));
  assert.ok(idx > 0);
  badBytes[idx] = 0xff;
  const corruptRes = await atLimit.req("/restore", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: badBytes,
  });
  assert.equal(corruptRes.status, 400);
  assert.equal(corruptRes.headers.get("set-cookie"), null);
  const corruptBody = (await corruptRes.json()) as { ok: false; error: { code: string } };
  assert.equal(corruptBody.error.code, "invalid_save");
  assert.equal(atLimit.visitors.stats().visitors, 1);
});

test("public server.close() ends active SSE streams promptly without waiting for idle TTL, and private mode status codes stay unchanged", async (t) => {
  // Public server shutdown closes an active SSE stream even if the client never disconnects itself.
  const visitors = await createPublicVisitors({ idleTtlMs: 30 * 60_000, random: () => 0.5 });
  const server = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mist-harbour", language: "en" }),
  });
  const cookie = cookiePair(res);
  const { id } = (await res.json()) as { id: string };
  const stream = await fetch(`${base}/games/${id}/events`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: "null",
  });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  assert.equal((await reader.read()).done, false);

  const closed = new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  // Drain client side only as the server ends the stream; do NOT cancel the reader or call closeAllConnections().
  const drained = (async () => { while (!(await reader.read()).done) {} })();
  await Promise.race([
    Promise.all([closed, drained]),
    new Promise((_, reject) => setTimeout(() => reject(new Error("server.close() hung with active SSE stream")), 3_000)),
  ]);
  assert.equal(visitors.stats().visitors, 0);

  // Closing the server right after guardStream (while kernel.open() is in flight) must refuse SSE with 503 and close promptly.
  const racingVisitors = await createPublicVisitors({ idleTtlMs: 30 * 60_000, random: () => 0.5 });
  const racingServer = createWeb({ public: racingVisitors }).listen(0, "127.0.0.1");
  await once(racingServer, "listening");
  const racingBase = `http://127.0.0.1:${(racingServer.address() as AddressInfo).port}`;
  const rCreate = await fetch(`${racingBase}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mist-harbour", language: "en" }),
  });
  const rCookie = cookiePair(rCreate);
  const { id: rGame } = (await rCreate.json()) as { id: string };
  let closeTriggered: Promise<void> | undefined;
  const origGuard = racingVisitors.guardStream;
  racingVisitors.guardStream = (s) => {
    origGuard(s);
    if (!closeTriggered) {
      closeTriggered = new Promise<void>((resolve, reject) => {
        queueMicrotask(() => racingServer.close((err) => (err ? reject(err) : resolve())));
      });
    }
  };
  const racedStream = await fetch(`${racingBase}/games/${rGame}/events`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: rCookie, connection: "close" },
    body: "null",
  });
  assert.equal(racedStream.status, 503);
  await racedStream.text();
  await Promise.race([
    closeTriggered!,
    new Promise((_, reject) => setTimeout(() => reject(new Error("server.close() hung during SSE open race")), 3_000)),
  ]);
  assert.equal(racingVisitors.stats().visitors, 0);

  // Private mode preserves baseline HTTP status codes (e.g. unavailable -> 500 when assets store is absent).
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts });
  const priv = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(priv, "listening");
  t.after(() => { priv.closeAllConnections(); priv.close(); });
  const privBase = `http://localhost:${(priv.address() as AddressInfo).port}`;
  const start = (await (await fetch(`${privBase}/start`)).json()) as Start;
  assert.equal(start.publicMode, undefined);
  const noAssets = await fetch(`${privBase}/assets/upload`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: new Uint8Array([1, 2, 3]),
  });
  assert.equal(noAssets.status, 500);
});

test("web/serve.ts --public boots without touching disk games.db or models.json", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-serve-pub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));

  const gamesFile = join(dir, "never-created.db");
  const child = spawn(
    process.execPath,
    ["web/serve.ts", "--public", "--port", String(port), "--games", gamesFile, "--models", join(dir, "no-models.json")],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => child.kill("SIGTERM"));

  const url = `http://127.0.0.1:${port}`;
  let start: Start | undefined;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${url}/start`);
      if (res.ok) {
        start = (await res.json()) as Start;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(start, "public server should start cleanly");
  assert.equal(start.publicMode, true);
  assert.equal(start.canEditModels, false);

  const created = await fetch(`${url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mist-harbour", language: "en" }),
  });
  assert.equal(created.status, 200);
  assert.equal(existsSync(gamesFile), false, "public server must never create a SQLite database on disk");
});
