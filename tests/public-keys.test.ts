import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Json } from "#kernel";
import { model } from "#contracts/model";
import { models } from "../plugins/models/index.ts";
import type { Start } from "../web/messages.ts";
import { createSafeModelFetch, isBlockedIp, matchAllowedModel, parseAllowedModels, scrubVisitorKey, visitorModelSaveSchema } from "../web/public-models.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";

function cookiePair(response: Response): string {
  const raw = response.headers.get("set-cookie");
  assert.ok(raw, "expected Set-Cookie header");
  return raw.split(";")[0]!;
}

/** Local mock OpenAI-compatible HTTP server supporting streaming SSE, non-streaming generateText, 401 key echo, redirects, oversized responses, and hung requests. */
async function startMockProvider(t: TestContext) {
  const received: { url: string; auth?: string; model?: string; acceptEncoding?: string }[] = [];
  let hangStarted: (() => void) | undefined;
  let hangClosed: (() => void) | undefined;
  const hangStartedPromise = new Promise<void>((r) => { hangStarted = r; });
  const hangClosedPromise = new Promise<void>((r) => { hangClosed = r; });
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const parsed = bodyText ? (JSON.parse(bodyText) as { model?: string; stream?: boolean }) : {};
    const auth = req.headers.authorization;
    received.push({ url: req.url ?? "", auth, model: parsed.model, acceptEncoding: req.headers["accept-encoding"] });

    if (req.url?.startsWith("/redirect-300")) {
      res.writeHead(300, { location: "http://169.254.169.254/latest/meta-data" }).end();
      return;
    }
    if (req.url?.startsWith("/redirect-305")) {
      res.writeHead(305, { location: "http://169.254.169.254/latest/meta-data" }).end();
      return;
    }
    if (req.url?.startsWith("/redirect")) {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }).end();
      return;
    }
    if (req.url?.startsWith("/null-205")) {
      res.writeHead(205).end();
      return;
    }
    if (req.url?.startsWith("/huge-declared")) {
      res.writeHead(200, { "content-type": "application/json", "content-length": String(20 * 1024 * 1024) });
      res.write("x");
      return;
    }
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
    if (parsed.model === "hang-model") {
      hangStarted?.();
      res.on("close", () => { hangClosed?.(); });
      return;
    }
    if (parsed.model === "echo-401") {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `Bad key: ${auth ?? "none"}` } }));
      return;
    }
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const reply = `Harbor reply from ${parsed.model ?? "mock"}.`;
      res.write(`data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        id: "cmpl-ok",
        object: "chat.completion",
        created: 1,
        model: parsed.model ?? "mock",
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }),
    );
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const port = (srv.address() as AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/v1`,
    redirectUrl: `http://127.0.0.1:${port}/redirect`,
    received,
    hangStartedPromise,
    hangClosedPromise,
  };
}

