import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel } from "#kernel";
import { MAX_SPEECH_TEXT, speech } from "#contracts/speech";
import { generateSpeechAsset, saveModels } from "../cli/models.ts";
import { findPacks } from "../cli/packs.ts";
import { saveNetwork } from "../cli/proxy.ts";
import { readTexts } from "../cli/texts.ts";
import { assetsPlugin, createAssetStore } from "../plugins/assets/index.ts";
import { models, modelsSchema, synthesizeSpeech, testConnection } from "../plugins/models/index.ts";
import narrator from "../plugins/narrator/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";

/** Builds a valid 8 kHz 16-bit mono PCM WAV buffer with RIFF/WAVE headers. */
function makeWav(durationMs = 200): Buffer {
  const sampleRate = 8000;
  const numSamples = Math.max(8, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function startMockOpenAI(
  t: TestContext,
  handler: (req: { path: string; auth: string; body: Record<string, unknown> }) => { status?: number; contentType?: string; body: Buffer | string },
) {
  const requests: { path: string; auth: string; body: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const entry = {
      path: req.url ?? "/",
      auth: req.headers.authorization ?? "",
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
    requests.push(entry);
    const reply = handler(entry);
    res.writeHead(reply.status ?? 200, { "content-type": reply.contentType ?? "application/json" }).end(reply.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

test("openai provider schema allows default URL and isolates ambient OPENAI_API_KEY", async (t) => {
  assert.equal(modelsSchema.safeParse({ providers: { oai: { type: "openai" } }, text: { default: "oai/gpt-4o-mini", speech: "oai/tts-1" } }).success, true);

  process.env.OPENAI_API_KEY = "ambient-openai-must-not-leak";
  process.env.OPENAI_BASE_URL = "https://ambient.invalid/v1";
  t.after(() => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
  });

  const seen: { url: string; auth: string; body: Record<string, unknown> }[] = [];
  const wav = makeWav(100);
  const res = await synthesizeSpeech(
    { providers: { oai: { type: "openai" } }, text: { default: "oai/gpt-4o-mini", speech: "oai/tts-1" } },
    { text: "Lanterns glow on the pier.", voice: "nova", format: "wav" },
    {
      fetch: async (url, init) => {
        seen.push({
          url: String(url),
          auth: new Headers(init?.headers).get("authorization") ?? "",
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
      },
    },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "https://api.openai.com/v1/audio/speech");
  assert.equal(seen[0]!.auth, "Bearer");
  assert.deepEqual(seen[0]!.body, { model: "tts-1", input: "Lanterns glow on the pier.", voice: "nova", response_format: "wav" });
  assert.equal(res.model, "oai/tts-1");
  assert.equal(res.mime, "audio/wav");
  assert.equal(res.asset, undefined);
  assert.deepEqual(Buffer.from(res.audioBase64!, "base64"), wav);

  // Native openai provider also works for testConnection (/v1/responses) with key isolation.
  let connUrl = "";
  const conn = await testConnection({
    provider: "oai",
    type: "openai",
    model: "gpt-4o-mini",
    apiKey: "oai-conn-secret-123456",
    fetch: async (url) => {
      connUrl = String(url);
      return new Response(
        JSON.stringify({
          id: "resp_1",
          object: "response",
          created_at: 0,
          model: "gpt-4o-mini",
          status: "completed",
          output: [{ type: "message", id: "m1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "OK", annotations: [] }] }],
          usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(connUrl, "https://api.openai.com/v1/responses");
  assert.deepEqual(conn, { ok: true });
});

test("speech@1/speak stores validated audio in assets@1, supports openai and openai-compatible, and never runs automatically during turns", async (t) => {
  const wav = makeWav(150);
  const mock = await startMockOpenAI(t, ({ path }) => {
    if (path.endsWith("/chat/completions")) {
      return { contentType: "text/event-stream", body: sseChunk("The fog clears over the harbour.", "stop") + "data: [DONE]\n\n" };
    }
    if (path.endsWith("/audio/speech")) {
      return { contentType: "audio/wav", body: wav };
    }
    return { status: 404, body: JSON.stringify({ error: { message: "not found" } }) };
  });

  const store = createAssetStore(":memory:");
  const kernel = createKernel({
    texts: { "official.narrator": readTexts(join(import.meta.dirname, "../plugins/narrator/texts")) },
    plugins: [
      storageMemory(),
      assetsPlugin(store),
      models({
        providers: {
          chat: { type: "openai-compatible", url: mock.baseUrl },
          oai: { type: "openai", url: mock.baseUrl },
        },
        text: { default: "chat/demo-llm", speech: "oai/gpt-4o-mini-tts", localTts: "chat/kokoro-tts" },
      }),
      narrator,
    ],
  });

  const game = await kernel.create({
    id: "speech-turn-test",
    main: "official.narrator",
    plugins: ["official.narrator"],
    language: "en",
    settings: { "official.narrator": { world: "Harbour story." } },
    origin: { world: "test" },
  });

  // Normal narrative turns must NEVER trigger automatic speech requests.
  const turn = await game.call("main@1/respond", { text: "Look toward the bell tower." });
  assert.equal(turn.ok, true);
  assert.equal(mock.requests.filter((r) => r.path.endsWith("/audio/speech")).length, 0);

  // Explicit speech@1/speak calls through OpenAI provider and persists via assets@1.
  const spoken = await game.call(speech.methods.speak ? "speech@1/speak" : "", {
    text: "The fog clears over the harbour.",
    voice: "shimmer",
    format: "wav",
  });
  assert.equal(spoken.ok, true);
  const out = spoken.value as { model: string; mime: string; asset?: string; audioBase64?: string };
  assert.equal(out.model, "oai/gpt-4o-mini-tts");
  assert.equal(out.mime, "audio/wav");
  assert.match(out.asset ?? "", /^asset-[a-z0-9]+$/);
  assert.equal(out.audioBase64, undefined);
  const blob = store.read(out.asset!);
  assert.ok(blob);
  assert.equal(blob.info.status, "ready");
  assert.equal(blob.info.mime, "audio/wav");
  assert.deepEqual(blob.bytes, wav);

  // Explicit speech@1/speak also works on openai-compatible custom TTS endpoints.
  const compat = await game.call("speech@1/speak", { text: "Bell rings twice.", format: "wav", purpose: "localTts" });
  assert.equal(compat.ok, true);
  const compatOut = compat.value as { model: string; asset?: string };
  assert.equal(compatOut.model, "chat/kokoro-tts");
  assert.equal(store.info(compatOut.asset!)?.status, "ready");

  const speechCalls = mock.requests.filter((r) => r.path.endsWith("/audio/speech"));
  assert.equal(speechCalls.length, 2);
  assert.equal(speechCalls[0]!.body.model, "gpt-4o-mini-tts");
  assert.equal(speechCalls[0]!.body.voice, "shimmer");
  assert.equal(speechCalls[1]!.body.model, "kokoro-tts");
});

test("speech rejects missing speech role, unsupported providers, bogus audio bytes, and scrubs keys/proxy secrets", async (t) => {
  let hits = 0;
  const store = createAssetStore(":memory:");

  // Missing speech role refuses cleanly (even with explicit purpose: "default") without falling back or reserving an asset.
  for (const purpose of ["speech", "default"]) {
    await assert.rejects(
      synthesizeSpeech(
        { providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/gpt-4o-mini" } },
        { text: "Should not run.", purpose },
        { assets: store, fetch: async () => { hits++; return new Response(); } },
      ),
      (error: { code?: string; message?: string }) => error.code === "unavailable" && /No model is configured for "speech"/.test(error.message ?? ""),
    );
  }
  assert.equal(hits, 0);
  assert.equal(store.list().items.length, 0);

  // Unsupported provider type (anthropic/google) refuses cleanly with zero calls or assets.
  for (const type of ["anthropic", "google"] as const) {
    await assert.rejects(
      synthesizeSpeech(
        { providers: { p: { type } }, text: { default: "p/m", speech: "p/tts" } },
        { text: "Hello" },
        { assets: store, fetch: async () => { hits++; return new Response(); } },
      ),
      (error: { code?: string; message?: string }) => error.code === "unavailable" && /does not support speech/.test(error.message ?? ""),
    );
  }
  assert.equal(hits, 0);
  assert.equal(store.list().items.length, 0);

  // Non-audio bytes, fake all-0xFF MP3, bare ID3, ID3+0xFF, ID3+truncated, and reserved emphasis are all rejected (with & without AssetStore).
  const mp3Fixtures: Record<string, Buffer | string> = {
    html: "<html>not audio</html>",
    "fake-ff": Buffer.alloc(64, 0xff),
    "empty-id3": Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    "id3-ff": Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(16, 0xff)]),
    "id3-eof": Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00]), Buffer.from([0xff, 0xfb, 0x90, 0x00])]),
    "reserved-emph": Buffer.from([0xff, 0xfb, 0x90, 0x02]),
    "id3-reserved-emph": Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.from([0xff, 0xfb, 0x90, 0x02])]),
    "msb-wav": Buffer.from([0xd2, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]),
    "msb-ogg": Buffer.from([0xcf, 0x67, 0x67, 0x53, 0, 2, 0, 0]),
    "wrong-kind-png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
    "valid-id3": Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.from([0xff, 0xfb, 0x90, 0x00])]),
    "valid-id3-v24": Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(10), Buffer.from([0xff, 0xfb, 0x90, 0x00])]),
  };
  const badMock = await startMockOpenAI(t, ({ body }) => ({
    contentType: "audio/mpeg",
    body: mp3Fixtures[String(body.input)] ?? "<html>not audio</html>",
  }));
  const badKeys = ["html", "fake-ff", "empty-id3", "id3-ff", "id3-eof", "reserved-emph", "id3-reserved-emph", "msb-wav", "msb-ogg", "wrong-kind-png"];
  for (const text of badKeys) {
    await assert.rejects(
      synthesizeSpeech(
        { providers: { oai: { type: "openai", url: badMock.baseUrl } }, text: { default: "oai/m", speech: "oai/tts-1" } },
        { text },
        { assets: store },
      ),
      /unsupported audio/,
    );
    await assert.rejects(
      synthesizeSpeech(
        { providers: { oai: { type: "openai", url: badMock.baseUrl } }, text: { default: "oai/m", speech: "oai/tts-1" } },
        { text },
      ),
      /unsupported audio/,
    );
  }
  assert.equal(store.list().items.length, badKeys.length);
  assert.equal(store.list().items.every((i) => i.status === "failed"), true);
  // Valid ID3v2.3 and ID3v2.4+footer followed by a valid MPEG frame ARE accepted.
  for (const validKey of ["valid-id3", "valid-id3-v24"]) {
    const ok = await synthesizeSpeech(
      { providers: { oai: { type: "openai", url: badMock.baseUrl } }, text: { default: "oai/m", speech: "oai/tts-1" } },
      { text: validKey },
    );
    assert.equal(ok.mime, "audio/mpeg");
  }

  // Provider 401 echoing 4-char key suffix + proxy secret never leaks into error or persisted disk AssetStore reason.
  const secretKey = "tts-secret-key-9876543210";
  const proxySecret = "proxy-pass-xyz789";
  process.env.TEST_SPEECH_SECRET_KEY = secretKey;
  t.after(() => { delete process.env.TEST_SPEECH_SECRET_KEY; });
  const errMock = await startMockOpenAI(t, () => ({
    status: 401,
    body: JSON.stringify({ error: { message: `bad key ...3210 and ${secretKey} via ${proxySecret}` } }),
  }));
  const diskDir = mkdtempSync(join(tmpdir(), "covel-speech-disk-401-"));
  t.after(() => rmSync(diskDir, { recursive: true, force: true }));
  const diskStore = createAssetStore(diskDir);
  await assert.rejects(
    synthesizeSpeech(
      () => ({
        config: { providers: { oai: { type: "openai", url: errMock.baseUrl, key: "TEST_SPEECH_SECRET_KEY" } }, text: { default: "oai/m", speech: "oai/tts-1" } },
        scrub: (text) => text.replaceAll(proxySecret, "***"),
      }),
      { text: "Scrub test", label: "scrub-target" },
      { assets: diskStore },
    ),
    (error: { message?: string }) => {
      const msg = error.message ?? "";
      return /HTTP 401/.test(msg) && !/3210|tts-se|543210|proxy-pass-xyz789|bad key/i.test(msg);
    },
  );
  const reopened = createAssetStore(diskDir);
  const failed = reopened.list().items.find((i) => i.label === "scrub-target");
  assert.ok(failed);
  assert.equal(failed.status, "failed");
  assert.match(failed.reason ?? "", /authentication failed \(HTTP 401\)/);
  assert.doesNotMatch(failed.reason ?? "", /3210|tts-se|543210|proxy-pass-xyz789|bad key/i);
  assert.doesNotMatch(readFileSync(join(diskDir, "index.json"), "utf8"), /3210|tts-se|543210|proxy-pass-xyz789|bad key/i);

  // HTTP 503 preserves retryable=true and maps to upstream server error without forwarding raw body.
  await assert.rejects(
    synthesizeSpeech(
      { providers: { oai: { type: "openai", url: "http://retry.test/v1" } }, text: { default: "oai/m", speech: "oai/tts-1" } },
      { text: "Retryable 503" },
      { fetch: async () => new Response(JSON.stringify({ error: { message: "overloaded ...3210" } }), { status: 503, headers: { "content-type": "application/json" } }) },
    ),
    (error: { code?: string; message?: string; retryable?: boolean }) =>
      error.code === "unavailable" &&
      error.retryable === true &&
      /upstream server error \(HTTP 503\)/.test(error.message ?? "") &&
      !(error.message ?? "").includes("3210"),
  );

  // Streaming response exceeding 15 MiB is aborted mid-stream with save_too_large without buffering the whole payload.
  let chunksPulled = 0;
  const chunkBytes = Buffer.alloc(1024 * 1024, 0x11);
  await assert.rejects(
    synthesizeSpeech(
      { providers: { oai: { type: "openai", url: "http://stream.test/v1" } }, text: { default: "oai/m", speech: "oai/tts-1" } },
      { text: "Oversized stream" },
      {
        fetch: async () => new Response(new ReadableStream({
          pull(controller) {
            chunksPulled++;
            if (chunksPulled > 20) return controller.close();
            controller.enqueue(chunkBytes);
          },
        }), { status: 200, headers: { "content-type": "audio/mpeg" } }),
      },
    ),
    (error: { code?: string }) => error.code === "save_too_large",
  );
  assert.ok(chunksPulled <= 17, `expected stream abort near 15 MiB, pulled ${chunksPulled} MiB`);
});

test("game.stop() mid-speech@1/speak leaves zero pending assets, and POST /speech refuses purpose:default when speech is off", async (t) => {
  let arrived!: () => void;
  const hit = new Promise<void>((r) => { arrived = r; });
  const slowServer = createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith("/chat/completions")) {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(sseChunk("Opening.", "stop") + "data: [DONE]\n\n");
      return;
    }
    arrived();
    res.on("close", () => { if (!res.writableEnded) res.destroy(); });
  });
  slowServer.listen(0, "127.0.0.1");
  await once(slowServer, "listening");
  t.after(() => new Promise<void>((done) => { slowServer.closeAllConnections(); slowServer.close(() => done()); }));
  const slowUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/v1`;

  const store = createAssetStore(":memory:");
  const kernel = createKernel({
    texts: { "official.narrator": readTexts(join(import.meta.dirname, "../plugins/narrator/texts")) },
    plugins: [
      storageMemory(),
      assetsPlugin(store),
      models({
        providers: {
          chat: { type: "openai-compatible", url: slowUrl },
          oai: { type: "openai", url: slowUrl },
        },
        text: { default: "chat/m", speech: "oai/tts-1" },
      }),
      narrator,
    ],
  });
  const game = await kernel.create({
    id: "speech-cancel-test",
    main: "official.narrator",
    plugins: ["official.narrator"],
    language: "en",
    settings: { "official.narrator": { world: "Test." } },
    origin: { world: "test" },
  });
  const pendingCall = game.call("speech@1/speak", { text: "Cancel me mid-flight" });
  await hit;
  game.stop();
  const res = await pendingCall;
  assert.equal(res.ok, false);
  assert.equal(store.list({ status: "pending" }).items.length, 0);

  // Also check POST /speech refuses explicit purpose:"default" when text.speech is unset (0 upstream hits, 0 assets).
  let webHits = 0;
  const dir = mkdtempSync(join(tmpdir(), "covel-speech-off-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "oai", type: "openai", url: "http://127.0.0.1:1/v1" }],
    text: { default: "oai/gpt-4o-mini" },
  });
  const webStore = createAssetStore(":memory:");
  const web = createWeb({
    kernel,
    assets: webStore,
    packs: findPacks({}),
    hasModel: true,
    modelsPath,
    testFetch: async () => { webHits++; return new Response(); },
  });
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(() => new Promise<void>((done) => { web.closeAllConnections(); web.close(() => done()); }));
  const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  const resp = await fetch(`${base}/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Must be blocked", purpose: "default" }),
  });
  assert.equal(resp.ok, false);
  assert.equal(webHits, 0);
  assert.equal(webStore.list().items.length, 0);
});

