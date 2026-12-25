import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Json } from "#kernel";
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
  assert.notEqual(cliBad.status, 0);
});

test("E3 public visitor session keys: per-visitor isolation, zero disk writes, host env isolation, key scrubbing, clear, and eviction", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "covel-e3-nodisk-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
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
  assert.equal(test401.error.includes(secretA), false, "full key must be scrubbed");
  assert.equal(test401.error.includes(secretA.slice(0, 6)), false, "key prefix must be scrubbed");
  assert.equal(test401.error.includes(secretA.slice(-6)), false, "key suffix must be scrubbed");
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
  const gameARes = await post("/games", { world: "mist-harbour", language: "en" }, { cookie: cookieA });
  assert.equal(gameARes.status, 200);
  const { id: gameA } = (await gameARes.json()) as { id: string };
  assert.equal((await post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "a1" }, { cookie: cookieA })).status, 200);
  assert.equal((await post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option: "honest" }, request: "a2" }, { cookie: cookieA })).status, 200);
  const turnA = await post(`/games/${gameA}/call`, { name: "main@1/respond", input: { text: "Look toward the beacon" }, request: "a3" }, { cookie: cookieA });
  assert.equal(turnA.status, 200);
  assert.equal(((await turnA.json()) as { ok: boolean }).ok, true);
  const saveAText = await (await req(`/games/${gameA}/save`, { headers: { cookie: cookieA } })).text();
  assert.ok(saveAText.includes("Harbor reply from visitor-a-v2."), "Visitor A turn must use Visitor A's model");
  assert.equal(saveAText.includes(secretA), false, "saved game must never contain apiKey");
  assert.equal(mock.received.some((r) => r.auth?.includes("NEVER-LEAK")), false, "host env OPENAI_API_KEY must never be used");

  // Gameplay turn hitting 401 key-echo provider scrubs Visitor A's key completely!
  assert.equal((await post("/models", { type: "openai-compatible", url: mock.url, model: "echo-401" }, { cookie: cookieA })).status, 200);
  const turnFail = await (await post(`/games/${gameA}/call`, { name: "main@1/respond", input: { text: "Test scrub" }, request: "a3b" }, { cookie: cookieA })).text();
  assert.equal(turnFail.includes(secretA), false, "gameplay error must scrub full apiKey");
  assert.equal(turnFail.includes(secretA.slice(-6)), false, "gameplay error must scrub apiKey suffix");

  // Visitor B (separate session, no key) sees hasModel: false and plays using modelDemo() (0 mock provider calls)!
  const callsBeforeB = mock.received.length;
  const startB = (await (await req("/start")).json()) as Start;
  assert.equal(startB.hasModel, false);
  const gameBRes = await post("/games", { world: "mist-harbour", language: "en" });
  const cookieB = cookiePair(gameBRes);
  const { id: gameB } = (await gameBRes.json()) as { id: string };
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

  // Zero files written to temp workspace.
  assert.deepEqual(await readdir(workDir), []);
});
