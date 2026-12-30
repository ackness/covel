import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { join } from "node:path";
import test from "node:test";
import { createKernel } from "#kernel";
import { readBodyBuffer } from "../cli/host-io.ts";
import { saveModels, testModelConnection } from "../cli/models.ts";
import { findPacks } from "../cli/packs.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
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
  resolveProxyFetch,
  saveNetwork,
  scrubProxySecrets,
  shouldBypassProxy,
} from "../cli/proxy.ts";
import { models } from "../plugins/models/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup, closeHttp } from "./cleanup.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { runCli, startMockHttp, startWeb, tempDir } from "./http-harness.ts";

async function listen(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

/** Local HTTP + CONNECT mock proxy recording forwarded HTTP requests and CONNECT tunnels. */
async function startMockProxy(t: test.TestContext, opts: { requireAuth?: string; rejectConnectStatus?: number } = {}) {
  const seenHttp: { url: string; method: string; proxyAuth?: string }[] = [];
  const seenConnect: { authority: string; proxyAuth?: string }[] = [];
  const sockets = new Set<net.Socket>();
  const track = (s: net.Socket) => { sockets.add(s); s.once("close", () => sockets.delete(s)); };
  const server = http.createServer((req, res) => {
    const proxyAuth = req.headers["proxy-authorization"];
    seenHttp.push({ url: req.url ?? "", method: req.method ?? "GET", proxyAuth });
    if (opts.requireAuth && proxyAuth !== opts.requireAuth) { res.writeHead(407, { "proxy-authenticate": 'Basic realm="MockProxy"' }).end("Proxy auth required"); return; }
    const target = new URL(req.url ?? "");
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && k !== "proxy-authorization" && k !== "proxy-connection") headers[k] = v;
    const up = http.request({ hostname: target.hostname, port: target.port || 80, path: `${target.pathname}${target.search}`, method: req.method, headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    up.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end(e.message); });
    req.pipe(up);
  });
  server.on("connect", (req, sock, head) => {
    track(sock as net.Socket);
    const proxyAuth = req.headers["proxy-authorization"];
    seenConnect.push({ authority: req.url ?? "", proxyAuth });
    if (opts.rejectConnectStatus) { sock.write(`HTTP/1.1 ${opts.rejectConnectStatus} Rejected\r\n\r\n`); sock.destroy(); return; }
    if (opts.requireAuth && proxyAuth !== opts.requireAuth) { sock.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); sock.destroy(); return; }
    const [h, p] = (req.url ?? "").split(":");
    const up = net.connect(Number(p), h!, () => { sock.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) up.write(head); up.pipe(sock); sock.pipe(up); });
    track(up);
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  });
  const port = await listen(server);
  t.after(async () => { for (const s of sockets) s.destroy(); await closeHttp(server); });
  return { port, url: `http://127.0.0.1:${port}`, seenHttp, seenConnect };
}

