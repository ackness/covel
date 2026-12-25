import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createKernel } from "#kernel";
import { readBodyBuffer } from "../cli/host-io.ts";
import { saveModels, testModelConnection } from "../cli/models.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import {
  commitFilePair,
  createProxyFetch,
  createProxyScrubber,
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

  for (const badRule of ["bad host", "a/b", "host\r\ninject", "user@host", "[::1]bad", "[::1]:", "[::1]:99999", "example.com:", "example.com:0"]) {
    assert.throws(() => parseNoProxy([badRule]), `expected invalid noProxy to fail: ${badRule}`);
  }

  // NO_PROXY matching with canonical IPv6, IPv4 CIDR, strict ports, and zero domain-suffix spoofing.
  const rules = ["localhost", "127.0.0.1", "10.0.0.0/8", ".internal.test", "api.example.test:8443", "[0:0:0:0:0:0:0:1]:80", "[::1]:8080"];
  assert.equal(shouldBypassProxy(new URL("http://localhost:3000/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("http://127.0.0.1:9000/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("http://10.42.1.7:8080/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("http://11.0.0.1/v1"), rules), false);
  assert.equal(shouldBypassProxy(new URL("https://sub.internal.test/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("https://internal.test/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("https://evil-internal.test/v1"), rules), false);
  assert.equal(shouldBypassProxy(new URL("https://api.example.test:8443/v1"), rules), true);
  assert.equal(shouldBypassProxy(new URL("https://api.example.test:443/v1"), rules), false);
  assert.equal(shouldBypassProxy(new URL("http://[::1]/x"), rules), true);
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
  assert.equal(readEffectiveProxy(modelsPath, env)?.directOnly, true);
  assert.equal(readEffectiveProxy(modelsPath, env)?.httpsProxy, undefined);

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

  // Without modelsPath, POST /network is refused with 403 and GET /network never leaks host env proxy.
  const prevProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://hostenv:secret@127.0.0.1:9999";
  t.after(() => { if (prevProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevProxy; });
  const roServer = createWeb({ kernel, hasModel: false, packs });
  const roPort = await listen(roServer);
  t.after(() => closeServer(roServer));
  const roGet = await (await fetch(`http://127.0.0.1:${roPort}/network`)).json();
  assert.equal(roGet.effectiveSource, "none");
  assert.equal(roGet.envProxy, undefined);
  const roRes = await fetch(`http://127.0.0.1:${roPort}/network`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proxyUrl: "http://127.0.0.1:7890", noProxy: [], useEnv: true }),
  });
  assert.equal(roRes.status, 403);
});

test("HTTPS proxy uses outer proxy SNI (never target host) and dual-cert TLS verifies both layers", async (t) => {
  const dir = tempDir(t);
  const makeCert = (prefix: string, cn: string, san: string) => {
    const keyFile = join(dir, `${prefix}.key`);
    const certFile = join(dir, `${prefix}.crt`);
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", `/CN=${cn}`, "-addext", `subjectAltName=${san}`],
      { stdio: "ignore" },
    );
    return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
  };
  let proxyCert: { key: Buffer; cert: Buffer };
  let ipProxyCert: { key: Buffer; cert: Buffer };
  let targetCert: { key: Buffer; cert: Buffer };
  try {
    proxyCert = makeCert("proxy-dns", "localhost", "DNS:localhost");
    ipProxyCert = makeCert("proxy-ip", "proxy-ip", "IP:127.0.0.1");
    targetCert = makeCert("target-ip", "target-ip", "IP:127.0.0.1");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }

  const httpTarget = http.createServer((req, res) => res.writeHead(200).end(`http-ok:${req.headers.host}`));
  const httpPort = await listen(httpTarget);
  t.after(() => closeServer(httpTarget));

  const tlsTarget = https.createServer(targetCert, (_req, res) => res.writeHead(200).end("dual-tls-ok"));
  const tlsPort = await listen(tlsTarget);
  t.after(() => closeServer(tlsTarget));

  const startHttpsProxy = async (creds: { key: Buffer; cert: Buffer }) => {
    const seenSni: string[] = [];
    const sockets = new Set<net.Socket>();
    const track = (s: net.Socket) => { sockets.add(s); s.once("close", () => sockets.delete(s)); };
    const srv = https.createServer(
      {
        ...creds,
        SNICallback(servername, cb) { seenSni.push(servername); cb(null, undefined); },
      },
      (req, res) => {
        const dest = new URL(req.url ?? "");
        const up = http.request({ host: dest.hostname, port: dest.port || 80, path: `${dest.pathname}${dest.search}`, method: req.method, headers: { host: dest.host } }, (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res);
        });
        req.pipe(up);
      },
    );
    srv.on("connect", (req, sock, head) => {
      track(sock as net.Socket);
      const [h, p] = (req.url ?? "").split(":");
      const up = net.connect(Number(p), h!, () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(sock);
        sock.pipe(up);
      });
      track(up);
      up.on("error", () => sock.destroy());
      sock.on("error", () => up.destroy());
    });
    const port = await listen(srv);
    t.after(async () => { for (const s of sockets) s.destroy(); await closeServer(srv); });
    return { port, seenSni };
  };

  // 1. DNS HTTPS proxy (localhost) -> HTTP target & HTTPS IP target: outer SNI is strictly "localhost".
  const dnsProxy = await startHttpsProxy(proxyCert);
  const dnsCfg = parseProxyUrl(`https://localhost:${dnsProxy.port}`);
  const dnsFetch = createProxyFetch(
    { httpProxy: dnsCfg, httpsProxy: dnsCfg, noProxy: [] },
    { tlsOptions: { ca: [proxyCert.cert, targetCert.cert] } },
  );
  const rHttp = await dnsFetch(`http://127.0.0.1:${httpPort}/p`);
  assert.equal(await rHttp.text(), `http-ok:127.0.0.1:${httpPort}`);
  const rTls = await dnsFetch(`https://127.0.0.1:${tlsPort}/s`);
  assert.equal(await rTls.text(), "dual-tls-ok");
  assert.deepEqual(dnsProxy.seenSni, ["localhost", "localhost"]);

  // 2. IP HTTPS proxy (127.0.0.1): outer SNI is omitted (never target host).
  const ipProxy = await startHttpsProxy(ipProxyCert);
  const ipCfg = parseProxyUrl(`https://127.0.0.1:${ipProxy.port}`);
  const ipFetch = createProxyFetch(
    { httpProxy: ipCfg, httpsProxy: ipCfg, noProxy: [] },
    { tlsOptions: { ca: [ipProxyCert.cert, targetCert.cert] } },
  );
  const rIpTls = await ipFetch(`https://127.0.0.1:${tlsPort}/s`);
  assert.equal(await rIpTls.text(), "dual-tls-ok");
  assert.deepEqual(ipProxy.seenSni, []);
});