test("E3 SSRF defense: allowlist parsing, private IPv4/IPv6 blocking, DNS rebinding, redirects, and CLI HTTPS enforcement", async (t) => {
  // Exhaustive private/reserved IPv4 & IPv6 rejection.
  for (const bad of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.255.0.1",
    "169.254.169.254", "172.16.0.1", "172.31.255.254", "192.168.1.1", "192.0.0.1", "192.0.2.1", "192.88.99.1",
    "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:0:127.0.0.1", "::ffff:0:10.0.0.1", "::127.0.0.1",
    "64:ff9b::10.0.0.1", "64:ff9b:1::1", "2002:7f00:1::1", "2001::1", "2001:db8::1", "100::1",
  ]) {
    assert.equal(isBlockedIp(bad), true, `expected ${bad} to be blocked`);
  }
  for (const good of ["93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946", "2001:4860:4860::8888", "::ffff:93.184.216.34"]) {
    assert.equal(isBlockedIp(good), false, `expected ${good} to be allowed`);
  }

  // Operator allowlist expands "default" and rejects http://, credentials, query, raw path traversal, and private/loopback hosts.
  const defaults = parseAllowedModels(["default"]);
  assert.deepEqual(defaults.map((e) => e.type), ["openai", "anthropic", "google"]);
  for (const bad of [
    "http://api.openai.com/v1",
    "https://user:pass@api.openai.com/v1",
    "https://api.openai.com/v1?x=1",
    "https://api.openai.com/v1/..",
    "https://api.openai.com/v1/.",
    "https://api.openai.com/v1\\foo",
    "https://127.0.0.1/v1",
    "https://localhost/v1",
    "https://localhost./v1",
    "https://api.localhost/v1",
    "https://api.localhost./v1",
    "https://169.254.169.254/latest",
    "https://10.0.0.1/v1",
    "https://[::1]/v1",
    "https://[::ffff:127.0.0.1]/v1",
  ]) {
    assert.throws(() => parseAllowedModels([bad]), `expected allowlist to reject ${bad}`);
  }

  // Strict path-prefix and traversal rejection (no /v1beta prefix confusion, no raw .., no %2e/%2f, no unsafe model names or non-ASCII keys).
  const allowed = parseAllowedModels(["https://proxy.example.test/v1"]);
  assert.equal(matchAllowedModel("https://proxy.example.test/v1/chat/completions", allowed).entry.origin, "https://proxy.example.test");
  for (const bad of [
    "https://proxy.example.test/v1beta/chat",
    "https://proxy.example.test/v1/../admin",
    "https://proxy.example.test/v1/../v1/chat",
    "https://proxy.example.test/v1/%2e%2e/admin",
    "https://proxy.example.test/v1/foo%2fbar",
    "https://evil.example.test/v1/chat",
    "http://proxy.example.test/v1/chat",
  ]) {
    assert.throws(() => matchAllowedModel(bad, allowed), (e: { code?: string }) => e.code === "not_allowed");
  }
  assert.throws(() => visitorModelSaveSchema.parse({ model: "../../admin", apiKey: "sk-123" }));
  assert.throws(() => visitorModelSaveSchema.parse({ model: "gpt-4?x=1", apiKey: "sk-123" }));
  assert.throws(() => visitorModelSaveSchema.parse({ model: "gpt-4o-mini", apiKey: "sk-abc\r\nX-Evil: 1" }));
  assert.throws(() => visitorModelSaveSchema.parse({ model: "gpt-4o-mini", apiKey: "sk-abc\n" }));
  assert.throws(() => visitorModelSaveSchema.parse({ model: "gpt-4o-mini", apiKey: "tok-\u4e2d\u6587" }));

  // scrubVisitorKey scrubs both raw and URL-encoded forms of keys containing +, /, =.
  const specialKey = "tok+alpha/key==987654";
  const encodedMsg = `Upstream rejected ?key=${encodeURIComponent(specialKey)} and raw ${specialKey}`;
  const scrubbed = scrubVisitorKey(encodedMsg, specialKey);
  assert.equal(scrubbed.includes(specialKey), false);
  assert.equal(scrubbed.includes(encodeURIComponent(specialKey)), false);
  assert.equal(scrubbed.includes("tok%2B"), false);

  // Stalled DNS respects AbortSignal promptly.
  const stalledDnsFetch = createSafeModelFetch(allowed, {
    dnsLookup: () => new Promise(() => {}),
  });
  await assert.rejects(() => stalledDnsFetch("https://proxy.example.test/v1/chat/completions", { signal: AbortSignal.timeout(50) }));

  // DNS resolution returning any private/loopback/metadata IP (even alongside a public IP!) is blocked with 0 requests.
  let transportCalls = 0;
  const rebindingFetch = createSafeModelFetch(allowed, {
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }],
    transport: async () => { transportCalls += 1; return new Response("nope"); },
  });
  await assert.rejects(() => rebindingFetch("https://proxy.example.test/v1/chat/completions"), (e: { code?: string }) => e.code === "not_allowed");
  assert.equal(transportCalls, 0);

  // Even when allowLoopback: true for one loopback port, non-loopback allowlisted hostnames resolving to 127.0.0.1 are STILL blocked!
  const mixed = parseAllowedModels(["http://127.0.0.1:41001/v1", "https://proxy.example.test/v1"], true);
  const loopRebindFetch = createSafeModelFetch(mixed, {
    dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
    transport: async () => { transportCalls += 1; return new Response("nope"); },
  });
  await assert.rejects(() => loopRebindFetch("https://proxy.example.test/v1/chat/completions"), (e: { code?: string }) => e.code === "not_allowed");
  assert.equal(transportCalls, 0);

  // Real local HTTP server: redirects (300, 302, 305) refused; 205 null-body allowed; accept-encoding: identity sent; oversized responses aborted.
  const mock = await startMockProvider(t);
  const localAllowed = parseAllowedModels([mock.origin], true);
  const safeFetch = createSafeModelFetch(localAllowed);
  for (const path of ["/redirect", "/redirect-300", "/redirect-305"]) {
    await assert.rejects(() => safeFetch(`${mock.origin}${path}`, { method: "POST", body: "{}" }), (e: { code?: string }) => e.code === "not_allowed");
  }
  const null205 = await safeFetch(`${mock.origin}/null-205`);
  assert.equal(null205.status, 205);
  assert.equal(null205.body, null);
  assert.equal(mock.received.at(-1)?.acceptEncoding, "identity");

  await assert.rejects(() => safeFetch(`${mock.origin}/huge-declared`), (e: { code?: string }) => e.code === "save_too_large");
  const streamRes = await safeFetch(`${mock.origin}/huge-stream`);
  await assert.rejects(() => streamRes.arrayBuffer(), (e: { code?: string }) => e.code === "save_too_large");

  // Production CLI web/serve.ts --public --allow-model http://127.0.0.1:9999 refuses non-HTTPS/loopback at startup!
  const cliBad = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../web/serve.ts"), "--public", "--allow-model", "http://127.0.0.1:9999"],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.equal(cliBad.error, undefined);
  assert.equal(cliBad.signal, null);
  assert.ok(cliBad.status !== null && cliBad.status !== 0, `expected non-zero exit code, got ${cliBad.status}`);
  assert.match(cliBad.stderr, /must use https:\/\//i);
});