test("proxy URL/NO_PROXY validation, scrubbing, 0600 credential persistence, symlinks, atomic commit/rollback, and /network API", async (t) => {
  assert.deepEqual(parseProxyUrl("http://127.0.0.1:7890/"), { origin: "http://127.0.0.1:7890", protocol: "http:", hostname: "127.0.0.1", port: 7890 });
  assert.deepEqual(parseProxyUrl("http://[::1]:7890"), { origin: "http://[::1]:7890", protocol: "http:", hostname: "::1", port: 7890 });
  const creds = parseProxyUrl("https://alice:p%40ss:word@proxy.example.test:8443");
  assert.deepEqual([creds.origin, creds.username, creds.password], ["https://proxy.example.test:8443", "alice", "p@ss:word"]);
  for (const bad of ["", "file:///etc/passwd", "javascript:alert(1)", "socks5://127.0.0.1:1080", "http://proxy.example:8080/path", "http://proxy.example:8080?x=1", "http://proxy.example:8080#frag", "http://proxy.example:8080\r\nX: 1", "http://user%3Acolon:pass@proxy.example:8080"]) {
    assert.throws(() => parseProxyUrl(bad), bad);
  }
  for (const badRule of ["bad host", "a/b", "host\r\ninject", "user@host", "[::1]bad", "[::1]:", "[::1]:99999", "example.com:", "example.com:0"]) {
    assert.throws(() => parseNoProxy([badRule]), badRule);
  }
  const rules = ["localhost", "127.0.0.1", "10.0.0.0/8", ".internal.test", "api.example.test:8443", "[0:0:0:0:0:0:0:1]:80", "[::1]:8080"];
  for (const [u, exp] of [["http://localhost:3000/v1", true], ["http://127.0.0.1:9000/v1", true], ["http://10.42.1.7:8080/v1", true], ["http://11.0.0.1/v1", false], ["https://sub.internal.test/v1", true], ["https://internal.test/v1", true], ["https://evil-internal.test/v1", false], ["https://api.example.test:8443/v1", true], ["https://api.example.test:443/v1", false], ["http://[::1]/x", true], ["http://[::1]:8080/x", true], ["http://[::1]:9090/x", false]] as const) {
    assert.equal(shouldBypassProxy(new URL(u), rules), exp, u);
  }
  assert.equal(shouldBypassProxy(new URL("https://any.example/"), ["*"]), true);
  assert.equal(scrubProxySecrets("connect http://alice:S3cr3t@proxy:8080?password=pw2 Proxy-Authorization: Basic dG9rZW4= rawTok", ["rawTok"]), "connect http://***@proxy:8080?password=*** Proxy-Authorization: Basic *** ***");

  // Persistence: 0600, origin binding, clearAuth, env fallback, symlinks, >256 username, corrupt recovery, atomic commitFilePair.
  const dir = await tempDir(t, "covel-proxy-");
  const modelsPath = join(dir, "models.json");
  const view = saveNetwork(modelsPath, { proxyUrl: "http://alice:SecretPass42@127.0.0.1:7890", noProxy: ["localhost", "127.0.0.1", "localhost"], useEnv: false }, {});
  assert.deepEqual(view, { proxyUrl: "http://127.0.0.1:7890", noProxy: ["localhost", "127.0.0.1"], useEnv: false, hasAuth: true, effectiveSource: "config" });
  assert.doesNotMatch(JSON.stringify(view) + readFileSync(networkPathOf(modelsPath), "utf8"), /alice|SecretPass42/);
  if (process.platform !== "win32") assert.equal(statSync(networkKeysPathOf(modelsPath)).mode & 0o777, 0o600);
  assert.equal(saveNetwork(modelsPath, { proxyUrl: "http://127.0.0.1:7890", noProxy: [".corp"], useEnv: true }, {}).hasAuth, true);
  assert.throws(() => saveNetwork(modelsPath, { proxyUrl: `http://${"a".repeat(257)}:pw@127.0.0.1:8888`, noProxy: [], useEnv: true }, {}), { code: "invalid_input" });
  assert.equal(describeNetwork(modelsPath, {}).hasAuth, true);

  assert.equal(saveNetwork(modelsPath, { proxyUrl: "http://127.0.0.1:7891", noProxy: [], useEnv: true }, {}).hasAuth, false);
  assert.equal(existsSync(networkKeysPathOf(modelsPath)), false);
  saveNetwork(modelsPath, { proxyUrl: "http://127.0.0.1:7891", noProxy: [], useEnv: true, username: "bob", password: "pw" }, {});
  assert.equal(saveNetwork(modelsPath, { proxyUrl: "http://127.0.0.1:7891", noProxy: [], useEnv: true, clearAuth: true }, {}).hasAuth, false);
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true, clearAuth: true }, {});
  assert.deepEqual([existsSync(networkPathOf(modelsPath)), existsSync(networkKeysPathOf(modelsPath))], [false, false]);

  const env = { HTTPS_PROXY: "http://envuser:EnvSecret@127.0.0.1:9999", NO_PROXY: ".local" };
  assert.equal(readEffectiveProxy(undefined, env)?.httpsProxy?.password, "EnvSecret");
  const envView = describeNetwork(modelsPath, env);
  assert.equal(envView.effectiveSource === "env" && envView.envProxy === "http://127.0.0.1:9999" && !/envuser|EnvSecret/.test(JSON.stringify(envView)), true);
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: false }, env);
  assert.deepEqual([readEffectiveProxy(modelsPath, env)?.directOnly, readEffectiveProxy(modelsPath, env)?.httpsProxy], [true, undefined]);

  // Corrupt keys/noProxy/network.json warn & allow Clear; symlinks & file-as-dir refuse without host paths.
  for (const [file, content, throwsEffective] of [
    [networkKeysPathOf(modelsPath), "{corrupt", false],
    [networkPathOf(modelsPath), JSON.stringify({ proxyUrl: "http://127.0.0.1:7890", noProxy: ["[::1]:"], useEnv: true }), true],
    [networkPathOf(modelsPath), "{bad", true],
  ] as const) {
    writeFileSync(file, content);
    assert.match(describeNetwork(modelsPath, {}).envWarning ?? "", /invalid/i);
    if (throwsEffective) assert.throws(() => readEffectiveProxy(modelsPath, {}));
    assert.equal(saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true, clearAuth: true }, {}).proxyUrl, "");
  }
  const symDir = await tempDir(t, "covel-sym-");
  writeFileSync(join(symDir, "real.json"), "{}");
  symlinkSync(join(symDir, "real.json"), networkPathOf(join(symDir, "models.json")));
  assert.throws(() => saveNetwork(join(symDir, "models.json"), { proxyUrl: "http://127.0.0.1:7890", noProxy: [], useEnv: true }), (e: Error) => !e.message.includes(symDir));
  const fileAsDir = join(symDir, "not-a-dir");
  writeFileSync(fileAsDir, "plain");
  assert.throws(() => saveNetwork(join(fileAsDir, "models.json"), { proxyUrl: "http://127.0.0.1:7890", noProxy: [], useEnv: true }, {}), (e: Error) => !e.message.includes(symDir));

  // Two-file atomic commit & rollback on 233-char POSIX (165 on win32) basename.
  const longDir = await tempDir(t, "covel-long-");
  const longModels = join(longDir, `${"m".repeat(process.platform === "win32" ? 160 : 228)}.json`);
  const longNet = networkPathOf(longModels), longKeys = networkKeysPathOf(longModels);
  saveNetwork(longModels, { proxyUrl: "http://alice:KeepPass@127.0.0.1:7890", noProxy: ["localhost"], useEnv: true }, {});
  const beforeNet = readFileSync(longNet, "utf8"), beforeKeys = readFileSync(longKeys, "utf8");
  let renameCount = 0, rmCount = 0;
  assert.throws(() => commitFilePair([{ path: longNet, content: '{"proxyUrl":"http://127.0.0.1:9000","noProxy":[],"useEnv":false}\n' }, { path: longKeys, content: '{"url":"http://127.0.0.1:9000","username":"b","password":"p"}\n', mode: 0o600 }], { rename(s, d) { if (++renameCount === 2) throw Object.assign(new Error("boom"), { code: "EIO" }); renameSync(s, d); } }), (e: Error) => !e.message.includes(longDir));
  assert.deepEqual([readFileSync(longNet, "utf8"), readFileSync(longKeys, "utf8")], [beforeNet, beforeKeys]);
  assert.throws(() => commitFilePair([{ path: longNet, content: undefined }, { path: longKeys, content: undefined }], { rm(target, o) { if (++rmCount === 2) throw Object.assign(new Error("busy"), { code: "EBUSY" }); rmSync(target, o); } }));
  assert.deepEqual([readFileSync(longNet, "utf8"), readFileSync(longKeys, "utf8"), readdirSync(longDir).some((f) => f.startsWith(".covel-"))], [beforeNet, beforeKeys, false]);

  // Web /network endpoint: save/get without creds, bad scheme 400, CSRF 403, no-modelsPath read-only 403 & no env leak.
  const packs = findPacks({ packs: join(dir, "packs") });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:")] });
  const web = await startWeb(t, { kernel, hasModel: false, modelsPath, packs });
  const savedWeb = await web.post("/network", { proxyUrl: "http://tokUser:TopSecret77@127.0.0.1:7890", noProxy: ["localhost"], useEnv: false });
  assert.equal(savedWeb.status === 200 && !/tokUser|TopSecret77/.test(savedWeb.text) && savedWeb.body.network.hasAuth === true, true);
  assert.equal(!(await web.get("/network")).text.includes("TopSecret77") && (await web.get("/network")).body.proxyUrl === "http://127.0.0.1:7890", true);
  const badWeb = await web.post("/network", { proxyUrl: "socks5://u:NeverEchoMe@127.0.0.1:1080", noProxy: [], useEnv: true });
  assert.equal(badWeb.status === 400 && !badWeb.text.includes("NeverEchoMe"), true);
  assert.equal((await web.post("/network", { proxyUrl: "", noProxy: [], useEnv: true }, { "sec-fetch-site": "cross-site" })).status, 403);

  const prevProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://hostenv:secret@127.0.0.1:9999";
  t.after(() => { if (prevProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevProxy; });
  const ro = await startWeb(t, { kernel, hasModel: false, packs });
  assert.deepEqual([(await ro.get("/network")).body.effectiveSource, (await ro.get("/network")).body.envProxy, (await ro.post("/network", { proxyUrl: "http://127.0.0.1:7890", noProxy: [], useEnv: true })).status], ["none", undefined, 403]);
});