test("unified redirect loop handles direct->proxy, proxy->direct->proxy, 307 replay, and header stripping", async (t) => {
  const proxy = await startMockProxy(t);
  let targetBBody = "";
  let targetBAuth: string | undefined;
  let targetCSawAuth: string | undefined;

  const targetC = http.createServer((req, res) => {
    targetCSawAuth = req.headers.authorization;
    res.writeHead(200).end("final-c");
  });
  const portC = await listen(targetC);
  t.after(() => closeServer(targetC));

  const targetB = http.createServer((req, res) => {
    targetBAuth = req.headers.authorization;
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { data += c; });
    req.once("end", () => {
      targetBBody = data;
      if (req.url === "/hop-direct") {
        res.writeHead(302, { location: `http://127.0.0.1:${portA}/to-c` }).end();
        return;
      }
      res.writeHead(200).end(`b:${req.method}:${data}`);
    });
  });
  const portB = await listen(targetB);
  t.after(() => closeServer(targetB));

  const targetA = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/direct-307") {
      res.writeHead(307, { location: `http://127.0.0.1:${portB}/echo` }).end();
      return;
    }
    if (req.url === "/to-c") {
      res.writeHead(302, { location: `http://127.0.0.1:${portC}/done` }).end();
      return;
    }
    res.writeHead(200).end("a");
  });
  const portA = await listen(targetA);
  t.after(() => closeServer(targetA));

  const proxyCfg = parseProxyUrl(proxy.url);
  // Bypass portA only; portB and portC must go through proxy.
  const pFetch = createProxyFetch({ httpProxy: proxyCfg, httpsProxy: proxyCfg, noProxy: [`127.0.0.1:${portA}`] });

  // 1. Direct (portA) -> 307 POST -> Proxied (portB): replays POST body, hits proxy, strips Authorization cross-origin.
  const r1 = await pFetch(`http://127.0.0.1:${portA}/direct-307`, {
    method: "POST",
    headers: { authorization: "Bearer secret-1", "content-type": "text/plain" },
    body: "payload-307",
  });
  assert.equal(await r1.text(), "b:POST:payload-307");
  assert.equal(targetBBody, "payload-307");
  assert.equal(targetBAuth, undefined);
  assert.equal(proxy.seenHttp.length, 1);
  assert.match(proxy.seenHttp[0]!.url, new RegExp(`127\\.0\\.0\\.1:${portB}/echo`));

  // 2. Proxied (portB) -> Direct (portA) -> Proxied (portC): re-checks proxy on every hop.
  const before = proxy.seenHttp.length;
  const r2 = await pFetch(`http://127.0.0.1:${portB}/hop-direct`, {
    headers: { authorization: "Bearer secret-2" },
  });
  assert.equal(await r2.text(), "final-c");
  assert.equal(targetCSawAuth, undefined);
  assert.equal(proxy.seenHttp.length - before, 2); // portB + portC proxied; portA direct
});

