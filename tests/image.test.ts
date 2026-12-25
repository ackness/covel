import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import { z } from "zod";
import { createKernel, defineContract, definePlugin } from "#kernel";
import { MAX_IMAGE_PROMPT, image } from "#contracts/image";
import { generateImageAsset, saveModels } from "../cli/models.ts";
import { findPacks } from "../cli/packs.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { saveNetwork } from "../cli/proxy.ts";
import { readTexts } from "../cli/texts.ts";
import { assetsPlugin, createAssetStore, detectAssetMime } from "../plugins/assets/index.ts";
import { generatePicture, models } from "../plugins/models/index.ts";
import narrator from "../plugins/narrator/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createWeb } from "../web/server.ts";
import { cleanup } from "./cleanup.ts";
import { createPublicVisitors } from "../web/visitors.ts";

/** Builds a valid RGB PNG image using Node zlib so magic bytes and browser decoding both succeed. */
function makePng(width = 16, height = 16, rgb: [number, number, number] = [106, 85, 216]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const tBuf = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
    return Buffer.concat([len, tBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function startMockImageServer(
  t: TestContext,
  handler: (req: { path: string; auth: string; body: Record<string, unknown> }) => Promise<{ status?: number; contentType?: string; body: Buffer | string }> | { status?: number; contentType?: string; body: Buffer | string },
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
    const reply = await handler(entry);
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(reply.status ?? 200, { "content-type": reply.contentType ?? "application/json" }).end(reply.body);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((done) => server.close(() => done()));
  });
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

test("generatePicture supports openai, openai-compatible and google image models while isolating ambient keys", async (t) => {
  process.env.OPENAI_API_KEY = "ambient-openai-image-must-not-leak";
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "ambient-google-image-must-not-leak";
  t.after(() => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  });

  const png = makePng(12, 12);
  const pngB64 = png.toString("base64");
  const seen: { url: string; auth: string; gKey: string; body: Record<string, unknown> }[] = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    seen.push({ url: String(url), auth: headers.get("authorization") ?? "", gKey: headers.get("x-goog-api-key") ?? "", body });
    const payload = String(url).includes(":generateContent")
      ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }] } }] }
      : { data: [{ b64_json: pngB64 }] };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  };

  const config = {
    providers: {
      oai: { type: "openai" as const },
      compat: { type: "openai-compatible" as const, url: "http://compat.test/v1" },
      goog: { type: "google" as const },
    },
    text: {
      default: "oai/gpt-4o-mini",
      image: "oai/gpt-image-1",
      compatImg: "compat/flux-1",
      googImg: "goog/gemini-2.5-flash-image",
    },
  };

  const r1 = await generatePicture(config, { prompt: "Mist harbour lantern", size: "1024x1024" }, { fetch: fakeFetch });
  const r2 = await generatePicture(config, { prompt: "Stone pier", purpose: "compatImg" }, { fetch: fakeFetch });
  const r3 = await generatePicture(config, { prompt: "Sea fog", aspectRatio: "16:9", purpose: "googImg" }, { fetch: fakeFetch });

  assert.equal(seen[0]!.url, "https://api.openai.com/v1/images/generations");
  assert.equal(seen[0]!.auth, "Bearer");
  assert.equal(seen[0]!.body.size, "1024x1024");
  assert.equal(seen[1]!.url, "http://compat.test/v1/images/generations");
  assert.equal(seen[1]!.auth, "");
  assert.equal(seen[2]!.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent");
  assert.equal(seen[2]!.gKey, "");

  for (const res of [r1, r2, r3]) {
    assert.equal(res.pending, false);
    assert.equal(res.mime, "image/png");
    assert.equal(res.asset, undefined);
    assert.deepEqual(Buffer.from(res.imageBase64!, "base64"), png);
  }
});