test("AI SDK providers, redirects, CONNECT TLS, outer proxy SNI, and dual-cert verification", async (t) => {
  const dir = await tempDir(t, "covel-proxy-ai-");
  const modelsPath = join(dir, "models.json");
  const expectedProxyAuth = `Basic ${Buffer.from("proxyuser:ProxyPass99").toString("base64")}`;
  const proxy = await startMockProxy(t, { requireAuth: expectedProxyAuth });

  // 1. OpenAI-compatible, Anthropic, Google, and testModelConnection route through authenticated proxy.
  const providerHits: { path: string; hasProxyAuth: boolean }[] = [];
  const prov = await startMockHttp(t, (req, res, raw) => {
    const path = req.url ?? "";
    providerHits.push({ path, hasProxyAuth: "proxy-authorization" in req.headers });
    const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    if (path.includes("/chat/completions")) {
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "via-openai-proxy" } }] })}\n\ndata: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
      }
      return;
    }
    if (path.includes("/messages")) {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 4, output_tokens: 0 } } })}\n\n` +
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "via-anthropic-proxy" } })}\n\n` +
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      );
      return;
    }
    if (path.includes(":streamGenerateContent") || path.includes(":generateContent")) {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "via-google-proxy" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } })}\n\n`);
      return;
    }
    res.writeHead(404).end();
  });
  const baseUrl = `${prov.url}/v1`;
  saveModels(modelsPath, {
    providers: [{ name: "oa", type: "openai-compatible", url: baseUrl, apiKey: "oa-secret" }, { name: "an", type: "anthropic", url: baseUrl, apiKey: "an-secret" }, { name: "gg", type: "google", url: baseUrl, apiKey: "gg-secret" }],
    text: { default: "oa/m1", narrate: "an/claude-test", judge: "gg/gemini-test" },
  });
  saveNetwork(modelsPath, { proxyUrl: `http://proxyuser:ProxyPass99@127.0.0.1:${proxy.port}`, noProxy: [], useEnv: false });
  assert.equal((await testModelConnection(modelsPath, { provider: "oa", model: "m1" })).ok, true);

  const plugin = models(() => ({
    config: JSON.parse(readFileSync(modelsPath, "utf8")),
    keys: { oa: { url: baseUrl, key: "oa-secret" }, an: { url: baseUrl, key: "an-secret", type: "anthropic" }, gg: { url: baseUrl, key: "gg-secret", type: "google" } },
    fetch: resolveProxyFetch(modelsPath),
  }));
  const textFn = plugin.provides.get("model@1")!.methods.text!;
  const ctx = { signal: new AbortController().signal, preview: async () => {} };
  assert.deepEqual(
    await Promise.all(["default", "narrate", "judge"].map((purpose) => textFn({ purpose, messages: [{ role: "user", text: "hi" }], tools: [], preview: false }, ctx).then((r: any) => r.text))),
    ["via-openai-proxy", "via-anthropic-proxy", "via-google-proxy"],
  );
  assert.equal(proxy.seenHttp.length === 4 && proxy.seenHttp.every((h) => h.proxyAuth === expectedProxyAuth), true);
  assert.equal(providerHits.length === 4 && providerHits.every((h) => !h.hasProxyAuth), true);

  // 2. Unified redirect loop: direct->307->proxy, proxy->direct->proxy, cross-origin secret strip, file:// refusal, noProxy bypass, CONNECT 407 scrub.
  const redirProxy = await startMockProxy(t);
  let bBody = "", bAuth: string | undefined, bKey: string | undefined, cAuth: string | undefined;
  const tC = await startMockHttp(t, (req, res) => { cAuth = req.headers.authorization; res.writeHead(200).end("final-c"); });
  let portA = 0;
  const tB = await startMockHttp(t, (req, res, buf) => {
    bAuth = req.headers.authorization; bKey = req.headers["x-api-key"] as string | undefined; bBody = buf.toString("utf8");
    if (req.url === "/hop-direct") { res.writeHead(302, { location: `http://127.0.0.1:${portA}/to-c` }).end(); return; }
    res.writeHead(200).end(`b:${req.method}:${bBody}`);
  });
  const tA = await startMockHttp(t, (req, res) => {
    if (req.url === "/direct-307") { res.writeHead(307, { location: `${tB.url}/echo` }).end(); return; }
    if (req.url === "/bad-redirect") { res.writeHead(302, { location: "file:///etc/passwd" }).end(); return; }
    if (req.url === "/to-c") { res.writeHead(302, { location: `${tC.url}/done` }).end(); return; }
    res.writeHead(200).end("ok-a");
  });
  portA = tA.port;

  const rCfg = parseProxyUrl(redirProxy.url);
  const pFetch = createProxyFetch({ httpProxy: rCfg, httpsProxy: rCfg, noProxy: [`127.0.0.1:${portA}`] });
  assert.equal(await (await pFetch(`${tA.url}/direct-307`, { method: "POST", headers: { authorization: "Bearer s1", "x-api-key": "k1", "content-type": "text/plain" }, body: "payload-307" })).text(), "b:POST:payload-307");
  assert.deepEqual([bBody, bAuth, bKey, redirProxy.seenHttp.length], ["payload-307", undefined, undefined, 1]);
  assert.equal(await (await pFetch(`${tA.url}/ok`)).text(), "ok-a");
  assert.equal(redirProxy.seenHttp.length, 1);
  await assert.rejects(pFetch(`${tA.url}/bad-redirect`), /unsupported protocol/);
  assert.equal(await (await pFetch(`${tB.url}/hop-direct`, { headers: { authorization: "Bearer s2" } })).text(), "final-c");
  assert.deepEqual([cAuth, redirProxy.seenHttp.length], [undefined, 3]);

  const rejProxy = await startMockProxy(t, { rejectConnectStatus: 407 });
  const rejCfg = parseProxyUrl(`http://u1:PassTunnel88@127.0.0.1:${rejProxy.port}`);
  await assert.rejects(createProxyFetch({ httpProxy: rejCfg, httpsProxy: rejCfg, noProxy: [] })("https://127.0.0.1:4443/v1"), (e: Error) => e.message.includes("407") && !/PassTunnel88|u1/.test(e.message));

  // 3. Real TLS over CONNECT + HTTPS outer proxy SNI (strictly "localhost" for DNS, [] for IP) + dual-cert TLS (distinct CNs proxy-ip/target-ip).
  const makeCert = (prefix: string, cn: string, san: string) => {
    const keyFile = join(dir, `${prefix}.key`), certFile = join(dir, `${prefix}.crt`);
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", `/CN=${cn}`, "-addext", `subjectAltName=${san}`], { stdio: "ignore" });
    return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
  };
  let proxyCert: { key: Buffer; cert: Buffer }, ipProxyCert: { key: Buffer; cert: Buffer }, targetCert: { key: Buffer; cert: Buffer };
  try {
    proxyCert = makeCert("proxy-dns", "localhost", "DNS:localhost");
    ipProxyCert = makeCert("proxy-ip", "proxy-ip", "IP:127.0.0.1");
    targetCert = makeCert("target-ip", "target-ip", "IP:127.0.0.1");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  let innerProxyAuth: string | undefined;
  const tlsTarget = https.createServer(targetCert, (req, res) => { innerProxyAuth = req.headers["proxy-authorization"]; res.writeHead(200).end("dual-tls-ok"); });
  const tlsPort = await listen(tlsTarget);
  t.after(() => closeHttp(tlsTarget));

  const authProxyCfg = parseProxyUrl(`http://proxyuser:ProxyPass99@127.0.0.1:${proxy.port}`);
  assert.equal(await (await createProxyFetch({ httpProxy: authProxyCfg, httpsProxy: authProxyCfg, noProxy: [] }, { tlsOptions: { ca: targetCert.cert } })(`https://127.0.0.1:${tlsPort}/s`)).text(), "dual-tls-ok");
  assert.equal(innerProxyAuth, undefined);

  const startHttpsProxy = async (creds: { key: Buffer; cert: Buffer }) => {
    const seenSni: string[] = [];
    const socks = new Set<net.Socket>();
    const track = (s: net.Socket) => { socks.add(s); s.once("close", () => socks.delete(s)); };
    const srv = https.createServer({ ...creds, SNICallback(name, cb) { seenSni.push(name); cb(null, undefined); } }, (req, res) => {
      const dest = new URL(req.url ?? "");
      const up = http.request({ host: dest.hostname, port: dest.port || 80, path: `${dest.pathname}${dest.search}`, method: req.method, headers: { host: dest.host } }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
      req.pipe(up);
    });
    srv.on("connect", (req, sock, head) => {
      track(sock as net.Socket);
      const [h, p] = (req.url ?? "").split(":");
      const up = net.connect(Number(p), h!, () => { sock.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) up.write(head); up.pipe(sock); sock.pipe(up); });
      track(up); up.on("error", () => sock.destroy()); sock.on("error", () => up.destroy());
    });
    const port = await listen(srv);
    t.after(async () => { for (const s of socks) s.destroy(); await closeHttp(srv); });
    return { port, seenSni };
  };
  const dnsProxy = await startHttpsProxy(proxyCert);
  const dnsCfg = parseProxyUrl(`https://localhost:${dnsProxy.port}`);
  const dnsFetch = createProxyFetch({ httpProxy: dnsCfg, httpsProxy: dnsCfg, noProxy: [] }, { tlsOptions: { ca: [proxyCert.cert, targetCert.cert] } });
  assert.equal(await (await dnsFetch(`${tA.url}/ok`)).text(), "ok-a");
  assert.equal(await (await dnsFetch(`https://127.0.0.1:${tlsPort}/s`)).text(), "dual-tls-ok");
  assert.deepEqual(dnsProxy.seenSni, ["localhost", "localhost"]);

  const ipProxy = await startHttpsProxy(ipProxyCert);
  const ipCfg = parseProxyUrl(`https://127.0.0.1:${ipProxy.port}`);
  assert.equal(await (await createProxyFetch({ httpProxy: ipCfg, httpsProxy: ipCfg, noProxy: [] }, { tlsOptions: { ca: [ipProxyCert.cert, targetCert.cert] } })(`https://127.0.0.1:${tlsPort}/s`)).text(), "dual-tls-ok");
  assert.deepEqual(ipProxy.seenSni, []);
});

