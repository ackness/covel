import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createKernel } from "#kernel";
import { saveModels, testModelConnection } from "../cli/models.ts";
import {
  createProxyFetch,
  describeNetwork,
  networkKeysPathOf,
  networkPathOf,
  parseNoProxy,
  parseProxyUrl,
  readEffectiveProxy,
  readEnvProxy,
  resolveProxyFetch,
  saveNetwork,
  scrubProxySecrets,
  shouldBypassProxy,
} from "../cli/proxy.ts";
import { models } from "../plugins/models/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { findPacks } from "../cli/packs.ts";
import { createWeb } from "../web/server.ts";

function tempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "covel-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function closeServer(server: http.Server | https.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Local HTTP + CONNECT mock proxy server recording every forwarded request and CONNECT tunnel. */
async function startMockProxy(
  t: test.TestContext,
  options: { requireAuth?: string; rejectConnectStatus?: number } = {},
) {
  const seenHttp: { url: string; method: string; proxyAuth?: string }[] = [];
  const seenConnect: { authority: string; proxyAuth?: string }[] = [];
  const tunnelSockets = new Set<net.Socket>();
  const track = (s: net.Socket) => { tunnelSockets.add(s); s.once("close", () => tunnelSockets.delete(s)); };
  const server = http.createServer((req, res) => {
    const proxyAuth = req.headers["proxy-authorization"];
    seenHttp.push({ url: req.url ?? "", method: req.method ?? "GET", proxyAuth });
    if (options.requireAuth && proxyAuth !== options.requireAuth) {
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="MockProxy"' }).end("Proxy auth required");
      return;
    }
    const target = new URL(req.url ?? "");
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k === "proxy-authorization" || k === "proxy-connection") continue;
      headers[k] = v;
    }
    const upstream = http.request(
      { hostname: target.hostname, port: target.port || 80, path: `${target.pathname}${target.search}`, method: req.method, headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(upstream);
  });

  server.on("connect", (req, clientSocket, head) => {
    track(clientSocket as net.Socket);
    const proxyAuth = req.headers["proxy-authorization"];
    seenConnect.push({ authority: req.url ?? "", proxyAuth });
    if (options.rejectConnectStatus) {
      clientSocket.write(`HTTP/1.1 ${options.rejectConnectStatus} Rejected\r\n\r\n`);
      clientSocket.destroy();
      return;
    }
    if (options.requireAuth && proxyAuth !== options.requireAuth) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const [host, portStr] = (req.url ?? "").split(":");
    const upstream = net.connect(Number(portStr), host!, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    track(upstream);
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });

  const port = await listen(server);
  t.after(async () => {
    for (const s of tunnelSockets) s.destroy();
    await closeServer(server);
  });
  return { port, url: `http://127.0.0.1:${port}`, seenHttp, seenConnect };
}

test("proxy URL validation, NO_PROXY matching, and secret scrubbing enforce strict rules", () => {
  assert.deepEqual(parseProxyUrl("http://127.0.0.1:7890/"), {
    origin: "http://127.0.0.1:7890",
    protocol: "http:",
    hostname: "127.0.0.1",
    port: 7890,
  });
  assert.deepEqual(parseProxyUrl("http://[::1]:7890"), {
    origin: "http://[::1]:7890",
    protocol: "http:",
    hostname: "::1",
    port: 7890,
  });
  const withCreds = parseProxyUrl("https://alice:p%40ss:word@proxy.example.test:8443");
  assert.equal(withCreds.origin, "https://proxy.example.test:8443");
  assert.equal(withCreds.username, "alice");
  assert.equal(withCreds.password, "p@ss:word");

  for (const bad of [
    "",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "socks5://127.0.0.1:1080",
    "http://proxy.example:8080/path",
    "http://proxy.example:8080?x=1",
    "http://proxy.example:8080#frag",
    "http://proxy.example:8080\r\nX-Injected: 1",
    "http://user%3Acolon:pass@proxy.example:8080",
  ]) {
    assert.throws(() => parseProxyUrl(bad), `expected invalid proxy URL to fail: ${bad}`);
  }

  for (const badRule of ["bad host", "a/b", "host\r\ninject", "user@host"]) {
    assert.throws(() => parseNoProxy([badRule]), `expected invalid noProxy to fail: ${badRule}`);
  }

  // NO_PROXY matching without domain-suffix or IP spoofing.
  const rules = ["localhost", "127.0.0.1", ".internal.test", "api.example.test:8443", "[::1]:8080"];
  assert.equal(shouldBypassProxy(new URL("http://localhost:3000/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("http://127.0.0.1:9000/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("https://sub.internal.test/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("https://internal.test/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("https://evil-internal.test/v1"), rules), false);
  assert.equal(shouldBypassProxy(new URL("https://api.example.test:8443/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("https://api.example.test:443/v1"), rules), false);
  assert.equal(shouldBypassProxy(new URL("http://[::1]:8080/x"), rules), true);
  assert.equal(shouldBypassProxy(new URL("http://[::1]:9090/x"), rules), false);
  assert.equal(shouldBypassProxy(new URL("https://any.example/"), ["*"]), true);

  assert.equal(
    scrubProxySecrets("connect http://alice:S3cr3t@proxy:8080?password=pw2 Proxy-Authorization: Basic dG9rZW4= rawTok", ["rawTok"]),
    "connect http://***@proxy:8080?password=*** Proxy-Authorization: Basic *** ***",
  );
});

test("saveNetwork stores 0600 credentials separately, binds auth to origin, and blocks symlinks", (t) => {
  const dir = tempDir(t);
  const modelsPath = join(dir, "models.json");

  const view = saveNetwork(modelsPath, {
    proxyUrl: "http://alice:SecretPass42@127.0.0.1:7890",
    noProxy: ["localhost", "127.0.0.1", "localhost"],
    useEnv: false,
  }, {});
  assert.deepEqual(view, {
    proxyUrl: "http://127.0.0.1:7890",
    noProxy: ["localhost", "127.0.0.1"],
    useEnv: false,
    hasAuth: true,
    effectiveSource: "config",
  });
  assert.doesNotMatch(JSON.stringify(view), /alice|SecretPass42/);
  assert.doesNotMatch(readFileSync(networkPathOf(modelsPath), "utf8"), /alice|SecretPass42/);
  if (process.platform !== "win32") {
    assert.equal(statSync(networkKeysPathOf(modelsPath)).mode & 0o777, 0o600);
  }

  // Same origin without new credentials preserves saved auth.
  const kept = saveNetwork(modelsPath, { proxyUrl: "http://127.0.0.1:7890", noProxy: [".corp"], useEnv: true }, {});
  assert.equal(kept.hasAuth, true);

  // Changing origin drops saved auth so credentials never leak to a new proxy host.
  const moved = saveNetwork(modelsPath, { proxyUrl: "http://127.0.0.1:7891", noProxy: [], useEnv: true }, {});
  assert.equal(moved.hasAuth, false);
  assert.equal(existsSync(networkKeysPathOf(modelsPath)), false);

  // Explicit clearAuth drops credentials on the same origin.
  saveNetwork(modelsPath, { proxyUrl: "http://127.0.0.1:7891", noProxy: [], useEnv: true, username: "bob", password: "pw" }, {});
  assert.equal(describeNetwork(modelsPath, {}).hasAuth, true);
  const cleared = saveNetwork(modelsPath, { proxyUrl: "http://127.0.0.1:7891", noProxy: [], useEnv: true, clearAuth: true }, {});
  assert.equal(cleared.hasAuth, false);

  // Clearing everything removes network.json and network.keys.json.
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true, clearAuth: true }, {});
  assert.equal(existsSync(networkPathOf(modelsPath)), false);
  assert.equal(existsSync(networkKeysPathOf(modelsPath)), false);

  // Environment fallback respects useEnv flag and scrubs credentials in describeNetwork.
  const env = { HTTPS_PROXY: "http://envuser:EnvSecret@127.0.0.1:9999", NO_PROXY: ".local" };
  assert.equal(readEnvProxy(env)?.httpsProxy?.password, "EnvSecret");
  const envView = describeNetwork(modelsPath, env);
  assert.equal(envView.effectiveSource, "env");
  assert.equal(envView.envProxy, "http://127.0.0.1:9999");
  assert.doesNotMatch(JSON.stringify(envView), /envuser|EnvSecret/);
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: false }, env);
  assert.equal(readEffectiveProxy(modelsPath, env), undefined);

  // Symlinked network.json is refused without leaking host paths.
  const symDir = tempDir(t);
  const symModels = join(symDir, "models.json");
  const target = join(symDir, "real.json");
  writeFileSync(target, "{}");
  symlinkSync(target, networkPathOf(symModels));
  assert.throws(
    () => saveNetwork(symModels, { proxyUrl: "http://127.0.0.1:7890", noProxy: [], useEnv: true }),
    (err: Error) => !err.message.includes(symDir),
  );
});

test("openai-compatible, anthropic, google, and testModelConnection route through configured proxy via AI SDK", async (t) => {
  const dir = tempDir(t);
  const modelsPath = join(dir, "models.json");
  const expectedProxyAuth = `Basic ${Buffer.from("proxyuser:ProxyPass99").toString("base64")}`;
  const proxy = await startMockProxy(t, { requireAuth: expectedProxyAuth });

  const providerHits: { path: string; hasProxyAuth: boolean }[] = [];
  const providerServer = http.createServer((req, res) => {
    const path = req.url ?? "";
    providerHits.push({ path, hasProxyAuth: "proxy-authorization" in req.headers });
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.once("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw); } catch {}
      if (path.includes("/chat/completions")) {
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "via-openai-proxy" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
          res.end("data: [DONE]\n\n");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
        }
        return;
      }
      if (path.includes("/messages")) {
        // Anthropic Messages API streaming SSE.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 4, output_tokens: 0 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "via-anthropic-proxy" } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }
      if (path.includes(":streamGenerateContent") || path.includes(":generateContent")) {
        // Google Gemini API SSE.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "via-google-proxy" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
  });
  const providerPort = await listen(providerServer);
  t.after(() => closeServer(providerServer));
  const baseUrl = `http://127.0.0.1:${providerPort}/v1`;

  saveModels(modelsPath, {
    providers: [
      { name: "oa", type: "openai-compatible", url: baseUrl, apiKey: "oa-secret" },
      { name: "an", type: "anthropic", url: baseUrl, apiKey: "an-secret" },
      { name: "gg", type: "google", url: baseUrl, apiKey: "gg-secret" },
    ],
    text: { default: "oa/m1", narrate: "an/claude-test", judge: "gg/gemini-test" },
  });
  saveNetwork(modelsPath, {
    proxyUrl: `http://proxyuser:ProxyPass99@127.0.0.1:${proxy.port}`,
    noProxy: [],
    useEnv: false,
  });

  // 1. testModelConnection routes through the configured proxy.
  const conn = await testModelConnection(modelsPath, { provider: "oa", model: "m1" });
  assert.deepEqual(conn, { ok: true });

  // 2. Runtime models() routes openai-compatible, anthropic, and google through the proxy.
  const plugin = models(() => ({
    config: JSON.parse(readFileSync(modelsPath, "utf8")),
    keys: {
      oa: { url: baseUrl, key: "oa-secret" },
      an: { url: baseUrl, key: "an-secret", type: "anthropic" },
      gg: { url: baseUrl, key: "gg-secret", type: "google" },
    },
    fetch: resolveProxyFetch(modelsPath),
  }));
  const textFn = plugin.provides.get("model@1")!.methods.text!;
  const ctx = { signal: new AbortController().signal, preview: async () => {} };

  const r1 = (await textFn({ purpose: "default", messages: [{ role: "user", text: "hi" }], tools: [], preview: false }, ctx)) as { text: string };
  const r2 = (await textFn({ purpose: "narrate", messages: [{ role: "user", text: "hi" }], tools: [], preview: false }, ctx)) as { text: string };
  const r3 = (await textFn({ purpose: "judge", messages: [{ role: "user", text: "hi" }], tools: [], preview: false }, ctx)) as { text: string };
  assert.equal(r1.text, "via-openai-proxy");
  assert.equal(r2.text, "via-anthropic-proxy");
  assert.equal(r3.text, "via-google-proxy");

  // Every single request went through the proxy with Proxy-Authorization, never forwarded to provider.
  assert.equal(proxy.seenHttp.length, 4);
  assert.ok(proxy.seenHttp.every((h) => h.proxyAuth === expectedProxyAuth));
  assert.equal(providerHits.length, 4);
  assert.ok(providerHits.every((h) => h.hasProxyAuth === false));
});

test("createProxyFetch honors noProxy, strips secrets on cross-origin redirects, and tunnels HTTPS CONNECT safely", async (t) => {
  const expectedProxyAuth = `Basic ${Buffer.from("u1:PassTunnel88").toString("base64")}`;
  const proxy = await startMockProxy(t, { requireAuth: expectedProxyAuth });

  let sawAuthOnTargetB: string | undefined;
  let sawKeyOnTargetB: string | undefined;
  const targetB = http.createServer((req, res) => {
    sawAuthOnTargetB = req.headers.authorization;
    sawKeyOnTargetB = req.headers["x-api-key"] as string | undefined;
    res.writeHead(200, { "content-type": "text/plain" }).end("landed-b");
  });
  const portB = await listen(targetB);
  t.after(() => closeServer(targetB));

  const targetA = http.createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `http://127.0.0.1:${portB}/final` }).end();
      return;
    }
    if (req.url === "/bad-redirect") {
      res.writeHead(302, { location: "file:///etc/passwd" }).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" }).end("ok-a");
  });
  const portA = await listen(targetA);
  t.after(() => closeServer(targetA));

  // 1. Proxied GET + cross-origin redirect strips Authorization & x-api-key.
  const proxyCfg = parseProxyUrl(`http://u1:PassTunnel88@127.0.0.1:${proxy.port}`);
  const pFetch = createProxyFetch({ httpProxy: proxyCfg, httpsProxy: proxyCfg, noProxy: [] });
  const redirRes = await pFetch(`http://127.0.0.1:${portA}/redirect`, {
    headers: { authorization: "Bearer secret-token", "x-api-key": "key-123" },
  });
  assert.equal(await redirRes.text(), "landed-b");
  assert.equal(sawAuthOnTargetB, undefined);
  assert.equal(sawKeyOnTargetB, undefined);
  assert.equal(proxy.seenHttp.length, 2);

  // 2. Redirect to file:// is rejected.
  await assert.rejects(pFetch(`http://127.0.0.1:${portA}/bad-redirect`), /unsupported protocol/);

  // 3. noProxy bypasses the proxy completely.
  const bypassFetch = createProxyFetch({ httpProxy: proxyCfg, httpsProxy: proxyCfg, noProxy: [`127.0.0.1:${portA}`] });
  const beforeCount = proxy.seenHttp.length;
  const directRes = await bypassFetch(`http://127.0.0.1:${portA}/ok`);
  assert.equal(await directRes.text(), "ok-a");
  assert.equal(proxy.seenHttp.length, beforeCount);

  // 4. CONNECT rejection scrubs proxy credentials from thrown error.
  const rejectProxy = await startMockProxy(t, { rejectConnectStatus: 407 });
  const rejectCfg = parseProxyUrl(`http://u1:PassTunnel88@127.0.0.1:${rejectProxy.port}`);
  const rejectFetch = createProxyFetch({ httpProxy: rejectCfg, httpsProxy: rejectCfg, noProxy: [] });
  await assert.rejects(
    rejectFetch("https://127.0.0.1:4443/v1"),
    (err: Error) => err.message.includes("407") && !err.message.includes("PassTunnel88") && !err.message.includes("u1"),
  );
  assert.equal(rejectProxy.seenConnect[0]?.authority, "127.0.0.1:4443");
  assert.equal(rejectProxy.seenConnect[0]?.proxyAuth, expectedProxyAuth);

  // 5. Real TLS HTTPS request over CONNECT tunnel (when openssl is available on host).
  let certDir: string | undefined;
  try {
    certDir = tempDir(t);
    const keyFile = join(certDir, "key.pem");
    const certFile = join(certDir, "cert.pem");
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
      { stdio: "ignore" },
    );
    const key = readFileSync(keyFile);
    const cert = readFileSync(certFile);
    let innerProxyAuth: string | undefined;
    const tlsServer = https.createServer({ key, cert }, (req, res) => {
      innerProxyAuth = req.headers["proxy-authorization"];
      res.writeHead(200, { "content-type": "text/plain" }).end("through-tls-connect");
    });
    const tlsPort = await listen(tlsServer);
    t.after(() => closeServer(tlsServer));

    const tlsFetch = createProxyFetch({ httpProxy: proxyCfg, httpsProxy: proxyCfg, noProxy: [] }, { tlsOptions: { ca: cert } });
    const tlsRes = await tlsFetch(`https://127.0.0.1:${tlsPort}/secure`);
    assert.equal(await tlsRes.text(), "through-tls-connect");
    assert.equal(innerProxyAuth, undefined);
    assert.equal(proxy.seenConnect.at(-1)?.authority, `127.0.0.1:${tlsPort}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
});

test("web server /network endpoint enforces auth/CSRF, persists proxy, and never returns credentials", async (t) => {
  const dir = tempDir(t);
  const modelsPath = join(dir, "models.json");
  const packs = findPacks({ packs: join(dir, "packs") });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:")] });
  const server = createWeb({ kernel, hasModel: false, modelsPath, packs });
  const port = await listen(server);
  t.after(() => closeServer(server));

  const saveRes = await fetch(`http://127.0.0.1:${port}/network`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proxyUrl: "http://tokUser:TopSecret77@127.0.0.1:7890", noProxy: ["localhost"], useEnv: false }),
  });
  assert.equal(saveRes.status, 200);
  const savedBody = await saveRes.text();
  assert.doesNotMatch(savedBody, /tokUser|TopSecret77/);
  const parsed = JSON.parse(savedBody);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.network.proxyUrl, "http://127.0.0.1:7890");
  assert.equal(parsed.network.hasAuth, true);

  const getRes = await fetch(`http://127.0.0.1:${port}/network`);
  const getBody = await getRes.text();
  assert.doesNotMatch(getBody, /tokUser|TopSecret77/);
  assert.equal(JSON.parse(getBody).proxyUrl, "http://127.0.0.1:7890");

  // Bad scheme rejected with 400 and never echoes embedded credentials.
  const badRes = await fetch(`http://127.0.0.1:${port}/network`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proxyUrl: "socks5://u:NeverEchoMe@127.0.0.1:1080", noProxy: [], useEnv: true }),
  });
  assert.equal(badRes.status, 400);
  assert.doesNotMatch(await badRes.text(), /NeverEchoMe/);

  // Cross-site request blocked by sec-fetch-site.
  const csrfRes = await fetch(`http://127.0.0.1:${port}/network`, {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
    body: JSON.stringify({ proxyUrl: "", noProxy: [], useEnv: true }),
  });
  assert.equal(csrfRes.status, 403);

  // Without modelsPath, POST /network is refused with 403.
  const roServer = createWeb({ kernel, hasModel: false, packs });
  const roPort = await listen(roServer);
  t.after(() => closeServer(roServer));
  const roRes = await fetch(`http://127.0.0.1:${roPort}/network`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proxyUrl: "http://127.0.0.1:7890", noProxy: [], useEnv: true }),
  });
  assert.equal(roRes.status, 403);
});