test("persistence guards: >256-char username rejected, corrupt creds clearable, two-file ENAMETOOLONG rolls back, path-free FS errors", async (t) => {
  const dir = tempDir(t);
  const modelsPath = join(dir, "models.json");
  saveNetwork(modelsPath, { proxyUrl: "http://alice:GoodPass@127.0.0.1:7890", noProxy: ["localhost"], useEnv: true }, {});

  // 1. URL with 257-char username is rejected before writing, keeping old config and creds intact.
  const longUser = "a".repeat(257);
  assert.throws(
    () => saveNetwork(modelsPath, { proxyUrl: `http://${longUser}:pw@127.0.0.1:8888`, noProxy: [], useEnv: true }, {}),
    (err: { code?: string }) => err.code === "invalid_input",
  );
  assert.equal(describeNetwork(modelsPath, {}).proxyUrl, "http://127.0.0.1:7890");
  assert.equal(describeNetwork(modelsPath, {}).hasAuth, true);

  // 2. Corrupt network.json, legacy invalid noProxy, and corrupt network.keys.json still allow describeNetwork (warning) and Clear.
  writeFileSync(networkKeysPathOf(modelsPath), "{corrupt json");
  const warnView = describeNetwork(modelsPath, {});
  assert.equal(warnView.hasAuth, false);
  assert.match(warnView.envWarning ?? "", /invalid/i);
  const cleared = saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true, clearAuth: true }, {});
  assert.equal(cleared.proxyUrl, "");
  assert.equal(existsSync(networkKeysPathOf(modelsPath)), false);

  writeFileSync(networkPathOf(modelsPath), JSON.stringify({ proxyUrl: "http://127.0.0.1:7890", noProxy: ["[::1]:"], useEnv: true }));
  assert.match(describeNetwork(modelsPath, {}).envWarning ?? "", /invalid/i);
  assert.throws(() => readEffectiveProxy(modelsPath, {}));
  assert.equal(saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true, clearAuth: true }, {}).proxyUrl, "");

  writeFileSync(networkPathOf(modelsPath), "{not valid json");
  assert.match(describeNetwork(modelsPath, {}).envWarning ?? "", /invalid/i);
  assert.throws(() => readEffectiveProxy(modelsPath, {}));
  assert.equal(saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true, clearAuth: true }, {}).proxyUrl, "");

  // 3. Two-file atomic commit & rollback on a 233-char filename (PID-independent): staging, rename, and rm failures all preserve old files.
  const longDir = tempDir(t);
  const longModels = join(longDir, `${"m".repeat(process.platform === "win32" ? 160 : 228)}.json`); // 233-char POSIX basename (165 on Win MAX_PATH)
  const longNet = networkPathOf(longModels);
  const longKeys = networkKeysPathOf(longModels);
  saveNetwork(longModels, { proxyUrl: "http://alice:KeepPass@127.0.0.1:7890", noProxy: ["localhost"], useEnv: true }, {});
  const beforeNet = readFileSync(longNet, "utf8");
  const beforeKeys = readFileSync(longKeys, "utf8");

  // Commit-phase 2nd rename failure rolls back 1st file atomically.
  let renameCount = 0;
  assert.throws(
    () =>
      commitFilePair(
        [
          { path: longNet, content: '{"proxyUrl":"http://127.0.0.1:9000","noProxy":[],"useEnv":false}\n' },
          { path: longKeys, content: '{"url":"http://127.0.0.1:9000","username":"b","password":"p"}\n', mode: 0o600 },
        ],
        {
          rename(src, dst) {
            if (++renameCount === 2) throw Object.assign(new Error("boom"), { code: "EIO" });
            renameSync(src, dst);
          },
        },
      ),
    (err: Error) => !err.message.includes(longDir),
  );
  assert.equal(readFileSync(longNet, "utf8"), beforeNet);
  assert.equal(readFileSync(longKeys, "utf8"), beforeKeys);

  // Commit-phase 2nd rm failure during Clear restores 1st deleted file cleanly even on 233-char basename.
  let rmCount = 0;
  assert.throws(() =>
    commitFilePair(
      [
        { path: longNet, content: undefined },
        { path: longKeys, content: undefined },
      ],
      {
        rm(target, opts) {
          if (++rmCount === 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
          rmSync(target, opts);
        },
      },
    ),
  );
  assert.equal(readFileSync(longNet, "utf8"), beforeNet);
  assert.equal(readFileSync(longKeys, "utf8"), beforeKeys);
  assert.equal(readdirSync(longDir).some((f) => f.startsWith(".covel-bak-") || f.startsWith(".covel-tmp-")), false);

  // 4. Parent path is a regular file -> path-free error (no absolute path in HTTP response).
  const fileParentDir = tempDir(t);
  const fileAsDir = join(fileParentDir, "not-a-dir");
  writeFileSync(fileAsDir, "plain");
  const badModelsPath = join(fileAsDir, "models.json");
  assert.throws(
    () => saveNetwork(badModelsPath, { proxyUrl: "http://127.0.0.1:7890", noProxy: [], useEnv: true }, {}),
    (err: Error) => !err.message.includes(fileParentDir),
  );
});