test("image@1/generate decouples pending asset across undo/branches and never runs automatically during turns", async (t) => {
  const png = makePng(16, 16);
  let releaseImage!: () => void;
  const gate = new Promise<void>((resolve) => { releaseImage = resolve; });
  let gated = true;

  const mock = await startMockImageServer(t, async ({ path }) => {
    if (path.endsWith("/chat/completions")) {
      return { contentType: "text/event-stream", body: sseChunk("Mist rolls over the wooden jetty.", "stop") + "data: [DONE]\n\n" };
    }
    if (path.endsWith("/images/generations")) {
      if (gated) await gate;
      return { contentType: "application/json", body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }) };
    }
    return { status: 404, body: JSON.stringify({ error: { message: "not found" } }) };
  });

  const paintContract = defineContract("paint@1", {
    methods: {
      draw: {
        description: "Paint a scene card with an async reserved image asset.",
        input: z.object({ prompt: z.string() }),
        output: z.object({ asset: z.string(), pending: z.boolean() }),
        effect: "write",
        callers: ["player"],
      },
    },
  });
  const painter = definePlugin({ id: "test.painter", uses: { image } }).provide(paintContract, {
    async draw({ prompt }, ctx) {
      const res = await ctx.use.image.generate({ prompt, async: true });
      await ctx.show({ type: "card", title: "Scene", image: res.asset, rows: [] });
      return { asset: res.asset!, pending: res.pending };
    },
  });

  const store = createAssetStore(":memory:");
  const kernel = createKernel({
    texts: { "official.narrator": readTexts(join(import.meta.dirname, "../plugins/narrator/texts")) },
    plugins: [
      storageMemory(),
      assetsPlugin(store),
      models(
        {
          providers: { mock: { type: "openai-compatible", url: mock.baseUrl } },
          text: { default: "mock/chat", image: "mock/img" },
        },
        { assets: store },
      ),
      narrator,
      painter,
    ],
  });

  const game = await kernel.create({
    id: "image-async-test",
    main: "official.narrator",
    plugins: ["official.narrator", "test.painter"],
    language: "en",
    settings: { "official.narrator": { world: "Harbour story." } },
    origin: { world: "test" },
  });

  // Normal narrative turns must NEVER trigger automatic image calls.
  const turn = await game.call("main@1/respond", { text: "Inspect the pier." });
  assert.equal(turn.ok, true);
  assert.equal(mock.requests.filter((r) => r.path.endsWith("/images/generations")).length, 0);

  // Async image@1/generate returns immediately with a pending asset id stored in the step.
  const drawn = await game.call("paint@1/draw", { prompt: "Foggy pier lantern" });
  assert.equal(drawn.ok, true);
  const { asset, pending } = drawn.value as { asset: string; pending: boolean };
  assert.equal(pending, true);
  assert.match(asset, /^asset-[a-z0-9]+$/);
  assert.equal(store.info(asset)?.status, "pending");

  // Undo and branch away while the picture is still pending.
  assert.equal((await game.call("kernel@1/undo", null)).ok, true);
  assert.equal((await game.call("main@1/respond", { text: "Walk back inland." })).ok, true);
  const stepsBeforeReady = game.steps().length;

  // Release background image generation: asset finishes cleanly without mutating active branch.
  releaseImage();
  for (let i = 0; i < 40 && store.info(asset)?.status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(store.info(asset)?.status, "ready");
  assert.deepEqual(store.read(asset)?.bytes, png);
  assert.equal(game.steps().length, stepsBeforeReady);

  // Synchronous image@1/generate completes inline and stores ready PNG in assets@1.
  gated = false;
  const syncCall = await game.call("image@1/generate", { prompt: "Harbour lighthouse", async: false });
  assert.equal(syncCall.ok, true);
  const syncOut = syncCall.value as { asset?: string; pending: boolean; mime?: string };
  assert.equal(syncOut.pending, false);
  assert.equal(syncOut.mime, "image/png");
  assert.equal(store.info(syncOut.asset!)?.status, "ready");
});