test("407/401 scrubbing, NO_PROXY resilience, abortable & 32MiB pre-copy body caps, 303 HEAD, TLS drop, and NODE_USE_ENV_PROXY", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-proxy-sec-");
  const modelsPath = join(dir, "models.json");

  // 1. 407 JSON + 401 upstream echoing proxy username never leak in testModelConnection.
  const leaky = await startMockHttp(clean, (_req, res) => { res.writeHead(407, { "content-type": "application/json" }).end(JSON.stringify({ error: "Denied user SecretProxyUser99" })); });
  saveModels(modelsPath, { providers: [{ name: "oa", type: "openai-compatible", url: "http://127.0.0.1:9/v1", apiKey: "oa-key" }], text: { default: "oa/m1" } });
  saveNetwork(modelsPath, { proxyUrl: `http://SecretProxyUser99:SecretProxyPass88@127.0.0.1:${leaky.port}`, noProxy: [], useEnv: false }, {});
  const c407 = await testModelConnection(modelsPath, { provider: "oa", model: "m1" });
  assert.equal(!c407.ok && /407/.test(c407.error) && !/SecretProxyUser99|SecretProxyPass88/.test(c407.error), true);

  const echo401 = await startMockHttp(clean, (_req, res) => { res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "bad proxy SecretProxyUser99" } })); });
  const okProxy = await startMockProxy(t);
  saveModels(modelsPath, { providers: [{ name: "oa", type: "openai-compatible", url: `${echo401.url}/v1`, apiKey: "oa-key" }], text: { default: "oa/m1" } });
  saveNetwork(modelsPath, { proxyUrl: `http://SecretProxyUser99:SecretProxyPass88@127.0.0.1:${okProxy.port}`, noProxy: [], useEnv: false }, {});
  const c401 = await testModelConnection(modelsPath, { provider: "oa", model: "m1" });
  assert.equal(!c401.ok && !/SecretProxyUser99|SecretProxyPass88/.test(c401.error), true);

  // 2. Per-entry NO_PROXY (fe80::1%eth0), 64-entry truncation, and fail-closed invalid env proxy.
  const mixedEnv = { HTTP_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost,fe80::1%eth0,127.0.0.1,10.0.0.0/8,bad host" };
  assert.deepEqual(readEffectiveProxy(undefined, mixedEnv)?.noProxy, ["localhost", "127.0.0.1", "10.0.0.0/8"]);
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true }, mixedEnv);
  assert.match(describeNetwork(modelsPath, mixedEnv).envWarning ?? "", /Ignored 2/);
  assert.equal(createProxyScrubber(modelsPath, mixedEnv)("ok"), "ok");

  const badEnv = { HTTPS_PROXY: "http://proxy.test:99999", NO_PROXY: "localhost" };
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: [], useEnv: true }, badEnv);
  assert.match(describeNetwork(modelsPath, badEnv).envWarning ?? "", /HTTPS_PROXY/);
  assert.throws(() => readEffectiveProxy(modelsPath, badEnv), /HTTPS_PROXY/);

  const manyEnv = { HTTP_PROXY: "http://127.0.0.1:7890", NO_PROXY: [...Array.from({ length: 64 }, (_, i) => `h${i}.example.test`), "extra.example.test"].join(",") };
  saveNetwork(modelsPath, { proxyUrl: "", noProxy: ["custom1.test", "custom2.test"], useEnv: true }, manyEnv);
  const merged = readEffectiveProxy(modelsPath, manyEnv);
  assert.deepEqual([merged?.noProxy.length, merged?.noProxy[0]], [64, "custom1.test"]);
  assert.match(describeNetwork(modelsPath, manyEnv).envWarning ?? "", /Truncated 3/);

  // 3. Abortable streams/iterables + 32 MiB cap + deterministic zero-Buffer.from pre-copy check + Uint16Array.
  const pCfg = parseProxyUrl(`http://127.0.0.1:${leaky.port}`);
  const pFetch = createProxyFetch({ httpProxy: pCfg, httpsProxy: pCfg, noProxy: [] });
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const ac1 = new AbortController();
  setTimeout(() => ac1.abort(new Error("user-cancelled")), 20);
  await assert.rejects(pFetch("http://127.0.0.1:9/u", { method: "POST", body: new ReadableStream<Uint8Array>({ start() {}, cancel: () => Promise.reject(new Error("cancel-boom")) }), signal: ac1.signal }));
  await assert.rejects(pFetch("http://127.0.0.1:9/u", { method: "POST", body: new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(17 * 1024 * 1024)); }, cancel: () => new Promise(() => {}) }) }), /buffer limit/);
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(new Error("iter-abort")), 20);
  await assert.rejects(pFetch("http://127.0.0.1:9/u", { method: "POST", body: { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: () => Promise.reject(new Error("iter-boom")) }) } as unknown as BodyInit, signal: ac2.signal }));

  const over = 32 * 1024 * 1024 + 1;
  const bigChunk = new Uint8Array(over);
  for (const body of [new Blob([bigChunk]), "a".repeat(over), new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bigChunk); c.close(); } }), (async function* () { yield bigChunk; })() as unknown as BodyInit]) {
    await assert.rejects(pFetch("http://127.0.0.1:9/u", { method: "POST", body }), /buffer limit/);
  }

  let bufferFromCalls = 0;
  const origFrom = Buffer.from;
  Buffer.from = ((...args: Parameters<typeof Buffer.from>) => { bufferFromCalls++; return origFrom(...args); }) as typeof Buffer.from;
  try {
    const onLimit = () => new TypeError("limit");
    for (const input of ["\u00e9".repeat(6), new Uint8Array(11), new ArrayBuffer(11), new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(11)); c.close(); } }), (async function* () { yield new Uint8Array(11); })()]) {
      await assert.rejects(readBodyBuffer(input as BodyInit, 10, { onLimit }), /limit/);
    }
    assert.equal(bufferFromCalls, 0);
    await assert.rejects(readBodyBuffer(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(6)); c.enqueue(new Uint8Array(5)); c.close(); } }), 10, { onLimit }), /limit/);
    assert.equal(bufferFromCalls, 1);
  } finally {
    Buffer.from = origFrom;
  }
  const u16 = new Uint16Array([0x1234, 0x5678]);
  assert.deepEqual(await readBodyBuffer(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(u16 as unknown as Uint8Array); c.close(); } }), 16, { onLimit: () => new TypeError("limit") }), Buffer.from(u16.buffer, u16.byteOffset, u16.byteLength));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(unhandled, 0);

  // 4. 303 preserves HEAD on directOnly; demo createProgram ignores invalid HTTPS_PROXY; clean TLS drop fast-fails; NODE_USE_ENV_PROXY=1 bypasses env proxy.
  const methodsSeen: string[] = [];
  const headSrv = await startMockHttp(clean, (req, res) => { methodsSeen.push(`${req.method}:${req.url}`); if (req.url === "/jump") res.writeHead(303, { location: "/land" }).end(); else res.writeHead(200).end(); });
  assert.equal((await createProxyFetch({ noProxy: [], directOnly: true })(`${headSrv.url}/jump`, { method: "HEAD" })).status, 200);
  assert.deepEqual(methodsSeen, ["HEAD:/jump", "HEAD:/land"]);

  const prevHttps = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://proxy.test:99999";
  try {
    const prog = await createProgram({ games: ":memory:", packs: join(dir, "packs"), models: join(dir, "missing.json") });
    clean.add(() => prog.close());
    const g = await prog.kernel.create({ id: "demo-env", ...(await loadWorld(mistHarbourFolder, "en")).start, first: undefined });
    assert.equal((await g.call("main@1/respond", { text: "Look at the dock" })).ok, true);
  } finally {
    if (prevHttps === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevHttps;
  }

  const dropSockets = new Set<net.Socket>();
  const dropProxy = http.createServer();
  dropProxy.on("connect", (_req, sock) => { dropSockets.add(sock as net.Socket); sock.once("close", () => dropSockets.delete(sock as net.Socket)); sock.write("HTTP/1.1 200 Connection Established\r\n\r\n"); setTimeout(() => sock.end(), 15); });
  const dropPort = await listen(dropProxy);
  clean.add(async () => { for (const s of dropSockets) s.destroy(); await closeHttp(dropProxy); });
  const dropCfg = parseProxyUrl(`http://127.0.0.1:${dropPort}`);
  await assert.rejects(createProxyFetch({ httpProxy: dropCfg, httpsProxy: dropCfg, noProxy: [] })("https://127.0.0.1:4443/v1"), /disconnected|closed|handshake|ECONNRESET|socket hang up/i);

  let envProxyHits = 0;
  const envProxy = await startMockHttp(clean, (_req, res) => { envProxyHits++; res.writeHead(502).end("proxy-hit"); });
  const directTarget = await startMockHttp(clean, (_req, res) => { res.writeHead(200).end("direct-child-ok"); });
  const subModels = join(dir, "sub-models.json");
  const evalCode = `import { resolveProxyFetch } from "./cli/proxy.ts"; const f = resolveProxyFetch(${JSON.stringify(subModels)}) ?? fetch; console.log(await (await f(${JSON.stringify(`${directTarget.url}/ok`)})).text());`;
  const runChild = () => runCli(["--input-type=module", "-e", evalCode], { cwd: join(import.meta.dirname, ".."), env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: envProxy.url, NO_PROXY: "" } });
  saveNetwork(subModels, { proxyUrl: "", noProxy: [], useEnv: false }, {});
  assert.equal((await runChild()).stdout.trim(), "direct-child-ok");
  saveNetwork(subModels, { proxyUrl: "", noProxy: ["127.0.0.1"], useEnv: true }, {});
  assert.equal((await runChild()).stdout.trim(), "direct-child-ok");
  assert.equal(envProxyHits, 0);
});