test("E3 public visitor session keys: per-visitor isolation, host env isolation, key scrubbing, clear, and eviction", async (t) => {
  const mock = await startMockProvider(t);
  const mock2 = await startMockProvider(t);
  let clock = 5_000_000;
  const prevOpenAiEnv = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "host-env-token-NEVER-LEAK-999999";
  t.after(() => {
    if (prevOpenAiEnv === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAiEnv;
  });

  const visitors = await createPublicVisitors({
    allowedModels: [mock.url, mock2.url],
    allowLoopback: true,
    idleTtlMs: 10_000,
    now: () => clock,
    random: () => 0.5,
  });
  const server = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = (path: string, init: RequestInit = {}) => fetch(base + path, init);
  const post = (path: string, body: Json, headers: Record<string, string> = {}) =>
    req(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  // Unauthenticated /start advertises ONLY the operator allowlist, hasModel: false, and allocates 0 sessions.
  const anonStart = (await (await req("/start")).json()) as Start;
  assert.equal(anonStart.publicMode, true);
  assert.equal(anonStart.canEditModels, false);
  assert.equal(anonStart.hasModel, false);
  assert.deepEqual(anonStart.publicModels?.allowed.map((a) => a.url), [mock.url, mock2.url]);
  assert.equal(anonStart.publicModels?.active, undefined);
  assert.equal(visitors.stats().visitors, 0);

  // Malformed /models & /models/test payloads return HTTP 400 invalid_input (never 500) and allocate 0 sessions.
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
      assert.equal(r.status, 400, `expected 400 for ${ep} ${JSON.stringify(badBody)}`);
      const j = (await r.json()) as { ok: false; error: { code: string } };
      assert.equal(j.error.code, "invalid_input");
    }
  }
  assert.equal(logged.length, 0, "malformed payloads must not log internal ZodError");
  assert.equal(visitors.stats().visitors, 0);

  // Disallowed URLs (metadata, non-allowlisted loopback port, evil host) are rejected 403 with 0 requests and 0 sessions!
  for (const badUrl of ["http://169.254.169.254/latest", "http://127.0.0.1:1/v1", "https://evil.example/v1", `${mock.url}/../secret`]) {
    assert.equal((await post("/models", { type: "openai-compatible", url: badUrl, model: "m", apiKey: "sk-x" })).status, 403);
    assert.equal((await post("/models/test", { type: "openai-compatible", url: badUrl, model: "m", apiKey: "sk-x" })).status, 403);
  }
  assert.equal(visitors.stats().visitors, 0);
  assert.equal(mock.received.length, 0);

  // Clear without a session allocates 0 sessions.
  const noopClear = await post("/models", { clear: true });
  assert.equal(noopClear.status, 200);
  assert.equal(visitors.stats().visitors, 0);

  // Visitor A tests key -> ok; tests 401 echo -> key is scrubbed completely!
  const secretA = "tok-alpha-SuperSecret-9876543210";
  const testOk = await (await post("/models/test", { type: "openai-compatible", url: mock.url, model: "demo-gpt", apiKey: secretA })).json();
  assert.deepEqual(testOk, { ok: true });
  assert.equal(mock.received.at(-1)?.auth, `Bearer ${secretA}`);

  const test401 = (await (await post("/models/test", { type: "openai-compatible", url: mock.url, model: "echo-401", apiKey: secretA })).json()) as { ok: false; error: string };
  assert.equal(test401.ok, false);
  assert.match(test401.error, /HTTP 401/);
  assert.equal(test401.error.includes(secretA), false, "full key must be scrubbed");
  assert.equal(test401.error.includes(secretA.slice(0, 6)), false, "key prefix must be absent");
  assert.equal(test401.error.includes(secretA.slice(-4)), false, "4-char key suffix must be absent");
  assert.equal(visitors.stats().visitors, 0, "/models/test must not allocate a visitor session");

  // Disconnecting client on POST /models/test aborts the upstream socket promptly instead of hanging 20s.
  const disconnectAbort = new AbortController();
  const abortReq = fetch(`${base}/models/test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "openai-compatible", url: mock.url, model: "hang-model", apiKey: "tok-hang-123" }),
    signal: disconnectAbort.signal,
  }).catch(() => undefined);
  await mock.hangStartedPromise;
  disconnectAbort.abort();
  await abortReq;
  await Promise.race([
    mock.hangClosedPromise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Upstream socket did not close after client disconnect")), 3000)),
  ]);
  assert.equal(visitors.stats().visitors, 0);

  // Visitor A sets session key via POST /models -> key never echoed in POST or /start!
  const setRes = await post("/models", { type: "openai-compatible", url: mock.url, model: "visitor-a-model", apiKey: secretA });
  assert.equal(setRes.status, 200);
  const cookieA = cookiePair(setRes);
  const setText = await setRes.text();
  assert.equal(setText.includes(secretA), false, "POST /models response must never echo apiKey");
  const setJson = JSON.parse(setText) as { ok: true; hasModel: boolean; publicModels: Start["publicModels"] };
  assert.equal(setJson.hasModel, true);
  assert.equal(setJson.publicModels?.active?.hasKey, true);
  assert.equal(setJson.publicModels?.active?.model, "visitor-a-model");

  const startAText = await (await req("/start", { headers: { cookie: cookieA } })).text();
  assert.equal(startAText.includes(secretA), false, "GET /start must never echo apiKey");
  assert.equal((JSON.parse(startAText) as Start).hasModel, true);

  // Visitor A switches model name on SAME endpoint without re-entering key -> succeeds; switching to mock2 without new key -> refused 400!
  assert.equal((await post("/models", { type: "openai-compatible", url: mock.url, model: "visitor-a-v2" }, { cookie: cookieA })).status, 200);
  assert.equal((await post("/models", { type: "openai-compatible", url: mock2.url, model: "other" }, { cookie: cookieA })).status, 400);

  // Visitor A starts a game and sends a turn -> calls mock provider with Visitor A's key (NEVER host env key)!
  const gameARes = await post("/games", { world: "mistport", language: "en" }, { cookie: cookieA });
  assert.equal(gameARes.status, 200);
  const { id: gameA } = (await gameARes.json()) as { id: string };
  assert.equal((await post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "a0" }, { cookie: cookieA })).status, 200);
  assert.equal((await post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "a1" }, { cookie: cookieA })).status, 200);
  assert.equal((await post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option: "honest" }, request: "a2" }, { cookie: cookieA })).status, 200);
  const turnA = await post(`/games/${gameA}/call`, { name: "main@1/respond", input: { text: "Look toward the beacon" }, request: "a3" }, { cookie: cookieA });
  assert.equal(turnA.status, 200);
  assert.equal(((await turnA.json()) as { ok: boolean }).ok, true);
  const saveAText = await (await req(`/games/${gameA}/save`, { headers: { cookie: cookieA } })).text();
  assert.ok(saveAText.includes("Harbor reply from visitor-a-v2."), "Visitor A turn must use Visitor A's model");
  assert.equal(saveAText.includes(secretA), false, "saved game must never contain apiKey");
  assert.equal(mock.received.some((r) => r.auth?.includes("NEVER-LEAK")), false, "host env OPENAI_API_KEY must never be used");

  // Gameplay turn hitting 401 key-echo provider maps to clean local HTTP 401 with zero key fragment!
  assert.equal((await post("/models", { type: "openai-compatible", url: mock.url, model: "echo-401" }, { cookie: cookieA })).status, 200);
  const turnFail = await (await post(`/games/${gameA}/call`, { name: "main@1/respond", input: { text: "Test scrub" }, request: "a3b" }, { cookie: cookieA })).text();
  assert.match(turnFail, /HTTP 401/);
  assert.equal(turnFail.includes(secretA), false, "gameplay error must scrub full apiKey");
  assert.equal(turnFail.includes(secretA.slice(-4)), false, "gameplay error must not include 4-char key suffix");

  // Visitor B (separate session, no key) sees hasModel: false and plays using modelDemo() (0 mock provider calls)!
  const callsBeforeB = mock.received.length;
  const startB = (await (await req("/start")).json()) as Start;
  assert.equal(startB.hasModel, false);
  const gameBRes = await post("/games", { world: "mistport", language: "en" });
  const cookieB = cookiePair(gameBRes);
  const { id: gameB } = (await gameBRes.json()) as { id: string };
  await post(`/games/${gameB}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "b0" }, { cookie: cookieB });
  await post(`/games/${gameB}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "b1" }, { cookie: cookieB });
  await post(`/games/${gameB}/call`, { name: "character@1/choose", input: { option: "honest" }, request: "b2" }, { cookie: cookieB });
  await post(`/games/${gameB}/call`, { name: "main@1/respond", input: { text: "Walk the quay" }, request: "b3" }, { cookie: cookieB });
  assert.equal(mock.received.length, callsBeforeB, "Visitor B must NEVER use Visitor A's key");

  // Visitor A clears key -> next turn falls back to modelDemo() with 0 mock provider calls!
  const clearA = await post("/models", { clear: true }, { cookie: cookieA });
  assert.equal(clearA.status, 200);
  assert.equal(((await clearA.json()) as { hasModel: boolean }).hasModel, false);
  const callsAfterClear = mock.received.length;
  await post(`/games/${gameA}/call`, { name: "main@1/respond", input: { text: "Listen to the tide" }, request: "a4" }, { cookie: cookieA });
  assert.equal(mock.received.length, callsAfterClear, "cleared session key must fall back to demo immediately");

  // Visitor C sets key and gets evicted after idleTtlMs -> session and key wiped completely!
  const setC = await post("/models", { type: "openai-compatible", url: mock.url, model: "c-model", apiKey: "visitorC-ephemeral-token-123456" });
  const cookieC = cookiePair(setC);
  assert.equal(((await (await req("/start", { headers: { cookie: cookieC } })).json()) as Start).hasModel, true);
  clock += 11_000;
  assert.equal(visitors.sweep(), 3);
  assert.equal(visitors.stats().visitors, 0);
  assert.equal(((await (await req("/start", { headers: { cookie: cookieC } })).json()) as Start).hasModel, false);
});

test("E3 Codex R1 regressions: clear aborts in-flight turns & retry backoff, active-key test aborts on clear, full output/preview/tool/save scrubbing, and real CLI zero-disk isolation", async (t) => {
  const secret = "tok+alpha/key==987654";
  const encodedSecret = encodeURIComponent(secret);
  let mode: "hold" | "fail-503" | "leak-stream" | "hang-test" = "hold";
  let upstreamHits = 0;
  let onRequest: (() => void) | undefined;
  let onClose: (() => void) | undefined;

  const mock = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string; stream?: boolean }) : {};
    upstreamHits += 1;
    onRequest?.();

    if (mode === "hold" || mode === "hang-test") {
      res.on("close", () => onClose?.());
      return;
    }
    if (mode === "fail-503") {
      res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Overloaded" } }));
      return;
    }
    if (mode === "leak-stream" && parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const parts = [
        "Peek: tok+al",
        "pha/key==987654 and url?k=tok%2B",
        "alpha%2Fkey%3D",
        "%3D987654 CUSTOM-MARK done.",
      ];
      for (const content of parts) {
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
      }
      if (parsed.model === "tool-leak") {
        const args = JSON.stringify({ note: `raw ${secret} enc ${encodedSecret} CUSTOM-MARK` });
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "log_note", arguments: args } }] }, finish_reason: null }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "ok", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }));
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;

  const visitors = await createPublicVisitors({ allowedModels: [mockUrl], allowLoopback: true, random: () => 0.5 });
  const server = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = (path: string, init: RequestInit = {}) => fetch(base + path, init);
  const post = (path: string, body: Json, headers: Record<string, string> = {}) =>
    req(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  // Setup Visitor A with a mistport game past character creation (demo opening), then attach Visitor A's live session key.
  const gameRes = await post("/games", { world: "mistport", language: "en" });
  assert.equal(gameRes.status, 200);
  const cookie = cookiePair(gameRes);
  const { id: gameId } = (await gameRes.json()) as { id: string };
  await post(`/games/${gameId}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "c0" }, { cookie });
  await post(`/games/${gameId}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "c1" }, { cookie });
  await post(`/games/${gameId}/call`, { name: "character@1/choose", input: { option: "honest" }, request: "c2" }, { cookie });
  assert.equal(((await (await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "A quiet courier" }, request: "c3" }, { cookie })).json()) as { ok: boolean }).ok, true);
  assert.equal((await post("/models", { type: "openai-compatible", url: mockUrl, model: "live-1", apiKey: secret }, { cookie })).status, 200);

  // 1a. Clearing key while a turn request is in flight aborts the upstream socket immediately and never retries.
  mode = "hold";
  upstreamHits = 0;
  const hit1 = new Promise<void>((r) => { onRequest = r; });
  const closed1 = new Promise<void>((r) => { onClose = r; });
  const inFlightTurn = post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Walk to the pier" }, request: "t1" }, { cookie });
  await hit1;
  const cleared1 = await post("/models", { clear: true }, { cookie });
  assert.equal(cleared1.status, 200);
  assert.equal(((await cleared1.json()) as { hasModel: boolean }).hasModel, false);
  await Promise.race([closed1, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("In-flight turn socket not aborted on clear")), 2000))]);
  const turn1Res = (await (await inFlightTurn).json()) as { ok: boolean };
  assert.equal(turn1Res.ok, false);
  assert.equal(upstreamHits, 1, "aborted turn must not retry after clear");

  // Next turn immediately runs demo mode with 0 upstream hits.
  const demoAfterHold = await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Listen to the bells" }, request: "t2" }, { cookie });
  assert.equal(demoAfterHold.status, 200);
  assert.equal(((await demoAfterHold.json()) as { ok: boolean }).ok, true);
  assert.equal(upstreamHits, 1);

  // 1b. Clearing key during 503 retry backoff cancels retry immediately (upstreamHits stays 1) and demo works on next turn.
  assert.equal((await post("/models", { type: "openai-compatible", url: mockUrl, model: "live-503", apiKey: secret }, { cookie })).status, 200);
  mode = "fail-503";
  upstreamHits = 0;
  const hit503 = new Promise<void>((r) => { onRequest = r; });
  const retryTurn = post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Check the lantern" }, request: "t3" }, { cookie });
  await hit503;
  await new Promise((r) => setTimeout(r, 120)); // Inside 1000ms retry backoff window.
  const tClearStart = Date.now();
  const cleared2 = await post("/models", { clear: true }, { cookie });
  assert.equal(cleared2.status, 200);
  const retryResult = (await (await retryTurn).json()) as { ok: boolean };
  assert.equal(retryResult.ok, false);
  assert.ok(Date.now() - tClearStart < 700, "clear must cancel retry backoff immediately");
  assert.equal(upstreamHits, 1, "cleared config must never issue a second retry request");
  const demoAfter503 = await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Watch the tide" }, request: "t4" }, { cookie });
  assert.equal(((await demoAfter503.json()) as { ok: boolean }).ok, true);
  assert.equal(upstreamHits, 1);

  // 1c. Clearing key aborts an in-flight /models/test that is reusing the active config.
  assert.equal((await post("/models", { type: "openai-compatible", url: mockUrl, model: "live-test", apiKey: secret }, { cookie })).status, 200);
  mode = "hang-test";
  const hitTest = new Promise<void>((r) => { onRequest = r; });
  const closedTest = new Promise<void>((r) => { onClose = r; });
  const reusedTest = post("/models/test", { type: "openai-compatible", url: mockUrl, model: "live-test" }, { cookie });
  await hitTest;
  assert.equal((await post("/models", { clear: true }, { cookie })).status, 200);
  await Promise.race([closedTest, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Reused-key /models/test not aborted on clear")), 2000))]);
  assert.equal(((await (await reusedTest).json()) as { ok: boolean }).ok, false);

  // 2a. Full success stream scrubbing across split chunks (raw + URL-encoded) in SSE previews AND exported save.
  assert.equal((await post("/models", { type: "openai-compatible", url: mockUrl, model: "leak-1", apiKey: secret }, { cookie })).status, 200);
  mode = "leak-stream";
  const sseRes = await post(`/games/${gameId}/events`, null, { cookie });
  assert.equal(sseRes.status, 200);
  const previews: string[] = [];
  const sseAbort = new AbortController();
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  const sseDone = (async () => {
    let buf = "";
    try {
      while (!sseAbort.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const frame of buf.split("\n\n")) {
          if (!frame.startsWith("data: ")) continue;
          const ev = JSON.parse(frame.slice(6)) as { type?: string; text?: string };
          if (ev.type === "preview" && typeof ev.text === "string") previews.push(ev.text);
        }
        buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
      }
    } catch {}
  })();
  const leakTurn = await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "Read the cipher" }, request: "t5" }, { cookie });
  assert.equal(((await leakTurn.json()) as { ok: boolean }).ok, true);
  sseAbort.abort();
  await reader.cancel().catch(() => {});
  await sseDone;

  const previewJoined = previews.join("");
  const saveText = await (await req(`/games/${gameId}/save`, { headers: { cookie } })).text();
  assert.ok(previews.length > 0, "expected live SSE preview chunks");
  assert.ok(previewJoined.includes("Peek: *** and url?k=*** CUSTOM-MARK done."), `unexpected scrubbed SSE preview: ${previewJoined}`);
  for (const leaked of [secret, encodedSecret, secret.slice(0, 6), encodedSecret.slice(0, 6), secret.slice(-6)]) {
    assert.equal(previewJoined.includes(leaked), false, `SSE preview leaked ${leaked}`);
    assert.equal(saveText.includes(leaked), false, `exported save leaked ${leaked}`);
  }
  assert.ok(saveText.includes("Peek: *** and url?k=*** CUSTOM-MARK done."), `unexpected scrubbed save prose: ${saveText}`);

  // 2b. Custom scrub callback applies to streaming previews, final text, AND tool call arguments.
  let scrubCalls = 0;
  const plugin = models(() => ({
    config: { providers: { p: { url: mockUrl } }, text: { default: "p/tool-leak" } },
    keys: { p: { url: mockUrl, key: secret } },
    scrub: (txt) => { scrubCalls += 1; return txt.replaceAll("CUSTOM-MARK", "[REDACTED]"); },
  }));
  const directPreviews: string[] = [];
  const res = (await plugin.provides.get(model.name)!.methods.text!(
    {
      purpose: "narrate",
      messages: [{ role: "user", text: "Hi" }],
      tools: [{ name: "log_note", description: "Log", input: { type: "object", properties: { note: { type: "string" } } } }],
      preview: true,
    },
    { signal: new AbortController().signal, preview: async (chunk: string) => { directPreviews.push(chunk); } } as never,
  )) as { text: string; toolCalls: { name: string; input: { note?: string } }[] };
  assert.ok(scrubCalls >= 3, `expected scrub callback on preview, text, and tool args; got ${scrubCalls}`);
  const joinedDirect = directPreviews.join("");
  const toolNote = (res.toolCalls[0]?.input as { note?: string } | undefined)?.note ?? "";
  for (const field of [joinedDirect, res.text, toolNote]) {
    assert.equal(field.includes("CUSTOM-MARK"), false, "custom scrub must run on preview, text, and tool args");
    assert.equal(field.includes(secret), false, "raw key must be scrubbed from preview, text, and tool args");
    assert.equal(field.includes(encodedSecret), false, "URL-encoded key must be scrubbed from preview, text, and tool args");
    assert.equal(field.includes(secret.slice(0, 6)), false);
    assert.equal(field.includes(encodedSecret.slice(0, 6)), false);
  }
  assert.ok(joinedDirect.includes("[REDACTED]") && res.text.includes("[REDACTED]") && toolNote.includes("[REDACTED]"));

  // 2c. Codex R2 regressions: overlapping 6-char suffix boundary, split custom scrubTerms, and tool-arg property name rejection.
  const runChunks = async (opts: {
    apiKey?: string;
    chunks: string[];
    toolArgs?: Record<string, unknown>;
    scrub?: (s: string) => string;
    scrubTerms?: string[];
  }) => {
    const streamFetch: typeof fetch = async () => {
      const lines = opts.chunks.map((content) =>
        `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`,
      );
      if (opts.toolArgs) {
        lines.push(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tc1", type: "function", function: { name: "log_note", arguments: JSON.stringify(opts.toolArgs) } }] }, finish_reason: null }] })}\n\n`);
      }
      lines.push(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 } })}\n\n`);
      lines.push("data: [DONE]\n\n");
      return new Response(lines.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const p = models(() => ({
      config: { providers: { p: { url: "https://mock.example/v1" } }, text: { default: "p/m" } },
      ...(opts.apiKey ? { keys: { p: { url: "https://mock.example/v1", key: opts.apiKey } } } : {}),
      fetch: streamFetch,
      ...(opts.scrub ? { scrub: opts.scrub } : {}),
      ...(opts.scrubTerms ? { scrubTerms: opts.scrubTerms } : {}),
    }));
    const seen: string[] = [];
    const out = (await p.provides.get(model.name)!.methods.text!(
      {
        purpose: "narrate",
        messages: [{ role: "user", text: "Hi" }],
        tools: [{ name: "log_note", description: "Log", input: { type: "object" } }],
        preview: true,
      },
      { signal: new AbortController().signal, preview: async (chunk: string) => { seen.push(chunk); } } as never,
    )) as { text: string; toolCalls: { name: string; input: Json }[] };
    return { preview: seen.join(""), text: out.text, toolCalls: out.toolCalls };
  };

  // Overlapping full key split across chunks scrubs cleanly both mid-stream and at flush, while prefix/suffix prose stays intact.
  const overlapKey = "HEADER-mock-12345H";
  const rOverlapMore = await runChunks({ apiKey: overlapKey, chunks: ["test HEADER-mock-", "12345H", " more"], scrub: (s) => scrubVisitorKey(s, overlapKey) });
  assert.equal(rOverlapMore.preview, "test *** more");
  assert.equal(rOverlapMore.text, "test *** more");
  const rOverlapEnd = await runChunks({ apiKey: overlapKey, chunks: ["test HEADER-mock-", "12345H"], scrub: (s) => scrubVisitorKey(s, overlapKey) });
  assert.equal(rOverlapEnd.preview, "test ***");
  assert.equal(rOverlapEnd.text, "test ***");
  const rPrefixProse = await runChunks({ apiKey: overlapKey, chunks: ["A HEADER ", "note 12345H stays"], scrub: (s) => scrubVisitorKey(s, overlapKey) });
  assert.equal(rPrefixProse.preview, "A HEADER note 12345H stays");
  assert.equal(rPrefixProse.text, "A HEADER note 12345H stays");

  // Full key whose prefix matches its suffix ("123451-mock-123451"): full key scrubs cleanly while bare "123451" prose stays intact.
  const symKey = "123451-mock-123451";
  const rSymProse = await runChunks({ apiKey: symKey, chunks: ["test 123", "451", " more"] });
  assert.equal(rSymProse.preview, "test 123451 more");
  const rSymFull = await runChunks({ apiKey: symKey, chunks: ["test 123", "451", "-mock-123451!"] });
  assert.equal(rSymFull.preview, "test ***!");

  // Split custom scrubTerms ("CUSTOM-" + "MARK" and self-overlapping "MARK" + "-M") scrub cleanly across preview chunks.
  const customScrub = (s: string) => s.replaceAll("CUSTOM-MARK", "[REDACTED]").replaceAll("MARK-M", "[M]");
  const rSplitCustom = await runChunks({
    chunks: ["Hi CUSTOM-", "MARK and MARK", "-M", " end"],
    scrub: customScrub,
    scrubTerms: ["CUSTOM-MARK", "MARK-M"],
  });
  assert.equal(rSplitCustom.preview, "Hi [REDACTED] and [M] end");
  assert.equal(rSplitCustom.text, "Hi [REDACTED] and [M] end");

  // Tool call with sensitive property name (custom mark OR full key) is rejected with not_allowed.
  await assert.rejects(
    () => runChunks({ chunks: ["ok"], toolArgs: { note: "CUSTOM-MARK", "CUSTOM-MARK": 42 }, scrub: customScrub, scrubTerms: ["CUSTOM-MARK"] }),
    (e: { code?: string; retryable?: boolean; message?: string }) =>
      e.code === "not_allowed" && e.retryable === false && !(e.message ?? "").includes("CUSTOM-MARK"),
  );
  await assert.rejects(
    () => runChunks({ apiKey: overlapKey, chunks: ["ok"], toolArgs: { wrap: { [overlapKey]: 1 } } }),
    (e: { code?: string; retryable?: boolean; message?: string }) =>
      e.code === "not_allowed" && e.retryable === false && !(e.message ?? "").includes(overlapKey),
  );

  // 5. Real CLI web/serve.ts --public --allow-model default writes ZERO files to isolated cwd/HOME/XDG/--games/--models.
  const workDir = await mkdtemp(join(tmpdir(), "covel-e3-cli-nodisk-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const freePort = (probe.address() as AddressInfo).port;
  await new Promise<void>((done) => probe.close(() => done()));

  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "../web/serve.ts"), "--public", "--allow-model", "default", "--port", String(freePort), "--games", join(workDir, "games.db"), "--models", join(workDir, "models.json")],
    { cwd: workDir, env: { ...process.env, HOME: workDir, XDG_CONFIG_HOME: workDir, XDG_DATA_HOME: workDir }, stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
  const cliBase = `http://127.0.0.1:${freePort}`;
  let cliStart: Start | undefined;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${cliBase}/start`);
      if (r.ok) { cliStart = (await r.json()) as Start; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(cliStart && cliStart.publicMode && cliStart.publicModels?.allowed.length === 3);
  const cliSet = await fetch(`${cliBase}/models`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "openai", url: "https://api.openai.com/v1", model: "gpt-4o-mini", apiKey: secret }),
  });
  assert.equal(cliSet.status, 200);
  const cliCookie = cookiePair(cliSet);
  assert.equal((await fetch(`${cliBase}/models`, { method: "POST", headers: { "content-type": "application/json", cookie: cliCookie }, body: JSON.stringify({ clear: true }) })).status, 200);
  child.kill("SIGTERM");
  await once(child, "exit");
  assert.deepEqual(await readdir(workDir), [], "public server with --allow-model must write zero files to cwd/HOME/XDG/--games/--models");
});