test("image rejects missing image role, anthropic provider, SVG/non-image bytes, and scrubs keys/proxy secrets", async (t) => {
  let hits = 0;
  const store = createAssetStore(":memory:");

  // Missing image role refuses cleanly (even with explicit purpose: "default") without falling back or reserving an asset.
  for (const purpose of ["image", "default"]) {
    await assert.rejects(
      generatePicture(
        { providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/gpt-4o-mini" } },
        { prompt: "Should not run", purpose },
        { assets: store, fetch: async () => { hits++; return new Response(); } },
      ),
      (error: { code?: string; message?: string }) => error.code === "unavailable" && /No model is configured for "image"/.test(error.message ?? ""),
    );
  }
  assert.equal(hits, 0);
  assert.equal(store.list().items.length, 0);

  // Anthropic provider refuses image generation cleanly without calls or assets.
  await assert.rejects(
    generatePicture(
      { providers: { claude: { type: "anthropic" } }, text: { default: "claude/m", image: "claude/img" } },
      { prompt: "Hello" },
      { assets: store, fetch: async () => { hits++; return new Response(); } },
    ),
    (error: { code?: string; message?: string }) => error.code === "unavailable" && /does not support image generation/.test(error.message ?? ""),
  );
  assert.equal(hits, 0);
  assert.equal(store.list().items.length, 0);

  // SVG / non-image bytes are rejected and mark the reserved asset failed (never ready).
  const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64");
  const badMock = await startMockImageServer(t, () => ({ body: JSON.stringify({ data: [{ b64_json: svgB64 }] }) }));
  await assert.rejects(
    generatePicture(
      { providers: { oai: { type: "openai", url: badMock.baseUrl } }, text: { default: "oai/m", image: "oai/gpt-image-1" } },
      { prompt: "Check magic bytes" },
      { assets: store },
    ),
    /unsupported image/,
  );
  assert.equal(store.list().items.length, 1);
  assert.equal(store.list().items[0]!.status, "failed");

  // Provider 401 echoing 4-char key suffix + proxy secret never leaks into error or persisted disk AssetStore reason (sync & async).
  const secretKey = "img-secret-key-9876543210";
  const proxySecret = "img-proxy-pass-xyz789";
  process.env.TEST_IMAGE_SECRET_KEY = secretKey;
  t.after(() => { delete process.env.TEST_IMAGE_SECRET_KEY; });
  const errMock = await startMockImageServer(t, () => ({
    status: 401,
    body: JSON.stringify({ error: { message: `bad key ...3210 via ${proxySecret}` } }),
  }));
  const diskDir = mkdtempSync(join(tmpdir(), "covel-image-disk-401-"));
  t.after(() => rmSync(diskDir, { recursive: true, force: true }));
  const diskStore = createAssetStore(diskDir);
  await assert.rejects(
    generatePicture(
      () => ({
        config: { providers: { oai: { type: "openai", url: errMock.baseUrl, key: "TEST_IMAGE_SECRET_KEY" } }, text: { default: "oai/m", image: "oai/gpt-image-1" } },
        scrub: (text) => text.replaceAll(proxySecret, "***"),
      }),
      { prompt: "Scrub test", label: "img-scrub-target" },
      { assets: diskStore },
    ),
    (error: { message?: string }) => {
      const msg = error.message ?? "";
      return /HTTP 401/.test(msg) && !/3210|img-se|543210|img-proxy-pass-xyz789|bad key/i.test(msg);
    },
  );
  // Async image failure on disk AssetStore: reopen from disk and check both API and raw index.json.
  const asyncFail = await generatePicture(
    () => ({
      config: { providers: { oai: { type: "openai", url: errMock.baseUrl, key: "TEST_IMAGE_SECRET_KEY" } }, text: { default: "oai/m", image: "oai/gpt-image-1" } },
      scrub: (text) => text.replaceAll(proxySecret, "***"),
    }),
    { prompt: "Async scrub test", label: "img-async-scrub-target", async: true },
    { assets: diskStore, allowAsync: true },
  );
  assert.equal(asyncFail.pending, true);
  await asyncFail.done;
  const reopened = createAssetStore(diskDir);
  for (const lbl of ["img-scrub-target", "img-async-scrub-target"]) {
    const failed = reopened.list().items.find((i) => i.label === lbl);
    assert.ok(failed, `expected persisted failed asset ${lbl}`);
    assert.equal(failed.status, "failed");
    assert.match(failed.reason ?? "", /authentication failed \(HTTP 401\)/);
    assert.doesNotMatch(failed.reason ?? "", /3210|img-se|543210|img-proxy-pass-xyz789|bad key/i);
  }
  assert.doesNotMatch(readFileSync(join(diskDir, "index.json"), "utf8"), /3210|img-se|543210|img-proxy-pass-xyz789|bad key/i);

  // Streaming image response exceeding HTTP byte limit aborts mid-stream with save_too_large.
  let chunksPulled = 0;
  const chunkBytes = Buffer.alloc(1024 * 1024, 0x41);
  await assert.rejects(
    generatePicture(
      { providers: { oai: { type: "openai", url: "http://stream.test/v1" } }, text: { default: "oai/m", image: "oai/gpt-image-1" } },
      { prompt: "Oversized image stream" },
      {
        fetch: async () => new Response(new ReadableStream({
          pull(controller) {
            chunksPulled++;
            if (chunksPulled > 12) return controller.close();
            controller.enqueue(chunkBytes);
          },
        }), { status: 200, headers: { "content-type": "application/json" } }),
      },
    ),
    (error: { code?: string }) => error.code === "save_too_large",
  );
  assert.ok(chunksPulled <= 9, `expected stream abort near 7 MiB, pulled ${chunksPulled} MiB`);
});

test("generateImageAsset routes through configured A10 HTTP proxy and scrubs proxy auth failures", async (t) => {
  const png = makePng(16, 16);
  const mock = await startMockImageServer(t, () => ({ body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }) }));
  const proxyPass = "image-proxy-secret-42";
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

  const dir = mkdtempSync(join(tmpdir(), "covel-image-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "oai", type: "openai", url: mock.baseUrl, apiKey: "local-test-key" }],
    text: { default: "oai/gpt-4o-mini", image: "oai/gpt-image-1" },
  });
  saveNetwork(modelsPath, {
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    noProxy: [],
    useEnv: false,
    username: "alice",
    password: proxyPass,
  });

  const store = createAssetStore(":memory:");
  const result = await generateImageAsset(modelsPath, { prompt: "Through the proxy.", async: true }, { assets: store });
  assert.equal(result.pending, true);
  assert.ok(result.asset && result.done);
  await result.done;
  assert.equal(proxyHits, 1);
  assert.equal(store.info(result.asset)?.status, "ready");
  assert.deepEqual(store.read(result.asset)!.bytes, png);

  // Wrong proxy password marks failed and scrubs credentials.
  saveNetwork(modelsPath, {
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    noProxy: [],
    useEnv: false,
    username: "alice",
    password: "wrong-image-proxy-password-999",
  });
  const failRes = await generateImageAsset(modelsPath, { prompt: "Should fail auth.", async: true }, { assets: store });
  await failRes.done;
  const info = store.info(failRes.asset!);
  assert.equal(info?.status, "failed");
  assert.doesNotMatch(info?.reason ?? "", /image-proxy-secret-42|wrong-image-proxy-password-999/);
});

