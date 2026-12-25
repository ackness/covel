import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, main } from "#kernel";
import { decision } from "#contracts/decision";
import { model } from "#contracts/model";
import { MAX_IMPORT_BYTES } from "../cli/import-st.ts";
import { createProgram } from "../cli/program.ts";
import { isEditableWorldPack } from "../cli/world-author.ts";
import { createDebugStore, debugPlugin } from "../plugins/debug-jsonl/index.ts";
import { estimateCost, models } from "../plugins/models/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { inferProviderType, parseAllowedModels } from "../web/public-models.ts";
import { createWeb } from "../web/server.ts";

function rawPost(port: number, path: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.from(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("world .mp4 and .webm assets serve with video-safe MIME, pass SAFE_STATIC, and ST upload cap returns pack_too_large", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "covel-core-fix-"));
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "vidworld");
  mkdirSync(worldDir, { recursive: true });
  const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const webmBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x84]), Buffer.from("webm")]);
  writeFileSync(join(worldDir, "world.json"), JSON.stringify({
    title: { en: "Video World" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "A projection booth." } },
  }));
  writeFileSync(join(worldDir, "clip.mp4"), mp4Bytes);
  writeFileSync(join(worldDir, "clip.webm"), webmBytes);

  assert.equal(isEditableWorldPack(worldDir, packsDir), true, "world pack with .mp4 and .webm must stay editable");

  const prog = await createProgram({ games: join(dir, "games.db"), packs: packsDir });
  const server = createWeb(prog).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prog.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { port } = server.address() as AddressInfo;
  const base = `http://localhost:${port}`;

  const mp4Res = await fetch(`${base}/worlds/vidworld/clip.mp4`);
  assert.equal(mp4Res.status, 200);
  assert.equal(mp4Res.headers.get("content-type"), "video/mp4");
  assert.equal(mp4Res.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await mp4Res.arrayBuffer()), mp4Bytes);

  const webmRes = await fetch(`${base}/worlds/vidworld/clip.webm`);
  assert.equal(webmRes.status, 200);
  assert.equal(webmRes.headers.get("content-type"), "video/webm");
  assert.equal(webmRes.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await webmRes.arrayBuffer()), webmBytes);

  // Oversized ST HTTP body returns 413 pack_too_large (never save_too_large).
  const overHttp = await rawPost(
    port,
    "/packs/import-sillytavern",
    {
      host: `localhost:${port}`,
      origin: base,
      "content-type": "application/json",
      "content-length": String(MAX_IMPORT_BYTES * 4),
    },
    "{}",
  );
  assert.equal(overHttp.status, 413);
  assert.equal((JSON.parse(overHttp.body) as { error: { code: string } }).error.code, "pack_too_large");

  // Oversized decoded base64 card returns 413 pack_too_large via exact length pre-check.
  const overB64 = Buffer.alloc(MAX_IMPORT_BYTES + 3, 0x61).toString("base64");
  const overCard = await fetch(`${base}/packs/import-sillytavern`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename: "huge.json", contentBase64: overB64 }),
  });
  assert.equal(overCard.status, 413);
  assert.equal(((await overCard.json()) as { error: { code: string } }).error.code, "pack_too_large");
});

test("inferProviderType and parseAllowedModels recognize Vercel AI Gateway", () => {
  assert.equal(inferProviderType("ai-gateway.vercel.sh"), "vercel");
  assert.equal(inferProviderType("AI-GATEWAY.VERCEL.SH"), "vercel");
  const allowed = parseAllowedModels(["https://ai-gateway.vercel.sh/v4/ai"]);
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0]!.type, "vercel");
  assert.equal(allowed[0]!.url, "https://ai-gateway.vercel.sh/v4/ai");
});