test("407 proxy body and provider error scrubbing, invalid env proxy, NO_PROXY resilience, abortable body, and clean TLS close", async (t) => {
  const dir = tempDir(t);
  const modelsPath = join(dir, "models.json");

  // 1. Proxy returning 407 JSON echoing username NEVER leaks username in testModelConnection().error.
  const leakyProxy = http.createServer((req, res) => {
    req.resume();
    res.writeHead(407, { "content-type": "application/json" }).end(JSON.stringify({ error: "Denied user SecretProxyUser99" }));
  });
  const leakyPort = await listen(leakyProxy);
  t.after(() => closeServer(leakyProxy));

  saveModels(modelsPath, {
    providers: [{ name: "oa", type: "openai-compatible", url: "http://127.0.0.1:9/v1", apiKey: "oa-key" }],
    text: { default: "oa/m1" },
  });
  saveNetwork(modelsPath, { proxyUrl: `http://SecretProxyUser99:SecretProxyPass88@127.0.0.1:${leakyPort}`, noProxy: [], useEnv: false }, {});
  const conn = await testModelConnection(modelsPath, { provider: "oa", model: "m1" });
  assert.equal(conn.ok, false);
  if (!conn.ok) {
    assert.match(conn.error, /407/);
    assert.doesNotMatch(conn.error, /SecretProxyUser99|SecretProxyPass88/);
  }

  // Upstream provider 401 echoing proxy username is also scrubbed by testModelConnection's proxy scrubber.
  const echoProv = http.createServer((req, res) => { req.resume(); res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "bad proxy SecretProxyUser99" } })); });
  const echoProvPort = await listen(echoProv);
  t.after(() => closeServer(echoProv));
  const okProxy = await startMockProxy(t);
  saveModels(modelsPath, {
    providers: [{ name: "oa", type: "openai-compatible", url: `http://127.0.0.1:${echoProvPort}/v1`, apiKey: "oa-key" }],
    text: { default: "oa/m1" },
  });
  saveNetwork(modelsPath, { proxyUrl: `http://SecretProxyUser99:SecretProxyPass88@127.0.0.1:${okProxy.port}`, noProxy: [], useEnv: false }, {});
  const conn401 = await testModelConnection(modelsPath, { provider: "oa", model: "m1" });
  assert.equal(conn401.ok, false);
  if (!conn401.ok) assert.doesNotMatch(conn401.error, /SecretProxyUser99|SecretProxyPass88/);

  // 2. Per-entry NO_PROXY handles scoped IPv6 (fe80::1%eth0) without throwing, warns on truncation, and fails closed on invalid env proxy.
  const mixedEnv = {
    HTTP_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: "localhost,fe80::1%eth0,127.0.0.1,10.0.0.0/8,bad host",
  };
  const parsedEnv = readEnvProxy(mixedEnv);
  assert.deepEqual(parsedEnv?.noProxy, ["localhost", "127.0.0.1", "10.0.0.0/8"]);
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true }, mixedEnv);
  assert.match(describeNetwork(modelsPath, mixedEnv).envWarning ?? "", /Ignored 2/);
  assert.equal(createProxyScrubber(modelsPath, mixedEnv)("ok"), "ok");

  const badEnv = { HTTPS_PROXY: "http://proxy.test:99999", NO_PROXY: "localhost" };
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true }, badEnv);
  assert.match(describeNetwork(modelsPath, badEnv).envWarning ?? "", /HTTPS_PROXY/);
  assert.throws(() => readEffectiveProxy(modelsPath, badEnv), /HTTPS_PROXY/);

  // 64 env rules + 2 saved rules merge cleanly up to MAX_NO_PROXY and report truncated count in envWarning.
  const manyEnv = {
    HTTP_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: [...Array.from({ length: 64 }, (_, i) => `h${i}.example.test`), "extra.example.test"].join(","),
  };
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: ["custom1.test", "custom2.test"], useEnv: true }, manyEnv);
  const merged = readEffectiveProxy(modelsPath, manyEnv);
  assert.equal(merged?.noProxy.length, 64);
  assert.equal(merged?.noProxy[0], "custom1.test");
  assert.match(describeNetwork(modelsPath, manyEnv).envWarning ?? "", /Truncated 3/);

  // 3. AbortSignal cancels stalled ReadableStream & AsyncIterable promptly, handles rejecting/hanging cancel, and caps Blob/Buffer at 32 MiB.
  const proxyCfg = parseProxyUrl(`http://127.0.0.1:${leakyPort}`);
  const pFetch = createProxyFetch({ httpProxy: proxyCfg, httpsProxy: proxyCfg, noProxy: [] });

  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const ac1 = new AbortController();
  const rejectCancelStream = new ReadableStream<Uint8Array>({
    start() {},
    cancel() { return Promise.reject(new Error("cancel-boom")); },
  });
  const startMs = Date.now();
  setTimeout(() => ac1.abort(new Error("user-cancelled")), 20);
  await assert.rejects(pFetch("http://127.0.0.1:9/upload", { method: "POST", body: rejectCancelStream, signal: ac1.signal }));
  assert.ok(Date.now() - startMs < 500);

  // Oversized stream with hung cancel() rejects promptly without hanging.
  const hungCancelStream = new ReadableStream<Uint8Array>({
    pull(ctrl) { ctrl.enqueue(new Uint8Array(17 * 1024 * 1024)); },
    cancel() { return new Promise(() => {}); },
  });
  const overStart = Date.now();
  await assert.rejects(pFetch("http://127.0.0.1:9/upload", { method: "POST", body: hungCancelStream }), /buffer limit/);
  assert.ok(Date.now() - overStart < 500);

  // Stalled AsyncIterable aborts promptly.
  const ac2 = new AbortController();
  const stalledIter = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Uint8Array>>(() => {}), return: () => Promise.reject(new Error("iter-boom")) }) };
  const iterStart = Date.now();
  setTimeout(() => ac2.abort(new Error("iter-abort")), 20);
  await assert.rejects(pFetch("http://127.0.0.1:9/upload", { method: "POST", body: stalledIter as unknown as BodyInit, signal: ac2.signal }));
  assert.ok(Date.now() - iterStart < 500);

  // Uniform 32 MiB cap enforced on Blob, string, single-chunk stream, and AsyncIterable BEFORE allocating/copying buffers.
  const overLimitBytes = 32 * 1024 * 1024 + 1;
  const bigBlob = new Blob([new Uint8Array(overLimitBytes)]);
  await assert.rejects(pFetch("http://127.0.0.1:9/upload", { method: "POST", body: bigBlob }), /buffer limit/);

  const bigStr = "a".repeat(overLimitBytes);
  const strBefore = process.memoryUsage().arrayBuffers;
  await assert.rejects(pFetch("http://127.0.0.1:9/upload", { method: "POST", body: bigStr }), /buffer limit/);
  assert.ok(process.memoryUsage().arrayBuffers - strBefore < 1024 * 1024, "oversized string must reject before allocating a Buffer");

  const bigChunk = new Uint8Array(overLimitBytes);
  const streamBefore = process.memoryUsage().arrayBuffers;
  const singleChunkStream = new ReadableStream<Uint8Array>({
    start(ctrl) { ctrl.enqueue(bigChunk); ctrl.close(); },
  });
  await assert.rejects(pFetch("http://127.0.0.1:9/upload", { method: "POST", body: singleChunkStream }), /buffer limit/);
  assert.ok(process.memoryUsage().arrayBuffers - streamBefore < 1024 * 1024, "oversized stream chunk must reject before copying");

  const iterBefore = process.memoryUsage().arrayBuffers;
  const singleChunkIter = (async function* () { yield bigChunk; })();
  await assert.rejects(pFetch("http://127.0.0.1:9/upload", { method: "POST", body: singleChunkIter as unknown as BodyInit }), /buffer limit/);
  assert.ok(process.memoryUsage().arrayBuffers - iterBefore < 1024 * 1024, "oversized AsyncIterable chunk must reject before copying");

  // Deterministic pre-copy verification on readBodyBuffer (zero Buffer.from allocations on rejection, plus UTF-8 byte length & multi-chunk checks).
  let bufferFromCalls = 0;
  const origBufferFrom = Buffer.from;
  Buffer.from = ((...args: Parameters<typeof Buffer.from>) => {
    bufferFromCalls++;
    return origBufferFrom(...args);
  }) as typeof Buffer.from;
  try {
    const onLimit = () => new TypeError("limit");
    // Multi-byte UTF-8: 6 chars = 12 bytes > 10 byte limit.
    await assert.rejects(readBodyBuffer("é".repeat(6), 10, { onLimit }), /limit/);
    await assert.rejects(readBodyBuffer(new Uint8Array(11), 10, { onLimit }), /limit/);
    await assert.rejects(readBodyBuffer(new ArrayBuffer(11), 10, { onLimit }), /limit/);
    await assert.rejects(
      readBodyBuffer(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(11)); c.close(); } }), 10, { onLimit }),
      /limit/,
    );
    await assert.rejects(
      readBodyBuffer((async function* () { yield new Uint8Array(11); })(), 10, { onLimit }),
      /limit/,
    );
    assert.equal(bufferFromCalls, 0, "over-limit string, ArrayBuffer/View, stream, and AsyncIterable must never allocate via Buffer.from");

    // Multi-chunk stream copies chunk 1 (6 bytes) once, then rejects chunk 2 (5 bytes > remaining 4) before copying chunk 2.
    await assert.rejects(
      readBodyBuffer(
        new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new Uint8Array(6)); c.enqueue(new Uint8Array(5)); c.close(); },
        }),
        10,
        { onLimit },
      ),
      /limit/,
    );
    assert.equal(bufferFromCalls, 1, "second chunk exceeding remaining budget must reject before copying");
  } finally {
    Buffer.from = origBufferFrom;
  }

  // Uint16Array chunk preserves all raw bytes rather than truncating elements.
  const u16 = new Uint16Array([0x1234, 0x5678]);
  const readU16 = await readBodyBuffer(
    new ReadableStream<Uint8Array>({ start(c) { c.enqueue(u16 as unknown as Uint8Array); c.close(); } }),
    16,
    { onLimit: () => new TypeError("limit") },
  );
  assert.deepEqual(readU16, Buffer.from(u16.buffer, u16.byteOffset, u16.byteLength));

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(unhandled, 0, "cancel() rejections must never trigger unhandledRejection");

  // 3b. HTTP 303 preserves HEAD method on directOnly transport.
  const methodsSeen: string[] = [];
  const headSrv = http.createServer((req, res) => {
    methodsSeen.push(`${req.method}:${req.url}`);
    if (req.url === "/jump") { res.writeHead(303, { location: "/land" }).end(); return; }
    res.writeHead(200).end();
  });
  const headPort = await listen(headSrv);
  t.after(() => closeServer(headSrv));
  const directOnlyFetch = createProxyFetch({ noProxy: [], directOnly: true });
  const headRes = await directOnlyFetch(`http://127.0.0.1:${headPort}/jump`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.deepEqual(methodsSeen, ["HEAD:/jump", "HEAD:/land"]);

  // 3c. Demo/model-free createProgram works even when HTTPS_PROXY env var is invalid.
  const demoDir = tempDir(t);
  const prevHttps = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://proxy.test:99999";
  try {
    const prog = await createProgram({ games: ":memory:", packs: join(demoDir, "packs"), models: join(demoDir, "missing-models.json") });
    t.after(() => prog.close());
    const world = await loadWorld(mistHarbourFolder, "en");
    const g = await prog.kernel.create({ id: "demo-env", ...world.start, first: undefined });
    assert.equal((await g.call("main@1/respond", { text: "Look at the dock" })).ok, true);
  } finally {
    if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttps;
  }

  // 4. Clean socket close mid-TLS handshake fast-fails via tlsSock.once("close") guard.
  const dropSockets = new Set<net.Socket>();
  const dropProxy = http.createServer();
  dropProxy.on("connect", (_req, sock) => {
    dropSockets.add(sock as net.Socket);
    sock.once("close", () => dropSockets.delete(sock as net.Socket));
    sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    setTimeout(() => sock.end(), 15);
  });
  const dropPort = await listen(dropProxy);
  t.after(async () => { for (const s of dropSockets) s.destroy(); await closeServer(dropProxy); });
  const dropCfg = parseProxyUrl(`http://127.0.0.1:${dropPort}`);
  const dropFetch = createProxyFetch({ httpProxy: dropCfg, httpsProxy: dropCfg, noProxy: [] });
  await assert.rejects(dropFetch("https://127.0.0.1:4443/v1"), /disconnected|closed|handshake|ECONNRESET|socket hang up/i);

  // 5. Subprocess with NODE_USE_ENV_PROXY=1: useEnv:false and NO_PROXY bypass never hit env proxy.
  let envProxyHits = 0;
  const envProxy = http.createServer((req, res) => { envProxyHits++; req.resume(); res.writeHead(502).end("proxy-hit"); });
  const envProxyPort = await listen(envProxy);
  t.after(() => closeServer(envProxy));
  const directTarget = http.createServer((_req, res) => res.writeHead(200).end("direct-child-ok"));
  const directPort = await listen(directTarget);
  t.after(() => closeServer(directTarget));

  const subDir = tempDir(t);
  const subModels = join(subDir, "models.json");
  saveNetwork(subModels, { proxyUrl: "", noProxy: [], useEnv: false }, {});
  const runChild = (envExtra: Record<string, string>) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { resolveProxyFetch } from "./cli/proxy.ts";
           const f = resolveProxyFetch(${JSON.stringify(subModels)}) ?? fetch;
           const r = await f(${JSON.stringify(`http://127.0.0.1:${directPort}/ok`)});
           console.log(await r.text());`,
        ],
        {
          cwd: join(import.meta.dirname, ".."),
          env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: `http://127.0.0.1:${envProxyPort}`, ...envExtra },
          encoding: "utf8",
        },
        (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve({ stdout, stderr })),
      );
    });
  // Case A: useEnv: false ignores HTTP_PROXY even under NODE_USE_ENV_PROXY=1.
  assert.equal((await runChild({ NO_PROXY: "" })).stdout.trim(), "direct-child-ok");
  // Case B: useEnv: true with NO_PROXY=127.0.0.1 also bypasses HTTP_PROXY under NODE_USE_ENV_PROXY=1.
  saveNetwork(subModels, { proxyUrl: "", noProxy: ["127.0.0.1"], useEnv: true }, {});
  assert.equal((await runChild({ NO_PROXY: "" })).stdout.trim(), "direct-child-ok");
  assert.equal(envProxyHits, 0);
});