test("web POST /image enforces auth, CSRF, length cap, publicMode 403, 202 pending flow, and serves PNG via /assets/:id", async (t) => {
  const png = makePng(20, 16);
  const mock = await startMockImageServer(t, async () => {
    await new Promise((r) => setTimeout(r, 40));
    return { body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }) };
  });
  const dir = mkdtempSync(join(tmpdir(), "covel-image-web-"));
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
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((done) => server.close(() => done()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Before configuring image role, /start reports hasImage: false and POST /image refuses even purpose:"default".
  const startBefore = (await (await fetch(`${base}/start`, { headers: { authorization: authHeader } })).json()) as { hasImage: boolean };
  assert.equal(startBefore.hasImage, false);
  const offRes = await fetch(`${base}/image`, {
    method: "POST",
    headers: { authorization: authHeader, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Must refuse", purpose: "default" }),
  });
  assert.equal(offRes.ok, false);
  assert.equal(store.list().items.length, 0);

  saveModels(modelsPath, {
    providers: [{ name: "oai", type: "openai", url: mock.baseUrl }],
    text: { default: "oai/gpt-4o-mini", image: "oai/gpt-image-1" },
  });
  const startAfter = (await (await fetch(`${base}/start`, { headers: { authorization: authHeader } })).json()) as { hasImage: boolean };
  assert.equal(startAfter.hasImage, true);

  // Auth required, cross-site CSRF blocked, invalid inputs rejected.
  assert.equal((await fetch(`${base}/image`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "Hi" }) })).status, 401);
  assert.equal((await fetch(`${base}/image`, { method: "POST", headers: { authorization: authHeader, "content-type": "application/json", "sec-fetch-site": "cross-site" }, body: JSON.stringify({ prompt: "Hi" }) })).status, 403);
  assert.equal((await fetch(`${base}/image`, { method: "POST", headers: { authorization: authHeader, "content-type": "application/json" }, body: JSON.stringify({ prompt: "   " }) })).status, 400);
  assert.equal((await fetch(`${base}/image`, { method: "POST", headers: { authorization: authHeader, "content-type": "application/json" }, body: JSON.stringify({ prompt: "a".repeat(MAX_IMAGE_PROMPT + 1) }) })).status, 400);
  assert.equal((await fetch(`${base}/image`, { method: "POST", headers: { authorization: authHeader, "content-type": "application/json" }, body: JSON.stringify({ prompt: "Hi", size: "bad" }) })).status, 400);

  // Valid POST /image returns 202 with pending asset id, then finishes and serves image/png with nosniff & CSP.
  const okRes = await fetch(`${base}/image`, {
    method: "POST",
    headers: { authorization: authHeader, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Harbour lantern in mist.", gameId: "g-1" }),
  });
  assert.equal(okRes.status, 202);
  const body = (await okRes.json()) as { ok: boolean; asset: string; pending: boolean; model: string };
  assert.equal(body.ok, true);
  assert.equal(body.pending, true);
  assert.equal(body.model, "oai/gpt-image-1");

  let status = "pending";
  for (let i = 0; i < 40 && status === "pending"; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const info = (await (await fetch(`${base}/assets/${body.asset}/info`, { headers: { authorization: authHeader } })).json()) as { status: string };
    status = info.status;
  }
  assert.equal(status, "ready");

  const imgRes = await fetch(`${base}/assets/${body.asset}`, { headers: { authorization: authHeader } });
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get("content-type"), "image/png");
  assert.equal(imgRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(imgRes.headers.get("content-security-policy"), "default-src 'none'");
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), png);

  // Public mode hides hasImage and refuses POST /image with 403.
  const visitors = await createPublicVisitors({});
  const pub = createWeb({ public: visitors });
  pub.listen(0, "127.0.0.1");
  await once(pub, "listening");
  t.after(() => new Promise<void>((done) => pub.close(() => done())));
  const pubBase = `http://127.0.0.1:${(pub.address() as AddressInfo).port}`;
  const pubStart = (await (await fetch(`${pubBase}/start`)).json()) as { hasImage: boolean };
  assert.equal(pubStart.hasImage, false);
  const pubImg = await fetch(`${pubBase}/image`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Blocked on public server" }),
  });
  assert.equal(pubImg.status, 403);
});