test("wrapped GatewayError 5xx is retryable while 401 and Cloudflare challenge are not", async (t) => {
  process.env.TEST_VC_RETRY_KEY = "vck-retry-test-key";
  t.after(() => { delete process.env.TEST_VC_RETRY_KEY; });

  const makePlugin = (fetchImpl: typeof fetch) => models(
    {
      providers: { vc: { type: "vercel", key: "TEST_VC_RETRY_KEY" } },
      text: { default: "vc/openai/gpt-4o", decision: "vc/typesafe-ai/jev" },
    },
    { fetch: fetchImpl },
  );

  // 1. Decision 503 wrapped in GatewayError surfaces retryable: true.
  const decCaller = definePlugin({ id: "test.dec", uses: { decision } }).provide(main, {
    takeOver: async () => null,
    async respond(_, ctx) {
      await ctx.use.decision.decide({ state: "check", questions: { ok: { type: "boolean", instructions: "ok?" } } });
      return null;
    },
  });
  const k503 = createKernel({
    plugins: [
      storageMemory(),
      makePlugin(async () => new Response(JSON.stringify({ error: { message: "gateway busy", type: "internal_server_error" } }), { status: 503, headers: { "content-type": "application/json" } })),
      decCaller,
    ],
  });
  const g503 = await k503.create({ id: "g503", main: "test.dec", plugins: ["test.dec"] });
  const r503 = await g503.call("main@1/respond", { text: "go" });
  assert.equal(r503.ok, false);
  if (!r503.ok) {
    assert.equal(r503.error.code, "unavailable");
    assert.equal(r503.error.retryable, true);
  }

  // 2. Auth 401 and Cloudflare challenge 503 stay non-retryable.
  const noRetryCases: { label: string; status: number; headers: Record<string, string>; body: string }[] = [
    { label: "401", status: 401, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { message: "bad token", type: "authentication_error" } }) },
    { label: "cf-challenge", status: 503, headers: { "content-type": "text/html", "cf-mitigated": "challenge" }, body: "<html>challenge</html>" },
  ];
  for (const resSpec of noRetryCases) {
    const kNoRetry = createKernel({
      plugins: [storageMemory(), makePlugin(async () => new Response(resSpec.body, { status: resSpec.status, headers: resSpec.headers })), decCaller],
    });
    const gNoRetry = await kNoRetry.create({ id: `g-${resSpec.label}`, main: "test.dec", plugins: ["test.dec"] });
    const res = await gNoRetry.call("main@1/respond", { text: "go" });
    assert.equal(res.ok, false, resSpec.label);
    if (!res.ok) assert.equal(res.error.retryable, false, resSpec.label);
  }

  // 3. Streaming model@1/text retries a transient Vercel Gateway 503 and succeeds on attempt 2.
  let attempts = 0;
  const textCaller = definePlugin({ id: "test.txt", uses: { model } }).provide(main, {
    takeOver: async () => null,
    async respond(_, ctx) {
      const out = await ctx.use.model.text({ purpose: "narrate", messages: [{ role: "user", text: "hi" }], tools: [], preview: false });
      await ctx.show({ type: "text", text: out.text });
      return null;
    },
  });
  const kRetry = createKernel({
    plugins: [
      storageMemory(),
      makePlugin(async () => {
        attempts += 1;
        if (attempts === 1) return new Response(JSON.stringify({ error: { message: "transient", type: "internal_server_error" } }), { status: 503, headers: { "content-type": "application/json" } });
        const sse = [
          'data: {"type":"stream-start","warnings":[]}',
          'data: {"type":"text-start","id":"t1"}',
          'data: {"type":"text-delta","id":"t1","delta":"Recovered."}',
          'data: {"type":"text-end","id":"t1"}',
          'data: {"type":"finish","finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":5},"outputTokens":{"total":2}}}',
          "data: [DONE]",
        ].join("\n\n") + "\n\n";
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }),
      textCaller,
    ],
  });
  const gRetry = await kRetry.create({ id: "g-retry", main: "test.txt", plugins: ["test.txt"] });
  const rRetry = await gRetry.call("main@1/respond", { text: "go" });
  assert.equal(rRetry.ok, true, JSON.stringify(rRetry));
  assert.equal(attempts, 2);
});

test("debug-jsonl records decision@1/decide usage, cost, and failures without leaking state", async (t) => {
  process.env.TEST_VC_DBG_KEY = "vck-debug-test-key";
  t.after(() => { delete process.env.TEST_VC_DBG_KEY; });

  const store = createDebugStore();
  let mode: "ok" | "fail" = "ok";
  const cfg = {
    providers: { vc: { type: "vercel" as const, key: "TEST_VC_DBG_KEY" } },
    text: { default: "vc/openai/gpt-4o", decision: "vc/typesafe-ai/jev" },
    prices: { "vc/typesafe-ai/jev": { input: 2, output: 10 } },
  };
  const plugin = models(cfg, {
    fetch: async () => mode === "ok"
      ? new Response(JSON.stringify({ answers: { ok: { type: "boolean", probability: 0.8 } }, usage: { inputTokens: 80, outputTokens: 15 } }), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: { message: "down", type: "internal_server_error" } }), { status: 503, headers: { "content-type": "application/json" } }),
  });
  const caller = definePlugin({ id: "test.dbg-dec", uses: { decision } }).provide(main, {
    takeOver: async () => null,
    async respond(_, ctx) {
      await ctx.use.decision.decide({ state: "SECRET_PLOT_STATE_XYZ", questions: { ok: { type: "boolean", instructions: "ok?" } } });
      return null;
    },
  });

  const kernel = createKernel({ plugins: [storageMemory(), debugPlugin(store), plugin, caller] });
  const game = await kernel.create({ id: "dbg-dec", main: "test.dbg-dec", plugins: ["test.dbg-dec"] });
  assert.equal((await game.call("main@1/respond", { text: "1" })).ok, true);
  mode = "fail";
  assert.equal((await game.call("main@1/respond", { text: "2" })).ok, false);

  const report = store.report({ includeDetail: true, costOf: (m, u) => estimateCost(cfg, m, u) });
  assert.equal(report.totals.calls, 2);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.totals.input, 80);
  assert.equal(report.totals.output, 15);
  const [failedCall, okCall] = report.calls;
  assert.equal(failedCall!.purpose, "decision");
  assert.equal(failedCall!.ok, false);
  assert.equal(failedCall!.error, "unavailable");
  assert.equal(okCall!.purpose, "decision");
  assert.equal(okCall!.model, "vc/typesafe-ai/jev");
  assert.equal(okCall!.ok, true);
  assert.equal(okCall!.detail, undefined);
  assert.ok(Math.abs((report.totals.cost ?? 0) - ((80 * 2 + 15 * 10) / 1_000_000)) < 1e-12);
  assert.equal(JSON.stringify(report).includes("SECRET_PLOT_STATE_XYZ"), false);
});