test("generateSpeechAsset routes through configured A10 HTTP proxy and scrubs proxy auth failures", async (t) => {
  const wav = makeWav(120);
  const mock = await startMockOpenAI(t, () => ({ contentType: "audio/wav", body: wav }));
  const proxyPass = "speech-proxy-secret-42";
  const expectedAuth = `Basic ${Buffer.from(`alice:${proxyPass}`).toString("base64")}`;
  let proxyHits = 0;

  const proxy = createServer((req, res) => {
    proxyHits++;
    if (req.headers["proxy-authorization"] !== expectedAuth) {
      res.writeHead(407, { "content-type": "text/plain" }).end(`Proxy auth rejected for ${proxyPass}`);
      return;
    }
    const target = new URL(req.url!);
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    req.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => new Promise<void>((done) => proxy.close(() => done())));
  const { port: proxyPort } = proxy.address() as AddressInfo;

  const dir = mkdtempSync(join(tmpdir(), "covel-speech-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "oai", type: "openai", url: mock.baseUrl, apiKey: "local-test-key" }],
    text: { default: "oai/gpt-4o-mini", speech: "oai/tts-1" },
  });
  saveNetwork(modelsPath, {
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    noProxy: [],
    useEnv: false,
    username: "alice",
    password: proxyPass,
  });

  const store = createAssetStore(":memory:");
  const result = await generateSpeechAsset(modelsPath, { text: "Through the proxy.", format: "wav" }, { assets: store });
  assert.equal(proxyHits, 1);
  assert.equal(result.mime, "audio/wav");
  assert.ok(result.asset);
  assert.deepEqual(store.read(result.asset)!.bytes, wav);

  // Wrong proxy password fails and scrubs credentials from the reported error.
  saveNetwork(modelsPath, {
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    noProxy: [],
    useEnv: false,
    username: "alice",
    password: "wrong-proxy-password-999",
  });
  await assert.rejects(
    generateSpeechAsset(modelsPath, { text: "Should fail auth.", format: "wav" }, { assets: store }),
    (error: { message?: string }) => {
      const msg = error.message ?? "";
      return !msg.includes(proxyPass) && !msg.includes("wrong-proxy-password-999");
    },
  );
});

test("web POST /speech enforces auth, CSRF, length cap, publicMode refusal, and serves validated audio via /assets/:id", async (t) => {
  const wav = makeWav(120);
  const mock = await startMockOpenAI(t, () => ({ contentType: "audio/wav", body: wav }));
  const dir = mkdtempSync(join(tmpdir(), "covel-speech-web-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  const packs = findPacks({});
  const store = createAssetStore(join(dir, "assets"));
  const kernel = createKernel({ plugins: [storageMemory(), assetsPlugin(store)] });
  const password = "secret-web-password";
  const authHeader = `Basic ${Buffer.from(`user:${password}`).toString("base64")}`;

  const server = createWeb({ kernel, assets: store, packs, hasModel: false, modelsPath, password });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Before configuring speech, /start reports hasSpeech: false.
  const startBefore = (await (await fetch(`${base}/start`, { headers: { authorization: authHeader } })).json()) as { hasSpeech: boolean };
  assert.equal(startBefore.hasSpeech, false);

  // Save models with speech configured; /start now reports hasSpeech: true.
  saveModels(modelsPath, {
    providers: [{ name: "oai", type: "openai", url: mock.baseUrl }],
    text: { default: "oai/gpt-4o-mini", speech: "oai/tts-1" },
  });
  const startAfter = (await (await fetch(`${base}/start`, { headers: { authorization: authHeader } })).json()) as { hasSpeech: boolean };
  assert.equal(startAfter.hasSpeech, true);

  // Auth required.
  const noAuth = await fetch(`${base}/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Hi" }),
  });
  assert.equal(noAuth.status, 401);

  // Cross-site CSRF blocked.
  const crossSite = await fetch(`${base}/speech`, {
    method: "POST",
    headers: { authorization: authHeader, "content-type": "application/json", "sec-fetch-site": "cross-site" },
    body: JSON.stringify({ text: "Hi" }),
  });
  assert.equal(crossSite.status, 403);

  // Empty and over-limit text rejected with 400.
  const emptyRes = await fetch(`${base}/speech`, {
    method: "POST",
    headers: { authorization: authHeader, "content-type": "application/json" },
    body: JSON.stringify({ text: "   " }),
  });
  assert.equal(emptyRes.status, 400);
  const longRes = await fetch(`${base}/speech`, {
    method: "POST",
    headers: { authorization: authHeader, "content-type": "application/json" },
    body: JSON.stringify({ text: "a".repeat(MAX_SPEECH_TEXT + 1) }),
  });
  assert.equal(longRes.status, 400);

  // Valid request returns asset id and /assets/:id serves audio/wav with nosniff & CSP.
  const okRes = await fetch(`${base}/speech`, {
    method: "POST",
    headers: { authorization: authHeader, "content-type": "application/json" },
    body: JSON.stringify({ text: "Harbour mist.", format: "wav", gameId: "g-1" }),
  });
  assert.equal(okRes.status, 200);
  const body = (await okRes.json()) as { ok: boolean; asset: string; mime: string; model: string };
  assert.equal(body.ok, true);
  assert.equal(body.mime, "audio/wav");
  assert.equal(body.model, "oai/tts-1");
  const audioRes = await fetch(`${base}/assets/${body.asset}`, { headers: { authorization: authHeader } });
  assert.equal(audioRes.status, 200);
  assert.equal(audioRes.headers.get("content-type"), "audio/wav");
  assert.equal(audioRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(audioRes.headers.get("content-security-policy"), "default-src 'none'");
  assert.deepEqual(Buffer.from(await audioRes.arrayBuffer()), wav);

  // Public mode hides hasSpeech and refuses POST /speech with 403.
  const visitors = await createPublicVisitors({});
  const pub = createWeb({ public: visitors });
  pub.listen(0, "127.0.0.1");
  await once(pub, "listening");
  t.after(() => new Promise<void>((done) => pub.close(() => done())));
  const pubBase = `http://127.0.0.1:${(pub.address() as AddressInfo).port}`;
  const pubStart = (await (await fetch(`${pubBase}/start`)).json()) as { hasSpeech: boolean };
  assert.equal(pubStart.hasSpeech, false);
  const pubSpeech = await fetch(`${pubBase}/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Blocked on public server" }),
  });
  assert.equal(pubSpeech.status, 403);
});