test("exact-byte WebP magic check rejects high-bit-corrupted RIFF/WEBP in both assets and models", async () => {
  const validWebp = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
  const corruptRiff = Buffer.from(validWebp);
  corruptRiff[0] = 0x52 | 0x80; // MSB set: lossy ascii() used to strip bit 7 to 'R'
  const corruptWebp = Buffer.from(validWebp);
  corruptWebp[8] = 0x57 | 0x80; // MSB set: lossy ascii() used to strip bit 7 to 'W'

  assert.equal(detectAssetMime(validWebp)?.mime, "image/webp");
  assert.equal(detectAssetMime(corruptRiff), null);
  assert.equal(detectAssetMime(corruptWebp), null);

  const store = createAssetStore(":memory:");
  const okRes = await generatePicture(
    { providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/chat", image: "oai/img" } },
    { prompt: "Valid webp", async: false },
    {
      assets: store,
      fetch: async () => new Response(JSON.stringify({ data: [{ b64_json: validWebp.toString("base64") }] }), { status: 200, headers: { "content-type": "application/json" } }),
    },
  );
  assert.equal(okRes.mime, "image/webp");
  assert.equal(store.info(okRes.asset!)?.status, "ready");

  for (const bad of [corruptRiff, corruptWebp]) {
    await assert.rejects(
      generatePicture(
        { providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/chat", image: "oai/img" } },
        { prompt: "Corrupt webp", async: false },
        {
          assets: store,
          fetch: async () => new Response(JSON.stringify({ data: [{ b64_json: bad.toString("base64") }] }), { status: 200, headers: { "content-type": "application/json" } }),
        },
      ),
      /unsupported image/i,
    );
  }
});

test("createProgram wires assets into models for true in-kernel async image generation across undo, branch, ready and fail", async (t) => {
  const png = makePng(12, 12);
  let releaseReady!: () => void;
  const readyGate = new Promise<void>((r) => { releaseReady = r; });
  let releaseFail!: () => void;
  const failGate = new Promise<void>((r) => { releaseFail = r; });
  let closeArrived!: () => void;
  const closeArrivedP = new Promise<void>((r) => { closeArrived = r; });
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((r) => { releaseClose = r; });
  t.after(() => releaseClose());
  let callNum = 0;

  const mock = await startMockImageServer(t, async (req) => {
    if (req.path.endsWith("/chat/completions")) {
      return {
        headers: { "content-type": "text/event-stream" },
        body: 'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"Mist drifts."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      };
    }
    callNum++;
    if (callNum === 1) {
      await readyGate;
      return { body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }) };
    }
    if (callNum === 2) {
      await failGate;
      return { status: 500, body: "upstream image failure" };
    }
    closeArrived();
    await closeGate;
    return { body: JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }) };
  });

  const clean = cleanup(t);
  const dir = mkdtempSync(join(tmpdir(), "covel-prog-img-"));
  clean.dir(dir);
  const modelsPath = join(dir, "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "oai", type: "openai-compatible", url: mock.baseUrl }],
    text: { default: "oai/chat", image: "oai/img" },
  });

  const prog = await createProgram({ games: join(dir, "games.db"), models: modelsPath, packs: join(dir, "packs") });
  clean.add(() => prog.close());
  const world = await loadWorld(mistHarbourFolder, "en");
  const game = await prog.kernel.create({ id: "prog-img", ...world.start });
  assert.equal((await game.call("main@1/respond", { text: "Look out over the docks." })).ok, true);

  // First async call returns immediately with pending: true!
  const gen1 = await game.call("image@1/generate", { prompt: "Foggy dock", async: true });
  assert.equal(gen1.ok, true);
  const out1 = gen1.value as { asset: string; pending: boolean };
  assert.equal(out1.pending, true);
  assert.equal(prog.assets.info(out1.asset)?.status, "pending");

  // Undo and branch away while still pending.
  assert.equal((await game.call("kernel@1/undo", null)).ok, true);
  assert.equal((await game.call("main@1/respond", { text: "Turn inland instead." })).ok, true);
  const stepsOnBranch = game.steps().length;

  releaseReady();
  for (let i = 0; i < 40 && prog.assets.info(out1.asset)?.status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(prog.assets.info(out1.asset)?.status, "ready");
  assert.deepEqual(prog.assets.read(out1.asset)?.bytes, png);
  assert.equal(game.steps().length, stepsOnBranch);

  // Second async call fails cleanly in the background.
  const gen2 = await game.call("image@1/generate", { prompt: "Broken frame", async: true });
  assert.equal(gen2.ok, true);
  const out2 = gen2.value as { asset: string; pending: boolean };
  assert.equal(out2.pending, true);
  releaseFail();
  for (let i = 0; i < 40 && prog.assets.info(out2.asset)?.status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(prog.assets.info(out2.asset)?.status, "failed");

  // Third async call is cancelled and settled to "failed" when program.close() runs!
  const gen3 = await game.call("image@1/generate", { prompt: "Held open until close", async: true });
  assert.equal(gen3.ok, true);
  const out3 = gen3.value as { asset: string; pending: boolean };
  assert.equal(out3.pending, true);
  await closeArrivedP;
  assert.equal(prog.assets.info(out3.asset)?.status, "pending");
  await prog.close();
  assert.equal(prog.assets.info(out3.asset)?.status, "failed");
});

test("server.close cancels in-flight sync /image and async 202 /image with open SSE immediately and settles cleanly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "covel-img-shutdown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "oai", type: "openai", url: "http://127.0.0.1:1/v1" }],
    text: { default: "oai/gpt-4o-mini", image: "oai/gpt-image-1" },
  });

  // Case A: Sync POST /image (async: false) aborts upstream immediately on server.close() and never returns 200.
  let syncAborted = false;
  let syncStarted!: () => void;
  const syncStartedP = new Promise<void>((r) => { syncStarted = r; });
  const syncFetch: typeof fetch = (_url, init) => {
    syncStarted();
    return new Promise((_res, rej) => {
      init?.signal?.addEventListener("abort", () => {
        syncAborted = true;
        rej(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  };
  const syncStore = createAssetStore(join(dir, "assets-sync"));
  const syncPacks = findPacks({});
  const syncKernel = createKernel({ plugins: [storageMemory(), assetsPlugin(syncStore)] });
  const syncServer = createWeb({ kernel: syncKernel, assets: syncStore, packs: syncPacks, hasModel: false, modelsPath, testFetch: syncFetch });
  syncServer.listen(0, "127.0.0.1");
  await once(syncServer, "listening");
  const syncBase = `http://127.0.0.1:${(syncServer.address() as AddressInfo).port}`;

  const syncReq = fetch(`${syncBase}/image`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Sync image held open", async: false }),
  });
  await syncStartedP;
  await new Promise<void>((done) => syncServer.close(() => done()));
  assert.equal(syncAborted, true, "server.close must abort in-flight sync /image immediately");
  const syncResp = await syncReq.catch(() => null);
  assert.notEqual(syncResp?.status, 200, "aborted sync /image must not return 200");

  // Case B: Async 202 /image + active SSE /games/:id/events both terminate on server.close(), marking asset failed before callback.
  let asyncAborted = false;
  let asyncStarted!: () => void;
  const asyncStartedP = new Promise<void>((r) => { asyncStarted = r; });
  const asyncFetch: typeof fetch = (_url, init) => {
    asyncStarted();
    return new Promise((_res, rej) => {
      init?.signal?.addEventListener("abort", () => {
        asyncAborted = true;
        rej(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  };
  const prog = await createProgram({ games: ":memory:", models: modelsPath, packs: join(dir, "packs-async") });
  const asyncServer = createWeb({ ...prog, testFetch: asyncFetch });
  asyncServer.listen(0, "127.0.0.1");
  await once(asyncServer, "listening");
  const asyncBase = `http://127.0.0.1:${(asyncServer.address() as AddressInfo).port}`;

  const gRes = await fetch(`${asyncBase}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en" }),
  });
  const { id: gameId } = (await gRes.json()) as { id: string };
  const sseRes = await fetch(`${asyncBase}/games/${gameId}/events?language=en`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "null",
  });
  const sseReader = sseRes.body!.getReader();
  await sseReader.read(); // Ensure SSE stream is subscribed on the server.

  const img202 = await fetch(`${asyncBase}/image`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Async image held open", async: true, gameId }),
  });
  assert.equal(img202.status, 202);
  const { asset } = (await img202.json()) as { asset: string };
  await asyncStartedP;
  assert.equal(prog.assets.info(asset)?.status, "pending");

  // Close server while SSE stream and 202 job are both active!
  await new Promise<void>((done) => asyncServer.close(() => done()));
  assert.equal(asyncAborted, true, "server.close must abort pending async 202 /image");
  assert.equal(prog.assets.info(asset)?.status, "failed", "pending asset must be marked failed before close completes");
  // SSE stream should reach EOF cleanly after server ended readers.
  while (!(await sseReader.read()).done) {}
});
